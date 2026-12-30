/**
 * #1841: goods that come in at a price below zero are asked about before they are booked. A slip of a sign (3,200 pieces at
 * -0.95) leaves the article worth less than nothing, and what is sold next goes out at a cost below zero.
 *
 * - **A question, never a refusal**: the door answers 409 `price_below_zero` with the articles, their quantity and price (an
 *   import, which answers per document, its result with that code), and the same request with `takeBelowZero: true` books them.
 * - **Of goods that come in**: an article kept in stock, more than 0 of it, at less than 0 a piece with its discounts off
 *   (`bill-net-price`). Not a line without stock, not one below zero by its quantity (goods sent back), and not a bill
 *   made from receipts, which brings nothing in.
 * - **Once**: an edit is asked about the lines the document did not have already.
 */
import type { IInvoice, IInvoiceLine } from 'dal/entities'
import { Product } from 'db/models'
import { netPriceOf } from './bill-net-price.js'
import { documentStockLines, stockKindOf } from './invoicing.service.js'

export const PRICE_BELOW_ZERO = 'price_below_zero'

/** Goods as they come in: `price` is what one piece costs, in `currency` (none: the organization's). */
export interface ComingIn { productId?: unknown; name?: string; quantity: number; price: number }
/** One line of the question. `price` is left out for a role that sees no costs. */
export interface BelowZeroLine { productId?: string; product: string; sku: string; unit?: string; quantity: number; price?: number; currency?: string }
export interface BelowZeroQuestion { code: typeof PRICE_BELOW_ZERO; message: string; belowZero: BelowZeroLine[] }

const isBelow = (l: ComingIn) => l.quantity > 0 && l.price < 0
const keyOf = (l: ComingIn) => `${String(l.productId ?? l.name ?? '')}|${l.quantity}|${l.price}`

/** The question these goods raise, or null. `known`: the lines that stood there before, which nobody is asked about again. */
export async function belowZeroQuestion(
  orgId: string, lines: readonly ComingIn[], { known = [], currency, showsPrices = true }: { known?: readonly ComingIn[]; currency?: string; showsPrices?: boolean } = {},
): Promise<BelowZeroQuestion | null> {
  const stood = new Set(known.filter(isBelow).map(keyOf))
  const asked = lines.filter(l => isBelow(l) && !stood.has(keyOf(l)))
  if (!asked.length) return null
  const ids = asked.map(l => l.productId).filter(Boolean).map(String)
  const articles = new Map((await Product.find({ _id: { $in: ids }, orgId }, { name: 1, sku: 1, unit: 1, trackInventory: 1 }).lean<any[]>().exec()).map(p => [String(p._id), p]))
  const belowZero = asked.filter(l => articles.get(String(l.productId))?.trackInventory !== false).map((l): BelowZeroLine => {
    const p = articles.get(String(l.productId))
    return {
      ...(l.productId ? { productId: String(l.productId) } : {}), product: String(p?.name ?? l.name ?? ''), sku: String(p?.sku ?? ''), ...(p?.unit ? { unit: String(p.unit) } : {}), quantity: l.quantity,
      ...(showsPrices ? { price: l.price, ...(currency ? { currency } : {}) } : {}),
    }
  })
  if (!belowZero.length) return null
  const said = belowZero.map(l => `${l.quantity} x ${l.product} at ${l.price ?? 'a price below zero'}`).join('; ')
  return { code: PRICE_BELOW_ZERO, message: `${said}: the stock would then be worth less than nothing. Is that right?`, belowZero }
}

/** The same as an import answers it for one document. ⚠ Its words name no figure: a job's answer is read by others too (`cost-view#bookedFor`). */
export const importBelowZero = (q: BelowZeroQuestion) =>
  ({ ok: false as const, code: q.code, error: 'goods at a price below zero: nothing was booked', belowZero: q.belowZero })

/** What a bill brings in, at what it charges for it. */
async function comingInOf(bill: IInvoice): Promise<ComingIn[]> {
  if (stockKindOf(bill).type !== 'receipt') return []
  const booking = await documentStockLines(bill)
  if (!booking || booking.refusal) return []
  const net = netPriceOf(bill)
  return [...booking.byWarehouse.values()].flat().map((l: IInvoiceLine) => ({ productId: l.productId, name: l.description, quantity: Number(l.quantity) || 0, price: net(l) ?? (Number(l.unitPrice) || 0) }))
}

/** The question a bill raises before its goods are booked, or, with `before`, before an edit books them again. */
export async function billBelowZero(orgId: string, bill: IInvoice, before?: IInvoice): Promise<BelowZeroQuestion | null> {
  const lines = await comingInOf(bill)
  if (!lines.some(isBelow)) return null
  return belowZeroQuestion(orgId, lines, { currency: bill.currency, known: before ? await comingInOf(before) : [] })
}

/** What a movement brings in from outside. A transfer moves goods we have, at what they cost. */
export function movementComingIn(m: { fromWarehouseId?: unknown; toWarehouseId?: unknown; lines?: readonly { productId?: unknown; productName?: string; quantity: number; unitCost?: number }[] }): ComingIn[] {
  if (m.fromWarehouseId || !m.toWarehouseId) return []
  return (m.lines ?? []).map(l => ({ productId: l.productId, name: l.productName, quantity: Number(l.quantity) || 0, price: Number(l.unitCost) || 0 }))
}
