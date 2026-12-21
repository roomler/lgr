import { describe, it, expect, beforeAll, afterAll, afterEach, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB } from '../setup'
import {
  createTestAccount, createTestContact, createTestInvoice, createTestJournalEntry, createTestOrg, createTestProduct,
  createTestStockMovement, createTestUser, createTestWarehouse, orgTodayNow,
} from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { exportTable } from '../../../api/src/reports/controllers/report.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AccountingAnalytic, BOOKS_IMPORT, FiscalPeriod, FiscalYear, Invoice, Order, Org, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { reportById, validateParams } from 'services/biz/report-registry'
import { orgTimeZone } from 'services/biz/org-day'
import { localDayStart } from 'services/biz/local-day'
import { ensureFiscalPeriod } from 'services/biz/accounting.service'
import { analyticTrialBalance, chronology, closingOfYear, mainBook, trialBalance } from 'services/biz/accounting-books/books-ledger'
import { runAccountingDocuments } from 'services/biz/reports/accounting-books.report'
import { buildDailyDigest } from 'services/biz/digest/daily-digest.service'
import { buildReportHtml } from 'reporting/pdf/report.pdf'

/**
 * #1452: a report's "today", "this month" and "this year" are the ORG's days, never the server's (UTC): from 00:00
 * Sofia time (22:00 UTC, 21:00 in summer) to 00:00 UTC a Sofia org's "today" showed yesterday, "this month" on the
 * 1st the month before, "this year" on 1 January the year before. And a day spans its instants in the org's zone, so
 * a till's sale rung at 01:10 on 1 January in Sofia (23:10 UTC on the 31st) is a sale of the 1st.
 *
 * Two halves:
 * - at a fixed moment, through the registry (`validateParams` with `now`, then the handler), so it holds at any hour:
 *   a Sofia org at 23:30 UTC on 31 December, and a Tokyo org at 15:30 UTC (00:30 on 1 January there), whose day no
 *   server's zone (UTC, CET) shares, so a handler that bounds a day on the server's clock fails it on any machine;
 * - through the routes at the real clock, for a Sofia org: the turn itself when the file runs under the clock preload
 *   (`TZ=UTC LGR_TEST_CLOCK_AT=2026-12-31T23:30:00Z bun run test --preload ./packages/tests/src/clock-at.ts <file>`).
 *
 * Mend 1 (the review of #1454): every handler, default and name the fix touched has a case here that fails when it
 * reads the server's clock again: the sales history (window, day, time), warehouse operations, profitability (and its
 * supplier's day), the order sheet, the product and contact ledgers, the digest's windows, the year so far of the
 * dashboard, the profit and loss, the journal analysis and the balance sheet, the report's and the SUPTO file's name;
 * the books (trial balance, main book, chronology) and the fiscal period of an entry of 00:20 on 1 January in Sofia;
 * and the day an export prints. #1459: the document journal's window and row day, the analytic trial balance, the
 * year `closingOfYear` asks about, and the trial balance scoped to fiscal periods, which reads their days. The process runs in UTC, as the server does: a machine in Sofia would hide the bug.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia

const sign = async (id: unknown) => (signer as any).decorator.jwt.sign(await tokenize((await User.findById(id).exec())!))

async function orgIn(zone: string, slug: string) {
  const org: any = await createTestOrg({ slug } as any)
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.timezone': zone } }).exec()
  const contact: any = await createTestContact(org._id)
  const warehouse: any = await createTestWarehouse(org._id)
  const product: any = await createTestProduct(org._id)
  return { org, orgId: String(org._id), contact, warehouse, product }
}

/** A report run as the route runs it, at `now`: the preset resolved in the org's zone, the handler told the zone. */
async function runAt(id: string, orgId: string, params: Record<string, unknown>, now: Date) {
  const entry = reportById(id)!
  const timeZone = await orgTimeZone(orgId)
  const result: any = await entry.handler!({ orgId, params: validateParams(entry, params, { timeZone, now }), output: 'table', timeZone })
  return result
}

let tzBefore: string | undefined

