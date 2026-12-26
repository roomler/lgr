import { Desktop, DesktopRollout, type IDesktopRollout, type IRolloutTurn } from 'db/models'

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
 * stuck there is told where to turn, not to try again in a minute for ever.
 */
export async function refusalWaits(orgId: string, who: { deviceId?: string; desktopId?: string }, quiet: (t: IRolloutTurn) => boolean): Promise<boolean> {
  const kept: Record<string, unknown>[] = [
    ...(who.deviceId ? [{ deviceIds: who.deviceId }] : []),
    ...(who.desktopId ? [{ desktopId: who.desktopId, takenBack: { $ne: true } }] : []),
  ]
  if (!kept.length) return false
  if (await DesktopRollout.exists({ orgId, silentRefused: { $elemMatch: { $or: kept } } })) return true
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

/**
 * #1541: whether a till with a device took the version, so that the next one waits for a printer that answered under it.
 * `deviceTillTook` alone says only that one began to: it stays set when that turn comes back with nothing installed.
 *
 * `deviceTook` keeps each till that began (`installing` acknowledged); its `give_back` takes it off, its `started` or
 * its verdict marks it `ran`. One that is neither counts while its turn is held, and after it unless its row says that
 * nothing was installed: revoked, or heard since on another version. Not heard since, nobody can say: it counts.
 * A record from before the list has the flag alone: it counts when a till with a device passed, failed, was gone on
 * without or said a verdict, or runs the version now. So a rollout stuck before this update frees itself.
 */
export async function deviceTillTookIt(r: IDesktopRollout): Promise<boolean> {
  if (!r.deviceTillTook) return false
  const began = r.deviceTook ?? []
  if (began.some(b => b.ran || b.turn === r.turn?.name)) return true
  // FR-20.128, rule 13: one gone on without at its check counts no more, but by a later turn of its own.
  const without = new Set((r.checks ?? []).filter(c => c.goneOn && !began.some(b => id(b.desktopId) === id(c.desktopId))).map(c => id(c.desktopId)))
  const said = new Set([...r.passed, ...r.failed, ...r.skipped, ...(r.verdicts ?? [])].map(x => id(x.desktopId)))
  const rows = await Desktop.find(
    { orgId: r.orgId, $or: [{ _id: { $in: [...said, ...began.map(b => id(b.desktopId))] } }, { status: 'active', appVersion: r.version }] },
    { status: 1, appVersion: 1, lastSeenAt: 1, fiscalDeviceIds: 1 },
  ).lean()
  return rows.some(d => {
    if (without.has(id(d._id))) return false
    if (d.appVersion === r.version && (d.fiscalDeviceIds ?? []).length) return true
    const mine = began.filter(b => id(b.desktopId) === id(d._id))
    if (!mine.length) return said.has(id(d._id)) && (d.fiscalDeviceIds ?? []).length > 0
    if (d.status !== 'active') return false
    return !mine.every(b => d.lastSeenAt && new Date(d.lastSeenAt).getTime() > new Date(b.at).getTime() + LONG_AGO_MS)
  })
}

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
