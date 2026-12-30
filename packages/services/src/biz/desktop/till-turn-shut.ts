import { Desktop, DesktopRollout, type IDesktop, type IDesktopRollout, type IRolloutTurn } from 'db/models'
import { quietAlone } from './till-yes-end'

/**
 * #1540: **the hub sells on no till whose printer it has reason to believe shut.** A yes the hub sealed may have been
 * heard, and a shell that heard one refuses its printer until it calls the install off. So a sealed yes goes on
 * refusing after it is taken back (`till-turn.service.ts#turnRefuses`), though the turn is free for the others; and a
 * write that takes such a turn off its record keeps the refusal in `silentRefused`, marked `takenBack`: no installer
 * ran under it, so the till's own next ask frees it too, not only its word. Of its DEVICES only, never by the till's
 * token alone: a till with no printer on its shell, and a sale that prints nothing, are served once it is taken back.
 */

/** A turn at a sealed yes that refuses its till's printing: what a write that takes it off the record must keep. */
export const shutByYes = (t: IRolloutTurn | null | undefined): boolean => !!(t && t.step === 'confirmed' && t.refusing && t.sealed && !t.legacy && t.deviceIds?.length)

/** The `$push` that keeps the refusal of a turn taken off its record, or nothing. */
export const keepShut = (t: IRolloutTurn | null | undefined, now: number): Record<string, unknown> =>
  t && shutByYes(t)
    ? { $push: { silentRefused: { name: t.name, desktopId: t.desktopId, deviceIds: t.deviceIds ?? [], at: new Date(now), takenBack: true, yesAt: t.confirmedAt ?? new Date(now), ...(t.seq === undefined ? {} : { seq: t.seq }) } } }
    : {}

/**
 * #1540: **a late copy of the FIRST question frees no yes that was heard.** The shell numbers its questions with its
 * reports' own counter, kept across starts; the yes keeps the number of its second question (`turn.seq`), and an ask
 * with a lower one was sent before it: a copy that came late. Only within `forMs` of that yes (the hub's 2 minutes, by
 * which the shell has opened its printer by itself): a till whose counter began again (its disk restored) is heard
 * after them. A shell that numbers nothing is taken as before.
 */
export const olderThanYes = (seq: number | undefined, yes: { seq?: number; at?: Date | string | null }, now: number, forMs: number): boolean =>
  seq !== undefined && yes.seq !== undefined && seq < yes.seq && !!yes.at && now - new Date(yes.at).getTime() <= forMs

/** When and as which one a report was made: the shell's number of it, and the till's clock with how far that is from ours. */
export interface WordMade { seq?: number; clientTime?: string; skewMs?: number }

/** Nothing is on its way for a day: a word older than that by the till's clock comes from a clock that was set back. */
const COPY_AT_MOST_MS = 24 * 60 * 60_000

/**
 * #1724 (FR-20.139): **a late copy of `back_not_made` ends no later yes.** A till's own turn keeps one name through several
 * ways back, so the name (row 90) does not say which yes the word answers. Late: numbered below the second question of
 * the yes that stands, AND made before that yes by the till's clock.
 * ⚠ In every doubt it is NOT late: a word that answers this yes, taken as late, leaves a till that prints nothing. A
 * disk that takes nothing gives the question and the word the same number; a counter that began again (the shell's file
 * lost, or an earlier one back after a power cut) gives the word a lower one, and only the clock tells it from a copy.
 * `skewMs` is read from a report or a heartbeat that took its time to come, so it places a word later than it was made,
 * never earlier: a copy is made 10 s (the notice) or more before the next yes.
 */
export function lateNotMade(yes: { seq?: number; wayBackAt?: Date | string | null }, made: WordMade, now: number): boolean {
  if (made.seq === undefined || yes.seq === undefined || made.seq >= yes.seq) return false
  const at = Date.parse(made.clientTime ?? '') - (made.skewMs ?? 0)
  // No clock to ask (no shell that numbers its reports sends none): the number alone.
  if (Number.isNaN(at) || !yes.wayBackAt) return true
  return at < new Date(yes.wayBackAt).getTime() && now - at <= COPY_AT_MOST_MS
}

/**
 * #1540: the till asks, so its shell keeps no turn and its printer is open: the refusal of its yeses taken back ends.
 * False when one stays, the ask being older than that yes.
 */
