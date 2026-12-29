/**
 * FR-11 (#21) — build one day's digest for one org.
 *
 * ⚠ SERVER-ONLY (touches Mongo). The data shape lives in `daily-digest.types.ts`, which is
 * import-pure; the renderer imports only that.
 *
 * Assembly follows the dashboard's fan-out pattern: every section runs independently and is
 * `.catch()`-degraded into a `{ failed, message }` marker. A digest that loses its duplicate
 * heuristic to a bad query must still deliver yesterday's turnover — the alternative is the
 * accountant getting nothing at all on the morning something breaks.
 *
 * A day's window is the org's day in its zone (`dayStart`/`dayEnd`, as the reports bound a period:
 * `reports/report-zone.ts`, #1452): a moment (`createdAt`, a till's sale, a movement's booking) falls on the day the
 * shop's clock showed, and a calendar date (00:00 UTC of its day) on its own day. Until #1452 the window was the
 * server's (UTC) day, and the sections that read a moment took the 2-3 h skew against Sofia.
 */

import { QTY_DECIMALS, roundTo } from 'config/price-precision'
import { personalDataStatus } from '../personal-data/personal-data.service.js'
import { nodeRole } from 'config'
import {
  Invoice,
  Product,
  StockLevel,
  StockMovement,
  Sequence,
  BackgroundTask,
  BackupRun,
  EmailLog,
  Org,
  OrgHome,
  POSSession,
  PostingJob,
  Outbox,
  ReplOrg,
} from 'db/models'
import { lastSelfAnswer } from '../home/series-lock.service.js'
import { ALARM_AT } from '../node/node-alarms.js'
import { queryAuditLogs } from '../audit-log.service.js'
import { localDayEnd, localDayStart, zoneOrBulgarian } from '../local-day.js'
import {
  readArchiveTriggers, readBackupStatus, readOrgBackupRun, readOrgRestores, roomTold,
} from '../backup/backup-status.service.js'
import { effectiveMethods, bucketFor } from '../reports/sales-history.report.js'
import { moneySign, signedAmount } from '../money-sign.js'
import { CLAIMED_SALE_LINES, CLAIMED_SALE_UNIT_PRICE, EFFECTIVE_DATE, LINE_DOCUMENT_VALUE, VOIDS_A_BILL } from '../reports/warehouse-operations.report.js'
import { INVOICING_SEQUENCE_KEYS, closedSeriesOf, resolveDefPrefix } from '../sequence-registry.js'
import { NOT_INVOICE_FOR_CASH_SALE, NOT_PAYMENT_RECEIPT, NOT_UNPROVED_STORNO, printsHere } from '../sale-counting.js'
import { UNPROVED_STORNO_STATES } from '../cash-register/counting.js'
import { printedByHand, saleInDoubt } from '../cash-register/in-doubt.js'
import { isPendingNumber } from '../cash-register/pending-number.js'
import { atWork, withoutReceipt } from '../cash-register/print-later.js'
import {
  DIGEST_CAPS,
  DIGEST_OPT_IN_SECTIONS,
  DIGEST_SECTION_KEYS,
  isSectionError,
  type DailyDigestData,
  type DigestCorrections,
  type DigestDocuments,
  type DigestDuplicates,
  type DigestEdited,
  type DigestKpis,
  type DigestMaterialBlock,
  type DigestMaterials,
  type DigestOps,
  type DigestReceipts,
  type DigestSectionKey,
  type DigestSequenceLine,
  type DigestServer,
  type DigestServerAlarm,
  type DigestStock,
  type DigestUndocumented,
  type Section,
} from './daily-digest.types.js'

function oid(v: unknown) {
  return new Invoice.base.Types.ObjectId(String(v))
}
/** The first and the last instant of the org's day `d` (`YYYY-MM-DD`) in its zone. */
function dayStart(d: string, zone: string) { return localDayStart(d, zone) }
function dayEnd(d: string, zone: string) { return localDayEnd(d, zone) }
const round2 = (n: number) => +(n || 0).toFixed(2)
/** A quantity, to the decimals one keeps (`QTY_DECIMALS`). */
const roundQty = (n: number) => roundTo(n || 0, QTY_DECIMALS)

/** Statuses that mean "this document exists as a document". Drafts are not yet documents. */
const ISSUED_STATUSES = { $nin: ['draft', 'cancelled'] }
/** Movements that actually moved stock. Same set the reports use. */
const LIVE_MOVEMENT_STATUSES = ['confirmed', 'completed']

const SALES_TYPES = ['invoice', 'credit_note', 'debit_note']

/** Run a section, degrading a thrown error into an inline marker instead of losing the mail. */
async function section<T>(name: string, fn: () => Promise<T>): Promise<Section<T>> {
  try {
    return await fn()
  } catch (e: any) {
    return { failed: true, message: `${name}: ${e?.message || 'failed'}` }
  }
}

// The calendar arithmetic lives in `digest-time.ts` — import-pure, so its DST/midnight table
// tests boot nothing. Re-exported here because the controller and runner import it from the
// service, and one import path is enough.
export { orgLocalParts, previousLocalDate, digestHourReached } from './digest-time.js'

// ── FR-11.7 — KPIs ──────────────────────────────────────────────────────────

