import { randomUUID } from 'node:crypto'
import { Desktop, DesktopRollout, type IDesktopRollout, type IRolloutTurn } from 'db/models'
import { mongoose } from 'db/connection'
import { logger } from '../../logger/logger.js'
import { isUpgrade, meetsMinimum } from './version'
import type { TillSells, TillSellsReason } from './till-sells.service'
import { keepCrash, sameEvent, stopFor } from './till-turn-crashes'
import { LEGACY_TRIAL_MS, checksOf, isHeld, isStopped, readStop, silentCheck } from './till-turn-stop'
import { backAfterItsTurn, checkGoesOn, givenBack, leftVersion, notMade, operators, stopForWord } from './till-turn-left'
import { releaseAlone } from './till-yes-end'

export { LEGACY_TRIAL_MS }
import { deviceTillTookIt, keepShut, legacyTook, shutByYes, tookAfter, tookAfterEnd, freeTakenBack, lateNotMade, olderThanYes, type WordMade } from './till-turn-shut'

/**
 * #1287, "The turn" (FR-20 B56, `docs/architecture/updates-without-a-gap.md`, "When a till installs" and "One till at a
 * time"): the tills of a shop install one at a time, and never on a till that sells. The hub's side of it.
 *
 * - **The rollout's record** (`DesktopRollout`, one per org and version) keeps who holds the turn, the step, the yes
 *   that refuses the holder's printing, and which tills passed and failed. Only the org's home writes it (the write
 *   guard refuses it elsewhere: the route answers `home_elsewhere`).
 * - **The turn is one write that one till wins** (row 47): a compare-and-set on `rev`.
 * - **One turn per org, whatever its version** (mend 2, F1): every way to take a turn (ask, the manifest of a shell from
 *   before the turn, the cloud's at its start) refuses while any record of the org keeps a turn that is not free, and
 *   clears a free one from its record before it writes its own; the unique `one_turn_per_org` over the records that keep a
 *   turn makes one of two takes of two versions lose (`writeIf` reads the clash as a lost compare-and-set).
 * - **Ask** (the first question): yes only when no other till holds the turn, the rollout is not stopped, the order
 *   lets this till go (the admin's first till; a till below the manifest's minimum before the others, still alone),
 *   the first till has its way back kept, a till with a device waits for a printer that answered under the version once
 *   a till with a device took it, the server is not on its own trial (`underWatch`), and the till does not sell.
 * - **Confirm** (the second question, after the notice; `till-turn-confirm.service.ts`): the till's own answer again,
 *   and each device's part of the yes from the process that holds it, given in the same step in which its turn shows no
 *   receipt open (`fiscal/device-turn.ts#giveYesPart`); then the record keeps the yes, and the refusal begins. A part
 *   lives 15 s by itself (`YES_PART_MS`): the whole confirm, from before the first part to the record's write, runs
 *   inside one budget well inside it (`YES_BUDGET_MS`, mend 3, F1), and a yes kept after it is ended and answered
 *   `busy`.
 * - **The holder's words** (on `PUT /api/desktop/v1/self`): `installing` (acknowledged only to the holder, and only
 *   while its turn is not taken back), `started`, the verdict, and the turn given back. Every word names the turn, and
 *   all but the last the version: a word of an earlier turn, or of a version the turn has left, is acknowledged and
 *   acted on in nothing, but that a verdict is kept under the version it names (row 90).
 * - **Taken back** after 2 minutes without a word, only while `installing` is not acknowledged (rows 78, 89): read so
 *   by everyone (`turnFree`), and written so by the next write.
 * - **A shell from before the turn** asks for the manifest and never for a turn: the manifest route gives it the turn
 *   by its request, holds it from the last request answered with the version until the till reports it, 20 minutes at
 *   most, and answers 204 while another till holds the turn (row 71).
 * - **The cloud** gives a till registered there its turn only when its shell asks at its start; a shell that cannot
 *   install at its start is answered as by a hub from before the turn (`no_turn`), and installs as built (row 40), but
 *   while the rollout is stopped (#1501: `stopped`, and 204 to the manifest of a shell from before the turn).
 *
 * ⚠ Everything here is the hub's own: the turn's name is a random id, never a moment of the till's clock.
 */

/** The turn taken back after this long without a word, while `installing` is not acknowledged (rows 78, 89). */
export const TAKE_BACK_MS = 120_000
/** A shell from before the turn: the turn held for it from its last manifest answered with the version (row 71). */
export const LEGACY_HOLD_MS = 20 * 60_000
/** A shell from before the turn passes this long after it reported the version, when that version makes no check. */
export const LEGACY_PASS_MS = 5 * 60_000
/**
 * The Desktops page says a holder has gone silent after this (row 41), and only then may an admin go on without it:
 * 15 minutes from its install at `installing` or `going_back`, from its `started` at `started`. The gate waits as
 * long from an install.
 */
export const SILENT_AFTER_INSTALL_MS = 15 * 60_000
/** A till told to wait asks again after this, or at once on the hub's `desktop:update`. */
export const ASK_AGAIN_SEC = 60
/** A till seen this recently counts as there, for the order (the presence's own limit). */
const THERE_MS = 90_000
/** A compare-and-set that lost reads again, this many times at most. */
export const TRIES = 4
/**
 * B56 mend 3 (F1): the second question's budget, from before the first device's part to the record's write that keeps
 * the yes. Each read, hop and the write is bounded by what is left of it, and a yes whose write came back after it is
 * ended and answered `busy`: every part was alive when the record kept it. Well inside a part's own life
 * (`fiscal/device-turn.ts#YES_PART_MS`, 15 s), which counts from a moment after this budget began; and short enough
 * that the answer reaches a shell inside the 10 seconds it waits for its turn's question (the page's row 88).
 */
export const YES_BUDGET_MS = 7_000
/**
 * B56 mend 3 (F2): a holder heard from (its report, its heartbeat, its socket) this recently, still on the version it
 * installs from, is not silent, whatever the time since its install.
 */
export const HEARD_MS = 90_000

export type TurnRefusalCode =
  | 'not_offered' | 'stopped' | 'passed' | 'turn_held' | 'first_till' | 'below_min_first' | 'way_back_needed'
  | 'printer_unproven' | 'server_on_trial' | 'sells' | 'receipt_open' | 'stale' | 'taken_back' | 'cloud_at_start'
  | 'home_elsewhere' | 'busy' | 'runs_version' | 'own_turn' | 'turn_ended' | 'held' | 'back_not_due' | 'back_below_min'

export type TurnAnswer =
  /** `notMade`: at a way back's second question: this hub knows the word `back_not_made`. */
  | { answer: 'yes'; turn: string; version: string; notMade?: true }
  | { answer: 'no'; reason: TurnRefusalCode; why?: (TillSellsReason | 'unknown')[]; holder?: string; retryAfterSec: number; turn?: string }
  /** #1434 (item 1): the till's own turn, by its name, version and step: the shell says the word that ends it. */
  | { answer: 'no'; reason: 'own_turn'; turn: string; version: string; step: IRolloutTurn['step']; legacy?: true; backTo?: string; retryAfterSec: 0 }
  /** #1434 mend 4 (ruling 1): a turn of its own the hub ended while it refused, by its name: no new turn until its word. */
  | { answer: 'no'; reason: 'turn_ended'; turn: string; version: string; retryAfterSec: number }
  /** No turn is given here: the shell installs under the rules as built (a cloud and a shell from before B58). */
  | { answer: 'no_turn' }

export interface TurnOffer { version: string; minVersion: string | null }

/** `runs` (#1427 mend 1): the version the shell says it runs now; absent from an older shell. */
export interface AskInput { version: string; wayBack?: boolean; atStart?: boolean; startInstall?: boolean; runs?: string; /** #1540: the question's number (`olderThanYes`). */ seq?: number }

export interface TurnCtx {
  offer: TurnOffer | null
  cloud: boolean
  /** Whether the server is on its own trial now: true, false, or null when it cannot say (read as on trial). */
  serverOnTrial: () => Promise<boolean | null>
  /** Does the till sell. `signal`: the confirm's deadline (#1425), which its hops to the devices' processes obey. */
  sells: (signal?: AbortSignal) => Promise<TillSells | null>
  /** #1427 mend 1: the parts of a yes ended at an ask, given back by their name (`yesParts.takeBack`), not waited for. */
  takeBack?: (orgId: string, deviceIds: string[], name: string) => Promise<void>
  now?: number
}

