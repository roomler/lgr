import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestAccount, createTestJournalEntry, createTestOrg, createTestUser } from '../helpers/factories'
import { AccountingAnalytic, BOOKS_IMPORT, Org } from 'db/models'
import { ensureFiscalPeriod, getBalanceSheet, getTrialBalance } from 'services/biz/accounting.service'
import { analyticTrialBalance, chronology, closingOfYear, mainBook, trialBalance } from 'services/biz/accounting-books/books-ledger'
import { localDayEnd } from 'services/biz/local-day'

/**
 * #1459: an imported opening inside a period. An opening RESTATES what the year before ended with, so a period that
 * holds one starts at it, in every book (`books-ledger.ts#readingOf`): the opening is its opening column, and the
 * turnover is what moved from the opening's day on. Until #1459 such a period left the opening out entirely: its
 * opening column was what stood at the period's first day, and the opening, being no turnover, was nowhere.
 *
 * - a period across an imported opening (December to January) shows that opening, and not the December it restates;
 * - a full year whose books start in July (the first opening mid-year) holds that opening;
 * - a period across 31 December - 1 January reads the new year's opening;
 * - an entry of the opening's own day dated before its instant (00:20 on 1 January in Sofia, 22:20 UTC on the 31st)
 *   counts after the opening: in January's turnover, February's opening column and the balance sheet alike.
 *
 * The process runs in UTC, as the server does. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock).
 */

let tzBefore: string | undefined
beforeAll(async () => {
  tzBefore = process.env.TZ
  process.env.TZ = 'UTC'
  await setupTestDB()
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
  return { org, orgId, cash, capital, sales, post }
}

/** code → [opening, turnover debit, turnover credit, closing], each balance as debit minus credit. */
async function columns(orgId: string, period: { from: string; to: string }) {
  const { rows } = await trialBalance(orgId, period)
  return Object.fromEntries(rows.map(r => [r.code, [r.openingDebit - r.openingCredit, r.turnoverDebit, r.turnoverCredit, r.closingDebit - r.closingCredit]]))
}

describe('#1459: a period that holds an imported opening starts at it, in every book', () => {
  it('a period across an imported opening (December to January) shows the opening in its opening column, and not the December it restates', async () => {
    const b = await books('across-opening', 'books')
    await b.post(d('2025-12-15'), b.cash, b.sales, 50)
    await b.post(d('2026-01-01'), b.cash, b.capital, 1000, OPENING)
    await b.post(d('2026-01-15'), b.cash, b.sales, 100)
    const SPAN = { from: '2025-12-01', to: '2026-01-31' }

    const span = await columns(b.orgId, SPAN)
    expect(span).toEqual({ 101: [-1000, 0, 0, -1000], 501: [1000, 100, 0, 1100], 702: [0, 0, 100, -100] })
    // January alone reads the same: the opening restates December.
    expect(await columns(b.orgId, { from: '2026-01-01', to: '2026-01-31' })).toEqual(span)
    // In the year's own currency, as booked: the reading starts in 2026.
    expect((await trialBalance(b.orgId, SPAN)).currency).toBe('EUR')

    const book = await mainBook(b.orgId, SPAN)
    expect(book.accounts.find(a => a.code === '702')?.counters).toEqual([{ code: '501', name: 'Cash', debit: 0, credit: 100 }])
    const chron = await chronology(b.orgId, b.cash._id, SPAN, 10)
    expect([chron.opening, chron.rows.map(r => [r.date, r.debit, r.balance])]).toEqual([1000, [['2026-01-15', 100, 1100]]])
    const analytic = (await analyticTrialBalance(b.orgId, SPAN, 'КАСИ')).rows
    expect(analytic.map(r => [r.path, r.openingDebit, r.turnoverDebit, r.closingDebit])).toEqual([['КАСИ:Каса', 1000, 100, 1100]])
  })

  it('a full year whose books start in July holds that first opening, and so does the year closingOfYear reads', async () => {
    const b = await books('mid-year-opening')
    await b.post(d('2026-07-01'), b.cash, b.capital, 700, OPENING)
    await b.post(d('2026-08-10'), b.cash, b.sales, 30)

    expect(await columns(b.orgId, { from: '2026-01-01', to: '2026-12-31' }))
      .toEqual({ 101: [-700, 0, 0, -700], 501: [700, 30, 0, 730], 702: [0, 0, 30, -30] })
    expect((await closingOfYear(b.orgId, 2026))?.balances.get('501')).toBe(730)
    // A period that ends on the opening's day holds it too.
    expect(await columns(b.orgId, { from: '2026-06-30', to: '2026-07-01' })).toEqual({ 101: [-700, 0, 0, -700], 501: [700, 0, 0, 700] })
  })

  it("a period across 31 December - 1 January reads the new year's opening", async () => {
    const b = await books('turn-opening', 'books')
    await b.post(d('2026-01-01'), b.cash, b.capital, 1000, OPENING)
    await b.post(d('2026-12-31'), b.cash, b.sales, 20)
    await b.post(d('2027-01-01'), b.cash, b.capital, 1020, OPENING)
    await b.post(d('2027-01-01'), b.cash, b.sales, 5)

    expect(await columns(b.orgId, { from: '2026-12-31', to: '2027-01-01' }))
      .toEqual({ 101: [-1020, 0, 0, -1020], 501: [1020, 5, 0, 1025], 702: [0, 0, 5, -5] })
    // The old year's last day alone still ends at the old year's balance.
    expect(await columns(b.orgId, { from: '2026-12-31', to: '2026-12-31' }))
      .toEqual({ 101: [-1000, 0, 0, -1000], 501: [1000, 20, 0, 1020], 702: [0, 0, 20, -20] })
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
