import { Desktop, DesktopRollout, type IDesktopRollout, type IRolloutTurn } from 'db/models'
import { mongoose } from 'db/connection'
import {
  LEGACY_HOLD_MS, dropDeviceProof, holderHeard, holderSilent, listed, recordOf, releaseSilentRefused, same, turnFree, turnRefuses, waitersOf,
  type HeardRow,
} from './till-turn.service.js'
import { sameVersion } from './till-turn-crash.service.js'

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
  state: 'open' | 'stopped'
  stoppedBy: string | null
  stopReason: string | null
  stoppedAt: string | null
  firstTillId: string | null
  turn: null | {
    desktopId: string; step: string; since: string; installingAt: string | null; refusing: boolean; legacy: boolean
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
  waiting: Array<{ desktopId: string; since: string; reason: string }>
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null)

/** The holder's own row, as `holderHeard` reads it. */
async function holderRow(orgId: unknown, desktopId: unknown): Promise<HeardRow> {
  return Desktop.findOne({ _id: desktopId, orgId }, { lastSeenAt: 1, appVersion: 1 }).lean<{ lastSeenAt?: Date; appVersion?: string }>()
}

/**
 * The org's rollouts, the newest first: what the Desktops page shows. The record that keeps the org's turn is among
 * them whatever its age (F1): the page shows the turn held even when its version is no longer the one offered. So is
 * every record that keeps a till's printing refused after *Go on without it* (mend 3, F3), so the admin sees why, and
 * every record of a version a till is stuck on (#1488).
 */
export async function rolloutsOf(orgId: string, now = Date.now()): Promise<RolloutView[]> {
  const newest = await DesktopRollout.find({ orgId }).sort({ createdAt: -1 }).limit(3).lean<IDesktopRollout[]>()
  const crashing = await Desktop.find({ orgId, status: 'active', 'updateRecovery.kind': 'crash_loop' }, { name: 1, updateRecovery: 1 }).lean()
  const holding = await DesktopRollout.find({
    orgId,
    $or: [{ 'turn.name': { $exists: true } }, { 'silentRefused.0': { $exists: true } }, { version: { $in: crashing.map(d => d.updateRecovery!.version) } }],
  }).lean<IDesktopRollout[]>()
  const rows = [...newest, ...holding.filter(h => !newest.some(n => same(n._id, h._id)))]
  const heard = new Map<string, HeardRow>()
  for (const r of rows) if (r.turn && !turnFree(r.turn, now)) heard.set(String(r._id), await holderRow(r.orgId, r.turn.desktopId))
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
            silent: holderSilent(t, now, holderHeard(t, r.version, heard.get(String(r._id)), now)),
            endable: turnEndable(t, now),
          }
        : null,
      passed: r.passed.map(p => String(p.desktopId)),
      failed: r.failed.map(f => ({ desktopId: String(f.desktopId), reason: f.reason ?? null })),
      skipped: r.skipped.map(s => String(s.desktopId)),
      stuck: crashing
        .filter(d => sameVersion(d.updateRecovery!.version, r.version) && !listed(r.passed, d._id))
        .map(d => ({ desktopId: String(d._id), name: d.name, fallback: d.updateRecovery!.fallback ?? null, reason: d.updateRecovery!.reason ?? null })),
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

/**
 * *Release again*: the version may be taken again; the tills that failed it may ask again. Returns the tills to tell.
 * #1476 mend 1 (ruling 1): first, a device's proof of a till that is not in `passed` is dropped (`dropDeviceProof`), so
 * the next device till waits `printer_unproven` again: a till that failed or went back proved no printer under it.
 */
export async function releaseAgain(orgId: string, version: string): Promise<string[]> {
  await existing(orgId, version)
  await dropDeviceProof({ orgId, version, $expr: { $not: { $in: ['$printerProof.desktopId', { $ifNull: ['$passed.desktopId', []] }] } } })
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
