/**
 * #1571: what one unit of a line cost, without VAT and in the org's currency. The one place that says it: for an article the
 * document creates and for one it finds, on a stock note, a deliveries export and a bill.
 *
 * ⚠ The printed „Цена" is not it. It stands before the line's discount, it may be for a hundred pieces, with VAT, or rounded
 * to a cent, and the document may be in leva. The line's VALUE is what was paid for the line:
 *   - on every layout read here it is without VAT and after the line's own discount („ТО");
 *   - a discount on the whole document stands outside it, unless the layout parser spread it already (`parse-table#settle`);
 *   - a few documents print it with VAT: then the lines add up to the total with VAT, not to the tax base.
 * The last two are told from the document's totals (`paidShare`).
 *
 * Import-pure.
 */
import { exchangeRateFor } from '../cash-register/mapping.js'
import { EUR_CHANGEOVER } from '../accounting-books/registry.js'
import { halfDigit, readText, sumParts } from './arithmetic-text.js'
import type { DocumentExtraction } from './types.js'

export interface PrintedLine {
  quantity: number
  /** As printed; 0 or absent: the document prints none. */
  price?: number
  /** As printed. Null or absent: the document prints none. ⚠ 0 is a value: the line is free. */
  value?: number | null
}

/** What turns this document's figures into the org's net money. */
export interface DocumentMoney {
  /** Of the lines' value, the part that was paid without VAT: 1 on nearly every document. */
  share: number
  /** One unit of the document's currency in the org's. */
  rate: number
}
const PLAIN: DocumentMoney = { share: 1, rate: 1 }

const CENT = 0.005 + 1e-9
const round6 = (n: number) => +n.toFixed(6)

/**
 * A price that gives the line's value to the cent is the cost as it stands, to its last digit; any other gives way to the
 * value. Undefined: the document states neither. 0: it states that the line is free.
 */
export function lineCost(l: PrintedLine, money: DocumentMoney = PLAIN): number | undefined {
  const quantity = Math.abs(l.quantity), price = Math.abs(l.price ?? 0)
  const value = l.value == null || !quantity ? null : Math.abs(l.value)
  if (value === 0) return 0
  if (value === null && !price) return undefined
  const plain = value === null || Math.abs(quantity * price - value) <= CENT
  const unit = plain ? price : value / quantity
  if (money.share === 1 && money.rate === 1) return plain ? price : round6(unit)
  return round6(unit * money.share * money.rate)
}

/** `DocumentMoney.share` of a stock note. The bills' own is taken into their lines' net (`map-invoice.ts`). */
export function paidShare(ext: DocumentExtraction, text?: string): number {
  const lines = (ext.line_items ?? []).filter(l => Number(l.quantity))
  if (!ext.net_total || !lines.length || lines.some(l => l.total == null)) return 1
  const sum = Math.abs(lines.reduce((s, l) => s + Number(l.total), 0)), net = Math.abs(Number(ext.net_total))
  const slack = 0.05 + CENT * lines.length
  if (!(sum - net > slack)) return 1
  if (ext.gross_total && Math.abs(sum - Math.abs(Number(ext.gross_total))) <= slack) return net / sum
  // An advance or a charge between the lines and the net is not what the goods cost less or more.
  return 1 - (sumParts(readText(text ?? ''), sum, net, slack)?.discount ?? 0) / sum
}

/** A line's value as the document prints it, or null: a cell a reader found nothing in is not a value of 0. */
export const printedValue = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

/** Quantity × price and the value do not agree by more than rounding: a price is printed rounded, and the quantity multiplies that. */
export const misfits = (l: PrintedLine): boolean =>
  !!l.price && !!l.value && Math.abs(Math.abs(l.quantity * l.price) - Math.abs(l.value)) > 0.01 + Math.abs(l.quantity) * halfDigit(Math.abs(l.price)) + 1e-9

/** The review's sentence of such a line. The value is taken: a misread price is then no cost. */
export const misfitWarning = (text: string, l: PrintedLine): string =>
  `"${text}": quantity ${l.quantity} × price ${l.price} = ${Math.abs(l.quantity * l.price!).toFixed(2)} but the document prints ${l.value} — VERIFY before committing`

const LEV = /(?<!\p{L})(?:лв|лева|bgn)(?!\p{L})/iu
const EURO = /€|(?<!\p{L})(?:eur|euro|евро)(?!\p{L})/iu

export interface DocumentCurrency {
  currency: string
  /** One unit of it in the org's currency; 1 where no rate is known (`foreign`). */
  rate: number
  /** Neither the org's own nor one the fixed rate turns into it. Its figures are taken as they stand, never in silence. */
  foreign?: boolean
  /** What the reader says of the currency and what the text shows do not agree. */
  unsure?: boolean
}

/**
 * ⚠ `stated` is a reader's word, and a model may name the lev from the language of the page: taken at its word it would book
 * half the cost. So the fixed rate is used where the text shows leva too. A document that names no currency is in the
 * org's, as it always was taken; one from before the changeover that prints only leva is in leva.
 */
export function documentCurrency(stated: string | null | undefined, text: string | undefined, base: string, date?: string | null): DocumentCurrency {
  const said = String(stated ?? '').trim().toUpperCase(), own = { currency: base, rate: 1 }
  const lev = LEV.test(text ?? ''), euro = EURO.test(text ?? '')
  if (!said) {
    if (base !== 'EUR' || !lev || euro) return own
    return date && /^\d{4}-/.test(date) && date < EUR_CHANGEOVER ? { currency: 'BGN', rate: exchangeRateFor('BGN', base)! } : { ...own, unsure: true }
  }
  if (said === base) return own
  const rate = exchangeRateFor(said, base)
  if (rate === null) return { currency: said, rate: 1, foreign: true }
  const [seen, other] = said === 'BGN' ? [lev, euro] : [euro, lev]
  if (seen || !text?.trim()) return { currency: said, rate, ...(seen && other ? { unsure: true } : {}) }
  return { ...own, ...(other ? {} : { unsure: true }) }
}

/** The review's sentence of a line whose price is in such a currency, or null. `ui-shared/docWarningText` says it in the reader's language. */
export function currencyWarning(text: string, money: DocumentCurrency, base: string): string | null {
  if (money.foreign) return `"${text}": the document's price is in ${money.currency}, not in ${base} — VERIFY before committing`
  return money.unsure ? `"${text}": it is not certain that the document's price is in ${money.currency}, as it was read — VERIFY before committing` : null
}