async function buildKpis(orgId: string, date: string, zone: string): Promise<DigestKpis> {
  const from = dayStart(date, zone)
  const to = dayEnd(date, zone)
  const org = oid(orgId)

  const docs: any[] = await Invoice.find(
    // An invoice issued for a cash sale is the same money as that cash sale (#171), and a payment's
    // receipt the same money as its invoice (FR-23).
    { orgId: org, issueDate: { $gte: from, $lte: to }, status: ISSUED_STATUSES, ...NOT_INVOICE_FOR_CASH_SALE, ...NOT_PAYMENT_RECEIPT, ...NOT_UNPROVED_STORNO },
    { type: 1, direction: 1, status: 1, total: 1, currency: 1, paymentMethod: 1, payments: 1, amountPaid: 1 },
  ).lean().exec()

  const kpis: DigestKpis = {
    currency: '', salesCount: 0, salesTotal: 0, cashCount: 0, cashTotal: 0,
    purchaseCount: 0, purchaseTotal: 0, paymentsCount: 0, paymentsTotal: 0,
    byMethod: [], mixedCurrency: false,
  }

  const currencies = new Set<string>()
  const methodTotals = new Map<string, { amount: number; count: number }>()
  const prints = await printsHere(orgId)

  for (const d of docs) {
    if (d.currency) currencies.add(d.currency)
    const total = d.total || 0

    // FR-21.9: a cash-register document counts when paid; a storno takes its sale back, and a
    // voided one (a storno whose receipt failed, a Files rollback) took no money at all.
    const isRegister = d.type === 'cash_sale' || d.type === 'cash_storno'
    if (isRegister && d.status === 'voided') continue
    // FR-23 R2: a credit note's money goes the other way, now that it can have some.
    const sign = moneySign(d.type)

    if (d.direction === 'outgoing' && SALES_TYPES.includes(d.type)) {
      kpis.salesCount++
      // Negative for a credit note, as in the methods below and in sales history: they have to foot.
      kpis.salesTotal += sign * total
    } else if (isRegister) {
      if (sign > 0) kpis.cashCount++
      kpis.cashTotal += sign * total
    } else if (d.direction === 'incoming') {
      kpis.purchaseCount++
      kpis.purchaseTotal += total
    }

    // Register split: reuse FR-08's precedence rather than inventing a second one — money is
    // attributed PER METHOD, so a split-tender document feeds two buckets.
    if (d.direction === 'outgoing') {
      for (const m of effectiveMethods(d, prints)) {
        if (!m.amount) continue
        const bucket = bucketFor(m.method)
        const cur = methodTotals.get(bucket) || { amount: 0, count: 0 }
        cur.amount += sign * m.amount
        cur.count += 1
        methodTotals.set(bucket, cur)
      }
    }
  }

  // Payments recorded ON the day, wherever their document was issued. Not an invoice for a cash sale's: it is
  // born paid with rows marked `origin: 'cash_register'`, the cash sale's own takings, so those rows would put
  // the same money here twice (#171, R0 and §11). A receipt's own tender is the row on its invoice again
  // (FR-23). A refund's row on a credit note and a till storno's are money going back: they count against the
  // day's, so a sale and its storno read nothing. What was voided took and gave nothing.
  const paid: any[] = await Invoice.aggregate([
    { $match: { orgId: org, 'payments.date': { $gte: from, $lte: to }, status: { $ne: 'voided' }, ...NOT_PAYMENT_RECEIPT, ...NOT_UNPROVED_STORNO } },
    { $unwind: '$payments' },
    { $match: { 'payments.date': { $gte: from, $lte: to }, 'payments.origin': { $ne: 'cash_register' } } },
    { $group: { _id: null, count: { $sum: 1 }, total: { $sum: signedAmount('$payments.amount') } } },
  ]).exec()

  kpis.paymentsCount = paid[0]?.count || 0
  kpis.paymentsTotal = round2(paid[0]?.total || 0)
  kpis.salesTotal = round2(kpis.salesTotal)
  kpis.cashTotal = round2(kpis.cashTotal)
  kpis.purchaseTotal = round2(kpis.purchaseTotal)
  kpis.mixedCurrency = currencies.size > 1
  kpis.currency = currencies.size === 1 ? [...currencies][0] : ''
  kpis.byMethod = [...methodTotals.entries()]
    .map(([method, v]) => ({ method, amount: round2(v.amount), count: v.count }))
    .sort((a, b) => b.amount - a.amount)

  return kpis
}

// ── FR-11.7b — sequence continuity ──────────────────────────────────────────

/**
 * Parse the numeric suffix of an issued number, across every display prefix a counter has
 * ever rendered. Mirrors `currentMaxSuffix`'s approach: take the trailing digit run, because
 * prefixes, years and separators all vary and only the tail is the counter.
 */
function suffixOf(number: string): number | null {
  const m = /(\d+)\s*$/.exec(number || '')
  return m ? Number(m[1]) : null
}

async function buildSequenceLine(
  orgId: string,
  counterKey: string,
  numbers: string[],
  date: string,
  opts: { closed?: boolean } = {},
): Promise<DigestSequenceLine> {
  const def = INVOICING_SEQUENCE_KEYS.find(k => k.prefix === counterKey)!
  // Never hardcode a prefix — the org may have overridden the display (year-0 sentinel).
  const prefix = await resolveDefPrefix(orgId, def)

  // The counter of the reported day's year (`YYYY-MM-DD`), never the clock's: on 1 January the digest of 31 December
  // reads the old year's series (#1402).
  const year = Number(date.slice(0, 4))
  const counter: any = await Sequence.findOne({ orgId, prefix: counterKey, year }).lean().exec()

  const line: DigestSequenceLine = {
    key: counterKey,
    prefix,
    count: numbers.length,
    missing: [],
    lastNumber: counter?.lastNumber,
  }
  if (!numbers.length) return line

  const parsed = numbers
    .map(n => ({ n, s: suffixOf(n) }))
    .filter((x): x is { n: string; s: number } => x.s !== null)
  if (!parsed.length) return line

  parsed.sort((a, b) => a.s - b.s)
  line.min = parsed[0].n
  line.max = parsed[parsed.length - 1].n

  // Absent numbers INSIDE the day's range — the „липсваща разписка" class: a suffix was
  // allocated but its document is gone (deleted, or never persisted). Voided documents still
  // exist and still carry their number, so they are not gaps by construction.
  const present = new Set(parsed.map(p => p.s))
  const lo = parsed[0].s
  const hi = parsed[parsed.length - 1].s
  // A range this wide is a legacy-numbering artefact, not a day's worth of gaps.
  if (hi - lo <= 5000) {
    for (let s = lo; s <= hi; s++) {
      if (!present.has(s)) line.missing.push(String(s))
      if (line.missing.length >= 50) break
    }
  }

  // A closed series' counter stopped where it stopped: its last number says nothing about a day.
  if (!opts.closed && counter && typeof counter.lastNumber === 'number' && counter.lastNumber !== hi) {
    line.lastNumberMismatch = { dayMax: hi, counter: counter.lastNumber }
  }

  return line
}