export async function freeTakenBack(orgId: string, desktopId: unknown, seq: number | undefined, now: number, forMs: number): Promise<boolean> {
  const mine = { desktopId, takenBack: true }
  const rows = await DesktopRollout.find({ orgId, silentRefused: { $elemMatch: mine } }, { silentRefused: 1 }).lean<IDesktopRollout[]>()
  let all = true
  for (const s of rows.flatMap(r => r.silentRefused.filter(x => x.takenBack && id(x.desktopId) === id(desktopId)))) {
    if (olderThanYes(seq, { seq: s.seq, at: s.yesAt }, now, forMs)) { all = false; continue }
    await DesktopRollout.updateMany({ orgId, silentRefused: { $elemMatch: { ...mine, name: s.name } } }, { $pull: { silentRefused: { ...mine, name: s.name } }, $inc: { rev: 1 } })
  }
  return all
}

/**
 * #1540: whether the till's refusal ends only by its own word or an admin's hand: a yes taken back, a turn ended, or one
 * still refusing whose last word is older than the 2 minutes (`quiet`), at `installing` and `going_back` too: a till
 * stuck there is told where to turn, not to try again in a minute for ever. FR-20 B59: so is one whose `installing` with no
 * turn is that old.
 */
export async function refusalWaits(orgId: string, who: { deviceId?: string; desktopId?: string }, quiet: (t: IRolloutTurn) => boolean): Promise<boolean> {
  const kept: Record<string, unknown>[] = [
    ...(who.deviceId ? [{ deviceIds: who.deviceId }] : []),
    ...(who.desktopId ? [{ desktopId: who.desktopId, takenBack: { $ne: true } }] : []),
  ]
  if (!kept.length) return false
  if (await DesktopRollout.exists({ orgId, silentRefused: { $elemMatch: { $or: kept } } })) return true
  if (await quietAlone(orgId, who)) return true
  const its: Record<string, unknown>[] = [
    ...(who.deviceId ? [{ 'turn.deviceIds': who.deviceId }] : []),
    ...(who.desktopId ? [{ 'turn.desktopId': who.desktopId, 'turn.step': { $in: ['installing', 'going_back'] } }] : []),
  ]
  const r = await DesktopRollout.findOne({ orgId, 'turn.refusing': true, $or: its }, { turn: 1 }).lean<IDesktopRollout>()
  return !!r?.turn && quiet(r.turn)
}

/** A turn begun this long ago and over: its till, heard since on another version, installed nothing under it. */
const LONG_AGO_MS = 15 * 60_000
const id = (x: unknown) => String(x)
/** Whether the till reported since its newest connection. A row that keeps no connection says nothing against it. */
const saidItsVersion = (p: IDesktop['lastPresence']): boolean =>
  !p?.connectedAt || (!!p.report?.takenAt && new Date(p.report.takenAt).getTime() >= new Date(p.connectedAt).getTime())

/**
 * #1541: whether a till with a device took the version, so that the next one waits for a printer that answered under it.
 * `deviceTillTook` alone says only that one began to: it stays set when that turn comes back with nothing installed.
 *
 * `deviceTook` keeps each till that began (`installing` acknowledged); its `give_back` takes it off, its `started` or
 * its verdict marks it `ran`. One that is neither counts while its turn is held, and after it unless its row says that
 * nothing was installed: revoked, or heard since on another version. Not heard since, nobody can say: it counts. ⚠ Heard is
 * its REPORT: a shell connects before it says what it runs, so a row seen by its newest connection alone names the version before.
 * A record from before the list has the flag alone: it counts when a till with a device passed, failed, was gone on
 * without or said a verdict, or runs the version now. So a rollout stuck before this update frees itself.
 *
 * #1672, *Release again* (`tookBeforeRelease`): the order begins afresh. A till that took the version before it counts only
 * while it may still run it: its row runs it, or it began to install and was not heard since. One that went back holds
 * nobody, so one other till with a device is the first again; that one counts for good, as every first does. A till no longer
 * active holds nobody then either: a person has looked.
 *
 * Each till that counts, and why, for the Desktops page too: `turn`: its turn is held; `runs`: it runs the version now;
 * `unheard`: it may have installed it, and was not heard since (a shell from before the turn too: `legacyTook`); `left`: it ran it and does not now, which only a *Release
 * again* ends.
 */
