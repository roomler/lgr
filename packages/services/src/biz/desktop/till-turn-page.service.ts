import { Desktop, DesktopRollout, type IDesktopRollout, type IRolloutCheck, type IRolloutTurn } from 'db/models'
import { mongoose } from 'db/connection'
import { isHomeHere } from 'db/home/home'
import {
  LEGACY_HOLD_MS, holderHeard, holderSilent, listed, owesPrinter, recordOf, releaseSilentRefused, same, turnFree, turnRefuses, waitersOf, writeIf,
  type HeardRow, printerProven,
} from './till-turn.service.js'
import { sameVersion } from './till-turn-crash.service.js'
import { releasedAsks } from './till-turn-left.js'
import { orderAfresh, tookBefore, type TookWhy } from './till-turn-shut.js'
import { checksOf, holdsRollout, isHeld, silentCheck } from './till-turn-stop.js'
import { HOLDS_ALONE, aloneOf, stillInstallsAlone } from './till-yes-end.js'
import { compareVersions, parseVersion, type SemVer } from './version.js'

/**
 * #1287, "The turn" (FR-20 B56): the Desktops page's side of the turn, the shop's rollout as an admin sees it and the
 * admin's word on it (*Stop*, *Release again*, *Go on without it*, the first till, "release its devices", and since
 * #1434 mend 2 "End this till's turn"). The turn's own rules are in `till-turn.service.ts`; this part left it when it
 * neared 1 000 lines (FR-32.26).
 */

/**
 * #1434 mend 2 (ruling 2): "End this till's turn" is offered once the till's turn has had no word for this long. A shell
 * that cannot know whether its installer still runs says nothing of its turn (`docs/architecture/the-turn-protocol.md`,
 * section 6), and a till heard from is never silent for *Go on without it*: this is a person's way out.
 */
export const END_TURN_AFTER_MS = 15 * 60_000

const ms = (d: Date | string | number | null | undefined): number => (d == null ? 0 : new Date(d).getTime())

/**
 * The holder's last word the hub took: `lastWordAt`; for a legacy hold, its last manifest answered with the version too
 * (its `legacyUntil` less the hold), or its report of the version.
 */
export function lastWordOf(t: IRolloutTurn): number {
  if (!t.legacy) return ms(t.lastWordAt)
  return Math.max(ms(t.lastWordAt), t.legacyUntil ? ms(t.legacyUntil) - LEGACY_HOLD_MS : 0, ms(t.startedAt))
}

/** Whether an admin may end the till's turn now: held, and no word of it for `END_TURN_AFTER_MS`. */
export function turnEndable(t: IRolloutTurn | null | undefined, now: number): boolean {
  return !!t && !turnFree(t, now) && now - lastWordOf(t) >= END_TURN_AFTER_MS
}

