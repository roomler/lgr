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

/** `deviceNumber`: the device whose receipt is owed. None where the warehouse has several: which one is known only once it prints. */
export interface ReceiptAway { deviceNumber?: string }

/** A fiscal receipt that LGR itself printed: not one a person printed by hand (`printedByHand`), and no slip. */
const PRINTED_BY_LGR = {
  'register.isFiscal': true, 'register.fiscal.state': 'printed', 'register.fiscal.mode': { $ne: 'text' }, 'register.settled.byHand': { $ne: true },
  $nor: [{ type: 'cash_sale', 'register.settled.printed': true, 'register.settled.receiptNumber': null }],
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
  const printed = async (where: Record<string, unknown>) =>
    !!await Invoice.findOne({ orgId, ...PRINTED_BY_LGR, ...where }, { _id: 1 }).sort({ 'register.sessionId': -1 }).lean().exec()
  const sessions = await POSSession.find({ orgId, warehouseId }, { _id: 1 }).lean().exec()
  if (sessions.length && await printed({ 'register.sessionId': { $in: sessions.map((s: any) => s._id) } })) return true
  const own = await FiscalDevice.find({ orgId, warehouseId, deviceNumber: { $in: drawn } }, { deviceNumber: 1 }).lean().exec()
  return own.length > 0 && printed({ 'register.sessionId': { $exists: true }, 'register.fiscalDeviceNumber': { $in: own.map((d: any) => d.deviceNumber) } })
}

/** The warehouse's device that is away, for a sale about to be made with no printer; null where it has none, or LGR never printed there. */
export async function receiptAwayIn(orgId: string, warehouseId: unknown): Promise<ReceiptAway | null> {
  const devices = await FiscalDevice.find({ orgId, warehouseId, isActive: true }, { deviceNumber: 1 }).limit(2).lean().exec()
  if (!devices.length || !await printedHere(orgId, warehouseId)) return null
  return devices.length === 1 ? { deviceNumber: String(devices[0].deviceNumber) } : {}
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

/** The device a sale prints on, for one that named none (`ReceiptAway`). ⚠ Never over one it names: its УНП is that device's. */
export const itsDevice = (doc: any, printer: RegisterPrinter): Record<string, string> =>
  doc.type === 'cash_sale' && !doc.register?.fiscalDeviceNumber ? { fiscalDeviceNumber: printer.deviceNumber } : {}
