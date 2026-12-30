import { randomUUID } from 'node:crypto'
import { Desktop, DesktopRollout, type IDesktopRollout } from 'db/models'
import { HomeElsewhereError } from 'db/home/home'
import { isQueryTimeout } from 'db/plugins/query-time-limit'
import { logger } from '../../logger/logger.js'
import { devicesOfTill } from './till-bridges.service'
import { TurnDeadlineError, within } from './till-turn-deadline.js'
import {
  TRIES, YES_BUDGET_MS, busyNo, endTurn, endedTurnOf, no, same, turnFree, writeIf, type BusyPath, type Till, type TurnAnswer, type TurnCtx,
} from './till-turn.service.js'
import { keepShut } from './till-turn-shut'
import { whySells } from './till-turn-left'
import { isHeld } from './till-turn-stop'

export { TurnDeadlineError, within }

/**
 * #1287, "The turn" (FR-20 B56): the second question, the yes that refuses the till's printing from now on, and the
 * one deadline it is answered within (#1425). The rest of the turn, and the record's rules, are in
 * `till-turn.service.ts`; this part left it when it passed 1 000 lines (FR-32.26).
 */

/**
 * #1425 (item 1): the second question is answered within this from its request's arrival, whatever it waits for: ONE
 * deadline for the whole request (the record's read, the till's "does it sell", the server's trial, the parts, the
 * writes, the till's devices read again, the seal), never restarted by a compare-and-set that lost. The shell waits 10
 * seconds for its answer: 2 are left for the way to it. Past it the answer is `busy`, at once, and what the confirm
 * began is ended and given back without being waited for.
 */
export const CONFIRM_ANSWER_MS = 8_000
/** #1425: what the yes's budget leaves of the deadline for the write that seals it. */
export const SEAL_MS = 1_000

/** A server-side bound (`maxTimeMS`) of what is left: at least 1, since 0 means none. */
const cut = (left: () => number): number => Math.max(1, Math.floor(left()))

/**
 * #1434 mend 1 (F5): the server's answers that say the step met a primary stepping down, a node shutting down, or a write
 * concern not met: the step may or may not have landed, and the database is changing hands, not refusing.
 */
const STEPPING_DOWN = new Set([
  'PrimarySteppedDown', 'NotWritablePrimary', 'NotPrimaryNoSecondaryOk', 'NotPrimaryOrSecondary', 'InterruptedDueToReplStateChange',
  'InterruptedAtShutdown', 'ShutdownInProgress', 'WriteConcernFailed', 'WriteConcernTimeout',
])
const STEPPING_DOWN_CODES = new Set([189, 10107, 13435, 13436, 11602, 11600, 91, 64])

/**
 * #1434 (N1): a bounded step that failed by its bound or on its way: the server's `maxTimeMS` (`MaxTimeMSExpired`), or
 * the driver's network, its pool or its choice of a server. Mend 1 (F5): a primary stepping down, a node shutting down,
 * a write concern not met (`MongoWriteConcernError`, or a server error that carries one), and a client not connected.
 * Answered `busy` as the deadline is, never a 500.
 */
export function boundedStepFailed(e: unknown): boolean {
  if (e instanceof TurnDeadlineError || isQueryTimeout(e)) return true
  const err = e as { name?: unknown; code?: unknown; codeName?: unknown; writeConcernError?: unknown } | null | undefined
  const name = err?.name
  if (typeof name === 'string' && /^Mongo(Network|NetworkTimeout|ServerSelection|PoolCleared|NotConnected|WriteConcern|Topology\w*)Error$/.test(name)) return true
  if (typeof err?.codeName === 'string' && STEPPING_DOWN.has(err.codeName)) return true
  return (typeof err?.code === 'number' && STEPPING_DOWN_CODES.has(err.code)) || !!err?.writeConcernError
}

/** Work the answer does not wait for: a failure is logged, never thrown (a part left behind dies at its 15 s). */
function fire(p: Promise<unknown>, what: string): void {
  p.catch(err => logger.warn({ err }, `The turn: ${what} did not complete; what it held ends by itself`))
}

// ── The second question ────────────────────────────────────────────────────────────────────────

