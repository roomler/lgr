import { markdownToPdf, escHtml as esc, fmtDate, currencyMark, flattenHtml } from './base.pdf.js'
import { logoTitleRow, LOGO_CSS } from './logo.js'
import { GRID_CELL_PADDING_X, GRID_FIT_CLASS, LINE_GRID_CSS } from './line-grid.js'
import { pageMargin } from './page-margins.js'
import { formatPriceText, formatQtyText } from 'config/price-precision'
import { tierLabel } from 'config/price-tiers'
import { productCredit } from '../product-credit.js'
import { stockMovementI18n, stockMovementTitleKind, type StockMovementDocumentKind, type StockMovementI18n } from '../stock-movement.i18n.js'
import { unitLabel } from '../unit.i18n.js'

/**
 * A stock movement as a printed document: what moved, from which warehouse to which, on which day.
 *
 * It goes with the goods, and on a transfer to the people on the other side: a warehouse that is
 * another site's is marked „(външен)", because nothing was booked on it here. The title follows the
 * type: a receipt is a „Стокова разписка", a transfer a „Складова разписка", and any other type
 * prints under a general title with a row that names the type as the screens do.
 *
 * Since 2026-12-10 (owner) it is THE stock document: „Print Stock Movement" on a movement and on a
 * bill, which prints each receipt it booked as this document, one per page (the bill's „Складова
 * разписка" of 2026-11-15 is folded in). The person printing chooses the prices, none or several in
 * an order (`config/stock-receipt-price`):
 *   - NONE prints the sheet as it always was, byte for byte: the movement e-mail attaches it and it
 *     leaves the org (`unit/stock-movement-sheet-pin.test.ts`). What only a print by a session adds,
 *     the row of the document that booked the movement and the receiver's name, it adds only when
 *     given;
 *   - ONE prints a price column and a value column (quantity × price), the level named above the
 *     lines with its currency. No total: the receipt sheet had one, „Общо без ДДС", which the owner
 *     had removed as not needed;
 *   - SEVERAL print a price list for the shelf: one price column per level, in that order, each
 *     headed by the level's name, and no value column. A value beside every price would double the
 *     money columns, and Chrome prints a line wider than the page by shrinking the whole page
 *     (`.claude/rules/reporting.md`). More levels than an upright page holds turn it on its side,
 *     and more than that print in smaller type (`priceListPage`).
 * A selling or slot price is the article's price when the movement happened, as the movement keeps
 * it; one that keeps none (a draft) prints the catalogue's of the print day. Whenever that day is
 * not the movement's own, the sheet says which it is („Цени към").
 *
 * Its own CSS, as every document form has (`companion-doc.pdf.ts`); the invoice layout
 * (`invoice.pdf.ts`) is frozen and is not shared. What the forms share is the page's side margins
 * (`page-margins.ts`), the line grid's edges, column sizing and gutter (`line-grid.ts`), the logo
 * and the page foot.
 */

/** The note is cut at this many characters: it is a remark on the sheet, not a second page. */
export const STOCK_MOVEMENT_NOTE_MAX = 500

export interface StockMovementLine {
  name: string
  /** The canonical unit code (`pcs`); printed as the locale's abbreviation. */
  unit?: string
  quantity: number
  /**
   * The article's price at each level of `StockMovementData.prices`, in their order. Null where it
   * has none at a level: that price prints a dash (and on a one-level sheet the value beside it),
   * never another level's figure. Absent on a sheet without prices.
   */
  unitPrices?: Array<number | null>
}

export interface StockMovementWarehouse {
  name: string
  /** Another site's warehouse: its stock is not kept, and was not changed, here. */
  external?: boolean
}

/**
 * Which price a column shows: the selling price, a slot of the catalogue by its STORED name (drawn
 * by its label), or `booked`, the line's own price, named by the word the movement takes for it
 * (`config/stock-receipt-price#bookedPriceWord`: what goods that came in were booked at, else what
 * they left a warehouse at).
 */
export type StockMovementPrice = { kind: 'selling' } | { kind: 'tier'; tier: string } | { kind: 'booked'; word?: 'in' | 'out' }

/** The document that booked the movement (`invoiceId`): OUR number and date, a draft's marked so. */
export interface StockMovementDocument {
  kind: StockMovementDocumentKind
  number: string
  date: Date | string
  draft?: boolean
}

