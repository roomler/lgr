/**
 * FR-20.42 (B29): what the cloud's answer to an `invite` item does to it. The item is message 1 of the
 * invitation relay, posted to {@link INVITE_ROUTE} as it stands (`invite-proposal.service.ts` wrote it).
 *
 * Decided by the answer's `code`, never by its status alone: on this route 409 is both "later"
 * (`not_home`, `clone_alarm`) and "never" (`already_member`, `proposal_conflict`, ...). Only what carries
 * no code of the route's own is read by its status: 401, 404, a 5xx, and a throttle in front of the cloud.
 * Pure: the outbox worker applies the verdict.
 */

export const INVITE_ROUTE = '/api/node/v1/relay/invites'

/** The cloud's refusals that mean "later": the item waits, with the worker's own backoff. */
const LATER = new Set(['rate_limited', 'not_home', 'clone_alarm'])

/** The reasons an item waits for, other than the cloud's own "later" codes. */
export const CLOUD_UNREACHABLE = 'cloud_unreachable'
/** 404: neither invitation route answers it of its own, so a 404 means this cloud does not have them yet. */
export const CLOUD_TOO_OLD = 'cloud_too_old'

export type InviteVerdict =
  | { verdict: 'sent'; answer: Record<string, unknown> }
  | { verdict: 'wait'; delay: 'backoff' | 'minute'; reason: string }
  | { verdict: 'failed'; answer: Record<string, unknown>; reason: string }

/**
 * FR-20.132 (#1674): why the cloud did not mail an invitation it recorded (`relay_disabled`: the organisation's mail is off
 * for this server), when it says so. A cloud before it names no reason, and then there is none to keep.
 */
export function mailReasonOf(answer: Record<string, unknown>): { mailReason?: string } {
  return typeof answer.mailReason === 'string' ? { mailReason: answer.mailReason } : {}
}

/** An expiry the cloud sent as text, kept as a date (the list compares it with now); anything else as it came. */
function dated(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const at = new Date(value)
  return Number.isNaN(at.getTime()) ? value : at
}

export function inviteVerdict(status: number, body: unknown, statusText = ''): InviteVerdict {
  const answer: Record<string, unknown> = body && typeof body === 'object' && !Array.isArray(body) ? { ...(body as Record<string, unknown>) } : {}
  const code = typeof answer.code === 'string' && answer.code ? answer.code : undefined
  const message = (typeof answer.message === 'string' ? answer.message : statusText).slice(0, 1000)
  const detail = `${code ?? status}: ${message}`

  if (status >= 200 && status < 300 && answer.state === 'recorded') {
    return {
      verdict: 'sent',
      answer: { status, state: 'recorded', inviteId: answer.inviteId, expiresAt: dated(answer.expiresAt), mail: answer.mail, ...mailReasonOf(answer), link: answer.link },
    }
  }
  if (status === 404) return { verdict: 'wait', delay: 'backoff', reason: `${CLOUD_TOO_OLD}: lgrai.app does not take invitations from a server yet (${detail})` }
  // A token being renewed waits a minute, as a mail does.
  if (status === 401) return { verdict: 'wait', delay: 'minute', reason: `${CLOUD_UNREACHABLE}: ${detail}` }
  if (status >= 500 || (status === 429 && !code)) return { verdict: 'wait', delay: 'backoff', reason: `${CLOUD_UNREACHABLE}: ${detail}` }
  if (code && LATER.has(code)) return { verdict: 'wait', delay: 'backoff', reason: detail }

  // Refused for good, with a code this server knows or not: kept with what came with it, never sent again.
  const kept = code ?? `http_${status}`
  const extra = Object.fromEntries(
    Object.entries(answer).filter(([k]) => k !== 'code' && k !== 'message').map(([k, v]) => [k, k === 'expiresAt' ? dated(v) : v]),
  )
  return { verdict: 'failed', reason: `${kept}: ${message}`, answer: { status, code: kept, ...(message ? { message } : {}), ...extra } }
}
