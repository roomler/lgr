import { Invoice } from 'db/models'
import { isPendingNumber } from './pending-number.js'

/** The money of a document on the device: a payment's receipt, or a refund's storno (FR-23). */
export const isMoneyDocument = (doc: any) => doc?.type === 'payment_receipt' || doc?.type === 'payment_storno'

/**
 * #1402: the moment a document's number is drawn for, whose year it carries (`numberPending`). A sale or a storno keeps
 * the moment it was written. A payment's receipt or its storno that is to print is dated as it prints, in the turn it
 * is numbered in, so it draws for the moment it is numbered (`at`), kept as the number's `allocatedAt` for the print to
 * stamp: ONE instant gives the number its year and the row its date.
 */
export function numberDayOf(doc: any, at: Date): Date {
  return isMoneyDocument(doc) && doc.register?.fiscal?.state === 'pending' ? at : (doc.issueDate ?? at)
}

/**
 * A payment's receipt or a refund's storno says the moment it prints, whatever it said when it was written: it may have
 * waited its turn past midnight, or come back with its key the next morning, and the device, the
 * session and the row say one day. A till sale is written as it prints.
 *
 * ⚠ #1402: the moment stamped is the one its number was drawn for (`numberedAt`), never a second `new Date()`. It is
 * numbered in this same turn (`numberInTurn`), a moment before the device prints, so the row still says the day it
 * printed; and its number's year and its date are one instant's, which a second clock read a moment later could split
 * at New Year's midnight. The receipt's own time (`fiscal.printedAt`, the device's clock) is untouched.
 */
export async function datedAsItPrints(doc: any): Promise<void> {
  if (!isMoneyDocument(doc)) return
  const at = await numberedAt(doc)
  await Invoice.updateOne({ _id: doc._id }, { $set: { issueDate: at, dueDate: at, paidAt: at, 'payments.0.date': at } }).exec()
}

/**
 * The moment a document's number was drawn for: its current number's `allocatedAt` (`numberPending`), read again when
 * the copy in hand predates it. Now, for one still under its placeholder.
 */
export async function numberedAt(doc: any): Promise<Date> {
  const of = (d: any) => (d && !isPendingNumber(d.invoiceNumber)
    ? (d.numberHistory || []).find((h: any) => h?.number === d.invoiceNumber && h?.allocatedAt)?.allocatedAt
    : undefined)
  const held = of(doc) ?? of(await Invoice.findOne({ _id: doc._id }, { invoiceNumber: 1, numberHistory: 1 }).lean().exec())
  return held ? new Date(held) : new Date()
}
