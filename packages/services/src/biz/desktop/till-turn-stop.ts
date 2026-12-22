import { DesktopRollout, type IDesktopRollout } from 'db/models'
import { logger } from '../../logger/logger.js'
import { within } from './till-turn-deadline.js'

/**
 * #1501: a stopped rollout holds its version back from every till of the org, on the cloud as on the org's own server.
 * The one rule is `isStopped`, on the org's record of the version. An org's own server reads it on the way to a turn
 * (`askTurn`, `legacyManifestTurn`); the cloud gives a turn only at a shell's start, so an ask at any other moment and
 * the manifest of a shell from before the turn read it alone here, and write nothing.
 */
export const isStopped = (r: Pick<IDesktopRollout, 'state'> | null | undefined): boolean => r?.state === 'stopped'

/** The read is answered within this, so that the answer reaches a shell inside the 10 seconds it waits for its question. */
export const STOP_READ_MS = 3_000

/**
 * Whether the org's rollout of the version is stopped now. `unread`: the record could not be read in time, or at all.
 * The till is then told to ask again, never given the version (it may be the one that crash-loops) and never an error of
 * ours: a till that waits for a version sells as before.
 */
export async function readStop(orgId: string, version: string, withinMs = STOP_READ_MS): Promise<'stopped' | 'open' | 'unread'> {
  try {
    // Bounded on the server, and here too: a read may wait for a connection first.
    const r = await within(
      DesktopRollout.findOne({ orgId, version }, { state: 1 }).maxTimeMS(withinMs).lean<Pick<IDesktopRollout, 'state'>>().exec(),
      () => withinMs,
    )
    return isStopped(r) ? 'stopped' : 'open'
  } catch (err) {
    logger.warn({ err, orgId, version }, 'The turn: whether the rollout is stopped could not be read; the till is told to ask again')
    return 'unread'
  }
}
