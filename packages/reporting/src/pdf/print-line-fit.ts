import { evaluateRenderedPage } from './base.pdf.js'
import { PAGE_SIDE_MARGIN } from './page-margins.js'
import { PRINT_LINE_STEPS, packBands, type PrintLinePlan } from './print-line-table.js'

/**
 * Which page and type a document's `lineColumns` table prints on (2026-12-10), measured in the Chrome that prints it.
 *
 * ⚠ Nothing may be wider than the page: Chrome prints a page whose content is wider shrunk, ALL of it. The grid's
 * columns can be many (a bill with its article columns and every price level is thirty), and a fitted column cannot
 * give up width, so the plan is chosen by measuring, never by counting columns:
 *   1. each step of `PRINT_LINE_STEPS` in turn (upright 8.5pt, landscape 8.5pt, 7pt, 6pt), the first whose every line
 *      table is no wider than the page AND leaves the description `DESCRIPTION_MIN_MM`;
 *   2. none does: the last step, with the columns after the line number and the description split into bands, a
 *      table each, packed from the widths measured there, every band measured again (a band that does not fit gives
 *      its last column to the next one).
 * A selection that fits upright, as the usual ones do, costs one measurement before the print.
 *
 * The widths are the fonts': Chrome on Windows falls back to Arial, the server prints in DejaVu Sans, which is wider.
 * Measuring where the PDF is made is what keeps the two from disagreeing.
 */

/** The description keeps at least this much of the line: narrower, a name wraps a few letters a line. */
export const DESCRIPTION_MIN_MM = 30

const PX_PER_MM = 96 / 25.4

/** The width an A4 page leaves between the side margins, in mm. */
export function printableWidthMm(landscape: boolean): number {
  return (landscape ? 297 : 210) - 2 * parseFloat(PAGE_SIDE_MARGIN)
}

/** Every line table on the page (two copies print two; bands one each): its width and its heading cells' widths, px. */
const MEASURE = `(() => ({
  body: document.body.getBoundingClientRect().width,
  tables: [...document.querySelectorAll('table.lines')].map((t) => ({
    width: t.getBoundingClientRect().width,
    cols: [...t.querySelectorAll('thead th')].map((th) => th.getBoundingClientRect().width),
  })),
}))()`

interface Measured {
  body: number
  tables: { width: number; cols: number[] }[]
}

/** The page built for one plan: what `buildInvoiceHtml` returns for it. */
export type PlannedPage = (plan: PrintLinePlan) => { html: string; css: string }

/** The page laid out at the width it prints at. Retried as `markdownToPdf` retries a render: a Chrome that died is replaced. */
async function measure(page: PlannedPage, plan: PrintLinePlan): Promise<Measured> {
  const { html, css } = page(plan)
  const options = { css: `${css}\nbody { width: ${printableWidthMm(plan.landscape)}mm !important; }` }
  for (let attempt = 1; ; attempt++) {
    try {
      return await evaluateRenderedPage<Measured>(html, options, MEASURE)
    } catch (err) {
      if (attempt >= 3) throw err
      await new Promise((r) => setTimeout(r, 250 * attempt))
    }
  }
}

/** Whether a measured table fits: no wider than the page, and its description keeps its minimum. */
export function tableFits(table: { width: number; cols: number[] }, bodyPx: number): boolean {
  return table.width <= bodyPx + 0.5 && (table.cols[1] ?? 0) >= DESCRIPTION_MIN_MM * PX_PER_MM - 0.5
}

/**
 * The plan for a table whose columns after the line number and the description are `keys` (in print order), measured
 * on `page`. The returned plan is the one that was measured to fit, except a band plan's last resort: a band of a
 * single column is printed whatever it measured (it cannot be split further).
 */
export async function fitPrintLinePlan(page: PlannedPage, keys: readonly string[]): Promise<PrintLinePlan> {
  let measured: Measured | undefined
  for (const step of PRINT_LINE_STEPS) {
    measured = await measure(page, step)
    if (measured.tables.every((t) => tableFits(t, measured!.body))) return step
  }
  const last = PRINT_LINE_STEPS[PRINT_LINE_STEPS.length - 1]
  const first = measured!.tables[0]
  if (!first) return last
  const capacity = measured!.body - (first.cols[0] ?? 0) - DESCRIPTION_MIN_MM * PX_PER_MM
  let bands = packBands(keys, first.cols.slice(2), capacity)
  for (let tries = 0; tries <= keys.length; tries++) {
    const plan: PrintLinePlan = { ...last, bands }
    const m = await measure(page, plan)
    // The bands print once per copy: band b of every copy is table b, b + n, …
    const failing = bands.findIndex((_, b) => m.tables.some((t, i) => i % bands.length === b && !tableFits(t, m.body)))
    if (failing < 0 || bands[failing].length < 2) return plan
    const moved = bands[failing][bands[failing].length - 1]
    bands = bands.flatMap((band, b) => (b === failing ? [band.slice(0, -1)] : b === failing + 1 ? [[moved, ...band]] : [band]))
    if (failing === bands.length - 1) bands.push([moved])
  }
  return { ...last, bands }
}