/** The clock at `moment`, and the driver's heartbeat with it: moved on, mongoose counts the connection as down. */
function clockAt(moment: Date) {
  setSystemTime(moment)
  ;(mongoose.connection as any)._lastHeartbeatAt = moment.getTime()
}

beforeAll(async () => {
  // The server's clock is UTC (the container's).
  tzBefore = process.env.TZ
  process.env.TZ = 'UTC'
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
})
afterEach(() => {
  setSystemTime()
  ;(mongoose.connection as any)._lastHeartbeatAt = Date.now()
})
afterAll(async () => {
  if (tzBefore === undefined) delete process.env.TZ
  else process.env.TZ = tzBefore
  await teardownTestDB()
}, 60_000)

async function call(method: 'GET' | 'POST', path: string, token: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }))
  const type = res.headers.get('content-type') || ''
  return {
    status: res.status,
    filename: /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1],
    json: type.includes('json') ? await res.json() as any : null,
    buffer: type.includes('json') ? null : await res.arrayBuffer(),
  }
}

/** A posted entry of `amount` on `date`: debit `debit`, credit `credit`, one operation. */
async function entry(orgId: any, user: any, date: Date, debit: any, credit: any, amount: number, over: Record<string, unknown> = {}) {
  const fiscalPeriodId = await ensureFiscalPeriod(String(orgId), date)
  return createTestJournalEntry(orgId, fiscalPeriodId as any, user, {
    date, status: 'posted', totalDebit: amount, totalCredit: amount,
    lines: [
      { accountId: debit._id, side: 'debit', opNo: 1, debit: amount, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: amount, baseCredit: 0 },
      { accountId: credit._id, side: 'credit', opNo: 1, debit: 0, credit: amount, currency: 'EUR', exchangeRate: 1, baseDebit: 0, baseCredit: amount },
    ],
    ...over,
  } as any)
}