export interface YesParts {
  /**
   * Each device's part of the yes, from the process that holds it: all given, or none kept. `name`: this confirm's own
   * name for its parts. `left`: what is left of the confirm's budget (mend 3, F1), each read and hop bounded by it.
   * `reason` when not: `receipt_open` (a holder said no), `busy` (no one could say in time, or another process held a
   * device until just now, mend 3, F5).
   */
  give: (orgId: string, deviceIds: string[], name: string, left: () => number) => Promise<{ ok: boolean; given: string[]; reason?: 'receipt_open' | 'busy' }>
  /** The parts given back: the yes not kept, or kept by the record from now on. */
  takeBack: (orgId: string, deviceIds: string[], name: string) => Promise<void>
}

/** What the second question reads besides the first's: the parts, and the clock its budget is measured by (a test's own). */
export interface ConfirmCtx extends TurnCtx {
  parts: YesParts
  /** A monotonic clock in milliseconds, for the budget (mend 3, F1); `performance.now()` by default. */
  clock?: () => number
  /** #1425: when the request arrived, by `clock`: the deadline (`CONFIRM_ANSWER_MS`) runs from it. Now by default. */
  arrived?: number
}

/**
 * #1425 (item 3): how long a part kept in the record refuses by itself: a part's life in its process,
 * `fiscal/device-turn.ts#YES_PART_MS` (this package does not import the drivers; a test holds the two equal).
 */
export const RECORD_PART_MS = 15_000

/**
 * The turn's end on this confirm's own name: still at `asked`, or kept by this confirm and NOT sealed (#1434 mend 3,
 * ruling 1). A seal that landed stays, however late its answer: an undo never touches a sealed turn. The end lands
 * before the seal, which then matches nothing (the yes was never said), or after it, and matches nothing itself: the
 * sealed `confirmed` stays until the till's next ask ends it (`askTurn#endedOwn`, asked at once: `busy` 0), a confirm
 * meets it (`kept_yes_met`), or it is taken back after 2 minutes.
 */
const ours = (part?: string): Record<string, unknown> =>
  part ? { $or: [{ 'turn.step': 'asked' }, { 'turn.step': 'confirmed', 'turn.confirmId': part, 'turn.sealed': false }] } : { 'turn.step': 'asked' }

/**
 * #1434 mend 2 (ruling 1): a way back's second question that gives no yes ends nothing: the turn goes back to `failed`,
 * still the till's, its printing refused no more, on the turn's name while it is at `failed` or holds this confirm's own
 * way back's yes NOT sealed (#1434 mend 3, ruling 1: an undo never touches a sealed turn; a sealed `going_back` stays,
 * however late the answer of the confirm that sealed it, and is answered `yes` again when asked again); this confirm's
 * part is taken out of the record. The till asks again when it is free.
 */
export async function backToFailed(r: IDesktopRollout, name: string, part?: string): Promise<boolean> {
  const res = await DesktopRollout.updateOne(
    {
      _id: r._id, orgId: r.orgId, 'turn.name': name,
      $or: [{ 'turn.step': 'failed' }, ...(part ? [{ 'turn.step': 'going_back', 'turn.confirmId': part, 'turn.sealed': false }] : [])],
    },
    {
      $set: { 'turn.step': 'failed', 'turn.refusing': false },
      $unset: { 'turn.confirmId': '', 'turn.sealed': '', 'turn.wayBackAt': '' },
      ...(part ? { $pull: { 'turn.parts': { name: part } } } : {}),
      $inc: { rev: 1 },
    },
  )
  return res.matchedCount > 0
}

/**
 * FR-20.128 (B57, step 3): what a second question that gives no yes undoes of a turn to go back that was ASKED (`turn.back`,
 * at `asked`): the turn ends, so that the next till goes, and this one asks again from the first question. On the same terms
 * as `backToFailed`: a sealed yes is never touched.
 */
const endBackTurn = (r: IDesktopRollout, name: string, part?: string): Promise<boolean> =>
  endTurn(r, name, part ? { $or: [{ 'turn.step': 'asked' }, { 'turn.step': 'going_back', 'turn.confirmId': part, 'turn.sealed': false }] } : { 'turn.step': 'asked' })

