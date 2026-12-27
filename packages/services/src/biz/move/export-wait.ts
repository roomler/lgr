/**
 * #1681, FR-20.84: when a fenced server's export may be built (`move-worker.service.ts#exportFenced`): not before the
 * journal holds everything the org wrote here.
 */
import { HOME_CACHE_MS } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { journalLacks } from '../replication/capture.js'
import { captureOn } from '../replication/engine.js'
import { oid, setPhase, type MoveView, type Phase } from './move-worker.service.js'

/** An export waits this long for the journal to hold everything; then it takes every document instead (#1681). */
export const EXPORT_WAITS_MS = 30 * 60_000
/** From the fence: no process here acts on a cached "home is here" any more. */
const FENCE_SETTLES_MS = 2 * HOME_CACHE_MS
/** What one round adds to the wait at most: the server was off, or the link down, for the rest of the time since the last one. */
const ROUND_COUNTS_MS = 60_000

/**
 * #1681: how the export of an org fenced at `fencedAt` is built now: from its `journal` once that holds all the org wrote,
 * `everything` when it never did or never will, null while it waits (said in the phase, for the banner, and once in the log). ⚠ The
 * export is built once and never replaced: what the journal lacks then is in no export.
 */
export async function exportFrom(db: Parameters<typeof journalLacks>[0], m: MoveView, at: Phase | null, fencedAt: Date, now: Date): Promise<'journal' | 'everything' | null> {
  if (!captureOn()) {
    // Not linked at Full, or switched off: nothing more is journaled. ⚠ The journal is not asked: it holds nothing written
    // since the capture stopped, and a clock that stood ahead then makes it look read past the fence.
    logger.warn({ orgId: m.orgId, moveId: m.id }, 'Fenced export: the capture of changes is off on this server; every document of the organisation is exported, and a document deleted meanwhile may be in no list')
    return 'everything'
  }
  const detail = await journalLacks(db, oid(m.orgId), new Date(fencedAt.getTime() + FENCE_SETTLES_MS))
  if (!detail) return 'journal'
  const was = typeof at?.waiting === 'object' && at.waiting.on === 'journal' ? at.waiting : null
  const since = was ? new Date(was.since) : now
  const waitedMs = was ? (was.waitedMs ?? 0) + Math.min(Math.max(now.getTime() - (at?.at ?? now).getTime(), 0), ROUND_COUNTS_MS) : 0
  const ids = { orgId: m.orgId, moveId: m.id, since, detail }
  if (waitedMs >= EXPORT_WAITS_MS) {
    logger.error(ids, 'Fenced export: the journal never came to hold everything; every document of the organisation is exported instead, and a document deleted meanwhile may be in no list')
    return 'everything'
  }
  if (!was) logger.warn(ids, 'Fenced export: it waits until the journal holds everything this server wrote')
  await setPhase(m.id, 'fenced', { orgId: m.orgId, at: now, waiting: { on: 'journal', since, detail, waitedMs } })
  return null
}
