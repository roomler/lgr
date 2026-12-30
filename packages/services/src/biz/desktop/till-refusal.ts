import { DesktopRollout } from 'db/models'
import { TAKE_BACK_MS, turnRefuses } from './till-turn.service'
import { yesSaid } from './till-yes-end'

/**
 * #1287, "The turn" (row 67): what the rollout's record says to whoever would print, at the device's turn and at the doors.
 * Of `till-turn.service.ts`, which it left when that passed 1 000 lines (FR-32.26). ⚠ The two read each other's functions, so
 * nothing here runs as the file loads.
 */

const ms = (d: Date | string | null | undefined): number => (d == null ? 0 : new Date(d).getTime())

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