describe('at the turn of the year, in the org\'s zone (a fixed moment)', () => {
  // The moment, the org's zone, the day before in it, and a till's sale 20 minutes into the new year there.
  // `delivered`: 10:00 on 1 January there, after the till's sale and on its day.
  const cases = [
    { zone: 'Europe/Sofia', turn: '2026-12-31T23:30:00.000Z', till: '2026-12-31T22:20:00.000Z', delivered: '2027-01-01T08:00:00.000Z' },
    { zone: 'Asia/Tokyo', turn: '2026-12-31T15:30:00.000Z', till: '2026-12-31T15:20:00.000Z', delivered: '2027-01-01T01:00:00.000Z' },
  ]
  for (const c of cases) {
    it(`${c.zone}: today, this month and this year are the new year's, and its first sales are in them`, async () => {
      const w = await orgIn(c.zone, `org-day-${c.zone.replace('/', '-').toLowerCase()}`)
      const now = new Date(c.turn)
      // A sales invoice of the org's today (a calendar date, as a form sends it) and one of the day before.
      await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'NEW-YEAR', status: 'sent', issueDate: new Date('2027-01-01') } as any)
      await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'OLD-YEAR', status: 'sent', issueDate: new Date('2026-12-31') } as any)
      // A till's sale keeps the moment it was rung: 00:20 on 1 January on the org's clock.
      await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'TILL-NEW-YEAR', type: 'cash_sale', status: 'paid', paymentMethod: 'cash', issueDate: new Date(c.till) } as any)
      // A movement an invoice booked at that moment too.
      await createTestStockMovement(w.org._id, { movementNumber: 'SM-NEW-YEAR', type: 'dispatch', status: 'completed', fromWarehouseId: w.warehouse._id, date: new Date(c.till), lines: [{ productId: w.product._id, quantity: 1, unitCost: 1, totalCost: 1 }] } as any)

      const numbers = (r: any) => r.rows.map((row: any) => row.number).sort()
      for (const preset of ['today', 'this_month', 'this_year']) {
        const sales = await runAt('sales-documents', w.orgId, { period: { preset } }, now)
        expect([preset, numbers(sales)]).toEqual([preset, ['NEW-YEAR']])
        const till = await runAt('cash-register', w.orgId, { period: { preset } }, now)
        expect([preset, numbers(till)]).toEqual([preset, ['TILL-NEW-YEAR']])
        const moves = await runAt('stock-movements', w.orgId, { period: { preset }, groupBy: 'document' }, now)
        expect([preset, moves.rows.map((r: any) => r.movementNumber)]).toEqual([preset, ['SM-NEW-YEAR']])
      }
      // The row names the day the org's clock showed.
      const till = await runAt('cash-register', w.orgId, { period: { preset: 'today' } }, now)
      expect(till.rows[0].date).toBe('2027-01-01')
      // Last month is December, whole: the old year's invoice, and none of the new year's sales.
      expect(numbers(await runAt('sales-documents', w.orgId, { period: { preset: 'last_month' } }, now))).toEqual(['OLD-YEAR'])
      expect(numbers(await runAt('cash-register', w.orgId, { period: { preset: 'last_month' } }, now))).toEqual([])

      // The sales history: the till's sale is today's, on the day and at the time the org's clock showed.
      await Invoice.collection.updateOne({ orgId: w.org._id, invoiceNumber: 'TILL-NEW-YEAR' }, { $set: { createdAt: new Date(c.till) } })
      const history = await runAt('sales-history', w.orgId, { period: { preset: 'today' } }, now)
      const sold = history.rows.find((r: any) => r.number === 'TILL-NEW-YEAR')
      expect([sold?.date, sold?.time]).toEqual(['2027-01-01', '00:20:00'])

      // Warehouse operations: the movement of the new year's first minutes, on its day.
      const operations = await runAt('warehouse-operations', w.orgId, { operation: 'sales', groupBy: 'document', period: { preset: 'today' } }, now)
      expect(operations.rows.map((r: any) => [r.documentNumber, r.date])).toEqual([['SM-NEW-YEAR', '2027-01-01']])

      // The product ledger and the contact ledger: today's rows, each on the org's day.
      const product = await runAt('product-ledger', w.orgId, { productId: String(w.product._id), period: { preset: 'today' } }, now)
      expect(product.rows.map((r: any) => r.date)).toEqual(['2027-01-01'])
      const contact = await runAt('contact-ledger', w.orgId, { contactId: String(w.contact._id), period: { preset: 'today' } }, now)
      expect([...new Set(contact.rows.map((r: any) => `${r.documentNumber} ${r.date}`))].sort())
        .toEqual(['NEW-YEAR 2027-01-01', 'TILL-NEW-YEAR 2027-01-01'])

      // The order sheet: an order made at that moment is today's, and its row names the org's day.
      const supplier: any = await createTestContact(w.org._id, { type: 'supplier', companyName: 'Late Supplier' } as any)
      await Order.create({
        orgId: w.org._id, orderNumber: 'ORD-NEW-YEAR', status: 'sent', issueDate: new Date(c.till), currency: 'EUR', exchangeRate: 1,
        supplierGroups: [{ supplierId: supplier._id, lines: [{ productId: w.product._id, description: 'x', quantity: 5, unit: 'pcs', expectedUnitPrice: 1, receivedQuantity: 0 }] }],
        createdBy: w.org._id,
      } as any)
      const sheet = await runAt('order-sheet', w.orgId, { period: { preset: 'today' } }, now)
      expect(sheet.rows.map((r: any) => [r.orderNumber, r.date])).toEqual([['ORD-NEW-YEAR', '2027-01-01']])

      // The digest of the org's 1 January: the till's sale and the invoice of the day; of 31 December, the old year's.
      const digest: any = await buildDailyDigest(w.orgId, '2027-01-01')
      expect([digest.kpis?.cashCount, digest.kpis?.salesCount]).toEqual([1, 1])
      const eve: any = await buildDailyDigest(w.orgId, '2026-12-31')
      expect([eve.kpis?.cashCount, eve.kpis?.salesCount]).toEqual([0, 1])

      // Profitability, and the supplier of the sale: the last delivery up to the end of the sale's day, the org's day.
      // Supplier A delivered in December; B at 10:00 on 1 January, after the sale and on its day. On the UTC day the
      // sale is December's (in Sofia and in Tokyo), and B's delivery after it.
      const supA: any = await createTestContact(w.org._id, { type: 'supplier', companyName: 'Sup A' } as any)
      const supB: any = await createTestContact(w.org._id, { type: 'supplier', companyName: 'Sup B' } as any)
      for (const [s, date, n] of [[supA, '2026-12-20T10:00:00.000Z', 'SM-A'], [supB, c.delivered, 'SM-B']] as const) {
        await StockMovement.create({
          orgId: w.org._id, movementNumber: n, type: 'receipt', status: 'completed', date: new Date(date), toWarehouseId: w.warehouse._id,
          contactId: s._id, createdBy: w.org._id, lines: [{ productId: w.product._id, quantity: 5, unitCost: 1, totalCost: 5 }],
        } as any)
      }
      const profit = await runAt('profitability', w.orgId, { period: { preset: 'today' }, groupBy: ['supplier'] }, now)
      expect(profit.rows.map((r: any) => r.supplierId)).toEqual([String(supB._id)])
    })
  }
})

