/**
 * How a report's rows are ordered by one of its columns, on screen and in the file (owner, 2026-12-12).
 *
 * ONE comparator: the runner's grid sorts with it (a `sortRaw` per header, `web/src/modules/reports/components/
 * ReportRunner.vue`) and so does the export, which is sent the grid's sort and orders the rows it re-reads before it
 * renders them (`api/src/reports/controllers/report.controller.ts`). The runner sorts the whole run, so page 2 follows
 * page 1; a run cut at its row cap keeps its "narrow it down" alert and is never re-sorted on the server.
 *
 *  - A date column orders by the whole moment: the day, then the keys its column names in `sortWith` (the time of day
 *    where the row has one, then the document number), so a day's documents run in number order both ways.
 *  - Text orders naturally, by its letters and then its digits as a number: „INV-999" before „INV-3000102293".
 *  - A status orders by the word the person reads (`ReportSortContext.word`), never by its key.
 *  - Money, prices and quantities order as numbers.
 *  - A blank cell comes last, in either direction.
 *  - Rows the sort leaves tied keep the report's own order.
 *
 * Import-pure: the browser and the server run this same file.
 */

export type ReportSortType = 'text' | 'money' | 'price' | 'quantity' | 'int' | 'percent' | 'date' | 'status'

export type ReportSortOrder = 'asc' | 'desc'

export interface ReportSortColumn {
  key: string
  type?: ReportSortType
  /** The keys that order the rows this column leaves tied, in turn: a date's time of day, then its document number. */
  sortWith?: string[]
}

export interface ReportSortBy {
  key: string
  order?: ReportSortOrder
}

export interface ReportSortContext {
  /** The word a status value is shown as, when the caller knows it; else the value itself is compared. */
  word?: (key: string, value: unknown) => string | undefined
  /** The language the words are compared in (the person's). */
  locale?: string
}

const NUMERIC_TYPES: ReadonlySet<string> = new Set(['money', 'price', 'quantity', 'int', 'percent'])

const collators = new Map<string, Intl.Collator>()

/** Letters without regard to case, digits as numbers: the natural order of a document number and of a name. */
function collator(locale?: string): Intl.Collator {
  const tag = locale || 'en'
  let c = collators.get(tag)
  if (!c) {
    try {
      c = new Intl.Collator(tag, { numeric: true, sensitivity: 'base' })
    } catch {
      c = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
    }
    collators.set(tag, c)
  }
  return c
}

export function isBlankCell(value: unknown): boolean {
  return value === null || value === undefined || value === ''
    || (typeof value === 'number' && Number.isNaN(value))
    || (Array.isArray(value) && value.length === 0)
}

/** A day as text that orders as it reads: `YYYY-MM-DD…`, whether it came as text or as a date. */
function dayText(value: unknown): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString()
  return String(value)
}

/** Two non-blank values of one column, ascending. */
function compareValues(a: unknown, b: unknown, key: string, type: ReportSortType | undefined, ctx: ReportSortContext): number {
  if (type && NUMERIC_TYPES.has(type)) {
    const x = Number(a)
    const y = Number(b)
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x === y ? 0 : x < y ? -1 : 1
  }
  if (type === 'date') {
    const x = dayText(a)
    const y = dayText(b)
    return x === y ? 0 : x < y ? -1 : 1
  }
  const x = type === 'status' ? ctx.word?.(key, a) ?? String(a) : String(a)
  const y = type === 'status' ? ctx.word?.(key, b) ?? String(b) : String(b)
  return collator(ctx.locale).compare(x, y)
}

/**
 * Where row `a` goes against row `b` when the rows are sorted by `column` in `order`: negative, `a` first. A blank
 * cell goes last in both orders. `columns` gives the types of the keys a column's `sortWith` names (text otherwise).
 */
export function compareReportRows(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  column: ReportSortColumn,
  order: ReportSortOrder = 'asc',
  ctx: ReportSortContext = {},
  columns: readonly ReportSortColumn[] = [],
): number {
  const keys = [column.key, ...(column.sortWith || [])]
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    const type = i === 0 ? column.type : columns.find(c => c.key === key)?.type
    const x = a[key]
    const y = b[key]
    const blankX = isBlankCell(x)
    const blankY = isBlankCell(y)
    if (blankX && blankY) continue
    if (blankX) return 1
    if (blankY) return -1
    const c = compareValues(x, y, key, type, ctx)
    if (c !== 0) return order === 'desc' ? -c : c
  }
  return 0
}

/**
 * The rows in the order `sortBy` asks for, as a new array; ties, and a sort by a key no column has, keep the rows'
 * own order. The export's half of the comparator: the grid on screen calls `compareReportRows` per header.
 */
export function sortReportRows<T extends Record<string, unknown>>(
  rows: readonly T[],
  sortBy: readonly ReportSortBy[] | undefined,
  columns: readonly ReportSortColumn[],
  ctx: ReportSortContext = {},
): T[] {
  const sorts = (sortBy || [])
    .map(s => ({ column: columns.find(c => c.key === s?.key), order: s?.order === 'desc' ? 'desc' as const : 'asc' as const }))
    .filter((s): s is { column: ReportSortColumn; order: ReportSortOrder } => !!s.column)
  if (!sorts.length) return [...rows]
  return rows
    .map((row, index) => ({ row, index }))
    .sort((p, q) => {
      for (const s of sorts) {
        const c = compareReportRows(p.row, q.row, s.column, s.order, ctx, columns)
        if (c !== 0) return c
      }
      return p.index - q.index
    })
    .map(e => e.row)
}
