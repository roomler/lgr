import { Invoice } from 'db/models'
import { isPendingNumber } from './pending-number.js'
import { orgTimeZone, yearOfDay } from '../org-day.js'
import { sameAttempt } from './unsent-sale.js'

/** The money of a document on the device: a payment's receipt, or a refund's storno (FR-23). */
export const isMoneyDocument = (doc: any) => doc?.type === 'payment_receipt' || doc?.type === 'payment_storno'

/**
 * #1402: the moment a document's number is drawn for, whose year it carries (`numberPending`). A sale or a storno keeps
 * the moment it was written. A payment's receipt or its storno that is to print is dated as it prints, in the turn it
 * is numbered in, so it draws for the moment it is numbered (`at`), kept as the number's `allocatedAt`: the print
 * stamps its own moment, or that one when the two years differ (`datedAsItPrints`). One that never prints is numbered
 * for the moment it was written (`numberUnprinted`).
 */
export function numberDayOf(doc: any, at: Date): Date {
  return isMoneyDocument(doc) && doc.register?.fiscal?.state === 'pending' ? at : (doc.issueDate ?? at)
}

/**
 * A payment's receipt or a refund's storno says the moment it prints, whatever it said when it was written: it may have
 * waited its turn past midnight, or come back with its key the next morning, and the device, the session and the row
 * say one day. A till sale is written as it prints.
 *
 * ⚠ #1402: the moment stamped is the print's, unless that moment's year in the org's zone is not its number's year:
 * then it is the moment its number was drawn for (`numberedAt`), and the number and the row keep one year. A receipt
 * keyed last night and retried this morning is dated this morning; one numbered at 23:59:59 on 31 December and printed
 * at 00:00:03, or retried on 1 January, keeps 31 December's moment, as its 2026 number does. The receipt's own time
 * (`fiscal.printedAt`, the device's clock) is untouched.
 *
 * ⚠ #1617: `doc` as `beginPrint` wrote it, and only while that attempt stands: a run that stood still here dated a receipt
 * another run had printed since.
 */
export async function datedAsItPrints(doc: any, now: Date = new Date()): Promise<void> {
  if (!isMoneyDocument(doc)) return
  const at = await printDateOf(doc, now)
  await Invoice.updateOne({ _id: doc._id, orgId: doc.orgId, ...sameAttempt(doc) }, { $set: { issueDate: at, dueDate: at, paidAt: at, 'payments.0.date': at } }).exec()
}

/**
 * The moment a money document printed at `now` is dated (`datedAsItPrints`): `now`, or the moment its number was drawn
 * for when the two fall in different years in the org's zone. One still under its placeholder has no number: `now`.
 */
export async function printDateOf(doc: any, now: Date = new Date()): Promise<Date> {
  const drawn = await numberedAt(doc)
  if (!drawn) return now
  // The number's year is read as it was drawn (`numberDayOf` gave `numberYear` this moment), and the print's alike.
  const zone = await orgTimeZone(doc.orgId)
  return yearOfDay(now, zone) === yearOfDay(drawn, zone) ? now : drawn
}

/**
 * The moment a document's number was drawn for: its current number's `allocatedAt` (`numberPending`), read again, in
 * its org, when the copy in hand predates it. Null for one still under its placeholder.
 */
export async function numberedAt(doc: any): Promise<Date | null> {
  const of = (d: any) => (d && !isPendingNumber(d.invoiceNumber)
    ? (d.numberHistory || []).find((h: any) => h?.number === d.invoiceNumber && h?.allocatedAt)?.allocatedAt
    : undefined)
  const held = of(doc) ?? of(await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }, { invoiceNumber: 1, numberHistory: 1 }).lean().exec())
  return held ? new Date(held) : null
}
