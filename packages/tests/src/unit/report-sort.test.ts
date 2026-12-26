import { describe, it, expect } from 'bun:test'
import { compareReportRows, sortReportRows, type ReportSortColumn } from 'config/report-sort'

/**
 * The one comparator a report's grid and its export order rows by (owner, 2026-12-12): a date by its whole moment,
 * a document number naturally, a status by its word, amounts as numbers, blanks last both ways, ties as they came.
 */

const COLUMNS: ReportSortColumn[] = [
  { key: 'date', type: 'date', sortWith: ['time', 'number'] },
  { key: 'time', type: 'text' },
  { key: 'number', type: 'text' },
  { key: 'status', type: 'status' },
  { key: 'total', type: 'money' },
  { key: 'contactName', type: 'text' },
]

const numbers = (rows: { number: string }[]) => rows.map(r => r.number)

describe('a date orders by the whole moment', () => {
  // The server's default order: the newest day first, a day's documents highest number first.
  const rows = [
    { date: '2026-12-14', time: '', number: 'INV-0000000012' },
    { date: '2026-12-14', time: '', number: 'INV-0000000011' },
    { date: '2026-12-13', time: '', number: 'INV-0000000010' },
    { date: '2026-12-13', time: '', number: 'INV-0000000009' },
  ]

  it('ascending runs a day\'s documents in number order, not in the order the server listed them', () => {
    expect(numbers(sortReportRows(rows, [{ key: 'date', order: 'asc' }], COLUMNS)))
      .toEqual(['INV-0000000009', 'INV-0000000010', 'INV-0000000011', 'INV-0000000012'])
  })

  it('descending is the exact reverse', () => {
    expect(numbers(sortReportRows(rows, [{ key: 'date', order: 'desc' }], COLUMNS)))
      .toEqual(['INV-0000000012', 'INV-0000000011', 'INV-0000000010', 'INV-0000000009'])
  })

  it('the time of day decides before the number, where the row has one', () => {
    const timed = [
      { date: '2026-12-14', time: '09:00:00', number: 'B-2' },
      { date: '2026-12-14', time: '08:00:00', number: 'B-3' },
      { date: '2026-12-14', time: '08:00:00', number: 'B-1' },
    ]
    expect(numbers(sortReportRows(timed, [{ key: 'date', order: 'asc' }], COLUMNS))).toEqual(['B-1', 'B-3', 'B-2'])
  })
})

describe('a document number orders naturally', () => {
  it('by its letters, then its digits as a number', () => {
    const rows = [{ number: 'INV-3000102293' }, { number: 'INV-999' }, { number: 'CS-10' }, { number: 'CS-9' }, { number: 'inv-1000' }]
    expect(numbers(sortReportRows(rows, [{ key: 'number', order: 'asc' }], COLUMNS)))
      .toEqual(['CS-9', 'CS-10', 'INV-999', 'inv-1000', 'INV-3000102293'])
  })
})

describe('a status orders by the word on screen', () => {
  it('uses the word the context gives, not the key', () => {
    const words: Record<string, string> = { paid: 'Платена', draft: 'Чернова', overdue: 'Просрочена' }
    const rows = [{ status: 'paid' }, { status: 'draft' }, { status: 'overdue' }]
    const sorted = sortReportRows(rows, [{ key: 'status', order: 'asc' }], COLUMNS, { word: (_k, v) => words[String(v)], locale: 'bg' })
    expect(sorted.map(r => r.status)).toEqual(['paid', 'overdue', 'draft'])
    // By the keys it would have been draft, overdue, paid.
  })
})

describe('amounts order as numbers', () => {
  it('9.5 before 10, -3 before 2', () => {
    const rows = [{ total: 10 }, { total: 9.5 }, { total: -3 }, { total: 2 }]
    expect(sortReportRows(rows, [{ key: 'total', order: 'asc' }], COLUMNS).map(r => r.total)).toEqual([-3, 2, 9.5, 10])
  })
})

describe('blanks come last in either direction, ties keep the report\'s order', () => {
  const rows = [
    { id: 1, contactName: '' },
    { id: 2, contactName: 'Beta' },
    { id: 3, contactName: null },
    { id: 4, contactName: 'alpha' },
    { id: 5, contactName: 'Beta' },
  ]

  it('ascending', () => {
    expect(sortReportRows(rows, [{ key: 'contactName', order: 'asc' }], COLUMNS).map(r => r.id)).toEqual([4, 2, 5, 1, 3])
  })

  it('descending', () => {
    expect(sortReportRows(rows, [{ key: 'contactName', order: 'desc' }], COLUMNS).map(r => r.id)).toEqual([2, 5, 4, 1, 3])
  })

  it('a sort by a key no column has keeps the rows as they came', () => {
    expect(sortReportRows(rows, [{ key: 'nope', order: 'asc' }], COLUMNS).map(r => r.id)).toEqual([1, 2, 3, 4, 5])
  })

  it('compareReportRows answers the same per pair', () => {
    const col = COLUMNS.find(c => c.key === 'contactName')!
    expect(compareReportRows({ contactName: '' }, { contactName: 'x' }, col, 'asc')).toBe(1)
    expect(compareReportRows({ contactName: '' }, { contactName: 'x' }, col, 'desc')).toBe(1)
    expect(compareReportRows({ contactName: 'a' }, { contactName: 'b' }, col, 'desc')).toBeGreaterThan(0)
  })
})
