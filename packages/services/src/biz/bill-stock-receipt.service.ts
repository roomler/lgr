import { Invoice, Product, StockMovement, Warehouse } from 'db/models'
import { tierFinalPrice } from 'config/price-tiers'
import type { StockReceiptPriceLevel } from 'config/stock-receipt-price'
import { isReceiptLinked } from './receipt-bill.service.js'

/**
 * „Складова разписка" for a supplier bill: the goods receipts that booked the bill's goods.
 *
 * Both kinds of bill that book goods leave their receipts pointing at the bill (`invoiceId`):
 *   - a bill that receives its own goods (`/receive`, `/send` → `createInvoiceStockMovement`)
 *     makes one completed `receipt` per warehouse, at the bill's unit prices;
 *   - a bill made from receipts (FR-22.31, `receipt-bill.service.ts`) claims them — from the
 *     moment it is made, while it is still a draft.
 * Voiding the first adds a reversing `dispatch`; voiding the second releases its claims. So
 * `{ invoiceId, type: 'receipt', status: 'completed' }` is the set in either case, and a voided
 * bill has nothing of its own to print — its readers refuse it before they look.
 */

/** Bill statuses whose goods are no longer the bill's: a void reversed or released them. */
export const RELEASED_BILL_STATUSES = ['voided', 'cancelled']

/** A supplier bill: the only document a stock receipt is printed from. */
export function isSupplierBill(invoice: any): boolean {
  return invoice?.type === 'invoice' && invoice?.direction === 'incoming'
}

/**
 * The currency a bill's stock receipt prints in.
 *
 * A price level is the catalogue's own figure, and the catalogue is priced in the org's currency, whatever the bill
 * was written in. „As booked" is the receipts' figure: a bill that received its own goods booked them at its own
 * prices, and a bill made from receipts prints what those receipts booked, which is the org's currency again.
 */
export function stockReceiptCurrency(bill: any, baseCurrency: string | undefined, level: StockReceiptPriceLevel): string {
  if (level.kind !== 'booked') return baseCurrency || bill.currency
  return (isReceiptLinked(bill) && baseCurrency) || bill.currency
}