export interface StockMovementData {
  /** The movement's number (SM-…). */
  number: string
  date: Date | string
  /** `receipt`, `transfer`, `dispatch`, …: what the title and the type row are drawn from. */
  type: string
  /** Not booked yet: said beside the number. */
  draft?: boolean
  from?: StockMovementWarehouse | null
  to?: StockMovementWarehouse | null
  /** The supplier, the customer or whoever else the movement names. */
  partner?: string
  /** The document that booked the movement, printed only when the session printing it may see it. */
  document?: StockMovementDocument | null
  /** The source document the movement was booked from. */
  reference?: string
  note?: string
  lines: StockMovementLine[]
  /**
   * Which prices the lines carry, one column each and in this order; the sheet names them. None (or
   * absent): the sheet prints no price.
   */
  prices?: StockMovementPrice[]
  /**
   * What each price is in, in the order of `prices`. The sheet marks the currency once when they
   * agree, and each level's when they do not.
   */
  currencies?: string[]
  /**
   * When the selling and slot prices were taken: the movement's own (`at`, its snapshot), or `live`,
   * the catalogue's at print time. „Цени към <day>" prints when one of those levels is on the sheet
   * and the day is not the movement's own, and always for `live`.
   */
  pricesTaken?: { at: Date | string; live?: boolean } | null
  /**
   * „Приел": who received the goods, by the name they carry now (`config/document-signers`). The line
   * stays blank without one.
   */
  receivedBy?: string
  /** The issuing org's letterhead logo; falls back to the bundled asset when absent. */
  logo?: string
  /** Bottom-of-page issuer line above the rule, as on the invoice and the companion forms. */
  footerText?: string
  locale?: string
}

function round2(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100
}

/** Quantities print without trailing zeros ("16", "2.5"), as on the invoice form, up to eight decimals. */
function fmtQty(q: unknown): string {
  return formatQtyText(Number(q ?? 0))
}

/**
 * A unit price to four decimals at least („12.5000"): a fastener's 0.0472 is not 0.05, and every
 * screen shows a price so (owner, 2026-12-07); up to the eight a price keeps („0.00012345", #1254).
 * The value beside it is an amount: two (`fmtMoney`).
 */
function fmtPrice(v: unknown): string {
  return formatPriceText(Number(v) || 0)
}

function fmtMoney(v: unknown): string {
  return round2(Number(v)).toFixed(2)
}

/** What a line with no price at a level prints, in its price and in its value. */
const NO_PRICE = '—'

function hasPrice(price: number | null | undefined): price is number {
  return price !== null && price !== undefined && Number.isFinite(Number(price))
}

/** A price as its cell prints it: four decimals, or the dash. */
function priceCell(price: number | null | undefined): string {
  return hasPrice(price) ? fmtPrice(price) : NO_PRICE
}

/** The value of one line as printed: quantity × price, to the cent. */
function lineAmount(l: StockMovementLine, price: number): number {
  return round2(Number(l.quantity || 0) * price)
}

