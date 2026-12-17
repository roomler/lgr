/**
 * FR-34 (#1324) — „Рентабилност" / Profitability.
 *
 * What the sales of a period earned: quantity, revenue, cost and profit, grouped by an ORDERED list of dimensions
 * (article, its tags, the customer, the customer's tags, the supplier, the supplier's tags). The sales are FR-07's,
 * read by the same builder (`buildOperationLinesPipeline`), so profitability grouped by article and warehouse
 * operations' sales per article are the same numbers.
 *
 * The answer is BASE groups, never the tree (FR-34.7): one row per distinct (article, customer, supplier), each key
 * present only when a dimension asks for it. The tags are not grouped here: a line under two tags counts in both, so
 * the tree (`config/profitability-tree.ts`) computes every node over the distinct base rows under it (FR-34.5).
 *
 * ── Who the customer is ──────────────────────────────────────────────────────
 * The document's (`effectiveContactId`). A cash sale an issued invoice was made for (FR-23, `cashSaleRef`) belongs to
 * that invoice's customer: per article, the share the invoices took of what the sale sold goes to each invoice's
 * customer, the rest stays the sale's own (an imported till day is invoiced in parts). No customer: `clientId: null`.
 *
 * ── Who the supplier is ──────────────────────────────────────────────────────
 * The party of the article's last delivery on or before the sale's day: a received bill, or a completed receipt no
 * bill holds (FR-28's evidence, `billEvidenceFilter` / `receiptEvidenceFilter`). None before it: the article's
 * preferred supplier (FR-28.9), in any state. None: `supplierId: null`. Read in two queries per source, not one per
 * line: the deliveries inside the period's days, and per article the last one before them.
 */

import { QTY_DECIMALS, roundTo } from 'config/price-precision'
import {
  PROFIT_DEFAULT_SORT,
  PROFIT_FIGURE_COLUMNS,
  buildProfitTree,
  filterProfitTree,
  flattenProfitTree,
  profitTotals,
  sortProfitTree,
  type ProfitTreeLabels,
} from 'config/profitability-tree'
import { Contact, Invoice, Product, ProductSupplier, StockMovement } from 'db/models'
import {
  ReportParamError,
  ReportRefusal,
  XLSX_ROW_CAP,
  type ReportColumn,
  type ReportFileRequest,
  type ReportHandlerContext,
  type ReportResult,
} from '../report-registry.types.js'
import { buildOperationLinesPipeline } from './warehouse-operations.report.js'
import { NOT_A_DOCUMENT } from '../sale-counting.js'
import { billEvidenceFilter, draftClaimBillIds, receiptEvidenceFilter } from '../product-suppliers.service.js'
import { SUPPLIER_FILTER_REFUSAL } from '../product-list-query.js'
import { contactFilterParam, contactMatch, productFilterParam, resolveReportContactIds, resolveReportProductIds } from '../report-filters.js'

export const PROFIT_DIMENSIONS = ['product', 'productTag', 'client', 'clientTag', 'supplier', 'supplierTag'] as const
export type ProfitDimension = (typeof PROFIT_DIMENSIONS)[number]

/** One base group (FR-34.7). A key is present only when `groupBy` needs it; `null` is "no client" / "no supplier". */
export interface ProfitBaseRow {
  productId?: string
  clientId?: string | null
  supplierId?: string | null
  quantity: number
  revenue: number
  cost: number
}

export interface ProfitDict {
  products: Record<string, { name: string; sku: string; unit: string; tags: string[] }>
  contacts: Record<string, { name: string; tags: string[] }>
}

const COLUMNS: ReportColumn[] = [
  { key: 'quantity', labelKey: 'reports.columns.quantity', type: 'quantity', align: 'end' },
  { key: 'revenue', labelKey: 'reports.columns.revenue', type: 'money', align: 'end' },
  { key: 'cost', labelKey: 'reports.columns.cost', type: 'money', align: 'end', fieldGroup: 'costs' },
  { key: 'profit', labelKey: 'reports.columns.profit', type: 'money', align: 'end', fieldGroup: 'costs' },
  { key: 'margin', labelKey: 'reports.columns.margin', type: 'percent', align: 'end', fieldGroup: 'costs' },
]

