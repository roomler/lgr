import { markdownToPdf, escHtml as esc, fmtDate, currencyMark, flattenHtml } from './base.pdf.js'
import { logoTitleRow, LOGO_CSS } from './logo.js'
import { GRID_CELL_PADDING_X, GRID_FIT_CLASS, LINE_GRID_CSS } from './line-grid.js'
import { pageMargin } from './page-margins.js'
import { tierLabel } from 'config/price-tiers'
import { productCredit } from '../product-credit.js'
import { stockReceiptI18n } from '../stock-receipt.i18n.js'
import { unitLabel } from '../unit.i18n.js'

/**
 * „Складова разписка" — the goods a supplier bill booked into stock, printed from the bill.
 *
 * One section per receipt movement the bill booked (a bill whose lines go to two warehouses books
 * two), each on its own page: the title, the movement's number and date, its warehouse, the bill
 * it came with — OUR bill, by its number and date — which price the sheet shows, the received lines
 * with that price and the two signature lines. There is no supplier block and no supplier invoice
 * number on it: it records what came into which warehouse, not who invoiced it.
 *
 * It is the sheet the people in the warehouse price the goods from (owner, 2026-11-15). So the
 * price column is the level the person printing chose (`config/stock-receipt-price`), named above
 * the lines, and the sheet carries no total: it had one, „Общо без ДДС", which the owner had
 * removed as not needed. The currency, which only the total showed, stands beside the price's name.
 *
 * Since 2026-12-10 (owner: "add and sort multiple prices") the person printing may choose several
 * levels, in an order. One level prints the sheet above, byte for byte. Several print a price list
 * for the shelf: one price column per level, in that order, each headed by the level's name, and
 * NO value column. A value beside every price would double the money columns, and Chrome prints a
 * line wider than the page by shrinking the whole page (`.claude/rules/reporting.md`). More levels
 * than an upright page holds turn it on its side, and more than that print in smaller type
 * (`priceListPage`).
 *
 * Its own CSS, as the companion documents have theirs (`companion-doc.pdf.ts`); the invoice
 * layout (`invoice.pdf.ts`) is frozen and is not shared. What every document form does share is
 * the page's side margins (`page-margins.ts`) and the line grid's edges, column sizing and gutter
 * (`line-grid.ts`).
 */

export interface StockReceiptLine {
  name: string
  /** The canonical unit code (`pcs`); printed as the locale's abbreviation. */
  unit?: string
  quantity: number
  /**
   * The article's price at each level the sheet shows, in the order of `StockReceiptData.prices`.
   * Null where it has none at a level: that price prints a dash (and on a one-level sheet the value
   * beside it), never another level's figure.
   */
  unitPrices: Array<number | null>
}

/**
 * Which price the sheet shows: the selling price, a slot of the catalogue by its STORED name (drawn
 * by its label), or `booked`, what each line was booked at.
 */
export type StockReceiptPrice = { kind: 'selling' } | { kind: 'booked' } | { kind: 'tier'; tier: string }

export interface StockReceiptSection {
  /** The receipt movement's number (SM-…). */
  number: string
  /** The day the goods were booked. */
  date: Date | string
  warehouse: string
  lines: StockReceiptLine[]
}

export interface StockReceiptData {
  sections: StockReceiptSection[]
  /**
   * The bill the goods came with: OUR number and date. A draft's number is marked as such. Absent on the receipt of a
   * movement no bill booked (owner, 2026-12-07), which prints no bill row.
   */
  bill?: { number: string; date: Date | string; draft?: boolean }
  /** A movement's own receipt: the warehouse the goods came from (a transfer's source), when the movement names one. */
  from?: { name: string; external?: boolean }
  /**
   * „Приел": who received the goods, by the name they carry now (`config/document-signers`): the bill's creator, or
   * the movement's on a receipt no bill booked. The line stays blank without one.
   */
  receivedBy?: string
  /** Which prices the lines carry, one column each and in this order; the sheet names them. At least one. */
  prices: StockReceiptPrice[]
  /**
   * What each price is in, in the order of `prices`: the org's currency for a price level, the
   * receipts' own for `booked` (a bill written in another currency books its own prices). The sheet
   * marks the currency once when they agree, and each level's when they do not.
   */
  currencies: string[]
  /** The issuing org's letterhead logo; falls back to the bundled asset when absent. */
  logo?: string
  /** Bottom-of-page issuer line above the rule, as on the invoice and the companion forms. */
  footerText?: string
  locale?: string
}

