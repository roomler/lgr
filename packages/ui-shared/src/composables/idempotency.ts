/**
 * `Idempotency-Key` for requests that must not happen twice (FR-20.37, #155): a POS sale,
 * a storno, opening and closing a session.
 *
 * One key per ATTEMPT, reused only when the outcome is unknown — the request may or may not
 * have reached the server — so pressing the button again (or the till retrying) returns what
 * the first attempt did instead of selling twice. A definitive answer, success or a refusal,
 * ends the attempt; the next press is a new one. ⚠ Once one try had no answer, only an answer about the key is definitive
 * (FR-20.134): that a later try did not run says nothing of the first. A different body is always a new attempt:
 * an edited cart must not be mistaken for a retry of the old one (the server would answer 422).
 */

/** A random key. `crypto.randomUUID` needs a secure context; a shop LAN over plain HTTP is not one. */
export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Whether the server may have acted on a request that failed: no answer at all (network,
 * timeout), a proxy that gave up (408/502/504), the pod holding the printer not answering the pod
 * that forwarded to it (FR-24.51: the connection can die mid-print, so the receipt may be out), or
 * the server saying the same key is still being processed. `address_offline` too (#1281): an org's address says it
 * when its server's link drops after the request went. And a 500 to a request with a key that its route did not answer itself
 * (no `KEY_READ_HEADER`): what threw may have thrown after the sale was written (FR-20.135).
 */
function unknownByItself(err: any, key?: unknown): boolean {
  const res = err?.response
  if (!res) return true
  if ([408, 502, 504].includes(res.status)) return true
  if (res.status === 500 && key && !res.headers?.[KEY_READ_HEADER]) return true
  if (res.status === 503 && ['fiscal_holder_unreachable', 'address_offline'].includes(res.data?.code)) return true
  return res.status === 409 && res.data?.code === 'idempotency_in_progress'
}

/** The header of an answer whose route read the request's key (`api/src/api.ts`, `services/biz/hot-path-key.ts#keyWasRead`). */
export const KEY_READ_HEADER = 'idempotency-key-read'

/** The keys of attempts that had a try with no answer, until an answer about the key ends them. */
const lost = new Set<string>()

/**
 * FR-20.134: a refusal of a key that had a try with no answer, given by something that did not look for that try: the
 * ingress (`server_updating`), a check before the route, a proxy. It says only that THIS try did not run.
 */
function saysNothingOfTheKey(err: any, key: unknown): boolean {
  return typeof key === 'string' && lost.has(key) && !err?.response?.headers?.[KEY_READ_HEADER]
}

const keyOf = (err: any): unknown => err?.config?.headers?.['Idempotency-Key']

/** Whether what was asked may have been done: this try had no answer, or an earlier one of its key had none and this answer is not about it. */
export function isOutcomeUnknown(err: any): boolean {
  return unknownByItself(err, keyOf(err)) || saysNothingOfTheKey(err, keyOf(err))
}

/** The same, where this answer alone would read as "nothing was done". */
export function onlyAnEarlierTryIsUnknown(err: any): boolean {
  return !unknownByItself(err, keyOf(err)) && isOutcomeUnknown(err)
}

export interface IdempotentAction {
  /** The headers for this attempt of `body`. */
  headers(body: unknown): Record<string, string>
  /** FR-20.135: goes on with an attempt of an earlier page, whose answer never came: `body` as it was sent, under its key. */
  resume(body: unknown, key: string): void
  /** After the request: pass the error, or nothing on success. Whether its outcome is still unknown, and so its key kept. */
  settle(err?: unknown): boolean
  /**
   * Send one attempt of `body`: `send` gets the headers to put on the request, and the attempt
   * is settled by its outcome. `body` is also what identifies the attempt — include anything
   * the URL names (e.g. the document id) so two documents never share a key.
   */
  run<T>(body: unknown, send: (headers: Record<string, string>) => Promise<T>): Promise<T>
}

export function createIdempotentAction(): IdempotentAction {
  let key: string | null = null
  let fingerprint = ''
  const action: IdempotentAction = {
    headers(body) {
      const fp = JSON.stringify(body ?? null)
      if (!key || fp !== fingerprint) {
        if (key) lost.delete(key)
        key = newIdempotencyKey()
        fingerprint = fp
      }
      return { 'Idempotency-Key': key }
    },
    resume(body, of) {
      key = of
      fingerprint = JSON.stringify(body ?? null)
      lost.add(of)
    },
    settle(err) {
      if (!key) return !!err && unknownByItself(err)
      if (err && (unknownByItself(err, key) || saysNothingOfTheKey(err, key))) {
        lost.add(key)
        return true
      }
      lost.delete(key)
      key = null
      return false
    },
    async run(body, send) {
      const headers = action.headers(body)
      try {
        const result = await send(headers)
        action.settle()
        return result
      } catch (e) {
        action.settle(e)
        throw e
      }
    },
  }
  return action
}