/** FR-34.8: the file's headings and the "none" groups' words when the export request sends none (English). */
const FILE_HEADINGS: Record<string, string> = {
  level: 'Level', quantity: 'Quantity', revenue: 'Revenue', cost: 'Cost', profit: 'Profit', margin: 'Margin %',
}
const DIMENSION_HEADINGS: Record<ProfitDimension, string> = {
  product: 'Article', productTag: 'Article tag', client: 'Customer', clientTag: 'Customer tag', supplier: 'Supplier', supplierTag: 'Supplier tag',
}
const TREE_LABELS: ProfitTreeLabels = { noTag: '(no tag)', noClient: 'No client (cash register)', noSupplier: '(no supplier)' }
/** One level of the tree, in the label's cell: no-break spaces, which neither the sheet nor the PDF's HTML collapse. */
const INDENT = '\u00A0'.repeat(4)

const oid = (v: unknown) => new StockMovement.base.Types.ObjectId(String(v))
const idStr = (v: unknown) => (v == null ? null : String(v))

/** The validated `groupBy`: one to six known dimensions, in the caller's order, none twice. */
/**
 * #1341: what a sale line costs. `stock` (the default): its layers, else its resolved cost, else its warehouse's
 * average (FR-34.3). `purchase`: the article's purchase price on its card times the quantity, the cost the contact
 * ledger reads, offered because the stores' averages can sit far from what they paid.
 */
export const PROFIT_COST_BASES = ['stock', 'purchase'] as const
export type ProfitCostBasis = (typeof PROFIT_COST_BASES)[number]

export function parseCostBasis(value: unknown): ProfitCostBasis {
  return value === 'purchase' ? 'purchase' : 'stock'
}

export function parseGroupBy(value: unknown): ProfitDimension[] {
  const list = Array.isArray(value) && value.length ? value.map(String) : ['product']
  const bad = list.filter(d => !(PROFIT_DIMENSIONS as readonly string[]).includes(d))
  if (bad.length) throw new ReportParamError(`Parameter groupBy has invalid value(s): ${bad.join(', ')}`, 'groupBy')
  if (new Set(list).size !== list.length) throw new ReportParamError('Parameter groupBy names a dimension twice', 'groupBy')
  return list as ProfitDimension[]
}

/** The calendar day of a sale, in the zone the period's days are read in (the server's, as `dayStart`). */
const SERVER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
function dayStart(d: string) { return new Date(`${d}T00:00:00.000`) }
function dayEnd(d: string) { return new Date(`${d}T23:59:59.999`) }

/**
 * Per document, before its lines are unwound: the invoices issued for it when it is a cash sale (FR-23), as claims
 * `{ c: customer, p: article, q: quantity }`, and what the sale moved per line, to share each article out by.
 * Keyed on a value that matches no invoice for every other document: a missing `localField` would match every
 * invoice that carries no `cashSaleRef`.
 */
function cashSaleClaimStages(orgId: string): any[] {
  return [
    {
      $addFields: {
        _csKey: { $cond: [{ $and: [{ $eq: ['$invoice.type', 'cash_sale'] }, { $eq: ['$type', 'dispatch'] }] }, '$invoice._id', '-'] },
      },
    },
    {
      $lookup: {
        from: 'invoices',
        localField: '_csKey',
        foreignField: 'cashSaleRef.cashSaleId',
        as: '_csInvoices',
        pipeline: [
          { $match: { orgId: oid(orgId), type: 'invoice', status: { $nin: NOT_A_DOCUMENT } } },
          {
            $project: {
              _id: 0,
              c: '$contactId',
              lines: { $map: { input: { $ifNull: ['$lines', []] }, as: 'l', in: { p: '$$l.productId', q: '$$l.quantity' } } },
            },
          },
        ],
      },
    },
    {
      $addFields: {
        _csClaims: {
          $reduce: {
            input: '$_csInvoices',
            initialValue: [],
            in: { $concatArrays: ['$$value', { $map: { input: '$$this.lines', as: 'l', in: { c: '$$this.c', p: '$$l.p', q: '$$l.q' } } }] },
          },
        },
        _csSold: {
          $cond: [
            { $gt: [{ $size: '$_csInvoices' }, 0] },
            { $map: { input: { $ifNull: ['$lines', []] }, as: 'l', in: { p: '$$l.productId', q: '$$l.quantity' } } },
            [],
          ],
        },
      },
    },
    { $project: { _csInvoices: 0, _csKey: 0 } },
  ]
}

