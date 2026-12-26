import { describe, expect, it } from 'bun:test'
import { reportCellWords, reportRowSearchText, reportRowsMatching } from 'config/report-row-search'

/**
 * #1341: the search over a report's results, one rule for the runner's screen and the export route
 * (`config/report-row-search`): the file keeps the rows the screen keeps.
 */

const COLUMNS = [
  { key: 'number', type: 'text' },
  { key: 'contact', type: 'text' },
  { key: 'status', type: 'status' },
  { key: 'total', type: 'money' },
  { key: 'price', type: 'price' },
  { key: 'date', type: 'date' },
]
const ROWS = [
  { number: 'INV-9', contact: 'Alpha Trading', status: 'sent', total: 30, price: 12.5, date: '2026-11-02T00:00:00.000Z' },
  { number: 'INV-10', contact: 'Бета ООД', status: 'paid', total: 1234.5, price: 0.0472, date: '2026-11-03T00:00:00.000Z' },
]
const WORDS: Record<string, string> = { paid: 'Платена', sent: 'Изпратена' }
const word = (_key: string, v: unknown) => WORDS[String(v)]

describe('a cell\'s words', () => {
  it('a number by its digits and as the screen rounds it; a date in every language\'s form; a status by its word', () => {
    expect(reportCellWords(ROWS[1], { key: 'total', type: 'money' })).toEqual(['1234.5', '1234.50'])
    expect(reportCellWords(ROWS[0], { key: 'price', type: 'price' })).toEqual(['12.5', '12.5000'])
    expect(reportCellWords(ROWS[1], { key: 'date', type: 'date' })).toEqual(expect.arrayContaining(['2026-11-03', '03.11.2026', '03/11/2026']))
    expect(reportCellWords(ROWS[1], { key: 'status', type: 'status' }, { word })).toEqual(['Платена', 'paid'])
    expect(reportCellWords({ x: null }, { key: 'x' })).toEqual([])
  })

  it('a cell with a list of links reads as their labels', () => {
    const row = { invoices: 'ignored', _links: { invoices: [{ label: 'INV-1001', href: '/a' }, { label: 'INV-1002', href: '/b' }] } }
    expect(reportCellWords(row, { key: 'invoices' })).toEqual(['INV-1001', 'INV-1002'])
  })
})

describe('the rows a search keeps', () => {
  it('every word must match, look-alike letters are one, a column not shown is not searched', () => {
    expect(reportRowsMatching(ROWS, COLUMNS, 'alpha').map(r => r.number)).toEqual(['INV-9'])
    // A Latin „e" typed for the Cyrillic „е" of „Бета".
    expect(reportRowsMatching(ROWS, COLUMNS, 'бeта').map(r => r.number)).toEqual(['INV-10'])
    expect(reportRowsMatching(ROWS, COLUMNS, 'платена', { word }).map(r => r.number)).toEqual(['INV-10'])
    expect(reportRowsMatching(ROWS, COLUMNS, '1234.50').map(r => r.number)).toEqual(['INV-10'])
    expect(reportRowsMatching(ROWS, COLUMNS, 'alpha paid', { word })).toEqual([])
    expect(reportRowsMatching(ROWS, COLUMNS.filter(c => c.key !== 'contact'), 'alpha')).toEqual([])
  })

  it('an empty search keeps the same array', () => {
    expect(reportRowsMatching(ROWS, COLUMNS, '')).toBe(ROWS)
    expect(reportRowsMatching(ROWS, COLUMNS, '   ')).toBe(ROWS)
    expect(reportRowSearchText(ROWS[0], [])).toBe('')
  })
})