export type Till = { _id: unknown; orgId: unknown; fiscalDeviceIds?: unknown[]; appVersion?: string }

const ms = (d: Date | string | number | null | undefined): number => (d == null ? 0 : new Date(d).getTime())
export const no = (reason: TurnRefusalCode, more: { why?: (TillSellsReason | 'unknown')[]; holder?: string; turn?: string } = {}): TurnAnswer =>
  ({ answer: 'no', reason, retryAfterSec: ASK_AGAIN_SEC, ...more })

/**
 * #1427 mend 1: the ways a turn's question answers `busy`. After the first three the till's devices may stay refused
 * until it asks again (a yes kept or sealed whose end may not have landed), and its ask ends its own turn; after the
 * others nothing of this question refuses them.
 */
export type BusyPath =
  | 'deadline' | 'late_keep' | 'kept_yes_met'
  | 'parts_held' | 'device_moved' | 'ended_meanwhile' | 'out_of_tries' | 'before_read'
/** A `busy` after which nothing of the question refuses: asked again after this, so a shell never loops its notice. */
export const BUSY_AGAIN_SEC = 10
const BUSY_WAIT: Record<BusyPath, number> = {
  deadline: 0, late_keep: 0, kept_yes_met: 0,
  parts_held: BUSY_AGAIN_SEC, device_moved: BUSY_AGAIN_SEC, ended_meanwhile: BUSY_AGAIN_SEC, out_of_tries: BUSY_AGAIN_SEC, before_read: BUSY_AGAIN_SEC,
}
/**
 * #1427 mend 1: when a `busy` is asked again, by its path: 0 (at once) where the till's devices may stay refused.
 * #1434 (N2): and 0 whatever the path when the turn's end it began may not have landed (`ended` false): a yes kept,
 * or a part in the record, may still refuse until the till's next ask ends its own turn.
 */
export function busyWait(path: BusyPath, ended = true): number {
  return ended ? BUSY_WAIT[path] : 0
}
/** A `busy`, named by its path, with its wait. */
export const busyNo = (path: BusyPath, more: { turn?: string } = {}, ended = true): TurnAnswer =>
  ({ ...no('busy', more), retryAfterSec: busyWait(path, ended) } as TurnAnswer)
export const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b)

// ── Reading the record ─────────────────────────────────────────────────────────────────────────

/** Whether the turn is free now, by the rules everyone reads it by: none, taken back, or a legacy hold run out. */
export function turnFree(turn: IRolloutTurn | null | undefined, now: number): boolean {
  if (!turn) return true
  if (turn.legacy) {
    if (turn.step === 'asked') return now > ms(turn.legacyUntil)
    // Reported the version: it passes after 5 minutes. FR-20.128: one that said its check is under way has 16, and then holds (`silentCheck`).
    return turn.step === 'started' && now - ms(turn.startedAt) >= (turn.checking ? LEGACY_TRIAL_MS : LEGACY_PASS_MS)
  }
  if (turn.step === 'asked' || turn.step === 'confirmed') return now - ms(turn.lastWordAt) > TAKE_BACK_MS
  return false
}

/** #1540: no word of the turn for longer than the 2 minutes, at whatever step. */
export const turnQuiet = (turn: IRolloutTurn, now: number): boolean => now - ms(turn.lastWordAt) > TAKE_BACK_MS

/**
 * Whether the holder's printing is refused now: from the yes at its second question until `started`, and from the yes
 * at its way back's own second question (`going_back`) until `started` under the version it went back to (#1434 mend
 * 2: a way back counts as an install, and asks as one; at `failed` nothing is refused yet), or the turn's end. #1540: a
 * SEALED yes refuses past its 2 minutes too, until the till is heard: its shell may still keep the printer shut.
 */
export function turnRefuses(turn: IRolloutTurn | null | undefined, now: number): boolean {
  return shutByYes(turn) || !!turn?.refusing && (turn.step === 'confirmed' || turn.step === 'installing' || turn.step === 'going_back') && !turnFree(turn, now)
}

/**
 * When the holder's install began, for the gate and for its silence: its `installing`; at `failed` the verdict that
 * failed, and at `going_back` the way back's yes (mend 3, F4: a way back counts as an install, timed afresh; #1434 mend
 * 2: from its own yes).
 */
export function installBegan(turn: IRolloutTurn): number {
  if (turn.step === 'failed') return ms(turn.failedAt) || ms(turn.wayBackAt) || ms(turn.startedAt) || ms(turn.since)
  if (turn.step === 'going_back') return ms(turn.wayBackAt) || ms(turn.failedAt) || ms(turn.installingAt) || ms(turn.startedAt) || ms(turn.since)
  return ms(turn.installingAt) || ms(turn.startedAt) || ms(turn.since)
}

/** What `holderHeard` reads of the holder's own row. */
export type HeardRow = { lastSeenAt?: Date | string | null; appVersion?: string | null } | null | undefined

/**
 * Whether the holder is heard from on the version it installs FROM (mend 3, F2): its row was seen within `HEARD_MS`
 * (a report, a heartbeat, its socket: `lastSeenAt`), running that version. At `installing` that is the version it ran
 * when it took the turn; at `failed` and `going_back` the turn's version, which it goes back from. A till heard under
 * the new version without saying `started` (row 88: it cannot reach its server's check) is not heard so, and stays
 * silent.
 */
export function holderHeard(turn: IRolloutTurn | null | undefined, version: string, row: HeardRow, now: number): boolean {
  if (!turn || !row || !row.lastSeenAt || now - ms(row.lastSeenAt) > HEARD_MS) return false
  const runs = row.appVersion ?? null
  if (turn.step === 'going_back' || turn.step === 'failed') return runs === version
  if (turn.step === 'installing') return turn.from ? runs === turn.from : runs !== version
  return false
}

/**
 * Whether the holder has gone silent (row 41, mend 2, F2 and F4; mend 3, F2 and F4): at `installing` for more than 15
 * minutes since its install, or at `going_back` since its way back began (the verdict that failed), and not heard from
 * on the version it installs from within 90 seconds (`heard`, by `holderHeard`); or at `started` for more than 15
 * minutes since it said so. Only then may an admin go on without it. A turn not begun is taken back by itself (2
 * minutes), a legacy hold runs out by itself (20 minutes).
 */
export function holderSilent(turn: IRolloutTurn | null | undefined, now: number, heard = false): boolean {
  if (!turn || turnFree(turn, now)) return false
  if (turn.step === 'installing' || turn.step === 'failed' || turn.step === 'going_back') return !heard && now - installBegan(turn) > SILENT_AFTER_INSTALL_MS
  if (turn.step === 'started') return now - ms(turn.startedAt) > SILENT_AFTER_INSTALL_MS
  return false
}

/** The filter of a record whose turn refuses now, the same rule as `turnRefuses`, for a query. */
function refusingFilter(now: number, device = true): Record<string, unknown> {
  return {
    'turn.refusing': true,
    $or: [{ 'turn.step': { $in: ['installing', 'going_back'] } }, ...(device ? [{ 'turn.step': 'confirmed', 'turn.sealed': true }] : []), { 'turn.step': 'confirmed', 'turn.lastWordAt': { $gte: new Date(now - TAKE_BACK_MS) } }],
  }
}

/** The name of the turn or the yes that refuses the device now, one only being asked for included, or null. */
export async function deviceRefusedBy(deviceId: string, now = Date.now(), maxTimeMS?: number): Promise<string | null> {
  const r = await deviceRefusal(deviceId, now, maxTimeMS)
  return r && (typeof r === 'string' ? r : r.asking)
}

/** Whether the hub has said this yes: it stands for its 2 minutes from then. Before, it stands for a part's life (`RECORD_PART_MS`). */
export const yesSaid = (y: { at: Date | string; until: Date | string }): boolean => ms(y.until) - ms(y.at) >= TAKE_BACK_MS

/**
 * What refuses the device now, by the record every process reads: the name of a turn or a yes, `asking` where a yes is
 * asked for and not said (#1845), or null. By the device alone, across orgs: the device's turn knows no org, and a
 * device id is one device.
 */
