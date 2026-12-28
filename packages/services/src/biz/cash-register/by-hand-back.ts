/**
 * #1712: "its receipt was printed by hand" (`by-hand.ts`), said of the wrong sale, is taken back at the same door and by its right.
 * The sale then stands `failed` again, as before: it has no receipt, so its storno prints none, and LGR can print it while its session is open.
 *
 * ⚠ Why the mark goes back, and not the storno with nothing on the device: a sale with a fiscal receipt is reversed by a storno receipt on
 * its device (Н-18, #281), and `docs/supto/FUNCTIONAL-DESCRIPTION.md` says so of one by hand. A mark that let the money out with none would be a way round it.
 *
 * Its УНП stays: drawn at the mark, it is the sale's, and a print later takes it. The trail keeps the mark, and who took it back.
 */
import { Invoice } from 'db/models'
import { recordAuditEntry } from '../audit-log.service.js'
import { mayTakeBackByHand } from './by-hand.js'
import { RegisterRefusal, type RegisterContext } from './register.service.js'
import { receiptNumberCited } from './settle.service.js'
import { PRINTER_AWAY } from './unsent-sale.js'

const BY_HAND_STANDS = {
  code: 'by_hand_stands',
  message: 'That the receipt of this sale was printed by hand stands: a storno or an invoice cites it, another receipt of the sale is on record, or it was taken back already. Nothing was changed.',
} as const
const TAKEN_BACK = 'A person said that its receipt was printed by hand, and took it back: it has no receipt.'

export async function takeBackByHand(c: RegisterContext, doc: any): Promise<any> {
  if (!mayTakeBackByHand(doc) || await receiptNumberCited(doc)) throw new RegisterRefusal(409, { ...BY_HAND_STANDS })
  const { settled } = doc.register
  const reason = doc.register.printerAway ? PRINTER_AWAY : TAKEN_BACK
  const back: any = await Invoice.findOneAndUpdate(
    {
      _id: doc._id, orgId: doc.orgId, status: 'paid', 'register.fiscal.state': 'printed', 'register.settled.at': settled.at, 'register.settled.receiptNumber': settled.receiptNumber ?? null,
      'register.settled.alsoPrinted': null, 'register.settled.mayHavePrinted': null, 'register.fiscal.alsoPrinted': null,
      'register.stornoState': { $nin: ['full', 'partial'] }, 'register.stornoedBy.0': { $exists: false }, 'register.refundClaims.0': { $exists: false },
    },
    {
      $set: { 'register.fiscal.state': 'failed', 'register.fiscal.error': reason, 'register.receiptError': reason },
      $unset: { 'register.settled': 1, 'register.fiscal.receiptNo': 1, 'register.fiscalReceiptNumber': 1, 'register.fiscal.printedAt': 1, 'register.printedAt': 1 },
    },
    { new: true },
  ).lean().exec()
  if (!back) throw new RegisterRefusal(409, { ...BY_HAND_STANDS })
  await recordAuditEntry({
    orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode, action: 'by_hand_taken_back', module: c.audit.module, entityType: c.audit.entityType,
    entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register.unp,
    changes: [{ field: 'printed', oldValue: 'by hand', newValue: 'no' }, ...(settled.receiptNumber ? [{ field: 'receiptNumber', oldValue: settled.receiptNumber, newValue: null }] : [])],
  })
  return back
}
