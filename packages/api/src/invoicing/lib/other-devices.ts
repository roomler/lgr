/**
 * #1646: the OTHER fiscal devices a till session printed on. A storno prints on the device that printed its sale (#1640), so
 * a session that sells on B leaves a slip on A. Its close prints the Z of the device it closes on, and of no other: another
 * cashier may be selling on A, and a Z closes the whole device's day. So the preview, the close's answer and the session's
 * report name A, and say whether LGR has a Z of it since: one it has none of is printed from the device's page.
 *
 * ⚠ "Owes" is what LGR has on record, never what the device says: a Z printed on its keypad, or one whose answer was lost,
 * is not on it. The screens say it so ("LGR has no Z-report of that device since then"), and a second Z is what they must not
 * lead to: with a session open on that device its own close prints the Z (`sessionOpen`), and one LGR has out of use has its
 * day closed on the device itself (`gone`).
 */
import { AuditLog, FiscalDevice, Invoice, POSSession, type IFiscalDevice } from 'db/models'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { momentTyped } from 'services/biz/cash-register/in-doubt'
import { livePresence } from 'services/biz/fiscal-presence.service'
import { logger } from 'services/logger'
import { CARRIES_LGRS_Z, deviceName, type DeviceName } from './close-not-recorded.js'

/** Of one that owes a Z: `sessionOpen`, another session works on it, whose close prints it; `gone`, inactive in LGR or with no row, so LGR prints none. */
export interface OtherDevice extends DeviceName { owesZ: boolean; sessionOpen?: true; gone?: true }

interface SessionPrints { _id?: unknown; id?: unknown; status?: string; deviceFloat?: { state?: string; deviceNumber?: string; registeredAt?: Date | string } }
interface OwnDevice { id?: unknown; _id?: unknown; deviceNumber?: unknown }
interface Slip { type?: string; register?: { fiscalDeviceNumber?: string; printedAt?: Date; settled?: { printed?: boolean }; fiscal?: { printedAt?: Date; attemptedAt?: Date } }; createdAt: Date }

/**
 * What printed, or may have. A print that failed did not, unless a doubt, a receipt that came out after all or a number of
 * one says otherwise (`record-printed.ts`, `said-reversed.ts`). A document that says nothing of its print counts. The automatic
 * close asks the same of a session's documents (#1646): one filter for both.
 */
export const MAY_HAVE_PRINTED = {
  $or: [
    { 'register.fiscal.state': { $nin: ['failed', 'none'] } },
    { 'register.fiscal.inDoubt': true },
    { 'register.fiscal.alsoPrinted': { $exists: true } },
    { 'register.settled.alsoPrinted': { $exists: true } },
    { 'register.settled.mayHavePrinted': { $exists: true } },
    { 'register.reversedReceipts.0': { $exists: true } },
    { 'register.provedReceipts.0': { $exists: true } },
  ],
}

/** Proof that nothing of a print was sent: `attemptedAt` is stored before its first command. */
const NEVER_SENT = { 'register.fiscal.state': 'pending', 'register.fiscal.attemptedAt': null }

/**
 * When a slip printed. ⚠ One in doubt that a person said printed has the moment they SAID it (`settle.service.ts`), which may be
 * after the Z that closed its day: it printed when LGR tried to (`attemptedAt`, stored before the first command). One by hand,
 * or whose moment was typed off the slip, has the slip's.
 */
function printedWhen(slip: Slip): Date {
  const { settled, fiscal } = slip.register!
  const byWord = settled?.printed && !momentTyped(slip)
  return (byWord ? undefined : fiscal?.printedAt) ?? fiscal?.attemptedAt ?? slip.createdAt
}

