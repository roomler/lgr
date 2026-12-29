/**
 * A document line's money as the document forms compute it (`web/src/modules/invoicing/… document-payload.ts`), and, since #573,
 * as the server stores a cash sale entered in the back office. A cash sale's line amounts are the proportions its
 * total is shared out by per VAT rate (`grossByRate`), on its receipt and in the VAT it books, so they are the
 * server's to compute: they used to be whatever the request carried.
 *
 * Import-pure: the forms and the server both read it.
 */
import { fullPrecision, lineNet, roundCents } from './pos-totals'
import { documentRoundsLines } from './line-rounding'

/** What a line is sold on. Anything a form field can hold: blank or not a number counts as 0. */
export interface LineTerms {
  quantity?: unknown
  unitPrice?: unknown
  discount?: unknown
  taxRate?: unknown
}

export interface LineAmounts {
  net: number
  discountAmount: number
  taxable: number
  taxAmount: number
  total: number
}

const num = (v: unknown): number => {
  if (typeof v === 'number') return isNaN(v) ? 0 : v
  const n = Number(v)
  return isNaN(n) ? 0 : n
}


/**
 * Per-line raw (unrounded) amounts.
 * - discount-aware (sales invoice, the quotes — proforma, offer — credit and debit notes): taxable =
 *   net − net·discount%, then tax.
 * - non-discount (a purchase invoice's line without one): legacy expressions reproduced exactly
 *   (`qty·price·rate/100` and `qty·price·(1 + rate/100)`).
 * - `rounds` (#1537, `config/line-rounding`): the net, the discount and the taxable are to the cent, and the VAT and
 *   the gross stand on that taxable, unrounded.
 */
export function lineAmounts(l: LineTerms, hasDiscount: boolean, rounds = false): LineAmounts {
  if (rounds) {
    const { base, discount, net: taxable } = lineNet(num(l.quantity), num(l.unitPrice), hasDiscount ? num(l.discount) : 0, true)
    const taxAmount = taxable * (num(l.taxRate) / 100)
    return { net: base, discountAmount: discount, taxable, taxAmount, total: taxable + taxAmount }
  }
  const net = num(l.quantity) * num(l.unitPrice)
  if (hasDiscount) {
    const discountAmount = net * (num(l.discount) / 100)
    const taxable = net - discountAmount
    const taxAmount = taxable * (num(l.taxRate) / 100)
    return { net, discountAmount, taxable, taxAmount, total: taxable + taxAmount }
  }
  const taxAmount = net * num(l.taxRate) / 100
  return { net, discountAmount: 0, taxable: net, taxAmount, total: net * (1 + num(l.taxRate) / 100) }
}

/**
 * Whether a document's lines come off their discount, as its form computes them: the one rule the forms
 * (`web/…/document-form/configs.ts`, `line.hasDiscount`) and every print read (owner, 2026-12-12). Every
 * form does, a cash sale's since 2026-12-13 (owner: a discount on a cash sale, toggled as on an invoice), a purchase
 * invoice's since #1784 (`discountOnLine`). A document without a type is a sales invoice, as the printed form reads one. Null for a
 * kind no form computes (a till's storno, a payment's receipt and its storno): its page shows the amounts it stores.
 */
export function lineHasDiscount(type: string | null | undefined): boolean | null {
  switch (type || 'invoice') {
    case 'invoice': case 'cash_sale': case 'proforma': case 'offer': case 'credit_note': case 'debit_note': return true
    default: return null
  }
}

/** A purchase invoice: its lines come off a discount only where one is given (`discountOnLine`). */
export const isPurchaseInvoice = (doc: { type?: string | null; direction?: string | null }): boolean =>
  (doc.type || 'invoice') === 'invoice' && doc.direction === 'incoming'

/**
 * Whether this line is reckoned with a discount (`lineAmounts`). ⚠ A purchase invoice's line without one keeps the
 * expressions it always had: the two differ in the last digits, and a bill without a discount is what it was (#1784).
 */