export async function deviceRefusal(deviceId: string, now = Date.now(), maxTimeMS?: number): Promise<string | { asking: string } | null> {
  const q = DesktopRollout.findOne(
    {
      $or: [
        { 'turn.deviceIds': deviceId, ...refusingFilter(now) },
        // #1425 (item 3): the part of a yes being asked for, kept where every process reads it.
        { 'turn.parts': { $elemMatch: { deviceIds: deviceId, until: { $gt: new Date(now) } } } },
        { yeses: { $elemMatch: { deviceIds: deviceId, until: { $gt: new Date(now) } } } },
        // A till gone on without while refused: refused until it speaks again (row 41, mend 2, N3).
        { silentRefused: { $elemMatch: { deviceIds: deviceId } } },
      ],
    },
    { turn: 1, yeses: 1, silentRefused: 1 },
  )
  // #1434 (N6): the device's turn bounds its read (`fiscal/device-turn.ts#REFUSAL_READ_MS`).
  if (maxTimeMS) q.maxTimeMS(maxTimeMS)
  const r = await q.lean()
  if (!r) return null
  if (r.turn?.deviceIds?.includes(deviceId) && turnRefuses(r.turn, now)) return r.turn.name
  if (r.turn?.parts?.some(p => p.deviceIds.includes(deviceId) && ms(p.until) > now)) return { asking: r.turn.name }
  const y = r.yeses?.find(x => x.deviceIds.includes(deviceId) && ms(x.until) > now)
  if (y) return yesSaid(y) ? y.name : { asking: y.name }
  return r.silentRefused?.find(x => x.deviceIds.includes(deviceId))?.name ?? 'yes'
}

/** Whether a door refuses: the device the request prints on, or the till whose token it carries, is in its update. */
export async function tillRefusedBy(orgId: string, who: { deviceId?: string; desktopId?: string }, now = Date.now()): Promise<string | null> {
  const ors: Record<string, unknown>[] = []
  if (who.deviceId) {
    ors.push({ 'turn.deviceIds': who.deviceId, ...refusingFilter(now) })
    ors.push({ 'turn.parts': { $elemMatch: { deviceIds: who.deviceId, until: { $gt: new Date(now) } } } })
    ors.push({ yeses: { $elemMatch: { deviceIds: who.deviceId, until: { $gt: new Date(now) } } } })
    ors.push({ silentRefused: { $elemMatch: { deviceIds: who.deviceId } } })
  }
  if (who.desktopId) {
    ors.push({ 'turn.desktopId': who.desktopId, ...refusingFilter(now, false) })
    ors.push({ yeses: { $elemMatch: { desktopId: who.desktopId, until: { $gt: new Date(now) } } } })
    ors.push({ silentRefused: { $elemMatch: { desktopId: who.desktopId, takenBack: { $ne: true } } } })
  }
  if (!ors.length) return null
  const r = await DesktopRollout.findOne({ orgId, $or: ors }, { turn: 1 }).lean()
  return r ? r.turn?.name ?? 'yes' : null
}

// ── The record ─────────────────────────────────────────────────────────────────────────────────

/** The org's record of the version, made by the first that needs it (the unique index keeps one). */
export async function recordOf(orgId: string, version: string): Promise<IDesktopRollout> {
  const found = await DesktopRollout.findOne({ orgId, version }).lean<IDesktopRollout>()
  if (found) return found
  try {
    await DesktopRollout.create({ orgId, version })
  } catch (e: unknown) {
    // Another process made it first: one record, read below.
    if ((e as { code?: number })?.code !== 11000) throw e
  }
  const made = await DesktopRollout.findOne({ orgId, version }).lean<IDesktopRollout>()
  if (!made) throw new Error('The rollout record could not be read back')
  return made
}

/**
 * One write that wins only on the record as it was read (`rev`). A turn written while another record of the org keeps
 * one clashes on the unique `one_turn_per_org` (F1): lost, as a compare-and-set that lost, and the caller reads again.
 */
export async function writeIf(
  r: IDesktopRollout, set: Record<string, unknown>, more: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, maxTimeMS?: number,
): Promise<boolean> {
  try {
    const q = DesktopRollout.updateOne(
      { _id: r._id, orgId: r.orgId, rev: r.rev, ...extra },
      { $set: { ...set }, $inc: { rev: 1 }, ...more },
    )
    // Mend 3 (F1): the confirm's write is bounded by what is left of its budget.
    if (maxTimeMS) q.maxTimeMS(maxTimeMS)
    const res = await q
    return res.matchedCount > 0
  } catch (e: unknown) {
    if ((e as { code?: number })?.code === 11000) return false
    throw e
  }
}

/** The tills told to wait on any of the org's records, but one: told at once when the turn is free. */
export async function waitersOf(orgId: unknown, except?: unknown): Promise<string[]> {
  const rows = await DesktopRollout.find({ orgId, 'waiting.0': { $exists: true } }, { waiting: 1 }).lean<IDesktopRollout[]>()
  return [...new Set(rows.flatMap(x => x.waiting.map(w => String(w.desktopId))))].filter(id => !same(id, except))
}

/**
 * F1: the org's turn kept on a record other than `r`: the one that is held, and the free ones, which are cleared before
 * `r` takes a turn (a free turn still keeps its record in the unique `one_turn_per_org`).
 */
export async function turnsElsewhere(r: IDesktopRollout, now: number): Promise<{ held: IDesktopRollout | null; free: IDesktopRollout[] }> {
  const rows = await DesktopRollout.find({ orgId: r.orgId, _id: { $ne: r._id }, 'turn.name': { $exists: true } }).lean<IDesktopRollout[]>()
  return { held: rows.find(x => !turnFree(x.turn, now)) ?? null, free: rows.filter(x => turnFree(x.turn, now)) }
}

/** The free turns of other records cleared, each on its record as read: false when one changed meanwhile. */
export async function clearFree(rows: IDesktopRollout[], now: number): Promise<boolean> {
  for (const x of rows) {
    if (!(await writeIf(x, { turn: null, ...setOfFreed(x, now) }, leftBy(x.turn, now), { 'turn.name': x.turn?.name }))) return false
  }
  return true
}

/** A till that took a turn waits nowhere else. */
export async function waitsNoMore(orgId: unknown, desktopId: unknown): Promise<void> {
  await DesktopRollout.updateMany({ orgId, 'waiting.desktopId': desktopId }, { $pull: { waiting: { desktopId } } })
}

/**
 * The till told to wait, kept so that it is told at once when the turn is free. #1476 mend 3 (ruling 1): a till already
 * waiting keeps the LATEST answer it was told, its reason and its time: one that first waited `turn_held` and was later
 * told `printer_unproven` is kept as `printer_unproven`, so the proof that lifts that hold tells it at once
 * (`provePrinterByDevice` tells only the `printer_unproven` waiters). Moves no `rev`, as before.
 */
export async function keepWaiting(r: IDesktopRollout, desktopId: unknown, reason: string, now: number, back = false): Promise<void> {
  const at = { _id: r._id, orgId: r.orgId }
  const latest = () => DesktopRollout.updateOne(
    { ...at, 'waiting.desktopId': desktopId },
    { $set: { 'waiting.$.reason': reason, 'waiting.$.since': new Date(now), 'waiting.$.back': back } },
  )
  if ((await latest()).matchedCount) return
  const added = await DesktopRollout.updateOne(
    { ...at, 'waiting.desktopId': { $ne: desktopId } },
    { $push: { waiting: { desktopId, since: new Date(now), reason, back } } },
  )
  // Pushed by another ask of the same till meanwhile: this answer is the latest.
  if (!added.matchedCount) await latest()
}

export const listed = (list: Array<{ desktopId: unknown }> | undefined, id: unknown) => !!list?.some(t => same(t.desktopId, id))

/** FR-20.128: the till runs the version, proven but for its printer: it is done with its turn, and proves no printer. */
export const owesPrinter = (r: Pick<IDesktopRollout, 'checks'>, id: unknown) => !!r.checks?.some(c => c.outcome === 'printer_owed' && same(c.desktopId, id))

/** The order's word on this till: null when it may go now, else why it waits. #1672: a till that went back is waited for no more. */
async function orderSays(r: IDesktopRollout, till: Till, offer: TurnOffer, now: number): Promise<TurnRefusalCode | null> {
  if (r.firstTillId && !same(r.firstTillId, till._id) && !listed(r.passed, r.firstTillId) && !listed(r.skipped, r.firstTillId) && !owesPrinter(r, r.firstTillId)) return 'first_till'
  // A till below the manifest's minimum goes before the others (FR-14.29), and still alone: while one is there.
  if (offer.minVersion && meetsMinimum(till.appVersion, offer.minVersion)) {
    const below = await Desktop.find(
      { orgId: r.orgId, status: 'active', _id: { $ne: till._id }, lastSeenAt: { $gte: new Date(now - THERE_MS) } },
      { appVersion: 1 },
    ).lean()
    const done = [...r.passed, ...r.skipped, ...r.failed].map(x => x.desktopId).concat(r.failedBeforeRelease ?? [])
    if (below.some(d => !meetsMinimum(d.appVersion, offer.minVersion) && !done.some(x => same(x, d._id)))) return 'below_min_first'
  }
  return null
}

