/**
 * #1646: the OTHER fiscal devices a till session printed on. A storno prints on the device that printed its sale (#1640), so
 * a session that sells on B leaves a slip on A. Its close prints the Z of the device it closes on, and of no other: another
 * cashier may be selling on A, and a Z closes the whole device's day. So the preview, the close's answer and the session's
 * report name A, and say whether LGR has a Z of it since: one it has none of is printed from the device's page.
 *
 * ⚠ "Owes" is what LGR has on record, never what the device says: a Z printed on its keypad, or one whose answer was lost,
 * is not on it. The screens say it so ("LGR has no Z-report of that device since then").
 */
import { AuditLog, FiscalDevice, Invoice, POSSession, type IFiscalDevice } from 'db/models'
import { logger } from 'services/logger'
import { deviceName, type DeviceName } from './close-not-recorded.js'

export interface OtherDevice extends DeviceName { owesZ: boolean }

interface SessionPrints { _id?: unknown; id?: unknown; deviceFloat?: { state?: string; deviceNumber?: string; registeredAt?: Date | string } }
interface Slip { register?: { fiscalDeviceNumber?: string; printedAt?: Date; fiscal?: { printedAt?: Date; attemptedAt?: Date } }; createdAt: Date }

/** Each device but `own` that has a fiscal slip of this session, or its opening amount, by number, and when the last one was. */
async function lastSlips(orgId: string, session: SessionPrints, own: string): Promise<Map<string, Date>> {
  const last = new Map<string, Date>()
  const add = (number: string, at: Date) => { if (at > (last.get(number) ?? new Date(0))) last.set(number, at) }
  // Printed, or may have. A text slip moves none of a device's counters, so no Z is owed for it (`isFiscal`).
  const slips = await Invoice.find(
    {
      orgId, 'register.sessionId': session._id ?? session.id, 'register.isFiscal': true, 'register.fiscal.state': { $in: ['printed', 'unknown'] },
      'register.fiscalDeviceNumber': { $nin: [own, null, ''] },
    },
    { 'register.fiscalDeviceNumber': 1, 'register.printedAt': 1, 'register.fiscal.printedAt': 1, 'register.fiscal.attemptedAt': 1, createdAt: 1 },
  ).lean<Slip[]>().exec()
  for (const { register: r, createdAt } of slips) add(String(r!.fiscalDeviceNumber), r!.fiscal?.printedAt ?? r!.printedAt ?? r!.fiscal?.attemptedAt ?? createdAt)
  const float = session.deviceFloat
  if (float?.state === 'registered' && float.deviceNumber && float.deviceNumber !== own) add(float.deviceNumber, new Date(float.registeredAt ?? 0))
  return last
}

/** Whether LGR has a Z of this device after `since`: a session's (its close's, or one it owed), or one from the device's page. */
async function hasZSince(orgId: string, deviceId: IFiscalDevice['_id'], since: Date): Promise<boolean> {
  if (await POSSession.exists({ orgId, fiscalDeviceId: deviceId, fiscalClosedAt: { $gt: since } }).exec()) return true
  // The page's Z is kept on the trail alone (`fiscal-device.controller.ts`). ⚠ By the ObjectId, as the trail stores an id
  // (`entityId` is Mixed: a string is compared as a string, and finds nothing).
  return !!(await AuditLog.exists({ orgId, entityType: 'fiscal_device', entityId: deviceId, action: 'z_report', timestamp: { $gt: since } }).exec())
}

/**
 * The other devices of a session, as a field of an answer: none at all when there are none, so a session on one device
 * answers what it always did. `own` is the device its close uses, or used; with none (no active device in the warehouse, a
 * session closed on none) nothing is said: there is no close on a device to tell the others from.
 */
export async function otherDevicesOf(orgId: string, session: SessionPrints, own: { deviceNumber?: unknown } | null | undefined): Promise<{ otherDevices?: OtherDevice[] }> {
  if (!own) return {}
  const otherDevices: OtherDevice[] = []
  for (const [deviceNumber, at] of await lastSlips(orgId, session, String(own.deviceNumber))) {
    const row = await FiscalDevice.findOne({ orgId, deviceNumber }, { name: 1, deviceNumber: 1 }).lean().exec()
    otherDevices.push(row ? { ...deviceName(row), owesZ: !(await hasZSince(orgId, row._id, at)) } : { name: deviceNumber, owesZ: true })
  }
  return otherDevices.length ? { otherDevices } : {}
}

/** The same once a session is closed: a look that fails is logged, and never makes a close that is done answer an error. */
export async function otherDevicesOfClosed(orgId: string, session: SessionPrints, own: { deviceNumber?: unknown } | null | undefined): Promise<{ otherDevices?: OtherDevice[] }> {
  try {
    return await otherDevicesOf(orgId, session, own)
  } catch (e) {
    logger.warn({ orgId, sessionId: String(session._id ?? session.id), err: (e as Error)?.message }, 'The session is closed; whether another device it printed on owes a Z-report could not be read')
    return {}
  }
}