describe("the defaults, the files' names and the books, at the turn (a fixed clock, the routes)", () => {
  const cases = [
    { zone: 'Europe/Sofia', turn: '2026-12-31T23:30:00.000Z', till: '2026-12-31T22:20:00.000Z' },
    { zone: 'Asia/Tokyo', turn: '2026-12-31T15:30:00.000Z', till: '2026-12-31T15:20:00.000Z' },
  ]
  for (const c of cases) {
    it(`${c.zone}: the year so far is the org's new year (dashboard, profit and loss, journal analysis, balance sheet), and a file is named by its today`, async () => {
      const slug = `org-ytd-${c.zone.replace('/', '-').toLowerCase()}`
      const w = await orgIn(c.zone, slug)
      const admin: any = await createTestUser(w.org._id, { role: 'admin', username: `${slug}-admin`, email: `admin@${slug}.test` } as any)
      const revenue: any = await createTestAccount(w.org._id, { code: '702', name: 'Sales', type: 'revenue', subType: 'operating_revenue' } as any)
      const cash: any = await createTestAccount(w.org._id, { code: '501', name: 'Cash', type: 'asset' } as any)
      // 00:20 on 1 January there (a moment); 1 January as a calendar date (00:00 UTC); a day of the old year.
      await entry(w.org._id, admin._id, new Date(c.till), cash, revenue, 100)
      await entry(w.org._id, admin._id, new Date('2027-01-01T00:00:00.000Z'), cash, revenue, 10)
      await entry(w.org._id, admin._id, new Date('2026-12-30T10:00:00.000Z'), cash, revenue, 1000)

      clockAt(new Date(c.turn))
      const token = await sign(admin._id)
      const base = `/org/${w.orgId}`

      const dashboard = await call('GET', `${base}/dashboard/summary`, token)
      expect(dashboard.status).toBe(200)
      expect([dashboard.json.revenue.totalRevenue, dashboard.json.revenue.periodStart])
        .toEqual([110, localDayStart('2027-01-01', c.zone).toISOString()])

      const pl = await call('GET', `${base}/accounting/report/profit-loss`, token)
      expect([pl.status, pl.json.totalRevenue]).toEqual([200, 110])

      // The journal analysis: this year's entries, each in the org's month.
      const analysis = await call('GET', `${base}/accounting/reports/journal-analysis`, token)
      expect(analysis.status).toBe(200)
      const sales = analysis.json.data.filter((r: any) => r.accountCode === '702')
      expect(sales.map((r: any) => [r.month, r.totalCredit])).toEqual([['2027-01', 110]])

      // The balance sheet as of the end of the org's today: the calendar-dated entry of 1 January in it.
      const sheet = await call('GET', `${base}/accounting/report/balance-sheet`, token)
      expect([sheet.status, sheet.json.totalAssets]).toEqual([200, 1110])

      // A report's file is named by the org's today; a SUPTO file by its Bulgarian days.
      const file = await call('POST', `${base}/reports/sales-documents/export`, token, { format: 'xlsx', params: { period: { preset: 'today' } } })
      expect([file.status, file.filename]).toEqual([200, 'sales-documents-2027-01-01.xlsx'])
      const supto = await call('GET', `${base}/supto/export/18.6?dateFrom=2027-01-01&dateTo=2027-01-01`, token)
      expect([supto.status, supto.filename]).toEqual([200, 'supto-18.6-2027-01-01-2027-01-01.xlsx'])
    })
  }

  it("Sofia: an entry of 00:20 on 1 January (22:20 UTC on the 31st) is January's: its fiscal period, the profit and loss, the trial balance, the main book, the chronology; an imported opening of 1 January still opens it", async () => {
    const w = await orgIn('Europe/Sofia', 'org-day-books')
    const admin: any = await createTestUser(w.org._id, { role: 'admin', username: 'org-day-books-admin', email: 'admin@org-day-books.test' } as any)
    const revenue: any = await createTestAccount(w.org._id, { code: '702', name: 'Sales', type: 'revenue', subType: 'operating_revenue' } as any)
    const cash: any = await createTestAccount(w.org._id, { code: '501', name: 'Cash', type: 'asset' } as any)
    const equity: any = await createTestAccount(w.org._id, { code: '101', name: 'Capital', type: 'equity' } as any)

    const at = new Date('2026-12-31T22:20:00.000Z')
    const sale: any = await entry(w.org._id, admin._id, at, cash, revenue, 100)
    const period: any = await FiscalPeriod.findById(sale.fiscalPeriodId).lean()
    const year: any = await FiscalYear.findById(period.fiscalYearId).lean()
    expect([period.name, year.name]).toEqual(['January', 'FY 2027'])
    // An imported opening of the new year: a calendar date, 00:00 UTC of 1 January.
    await entry(w.org._id, admin._id, new Date('2027-01-01T00:00:00.000Z'), cash, equity, 500, { type: 'opening', sourceModule: BOOKS_IMPORT })

    const token = await sign(admin._id)
    const pl = async (from: string, to: string) =>
      (await call('GET', `/org/${w.orgId}/accounting/report/profit-loss?startDate=${from}&endDate=${to}`, token)).json.totalRevenue
    expect([await pl('2027-01-01', '2027-01-31'), await pl('2026-12-01', '2026-12-31')]).toEqual([100, 0])

    const JAN = { from: '2027-01-01', to: '2027-01-31' }
    const DEC = { from: '2026-12-01', to: '2026-12-31' }
    const row = (rows: any[], code: string) => rows.find(r => r.code === code)
    const jan = (await trialBalance(w.orgId, JAN)).rows
    expect([row(jan, '702')?.turnoverCredit, row(jan, '501')?.openingDebit, row(jan, '501')?.turnoverDebit]).toEqual([100, 500, 100])
    expect((await trialBalance(w.orgId, DEC)).rows).toEqual([])

    const book = await mainBook(w.orgId, JAN)
    expect(book.accounts.find(a => a.code === '702')?.counters).toEqual([{ code: '501', name: 'Cash', debit: 0, credit: 100 }])
    expect((await chronology(w.orgId, revenue._id, JAN, 10)).rows.map(r => [r.date, r.credit])).toEqual([['2027-01-01', 100]])
  })

  it("Sofia, #1459: the entry of 00:20 on 1 January is January's in the document journal (window and day), the analytic trial balance, the year closingOfYear reads, and the trial balance of a fiscal period or year, whatever period it carries", async () => {
    const w = await orgIn('Europe/Sofia', 'org-day-books-bounds')
    const admin: any = await createTestUser(w.org._id, { role: 'admin', username: 'org-day-bounds-admin', email: 'admin@org-day-bounds.test' } as any)
    const revenue: any = await createTestAccount(w.org._id, { code: '702', name: 'Sales', type: 'revenue', subType: 'operating_revenue' } as any)
    const cash: any = await createTestAccount(w.org._id, { code: '501', name: 'Cash', type: 'asset' } as any)
    const till: any = await AccountingAnalytic.create({ orgId: w.org._id, root: 'КАСИ', path: 'КАСИ:Каса 1', name: 'Каса 1', nameLower: 'каса 1' })

    // Imported, so `closingOfYear` has a year to read: dated with the moment (22:20 UTC on the 31st), the bound under test.
    const at = new Date('2026-12-31T22:20:00.000Z')
    await entry(w.org._id, admin._id, at, cash, revenue, 100, {
      sourceModule: BOOKS_IMPORT, docType: 'invoice', docNumber: 'D-0001', description: 'The first sale of the year',
      lines: [
        { accountId: cash._id, side: 'debit', opNo: 1, debit: 100, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: 100, baseCredit: 0, analyticId: till._id },
        { accountId: revenue._id, side: 'credit', opNo: 1, debit: 0, credit: 100, currency: 'EUR', exchangeRate: 1, baseDebit: 0, baseCredit: 100 },
      ],
    })
    // The same moment, posted before #1452: it carries December's period.
    const december = await ensureFiscalPeriod(w.orgId, new Date('2026-12-15T12:00:00.000Z'))
    await createTestJournalEntry(w.org._id, december as any, admin._id, {
      date: at, status: 'posted', totalDebit: 7, totalCredit: 7,
      lines: [
        { accountId: cash._id, side: 'debit', debit: 7, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: 7, baseCredit: 0 },
        { accountId: revenue._id, side: 'credit', debit: 0, credit: 7, currency: 'EUR', exchangeRate: 1, baseDebit: 0, baseCredit: 7 },
      ],
    } as any)

    const JAN = { from: '2027-01-01', to: '2027-01-31' }
    const DEC = { from: '2026-12-01', to: '2026-12-31' }
    const documents = (period: typeof JAN) => runAccountingDocuments({ orgId: w.orgId, params: { period }, output: 'table', timeZone: 'Europe/Sofia' } as any)
    // The document journal's window, and the day its row shows.
    expect((await documents(JAN)).rows.map((r: any) => [r.date, r.docNumber])).toEqual([['2027-01-01', 'D-0001']])
    expect((await documents(DEC)).rows).toEqual([])

    // The analytic trial balance.
    const analytic = async (period: typeof JAN) => (await analyticTrialBalance(w.orgId, period, 'КАСИ')).rows.map(r => [r.path, r.turnoverDebit])
    expect([await analytic(JAN), await analytic(DEC)]).toEqual([[['КАСИ:Каса 1', 100]], []])

    // `closingOfYear`: 2027 holds the import, 2026 none.
    expect([(await closingOfYear(w.orgId, 2027))?.balances.get('702'), await closingOfYear(w.orgId, 2026)]).toEqual([-107, null])

    // The trial balance of a fiscal period or year reads its days: both entries are January's, whatever period each
    // carries.
    const token = await sign(admin._id)
    const tb = async (query: string) => {
      const res = await call('GET', `/org/${w.orgId}/accounting/report/trial-balance?${query}`, token)
      expect(res.status).toBe(200)
      return res.json.rows.map((r: any) => [r.code, r.debit, r.credit])
    }
    const decPeriod: any = await FiscalPeriod.findById(december).lean()
    const january: any = await FiscalPeriod.findOne({ orgId: w.org._id, fiscalYearId: { $ne: decPeriod.fiscalYearId }, name: 'January' }).lean()
    expect([await tb(`fiscalPeriodId=${january._id}`), await tb(`fiscalPeriodId=${december}`)])
      .toEqual([[['501', 107, 0], ['702', 0, 107]], []])
    expect([await tb(`fiscalYearId=${january.fiscalYearId}`), await tb(`fiscalYearId=${decPeriod.fiscalYearId}`)])
      .toEqual([[['501', 107, 0], ['702', 0, 107]], []])
  })

  it("Sofia: an export prints the org's day of a sale rung at 00:20 on 1 January (warehouse operations, the contact and the product ledger)", async () => {
    const w = await orgIn('Europe/Sofia', 'org-day-export')
    const admin: any = await createTestUser(w.org._id, { role: 'admin', username: 'org-day-export-admin', email: 'admin@org-day-export.test' } as any)
    const token = await sign(admin._id)
    const at = new Date('2026-12-31T22:20:00.000Z')
    await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'TILL-0020', type: 'cash_sale', status: 'paid', paymentMethod: 'cash', issueDate: at } as any)
    await createTestStockMovement(w.org._id, { movementNumber: 'SM-0020', type: 'dispatch', status: 'completed', fromWarehouseId: w.warehouse._id, date: at, lines: [{ productId: w.product._id, quantity: 1, unitCost: 1, totalCost: 1 }] } as any)
    const DAY = { preset: 'custom', from: '2027-01-01', to: '2027-01-01' }

    const reports = [
      { id: 'warehouse-operations', params: { operation: 'sales', groupBy: 'document', period: DAY }, number: 'documentNumber', expected: 'SM-0020' },
      { id: 'contact-ledger', params: { contactId: String(w.contact._id), period: DAY }, number: 'documentNumber', expected: 'TILL-0020' },
      { id: 'product-ledger', params: { productId: String(w.product._id), period: DAY }, number: 'documentRef', expected: 'SM-0020' },
    ]
    for (const r of reports) {
      // The sheet: the date cell is 1 January.
      const file = await call('POST', `/org/${w.orgId}/reports/${r.id}/export`, token, {
        format: 'xlsx', params: r.params, columns: [r.number, 'date'], labels: { [r.number]: 'Document', date: 'Date' },
      })
      expect([r.id, file.status]).toEqual([r.id, 200])
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(file.buffer as any)
      const lines: string[][] = []
      wb.worksheets[0].eachRow(row => { lines.push((row.values as any[]).slice(1).map(v => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '')))) })
      expect([r.id, lines.filter(l => l[0] === r.expected)]).toEqual([r.id, [[r.expected, '2027-01-01']]])

      // The PDF's rows: 01.01.2027, never 31.12.2026 (its header prints the day it was made).
      const entry = reportById(r.id)!
      const result: any = await entry.handler!({ orgId: w.orgId, params: validateParams(entry, r.params, { timeZone: 'Europe/Sofia' }), output: 'pdf', timeZone: 'Europe/Sofia' })
      const table = exportTable(result, { columns: [r.number, 'date'], labels: { [r.number]: 'Document', date: 'Date' }, locale: 'en' })
      const { html } = buildReportHtml({ title: r.id, orgName: 'Org', columns: table.columns, rows: table.rows })
      const body = html.slice(html.indexOf('<tbody>'))
      expect([r.id, body.includes('01.01.2027'), body.includes('31.12.2026')]).toEqual([r.id, true, false])
    }
  })
})

describe('through the routes, at the real clock (the turn itself under the clock preload)', () => {
  it("a Sofia org's today, this month and this year hold what it issued today; the till's sale of now with them", async () => {
    const w = await orgIn('Europe/Sofia', 'org-day-route')
    const admin: any = await createTestUser(w.org._id, { role: 'admin', username: 'org-day-admin', email: 'admin@org-day.test' } as any)
    const token = await sign(admin._id)
    const today = orgTodayNow('Europe/Sofia')
    await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'TODAY-1', status: 'sent', issueDate: new Date(today) } as any)
    await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'TILL-NOW', type: 'cash_sale', status: 'paid', paymentMethod: 'cash', issueDate: new Date() } as any)

    const run = async (id: string, preset: string) => {
      const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/reports/${id}/run`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ params: { period: { preset } } }),
      }))
      expect(res.status).toBe(200)
      return ((await res.json()) as any).rows.map((r: any) => [r.number, r.date])
    }
    for (const preset of ['today', 'this_month', 'this_year']) {
      expect([preset, await run('sales-documents', preset)]).toEqual([preset, [['TODAY-1', today]]])
      expect([preset, await run('cash-register', preset)]).toEqual([preset, [['TILL-NOW', today]]])
    }
  })
})
