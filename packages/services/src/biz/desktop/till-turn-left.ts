import { DesktopRollout, type BackBy, type IDesktopRollout } from 'db/models'
import { stopFor } from './till-turn-crashes.js'

/**
 * FR-20.128 (B57, step 3): what a way back that somebody asked, and a till that left a version for an older one, change on
 * that version's record. Each caller merges it into its own write, but for the last, whose turn is over.
 */

type Stoppable = Pick<IDesktopRollout, 'state'>

/** Stops the rollout for a way back asked, or nothing where it is stopped: who, when and why stay the first's, as `stopFor`. */
export function stopForBack(r: Stoppable, by: BackBy | 'alone' | 'unsaid', desktopId: unknown, who: string | undefined, now: number): Record<string, unknown> {
  return r.state === 'stopped'
    ? {}
    : { state: 'stopped', stoppedAt: new Date(now), stoppedBy: 'back', stopReason: `back_${by}`, stoppedTill: desktopId, stoppedWho: who ?? null }
}

/**
 * The till runs this version no more: it did not pass it, it waits for nothing of it, and a check of its that came to nothing
 * holds the rollout no more. Kept on the record (`goneOn`), so the same check said again changes nothing.
 */
export function leftVersion(
  r: Pick<IDesktopRollout, 'checks' | 'failed'>, desktopId: unknown, reason: string, now: number, turn?: string,
): { set: Record<string, unknown>; push: Record<string, unknown>; pull: Record<string, unknown> } {
  const its = (x: { desktopId: unknown }) => String(x.desktopId) === String(desktopId)
  const open = (c: { desktopId: unknown; outcome: string; goneOn?: boolean }) => its(c) && (c.outcome === 'held' || c.outcome === 'printer_owed') && !c.goneOn
  return {
    set: r.checks?.some(open) ? { checks: r.checks.map(c => (open(c) ? { ...c, goneOn: true } : c)) } : {},
    push: r.failed.some(its) ? {} : { failed: { desktopId, at: new Date(now), reason, ...(turn ? { turn } : {}) } },
    pull: { passed: { desktopId }, waiting: { desktopId } },
  }
}

/** The two as one update's operators, the empty ones left out. */
export const operators = (push: Record<string, unknown>, pull: Record<string, unknown>): Record<string, unknown> =>
  ({ ...(Object.keys(push).length ? { $push: push } : {}), ...(Object.keys(pull).length ? { $pull: pull } : {}) })

/** The stop of a `verdict: back`: a person's own way back at the till (`reason`, row 88) is said as one, any other as a failure. */
export const stopForWord = (r: Stoppable, reason: string | undefined, desktopId: unknown, now: number): Record<string, unknown> =>
  reason === 'back_person' ? stopForBack(r, 'person', desktopId, undefined, now) : stopFor(r, reason ?? 'back', now)

/**
 * Row 88: a till went back by itself, and says so of a turn the hub ENDED meanwhile (gone on without, ended by an administrator,
 * given back at `held`). Its word changes no turn (row 90), but the version did not hold on that till: its rollout stops, as
 * at the same word inside its turn. The caller calls it for a word heard for the first time only, so a copy that comes after
 * *Release again* stops nothing.
 */
export async function backAfterItsTurn(orgId: string, desktopId: unknown, word: { turn: string; version?: string; reason?: string }, now: number): Promise<void> {
  for (let i = 0; i < 4; i++) {
    const r = await DesktopRollout.findOne({ orgId, version: word.version }).lean<IDesktopRollout>()
    if (!r) return
    const left = leftVersion(r, desktopId, word.reason ?? 'back', now, word.turn)
    const res = await DesktopRollout.updateOne(
      { _id: r._id, orgId, rev: r.rev },
      { $set: { ...left.set, ...stopForWord(r, word.reason, desktopId, now) }, $inc: { rev: 1 }, ...operators(left.push, left.pull) },
    )
    if (res.matchedCount) return
  }
}

/** A till revoked, or gone, takes the asks to send it back with it that nobody answered: the page would show them for ever. */
export async function dropBackAsks(orgId: string, desktopId: unknown): Promise<void> {
  const open = { desktopId, endedAt: null }
  await DesktopRollout.updateMany({ orgId, backAsks: { $elemMatch: open } }, { $pull: { backAsks: open }, $inc: { rev: 1 } })
}
