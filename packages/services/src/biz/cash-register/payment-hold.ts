/**
 * What a payment's receipt, or a refund's storno, holds while nothing is booked: its amount on the document it pays
 * (`receiptHolds`), and a storno's claim on the receipt it cites (`refund-budget.ts`).
 *
 * ⚠ One document has one hold and one claim, whichever of its runs put them there (#1608). So a run that wakes takes them away
 * only when no other needs them: given up, removed, or its payment on the document. Held for a person, or printed and
 * not booked yet, they stay: without them the bank paid the same money, and it was booked twice.
 *
 * Out of `payment-receipt.service.ts`, which is on the large-files list (FR-32.26).
 */
import { Invoice } from 'db/models'
import { fitsDue } from '../invoice-payment.js'
import { PAYMENT_STORNO } from './pos-union.js'
import { giveBackBudget } from './refund-budget.js'
import { RegisterRefusal, releaseStornoClaim } from './register.service.js'
import { STILL_AT_WORK, assertStillPending, noFurther } from './unsent-sale.js'

/** Said on one that ended here and was not removed any more: whoever presses again reads why nothing was recorded. */
const GAVE_WAY = 'It stopped before anything was sent to the fiscal printer, so its receipt was not printed.'

/** The document whose money a receipt or a storno moves. */
export const documentIdOf = (doc: any) => doc.register?.refundOf ?? doc.register?.paidInvoiceId

/**
 * Hold the receipt's amount on its invoice, atomically. False when it does not fit, or a claim stands
 * on the invoice (`fitsDue`): of a void and a payment at once, one gives way. ⚠ Never for one another run finished (`assertStillPending`).
 */
export async function holdAmount(doc: any): Promise<boolean> {
  const invoiceId = documentIdOf(doc)
  const amount = Number(doc.total) || 0
  const held = await Invoice.findOneAndUpdate(
    {
      _id: invoiceId, orgId: doc.orgId, status: { $nin: ['draft', 'voided', 'cancelled', 'paid'] },
      'receiptHolds.receiptId': { $ne: doc._id }, ...fitsDue(amount),
    },
    { $push: { receiptHolds: { receiptId: doc._id, amount } } },
    { new: true },
  ).lean().exec()
  if (held) await assertStillPending(doc, state => releaseHold(doc, spent(doc, state) ? {} : { 'payments.receiptId': doc._id }))
  return !!held || !!(await Invoice.exists({ _id: invoiceId, orgId: doc.orgId, 'receiptHolds.receiptId': doc._id }).exec())
}

/** Nothing books its money any more, or ever: given up, removed, or printed on delivery. Else a hold is spent once its payment is on the invoice. */
const spent = (doc: any, state: string | undefined) => !state || state === 'failed' || (state === 'printed' && doc.payments[0].method === 'cash_on_delivery')

export async function releaseHold(doc: any, only: Record<string, unknown> = {}): Promise<void> {
  await Invoice.updateOne({ _id: documentIdOf(doc), orgId: doc.orgId, ...only }, { $pull: { receiptHolds: { receiptId: doc._id } } }).exec()
}

export async function giveBackCited(doc: any): Promise<void> {
  if (doc.type === PAYMENT_STORNO) await giveBackBudget(doc.register.storno.originalId, doc.orgId, doc._id)
}

/**
 * One that gives way before anything of it printed: what it holds goes back, a till storno's claim on its sale too (#1617), and its
 * caller removes it as this answers it (`giveWay`). ⚠ Ended first, and only while no run is further: what it holds is the other run's
 * too, and one that finds it `failed` takes nothing more, and prints nothing (#1608). Given back first, a sale was free for a second
 * storno while the other run printed this one. Stopped anywhere in between, its lease finds it, for its sale's next storno or its session's close.
 */
export async function letGo(doc: any): Promise<any> {
  const ended = await Invoice.findOneAndUpdate({ _id: doc._id, orgId: doc.orgId, ...noFurther(doc) }, { $set: { 'register.fiscal.state': 'failed', 'register.fiscal.error': GAVE_WAY, 'register.receiptError': GAVE_WAY } }, { new: true }).lean().exec()
  if (!ended && await Invoice.exists({ _id: doc._id, orgId: doc.orgId }).exec()) throw new RegisterRefusal(409, { ...STILL_AT_WORK })
  await releaseHold(doc)
  await giveBackCited(doc)
  if (doc.type === 'cash_storno') await releaseStornoClaim({ _id: doc.relatedInvoiceId, orgId: doc.orgId }, doc._id)
  return ended ?? doc
}
