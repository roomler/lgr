import { describe, it, expect, afterEach } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { toExcelDate } from 'reporting/excel/base.excel'
import { buildCashAggHtml } from 'reporting/pdf/cash-agg.pdf'
import { fmtDate } from 'reporting/pdf/base.pdf'
import { periodText } from 'reporting/pdf/house-style'
import { buildPayslipMarkdown } from 'reporting/pdf/payslip.pdf'

/**
 * #1919: a printer prints calendar days and reads no clock's zone; the organisation's day of a moment is found before it
 * (`integration/shop-day-prints.flow.test.ts` holds that, print by print).
 */
const tz = process.env.TZ
afterEach(() => {
  if (tz === undefined) delete process.env.TZ
  else process.env.TZ = tz
})
const SERVERS = ['UTC', 'Europe/Sofia', 'America/New_York', 'Pacific/Kiritimati', 'Etc/GMT+12']

describe('a stored day prints as itself on a server in any zone', () => {
  for (const server of SERVERS) {
    it(server, () => {
      process.env.TZ = server
      for (const [year, dd] of [['2026', '31.12.2026'], ['2027', '01.01.2027']] as const) {
        const day = dd.split('.').reverse().join('-')
        for (const value of [day, `${day}T00:00:00.000Z`, new Date(`${day}T00:00:00.000Z`)]) {
          expect([year, fmtDate(value)]).toEqual([year, dd])
          expect(toExcelDate(value)?.toISOString()).toBe(`${day}T00:00:00.000Z`)
        }
      }
      expect(periodText({ from: '2026-01-01', to: '2026-12-31' })).toBe('01.01.2026 – 31.12.2026')
      const slip = buildPayslipMarkdown({
        orgName: 'X', employee: { name: 'Y' }, period: { from: new Date('2026-12-01'), to: new Date('2026-12-31') }, earnings: [], deductions: [], grossPay: 0, totalDeductions: 0, netPay: 0,
      } as any)
      expect(slip).toContain('01.12.2026 – 31.12.2026')
      expect(buildCashAggHtml({ title: 'T', sections: [], orgName: 'X', generated: '2027-01-01' } as any).html).toContain('01.01.2027')
    })
  }

  it('no date, and what is no date, print nothing', () => {
    for (const value of [undefined, null, '', 'not a date']) expect([fmtDate(value), toExcelDate(value)]).toEqual(['', null])
  })

  it('no printer reads a day off the clock of the server', () => {
    const root = join(import.meta.dir, '..', '..', '..', 'reporting', 'src')
    const local = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter(f => f.endsWith('.ts') && /\.get(Date|Month|FullYear)\(\)/.test(readFileSync(join(root, f), 'utf8')))
    expect(local).toEqual([])
  })
})