/**
 * After the lines are unwound: each line's shares `{ c, f }`, the fraction `f` of it that belongs to customer `c`.
 * A line of a cash sale nobody invoiced is whole its document's; one an invoice took a part of is split by quantity,
 * the rest staying the sale's own. Claims beyond what was sold are scaled down to it.
 */
const SHARE_STAGES: any[] = [
  { $addFields: { _claimsHere: { $filter: { input: { $ifNull: ['$_csClaims', []] }, as: 'k', cond: { $eq: ['$$k.p', '$lines.productId'] } } } } },
  {
    $addFields: {
      _shares: {
        $let: {
          vars: {
            claimed: { $sum: '$_claimsHere.q' },
            sold: {
              $sum: {
                $map: {
                  input: { $filter: { input: { $ifNull: ['$_csSold', []] }, as: 's', cond: { $eq: ['$$s.p', '$lines.productId'] } } },
                  as: 's',
                  in: '$$s.q',
                },
              },
            },
          },
          in: {
            $cond: [
              { $gt: ['$$claimed', 0] },
              {
                $let: {
                  vars: { denom: { $max: ['$$claimed', '$$sold'] } },
                  in: {
                    $concatArrays: [
                      { $map: { input: '$_claimsHere', as: 'k', in: { c: '$$k.c', f: { $divide: [{ $ifNull: ['$$k.q', 0] }, '$$denom'] } } } },
                      [{ c: '$effectiveContactId', f: { $subtract: [1, { $divide: ['$$claimed', '$$denom'] }] } }],
                    ],
                  },
                },
              },
              [{ c: '$effectiveContactId', f: 1 }],
            ],
          },
        },
      },
    },
  },
  { $unwind: '$_shares' },
  { $match: { '_shares.f': { $gt: 0 } } },
]

interface Delivery { at: number; s: string }

/**
 * Per article, its deliveries that can name a sale's supplier, oldest first: for each source, every delivery
 * inside [from, to] and the last one before `from`. `to` is the last sale day's end.
 */
async function deliveriesOf(orgId: string, pids: any[], from: Date, to: Date): Promise<Map<string, Delivery[]>> {
  const lines = { $filter: { input: '$lines', as: 'l', cond: { $in: ['$$l.productId', pids] } } }
  const facets = (date: string): any => ({
    $facet: {
      before: [
        { $match: { [date]: { $lt: from } } },
        { $project: { contactId: 1, [date]: 1, lines } },
        { $unwind: '$lines' },
        { $sort: { [date]: -1, _id: -1 } },
        { $group: { _id: '$lines.productId', s: { $first: '$contactId' }, at: { $first: `$${date}` } } },
      ],
      within: [
        { $match: { [date]: { $gte: from, $lte: to } } },
        { $project: { contactId: 1, [date]: 1, lines } },
        { $unwind: '$lines' },
        { $group: { _id: { p: '$lines.productId', s: '$contactId', at: `$${date}` } } },
        { $project: { _id: '$_id.p', s: '$_id.s', at: '$_id.at' } },
      ],
    },
  })
  const [bills, receipts] = await Promise.all([
    // The bills: `billEvidenceFilter` names their type, said again here for the invoice-read check.
    Invoice.aggregate([{ $match: { ...billEvidenceFilter(orgId), type: 'invoice', 'lines.productId': { $in: pids } } }, facets('issueDate')]).allowDiskUse(true).exec(),
    draftClaimBillIds(orgId).then(claims => StockMovement.aggregate([
      { $match: { ...receiptEvidenceFilter(orgId, claims), 'lines.productId': { $in: pids } } },
      facets('date'),
    ]).allowDiskUse(true).exec()),
  ])
  const out = new Map<string, Delivery[]>()
  for (const res of [bills[0], receipts[0]]) {
    for (const r of [...(res?.before ?? []), ...(res?.within ?? [])]) {
      if (!r.at || r.s == null) continue
      const p = String(r._id)
      if (!out.has(p)) out.set(p, [])
      out.get(p)!.push({ at: new Date(r.at).getTime(), s: String(r.s) })
    }
  }
  // Oldest first; two deliveries of one moment: the higher supplier id last, so the pick is stable.
  for (const list of out.values()) list.sort((a, b) => a.at - b.at || (a.s < b.s ? -1 : a.s > b.s ? 1 : 0))
  return out
}