// ── FR-11.7a — the document register ────────────────────────────────────────

async function buildDocuments(orgId: string, date: string, zone: string): Promise<DigestDocuments> {
  const from = dayStart(date, zone)
  const to = dayEnd(date, zone)
  const org = oid(orgId)

  const rows: any[] = await Invoice.aggregate([
    { $match: { orgId: org, issueDate: { $gte: from, $lte: to }, status: ISSUED_STATUSES } },
    { $sort: { invoiceNumber: 1 } },
    {
      $lookup: {
        from: 'contacts', localField: 'contactId', foreignField: '_id', as: 'contact',
        pipeline: [{ $project: { companyName: 1, firstName: 1, lastName: 1 } }],
      },
    },
    { $unwind: { path: '$contact', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        id: { $toString: '$_id' },
        number: '$invoiceNumber',
        type: 1, direction: 1, status: 1, currency: 1, paymentMethod: 1,
        // The register lists a storno nothing has proved, for its number, and counts nothing of it.
        unproved: { $and: [{ $eq: ['$type', 'cash_storno'] }, { $in: ['$register.fiscal.state', UNPROVED_STORNO_STATES] }] },
        total: { $round: [{ $ifNull: ['$total', 0] }, 2] },
        contactName: {
          $ifNull: ['$contact.companyName', {
            $trim: { input: { $concat: [{ $ifNull: ['$contact.firstName', ''] }, ' ', { $ifNull: ['$contact.lastName', ''] }] } },
          }],
        },
      },
    },
  ]).exec()

  const sales = rows.filter(r => r.direction === 'outgoing' && SALES_TYPES.includes(r.type))
  // The cash register's sales and stornos (FR-21.9) — one family, one number series.
  const cash = rows.filter(r => r.type === 'cash_sale' || r.type === 'cash_storno')
  // FR-23: a payment's receipt is no sale of the day, nor a refund's storno a return, but each holds a
  // number of that series.
  const receipts = rows.filter(r => r.type === 'payment_receipt' || r.type === 'payment_storno')
  const purchases = rows.filter(r => r.direction === 'incoming')

  const pack = (list: any[], key: string, cap: number) => ({
    key,
    rows: list.slice(0, cap).map(r => ({
      id: r.id, number: r.number, type: r.type, contactName: r.contactName || '',
      total: r.total, currency: r.currency || '', status: r.status,
      paymentMethod: r.paymentMethod,
    })),
    more: Math.max(0, list.length - cap),
    total: round2(list.reduce((s, r) => s + (r.total || 0), 0)),
    count: list.length,
  })

  const salesFamily = {
    ...pack(sales, 'sales', DIGEST_CAPS.documents),
    // A credit note's money goes the other way (#447), as in the KPIs' `salesTotal` above: they have to foot.
    total: round2(sales.reduce((s, r) => s + moneySign(r.type) * (r.total || 0), 0)),
  }
  const cashFamily = {
    ...pack(cash, 'cash', DIGEST_CAPS.documents),
    // A storno counts against its sale and a voided document counts nothing (FR-21.9); every
    // document is still listed, with its number.
    total: round2(cash.reduce((s, r) => s + (r.status === 'voided' || r.unproved ? 0 : (r.type === 'cash_storno' ? -1 : 1) * (r.total || 0)), 0)),
  }

  // FR-21.17: a copied till receipt keeps its TXN number; that closed series gets its own line.
  const closed = new Map<string, string[]>()
  for (const r of cash) {
    const def = closedSeriesOf(r.number)
    if (def) closed.set(def.prefix, [...(closed.get(def.prefix) || []), r.number])
  }
  const [salesSeq, cashSeq, ...closedSeqs] = await Promise.all([
    buildSequenceLine(orgId, 'SALES_DOC', sales.map(r => r.number), date),
    buildSequenceLine(orgId, 'CASH_SALE', [...cash, ...receipts].filter(r => !closedSeriesOf(r.number)).map(r => r.number), date),
    ...[...closed].map(([key, numbers]) => buildSequenceLine(orgId, key, numbers, date, { closed: true })),
  ])

  return {
    sales: { ...salesFamily, sequence: salesSeq },
    cash: { ...cashFamily, sequence: cashSeq, ...(closedSeqs.length ? { closedSequences: closedSeqs } : {}) },
    purchases: { count: purchases.length, total: round2(purchases.reduce((s, r) => s + (r.total || 0), 0)) },
  }
}

// ── FR-11.7c — materials ────────────────────────────────────────────────────

/**
 * One aggregation for all three families rather than calling the FR-07 report handler three
 * times: the report windows on the invoice's `issueDate` via a `$lookup` and excludes
 * transfers by design, so reuse would have meant fighting it twice and re-implementing the
 * third block anyway. The effective-date rule is kept (invoice-linked movements window on
 * the invoice's issueDate), because that is what makes the numbers reconcile with FR-07.
 */
