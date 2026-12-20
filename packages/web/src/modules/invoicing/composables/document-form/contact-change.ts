/**
 * #1391 (owner, 2026-12-19): what a change of a document's party does to its lines.
 *
 * A new document or a draft is priced again for the new party, as R6 has it (`reResolveOnChange`, the document-wide
 * price, the customer's last price: `parts/pricing.ts#reResolveLinePrices`). An ISSUED document, in any status but
 * draft, with or without a fiscal receipt, keeps its lines and its total: only the party moves. A printed receipt
 * freezes the total, so a party change that re-priced the lines was refused (`409 fiscally_paid`: prod INV-3000102352).
 *
 * A saved cash sale is read-only on its terminal whatever its status (`CashSaleTerminal`): it is issued as it is saved,
 * and only its party may still move.
 *
 * Pure, so `unit/document-contact-change.test.ts` holds it.
 */
export function repricesOnContactChange(doc: { isNew: boolean; status: string; docType?: string }): boolean {
  if (doc.isNew) return true
  return doc.status === 'draft' && doc.docType !== 'cash_sale'
}

/**
 * #1391: the stored document's own state, which the form reads beside its fields (`load.ts`). A restore from Pending
 * Changes (`?restore=`) brings back the fields alone: without this read the form kept its default 'draft', and a
 * contact change on a restored issued document re-priced its lines (`409 fiscally_paid`).
 */
export function recordStateOf(doc: { status?: string | null; invoiceNumber?: string | null }): { status: string; number: string } {
  return { status: doc.status || 'draft', number: doc.invoiceNumber || '' }
}

/**
 * #1391: whether a saved document on the cash-sale terminal may change its party. A sale may (a till's too: the server
 * takes a body of `{ contactId }` alone for it, and refuses any other field `409 register_document_immutable`); a
 * storno, a payment receipt or a payment storno opened there changes nothing.
 */
export function cashSalePartyMovable(doc: { type?: string } | null | undefined): boolean {
  return doc?.type === 'cash_sale'
}

/** The stored party's id: a document's read names its contact (`{ _id, … }`) or gives the stored id when it is gone. */
export function storedPartyId(contact: unknown): string {
  if (contact && typeof contact === 'object') return String((contact as { _id?: unknown })._id ?? '')
  return typeof contact === 'string' ? contact : ''
}