/**
 * The second question: the yes that refuses the till's printing from now on, or no, and the turn ends.
 *
 * Mend 3 (F1): the yes is valid only if the record kept it while every device's part was still alive. The time is
 * noted before the first part, and the parts, their reads and hops and the record's write all run inside one budget
 * (`YES_BUDGET_MS`), each bounded by what is left of it. The write keeps the yes under this confirm's name
 * (`turn.confirmId`); if the budget is spent when it comes back, the turn is ended on that name, the parts are given
 * back and the answer is `busy`. Otherwise a second write seals it (`turn.sealed`), and only then is yes said. A
 * confirm that meets a yes already kept, sealed or not (repeated, or racing this one), ends it and says `busy` (#1427
 * mend 1): a yes is said once, and a shell that did not hear it asks again from the first question.
 *
 * #1425 (item 1): the answer comes within ONE deadline from the request's arrival (`CONFIRM_ANSWER_MS`, inside the
 * shell's 10 s), and every step obeys it, the steps before the parts included: each read, hop and write is bounded by
 * the client (`within`, the hop's signal) as well as by the server (`maxTimeMS`), and a compare-and-set that lost
 * restarts neither the deadline nor the yes's budget. Past it the answer is `busy` at once; the turn's end and the
 * parts given back run on without the answer waiting (a part left behind dies at its 15 s by itself). Once the record
 * refuses, the parts are given back without being waited for, whatever the answer.
 *
 * #1427 mend 1: every `busy` once the turn was read ends it, on its name at `asked` or on this confirm's own yes not
 * sealed (#1434 mend 3); only a deadline before the record was read, an end that does not land, or a seal that landed
 * before it, leaves it to the till's next ask (`retryAfterSec: 0`), which ends the till's own turn (`askTurn`).
 *
 * #1425 (item 3): before any process is asked for its part, the record keeps this confirm's part (`turn.parts`), which
 * every process's door and device turn reads: a device held by no process when its holder is looked for is refused
 * wherever its bridge comes back meanwhile. (Its process writes its presence row before it prints, and this writes the
 * part before it reads that row: of the two, the later reader sees the other's write.)
 *
 * #1425 (item 5): after the record keeps the yes, the till's devices are read again: a device moved onto the till
 * since its row was read is in no part, and the yes is not said (`busy`). The move refuses itself while the turn is
 * live (`desktop.service.ts#updateDesktop`); of the two, the later reader sees the other.
 *
 * #1287: **the till's devices are those it is assigned AND those its bridges hold** (`devicesOfTill`): a device taken off
 * the till keeps its bridge until the hub lets it go, and a receipt open on it is cut by the install all the same. One
 * registered after this read is refused by its registration, which reads the assignment again after it claimed the
 * device (`fiscal-bridge.ts`), so nothing of the till holds a device the yes does not name.
 *
 * #1434 mend 2 (ruling 1): **a way back asks it too.** A turn at `failed` (its verdict failed, nothing refused yet) is
 * asked the same question when the till is free, with the same checks (`sells`, the server's trial, each device's part
 * and `receipt_open`, the budget, the devices read again, the seal) but the rollout's stop, which that verdict made. Its
 * yes keeps `going_back` (`wayBackAt`, `refusing`), sealed as an install's. A no ends nothing: the turn stays at
 * `failed` (`backToFailed`), and the till asks again when it is free. A way back's yes already sealed, asked again (its
 * answer lost, or a copy late), is answered yes again and nothing but its clock is renewed: the record has refused the
 * till's printing since that yes, and a late copy changes nothing under a way back that runs. One kept and not sealed
 * goes back to `failed` (`busy`, at once). #1434 mend 4 (ruling 2): the sealed yes said again moves `wayBackAt` (the gate's
 * clock and the holder's silence) forward to now, never back: the holds only lengthen, and the refusal stays as it is.
 *
 * #1434 mend 3 (ruling 1): **an undo never touches a sealed turn.** Every path that undoes what this confirm began (a
 * `no` once the turn was read, the deadline, a step failed on its way, a yes met not sealed) matches only a yes of that
 * confirm NOT sealed (`ours`, `backToFailed`). A seal that landed and answered past the deadline stays: the answer was
 * `busy` 0, so the till asks again at once; at a way back its second question is answered `yes` (the seal stands), at an
 * install its first question ends the sealed `confirmed` by its name. "Never" means THIS confirm's own undo: a confirm
 * that meets an install's `confirmed`, sealed or not, ends it by design (`kept_yes_met`, #1427 mend 1), and that is safe,
 * since the till's `installing` under the ended turn then gets `ack: false` and no installer starts.
 *
 * #1434 mend 4 (ruling 1): a till whose own turn the hub ended while it refused is answered `turn_ended` naming that
 * turn, before anything is read of the turn this question names (`endedTurnOf`): no yes until that turn's word.
 */