export interface RolloutView {
  version: string
  /** #1494: the record as read. *Release again* sends it back, and wins only on it. Null: no record yet (`offeredCard`). */
  rev: number | null
  /** #1506: only on the card of a version with no record yet: how many of the org's active tills do not run it. */
  behind?: number
  state: 'open' | 'stopped'
  stoppedBy: string | null
  stopReason: string | null
  stoppedAt: string | null
  /** FR-20.128, `stoppedBy: 'back'`: the till that goes back, and the administrator who asked it. */
  stoppedTill?: string | null
  stoppedWho?: string | null
  /** FR-20.128: the administrators' asks to go back from this version. */
  backAsks?: Array<{ id: string; desktopId: string; who: string | null; reason: string; at: string; state: 'asked' | 'taken' | 'ended'; ended: string | null; endedBy: string | null; why: string | null }>
  /** FR-20.128: the last 24 hours' presses at each till, by a person there: how many, and when the last. */
  backPresses?: Array<{ desktopId: string; at: string; times: number }>
  /** FR-20.128: the tills whose way back could not be made: they run this version still. */
  backNotMade?: Array<{ desktopId: string; at: string; reason: string | null; to: string | null }>
  firstTillId: string | null
  turn: null | {
    desktopId: string; step: string; since: string; installingAt: string | null; refusing: boolean; legacy: boolean
    /** FR-20.128: a turn to go back that was asked: by whom, and to which version. */
    back?: { by: string; to: string | null }
    /** Silent (row 41, `holderSilent`): *Go on without it* and *Stop*. */
    silent: boolean
    /** #1434 mend 2: no word of the turn for 15 minutes (`turnEndable`): "End this till's turn", an Administrator's. */
    endable: boolean
  }
  passed: string[]
  failed: Array<{ desktopId: string; reason: string | null }>
  skipped: string[]
  /**
   * #1488: tills that run this version, crash-loop on it and have no way back (their report, as their row keeps it), and
   * have not passed it since: a person puts another version on them by hand. `fallback`: the version that worked before.
   */
  stuck: Array<{ desktopId: string; name: string; fallback: string | null; reason: string | null }>
  /** Tills gone on without whose printing stays refused until each speaks again (N3). */
  silentRefused: string[]
  /** FR-20 B59: tills somebody else installs, from their `installing`: refused until each says how it ended. `silent`: no word for 15 minutes. */
  alone?: Array<{ desktopId: string; since: string; silent: boolean }>
  waiting: Array<{ desktopId: string; since: string; reason: string }>
  /** FR-20.128: each till's last check after its update. `holds`: it holds the rollout (*Go on without it*, *Stop*). */
  checks: Array<Pick<IRolloutCheck, 'outcome' | 'page' | 'bridge' | 'printer' | 'devices'> & { desktopId: string; at: string; holds: boolean }>
  /** #1526: the updated tills whose printer has not answered yet, while a till waits for it (`printer_unproven`). */
  printerAwaited: string[]
  /**
   * #1672: the tills that hold the others with a printer (`printer_unproven`) though no answer of their printer would end it,
   * and why (`till-turn-shut.ts#tookBefore`): `left` ends by *Stop* and *Release again*, the others by what becomes of that till.
   */
  printerHeld?: Array<{ desktopId: string; why: Exclude<TookWhy, 'turn'> }>
  /** #1672: the tills that went back from this version and run an older one: their shells take it by themselves no more. */
  wentBack?: string[]
  /** #1672: the tills that would be the first to take it and keep no version to go back to (`way_back_needed`). */
  noWayBack?: string[]
}

/** A till that waits to go BACK asks again every minute: one silent this long has given it up. */
const GIVEN_UP_MS = 5 * 60_000
const stillWaits = (w: IDesktopRollout['waiting'][number], now: number): boolean => !w.back || now - ms(w.since) < GIVEN_UP_MS
const PRESSES_SHOWN_MS = 24 * 60 * 60_000

/** Each till's presses, the last hours', as one line. */
function pressesOf(r: IDesktopRollout, now: number): NonNullable<RolloutView['backPresses']> {
  const by = new Map<string, { desktopId: string; at: string; times: number }>()
  for (const p of r.backPresses ?? []) {
    if (now - ms(p.at) > PRESSES_SHOWN_MS) continue
    const id = String(p.desktopId)
    by.set(id, { desktopId: id, at: iso(p.at)!, times: (by.get(id)?.times ?? 0) + 1 })
  }
  return [...by.values()]
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null)

/** The holder's own row, as `holderHeard` reads it. */
async function holderRow(orgId: unknown, desktopId: unknown): Promise<HeardRow> {
  return Desktop.findOne({ _id: desktopId, orgId }, { lastSeenAt: 1, appVersion: 1 }).lean<{ lastSeenAt?: Date; appVersion?: string }>()
}

/** #1526: which tills' printers the ones at `printer_unproven` wait for: updated, with a device, none proven yet. */
function awaitedPrinters(r: IDesktopRollout, withDevice: string[], now: number): string[] {
  if (printerProven(r, now) || !r.waiting.some(w => w.reason === 'printer_unproven')) return []
  return withDevice.filter(id => listed(r.passed, id) || owesPrinter(r, id) || (r.turn?.step === 'started' && same(r.turn.desktopId, id)))
}