async function buildMaterials(orgId: string, date: string, zone: string): Promise<DigestMaterials> {
  const from = dayStart(date, zone)
  const to = dayEnd(date, zone)
  const org = oid(orgId)

  const rows: any[] = await StockMovement.aggregate([
    {
      $match: {
        orgId: org,
        status: { $in: LIVE_MOVEMENT_STATUSES },
        type: { $in: ['dispatch', 'receipt', 'transfer', 'return'] },
        // A record-only movement repeats goods another movement moved (FR-21.4).
        recordOnly: { $ne: true },
        // Cheap pre-filter; the real window is applied after the invoice lookup below.
        date: { $gte: new Date(from.getTime() - 45 * 864e5), $lte: new Date(to.getTime() + 45 * 864e5) },
      },
    },
    {
      $lookup: {
        from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'invoice',
        pipeline: [{ $project: { issueDate: 1, direction: 1, 'stockSource.detectedBy': 1, claimedLines: CLAIMED_SALE_LINES } }],
      },
    },
    { $unwind: { path: '$invoice', preserveNullAndEmptyArrays: true } },
    // FR-07's rule: `createInvoiceStockMovement` stamps booking time, so the invoice's
    // issueDate is the business date whenever there is one — but a receipt a bill was made
    // from keeps its own date (FR-22.31): it was loaded on that day, and counted then.
    { $addFields: { effectiveDate: EFFECTIVE_DATE } },
    { $match: { effectiveDate: { $gte: from, $lte: to } } },
    { $unwind: '$lines' },
    // FR-22.61, as FR-07 reads it: a stock note an issued invoice claims is sold at that invoice's prices.
    { $addFields: { _soldAt: CLAIMED_SALE_UNIT_PRICE } },
    {
      $addFields: {
        family: {
          $switch: {
            branches: [
              { case: { $eq: ['$type', 'transfer'] }, then: 'transferred' },
              // #1827: a voided bill's goods going back out come off what was loaded.
              { case: VOIDS_A_BILL, then: 'loaded' },
              { case: { $eq: ['$type', 'dispatch'] }, then: 'sold' },
              { case: { $eq: ['$type', 'receipt'] }, then: 'loaded' },
              // A return belongs to the family it reverses, as in FR-07: goods a customer brings back come off what was
              // sold, at its price, and goods sent back to a supplier off what was loaded. ⚠ Not by the side alone: a
              // customer's return carries `toWarehouseId`, and filed as loaded it took its sale value off the deliveries.
              { case: { $ifNull: ['$fromWarehouseId', false] }, then: 'loaded' },
            ],
            default: 'sold',
          },
        },
        // Returns negate their family.
        sign: { $cond: [{ $or: [{ $eq: ['$type', 'return'] }, VOIDS_A_BILL] }, -1, 1] },
      },
    },
    {
      $group: {
        _id: { family: '$family', productId: '$lines.productId' },
        quantity: { $sum: { $multiply: ['$lines.quantity', '$sign'] } },
        // On invoice-born dispatches `lines[].unitCost` IS the sale price — which is exactly
        // the value basis this section wants, unlike FR-07's cost columns. A stock note an invoice
        // claims carries what the goods cost, and takes the invoice's price (`LINE_DOCUMENT_VALUE`).
        value: { $sum: { $multiply: [LINE_DOCUMENT_VALUE, '$sign'] } },
      },
    },
    {
      $lookup: {
        from: 'products', localField: '_id.productId', foreignField: '_id', as: 'product',
        pipeline: [{ $project: { name: 1, sku: 1, unit: 1 } }],
      },
    },
    { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        family: '$_id.family',
        productId: { $toString: '$_id.productId' },
        sku: { $ifNull: ['$product.sku', ''] },
        name: { $ifNull: ['$product.name', ''] },
        unit: { $ifNull: ['$product.unit', ''] },
        quantity: { $round: ['$quantity', QTY_DECIMALS] },
        value: { $round: ['$value', 2] },
      },
    },
  ]).exec()

  const block = (family: string): DigestMaterialBlock => {
    const list = rows
      .filter(r => r.family === family && (r.quantity !== 0 || r.value !== 0))
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    return {
      rows: list.slice(0, DIGEST_CAPS.materials).map(r => ({
        productId: r.productId, sku: r.sku, name: r.name, unit: r.unit,
        quantity: r.quantity, value: r.value,
      })),
      more: Math.max(0, list.length - DIGEST_CAPS.materials),
      totalValue: round2(list.reduce((s, r) => s + (r.value || 0), 0)),
      rowCount: list.length,
    }
  }

  return { sold: block('sold'), transferred: block('transferred'), loaded: block('loaded') }
}

// ── FR-11.8 — stock at or below zero ────────────────────────────────────────

async function buildStock(orgId: string): Promise<DigestStock> {
  // `$match` FIRST, join names after — the ~25 ms class, not the 1.6 s materialisation.
  // StockLevel.quantity genuinely can go negative (no floor in warehouse.service).
  // #1559: a deleted product is only deactivated and keeps its levels. They are left out before the cap and the count,
  // so none of them takes a row from a product that is still sold.
  const deleted = await Product.find({ orgId: oid(orgId), isActive: false }, { _id: 1 }).lean<{ _id: unknown }[]>().exec()
  const atOrBelowZero = { orgId: oid(orgId), quantity: { $lte: 0 }, productId: { $nin: deleted.map(p => p._id) } }
  const rows: any[] = await StockLevel.aggregate([
    { $match: atOrBelowZero },
    { $sort: { quantity: 1 } },
    { $limit: DIGEST_CAPS.stock + 1 },
    {
      $lookup: {
        from: 'products', localField: 'productId', foreignField: '_id', as: 'product',
        pipeline: [{ $project: { name: 1, sku: 1 } }],
      },
    },
    { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'warehouses', localField: 'warehouseId', foreignField: '_id', as: 'warehouse',
        pipeline: [{ $project: { name: 1 } }],
      },
    },
    { $unwind: { path: '$warehouse', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        productId: { $toString: '$productId' },
        sku: { $ifNull: ['$product.sku', ''] },
        name: { $ifNull: ['$product.name', ''] },
        warehouseName: { $ifNull: ['$warehouse.name', ''] },
        quantity: { $round: ['$quantity', QTY_DECIMALS] },
      },
    },
  ]).exec()

  const total = await StockLevel.countDocuments(atOrBelowZero).exec()
  return {
    rows: rows.slice(0, DIGEST_CAPS.stock),
    more: Math.max(0, total - DIGEST_CAPS.stock),
    count: total,
  }
}

