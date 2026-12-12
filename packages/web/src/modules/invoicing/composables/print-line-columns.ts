import { lineGridVisibleKeys, PRODUCT_COLUMN_PREFIX } from 'ui-shared/composables/useInvoiceLineColumns'
import { jwtUserId } from 'ui-shared/composables/useStorageIdentity'
import { DOCUMENT_CONFIGS } from './document-form/configs'
import { formDocTypeOf } from './document-form/form-doc-type'
import { billUpdateMemory, billUpdateOffered, isReceiptLinked } from './document-form/bill-update-offer'
import type { Direction } from './document-form/types'

/**
 * A document's print sends its form's line grid choice as `lineColumns` (owner, 2026-12-10: "the column selection/order
 * between UI and PDF/Excel should match"): the form sends its own grid's, and a print made where the grid is not open —
 * a list row's „Печат", a mail — reads the same choice from storage, for the row's own document type
 * (`formDocTypeOf`). One list, the grid's keys in its order, the description first.
 */

/** What a stored document's print needs to know of it: a list row carries all of it. */
export interface PrintedDoc {
  type?: string
  direction?: string
  currency?: string
  stockSource?: { marker?: unknown } | null
}

export interface LineColumnsContext {
  /** The session's user and the org: the grid's choice is kept per user and org. */
  userId?: string
  orgId?: string
  /** The org's currency: a bill in another updates no product, and its grid has no product columns. */
  baseCurrency: string
  /** „С актуализация на продукт" as this user last left it on a bill. */
  billWithUpdate: boolean
}

/** A print's context, now: this tab's user, the org of the app store, and the bill switch as this user left it. */
export function lineColumnsContext(org: { id?: string; baseCurrency?: string } | null | undefined): LineColumnsContext {
  return {
    userId: jwtUserId(),
    orgId: org?.id,
    baseCurrency: org?.baseCurrency || 'EUR',
    billWithUpdate: billUpdateMemory().read() !== false,
  }
}

/**
 * The `lineColumns` of a stored document's print: the columns its form's grid shows, in order, read from storage. A
 * supplier bill carries its product columns exactly when its form would show them (the switch on, a bill that can
 * update its products). Undefined for a document no form edits (a till's storno, a payment's receipt): it prints as it
 * always did.
 */
export function documentLineColumns(doc: PrintedDoc, ctx: LineColumnsContext): string[] | undefined {
  const docType = formDocTypeOf(doc.type, doc.direction)
  if (!docType) return undefined
  const supports = !!DOCUMENT_CONFIGS[docType].supportsProductUpdate
  const productUpdate = supports
    ? ctx.billWithUpdate && billUpdateOffered({ supports, receiptLinked: isReceiptLinked(doc), currency: doc.currency, baseCurrency: ctx.baseCurrency })
    : undefined
  return lineGridVisibleKeys(docType, ctx.userId, ctx.orgId, productUpdate)
}

/**
 * A mailed document's `lineColumns`: its print's, without a bill's product columns. A mail leaves the organization, and
 * those columns are the catalogue's own prices, which the bill's form writes to the article; nor does a mail's preview
 * say whether the bill could update its products.
 */
export function mailedLineColumns(doc: PrintedDoc, ctx: LineColumnsContext): string[] | undefined {
  return documentLineColumns(doc, { ...ctx, billWithUpdate: false })
}

/** A grid's shown keys as a mail prints them (`mailedLineColumns`): the form's own, without a bill's product columns. */
export function withoutProductColumns(keys: readonly string[]): string[] {
  return keys.filter((k) => !k.startsWith(PRODUCT_COLUMN_PREFIX))
}

/**
 * A row of a mail's preview as a document: the preview names an incoming invoice a `bill` (`api/invoicing/lib/doc-email.ts`)
 * and every other document by its type, whose direction is the list's.
 */
export function previewRowDoc(row: { docType: string }, direction: Direction): PrintedDoc {
  return row.docType === 'bill' ? { type: 'invoice', direction: 'incoming' } : { type: row.docType, direction }
}

/**
 * A row of the cash register's journal as a document: a sale is the cash sale's form (the journal opens it there),
 * anything else — a storno, a payment's receipt — none.
 */
export function journalRowDoc(row: { kind?: string }): PrintedDoc {
  return row.kind === 'sale' ? { type: 'cash_sale', direction: 'outgoing' } : {}
}
