/**
 * #1341: the search over a report's results (FR-34.41), as one rule for the runner's screen and for its file. The
 * runner filters the rows it holds by it, and the export route filters the rows it prints by the same words, so the
 * file has what the screen shows.
 *
 * A row reads as the words of its visible columns: a text by itself, a status by the word the screen prints for it, a
 * link by its label, a number by its digits (as stored, and as the screen rounds it: two decimals for money, four for
 * a price), a date as `yyyy-MM-dd`, `dd.MM.yyyy` and `dd/MM/yyyy` (every language's form). The screen adds the cell as
 * it formats it, so what a person reads on screen always matches there; the formatted words only add digit groups
 * („1 234.56"), which the digits already match.
 *
 * Import-pure: the API and the web app import it.
 */

import { searchTextMatcher } from './search-text'

export interface SearchableColumn {
  key: string
  type?: string
}

/** A link of a cell (`row._links[key]`): one href under the cell's own text, or a labelled list. */
type CellLink = string | ReadonlyArray<{ label?: string }>

export interface RowSearchOptions {
  /** A status column's word for a value (the screen's, the export request's `valueLabels`). */
  word?: (key: string, value: unknown) => string | undefined
}

const pad = (n: number) => String(n).padStart(2, '0')

function dateWords(value: unknown): string[] {
  const raw = String(value)
  const d = value instanceof Date ? value : new Date(raw)
  if (Number.isNaN(d.getTime())) return [raw]
  // The calendar day in this process's zone (the server's, the reader's) and in UTC: a date-only value is midnight
  // UTC, a moment is its own day where it is read.
  const days = new Set([
    [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('|'),
    [d.getUTCFullYear(), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())].join('|'),
  ])
  return [...days].flatMap((k) => {
    const [y, m, day] = k.split('|')
    return [`${y}-${m}-${day}`, `${day}.${m}.${y}`, `${day}/${m}/${y}`]
  })
}

function numberWords(value: unknown, type: string | undefined): string[] {
  const n = Number(value)
  if (!Number.isFinite(n)) return [String(value)]
  const out = [String(n)]
  if (type === 'money') out.push(n.toFixed(2))
  else if (type === 'price') out.push(n.toFixed(4))
  else if (type === 'percent') out.push(`${n}%`)
  return out
}

/** The words one cell is searched by. */
export function reportCellWords(
  row: Record<string, any>,
  col: SearchableColumn,
  opts: RowSearchOptions = {},
): string[] {
  const links = (row._links as Record<string, CellLink> | undefined)?.[col.key]
  if (Array.isArray(links)) return links.map(l => String(l?.label ?? '')).filter(Boolean)
  const value = row[col.key]
  if (value === null || value === undefined || value === '') return []
  switch (col.type) {
    case 'money': case 'price': case 'quantity': case 'int': case 'percent':
      return numberWords(value, col.type)
    case 'date':
      return dateWords(value)
    case 'status': {
      const word = opts.word?.(col.key, value)
      return word ? [word, String(value)] : [String(value)]
    }
    default:
      return [String(value)]
  }
}

/** A row as the search reads it: its columns' words, joined. */
export function reportRowSearchText(
  row: Record<string, any>,
  columns: readonly SearchableColumn[],
  opts: RowSearchOptions = {},
): string {
  return columns.map(c => reportCellWords(row, c, opts).join(' ')).join(' ')
}

/** The rows the search keeps, in their order; an empty search keeps them all (the same array). */
export function reportRowsMatching<T extends Record<string, any>>(
  rows: T[],
  columns: readonly SearchableColumn[],
  search: string | null | undefined,
  opts: RowSearchOptions = {},
): T[] {
  const matches = searchTextMatcher(search)
  if (!matches) return rows
  return rows.filter(row => matches(reportRowSearchText(row, columns, opts)))
}
