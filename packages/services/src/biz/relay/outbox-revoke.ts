import { callCut } from '../../scheduler/run-signal.js'
import { fetchWithTimeout } from '../outbound-fetch.js'
import { CLOUD_TOO_OLD, CLOUD_UNREACHABLE } from './outbox-invite.js'
import type { NodeToken } from './outbox-worker.js'

/**
 * FR-20.42 (B29): message 2 of the invitation relay, a linked server asking the cloud to revoke an
 * invitation it proposed. One sender, {@link postRevoke}, for the invitation route's revoke of a
 * recorded invitation and for the worker's rounds on a withdrawn one the cloud may hold.
 *
 * Decided by the answer's `code`, as message 1's: only what carries no code of the route's own is read
 * by its status (401, 404, a 5xx, a throttle in front of the cloud). Neither relay route answers 404 of
 * its own, so a 404 means this cloud does not have it yet.
 */

export const REVOKE_ROUTE = '/api/node/v1/relay/invites/revoke'

export interface RevokeMessage {
  proposalId: string
  orgId: string
  byIid: string
  /** #1464: the invitation withdrawn ({@link invitationOf}); absent for an item queued before #1464, whose message 1 had none. */
  offerId?: string
  /** #1484: the invitation the one withdrawn renews ({@link invitationOf}), which the cloud may hold live as a stray. */
  replacesOfferId?: string
}

/**
 * #1464: the invitation an item's revoke names: its message 1's `offerId`, the invitation being withdrawn. Never a
 * waiting renewal's (`renewal.payload`): that one is proposed only after this revoke is done.
 *
 * #1484: and, beside it, the one that message 1 renews (its `replacesOfferId`), withdrawn or spent here before it was
 * renewed. Should the withdrawn invitation's own message 1 never have reached the cloud while the cloud holds that one
 * live (B29's stray, or the row an older cloud answered as its repeat), the cloud revokes that one. Only with `offerId`:
 * an item's message 1 names both or neither; a cloud before #1484 drops it.
 */
export function invitationOf(item: { payload?: Record<string, unknown> }): { offerId?: string; replacesOfferId?: string } {
  const offerId = item.payload?.offerId
  if (typeof offerId !== 'string') return {}
  const replaces = item.payload?.replacesOfferId
  return typeof replaces === 'string' ? { offerId, replacesOfferId: replaces } : { offerId }
}

export type RevokeVerdict =
  /** Nothing live under this id on the cloud now: revoked, or it never recorded one. */
  | { verdict: 'revoked'; answer: Record<string, unknown> }
  /** The invitation was accepted already: it cannot be revoked. */
  | { verdict: 'accepted'; answer: Record<string, unknown> }
  /** The cloud was not reached, or cannot take it yet (`delay` as the outbox waits). */
  | { verdict: 'unreachable'; delay: 'backoff' | 'minute'; reason: string }
  /** Any other refusal, kept as the cloud gave it (a code this server does not know among them). */
  | { verdict: 'refused'; status: number; answer: Record<string, unknown>; reason: string }

export function revokeVerdict(status: number, body: unknown, statusText = ''): RevokeVerdict {
  const answer: Record<string, unknown> = body && typeof body === 'object' && !Array.isArray(body) ? { ...(body as Record<string, unknown>) } : {}
  const code = typeof answer.code === 'string' && answer.code ? answer.code : undefined
  const message = (typeof answer.message === 'string' ? answer.message : statusText).slice(0, 1000)
  const detail = `${code ?? status}: ${message}`

  if (status >= 200 && status < 300 && answer.state === 'revoked') return { verdict: 'revoked', answer: { status, state: 'revoked' } }
  if (code === 'unknown_proposal') return { verdict: 'revoked', answer: { status, code } }
  if (code === 'already_accepted') return { verdict: 'accepted', answer: { status, code, ...(message ? { message } : {}) } }
  if (status === 404) return { verdict: 'unreachable', delay: 'backoff', reason: `${CLOUD_TOO_OLD}: lgrai.app does not take invitations from a server yet (${detail})` }
  // A token being renewed waits a minute, as a mail does.
  if (status === 401) return { verdict: 'unreachable', delay: 'minute', reason: `${CLOUD_UNREACHABLE}: ${detail}` }
  if (status >= 500 || (status === 429 && !code)) return { verdict: 'unreachable', delay: 'backoff', reason: `${CLOUD_UNREACHABLE}: ${detail}` }
  const kept = code ?? `http_${status}`
  const extra = Object.fromEntries(Object.entries(answer).filter(([k]) => k !== 'code' && k !== 'message'))
  return { verdict: 'refused', status, reason: `${kept}: ${message}`, answer: { code: kept, ...(message ? { message } : {}), ...extra } }
}

/** Message 2, posted once: what the cloud's answer means. A network error or a timeout is `unreachable`. */
export async function postRevoke(token: NodeToken, message: RevokeMessage, { fetchImpl = fetch, timeoutMs }: { fetchImpl?: typeof fetch; timeoutMs: number }): Promise<RevokeVerdict> {
  let res: Response
  try {
    res = await fetchWithTimeout(`${token.server}${REVOKE_ROUTE}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(message),
    }, { timeoutMs, fetchImpl })
  } catch (e: any) {
    return { verdict: 'unreachable', delay: 'backoff', reason: `${CLOUD_UNREACHABLE}: lgrai.app could not be reached: ${e?.message ?? e}` }
  }
  const body = await res.json().catch(() => {
    // Not JSON (a router's 404, a proxy's 5xx): the status decides.
    return null
  })
  // #1283: cut in the body, for a handover: not heard, whatever its status.
  if (callCut()) return { verdict: 'unreachable', delay: 'backoff', reason: `${CLOUD_UNREACHABLE}: the answer of lgrai.app was not read to its end` }
  return revokeVerdict(res.status, body, res.statusText)
}