function round2(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100
}

/** Quantities print without trailing zeros ("16", "2.5"), as on the invoice form. */
function fmtQty(q: unknown): string {
  const n = Number(q ?? 0)
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)))
}

/**
 * A unit price to four decimals, always („12.5000"): a fastener's 0.0472 is not 0.05, and every
 * screen shows a price so (owner, 2026-12-07). The value beside it is an amount: two (`fmtMoney`).
 */
function fmtPrice(v: unknown): string {
  return (Number(v) || 0).toFixed(4)
}

function fmtMoney(v: unknown): string {
  return round2(Number(v)).toFixed(2)
}

/** The value of one line as printed: quantity × price, to the cent. */
function lineAmount(l: StockReceiptLine, price: number | null | undefined): number {
  return round2(Number(l.quantity || 0) * Number(price || 0))
}

/** What a line with no price at the sheet's level prints, in its price and in its value. */
const NO_PRICE = '—'

function hasPrice(price: number | null | undefined): price is number {
  return price !== null && price !== undefined && Number.isFinite(Number(price))
}

/** A price as its cell prints it: four decimals, or the dash. */
function priceCell(price: number | null | undefined): string {
  return hasPrice(price) ? fmtPrice(price) : NO_PRICE
}

/** The sheet's own type size, in points: its line table's, and a price list's up to `PRICE_LIST_STEPS[1]`. */
const SHEET_PT = 9

/**
 * The page and the type of a price list, by its number of levels: the first step that holds them.
 * Each price column is as wide as its widest figure or the longest word of its heading, plus a
 * gutter, and the name takes what is left. Measured in Chrome in DejaVu Sans, the face the server
 * prints in, with a figure in the hundreds in every column and the widest headings first, in every
 * language (`unit/pdf-page-layout.test.ts`): the line never runs past the page and the name keeps
 * room to read. Every level there is (15) is what a role that sees them all can pick.
 */
export const PRICE_LIST_STEPS: ReadonlyArray<{ upTo: number; landscape: boolean; typePt: number }> = [
  { upTo: 5, landscape: false, typePt: SHEET_PT },
  { upTo: 9, landscape: true, typePt: SHEET_PT },
  { upTo: 12, landscape: true, typePt: 7 },
  { upTo: Infinity, landscape: true, typePt: 6 },
]

/** The page a price list of `levels` columns prints on (`PRICE_LIST_STEPS`). */
export function priceListPage(levels: number): { landscape: boolean; typePt: number } {
  const step = PRICE_LIST_STEPS.find((s) => levels <= s.upTo) ?? PRICE_LIST_STEPS[PRICE_LIST_STEPS.length - 1]!
  return { landscape: step.landscape, typePt: step.typePt }
}

/**
 * Several prices: the headings are the levels' names, which wrap between their words (a figure
 * never does), so a column is as wide as its widest figure or its longest word, and the line table
 * takes its step's type.
 * NB this is a template literal: no backticks in these comments.
 */
const priceListCss = (typePt: number) => `
  table.lines.prices { font-size: ${typePt}pt; }
  table.lines thead th.c-level { white-space: normal; text-align: right; }
`

/**
 * md-to-pdf renders through github-markdown-css, which boxes tables in borders, stripes rows and
 * caps the body width. Everything below therefore resets those defaults explicitly rather than
 * relying on the cascade.
 */