/** A legacy turn run out after its till reported the version: a pass, written by the next that takes the turn; never one whose check was awaited. */
export const freedPass = (t: IRolloutTurn | null | undefined, now: number): boolean => !!(t?.legacy && t.step === 'started' && !t.checking && turnFree(t, now))
export const passOfFreed = (t: IRolloutTurn | null | undefined, now: number): Record<string, unknown> =>
  t && freedPass(t, now) ? { $push: { passed: { desktopId: t.desktopId, turn: t.name, at: new Date(now) } } } : {}

/**
 * #1476 mend 3 (ruling 2): what a write that puts `desktopId` in `passed` sets beside it: `printerAnswered: true` when
 * the record, as read, keeps that till's device proof (`device_status`), which counts from that pass on. So the stored
 * flag never says more than counts (a pre-#1476 API reads it raw: a pod of a rolling deploy, a rolled-back image) and
 * says it once it does. The proof's own write moves `rev` (`provePrinterByDevice`), so a write on `rev` as read loses to
 * a proof that landed meanwhile and reads again; a write that is not on `rev` filters on the proof as read (`only`).
 */
export function passProof(r: Pick<IDesktopRollout, 'printerProof'>, desktopId: unknown): { set: Record<string, unknown>; only: Record<string, unknown> } {
  const mine = { 'printerProof.by': 'device_status', 'printerProof.desktopId': desktopId }
  const p = r.printerProof
  return p?.by === 'device_status' && same(p.desktopId, desktopId)
    ? { set: { printerAnswered: true }, only: mine }
    : { set: {}, only: { $nor: [mine] } }
}

/** What a write that takes a free turn off its record keeps of it: a legacy pass, or a sealed yes's refusal (#1540). */
export const leftBy = (t: IRolloutTurn | null | undefined, now: number) => ({ ...passOfFreed(t, now), ...keepShut(t, now) })

/** What the same write sets: of a pass (`passOfFreed`), its device's proof, which counts from it; of a check that never came, its hold. */
export const setOfFreed = (r: Pick<IDesktopRollout, 'printerProof' | 'turn' | 'checks'>, now: number): Record<string, unknown> =>
  silentCheck(r.turn, now) ? { checks: checksOf(r, now) } : r.turn && freedPass(r.turn, now) ? passProof(r, r.turn.desktopId).set : {}

/**
 * #1476 mend 2: whether a printer answered under the record's version, the one rule every reader reads it by. A
 * `device_status` proof COUNTS only while its till is in the version's `passed` (or holds a legacy turn run out after
 * its report of the version: a pass the next write keeps, `passOfFreed`). So a till skipped (*Go on without it*), whose
 * turn an admin ended, or that failed or went back proves no printer for another till, however its turn ended and
 * whether or not its proof was dropped (`dropDeviceProof` keeps the record honest; this keeps the rule). The shell's
 * proof comes only with a `passed`, and `printerAnswered` with no proof is a record from before #1476: both count.
 *
 * Mend 3 (ruling 2): a `device_status` proof is decided here by its till alone, never by the stored `printerAnswered`,
 * which is written true only once the proof counts (`passProof`, `provePrinterByDevice`) and so may say less than this
 * does for a moment (a legacy turn run out, not yet written as passed), never more.
 */
export function printerProven(r: Pick<IDesktopRollout, 'printerAnswered' | 'printerProof' | 'passed' | 'turn'>, now: number): boolean {
  const p = r.printerProof
  if (p?.by === 'device_status') return listed(r.passed, p.desktopId) || (same(r.turn?.desktopId, p.desktopId) && freedPass(r.turn, now))
  return !!r.printerAnswered
}

export const turnOf = (till: Till, now: number, runs: string | undefined, more: Partial<IRolloutTurn> = {}): Record<string, unknown> => ({
  name: randomUUID(),
  desktopId: till._id,
  // Mend 3 (F2): the version it installs from, for its silence: the shell's own word when it says it (#1427 mend 1).
  ...((runs ?? till.appVersion) ? { from: runs ?? till.appVersion } : {}),
  since: new Date(now),
  step: 'asked',
  lastWordAt: new Date(now),
  refusing: false,
  deviceIds: (till.fiscalDeviceIds ?? []).map(String),
  ...more,
})

// ── The first question ─────────────────────────────────────────────────────────────────────────

/** The steps a verdict `back` is acted on from: the shell went back by itself (#1434 mend 2: `failed` too). */
const WENT_BACK_FROM: ReadonlySet<string> = new Set(['installing', 'started', 'failed', 'going_back'])

/** #1434 (item 1): the steps of a till's own turn under which an installer of its own may have run (mend 2: `failed`). */
const PAST_INSTALL: ReadonlySet<string> = new Set(['installing', 'started', 'failed', 'going_back'])

/**
 * #1434 (item 1): the till's own turn at `installing` or later, or its own legacy hold, answered by its name, version and
 * step (`own_turn`), never `turn_held` with itself as the holder: a shell that lost the name (its install aborted, a
 * restart) says the word that ends it, naming it (`docs/architecture/the-turn-protocol.md`, section 6). A legacy hold (a
 * shell from before the turn took it) is ended, as passed, only by an ask that says it runs the hold's version (mend 1,
 * F3): its install is done. Any other ask is answered `own_turn` + `legacy`, since that install may still run. At
 * `failed` and `going_back` it names the version gone back to (`backTo`). 'ended': read again. Null: no such turn of
 * its own.
 */
export async function ownTurn(r: IDesktopRollout | null | undefined, till: Till, runs: string | undefined, now: number): Promise<TurnAnswer | 'ended' | null> {
  const t = r?.turn
  if (!r || !t || !same(t.desktopId, till._id) || turnFree(t, now)) return null
  // FR-20.128: its check is under way: that check ends the hold, never an ask, and no `give_back` is asked of its shell.
  if (t.legacy && t.checking && runs === r.version) return null
  if (t.legacy && runs && runs === r.version) {
    // #1476 mend 3 (ruling 2): its device's proof, kept as read, counts from this pass. A proof changed meanwhile: this
    // pass is lost, and 'ended' is returned all the same. #1476 mend 4: inside `askTurn`'s loop the caller reads again;
    // at its first call (`mineAt`) it does not, and the ask answers `runs_version`. So the pass only waits: for the
    // till's next ask or counted report, which passes it by the proof as it is then; a hold at `started` also passes by
    // itself `LEGACY_PASS_MS` (5 minutes) after its report. A pass is never lost.
    const proof = passProof(r, t.desktopId)
    await DesktopRollout.updateOne(
      { _id: r._id, orgId: r.orgId, 'turn.name': t.name, ...proof.only },
      { $set: { turn: null, ...proof.set }, $inc: { rev: 1 }, $push: { passed: { desktopId: t.desktopId, turn: t.name, at: new Date(now) } } },
    )
    return 'ended'
  }
  if (!t.legacy && !PAST_INSTALL.has(t.step)) return null
  // A legacy hold says so: whatever its step, its way out is `give_back`.
  return {
    answer: 'no', reason: 'own_turn', turn: t.name, version: r.version, step: t.step, ...(t.legacy ? { legacy: true as const } : {}),
    ...((t.step === 'going_back' || t.step === 'failed') && t.backTo ? { backTo: t.backTo } : {}), retryAfterSec: 0,
  }
}

/**
 * #1427 mend 1: the till's own turn under which no installer runs, ended at its ask by its name: a yes (`confirmed`,
 * sealed or not) its shell did not hear, since it asks again, or its turn of another version at `asked`. The parts of
 * that yes are given back. The installer starts only on `installing`'s `ack: true`, which an ended turn never gets.
 * True when it was the till's own (ended, or changed meanwhile: read again). 'older': an ask sent before that yes.
 */
