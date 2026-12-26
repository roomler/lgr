import ExcelJS from 'exceljs'
import { tmpdir } from 'os'
import { join } from 'path'
import { unlink } from 'fs/promises'
import { randomUUID } from 'crypto'
import { formatFixed } from 'config/price-precision'

export async function createWorkbook(): Promise<{ workbook: ExcelJS.stream.xlsx.WorkbookWriter; tmpFile: string }> {
  // ⚠ Never the clock alone: two exports in one millisecond shared a file, each writing over the other's rows, and the first to finish deleted it under the second.
  const tmpFile = join(tmpdir(), `lgr-export-${randomUUID()}.xlsx`)
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: tmpFile,
    useSharedStrings: false,
    // Without this the streaming writer silently drops every style — header fills, number
    // formats and borders never reached the produced workbooks.
    useStyles: true,
  })
  return { workbook, tmpFile }
}

/** Close and delete a workbook that will not be finished (its rows failed): no open stream, no file left behind. */
export async function abandonWorkbook(workbook: ExcelJS.stream.xlsx.WorkbookWriter, tmpFile: string): Promise<void> {
  await workbook.commit().catch(() => { /* the file is deleted next, and the caller rethrows the error that matters */ })
  await unlink(tmpFile).catch(() => { /* never written, or already gone */ })
}

export async function finalizeWorkbook(workbook: ExcelJS.stream.xlsx.WorkbookWriter, tmpFile: string): Promise<Buffer<ArrayBuffer>> {
  await workbook.commit()
  const buffer = await Bun.file(tmpFile).arrayBuffer()
  await unlink(tmpFile)
  return Buffer.from(buffer)
}

/**
 * Style the header row: bold black on the sheet's own background, separated from the data by a
 * hairline rule. Applied per cell across `columnCount` columns so the rule stops at the last
 * data column instead of running the full sheet width.
 */
export function styleHeaderRow(worksheet: ExcelJS.Worksheet, columnCount: number) {
  const headerRow = worksheet.getRow(1)
  for (let c = 1; c <= columnCount; c++) {
    const cell = headerRow.getCell(c)
    cell.font = { bold: true, color: { argb: HEADER_TEXT }, size: HEADER_SIZE }
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
    cell.border = { bottom: { style: 'medium', color: { argb: HEADER_RULE } } }
  }
  headerRow.commit()
}

// ── Shared cell styling for the invoicing sheets ──

/**
 * Cell kinds drive the number format and alignment, and keep amounts/dates real values
 * (not text) so a sheet stays sortable, filterable and summable in Excel.
 *
 * `price` is a unit price: four decimals at least (`12.5000`, `0.0472`), as every screen shows one (owner,
 * 2026-12-07), and up to the eight a price keeps (#1254: `0.00012345`). A `quantity` shows as many as it has,
 * up to eight too. `money` is an amount (a line's value, VAT, a total): two. Only the format differs;
 * the cell holds the figure as stored either way.
 */
export type CellType = 'text' | 'money' | 'price' | 'quantity' | 'percent' | 'int' | 'date'

export const NUM_FMT = {
  text: undefined,
  money: '#,##0.00',
  price: '#,##0.0000####',
  quantity: '#,##0.########',
  percent: '0.##"%"',
  int: '0',
  date: 'dd.mm.yyyy',
} satisfies Record<CellType, string | undefined>

/**
 * Excel treats the decimal point in a number format as a literal, so `#,##0.###` prints a
 * whole quantity as "1." — and as "1," wherever the comma is the decimal separator, which is
 * how the trailing commas got into the Bulgarian sheets. Whole values therefore get the
 * point-less variant of their format; fractional ones keep the full one.
 */
export function fmtForValue(type: Exclude<CellType, 'text'>, value: unknown): string
export function fmtForValue(type: CellType | undefined, value: unknown): string | undefined
export function fmtForValue(type: CellType | undefined, value: unknown): string | undefined {
  if (type !== 'quantity' && type !== 'percent') return NUM_FMT[type ?? 'text']
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n)) return NUM_FMT[type]
  return type === 'quantity' ? '#,##0' : '0"%"'
}

/** Everything but plain text is right-aligned, as on the printed form. */
export function alignFor(type: CellType | undefined): 'left' | 'right' | 'center' {
  if (!type || type === 'text') return 'left'
  if (type === 'date') return 'center'
  return 'right'
}

/** Amounts are written as numbers; a missing value stays empty rather than becoming 0. */
export function numOrBlank(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isNaN(n) ? null : n
}

