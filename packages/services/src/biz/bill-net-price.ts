/**
 * #1782: what a bill charges for one unit of a line once its discounts are taken off, without VAT and in the bill's
 * currency. Every reader of what bought goods cost asks it: the cost they come in at (`invoicing.service#receiptCostOf`),
 * the purchase price a linked bill carries (`receipt-bill.service#applyLinkedBillPrices`), a supplier's last price
 * (`product-suppliers.service`).
 *
 * - **A line's own discount** comes off as the document reckons it (`config/pos-totals#lineNet`, to the cent where the
 *   bill rounds its lines).
 * - **A discount of the whole bill** has no field of its own: it is what `discountTotal` holds beyond the lines' own. It
 *   counts only where the bill's total takes it, and every line, a service too, bears it by its worth.
 * - **A cent of rounding** between the lines and the net the bill charges (`total − taxTotal`) goes onto the discounted
 *   lines, so the goods' worth is the payable's net.
 *
 * ⚠ A line no discount touches answers undefined: its price stands as it is, to the last digit. So does every line an
 * import wrote: it worked the discount into the price already (`doc-import/map-invoice`, `discount: 0`, no `discountTotal`).
 *
 * Import-pure.
 */
import { documentRoundsLines } from 'config/line-rounding'
import { fullPrecision, lineNet, roundMoney } from 'config/pos-totals'

export interface PricedLine {
  quantity?: number
  unitPrice?: number
  discount?: number
}

export interface PricedBill {
  lines?: readonly PricedLine[]
  roundsLines?: boolean
  discountTotal?: number
  taxTotal?: number
  total?: number
}

const num = (v: unknown): number => Number(v) || 0
/** Nothing costs less than nothing. */
const percentOf = (l: PricedLine): number => Math.min(num(l.discount), 100)

/** What a unit of this bill's line costs after its discounts; undefined where none touches it. */
export function netPriceOf(bill: PricedBill): (l: PricedLine) => number | undefined {
  const lines = bill.lines ?? []
  const discounted = lines.filter(percentOf)
  if (!discounted.length && !(num(bill.discountTotal) > 0)) return () => undefined

  const rounds = documentRoundsLines(bill)
  const parts = (l: PricedLine) => lineNet(num(l.quantity), num(l.unitPrice), percentOf(l), rounds)
  const worth = (l: PricedLine) => (percentOf(l) ? parts(l).net : num(l.quantity) * num(l.unitPrice))
  const sum = (of: (l: PricedLine) => number, among: readonly PricedLine[] = lines) => fullPrecision(among.reduce((s, l) => s + of(l), 0))

  // Half a cent a line, and one for each figure of the header.
  const slack = 0.005 * (lines.length + 3) + 1e-9
  const net = sum(worth)
  const charged = num(bill.total) - num(bill.taxTotal)
  const beyond = num(bill.discountTotal) - sum(l => (percentOf(l) ? parts(l).discount : 0), discounted)
  const whole = beyond > (discounted.length ? slack : 0) && Math.abs(net - beyond - charged) <= slack

  const bearing = whole ? lines : discounted
  const borne = sum(worth, bearing)
  const rounded = Math.abs(net - charged) <= slack && roundMoney(net) !== roundMoney(charged)
  const share = (whole || rounded) && borne > 0 ? Math.max(0, (charged - (net - borne)) / borne) : 1

  return (l) => {
    if (!num(l.quantity) || !(whole || percentOf(l))) return undefined
    return fullPrecision((worth(l) * share) / num(l.quantity))
  }
}

/** Whether what a bill's discounts take off these articles' goods is another amount on `after` than it was on `before`, by warehouse. */
export function discountMoved<B extends PricedBill>(before: B, after: B, warehouseId: string): boolean {
  const takenOff = (bill: PricedBill) => {
    const net = netPriceOf(bill)
    const by = new Map<string, number>()
    for (const l of (bill.lines ?? []) as readonly (PricedLine & { productId?: unknown; warehouseId?: unknown })[]) {
      if (!l.productId || String(l.warehouseId ?? '') !== warehouseId) continue
      const id = String(l.productId)
      by.set(id, (by.get(id) ?? 0) + num(l.quantity) * (num(l.unitPrice) - (net(l) ?? num(l.unitPrice))))
    }
    return by
  }
  const was = takenOff(before), is = takenOff(after)
  return [...new Set([...was.keys(), ...is.keys()])].some(id => Math.abs((was.get(id) ?? 0) - (is.get(id) ?? 0)) > 5e-5)
}
