/**
 * FR-20.80, B31 (R12): on a master, what a move back waits on as lgrai.app's last answer said it, for the banner.
 *
 * lgrai.app's answers that say to wait (pages, files, digests) carry since when the move waits and the latest detail,
 * as optional fields. The `draining` phase keeps them beside lgrai.app's word, and keeps them through an answer without
 * them while the word stays the same (lgrai.app asks for the digests again between two sends of them). lgrai.app of an
 * earlier release sends neither: the phase keeps the word alone, and the banner says what it said before.
 */
import { NodeState } from 'db/models'

/** What `homeStatus` says of the wait. */
export interface DrainWait {
  on: string
  since: string
  detail?: string
}

/** What the `draining` phase keeps of it, beside lgrai.app's word (`waiting`). */
interface Kept {
  orgId?: string
  waitingSince?: string
  waitingDetail?: string
}

const text = (v: unknown, max: number) => (typeof v === 'string' && v ? v.slice(0, max) : undefined)

/** What the `draining` phase keeps of lgrai.app's answer to the drain report: its since and detail, or the phase's. */
export function drainWaitKept(answer: { wait?: unknown; since?: unknown; detail?: unknown } | null | undefined, word: string, at: { waiting?: unknown; waitingSince?: unknown; waitingDetail?: unknown } | null, orgId: string): Kept {
  const since = typeof answer?.wait === 'string' && typeof answer.since === 'string' && Number.isFinite(Date.parse(answer.since)) ? new Date(answer.since).toISOString() : undefined
  const detail = since ? text(answer?.detail, 500) : undefined
  if (since) return { orgId, waitingSince: since, ...(detail ? { waitingDetail: detail } : {}) }
  const kept = at?.waiting === word ? text(at.waitingSince, 40) : undefined
  const keptDetail = kept ? text(at?.waitingDetail, 500) : undefined
  return kept ? { orgId, waitingSince: kept, ...(keptDetail ? { waitingDetail: keptDetail } : {}) } : {}
}

/**
 * #1681, FR-20.84: since when the export of an org fenced here waits for its journal, for the banner; null when it does
 * not. The detail stays in the phase and the log: it is for whoever looks after the server.
 */
export async function exportWaitOf(orgId: string): Promise<DrainWait | null> {
  const row = await NodeState.findOne({ _id: /^move:/, 'value.phase': 'fenced', 'value.orgId': orgId, 'value.waiting.on': 'journal' }, { value: 1 }).lean()
  const since = (row?.value as { waiting?: { since?: Date } } | undefined)?.waiting?.since
  return since ? { on: 'journal', since: new Date(since).toISOString() } : null
}

/**
 * The banner's: what the org's move back waits on here, since when and the latest detail; null while none was said.
 * Only the move back that froze the home row now counts: the freeze writes the row's `since` and the phase's `frozenAt`
 * at the same instant (a phase written again after a restart has a later one), and a phase an earlier move back left
 * here has an earlier one.
 */
export async function drainWaitOf(orgId: string, frozenSince: Date | undefined): Promise<DrainWait | null> {
  if (!frozenSince) return null
  const row = await NodeState.findOne({ _id: /^move:/, 'value.phase': 'draining', 'value.orgId': orgId, 'value.waitingSince': { $type: 'string' }, 'value.frozenAt': { $gte: new Date(frozenSince) } }, { value: 1 }).sort({ 'value.at': -1 }).lean()
  const v = row?.value
  const on = text(v?.waiting, 40)
  const since = text(v?.waitingSince, 40)
  if (!on || !since) return null
  const detail = text(v?.waitingDetail, 500)
  return { on, since, ...(detail ? { detail } : {}) }
}