export async function endedOwn(orgId: string, r: IDesktopRollout, till: Till, input: AskInput, ctx: TurnCtx, now: number): Promise<boolean | 'older'> {
  const t = r.turn
  if (!t || t.legacy || !same(t.desktopId, till._id)) return false
  if (t.step !== 'confirmed' && !(t.step === 'asked' && r.version !== input.version)) return false
  // #1540: sent before the yes it would end: a copy that came late.
  if (t.step === 'confirmed' && olderThanYes(input.seq, { seq: t.seq, at: t.confirmedAt }, now, TAKE_BACK_MS)) return 'older'
  if ((await endTurn(r, t.name, { 'turn.step': t.step })) && t.confirmId && t.deviceIds?.length && ctx.takeBack) {
    ctx.takeBack(orgId, t.deviceIds.map(String), t.confirmId)
      .catch(err => logger.warn({ err }, 'The turn: the parts of an ended yes were not given back; they end by themselves'))
  }
  return true
}

/**
 * #1434 mend 4 (ruling 1): **an ended turn is not replaced by a new one.** A till whose own turn the hub ended while it
 * refused its printing (an Administrator's *End this till's turn*, or *Go on without it*: its entry in `silentRefused`)
 * may still be installing under that turn. Its ask, and its second question, are answered `turn_ended` naming that turn
 * and its version, never with a new turn, until a word naming it (`started`, `give_back` or a verdict, answered
 * `acted: false`: `heardAgain`) or an admin's "release its devices" (`releaseSilentRefused`) frees it. Asked again after
 * `BUSY_AGAIN_SEC`: asking sooner frees nothing, only its word does. Of several, the oldest. Null: none is kept.
 * `maxTimeMS`: the confirm's bound on the read. #1540: a yes taken back is none of these: no installer ran under it.
 */
export async function endedTurnOf(orgId: string, till: Till, maxTimeMS?: number): Promise<TurnAnswer | null> {
  const q = DesktopRollout.find({ orgId, silentRefused: { $elemMatch: { desktopId: till._id, takenBack: { $ne: true } } } }, { version: 1, silentRefused: 1 })
  if (maxTimeMS) q.maxTimeMS(maxTimeMS)
  const rows = await q.lean<IDesktopRollout[]>().exec()
  const kept = rows
    .flatMap(r => (r.silentRefused ?? []).filter(s => !s.takenBack && same(s.desktopId, till._id)).map(s => ({ name: s.name, at: ms(s.at), version: r.version })))
    .sort((a, b) => a.at - b.at)[0]
  return kept ? { answer: 'no', reason: 'turn_ended', turn: kept.name, version: kept.version, retryAfterSec: BUSY_AGAIN_SEC } : null
}

/**
 * The first question: the turn, or why not. #1540: a `no` (or `no_turn`) leaves the till no turn of its own at `asked`:
 * its shell forgets that turn at this answer, so a second question still on its way under it would be a yes that nobody
 * keeps. But for `busy`, which may have ended nothing, and which the shell asks again.
 */
export async function askTurn(orgId: string, till: Till, input: AskInput, ctx: TurnCtx): Promise<TurnAnswer> {
  const answer = await askedTurn(orgId, till, input, ctx)
  if (answer.answer === 'yes' || (answer.answer === 'no' && (answer.reason === 'busy' || answer.reason === 'own_turn'))) return answer
  return (await forgetAsked(orgId, till, input, ctx)) ? answer : busyNo('out_of_tries')
}

/** The till's own turn at `asked` ended, and a yes sealed under it since the ask read it. False: it changed at every try. */
export async function forgetAsked(orgId: string, till: Till, input: AskInput, ctx: TurnCtx): Promise<boolean> {
  const now = ctx.now ?? Date.now()
  for (let i = 0; i < TRIES; i++) {
    const r = await DesktopRollout.findOne({ orgId, 'turn.desktopId': till._id, 'turn.legacy': { $ne: true }, 'turn.step': { $in: ['asked', 'confirmed'] } }).lean<IDesktopRollout>()
    if (!r?.turn) return true
    if (r.turn.step === 'asked') {
      if (await endTurn(r, r.turn.name)) return true
    } else if ((await endedOwn(orgId, r, till, input, ctx, now)) === 'older') return true
  }
  return false
}

async function askedTurn(orgId: string, till: Till, input: AskInput, ctx: TurnCtx): Promise<TurnAnswer> {
  const now = ctx.now ?? Date.now()
  // #1434 (item 1): its own turn past its yes, of whatever version, before anything is asked of the version. Mend 2
  // (ruling 4): before the cloud's `no_turn` too, so a shell's ask at its next report, not at its start, gets its turn.
  const mineAt = await DesktopRollout.findOne({ orgId, 'turn.desktopId': till._id }).lean<IDesktopRollout>()
  const own = await ownTurn(mineAt, till, input.runs, now)
  if (own && own !== 'ended') return own
  // #1434 mend 4 (ruling 1): a turn of its own the hub ended while it refused: no new turn, on the cloud neither, until
  // that turn's word frees it. Read after its own turn: an end that came between the two is seen here.
  // #1540: but for a yes taken back, under which no installer ran: a shell that asks keeps no turn, so its printer is open.
  if (!(await freeTakenBack(orgId, till._id, input.seq, now, TAKE_BACK_MS))) return busyNo('before_read')
  const ended = await endedTurnOf(orgId, till)
  if (ended) return ended
  // The cloud: only at the shell's start, before its window opens (row 40).
  if (ctx.cloud && !input.atStart) {
    if (input.startInstall) return no('cloud_at_start')
    // #1501: `no_turn` lets it install, so never of a stopped version. ⚠ But for the version it runs: a shell whose way
    // back cannot run asks with that one to learn whether its turn still stands, and reads `no_turn`, never `stopped`, as
    // "no" (0.1.18, `update.rs#learn_turn`); refused, it would hold on to a turn that is gone.
    const stop = input.runs === input.version ? 'open' : await readStop(orgId, input.version)
    if (stop === 'unread') return busyNo('before_read')
    // The order of the org's tills, and its stop, are its own server's: no leave from here (`readStop`).
    if (stop === 'elsewhere') return no('home_elsewhere')
    if (stop === 'open') return { answer: 'no_turn' }
    // As below: an own yes it did not hear ends before the refusal.
    if (mineAt && !own && (await endedOwn(orgId, mineAt, till, input, ctx, now)) === 'older') return busyNo('before_read')
    return no('stopped')
  }
  // #1434 mend 1 (P3): its own yes it did not hear (or its turn of another version at `asked`) ended before any check,
  // so an answer `not_offered`, `runs_version`, `stopped` or `passed` never leaves its printing refused for 2 minutes.
  if (mineAt && !own && (await endedOwn(orgId, mineAt, till, input, ctx, now)) === 'older') return busyNo('before_read')
  if (!ctx.offer || ctx.offer.version !== input.version) return no('not_offered')
  // #1425 (item 4): the version it already runs is no update. #1427 mend 1: by the shell's own word (`runs`), never the
  // row, which lags it (a way back not reported yet) and would refuse that version for good. An older shell says none.
  if (input.runs && input.runs === input.version) return no('runs_version')
  let r = await recordOf(orgId, input.version)
  for (let i = 0; i < TRIES; i++) {
    if (isStopped(r)) return no('stopped')
    if (listed(r.passed, till._id)) return no('passed')
    // Kept as waiting, so the page can say why, and the till is told when the turn is free.
    const waits = async (reason: TurnRefusalCode) => { await keepWaiting(r, till._id, reason, now); return no(reason) }
    if (isHeld(r, now)) return waits('held')
    const t = r.turn
    if (t && !turnFree(t, now)) {
      // Its own first question again (its yes lost on the way): the same turn, as long as nothing came of it.
      if (same(t.desktopId, till._id) && !t.legacy && t.step === 'asked') return { answer: 'yes', turn: t.name, version: r.version }
      const mine = await ownTurn(r, till, input.runs, now)
      if (mine && mine !== 'ended') return mine
      // #1427 mend 1: its own yes, sealed or not, that its shell did not hear: ended, and the till asked about afresh
      // through every check (a sale taken since is seen). Never `turn_held` with itself as the holder.
      const over = mine === 'ended' || (await endedOwn(orgId, r, till, input, ctx, now))
      if (over === 'older') return busyNo('before_read')
      if (over) {
        r = await recordOf(orgId, input.version)
        continue
      }
      await keepWaiting(r, till._id, 'turn_held', now)
      return no('turn_held', { holder: String(t.desktopId) })
    }
    // F1: a turn of another version, still held, holds this one too; #1427 mend 1: its own at `asked` or `confirmed`
    // is ended, as above (finding 3).
    const elsewhere = await turnsElsewhere(r, now)
    const mineThere = await ownTurn(elsewhere.held, till, input.runs, now)
    if (mineThere && mineThere !== 'ended') return mineThere
    const overThere = elsewhere.held && (mineThere === 'ended' || (await endedOwn(orgId, elsewhere.held, till, input, ctx, now)))
    if (overThere === 'older') return busyNo('before_read')
    if (overThere) {
      r = await recordOf(orgId, input.version)
      continue
    }
    if (elsewhere.held) {
      await keepWaiting(r, till._id, 'turn_held', now)
      return no('turn_held', { holder: String(elsewhere.held.turn?.desktopId) })
    }
    const order = await orderSays(r, till, ctx.offer, now)
    if (order) return waits(order)
    // The first till to take the version has its way back kept.
    if (!r.passed.length && !r.failed.length && !input.wayBack) return waits('way_back_needed')
    const unproven = (till.fiscalDeviceIds ?? []).length > 0 && !printerProven(r, now)
    if (unproven && (await deviceTillTookIt(r))) return waits('printer_unproven')
    // #1672: the first with a device again after *Release again*, whichever tills without one have passed.
    if (unproven && r.tookBeforeRelease && !input.wayBack) return waits('way_back_needed')
    if ((await ctx.serverOnTrial()) !== false) return no('server_on_trial')
    const sells = await ctx.sells()
    if (!sells || sells.sells) {
      await keepWaiting(r, till._id, 'sells', now)
      return no('sells', { why: sells?.why ?? [] })
    }
    const turn = turnOf(till, now, input.runs, input.atStart ? { atStart: true } : {})
    if ((await clearFree(elsewhere.free, now)) && (await writeIf(r, { turn, ...setOfFreed(r, now) }, { ...leftBy(t, now), $pull: { waiting: { desktopId: till._id } } }))) {
      await waitsNoMore(r.orgId, till._id)
      return { answer: 'yes', turn: String(turn.name), version: r.version }
    }
    r = await recordOf(orgId, input.version)
  }
  return busyNo('out_of_tries')
}

