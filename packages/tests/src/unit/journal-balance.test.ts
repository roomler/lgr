import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { balanceProblem, baseTotals, differenceOf, documentBound, settleDraft, settlingLineOf, settledDifference, settleRounding } from 'services/biz/journal-balance'
import { blankLine, formLineOf, linePayloadOf, totalsOf } from '../../../web/src/modules/accounting/views/accounting/journal-entry-lines'
import { documentDiscount, spreadDiscount, vatOfLines } from 'services/biz/doc-import/document-discount'

/** #1535: the rule of a posted entry's balance, and a document's discount over its lines. */

const line = (debit: number, credit: number, rate = 1, currency = 'EUR') => ({
  debit, credit, currency, exchangeRate: rate, baseDebit: Math.round(debit * rate * 100) / 100, baseCredit: Math.round(credit * rate * 100) / 100,
})

describe('an entry\'s balance (#1535)', () => {
  it('a difference at the bound goes onto the named line, one cent past it stays', () => {
    const entry = (total: number) => [line(total, 0), line(0, 100), line(0, 20)]
    const at = settleRounding(entry(119.97), { bound: 0.03, onto: 1 })
    expect(at.map(l => [l.debit, l.credit])).toEqual([[119.97, 0], [0, 99.97], [0, 20]])
    expect([balanceProblem(at), baseTotals(at)]).toEqual([null, { totalDebit: 119.97, totalCredit: 119.97 }])
    const past = settleRounding(entry(119.96), { bound: 0.03, onto: 1 })
    expect(past).toEqual(entry(119.96))
    expect(balanceProblem(past)).toBe('The debits are 119.96 and the credits 120.00 EUR: they differ by 0.04.')
  })

  it('what converting leaves moves only the base amount, and has its own bound', () => {
    // 33.33 × 3 against 99.99 at 1.17: 39.00 × 3 against 116.99.
    const lines = [line(33.33, 0, 1.17, 'USD'), line(33.33, 0, 1.17, 'USD'), line(33.33, 0, 1.17, 'USD'), line(0, 99.99, 1.17, 'USD')]
    expect(differenceOf(lines)).toEqual({ document: 0, base: 0.01 })
    const settled = settleRounding(lines)
    expect(differenceOf(settled)).toEqual({ document: 0, base: 0 })
    expect(settled.map(l => [l.debit, l.credit])).toEqual(lines.map(l => [l.debit, l.credit]))
    // Half a cent a line converted: 0.02 over four lines is settled, 0.03 is not.
    const off = (cents: number) => lines.map((l, i) => (i === 3 ? { ...l, baseCredit: 117 - cents / 100 } : l))
    expect(balanceProblem(settleRounding(off(2)))).toBeNull()
    expect(balanceProblem(settleRounding(off(3)))).toContain('in the base currency')
  })

  it('a cent goes onto the largest line that is neither the counterparty nor the VAT, or onto none', () => {
    const named = (accountId: string, description: string, debit: number, credit: number, more = {}) => ({ ...line(debit, credit), accountId, description, ...more })
    const entry = [named('r', 'Receivable: 1', 120, 0), named('v', 'Tax: 1', 0, 90), named('s', 'Revenue: 1', 0, 30)]
    expect(settlingLineOf(entry, new Set())).toBe(2)
    // Told by the account or the partner where a person changed the words, and by the words where the VAT has no account.
    expect(settlingLineOf([named('r', 'x', 120, 0), named('v', 'x', 0, 90), named('s', 'x', 0, 30)], new Set(['r', 'v']))).toBe(2)
    expect(settlingLineOf([named('r', 'x', 120, 0, { contactId: 'c' }), named('s', 'x', 0, 120)], new Set())).toBe(1)
    expect(settlingLineOf([named('r', '', 120, 0), named('s', 'Tax: 1', 0, 90), named('s', 'Revenue: 1', 0, 30)], new Set(['r', 's']))).toBe(2)
    expect(settlingLineOf(entry.slice(0, 2), new Set())).toBeUndefined()
    expect(balanceProblem(settleDraft([line(1.18, 0), line(0, 1.17)], undefined))).not.toBeNull()
  })

  it('a draft that balances in the base currency is settled at any rate; two cents apart there is not', () => {
    // 1000 at 0.0085 is 8.50, and so is 999.6.
    const dinars = [line(1000, 0, 0.0085, 'RSD'), line(0, 999.6, 0.0085, 'RSD')]
    expect(settleDraft(dinars, 1).map(l => [l.debit, l.credit, l.baseDebit, l.baseCredit])).toEqual([[1000, 0, 8.5, 0], [0, 1000, 0, 8.5]])
    expect(settledDifference(dinars, settleDraft(dinars, 1))).toEqual({ document: 0.4, base: 0 })
    // What a cent of the base cannot explain stays, whatever the base says.
    const wrong = [line(1000, 0, 0.0085, 'RSD'), { ...line(0, 990, 0.0085, 'RSD'), baseCredit: 8.5 }]
    expect(settleDraft(wrong, 1)).toEqual(wrong)
    expect(balanceProblem(settleDraft([line(10, 0), line(0, 9.98)], 1))).toContain('differ by 0.02')
  })

  it('a document of full precision, or that rounds its lines, is held to its sums; any other to a cent a line', () => {
    const cents = Array.from({ length: 10 }, () => ({ quantity: 1, unitPrice: 1.21, discount: 0, taxRate: 20, taxAmount: 0.24, lineTotal: 1.45 }))
    const full = cents.map(l => ({ ...l, taxAmount: 0.242, lineTotal: 1.452 }))
    const sale = { type: 'invoice', direction: 'outgoing' }
    expect(documentBound({ ...sale, lines: cents })).toBeCloseTo(0.11, 9)
    expect(documentBound({ ...sale, lines: full })).toBeCloseTo(0.025, 9)
    expect(documentBound({ ...sale, roundsLines: true, lines: full })).toBeCloseTo(0.025, 9)
    // One line of it rounded on its own keeps its cent; one that is exact to the cent has none.
    expect(documentBound({ ...sale, lines: [...full.slice(1), cents[0]!] })).toBeCloseTo(0.035, 9)
    expect(documentBound({ ...sale, lines: [...full.slice(1), { ...cents[0]!, unitPrice: 1, taxAmount: 0.2, lineTotal: 1.2 }] })).toBeCloseTo(0.025, 9)
    expect(documentBound({ ...sale, lines: full.slice(0, 1) })).toBeCloseTo(0.02, 9)
  })

  it('a document that rounds its lines is held to its sums where every line is stored to the cent too', () => {
    const lines = Array.from({ length: 10 }, () => ({ quantity: 1, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2, lineTotal: 12 }))
    const sale = { type: 'invoice', direction: 'outgoing', lines }
    expect(documentBound(sale)).toBeCloseTo(0.11, 9)
    expect(documentBound({ ...sale, roundsLines: true })).toBeCloseTo(0.025, 9)
  })

  it('each VAT rate past the third adds half a cent: the total is made of each rate\'s gross', () => {
    const at = (rates: number[]) => documentBound({ type: 'invoice', direction: 'outgoing', roundsLines: true,
      lines: Array.from({ length: 10 }, (_, i) => rates[i % rates.length]!).map(taxRate => ({ quantity: 1, unitPrice: 100, discount: 0, taxRate, taxAmount: taxRate, lineTotal: 100 + taxRate })) })
    expect(at([20])).toBeCloseTo(0.025, 9)
    expect(at([20, 9, 0])).toBeCloseTo(0.025, 9)
    expect(at([20, 9, 5, 0])).toBeCloseTo(0.03, 9)
    expect(at([20, 18, 9, 5, 0])).toBeCloseTo(0.035, 9)
  })

  it('lines in several currencies are compared in the base one only', () => {
    expect(balanceProblem([line(100, 0, 0.9, 'USD'), line(0, 90)])).toBeNull()
    expect(balanceProblem([line(100, 0, 0.9, 'USD'), line(0, 91)])).toContain('in the base currency')
  })

  // Whoever writes a posted entry asks the rule. A new writer joins the list with what holds it.
  it('every file that makes or posts an entry asks the rule', () => {
    const packages = join(import.meta.dir, '../../..')
    const files = ['api', 'services', 'fiscal'].flatMap(p => {
      const root = join(packages, p, 'src')
      return (readdirSync(root, { recursive: true }) as string[]).filter(f => f.endsWith('.ts')).map(f => join(root, f))
    })
    const writes = /journalEntries\.create\(|JournalEntry\.(create|insertMany|bulkWrite)\(|journalEntries\.update\w*\([^)]*\{[^}]*status: 'posted',\s*postedBy/
    const writers = files.filter(f => writes.test(readFileSync(f, 'utf8')))
    expect(writers.map(f => f.replaceAll('\\', '/').split('/').pop()!).sort()).toEqual([
      'accounting.service.ts', 'auto-journal.service.ts', 'import.service.ts', 'journal.controller.ts', 'shadow-sales.service.ts',
    ])
    expect(writers.filter(f => !/balanceProblem\(/.test(readFileSync(f, 'utf8')))).toEqual([])
  })
})

describe('a discount on the whole document (#1535)', () => {
  const doc = (lines: [number, number][], net: number | null, vat: number | null, gross: number | null, more = {}) =>
    ({ lines: lines.map(([n, rate]) => ({ net: n, rate })), net, vat, gross, ...more })

  it('to the cent, per VAT rate, the lines adding up to the net', () => {
    const lines = [{ net: 33.33, rate: 20 }, { net: 33.33, rate: 20 }, { net: 10.01, rate: 9 }, { net: null, rate: 20 }]
    // 76.67 less 7 %: 71.30. The 20 % base is 61.99, the 9 % one 9.31.
    const nets = spreadDiscount(lines, 7, 71.3)
    expect(nets).toEqual([30.99, 31, 9.31, null])
    // Rounding three lines at 20 % leaves a cent: it stays in their base (28.64), off the larger line at 9 %.
    const mixed = [10.05, 10.05, 10.05].map(net => ({ net, rate: 20 }))
    expect(spreadDiscount([...mixed, { net: 100, rate: 9 }], 5, 123.64)).toEqual([9.54, 9.55, 9.55, 95])
    expect(vatOfLines([{ net: 30.99, rate: 20 }, { net: 31, rate: 20 }, { net: 9.31, rate: 9 }], 13.24)).toEqual([6.2, 6.2, 0.84])
  })

  it('stated in percent, stated as an amount, or a whole percent the figures give', () => {
    expect(documentDiscount(doc([[100, 20]], 92.5, 18.5, 111, { text: 'Отстъпка ( 7,5 % )' }))).toMatchObject({ percent: 7.5, stated: true })
    expect(documentDiscount(doc([[100, 20]], 92.65, 18.53, 111.18, { text: 'Отстъпка: 7,35' }))?.percent).toBeCloseTo(7.35, 6)
    expect(documentDiscount(doc([[100, 20]], 92.5, 18.5, 111, { percent: 7.5 }))).toMatchObject({ percent: 7.5, stated: true })
    // INV-3000101029's figures: no net, 10 % under its lines.
    expect(documentDiscount(doc([[18.14, 20]], null, 3.27, 19.6))).toEqual({ percent: 10, stated: false, gap: 1.81 })
  })

  it('a stated number ends with its line', () => {
    for (const text of ['Отстъпка: 7,35\n92,65', 'Отстъпка: 7,35\r\n92,65 EUR', 'Отстъпка: 7,35 92,65']) {
      expect(documentDiscount(doc([[100, 20]], 92.65, 18.53, 111.18, { text }))).toMatchObject({ stated: true, gap: 7.35 })
    }
    // „12", and the next line's „888,00": read on, it is 12 888.
    expect(documentDiscount(doc([[900, 20]], 888, 177.6, 1065.6, { text: 'Отстъпка: 12\n888,00' }))).toMatchObject({ stated: true, gap: 12 })
    expect(documentDiscount(doc([[20000, 20]], 18765.5, 3753.1, 22518.6, { text: 'Отстъпка 1 234,50\n18 765,50' }))).toMatchObject({ stated: true, gap: 1234.5 })
  })

  it('a gap the size of a line, or of one unit of a line, is no guess at a discount', () => {
    const lines = (...ls: [number, number][]) => ls.map(([net, quantity]) => ({ net, rate: 20, quantity }))
    const of = (ls: ReturnType<typeof lines>, more = {}) => documentDiscount({ lines: ls, net: 95, vat: 19, gross: 114, ...more })
    expect(of(lines([80, 7], [20, 3]))).toEqual({ percent: 5, stated: false, gap: 5 })
    expect(of(lines([90, 7], [5, 3], [5, 3]))).toBeNull()
    expect(of(lines([80, 7], [20, 4]))).toBeNull()
    expect(of(lines([80, 7], [20, 4]), { text: 'Отстъпка 5 %' })).toMatchObject({ percent: 5, stated: true })
  })

  it('a guess is at most 30 percent', () => {
    expect(documentDiscount(doc([[100, 20]], 70, 14, 84))).toMatchObject({ percent: 30, stated: false })
    for (const percent of [31, 40, 49]) expect(documentDiscount(doc([[100, 20]], 100 - percent, (100 - percent) / 5, (100 - percent) * 1.2))).toBeNull()
  })

  it('nothing where nobody explains the gap, or the document\'s own figures disagree', () => {
    expect(documentDiscount(doc([[100, 20]], 92.65, 18.53, 111.18))).toBeNull()
    expect(documentDiscount(doc([[100, 20]], 92.65, 18.53, 111.18, { text: 'Отстъпка (5%)' }))).toBeNull()
    expect(documentDiscount(doc([[100, 20]], 95, 19, 115))).toBeNull()
    expect(documentDiscount(doc([[100, 20]], 95, 12, 107))).toBeNull()
    expect(documentDiscount(doc([[100, 20]], 50, 10, 60))).toBeNull()
    expect(documentDiscount(doc([[95, 20]], 100, 20, 120))).toBeNull()
  })
})

describe('the journal form\'s lines (#1535)', () => {
  it('keep what the form does not show, and add up in the currency they are in', () => {
    const stored = [{ accountId: 'a', debit: 100, credit: 0, currency: 'USD', exchangeRate: 0.9, contactId: 'c', baseDebit: 90 }, { accountId: 'b', debit: 0, credit: 100, currency: 'USD', exchangeRate: 0.9 }]
    const lines = stored.map(formLineOf)
    expect(linePayloadOf(lines[0]!)).toEqual({ accountId: 'a', description: '', debit: 100, credit: 0, currency: 'USD', exchangeRate: 0.9, contactId: 'c' })
    expect(blankLine(lines)).toEqual({ accountId: '', description: '', debit: 0, credit: 0, currency: 'USD', exchangeRate: 0.9 })
    expect(blankLine([])).toEqual({ accountId: '', description: '', debit: 0, credit: 0 })
    expect(totalsOf(lines, 'EUR')).toEqual({ debit: 100, credit: 100, currency: 'USD' })
    const mixed = [lines[0]!, { ...lines[1]!, currency: 'EUR', exchangeRate: 1, credit: 90 }]
    expect([totalsOf(mixed, 'EUR'), blankLine(mixed).currency]).toEqual([{ debit: 90, credit: 90, currency: 'EUR' }, undefined])
  })
})
