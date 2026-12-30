/**
 * Why the API refused a movement, a bill made from receipts or a bill's receiving, in the user's language (#168),
 * and an invoice made from stock notes (FR-22.61, #725), and a booking the cost layers cannot carry (FR-29.6).
 *
 * The services answer in English with a `code`, and whatever the refusal names beside it
 * (`movementNumber`). The screens that show one of these codes show this sentence; any other refusal
 * shows the API's message, as before. `unit/stock-refusals.test.ts` holds the list to the codes the
 * server sends.
 */
export const STOCK_REFUSAL_CODES = [
  'dispatch_with_to_warehouse',
  'receipt_with_from_warehouse',
  'transfer_without_from_warehouse',
  'adjustment_with_both_warehouses',
  // Owner, 2026-12-07: a negative quantity is an adjustment's, into its To warehouse (`movementQuantityRefusal`).
  'negative_quantity_not_adjustment',
  'negative_quantity_write_off',
  'external_warehouse_not_transfer',
  'transfer_without_own_warehouse',
  'receipt_without_supplier',
  'receipt_not_a_delivery',
  'receipt_rolled_back',
  'supplier_not_found',
  'supplier_mismatch',
  'mixed_suppliers',
  'receipt_already_billed',
  'bill_not_empty',
  'bill_on_order',
  'bill_foreign_currency',
  'bill_not_draft',
  'bill_already_linked',
  'nothing_to_bill',
  'stock_line_without_product',
  'stock_line_without_warehouse',
  'dispatch_without_customer',
  'dispatch_not_a_delivery',
  'dispatch_rolled_back',
  'customer_not_found',
  'customer_mismatch',
  'mixed_customers',
  'dispatch_already_invoiced',
  'invoice_on_order',
  'invoice_foreign_currency',
  'invoice_not_draft',
  'invoice_already_linked',
  'nothing_to_invoice',
  'dispatch_quantity_mismatch',
  // FR-29.6: a booking the cost layers cannot carry, with the article and the warehouse by name.
  'no_cost_layer',
  'insufficient_cost_layers',
  // FR-33.13, .14: a stock count with an article on two lines, and a warehouse changed under a count's lines.
  'count_article_repeated',
  'count_warehouse_locked',
  // Owner, 2026-12-07: a movement that is not reverted (`movement-revert.service`), with what it names.
  'revert_not_completed',
  'revert_is_reversal',
  'revert_already_reverted',
  'revert_record_only',
  'revert_nothing_booked',
  'revert_referenced',
  'revert_layered_costing',
  'revert_short_stock',
  // #1618: one held by a document that was voided (`movement-holder.service`), told so to a revert and to an edit.
  'movement_document_undone',
  'movement_void_unfinished',
  // Owner, 2026-12-08: a booked movement that is not edited (`movement-edit.service`), and one changed since it was read.
  'edit_booked_forbidden',
  'edit_not_completed',
  'edit_is_reversal',
  'edit_reverted',
  'edit_record_only',
  'edit_referenced',
  'edit_imported',
  'edit_posted',
  // #1841: a receipt whose stock entry the edit's difference could not follow, and its day, which stays.
  'edit_entry_day',
  'edit_entry_closed',
  'edit_entry_accounts',
  'edit_layered_costing',
  'edit_count_warehouse',
  'edit_short_stock',
  'edit_no_lines',
  'movement_changed', 'delivery_booked',
  // #1562: a line that brings goods in, saved by a role that sees no costs, at a cost nobody knows (`doc-import/form-costs`).
  'cost_unknown',
  // #1841: the question was answered with „no" (`composables/price-below-zero`).
  'price_below_zero',
  // Owner, 2026-12-08: a deactivated contact as a new document's party (`services/biz/inactive-contact.ts`).
  'contact_inactive',
] as const

type Translate = (key: string, params?: Record<string, unknown>) => string

export function stockRefusalMessage(e: any, t: Translate): string {
  const body = e?.response?.data
  const code = body?.code
  if (typeof code === 'string' && (STOCK_REFUSAL_CODES as readonly string[]).includes(code)) {
    return t(`warehouse.refusals.${code}`, body)
  }
  return body?.message || e?.message || t('common.operationFailed')
}
