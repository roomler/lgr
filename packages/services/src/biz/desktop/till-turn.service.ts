import { randomUUID } from 'node:crypto'
import { Desktop, DesktopRollout, type IDesktopRollout, type IRolloutTurn } from 'db/models'
import { homeScope } from 'db/home/home'
import { isUpgrade, meetsMinimum } from './version'
import type { TillSells, TillSellsReason } from './till-sells.service'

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
 * - **Confirm** (the second question, after the notice): the till's own answer again, and each device's part of the
 *   yes from the process that holds it, given in the same step in which its turn shows no receipt open
 *   (`fiscal/device-turn.ts#giveYesPart`); then the record keeps the yes, and the refusal begins.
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
 *   install at its start is answered as by a hub from before the turn (`no_turn`), and installs as built (row 40).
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
const TRIES = 4

export type TurnRefusalCode =
  | 'not_offered' | 'stopped' | 'passed' | 'turn_held' | 'first_till' | 'below_min_first' | 'way_back_needed'
  | 'printer_unproven' | 'server_on_trial' | 'sells' | 'receipt_open' | 'stale' | 'taken_back' | 'cloud_at_start'
  | 'home_elsewhere' | 'busy'

export type TurnAnswer =
  | { answer: 'yes'; turn: string; version: string }
  | { answer: 'no'; reason: TurnRefusalCode; why?: TillSellsReason[]; holder?: string; retryAfterSec: number; turn?: string }
  /** No turn is given here: the shell installs under the rules as built (a cloud and a shell from before B58). */
  | { answer: 'no_turn' }

export interface TurnOffer { version: string; minVersion: string | null }

export interface AskInput { version: string; wayBack?: boolean; atStart?: boolean; startInstall?: boolean }

export interface TurnCtx {
  offer: TurnOffer | null
  cloud: boolean
  /** Whether the server is on its own trial now: true, false, or null when it cannot say (read as on trial). */
  serverOnTrial: () => Promise<boolean | null>
  sells: () => Promise<TillSells | null>
  now?: number
}

type Till = { _id: unknown; orgId: unknown; fiscalDeviceIds?: unknown[]; appVersion?: string }

const ms = (d: Date | string | number | null | undefined): number => (d == null ? 0 : new Date(d).getTime())
const no = (reason: TurnRefusalCode, more: { why?: TillSellsReason[]; holder?: string; turn?: string } = {}): TurnAnswer =>
  ({ answer: 'no', reason, retryAfterSec: ASK_AGAIN_SEC, ...more })
const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b)

// ── Reading the record ─────────────────────────────────────────────────────────────────────────

/** Whether the turn is free now, by the rules everyone reads it by: none, taken back, or a legacy hold run out. */
export function turnFree(turn: IRolloutTurn | null | undefined, now: number): boolean {
  if (!turn) return true
  if (turn.legacy) {
    if (turn.step === 'asked') return now > ms(turn.legacyUntil)
    // Reported the version with no count of its reports: it passes after 5 minutes. One that counts them ended the
    // turn at that report (`noteReportedVersion`, mend 2, F4).
    return turn.step === 'started' && now - ms(turn.startedAt) >= LEGACY_PASS_MS
  }
  if (turn.step === 'asked' || turn.step === 'confirmed') return now - ms(turn.lastWordAt) > TAKE_BACK_MS
  return false
}

/** Whether the holder's printing is refused now: from the yes at its second question until `started`, or the turn's end. */
export function turnRefuses(turn: IRolloutTurn | null | undefined, now: number): boolean {
  return !!turn?.refusing && (turn.step === 'confirmed' || turn.step === 'installing') && !turnFree(turn, now)
}

/**
 * Whether the holder has gone silent (row 41, mend 2, F2 and F4): at `installing` or `going_back` for more than 15
 * minutes since its install, or at `started` for more than 15 minutes since it said so. Only then may an admin go on
 * without it. A turn not begun is taken back by itself (2 minutes), a legacy hold runs out by itself (20 minutes).
 */
export function holderSilent(turn: IRolloutTurn | null | undefined, now: number): boolean {
  if (!turn || turnFree(turn, now)) return false
  if (turn.step === 'installing' || turn.step === 'going_back') {
    return now - (ms(turn.installingAt) || ms(turn.startedAt) || ms(turn.since)) > SILENT_AFTER_INSTALL_MS
  }
  if (turn.step === 'started') return now - ms(turn.startedAt) > SILENT_AFTER_INSTALL_MS
  return false
}

/** The filter of a record whose turn refuses now, the same rule as `turnRefuses`, for a query. */
function refusingFilter(now: number): Record<string, unknown> {
  return {
    'turn.refusing': true,
    $or: [{ 'turn.step': 'installing' }, { 'turn.step': 'confirmed', 'turn.lastWordAt': { $gte: new Date(now - TAKE_BACK_MS) } }],
  }
}

