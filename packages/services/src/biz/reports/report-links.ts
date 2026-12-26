/**
 * The pages a report's cells open (owner, 2026-12-12): the registry's `links` and `drilldown` rules build their hrefs
 * here, so one kind of row opens on one page in every report. Each path is a route of its app's router
 * (`web/src/modules/<app>/manifest.ts`). Import-pure.
 */

const isId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v)

/** A contact's form. `unknown` is the ledgers' bucket for rows with no contact: no page. */
export const contactHref = (id: unknown) => (isId(id) ? `/invoicing/contacts/${id}/edit` : undefined)

export const productHref = (id: unknown) => (isId(id) ? `/inventory/products/${id}/edit` : undefined)

export const movementHref = (id: unknown) => (isId(id) ? `/inventory/movements/${id}` : undefined)

/**
 * An outgoing order (ORDO, the `Order` the order sheet reads), in the Orders & Deliveries app (FR-35).
 * `/orders/supplier-orders/<id>` is no route: its form is.
 */
export const orderHref = (id: unknown) => (isId(id) ? `/orders/supplier-orders/${id}/edit` : undefined)

export const invoiceHref = (id: unknown) => (isId(id) ? `/invoicing/invoices/${id}/edit` : undefined)

export const billHref = (id: unknown) => (isId(id) ? `/invoicing/bills/${id}/edit` : undefined)

export const cashSaleHref = (id: unknown) => (isId(id) ? `/invoicing/cash-sales/${id}/edit` : undefined)

export const proformaHref = (id: unknown) => (isId(id) ? `/invoicing/proforma/${id}/edit` : undefined)

export const offerHref = (id: unknown) => (isId(id) ? `/invoicing/offer/${id}/edit` : undefined)

/** An account of the chart: its form in the accounting app. */
export const accountHref = (id: unknown) => (isId(id) ? `/accounting/accounts/${id}/edit` : undefined)

/**
 * A till sale, and a storno, which reads as a storno on the journal's page; the cash-sale form would show a sale. A
 * payment receipt (FR-23) too, and a refund's storno: the page an invoice's form links its receipts to.
 */
export const journalHref = (id: unknown) => (isId(id) ? `/invoicing/cash-sales/${id}/view` : undefined)

/**
 * A sales document by its type: an invoice, a credit or a debit note on the invoice form, a cash sale on its own page
 * (the invoice form would show it as an invoice, FR-21.3), a storno on the journal's.
 */
export function salesDocumentHref(id: unknown, docType: unknown): string | undefined {
  if (docType === 'cash_sale') return cashSaleHref(id)
  if (docType === 'cash_storno') return journalHref(id)
  return invoiceHref(id)
}
