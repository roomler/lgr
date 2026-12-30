/**
 * FR-07 (#16) — „Складови операции" / Warehouse Operations.
 *
 * Purchases and sales of goods over a period, aggregated per article (quantity, price,
 * value, average price), or drilled down per document.
 *
 * ── Why StockMovements and not Invoices ──────────────────────────────────────
 * At regal most purchases exist ONLY as imported receipt movements with no bill attached
 * (the stokrazp import path), so a document-driven report would miss them. Movements are
 * the ground truth for "what physically entered or left the warehouse".
 *
 * ── The two traps this handler is written around ─────────────────────────────
 * 1. **Dates lie on invoice-born movements.** `createInvoiceStockMovement` stamps
 *    `date: new Date()` — booking time, not the invoice's `issueDate`. An invoice issued
 *    30.06 and booked 01.07 belongs to June. So the effective date is the linked invoice's
 *    `issueDate` when there is one, and the movement's own `date` otherwise — and the
 *    period filter must run AFTER the lookup, not before it.
 *    ⚠ Except a receipt a bill was MADE FROM (FR-22.31, `stockSource.detectedBy: 'manual'`):
 *    it was booked by hand on the day the goods came, days before the supplier's invoice, and
 *    the bill only names it afterwards. Its own date is the business date; taking the bill's
 *    would move a past day's delivery to the day the invoice arrived (and the digest, which
 *    keeps this rule, would count it on both days).
 * 2. **`lines[].unitCost` is the SALE price on dispatches.** The same function assigns
 *    `unitCost = line.unitPrice`. It is the document price on both sides, which is exactly
 *    what the report's Цена/Стойност columns want — but it means `unitCost` must NEVER be
 *    used as the cost basis for profit. Cost comes from `costAllocations[]` /
 *    `resolvedUnitCost` instead (FR-7.6).
 *    ⚠ Except a stock note an invoice was MADE FROM (FR-22.61, marker `dispatch:`): the note was
 *    booked by hand with what the goods cost, and the sale is the invoice's. Read at its own
 *    figures, a sale through a note was valued at cost, and its profit came out as nothing. Its
 *    line is sold at the invoice's price for that article (`CLAIMED_SALE_UNIT_PRICE`), once the
 *    invoice is issued; until then, and for a note nobody has invoiced, the note's own stand.
 */

import { PRICE_DECIMALS, QTY_DECIMALS, roundTo } from 'config/price-precision'
import { StockLevel, StockMovement } from 'db/models'
import { contactFilterParam, contactMatch, productFilterParam, resolveReportContactIds, resolveReportProductIds } from '../report-filters.js'
import {
  rowCapFor,
  type ReportHandlerContext,
  type ReportResult,
  type ReportColumn,
} from '../report-registry.types.js'
import { periodBounds, reportZone } from './report-zone.js'

/** Movement statuses that count as real stock activity. Drafts never do. */
const LIVE_STATUSES = ['confirmed', 'completed']

/**
 * A movement's business date, after the `$lookup` of its invoice into `invoice` (trap 1): the
 * invoice's `issueDate` for a movement the invoice booked, the movement's own `date` otherwise —
 * including a receipt a bill was made from, which the bill only names (FR-22.31). Shared with the
 * digest (`daily-digest.service.ts`), whose numbers reconcile with this report's.
 */
export const EFFECTIVE_DATE = {
  $cond: [
    { $eq: ['$invoice.stockSource.detectedBy', 'manual'] },
    '$date',
    { $ifNull: ['$invoice.issueDate', '$date'] },
  ],
}

/**
 * Inside the `$lookup` of a movement's invoice: that invoice's lines (article, quantity, price), when it is an
 * ISSUED sales invoice made from stock notes (FR-22.61). No other invoice carries its lines along: a movement an
 * invoice booked for itself already holds that invoice's prices (trap 2). Shared with the digest.
 */
