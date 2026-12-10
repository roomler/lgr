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
 *     wide as its widest entry up to `VALUE_CAP_MM`, and its text wraps past that, anywhere if it must.
 *   - A heading wider than `HEADING_CAP_MM` wraps between its words („Продажна цена"), never inside one: a bill's
 *     product columns are headed in words longer than their figures.
 * An inline block keeps a figure column's heading aligned as the column is.
 */

const VALUE_CAP_MM = 30
const HEADING_CAP_MM = 24

export const PRINT_LINE_CSS = `
  table.lines .cap { display: inline-block; vertical-align: top; width: max-content; max-width: ${VALUE_CAP_MM}mm;
    white-space: normal; overflow-wrap: anywhere; }
  table.lines th .cap { max-width: ${HEADING_CAP_MM}mm; min-width: min-content; overflow-wrap: normal; }
`

function sizing(c: PrintLineColumn): string {
  return c.size === 'desc' ? 'desc' : GRID_FIT_CLASS
}

/** A cell's content: wrapped in the cap where its column may wrap. */
function content(text: string, capped: boolean): string {
  return capped && text ? `<span class="cap">${esc(text)}</span>` : esc(text)
}

export function printLineTableHtml(lines: readonly any[], spec: PrintLineSpec, locale?: string): string {
  const cols = printLineColumns(spec, locale)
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
    <table class="lines">
      <thead><tr>${headCells}</tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>`
}
