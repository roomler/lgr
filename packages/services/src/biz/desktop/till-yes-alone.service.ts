import { Desktop, DesktopRollout, type IDesktopRollout } from 'db/models'
import { HomeElsewhereError } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { devicesOfTill } from './till-bridges.service'
import { TurnDeadlineError, within } from './till-turn-deadline.js'
import { CONFIRM_ANSWER_MS, RECORD_PART_MS, SEAL_MS, boundedStepFailed, type ConfirmCtx } from './till-turn-confirm.service'
import { whySells } from './till-turn-left'
import { olderThanYes } from './till-turn-shut'
import { TAKE_BACK_MS, YES_BUDGET_MS, busyNo, no, recordOf, same, type Till, type TurnAnswer, type TurnWord, type WordTaken } from './till-turn.service'
import { ALONE_SILENT_MS, NO_END, yesInstalls } from './till-yes-end'

/**
 * FR-20 B59: the second question of a till that somebody else installs (the per-machine build), which takes no turn.
 *
 * Its installer waits for the shell's word, and the shell asks this first. The yes is kept in the rollout's record
 * (`yeses`), so the device's turn, the doors and the gate of the server's own update read it as they read a turn's.
 * It carries the QUESTION's name, and so does every word about it: a word of another question is acknowledged and acts
 * on nothing (row 90).
 *
 * ⚠ `until` ends a yes that no `installing` followed (2 minutes, row 78). From `installing` on nothing but the till's
 * own word ends it, since its port may be closed under a receipt otherwise: `NO_END` stands for that.
 */
export { NO_END, yesInstalls } from './till-yes-end'

const ms = (d: Date | string | null | undefined): number => (d == null ? 0 : new Date(d).getTime())

const cut = (left: () => number) => Math.max(1, Math.floor(left()))

/**
 * Every yes of this till on any version but `except`, ended: it asks, so nothing of an earlier question installs. False,
 * and nothing ended, when this question is the earlier one: a copy that came late (row 90), by the shell's own numbers.
 *
 * ⚠ Past `installing` for as long as its till may be at work (15 minutes), not the 2 of a yes: a copy that ended it would
 * open the device of a till that is shut. After them a till whose numbers began again is heard.
 * ⚠ Ended by the names read here: a later question kept meanwhile stays.
 */
async function endEarlier(orgId: string, till: Till, except: string, seq: number | undefined, now: number, left: () => number): Promise<boolean> {
  const rows = await DesktopRollout.find({ orgId, 'yeses.desktopId': till._id }, { yeses: 1 }).maxTimeMS(cut(left)).lean<IDesktopRollout[]>().exec()
  const others = rows.flatMap(r => r.yeses.filter(y => same(y.desktopId, till._id) && y.name !== except))
  if (others.some(y => olderThanYes(seq, y, now, yesInstalls(y) ? ALONE_SILENT_MS : TAKE_BACK_MS))) return false
  const its = { desktopId: till._id, name: { $in: others.map(y => y.name) } }
  if (others.length) await DesktopRollout.updateMany({ orgId, yeses: { $elemMatch: its } }, { $pull: { yeses: its }, $inc: { rev: 1 } }).maxTimeMS(cut(left)).exec()
  return true
}

/**
 * Yes only when the till does not sell, the server is not on its own trial, and no receipt is open on a device the
 * till carries. The same question asked again (its answer was lost) is answered by the yes it has, while that stands.
 */