// ── FR-11.9 — corrections and write-offs ────────────────────────────────────

async function buildCorrections(orgId: string, date: string, zone: string): Promise<DigestCorrections> {
  const movements: any[] = await StockMovement.find(
    {
      orgId: oid(orgId),
      type: 'adjustment',
      status: { $in: LIVE_MOVEMENT_STATUSES },
      date: { $gte: dayStart(date, zone), $lte: dayEnd(date, zone) },
    },
    { movementNumber: 1, notes: 1, lines: 1, fromWarehouseId: 1 },
  ).sort({ movementNumber: 1 }).lean().exec()

  const rows = movements.map((m: any) => {
    const notes = String(m.notes || '')
    // The import markers are the only durable record of what a correction WAS.
    const kind: 'correction' | 'writeOff' | 'manual' =
      notes.includes('corr:') ? 'correction' : notes.includes('sklisk:') ? 'writeOff' : 'manual'

    // Sign rule (product-ledger.service): out-side ⇒ negative; otherwise the stored quantity
    // is already signed (inventory-count adjustments write signed values).
    const out = !!m.fromWarehouseId
    let quantity = 0
    let value = 0
    for (const l of m.lines || []) {
      const q = out ? -Math.abs(l.quantity || 0) : (l.quantity || 0)
      quantity += q
      value += out ? -Math.abs(l.totalCost || 0) : (l.totalCost || 0)
    }

    return {
      id: String(m._id),
      movementNumber: m.movementNumber,
      kind,
      lineCount: (m.lines || []).length,
      quantity: roundQty(quantity),
      value: round2(value),
    }
  })

  return {
    rows: rows.slice(0, DIGEST_CAPS.corrections),
    more: Math.max(0, rows.length - DIGEST_CAPS.corrections),
    count: rows.length,
  }
}

// ── #1553 — sales with no receipt ────────────────────────────────────────────

/**
 * The day's sales whose receipt did not print, and apart from them those nothing can prove. A sale that was to print
 * nothing (`none`: a shop without a printer, an imported day) is neither, nor one reversed whole. #1583: those printed by
 * hand on the device stand apart from both.
 */
async function buildReceipts(orgId: string, date: string, zone: string): Promise<DigestReceipts> {
  const docs: any[] = await Invoice.find(
    {
      orgId: oid(orgId), type: 'cash_sale', status: 'paid', 'register.legacy': { $exists: false }, 'register.stornoState': { $ne: 'full' },
      // #1583: and a printed one a person settled, of which `printedByHand` picks those printed by hand.
      $or: [{ 'register.fiscal.state': { $in: ['pending', 'failed', 'unknown'] } }, { 'register.fiscal.state': 'printed', 'register.settled.printed': true }],
      issueDate: { $gte: dayStart(date, zone), $lte: dayEnd(date, zone) },
    },
    { type: 1, status: 1, invoiceNumber: 1, total: 1, tags: 1, reference: 1, register: 1, leaseUntil: 1, createdAt: 1, completedAt: 1 },
  ).sort({ issueDate: 1, _id: 1 }).lean().exec()
  const row = (d: any) => ({ id: String(d._id), number: isPendingNumber(d.invoiceNumber) ? '' : d.invoiceNumber, total: round2(d.total) })
  const none = docs.filter(d => d.register.fiscal.state === 'failed' || (withoutReceipt(d) && !atWork(d)))
  const inDoubt = docs.filter(d => !none.includes(d) && saleInDoubt(d))
  const byHand = docs.filter(printedByHand)
  const cap = DIGEST_CAPS.receipts
  return {
    rows: none.slice(0, cap).map(row), more: Math.max(0, none.length - cap),
    inDoubt: inDoubt.slice(0, cap).map(row), inDoubtMore: Math.max(0, inDoubt.length - cap),
    byHand: byHand.slice(0, cap).map(row), byHandMore: Math.max(0, byHand.length - cap),
    count: none.length + inDoubt.length + byHand.length,
  }
}

// ── FR-11.10 — sales with no stock document ─────────────────────────────────

async function buildUndocumented(orgId: string, date: string, zone: string): Promise<DigestUndocumented> {
  const rows: any[] = await Invoice.aggregate([
    {
      $match: {
        orgId: oid(orgId),
        direction: 'outgoing',
        type: { $in: ['invoice', 'cash_sale'] },
        status: ISSUED_STATUSES,
        issueDate: { $gte: dayStart(date, zone), $lte: dayEnd(date, zone) },
        // An invoice for a cash sale moves nothing on purpose: its cash sale did (#171).
        ...NOT_INVOICE_FOR_CASH_SALE,
        // A document whose lines move nothing is legitimately movement-free.
        'lines.productId': { $exists: true, $ne: null },
        'lines.warehouseId': { $exists: true, $ne: null },
      },
    },
    {
      // Needs the new {orgId, invoiceId} index — see stock-movement.model.ts.
      $lookup: {
        from: 'stockmovements', localField: '_id', foreignField: 'invoiceId', as: 'movements',
        pipeline: [{ $project: { _id: 1 } }],
      },
    },
    { $match: { movements: { $size: 0 } } },
    { $sort: { invoiceNumber: 1 } },
    {
      $project: {
        _id: 0,
        id: { $toString: '$_id' },
        number: '$invoiceNumber',
        type: 1,
        total: { $round: [{ $ifNull: ['$total', 0] }, 2] },
        // `skipStockMovement` is a transient request flag — the durable proxy for "imported
        // on purpose without a movement" is the tag the importer writes.
        imported: { $in: ['cash-register-import', { $ifNull: ['$tags', []] }] },
      },
    },
  ]).exec()

  return {
    rows: rows.slice(0, DIGEST_CAPS.undocumented),
    more: Math.max(0, rows.length - DIGEST_CAPS.undocumented),
    count: rows.length,
    importedCount: rows.filter(r => r.imported).length,
  }
}

