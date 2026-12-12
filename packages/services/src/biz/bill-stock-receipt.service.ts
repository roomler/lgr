import { StockMovement, Warehouse } from 'db/models'

/**
 * The goods receipts that booked a supplier bill's goods: what its form offers to print, what the bills list marks,
 * and the movements a bill's „Print Stock Movement" prints, each as its own stock movement document (owner,
 * 2026-12-10; `stock-movement-print.service`).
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

/** A supplier bill: the document whose receipts a bill's stock print prints. */
export function isSupplierBill(invoice: any): boolean {
  return invoice?.type === 'invoice' && invoice?.direction === 'incoming'
}

function idOf(v: any): string {
  return v === undefined || v === null ? '' : String(v._id ?? v)
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** What the bill's form reads of a receipt: its number, its date and its warehouse. */
const LISTED = { movementNumber: 1, date: 1, toWarehouseId: 1, lines: 1 }

/**
 * The completed receipts that booked `bill`'s goods, oldest first. A line with no quantity moved
 * nothing (a price-only разписка line), and a receipt of nothing else is no receipt to print.
 * `whole`: every field of each, as the print reads them; else what the form lists.
 */
export async function bookedReceipts(orgId: string, bill: any, opts: { whole?: boolean } = {}): Promise<any[]> {
  if (!isSupplierBill(bill) || RELEASED_BILL_STATUSES.includes(bill.status)) return []
  const billId = idOf(bill._id ?? bill.id)
  if (!billId) return []
  const rows: any[] = await StockMovement.find(
    { orgId, invoiceId: billId, type: 'receipt', status: 'completed' } as any,
    opts.whole ? undefined : LISTED,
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

/**
 * Which of `bills` (supplier bills, a list's page of them) have a stock print: a booked receipt that moved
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