/** #1672: which tills hold the ones at `printer_unproven`, no answer of whose printer is awaited (`awaited`). */
async function printerHolders(r: IDesktopRollout, awaited: string[], now: number): Promise<NonNullable<RolloutView['printerHeld']>> {
  if (r.state !== 'open' || isHeld(r, now) || !turnFree(r.turn, now) || printerProven(r, now) || !r.waiting.some(w => w.reason === 'printer_unproven')) return []
  return (await tookBefore(r)).flatMap(({ desktopId, why }) => (why === 'turn' || awaited.includes(desktopId) ? [] : [{ desktopId, why }]))
}

/** Whether a till that runs `runs` still has `offered` before it. One whose version cannot be read counts as one that has. */
const before = (runs: unknown, offered: SemVer | null): boolean => {
  const its = parseVersion(runs)
  return !its || !offered || compareVersions(its, offered) < 0
}

/** #1672: an open rollout's tills that went back from it, and those that keep no way back, by their own rows: neither runs it, or a newer one. */
async function tillsBack(orgId: string, r: IDesktopRollout, now: number): Promise<{ wentBack: string[]; noWayBack: string[] }> {
  const back = [...(r.failedBeforeRelease ?? []), ...r.failed.map(f => f.desktopId)].filter(x => !same(x, r.turn?.desktopId))
  const none = turnFree(r.turn, now) && !isHeld(r, now) ? r.waiting.filter(w => w.reason === 'way_back_needed').map(w => w.desktopId) : []
  if (r.state !== 'open' || !(back.length || none.length)) return { wentBack: [], noWayBack: [] }
  const rows = await Desktop.find({ orgId, _id: { $in: [...back, ...none] }, status: 'active' }, { appVersion: 1 }).lean()
  const offered = parseVersion(r.version)
  const of = (ids: unknown[]) => rows.filter(d => ids.some(x => same(x, d._id)) && before(d.appVersion, offered)).map(d => String(d._id))
  return { wentBack: of(back), noWayBack: of(none) }
}

/**
 * The org's rollouts, the newest first: what the Desktops page shows. The record that keeps the org's turn is among
 * them whatever its age (F1): the page shows the turn held even when its version is no longer the one offered. So is
 * every record that keeps a till's printing refused after *Go on without it* (mend 3, F3), so the admin sees why, and
 * every record of a version a till is stuck on (#1488), and the record of `offered`, where the caller names one (#1506).
 */