// ── FR-11.11 — duplicate suspects ───────────────────────────────────────────

async function buildDuplicates(orgId: string, date: string, zone: string): Promise<DigestDuplicates> {
  const rows: any[] = await Invoice.aggregate([
    {
      $match: {
        orgId: oid(orgId),
        direction: 'outgoing',
        type: { $in: ['invoice', 'cash_sale'] },
        status: ISSUED_STATUSES,
        issueDate: { $gte: dayStart(date, zone), $lte: dayEnd(date, zone) },
        // An invoice for a cash sale repeats that sale's lines by design — it is no duplicate (#171).
        ...NOT_INVOICE_FOR_CASH_SALE,
      },
    },
    { $unwind: '$lines' },
    { $match: { 'lines.productId': { $ne: null } } },
    {
      $group: {
        _id: { productId: '$lines.productId', quantity: '$lines.quantity' },
        occurrences: { $sum: 1 },
        documents: { $addToSet: '$invoiceNumber' },
      },
    },
    { $match: { occurrences: { $gt: 1 } } },
    { $sort: { occurrences: -1 } },
    { $limit: DIGEST_CAPS.duplicates + 1 },
    {
      $lookup: {
        from: 'products', localField: '_id.productId', foreignField: '_id', as: 'product',
        pipeline: [{ $project: { name: 1 } }],
      },
    },
    { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        productId: { $toString: '$_id.productId' },
        quantity: '$_id.quantity',
        name: { $ifNull: ['$product.name', ''] },
        occurrences: 1,
        documents: 1,
      },
    },
  ]).exec()

  return {
    rows: rows.slice(0, DIGEST_CAPS.duplicates),
    more: Math.max(0, rows.length - DIGEST_CAPS.duplicates),
    count: rows.length,
  }
}

// ── FR-11.12 — edited after issue ───────────────────────────────────────────

async function buildEdited(orgId: string, date: string, zone: string): Promise<DigestEdited> {
  // Explicit size: the default is 25 and would silently truncate a busy day.
  const { auditLogs, total } = await queryAuditLogs(orgId, {
    modules: ['invoicing'],
    actions: ['update', 'void', 'delete'],
    dateFrom: dayStart(date, zone).toISOString(),
    dateTo: dayEnd(date, zone).toISOString(),
    size: 200,
  } as any)

  const rows = auditLogs.map((l: any) => ({
    entityName: l.entityName || l.entityId,
    action: l.action,
    changeCount: (l.changes || []).length,
    userName: l.userName || '',
    at: l.timestamp || '',
  }))

  return {
    rows: rows.slice(0, DIGEST_CAPS.edited),
    more: Math.max(0, total - Math.min(rows.length, DIGEST_CAPS.edited)),
    count: total,
  }
}

// ── FR-11.13 — imports and emails ───────────────────────────────────────────

async function buildOps(orgId: string, date: string, zone: string): Promise<DigestOps> {
  const from = dayStart(date, zone)
  const to = dayEnd(date, zone)

  const [tasks, failedEmails, failedEmailCount] = await Promise.all([
    BackgroundTask.find(
      {
        orgId: oid(orgId),
        type: { $in: ['doc-import-analyze', 'doc-import-commit', 'opening-stock', 'bill-ocr-draft'] },
        createdAt: { $gte: from, $lte: to },
      },
      { type: 1, status: 1, result: 1 },
    ).lean().exec(),
    EmailLog.find(
      { orgId: oid(orgId), status: 'failed', createdAt: { $gte: from, $lte: to } },
      { to: 1, subject: 1, error: 1 },
    ).sort({ createdAt: -1 }).limit(DIGEST_CAPS.emails).lean().exec(),
    EmailLog.countDocuments({ orgId: oid(orgId), status: 'failed', createdAt: { $gte: from, $lte: to } }).exec(),
  ])

  const byType = new Map<string, { type: string; completed: number; failed: number; created: number; failedRows: number }>()
  for (const t of tasks as any[]) {
    const row = byType.get(t.type) || { type: t.type, completed: 0, failed: 0, created: 0, failedRows: 0 }
    if (t.status === 'completed') row.completed++
    if (t.status === 'failed') row.failed++
    row.created += Number(t.result?.created || 0)
    row.failedRows += Number(t.result?.failed || 0)
    byType.set(t.type, row)
  }

  return {
    tasks: [...byType.values()],
    failedEmails: (failedEmails as any[]).map(e => ({
      to: e.to, subject: e.subject || '', error: String(e.error || '').slice(0, 200),
    })),
    failedEmailCount,
    personalDataLocked: personalDataStatus().unopenable.includes(String(orgId)),
    ...(await failedPostingsOf(orgId)),
  }
}

/**
 * FR-29.17: the org's postings that failed for good, named by their document's number. Not of one day: a failed one
 * stays in every digest until an accountant posts it.
 */
async function failedPostingsOf(orgId: string): Promise<{ failedPostings: { event: string; document: string }[]; failedPostingCount: number }> {
  const filter = { orgId: oid(orgId), state: 'failed' as const }
  const [rows, count] = await Promise.all([
    PostingJob.find(filter, { event: 1, invoiceId: 1, movementId: 1, sessionId: 1 }).sort({ createdAt: -1 }).limit(DIGEST_CAPS.emails).lean().exec(),
    PostingJob.countDocuments(filter).exec(),
  ])
  if (!count) return { failedPostings: [], failedPostingCount: 0 }
  const ids = (k: 'invoiceId' | 'movementId' | 'sessionId') => rows.map(r => r[k]).filter(Boolean)
  const [invoices, movements, sessions] = await Promise.all([
    Invoice.find({ orgId: oid(orgId), _id: { $in: ids('invoiceId') } }, { invoiceNumber: 1 }).lean().exec(),
    StockMovement.find({ orgId: oid(orgId), _id: { $in: ids('movementId') } }, { movementNumber: 1 }).lean().exec(),
    POSSession.find({ orgId: oid(orgId), _id: { $in: ids('sessionId') } }, { sessionNumber: 1 }).lean().exec(),
  ])
  const name = new Map<string, string>([
    ...invoices.map(i => [String(i._id), String(i.invoiceNumber ?? '')] as [string, string]),
    ...movements.map(m => [String(m._id), String(m.movementNumber ?? '')] as [string, string]),
    ...sessions.map(s => [String(s._id), String(s.sessionNumber ?? '')] as [string, string]),
  ])
  return {
    failedPostingCount: count,
    failedPostings: rows.map(r => ({ event: r.event, document: name.get(String(r.invoiceId ?? r.movementId ?? r.sessionId ?? '')) ?? '' })),
  }
}