export const CLAIMED_SALE_LINES = {
  $cond: [
    {
      $and: [
        { $eq: ['$direction', 'outgoing'] },
        { $regexMatch: { input: { $ifNull: ['$stockSource.marker', ''] }, regex: '^dispatch:' } },
        { $not: [{ $in: ['$status', ['draft', 'voided', 'cancelled']] }] },
      ],
    },
    { $map: { input: { $ifNull: ['$lines', []] }, as: 'l', in: { productId: '$$l.productId', quantity: '$$l.quantity', unitPrice: '$$l.unitPrice' } } },
    '$$REMOVE',
  ],
}

/**
 * After `$unwind: '$lines'`: what a claimed stock note's line was sold at per unit, or null for every other line.
 * The invoice's price for that article, weighted over its lines of it (one article may stand on two lines at two
 * prices). An article the invoice does not carry keeps the note's own figure: null.
 */
export const CLAIMED_SALE_UNIT_PRICE = {
  $let: {
    vars: {
      sold: {
        $filter: { input: { $ifNull: ['$invoice.claimedLines', []] }, as: 'l', cond: { $eq: ['$$l.productId', '$lines.productId'] } },
      },
    },
    in: {
      $let: {
        vars: {
          quantity: { $sum: '$$sold.quantity' },
          net: { $sum: { $map: { input: '$$sold', as: 'l', in: { $multiply: [{ $ifNull: ['$$l.quantity', 0] }, { $ifNull: ['$$l.unitPrice', 0] }] } } } },
        },
        in: { $cond: [{ $and: [{ $eq: ['$type', 'dispatch'] }, { $gt: ['$$quantity', 0] }] }, { $divide: ['$$net', '$$quantity'] }, null] },
      },
    },
  },
}

/**
 * A line's value as its document prices it, given `_soldAt` (`CLAIMED_SALE_UNIT_PRICE`): the movement's own
 * `totalCost`, or for a claimed stock note's line its quantity at the invoice's price.
 */
export const LINE_DOCUMENT_VALUE = {
  $cond: [{ $ne: [{ $ifNull: ['$_soldAt', null] }, null] }, { $multiply: ['$_soldAt', '$lines.quantity'] }, { $ifNull: ['$lines.totalCost', 0] }],
}

/**
 * Operation families (FR-7.3). `transfer`, `adjustment` and `production_*` are excluded on
 * purpose: they move stock but are neither a purchase nor a sale.
 *
 * A `return` is the negative of its family, and which family it belongs to is decided by
 * WHICH SIDE the warehouse sits on: goods going back out to a supplier (`fromWarehouseId`)
 * negate a purchase; goods coming back in from a customer (`toWarehouseId`) negate a sale.
 */
const OPERATIONS = {
  purchases: { mainType: 'receipt', sideField: 'toWarehouseId', returnSide: 'fromWarehouseId' },
  sales: { mainType: 'dispatch', sideField: 'fromWarehouseId', returnSide: 'toWarehouseId' },
} as const

export type OperationKey = keyof typeof OPERATIONS

/** Pseudo doc-types for movements with no invoice — the regal majority on the buy side. */
export const NO_INVOICE_DOC_TYPES = { purchases: 'receipt_note', sales: 'dispatch_note' } as const

/**
 * #1827: the goods of a voided bill go back out by a `dispatch`, which is no sale: with the receipt it takes back it nets to
 * nothing among the purchases. Counted as sold, voiding a bill of 300.00 read as 300.00 of turnover. After the `$lookup` of
 * the movement's invoice, which must bring its `direction`. Shared with the digest.
 */
export const VOIDS_A_BILL = { $and: [{ $eq: ['$type', 'dispatch'] }, { $eq: ['$invoice.direction', 'incoming'] }] }
/** The dispatches that may be one, before the lookup: marked since #1822, by its note before that. */
const MAY_VOID_A_BILL = { type: 'dispatch', invoiceId: { $ne: null }, $or: [{ reversalOf: { $ne: null } }, { notes: /^Reversal for voided invoice / }] }

function oid(v: unknown) {
  return new StockMovement.base.Types.ObjectId(String(v))
}