/** The note as it prints: trimmed, and cut where it would start to run the sheet. */
export function stockMovementNote(note: unknown): string {
  const text = String(note ?? '').trim()
  return text.length > STOCK_MOVEMENT_NOTE_MAX ? `${text.slice(0, STOCK_MOVEMENT_NOTE_MAX).trimEnd()}…` : text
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
  /* A note is prose: it wraps, at normal weight. */
  table.info td.v.note { font-weight: 400; }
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
  table.lines .c-qty { text-align: right; }
  table.signatures { margin-top: 34px; font-size: 9pt; page-break-inside: avoid; }
  table.signatures td { width: 50%; vertical-align: top; padding: 2px 0 0 0; }
  table.signatures td.sig-line { padding-top: 16px; }
  .sig-rule { display: inline-block; min-width: 200px; border-bottom: 1px dotted #000; }
  /* Chrome repeats fixed-position boxes on every printed page; body padding reserves the space. */
  .page-foot { position: fixed; left: 0; right: 0; bottom: 0; border-top: 1px solid #000;
    padding-top: 3px; font-size: 7.5pt; color: #000; display: flex; justify-content: space-between; gap: 8px; }
  .page-foot .credit { white-space: nowrap; }
`

/**
 * What only a sheet with prices, or of several movements, adds to the stylesheet: a sheet without
 * either keeps the one above, byte for byte.
 * NB these are template literals: no backticks in these comments.
 */
const PRICE_CSS = `
  table.lines .c-price, table.lines .c-amount { text-align: right; }
`
/**
 * Several prices: the headings are the levels' names, which wrap between their words (a figure
 * never does), so a column is as wide as its widest figure or its longest word, and the line table
 * takes its step's type.
 */
const priceListCss = (typePt: number) => `
  table.lines.prices { font-size: ${typePt}pt; }
  table.lines thead th.c-level { white-space: normal; text-align: right; }
`
/** Each movement is a document of its own: it starts on a fresh page. */
const SECTION_CSS = `
  .section-break { page-break-before: always; break-before: page; }
`

/** A level's name on the sheet: the screens' name of the selling price, a slot's label, or the word `booked` takes. */
function priceName(p: StockMovementPrice, i18n: StockMovementI18n, locale?: string): string {
  if (p.kind === 'tier') return tierLabel(p.tier, locale)
  if (p.kind === 'booked') return p.word === 'out' ? i18n.price.discharged : i18n.price.booked
  return i18n.price.selling
}

/** The prices of a sheet: how many, whether one (a price and a value) or a price list, and the page it takes. */
function sheetPrices(data: StockMovementData) {
  const prices = data.prices ?? []
  const single = prices.length === 1
  const page = prices.length > 1 ? priceListPage(prices.length) : { landscape: false, typePt: SHEET_PT }
  return { prices, single, list: prices.length > 1, page }
}

/** One movement's page, from the top bar to the signatures; the page foot is the document's, once. */
function movementPage(data: StockMovementData): string {
  const i18n = stockMovementI18n(data.locale)
  const L = i18n.label
  const H = i18n.header
  const kind = stockMovementTitleKind(data.type)
  const { prices, single, list } = sheetPrices(data)

  const warehouse = (w?: StockMovementWarehouse | null) =>
    w?.name ? `${esc(String(w.name).replace(/\s+/g, ' ').trim())}${w.external ? ` (${esc(L.external)})` : ''}` : ''
  const info = (label: string, value: string, cls = '') =>
    value ? `<tr><td class="k">${esc(label)}:</td><td class="v${cls ? ` ${cls}` : ''}">${value}</td></tr>` : ''
  /** One line of text: the page is handed to a Markdown renderer, where a line break inside a cell ends the table. */
  const oneLine = (v: unknown) => esc(String(v ?? '').replace(/\s+/g, ' ').trim())
  // The note keeps the line breaks it was typed with, as breaks: never as new lines in the page's source.
  const note = stockMovementNote(data.note).split(/\r?\n/).map(l => esc(l.trim())).filter(Boolean).join('<br>')

  const doc = data.document
  const document = doc?.number
    ? info(i18n.document[doc.kind] || i18n.document.other, `№ ${oneLine(doc.number)} ${esc(L.of)} ${fmtDate(doc.date)}${doc.draft ? ` (${esc(L.draft)})` : ''}`)
    : ''
  // Which prices the lines carry, by the names the dialog offered them under, in order, and what they are in: the
  // currency once when they agree, else after each level.
  const names = prices.map((p) => priceName(p, i18n, data.locale))
  const marks = prices.map((_, k) => currencyMark(data.currencies?.[k]))
  const named = (name: string, mark: string) => `${esc(name)}${mark ? ` (${esc(mark)})` : ''}`
  const priceRef = !prices.length
    ? ''
    : marks.every((m) => m === marks[0])
      ? named(names.join(', '), marks[0] ?? '')
      : names.map((name, k) => named(name, marks[k] ?? '')).join(', ')
  // „Цени към": the day the selling and slot prices are of, when it is not the movement's own (or they are the
  // catalogue's at print time). `booked` is the movement's own figure, of its own day.
  const taken = data.pricesTaken
  const asOf = taken && prices.some((p) => p.kind !== 'booked') && (taken.live || fmtDate(taken.at) !== fmtDate(data.date))
    ? fmtDate(taken.at)
    : ''

  const infoRows = [
    // The general title does not say what kind of movement this is: the row does.
    kind === 'other' ? info(L.type, oneLine(i18n.type[data.type] || data.type)) : '',
    info(L.fromWarehouse, warehouse(data.from)),
    info(L.toWarehouse, warehouse(data.to)),
    info(L.partner, oneLine(data.partner)),
    document,
    info(L.reference, oneLine(data.reference)),
    info(single ? L.price : L.prices, priceRef),
    info(L.pricesAsOf, asOf),
    info(L.note, note, 'note'),
  ].join('')

  const fit = GRID_FIT_CLASS
  // The price columns' headings and a line's cells: one level's price and value, or a price per level.
  const priceHeads = single
    ? `<th class="c-price ${fit}">${esc(H.unitPrice)}</th>
            <th class="c-amount ${fit}">${esc(H.amount)}</th>`
    : names.map((name) => `<th class="c-price c-level ${fit}">${esc(name)}</th>`).join('\n')
  const priceCells = (l: StockMovementLine) => {
    if (!prices.length) return ''
    const at = (k: number) => l.unitPrices?.[k]
    const first = at(0)
    return single
      ? `<td class="c-price ${fit}">${priceCell(first)}</td>
        <td class="c-amount ${fit}">${hasPrice(first) ? fmtMoney(lineAmount(l, first)) : NO_PRICE}</td>`
      : prices.map((_, k) => `<td class="c-price ${fit}">${priceCell(at(k))}</td>`).join('\n')
  }
  const rows = data.lines.map((l, i) => `
      <tr>
        <td class="c-no ${fit}">${i + 1}</td>
        <td>${oneLine(l.name)}</td>
        <td class="c-unit ${fit}">${esc(unitLabel(l.unit, data.locale))}</td>
        <td class="c-qty ${fit}">${fmtQty(l.quantity)}</td>
        ${priceCells(l)}
      </tr>`).join('')

  const title = `<h1 class="doc-title">${esc(i18n.title[kind])}</h1>`
  const meta = `
            <table class="meta">
              <tr><td class="k">${esc(L.number)}:</td><td class="v">${esc(data.number)}${data.draft ? ` (${esc(L.draft)})` : ''}</td></tr>
              <tr><td class="k">${esc(L.date)}:</td><td class="v">${fmtDate(data.date)}</td></tr>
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
  const receiver = data.receivedBy?.trim() ? ` ${esc(data.receivedBy.trim())}` : ''

  return `
      ${topBar}
      ${infoRows ? `<table class="info">${infoRows}</table>` : ''}
      <table class="${list ? 'lines prices' : 'lines'}">
        <thead>
          <tr>
            <th class="c-no ${fit}">${esc(H.lineNo)}</th>
            <th>${esc(H.name)}</th>
            <th class="c-unit ${fit}">${esc(H.unit)}</th>
            <th class="c-qty ${fit}">${esc(H.quantity)}</th>
            ${prices.length ? priceHeads : ''}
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

/**
 * Several movements as one document, each on its own page (a bill that booked its goods into two
 * warehouses), all at the same prices. The page foot is the first one's: they are one org's. Exported
 * so the layout can be asserted (and previewed) without launching Chromium; `generateStockMovementPDF`
 * is the only production caller.
 */
export function buildStockMovementsHtml(sheets: StockMovementData[]): { html: string; css: string; landscape: boolean } {
  const first = sheets[0]
  if (!first) throw new Error('A stock movement document prints at least one movement')
  const { prices, list, page } = sheetPrices(first)

  const html = `
${sheets.map(movementPage).join('\n<div class="section-break"></div>\n')}
<div class="page-foot"><span>${esc(first.footerText || '')}</span><span class="credit">${esc(productCredit(first.locale))}</span></div>
`
  const css = [
    CSS,
    prices.length ? PRICE_CSS : '',
    list ? priceListCss(page.typePt) : '',
    sheets.length > 1 ? SECTION_CSS : '',
  ].join('')
  return { html: flattenHtml(html), css, landscape: page.landscape }
}

/** One movement's document (`buildStockMovementsHtml`). */
export function buildStockMovementHtml(data: StockMovementData): { html: string; css: string; landscape: boolean } {
  return buildStockMovementsHtml([data])
}

/** The movement's page: its own top and bottom, the shared sides (page-margins.ts). */
export const STOCK_MOVEMENT_MARGIN = pageMargin('14mm', '14mm')

/** Render a movement, or several each on its own page (`buildStockMovementsHtml`), to an A4 PDF. */
export async function generateStockMovementPDF(data: StockMovementData | StockMovementData[]): Promise<Buffer<ArrayBuffer> | undefined> {
  const { html, css, landscape } = buildStockMovementsHtml(Array.isArray(data) ? data : [data])
  return markdownToPdf(html, {
    css,
    margin: STOCK_MOVEMENT_MARGIN,
    // A price list of more levels than an upright page holds prints on the page turned on its side.
    ...(landscape ? { landscape } : {}),
    // The form paints its own `.page-foot` (issuer line + software credit).
    defaultFooter: false,
  })
}
