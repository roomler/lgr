import type { IDesktopRollout, IRolloutCrash } from 'db/models'

/**
 * #1488 mend 1: the crash loops a rollout has heard (`DesktopRollout.crashes`), and when two of them are one. Read by the
 * till's report (`till-turn-crash.service.ts`) and by its `verdict: back` (`till-turn.service.ts`), by one rule: **where
 * two events cannot be told apart, the rollout stops.** A second stop costs an admin one click; a crash loop swallowed
 * costs the next till.
 *
 * - **On an OPEN rollout nothing heard before is the event said now**, but a report said again (the same till, the same
 *   `at`). A crash loop heard leaves the rollout stopped and only *Release again* opens it, so everything kept is of an
 *   earlier release. This is the bound: a `back` and a report are one event only inside one release. ⚠ The callers stop
 *   an open rollout whatever `sameEvent` says: it decides only which entry of the record the event is, never whether to stop.
 * - **On a stopped one** a `back` and a report of the same till are one, whichever comes first and whatever the report's
 *   kind, unless the till holds another turn (or hold) now than the one kept. No stopped version gives a turn, so none
 *   came between them inside the release. The stop stands either way.
 */

/**
 * How many crash loops are kept for one till, the newest. They are read only to know a report said again, and a shell
 * keeps one report, the last, until it is acknowledged: a copy late on its way is of the last one or two. Ten leaves room
 * and keeps the record small in a shop whose till crash-loops for weeks. One dropped, said again, at worst stops again.
 */
export const CRASHES_KEPT = 10

const of = (c: IRolloutCrash, desktopId: unknown) => String(c.desktopId) === String(desktopId)

/** Whether a crash loop kept may be the one said now, by the bound above: `turn` is the one the till holds now. */
export function sameEvent(r: Pick<IDesktopRollout, 'state'>, c: IRolloutCrash, desktopId: unknown, turn: string | undefined): boolean {
  return r.state === 'stopped' && of(c, desktopId) && (!turn || c.turn === turn)
}

/** The list with one more, the oldest of its till left out beyond `CRASHES_KEPT`. */
export function keepCrash(crashes: IRolloutCrash[], crash: IRolloutCrash): IRolloutCrash[] {
  const next = [...crashes, crash]
  const mine = next.filter(c => of(c, crash.desktopId))
  const dropped = new Set(mine.slice(0, Math.max(0, mine.length - CRASHES_KEPT)))
  return next.filter(c => !dropped.has(c))
}

/** What stops the rollout for a till's failure, or nothing where it is stopped already: who, when and why stay the first's. */
export function stopFor(r: Pick<IDesktopRollout, 'state'>, reason: string, now: number): Record<string, unknown> {
  return r.state === 'stopped' ? {} : { state: 'stopped', stoppedAt: new Date(now), stoppedBy: 'failure', stopReason: reason }
}
