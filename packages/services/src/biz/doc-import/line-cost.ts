/**
 * #1571: what one unit of a line cost, without VAT and in the org's currency. The one place that says it: for an article the
 * document creates and for one it finds, on a stock note, a deliveries export and a bill.
 *
 * ⚠ The printed „Цена" is not it. It stands before the line's discount, it may be for a hundred pieces, with VAT, or rounded
 * to a cent, and the document may be in leva. The line's VALUE is what was paid for the line:
 *   - on every layout read here it is without VAT and after the line's own discount („ТО");
 *   - a discount on the whole document stands outside it, unless the layout parser spread it already (`parse-table#settle`);
 *   - a few documents print it with VAT: then the lines add up to the total with VAT, not to the tax base.
 * The last two are told from the document's totals (`paidShares`).
 *
 * Import-pure.
 */
import { exchangeRateFor } from '../cash-register/mapping.js'
import { EUR_CHANGEOVER } from '../accounting-books/registry.js'
import { halfDigit, readText, sumParts } from './arithmetic-text.js'
import { netOfVat } from './document-discount.js'
import type { DocumentExtraction } from './types.js'

export interface PrintedLine {
  quantity: number
  /** As printed. Absent: the document prints none. */
  price?: number
  /** As printed. Null or absent: the document prints none. ⚠ 0 is a value only beside a price: the line is then free. */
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
 * value. Undefined: the document states neither, and a value of 0 with no price beside it states nothing. 0: it states that
 * the line is free. A price so small that the value is rounded to 0 is the cost.
 */
export function lineCost(l: PrintedLine, money: DocumentMoney = PLAIN): number | undefined {
  const quantity = Math.abs(l.quantity), price = Math.abs(l.price ?? 0)
  const value = l.value == null || !quantity ? null : Math.abs(l.value)
  if (!price && !(value === 0 ? l.price !== undefined : value)) return undefined
  const plain = value === null || Math.abs(quantity * price - value) <= CENT
  const unit = plain ? price : value / quantity
  if (money.share === 1 && money.rate === 1) return plain ? price : round6(unit)
  return round6(unit * money.share * money.rate)
}

type Item = NonNullable<DocumentExtraction['line_items']>[number]

/**
 * `DocumentMoney.share` of a stock note's lines. The bills' own is taken into their lines' net (`map-invoice.ts`). `unsure`:
 * the values may be with VAT, and the document does not print what would say it.
 */
export function paidShares(ext: DocumentExtraction, text?: string): { of: (l: Item) => number; unsure: boolean } {
  const all = (share: number, unsure = false) => ({ of: () => share, unsure })
  const lines = (ext.line_items ?? []).filter(l => Number(l.quantity))
  // A line without a value is worth its price, which is with VAT or without as its neighbours' values are.
  const values = lines.map(l => printedValue(l.total) ?? +(Number(l.quantity) * (Number(l.prices?.['Цена'] ?? l.unit_price) || 0)).toFixed(2))
  const total = values.reduce((s, v) => s + v, 0), sum = Math.abs(total)
  const gross = Math.abs(Number(ext.gross_total) || 0), vat = Math.abs(Number(ext.vat_total) || 0)
  const net = Math.abs(Number(ext.net_total) || 0) || (vat && gross ? +(gross - vat).toFixed(2) : 0)
  const slack = 0.05 + CENT * lines.length
  const withVat = !!sum && !!gross && Math.abs(sum - gross) <= slack
  if (!net) return all(1, withVat && ext.vat_total == null)
  if (!(sum - net > slack)) return all(1)
  if (withVat) {
    // Each line by its own rate, as a bill's; where the rates do not give the net, by the totals.
    const figures = lines.map((l, i) => ({ net: values[i]! * Math.sign(total), rate: Number(l.vat_rate ?? 20) }))
    if (netOfVat(figures, net, gross)) return { of: l => 1 / (1 + Number(l.vat_rate ?? 20) / 100), unsure: false }
    return all(net / sum, !Number(ext.net_total))
  }
  // An advance or a charge between the lines and the net is not what the goods cost less or more.
  return all(1 - (sumParts(readText(text ?? ''), sum, net, slack)?.discount ?? 0) / sum)
}

/** At a cost of 0: what the review asks before the commit, or what the commit's answer says of goods it has booked. */
const atZero = (booked: boolean) => (booked ? 'it was booked at a cost of 0' : 'it will be booked at a cost of 0, VERIFY before committing')

/** The review's sentence of goods that come in and nobody states a price of. */
export const noCostWarning = (text: string, booked = false): string =>
  `"${text}": neither the document nor the article states a price — ${atZero(booked)}`

/** The same of goods the document says are free. */
export const freeLineWarning = (text: string, booked = false): string =>
  `"${text}": the document prints a value of 0 — ${atZero(booked)}`

/** The review's sentence of such a document. */
export const VAT_UNSURE = 'it is not certain that the document\'s prices are without VAT — VERIFY before committing'

/** A line's value as the document prints it, or null: a cell a reader found nothing in is not a value of 0. */
export const printedValue = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

/** Quantity × price and the value do not agree by more than rounding: a price is printed rounded, and the quantity multiplies that. */
export const misfits = (l: PrintedLine): boolean =>
  !!l.price && !!l.value && Math.abs(Math.abs(l.quantity * l.price) - Math.abs(l.value)) > 0.01 + Math.abs(l.quantity) * halfDigit(Math.abs(l.price)) + 1e-9

/** The review's sentence of such a line. The value is taken: a misread price is then no cost. */
export const misfitWarning = (text: string, l: PrintedLine): string =>
  `"${text}": quantity ${l.quantity} × price ${l.price} = ${Math.abs(l.quantity * l.price!).toFixed(2)} but the document prints ${l.value} — VERIFY before committing`

// ── #1602: goods that come in of an article that has an average cost ──

/** A cost as a sentence names it: to four decimals, a small one to six. */
const said = (cost: number) => +cost.toFixed(cost < 0.01 ? 6 : 4)

/** The review's sentence of a cost far from the average (`config/cost-jump`): said, not asked. The document stays selected. */
export const costJumpWarning = (text: string, cost: number, average: number): string =>
  `"${text}": the document's cost of ${said(cost)} is far from the average cost of ${said(average)} — it will move the average`

/** The same in the import's answer, of goods it has booked. */
export const costJumpBooked = (text: string, cost: number, average: number): string =>
  `"${text}": booked at ${said(cost)}, far from the average cost of ${said(average)} it had`

/** What a new version of a document in Files does to goods booked at the cost the version before it stated. */
export const costTakenBackWarning = (text: string, back: { quantity: number; cost: number }, comes: { quantity: number; cost: number }): string =>
  `"${text}": ${back.quantity} booked at ${said(back.cost)} go back, and ${comes.quantity} come in at ${said(comes.cost)}, as this version states`

/** The same where the version states no cost for certain any more. */
export const costGivenUpWarning = (text: string, back: { quantity: number; cost: number }, average: number): string =>
  `"${text}": ${back.quantity} booked at ${said(back.cost)} go back, and what comes in is booked at the average cost of ${said(average)}`

/** Goods an earlier version was booked with at the average, because its cost was not certain: this one's is not taken unasked. */
export const costNotTakenWarning = (text: string, booked: { quantity: number; cost: number }, cost: number): string =>
  `"${text}": ${booked.quantity} are booked at the average cost of ${said(booked.cost)}, not at the ${said(cost)} this version states`

/** An article in layers or at a standard cost: a new price of a document that is booked is not booked. */
export const costNotBookedWarning = (text: string, cost: number): string =>
  `"${text}": this version states a cost of ${said(cost)}, and an article costed this way keeps what it was booked at`

/** An article without an average: goods booked at a cost this version no longer states have none to be booked at instead. */
export const costStaysWarning = (text: string, booked: { quantity: number; cost: number }): string =>
  `"${text}": this version states no cost for certain, and the article has no average cost — ${booked.quantity} stay booked at ${said(booked.cost)}`

/** Said beside it where the goods were sold on since, at an average that cost had moved: what is left cannot give it back. */
export const averageOffWarning = (text: string): string =>
  `"${text}": goods were sold since at the old cost — the average cost cannot be put right by this, check it`

/** Why a document's cost does not move an average by itself. */
export type KeptBecause =
  | { why: 'free' }
  | { why: 'foreign'; currency: string; base: string }
  | { why: 'currency'; currency: string; cost: number }
  | { why: 'vat' | 'figures' | 'export'; cost: number }

function reasonOf(k: KeptBecause): string {
  switch (k.why) {
    case 'free': return 'the document prints a value of 0'
    case 'foreign': return `the document's price is in ${k.currency}, not in ${k.base}`
    case 'currency': return `it is not certain that the document's cost of ${said(k.cost)} is in ${k.currency}`
    case 'vat': return `it is not certain that the document's cost of ${said(k.cost)} is without VAT`
    case 'figures': return `the document's cost of ${said(k.cost)} does not follow from its price`
    case 'export': return `the cost of ${said(k.cost)} is an export's, not a delivery document's`
  }
}
export const averageKeptWarning = (text: string, average: number, because: KeptBecause): string =>
  `"${text}": ${reasonOf(because)} — the average cost of ${said(average)} is kept`

/** The sentence is of an average cost: to whom sees no costs it is told without its figures (`cost-view.ts`). */
export const ofAverage = (warning: string): boolean => /^"[\s\S]+": .*\bthe average cost of \S+ (?:— it will move the average|is kept|it had)$/.test(warning)

/** A review's sentence that the average is kept, of another average: a reconcile knows it without the document's own goods. */
export const keptAt = (warning: string, average: number): string | null =>
  (/ — the average cost of \S+ is kept$/.test(warning) ? warning.replace(/\S+ is kept$/, `${said(average)} is kept`) : null)

/** Such a sentence without a figure. */
export const withoutAverage = (warning: string): string => warning
  .replace(/^("[\s\S]+": )the document's cost of \S+ is far from the average cost of \S+ — it will move the average$/, "$1the document's cost is far from the article's average cost")
  .replace(/^("[\s\S]+": )booked at \S+, far from the average cost of \S+ it had$/, "$1booked at a cost far from the article's average cost")
  .replace(/^("[\s\S]+": \S+) booked at \S+ go back, and (\S+) come in at \S+, as this version states$/, '$1 go back, and $2 come in at the cost this version states')
  .replace(/^("[\s\S]+": \S+) booked at \S+ go back, and what comes in is booked at the average cost of \S+$/, '$1 go back, and what comes in is booked at the average cost')
  .replace(/^("[\s\S]+": \S+) are booked at the average cost of \S+, not at the \S+ this version states$/, '$1 are booked at the average cost, not at the one this version states')
  .replace(/^("[\s\S]+": )this version states a cost of \S+, and an article costed this way keeps what it was booked at$/, '$1this version states another cost, and an article costed this way keeps what it was booked at')
  .replace(/^("[\s\S]+": this version states no cost for certain, and the article has no average cost — \S+ stay booked at) \S+$/, '$1 the cost they came in at')
  .replace(/^("[\s\S]+": ).+ — the average cost of \S+ is kept$/, "$1the article's average cost is kept")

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
 *
 * ⚠ From the changeover on nothing is turned from leva: documents in euro still print leva, beside the euro or in the
 * company's capital. One that states leva all the same is taken as it stands, and a person is asked.
 */
export function documentCurrency(stated: string | null | undefined, text: string | undefined, base: string, date?: string | null): DocumentCurrency {
  const said = String(stated ?? '').trim().toUpperCase(), own = { currency: base, rate: 1 }
  const lev = LEV.test(text ?? ''), euro = EURO.test(text ?? '')
  const inLeva = !!date && /^\d{4}-/.test(date) && date < EUR_CHANGEOVER
  if (!said) {
    if (base !== 'EUR' || !lev || euro) return own
    return inLeva ? { currency: 'BGN', rate: exchangeRateFor('BGN', base)! } : { ...own, unsure: true }
  }
  if (said === base) return own
  const rate = exchangeRateFor(said, base)
  if (rate === null) return { currency: said, rate: 1, foreign: true }
  if (said === 'BGN' && !inLeva) return lev || !text?.trim() ? { ...own, unsure: true } : own
  const [seen, other] = said === 'BGN' ? [lev, euro] : [euro, lev]
  if (seen || !text?.trim()) return { currency: said, rate, ...(seen && other ? { unsure: true } : {}) }
  return { ...own, ...(other ? {} : { unsure: true }) }
}

/** The review's sentence of a line whose price is in such a currency, or null. `ui-shared/docWarningText` says it in the reader's language. */
export function currencyWarning(text: string, money: DocumentCurrency, base: string): string | null {
  if (money.foreign) return `"${text}": the document's price is in ${money.currency}, not in ${base} — VERIFY before committing`
  return money.unsure ? `"${text}": it is not certain that the document's price is in ${money.currency}, as it was read — VERIFY before committing` : null
}

/** The same of a bill, said once of the whole of it. */
export function billCurrencyWarning(money: DocumentCurrency, base: string): string | null {
  if (money.foreign) return `the document's prices are in ${money.currency}, not in ${base} — VERIFY before committing`
  return money.unsure ? `it is not certain that the document's prices are in ${money.currency}, as they were read — VERIFY before committing` : null
}