const PRODUCT_COLUMNS: ReportColumn[] = [
  { key: 'sku', labelKey: 'reports.columns.sku', nowrap: true },
  { key: 'name', labelKey: 'reports.columns.product' },
  { key: 'unit', labelKey: 'reports.columns.unit' },
  { key: 'category', labelKey: 'reports.columns.category' },
  { key: 'quantity', labelKey: 'reports.columns.quantity', type: 'quantity', align: 'end' },
  { key: 'avgPrice', labelKey: 'reports.columns.avgPrice', type: 'price', align: 'end' },
  { key: 'value', labelKey: 'reports.columns.value', type: 'money', align: 'end' },
  { key: 'cost', labelKey: 'reports.columns.cost', type: 'money', align: 'end', fieldGroup: 'costs' },
  { key: 'profit', labelKey: 'reports.columns.profit', type: 'money', align: 'end', fieldGroup: 'costs' },
]

const DOCUMENT_COLUMNS: ReportColumn[] = [
  { key: 'date', labelKey: 'reports.columns.date', type: 'date', sortWith: ['documentNumber'] },
  { key: 'documentNumber', labelKey: 'reports.columns.document', nowrap: true },
  { key: 'docType', labelKey: 'reports.columns.docType' },
  { key: 'contactName', labelKey: 'reports.columns.contact' },
  { key: 'warehouseName', labelKey: 'reports.columns.warehouse' },
  { key: 'sku', labelKey: 'reports.columns.sku', nowrap: true },
  { key: 'name', labelKey: 'reports.columns.product' },
  { key: 'unit', labelKey: 'reports.columns.unit' },
  { key: 'quantity', labelKey: 'reports.columns.quantity', type: 'quantity', align: 'end' },
  { key: 'price', labelKey: 'reports.columns.price', type: 'price', align: 'end' },
  { key: 'value', labelKey: 'reports.columns.value', type: 'money', align: 'end' },
]

/** `shown`, or for a caller who does not read bills and a movement a bill holds, `hidden` (FR-26.6, below). */
function unlessBillHiddenFor(sees: ReportHandlerContext['sees']) {
  const billHidden: any = sees && !sees.bills ? { $eq: ['$invoice.direction', 'incoming'] } : false
  return (shown: any, hidden: any) => (billHidden ? { $cond: [billHidden, hidden, shown] } : shown)
}

/** What `buildOperationLinesPipeline` reads: the operation and the filters that narrow its lines. */
export interface OperationLinesOptions {
  orgId: string
  operation: OperationKey
  period?: { from?: string; to?: string }
  /** #1452: the org's zone, whose days the period's are (`reportZone`): a day spans its instants there. */
  timeZone: string
  warehouseId?: string
  /** The document types kept (the row's `docType`, as the caller is shown it); absent or empty: all. */
  docTypes?: string[]
  /** A match on the document's counterparty (`contactMatch('effectiveContactId', …)`); absent or null: all. */
  contactMatch?: Record<string, any> | null
  /** The articles kept; absent or null: all, empty: none. */
  productIds?: string[] | null
  sees?: ReportHandlerContext['sees']
  /** Stages run per document, after its invoice is read and before its lines are unwound. */
  perDocument?: any[]
  /**
   * #1341: what a line costs. `stock` (the default): the cost basis below. `purchase`: the article's purchase price
   * on its card (`Product.purchasePrice`) times the quantity, for every line; `_noPurchasePrice` marks a line whose
   * article has none (costed at 0).
   */
  costBasis?: 'stock' | 'purchase'
}

/**
 * FR-07 and FR-34.2: the lines of the operation, one per `$unwind`ed movement line, each with its business date
 * (`effectiveDate`), its document (`docType`, `documentNumber`, `effectiveContactId`, `currency`), its article
 * (`product`) and its signed figures (`signedQty`, `signedValue`, `signedCost`). Warehouse operations groups them per
 * article or lists them per document; profitability groups them by its dimensions. One builder, so the two reconcile.
 */
