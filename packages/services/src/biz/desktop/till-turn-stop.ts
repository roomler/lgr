import { DesktopRollout, type IDesktopRollout, type IRolloutCheck, type IRolloutTurn } from 'db/models'
import { homeOf, isHomeHere } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { within } from './till-turn-deadline.js'

/**
 * #1501: a stopped rollout holds its version back from every till of the org, on the cloud as on the org's own server.
 * The one rule is `isStopped`, on the org's record of the version. An org's own server reads it on the way to a turn
 * (`askTurn`, `legacyManifestTurn`); the cloud gives a turn only at a shell's start, so an ask at any other moment and
 * the manifest of a shell from before the turn read it alone here, and write nothing.
 */
export const isStopped = (r: Pick<IDesktopRollout, 'state'> | null | undefined): boolean => r?.state === 'stopped'

/**
 * FR-20.128: a hold with no turn whose till said that its check is under way (`updateTrial`) waits for that check this
 * long after its first report under the version: the shell's 15 minutes and a margin, by the hub's clock.
 */
export const LEGACY_TRIAL_MS = 16 * 60_000

/**
 * FR-20.128, rule 9: a check that was under way and never came, as the `held` it is: the version may have cut the till off
 * from its server, and then it never says a verdict. Read so by everyone from the moment its time is over (no sweep), and
 * kept in `checks` by the write that takes that hold off its record.
 */
export function silentCheck(t: IRolloutTurn | null | undefined, now: number): IRolloutCheck | null {
  const until = t?.startedAt ? new Date(t.startedAt).getTime() + LEGACY_TRIAL_MS : Infinity
  if (!t?.legacy || t.step !== 'started' || !t.checking || now < until) return null
  const none = { result: 'not_made' as const, reason: 'silent' }
  return { desktopId: t.desktopId, id: `silent-${t.name}`, at: new Date(until), outcome: 'held', page: none, bridge: none, printer: none }
}

/** Each till's last check, one that never came among them, in the place of an earlier one of that till. */
export function checksOf(r: Pick<IDesktopRollout, 'checks' | 'turn'>, now: number): IRolloutCheck[] {
  const silent = silentCheck(r.turn, now)
  return silent ? [...(r.checks ?? []).filter(c => String(c.desktopId) !== String(silent.desktopId)), silent] : r.checks ?? []
}

/** Whether this check holds its rollout: it came to nothing, and no admin has gone on without its till. */
export const holdsRollout = (c: Pick<IRolloutCheck, 'outcome' | 'goneOn'>): boolean => c.outcome === 'held' && !c.goneOn

/**
 * FR-20.128 (B57): whether a till's check after its update came to nothing (`held`) and no admin has gone on without that
 * till: the rollout holds, no other till takes the version. Lifted by a later check of that till, or *Go on without it*.
 */
export const isHeld = (r: Pick<IDesktopRollout, 'checks' | 'turn'> | null | undefined, now: number): boolean => !!r && checksOf(r, now).some(holdsRollout)

/** FR-20.128: a till goes back from this version, or is about to: no till takes it, released or not. */
const goesBack = (r: Pick<IDesktopRollout, 'turn'> | null | undefined, now: number): boolean =>
  !!r?.turn?.back && (r.turn.step !== 'asked' || now - new Date(r.turn.lastWordAt).getTime() <= 120_000)

/** The read is answered within this, so that the answer reaches a shell inside the 10 seconds it waits for its question. */
export const STOP_READ_MS = 3_000

/**
 * Whether the org's rollout of the version is stopped now. `elsewhere` (#1287, and #1507's second point): the org is not
 * written here, its home being another server or a move having frozen it, so its rollout is not here to be read: no till
 * may install on this server's word, or two would at once, or one a version stopped at home. Nothing is lost by it: the
 * till sells on, and gets its turn from the org's home once it is pointed there, or here once the org is active here
 * again. `unread`: the record could not be read in time, or at all.
 * The till is then told to ask again, never given the version (it may be the one that crash-loops) and never an error of
 * ours: a till that waits for a version sells as before.
 */
export async function readStop(orgId: string, version: string, withinMs = STOP_READ_MS): Promise<'stopped' | 'open' | 'unread' | 'elsewhere'> {
  try {
    if (!(await within(isHomeHere(orgId), () => withinMs))) {
      const { home, state } = await homeOf(orgId)
      logger.info({ orgId, version, home, state }, 'The turn: a till asks here for an update, and its organisation is not written here: it is told to wait for its own server')
      return 'elsewhere'
    }
    // Bounded on the server, and here too: a read may wait for a connection first.
    const r = await within(
      DesktopRollout.findOne({ orgId, version }, { state: 1, checks: 1, turn: 1 }).maxTimeMS(withinMs).lean<Pick<IDesktopRollout, 'state' | 'checks' | 'turn'>>().exec(),
      () => withinMs,
    )
    // FR-20.128: one that holds is said as stopped here: a shell on the cloud knows no other word for "not now".
    return isStopped(r) || isHeld(r, Date.now()) || goesBack(r, Date.now()) ? 'stopped' : 'open'
  } catch (err) {
    logger.warn({ err, orgId, version }, 'The turn: whether the rollout is stopped could not be read; the till is told to ask again')
    return 'unread'
  }
}