// ── FR-20.100 an org written on its own server ──────────────────────────────

export interface ServerSectionInput {
  now?: Date
  /** How long this API process has run: a server just started has not been heard from yet. */
  uptimeSecs?: number
  /** What lgrai.app last said of this server (`/self`); by default as the link-alarm tick kept it. */
  self?: { at: Date; body: any } | null
}

/**
 * FR-20.100 (plan step P3-8b): the org on its own server, for the morning: lgrai.app's copy, the last
 * backup there, what waits for the internet. The thresholds are FR-20.101's (`ALARM_AT`), the ones
 * lgrai.app's Servers page raises; the server's machine (disk, oplog, clock) is its status page's.
 */
export async function buildServerSection(orgId: string, input: ServerSectionInput = {}): Promise<DigestServer> {
  const now = input.now ?? new Date()
  const uptimeSecs = input.uptimeSecs ?? process.uptime()
  const self = input.self === undefined ? lastSelfAnswer() : input.self
  const org = oid(orgId)
  const open = { orgId: org, state: { $in: ['queued', 'sending'] } }
  const [repl, home, backup, queued, oldest]: [any, any, any, number, any] = await Promise.all([
    ReplOrg.findOne({ orgId: org }, { seq: 1 }).lean().exec(),
    OrgHome.findOne({ orgId: org }, { since: 1 }).lean().exec(),
    BackupRun.findOne({ orgId: org, status: 'completed', completedAt: { $exists: true } }, { completedAt: 1 })
      .sort({ completedAt: -1 }).lean().exec(),
    Outbox.countDocuments(open).exec(),
    Outbox.findOne(open, { createdAt: 1 }).sort({ createdAt: 1 }).lean().exec(),
  ])
  const ms = (v: unknown) => {
    const t = v ? new Date(v as any).getTime() : Number.NaN
    return Number.isFinite(t) ? Math.max(0, now.getTime() - t) : undefined
  }
  const hours = (age: number | undefined) => (age === undefined ? undefined : Math.floor(age / 3_600_000))
  const lagMs = ALARM_AT.lagSecs * 1000
  const alarms: DigestServerAlarm[] = []

  // Not heard for an hour; or never, by a server that has run that long.
  const heard = self ? ms(self.at) : undefined
  if (self ? (heard ?? 0) > lagMs : uptimeSecs > ALARM_AT.lagSecs) alarms.push('unheard')
  let mirror: DigestServer['mirror']
  const m = self && !alarms.includes('unheard') ? (self.body?.mirrors ?? []).find((x: any) => x?.orgId === orgId) : undefined
  if (m) {
    const behind = Math.max(0, Number(repl?.seq ?? 0) - Number(m.watermark ?? 0))
    const sincePage = ms(m.lastPageAt)
    mirror = { behind, ...(sincePage !== undefined ? { lastPageHours: hours(sincePage) } : {}) }
    if (behind > 0 && (sincePage ?? Number.POSITIVE_INFINITY) > lagMs) alarms.push('mirror_lag')
  }

  const backupAge = ms(backup?.completedAt)
  if (backupAge === undefined) {
    // None at all, once the org has been written here that long (lgrai.app's rule, P3-8a).
    if ((ms(home?.since) ?? 0) > ALARM_AT.backupSecs * 1000) alarms.push('backup_none')
  } else if (backupAge > ALARM_AT.backupSecs * 1000) {
    alarms.push('backup_stale')
  }

  // #1790: said while there is room for some, when a person can still give the disk more.
  const backupRoom = await roomTold(orgId)
  if (backupRoom) alarms.push('backup_room')

  const oldestAge = queued ? ms(oldest?.createdAt) : undefined
  if ((oldestAge ?? 0) > lagMs) alarms.push('queued_old')

  return {
    ...(heard !== undefined ? { heardHours: hours(heard) } : {}),
    ...(mirror ? { mirror } : {}),
    ...(backupAge !== undefined ? { backupHours: hours(backupAge) } : {}),
    ...(backupRoom ? { backupRoom } : {}),
    queued,
    ...(oldestAge !== undefined ? { oldestQueuedHours: hours(oldestAge) } : {}),
    alarms,
  }
}

// ── Assembly ────────────────────────────────────────────────────────────────

