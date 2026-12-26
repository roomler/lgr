import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestAccount, createTestJournalEntry, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { createApiApp } from '../../../api/src/api.js'
import { config } from 'config'
import { AccountingAnalytic, BOOKS_IMPORT, Org, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { ensureFiscalPeriod, getBalanceSheet, getTrialBalance } from 'services/biz/accounting.service'
import {
  analyticTrialBalance, chronology, documentJournal, mainBook, PeriodCrossesOpeningError, trialBalance,
} from 'services/biz/accounting-books/books-ledger'
import { localDayEnd } from 'services/biz/local-day'

/**
 * #1459: an imported opening inside a period. An opening RESTATES what the year before ended with, and a trial balance
 * is drawn inside one financial year (`books-ledger.ts#readingOf`):
 *
 * - a period across an imported opening with anything booked before it (December to January, 31 December - 1 January)
 *   is REFUSED in every book that adds up, 422 `period_crosses_opening` in our words: from its first day it would count
 *   December twice, and from the opening it would drop December unsaid (review 1 of #1461). The document journal adds
 *   nothing up and has no opening column: it reads such a period, every document of it (#1465);
 * - a period across an imported opening with nothing booked before it (the first year of books, read from December)
 *   starts at the opening: the opening is its opening column. Until #1459 its opening column was empty, and the
 *   opening, being no turnover, was nowhere;
 * - an entry of the opening's own day dated before its instant (00:20 on 1 January in Sofia, 22:20 UTC on the 31st)
 *   counts after the opening: in January's turnover, February's opening column and the balance sheet alike, and it is
 *   no entry booked before the opening.
 *
 * Every opening here is dated 1 January, as the books import writes one (`import.service.ts`, one per year): an opening
 * in the middle of a year is no case production can write, so none is tested.
 *
 * The process runs in UTC, as the server does. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock).
 */

let tzBefore: string | undefined
let app: any
beforeAll(async () => {
  tzBefore = process.env.TZ
  process.env.TZ = 'UTC'
  await setupTestDB()
  app = new Elysia().use(createApiApp())
})
afterAll(async () => {
  if (tzBefore === undefined) delete process.env.TZ
  else process.env.TZ = tzBefore
  await teardownTestDB()
}, 60_000)

const d = (iso: string) => new Date(iso.length === 10 ? `${iso}T00:00:00.000Z` : iso)
const OPENING = { type: 'opening', sourceModule: BOOKS_IMPORT }

async function books(slug: string, mode?: 'books') {
  const org: any = await createTestOrg({ slug } as any)
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.timezone': 'Europe/Sofia', ...(mode ? { 'settings.accounting.books.mode': mode } : {}) } }).exec()
  const user: any = await createTestUser(org._id, { role: 'admin', username: `${slug}-admin`, email: `a@${slug}.test` } as any)
  const cash: any = await createTestAccount(org._id, { code: '501', name: 'Cash', type: 'asset' } as any)
  const capital: any = await createTestAccount(org._id, { code: '101', name: 'Capital', type: 'equity' } as any)
  const sales: any = await createTestAccount(org._id, { code: '702', name: 'Sales', type: 'revenue', subType: 'operating_revenue' } as any)
  const till: any = await AccountingAnalytic.create({ orgId: org._id, root: 'КАСИ', path: 'КАСИ:Каса', name: 'Каса', nameLower: 'каса' })
  const orgId = String(org._id)
  /** A posted entry: debit `debit` (on the till's analytic when it is cash), credit `credit`. */
  const post = async (date: Date, debit: any, credit: any, amount: number, over: Record<string, unknown> = {}) => createTestJournalEntry(
    org._id, await ensureFiscalPeriod(orgId, date) as any, user._id, {
      date, status: 'posted', totalDebit: amount, totalCredit: amount, sourceModule: BOOKS_IMPORT,
      lines: [
        { accountId: debit._id, side: 'debit', opNo: 1, debit: amount, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: amount, baseCredit: 0, ...(debit === cash ? { analyticId: till._id } : {}) },
        { accountId: credit._id, side: 'credit', opNo: 1, debit: 0, credit: amount, currency: 'EUR', exchangeRate: 1, baseDebit: 0, baseCredit: amount },
      ],
      ...over,
    } as any,
  )
  return { org, orgId, user, cash, capital, sales, post }
}

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

/** A GET of the API as the org's admin. */
async function get(b: { user: any }, path: string) {
  const token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(b.user._id).exec())!))
  const res = await app.handle(new Request(`http://localhost/api${path}`, { headers: { authorization: `Bearer ${token}` } }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

/** POST a report's run as the org's admin. */
async function run(b: { orgId: string; user: any }, id: string, params: Record<string, unknown>) {
  const token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(b.user._id).exec())!))
  const res = await app.handle(new Request(`http://localhost/api/org/${b.orgId}/reports/${id}/run`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ params }),
  }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

