import { randomUUID } from 'node:crypto'
import { Desktop, DesktopRollout, type BackBy, type IDesktopRollout, type IRolloutBackAsk } from 'db/models'
import { mongoose } from 'db/connection'
import { assertHomeIsHere } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { sameVersion } from './till-turn-crash.service.js'
import { leftVersion, operators, stopForBack, whySells } from './till-turn-left.js'
import { RolloutError } from './till-turn-page.service.js'
import { freeTakenBack } from './till-turn-shut.js'
import {
  TAKE_BACK_MS, TRIES, busyNo, clearFree, dropDeviceProof, endTurn, endedOwn, endedTurnOf, forgetAsked, keepWaiting, leftBy, no, ownTurn, recordOf, same,
  setOfFreed, turnFree, turnOf, turnsElsewhere, waitersOf, waitsNoMore, writeIf, type Till, type TurnAnswer, type TurnCtx, type TurnOffer,
} from './till-turn.service.js'
import { meetsMinimum, olderVersion as older, parseVersion } from './version.js'

/**
 * FR-20.128 (B57, step 3): **a way back that is asked**, by a person at the till, by an administrator on the Desktops page, or
 * by a till whose check failed after its turn was given back (row 38). `docs/architecture/the-turn-protocol.md`, "A way back
 * that is asked"; rows 38, 67, 88 and 92 of `updates-without-a-gap.md`.
 *
 * - **It takes a turn as an install does**: one till of the shop at a time, never one that sells; given whatever the
 *   rollout's state is. The turn is on the record of the version the till LEAVES (`turn.back`), at `asked`; its second
 *   question is the way back's (`confirmTurn`: `going_back`, and nothing prints until `started` under the version before).
 * - ⚠ **Never without a failed check of that till, an administrator's ask still open, or a person at it** (`due`).
 * - ⚠ **What brings it stops the rollout of that version, once**: the press as it is first heard, the administrator's ask, the
 *   check that failed. The write that gives the turn stops nothing, so *Release again* holds; no second till takes that version
 *   while the turn is held all the same (`turn_held`, and `readStop`'s `goesBack` on the cloud).
 */

export interface BackAskInput {
  /** The version the till runs and leaves. */
  version: string
  runs?: string
  seq?: number
  back: { id: string; by: BackBy; to: string }
}

/** At most this many presses are remembered on a record, the newest. */
const HEARD_KEPT = 100
/** At most this many asks stay on a record, the newest. */
const ASKS_KEPT = 50

const openAsk = (r: Pick<IDesktopRollout, 'backAsks'> | null | undefined, desktopId: unknown): IRolloutBackAsk | undefined =>
  r?.backAsks?.find(a => !a.endedAt && same(a.desktopId, desktopId))

/** Whether the hub itself knows why this till goes back. A person at the till is the shell's word, and needs nothing here. */
function due(r: IDesktopRollout | null, till: Till, back: BackAskInput['back']): boolean {
  if (back.by === 'person') return true
  if (back.by === 'admin') return openAsk(r, till._id)?.id === back.id
  return !!r?.checks?.some(c => same(c.desktopId, till._id) && c.outcome === 'back' && c.id === back.id && !c.notMade)
}

/** The first question for a way back: a turn to go back in, or why not. A `no` leaves the till no turn at `asked`, as `askTurn`. */
export async function askBackTurn(orgId: string, till: Till, input: BackAskInput, ctx: TurnCtx): Promise<TurnAnswer> {
  const answer = await askedBack(orgId, till, input, ctx)
  if (answer.answer === 'yes' || (answer.answer === 'no' && (answer.reason === 'busy' || answer.reason === 'own_turn'))) return answer
  return (await forgetAsked(orgId, till, input, ctx)) ? answer : busyNo('out_of_tries')
}

