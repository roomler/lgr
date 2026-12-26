import { tillLineAmounts, tillTotals } from 'config/pos-totals'
import type { PosSaleBody } from '../api/pos'

/**
 * A line of the till's cart. `priceName`: the named price chosen for it (#145), shown beside it; unset = selling price.
 * `discount`: percent off the line, typed while the Discount column is on (owner, 2026-12-13); unset = none.
 */
export interface TillCartLine {
  productId: string
  name: string
  quantity: number
  unitPrice: number
  taxRate: number
  discount?: number
  priceName?: string
}

/**
 * What the till posts for its cart (`POST /trade/pos/session/:id/transaction`): each line's terms, its discount and the
 * amounts the server computes from them (`tillLineAmounts`), and the totals the screen shows (`tillTotals`), paid in
 * full by one method. `rounds`: the org's rule, each line to the cent before the sum (#1537). The server totals the sale again with `computePosTotals` and keeps its own figures.
 */
export function tillSaleBody(cart: TillCartLine[], method: string, rounds = false): PosSaleBody {
  const totals = tillTotals(cart, rounds)
  return {
    type: 'sale',
    lines: cart.map((c) => ({
      productId: c.productId, name: c.name, quantity: c.quantity, unitPrice: c.unitPrice,
      discount: c.discount || 0, taxRate: c.taxRate,
      ...tillLineAmounts(c, rounds),
    })),
    subtotal: totals.subtotal, discountTotal: totals.discountTotal, taxTotal: totals.taxTotal, total: totals.total,
    payments: [{ method, amount: totals.total }], changeDue: 0,
  }
}