export const HEADER_TEXT = 'FF000000'
export const HEADER_RULE = 'FF000000'
/** A point above the data font — bold alone is binary, so weight comes from size too. */
export const HEADER_SIZE = 12
/** Cell rule colour. Mid-grey and thin, so the table's own grid reads on screen and in print
 *  (a hairline in near-white all but disappeared, leaving the values floating). */
export const BORDER_COLOR = 'FFA6A6A6'
export const ZEBRA_FILL = 'FFF7F7F7'

/** The rule every data cell and card is boxed with. */
export const GRID_RULE = { style: 'thin' as const, color: { argb: BORDER_COLOR } }
export const GRID_BORDER = { top: GRID_RULE, bottom: GRID_RULE, left: GRID_RULE, right: GRID_RULE }

/**
 * The rule between two line items of a document's sheet (owner, 2026-12-14): dotted, in the grey
 * the printed document draws it in (`pdf/line-grid.ts`, `LINE_SEPARATOR`). It falls only between
 * two lines: the line table's heading band, its sides, the rule under its last line and the totals
 * beneath it keep theirs. The list and report exports are not documents and keep the grid.
 */
export const LINE_RULE = { style: 'dotted' as const, color: { argb: 'FF777777' } }

/** Whether a document's line row has another line above it and another below it: the edges `LINE_RULE` takes. */
export interface LineNeighbours { above: boolean; below: boolean }

/**
 * `border` with `LINE_RULE` on each edge the row shares with another line. ⚠ Both rows of such an
 * edge carry it, the upper one's bottom and the lower one's top: two cells that give one edge
 * different borders leave the viewer to pick one, and the grid's solid rule would win it back.
 */
export function lineBorder(border: Partial<ExcelJS.Borders>, at: LineNeighbours): Partial<ExcelJS.Borders> {
  return {
    ...border,
    ...(at.above ? { top: LINE_RULE } : {}),
    ...(at.below ? { bottom: LINE_RULE } : {}),
  }
}

/**
 * Heading band: bold black on the sheet's own background, closed by a hairline rule. Styled per
 * cell over `columnCount` columns so the rule stops at the last data column rather than running
 * the full sheet width.
 */
export function styleHeaderBand(row: any, columnCount: number, height = 30) {
  row.height = height
  for (let c = 1; c <= columnCount; c++) {
    const cell = row.getCell(c)
    cell.font = { bold: true, color: { argb: HEADER_TEXT }, size: HEADER_SIZE }
    // Wrapped labels keep long localized headers ("Дата на издаване") readable instead of
    // being clipped by the column width.
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
    // Sides ruled like the data below it, so the heading band closes the same grid.
    cell.border = { top: GRID_RULE, left: GRID_RULE, right: GRID_RULE, bottom: { style: 'medium', color: { argb: HEADER_RULE } } }
  }
}

/**
 * Per-cell data formatting. The streaming writer drops the `style` set on
 * `worksheet.columns`, so number formats and alignment have to be stamped on the cells —
 * otherwise amounts render unformatted and dates fall back to Excel's mm-dd-yy default.
 * A document's line row passes `line`: where it meets another line, the dotted `LINE_RULE`.
 */
export function styleDataCells(row: any, types: (CellType | undefined)[], zebra: boolean, line?: LineNeighbours) {
  types.forEach((type, i) => {
    const cell = row.getCell(i + 1)
    const fmt = fmtForValue(type, cell.value)
    if (fmt) cell.numFmt = fmt
    cell.alignment = { horizontal: alignFor(type), vertical: 'middle', wrapText: false }
    cell.border = line ? lineBorder(GRID_BORDER, line) : { ...GRID_BORDER }
    if (zebra) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ZEBRA_FILL } }
  })
}

/**
 * ExcelJS serialises a Date by its UTC instant, so a local-midnight date lands on the previous
 * day for any positive UTC offset (2026-03-01 00:00 CET → 28.02.2026 in the sheet). Re-anchor
 * the calendar day at UTC midnight so the exported day matches the document's date.
 */
export function toExcelDate(d: Date | string | undefined | null): Date | null {
  if (!d) return null
  const date = d instanceof Date ? d : new Date(d)
  if (Number.isNaN(date.getTime())) return null
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
}

/** An amount to the cent, a half away from zero, of its decimal value and never its float noise (`formatFixed`, #1420). */
export function formatCurrency(value: number): string {
  return formatFixed(Number(value) || 0, 2)
}

export function formatDate(date: Date): string {
  return date.toISOString().split('T')[0]
}