/** The supplier of the last delivery at or before `until`, or undefined. */
function lastBefore(list: Delivery[] | undefined, until: number): string | undefined {
  if (!list?.length) return undefined
  let lo = 0, hi = list.length - 1, hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (list[mid].at <= until) { hit = mid; lo = mid + 1 } else hi = mid - 1
  }
  return hit >= 0 ? list[hit].s : undefined
}

interface NamedProduct { _id: unknown; name?: string; sku?: string; unit?: string; tags?: string[] }
interface NamedContact { _id: unknown; companyName?: string; firstName?: string; lastName?: string; tags?: string[] }

function contactName(c: NamedContact): string {
  return c?.companyName || [c?.firstName, c?.lastName].filter(Boolean).join(' ').trim() || ''
}

export async function runProfitability(ctx: ReportHandlerContext): Promise<ReportResult> {
  const groupBy = parseGroupBy(ctx.params.groupBy)
  const costBasis = parseCostBasis(ctx.params.costBasis)
  const needs = {
    product: groupBy.includes('product') || groupBy.includes('productTag'),
    client: groupBy.includes('client') || groupBy.includes('clientTag'),
    supplier: groupBy.includes('supplier') || groupBy.includes('supplierTag'),
  }
  // FR-34.6: who we buy from is incoming-document data. A run with no caller (`sees` absent) reads everything.
  if (needs.supplier && ctx.sees && !ctx.sees.bills) throw new ReportRefusal(SUPPLIER_FILTER_REFUSAL)

  // FR-34.20: the articles of the Products list's filters and the ones chosen (a supplier filter without bills is
  // refused, `ReportFilterRefusal`). FR-34.21: the customers of the Contacts list's filters and the ones chosen, and
  // what becomes of the sales with no customer (`noClient`), matched on the sale's EFFECTIVE customer: a cash sale
  // invoiced away is the invoice's customer's, so the match runs on the shares, after the cash sale is split.
  const chosenProducts = await resolveReportProductIds(ctx.orgId, productFilterParam(ctx.params), ctx.caller)
  const chosenContacts = await resolveReportContactIds(ctx.orgId, contactFilterParam(ctx.params))
  const shareMatch = contactMatch('_shares.c', chosenContacts)
  const split = needs.client || shareMatch !== null

  const perDocument = split ? cashSaleClaimStages(ctx.orgId) : []
  // A document whose own customer the filter leaves out still counts for what its invoices took (a cash sale with no
  // customer, invoiced to one the filter names); any other is dropped before its lines are unwound.
  const ownMatch = contactMatch('effectiveContactId', chosenContacts)
  if (ownMatch) perDocument.push({ $match: { $or: [ownMatch, { '_csClaims.0': { $exists: true } }] } })

  const pipeline = buildOperationLinesPipeline({
    orgId: ctx.orgId,
    operation: 'sales',
    period: ctx.params.period,
    warehouseId: ctx.params.warehouseId,
    docTypes: ctx.params.docTypes,
    productIds: chosenProducts,
    sees: ctx.sees,
    perDocument,
    costBasis,
  })

  if (split) pipeline.push(...SHARE_STAGES)
  if (shareMatch) pipeline.push({ $match: shareMatch })
  const f = split ? '$_shares.f' : 1
  pipeline.push({
    $group: {
      _id: {
        p: needs.product || needs.supplier ? '$lines.productId' : null,
        c: needs.client ? { $ifNull: ['$_shares.c', null] } : null,
        d: needs.supplier ? { $dateToString: { date: '$effectiveDate', format: '%Y-%m-%d', timezone: SERVER_ZONE } } : null,
      },
      quantity: { $sum: { $multiply: ['$signedQty', f] } },
      revenue: { $sum: { $multiply: ['$signedValue', f] } },
      cost: { $sum: { $multiply: ['$signedCost', f] } },
      // The cost basis's last resort, the article's current average cost in the line's warehouse (the builder's
      // `_needsAvg`): counted, so `meta.costBasis` can say it was used.
      fromAvg: { $sum: { $cond: ['$_needsAvg', 1, 0] } },
      // #1341: with the purchase price as the cost, the lines whose article has none (costed at 0).
      noPurchasePrice: { $sum: { $cond: [{ $ifNull: ['$_noPurchasePrice', false] }, 1, 0] } },
    },
  })

  const groups: any[] = await StockMovement.aggregate(pipeline).allowDiskUse(true).exec()

  // ── The supplier of each (article, day) ──
  const supplierOf = new Map<string, string | null>()
  if (needs.supplier && groups.length) {
    const days = groups.map(g => g._id.d as string).filter(Boolean).sort()
    const pids = [...new Set(groups.map(g => idStr(g._id.p)).filter((p): p is string => !!p))].map(oid)
    const deliveries = await deliveriesOf(ctx.orgId, pids, dayStart(days[0]), dayEnd(days[days.length - 1]))
    const missing = new Set<string>()
    for (const g of groups) {
      const p = idStr(g._id.p)
      if (!p) continue
      const s = lastBefore(deliveries.get(p), dayEnd(g._id.d).getTime())
      supplierOf.set(`${p}|${g._id.d}`, s ?? null)
      if (!s) missing.add(p)
    }
    if (missing.size) {
      const preferred = await ProductSupplier.find(
        { orgId: oid(ctx.orgId), productId: { $in: [...missing].map(oid) }, preferred: true },
        { productId: 1, supplierId: 1 },
      ).lean<{ productId: unknown; supplierId: unknown }[]>().exec()
      const byProduct = new Map(preferred.map((r) => [String(r.productId), String(r.supplierId)]))
      for (const [key, s] of supplierOf) {
        if (s === null) supplierOf.set(key, byProduct.get(key.split('|')[0]) ?? null)
      }
    }
  }

  // ── The base groups ──
  const base = new Map<string, ProfitBaseRow>()
  let fromAvg = 0
  let noPurchasePrice = 0
  for (const g of groups) {
    fromAvg += g.fromAvg || 0
    noPurchasePrice += g.noPurchasePrice || 0
    const p = idStr(g._id.p)
    const row: ProfitBaseRow = { quantity: 0, revenue: 0, cost: 0 }
    if (needs.product) row.productId = p ?? undefined
    if (needs.client) row.clientId = idStr(g._id.c)
    if (needs.supplier) row.supplierId = p ? supplierOf.get(`${p}|${g._id.d}`) ?? null : null
    const key = `${row.productId ?? ''}|${row.clientId ?? ''}|${row.supplierId ?? ''}`
    const into = base.get(key) ?? (base.set(key, row), row)
    into.quantity += g.quantity || 0
    into.revenue += g.revenue || 0
    into.cost += g.cost || 0
  }

  const all = [...base.values()]
  // FR-34.5: the base groups partition the lines, so their sum is the distinct lines' total.
  const sum = (k: 'quantity' | 'revenue' | 'cost') => all.reduce((s, r) => s + r[k], 0)
  const totals = {
    quantity: roundTo(sum('quantity'), QTY_DECIMALS),
    revenue: +sum('revenue').toFixed(2),
    cost: +sum('cost').toFixed(2),
    profit: +(sum('revenue') - sum('cost')).toFixed(2),
  }

  // FR-34.7: the base groups are capped at the workbook's cap, on every surface; the biggest revenue first.
  const cap = XLSX_ROW_CAP
  all.sort((a, b) => Math.abs(b.revenue) - Math.abs(a.revenue)
    || (`${a.productId ?? ''}|${a.clientId ?? ''}|${a.supplierId ?? ''}` < `${b.productId ?? ''}|${b.clientId ?? ''}|${b.supplierId ?? ''}` ? -1 : 1))
  const truncated = all.length > cap
  const kept = truncated ? all.slice(0, cap) : all
  const rows: Record<string, any>[] = kept.map(r => ({
    ...r,
    quantity: roundTo(r.quantity, QTY_DECIMALS),
    revenue: +r.revenue.toFixed(2),
    cost: +r.cost.toFixed(2),
  }))

  // ── The names and tags the tree labels its nodes with ──
  const dict: ProfitDict = { products: {}, contacts: {} }
  const productIds = [...new Set(rows.map(r => r.productId).filter(Boolean))]
  const contactIds = [...new Set(rows.flatMap(r => [r.clientId, r.supplierId]).filter(Boolean))]
  const [products, contacts] = await Promise.all([
    productIds.length
      ? Product.find({ orgId: oid(ctx.orgId), _id: { $in: productIds.map(oid) } }, { name: 1, sku: 1, unit: 1, tags: 1 }).lean<NamedProduct[]>().exec()
      : [],
    contactIds.length
      ? Contact.find({ orgId: oid(ctx.orgId), _id: { $in: contactIds.map(oid) } }, { companyName: 1, firstName: 1, lastName: 1, tags: 1 }).lean<NamedContact[]>().exec()
      : [],
  ])
  for (const p of products) {
    dict.products[String(p._id)] = { name: p.name || '', sku: p.sku || '', unit: p.unit || '', tags: p.tags || [] }
  }
  for (const c of contacts) dict.contacts[String(c._id)] = { name: contactName(c), tags: c.tags || [] }

  const meta = {
    truncated,
    cap,
    rowCount: rows.length,
    groupBy,
    dict,
    // FR-34.3: present only when some line's cost is the article's current average cost in its warehouse (its
    // `StockLevel.avgCost`, an approximation).
    ...(fromAvg ? { costBasis: 'product_avg', costBasisLines: fromAvg } : {}),
    // #1341: the cost chosen, and with the purchase price, how many lines had none.
    cost: costBasis,
    ...(costBasis === 'purchase' && noPurchasePrice ? { noPurchasePriceLines: noPurchasePrice } : {}),
  }
  if (ctx.output !== 'table') return printedTree(rows as ProfitBaseRow[], dict, groupBy, ctx, all, meta)
  return { columns: COLUMNS, rows, totals, meta }
}