/** True when a section carries nothing worth a reader's attention. */
function sectionIsEmpty(key: DigestSectionKey, value: any): boolean {
  if (!value || isSectionError(value)) return false // an error is not "clear"
  switch (key) {
    // A green backup report is genuinely nothing to report; anything else — including a
    // report that never arrived — must keep the day off "all clear". ⚠ BOTH layers have to
    // be green: a healthy cluster-wide Layer-1 dump says nothing about whether this org's own
    // Layer-2 bundle ran, and a failing per-org bundle must not be able to hide behind it.
    // ⚠ …and a completed bundle with no OFF-SITE copy is not clear either (FR-13.59). The
    // artifact then lives only on `<UPLOAD_DIR>/<orgId>/backups/`, a node-local hostPath on
    // the same node as the live database — one disk holding both the data and its backup.
    // `destinations: []` is the assertion "nowhere"; `undefined` is a run from before this
    // field existed and must not retroactively turn every historic day red.
    case 'backups':
      return value.healthy === true &&
        (!value.orgRun || (
          value.orgRun.status === 'completed' &&
          (value.orgRun.destinations === undefined ||
            value.orgRun.destinations.some((d: any) => d.status === 'reached'))
        )) &&
        // FR-13.37 — a WRITING restore takes the day off "all clear" even when both backup
        // layers are green. It is not an error and it is not a backup problem; it is somebody
        // having reached into live data, and the one property the digest must have is that
        // such a day never reads as an ordinary one. An Inspect writes nothing and does not
        // clear the day off.
        !(value.restores || []).some((r: any) => r.mode === 'merge' || r.mode === 'replace')
    case 'kpis':
      return !value.salesCount && !value.cashCount && !value.purchaseCount && !value.paymentsCount
    case 'documents':
      return !value.sales.count && !value.cash.count && !value.purchases.count
    case 'materials':
      return !value.sold.rowCount && !value.transferred.rowCount && !value.loaded.rowCount
    case 'ops':
      return !value.tasks.length && !value.failedEmailCount && !value.personalDataLocked && !value.failedPostingCount
    // FR-20.100: a server that crossed no threshold is nothing to report.
    case 'server':
      return !value.alarms.length
    default:
      return !value.count
  }
}

export interface BuildDigestOptions {
  /** Section toggles; omitted sections default ON. */
  sections?: Record<string, boolean>
  locale?: string
}

/**
 * Build one org's digest for one org-local date.
 *
 * `localDate` is the day being REPORTED ON (yesterday when the scheduler calls it), not the
 * day the mail goes out.
 */
export async function buildDailyDigest(
  orgId: string,
  localDate: string,
  opts: BuildDigestOptions = {},
): Promise<DailyDigestData> {
  const org: any = await Org.findById(orgId).lean().exec()
  const settings = org?.settings || {}
  const cfg = settings.dailyDigest || {}
  const sections = { ...(cfg.sections || {}), ...(opts.sections || {}) }
  // Every section defaults ON except the opt-in ones (FR-13.6's `backups`), which default OFF.
  const on = (k: DigestSectionKey) =>
    DIGEST_OPT_IN_SECTIONS.includes(k) ? sections[k] === true : sections[k] !== false

  // #1402: never UTC. #1452: the day's window is in it too.
  const zone = zoneOrBulgarian(settings.timezone)
  const data: DailyDigestData = {
    orgId,
    orgName: org?.name || '',
    date: localDate,
    locale: opts.locale || cfg.locale || settings.locale || 'en',
    timezone: zone,
    generatedAt: new Date().toISOString(),
    allClear: false,
  }

  // Fan out like the dashboard: independent, each degrading on its own.
  const [kpis, documents, materials, stock, corrections, undocumented, duplicates, edited, ops, backups, server, receipts] =
    await Promise.all([
      on('kpis') ? section('kpis', () => buildKpis(orgId, localDate, zone)) : undefined,
      on('documents') ? section('documents', () => buildDocuments(orgId, localDate, zone)) : undefined,
      on('materials') ? section('materials', () => buildMaterials(orgId, localDate, zone)) : undefined,
      on('stock') ? section('stock', () => buildStock(orgId)) : undefined,
      on('corrections') ? section('corrections', () => buildCorrections(orgId, localDate, zone)) : undefined,
      on('undocumentedSales') ? section('undocumentedSales', () => buildUndocumented(orgId, localDate, zone)) : undefined,
      on('duplicates') ? section('duplicates', () => buildDuplicates(orgId, localDate, zone)) : undefined,
      on('editedAfterIssue') ? section('editedAfterIssue', () => buildEdited(orgId, localDate, zone)) : undefined,
      on('ops') ? section('ops', () => buildOps(orgId, localDate, zone)) : undefined,
      // Layer 1 is deployment-wide — the same figures for every org that enables it. Layer 2
      // is this org's own bundle, and is attached here so one section answers both "are the
      // cluster's backups running?" and "did MY backup run?".
      on('backups')
        ? section('backups', async () => {
          const status = await readBackupStatus()
          const orgRun = await readOrgBackupRun(orgId)
          // FR-13.37 — a restore is an operator reaching into live data, and it MUST be
          // visible to the people who did not perform it. The digest is where they already
          // look, and this is the only place in the product where that act surfaces without
          // someone going to find it.
          const restores = await readOrgRestores(orgId, dayStart(localDate, zone), dayEnd(localDate, zone))
          // FR-13.47 — the volumes at which FR-13.40's "rows are never archived" has to be
          // reopened. Never before year 10 at the measured rate, which is precisely why it
          // needs watching by something other than a person's memory.
          const archiveTriggers = await readArchiveTriggers(orgId, status.lastRestore)
          return {
            ...status,
            ...(orgRun ? { orgRun } : {}),
            ...(restores.length ? { restores } : {}),
            ...(archiveTriggers.length ? { archiveTriggers } : {}),
          }
        })
        : undefined,
      // FR-20.100 — only on the org's own server: lgrai.app builds no digest for an org it does not
      // write, and an org it writes has no server to report.
      on('server') && nodeRole() === 'master' ? section('server', () => buildServerSection(orgId)) : undefined,
      on('receipts') ? section('receipts', () => buildReceipts(orgId, localDate, zone)) : undefined,
    ])

  data.kpis = kpis
  data.documents = documents
  data.materials = materials
  data.stock = stock
  data.corrections = corrections
  data.undocumentedSales = undocumented
  data.duplicates = duplicates
  data.editedAfterIssue = edited
  data.ops = ops
  data.backups = backups
  data.server = server
  data.receipts = receipts

  data.allClear = DIGEST_SECTION_KEYS.every(k => {
    const v = (data as any)[k]
    return v === undefined || sectionIsEmpty(k, v)
  })

  return data
}