async function askedBack(orgId: string, till: Till, input: BackAskInput, ctx: TurnCtx): Promise<TurnAnswer> {
  const now = ctx.now ?? Date.now()
  const { version, back } = input
  // First of all: a till whose reports land nowhere here would hear `busy` for ever, and never where its home is.
  await assertHomeIsHere(orgId)
  if (!sameVersion(input.runs, version) || !parseVersion(back.to)) return no('stale')
  // Its row names another version: its first report under this one is on its way, or it does not run it. No record is made of it.
  if (till.appVersion && !sameVersion(till.appVersion, version)) {
    return due(await DesktopRollout.findOne({ orgId, version }).lean<IDesktopRollout>(), till, back) ? busyNo('before_read') : no('back_not_due')
  }
  const mineAt = await DesktopRollout.findOne({ orgId, 'turn.desktopId': till._id }).lean<IDesktopRollout>()
  // Its own turn of this version, in its check or after a check that failed: it goes back inside it (below).
  const inside = (r: IDesktopRollout | null) => !!r?.turn && !r.turn.legacy && r.version === version && ['started', 'failed'].includes(r.turn.step) && same(r.turn.desktopId, till._id)
  if (!inside(mineAt)) {
    const own = await ownTurn(mineAt, till, input.runs, now)
    if (own && own !== 'ended') return own
  }
  if (!(await freeTakenBack(orgId, till._id, input.seq, now, TAKE_BACK_MS))) return busyNo('before_read')
  const ended = await endedTurnOf(orgId, till)
  if (ended) return ended
  if (mineAt && (await endedOwn(orgId, mineAt, till, input, ctx, now)) === 'older') return busyNo('before_read')

  const read = async () => (back.by === 'person' ? recordOf(orgId, version) : DesktopRollout.findOne({ orgId, version }).lean<IDesktopRollout>())
  for (let i = 0; i < TRIES; i++) {
    const r = await read()
    if (!r || !due(r, till, back)) return no('back_not_due')
    // Under the minimum its own hub would refuse it (row 48): never sent there.
    if (ctx.offer?.minVersion && !meetsMinimum(back.to, ctx.offer.minVersion)) return no('back_below_min')
    // A person's press stops the rollout as the hub hears it, whatever the answer, and once: one released since stays so.
    // An administrator's ask, and a check that failed, stopped it already.
    if (back.by === 'person' && !r.backPresses?.some(p => p.id === back.id)) {
      const press = { id: back.id, desktopId: till._id, at: new Date(now) }
      await writeIf(r, { ...stopForBack(r, 'person', till._id, undefined, now), backPresses: [...(r.backPresses ?? []), press].slice(-HEARD_KEPT) })
      continue
    }
    const t = r.turn
    const elsewhere = await turnsElsewhere(r, now)
    const live = t && !turnFree(t, now) ? t : null
    if (live && same(live.desktopId, till._id)) {
      if (live.back && live.step === 'asked') return { answer: 'yes', turn: live.name, version: r.version }
      if (inside(r)) {
        if (live.step === 'failed') return { answer: 'yes', turn: live.name, version: r.version }
        // Its check is under way, and somebody does not wait for it: the same turn, as after a verdict that failed.
        // `inCheck`: *Not now* returns it to that check; not where it has failed already, its verdict on the way.
        const checkFailed = r.checks?.some(c => same(c.desktopId, till._id) && c.outcome === 'back' && c.turn === live.name)
        const failed = { 'turn.step': 'failed', 'turn.failedAt': new Date(now), 'turn.lastWordAt': new Date(now), 'turn.refusing': false, 'turn.backTo': back.to, 'turn.back': { id: back.id, by: back.by, ...(checkFailed ? {} : { inCheck: true }) } }
        if (await writeIf(r, failed, {}, { 'turn.name': live.name, 'turn.step': 'started' })) return { answer: 'yes', turn: live.name, version: r.version }
        continue
      }
      if (!live.legacy) {
        const mine = await ownTurn(r, till, input.runs, now)
        if (mine && mine !== 'ended') return mine
        const over = await endedOwn(orgId, r, till, input, ctx, now)
        if (over === 'older') return busyNo('before_read')
        // An install's turn of this very version at `asked`: nothing came of it.
        if (!over) await endTurn(r, live.name)
        continue
      }
      // A hold of a shell from before the turn, whose version is in its check: this turn takes its place.
    }
    const holder = (live && !same(live.desktopId, till._id) ? live : null) ?? elsewhere.held?.turn
    if (holder) {
      if (same(holder.desktopId, till._id)) return busyNo('before_read')
      await keepWaiting(r, till._id, 'turn_held', now, true)
      return no('turn_held', { holder: String(holder.desktopId) })
    }
    if ((await ctx.serverOnTrial()) !== false) return no('server_on_trial')
    const sells = await ctx.sells()
    if (!sells || sells.sells) {
      await keepWaiting(r, till._id, 'sells', now, true)
      return no('sells', { why: whySells(sells) })
    }
    const turn = turnOf(till, now, input.runs, { backTo: back.to, back: { id: back.id, by: back.by } })
    const freed = live ? { set: {}, more: {} } : { set: setOfFreed(r, now), more: leftBy(t, now) }
    if ((await clearFree(elsewhere.free, now)) && (await writeIf(r, { turn, ...freed.set }, { ...freed.more, $pull: { waiting: { desktopId: till._id } } }))) {
      await waitsNoMore(r.orgId, till._id)
      logger.info({ orgId, desktopId: String(till._id), version, to: back.to, by: back.by, turn: turn.name }, 'The turn: a till is given its turn to go back')
      return { answer: 'yes', turn: String(turn.name), version: r.version }
    }
  }
  return busyNo('out_of_tries')
}