export async function confirmAlone(orgId: string, till: Till, input: { question: string; version: string; seq?: number }, ctx: ConfirmCtx): Promise<TurnAnswer> {
  const clock = ctx.clock ?? (() => performance.now())
  const arrived = ctx.arrived ?? clock()
  const answerLeft = () => CONFIRM_ANSWER_MS - (clock() - arrived)
  const bounded = <T>(p: Promise<T>): Promise<T> => within(p, answerLeft)
  const now = () => ctx.now ?? Date.now()
  const name = input.question
  const about = { turn: name }
  let deviceIds: string[] = []
  let record: IDesktopRollout | null = null
  const later = (p: Promise<unknown>, what: string) => { p.catch(err => logger.warn({ err, question: name }, `A yes with no turn: ${what} did not complete`)) }
  const giveParts = () => { if (deviceIds.length) later(ctx.parts.takeBack(orgId, deviceIds, name), 'giving its parts back') }
  const undo = async () => {
    giveParts()
    if (!record) return
    const p = Promise.resolve(DesktopRollout.updateOne({ _id: record._id, orgId }, { $pull: { yeses: { name, desktopId: till._id, until: { $ne: NO_END } } }, $inc: { rev: 1 } }).exec())
    later(p, 'ending it')
    await within(p, answerLeft).catch(() => { /* past the deadline: it runs on, and `until` ends the yes besides */ })
  }
  try {
    deviceIds = await bounded(devicesOfTill(orgId, till, cut(answerLeft)))
    const asked = await bounded(DesktopRollout.findOne({ orgId, version: input.version, 'yeses.name': name }).maxTimeMS(cut(answerLeft)).lean<IDesktopRollout>().exec())
    const kept = asked?.yeses.find(y => y.name === name)
    if (kept) {
      // ⚠ Not after its `installing`: the shell had its answer then, and a second installer never runs under one yes.
      if (!same(kept.desktopId, till._id) || yesInstalls(kept)) return no('stale', about)
      if (ms(kept.until) - ms(kept.at) >= TAKE_BACK_MS && ms(kept.until) > now()) return { answer: 'yes', turn: name, version: input.version }
      return no('taken_back', about)
    }
    const sells = await bounded(ctx.sells(AbortSignal.timeout(cut(answerLeft))))
    if (!sells || sells.sells) return no('sells', { ...about, why: whySells(sells) })
    if ((await bounded(ctx.serverOnTrial())) !== false) return no('server_on_trial', about)
    if (!(await bounded(endEarlier(orgId, till, name, input.seq, now(), answerLeft)))) return no('stale', about)
    // Made only for a yes: a version somebody else installs may be one this hub never offered.
    const r = await bounded(recordOf(orgId, input.version))

    // Kept where every process reads it BEFORE a holder is asked for its part: from here nothing new prints.
    record = r
    const at = new Date(now())
    const put = await bounded(DesktopRollout.updateOne(
      { _id: r._id, orgId, 'yeses.name': { $ne: name } },
      { $push: { yeses: { name, desktopId: till._id, deviceIds, at, until: new Date(at.getTime() + RECORD_PART_MS), ...(input.seq === undefined ? {} : { seq: input.seq }) } }, $inc: { rev: 1 } },
    ).maxTimeMS(cut(answerLeft)).exec())
    // The same question raced itself: neither copy ends what the other keeps.
    if (!put.matchedCount) { record = null; return busyNo('kept_yes_met', about) }

    const from = clock()
    const left = () => Math.min(YES_BUDGET_MS - (clock() - from), answerLeft() - SEAL_MS)
    const parts = await within(ctx.parts.give(orgId, deviceIds, name, left), left)
    if (!parts.ok || left() <= 0) {
      await undo()
      if (parts.ok) return busyNo('deadline', about)
      return parts.reason === 'busy' ? busyNo('parts_held', about) : no(parts.reason ?? 'receipt_open', about)
    }
    // #1425 (item 5): a device moved onto the till meanwhile is in no part: no yes.
    const carried = await bounded(Desktop.findOne({ _id: till._id, orgId }, { fiscalDeviceIds: 1 }).maxTimeMS(cut(answerLeft)).lean().exec())
    if (!carried || (carried.fiscalDeviceIds ?? []).some(d => !deviceIds.includes(String(d)))) {
      await undo()
      return busyNo('device_moved', about)
    }
    const sealed = await bounded(DesktopRollout.updateOne(
      { _id: r._id, orgId, yeses: { $elemMatch: { name, desktopId: till._id, until: { $gt: new Date(now()) } } } },
      { $set: { 'yeses.$.until': new Date(at.getTime() + TAKE_BACK_MS) }, $inc: { rev: 1 } },
    ).maxTimeMS(cut(answerLeft)).exec())
    if (!sealed.matchedCount) {
      await undo()
      return busyNo('late_keep', about)
    }
    giveParts()
    return { answer: 'yes', turn: name, version: r.version }
  } catch (e: unknown) {
    if (e instanceof HomeElsewhereError) throw e
    if (record) later(undo(), 'ending it after its deadline')
    if (e instanceof TurnDeadlineError || boundedStepFailed(e)) return busyNo('deadline', about)
    throw e
  }
}

/**
 * The till's word about a yes with no turn: `installing`, `started`, or `give_back`. Null when no yes of this till has
 * that name: the word is then of a turn, or of a question that is over (`takeTurnWord` acknowledges it, acts on nothing,
 * and never acknowledges an `installing`, so no installer goes on under a yes that ended).
 */
export async function takeAloneWord(orgId: string, till: Till, word: TurnWord, at?: number): Promise<WordTaken | null> {
  const now = at ?? Date.now()
  const mine = { name: word.turn, desktopId: till._id }
  const r = await DesktopRollout.findOne({ orgId, yeses: { $elemMatch: mine } }, { yeses: 1, version: 1 }).lean<IDesktopRollout>()
  const y = r?.yeses.find(x => x.name === word.turn && same(x.desktopId, till._id))
  if (!r || !y) return null
  const answer = (ack: boolean, acted: boolean): WordTaken => ({ step: word.step, turn: word.turn, ack, acted })
  if (word.step === 'installing') {
    if (word.version !== r.version) return answer(false, false)
    if (yesInstalls(y)) return answer(true, false)
    // ⚠ Only while it still refuses, by the write itself: past its 2 minutes a receipt may have begun.
    const res = await DesktopRollout.updateOne(
      { _id: r._id, orgId, yeses: { $elemMatch: { ...mine, until: { $gt: new Date(now) } } } },
      { $set: { 'yeses.$.until': NO_END, 'yeses.$.at': new Date(now) }, $inc: { rev: 1 } },
    )
    return answer(res.matchedCount > 0, res.matchedCount > 0)
  }
  // `started` (whatever version came up: the port is the shell's again) and `give_back` end it, and so does a verdict.
  const res = await DesktopRollout.updateOne({ _id: r._id, orgId, yeses: { $elemMatch: mine } }, { $pull: { yeses: mine }, $inc: { rev: 1 } })
  return answer(true, res.matchedCount > 0)
}
