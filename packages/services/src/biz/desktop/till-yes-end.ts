import { DesktopRollout, type IDesktopRollout, type IRolloutYes } from 'db/models'
import { mongoose } from 'db/connection'

/**
 * FR-20 B59: how a yes with no turn (`till-yes-alone.service.ts`) ends when its till says nothing after `installing`.
 * Nothing but its till's word ends such a yes by itself, so the Desktops page shows it from its `installing`, and an
 * administrator may release it once 15 minutes passed with no word (row 41), as a till gone on without.
 */

/** ⚠ `until` of a yes past its `installing`: the till's port may be closed, so no clock ends it. */
export const NO_END = new Date('9999-12-31T00:00:00.000Z')
/** With no word for this long after `installing` its till is silent (row 41): the gate waits no longer than that either. */
export const ALONE_SILENT_MS = 15 * 60_000
/** As a turn's (`till-turn.service.ts#TAKE_BACK_MS`): from here on the seller is told where to turn. */
const QUIET_MS = 2 * 60_000

const ms = (d: Date | string | null | undefined): number => (d == null ? 0 : new Date(d).getTime())
/** A yes past its `installing`: only the till's word ends it, or an administrator's. */
export const yesInstalls = (y: Pick<IRolloutYes, 'until'>): boolean => ms(y.until) >= NO_END.getTime()
/** Whether the hub has said this yes: it stands for its 2 minutes from then. Before, it is only asked for, and stands for a part's life (#1845). */
export const yesSaid = (y: Pick<IRolloutYes, 'at' | 'until'>): boolean => ms(y.until) - ms(y.at) >= QUIET_MS
const silent = (y: IRolloutYes, now: number): boolean => now - ms(y.at) >= ALONE_SILENT_MS

/** The record keeps a till that installs with no turn: the page shows it whatever its version. */
export const HOLDS_ALONE = { 'yeses.until': NO_END }

/** The tills that install with no turn, as the Desktops page shows them. `silent`: "release its devices" is offered. */
export const aloneOf = (r: Pick<IDesktopRollout, 'yeses'>, now: number): Array<{ desktopId: string; since: string; silent: boolean }> =>
  (r.yeses ?? []).flatMap(y => (y.desktopId && yesInstalls(y) ? [{ desktopId: String(y.desktopId), since: new Date(y.at).toISOString(), silent: silent(y, now) }] : []))

/** The till's yeses with no turn that refuse now: no device is moved onto it meanwhile (`desktop.service.ts#updateDesktop`). */
export async function yesesAloneOf(orgId: string, desktopId: string, now = Date.now()): Promise<IRolloutYes[]> {
  const rows = await DesktopRollout.find({ orgId, 'yeses.desktopId': desktopId }, { yeses: 1 }).lean<IDesktopRollout[]>()
  return rows.flatMap(r => r.yeses.filter(y => String(y.desktopId) === desktopId && ms(y.until) > now))
}

/** Whether such an install, of the till or of one that carries the device, began more than 2 minutes ago (`refusalWaits`). */
export async function quietAlone(orgId: string, who: { deviceId?: string; desktopId?: string }, now = Date.now()): Promise<boolean> {
  const its = [...(who.deviceId ? [{ deviceIds: who.deviceId }] : []), ...(who.desktopId ? [{ desktopId: who.desktopId }] : [])]
  return !!its.length && !!(await DesktopRollout.exists({ orgId, yeses: { $elemMatch: { until: NO_END, at: { $lt: new Date(now - QUIET_MS) }, $or: its } } }))
}

/** Whether the till began an install with no turn less than 15 minutes ago: nobody releases its devices yet. */
export async function stillInstallsAlone(orgId: string, desktopId: string, now = Date.now()): Promise<boolean> {
  const rows = await DesktopRollout.find({ orgId, yeses: { $elemMatch: { desktopId, until: NO_END, at: { $gt: new Date(now - ALONE_SILENT_MS) } } } }, { _id: 1 }).lean()
  return rows.length > 0
}

/**
 * The refusal of the till's yeses with no turn, released: by an administrator's word those silent for 15 minutes; for a
 * till that is `gone` (revoked, deleted) every one, since nobody would end it, and an `installing` of it is then not
 * acknowledged; with `deviceIds` (moved off the till) those devices only. Returns the versions whose records kept one.
 */
export async function releaseAlone(orgId: string, desktopId: string, deviceIds: string[] | undefined, gone: boolean, now = Date.now()): Promise<string[]> {
  const id = new mongoose.Types.ObjectId(desktopId)
  const its = gone || deviceIds ? { desktopId: id } : { desktopId: id, until: NO_END, at: { $lte: new Date(now - ALONE_SILENT_MS) } }
  const rows = await DesktopRollout.find({ orgId, yeses: { $elemMatch: its } }, { version: 1 }).lean<IDesktopRollout[]>()
  if (!rows.length) return []
  const kept = { orgId, yeses: { $elemMatch: its } }
  if (deviceIds) await DesktopRollout.updateMany(kept, { $pull: { 'yeses.$[e].deviceIds': { $in: deviceIds } }, $inc: { rev: 1 } }, { arrayFilters: [{ 'e.desktopId': id }] })
  else await DesktopRollout.updateMany(kept, { $pull: { yeses: its }, $inc: { rev: 1 } })
  return rows.map(r => r.version)
}