export async function rolloutsOf(orgId: string, now = Date.now(), offered: string | null = null): Promise<RolloutView[]> {
  const newest = await DesktopRollout.find({ orgId }).sort({ createdAt: -1 }).limit(3).lean<IDesktopRollout[]>()
  const crashing = await Desktop.find({ orgId, status: 'active', 'updateRecovery.kind': 'crash_loop' }, { name: 1, updateRecovery: 1 }).lean()
  const holding = await DesktopRollout.find({
    orgId,
    $or: [{ 'turn.name': { $exists: true } }, { 'silentRefused.0': { $exists: true } }, HOLDS_ALONE, { backAsks: { $elemMatch: { endedAt: null } } }, { backNotMade: { $elemMatch: { over: null } } }, { version: { $in: [...crashing.map(d => d.updateRecovery!.version), ...(offered ? [offered] : [])] } }],
  }).lean<IDesktopRollout[]>()
  const rows = [...newest, ...holding.filter(h => !newest.some(n => same(n._id, h._id)))]
  const heard = new Map<string, HeardRow>()
  for (const r of rows) if (r.turn && !turnFree(r.turn, now)) heard.set(String(r._id), await holderRow(r.orgId, r.turn.desktopId))
  const waits = rows.some(r => r.waiting.some(w => w.reason === 'printer_unproven'))
  const withDevice = waits ? await Desktop.find({ orgId, status: 'active', 'fiscalDeviceIds.0': { $exists: true } }, { _id: 1 }).lean() : []
  return Promise.all(rows.map(async r => {
    const t = r.turn && !turnFree(r.turn, now) ? r.turn : null
    const printerAwaited = awaitedPrinters(r, withDevice.map(d => String(d._id)), now)
    return {
      version: r.version,
      rev: r.rev,
      state: r.state,
      stoppedBy: r.stoppedBy ?? null,
      stopReason: r.stopReason ?? null,
      stoppedAt: iso(r.stoppedAt),
      stoppedTill: r.stoppedTill ? String(r.stoppedTill) : null,
      stoppedWho: r.stoppedWho ?? null,
      // The newest of each till.
      backAsks: (r.backAsks ?? []).filter((a, i, all) => !all.slice(i + 1).some(b => same(b.desktopId, a.desktopId))).map(a => ({
        id: a.id, desktopId: String(a.desktopId), who: a.who ?? null, reason: a.reason, at: iso(a.at)!, state: a.endedAt ? 'ended' as const : a.takenAt ? 'taken' as const : 'asked' as const,
        ended: a.ended ?? null, endedBy: a.endedBy ?? null, why: a.why ?? null,
      })),
      backPresses: pressesOf(r, now),
      backNotMade: (r.backNotMade ?? []).filter(x => !x.over).map(x => ({ desktopId: String(x.desktopId), at: iso(x.at)!, reason: x.reason ?? null, to: x.to ?? null })),
      firstTillId: r.firstTillId ? String(r.firstTillId) : null,
      turn: t
        ? {
            desktopId: String(t.desktopId), step: t.step, since: iso(t.since)!, installingAt: iso(t.installingAt), refusing: turnRefuses(t, now), legacy: !!t.legacy,
            silent: holderSilent(t, now, holderHeard(t, r.version, heard.get(String(r._id)), now)),
            endable: turnEndable(t, now),
            ...(t.back ? { back: { by: t.back.by, to: t.backTo ?? null } } : {}),
          }
        : null,
      passed: r.passed.map(p => String(p.desktopId)),
      failed: r.failed.map(f => ({ desktopId: String(f.desktopId), reason: f.reason ?? null })),
      skipped: r.skipped.map(s => String(s.desktopId)),
      stuck: crashing
        .filter(d => sameVersion(d.updateRecovery!.version, r.version) && !listed(r.passed, d._id))
        .map(d => ({ desktopId: String(d._id), name: d.name, fallback: d.updateRecovery!.fallback ?? null, reason: d.updateRecovery!.reason ?? null })),
      // #1540: a yes taken back and not heard of since refuses too.
      silentRefused: [...(r.silentRefused ?? []).map(s => String(s.desktopId)), ...(!t && r.turn && turnRefuses(r.turn, now) ? [String(r.turn.desktopId)] : [])],
      alone: aloneOf(r, now),
      waiting: r.waiting.filter(w => stillWaits(w, now)).map(w => ({ desktopId: String(w.desktopId), since: iso(w.since)!, reason: w.reason })),
      checks: checksOf(r, now).map(c => ({
        desktopId: String(c.desktopId), at: iso(c.at)!, outcome: c.outcome, page: c.page, bridge: c.bridge, printer: c.printer,
        ...(c.devices?.length ? { devices: c.devices } : {}), holds: holdsRollout(c),
      })),
      printerAwaited,
      printerHeld: await printerHolders(r, printerAwaited, now),
      ...(await tillsBack(orgId, r, now)),
    }
  }))
}

/**
 * #1506: the card of the version on offer before the org has a record of it, on the cloud: a till that installs there
 * makes none (but an ask at the shell's start, which no shell makes yet), and an admin must be able to *Stop* the version before anything failed. A read: only *Stop* (or a first
 * till named, or a crash report) makes the record. None where there is nothing to stop: no active till, or each runs the
 * version, or a newer one, already. A till whose version cannot be read counts as one that does not. None either where
 * this server is not the org's home: its *Stop* would be refused.
 */
async function offeredCard(orgId: string, version: string): Promise<RolloutView | null> {
  const offered = parseVersion(version)
  if (!offered || !(await isHomeHere(orgId))) return null
  const tills = await Desktop.find({ orgId, status: 'active' }, { appVersion: 1 }).lean()
  const behind = tills.filter(d => before(d.appVersion, offered)).length
  if (!behind) return null
  return {
    version, rev: null, behind, state: 'open', stoppedBy: null, stopReason: null, stoppedAt: null, firstTillId: null, turn: null,
    passed: [], failed: [], skipped: [], stuck: [], silentRefused: [], waiting: [], checks: [], printerAwaited: [],
  }
}