const REFUSAL_2026 = { code: 'period_crosses_opening', message: 'The period crosses the opening of 2026: read 2025 and 2026 apart.', year: 2026, opening: '2026-01-01' }

/** code → [opening, turnover debit, turnover credit, closing], each balance as debit minus credit. */
async function columns(orgId: string, period: { from: string; to: string }) {
  const { rows } = await trialBalance(orgId, period)
  return Object.fromEntries(rows.map(r => [r.code, [r.openingDebit - r.openingCredit, r.turnoverDebit, r.turnoverCredit, r.closingDebit - r.closingCredit]]))
}

describe('#1459: a period across an imported opening is refused with entries before it, and starts at it without', () => {
  it('a period across an imported opening (December to January) with December booked is refused in every book that adds up, in our words; the document journal reads it', async () => {
    const b = await books('across-opening', 'books')
    await b.post(d('2025-12-15'), b.cash, b.sales, 50, { docType: 'invoice', docNumber: 'D-1' })
    await b.post(d('2026-01-01'), b.cash, b.capital, 1000, OPENING)
    await b.post(d('2026-01-15'), b.cash, b.sales, 100, { docType: 'invoice', docNumber: 'D-2' })
    const SPAN = { from: '2025-12-01', to: '2026-01-31' }

    const refusals = await Promise.all([
      captureRejection(trialBalance(b.orgId, SPAN)),
      captureRejection(analyticTrialBalance(b.orgId, SPAN, 'КАСИ')),
      captureRejection(mainBook(b.orgId, SPAN)),
      captureRejection(chronology(b.orgId, b.cash._id, SPAN, 10)),
    ])
    expect(refusals.map(e => [e instanceof PeriodCrossesOpeningError, e?.refusal?.statusCode, e?.refusal?.body]))
      .toEqual(Array(4).fill([true, 422, REFUSAL_2026]))

    // #1465: the document journal has no opening column and adds nothing up: it reads the span, December and January.
    const docs = await documentJournal(b.orgId, SPAN, undefined, 10)
    expect([docs.truncated, docs.rows.map((r: any) => r.docNumber)]).toEqual([false, ['D-1', 'D-2']])
    const report = await run(b, 'accounting-documents', { period: SPAN })
    expect([report.status, report.json?.rows?.map((r: any) => [r.date, r.docNumber])]).toEqual([200, [['2025-12-15', 'D-1'], ['2026-01-15', 'D-2']]])

    // Through the routes: 422 with our words, never a 500, in the reports and in the books' own reading.
    for (const id of ['accounting-trial-balance', 'accounting-analytic-balance', 'accounting-main-book']) {
      const res = await run(b, id, { period: SPAN, root: 'КЛИЕНТИ' })
      expect([id, res.status, res.json]).toEqual([id, 422, REFUSAL_2026])
    }
    expect(await run(b, 'accounting-chronology', { period: SPAN, accountCode: '501' })).toEqual({ status: 422, json: REFUSAL_2026 })
    for (const path of ['trial-balance', 'analytic-trial-balance', 'main-book']) {
      expect(await get(b, `/org/${b.orgId}/accounting/books/${path}?from=${SPAN.from}&to=${SPAN.to}`)).toEqual({ status: 422, json: REFUSAL_2026 })
    }

    // Each year apart reads: December in 2025, the opening and January in 2026.
    expect(await columns(b.orgId, { from: '2025-12-01', to: '2025-12-31' })).toEqual({ 501: [0, 50, 0, 50], 702: [0, 0, 50, -50] })
    expect(await columns(b.orgId, { from: '2026-01-01', to: '2026-01-31' }))
      .toEqual({ 101: [-1000, 0, 0, -1000], 501: [1000, 100, 0, 1100], 702: [0, 0, 100, -100] })
  })

  it('a period across an imported opening with nothing booked before it (the first year of books) starts at the opening, in every book', async () => {
    const b = await books('first-opening', 'books')
    await b.post(d('2026-01-01'), b.cash, b.capital, 1000, OPENING)
    await b.post(d('2026-01-15'), b.cash, b.sales, 100)
    const SPAN = { from: '2025-12-01', to: '2026-01-31' }

    const span = await columns(b.orgId, SPAN)
    expect(span).toEqual({ 101: [-1000, 0, 0, -1000], 501: [1000, 100, 0, 1100], 702: [0, 0, 100, -100] })
    // January alone reads the same.
    expect(await columns(b.orgId, { from: '2026-01-01', to: '2026-01-31' })).toEqual(span)
    // In the year's own currency, as booked: the reading starts in 2026.
    expect((await trialBalance(b.orgId, SPAN)).currency).toBe('EUR')

    const book = await mainBook(b.orgId, SPAN)
    expect(book.accounts.find(a => a.code === '702')?.counters).toEqual([{ code: '501', name: 'Cash', debit: 0, credit: 100 }])
    const chron = await chronology(b.orgId, b.cash._id, SPAN, 10)
    expect([chron.opening, chron.rows.map(r => [r.date, r.debit, r.balance])]).toEqual([1000, [['2026-01-15', 100, 1100]]])
    const analytic = (await analyticTrialBalance(b.orgId, SPAN, 'КАСИ')).rows
    expect(analytic.map(r => [r.path, r.openingDebit, r.turnoverDebit, r.closingDebit])).toEqual([['КАСИ:Каса', 1000, 100, 1100]])
    expect((await documentJournal(b.orgId, SPAN, undefined, 10)).truncated).toBe(false)
    expect((await run(b, 'accounting-trial-balance', { period: SPAN })).status).toBe(200)
  })

  it('a period across 31 December - 1 January is refused with the old year\'s last day booked; each day alone reads its own year', async () => {
    const b = await books('turn-opening', 'books')
    await b.post(d('2026-01-01'), b.cash, b.capital, 1000, OPENING)
    await b.post(d('2026-12-31'), b.cash, b.sales, 20)
    await b.post(d('2027-01-01'), b.cash, b.capital, 1020, OPENING)
    await b.post(d('2027-01-01'), b.cash, b.sales, 5)

    const refused = await captureRejection(trialBalance(b.orgId, { from: '2026-12-31', to: '2027-01-01' }))
    expect(refused?.refusal?.body).toEqual({ ...REFUSAL_2026, message: 'The period crosses the opening of 2027: read 2026 and 2027 apart.', year: 2027, opening: '2027-01-01' })
    expect(await columns(b.orgId, { from: '2026-12-31', to: '2026-12-31' }))
      .toEqual({ 101: [-1000, 0, 0, -1000], 501: [1000, 20, 0, 1020], 702: [0, 0, 20, -20] })
    expect(await columns(b.orgId, { from: '2027-01-01', to: '2027-01-01' }))
      .toEqual({ 101: [-1020, 0, 0, -1020], 501: [1020, 5, 0, 1025], 702: [0, 0, 5, -5] })
  })

  it("Sofia: an entry of the opening's own day dated before its instant (00:20 on 1 January, 22:20 UTC on the 31st) counts after it, in January's turnover, February's opening and the balance sheet", async () => {
    const b = await books('opening-day-moment', 'books')
    await b.post(d('2027-01-01'), b.cash, b.capital, 500, OPENING)
    await b.post(d('2026-12-31T22:20:00.000Z'), b.cash, b.sales, 100, { sourceModule: 'pos' })

    expect((await columns(b.orgId, { from: '2027-01-01', to: '2027-01-31' }))[501]).toEqual([500, 100, 0, 600])
    expect((await columns(b.orgId, { from: '2027-02-01', to: '2027-02-28' }))[501]).toEqual([600, 0, 0, 600])
    expect((await chronology(b.orgId, b.cash._id, { from: '2027-02-01', to: '2027-02-28' }, 10)).opening).toBe(600)

    const endOfFebruary = localDayEnd('2027-02-28', 'Europe/Sofia')
    const sheet = await getBalanceSheet(b.orgId, endOfFebruary)
    expect(sheet.assets.find(r => r.account.startsWith('501'))?.balance).toBe(600)
    const balances = await getTrialBalance(b.orgId, { asOf: endOfFebruary })
    expect(balances.find(r => r.code === '501')?.debit).toBe(600)
  })
})