export type TookWhy = 'turn' | 'runs' | 'unheard' | 'left'
export async function tookBefore(r: IDesktopRollout): Promise<Array<{ desktopId: string; why: TookWhy }>> {
  if (!r.deviceTillTook) return []
  const began = r.deviceTook ?? []
  const released = r.tookBeforeRelease && new Set(r.tookBeforeRelease)
  // FR-20.128, rule 13: one gone on without at its check counts no more, but by a later turn of its own.
  const without = new Set((r.checks ?? []).filter(c => c.goneOn && !began.some(b => id(b.desktopId) === id(c.desktopId))).map(c => id(c.desktopId)))
  const said = new Set(released ? [] : [...r.passed, ...r.failed, ...r.skipped, ...(r.verdicts ?? [])].map(x => id(x.desktopId)))
  const rows = await Desktop.find(
    { orgId: r.orgId, $or: [{ _id: { $in: [...said, ...began.map(b => id(b.desktopId))] } }, { status: 'active', appVersion: r.version }] },
    { status: 1, appVersion: 1, lastSeenAt: 1, fiscalDeviceIds: 1, 'lastPresence.connectedAt': 1, 'lastPresence.report.takenAt': 1 },
  ).lean()
  const row = new Map(rows.map(d => [id(d._id), d]))
  const why = (desktopId: string): TookWhy | null => {
    const d = row.get(desktopId)
    const mine = began.filter(b => id(b.desktopId) === desktopId)
    // Asked only while no turn is held: a shell from before the turn still named there is one whose hold ran out.
    if (mine.some(b => b.turn === r.turn?.name && !r.turn.legacy)) return 'turn'
    const active = d?.status === 'active'
    const runs = d?.appVersion === r.version && (d.fiscalDeviceIds ?? []).length > 0 && !without.has(desktopId)
    if (runs && active) return 'runs'
    if (mine.some(b => b.ran && !released?.has(b.turn))) return 'left'
    if (!d || without.has(desktopId)) return null
    if (runs && !released) return 'left'
    if (!mine.length) return said.has(desktopId) && (d.fiscalDeviceIds ?? []).length > 0 ? 'left' : null
    const heardSince = (at: Date) => saidItsVersion(d.lastPresence) && !!d.lastSeenAt && new Date(d.lastSeenAt).getTime() > new Date(at).getTime() + LONG_AGO_MS
    return active && mine.some(b => !b.ran && !heardSince(b.at)) ? 'unheard' : null
  }
  return [...new Set([...began.map(b => id(b.desktopId)), ...row.keys()])].flatMap(desktopId => {
    const its = why(desktopId)
    return its ? [{ desktopId, why: its }] : []
  })
}

export const deviceTillTookIt = async (r: IDesktopRollout): Promise<boolean> => (await tookBefore(r)).length > 0

/**
 * What *Release again* writes so that the order begins afresh (#1672): the turns taken before it, the tills that failed (their
 * shells take the version by themselves no more), and no first till where the one named is among them.
 */
export function orderAfresh(r: IDesktopRollout): { set: Record<string, unknown>; unset: Record<string, unknown> } {
  const failed = new Map([...(r.failedBeforeRelease ?? []), ...r.failed.map(f => f.desktopId)].map(x => [id(x), x]))
  return {
    set: {
      ...(r.deviceTillTook ? { tookBeforeRelease: (r.deviceTook ?? []).map(b => b.turn) } : {}),
      ...(failed.size ? { failedBeforeRelease: [...failed.values()] } : {}),
    },
    unset: r.firstTillId && r.failed.some(f => id(f.desktopId) === id(r.firstTillId)) ? { firstTillId: '' } : {},
  }
}

/**
 * #1672 mend: a shell from before the turn never says `installing`, so once the version was released again its hold itself
 * counts as an install begun, at the latest at the hold's end (`until`): seen after that on another version, it installed
 * nothing. Written with the hold, and again with each request that prolongs it. Before any *Release again* it is not kept (Known
 * limits of the protocol's page).
 */
export const legacyTook = (r: Pick<IDesktopRollout, 'deviceTook' | 'tookBeforeRelease'>, till: { _id: unknown; fiscalDeviceIds?: unknown[] }, turn: string, until: number): Record<string, unknown> =>
  r.tookBeforeRelease && till.fiscalDeviceIds?.length
    ? { deviceTook: [...(r.deviceTook ?? []).filter(b => b.turn !== turn), { desktopId: till._id, turn, at: new Date(until - LONG_AGO_MS) }] }
    : {}

/** A word of a till about its turn: `give_back` says nothing was installed under it, any other that it was. */
export const tookAfter = (r: Pick<IDesktopRollout, 'deviceTook'>, turn: string, installed: boolean): Record<string, unknown> =>
  r.deviceTook?.some(b => b.turn === turn)
    ? { deviceTook: installed ? r.deviceTook.map(b => (b.turn === turn ? { ...b, ran: true } : b)) : r.deviceTook.filter(b => b.turn !== turn) }
    : {}

/** The same word of a turn that is over (an admin ended it, or the rollout went on without it). */
export async function tookAfterEnd(orgId: string, desktopId: unknown, turn: string, installed: boolean): Promise<void> {
  const its = { orgId, deviceTook: { $elemMatch: { turn, desktopId } } }
  await DesktopRollout.updateMany(its, installed ? { $set: { 'deviceTook.$.ran': true }, $inc: { rev: 1 } } : { $pull: { deviceTook: { turn } }, $inc: { rev: 1 } })
}