/**
 * What the Desktops page reads: the version on offer, the org's rollouts, and on the cloud the card above (#1506).
 * `cloud` (#1507): each till installs by itself there, so the page does not say that they go one at a time.
 */
export async function rolloutPage(orgId: string, offered: string | null, cloud: boolean): Promise<{ offered: string | null; cloud: boolean; rollouts: RolloutView[] }> {
  // An org's own server makes the record at a till's first ask: its page stays as it is.
  if (!cloud || !offered) return { offered, cloud, rollouts: await rolloutsOf(orgId) }
  const rollouts = await rolloutsOf(orgId, Date.now(), offered)
  const card = rollouts.some(r => r.version === offered) ? null : await offeredCard(orgId, offered)
  return { offered, cloud, rollouts: card ? [card, ...rollouts] : rollouts }
}

export class RolloutError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message)
    this.name = 'RolloutError'
  }
}

async function existing(orgId: string, version: string): Promise<IDesktopRollout> {
  const r = await DesktopRollout.findOne({ orgId, version }).lean<IDesktopRollout>()
  if (!r) throw new RolloutError(404, 'rollout_not_found', `There is no rollout of version ${version} in this organization. Look at the rollout again.`)
  return r
}

/**
 * *Stop*: no till takes the version in this shop until *Release again*. A holder whose install began keeps its turn to its
 * end; one not there yet is told at its next word (`stopped`, or `installing` not acknowledged: #1507).
 *
 * #1506: the version on offer (`offered`) needs no record: *Stop* makes it, as a crash report or a first till named does
 * (`recordOf`: of several at the same moment one makes it, and all write on it). #1494: a stop that stands is not
 * touched, so an admin's *Stop* from a page not read again never takes the who, when and why of a till's failure.
 * Returns whether this one stopped it.
 */
export async function stopRollout(orgId: string, version: string, offered: string | null = null, now = Date.now()): Promise<boolean> {
  if (version === offered) await recordOf(orgId, version)
  else await existing(orgId, version)
  const res = await DesktopRollout.updateOne(
    { orgId, version, state: 'open' },
    { $set: { state: 'stopped', stoppedAt: new Date(now), stoppedBy: 'admin', stopReason: 'admin' }, $inc: { rev: 1 } },
  )
  return res.matchedCount > 0
}

/**
 * *Release again*: the version may be taken again; the tills that failed it may ask again. Returns the tills to tell.
 * #1476 mend 1 (ruling 1): a device's proof of a till that is not in `passed` is dropped with it (as `dropDeviceProof`
 * does), so the next device till waits `printer_unproven` again: a till that failed or went back proved no printer under it.
 *
 * #1494: `seen` is the `rev` the admin's page read, and the one write wins only on it: a till's crash loop recorded since,
 * under the stop that stood, is never cleared unread (409 `rollout_changed`). A page from before it sends none, and is
 * refused too (409 `rollout_page_outdated`): what it showed cannot be known.
 *
 * FR-20.128: every administrator's ask to go back from this version ends with it (`releasedAsks`): the shop wants the version.
 *
 * #1672: the order begins afresh (`orderAfresh`): one other till with a device is the first again. ⚠ Never by taking entries off
 * `deviceTook`: a till released while it still runs the version, or may, holds the others until it does not.
 */