// ── The administrator's ask (row 92) ───────────────────────────────────────────────────────────

/**
 * An administrator sends a till back from `version`, as the page showed it. Kept on that version's record in the write that
 * stops its rollout. Refused where the till has nothing to go back to: its last report said no version (`wayBackTo`).
 */
export async function askTillBack(
  orgId: string, desktopId: string, input: { version: string; reason: string; userId: string; who?: string }, minVersion: string | null = null, now = Date.now(),
): Promise<{ id: string; to: string; name: string }> {
  const till = mongoose.isValidObjectId(desktopId) ? await Desktop.findOne({ _id: desktopId, orgId, status: 'active' }).lean() : null
  if (!till) throw new RolloutError(404, 'desktop_not_found', 'Desktop not found')
  if (!sameVersion(till.appVersion, input.version)) {
    throw new RolloutError(409, 'till_moved', `This till runs another version than ${input.version} now. Look at the list again.`)
  }
  const to = till.lastPresence?.wayBackTo
  if (!to) throw new RolloutError(409, 'no_way_back', 'This till keeps no version to go back to. Install the version you want on it by hand.')
  if (minVersion && !meetsMinimum(to, minVersion)) {
    throw new RolloutError(409, 'back_below_min', `The version this till keeps (${to}) is below the oldest one this server accepts, so it could not sign in with it.`)
  }
  const version = String(till.appVersion)
  for (let i = 0; i < TRIES; i++) {
    const r = await recordOf(orgId, version)
    if (openAsk(r, till._id)) throw new RolloutError(409, 'already_asked', 'This till was asked to go back already. It goes when it is free.')
    const ask: IRolloutBackAsk = { id: randomUUID(), desktopId: till._id, userId: input.userId, ...(input.who ? { who: input.who } : {}), reason: input.reason, at: new Date(now) }
    // The till's earlier ones go, but the last its shell may still be told to drop.
    const untold = (r.backAsks ?? []).filter(a => same(a.desktopId, till._id) && undropped(a)).slice(-1)
    const asks = [...(r.backAsks ?? []).filter(a => !same(a.desktopId, till._id)), ...untold, ask].slice(-ASKS_KEPT)
    if (await writeIf(r, { backAsks: asks, ...stopForBack(r, 'admin', till._id, input.who, now) })) return { id: ask.id, to, name: till.name }
  }
  throw new RolloutError(409, 'rollout_changed', 'Nothing was asked: the rollout was changing at that moment. Try again.')
}

/** Ended by an administrator's hand, and its shell has not said that it dropped it. */
const undropped = (a: IRolloutBackAsk): boolean => (a.ended === 'withdrawn' || a.ended === 'released') && !a.droppedAt

/**
 * An administrator takes an open ask back, by its id: until its turn is given, which the till may be going back in. The one write
 * wins only on the record as read, so of a withdrawal and the write that gives the turn one alone lands.
 */
export async function withdrawBackAsk(orgId: string, desktopId: string, input: { id: string; who?: string }, now = Date.now()): Promise<{ version: string }> {
  for (let i = 0; i < TRIES; i++) {
    const r = mongoose.isValidObjectId(desktopId)
      ? await DesktopRollout.findOne({ orgId, backAsks: { $elemMatch: { id: input.id, desktopId: new mongoose.Types.ObjectId(desktopId) } } }).lean<IDesktopRollout>()
      : null
    if (!r || openAsk(r, desktopId)?.id !== input.id) throw new RolloutError(409, 'ask_over', 'This till is not asked to go back any more. Look at the rollout again.')
    if (r.turn?.back?.id === input.id && !turnFree(r.turn, now)) {
      throw new RolloutError(409, 'back_turn_given', 'The till has its turn to go back already, so the ask can no longer be withdrawn.')
    }
    const backAsks = r.backAsks!.map(a => (a.id === input.id ? { ...a, endedAt: new Date(now), ended: 'withdrawn' as const, ...(input.who ? { endedBy: input.who } : {}) } : a))
    if (await writeIf(r, { backAsks })) return { version: r.version }
  }
  throw new RolloutError(409, 'rollout_changed', 'Nothing was withdrawn: the rollout was changing at that moment. Try again.')
}