export function buildOperationLinesPipeline(o: OperationLinesOptions): any[] {
  const operation = o.operation
  const op = OPERATIONS[operation]
  const period = o.period || {}
  const bounds = periodBounds(period, o.timeZone)
  const orgObjectId = oid(o.orgId)

  // ── Stage 1: what could possibly qualify ──────────────────────────────────
  // A `return` belongs to this operation only when its own side carries a warehouse.
  const typeClause: any[] = [
    { type: op.mainType },
    { type: 'return', [op.returnSide]: { $exists: true, $ne: null } },
    ...(operation === 'purchases' ? [MAY_VOID_A_BILL] : []),
  ]

  const match: Record<string, any> = {
    orgId: orgObjectId,
    status: { $in: LIVE_STATUSES },
    $or: typeClause,
    // A record-only movement repeats goods another movement moved (FR-21.4).
    recordOnly: { $ne: true },
  }

  if (o.warehouseId) {
    // The warehouse must be on the operation's own side; a return uses the opposite one.
    const wh = oid(o.warehouseId)
    match.$and = [{ $or: [{ [op.sideField]: wh }, { [op.returnSide]: wh }] }]
  }

  /**
   * A movement's own `date` is only an approximation of the effective date (trap 1), so the
   * cheap pre-filter widens the window rather than applying the user's bounds directly.
   * The exact filter runs after the invoice lookup. 45 days covers any plausible drift
   * between issuing a document and booking its movement.
   */
  const SLACK_DAYS = 45
  if (bounds.from || bounds.to) {
    const dateClause: Record<string, Date> = {}
    if (bounds.from) dateClause.$gte = new Date(bounds.from.getTime() - SLACK_DAYS * 86400000)
    if (bounds.to) dateClause.$lte = new Date(bounds.to.getTime() + SLACK_DAYS * 86400000)
    match.date = dateClause
  }

  const productMatch: Record<string, any> = {}
  if (o.productIds) {
    productMatch['lines.productId'] = o.productIds.length === 1 ? oid(o.productIds[0]) : { $in: o.productIds.map(oid) }
    // A movement with none of them has nothing to list: dropped before the lookups.
    match['lines.productId'] = productMatch['lines.productId']
  }

  const docTypes: string[] | undefined = Array.isArray(o.docTypes) && o.docTypes.length ? o.docTypes : undefined

  /**
   * FR-26.6 `purchases` (#493): for a caller without the area a movement names no bill, here as on the movement's own
   * routes. A delivery a bill holds is listed as one with no invoice: under its own number, with no link. Its date
   * stays the business date below. Decided where the row's type and number are, so a filter by document type reads
   * what the caller is shown.
   */
  const unlessBillHidden = unlessBillHiddenFor(o.sees)

  const pipeline: any[] = [
    { $match: match },
    // Document enrichment first — the effective date depends on it.
    {
      $lookup: {
        from: 'invoices',
        localField: 'invoiceId',
        foreignField: '_id',
        as: 'invoice',
        pipeline: [{ $project: { invoiceNumber: 1, type: 1, direction: 1, issueDate: 1, contactId: 1, currency: 1, 'stockSource.detectedBy': 1, claimedLines: CLAIMED_SALE_LINES } }],
      },
    },
    { $unwind: { path: '$invoice', preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        effectiveDate: EFFECTIVE_DATE,
        docType: unlessBillHidden({ $ifNull: ['$invoice.type', NO_INVOICE_DOC_TYPES[operation]] }, NO_INVOICE_DOC_TYPES[operation]),
        documentNumber: unlessBillHidden({ $ifNull: ['$invoice.invoiceNumber', '$movementNumber'] }, '$movementNumber'),
        effectiveContactId: { $ifNull: ['$contactId', '$invoice.contactId'] },
        currency: unlessBillHidden({ $ifNull: ['$invoice.currency', null] }, null),
        // Returns negate their family.
        sign: { $cond: [{ $or: [{ $eq: ['$type', 'return'] }, VOIDS_A_BILL] }, -1, 1] },
      },
    },
    { $match: { $expr: operation === 'purchases' ? { $or: [{ $ne: ['$type', 'dispatch'] }, VOIDS_A_BILL] } : { $not: [VOIDS_A_BILL] } } },
  ]

  // ── Stage 2: the real period filter, on the effective date ────────────────
  const effective: Record<string, Date> = {}
  if (bounds.from) effective.$gte = bounds.from
  if (bounds.to) effective.$lte = bounds.to
  if (Object.keys(effective).length) pipeline.push({ $match: { effectiveDate: effective } })

  if (docTypes) pipeline.push({ $match: { docType: { $in: docTypes } } })
  if (o.contactMatch) pipeline.push({ $match: o.contactMatch })
  if (o.perDocument?.length) pipeline.push(...o.perDocument)

  pipeline.push({ $unwind: '$lines' })
  if (Object.keys(productMatch).length) pipeline.push({ $match: productMatch })

  // Product enrichment — needed for name/sku/unit and for the category filter.
  pipeline.push(
    {
      $lookup: {
        from: 'products',
        localField: 'lines.productId',
        foreignField: '_id',
        as: 'product',
        pipeline: [{ $project: { name: 1, sku: 1, unit: 1, category: 1, categoryId: 1, ...(o.costBasis === 'purchase' ? { purchasePrice: 1 } : {}) } }],
      },
    },
    { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
  )

  /**
   * Cost basis (FR-7.6). NEVER `lines.unitCost` — on invoice-born movements that is the
   * sale price (trap 2). Preference: actual layer allocations → the resolved WAC/FIFO cost
   * → the article's current average cost in the line's warehouse (an approximation, flagged in meta).
   * ⚠ That average is `StockLevel.avgCost`: an article stores none (it read `$product.avgCost` until FR-34, so such a
   * line was costed at 0). The line's warehouse is its own side's: a sale's from-warehouse, a sale return's
   * to-warehouse. Sales only: on the purchases side the last resort stays 0, as it always was (what a purchase cost is
   * its own document's price, never measured against the stock's average).
   */
  // FR-22.61: a stock note an issued invoice claims is sold at that invoice's prices, not at what it cost.
  pipeline.push({ $addFields: { _soldAt: CLAIMED_SALE_UNIT_PRICE } })
  pipeline.push({
    $addFields: {
      signedQty: { $multiply: ['$lines.quantity', '$sign'] },
      signedValue: { $multiply: [LINE_DOCUMENT_VALUE, '$sign'] },
      allocCost: { $sum: { $ifNull: ['$lines.costAllocations.totalCost', []] } },
    },
  })
  if (o.costBasis === 'purchase') {
    // #1341: the purchase price on the article's card, whatever the stock's layers say.
    pipeline.push({
      $addFields: {
        _needsAvg: false,
        _noPurchasePrice: { $lte: [{ $ifNull: ['$product.purchasePrice', 0] }, 0] },
        costBasis: { $multiply: [{ $ifNull: ['$product.purchasePrice', 0] }, '$lines.quantity'] },
      },
    })
  } else {
    // `_needsAvg`: neither layers nor a resolved cost, so the last resort costs it (profitability counts these lines).
    pipeline.push({
      $addFields: {
        _needsAvg: { $and: [{ $lte: ['$allocCost', 0] }, { $lte: [{ $ifNull: ['$lines.resolvedUnitCost', 0] }, 0] }] },
      },
    })
    if (operation === 'sales') pipeline.push({
      $lookup: {
        from: StockLevel.collection.name,
        // Only a line that needs it reads its level: any other probes the index with a key no level has.
        let: {
          p: { $cond: ['$_needsAvg', '$lines.productId', '-'] },
          w: { $cond: [{ $eq: ['$type', 'return'] }, `$${op.returnSide}`, `$${op.sideField}`] },
        },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$orgId', orgObjectId] }, { $eq: ['$productId', '$$p'] }, { $eq: ['$warehouseId', '$$w'] }] } } },
          { $project: { _id: 0, avgCost: 1 } },
          { $limit: 1 },
        ],
        as: '_level',
      },
    })
    pipeline.push({
      $addFields: {
        costBasis: {
          $switch: {
            branches: [
              { case: { $gt: ['$allocCost', 0] }, then: '$allocCost' },
              {
                case: { $gt: [{ $ifNull: ['$lines.resolvedUnitCost', 0] }, 0] },
                then: { $multiply: ['$lines.resolvedUnitCost', '$lines.quantity'] },
              },
            ],
            default: { $multiply: [{ $ifNull: [{ $first: '$_level.avgCost' }, 0] }, '$lines.quantity'] },
          },
        },
      },
    })
  }
  pipeline.push({ $addFields: { signedCost: { $multiply: ['$costBasis', '$sign'] } } })
  return pipeline
}