export async function releaseAgain(orgId: string, version: string, seen: number | undefined, now = Date.now()): Promise<string[]> {
  const r = await existing(orgId, version)
  if (seen === undefined) {
    throw new RolloutError(409, 'rollout_page_outdated', 'Nothing was released: this page is from before an update of LGR. Reload it, look at the rollout, and release it again.')
  }
  const unproven = r.printerProof?.by === 'device_status' && !listed(r.passed, r.printerProof.desktopId)
  const asks = releasedAsks(r, now)
  const afresh = orderAfresh(r)
  const released = r.rev === seen && await writeIf(
    r,
    { state: 'open', failed: [], ...afresh.set, ...asks.set, ...(unproven ? { printerAnswered: false } : {}) },
    { $unset: { stoppedAt: '', stoppedBy: '', stopReason: '', stoppedTill: '', stoppedWho: '', ...afresh.unset, ...asks.unset, ...(unproven ? { printerProof: '' } : {}) } },
  )
  if (!released) throw new RolloutError(409, 'rollout_changed', 'Nothing was released: the rollout has changed since this page read it. Look at it again.')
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
 * passes on: a holder whose printing was refused stays refused (`silentRefused`) until it speaks again of that turn
 * (N3), or an admin releases its devices; it finishes, or goes back, by itself at its next start, and gets no new turn
 * meanwhile (#1434 mend 4, ruling 1: `endedTurnOf`; mend 3's freeing by a later turn is gone). A holder still heard from
 * on the version it installs from is not silent (mend 3, F2).
 */
export async function goOnFrom(r: IDesktopRollout, now = Date.now()): Promise<string[]> {
  const t = r.turn && !turnFree(r.turn, now) ? r.turn : null
  if (t && holderSilent(t, now, holderHeard(t, r.version, await holderRow(r.orgId, t.desktopId), now))) {
    const still = turnRefuses(t, now) ? { silentRefused: { name: t.name, desktopId: t.desktopId, deviceIds: t.deviceIds ?? [], at: new Date(now) } } : {}
    const res = await DesktopRollout.updateOne(
      { _id: r._id, orgId: r.orgId, 'turn.name': t.name, 'turn.step': t.step },
      { $set: { turn: null }, $push: { skipped: { desktopId: t.desktopId, at: new Date(now), turn: t.name }, ...still }, $inc: { rev: 1 } },
    )
    if (!res.matchedCount) throw new RolloutError(409, 'turn_changed', 'The turn has moved on since this page read it. Look at the rollout again.')
    return waitersOf(r.orgId, t.desktopId)
  }
  // FR-20.128: tills whose check came to nothing (`held`), or never came: the rollout goes on without them, as they were
  // read. Rule 13: they count no more for the next till with a device either (`deviceTillTookIt`).
  const checks = checksOf(r, now)
  const held = checks.filter(holdsRollout)
  if (held.length) {
    const went = await writeIf(
      r,
      {
        checks: checks.map(c => (held.includes(c) ? { ...c, goneOn: true } : c)),
        ...(r.deviceTook ? { deviceTook: r.deviceTook.filter(b => !listed(held, b.desktopId)) } : {}),
        ...(silentCheck(r.turn, now) ? { turn: null } : {}),
      },
      { $push: { skipped: { $each: held.map(c => ({ desktopId: c.desktopId, at: new Date(now), ...(c.turn ? { turn: c.turn } : {}) })) } } },
    )
    if (!went) throw new RolloutError(409, 'turn_changed', 'The rollout has moved on since this page read it. Look at it again.')
    return waitersOf(r.orgId)
  }
  const first = r.firstTillId
  if (first && !listed(r.passed, first) && !listed(r.skipped, first) && !(t && same(t.desktopId, first))) {
    await DesktopRollout.updateOne(
      { _id: r._id, orgId: r.orgId, firstTillId: first, 'skipped.desktopId': { $ne: first } },
      { $push: { skipped: { desktopId: first, at: new Date(now) } }, $inc: { rev: 1 } },
    )
    return waitersOf(r.orgId, first)
  }
  if (t) {
    throw new RolloutError(
      409,
      'holder_not_silent',
      'The till that holds the turn is not silent: it was heard from in the last 90 seconds on the version it installs from, '
        + 'or its install, its way back or its start on the new version began less than 15 minutes ago. Wait for it, or Stop the rollout.',
    )
  }
  throw new RolloutError(409, 'nothing_to_skip', 'No till is waited for in this rollout.')
}

/**
 * Mend 3 (F3): the Desktops page's "release its devices": the refusal a till gone on without still keeps (its devices
 * and requests by its token) ends, by an admin's word, for a till that will not speak again (switched off for good,
 * retired) or that the admin has seen work. Refused (409) when no rollout keeps one for that till. Returns the
 * versions whose records kept one, for the audit.
 */
export async function releaseTillDevices(orgId: string, desktopId: string): Promise<string[]> {
  const till = await Desktop.findOne({ _id: desktopId, orgId }, { _id: 1 }).lean()
  if (!till) throw new RolloutError(404, 'desktop_not_found', 'Desktop not found')
  const versions = await releaseSilentRefused(orgId, desktopId)
  if (!versions.length && await stillInstallsAlone(orgId, desktopId)) {
    throw new RolloutError(409, 'still_installing', 'An installer began on this till less than 15 minutes ago: it may still be at work. Wait until 15 minutes have passed.')
  }
  if (!versions.length) throw new RolloutError(409, 'nothing_refused', 'No rollout keeps this till\'s printing refused. Look at the rollout again.')
  return versions
}

/** The admin names the first till: the others wait until it has passed, or *Go on without it*. */
export async function nameFirstTill(orgId: string, version: string, desktopId: string): Promise<void> {
  const till = await Desktop.findOne({ _id: desktopId, orgId, status: 'active' }, { _id: 1 }).lean()
  if (!till) throw new RolloutError(404, 'desktop_not_found', 'Desktop not found')
  await recordOf(orgId, version)
  await DesktopRollout.updateOne({ orgId, version }, { $set: { firstTillId: till._id }, $pull: { skipped: { desktopId: till._id } }, $inc: { rev: 1 } })
}

/**
 * #1434 mend 2 (ruling 2): "End this till's turn", an Administrator's word on the Desktops page, for a till whose turn
 * has had no word for 15 minutes (`turnEndable`): its shell cannot say whether its installer still runs, and says
 * nothing (the protocol's section 6), or the till is heard from and so never silent for *Go on without it*. The turn
 * passes on and the tills that wait are told; #1434 mend 3 (ruling 2): a till whose printing the turn refused STAYS
 * refused (`silentRefused`), as after *Go on without it*, since it may still be installing: until it speaks again of
 * that turn, or the admin releases its devices ("release its devices") after a look at the till. #1434 mend 4 (ruling
 * 1): its ask gets no new turn meanwhile (`turn_ended`, `endedTurnOf`).
 * The page's dialog says so; the route keeps who and why in the audit log. The write wins only on the turn read (its
 * name, its step and its last word): a word that came meanwhile refuses it (`turn_changed`). Returns what the audit
 * names and the tills to tell.
 */
export async function endTillTurn(
  orgId: string, desktopId: string, now = Date.now(),
): Promise<{ version: string; turn: string; step: string; notify: string[] }> {
  if (!mongoose.isValidObjectId(desktopId)) throw new RolloutError(404, 'desktop_not_found', 'Desktop not found')
  const till = await Desktop.findOne({ _id: desktopId, orgId }, { _id: 1 }).lean()
  if (!till) throw new RolloutError(404, 'desktop_not_found', 'Desktop not found')
  const r = await DesktopRollout.findOne({ orgId, 'turn.desktopId': till._id }).lean<IDesktopRollout>()
  const t = r?.turn
  if (!r || !t || turnFree(t, now)) throw new RolloutError(409, 'no_turn_held', 'This till holds no turn now. Look at the rollout again.')
  if (!turnEndable(t, now)) {
    throw new RolloutError(
      409,
      'turn_not_quiet',
      'This till said a word of its turn less than 15 minutes ago: it may still be installing. Wait until its turn has had no word for 15 minutes.',
    )
  }
  // Mend 3 (ruling 2): its printing, refused now, stays refused, as after *Go on without it*.
  const still = turnRefuses(t, now) ? { $push: { silentRefused: { name: t.name, desktopId: t.desktopId, deviceIds: t.deviceIds ?? [], at: new Date(now) } } } : {}
  const res = await DesktopRollout.updateOne(
    { _id: r._id, orgId: r.orgId, 'turn.name': t.name, 'turn.step': t.step, 'turn.lastWordAt': t.lastWordAt },
    { $set: { turn: null }, $inc: { rev: 1 }, ...still },
  )
  if (!res.matchedCount) throw new RolloutError(409, 'turn_changed', 'The turn has moved on since this page read it. Look at the rollout again.')
  return { version: r.version, turn: t.name, step: t.step, notify: await waitersOf(r.orgId, t.desktopId) }
}