export async function confirmTurn(orgId: string, till: Till, input: { turn: string; version: string; seq?: number }, ctx: ConfirmCtx): Promise<TurnAnswer> {
  const now = ctx.now ?? Date.now()
  const clock = ctx.clock ?? (() => performance.now())
  const arrived = ctx.arrived ?? clock()
  const answerLeft = () => CONFIRM_ANSWER_MS - (clock() - arrived)
  const bounded = <T>(p: Promise<T>): Promise<T> => within(p, answerLeft)
  // The hops of "does it sell" to the devices' processes obey the deadline too.
  const signal = AbortSignal.timeout(cut(answerLeft))
  const busy = (path: BusyPath, ended = true) => busyNo(path, { turn: input.turn }, ended)
  let deviceIds = (till.fiscalDeviceIds ?? []).map(String)
  /**
   * The turn's end: waited for while the deadline allows, and left to run after it. #1434 (N2): true once its write
   * answered; false when it failed or runs on past the deadline, so it may not have landed.
   */
  const ending = async (p: Promise<unknown>): Promise<boolean> => {
    fire(p, 'ending the turn')
    return within(p, answerLeft).then(() => true, () => /* past the deadline: it runs on, logged by `fire` */ false)
  }
  /** This confirm's parts, given back by its own name on every device, never waited for (`device-turn.ts#giveYesPart`). */
  const giveBack = (part: string) => { if (deviceIds.length) fire(ctx.parts.takeBack(orgId, deviceIds, part), 'giving the parts of a yes back') }
  // The yes's budget runs from the first part this confirm ever gave: a retry does not restart it.
  let began: number | null = null
  // The turn this confirm last read at `asked`, and its parts' name once it has one: what a deadline or a failure ends,
  // a read after a compare-and-set that lost included (#1427 mend 1).
  let held: { r: IDesktopRollout; name: string; part?: string; wayBack?: boolean; asked?: boolean } | null = null
  /** What a `no` once the turn was read undoes: an install's turn ended; a way back's back to `failed` (mend 2). */
  const undo = (h: { r: IDesktopRollout; name: string; part?: string; wayBack?: boolean; asked?: boolean }) =>
    h.asked && h.wayBack ? endBackTurn(h.r, h.name, h.part) : h.wayBack ? backToFailed(h.r, h.name, h.part) : endTurn(h.r, h.name, ours(h.part))
  try {
    // #1434 mend 4 (ruling 1): an ended turn is not replaced by a new one, nor by a way back's yes, until its word.
    const ended = await bounded(endedTurnOf(orgId, till, cut(answerLeft)))
    if (ended) return ended
    deviceIds = await bounded(devicesOfTill(orgId, till, cut(answerLeft)))
    for (let i = 0; i < TRIES; i++) {
      const r = await bounded(
        DesktopRollout.findOne({ orgId, version: input.version, 'turn.name': input.turn }).maxTimeMS(cut(answerLeft)).lean<IDesktopRollout>().exec(),
      )
      const t = r?.turn
      if (!r || !t || !same(t.desktopId, till._id)) return no('stale', { turn: input.turn })
      if (turnFree(t, now)) return no('taken_back', { turn: input.turn })
      if (t.step === 'confirmed') {
        // #1427 mend 1: a yes already kept, sealed or not (a confirm repeated, or racing this one), is never said again:
        // ended by its name, its parts given back, and the till asks again from the first question.
        // #1540: a sealed one may have been heard, so its refusal stays until the till's word or its next ask.
        if (await bounded(endTurn(r, t.name, { 'turn.step': 'confirmed' }, keepShut(t, now)))) {
          if (t.confirmId && t.deviceIds?.length) fire(ctx.parts.takeBack(orgId, t.deviceIds.map(String), t.confirmId), 'giving the parts of a yes back')
          return busy('kept_yes_met')
        }
        continue
      }
      if (t.step === 'going_back' && !t.legacy) {
        // #1434 mend 2: a way back's yes, sealed: said again. Kept and not sealed (a confirm racing this one, or one that
        // gave up): back to `failed`, and the till asks again. Mend 3 (ruling 1): only while it is still not sealed;
        // sealed meanwhile, nothing matches and it is read again (and answered yes).
        if (t.sealed !== false) {
          // #1434 mend 4 (ruling 2): the gate's clock and the holder's silence (`wayBackAt`) move forward to this answer,
          // never back (a late copy): the holds only lengthen. The refusal stays as it is, and nothing else is renewed.
          // Mend 5 (F1): `lastWordAt` with it, so *End this till's turn* (`till-turn-page.service.ts#turnEndable`) counts
          // its 15 minutes from the latest yes the till was told too, and an End that read the turn before this repeat
          // is refused (`turn_changed`: its write matches the `lastWordAt` it read).
          // #1724: the yes is this question's now, so its number goes with it, a lower one too (the counter began again).
          // The way back's yes moved on meanwhile (its `started`): read again.
          const moved = await bounded(DesktopRollout.updateOne(
            { _id: r._id, orgId: r.orgId, 'turn.name': t.name, 'turn.step': 'going_back', 'turn.sealed': true },
            { $max: { 'turn.wayBackAt': new Date(now), 'turn.lastWordAt': new Date(now) }, ...(input.seq === undefined ? {} : { $set: { 'turn.seq': input.seq } }), $inc: { rev: 1 } },
          ).maxTimeMS(cut(answerLeft)).exec())
          if (moved.matchedCount) return { answer: 'yes', turn: t.name, version: r.version, notMade: true }
          continue
        }
        // One that was asked ends (`turn.failedAt` is unset: no verdict and no check brought it).
        if (await bounded(t.back && !t.failedAt ? endBackTurn(r, t.name, t.confirmId) : backToFailed(r, t.name, t.confirmId))) {
          if (t.confirmId && t.deviceIds?.length) fire(ctx.parts.takeBack(orgId, t.deviceIds.map(String), t.confirmId), 'giving the parts of a yes back')
          return busy('kept_yes_met')
        }
        continue
      }
      // FR-20.128: a turn to go back that was asked is given at `asked`, and a no ends it, as an install's.
      const asked = t.step === 'asked' && !!t.back
      const wayBack = t.step === 'failed' || asked
      const stays = wayBack && !asked
      if ((t.step !== 'asked' && !wayBack) || t.legacy) return no('stale', { turn: input.turn })
      held = { r, name: t.name, wayBack, asked }
      const holds = r.state !== 'stopped' && isHeld(r, now) // FR-20.128
      if ((r.state === 'stopped' || holds) && !wayBack) {
        await ending(endTurn(r, t.name))
        return no(holds ? 'held' : 'stopped', { turn: input.turn })
      }
      // A sale or a storno begun in the notice's seconds is seen here (row 39).
      const sells = await bounded(ctx.sells(signal))
      if (!sells || sells.sells) {
        if (!stays) await ending(endTurn(r, t.name))
        return no('sells', { why: wayBack ? whySells(sells) : sells?.why ?? [], turn: input.turn })
      }
      if ((await bounded(ctx.serverOnTrial())) !== false) {
        if (!stays) await ending(endTurn(r, t.name))
        return no('server_on_trial', { turn: input.turn })
      }
      // This confirm's own name for its parts: never given back by another confirm (`device-turn.ts#giveYesPart`).
      const part = randomUUID()
      held.part = part
      if (deviceIds.length) {
        // #1425 (item 3): kept where every process reads it, before any process is asked for its own.
        const keptPart = await bounded(DesktopRollout.updateOne(
          { _id: r._id, orgId: r.orgId, 'turn.name': t.name, 'turn.step': t.step },
          { $push: { 'turn.parts': { name: part, deviceIds, until: new Date(Date.now() + RECORD_PART_MS) } } },
        ).maxTimeMS(cut(answerLeft)).exec())
        if (!keptPart.matchedCount) continue
      }
      if (began === null) began = clock()
      const from = began
      // What is left of the yes's budget, and of the deadline less the seal's share: whichever is shorter.
      const left = () => Math.min(YES_BUDGET_MS - (clock() - from), answerLeft() - SEAL_MS)
      const parts = await within(ctx.parts.give(orgId, deviceIds, part, left), left)
      if (!parts.ok || left() <= 0) {
        giveBack(part)
        await ending(undo(held))
        if (parts.ok) return busy('deadline')
        return parts.reason === 'busy' ? busy('parts_held') : no(parts.reason ?? 'receipt_open', { turn: input.turn })
      }
      let kept: boolean | null
      try {
        kept = await within(writeIf(
          r,
          {
            // #1434 mend 2: a way back's yes keeps `going_back`, timed from here (`wayBackAt`), as an install's keeps `confirmed`.
            ...(wayBack ? { 'turn.step': 'going_back', 'turn.wayBackAt': new Date(now) } : { 'turn.step': 'confirmed', 'turn.confirmedAt': new Date(now) }),
            // #1540: a copy of an earlier first question, come late, ends no yes of this number.
            ...(input.seq === undefined ? {} : { 'turn.seq': input.seq }),
            'turn.lastWordAt': new Date(now), 'turn.refusing': true, 'turn.deviceIds': deviceIds, 'turn.confirmId': part, 'turn.sealed': false,
          },
          // The turn refuses by its devices from now on: the part kept for the asking is done.
          deviceIds.length ? { $pull: { 'turn.parts': { name: part } } } : {},
          { 'turn.name': t.name, 'turn.step': t.step },
          cut(left),
        ), left)
      } catch (e: unknown) {
        if (e instanceof HomeElsewhereError) throw e
        // Past its deadline, or lost on its way: whether it was kept cannot be said, so it is ended below if it was.
        logger.warn({ err: e, turn: t.name }, 'The turn: the write that keeps the yes did not answer in time; the yes is ended')
        kept = null
      }
      if (kept === false) {
        // The record changed under the write: read again (another confirm of this turn may have kept its yes).
        giveBack(part)
        continue
      }
      if (!kept || left() <= 0) {
        // Kept after the budget, or not known: a part may have run out before the record kept the yes. Ended on this
        // confirm's own name, and the till asks again from the first question.
        giveBack(part)
        await ending(undo(held))
        return busy('late_keep')
      }
      // #1425 (item 5): a device moved onto the till since its row was read is in no part: no yes.
      const carried = await bounded(Desktop.findOne({ _id: till._id, orgId }, { fiscalDeviceIds: 1 }).maxTimeMS(cut(answerLeft)).lean().exec())
      if (!carried || ((carried as { fiscalDeviceIds?: unknown[] }).fiscalDeviceIds ?? []).some(d => !deviceIds.includes(String(d)))) {
        giveBack(part)
        return busy('device_moved', await ending(undo(held)))
      }
      // Every part was alive when the record kept the yes: sealed, and said.
      const sealed = await bounded(DesktopRollout.updateOne(
        { _id: r._id, orgId: r.orgId, 'turn.name': t.name, 'turn.confirmId': part, 'turn.step': wayBack ? 'going_back' : 'confirmed' },
        { $set: { 'turn.sealed': true }, $inc: { rev: 1 } },
      ).maxTimeMS(cut(answerLeft)).exec())
      // The record refuses from now on (or the yes was ended): the parts are given back, not waited for.
      giveBack(part)
      // `notMade` (FR-20.128, section 7): this hub knows the word `back_not_made`; a shell says it to no other.
      return sealed.matchedCount ? { answer: 'yes', turn: t.name, version: r.version, ...(wayBack ? { notMade: true as const } : {}) } : busy('ended_meanwhile')
    }
    return busy('out_of_tries', held ? await ending(undo(held)) : true)
  } catch (e: unknown) {
    if (held) {
      if (held.part) giveBack(held.part)
      // Every no ends the turn: on its name at `asked`, or this confirm's own yes not sealed (#1427 mend 1; #1434 mend
      // 3, ruling 1: a seal that landed before this, its answer lost to the deadline, stays); a way back's goes back to
      // `failed` (#1434 mend 2), on the same terms.
      if (!(e instanceof HomeElsewhereError)) fire(undo(held), 'ending the turn after its deadline')
    }
    // #1434 (N1): a step's own bound (`maxTimeMS`) or its way (the network) failed it: as past the deadline, never a 500.
    if (boundedStepFailed(e)) {
      logger.warn({ err: e, turn: input.turn }, 'The turn: a step of the second question ran past its deadline or failed on its way; answered busy')
      // Once the turn was read, a yes of this confirm may be kept and its end not landed, or sealed (and kept): asked
      // again at once.
      return busy(held ? 'deadline' : 'before_read')
    }
    throw e
  }
}
