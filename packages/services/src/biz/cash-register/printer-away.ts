/**
 * #1712: a sale made while the shop's printer was away, in an org that sells without it (the printer gate off,
 * `assertPrinterConnected`). It used to be booked as one that was to print nothing (`none`), as in a shop with no printer
 * at all: a green card, on no list, and no way to its receipt.
 *
 * It is written with its receipt owed, `pending`, and ends `failed` in its own request with nothing sent (`PRINTER_AWAY`),
 * so everything #1553 and #1583 built takes it as it is: the till's list, the close, the journal and the digest name it, a
 * person prints it once while its session is open, or says that they printed it by hand. ⚠ Nothing prints it by itself.
 *
 * ⚠ Only in a warehouse where LGR has printed a fiscal receipt before (the hub's ruling, 2026-12-28, `printedHere`). A shop
 * that prints every receipt by hand on a device LGR once met is told nothing: its customer has a receipt.
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { FiscalDevice, Invoice, POSSession, Sequence } from 'db/models'
import type { RegisterPrinter } from './printer.js'
import { madeWithPrinterAway } from './unsent-sale.js'

/** `deviceNumber`: the device whose receipt is owed. None where the warehouse has several: which one is known only once it prints. */
export interface ReceiptAway { deviceNumber?: string; devices: { manufacturer: string; connectionType: string }[] }

/** A fiscal receipt that LGR itself printed: not one a person printed by hand (`printedByHand`), and no slip. */
const PRINTED_BY_LGR = {
  'register.isFiscal': true, 'register.fiscal.state': 'printed', 'register.fiscal.mode': { $ne: 'text' }, 'register.settled.byHand': { $ne: true },
  $nor: [{ type: 'cash_sale', 'register.settled.printed': true, 'register.settled.receiptNumber': null }],
}

/** A fiscal document something of which was sent, or that is in doubt: what it is may still change, whenever its session closed. */
const MAY_BE_SETTLED = {
  'register.isFiscal': true, 'register.fiscal.mode': { $ne: 'text' },
  $or: [{ 'register.fiscal.attemptedAt': { $ne: null } }, { 'register.fiscal.state': 'unknown' }, { 'register.fiscal.inDoubt': true }],
}

/**
 * Whether LGR has ever printed a fiscal receipt on a device of this warehouse. Read from the documents, so a device since replaced,
 * renumbered or moved away counts, and so does one moved here. ⚠ A sale waits for it, so each step is an index's: no УНП was ever
 * drawn in the org (a fiscal print draws one first), which settles it for a shop that prints by hand; then the documents of the
 * warehouse's own sessions, the last first; then, of a device here that has a counter, those of the org's.
 */
export async function printedHere(orgId: string, warehouseId: unknown): Promise<boolean> {
  const drawn = (await Sequence.find({ orgId, prefix: /^UNP-/, lastNumber: { $gt: 0 } }, { prefix: 1 }).lean().exec()).map((s: any) => String(s.prefix).split('-')[1])
  if (!drawn.length) return false
  if (await printedIn(String(warehouseId), { orgId, warehouseId })) return true
  const own: any[] = await FiscalDevice.find({ orgId, warehouseId, deviceNumber: { $in: drawn } }, { deviceNumber: 1 }).lean().exec()
  for (const { deviceNumber } of own) {
    if (await printedIn(`${orgId} ${deviceNumber}`, { orgId }, { 'register.fiscalDeviceNumber': deviceNumber })) return true
  }
  return false
}

/**
 * The closed sessions this process has read and found no such receipt in, by the question: nothing prints in them any more. ⚠ Never one
 * with a fiscal document that LGR began to print: a person may settle after the close that it did (#1742).
 */
const readWithNone = new Map<string, Set<string>>()

/** Whether LGR printed one in these sessions. ⚠ Each closed one is read once: 10 000 sales with none took half a second, at every sale. */
async function printedIn(question: string, sessions: { orgId: string; warehouseId?: unknown }, where: Record<string, unknown> = {}): Promise<boolean> {
  const none = readWithNone.get(question) ?? new Set<string>()
  const read: any[] = await POSSession.find(sessions, { status: 1 }).lean().exec()
  const unread = read.filter(s => !none.has(String(s._id)))
  if (!unread.length) return false
  const found = await Invoice.findOne({ orgId: sessions.orgId, ...PRINTED_BY_LGR, ...where, 'register.sessionId': { $in: unread.map(s => s._id) } }, { _id: 1 })
    .sort({ 'register.sessionId': -1 }).lean().exec()
  if (found) return true
  const closed = unread.filter(s => s.status === 'closed').map(s => s._id)
  const begun = closed.length ? (await Invoice.distinct('register.sessionId', { orgId: sessions.orgId, ...where, 'register.sessionId': { $in: closed }, ...MAY_BE_SETTLED }).exec()).map(String) : []
  for (const id of closed.map(String)) if (!begun.includes(id)) none.add(id)
  readWithNone.set(question, none)
  return false
}

/** The warehouse's device that is away, for a sale about to be made with no printer; null where it has none, or LGR never printed there. */
export async function receiptAwayIn(orgId: string, warehouseId: unknown): Promise<ReceiptAway | null> {
  const devices: any[] = await FiscalDevice.find({ orgId, warehouseId, isActive: true }, { deviceNumber: 1, manufacturer: 1, connectionType: 1 }).lean().exec()
  if (!devices.length || !await printedHere(orgId, warehouseId)) return null
  return { devices, ...(devices.length === 1 ? { deviceNumber: String(devices[0].deviceNumber) } : {}) }
}

/** The receipt of a new sale. On a device it is `pending` until its turn there, which decides how it prints (`decideSaleMode`). */
export function receiptOf(printer: RegisterPrinter | null | undefined, away?: ReceiptAway | null) {
  const deviceNumber = printer?.deviceNumber ?? away?.deviceNumber
  const owed = !!printer || !!away
  return {
    ...(deviceNumber ? { fiscalDeviceNumber: deviceNumber } : {}),
    isFiscal: owed,
    ...(!printer && away ? { printerAway: true } : {}),
    fiscal: owed ? { state: 'pending', mode: 'fiscal' } : { state: 'none' },
  }
}

/**
 * The number of the device a sale waits for. None: it names none, or it was made with that device away and the device has since been
 * put out of use, moved or removed: whichever stands in its warehouse now prints it. ⚠ Never of one with a УНП, which is its device's.
 */
export async function waitsFor(doc: any, warehouseId: unknown): Promise<string | undefined> {
  const { fiscalDeviceNumber: deviceNumber, unp } = doc.register
  if (!deviceNumber || unp || !madeWithPrinterAway(doc)) return deviceNumber
  return await FiscalDevice.exists({ orgId: doc.orgId, deviceNumber, warehouseId, isActive: true }).exec() ? deviceNumber : undefined
}

/** The device a sale prints on, for one that named none, or one that is no more (`waitsFor`). ⚠ Never over one its УНП names. */
export const itsDevice = (doc: any, printer: RegisterPrinter): Record<string, string> =>
  doc.type === 'cash_sale' && (!doc.register?.fiscalDeviceNumber || (madeWithPrinterAway(doc) && !doc.register.unp)) ? { fiscalDeviceNumber: printer.deviceNumber } : {}