export const discountOnLine = (l: LineTerms, hasDiscount: boolean, whereGiven: boolean): boolean =>
  hasDiscount && (!whereGiven || num(l.discount) !== 0)

/** A line's NET (its taxable value) and its GROSS, to the cent. */
export interface LineFigures {
  net: number
  gross: number
}

/** To the cent, half away from zero (`roundCents`, the till's), and never -0. */
const cents = (v: number): number => roundCents(v) || 0

/** The rules a stored document's lines are read by: its form's (`lineHasDiscount`), and whether they are rounded (#1537). */
export interface LineDocument {
  type?: string | null
  direction?: string | null
  roundsLines?: unknown
}

/**
 * A line's figures as its document's page shows them and every print of the document prints them (owner, 2026-12-12):
 * the line's own terms, each to the cent on its own. Never the stored gross less the stored VAT: each of those was
 * rounded on its own, and their difference can sit a cent off the line's net (1 × 1.2143 at 20 %: 1.46 − 0.24 = 1.22,
 * where the line's net is 1.21).
 */
export function lineFigures(l: LineTerms, hasDiscount: boolean, rounds = false): LineFigures {
  const a = lineAmounts(l, hasDiscount, rounds)
  return { net: cents(a.taxable), gross: cents(rounds ? fullPrecision(a.total) : a.total) }
}

/** A line's net, VAT and gross at full precision: what a page rounds only as it shows them (#1368). */
export interface LineMoney {
  net: number
  tax: number
  gross: number
}

/**
 * A stored document's line at full precision (owner, 2026-12-18, #1368: a line keeps its precision, and only a display
 * rounds it): its terms by its form's rule (`lineHasDiscount`), so a line stored rounded before shows what it is worth
 * (1 × 20.513 at 20 % stored 24.61, and is 24.6156). A kind no form computes has what it stores, its gross
 * `lineTotal` and its VAT.
 */
export function documentLineAmounts(
  l: LineTerms & { lineTotal?: unknown; taxAmount?: unknown },
  doc: LineDocument,
): LineMoney {
  const hasDiscount = lineHasDiscount(doc.type)
  if (hasDiscount !== null) {
    const a = lineAmounts(l, discountOnLine(l, hasDiscount, isPurchaseInvoice(doc)), documentRoundsLines(doc))
    return { net: fullPrecision(a.taxable), tax: fullPrecision(a.taxAmount), gross: fullPrecision(a.total) }
  }
  const gross = num(l.lineTotal)
  const tax = num(l.taxAmount)
  return { net: fullPrecision(gross - tax), tax, gross }
}

/**
 * A stored document's line as every print shows it: `lineFigures` by its form's rule (`lineHasDiscount`). A kind no form
 * computes shows what it stores, its gross `lineTotal` and that less its VAT, as its page does.
 */
export function documentLineFigures(
  l: LineTerms & { lineTotal?: unknown; taxAmount?: unknown },
  doc: LineDocument,
): LineFigures {
  const a = documentLineAmounts(l, doc)
  return { net: cents(a.net), gross: cents(a.gross) }
}

/**
 * #573 — a back-office cash sale's line as the server stores it: its VAT and its gross `lineTotal`, at full precision
 * (owner, 2026-12-18, #1368: a line keeps its precision, and only a display rounds it). The cash-sale form sends these
 * very amounts (`document-payload.ts`). A line's discount (the form's since 2026-12-13) comes off the way the
 * discount-aware forms take it, so the line's gross is the money its terms ask for.
 */
export function cashSaleLineAmounts(l: LineTerms, rounds = false): { taxAmount: number; lineTotal: number } {
  const a = lineAmounts(l, num(l.discount) !== 0, rounds)
  return { taxAmount: fullPrecision(a.taxAmount), lineTotal: fullPrecision(a.total) }
}