const CSS = `
  ${LOGO_CSS}
  body { font-family: "DejaVu Sans", "Liberation Sans", Arial, sans-serif; font-size: 9.5pt;
    color: #000; max-width: none; padding: 0 0 14mm 0; margin: 0; }
  table { border-collapse: collapse; border: 0; display: table; width: 100%; margin: 0; }
  table tr, table tbody tr, table tbody tr:nth-child(2n) { background: transparent; border: 0; }
  table td, table th { border: 0; }
  table.top-bar, div.title-row { margin-bottom: 14px; }
  /* The spacer and the meta cell are equal, so the title sits centred on the page. */
  table.top-bar td.side-cell { width: 27%; }
  table.top-bar td.title-cell { text-align: center; vertical-align: top; width: 46%; }
  table.top-bar td.meta-cell { vertical-align: top; width: 27%; }
  h1.doc-title { font-size: 15pt; font-weight: 700; margin: 0; letter-spacing: .3px; line-height: 1.25; }
  table.meta { font-size: 9pt; width: auto; margin-left: auto; }
  table.meta td { padding: 0 0 1px 0; white-space: nowrap; }
  table.meta td.k { text-align: right; padding-right: 10px; }
  table.meta td.v { text-align: right; font-weight: 700; }
  table.info { margin-bottom: 14px; font-size: 9pt; width: auto; }
  table.info td { padding: 1px 0; vertical-align: top; }
  table.info td.k { padding-right: 10px; white-space: nowrap; }
  table.info td.v { font-weight: 700; }
  table.lines { font-size: 9pt; }
  table.lines thead th { border-bottom: 1px solid #000; border-top: 1px solid #000;
    padding: 4px ${GRID_CELL_PADDING_X}; font-weight: 700; background: #f2f2f2; }
  table.lines tbody td { padding: 3px ${GRID_CELL_PADDING_X}; vertical-align: top; }
  table.lines tbody tr:last-child td { border-bottom: 1px solid #000; }
  ${LINE_GRID_CSS}
  /* Every column but the name is fitted to its contents (line-grid.ts); the heading over the
     line numbers sits flush left with them. */
  table.lines .c-no { text-align: left; }
  table.lines .c-unit { text-align: center; }
  table.lines .c-qty, table.lines .c-price, table.lines .c-amount { text-align: right; }
  table.signatures { margin-top: 34px; font-size: 9pt; page-break-inside: avoid; }
  table.signatures td { width: 50%; vertical-align: top; padding: 2px 0 0 0; }
  table.signatures td.sig-line { padding-top: 16px; }
  .sig-rule { display: inline-block; min-width: 200px; border-bottom: 1px dotted #000; }
  /* Each receipt is a document of its own: it starts on a fresh page. */
  .section-break { page-break-before: always; break-before: page; }
  /* Chrome repeats fixed-position boxes on every printed page; body padding reserves the space. */
  .page-foot { position: fixed; left: 0; right: 0; bottom: 0; border-top: 1px solid #000;
    padding-top: 3px; font-size: 7.5pt; color: #000; display: flex; justify-content: space-between; gap: 8px; }
  .page-foot .credit { white-space: nowrap; }
`

/**
 * Build the page body. Exported so the layout can be asserted (and previewed) without launching
 * Chromium; `generateStockReceiptPDF` is the only production caller.
 */
