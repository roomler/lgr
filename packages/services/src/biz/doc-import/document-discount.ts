/**
 * #1535: a discount given on the whole document, spread over its lines. The lines are all that is stored of it (an
 * imported line carries its effective price, `discount: 0`), so without this they add up to more than the document.
 *
 * One function spreads it, for the layout parser (`parse-table.ts#settle`) and the mapper (`map-invoice.ts`).
 */
import { roundMoney } from 'config/pos-totals'
import { readText, sumParts } from './arithmetic-text.js'

export interface DiscountedLine {
  /** The line's value without VAT, before the discount. Null: the document prints none. */
  net: number | null
  /** Its VAT rate. The lines of one rate are reduced together, so each rate's base is right to the cent. */
  rate?: number
}

const sum = (xs: readonly (number | null)[]) => roundMoney(xs.reduce<number>((s, x) => s + (x ?? 0), 0))

/** The index with the largest amount: a cent distorts it least. */
function largest(xs: readonly (number | null)[], among: readonly number[]): number {
  return among.reduce((best, i) => (Math.abs(xs[i] ?? 0) > Math.abs(xs[best] ?? 0) ? i : best), among[0]!)
}

/** Every line's net less `percent`, to the cent, adding up to `target`: each rate's group first, then its lines. */
export function spreadDiscount(lines: readonly DiscountedLine[], percent: number, target: number): (number | null)[] {
  const factor = 1 - percent / 100
  const out = lines.map(l => (l.net === null ? null : roundMoney(l.net * factor)))
  const groups = [...new Set(lines.map(l => l.rate))].map(rate => lines.flatMap((l, i) => (l.rate === rate && l.net !== null ? [i] : []))).filter(g => g.length)
  if (!groups.length) return out
  const bases = groups.map(g => roundMoney(sum(g.map(i => lines[i]!.net)) * factor))
  const top = largest(bases, bases.map((_, i) => i))
  bases[top] = roundMoney(bases[top]! + target - sum(bases))
  groups.forEach((g, n) => {
    const at = largest(out, g)
    out[at] = roundMoney(out[at]! + bases[n]! - sum(g.map(i => out[i]!)))
  })
  return out
}

/**
 * #1571: the lines' values without VAT, where the document prints them with it: they add up to its total and not to its
 * tax base, and each without its own rate they do. Null: they are not.
 */
export function netOfVat(lines: readonly { net: number; rate: number }[], net: number | null, gross: number | null): number[] | null {
  const slack = 0.005 * (lines.length + 1) + 0.01
  if (net === null || gross === null || !lines.length || Math.abs(gross - net) <= slack || Math.abs(sum(lines.map(l => l.net)) - gross) > slack) return null
  const out = lines.map(l => roundMoney(l.net / (1 + l.rate / 100)))
  return Math.abs(sum(out) - net) <= slack ? out : null
}

/** #1571: the discount the text states where `documentDiscount` cannot tell it from the totals. `target`: what is left of the lines, before an advance or a charge. */
export function explainedDiscount(lines: readonly { net: number }[], net: number | null, text: string): { percent: number; stated: true; gap: number; target: number } | null {
  const before = sum(lines.map(l => l.net)), slack = 0.01 + 0.005 * lines.length
  if (net === null || !text || !(before > 0) || Math.abs(before - net) <= slack) return null
  const discount = sumParts(readText(text), before, net, slack)?.discount
  return discount && discount < before ? { percent: (discount / before) * 100, stated: true, gap: roundMoney(discount), target: roundMoney(before - discount) } : null
}

/** Each line's VAT to the cent, adding up to the document's: a cent of rounding goes onto the largest line that has VAT. */
export function vatOfLines(lines: readonly { net: number; rate: number }[], documentVat: number | null): number[] {
  const out = lines.map(l => roundMoney((l.net * l.rate) / 100))
  const taxed = lines.flatMap((l, i) => (l.rate && l.net ? [i] : []))
  if (documentVat === null || !taxed.length) return out
  const at = largest(lines.map(l => l.net), taxed)
  const rest = roundMoney(documentVat - sum(out))
  if (Math.abs(rest) <= 0.005 * (lines.length + 1) + 1e-6) out[at] = roundMoney(out[at]! + rest)
  return out
}