// ── The second question: `till-turn-confirm.service.ts` (#1425 split it off) ─────────────────────

/**
 * The turn ends with nothing installed: the hub's own write, on the turn as read (its name) and only while it is at
 * `asked`, so that a confirm of the same turn that kept its yes meanwhile is never ended by this one.
 */
export async function endTurn(r: IDesktopRollout, name: string, at: Record<string, unknown> = { 'turn.step': 'asked' }, more: Record<string, unknown> = {}): Promise<boolean> {
  const res = await DesktopRollout.updateOne({ _id: r._id, orgId: r.orgId, 'turn.name': name, ...at }, { $set: { turn: null }, $inc: { rev: 1 }, ...more })
  return res.matchedCount > 0
}

// ── The holder's words ─────────────────────────────────────────────────────────────────────────

export interface TurnWord {
  /** `back_not_made`: no installer of the way back it had its yes for runs, and none will: it runs `version` still. */
  step: 'installing' | 'started' | 'verdict' | 'give_back' | 'back_not_made'
  turn: string
  version?: string
  verdict?: 'passed' | 'failed' | 'back'
  reason?: string
  printerAnswered?: boolean
  /** A verdict that failed: the version the till goes back to. */
  backTo?: string
}

/**
 * What the hub did with a word. `ack`: the shell may stop saying it; for `installing`, also that it may start its
 * installer, which is given only to the holder of the turn the word names, while that turn is not taken back.
 * `acted`: whether the word changed anything (false: of an earlier turn, or of a version the turn has left; row 90).
 * `notify`: the tills to tell at once that the turn is free.
 */
export interface WordTaken { step: TurnWord['step']; turn: string; ack: boolean; acted: boolean; notify?: string[] }

/**
 * A till gone on without speaks again (row 41, mend 2, N3): its `started`, its turn given back or a verdict naming that
 * turn ends the refusal its devices kept. #1434 mend 4 (ruling 1): with *End this till's turn* too, and the only word
 * that does: its next ask gets no turn until then (`endedTurnOf`).
 */
async function heardAgain(orgId: string, till: Till, turn: string): Promise<void> {
  await DesktopRollout.updateMany(
    { orgId, silentRefused: { $elemMatch: { name: turn, desktopId: till._id } } },
    { $pull: { silentRefused: { name: turn } }, $inc: { rev: 1 } },
  )
}

/**
 * Mend 3 (F3): the refusal kept for a till gone on without, released. Without `deviceIds`, all of it (the till revoked,
 * or an admin's "release its devices"); with them, those devices only (moved off the till), which print at once on the
 * till they moved to. Returns the versions whose records kept one.
 */
export async function releaseSilentRefused(orgId: string, desktopId: string, deviceIds?: string[], gone = !!deviceIds): Promise<string[]> {
  if (!mongoose.isValidObjectId(desktopId)) return []
  const id = new mongoose.Types.ObjectId(String(desktopId))
  // #1540: a yes taken back and still on its record refuses as an entry does: made one, so it is released as one. One
  // not taken back yet too where the till, or its device, is `gone`: nobody would end its refusal later. Its
  // `installing` is then not acknowledged, so nothing is installed under it.
  // A write that lost to another (its `rev` moved) reads again: the refusal would outlive the till otherwise.
  for (let i = 0; i < TRIES; i++) {
    const back = await DesktopRollout.findOne({ orgId, 'turn.desktopId': id, 'turn.sealed': true }).lean<IDesktopRollout>()
    if (!back?.turn || !shutByYes(back.turn) || !(gone || turnFree(back.turn, Date.now()))) break
    if (await writeIf(back, { turn: null }, keepShut(back.turn, Date.now()), { 'turn.name': back.turn.name })) break
  }
  const rows = await DesktopRollout.find({ orgId, 'silentRefused.desktopId': id }, { version: 1 }).lean<IDesktopRollout[]>()
  const alone = await releaseAlone(orgId, desktopId, deviceIds, gone)
  if (!rows.length) return alone
  if (!deviceIds) {
    await DesktopRollout.updateMany({ orgId, 'silentRefused.desktopId': id }, { $pull: { silentRefused: { desktopId: id } }, $inc: { rev: 1 } })
  } else if (deviceIds.length) {
    await DesktopRollout.updateMany(
      { orgId, 'silentRefused.desktopId': id },
      { $pull: { 'silentRefused.$[e].deviceIds': { $in: deviceIds } }, $inc: { rev: 1 } },
      { arrayFilters: [{ 'e.desktopId': id }] },
    )
  }
  return [...alone, ...rows.map(r => r.version)]
}

/**
 * #1425 (item 5): the turn the till holds now, when it is live and not a legacy hold (which refuses nothing). A device
 * moved onto such a till would be in none of its turn's parts and none of its refused devices, and could print while
 * the till installs: the move is refused while it lasts (`desktop.service.ts#updateDesktop`). #1434 mend 3 (F4): not at
 * `failed`, where nothing is refused and the way back's second question reads the till's devices again: its yes reads
 * them after it keeps its own write, and the move reads the turn after its own (`going_back` then), so one of the two
 * sees the other, as at an install's yes.
 */
export async function liveTurnOf(orgId: string, desktopId: string, now = Date.now()): Promise<IRolloutTurn | null> {
  if (!mongoose.isValidObjectId(desktopId)) return null
  const r = await DesktopRollout.findOne({ orgId, 'turn.desktopId': new mongoose.Types.ObjectId(String(desktopId)) }, { turn: 1 }).lean<IDesktopRollout>()
  const t = r?.turn
  return t && !t.legacy && t.step !== 'failed' && (!turnFree(t, now) || turnRefuses(t, now)) ? t : null
}

/**
 * One of the holder's words, of the turn it names. `at`: the hub's clock for a test; without it every read of the time
 * is fresh, so `installing` is written only while its turn is not taken back at the moment of the write (N1).
 * `made`: the report that says it (`lateNotMade`).
 */
