/**
 * FR-9.11 (#1349, #1646): the device a session that closes by itself closes its day on, and what is marked for a person when
 * its receipts are on more than one. Out of `session-close.ts`, which is at its size limit (FR-32.26).
 */
import { getRepos } from 'services/context'
import { Invoice, POSSession } from 'db/models'
import { logger } from 'services/logger'
import { otherDevicesOfClosed, type OtherDevice } from './other-devices.js'

const STORNOS = ['cash_storno', 'payment_storno']

/**
 * What printed, or may have. A print that failed did not, unless a doubt, a receipt that came out after all or a number of
 * one says otherwise (`record-printed.ts`, `said-reversed.ts`). A document that says nothing of its print counts.
 */
const MAY_HAVE_PRINTED = {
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

/** `beside`: the numbers of the other devices its documents name. */
export type AutoCloseDevice = { device: any | null; beside?: string[] } | { ambiguous: true }

/**
 * The device an automatic close closes the session's day on, and owes its Z on: the one the session's documents printed on
 * (`register.fiscalDeviceNumber`, and its opening float's), and with nothing printed yet, the warehouse's only active device.
 *
 * On two devices (#1646, the owner's ruling of 2026-12-25): the one its sales were made on, when all that printed or may have
 * on any other is stornos of it. ⚠ Found by its number, never as "the first one connected", which can be the other.
 *
 * `ambiguous`, a person's to close, for anything else: sales, a payment receipt or the opening amount on another device, no
 * sale at all on two, a device since deactivated, two devices and nothing printed. A Z owed on the wrong device closed the
 * other till's day and left this one's open. `device` null: the warehouse has none.
 */
export async function autoCloseDevice(orgId: string, session: any): Promise<AutoCloseDevice> {
  const devices = await getRepos().fiscalDevices.findMany({ orgId, warehouseId: String(session.warehouseId), isActive: true })
  const ofSession = { orgId, 'register.sessionId': session._id ?? session.id }
  const printedOn = (await Invoice.distinct('register.fiscalDeviceNumber', ofSession).exec()).filter(Boolean).map(String)
  const float: string[] = session.deviceFloat?.deviceNumber ? [String(session.deviceFloat.deviceNumber)] : []
  const numbers = [...new Set([...printedOn, ...float])]
  if (!numbers.length) return devices.length <= 1 ? { device: devices[0] ?? null } : { ambiguous: true }
  let [number] = numbers
  if (numbers.length > 1) {
    const sales = (await Invoice.distinct('register.fiscalDeviceNumber', { ...ofSession, type: { $nin: STORNOS }, ...MAY_HAVE_PRINTED }).exec())
      .filter(Boolean).map(String)
    if (sales.length !== 1 || float.some(f => f !== sales[0])) return { ambiguous: true }
    ;[number] = sales
  }
  const device = devices.find(d => String(d.deviceNumber) === number)
  if (!device) return { ambiguous: true }
  return numbers.length > 1 ? { device, beside: numbers.filter(n => n !== number) } : { device }
}

/** What an automatic close answers for a session whose device is not one device (`autoCloseDevice`). */
export const DEVICE_AMBIGUOUS = {
  code: 'device_ambiguous',
  message: 'This session\'s sales are not on one fiscal device of its warehouse: a person closes it.',
} as const

interface ListedSession { _id?: unknown; id?: unknown; fiscalDeviceId?: unknown; autoClosedBeside?: string[]; deviceFloat?: { state?: string; deviceNumber?: string; registeredAt?: Date | string } }

/**
 * Sessions as POS Sessions lists them. One that closed by itself on the device of its sales (`autoClosedBeside`) names each
 * other device LGR has no Z of since (`otherDevices`), read now, so the mark goes with that Z. Every other session is answered
 * as it is, and nothing is read for it: a person's close said it to that person.
 */
export async function withOwedBeside<T extends ListedSession>(orgId: string, sessions: T[]): Promise<Array<T & { otherDevices?: OtherDevice[] }>> {
  return Promise.all(sessions.map(async session => {
    if (!session.autoClosedBeside?.length) return session
    try {
      const own = await getRepos().fiscalDevices.findOne({ id: String(session.fiscalDeviceId), orgId })
      const { otherDevices } = await otherDevicesOfClosed(orgId, session, own)
      const owing = otherDevices?.filter(d => d.owesZ)
      return owing?.length ? { ...session, otherDevices: owing } : session
    } catch (e: any) {
      logger.warn({ orgId, sessionId: String(session._id ?? session.id), err: e?.message }, 'Whether another device of a closed session owes a Z-report could not be read')
      return session
    }
  }))
}

/** The sessions the automatic close left to a person for their device, and that are still open and nobody's. */
const leftForItsDevice = (orgId: string, sessionId: string) => ({ _id: sessionId, orgId, status: 'open', 'autoCloseLeft.reason': DEVICE_AMBIGUOUS.code })

/**
 * Marks an open session as left to a person for its device (`autoCloseLeft`, a chip in POS Sessions). True the first time
 * only. ⚠ No failure is written with it: every pass looks again, and closes it once its device is clear.
 */
export async function markLeftForItsDevice(orgId: string, sessionId: string, mayTake: Record<string, unknown>): Promise<boolean> {
  const marked = await POSSession.updateOne(
    { _id: sessionId, orgId, status: 'open', ...mayTake, 'autoCloseLeft.reason': { $ne: DEVICE_AMBIGUOUS.code } },
    { $set: { autoCloseLeft: { reason: DEVICE_AMBIGUOUS.code, at: new Date() } } },
  ).exec()
  return marked.modifiedCount > 0
}

/** Its device is clear now: the automatic close's again, and no longer said to be a person's. */
export async function unmarkLeftForItsDevice(orgId: string, sessionId: string): Promise<void> {
  await POSSession.updateOne(leftForItsDevice(orgId, sessionId), { $unset: { autoCloseLeft: 1 } }).exec()
}
