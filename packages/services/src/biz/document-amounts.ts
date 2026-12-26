/**
 * The amounts a document's request may leave out, and what its lines make them: each line's VAT and
 * gross total, and the document's VAT and total in the base currency. One rule, for both doors:
 * `POST /invoices` and `PUT /invoices/:id`.
 *
 * ⚠ A `PUT` replaces `lines` with what it was sent, through `findOneAndUpdate`, which runs no validator:
 * the model's `required` on a line's `taxAmount` and `lineTotal` never fires there. Lines sent with
 * neither were stored with neither. The PDF prints them at 0.00 and a receipt finds no money to split
 * (`grossByRate`), under a header that still reads right.
 *
 * Import-pure: the freeze (`receipt-lines.ts`) reads a line's total from here too.
 */

import { documentRoundsLines } from 'config/line-rounding'
import { fullPrecision, lineNet, roundMoney } from 'config/pos-totals'

export interface AmountLine {
  quantity?: number
  unitPrice?: number
  discount?: number
  taxRate?: number
  taxAmount?: number
  lineTotal?: number
  unit?: string
  description?: string
}

export interface AmountsBody {
  lines?: AmountLine[]
  subtotal?: number
  discountTotal?: number
  taxTotal?: number
  /** `taxTotal` under the name some API clients send it. */
  taxAmount?: number
  total?: number
  totalBase?: number
  exchangeRate?: number
}

const num = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
/** Money to the cent, half away from zero, as the document forms round it (`config/pos-totals#roundMoney`). */
const round2 = (v: number) => roundMoney(num(v))
const toCents = (v: unknown) => Math.round(num(v) * 100)

/** What a line's numbers make it: unrounded, or its net and discount to the cent where the document rounds its lines (#1537). */
function reckon(l: AmountLine, rounds = false): { net: number; discount: number; tax: number } {
  const { base, discount, net } = lineNet(num(l.quantity), num(l.unitPrice), num(l.discount), rounds)
  return { net: base, discount, tax: net * (num(l.taxRate) / 100) }
}

/**
 * A line as the model wants it stored. `lineTotal` is gross, as a form's is (FR-21.5), and as an imported
 * line's is since #598 (migration 0023). What the client sent stands. What it left out is what the line's terms make
 * it, at full precision: a line keeps its precision, and only a display rounds it (owner, 2026-12-18, #1368).
 *
 * On a document that rounds its lines (`rounds`, #1537) both are the server's, over the rounded net, whatever was sent.
 */
export function withLineAmounts<L extends AmountLine>(l: L, rounds = false): L & { unit: string; description: string; taxAmount: number; lineTotal: number } {
  const { net, discount, tax } = reckon(l, rounds)
  const sent = rounds ? undefined : l
  return {
    ...l,
    unit: l.unit || 'pcs',
    description: l.description || '',
    taxAmount: sent?.taxAmount ?? fullPrecision(tax),
    lineTotal: sent?.lineTotal ?? fullPrecision(net - discount + tax),
  }
}

/** Document totals of lines, components rounded first (as `computeTotals` does). */
export function invoiceTotalsOf(lines: AmountLine[], rounds = false): { subtotal: number; discountTotal: number; taxTotal: number; total: number } {
  let subtotal = 0
  let discountTotal = 0
  let taxTotal = 0
  for (const l of lines) {
    const { net, discount, tax } = reckon(l, rounds)
    subtotal += net
    discountTotal += discount
    taxTotal += tax
  }
  const s = round2(subtotal)
  const d = round2(discountTotal)
  const t = round2(rounds ? fullPrecision(taxTotal) : taxTotal)
  return { subtotal: s, discountTotal: d, taxTotal: t, total: round2(s - d + t) }
}

/** What the request said the VAT is, or the sum of its lines': theirs where they sent it, what their numbers make where not. */
function taxTotalOf(body: AmountsBody): number {
  return body.taxTotal ?? body.taxAmount ?? round2((body.lines || []).reduce((s, l) => s + (l.taxAmount ?? reckon(l).tax), 0))
}

/** The header of a document that rounds its lines (#1537): the server's, from the lines, whatever was sent. */
function roundedHeader(lines: AmountLine[], exchangeRate: unknown) {
  const totals = invoiceTotalsOf(lines, true)
  return { ...totals, totalBase: round2(totals.total * (num(exchangeRate) || 1)) }
}

/** What a new document leaves out; all of its amounts where it rounds its lines (`rounds`, #1537). */
export function documentAmounts(body: AmountsBody, rounds = false) {
  if (rounds) return { lines: (body.lines || []).map(l => withLineAmounts(l, true)), ...roundedHeader(body.lines || [], body.exchangeRate) }
  return {
    lines: (body.lines || []).map(l => withLineAmounts(l)),
    taxTotal: taxTotalOf(body),
    totalBase: body.totalBase ?? round2(num(body.total) * (body.exchangeRate || 1)),
  }
}

/** A line's money, as the terms it is sold on: its amounts are what these make them. */
const termsOf = (lines: AmountLine[]) =>
  lines.map(l => [num(l.quantity), num(l.unitPrice), num(l.discount), num(l.taxRate)].join('|')).sort().join(';')

/**
 * What an edit leaves out. Every line it sends is stored whole; the header only follows what moved.
 *
 * ⚠ Lines sent with the terms they already have change nothing. A form sends all its lines on every
 * save, and an imported document's `taxTotal` and `totalBase` are the PDF's, where its lines' rounded VAT
 * can sum a cent or two away: a person saving a note must not move them.
 *
 * A document that rounds its lines (`roundsLines`, #1537) keeps doing so, and its amounts are the server's. A cash
 * sale's header is totalled per VAT rate (`computePosTotals`), so it stays what its form computed.
 */
export function editedAmounts(
  existing: { type?: string; roundsLines?: boolean; lines?: AmountLine[]; total?: number; exchangeRate?: number }, body: AmountsBody,
): Record<string, unknown> {
  const rounds = documentRoundsLines(existing)
  if (rounds && body.lines && existing.type !== 'cash_sale') {
    return { lines: body.lines.map(l => withLineAmounts(l, true)), ...roundedHeader(body.lines, body.exchangeRate || existing.exchangeRate) }
  }
  const out: Record<string, unknown> = {}
  let total = body.total
  if (body.lines) {
    out.lines = body.lines.map(l => withLineAmounts(l, rounds))
    if (termsOf(body.lines) !== termsOf(existing.lines || [])) {
      const taxTotal = taxTotalOf(body)
      out.taxTotal = taxTotal
      // A total nobody sent cannot stay what it was: the base, the receipts' freeze and what is due all read it.
      if (total === undefined) {
        const reckoned = invoiceTotalsOf(body.lines)
        const subtotal = body.subtotal ?? reckoned.subtotal
        const discountTotal = body.discountTotal ?? reckoned.discountTotal
        total = round2(subtotal - discountTotal + taxTotal)
        Object.assign(out, { subtotal, discountTotal, total })
      }
    }
  }
  const before = existing.exchangeRate || 1
  const rate = body.exchangeRate || before
  if (body.totalBase === undefined && ((total !== undefined && toCents(total) !== toCents(existing.total)) || rate !== before)) {
    out.totalBase = round2(num(total ?? existing.total) * rate)
  }
  return out
}
