import { StockMovement } from 'db/models'
import { logger } from '../../logger/logger.js'
import { createAuditEntry, type AuditEntry } from '../audit-log.service.js'

/**
 * A document's party is its stock movements' party (owner, 2026-12-08).
 *
 * Booking writes the document's contact onto every movement it makes (`createInvoiceStockMovement`; a reversal copies
 * it), and a claim writes it onto a receipt or note that named nobody (`receipt-bill`, `dispatch-invoice`). An edit of
 * the document never wrote it again. regal-pz's INV-3000102219 was moved from „САМСАРА ООД" to its twin
 * „САМСАРА - ООД", the first was then deleted, and the invoice's dispatch SM-2026-03148 went on naming the deleted one.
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
 *
 * `doc` is the document as saved, `stockSource` included. `audit` writes each entry: the request's fire-and-forget one
 * by default, a script's awaited one (`scripts/lib/invoice-customer.ts`, whose run stops on a lost audit row).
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

/** A 24-hex id as text, from an id, an ObjectId or a populated document; '' for anything else. */
function idText(v: any): string {
  const s = v == null ? '' : String(v?._id ?? v)
  return /^[0-9a-f]{24}$/i.test(s) ? s : ''
}
