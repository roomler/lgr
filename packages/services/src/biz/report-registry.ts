/**
 * FR-06 (#14) — the report registry. The heart of the Reports module.
 *
 * Adding a report is ONE entry here plus ONE handler. No new view, no new route, no new
 * endpoint: `/reports/catalog` picks it up, the card hub renders it, `/reports/:id/run`
 * executes it and `/reports/:id/export` renders it to XLSX/PDF.
 *
 * ⚠ SERVER-ONLY. Handlers touch Mongo, so a UI package must never import this file — it
 * would pull mongoose into the browser bundle. The UI gets its metadata over the wire from
 * the catalog endpoint; the shared *types* live in `report-registry.types.ts`.
 *
 * Two gates, checked together and identically by catalog / run / export (FR-6.7):
 *   - `permission` — exact-match against the caller's JWT permissions.
 *   - `roles`      — optional restriction ON TOP of it. The SUPTO tables (P2) need this:
 *                    a `manager` holds every module permission yet must NOT see them.
 * The catalog is a VIEW of that gate, never the boundary — run/export re-check.
 *
 * FR-6.13: handlers are read-only. FR-6.14: they aggregate in Mongo rather than
 * materialising a collection (precedent: dashboard `/summary`, 1.6s → 25ms).
 */

import { PRICE_DECIMALS, QTY_DECIMALS, roundTo } from 'config/price-precision'
import { StockLevel } from 'db/models'
import { runWarehouseOperations } from './reports/warehouse-operations.report.js'
import { productFilterParam, resolveReportProductIds } from './report-filters.js'
import { runProfitability, PROFIT_COST_BASES, PROFIT_DIMENSIONS } from './reports/profitability.report.js'
import { runSalesHistory } from './reports/sales-history.report.js'
import { makeDocumentsReport, DOCUMENT_STATUS_OPTIONS } from './reports/documents.report.js'
import { runContactLedger } from './reports/contact-ledger.report.js'
import { STOCK_MOVEMENT_TYPE } from './contact-ledger.service.js'
import { runProductLedger } from './reports/product-ledger.report.js'
import { runStockLevels } from './reports/stock-levels.report.js'
import { runStockMovements, MOVEMENT_TYPE_OPTIONS, MOVEMENT_STATUS_OPTIONS } from './reports/stock-movements.report.js'
import { runOrderSheet, ORDER_STATUS_OPTIONS } from './reports/order-sheet.report.js'
import { SUPTO_TABLES, SUPTO_ROLES, SUPTO_PERMISSION } from './reports/supto.report.js'
import {
  runAccountingAnalyticBalance,
  runAccountingChronology,
  runAccountingDocuments,
  runAccountingMainBook,
  runAccountingTrialBalance,
} from './reports/accounting-books.report.js'
import { ANALYTIC_ROOTS } from './accounting-books/registry.js'
import {
  accountHref,
  billHref,
  cashSaleHref,
  contactHref,
  invoiceHref,
  journalHref,
  movementHref,
  offerHref,
  orderHref,
  productHref,
  proformaHref,
  salesDocumentHref,
} from './reports/report-links.js'
import {
  rowCapFor,
  type ReportCaller,
  type ReportCellLink,
  type ReportEntry,
  type ReportMeta,
  type ReportHandlerContext,
  type ReportResult,
  canAccessReport,
  offeredTo,
  toReportMeta,
} from './report-registry.types.js'

export * from './report-registry.types.js'

// ── Handlers ────────────────────────────────────────────────────────────────

/**
 * Inventory valuation — quantity × average cost per product, rolled up across warehouses
 * (or scoped to one). Aggregated entirely in Mongo (FR-6.14): the pre-existing
 * `getStockValuation` materialised every StockLevel row plus every Product to do this in
 * JS, which is exactly what FR-6.14 forbids for a report handler.
 */