/**
 * What a till's socket says of the administrators' asks: the open one its shell has not acknowledged (never to what version),
 * and those it took that an administrator has ended since (`withdrawn`), until it says that it dropped them.
 */
export async function unheardBackAsks(orgId: string, desktopId: string): Promise<{ ask: { id: string; from: string } | null; withdrawn: string[] }> {
  if (!mongoose.isValidObjectId(desktopId)) return { ask: null, withdrawn: [] }
  const its = { desktopId: new mongoose.Types.ObjectId(desktopId) }
  const rows = await DesktopRollout.find({
    orgId,
    $or: [
      { backAsks: { $elemMatch: { ...its, takenAt: null, endedAt: null } } },
      { backAsks: { $elemMatch: { ...its, takenAt: { $ne: null }, droppedAt: null, ended: { $in: ['withdrawn', 'released'] } } } },
    ],
  }, { version: 1, backAsks: 1 }).lean<IDesktopRollout[]>()
  const mine = rows.flatMap(r => (r.backAsks ?? []).filter(a => same(a.desktopId, desktopId)).map(a => ({ a, from: r.version })))
  const open = mine.find(({ a }) => !a.takenAt && !a.endedAt)
  return { ask: open ? { id: open.a.id, from: open.from } : null, withdrawn: mine.filter(({ a }) => a.takenAt && undropped(a)).map(({ a }) => a.id) }
}

/** The tills whose shells are to drop an ask to go back from this version, for the sockets this process holds. */
export async function toldToDrop(orgId: string, version: string): Promise<string[]> {
  const r = await DesktopRollout.findOne({ orgId, version }, { backAsks: 1 }).lean<IDesktopRollout>()
  return (r?.backAsks ?? []).filter(a => a.takenAt && undropped(a)).map(a => String(a.desktopId))
}

const ANSWERS = new Set(['taken', 'other_version', 'cannot', 'withdrawn'])
export interface BackAskHeard { id: string; answer: 'taken' | 'other_version' | 'cannot' | 'withdrawn'; reason?: string }

/** The shell's answer to an ask, or null where this hub cannot read it: never a reason to refuse the report that carries it. */
export function normalizeBackAskHeard(raw: unknown): BackAskHeard | null {
  const x = raw as { id?: unknown; answer?: unknown; reason?: unknown } | null | undefined
  if (typeof x?.id !== 'string' || !x.id || x.id.length > 64 || !ANSWERS.has(x.answer as string)) return null
  return { id: x.id, answer: x.answer as BackAskHeard['answer'], ...(typeof x.reason === 'string' && x.reason ? { reason: x.reason.slice(0, 40) } : {}) }
}

/**
 * The shell's answer kept. One of an ask that is over, or that this hub does not know, changes nothing; but of one ended by an
 * administrator: `taken` (its answer was on its way) has the socket tell it, any other says that it holds that ask no more.
 */
export async function takeBackAskHeard(orgId: string, till: Till, heard: BackAskHeard, now = Date.now()): Promise<void> {
  const ended = { id: heard.id, desktopId: till._id, droppedAt: null, ended: { $in: ['withdrawn', 'released'] } }
  const mark = heard.answer === 'taken' ? 'takenAt' : 'droppedAt'
  await DesktopRollout.updateOne({ orgId, backAsks: { $elemMatch: { ...ended, [mark]: null } } }, { $set: { [`backAsks.$.${mark}`]: new Date(now) }, $inc: { rev: 1 } })
  if (heard.answer === 'withdrawn') return
  const over = heard.answer !== 'taken'
  await DesktopRollout.updateOne(
    { orgId, backAsks: { $elemMatch: { id: heard.id, desktopId: till._id, endedAt: null, ...(over ? {} : { takenAt: null }) } } },
    {
      $set: {
        'backAsks.$.takenAt': new Date(now),
        ...(over ? { 'backAsks.$.endedAt': new Date(now), 'backAsks.$.ended': heard.answer, ...(heard.reason ? { 'backAsks.$.why': heard.reason } : {}) } : {}),
      },
      $inc: { rev: 1 },
    },
  )
}

// ── A till that reports another version ────────────────────────────────────────────────────────

export interface LeftReport {
  runs: string
  /** What its row said before this report. */
  was?: string
  /** This report carries a word of a turn: that word says what became of it, and only what it left behind is mended here. */
  word?: boolean
  /** This report says that `was` crash-looped (`till-turn-crash.service.ts` has it). */
  crashed?: boolean
}

