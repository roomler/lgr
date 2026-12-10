import { escHtml as esc } from './base.pdf.js'
import { GRID_FIT_CLASS } from './line-grid.js'
import { printLineColumns, type PrintLineColumn, type PrintLineSpec } from '../print-line-columns.js'

export type { PrintLineSpec }

/**
 * The invoice form's line table when the request names the grid's columns (`lineColumns`, 2026-12-10). The legacy
 * table (`invoice.pdf.ts#LINE_COLS`) is untouched: a request without `lineColumns` prints byte for byte as before.
 *
 * The grid rules hold (`line-grid.ts`): every column but the description fitted to its widest entry, the description
 * wraps. Two more, because the grid's columns can hold what the legacy ones never did:
 *   - ⚠ A code, a warehouse, a category or a type is TEXT of any length: as a fitted column, an unbroken 60-character
 *     code would make the grid wider than the page, and Chrome then prints the whole page shrunk. Such a column is as
 *     wide as its widest entry up to `VALUE_CAP_EM`, and its text wraps past that, anywhere if it must.
 *   - A heading wider than `HEADING_CAP_EM` wraps between its words („Продажна цена"), never inside one: a bill's
 *     product columns are headed in words longer than their figures.
 * Both caps are in em, so a smaller type (`PrintLinePlan.fontPt`) narrows them with everything else.
 * An inline block keeps a figure column's heading aligned as the column is.
 *
 * Which page and type the table gets is measured, never guessed: `print-line-fit.ts`.
 */

const VALUE_CAP_EM = 10
const HEADING_CAP_EM = 8

/**
 * Where the table prints: upright or landscape, in what type, and, when even the smallest step cannot hold every
 * column side by side, in bands: one table per band, stacked, each with the line number and the description and then
 * the next columns in the order given.
 */
export interface PrintLinePlan {
  landscape: boolean
  /** The line table's type size, pt. The rest of the form keeps its own. */
  fontPt: number
  /** The keys after the line number and the description, band by band. Unset: one table with all of them. */
  bands?: string[][]
}

/**
 * The steps, tried in this order: the first whose table fits is printed (`print-line-fit.ts`). The first is the
 * form's own look; the stock receipt's price list turns the same way (upright, then landscape, then smaller type).
 */
export const PRINT_LINE_STEPS: readonly PrintLinePlan[] = [
  { landscape: false, fontPt: 8.5 },
  { landscape: true, fontPt: 8.5 },
  { landscape: true, fontPt: 7 },
  { landscape: true, fontPt: 6 },
]

/** The table's class for a type size: `pt-8-5`. */
const sizeClass = (pt: number) => `pt-${String(pt).replace('.', '-')}`

export const PRINT_LINE_CSS = `
  table.lines .cap { display: inline-block; vertical-align: top; width: max-content; max-width: ${VALUE_CAP_EM}em;
    white-space: normal; overflow-wrap: anywhere; }
  table.lines th .cap { max-width: ${HEADING_CAP_EM}em; min-width: min-content; overflow-wrap: normal; }
  ${[...new Set(PRINT_LINE_STEPS.map((s) => s.fontPt))].map((pt) => `table.lines.${sizeClass(pt)} { font-size: ${pt}pt; }`).join('\n  ')}
  table.lines + table.lines { margin-top: 10px; }
`

function sizing(c: PrintLineColumn): string {
  return c.size === 'desc' ? 'desc' : GRID_FIT_CLASS
}

/** A cell's content: wrapped in the cap where its column may wrap. */
function content(text: string, capped: boolean): string {
  return capped && text ? `<span class="cap">${esc(text)}</span>` : esc(text)
}

function tableHtml(cols: readonly PrintLineColumn[], lines: readonly any[], fontPt: number): string {
  const headCells = cols.map((c) => {
    // The legacy form centres the Име heading over its left-aligned values.
    const align = c.key === 'description' ? 'center' : c.align
    return `<th class="a-${align} ${sizing(c)}">${content(c.heading, c.size !== 'desc')}</th>`
  }).join('')
  const bodyRows = lines.map((line, i) => {
    const cells = cols.map((c) => `<td class="a-${c.align} ${sizing(c)}">${content(c.text(line, i), c.size === 'capped')}</td>`).join('')
    return `<tr>${cells}</tr>`
  }).join('')
  return `
    <table class="lines ${sizeClass(fontPt)}">
      <thead><tr>${headCells}</tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>`
}

/** The keys the table prints after the line number and the description, in print order: what a band plan splits. */
export function bandableKeys(spec: PrintLineSpec, locale?: string): string[] {
  return printLineColumns(spec, locale).slice(2).map((c) => c.key)
}

export function printLineTableHtml(lines: readonly any[], spec: PrintLineSpec, locale?: string, plan: PrintLinePlan = PRINT_LINE_STEPS[0]): string {
  // `printLineColumns` always opens with the line number and the description: every band repeats both.
  const [lineNo, description, ...rest] = printLineColumns(spec, locale)
  const bands = plan.bands
    ? plan.bands.map((keys) => keys.flatMap((key) => rest.filter((c) => c.key === key)))
    : [rest]
  return bands.map((band) => tableHtml([lineNo, description, ...band], lines, plan.fontPt)).join('')
}

/**
 * The keys split into bands, in order, each band as many as `capacityPx` holds side by side (a key wider than that
 * still gets a band of its own). `widthsPx` are the keys' columns as measured, in the same order.
 */
export function packBands(keys: readonly string[], widthsPx: readonly number[], capacityPx: number): string[][] {
  const bands: string[][] = []
  let band: string[] = []
  let used = 0
  keys.forEach((key, i) => {
    const width = widthsPx[i] ?? 0
    if (band.length && used + width > capacityPx) {
      bands.push(band)
      band = []
      used = 0
    }
    band.push(key)
    used += width
  })
  if (band.length) bands.push(band)
  return bands
}
