import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { balanceProblem, baseTotals, differenceOf, settleRounding } from 'services/biz/journal-balance'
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
    expect(documentDiscount(doc([[100, 20]], 92.5, 18.5, 111, { text: 'Отстъпка ( 7,5 % )' }))).toEqual({ percent: 7.5, stated: true })
    expect(documentDiscount(doc([[100, 20]], 92.65, 18.53, 111.18, { text: 'Отстъпка: 7,35' }))?.percent).toBeCloseTo(7.35, 6)
    expect(documentDiscount(doc([[100, 20]], 92.5, 18.5, 111, { percent: 7.5 }))).toEqual({ percent: 7.5, stated: true })
    // INV-3000101029's figures: no net, 10 % under its lines.
    expect(documentDiscount(doc([[18.14, 20]], null, 3.27, 19.6))).toEqual({ percent: 10, stated: false })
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