/**
 * The name of the turn or the yes that refuses the device now, by the record every process reads, or null. By the
 * device alone, across orgs: the device's turn knows no org, and a device id is one device.
 */
export async function deviceRefusedBy(deviceId: string, now = Date.now()): Promise<string | null> {
  const r = await DesktopRollout.findOne(
    {
      $or: [
        { 'turn.deviceIds': deviceId, ...refusingFilter(now) },
        { yeses: { $elemMatch: { deviceIds: deviceId, until: { $gt: new Date(now) } } } },
        // A till gone on without while refused: refused until it speaks again (row 41, mend 2, N3).
        { silentRefused: { $elemMatch: { deviceIds: deviceId } } },
      ],
    },
    { turn: 1, yeses: 1, silentRefused: 1 },
  ).lean()
  if (!r) return null
  if (r.turn?.deviceIds?.includes(deviceId) && turnRefuses(r.turn, now)) return r.turn.name
  const y = r.yeses?.find(x => x.deviceIds.includes(deviceId) && ms(x.until) > now)
  if (y) return y.name
  return r.silentRefused?.find(x => x.deviceIds.includes(deviceId))?.name ?? 'yes'
}

/** Whether a door refuses: the device the request prints on, or the till whose token it carries, is in its update. */
export async function tillRefusedBy(orgId: string, who: { deviceId?: string; desktopId?: string }, now = Date.now()): Promise<string | null> {
  const ors: Record<string, unknown>[] = []
  if (who.deviceId) {
    ors.push({ 'turn.deviceIds': who.deviceId, ...refusingFilter(now) })
    ors.push({ yeses: { $elemMatch: { deviceIds: who.deviceId, until: { $gt: new Date(now) } } } })
    ors.push({ silentRefused: { $elemMatch: { deviceIds: who.deviceId } } })
  }
  if (who.desktopId) {
    ors.push({ 'turn.desktopId': who.desktopId, ...refusingFilter(now) })
    ors.push({ yeses: { $elemMatch: { desktopId: who.desktopId, until: { $gt: new Date(now) } } } })
    ors.push({ silentRefused: { $elemMatch: { desktopId: who.desktopId } } })
  }
  if (!ors.length) return null
  const r = await DesktopRollout.findOne({ orgId, $or: ors }, { turn: 1 }).lean()
  return r ? r.turn?.name ?? 'yes' : null
}

/**
 * The API's answer to the gate of the server's own update (row 84): whether a till holds the turn, and once its
 * install has begun, since when. Every yes the records keep counts, a yes with no turn among them. Of several, the
 * gate waits for the latest install, and for any that has not begun.
 *
 * A shell from before the turn (mend 2, F3) has begun nothing while its turn is at `asked`: it was only served the
 * manifest, and may install at any moment of its hold, so the gate stays shut for that hold (20 minutes at most from
 * its last manifest request). Once its till reports the version, its install is timed from that report.
 * A till gone on without (`silentRefused`) holds no gate: it was silent past the gate's 15 minutes already.
 */
export async function tillTurnForGate(now = Date.now()): Promise<{ held: boolean; installSince: string | null; installSecsAgo: number | null }> {
  const rows = await DesktopRollout.find(
    { ...(await homeScope()), $or: [{ turn: { $ne: null } }, { 'yeses.until': { $gt: new Date(now) } }] },
    { turn: 1, yeses: 1 },
  ).lean()
  let held = false
  let notBegun = false
  let latest = 0
  for (const r of rows) {
    const t = r.turn
    if (t && !turnFree(t, now)) {
      held = true
      const since = t.legacy ? (t.step === 'started' ? ms(t.startedAt) : 0) : ms(t.installingAt)
      if (!since) notBegun = true
      else latest = Math.max(latest, since)
    }
    for (const y of r.yeses ?? []) {
      if (ms(y.until) <= now) continue
      held = true
      latest = Math.max(latest, ms(y.at))
    }
  }
  if (!held || notBegun) return { held, installSince: null, installSecsAgo: null }
  return { held, installSince: new Date(latest).toISOString(), installSecsAgo: Math.max(0, Math.floor((now - latest) / 1000)) }
}

// ── The record ─────────────────────────────────────────────────────────────────────────────────

