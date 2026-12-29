/**
 * What a document's discounts are (#1782, #1784): the ONE reading of a stored document's, asked by the cost its goods come
 * in at (`services/biz/bill-net-price`), its journal entry, its form and its print, and by the server for a request's.
 *
 * - **A line's own** is its `discount`, in percent.
 * - **One of the whole document** has no field of its own: it is what `discountTotal` holds beyond the lines' own. It
 *   counts only where the document's total takes it, and every line above zero, a service too, bears it by its worth.
 *
 * ⚠ Where lines have discounts of their own, what the header is beyond them by half a cent a line is their rounding, and no
 * discount of the whole document. A cash sale has none: its header is its device's.
 *
 * Import-pure: the form and the server read it.
 */
import { documentRoundsLines } from './line-rounding'
import { fullPrecision, lineNet, roundMoney } from './pos-totals'

export interface DiscountedLine {
  quantity?: unknown
  unitPrice?: unknown
  discount?: unknown
  taxRate?: unknown
}

export interface DiscountedDocument<L extends DiscountedLine = DiscountedLine> {
  type?: string | null
  lines?: readonly L[] | null
  roundsLines?: unknown
  discountTotal?: unknown
  taxTotal?: unknown
  total?: unknown
}

const num = (v: unknown): number => Number(v) || 0
/** Nothing costs less than nothing. */
const percentOf = (l: DiscountedLine): number => Math.min(num(l.discount), 100)

/** A document's lines by their worth after their own discounts, and what its header takes off beyond those. */
export function readDiscounts<L extends DiscountedLine>(doc: DiscountedDocument<L>) {
  const lines = doc.lines ?? []
  const rounds = documentRoundsLines(doc)
  const discounted = lines.filter(percentOf)
  const parts = (l: DiscountedLine) => lineNet(num(l.quantity), num(l.unitPrice), percentOf(l), rounds)
  const worth = (l: L) => (percentOf(l) ? parts(l).net : num(l.quantity) * num(l.unitPrice))
  const sum = (of: (l: L) => number, among: readonly L[] = lines) => fullPrecision(among.reduce((s, l) => s + of(l), 0))

  // Half a cent a line, and one for each figure of the header.
  const slack = 0.005 * (lines.length + 3) + 1e-9
  const net = sum(worth)
  const charged = num(doc.total) - num(doc.taxTotal)
  const own = sum(l => parts(l).discount, discounted)
  const beyond = num(doc.discountTotal) - own
  const isWhole = doc.type !== 'cash_sale' && beyond > (discounted.length ? slack : 0) && Math.abs(net - beyond - charged) <= slack
  return { lines, discounted, percentOf, worth, sum, slack, net, charged, isWhole, whole: isWhole ? roundMoney(num(doc.discountTotal) - roundMoney(own)) : 0 }
}

/** The discount of the whole document, in its currency: 0 where it has none. */
export const wholeDiscountOf = (doc: DiscountedDocument | null | undefined): number =>
  (doc && num(doc.discountTotal) > 0 ? readDiscounts(doc).whole : 0)

/** What a discount of the whole document leaves of each line above zero, as a part of one: 1 where it has none. */
export function shareLeftOf(doc: DiscountedDocument): number {
  const whole = wholeDiscountOf(doc)
  if (!whole) return 1
  const { lines, worth, sum } = readDiscounts(doc)
  const bearing = sum(l => Math.max(0, worth(l)))
  return bearing > 0 ? Math.max(0, 1 - whole / bearing) : 1
}

/** Whether the document has a discount, of a line or of the whole. */
export const hasDiscounts = (doc: DiscountedDocument | null | undefined): boolean =>
  !!doc && ((doc.lines ?? []).some(l => num(l.discount) !== 0) || wholeDiscountOf(doc) > 0)

/**
 * The VAT of lines once a discount of the whole document is off them: each line above zero bears it by its worth (one
 * below, an advance, bears none), so it takes that much of their VAT.
 */
export function taxUnderDiscount(linesTax: number, lines: readonly { net: number; tax: number }[], whole: number): number {
  const bearing = whole > 0 ? lines.filter(l => l.net > 0) : []
  const net = bearing.reduce((s, l) => s + l.net, 0)
  return net > 0 ? fullPrecision(linesTax - (whole * bearing.reduce((s, l) => s + l.tax, 0)) / net) : linesTax
}

/** Lines as the terms they are sold on: their amounts are what these make them, in whatever order they stand. */
export const termsOf = (lines: readonly DiscountedLine[]): string =>
  lines.map(l => [num(l.quantity), num(l.unitPrice), num(l.discount), num(l.taxRate)].join('|')).sort().join(';')
