import { DesktopRollout, type BackBy, type IDesktopRollout, type IRolloutBackAsk, type IRolloutTurn } from 'db/models'
import type { TillSells } from './till-sells.service.js'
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

/** A till revoked, or gone, takes with it what the page would show for ever: an ask nobody answered, a way back not made. */
export async function dropBackAsks(orgId: string, desktopId: unknown): Promise<void> {
  const open = { desktopId, endedAt: null }
  await DesktopRollout.updateMany({ orgId, backAsks: { $elemMatch: open } }, { $pull: { backAsks: open }, $inc: { rev: 1 } })
  await DesktopRollout.updateMany({ orgId, 'backNotMade.desktopId': desktopId }, { $pull: { backNotMade: { desktopId } }, $inc: { rev: 1 } })
}

const same = (a: unknown, b: unknown): boolean => String(a) === String(b)

// ── A till's own turn, asked to go back inside its check ───────────────────────────────────────

/** Its way back was asked while its check was under way, and it has not gone: that check still counts. */
export const checkGoesOn = (t: IRolloutTurn | null | undefined): boolean => !!t?.back?.inCheck && t.step === 'failed'

/** Such a turn as it was: at `started`, its check going on. The rest of what the way back wrote is taken off. */
export const givenBack = (now: number): { set: Record<string, unknown>; more: Record<string, unknown> } => ({
  set: { 'turn.step': 'started', 'turn.refusing': false, 'turn.lastWordAt': new Date(now) },
  more: { $unset: { 'turn.back': '', 'turn.backTo': '', 'turn.failedAt': '', 'turn.wayBackAt': '', 'turn.confirmId': '', 'turn.sealed': '', 'turn.parts': '' } },
})

/** Why a till that would go back sells, never without a word (section 9): `unknown` where this hub could not read it at all. */
export const whySells = (s: TillSells | null): (TillSells['why'][number] | 'unknown')[] => (s?.why.length ? s.why : ['unknown'])

// ── A way back that could not be made (section 7) ──────────────────────────────────────────────

/**
 * `back_not_made`: the turn and its refusal end, and the till sells on under the version. What brought it does not try again
 * by itself: an administrator's ask ends as `cannot`, a failed check gives no turn any more (`notMade`). A person may press again.
 */
export function notMade(r: IDesktopRollout, t: IRolloutTurn, reason: string | undefined, now: number): Record<string, unknown> {
  const mine = (x: { desktopId: unknown }) => same(x.desktopId, t.desktopId)
  const why = reason?.slice(0, 40)
  const failed = (c: { desktopId: unknown; outcome: string; id: string; turn?: string }) => mine(c) && c.outcome === 'back' && (c.id === t.back?.id || c.turn === t.name)
  return {
    turn: null,
    backNotMade: [...(r.backNotMade ?? []).filter(x => !mine(x)), { desktopId: t.desktopId, turn: t.name, at: new Date(now), ...(why ? { reason: why } : {}), ...(t.backTo ? { to: t.backTo } : {}) }],
    ...(r.checks?.some(failed) ? { checks: r.checks.map(c => (failed(c) ? { ...c, notMade: true } : c)) } : {}),
    ...(r.backAsks?.some(a => a.id === t.back?.id && !a.endedAt)
      ? { backAsks: r.backAsks.map(a => (a.id === t.back?.id && !a.endedAt ? { ...a, endedAt: new Date(now), ended: 'cannot' as const, ...(why ? { why } : {}) } : a)) }
      : {}),
  }
}

// ── Release again ──────────────────────────────────────────────────────────────────────────────

/** An ask its till is carrying out: its yes was said, and it cannot be taken back. It ends by what that till says next. */
const goes = (t: IRolloutTurn | null | undefined, a: IRolloutBackAsk): boolean => t?.back?.id === a.id && t.step === 'going_back' && t.sealed !== false

/**
 * *Release again*: the shop wants the version, so every open ask to go back from it ends, and with it the turn that one was
 * given and has not gone in: a till in its check goes on with that, and one whose check failed keeps its turn. The rest of the write is `releaseAgain`'s own.
 */
export function releasedAsks(r: IDesktopRollout, now: number): { set: Record<string, unknown>; unset: Record<string, unknown> } {
  const over = (r.backAsks ?? []).filter(a => !a.endedAt && !goes(r.turn, a))
  const t = r.turn && over.some(a => a.id === r.turn!.back?.id) ? r.turn : null
  const back = t?.back?.inCheck ? givenBack(now) : null
  return {
    set: {
      ...(over.length ? { backAsks: r.backAsks!.map(a => (over.includes(a) ? { ...a, endedAt: new Date(now), ended: 'released' as const } : a)) } : {}),
      ...(back ? back.set : t && !t.failedAt ? { turn: null } : {}),
      // Over for the page, and kept: the check of that turn, passed after this, still counts (`till-turn-check.service.ts`, `unmade`).
      ...(r.backNotMade?.some(x => !x.over) ? { backNotMade: r.backNotMade.map(x => (x.over ? x : { ...x, over: new Date(now) })) } : {}),
    },
    unset: back ? (back.more.$unset as Record<string, unknown>) : {},
  }
}
