/**
 * A receipt or a slip printed, on the record: what the paper proves, whoever holds the document by now.
 *
 * ⚠ A run can wake long after its lease, its process having stood still, and find that its receipt came out. By then another
 * run may have held the document for a person, who is not asked any more, or a person may have settled it. Out of
 * `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { Invoice } from 'db/models'
import { logger } from '../../logger/logger.js'
import { recordAuditEntry, systemActor } from '../audit-log.service.js'
import { LEASE_MS } from '../hot-path-key.js'
import { printedByHand } from './in-doubt.js'
import { notOverSettled } from './unsent-sale.js'

/**
 * The receipt printed. ⚠ Its number only when the device gave one: a Tremol closes before it can be asked, and 'unknown'
 * stored as a number printed on an invoice as „ФБ № unknown". `warning`: it printed through an error, and that stays on the
 * document and in the answer. ⚠ Never over what a person settled meanwhile (`notOverSettled`).
 *
 * ⚠ #1608: one another run held for a person (`holdInDoubt`) is in doubt no longer: left so, its storno was completed with its
 * refund in no session, and no door let a person say so. It gets its lease back too, which the hold took: this run books it
 * now, and should it die first, the next touch or the close finds it by that lapsing.
 */
export async function recordPrinted(doc: any, receiptNo: string | undefined, warning?: { error: string; receiptError: string }): Promise<any> {
  const known = receiptNo && receiptNo !== 'unknown' ? String(receiptNo) : undefined
  const now = new Date()
  const write = (where: Record<string, unknown>, also: Record<string, unknown> = {}) => Invoice.findOneAndUpdate(
    { _id: doc._id, status: { $ne: 'voided' }, ...notOverSettled(doc), ...where },
    {
      $set: {
        'register.fiscal.state': 'printed', 'register.fiscal.printedAt': now, 'register.printedAt': now, ...also,
        ...(known ? { 'register.fiscal.receiptNo': known, 'register.fiscalReceiptNumber': known } : {}),
        ...(warning ? { 'register.fiscal.error': warning.error, 'register.receiptError': warning.receiptError } : {}),
      },
      $unset: { 'register.fiscal.inDoubt': 1, ...(warning ? {} : { 'register.fiscal.error': 1, 'register.receiptError': 1 }) },
    },
    { new: true },
  ).lean().exec()
  // In this order: a hold only ever goes on under this run, so one that lands between the two is met by the second.
  const written = await write({ 'register.fiscal.inDoubt': { $ne: true } })
    ?? await write({ 'register.fiscal.inDoubt': true }, { leaseUntil: new Date(now.getTime() + LEASE_MS) })
  if (written) return written
  const stands: any = await Invoice.findById(doc._id).lean().exec()
  return printedByHand(stands) ? printedTwice(stands, known, now) : stands
}

/**
 * #1608: a person said that they printed this sale's receipt on the device by hand, and LGR's came out after all. Two receipts
 * are on paper for one sale, and one has to be reversed on the device, by a person: LGR reverses nothing by itself. What stands
 * is what they said, and LGR's receipt goes beside it, on the sale's page and on the trail. ⚠ The same number is the same slip:
 * they had typed it off LGR's own.
 */
async function printedTwice(sale: any, number: string | undefined, at: Date): Promise<any> {
  const byHand: string | undefined = sale.register.settled.receiptNumber
  if (sameReceipt(byHand, number)) return sale
  logger.error({ documentId: String(sale._id), byHand, number }, 'A receipt printed after a person said it was printed by hand: two are on paper')
  const said: any = await Invoice.findOneAndUpdate(
    { _id: sale._id, 'register.settled.printed': true },
    { $set: { 'register.settled.alsoPrinted': { at, ...(number ? { receiptNumber: number } : {}) } } },
    { new: true },
  ).lean().exec()
  await recordAuditEntry({
    orgId: String(sale.orgId), actor: systemActor('cash-register-print'), action: 'receipt_printed_twice', module: 'trade', entityType: 'pos_transaction',
    entityId: String(sale._id), entityName: sale.invoiceNumber, unpNumber: sale.register.unp,
    changes: [{ field: 'receiptNumber', oldValue: byHand ?? null, newValue: number ?? null }],
  })
  return said ?? sale
}

/** Two receipt numbers of one device that are one: a device pads them, and a person does not. */
export const sameReceipt = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && Number(a) === Number(b)
