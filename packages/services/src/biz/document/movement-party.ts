import { Invoice, StockMovement } from 'db/models'
import { logger } from '../../logger/logger.js'
import { createAuditEntry, type AuditEntry } from '../audit-log.service.js'

/**
 * What a document holds names the document's party (owner, 2026-12-08): its stock movements
 * (`carryPartyToMovements`) and its register receipts (`carryPartyToReceipts`). Every path that saves a document's
 * party calls `carryDocumentParty`, which carries both: the document form (`updateDocument`) and the repair script
 * (`scripts/lib/invoice-customer.ts`).
 *
 * `doc` is the document as saved: its `stockSource`, `type`, `direction` and `status` included. `audit` writes each
 * entry: the request's fire-and-forget one by default, a script's awaited one (`scripts/lib/invoice-customer.ts`, whose
 * run stops on a lost audit row).
 */
export async function carryDocumentParty(
  orgId: string, doc: any, userId: string, audit: (entry: AuditEntry) => unknown = createAuditEntry,
): Promise<{ movements: number; receipts: number }> {
  const movements = await carryPartyToMovements(orgId, doc, userId, audit)
  const receipts = await carryPartyToReceipts(orgId, doc, userId, audit)
  return { movements, receipts }
}

/**
 * A document's party is its stock movements' party.
 *
 * Booking writes the document's contact onto every movement it makes (`createInvoiceStockMovement`; a reversal copies
 * it), and a claim writes it onto a receipt or note that named nobody (`receipt-bill`, `dispatch-invoice`). An edit of
 * the document never wrote it again. A regal-pz sales invoice was moved from its customer's contact to a duplicate
 * of it, the first was then deleted, and the invoice's dispatch went on naming the deleted one.
 * A completed movement cannot be edited, so nobody could put it right.
 *
 * So after every save, each movement the document holds takes the document's party, whatever the document is: an
 * invoice and its dispatch, a bill and its receipt (the one it booked, or the ones it was made from), a note and its
 * return, a cash sale and its dispatch. Each write is a compare-and-set on the movement's `invoiceId` and old party, so
 * a claim released meanwhile is left alone, and each movement that changes gets its own audit entry, correlated by
 * the document: nothing else records it.
 *
 * One exception: a movement the document was made FROM that names nobody. A claim names every receipt or note it
 * takes, so one without a party is a correction an older import linked (a reconcile receipt or adjustment): nobody's
 * delivery, and it stays nobody's.
 *
 * It runs on every save, not only on a change of party: one indexed read (`{orgId, invoiceId}`) that usually finds
 * nothing, and a movement an older edit left behind is put right by the document's next save. Migration
 * `0026-movement-party-follows-document` put the existing ones right.
 */
export async function carryPartyToMovements(
  orgId: string, doc: any, userId: string, audit: (entry: AuditEntry) => unknown = createAuditEntry,
): Promise<number> {
  const party = idText(doc?.contactId)
  const docId = idText(doc?._id ?? doc?.id)
  if (!party || !docId) return 0
  const madeFrom = new Set<string>((doc.stockSource?.movementIds || []).map(idText))
  const rows: any[] = await StockMovement.find(
    { orgId, invoiceId: docId, contactId: { $ne: party } },
    { movementNumber: 1, contactId: 1 },
  ).lean().exec()
  let carried = 0
  for (const m of rows) {
    const before = idText(m.contactId)
    if (!before && madeFrom.has(idText(m._id))) continue
    const res = await StockMovement.updateOne(
      { _id: m._id, orgId, invoiceId: docId, contactId: m.contactId ?? null },
      { $set: { contactId: party } },
    ).exec()
    if (res.modifiedCount !== 1) continue
    carried++
    await audit({
      orgId, userId, action: 'update', module: 'warehouse', entityType: 'stock_movement',
      entityId: idText(m._id), entityName: m.movementNumber, correlationId: docId,
      changes: [{ field: 'contactId', oldValue: before || null, newValue: party }],
    })
  }
  if (carried) logger.info({ orgId, documentId: docId, carried }, 'movement-party: movements took their document\'s party')
  return carried
}

