/**
 * #1263 (owner, 2026-12-15): a document is issued only with its party. A sales invoice, a supplier bill, a credit or a
 * debit note (both directions), a proforma and an offer may be SAVED without a customer or a supplier, as a draft; they
 * are not issued (`POST /invoices/:id/send`) or received (`POST /invoices/:id/receive`) without one. The server refuses
 * that as `422 { code: 'contact_required', party }`, and the app says it by its code in the reader's language.
 *
 * A cash sale and an invoice made for one are not asked: the sale is issued as it is saved, on its terminal, and its
 * invoice is issued as the sale it settles (FR-21, #171).
 *
 * Import-pure: the issue routes, the issue path of the lists and the form, and the app shell's words read the same rule.
 */

/** The refusal's code, as `/send`, `/receive` and the documents made from stock notes answer it. */
export const CONTACT_REQUIRED = 'contact_required'

/** Who a document is made out to: its customer, or the supplier of an incoming one. */
export type DocumentParty = 'customer' | 'supplier'

/** The party a document of this direction names. */
export function partyOf(direction: string | undefined): DocumentParty {
  return direction === 'incoming' ? 'supplier' : 'customer'
}

/** What the rule reads of a document: the stored one, or the read the form and the lists make. */
export interface PartyFacts {
  contactId?: unknown
  type?: string
  direction?: string
  cashSaleRef?: { cashSaleId?: unknown } | null
}

/** The party `doc` still needs before it is issued or received, or null when it has one or is not asked for one. */
export function missingParty(doc: PartyFacts): DocumentParty | null {
  if (doc.contactId || doc.type === 'cash_sale' || doc.cashSaleRef?.cashSaleId) return null
  return partyOf(doc.direction)
}

/** The words for a missing party, by the refusal's `party` (a supplier's for a bill; a customer's when it names none). */
export function contactRequiredKey(party: unknown): string {
  return party === 'supplier' ? 'invoicing.contactRequired.supplier' : 'invoicing.contactRequired.customer'
}