async function runInventoryValuation(ctx: ReportHandlerContext): Promise<ReportResult> {
  const cap = rowCapFor(ctx.output)
  const match: Record<string, any> = { orgId: new StockLevel.base.Types.ObjectId(ctx.orgId) }
  if (ctx.params.warehouseId) {
    match.warehouseId = new StockLevel.base.Types.ObjectId(String(ctx.params.warehouseId))
  }

  // FR-34.42: the articles of the Products list's filters, and the ones chosen.
  const productIds = await resolveReportProductIds(ctx.orgId, productFilterParam(ctx.params), ctx.caller)
  if (productIds) match.productId = { $in: productIds.map(id => new StockLevel.base.Types.ObjectId(id)) }

  const includeZero = ctx.params.includeZero === true

  const rows = await StockLevel.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$productId',
        quantity: { $sum: '$quantity' },
        reserved: { $sum: '$reservedQuantity' },
        // Value is summed per (product, warehouse) row, since avgCost is per-row.
        totalValue: { $sum: { $multiply: ['$quantity', '$avgCost'] } },
      },
    },
    ...(includeZero ? [] : [{ $match: { quantity: { $ne: 0 } } }]),
    { $sort: { totalValue: -1 } },
    // Cap + 1 so the caller can tell "exactly at the cap" from "there was more".
    { $limit: cap + 1 },
    {
      $lookup: {
        from: 'products',
        localField: '_id',
        foreignField: '_id',
        as: 'product',
        pipeline: [{ $project: { name: 1, sku: 1, unit: 1, category: 1 } }],
      },
    },
    { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        productId: { $toString: '$_id' },
        sku: { $ifNull: ['$product.sku', ''] },
        name: { $ifNull: ['$product.name', ''] },
        category: { $ifNull: ['$product.category', ''] },
        unit: { $ifNull: ['$product.unit', ''] },
        quantity: { $round: ['$quantity', QTY_DECIMALS] },
        reserved: { $round: ['$reserved', QTY_DECIMALS] },
        avgCost: {
          $cond: [
            { $eq: ['$quantity', 0] },
            0,
            { $round: [{ $divide: ['$totalValue', '$quantity'] }, PRICE_DECIMALS] },
          ],
        },
        totalValue: { $round: ['$totalValue', 2] },
      },
    },
  ]).exec()

  const truncated = rows.length > cap
  const page = truncated ? rows.slice(0, cap) : rows

  return {
    columns: [
      { key: 'sku',        labelKey: 'reports.columns.sku', nowrap: true },
      { key: 'name',       labelKey: 'reports.columns.product' },
      { key: 'category',   labelKey: 'reports.columns.category' },
      { key: 'unit',       labelKey: 'reports.columns.unit' },
      { key: 'quantity',   labelKey: 'reports.columns.quantity',   type: 'quantity', align: 'end' },
      { key: 'reserved',   labelKey: 'reports.columns.reserved',   type: 'quantity', align: 'end' },
      { key: 'avgCost',    labelKey: 'reports.columns.avgCost',    type: 'price',    align: 'end', fieldGroup: 'costs' },
      { key: 'totalValue', labelKey: 'reports.columns.totalValue', type: 'money',    align: 'end', fieldGroup: 'costs' },
    ],
    rows: page,
    totals: {
      quantity: roundTo(page.reduce((s, r) => s + (r.quantity || 0), 0), QTY_DECIMALS),
      totalValue: +page.reduce((s, r) => s + (r.totalValue || 0), 0).toFixed(2),
    },
    meta: { truncated, cap, rowCount: page.length },
  }
}

/** A sales-history row's document: a till row on the journal's page, a document by its type (`salesDocumentHref`). */
function salesHistoryHref(row: Record<string, any>): string | undefined {
  return row.rowType === 'pos' ? journalHref(row.posId) : salesDocumentHref(row.invoiceId, row.docType)
}

/**
 * The sales register's „Cash sale" (owner, 2026-12-12): the cash sale an invoice was issued for opens its own page, and
 * each till receipt that paid it (FR-23) its page, as the document's form links them; several, each under its number.
 */
function cashSaleLinks(row: Record<string, any>): ReportCellLink | undefined {
  const receipts = (row.receiptRefs as { id: string; number: string }[] | undefined) ?? []
  if (!receipts.length) return cashSaleHref(row.cashSaleId)
  return [
    ...(row.cashSaleNumber ? [{ label: String(row.cashSaleNumber), href: cashSaleHref(row.cashSaleId) ?? '' }] : []),
    ...receipts.map(r => ({ label: r.number, href: journalHref(r.id) ?? '' })),
  ]
}

