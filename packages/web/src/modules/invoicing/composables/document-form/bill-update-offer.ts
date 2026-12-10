import { rememberedFlag } from 'ui-shared/composables/useUserDefaults'

/**
 * Whether a supplier bill updates its products, and so whether its line grid has the product columns: the rule of its
 * form (`parts/state.ts`), and of a print of it made from the list (`print-line-columns.ts`), which sends the columns
 * the form would show.
 */

/** „С актуализация на продукт" as this user last left it, per user and org: on unless switched off. */
export const billUpdateMemory = () => rememberedFlag('bill-with-update')

/** A bill made from goods receipts (FR-22 D-2): its receipts brought the goods in, and it updates no product. */
export function isReceiptLinked(doc: { stockSource?: { marker?: unknown } | null } | null | undefined): boolean {
  return String(doc?.stockSource?.marker || '').startsWith('movement:')
}

export interface BillUpdateInput {
  /** The document's form can update products at all (`DocumentTypeConfig.supportsProductUpdate`). */
  supports: boolean
  receiptLinked: boolean
  currency?: string
  /** The org's currency: a product's prices are kept in it, and nothing converts. */
  baseCurrency: string
}

/** The currency of a bill that cannot update its products because its prices are in another, or ''. */
export function foreignBillCurrencyOf(o: BillUpdateInput): string {
  return o.supports && !o.receiptLinked && o.currency && o.currency !== o.baseCurrency ? o.currency : ''
}

/** The bill can update its products: its form offers the switch, and the product columns while it is on. */
export function billUpdateOffered(o: BillUpdateInput): boolean {
  return o.supports && !o.receiptLinked && !foreignBillCurrencyOf(o)
}
