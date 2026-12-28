/**
 * #1712: a sale made while the shop's printer was away, in an org that sells without it (the printer gate off,
 * `assertPrinterConnected`). It used to be booked as one that was to print nothing (`none`), as in a shop with no printer
 * at all: a green card, on no list, and no way to its receipt.
 *
 * It is written with its receipt owed, `pending`, and ends `failed` in its own request with nothing sent (`PRINTER_AWAY`),
 * so everything #1553 and #1583 built takes it as it is: the till's list, the close, the journal and the digest name it, a
 * person prints it once while its session is open, or says that they printed it by hand. ⚠ Nothing prints it by itself.
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { FiscalDevice } from 'db/models'
import type { RegisterPrinter } from './printer.js'

/** `deviceNumber`: the device whose receipt is owed. None where the warehouse has several: which one is known only once it prints. */
export interface ReceiptAway { deviceNumber?: string }

/** The warehouse's device that is away, for a sale about to be made with no printer; null where it has none. */
export async function receiptAwayIn(orgId: string, warehouseId: unknown): Promise<ReceiptAway | null> {
  const devices = await FiscalDevice.find({ orgId, warehouseId, isActive: true }, { deviceNumber: 1 }).limit(2).lean().exec()
  if (!devices.length) return null
  return devices.length === 1 ? { deviceNumber: String(devices[0].deviceNumber) } : {}
}

/** The receipt of a new sale. On a device it is `pending` until its turn there, which decides how it prints (`decideSaleMode`). */
export function receiptOf(printer: RegisterPrinter | null | undefined, away?: ReceiptAway | null) {
  const deviceNumber = printer?.deviceNumber ?? away?.deviceNumber
  const owed = !!printer || !!away
  return {
    ...(deviceNumber ? { fiscalDeviceNumber: deviceNumber } : {}),
    isFiscal: owed,
    fiscal: owed ? { state: 'pending', mode: 'fiscal' } : { state: 'none' },
  }
}

/** The device a sale prints on, for one that named none (`ReceiptAway`). ⚠ Never over one it names: its УНП is that device's. */
export const itsDevice = (doc: any, printer: RegisterPrinter): Record<string, string> =>
  doc.type === 'cash_sale' && !doc.register?.fiscalDeviceNumber ? { fiscalDeviceNumber: printer.deviceNumber } : {}
