/**
 * #1789: how much of an invoice's discount of the whole document a credit or debit note takes. A note for one piece of a
 * discounted bill took all of it (1.68 instead of 6.23).
 *
 * - **The share its lines bear.** The invoice's lines above zero bear its discount by their worth (`config/document-discount`),
 *   so a note takes as much of it as its lines of those articles are worth of them. A line the invoice does not have, and
 *   one below zero (an advance), bears none.
 * - **Together never more than the invoice's.** What its other notes of the same type took is off first, and the note that
 *   completes the invoice takes what is left, to the cent. A void note took nothing. A draft counts while it and this note
 *   fit into the invoice together: one nobody issued does not take the discount of a note over the whole invoice.
 * - **What the invoice's notes of the other type took back is there again** once its notes of this type are over more than
 *   the whole of it: credited whole, debited whole, and credited whole again.
 *
 * Pure: the form (`parts/party.ts`) keeps the amount at this until the person types their own.
 */
import { wholeDiscountOf, type DiscountedDocument, type DiscountedLine } from 'config/document-discount'
import { documentRate } from 'config/document-rate'
import { lineNet, roundMoney } from 'config/pos-totals'

/** `invoiceText`: the words the invoice had on a line of text, which the person may change on the note. */
type ArticleLine = DiscountedLine & { productId?: unknown; description?: string; invoiceText?: string }
type Money = { currency?: string; exchangeRate?: number }
type NotedDocument = DiscountedDocument<ArticleLine> & Money & { _id?: unknown; status?: string; relatedInvoiceId?: unknown }

/** An invoice's discount of the whole document, as its notes share it, in the invoice's currency. Kept with the form's fields. */
export interface InvoiceDiscount extends Money {
  whole: number
  /** What the lines that bear it are worth, and their articles. */
  worth: number
  articles: string[]
  /** What each other note of the invoice took, and what its lines are worth. */
  noted: { whole: number; worth: number; draft: boolean }[]
  /** The same of its notes of the other type that are issued. Not on a form kept before this was read. */
  again?: { whole: number; worth: number }[]
  /** The person typed an amount of their own: it stays. */
  own: boolean
}

const num = (v: unknown): number => Number(v) || 0
/** An article by its id, a line of text by its words on the invoice, else its own; '' for a blank row. */
const articleOf = (l: ArticleLine): string => {
  if (l.productId) return String(l.productId)
  const words = (l.description ?? '').trim()
  return (words && (l.invoiceText?.trim() || words)).toLowerCase()
}
const worthOf = (l: ArticleLine): number => Math.max(0, num(l.quantity) * num(l.unitPrice) * (1 - Math.min(num(l.discount), 100) / 100))
const sum = <T>(of: readonly T[], what: (x: T) => number): number => of.reduce((s, x) => s + what(x), 0)
const borneBy = (lines: readonly ArticleLine[], articles: readonly string[]): number =>
  sum(lines.filter(l => articles.includes(articleOf(l))), worthOf)

/** One unit of a note's currency in its invoice's. The two rates count only where the currencies differ. */
function inInvoiceMoney(note: Money, invoice: Money, baseCurrency: string | undefined): number {
  const of = (m: Money) => (m.currency || baseCurrency || 'EUR').toUpperCase()
  return of(note) === of(invoice) ? 1 : documentRate(note, baseCurrency) / documentRate(invoice, baseCurrency)
}

/** An invoice's notes, of the type of the one being written and of the other type. */
export interface InvoiceNotes {
  same: readonly NotedDocument[]
  other: readonly NotedDocument[]
}
export const NO_NOTES: InvoiceNotes = { same: [], other: [] }

/** What `invoice` has to share among its notes; null where it has no discount of the whole. `except`: the note being edited. */
export function invoiceDiscountOf(invoice: NotedDocument, { same, other }: InvoiceNotes, baseCurrency: string | undefined, except = ''): InvoiceDiscount | null {
  const whole = wholeDiscountOf(invoice)
  if (!whole) return null
  const bearing = (invoice.lines ?? []).filter(l => articleOf(l) && worthOf(l) > 0)
  const articles = [...new Set(bearing.map(articleOf))]
  const stands = (n: NotedDocument) => String(n.relatedInvoiceId ?? '') === String(invoice._id ?? '') && String(n._id ?? '') !== except
    && n.status !== 'voided' && n.status !== 'cancelled'
  const took = (n: NotedDocument) => {
    const rate = inInvoiceMoney(n, invoice, baseCurrency)
    return { whole: wholeDiscountOf(n) * rate, worth: borneBy(n.lines ?? [], articles) * rate }
  }
  return {
    whole, worth: sum(bearing, worthOf), articles, currency: invoice.currency, exchangeRate: invoice.exchangeRate, own: false,
    noted: same.filter(stands).map(n => ({ ...took(n), draft: n.status === 'draft' })),
    again: other.filter(n => stands(n) && n.status !== 'draft').map(took),
  }
}

/** The part of the invoice's discount a note with these lines takes, in the note's currency. */
export function noteShareOf(invoice: InvoiceDiscount, lines: readonly ArticleLine[], rounds: boolean, note: Money, baseCurrency: string | undefined): number {
  const rate = inInvoiceMoney(note, invoice, baseCurrency)
  const worth = borneBy(lines, invoice.articles) * rate
  if (!(worth > 0) || !(invoice.worth > 0)) return 0
  // Prices turned into another currency are rounded, so their sum is the invoice's only nearly.
  const near = invoice.worth * (rate === 1 ? 1e-9 : 1e-3)
  const together = (parts: InvoiceDiscount['noted']) => worth + sum(parts, n => n.worth)
  const before = together(invoice.noted) <= invoice.worth + near ? invoice.noted : invoice.noted.filter(n => !n.draft)
  const again = together(before) > invoice.worth + near ? invoice.again ?? [] : []
  const left = Math.min(invoice.whole, Math.max(0, invoice.whole - sum(before, n => n.whole) + sum(again, n => n.whole)))
  const share = together(before) - sum(again, n => n.worth) >= invoice.worth - near ? left : Math.min(left, (invoice.whole * worth) / invoice.worth)

  // Never more than the note's own lines, and only what the server reads back as one (`computeTotals`).
  const filled = lines.filter(articleOf)
  const each = filled.map(l => lineNet(num(l.quantity), num(l.unitPrice), num(l.discount), rounds))
  const own = roundMoney(sum(each, l => l.discount))
  const net = roundMoney(sum(each, l => l.base)) - own
  const off = Math.min(roundMoney(share / rate), Math.max(0, roundMoney(net)))
  return wholeDiscountOf({ lines: filled, roundsLines: rounds, discountTotal: roundMoney(own + off), taxTotal: 0, total: net - off })
}