export async function runWarehouseOperations(ctx: ReportHandlerContext): Promise<ReportResult> {
  const cap = rowCapFor(ctx.output)
  const operation: OperationKey = ctx.params.operation === 'purchases' ? 'purchases' : 'sales'
  const op = OPERATIONS[operation]
  const groupByDocument = ctx.params.groupBy === 'document'
  const withBatches = ctx.params.withBatches === true
  const zone = await reportZone(ctx)

  const pipeline = buildOperationLinesPipeline({
    orgId: ctx.orgId,
    operation,
    period: ctx.params.period,
    timeZone: zone,
    warehouseId: ctx.params.warehouseId,
    docTypes: ctx.params.docTypes,
    // FR-34.42: the articles of the Products list's filters and the ones chosen (an old link's article or product group
    // among them, FR-34.43); the contacts of the Contacts list's filters, and the sales with no customer.
    productIds: await resolveReportProductIds(ctx.orgId, productFilterParam(ctx.params), ctx.caller),
    contactMatch: contactMatch('effectiveContactId', await resolveReportContactIds(ctx.orgId, contactFilterParam(ctx.params))),
    sees: ctx.sees,
  })
  const unlessBillHidden = unlessBillHiddenFor(ctx.sees)

  if (groupByDocument) {
    pipeline.push(
      {
        $lookup: {
          from: 'contacts',
          localField: 'effectiveContactId',
          foreignField: '_id',
          as: 'contact',
          pipeline: [{ $project: { companyName: 1, firstName: 1, lastName: 1 } }],
        },
      },
      { $unwind: { path: '$contact', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'warehouses',
          localField: op.sideField,
          foreignField: '_id',
          as: 'warehouse',
          pipeline: [{ $project: { name: 1 } }],
        },
      },
      { $unwind: { path: '$warehouse', preserveNullAndEmptyArrays: true } },
      { $sort: { effectiveDate: -1, documentNumber: 1 } },
      { $limit: cap + 1 },
      {
        $project: {
          _id: 0,
          movementId: { $toString: '$_id' },
          productId: { $toString: '$lines.productId' },
          invoiceId: unlessBillHidden({ $cond: [{ $ifNull: ['$invoice._id', false] }, { $toString: '$invoice._id' }, null] }, null),
          // The pages the number and the contact open (the registry's `links`): a bill on the bill form.
          invoiceDirection: { $ifNull: ['$invoice.direction', null] },
          contactId: { $toString: '$contact._id' },
          // The org's day (#1452): a moment, sent raw, printed the server's (UTC) day in the PDF and the sheet.
          date: { $dateToString: { format: '%Y-%m-%d', date: '$effectiveDate', timezone: zone } },
          documentNumber: 1,
          docType: 1,
          contactName: {
            $ifNull: [
              '$contact.companyName',
              { $trim: { input: { $concat: [{ $ifNull: ['$contact.firstName', ''] }, ' ', { $ifNull: ['$contact.lastName', ''] }] } } },
            ],
          },
          warehouseName: { $ifNull: ['$warehouse.name', ''] },
          sku: { $ifNull: ['$product.sku', ''] },
          name: { $ifNull: ['$product.name', ''] },
          unit: { $ifNull: ['$product.unit', ''] },
          batchNumber: { $ifNull: ['$lines.batchNumber', ''] },
          quantity: { $round: ['$signedQty', QTY_DECIMALS] },
          price: { $round: [{ $ifNull: ['$_soldAt', { $ifNull: ['$lines.unitCost', 0] }] }, PRICE_DECIMALS] },
          value: { $round: ['$signedValue', 2] },
          currency: 1,
        },
      },
    )
  } else {
    pipeline.push(
      {
        $group: {
          _id: withBatches ? { p: '$lines.productId', b: '$lines.batchNumber' } : '$lines.productId',
          productId: { $first: '$lines.productId' },
          sku: { $first: '$product.sku' },
          name: { $first: '$product.name' },
          unit: { $first: '$product.unit' },
          category: { $first: '$product.category' },
          batchNumber: { $first: '$lines.batchNumber' },
          quantity: { $sum: '$signedQty' },
          value: { $sum: '$signedValue' },
          cost: { $sum: '$signedCost' },
          currencies: { $addToSet: '$currency' },
        },
      },
      { $sort: { name: 1 } },
      { $limit: cap + 1 },
      {
        $project: {
          _id: 0,
          productId: { $toString: '$productId' },
          sku: { $ifNull: ['$sku', ''] },
          name: { $ifNull: ['$name', ''] },
          unit: { $ifNull: ['$unit', ''] },
          category: { $ifNull: ['$category', ''] },
          batchNumber: { $ifNull: ['$batchNumber', ''] },
          quantity: { $round: ['$quantity', QTY_DECIMALS] },
          value: { $round: ['$value', 2] },
          cost: { $round: ['$cost', 2] },
          // Weighted average, not the mean of the line prices.
          avgPrice: {
            $cond: [
              { $eq: ['$quantity', 0] },
              0,
              { $round: [{ $divide: ['$value', '$quantity'] }, PRICE_DECIMALS] },
            ],
          },
          profit: { $round: [{ $subtract: ['$value', '$cost'] }, 2] },
          currencies: 1,
        },
      },
    )
  }

  const raw = await StockMovement.aggregate(pipeline).exec()
  const truncated = raw.length > cap
  const rows = truncated ? raw.slice(0, cap) : raw

  const shown = groupByDocument
    ? DOCUMENT_COLUMNS
    : withBatches
      ? [...PRODUCT_COLUMNS.slice(0, 4), { key: 'batchNumber', labelKey: 'reports.columns.batch' } as ReportColumn, ...PRODUCT_COLUMNS.slice(4)]
      : PRODUCT_COLUMNS
  // FR-27.6: a purchase's price is what the goods cost, so on the purchases side the prices are cost figures too.
  const columns = operation === 'purchases'
    ? shown.map(c => (['avgPrice', 'price', 'value'].includes(c.key) ? { ...c, fieldGroup: 'costs' as const } : c))
    : shown

  const totals: Record<string, number> = {
    quantity: roundTo(rows.reduce((s, r) => s + (r.quantity || 0), 0), QTY_DECIMALS),
    value: +rows.reduce((s, r) => s + (r.value || 0), 0).toFixed(2),
  }
  if (!groupByDocument) {
    totals.cost = +rows.reduce((s, r) => s + (r.cost || 0), 0).toFixed(2)
    totals.profit = +rows.reduce((s, r) => s + (r.profit || 0), 0).toFixed(2)
  }

  // Mixed currencies must never be summed into one number (house rule).
  const currencies = [...new Set(
    rows.flatMap((r: any) => (groupByDocument ? [r.currency] : r.currencies || [])).filter(Boolean),
  )]

  return {
    columns,
    rows,
    totals,
    meta: {
      truncated,
      cap,
      rowCount: rows.length,
      operation,
      groupBy: groupByDocument ? 'document' : 'product',
      currencies,
      mixedCurrency: currencies.length > 1,
      /** Cost is best-effort — see the cost-basis switch above. */
      costBasis: 'allocations|resolved|product_avg',
    },
  }
}
