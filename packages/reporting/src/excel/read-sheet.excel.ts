import { Readable } from 'stream'
import ExcelJS from 'exceljs'

/**
 * The first worksheet of an .xlsx, as plain values: what an import reads (the Products import, #1225).
 *
 * Read with exceljs's streaming reader, so a sheet is not held as exceljs's cell objects, only as the values, where that
 * reader reads it right; else read whole (`damaged`): a large file with Cyrillic text in practice, which costs ~450 MB
 * at its peak for an Export of 25,000 articles and 24 columns, and as long as the stream (1.6 s; #1225, measured). A
 * cell comes out as a string, a number, a boolean or a Date; a formula as its result; rich text and a hyperlink as
 * their text; an error, and an empty cell, as null.
 */

export type SheetValue = string | number | boolean | Date | null

export interface SheetRow {
  /** The row's number in the sheet (1-based), as Excel shows it. */
  number: number
  /** Its cells from column A, 0-based. */
  cells: SheetValue[]
}

export interface SheetRead {
  rows: SheetRow[]
  /** Rows the sheet has beyond `maxRows` (read and counted, not kept). */
  more: number
}

function plain(value: unknown): SheetValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Date) return value
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>
    if (Array.isArray(v.richText)) return v.richText.map((part: { text?: unknown } | null) => String(part?.text ?? '')).join('')
    if ('formula' in v || 'sharedFormula' in v) return plain(v.result)
    if ('text' in v) return plain(v.text)
    if ('error' in v) return null
  }
  return null
}

/** The first worksheet's rows that hold anything, up to `maxRows` of them. */
export async function readFirstSheet(bytes: Uint8Array, opts: { maxRows: number }): Promise<SheetRead> {
  // An .xlsx is a zip: anything else is refused here, before the reader takes it for a workbook with no sheet.
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) throw new Error('Not an .xlsx workbook')
  try {
    const streamed = await streamFirstSheet(bytes, opts)
    if (!damaged(streamed)) return streamed
  } catch {
    // The streaming reader needs the workbook's parts in the order Excel and the Export write them; a file written
    // in another order (exceljs's own non-streaming writer puts the workbook after its sheets) is read whole.
  }
  return loadFirstSheet(bytes, opts)
}

/**
 * ⚠ exceljs 4.4.0's streaming reader decodes each piece of a part's XML on its own (`lib/utils/parse-sax.js`: a
 * `TextDecoder` without `stream: true`), and the inflated pieces are cut every 16 KB whatever the text. A letter of two
 * bytes or more cut there comes out as two U+FFFD: in a Bulgarian Export of 25,000 articles, ~40 cells, units, codes and
 * category names among them, so an UNCHANGED file previewed six changes and three new categories (#1225, measured). A
 * correct decoding never makes U+FFFD, so a sheet that has one is read whole, which decodes every part at once. A file
 * whose own text holds U+FFFD is read twice, and right.
 */
function damaged(read: SheetRead): boolean {
  return read.rows.some((r) => r.cells.some((c) => typeof c === 'string' && c.includes('�')))
}

function rowOf(values: unknown, number: number): SheetRow | null {
  const list: unknown[] = Array.isArray(values) ? values : []
  const cells: SheetValue[] = []
  for (let c = 1; c < list.length; c++) cells.push(plain(list[c]))
  while (cells.length && (cells[cells.length - 1] === null || cells[cells.length - 1] === '')) cells.pop()
  return cells.length ? { number, cells } : null
}

async function loadFirstSheet(bytes: Uint8Array, opts: { maxRows: number }): Promise<SheetRead> {
  const wb = new ExcelJS.Workbook()
  // exceljs takes an ArrayBuffer (its `Buffer` type); a copy of the bytes is one, whatever buffer they were sent in.
  await wb.xlsx.load(new Uint8Array(bytes).buffer)
  const rows: SheetRow[] = []
  let more = 0
  wb.worksheets[0]?.eachRow((row, n) => {
    const r = rowOf(row.values, n)
    if (!r) return
    if (rows.length < opts.maxRows) rows.push(r)
    else more++
  })
  return { rows, more }
}

async function streamFirstSheet(bytes: Uint8Array, opts: { maxRows: number }): Promise<SheetRead> {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(Buffer.from(bytes)), {
    worksheets: 'emit',
    sharedStrings: 'cache',
    hyperlinks: 'ignore',
    styles: 'ignore',
    entries: 'ignore',
  })
  const rows: SheetRow[] = []
  let more = 0
  let first = true
  for await (const sheet of reader) {
    // Every sheet is read to its end (the zip is one stream); only the first one's rows are kept.
    const keep = first
    first = false
    for await (const row of sheet) {
      if (!keep) continue
      const r = rowOf(row.values, Number(row.number) || rows.length + 1)
      if (!r) continue
      if (rows.length < opts.maxRows) rows.push(r)
      else more++
    }
  }
  return { rows, more }
}
