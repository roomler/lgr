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
import { asSaid, isReversed, movesReversed, notReversed, saysReversed } from './said-reversed.js'
import { memoryOf, notOverSettled, sameAttempt } from './unsent-sale.js'

/**
 * The receipt printed. ⚠ Its number only when the device gave one: a Tremol closes before it can be asked, and 'unknown'
 * stored as a number printed on an invoice as „ФБ № unknown". ⚠ Never over what a person settled meanwhile (`notOverSettled`).
 * ⚠ Only for a print whose every command was answered: what the counter alone says is `recordUnproved`'s.
 *
 * ⚠ #1608: one another run held for a person (`holdInDoubt`) is in doubt no longer: left so, its storno was completed with its
 * refund in no session, and no door let a person say so. It gets its lease back too, which the hold took: this run books it
 * now, and should it die first, the next touch or the close finds it by that lapsing.
 *
 * ⚠ #1617: `doc` as `beginPrint` wrote it. A number another run's receipt stands printed with is never written over, and
 * neither is a document that was given up: this one's goes beside it, and a person is told (`besideIt`). `look`: what is said
 * of one whose number could not be read (`stood-still.ts#numberLeft`).
 *
 * ⚠ #1632: nor is a receipt a person said was reversed on the device the document's own by it, and what they said stands.
 */
export async function recordPrinted(doc: any, receiptNo: string | undefined, look?: string): Promise<any> {
  const known = receiptNo && receiptNo !== 'unknown' ? String(receiptNo) : undefined
  const now = new Date()
  const write = (where: Record<string, unknown>, also: Record<string, unknown> = {}) => Invoice.findOneAndUpdate(
    { _id: doc._id, status: { $ne: 'voided' }, ...notOverSettled(doc), $nor: [notOverAnothers(doc), ...(known ? saysReversed(known) : [mayBeReversed])], ...where },
    {
      $set: {
        'register.fiscal.state': 'printed', 'register.fiscal.printedAt': now, 'register.printedAt': now, ...memoryOf(doc), ...also,
        ...(known ? { 'register.fiscal.receiptNo': known, 'register.fiscalReceiptNumber': known } : {}),
        ...(look ? { 'register.receiptError': look } : {}),
      },
      $unset: { 'register.fiscal.inDoubt': 1, 'register.fiscal.error': 1, ...(look ? {} : { 'register.receiptError': 1 }) },
    },
    { new: true },
  ).lean().exec()
  // In this order: a hold only ever goes on under this run, so one that lands between the two is met by the second.
  const written: any = await write({ 'register.fiscal.inDoubt': { $ne: true } })
    ?? await write({ 'register.fiscal.inDoubt': true }, { leaseUntil: new Date(now.getTime() + LEASE_MS) })
  if (written) {
    // A person said that it had not printed, and it takes the number all the same: that goes on the trail.
    if (written.register.settled?.printed === false) await onTheTrail(written, 'receipt_came_out', 'not printed', known)
    return written
  }
  // What a person says of what stands beside while this is written is read first (#1632).
  for (let tries = 5; ; tries--) {
    const stands: any = await Invoice.findById(doc._id).lean().exec()
    const said = printedByHand(stands) ? await printedTwice(stands, known, now) : await besideIt(stands, known, now)
    if (said || !stands || !tries) return said ?? stands
  }
}

/** Not over the receipt another run printed of the same document: its attempt is not this one's. */
const notOverAnothers = (doc: any) => ({ 'register.fiscal.state': 'printed', 'register.fiscal.attemptedAt': { $ne: doc.register?.fiscal?.attemptedAt ?? null } })

/** #1632: a sale settled "not printed" whose own receipt was said to be reversed: one that came out with no number may be that one. */
const mayBeReversed = {
  type: 'cash_sale', 'register.settled.printed': false,
  $or: [{ 'register.settled.alsoPrinted.said.answer': 'reversed' }, { 'register.reversedReceipts.0': { $exists: true } }],
}

/**
 * #1617: this run's receipt came out, and its document says otherwise: another run printed it too, it was given up as not
 * printed, or a person typed another number for it. What stands is left as it is, for the money, a storno and an invoice go by
 * it, and the number goes beside it, on the document's page and on the trail. ⚠ LGR cannot say which of them it is: a person
 * looks, and reverses a second receipt on the device or corrects the number. One said to be reversed stays so, and only the device's
 * word for it is written (#1632, `itsWord`). Null: a person said something meanwhile, and it is read again.
 */
async function besideIt(stands: any, number: string | undefined, at: Date): Promise<any> {
  if (!stands) return stands
  const has: string | undefined = stands.register.fiscalReceiptNumber
  // A slip has no legal weight: a second one of a document that stands is no second receipt.
  if (stands.status !== 'voided' && stands.register.fiscal?.mode === 'text') return stands
  // One that stands with a number, and no number of ours to tell it from: one receipt, as far as anybody can say.
  if (stands.status !== 'voided' && (sameReceipt(has, number) || (!number && stands.register.settled?.printed))) return stands
  const known = isReversed(stands, number)
  if (!known) logger.error({ documentId: String(stands._id), status: stands.status, has, number }, 'A receipt came out that its document does not stand printed with')
  const said: any = known ? await itsWord(stands, number!) : await Invoice.findOneAndUpdate(
    { _id: stands._id, ...asSaid(stands), ...(number ? notReversed(number) : {}) },
    { $set: { 'register.fiscal.alsoPrinted': { at, ...(number ? { receiptNumber: number } : {}) } }, ...movesReversed(stands.register.fiscal?.alsoPrinted, number) },
    { new: true },
  ).lean().exec()
  if (!said) return null
  await onTheTrail(stands, 'receipt_came_out', stands.status === 'voided' ? 'not printed' : has ?? null, number)
  return said
}