/**
 * A report of a version OLDER than one the till passed, was checked under or ran until now, with no turn of its that says why
 * (row 88: a person went back at a till whose server did not answer): the rollout of the version it left stops, and the till
 * counts there no more. An administrator's ask ends with it, also where the till moved on to a newer version (row 92).
 * ⚠ Not while it holds a turn of that version: the word it owes ends that, or `noteWentBack`. A turn to go back at `asked`
 * and a hold of a shell from before the turn owe none, and end here. Returns the tills to tell.
 * ⚠ Never for a copy that came late (row 93): the caller leaves that to the till's next report, which finds `was` kept on the
 * row (`lastPresence.leftVersion`), also where a process stopped before this ran. Taken off the row here, last.
 */
export async function noteLeft(orgId: string, till: Till, said: LeftReport, offer: TurnOffer | null, now = Date.now()): Promise<string[]> {
  if (!parseVersion(said.runs)) return []
  const movedFrom = !said.word && !said.crashed && older(said.runs, said.was) ? said.was : undefined
  if (movedFrom && sameVersion(offer?.version, movedFrom)) await recordOf(orgId, offer!.version)
  const its = { desktopId: till._id }
  const rows = await DesktopRollout.find({
    orgId,
    $or: [
      { backAsks: { $elemMatch: { ...its, endedAt: null } } }, { 'backNotMade.desktopId': till._id }, { 'passed.desktopId': till._id }, { checks: { $elemMatch: { ...its, outcome: { $in: ['held', 'printer_owed'] }, goneOn: { $ne: true } } } },
      ...(movedFrom ? [{ version: movedFrom }] : []),
    ],
  }).sort({ createdAt: -1 }).limit(10).lean<IDesktopRollout[]>()
  const tell: string[] = []
  for (const row of rows) {
    if (sameVersion(row.version, said.runs)) continue
    let r: IDesktopRollout | null = row
    for (let i = 0; r && i < TRIES; i++) {
      const back = older(said.runs, r.version)
      const ask = openAsk(r, till._id)
      const t = r.turn && same(r.turn.desktopId, till._id) ? r.turn : null
      const idle = !!t && (!!t.legacy || (!!t.back && t.step === 'asked'))
      const owes = !!t && !turnFree(t, now) && !idle
      const left = back && !owes && (listed(r, till._id) || (movedFrom !== undefined && sameVersion(r.version, movedFrom)))
      const missed = !!r.backNotMade?.some(x => same(x.desktopId, till._id))
      if (!ask && !left && !missed) break
      const set: Record<string, unknown> = ask ? { backAsks: r.backAsks!.map(a => (a.id === ask.id ? { ...a, endedAt: new Date(now), ended: back ? 'back' : 'moved' } : a)) } : {}
      if (missed) set.backNotMade = r.backNotMade!.filter(x => !same(x.desktopId, till._id))
      let more: Record<string, unknown> = {}
      const by = ask ? 'admin' : 'unsaid'
      if (left) {
        const gone = leftVersion(r, till._id, `back_${by}`, now)
        Object.assign(set, gone.set, said.crashed ? {} : stopForBack(r, by, till._id, ask?.who, now), idle ? { turn: null } : {})
        more = operators(gone.push, gone.pull)
      }
      if (await writeIf(r, set, more)) {
        if (left) {
          await dropDeviceProof({ _id: r._id, orgId: r.orgId, 'printerProof.desktopId': till._id, 'passed.desktopId': { $ne: till._id } })
          logger.warn({ orgId, desktopId: String(till._id), version: r.version, runs: said.runs, by }, 'The turn: a till runs the version before again; the rollout of the one it left is stopped')
          if (idle) tell.push(...(await waitersOf(r.orgId, till._id)))
        }
        break
      }
      r = await DesktopRollout.findOne({ _id: r._id, orgId }).lean<IDesktopRollout>()
    }
  }
  if (said.was && older(said.runs, said.was)) await Desktop.updateOne({ _id: till._id, orgId, 'lastPresence.leftVersion': said.was }, { $unset: { 'lastPresence.leftVersion': '' } })
  return [...new Set(tell)]
}

/** Whether the record still counts the till as one that runs its version: passed, or with a check that nobody settled. */
const listed = (r: IDesktopRollout, id: unknown): boolean =>
  r.passed.some(p => same(p.desktopId, id)) || !!r.checks?.some(c => same(c.desktopId, id) && (c.outcome === 'held' || c.outcome === 'printer_owed') && !c.goneOn)