export function buildStockReceiptHtml(data: StockReceiptData): { html: string; css: string; landscape: boolean } {
  const i18n = stockReceiptI18n(data.locale)
  const L = i18n.label
  const H = i18n.header
  const title = `<h1 class="doc-title">${esc(i18n.title)}</h1>`
  // One level: the sheet as it always was. Several: a price list, one column per level and no value column.
  const single = data.prices.length === 1
  const page = single ? { landscape: false, typePt: SHEET_PT } : priceListPage(data.prices.length)

  const bill = data.bill
  const billRow = bill
    ? `<tr><td class="k">${esc(L.bill)}:</td><td class="v">№ ${esc(bill.number)} ${esc(L.of)} ${fmtDate(bill.date)}${bill.draft ? ` (${esc(L.draft)})` : ''}</td></tr>`
    : ''
  const fromRow = data.from?.name
    ? `<tr><td class="k">${esc(L.from)}:</td><td class="v">${esc(data.from.name)}${data.from.external ? ` (${esc(L.external)})` : ''}</td></tr>`
    : ''
  const receiver = data.receivedBy?.trim() ? ` ${esc(data.receivedBy.trim())}` : ''
  // Which prices the lines carry, by the names the dialog offered them under, in order, and what they are in: the
  // currency once when they agree, else after each level.
  const names = data.prices.map((p) => (p.kind === 'tier' ? tierLabel(p.tier, data.locale) : i18n.price[p.kind]))
  const marks = data.prices.map((_, k) => currencyMark(data.currencies[k]))
  const named = (name: string, mark: string) => `${esc(name)}${mark ? ` (${esc(mark)})` : ''}`
  const priceRef = marks.every((m) => m === marks[0])
    ? named(names.join(', '), marks[0] ?? '')
    : names.map((name, k) => named(name, marks[k] ?? '')).join(', ')

  const fit = GRID_FIT_CLASS
  // The price columns' headings and a line's cells: one level's price and value, or a price per level.
  const priceHeads = single
    ? `<th class="c-price ${fit}">${esc(H.unitPrice)}</th>
            <th class="c-amount ${fit}">${esc(H.amount)}</th>`
    : names.map((name) => `<th class="c-price c-level ${fit}">${esc(name)}</th>`).join('\n')
  const priceCells = (l: StockReceiptLine) => single
    ? `<td class="c-price ${fit}">${priceCell(l.unitPrices[0])}</td>
        <td class="c-amount ${fit}">${hasPrice(l.unitPrices[0]) ? fmtMoney(lineAmount(l, l.unitPrices[0])) : NO_PRICE}</td>`
    : data.prices.map((_, k) => `<td class="c-price ${fit}">${priceCell(l.unitPrices[k])}</td>`).join('\n')
  const section = (s: StockReceiptSection) => {
    const rows = s.lines.map((l, i) => `
      <tr>
        <td class="c-no ${fit}">${i + 1}</td>
        <td>${esc(l.name)}</td>
        <td class="c-unit ${fit}">${esc(unitLabel(l.unit, data.locale))}</td>
        <td class="c-qty ${fit}">${fmtQty(l.quantity)}</td>
        ${priceCells(l)}
      </tr>`).join('')
    const meta = `
            <table class="meta">
              <tr><td class="k">${esc(L.number)}:</td><td class="v">${esc(s.number)}</td></tr>
              <tr><td class="k">${esc(L.date)}:</td><td class="v">${fmtDate(s.date)}</td></tr>
            </table>`
    // The letterhead, the title and the number/date block share one line (`logoTitleRow`). Without a logo the title
    // line is the one it always was.
    const topBar = logoTitleRow({ logo: data.logo, title, meta }) ?? `
      <table class="top-bar">
        <tr>
          <td class="side-cell"></td>
          <td class="title-cell">${title}</td>
          <td class="meta-cell">${meta}
          </td>
        </tr>
      </table>`
    return `
      ${topBar}
      <table class="info">
        <tr><td class="k">${esc(L.warehouse)}:</td><td class="v">${esc(s.warehouse)}</td></tr>
        ${fromRow}${billRow}
        <tr><td class="k">${esc(single ? L.price : L.prices)}:</td><td class="v">${priceRef}</td></tr>
      </table>
      <table class="${single ? 'lines' : 'lines prices'}">
        <thead>
          <tr>
            <th class="c-no ${fit}">${esc(H.lineNo)}</th>
            <th>${esc(H.name)}</th>
            <th class="c-unit ${fit}">${esc(H.unit)}</th>
            <th class="c-qty ${fit}">${esc(H.quantity)}</th>
            ${priceHeads}
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <table class="signatures">
        <tr>
          <td>${esc(L.handedOverBy)}:</td>
          <td>${esc(L.receivedBy)}:${receiver}</td>
        </tr>
        <tr>
          <td class="sig-line">${esc(L.signature)}: <span class="sig-rule"></span></td>
          <td class="sig-line">${esc(L.signature)}: <span class="sig-rule"></span></td>
        </tr>
      </table>`
  }

  const html = `
${data.sections.map(section).join('\n<div class="section-break"></div>\n')}
<div class="page-foot"><span>${esc(data.footerText || '')}</span><span class="credit">${esc(productCredit(data.locale))}</span></div>
`

  return { html: flattenHtml(html), css: single ? CSS : `${CSS}${priceListCss(page.typePt)}`, landscape: page.landscape }
}

/** The stock receipt's page: its own top and bottom, the shared sides (page-margins.ts). */
export const STOCK_RECEIPT_MARGIN = pageMargin('14mm', '14mm')

/** Render the receipts of `buildStockReceiptHtml` to an A4 PDF, one receipt per page (or more). */
export async function generateStockReceiptPDF(data: StockReceiptData): Promise<Buffer<ArrayBuffer> | undefined> {
  const { html, css, landscape } = buildStockReceiptHtml(data)
  return markdownToPdf(html, {
    css,
    margin: STOCK_RECEIPT_MARGIN,
    // A price list of more levels than an upright page holds prints on the page turned on its side.
    ...(landscape ? { landscape } : {}),
    // The form paints its own `.page-foot` (issuer line + software credit).
    defaultFooter: false,
  })
}