/** The device's word for a receipt a person said was reversed: nobody takes that number back from now on. Null: somebody did meanwhile, so it is asked about. */
const itsWord = (doc: any, number: string): Promise<any> => Invoice.findOneAndUpdate(
  { _id: doc._id, $or: saysReversed(number) }, movesReversed(undefined, number), { new: true },
).lean().exec()

const onTheTrail = (doc: any, action: string, oldValue: string | null, number: string | undefined) => recordAuditEntry({
  orgId: String(doc.orgId), actor: systemActor('cash-register-print'), action, module: 'trade', entityType: 'pos_transaction',
  entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register.unp,
  changes: [{ field: 'receiptNumber', oldValue, newValue: number ?? null }],
})

/**
 * A print that threw, and that nothing proves: `printed` where the counter moved by one (its `number`), or `unknown`.
 *
 * ⚠ What the counter alone says is never proof (#1608). A run that stood still past its lease wakes in a turn that is no turn
 * any more: another till printed on the same device, and its receipt was read as this document's. So it is written only on
 * this run's own attempt while nobody decided anything, for a sale, a storno and a payment alike. It takes no doubt off, it
 * gives no number to what a person holds or settled, and it claims no second receipt: a sale's page asks a person to look.
 * `maybe` (#1617): the number it would have, from a counter others may have moved: said to that person, never written as its own.
 */
export async function recordUnproved(doc: any, said: { state: 'printed' | 'unknown'; number?: string; maybe?: string; error: string; receiptError: string }): Promise<any> {
  const now = new Date()
  const written = await Invoice.findOneAndUpdate(
    { _id: doc._id, 'register.fiscal.state': 'pending', ...sameAttempt(doc) },
    {
      $set: {
        'register.fiscal.state': said.state, 'register.fiscal.error': said.error, 'register.receiptError': said.receiptError, ...memoryOf(doc),
        ...(said.state === 'printed' ? { 'register.fiscal.printedAt': now, 'register.printedAt': now } : {}),
        ...(said.number ? { 'register.fiscal.receiptNo': said.number, 'register.fiscalReceiptNumber': said.number } : {}),
      },
    },
    { new: true },
  ).lean().exec()
  return written ?? mayHavePrinted(await Invoice.findById(doc._id).lean().exec(), said.number ?? said.maybe, now)
}

/**
 * A person settled this sale as not printed, or as printed by hand, and LGR's own receipt may have come out after all. Said on
 * its page as a maybe, with the number it would have. ⚠ The number of the receipt by hand is that one slip: it moved the counter.
 */
async function mayHavePrinted(sale: any, number: string | undefined, at: Date): Promise<any> {
  const settled = sale?.type === 'cash_sale' ? sale.register?.settled : undefined
  if (!settled || (settled.printed && !printedByHand(sale)) || sameReceipt(settled.receiptNumber, number) || isReversed(sale, number)) return sale
  logger.warn({ documentId: String(sale._id), byHand: settled.receiptNumber, number }, 'A receipt may have printed after a person settled its sale')
  return await Invoice.findOneAndUpdate(
    { _id: sale._id, 'register.settled.at': settled.at, ...(number ? notReversed(number) : {}) },
    { $set: { 'register.settled.mayHavePrinted': { at, ...(number ? { receiptNumber: number } : {}) } } },
    { new: true },
  ).lean().exec() ?? sale
}

/**
 * #1608: a person said that they printed this sale's receipt on the device by hand, and LGR's came out after all. Two receipts
 * are on paper for one sale, and one has to be reversed on the device, by a person: LGR reverses nothing by itself. What stands
 * is what they said, and LGR's receipt goes beside it, on the sale's page and on the trail. ⚠ The same number is the same slip:
 * they had typed it off LGR's own. ⚠ One they said was reversed stays so, as in `besideIt` (#1632).
 */
async function printedTwice(sale: any, number: string | undefined, at: Date): Promise<any> {
  const byHand: string | undefined = sale.register.settled.receiptNumber
  if (sameReceipt(byHand, number)) return sale
  const known = isReversed(sale, number)
  if (!known) logger.error({ documentId: String(sale._id), byHand, number }, 'A receipt printed after a person said it was printed by hand: two are on paper')
  const said: any = known ? await itsWord(sale, number!) : await Invoice.findOneAndUpdate(
    { _id: sale._id, 'register.settled.printed': true, ...asSaid(sale), ...(number ? notReversed(number) : {}) },
    { $set: { 'register.settled.alsoPrinted': { at, ...(number ? { receiptNumber: number } : {}) } }, ...movesReversed(sale.register.settled.alsoPrinted, number) },
    { new: true },
  ).lean().exec()
  if (!said) return null
  await onTheTrail(sale, 'receipt_printed_twice', byHand ?? null, number)
  return said
}

/** Two receipt numbers of one device that are one: a device pads them, and a person does not. */
export const sameReceipt = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && Number(a) === Number(b)