/** Each device but `own` that has a fiscal slip of this session, or its opening amount, by number, and when the last one was. */
async function lastSlips(orgId: string, session: SessionPrints, own: string): Promise<Map<string, Date>> {
  const last = new Map<string, Date>()
  const add = (number: string, at: Date) => { if (at > (last.get(number) ?? new Date(0))) last.set(number, at) }
  // A text slip moves none of a device's counters, so no Z is owed for it (`isFiscal`).
  const slips = await Invoice.find(
    {
      orgId, 'register.sessionId': session._id ?? session.id, 'register.isFiscal': true,
      'register.fiscalDeviceNumber': { $nin: [own, null, ''] }, ...MAY_HAVE_PRINTED, $nor: [NEVER_SENT],
    },
    { type: 1, 'register.fiscalDeviceNumber': 1, 'register.printedAt': 1, 'register.settled': 1, 'register.fiscal.printedAt': 1, 'register.fiscal.attemptedAt': 1, createdAt: 1 },
  ).lean<Slip[]>().exec()
  for (const slip of slips) add(String(slip.register!.fiscalDeviceNumber), printedWhen(slip))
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
 * Whether another session that is not closed works on this device, so that its own close prints the Z: its newest document but
 * a storno, which prints on its sale's device, is there, or with none its opening amount. ⚠ One that carries LGR's Z closes
 * without one.
 */
async function sessionOpenOn(orgId: string, deviceNumber: string, but: unknown): Promise<boolean> {
  const open = await POSSession.find({ orgId, status: { $ne: 'closed' }, _id: { $ne: but }, $nor: [CARRIES_LGRS_Z] }, { 'deviceFloat.deviceNumber': 1 }).lean().exec()
  for (const s of open) {
    const newest = await Invoice.findOne(
      { orgId, 'register.sessionId': s._id, type: { $nin: ['cash_storno', 'payment_storno'] }, 'register.fiscalDeviceNumber': { $nin: [null, ''] } },
      { 'register.fiscalDeviceNumber': 1 },
    ).sort({ _id: -1 }).lean<Slip>().exec()
    if ((newest?.register?.fiscalDeviceNumber ?? s.deviceFloat?.deviceNumber) === deviceNumber) return true
  }
  return false
}

/**
 * The other devices of a session, as a field of an answer: none at all when there are none, so a session on one device
 * answers what it always did. `own` is the device its close uses, or used; with none (no active device in the warehouse, a
 * session closed on none) nothing is said: there is no close on a device to tell the others from.
 */
export async function otherDevicesOf(orgId: string, session: SessionPrints, own: OwnDevice | null | undefined): Promise<{ otherDevices?: OtherDevice[] }> {
  if (!own) return {}
  const otherDevices: OtherDevice[] = []
  for (const [deviceNumber, at] of await lastSlips(orgId, session, String(own.deviceNumber))) {
    const row = await FiscalDevice.findOne({ orgId, deviceNumber }, { name: 1, deviceNumber: 1, isActive: 1 }).lean().exec()
    const owesZ = !row || !(await hasZSince(orgId, row._id, at))
    const gone = owesZ && !row?.isActive
    const sessionOpen = owesZ && !gone && await sessionOpenOn(orgId, deviceNumber, session._id ?? session.id)
    otherDevices.push({ ...(row ? deviceName(row) : { name: deviceNumber }), owesZ, ...(gone ? { gone } : {}), ...(sessionOpen ? { sessionOpen } : {}) })
  }
  return otherDevices.length ? { otherDevices } : {}
}

/** Some process holds the device now, this one or another. */
const held = async (orgId: string, d: OwnDevice): Promise<boolean> =>
  isDeviceConnected(String(d.id ?? d._id)) || !!(await livePresence({ orgId, deviceNumber: String(d.deviceNumber) }))

/**
 * The same for a screen, which it never costs its answer: a look that fails is logged, and names nothing. `ownOf` finds the
 * device the close uses, or used. ⚠ Until the session is closed that is a guess while nobody holds it (the warehouse's first
 * row), and the session's one device, away, was then named as the other: nothing is said.
 */
export async function otherDevicesSeen(orgId: string, session: SessionPrints, ownOf: () => Promise<OwnDevice | null | undefined>): Promise<{ otherDevices?: OtherDevice[] }> {
  try {
    const own = await ownOf()
    if (own && session.status !== 'closed' && !(await held(orgId, own))) return {}
    return await otherDevicesOf(orgId, session, own)
  } catch (e) {
    logger.warn({ orgId, sessionId: String(session._id ?? session.id), err: (e as Error)?.message }, 'Whether another device this session printed on owes a Z-report could not be read')
    return {}
  }
}

/** The same of a session just closed on `own`. */
export const otherDevicesOfClosed = (orgId: string, session: SessionPrints, own: OwnDevice | null | undefined) =>
  otherDevicesSeen(orgId, session, async () => own)