/** A request's word, if it is one: trimmed, at most 120 characters. */
function word(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : undefined
}

/**
 * FR-34.8: the file prints the tree, built by the view's own functions (`config/profitability-tree`), every node open
 * and its siblings in the grid's sort (the request's `sortBy`, else profit descending): a Level column (1 at the top),
 * the node's label indented by its level, the figures, and the grand total (the distinct lines', FR-34.5) last. The
 * "none" groups and the headings are in the request's words (`treeLabels`, `labels`), else English. The request's
 * results search (`search`) keeps the nodes the screen keeps.
 */
function printedTree(
  rows: ProfitBaseRow[],
  dict: ProfitDict,
  groupBy: ProfitDimension[],
  ctx: ReportHandlerContext,
  all: ProfitBaseRow[],
  meta: Record<string, any>,
): ReportResult {
  const asked: ReportFileRequest = ctx.file || {}
  const labels: ProfitTreeLabels = {
    noTag: word(asked.treeLabels?.noTag) ?? TREE_LABELS.noTag,
    noClient: word(asked.treeLabels?.noClient) ?? TREE_LABELS.noClient,
    noSupplier: word(asked.treeLabels?.noSupplier) ?? TREE_LABELS.noSupplier,
  }
  const sort = Array.isArray(asked.sortBy) ? asked.sortBy[0] : undefined
  const key = sort && (sort.key === 'label' || PROFIT_FIGURE_COLUMNS.some(c => c.key === sort.key)) ? sort.key : PROFIT_DEFAULT_SORT.key
  const order = sort?.order === 'asc' || sort?.order === 'desc' ? sort.order : PROFIT_DEFAULT_SORT.order
  const sorted = sortProfitTree(buildProfitTree(rows, dict, groupBy, labels), key, order, { locale: ctx.locale })
  // #1341: the results search narrows the file as it narrows the screen (FR-34.13): a match, its subtree and its
  // ancestors. The grand total stays the run's, as on screen: the search narrows what is shown, not what is counted.
  const tree = filterProfitTree(sorted, asked.search).nodes
  const printed = flattenProfitTree(tree).map(n => ({
    level: n.depth + 1,
    label: `${INDENT.repeat(n.depth)}${n.label}`,
    quantity: n.quantity,
    revenue: n.revenue,
    cost: n.cost,
    profit: n.profit,
    margin: n.margin,
  }))
  const columns: ReportColumn[] = [
    // Printed only in a file, under the request's word or `heading`: no catalogue key of its own.
    { key: 'level', labelKey: 'reports.profitability.level', type: 'int', align: 'end', heading: FILE_HEADINGS.level, always: true },
    { key: 'label', labelKey: `reports.profitability.dims.${groupBy[0]}`, heading: groupBy.map(d => DIMENSION_HEADINGS[d]).join(' / ') },
    ...COLUMNS.map(c => ({ ...c, heading: FILE_HEADINGS[c.key] })),
  ]
  // The grand total of every line, the ones past the cap too, as the table run's totals.
  const total = profitTotals(all)
  return {
    columns,
    rows: printed,
    totals: { ...total, margin: total.margin ?? undefined } as Record<string, number>,
    meta: { ...meta, ordered: true, nodeCount: printed.length },
  }
}