export async function takeTurnWord(orgId: string, till: Till, word: TurnWord, at?: number, made: WordMade = {}): Promise<WordTaken> {
  const answer = (ack: boolean, acted: boolean, notify?: string[]): WordTaken => ({ step: word.step, turn: word.turn, ack, acted, ...(notify?.length ? { notify } : {}) })
  const clock = () => at ?? Date.now()
  for (let i = 0; i < TRIES; i++) {
    const r = await DesktopRollout.findOne({ orgId, 'turn.name': word.turn }).lean<IDesktopRollout>()
    const t = r?.turn
    const now = clock()
    // #1434 (item 1): an own legacy hold is ended by a `give_back` naming it (its name is told only by `own_turn`).
    if (!r || !t || !same(t.desktopId, till._id) || (t.legacy && word.step !== 'give_back')) {
      // Of an earlier turn: a verdict is kept under the version it names, and nothing else is done with it; but that a
      // till gone on without, heard again, prints again (N3).
      if (word.step === 'verdict' && word.version && word.verdict && (await keepVerdict(orgId, till, word, now)) && word.verdict === 'back') await backAfterItsTurn(orgId, till._id, word, now)
      if (word.step !== 'installing') {
        await heardAgain(orgId, till, word.turn)
        await tookAfterEnd(orgId, till._id, word.turn, word.step !== 'give_back')
      }
      // #1476 mend 2: its turn ended another way (*Go on without it*, *End this till's turn*): a `back`, a `failed` or a
      // `started` under another version still takes its device's proof back where it holds no turn and did not pass.
      // Hygiene only: such a proof counts for no till anyway (`printerProven`).
      const goneBack = word.step === 'verdict' ? word.verdict === 'back' || word.verdict === 'failed' : word.step === 'started'
      if (goneBack && word.version) {
        await dropDeviceProof({
          orgId, version: word.step === 'started' ? { $ne: word.version } : word.version,
          'printerProof.desktopId': till._id, 'passed.desktopId': { $ne: till._id }, 'turn.desktopId': { $ne: till._id },
        })
      }
      return answer(word.step !== 'installing', false)
    }
    const ofVersion = word.version === r.version
    const freeNow = turnFree(t, now)
    let set: Record<string, unknown> | null = null
    let more: Record<string, unknown> = {}
    let only: Record<string, unknown> = {}
    let notify: string[] | undefined
    // #1476 mend 1 (ruling 1): a till that goes back takes its device's proof of the version with it.
    let wentBack = false
    // A way back's yes still being made, sealed or undone in a moment: said again after, it counts. `back` and `started` say what is done.
    if (t.step === 'going_back' && t.sealed === false && word.step !== 'started' && word.verdict !== 'back') return answer(false, false)
    switch (word.step) {
      case 'installing': {
        if (!ofVersion || freeNow) return answer(false, false)
        // #1434 mend 1 (P6): said again (its answer lost): acknowledged, and nothing renewed (`installingAt` stands).
        if (t.step === 'installing') return answer(true, false)
        // Mend 3 (F1): from `confirmed` only once its yes is sealed, the only yes a shell is ever told.
        if (!((t.step === 'confirmed' && t.sealed) || (t.step === 'asked' && t.atStart))) return answer(false, false)
        // #1507: the rollout was stopped after the yes (one given at the shell's start has no second question to be told
        // at). Not acknowledged, so no installer starts (every shell of the turn, 0.1.18's `install_under`), and the turn
        // ends here: nothing stays refused, and its `give_back` is of an earlier turn. A *Stop* between the read and the
        // write moves `rev`, so it is read again. An install acknowledged before the stop is answered above, as ever.
        if (isStopped(r) || isHeld(r, now)) {
          const told = await waitersOf(r.orgId, till._id)
          // #1540: its shell keeps the printer shut until it reads this answer: refused until its `give_back`.
          if (await writeIf(r, { turn: null }, keepShut(t, now), { 'turn.name': t.name, 'turn.step': t.step })) return answer(false, false, told)
          continue
        }
        // A till with a device has taken the version: the next one with a device waits for a printer that answered. By its
        // assignment: the yes names a device it only still holds too, and that one's answer proves nothing for it.
        const carries = (till.fiscalDeviceIds ?? []).length > 0 && t.deviceIds.length > 0
        set = { 'turn.step': 'installing', 'turn.installingAt': new Date(now), 'turn.lastWordAt': new Date(now), ...(carries ? { deviceTillTook: true } : {}) }
        if (carries) more = { $push: { deviceTook: { desktopId: t.desktopId, turn: t.name, at: new Date(now) } } }
        // N1: written only while the turn is not taken back, by the clock read again for the write.
        only = { 'turn.lastWordAt': { $gte: new Date(clock() - TAKE_BACK_MS) } }
        break
      }
      case 'started':
        if ((t.step === 'going_back' || t.step === 'failed') && word.version && word.version !== r.version) {
          // Back on the version before: the turn ends here (#1434 mend 2: at `failed` too, a way back with no hub's yes, a
          // crash loop's at its start; the shell says it once no installer of a way back runs). `back`: one that was asked.
          const left = t.back && leftVersion(r, till._id, `back_${t.back.by}`, now, t.name)
          set = { turn: null, ...(left ? left.set : {}) }
          if (left) more = operators(left.push, left.pull)
          notify = await waitersOf(r.orgId, till._id)
          wentBack = true
          break
        }
        if (!ofVersion) return answer(true, false)
        // #1434 mend 3 (F5): said again at `started` (its answer lost): acknowledged, and nothing done.
        if (t.step === 'started') return answer(true, false)
        // #1425 (item 2): from `confirmed` only once its yes is sealed, as `installing`: an unsealed yes was never said,
        // so a `started` that names it is acknowledged and acted on in nothing.
        if (!(t.step === 'installing' || (t.step === 'confirmed' && t.sealed) || (t.step === 'asked' && t.atStart))) return answer(true, false)
        set = { 'turn.step': 'started', 'turn.startedAt': new Date(now), 'turn.refusing': false, 'turn.lastWordAt': new Date(now), ...tookAfter(r, t.name, true) }
        break
      case 'verdict':
        // `back` (mend 2, the coordinator's ruling 2): the shell went back by itself, a crash loop's way back that
        // never reached `started`, or one after it. Acted on from `installing`, `started`, `failed` and `going_back`.
        if (!ofVersion || !word.verdict || (t.step !== 'started' && !checkGoesOn(t) && !(word.verdict === 'back' && (WENT_BACK_FROM.has(t.step) || t.back)))) {
          if (word.version && word.verdict) await keepVerdict(orgId, till, word, now)
          return answer(true, false)
        }
        more = { $push: { verdicts: { desktopId: till._id, turn: t.name, verdict: word.verdict, at: new Date(now) } } }
        if (word.verdict === 'passed') {
          // #1476: the shell's own word is the stronger proof, and takes the place of a device's answer (`device_status`).
          // Mend 3 (ruling 2): without it, this till's own device proof, kept on the record as read, counts from this pass.
          set = { turn: null, ...(word.printerAnswered ? { printerAnswered: true, printerProof: { by: 'shell', desktopId: till._id, turn: t.name, at: new Date(now) } } : passProof(r, till._id).set) }
          more = { ...more, $push: { ...(more.$push as object), passed: { desktopId: till._id, turn: t.name, at: new Date(now) } }, $pull: { waiting: { desktopId: till._id } } }
          notify = await waitersOf(r.orgId, till._id)
        } else if (word.verdict === 'back') {
          // Already back on the version before: the rollout stops in this shop, and the turn ends here, its
          // printing refused no more (the till runs the version it went back to). #1488 mend 1: a stop that stands keeps
          // who, when and why; and the report of this crash loop is the same event only inside one release.
          // A person's press the hub heard stopped it then; released since, going back by it stops it no more.
          set = { turn: null, ...(t.back?.by === 'person' && word.reason === 'back_person' ? {} : stopForWord(r, word.reason, till._id, now)), ...tookAfter(r, t.name, true) }
          if (!r.crashes?.some(c => sameEvent(r, c, till._id, t.name))) set.crashes = keepCrash(r.crashes ?? [], { desktopId: t.desktopId, turn: t.name })
          if (!listed(r.failed, till._id)) more = { ...more, $push: { ...(more.$push as object), failed: { desktopId: till._id, turn: t.name, at: new Date(now), reason: word.reason ?? word.verdict } } }
          notify = await waitersOf(r.orgId, till._id)
          wentBack = true
        } else {
          // Failed: the rollout stops in this shop, and the till keeps the turn through its way back. #1488 mend 1: a stop
          // that stands keeps who, when and why.
          set = {
            ...stopFor(r, word.reason ?? word.verdict, now),
            // Mend 3 (F4): a way back counts as an install, timed afresh from this verdict.
            'turn.step': 'failed', 'turn.lastWordAt': new Date(now), 'turn.failedAt': new Date(now), ...(word.backTo ? { 'turn.backTo': word.backTo } : {}),
            // #1434 mend 2 (ruling 1): nothing is refused yet. The way back asks its own second question when the till is
            // free (`confirmTurn`), and its sealed yes refuses the till's printing (`going_back`), never this verdict.
            'turn.refusing': false, ...(t.back ? { 'turn.back': { id: t.back.id, by: t.back.by } } : {}),
          }
          if (!listed(r.failed, till._id)) more = { ...more, $push: { ...(more.$push as object), failed: { desktopId: till._id, turn: t.name, at: new Date(now), reason: word.reason ?? word.verdict } } }
          wentBack = true
        }
        break
      case 'back_not_made':
        // Only of a yes that was said; of any other step the shell sells on.
        if (!ofVersion || t.step !== 'going_back' || t.sealed === false || lateNotMade(t, made, now)) return answer(true, false)
        set = notMade(r, t, word.reason, now)
        notify = await waitersOf(r.orgId, till._id)
        break
      case 'give_back':
        // Asked while its check was under way: that check goes on.
        if (checkGoesOn(t)) {
          ({ set, more } = givenBack(now))
          break
        }
        if (!(t.legacy || t.step === 'asked' || t.step === 'confirmed' || t.step === 'installing')) return answer(true, false)
        // The refusal ends at once (row 78). #1541: nothing was installed under it.
        set = { turn: null, ...tookAfter(r, t.name, false) }
        notify = await waitersOf(r.orgId, till._id)
        break
    }
    // #1434 mend 4 (ruling 1): a word of a later turn frees no refusal kept for an earlier one (mend 3's F3 is gone): only
    // a word naming that turn, or an admin's release, does, and no later turn is given while one is kept (`endedTurnOf`).
    if (await writeIf(r, set ?? {}, more, { 'turn.name': t.name, ...only })) {
      if (wentBack) await dropDeviceProof({ _id: r._id, orgId: r.orgId, 'printerProof.desktopId': till._id, 'passed.desktopId': { $ne: till._id } })
      return answer(true, true, notify)
    }
  }
  // The record changed under every try: not acknowledged, so the shell says it again.
  return answer(false, false)
}