function idOf(v: any): string {
  return v === undefined || v === null ? '' : String(v._id ?? v)
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * The completed receipts that booked `bill`'s goods, oldest first. A line with no quantity moved
 * nothing (a price-only разписка line), and a receipt of nothing else is no receipt to print.
 */
async function bookedReceipts(orgId: string, bill: any): Promise<any[]> {
  if (!isSupplierBill(bill) || RELEASED_BILL_STATUSES.includes(bill.status)) return []
  const billId = idOf(bill._id ?? bill.id)
  if (!billId) return []
  const rows: any[] = await StockMovement.find(
    { orgId, invoiceId: billId, type: 'receipt', status: 'completed' } as any,
    { movementNumber: 1, date: 1, toWarehouseId: 1, lines: 1 },
  ).sort({ date: 1, movementNumber: 1 }).lean().exec()
  return rows.filter(m => (m.lines || []).some((l: any) => num(l.quantity) !== 0))
}

async function warehouseNames(orgId: string, movements: any[]): Promise<Map<string, string>> {
  const ids = [...new Set(movements.map(m => idOf(m.toWarehouseId)).filter(Boolean))]
  if (!ids.length) return new Map()
  const rows: any[] = await Warehouse.find({ orgId, _id: { $in: ids } } as any, { name: 1 }).lean().exec()
  return new Map(rows.map(w => [idOf(w._id), String(w.name || '')]))
}

export interface BillStockReceipt {
  id: string
  number: string
  date: Date
  warehouseId?: string
  warehouseName: string
}

/**
 * What the bill's form needs to offer the print: its booked receipts, by number, date and
 * warehouse. Empty for anything but a supplier bill that booked goods and still stands.
 */
export async function billStockReceipts(orgId: string, bill: any): Promise<BillStockReceipt[]> {
  const movements = await bookedReceipts(orgId, bill)
  if (!movements.length) return []
  const names = await warehouseNames(orgId, movements)
  return movements.map(m => ({
    id: idOf(m._id),
    number: m.movementNumber,
    date: m.date,
    ...(m.toWarehouseId ? { warehouseId: idOf(m.toWarehouseId) } : {}),
    warehouseName: names.get(idOf(m.toWarehouseId)) || '',
  }))
}

export interface BillStockReceiptSection {
  number: string
  date: Date
  warehouse: string
  /**
   * `unitPrices`: the price at each level asked for, in their order. Null where the article has none at a level: the
   * sheet prints a dash there.
   */
  lines: Array<{ name: string; unit?: string; quantity: number; unitPrices: Array<number | null> }>
}

/** What the print reads of an article for the levels: their figures, and nothing of any other level. */
function priceFields(levels: StockReceiptPriceLevel[]): Record<string, 1> {
  return Object.assign({}, ...levels.map((level) => {
    if (level.kind === 'selling') return { sellingPrice: 1 }
    return level.kind === 'tier' ? { 'priceTiers.name': 1, 'priceTiers.finalPrice': 1 } : {}
  }))
}

/**
 * An article's price at a level, as the catalogue holds it now and as the product form shows it: the selling price,
 * or the slot's final price, found by the slot's name. Null when the article has none there: no such slot, a zero
 * (which the price pickers do not offer either), or no article any more. Never another level's figure in its place.
 */
function priceAtLevel(product: any, level: StockReceiptPriceLevel): number | null {
  if (!product) return null
  const price = level.kind === 'tier' ? tierFinalPrice(product.priceTiers, level.tier) : Number(product.sellingPrice)
  return Number.isFinite(price) && price > 0 ? price : null
}

/**
 * The receipts, line by line, as the print shows them: each article by its catalog name and unit
 * (the bill line's wording for one the catalog no longer has), the quantity received and its price.
 *
 * Which prices are the caller's `levels` (`config/stock-receipt-price`), in their order: a price level of the article
 * as the catalogue holds it today, or `booked`, the price the line was booked at (on a bill that received its own
 * goods, the bill's unit price, in the bill's currency).
 */
export async function billStockReceiptSections(orgId: string, bill: any, levels: StockReceiptPriceLevel[]): Promise<BillStockReceiptSection[]> {
  const movements = await bookedReceipts(orgId, bill)
  if (!movements.length) return []
  const billLine = new Map<string, any>()
  for (const l of bill.lines || []) {
    const id = idOf(l.productId)
    if (id && !billLine.has(id)) billLine.set(id, l)
  }
  return stockReceiptSections(orgId, movements, levels, { wording: billLine })
}

/**
 * The sections of a stock receipt, one per movement, as the sheet prints them (owner, 2026-12-07: a bill's receipts
 * and a movement that brought goods in share this). Each line names its article by its catalog name and unit (else
 * by `wording`, the document line of the same article, for one the catalog no longer has), with the quantity and the
 * price at each of `levels`, in their order: the catalogue's figure today, or, `booked`, the line's own `unitCost`. The
 * warehouse is the one the goods went into. `keepLine` says which lines received goods: by default every line that
 * moved a quantity.
 */
export async function stockReceiptSections(
  orgId: string,
  movements: any[],
  levels: StockReceiptPriceLevel[],
  opts: { wording?: Map<string, any>; keepLine?: (line: any) => boolean } = {},
): Promise<BillStockReceiptSection[]> {
  if (!movements.length) return []
  const keepLine = opts.keepLine ?? ((l: any) => num(l.quantity) !== 0)
  const productIds = [...new Set(movements.flatMap(m => (m.lines || []).map((l: any) => idOf(l.productId))).filter(Boolean))]
  const [names, products] = await Promise.all([
    warehouseNames(orgId, movements),
    Product.find({ orgId, _id: { $in: productIds } } as any, { name: 1, unit: 1, ...priceFields(levels) }).lean().exec() as Promise<any[]>,
  ])
  const byId = new Map(products.map(p => [idOf(p._id), p]))
  return movements.map(m => ({
    number: m.movementNumber,
    date: m.date,
    warehouse: names.get(idOf(m.toWarehouseId)) || '',
    lines: (m.lines || [])
      .filter(keepLine)
      .map((l: any) => {
        const id = idOf(l.productId)
        const p = byId.get(id)
        const own = opts.wording?.get(id)
        return {
          name: p?.name || own?.description || id,
          unit: p?.unit || own?.unit || undefined,
          quantity: num(l.quantity),
          unitPrices: levels.map((level) => (level.kind === 'booked' ? num(l.unitCost) : priceAtLevel(p, level))),
        }
      }),
  }))
}

/** The supplier bills that `movements` name (`invoiceId`), by id, with what tells whether they still stand. */
export async function supplierBillsOf(orgId: string, movements: any[]): Promise<Map<string, any>> {
  const ids = [...new Set(movements.map(m => idOf(m.invoiceId)).filter(id => /^[0-9a-f]{24}$/i.test(id)))]
  if (!ids.length) return new Map()
  const rows = await Invoice.find(
    { orgId, _id: { $in: ids }, type: 'invoice', direction: 'incoming' },
    { type: 1, direction: 1, status: 1, invoiceNumber: 1 },
  ).lean<{ _id: unknown; type: string; direction: string; status: string; invoiceNumber: string }[]>().exec()
  return new Map(rows.map(b => [idOf(b._id), b]))
}

/**
 * Which of `bills` (supplier bills, a list's page of them) have a stock receipt to print: a booked receipt that moved
 * a quantity, while the bill still stands. One read for the page, as `billStockReceipts` reads for one bill.
 */
export async function billsWithStockReceipts(orgId: string, bills: any[]): Promise<Set<string>> {
  const ids = bills
    .filter(b => isSupplierBill(b) && !RELEASED_BILL_STATUSES.includes(b.status))
    .map(b => idOf(b._id ?? b.id))
    .filter(id => /^[0-9a-f]{24}$/i.test(id))
  if (!ids.length) return new Set()
  const booked: unknown[] = await StockMovement.distinct('invoiceId', {
    orgId, invoiceId: { $in: ids }, type: 'receipt', status: 'completed', lines: { $elemMatch: { quantity: { $ne: 0 } } },
  }).exec()
  return new Set(booked.map(id => String(id)))
}
