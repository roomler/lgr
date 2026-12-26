import { Desktop, FiscalPresence } from 'db/models'
import { DEAD_MS, beatWithin } from '../fiscal-presence.service'

/** #1649: a PC refused because another is connected as its till asks again once a minute: three of its questions. */
const TWIN_MS = 180_000

/**
 * #1287 (B56): the devices a till's shell HOLDS, beside those an admin assigned to it (`Desktop.fiscalDeviceIds`). A
 * bridge outlives its assignment: a device taken off the till stays on its port until the hub lets the bridge go
 * (`api/websocket/fiscal-bridge-device.ts#letGoNotOurs`), and until then a receipt may be open on it that an install of that
 * till would cut. So "does this till sell" and the yes at the second question read both.
 *
 * By the presence rows, which every process writes before it routes a bridge. One that went stale only just now counts
 * too (twice `DEAD_MS`, as `api/lib/till-turn.ts#STALE_HOLDER_MS`): its process may be slow and still printing. ⚠ By the
 * database's clock (`beatWithin`, #1630): by this process's, 30 s ahead of it, a till that prints read as one that holds nothing.
 */
export async function devicesHeldBy(orgId: string, desktopId: unknown, maxTimeMS?: number): Promise<string[]> {
  const q = FiscalPresence.find(
    { orgId, kind: 'desktop', desktopId: String(desktopId), ...beatWithin(2 * DEAD_MS) },
    { deviceId: 1 },
  )
  if (maxTimeMS) q.maxTimeMS(maxTimeMS)
  return (await q.lean().exec()).map(r => String(r.deviceId))
}

/** The devices the till is assigned, and those its bridges hold besides, each once. */
export async function devicesOfTill(orgId: string, till: { _id: unknown; fiscalDeviceIds?: unknown[] | null }, maxTimeMS?: number): Promise<string[]> {
  return [...new Set([...(till.fiscalDeviceIds ?? []).map(String), ...(await devicesHeldBy(orgId, till._id, maxTimeMS))])]
}

/**
 * Whether the till may hold the device now: its row carries it, and it is not revoked. A revoked till hears so, for good, when
 * it comes again. One with no row here is not answered for (true): it may be a move's import that has not put it back yet (#1222).
 */
export async function carriesNow(orgId: string, desktopId: string, deviceId: string): Promise<boolean> {
  return !(await Desktop.exists({ _id: desktopId, orgId, $or: [{ status: 'revoked' }, { fiscalDeviceIds: { $ne: deviceId } }] }))
}

/** The devices still held by a till that is not assigned them, by till: what the Desktops page shows meanwhile. */
export async function devicesBeingLetGo(orgId: string, tills: Array<{ _id: unknown; fiscalDeviceIds?: unknown[] | null }>): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (!tills.length) return out
  const rows = await FiscalPresence.find(
    { orgId, kind: 'desktop', desktopId: { $in: tills.map(t => String(t._id)) }, ...beatWithin(DEAD_MS) },
    { deviceId: 1, desktopId: 1 },
  ).lean().exec()
  for (const t of tills) {
    const carried = new Set((t.fiscalDeviceIds ?? []).map(String))
    const still = rows.filter(r => r.desktopId === String(t._id) && !carried.has(String(r.deviceId))).map(r => String(r.deviceId))
    if (still.length) out.set(String(t._id), still)
  }
  return out
}

/** #1649: the devices of each till that a second PC, connected as that same till, asks for: what the Desktops page says of it. */
export async function devicesTwoPcsWant(orgId: string, tills: Array<{ _id: unknown }>): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (!tills.length) return out
  const rows = await FiscalPresence.find(
    { orgId, kind: 'desktop', desktopId: { $in: tills.map(t => String(t._id)) }, $and: [beatWithin(DEAD_MS), { $expr: { $gte: ['$twinAt', { $subtract: ['$$NOW', TWIN_MS] }] } }] },
    { deviceId: 1, desktopId: 1 },
  ).lean().exec()
  for (const r of rows) out.set(r.desktopId!, [...(out.get(r.desktopId!) ?? []), String(r.deviceId)])
  return out
}