/**
 * A contact ledger's document: a movement no document carries on its page, a cash sale on its own, a proforma and an
 * offer on theirs, the rest on the invoice form, as before (the ledger's row names no direction).
 */
function contactLedgerHref(row: Record<string, any>): string | undefined {
  const id = row.documentId
  if (row.documentType === STOCK_MOVEMENT_TYPE) return movementHref(id)
  if (row.documentType === 'proforma') return proformaHref(id)
  if (row.documentType === 'offer') return offerHref(id)
  return salesDocumentHref(id, row.documentType)
}

/** A product ledger's document: its invoice, else its movement. */
function productLedgerHref(row: Record<string, any>): string | undefined {
  return row.invoiceId ? invoiceHref(row.invoiceId) : movementHref(row.documentId)
}

// ── The registry ────────────────────────────────────────────────────────────

/**
 * P1 ships three entries: the two pages moved out of Invoicing (which keep their own richer
 * views) and one registry-driven report proving the runner end to end.
 *
 * P2 adds the rest of issue #14's catalog — sales/purchase/cash documents, contact ledger,
 * stock levels/movements, product ledger, order sheet, and the SUPTO 18.1–18.9 tables
 * (`roles: ['admin', 'nra_auditor']`, `outputs: ['xlsx']`).
 */
