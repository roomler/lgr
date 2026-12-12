/**
 * The till receipts of a run of documents, in one read: the sales register's „Cash sale" column (owner, 2026-12-12)
 * names, for each document, the receipts its form lists (`paidBy`: those that took money on it; a credit note's
 * stornos that gave it back).
 */
import { Invoice } from 'db/models'
import { PAYMENT_RECEIPT, PAYMENT_STORNO } from './pos-union.js'
import { RECEIPT_FIELDS, documentIdOf, paidBy } from './payment-receipt.service.js'

const oid = (v: unknown) => new Invoice.base.Types.ObjectId(String(v))

/**
 * `liveReceipts` of many documents. Each branch carries the org and the status: so written, `{ orgId,
 * 'register.paidInvoiceId' }` and `{ orgId, 'register.refundOf' }` serve it (their partial filters hold per branch);
 * the one-document shape, with the org outside its `$or`, scans every receipt of the org on `{ orgId, type, issueDate }`
 * (explain, 2026-12-12).
 */
function liveReceiptsOf(orgId: string, documentIds: string[]) {
  const live = { orgId: oid(orgId), status: { $ne: 'voided' } }
  const ids = { $in: documentIds.map(oid) }
  return { $or: [{ ...live, type: PAYMENT_RECEIPT, 'register.paidInvoiceId': ids }, { ...live, type: PAYMENT_STORNO, 'register.refundOf': ids }] }
}

/** Document id → its receipts as its form lists them, oldest first; a document none paid is absent. */
export async function paidByReceiptsOf(orgId: string, documentIds: string[]): Promise<Map<string, ReturnType<typeof paidBy>>> {
  const out = new Map<string, ReturnType<typeof paidBy>>()
  if (!documentIds.length) return out
  const live: any[] = await Invoice.find(liveReceiptsOf(orgId, documentIds), RECEIPT_FIELDS).sort({ _id: 1 }).lean().exec()
  const byDocument = new Map<string, any[]>()
  for (const r of live) {
    const id = String(documentIdOf(r))
    byDocument.set(id, [...(byDocument.get(id) ?? []), r])
  }
  for (const [id, receipts] of byDocument) {
    const paid = paidBy(receipts)
    if (paid.length) out.set(id, paid)
  }
  return out
}
