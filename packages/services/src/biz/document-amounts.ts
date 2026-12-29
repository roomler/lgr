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

import { termsOf, taxUnderDiscount, wholeDiscountOf } from 'config/document-discount'
import { isPurchaseInvoice } from 'config/line-amounts'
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

/**
 * Document totals of lines, components rounded first (as `computeTotals` does). `whole`: the discount of the whole document
 * (`config/document-discount`, #1784), and the VAT its paper says where one was sent.
 */
export function invoiceTotalsOf(lines: AmountLine[], rounds = false, whole: WholeDiscount = NO_DISCOUNT): { subtotal: number; discountTotal: number; taxTotal: number; total: number } {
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
  const d = round2(round2(discountTotal) + whole.amount)
  const t = (whole.amount ? whole.taxTotal : undefined)
    ?? round2(taxUnderDiscount(rounds ? fullPrecision(taxTotal) : taxTotal, whole.amount ? lines.map(l => { const r = reckon(l, rounds); return { net: r.net - r.discount, tax: r.tax } }) : [], whole.amount))
  return { subtotal: s, discountTotal: d, taxTotal: t, total: round2(s - d + t) }
}

/** A discount of the whole document: its amount, and the document's VAT where it was said rather than reckoned. */
interface WholeDiscount {
  amount: number
  taxTotal?: number
}
const NO_DISCOUNT: WholeDiscount = { amount: 0 }

/**
 * The discount of the whole document a request asks for (#1784): what its `discountTotal` holds beyond its lines' own, where
 * its total takes it. A VAT it leaves out is the lines' with the discount off, or without, whichever its total was made with.
 */
export function wholeOf(body: AmountsBody, rounds: boolean): WholeDiscount {
  const lines = body.lines || []
  if (!(num(body.discountTotal) > 0)) return NO_DISCOUNT
  const own = invoiceTotalsOf(lines, rounds)
  const amount = round2(num(body.discountTotal) - own.discountTotal)
  const sent = body.taxTotal ?? body.taxAmount
  for (const taxTotal of sent !== undefined ? [sent] : [invoiceTotalsOf(lines, rounds, { amount }).taxTotal, own.taxTotal]) {
    const total = body.total ?? own.subtotal - num(body.discountTotal) + num(taxTotal)
    const read = wholeDiscountOf({ lines, roundsLines: rounds, discountTotal: body.discountTotal, taxTotal, total })
    if (read) return { amount: read, taxTotal: round2(taxTotal) }
  }
  return NO_DISCOUNT
}

/** What the request said the VAT is, or the sum of its lines': theirs where they sent it, what their numbers make where not. */
function taxTotalOf(body: AmountsBody): number {
  return body.taxTotal ?? body.taxAmount ?? round2((body.lines || []).reduce((s, l) => s + (l.taxAmount ?? reckon(l).tax), 0))
}

/** The header of a document that rounds its lines (#1537): the server's, from the lines, whatever was sent. */
function roundedHeader(lines: AmountLine[], exchangeRate: unknown, whole: WholeDiscount) {
  const totals = invoiceTotalsOf(lines, true, whole)
  return { ...totals, totalBase: round2(totals.total * (num(exchangeRate) || 1)) }
}

/** What a new document leaves out; all of its amounts where it rounds its lines (`rounds`, #1537). */
export function documentAmounts(body: AmountsBody, rounds = false) {
  if (rounds) return { lines: (body.lines || []).map(l => withLineAmounts(l, true)), ...roundedHeader(body.lines || [], body.exchangeRate, wholeOf(body, true)) }
  const whole = wholeOf(body, false)
  return {
    lines: (body.lines || []).map(l => withLineAmounts(l)),
    taxTotal: whole.taxTotal ?? taxTotalOf(body),
    totalBase: body.totalBase ?? round2(num(body.total) * (body.exchangeRate || 1)),
  }
}

type StoredAmounts = { type?: string; direction?: string; roundsLines?: boolean; lines?: AmountLine[]; discountTotal?: number; taxTotal?: number; total?: number; exchangeRate?: number }

/**
 * #1784: an edit that says nothing of a discount the document has, and sends amounts without it: what the page of a purchase
 * bill did before it knew discounts, and a tab opened then still does. Written as sent it raised what is owed. A line's
 * discount is asked of a purchase invoice alone (every other page has always sent it); one of the whole document, of every
 * document whose edit sends its lines and total. `discount: 0` and `discountTotal: 0` take a discount away.
 */
export function leavesDiscountOut(existing: StoredAmounts, body: AmountsBody): boolean {
  if (!body.lines?.length || existing.type === 'cash_sale') return false
  if (body.discountTotal === undefined && body.total !== undefined && wholeDiscountOf(existing)) return true
  return isPurchaseInvoice(existing) && (existing.lines || []).some(l => num(l.discount)) && body.lines.every(l => l.discount === undefined)
}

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
  existing: StoredAmounts, body: AmountsBody,
): Record<string, unknown> {
  const rounds = documentRoundsLines(existing)
  const sameTerms = !!body.lines && termsOf(body.lines) === termsOf(existing.lines || [])
  // #1784: a discount of the whole document stays where the body does not speak of it, with its VAT while the lines stand.
  const whole = !body.lines || existing.type === 'cash_sale' ? NO_DISCOUNT
    : body.discountTotal !== undefined ? wholeOf(body, rounds)
      : { amount: wholeDiscountOf(existing), taxTotal: body.taxTotal ?? body.taxAmount ?? (sameTerms ? existing.taxTotal : undefined) }
  if (rounds && body.lines && existing.type !== 'cash_sale') {
    return { lines: body.lines.map(l => withLineAmounts(l, true)), ...roundedHeader(body.lines, body.exchangeRate || existing.exchangeRate, whole) }
  }
  const out: Record<string, unknown> = {}
  let total = body.total
  if (body.lines) {
    out.lines = body.lines.map(l => withLineAmounts(l, rounds))
    if (!sameTerms) {
      const reckoned = invoiceTotalsOf(body.lines, false, whole)
      const taxTotal = whole.amount ? reckoned.taxTotal : taxTotalOf(body)
      out.taxTotal = taxTotal
      // A total nobody sent cannot stay what it was: the base, the receipts' freeze and what is due all read it.
      if (total === undefined) {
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