export const REPORT_REGISTRY: ReportEntry[] = [
  {
    id: 'export',
    category: 'sales',
    labelKey: 'reports.export.label',
    descriptionKey: 'reports.export.description',
    icon: 'mdi-download',
    permission: 'invoicing.read',
    cap: 'sales-docs.export',
    params: [],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'custom',
    route: '/export',
  },
  {
    id: 'aging',
    category: 'receivables',
    labelKey: 'reports.aging.label',
    descriptionKey: 'reports.aging.description',
    icon: 'mdi-clock-alert-outline',
    permission: 'invoicing.read',
    cap: 'sales-docs.view',
    params: [],
    outputs: ['table'],
    view: 'custom',
    route: '/aging',
  },
  {
    id: 'inventory-valuation',
    category: 'inventory',
    // FR-27.11.C.1: nothing but cost figures.
    fieldGroup: 'costs',
    labelKey: 'reports.inventoryValuation.label',
    descriptionKey: 'reports.inventoryValuation.description',
    icon: 'mdi-chart-areaspline',
    permission: 'inventory.read',
    cap: 'valuation.view',
    params: [
      { key: 'warehouseId', type: 'warehouse', labelKey: 'reports.params.warehouse' },
      // FR-34.42: the Products list's filters and a multi-selection of articles.
      { key: 'productFilter', type: 'productFilter', labelKey: 'reports.params.products' },
      { key: 'includeZero', type: 'bool', labelKey: 'reports.params.includeZeroStock', default: false },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/inventory-valuation',
    handler: runInventoryValuation,
    drilldown: (row) => productHref(row.productId),
    links: { sku: (row) => productHref(row.productId), name: (row) => productHref(row.productId) },
  },

  // ── FR-07 (#16) — „Складови операции" ──
  {
    id: 'warehouse-operations',
    category: 'inventory',
    labelKey: 'reports.warehouseOps.label',
    descriptionKey: 'reports.warehouseOps.description',
    icon: 'mdi-swap-horizontal',
    permission: 'inventory.read',
    cap: 'movements.view',
    params: [
      { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'this_month' } },
      {
        key: 'operation', type: 'select', labelKey: 'reports.params.operation', required: true, default: 'sales',
        options: [
          { value: 'sales', labelKey: 'reports.params.operationSales' },
          { value: 'purchases', labelKey: 'reports.params.operationPurchases' },
        ],
      },
      { key: 'warehouseId', type: 'warehouse', labelKey: 'reports.params.warehouse' },
      {
        key: 'docTypes', type: 'multiselect', labelKey: 'reports.params.docTypes',
        options: [
          { value: 'invoice', labelKey: 'reports.docTypes.invoice' },
          { value: 'cash_sale', labelKey: 'reports.docTypes.cash_sale' },
          { value: 'credit_note', labelKey: 'reports.docTypes.credit_note' },
          { value: 'debit_note', labelKey: 'reports.docTypes.debit_note' },
          // Movements with no invoice at all — the regal majority on the purchase side.
          { value: 'receipt_note', labelKey: 'reports.docTypes.receipt_note' },
          { value: 'dispatch_note', labelKey: 'reports.docTypes.dispatch_note' },
        ],
      },
      // FR-34.42: the Products list's filters and articles; the Contacts list's filters and contacts. An old link's
      // `productId` / `categoryId` / `contactId` still opens on its filter (FR-34.43).
      { key: 'productFilter', type: 'productFilter', labelKey: 'reports.params.products' },
      {
        key: 'contactFilter', type: 'contactFilter', labelKey: 'reports.params.contacts',
        // Sales list customers, purchases list suppliers — the docx's rule.
        contactSideFrom: { param: 'operation', map: { sales: 'customer', purchases: 'supplier' } },
      },
      {
        key: 'groupBy', type: 'select', labelKey: 'reports.params.groupBy', default: 'product',
        options: [
          { value: 'product', labelKey: 'reports.params.groupByProduct' },
          { value: 'document', labelKey: 'reports.params.groupByDocument' },
        ],
      },
      { key: 'withBatches', type: 'bool', labelKey: 'reports.params.withBatches', default: false },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/warehouse-operations',
    handler: runWarehouseOperations,
    drilldown: (row) => productHref(row.productId),
    // Per document: its invoice (a bill on the bill form), else the movement; per article: the article.
    links: {
      documentNumber: (row) => (row.invoiceId
        ? row.invoiceDirection === 'incoming' ? billHref(row.invoiceId) : salesDocumentHref(row.invoiceId, row.docType)
        : movementHref(row.movementId)),
      contactName: (row) => contactHref(row.contactId),
      sku: (row) => productHref(row.productId),
      name: (row) => productHref(row.productId),
    },
  },

  // ── FR-34 (#1324) — „Рентабилност" ──
  {
    id: 'profitability',
    category: 'inventory',
    // FR-34.3 / FR-27.11.C.1: cost figures through and through.
    fieldGroup: 'costs',
    labelKey: 'reports.profitability.label',
    descriptionKey: 'reports.profitability.description',
    icon: 'mdi-finance',
    permission: 'inventory.read',
    // The sales side of warehouse operations, read by the same pipeline: the same capability.
    cap: 'movements.view',
    params: [
      { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'this_month' } },
      { key: 'warehouseId', type: 'warehouse', labelKey: 'reports.params.warehouse' },
      {
        key: 'docTypes', type: 'multiselect', labelKey: 'reports.params.docTypes',
        options: [
          { value: 'invoice', labelKey: 'reports.docTypes.invoice' },
          { value: 'cash_sale', labelKey: 'reports.docTypes.cash_sale' },
          { value: 'credit_note', labelKey: 'reports.docTypes.credit_note' },
          { value: 'debit_note', labelKey: 'reports.docTypes.debit_note' },
          { value: 'dispatch_note', labelKey: 'reports.docTypes.dispatch_note' },
        ],
      },
      {
        // FR-34.4: an ORDERED list of one to six dimensions; the handler refuses a repeat and, for a caller without
        // bills, a supplier dimension (FR-34.6).
        key: 'groupBy', type: 'multiselect', labelKey: 'reports.params.groupBy', default: ['product'],
        options: PROFIT_DIMENSIONS.map(d => ({
          value: d,
          labelKey: `reports.profitability.dims.${d}`,
          ...(d === 'supplier' || d === 'supplierTag' ? { needs: 'bills' as const } : {}),
        })),
      },
      // FR-34.20, .21: the Products list's filters and articles (its supplier filter refused without bills, as the
      // list refuses it); the Contacts list's filters and customers, matched on the sale's EFFECTIVE customer.
      { key: 'productFilter', type: 'productFilter', labelKey: 'reports.params.products' },
      { key: 'contactFilter', type: 'contactFilter', labelKey: 'reports.params.contacts', contactSide: 'customer' },
      {
        // #1341: the cost of a line: the stock's (FR-34.3), or the article's purchase price on its card.
        key: 'costBasis', type: 'select', labelKey: 'reports.params.costBasis', default: 'stock',
        options: PROFIT_COST_BASES.map(b => ({ value: b, labelKey: `reports.costBases.${b}` })),
      },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    // Its own page (the tree, FR-34.10), driven by the run and export routes.
    view: 'custom',
    route: '/profitability',
    handler: runProfitability,
  },

  // ── FR-08 (#17) — „История на продажбите" ──
  {
    id: 'sales-history',
    category: 'sales',
    labelKey: 'reports.salesHistory.label',
    descriptionKey: 'reports.salesHistory.description',
    icon: 'mdi-cash-clock',
    permission: 'invoicing.read',
    cap: 'sales-docs.view',
    params: [
      // The legacy screen opens on the current day — this is a day-end reconciliation tool.
      { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'today' } },
      {
        key: 'paymentMethods', type: 'multiselect', labelKey: 'reports.params.paymentMethods',
        default: ['cash', 'card'],
        options: [
          { value: 'cash', labelKey: 'pos.cash' },
          { value: 'card', labelKey: 'pos.card' },
          { value: 'other', labelKey: 'common.other' },
        ],
      },
      {
        key: 'source', type: 'select', labelKey: 'reports.params.source', default: 'all',
        options: [
          { value: 'all', labelKey: 'reports.params.sourceAll' },
          { value: 'documents', labelKey: 'reports.params.sourceDocuments' },
          { value: 'pos', labelKey: 'reports.params.sourcePos' },
        ],
      },
      { key: 'userId', type: 'user', labelKey: 'reports.params.user' },
      { key: 'warehouseId', type: 'warehouse', labelKey: 'reports.params.warehouse' },
      { key: 'contactId', type: 'contact', labelKey: 'reports.params.contact' },
      { key: 'includeNonRegister', type: 'bool', labelKey: 'reports.params.includeNonRegister', default: false },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/sales-history',
    handler: runSalesHistory,
    drilldown: salesHistoryHref,
    links: {
      number: salesHistoryHref,
      contactName: (row) => contactHref(row.contactId),
      // An invoice's own number; a cash sale's invoices, each to its own page.
      invoiceNumber: (row) => (row.docType === 'invoice'
        ? invoiceHref(row.invoiceId)
        : (row.invoiceRefs as { id: string; number: string }[] | undefined)
            ?.map(i => ({ label: i.number, href: invoiceHref(i.id) ?? '' }))),
    },
  },

  // ── P2: the document registers ──
  // Same three populations as `POST /invoicing/export/kind/:kind`, as runnable tables.
  ...(['outgoing', 'incoming', 'cash_register'] as const).map<ReportEntry>(kind => {
    // Where a row's document opens: an invoice or a note on the invoice form, a bill on the bill form, a cash sale on
    // its own page and a storno on the journal's, where it reads as a storno.
    const spec = {
      outgoing: {
        id: 'sales-documents', category: 'sales' as const, icon: 'mdi-file-document-outline',
        i18n: 'salesDocuments', cap: 'sales-docs.view' as const, contactSide: 'customer' as const,
        documentHref: (row: Record<string, any>) => salesDocumentHref(row.invoiceId, row.docType),
      },
      incoming: {
        id: 'purchase-documents', category: 'purchase' as const, icon: 'mdi-file-import-outline',
        i18n: 'purchaseDocuments', cap: 'bills.view' as const, contactSide: 'supplier' as const,
        documentHref: (row: Record<string, any>) => billHref(row.invoiceId),
      },
      cash_register: {
        id: 'cash-register', category: 'sales' as const, icon: 'mdi-cash-register',
        i18n: 'cashRegister', cap: 'cash-sales.view' as const, contactSide: 'customer' as const,
        documentHref: (row: Record<string, any>) => salesDocumentHref(row.invoiceId, row.docType),
      },
    }[kind]

    return {
      id: spec.id,
      category: spec.category,
      labelKey: `reports.${spec.i18n}.label`,
      descriptionKey: `reports.${spec.i18n}.description`,
      icon: spec.icon,
      permission: 'invoicing.read',
      cap: spec.cap,
      params: [
        { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'this_month' } },
        {
          key: 'contactId',
          type: 'contact',
          labelKey: spec.contactSide === 'supplier' ? 'reports.params.supplier' : 'reports.params.contact',
          // Fixed side, unlike warehouse-operations where a sibling param flips it.
          contactSide: spec.contactSide,
        },
        {
          key: 'statuses', type: 'multiselect', labelKey: 'reports.params.statuses',
          options: DOCUMENT_STATUS_OPTIONS.map(s => ({ value: s, labelKey: `invoicing.status.${s}` })),
        },
        { key: 'currency', type: 'text', labelKey: 'common.currency' },
      ],
      outputs: ['table', 'xlsx', 'pdf'],
      // The sales register is printed and handed over: its Export starts on PDF (owner, 2026-11-12).
      ...(kind === 'outgoing' ? { defaultExport: 'pdf' as const } : {}),
      view: 'runner',
      route: `/${spec.id}`,
      handler: makeDocumentsReport(kind),
      drilldown: spec.documentHref,
      // The number opens the document, the cash sale an invoice was issued for its own page, the contact its form.
      links: {
        number: spec.documentHref,
        contactName: (row) => contactHref(row.contactId),
        ...(kind === 'outgoing' ? { cashSale: cashSaleLinks } : {}),
      },
    }
  }),

  // ── P2: ledgers ──
  {
    id: 'contact-ledger',
    category: 'receivables',
    labelKey: 'reports.contactLedger.label',
    descriptionKey: 'reports.contactLedger.description',
    icon: 'mdi-account-details-outline',
    permission: 'invoicing.read',
    cap: 'contacts.view',
    params: [
      // Required: a ledger without a counterparty is the document register, not a ledger.
      { key: 'contactId', type: 'contact', labelKey: 'reports.params.contact', required: true },
      { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'this_year' } },
      {
        key: 'docTypes', type: 'multiselect', labelKey: 'reports.params.docTypes',
        options: [
          { value: 'invoice', labelKey: 'reports.docTypes.invoice' },
          { value: 'cash_sale', labelKey: 'reports.docTypes.cash_sale' },
          { value: 'credit_note', labelKey: 'reports.docTypes.credit_note' },
          { value: 'debit_note', labelKey: 'reports.docTypes.debit_note' },
          { value: 'proforma', labelKey: 'reports.docTypes.proforma' },
          { value: 'offer', labelKey: 'reports.docTypes.offer' },
          // The contact's stock movements that no document carries.
          { value: STOCK_MOVEMENT_TYPE, labelKey: 'reports.docTypes.stock_movement' },
        ],
      },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/contact-ledger',
    handler: runContactLedger,
    drilldown: contactLedgerHref,
    links: {
      documentNumber: contactLedgerHref,
      movementNumbers: (row) => (row.movementRefs as { id: string; number: string }[] | undefined)
        ?.map(m => ({ label: m.number, href: movementHref(m.id) ?? '' })),
      productName: (row) => productHref(row.productId),
    },
  },
  {
    id: 'product-ledger',
    category: 'inventory',
    labelKey: 'reports.productLedger.label',
    descriptionKey: 'reports.productLedger.description',
    icon: 'mdi-book-open-variant',
    permission: 'inventory.read',
    cap: 'products.view',
    params: [
      { key: 'productId', type: 'product', labelKey: 'reports.params.product', required: true },
      { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'this_year' } },
      { key: 'warehouseId', type: 'warehouse', labelKey: 'reports.params.warehouse' },
      { key: 'contactId', type: 'contact', labelKey: 'reports.params.contact' },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/product-ledger',
    handler: runProductLedger,
    drilldown: productLedgerHref,
    links: { documentRef: productLedgerHref, contactName: (row) => contactHref(row.contactId) },
  },

  // ── P2: stock ──
  {
    id: 'stock-levels',
    category: 'inventory',
    labelKey: 'reports.stockLevels.label',
    descriptionKey: 'reports.stockLevels.description',
    icon: 'mdi-warehouse',
    permission: 'inventory.read',
    cap: 'stock-levels.view',
    params: [
      { key: 'warehouseId', type: 'warehouse', labelKey: 'reports.params.warehouse' },
      // FR-34.42 / .43: as warehouse operations.
      { key: 'productFilter', type: 'productFilter', labelKey: 'reports.params.products' },
      {
        key: 'groupBy', type: 'select', labelKey: 'reports.params.groupBy', default: 'warehouse',
        options: [
          { value: 'warehouse', labelKey: 'reports.params.groupByWarehouse' },
          { value: 'product', labelKey: 'reports.params.groupByProduct' },
        ],
      },
      { key: 'belowMin', type: 'bool', labelKey: 'reports.params.belowMin', default: false },
      { key: 'includeZero', type: 'bool', labelKey: 'reports.params.includeZeroStock', default: false },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/stock-levels',
    handler: runStockLevels,
    drilldown: (row) => (row.productId ? `/inventory/products/${row.productId}/levels` : undefined),
    links: { sku: (row) => productHref(row.productId), name: (row) => productHref(row.productId) },
  },
  {
    id: 'stock-movements',
    category: 'inventory',
    labelKey: 'reports.stockMovements.label',
    descriptionKey: 'reports.stockMovements.description',
    icon: 'mdi-transfer',
    permission: 'inventory.read',
    cap: 'movements.view',
    params: [
      { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'this_month' } },
      {
        key: 'types', type: 'multiselect', labelKey: 'reports.params.movementTypes',
        options: MOVEMENT_TYPE_OPTIONS.map(t => ({ value: t, labelKey: `reports.movementTypes.${t}` })),
      },
      {
        key: 'statuses', type: 'multiselect', labelKey: 'reports.params.statuses',
        options: MOVEMENT_STATUS_OPTIONS.map(s => ({ value: s, labelKey: `invoicing.status.${s}` })),
      },
      { key: 'warehouseId', type: 'warehouse', labelKey: 'reports.params.warehouse' },
      // FR-34.42 / .43: as warehouse operations. Its contact stays one contact (FR-34.42 names warehouse operations').
      { key: 'productFilter', type: 'productFilter', labelKey: 'reports.params.products' },
      { key: 'contactId', type: 'contact', labelKey: 'reports.params.contact' },
      {
        key: 'groupBy', type: 'select', labelKey: 'reports.params.groupBy', default: 'line',
        options: [
          { value: 'line', labelKey: 'reports.params.groupByLine' },
          { value: 'document', labelKey: 'reports.params.groupByDocument' },
        ],
      },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/stock-movements',
    handler: runStockMovements,
    drilldown: (row) => movementHref(row.movementId),
    links: {
      movementNumber: (row) => movementHref(row.movementId),
      sku: (row) => productHref(row.productId),
      productName: (row) => productHref(row.productId),
      contactName: (row) => contactHref(row.contactId),
    },
  },

  // ── P2: purchasing ──
  {
    id: 'order-sheet',
    category: 'purchase',
    labelKey: 'reports.orderSheet.label',
    descriptionKey: 'reports.orderSheet.description',
    icon: 'mdi-clipboard-list-outline',
    permission: 'invoicing.read',
    cap: 'orders.view',
    params: [
      { key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'this_quarter' } },
      { key: 'contactId', type: 'contact', labelKey: 'reports.params.supplier' },
      {
        key: 'statuses', type: 'multiselect', labelKey: 'reports.params.statuses',
        options: ORDER_STATUS_OPTIONS.map(s => ({ value: s, labelKey: `invoicing.status.${s}` })),
      },
      { key: 'productId', type: 'product', labelKey: 'reports.params.product' },
      { key: 'onlyOutstanding', type: 'bool', labelKey: 'reports.params.onlyOutstanding', default: false },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/order-sheet',
    handler: runOrderSheet,
    drilldown: (row) => orderHref(row.orderId),
    links: {
      orderNumber: (row) => orderHref(row.orderId),
      supplierName: (row) => contactHref(row.supplierId),
      sku: (row) => productHref(row.productId),
      description: (row) => productHref(row.productId),
    },
  },

  // ── FR-25: the books, as the accountant reads them ──
  {
    id: 'accounting-trial-balance',
    category: 'accounting',
    labelKey: 'reports.accountingTrialBalance.label',
    descriptionKey: 'reports.accountingTrialBalance.description',
    icon: 'mdi-scale-balance',
    permission: 'accounting.read',
    cap: 'ledgers.view',
    params: [{ key: 'period', type: 'period', labelKey: 'reports.params.period', required: true, default: { preset: 'this_year' } }],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/accounting-trial-balance',
    handler: runAccountingTrialBalance,
    links: { code: (row) => accountHref(row.accountId), name: (row) => accountHref(row.accountId) },
  },
  {
    id: 'accounting-analytic-balance',
    category: 'accounting',
    labelKey: 'reports.accountingAnalyticBalance.label',
    descriptionKey: 'reports.accountingAnalyticBalance.description',
    icon: 'mdi-file-tree-outline',
    permission: 'accounting.read',
    cap: 'ledgers.view',
    params: [
      { key: 'period', type: 'period', labelKey: 'reports.params.period', required: true, default: { preset: 'this_year' } },
      {
        key: 'root', type: 'select', labelKey: 'reports.params.analyticRoot', required: true, default: ANALYTIC_ROOTS[0].root,
        options: ANALYTIC_ROOTS.map(r => ({ value: r.root, labelKey: `reports.accountingBooks.roots.${r.labelKey}` })),
      },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/accounting-analytic-balance',
    handler: runAccountingAnalyticBalance,
  },
  {
    id: 'accounting-main-book',
    category: 'accounting',
    labelKey: 'reports.accountingMainBook.label',
    descriptionKey: 'reports.accountingMainBook.description',
    icon: 'mdi-book-open-page-variant-outline',
    permission: 'accounting.read',
    cap: 'ledgers.view',
    params: [{ key: 'period', type: 'period', labelKey: 'reports.params.period', required: true, default: { preset: 'this_year' } }],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/accounting-main-book',
    handler: runAccountingMainBook,
  },
  {
    id: 'accounting-chronology',
    category: 'accounting',
    labelKey: 'reports.accountingChronology.label',
    descriptionKey: 'reports.accountingChronology.description',
    icon: 'mdi-timeline-text-outline',
    permission: 'accounting.read',
    cap: 'journal.view',
    params: [
      { key: 'period', type: 'period', labelKey: 'reports.params.period', required: true, default: { preset: 'this_month' } },
      { key: 'accountCode', type: 'text', labelKey: 'reports.params.accountCode', required: true },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/accounting-chronology',
    handler: runAccountingChronology,
  },
  {
    id: 'accounting-documents',
    category: 'accounting',
    labelKey: 'reports.accountingDocuments.label',
    descriptionKey: 'reports.accountingDocuments.description',
    icon: 'mdi-file-document-multiple-outline',
    permission: 'accounting.read',
    cap: 'journal.view',
    params: [
      { key: 'period', type: 'period', labelKey: 'reports.params.period', required: true, default: { preset: 'this_month' } },
      { key: 'docType', type: 'text', labelKey: 'reports.columns.docType' },
    ],
    outputs: ['table', 'xlsx', 'pdf'],
    view: 'runner',
    route: '/accounting-documents',
    handler: runAccountingDocuments,
  },

  // ── P2: SUPTO / НАП (Приложение 29), tables 18.1–18.9 ──
  // `view: 'custom'` on purpose — see reports/supto.report.ts: the workbooks are legally
  // prescribed and must keep coming from the existing generator, not the generic renderer.
  ...SUPTO_TABLES.map<ReportEntry>(t => ({
    id: t.id,
    category: 'fiscal',
    labelKey: t.labelKey,
    descriptionKey: t.descriptionKey,
    icon: 'mdi-shield-check-outline',
    permission: SUPTO_PERMISSION,
    roles: SUPTO_ROLES,
    cap: 'supto.view',
    params: t.needsPeriod
      ? [{ key: 'period', type: 'period', labelKey: 'reports.params.period', default: { preset: 'last_month' } }]
      : [],
    outputs: ['xlsx'],
    view: 'custom',
    route: `/supto/${t.tableId}`,
  })),
]

const byId = new Map(REPORT_REGISTRY.map(e => [e.id, e]))

export function reportById(id: string): ReportEntry | undefined {
  return byId.get(id)
}

/** The catalog (FR-6.7): the entries this caller may see, in registry order. */
export function listReportsFor(user: ReportCaller | null | undefined): ReportMeta[] {
  return REPORT_REGISTRY.filter(e => canAccessReport(e, user)).map(e => offeredTo(toReportMeta(e), user))
}