/** One number as a page prints it, on one line: `7,35`, `1 234,50`, `1.234,50`. */
const NUMBER = String.raw`\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d+)?(?!\d)|\d+(?:[.,]\d+)*`
const STATED = new RegExp(String.raw`(?:отстъпка|discount|rabatt|попуст)[^\d\n\r]{0,25}(${NUMBER})[^\S\n\r]*(%)?`, 'gi')

/**
 * What the text states: „Отстъпка (5%)", „Discount 5 %", „Отстъпка: 12,50". Several can stand on a page; the gap decides.
 * A number ends with its line: the next one often begins with the figure below it („Отстъпка: 7,35", then „92,65").
 */
function statedIn(text: string): { percents: number[]; amounts: number[] } {
  const percents: number[] = []
  const amounts: number[] = []
  const number = (s: string) => Number(s.replace(/[\s\u00a0]/g, '').replace(/[.,](?=\d{3}(?:\D|$))/g, '').replace(',', '.'))
  for (const m of text.matchAll(STATED)) {
    const v = number(m[1]!)
    if (Number.isFinite(v) && v > 0) (m[2] ? percents : amounts).push(v)
  }
  return { percents, amounts }
}

/** The largest discount taken from the figures alone, in percent: above it a line read wrong is as likely. */
const INFERRED_MAX = 30

/**
 * The discount the document gives on the whole of it, in percent, or null.
 *
 * It is one only where the document's own net, VAT and total agree with each other and the lines are above that net. Then:
 * - the document states it, in a field or in its text, and what it states is the gap; or
 * - it states none, and the gap is a whole percent of the lines to the cent (a customer's price list, PlusMinus's own way:
 *   every one of the nine invoices of #1535 is). A GUESS (`stated: false`): a line read wrong can happen to give one too, so
 *   the document that carries it is a person's to check. Never one the size of a line, or of one unit of a line: that is a
 *   line read twice, or 4 for 3. Any other gap is a line read wrong as likely as a discount. It stays, for the person
 *   to see: spread away, nothing would show it.
 */
export function documentDiscount(doc: {
  lines: readonly { net: number; rate: number; quantity?: number }[]
  net: number | null
  vat: number | null
  gross: number | null
  /** Stated in a field of the document (PlusMinus's header). */
  percent?: number | null
  text?: string
}): { percent: number; stated: boolean; gap: number; target?: number } | null {
  const { vat, gross } = doc
  if (vat === null || gross === null || !doc.lines.length) return null
  const net = doc.net ?? roundMoney(gross - vat)
  if (!net || Math.abs(roundMoney(net + vat - gross)) > 0.01) return null
  const before = sum(doc.lines.map(l => l.net))
  // By size: a credit note prints every amount negative.
  if (before * net <= 0 || Math.abs(before) - Math.abs(net) < 0.015) return null
  const gap = Math.abs(before) - Math.abs(net)
  // The net agrees with the VAT: the lines' own rates, on the reduced lines, give the VAT the document charges.
  const lineVat = roundMoney((sum(doc.lines.map(l => (l.net * l.rate) / 100)) * net) / before)
  if (Math.abs(lineVat - vat) > 0.005 * (doc.lines.length + 1) + 0.01) return null

  const exact = (gap / Math.abs(before)) * 100
  const off = (percent: number) => Math.abs((Math.abs(before) * percent) / 100 - gap)
  const { percents, amounts } = statedIn(doc.text ?? '')
  const stated = [...(doc.percent ? [doc.percent] : []), ...percents]
    .find(p => p > 0 && p < 100 && off(p) <= 0.005 * doc.lines.length + 0.01)
  if (stated !== undefined) return { percent: stated, stated: true, gap: roundMoney(gap) }
  if (amounts.some(a => Math.abs(a - gap) <= 0.011)) return { percent: exact, stated: true, gap: roundMoney(gap) }
  const misread = doc.lines.some(({ net: value, quantity }) =>
    [Math.abs(value), ...(quantity && Math.abs(quantity) > 1 ? [Math.abs(value / quantity)] : [])].some(v => Math.abs(v - gap) <= 0.011))
  if (misread) return null
  const whole = Math.round(exact)
  return whole >= 1 && whole <= INFERRED_MAX && off(whole) <= 0.011 ? { percent: whole, stated: false, gap: roundMoney(gap) } : null
}