// ── #1476: the printer proven by what the hub reads of the till's device: `till-turn-proof.service.ts` (mend 3 split it off)

/**
 * #1476 mend 1 (ruling 1): a device's proof (`device_status`) of a till that did not pass the version, taken back on the
 * records `filter` names, so the hold `printer_unproven` stands again: a device that answered under a version its till
 * then failed or went back from proves nothing of that version, and *Release again* must not give the next device till
 * its turn on it. The shell's proof (`shell`) is never touched: it is written only with a `passed`.
 *
 * Its own write, after the word's: a proof that landed after the word's read made the word's compare-and-set lose and
 * read again (mend 3: the proof's write moves `rev`), and is taken back here all the same; once the turn left `started`
 * none of that till is written again. It moves `rev`, so an ask that read the proof loses its compare-and-set. *Release
 * again* drops the same (`till-turn-page.service.ts#releaseAgain`), so a proof left by a process that stopped between
 * the two writes is gone before the version is taken again. Mend 3 (ruling 2): it clears both, the proof unset and
 * `printerAnswered` back to its default, false (which such a proof never set true anyway, its till not in `passed`).
 */
export async function dropDeviceProof(filter: Record<string, unknown>): Promise<void> {
  await DesktopRollout.updateMany(
    { ...filter, 'printerProof.by': 'device_status' },
    { $set: { printerAnswered: false }, $unset: { printerProof: '' }, $inc: { rev: 1 } },
  )
}

/** A verdict of an earlier turn, kept under the version it names, never over a later one (row 90). True: heard for the first time. */
async function keepVerdict(orgId: string, till: Till, word: TurnWord, now: number): Promise<boolean> {
  const kept = await DesktopRollout.updateOne(
    { orgId, version: word.version, 'verdicts.turn': { $ne: word.turn } },
    { $push: { verdicts: { desktopId: till._id, turn: word.turn, verdict: word.verdict, at: new Date(now) } } },
  )
  return kept.matchedCount > 0
}

// ── A shell from before the turn ───────────────────────────────────────────────────────────────

/**
 * The manifest route for a shell from before the turn (row 71): `serve` gives it the version, and the turn with it;
 * `withhold` is answered 204, "nothing to install", while another till holds the turn. `current`: the version it
 * names. A version that is no upgrade for it is served as always.
 */
export async function legacyManifestTurn(orgId: string, till: Till, offer: TurnOffer, current: string | undefined, now = Date.now()): Promise<'serve' | 'withhold'> {
  if (!isUpgrade(current ?? till.appVersion, offer.version)) return 'serve'
  // #1540: a shell from before the turn keeps none, so its printer is open; it can name no turn to say so.
  await freeTakenBack(orgId, till._id, undefined, now, TAKE_BACK_MS)
  // #1434 mend 4 (ruling 1): no turn for a till whose own turn the hub ended while it refused, a hold neither.
  if (await endedTurnOf(orgId, till)) return 'withhold'
  let r = await recordOf(orgId, offer.version)
  for (let i = 0; i < TRIES; i++) {
    if (isStopped(r) || isHeld(r, now)) return 'withhold'
    const t = r.turn
    if (t && !turnFree(t, now)) {
      if (same(t.desktopId, till._id) && t.legacy && t.step === 'asked') {
        // Held from its last request answered with the version.
        const until = now + LEGACY_HOLD_MS
        if (await writeIf(r, { 'turn.legacyUntil': new Date(until), ...legacyTook(r, till, t.name, until) }, {}, { 'turn.name': t.name })) return 'serve'
        r = await recordOf(orgId, offer.version)
        continue
      }
      await keepWaiting(r, till._id, 'turn_held', now)
      return 'withhold'
    }
    // F1: a turn of another version, still held, holds this one too.
    const elsewhere = await turnsElsewhere(r, now)
    if (elsewhere.held) {
      await keepWaiting(r, till._id, 'turn_held', now)
      return 'withhold'
    }
    if (await orderSays(r, till, offer, now)) return 'withhold'
    if ((till.fiscalDeviceIds ?? []).length && !printerProven(r, now) && (await deviceTillTookIt(r))) {
      await keepWaiting(r, till._id, 'printer_unproven', now)
      return 'withhold'
    }
    const until = now + LEGACY_HOLD_MS
    const turn = turnOf(till, now, undefined, { legacy: true, legacyUntil: new Date(until) })
    if ((await clearFree(elsewhere.free, now)) && (await writeIf(r, { turn, ...setOfFreed(r, now), ...legacyTook(r, till, String(turn.name), until) }, { ...leftBy(t, now), $pull: { waiting: { desktopId: till._id } } }))) {
      await waitsNoMore(r.orgId, till._id)
      // Its own yes, taken back by this very write.
      await freeTakenBack(orgId, till._id, undefined, now, TAKE_BACK_MS)
      return 'serve'
    }
    r = await recordOf(orgId, offer.version)
  }
  return 'withhold'
}

/**
 * A till's report names its version: a shell from before the turn that holds it for that version has installed it. The
 * turn is at `started`, and ends by the version's own check, which names no turn (`till-turn-check.service.ts`), or, where
 * that version makes none, as passed 5 minutes later (`turnFree`, row 71). ⚠ FR-20.128: a report that carries the shell's
 * count ended it at once before (mend 2, F4), so another till could take a version whose check then failed.
 *
 * `checking`: the same report says that this check is under way (`updateTrial`): the hold waits for it, `LEGACY_TRIAL_MS`
 * from the first report at most. Kept once said: a report without it shortens nothing.
 */
export async function noteReportedVersion(orgId: string, desktopId: string, version: string | undefined, now = Date.now(), checking = false): Promise<void> {
  if (!version) return
  const its = { orgId, version, 'turn.desktopId': desktopId, 'turn.legacy': true }
  const trial = checking ? { 'turn.checking': true } : {}
  const first = await DesktopRollout.updateOne(
    { ...its, 'turn.step': 'asked' },
    { $set: { 'turn.step': 'started', 'turn.startedAt': new Date(now), ...trial }, $inc: { rev: 1 } },
  )
  if (checking && !first.matchedCount) {
    await DesktopRollout.updateOne({ ...its, 'turn.step': 'started', 'turn.checking': { $ne: true } }, { $set: trial, $inc: { rev: 1 } })
  }
}

// ── The Desktops page: `till-turn-page.service.ts` (#1434 mend 2 split it off) ─────────────────────