/** The org's record of the version, made by the first that needs it (the unique index keeps one). */
async function recordOf(orgId: string, version: string): Promise<IDesktopRollout> {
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
async function writeIf(r: IDesktopRollout, set: Record<string, unknown>, more: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<boolean> {
  try {
    const res = await DesktopRollout.updateOne(
      { _id: r._id, orgId: r.orgId, rev: r.rev, ...extra },
      { $set: { ...set }, $inc: { rev: 1 }, ...more },
    )
    return res.matchedCount > 0
  } catch (e: unknown) {
    if ((e as { code?: number })?.code === 11000) return false
    throw e
  }
}

/** The tills told to wait on any of the org's records, but one: told at once when the turn is free. */
async function waitersOf(orgId: unknown, except?: unknown): Promise<string[]> {
  const rows = await DesktopRollout.find({ orgId, 'waiting.0': { $exists: true } }, { waiting: 1 }).lean<IDesktopRollout[]>()
  return [...new Set(rows.flatMap(x => x.waiting.map(w => String(w.desktopId))))].filter(id => !same(id, except))
}

/**
 * F1: the org's turn kept on a record other than `r`: the one that is held, and the free ones, which are cleared before
 * `r` takes a turn (a free turn still keeps its record in the unique `one_turn_per_org`).
 */
async function turnsElsewhere(r: IDesktopRollout, now: number): Promise<{ held: IDesktopRollout | null; free: IDesktopRollout[] }> {
  const rows = await DesktopRollout.find({ orgId: r.orgId, _id: { $ne: r._id }, 'turn.name': { $exists: true } }).lean<IDesktopRollout[]>()
  return { held: rows.find(x => !turnFree(x.turn, now)) ?? null, free: rows.filter(x => turnFree(x.turn, now)) }
}

/** The free turns of other records cleared, each on its record as read: false when one changed meanwhile. */
async function clearFree(rows: IDesktopRollout[], now: number): Promise<boolean> {
  for (const x of rows) {
    if (!(await writeIf(x, { turn: null }, passOfFreed(x.turn, now), { 'turn.name': x.turn?.name }))) return false
  }
  return true
}

/** A till that took a turn waits nowhere else. */
async function waitsNoMore(orgId: unknown, desktopId: unknown): Promise<void> {
  await DesktopRollout.updateMany({ orgId, 'waiting.desktopId': desktopId }, { $pull: { waiting: { desktopId } } })
}

/** The till told to wait, kept so that it is told at once when the turn is free. */
async function keepWaiting(r: IDesktopRollout, desktopId: unknown, reason: string, now: number): Promise<void> {
  await DesktopRollout.updateOne(
    { _id: r._id, orgId: r.orgId, 'waiting.desktopId': { $ne: desktopId } },
    { $push: { waiting: { desktopId, since: new Date(now), reason } } },
  )
}

const listed = (list: Array<{ desktopId: unknown }> | undefined, id: unknown) => !!list?.some(t => same(t.desktopId, id))

/** The order's word on this till: null when it may go now, else why it waits. */
async function orderSays(r: IDesktopRollout, till: Till, offer: TurnOffer, now: number): Promise<TurnRefusalCode | null> {
  if (r.firstTillId && !same(r.firstTillId, till._id) && !listed(r.passed, r.firstTillId) && !listed(r.skipped, r.firstTillId)) return 'first_till'
  // A till below the manifest's minimum goes before the others (FR-14.29), and still alone: while one is there.
  if (offer.minVersion && meetsMinimum(till.appVersion, offer.minVersion)) {
    const below = await Desktop.find(
      { orgId: r.orgId, status: 'active', _id: { $ne: till._id }, lastSeenAt: { $gte: new Date(now - THERE_MS) } },
      { appVersion: 1 },
    ).lean()
    if (below.some(d => !meetsMinimum(d.appVersion, offer.minVersion) && !listed(r.passed, d._id) && !listed(r.skipped, d._id))) return 'below_min_first'
  }
  return null
}

/** A legacy turn run out after its till reported the version: a pass, written by the next that takes the turn. */
const passOfFreed = (t: IRolloutTurn | null | undefined, now: number): Record<string, unknown> =>
  t?.legacy && t.step === 'started' && turnFree(t, now) ? { $push: { passed: { desktopId: t.desktopId, turn: t.name, at: new Date(now) } } } : {}

const turnOf = (till: Till, now: number, more: Partial<IRolloutTurn> = {}): Record<string, unknown> => ({
  name: randomUUID(),
  desktopId: till._id,
  since: new Date(now),
  step: 'asked',
  lastWordAt: new Date(now),
  refusing: false,
  deviceIds: (till.fiscalDeviceIds ?? []).map(String),
  ...more,
})

// ── The first question ─────────────────────────────────────────────────────────────────────────

/** The first question: the turn, or why not. */
export async function askTurn(orgId: string, till: Till, input: AskInput, ctx: TurnCtx): Promise<TurnAnswer> {
  const now = ctx.now ?? Date.now()
  // The cloud: only at the shell's start, before its window opens (row 40).
  if (ctx.cloud && !input.atStart) return input.startInstall ? no('cloud_at_start') : { answer: 'no_turn' }
  if (!ctx.offer || ctx.offer.version !== input.version) return no('not_offered')
  let r = await recordOf(orgId, input.version)
  for (let i = 0; i < TRIES; i++) {
    if (r.state === 'stopped') return no('stopped')
    if (listed(r.passed, till._id)) return no('passed')
    const t = r.turn
    if (t && !turnFree(t, now)) {
      // Its own first question again (its yes lost on the way): the same turn, as long as nothing came of it.
      if (same(t.desktopId, till._id) && t.step === 'asked' && !t.legacy) return { answer: 'yes', turn: t.name, version: r.version }
      await keepWaiting(r, till._id, 'turn_held', now)
      return no('turn_held', { holder: String(t.desktopId) })
    }
    // F1: a turn of another version, still held, holds this one too.
    const elsewhere = await turnsElsewhere(r, now)
    if (elsewhere.held) {
      await keepWaiting(r, till._id, 'turn_held', now)
      return no('turn_held', { holder: String(elsewhere.held.turn?.desktopId) })
    }
    const order = await orderSays(r, till, ctx.offer, now)
    if (order) {
      await keepWaiting(r, till._id, order, now)
      return no(order)
    }
    // The first till to take the version has its way back kept.
    if (!r.passed.length && !r.failed.length && !input.wayBack) return no('way_back_needed')
    const devices = (till.fiscalDeviceIds ?? []).length > 0
    if (devices && r.deviceTillTook && !r.printerAnswered) {
      await keepWaiting(r, till._id, 'printer_unproven', now)
      return no('printer_unproven')
    }
    if ((await ctx.serverOnTrial()) !== false) return no('server_on_trial')
    const sells = await ctx.sells()
    if (!sells || sells.sells) {
      await keepWaiting(r, till._id, 'sells', now)
      return no('sells', { why: sells?.why ?? [] })
    }
    const turn = turnOf(till, now, input.atStart ? { atStart: true } : {})
    if ((await clearFree(elsewhere.free, now)) && (await writeIf(r, { turn }, { ...passOfFreed(t, now), $pull: { waiting: { desktopId: till._id } } }))) {
      await waitsNoMore(r.orgId, till._id)
      return { answer: 'yes', turn: String(turn.name), version: r.version }
    }
    r = await recordOf(orgId, input.version)
  }
  return no('busy')
}

// ── The second question ────────────────────────────────────────────────────────────────────────

export interface YesParts {
  /** Each device's part of the yes, from the process that holds it: all given, or none kept. */
  give: (orgId: string, deviceIds: string[], name: string) => Promise<{ ok: boolean; given: string[] }>
  /** The parts given back: the yes not kept, or kept by the record from now on. */
  takeBack: (orgId: string, deviceIds: string[], name: string) => Promise<void>
}

/** The turn ends with nothing installed: the hub's own write, on the record as read. */
async function endTurn(r: IDesktopRollout, name: string): Promise<void> {
  await DesktopRollout.updateOne({ _id: r._id, orgId: r.orgId, 'turn.name': name }, { $set: { turn: null }, $inc: { rev: 1 } })
}

/** The second question: the yes that refuses the till's printing from now on, or no, and the turn ends. */
export async function confirmTurn(orgId: string, till: Till, input: { turn: string; version: string }, ctx: TurnCtx & { parts: YesParts }): Promise<TurnAnswer> {
  const now = ctx.now ?? Date.now()
  const r = await DesktopRollout.findOne({ orgId, version: input.version, 'turn.name': input.turn }).lean<IDesktopRollout>()
  const t = r?.turn
  if (!r || !t || !same(t.desktopId, till._id)) return no('stale', { turn: input.turn })
  if (turnFree(t, now)) return no('taken_back', { turn: input.turn })
  if (t.step === 'confirmed') return { answer: 'yes', turn: t.name, version: r.version }
  if (t.step !== 'asked' || t.legacy) return no('stale', { turn: input.turn })
  if (r.state === 'stopped') {
    await endTurn(r, t.name)
    return no('stopped', { turn: input.turn })
  }
  // A sale or a storno begun in the notice's seconds is seen here (row 39).
  const sells = await ctx.sells()
  if (!sells || sells.sells) {
    await endTurn(r, t.name)
    return no('sells', { why: sells?.why ?? [], turn: input.turn })
  }
  if ((await ctx.serverOnTrial()) !== false) {
    await endTurn(r, t.name)
    return no('server_on_trial', { turn: input.turn })
  }
  const deviceIds = (till.fiscalDeviceIds ?? []).map(String)
  const parts = await ctx.parts.give(orgId, deviceIds, t.name)
  if (!parts.ok) {
    await ctx.parts.takeBack(orgId, parts.given, t.name)
    await endTurn(r, t.name)
    return no('receipt_open', { turn: input.turn })
  }
  const kept = await writeIf(
    r,
    {
      'turn.step': 'confirmed', 'turn.confirmedAt': new Date(now), 'turn.lastWordAt': new Date(now), 'turn.refusing': true, 'turn.deviceIds': deviceIds,
    },
    {},
    { 'turn.name': t.name, 'turn.step': 'asked' },
  )
  // Kept or not, the record says from now on what the parts said until it.
  await ctx.parts.takeBack(orgId, parts.given, t.name)
  return kept ? { answer: 'yes', turn: t.name, version: r.version } : no('stale', { turn: input.turn })
}

// ── The holder's words ─────────────────────────────────────────────────────────────────────────

export interface TurnWord {
  step: 'installing' | 'started' | 'verdict' | 'give_back'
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
 * turn ends the refusal its devices kept.
 */
async function heardAgain(orgId: string, till: Till, turn: string): Promise<void> {
  await DesktopRollout.updateMany(
    { orgId, silentRefused: { $elemMatch: { name: turn, desktopId: till._id } } },
    { $pull: { silentRefused: { name: turn } }, $inc: { rev: 1 } },
  )
}

/**
 * One of the holder's words, of the turn it names. `at`: the hub's clock for a test; without it every read of the time
 * is fresh, so `installing` is written only while its turn is not taken back at the moment of the write (N1).
 */
export async function takeTurnWord(orgId: string, till: Till, word: TurnWord, at?: number): Promise<WordTaken> {
  const answer = (ack: boolean, acted: boolean, notify?: string[]): WordTaken => ({ step: word.step, turn: word.turn, ack, acted, ...(notify?.length ? { notify } : {}) })
  const clock = () => at ?? Date.now()
  for (let i = 0; i < TRIES; i++) {
    const r = await DesktopRollout.findOne({ orgId, 'turn.name': word.turn }).lean<IDesktopRollout>()
    const t = r?.turn
    const now = clock()
    if (!r || !t || !same(t.desktopId, till._id) || t.legacy) {
      // Of an earlier turn: a verdict is kept under the version it names, and nothing else is done with it; but that a
      // till gone on without, heard again, prints again (N3).
      if (word.step === 'verdict' && word.version && word.verdict) await keepVerdict(orgId, till, word, now)
      if (word.step !== 'installing') await heardAgain(orgId, till, word.turn)
      return answer(word.step !== 'installing', false)
    }
    const ofVersion = word.version === r.version
    const freeNow = turnFree(t, now)
    let set: Record<string, unknown> | null = null
    let more: Record<string, unknown> = {}
    let only: Record<string, unknown> = {}
    let notify: string[] | undefined
    switch (word.step) {
      case 'installing':
        if (!ofVersion || freeNow) return answer(false, false)
        if (t.step === 'installing') return answer(true, true)
        if (!(t.step === 'confirmed' || (t.step === 'asked' && t.atStart))) return answer(false, false)
        // A till with a device has taken the version: the next one with a device waits for a printer that answered.
        set = { 'turn.step': 'installing', 'turn.installingAt': new Date(now), 'turn.lastWordAt': new Date(now), ...(t.deviceIds.length ? { deviceTillTook: true } : {}) }
        // N1: written only while the turn is not taken back, by the clock read again for the write.
        only = { 'turn.lastWordAt': { $gte: new Date(clock() - TAKE_BACK_MS) } }
        break
      case 'started':
        if (t.step === 'going_back' && word.version && word.version !== r.version) {
          // Back on the version before: the turn that failed ends here.
          set = { turn: null }
          notify = await waitersOf(r.orgId, till._id)
          break
        }
        if (!ofVersion) return answer(true, false)
        if (t.step === 'started') return answer(true, true)
        if (t.step !== 'installing' && t.step !== 'confirmed' && !(t.step === 'asked' && t.atStart)) return answer(true, false)
        set = { 'turn.step': 'started', 'turn.startedAt': new Date(now), 'turn.refusing': false, 'turn.lastWordAt': new Date(now) }
        break
      case 'verdict':
        // `back` (mend 2, the coordinator's ruling 2): the shell went back by itself, a crash loop's way back that
        // never reached `started`, or one after it. Acted on from `installing`, `started` and `going_back`.
        if (!ofVersion || !word.verdict || (t.step !== 'started' && !(word.verdict === 'back' && (t.step === 'installing' || t.step === 'going_back')))) {
          if (word.version && word.verdict) await keepVerdict(orgId, till, word, now)
          return answer(true, false)
        }
        more = { $push: { verdicts: { desktopId: till._id, turn: t.name, verdict: word.verdict, at: new Date(now) } } }
        if (word.verdict === 'passed') {
          set = { turn: null, ...(word.printerAnswered ? { printerAnswered: true } : {}) }
          more = { ...more, $push: { ...(more.$push as object), passed: { desktopId: till._id, turn: t.name, at: new Date(now) } }, $pull: { waiting: { desktopId: till._id } } }
          notify = await waitersOf(r.orgId, till._id)
        } else if (word.verdict === 'back') {
          // Already back on the version before: the rollout stops in this shop, and the turn ends here, its
          // printing refused no more (the till runs the version it went back to).
          set = { state: 'stopped', stoppedAt: new Date(now), stoppedBy: 'failure', stopReason: word.reason ?? word.verdict, turn: null }
          more = { ...more, $push: { ...(more.$push as object), failed: { desktopId: till._id, turn: t.name, at: new Date(now), reason: word.reason ?? word.verdict } } }
          notify = await waitersOf(r.orgId, till._id)
        } else {
          // Failed: the rollout stops in this shop, and the till keeps the turn through its way back.
          set = {
            state: 'stopped', stoppedAt: new Date(now), stoppedBy: 'failure', stopReason: word.reason ?? word.verdict,
            'turn.step': 'going_back', 'turn.lastWordAt': new Date(now), ...(word.backTo ? { 'turn.backTo': word.backTo } : {}),
          }
          more = { ...more, $push: { ...(more.$push as object), failed: { desktopId: till._id, turn: t.name, at: new Date(now), reason: word.reason ?? word.verdict } } }
        }
        break
      case 'give_back':
        if (!(t.step === 'asked' || t.step === 'confirmed' || t.step === 'installing')) return answer(true, false)
        // The refusal ends at once (row 78).
        set = { turn: null }
        notify = await waitersOf(r.orgId, till._id)
        break
    }
    if (await writeIf(r, set ?? {}, more, { 'turn.name': t.name, ...only })) return answer(true, true, notify)
  }
  // The record changed under every try: not acknowledged, so the shell says it again.
  return answer(false, false)
}

/** A verdict of an earlier turn, kept under the version it names, never over a later one (row 90). */
async function keepVerdict(orgId: string, till: Till, word: TurnWord, now: number): Promise<void> {
  await DesktopRollout.updateOne(
    { orgId, version: word.version, 'verdicts.turn': { $ne: word.turn } },
    { $push: { verdicts: { desktopId: till._id, turn: word.turn, verdict: word.verdict, at: new Date(now) } } },
  )
}

// ── A shell from before the turn ───────────────────────────────────────────────────────────────

/**
 * The manifest route for a shell from before the turn (row 71): `serve` gives it the version, and the turn with it;
 * `withhold` is answered 204, "nothing to install", while another till holds the turn. `current`: the version it
 * names. A version that is no upgrade for it is served as always.
 */
export async function legacyManifestTurn(orgId: string, till: Till, offer: TurnOffer, current: string | undefined, now = Date.now()): Promise<'serve' | 'withhold'> {
  if (!isUpgrade(current ?? till.appVersion, offer.version)) return 'serve'
  let r = await recordOf(orgId, offer.version)
  for (let i = 0; i < TRIES; i++) {
    if (r.state === 'stopped') return 'withhold'
    const t = r.turn
    if (t && !turnFree(t, now)) {
      if (same(t.desktopId, till._id) && t.legacy && t.step === 'asked') {
        // Held from its last request answered with the version.
        if (await writeIf(r, { 'turn.legacyUntil': new Date(now + LEGACY_HOLD_MS) }, {}, { 'turn.name': t.name })) return 'serve'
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
    const turn = turnOf(till, now, { legacy: true, legacyUntil: new Date(now + LEGACY_HOLD_MS) })
    if ((await clearFree(elsewhere.free, now)) && (await writeIf(r, { turn }, { ...passOfFreed(t, now), $pull: { waiting: { desktopId: till._id } } }))) {
      await waitsNoMore(r.orgId, till._id)
      return 'serve'
    }
    r = await recordOf(orgId, offer.version)
  }
  return 'withhold'
}

/**
 * A till's report names its version: a shell from before the turn that holds it for that version has installed it.
 *
 * - Without the shell's count (`counted` false): a version from before the turn, which makes no check of its own: the
 *   turn is at `started`, and passes 5 minutes later (`turnFree`, row 71).
 * - With it (mend 2, F4): a version of the turn. Its turn ENDS at this first report, as passed, and the tills that wait
 *   are told. Not at its verdict: a verdict that names no turn is B57's word, and a B56 shell installed by a shell
 *   from before the turn never says one, so a turn waiting for it would wait for ever. The report proves the version
 *   starts and reaches its hub; its own check, when B57 builds it, goes back by itself on the version that failed.
 *
 * Returns the tills to tell that the turn is free.
 */
export async function noteReportedVersion(orgId: string, desktopId: string, version: string | undefined, counted: boolean, now = Date.now()): Promise<string[]> {
  if (!version) return []
  const holds = { orgId, version, 'turn.desktopId': desktopId, 'turn.legacy': true, 'turn.step': 'asked' }
  if (!counted) {
    await DesktopRollout.updateOne(holds, { $set: { 'turn.step': 'started', 'turn.startedAt': new Date(now) }, $inc: { rev: 1 } })
    return []
  }
  const r = await DesktopRollout.findOne(holds, { turn: 1 }).lean<IDesktopRollout>()
  const name = r?.turn?.name
  if (!name) return []
  const ended = await DesktopRollout.updateOne(
    { ...holds, 'turn.name': name },
    { $set: { turn: null }, $push: { passed: { desktopId, turn: name, at: new Date(now) } }, $pull: { waiting: { desktopId } }, $inc: { rev: 1 } },
  )
  return ended.matchedCount ? waitersOf(orgId, desktopId) : []
}

// ── The Desktops page ──────────────────────────────────────────────────────────────────────────

export interface RolloutView {
  version: string
  state: 'open' | 'stopped'
  stoppedBy: string | null
  stopReason: string | null
  stoppedAt: string | null
  firstTillId: string | null
  turn: null | {
    desktopId: string; step: string; since: string; installingAt: string | null; refusing: boolean; legacy: boolean
    /** Silent (row 41, `holderSilent`): *Go on without it* and *Stop*. */
    silent: boolean
  }
  passed: string[]
  failed: Array<{ desktopId: string; reason: string | null }>
  skipped: string[]
  /** Tills gone on without whose printing stays refused until each speaks again (N3). */
  silentRefused: string[]
  waiting: Array<{ desktopId: string; since: string; reason: string }>
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null)

/**
 * The org's rollouts, the newest first: what the Desktops page shows. The record that keeps the org's turn is among
 * them whatever its age (F1): the page shows the turn held even when its version is no longer the one offered.
 */
export async function rolloutsOf(orgId: string, now = Date.now()): Promise<RolloutView[]> {
  const newest = await DesktopRollout.find({ orgId }).sort({ createdAt: -1 }).limit(3).lean<IDesktopRollout[]>()
  const holding = await DesktopRollout.find({ orgId, 'turn.name': { $exists: true } }).lean<IDesktopRollout[]>()
  const rows = [...newest, ...holding.filter(h => !newest.some(n => same(n._id, h._id)))]
  return rows.map(r => {
    const t = r.turn && !turnFree(r.turn, now) ? r.turn : null
    return {
      version: r.version,
      state: r.state,
      stoppedBy: r.stoppedBy ?? null,
      stopReason: r.stopReason ?? null,
      stoppedAt: iso(r.stoppedAt),
      firstTillId: r.firstTillId ? String(r.firstTillId) : null,
      turn: t
        ? {
            desktopId: String(t.desktopId), step: t.step, since: iso(t.since)!, installingAt: iso(t.installingAt), refusing: turnRefuses(t, now), legacy: !!t.legacy,
            silent: holderSilent(t, now),
          }
        : null,
      passed: r.passed.map(p => String(p.desktopId)),
      failed: r.failed.map(f => ({ desktopId: String(f.desktopId), reason: f.reason ?? null })),
      skipped: r.skipped.map(s => String(s.desktopId)),
      silentRefused: (r.silentRefused ?? []).map(s => String(s.desktopId)),
      waiting: r.waiting.map(w => ({ desktopId: String(w.desktopId), since: iso(w.since)!, reason: w.reason })),
    }
  })
}

export class RolloutError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message)
    this.name = 'RolloutError'
  }
}

async function existing(orgId: string, version: string): Promise<IDesktopRollout> {
  const r = await DesktopRollout.findOne({ orgId, version }).lean<IDesktopRollout>()
  if (!r) throw new RolloutError(404, 'rollout_not_found', `No till of this organization has taken version ${version} yet.`)
  return r
}

/** *Stop*: no till takes the version in this shop until *Release again*. The holder keeps its turn to its end. */
export async function stopRollout(orgId: string, version: string, now = Date.now()): Promise<void> {
  await existing(orgId, version)
  await DesktopRollout.updateOne({ orgId, version }, { $set: { state: 'stopped', stoppedAt: new Date(now), stoppedBy: 'admin', stopReason: 'admin' }, $inc: { rev: 1 } })
}

/** *Release again*: the version may be taken again; the tills that failed it may ask again. Returns the tills to tell. */
export async function releaseAgain(orgId: string, version: string): Promise<string[]> {
  await existing(orgId, version)
  await DesktopRollout.updateOne(
    { orgId, version },
    { $set: { state: 'open', failed: [] }, $unset: { stoppedAt: '', stoppedBy: '', stopReason: '' }, $inc: { rev: 1 } },
  )
  return waitersOf(orgId)
}

/**
 * *Go on without it* (row 41, mend 2, F2): refused (409) unless the till that holds the turn is silent
 * (`holderSilent`), or the first till named waits and holds no turn. Returns the tills to tell.
 */
export async function goOnWithout(orgId: string, version: string, now = Date.now()): Promise<string[]> {
  return goOnFrom(await existing(orgId, version), now)
}

/**
 * *Go on without it* on the record as read. A silent holder's turn passes on: the write wins only on the turn read
 * (its name and its step), so a turn that moved on meanwhile, or another till's, is never ended by it. Only the turn
 * passes on: a holder whose printing was refused stays refused (`silentRefused`) until it speaks again (N3); it
 * finishes, or goes back, by itself at its next start.
 */
export async function goOnFrom(r: IDesktopRollout, now = Date.now()): Promise<string[]> {
  const t = r.turn && !turnFree(r.turn, now) ? r.turn : null
  if (t && holderSilent(t, now)) {
    const still = turnRefuses(t, now) ? { silentRefused: { name: t.name, desktopId: t.desktopId, deviceIds: t.deviceIds ?? [], at: new Date(now) } } : {}
    const res = await DesktopRollout.updateOne(
      { _id: r._id, orgId: r.orgId, 'turn.name': t.name, 'turn.step': t.step },
      { $set: { turn: null }, $push: { skipped: { desktopId: t.desktopId, at: new Date(now), turn: t.name }, ...still }, $inc: { rev: 1 } },
    )
    if (!res.matchedCount) throw new RolloutError(409, 'turn_changed', 'The turn has moved on since this page read it. Look at the rollout again.')
    return waitersOf(r.orgId, t.desktopId)
  }
  const first = r.firstTillId
  if (first && !listed(r.passed, first) && !listed(r.skipped, first) && !(t && same(t.desktopId, first))) {
    await DesktopRollout.updateOne(
      { _id: r._id, orgId: r.orgId, firstTillId: first, 'skipped.desktopId': { $ne: first } },
      { $push: { skipped: { desktopId: first, at: new Date(now) } }, $inc: { rev: 1 } },
    )
    return waitersOf(r.orgId, first)
  }
  if (t) throw new RolloutError(409, 'holder_not_silent', 'The till that holds the turn has been heard from within 15 minutes. Wait for it, or Stop the rollout.')
  throw new RolloutError(409, 'nothing_to_skip', 'No till is waited for in this rollout.')
}

/** The admin names the first till: the others wait until it has passed, or *Go on without it*. */
export async function nameFirstTill(orgId: string, version: string, desktopId: string): Promise<void> {
  const till = await Desktop.findOne({ _id: desktopId, orgId, status: 'active' }, { _id: 1 }).lean()
  if (!till) throw new RolloutError(404, 'desktop_not_found', 'Desktop not found')
  await recordOf(orgId, version)
  await DesktopRollout.updateOne({ orgId, version }, { $set: { firstTillId: till._id }, $pull: { skipped: { desktopId: till._id } }, $inc: { rev: 1 } })
}

/** How long an admin's request to update is delivered (`UPDATE_REQUEST_TTL_MS`, `api/websocket/desktop.ts`). */
const ADMIN_ASK_DELIVERED_MS = 120_000

/**
 * The tills told that the turn is free (`desktop:update` with `by: 'turn'`): the shell's listener asks at once. A row
 * whose admin's request is still being delivered keeps it (mend 2): a turn's notice never turns *Update now* into a
 * plain notice.
 */
export async function markUpdateRequested(orgId: string, desktopIds: string[], at = new Date()): Promise<void> {
  if (!desktopIds.length) return
  await Desktop.updateMany(
    {
      orgId, _id: { $in: desktopIds }, status: 'active',
      $or: [{ updateRequestedBy: { $ne: 'admin' } }, { updateRequestedAt: { $lt: new Date(at.getTime() - ADMIN_ASK_DELIVERED_MS) } }],
    },
    { $set: { updateRequestedAt: at, updateRequestedBy: 'turn' } },
  )
}
