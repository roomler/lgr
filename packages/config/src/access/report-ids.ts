/**
 * FR-34.30 (#1324) — the reports of each report type, by their registry ids: the actions of the catalogue's features
 * `reports-sales`, `reports-purchase`, `reports-receivables`, `reports-inventory` and `reports-accounting`. The rest of
 * the rule is `report-caps.ts`; this file imports nothing, so the catalogue reads it without a cycle.
 *
 * ⚠ A report added to the registry needs its id here, under its category: `unit/access-report-types.test.ts` holds this
 * list and the registry equal both ways. The fiscal tables keep their own `supto` feature.
 *
 * Import-pure: the SPA bundles it.
 */
export const REPORT_IDS = {
  sales: ['export', 'sales-documents', 'sales-history', 'cash-register'],
  purchase: ['purchase-documents', 'order-sheet'],
  receivables: ['aging', 'contact-ledger'],
  // TODO(#1324): `profitability` is slice A's report (FR-34.1), on its own branch; listed here ahead of it.
  inventory: ['inventory-valuation', 'warehouse-operations', 'product-ledger', 'stock-levels', 'stock-movements', 'profitability'],
  accounting: ['accounting-trial-balance', 'accounting-analytic-balance', 'accounting-main-book', 'accounting-chronology', 'accounting-documents'],
} as const