/**
 * How a register receipt names its document (`payment-receipt.service.ts#ofDocument`): the fiscal receipt of a
 * payment on an invoice or a debit note, and the storno of a refund on a credit note.
 */
const RECEIPT_LINKS = [['payment_receipt', 'register.paidInvoiceId'], ['payment_storno', 'register.refundOf']] as const

/**
 * A document a register receipt can name: an issued outgoing invoice or debit note (the receipts of its payments,
 * `printsAtCounter`) or credit note (the stornos of its refunds, `printsRefund`). A draft, a bill, a proforma or a cash
 * sale never has one, and its save pays no read of them (`cash-invoice-receipts.flow`'s budget: one receipt read for a
 * draft's save, the door's).
 */
const holdsReceipts = (doc: any): boolean =>
  doc?.direction === 'outgoing' && ['invoice', 'debit_note', 'credit_note'].includes(doc?.type) && doc?.status !== 'draft'

/**
 * A document's party is its register receipts' party too (owner, 2026-12-08).
 *
 * A receipt copies its document's contact when it is made (`paymentReceiptDocument`), and the slip handed over names
 * nobody: whom it was for lives only in this record. So when the document's party changes, its receipts' changes
 * with it, the same way its movements' does. A regal-pz invoice moved to a duplicate of its customer kept a receipt
 * naming the deleted contact, and that receipt alone kept the contact from being deleted for good.
 *
 * Every receipt of the document, a voided one too: it still names a contact, so it still counts as a record that
 * names it. Each write is a compare-and-set on the receipt's link and old party, with its own audit entry correlated
 * by the document. Only a document that can hold receipts pays the read (`holdsReceipts`, so `doc` must carry its
 * `type`, `direction` and `status`); both links are indexed, and the read usually finds nothing. Like the movements',
 * it runs on every save of such a document, so a receipt a failed carry left behind is put right by the next save.
 * Migration `0027-receipt-party-follows-document` put the existing ones right.
 */
export async function carryPartyToReceipts(
  orgId: string, doc: any, userId: string, audit: (entry: AuditEntry) => unknown = createAuditEntry,
): Promise<number> {
  const party = idText(doc?.contactId)
  const docId = idText(doc?._id ?? doc?.id)
  if (!party || !docId || !holdsReceipts(doc)) return 0
  const rows: any[] = await Invoice.find(
    { orgId, contactId: { $ne: party }, $or: RECEIPT_LINKS.map(([type, link]) => ({ type, [link]: docId })) },
    { type: 1, invoiceNumber: 1, contactId: 1 },
  ).lean().exec()
  let carried = 0
  for (const r of rows) {
    const link = RECEIPT_LINKS.find(([type]) => type === r.type)?.[1]
    if (!link) continue
    const res = await Invoice.updateOne(
      { _id: r._id, orgId, type: r.type, [link]: docId, contactId: r.contactId ?? null },
      { $set: { contactId: party } },
    ).exec()
    if (res.modifiedCount !== 1) continue
    carried++
    await audit({
      orgId, userId, action: 'update', module: 'invoicing', entityType: 'invoice',
      entityId: idText(r._id), entityName: r.invoiceNumber, correlationId: docId,
      changes: [{ field: 'contactId', oldValue: idText(r.contactId) || null, newValue: party }],
    })
  }
  if (carried) logger.info({ orgId, documentId: docId, carried }, 'receipt-party: receipts took their document\'s party')
  return carried
}

/** A 24-hex id as text, from an id, an ObjectId or a populated document; '' for anything else. */
function idText(v: any): string {
  const s = v == null ? '' : String(v?._id ?? v)
  return /^[0-9a-f]{24}$/i.test(s) ? s : ''
}
