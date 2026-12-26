import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestAccount, createTestContact, createTestJournalEntry, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { journalController } from '../../../api/src/accounting/controllers/journal.controller.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { ensureFiscalPeriod } from 'services/biz/accounting.service'
import { captureRejection } from '../helpers/capture-rejection'
import {
  createMovementReversalEntry, createMovementValuationEntry, createPaymentJournalEntry, createPOSSessionJournalEntry, createReversalEntry,
} from 'services/biz/auto-journal.service'
import { drainPostings, postingHealth } from 'services/biz/postings/posting.service'
import { retireAutomaticPayments } from 'services/biz/cash-settlement.service'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { Account, FiscalPeriod, FiscalYear, Journal, JournalEntry, Org, PostingJob } from 'db/models'

/**
 * #1459: a closed or locked fiscal period, or year, refuses a posting, in our own words.
 *
 * - **By hand** (`POST /journal/:id/post`, `postJournalEntry`): 409 `period_closed`, the period or year named, nothing
 *   moved. The period of the entry's DAY is read as well as the one it carries: a draft's date can be edited after.
 * - **A draft is still made in a closed period**: it moves nothing and no report reads it, and the accountant prepares a
 *   correction before reopening. Posting it is what is refused.
 * - **Automatically** (`auto-journal.service.ts`: an issued invoice, a payment, a movement's valuation and its reversal,
 *   a till's close): the document stands, and its entry waits as a DRAFT with why (`heldBack`), which the journal's
 *   banner lists (`GET /journal/postings`, `held`). Posted by hand once the period is open again, it is held no more.
 * - **Only the period of the entry's DAY counts** (review 1 of #1461): a draft whose date moves goes to that day's
 *   period, and posts there.
 * - **The reversal of a held entry is held too**, naming it, listed after it, and posted after it.
 * - **A void into a closed period is refused** (409 `period_closed`); the automatic retire of a counter payment undoes
 *   a closed period's entry by a reversal dated today instead (held if today's period is closed).
 * - #1465: **a draft made by hand takes its day's period**, whatever its body names; **a reversal held for an entry
 *   follows it** (deleted with its deleted draft, voided with it voided), and **posts only on or after its day**.
 * - #1467: **an entry is never undone twice, and a reversal never stands without its original**: its void takes
 *   every reversal of it with it, a posted one too (refused, naming both, while either's books are closed); a reversal is
 *   not voided alone while its original is posted, not posted before it, not deleted alone while it stands, and its
 *   lines are not edited; a draft original is not deleted under a posted reversal; and a retire refused half-way moves
 *   no balance.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController).use(journalController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const NOVEMBER = new Date('2026-11-16T00:00:00.000Z')

/** An org that posts every event at once (auto-post on), with a store and an article. */
async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const customer = await createTestContact(org._id, { companyName: 'Customer Ltd', type: 'customer' } as any)
  const main = await createTestWarehouse(org._id, { name: 'Main store', isDefault: true } as any)
  const bolt = await createTestProduct(org._id, { sku: 'BOLT-01', name: 'Bolt M8', purchasePrice: 5, sellingPrice: 9, taxRate: 20 } as any)
  await createTestStockLevel(org._id, bolt._id, main._id, { quantity: 100, availableQuantity: 100, avgCost: 5 })
  const cash = await createTestAccount(org._id, { name: 'Cash', type: 'asset' })
  const receivable = await createTestAccount(org._id, { name: 'Receivable', type: 'asset' })
  const revenue = await createTestAccount(org._id, { name: 'Revenue', type: 'revenue', subType: 'operating_revenue' } as any)
  const inventory = await createTestAccount(org._id, { name: 'Inventory', type: 'asset' })
  const cogs = await createTestAccount(org._id, { name: 'COGS', type: 'expense' })
  const sale = await Journal.create({ orgId: org._id, name: 'Sales', code: 'S1', type: 'sale' })
  const cashJ = await Journal.create({ orgId: org._id, name: 'Cash', code: 'C1', type: 'cash', defaultDebitAccountId: cash._id })
  await Org.updateOne({ _id: org._id }, {
    $set: {
      'settings.accounting.defaultSaleJournalId': sale._id,
      'settings.accounting.defaultCashJournalId': cashJ._id,
      'settings.accounting.defaultBankJournalId': cashJ._id,
      'settings.accounting.defaultReceivableAccountId': receivable._id,
      'settings.accounting.defaultRevenueAccountId': revenue._id,
      'settings.accounting.autoPostInvoiceEntries': true,
      'settings.accounting.autoPostPaymentEntries': true,
      'settings.inventory.defaultInventoryAccountId': inventory._id,
      'settings.inventory.defaultCOGSAccountId': cogs._id,
      'settings.inventory.autoPostJournalEntries': true,
    },
  }).exec()
  const november = await ensureFiscalPeriod(orgId, NOVEMBER)
  const now = await ensureFiscalPeriod(orgId, new Date())
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const setPeriod = (id: string, status: 'open' | 'closed' | 'locked') => FiscalPeriod.updateOne({ _id: id, orgId }, { $set: { status } }).exec()
  const setYear = async (periodId: string, status: 'open' | 'closed' | 'locked') => {
    const period: any = await FiscalPeriod.findById(periodId).lean()
    await FiscalYear.updateOne({ _id: period.fiscalYearId, orgId }, { $set: { status } }).exec()
  }
  const entry = (id: unknown) => JournalEntry.findById(id).lean().exec() as Promise<any>
  return { org, orgId, user, customer, main, bolt, cash, receivable, revenue, inventory, cashJ, november: String(november), now: String(now), call, setPeriod, setYear, entry }
}

type World = Awaited<ReturnType<typeof world>>

/** A draft made by hand: 10 on cash against revenue, on `date`. */
async function handDraft(w: World, date: string) {
  const res = await w.call('POST', '/accounting/journal', {
    date, description: 'A correction', lines: [
      { accountId: String(w.cash._id), debit: 10, credit: 0 },
      { accountId: String(w.revenue._id), debit: 0, credit: 10 },
    ],
  })
  expect(res.status).toBe(200)
  return String(res.json.journalEntry.id)
}

const balanceOf = async (account: any) => ((await Account.findById(account._id).lean().exec()) as any).balance

describe('#1459: a post by hand', () => {
  it('into a closed period is refused in our words (409 period_closed), moving nothing; a draft is still made there; reopened, it posts', async () => {
    const w = await world()
    await w.setPeriod(w.november, 'closed')
    const id = await handDraft(w, '2026-11-20')
    expect((await w.entry(id)).status).toBe('draft')

    const refused = await w.call('POST', `/accounting/journal/${id}/post`)
    expect(refused.status).toBe(409)
    expect(refused.json).toEqual({ code: 'period_closed', message: 'The fiscal period November of FY 2026 is closed: nothing is posted into it until it is open again.' })
    expect([(await w.entry(id)).status, await balanceOf(w.cash)]).toEqual(['draft', 0])

    await w.setPeriod(w.november, 'locked')
    expect((await w.call('POST', `/accounting/journal/${id}/post`)).json.message).toBe('The fiscal period November of FY 2026 is locked: nothing is posted into it until it is open again.')

    await w.setPeriod(w.november, 'open')
    const posted = await w.call('POST', `/accounting/journal/${id}/post`)
    expect([posted.status, posted.json.journalEntry.status, await balanceOf(w.cash)]).toEqual([200, 'posted', 10])
  })

  it('into an open period of a locked or closed year is refused, naming the year', async () => {
    const w = await world()
    const id = await handDraft(w, '2026-11-20')
    await w.setYear(w.november, 'locked')
    const refused = await w.call('POST', `/accounting/journal/${id}/post`)
    expect([refused.status, refused.json.code, refused.json.message])
      .toEqual([409, 'period_closed', 'The fiscal year FY 2026 is locked: nothing is posted into it until it is open again.'])
    await w.setYear(w.november, 'closed')
    expect((await w.call('POST', `/accounting/journal/${id}/post`)).status).toBe(409)
    await w.setYear(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${id}/post`)).status).toBe(200)
  })

  it("of a draft whose date was moved into a closed period is refused, whatever period it was made in", async () => {
    const w = await world()
    const id = await handDraft(w, '2026-12-05')
    await w.setPeriod(w.november, 'closed')
    expect((await w.call('PUT', `/accounting/journal/${id}`, { date: '2026-11-25' })).status).toBe(200)
    expect(String((await w.entry(id)).fiscalPeriodId)).toBe(w.november)
    const refused = await w.call('POST', `/accounting/journal/${id}/post`)
    expect([refused.status, refused.json.code]).toEqual([409, 'period_closed'])
  })

  it('of a draft made in a closed November and moved to 5 December posts: its period follows its day (P1)', async () => {
    const w = await world()
    await w.setPeriod(w.november, 'closed')
    const id = await handDraft(w, '2026-11-20')
    expect((await w.call('PUT', `/accounting/journal/${id}`, { date: '2026-12-05' })).status).toBe(200)
    const december = await ensureFiscalPeriod(w.orgId, new Date('2026-12-05T00:00:00.000Z'))
    expect(String((await w.entry(id)).fiscalPeriodId)).toBe(String(december))
    const posted = await w.call('POST', `/accounting/journal/${id}/post`)
    expect([posted.status, posted.json.journalEntry.status, await balanceOf(w.cash)]).toEqual([200, 'posted', 10])

    // A draft that carries the closed November, as one made before #1465 with it named in its body, and is dated 6
    // December posts too: only its day counts.
    const named = await createTestJournalEntry(w.org._id, w.november as any, w.user._id, {
      date: new Date('2026-12-06T00:00:00.000Z'), status: 'draft', totalDebit: 5, totalCredit: 5, lines: [
        { accountId: w.cash._id, debit: 5, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: 5, baseCredit: 0 },
        { accountId: w.revenue._id, debit: 0, credit: 5, currency: 'EUR', exchangeRate: 1, baseDebit: 0, baseCredit: 5 },
      ],
    } as any)
    expect(String((await w.entry(named.id)).fiscalPeriodId)).toBe(w.november)
    expect((await w.call('POST', `/accounting/journal/${named.id}/post`)).status).toBe(200)
  })

  it("#1465: a draft made by hand takes its day's period, whatever period its body names", async () => {
    const w = await world()
    await w.setPeriod(w.november, 'closed')
    const made = await w.call('POST', '/accounting/journal', {
      date: '2026-12-06', fiscalPeriodId: w.november, description: 'Named into November', lines: [
        { accountId: String(w.cash._id), debit: 5, credit: 0 },
        { accountId: String(w.revenue._id), debit: 0, credit: 5 },
      ],
    })
    expect(made.status).toBe(200)
    const december = await ensureFiscalPeriod(w.orgId, new Date('2026-12-06T00:00:00.000Z'))
    expect(String((await w.entry(made.json.journalEntry.id)).fiscalPeriodId)).toBe(String(december))
    // And the list of December's period holds it, November's does not.
    const listed = async (period: string) => (await w.call('GET', `/accounting/journal?fiscalPeriodId=${period}`)).json.journalEntries.map((e: any) => String(e.id ?? e._id))
    expect([await listed(String(december)), await listed(w.november)]).toEqual([[String(made.json.journalEntry.id)], []])
    expect((await w.call('POST', `/accounting/journal/${made.json.journalEntry.id}/post`)).status).toBe(200)
  })

  it('dated in a year typed by hand and closed, which has no periods, is refused naming the year', async () => {
    const w = await world()
    await FiscalYear.create({ orgId: w.org._id, name: 'FY 2024', startDate: new Date('2024-01-01T00:00:00.000Z'), endDate: new Date('2024-12-31T00:00:00.000Z'), status: 'closed' })
    // A draft that carries another period, as one made before #1465 with it named in its body: none is made for its
    // day, so the year's own dates are what hold it.
    const made = await createTestJournalEntry(w.org._id, w.november as any, w.user._id, {
      date: new Date('2024-06-10T00:00:00.000Z'), status: 'draft', totalDebit: 10, totalCredit: 10, lines: [
        { accountId: w.cash._id, debit: 10, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: 10, baseCredit: 0 },
        { accountId: w.revenue._id, debit: 0, credit: 10, currency: 'EUR', exchangeRate: 1, baseDebit: 0, baseCredit: 10 },
      ],
    } as any)
    expect(await FiscalPeriod.countDocuments({ orgId: w.org._id, startDate: { $lte: new Date('2024-06-10T12:00:00.000Z') }, endDate: { $gte: new Date('2024-06-10T00:00:00.000Z') } })).toBe(0)
    const refused = await w.call('POST', `/accounting/journal/${made.id}/post`)
    expect([refused.status, refused.json]).toEqual([409, { code: 'period_closed', message: 'The fiscal year FY 2024 is closed: nothing is posted into it until it is open again.' }])
  })
})

describe('#1459: a void into a closed period', () => {
  /** A posted entry of `date`, made by hand. */
  async function postedOn(w: World, date: string) {
    const id = await handDraft(w, date)
    expect((await w.call('POST', `/accounting/journal/${id}/post`)).status).toBe(200)
    return id
  }

  it('by hand is refused (409 period_closed), moving nothing; reopened, it voids', async () => {
    const w = await world()
    const id = await postedOn(w, '2026-11-20')
    await w.setPeriod(w.november, 'closed')
    const refused = await w.call('POST', `/accounting/journal/${id}/void`)
    expect([refused.status, refused.json]).toEqual([409, { code: 'period_closed', message: 'The fiscal period November of FY 2026 is closed: nothing is posted into it until it is open again.' }])
    expect([(await w.entry(id)).status, await balanceOf(w.cash)]).toEqual(['posted', 10])
    await w.setYear(w.november, 'locked')
    await w.setPeriod(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${id}/void`)).status).toBe(409)
    await w.setYear(w.november, 'open')
    const voided = await w.call('POST', `/accounting/journal/${id}/void`)
    expect([voided.status, (await w.entry(id)).status, await balanceOf(w.cash)]).toEqual([200, 'voided', 0])
  })

  it("the automatic retire of a counter payment undoes a closed period's entry by a reversal dated today, once; held if today's period is closed; voids it in an open one", async () => {
    const w = await world()
    const invoice = { id: new mongoose.Types.ObjectId().toString(), direction: 'outgoing', type: 'invoice', invoiceNumber: 'INV-9', contactId: String(w.customer._id), currency: 'EUR', exchangeRate: 1, createdBy: String(w.user._id) }
    const pay = (date: string) => createPaymentJournalEntry(w.orgId, invoice, { amount: 12, method: 'cash', date: new Date(date) }, { receivableAccountId: String(w.receivable._id) }, { journalId: String(w.cashJ._id) }, true) as Promise<any>
    const reversalsOf = (id: unknown) => JournalEntry.find({ orgId: w.org._id, postingKey: `retired:${id}` }).lean().exec() as Promise<any[]>

    // Its period closed: the entry stands, a reversal dated today undoes it, posted.
    const closedOne = await pay('2026-11-20T10:00:00.000Z')
    const closedToo = await pay('2026-11-21T10:00:00.000Z')
    await w.setPeriod(w.november, 'closed')
    const before = Date.now()
    await retireAutomaticPayments([{ journalEntryId: closedOne.id }])
    await retireAutomaticPayments([{ journalEntryId: closedOne.id }])
    const [reversal, ...more] = await reversalsOf(closedOne.id)
    expect(more).toEqual([])
    expect((await w.entry(closedOne.id)).status).toBe('posted')
    expect([reversal.status, reversal.heldBack, reversal.date.getTime() >= before - 1000, String(reversal.sourceId)]).toEqual(['posted', undefined, true, invoice.id])
    expect(reversal.lines.map((l: any) => [String(l.accountId), l.debit, l.credit])).toEqual([
      [String(w.cash._id), 0, 12], [String(w.receivable._id), 12, 0],
    ])

    // Today's period closed too: the reversal waits as a draft, with why.
    const todays = await ensureFiscalPeriod(w.orgId, new Date())
    await w.setPeriod(String(todays), 'closed')
    await retireAutomaticPayments([{ journalEntryId: closedToo.id }])
    const [held] = await reversalsOf(closedToo.id)
    expect([held.status, held.heldBack?.code, (await w.entry(closedToo.id)).status]).toEqual(['draft', 'period_closed', 'posted'])

    // Its period open: voided, as before, and no reversal.
    await w.setPeriod(w.november, 'open')
    const openOne = await pay('2026-11-22T10:00:00.000Z')
    await retireAutomaticPayments([{ journalEntryId: openOne.id }])
    expect([(await w.entry(openOne.id)).status, (await reversalsOf(openOne.id)).length]).toEqual(['voided', 0])
  })
})

describe('#1459: an automatic posting into a closed period waits as a draft, with why', () => {
  it("an issued invoice stands; its entry is a draft held back, on the journal's banner; posted by hand once reopened, it is held no more", async () => {
    const w = await world()
    await w.setPeriod(w.november, 'closed')
    const draft = await w.call('POST', '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: String(w.customer._id), issueDate: '2026-11-16', currency: 'EUR',
      paymentMethod: 'bank_transfer',
      lines: [{ productId: String(w.bolt._id), warehouseId: String(w.main._id), description: 'Bolt M8', quantity: 3, unit: 'pcs', unitPrice: 10, taxRate: 20 }],
      subtotal: 30, total: 36,
    })
    expect(draft.status).toBe(200)
    const invoiceId = String(draft.json.invoice.id || draft.json.invoice._id)
    expect((await w.call('POST', `/invoices/${invoiceId}/send`, {})).status).toBe(200)

    // The job is done: nothing to retry eight times, and nothing failed.
    await drainPostings()
    const job: any = await PostingJob.findOne({ orgId: w.orgId, postingKey: `invoice.posted:${invoiceId}` }).lean().exec()
    expect(job.state).toBe('done')
    const held = await w.entry(job.journalEntryId)
    expect([held.status, held.postedAt, held.heldBack?.code, held.heldBack?.reason]).toEqual([
      'draft', undefined, 'period_closed', 'The fiscal period November of FY 2026 is closed: nothing is posted into it until it is open again.',
    ])

    const banner = await w.call('GET', '/accounting/journal/postings')
    expect([banner.status, banner.json.held, banner.json.heldEntries.map((e: any) => [e.id, e.reason])])
      .toEqual([200, 1, [[String(held._id), held.heldBack.reason]]])

    expect((await w.call('POST', `/accounting/journal/${held._id}/post`)).status).toBe(409)
    await w.setPeriod(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${held._id}/post`)).status).toBe(200)
    const posted = await w.entry(held._id)
    expect([posted.status, posted.heldBack]).toEqual(['posted', undefined])
    expect((await w.call('GET', '/accounting/journal/postings')).json.held).toBe(0)
  })

  it("a payment, a movement's valuation, its reversal and a till's close each wait as a draft with why; in an open period each is posted", async () => {
    const w = await world()
    const invoice = { id: new mongoose.Types.ObjectId().toString(), direction: 'outgoing', type: 'invoice', invoiceNumber: 'INV-1', contactId: String(w.customer._id), currency: 'EUR', exchangeRate: 1, createdBy: String(w.user._id) }
    const movement = (n: number) => ({ id: new mongoose.Types.ObjectId().toString(), type: 'receipt', movementNumber: `MV-${n}`, toWarehouseId: String(w.main._id), createdBy: String(w.user._id) })
    const lines = [{ productId: String(w.bolt._id), quantity: 2, unitCost: 5 }]
    const posting = async (n: number, date: Date) => {
      const payment = await createPaymentJournalEntry(w.orgId, invoice, { amount: 12, method: 'cash', date }, { receivableAccountId: String(w.receivable._id) }, { journalId: String(w.cashJ._id) }, true)
      const valuation = await createMovementValuationEntry(w.orgId, movement(n), lines, date)
      const original = await createTestJournalEntry(w.org._id, w.now as any, w.user._id, {
        status: 'posted', totalDebit: 1, totalCredit: 1, lines: [
          { accountId: w.cash._id, debit: 1, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: 1, baseCredit: 0 },
          { accountId: w.revenue._id, debit: 0, credit: 1, currency: 'EUR', exchangeRate: 1, baseDebit: 0, baseCredit: 1 },
        ],
      } as any)
      const reversal = await createMovementReversalEntry(w.orgId, { ...movement(n + 1), date }, original as any)
      return [payment, valuation, reversal]
    }
    const state = async (entries: any[]) => Promise.all(entries.map(async e => {
      const stored = await w.entry(e.id)
      return [stored.status, stored.heldBack?.code ?? null]
    }))

    await w.setPeriod(w.november, 'closed')
    expect(await state(await posting(1, new Date('2026-11-20T10:00:00.000Z')))).toEqual([['draft', 'period_closed'], ['draft', 'period_closed'], ['draft', 'period_closed']])
    await w.setPeriod(w.november, 'open')
    expect(await state(await posting(3, new Date('2026-11-21T10:00:00.000Z')))).toEqual([['posted', null], ['posted', null], ['posted', null]])

    // A till's close is dated now: its period closed, its entry waits too.
    const session = { id: new mongoose.Types.ObjectId().toString(), sessionNumber: 'S-1', cashierId: String(w.user._id), currency: 'EUR' }
    const rows = [{ type: 'sale', status: 'completed', total: 12, taxTotal: 2, payments: [{ method: 'cash', amount: 12 }] }]
    const accounts = { receivableAccountId: String(w.receivable._id), revenueAccountId: String(w.revenue._id) }
    await w.setPeriod(w.now, 'closed')
    const closed = await createPOSSessionJournalEntry(w.orgId, session, rows, accounts, { journalId: String(w.cashJ._id) }, true)
    expect(await state([closed!.journalEntry])).toEqual([['draft', 'period_closed']])
    await w.setPeriod(w.now, 'open')
    const open = await createPOSSessionJournalEntry(w.orgId, { ...session, id: new mongoose.Types.ObjectId().toString(), sessionNumber: 'S-2' }, rows, accounts, { journalId: String(w.cashJ._id) }, true)
    expect(await state([open!.journalEntry])).toEqual([['posted', null]])

    // The banner names each one held: the payment, the valuation, the reversal and the till's close.
    expect((await w.call('GET', '/accounting/journal/postings')).json.held).toBe(4)
    // And the node's health counts them: their jobs are done, so neither owed nor failed has them.
    expect(await postingHealth()).toMatchObject({ owed: 0, failed: 0, held: 4 })
  })

  it("the reversal of a held entry is held too, naming it, listed after it, posted after it: a closed November's valuation reverted in an open December is not lost", async () => {
    const w = await world()
    const movement = (n: number) => ({ id: new mongoose.Types.ObjectId().toString(), type: 'receipt', movementNumber: `MV-${n}`, toWarehouseId: String(w.main._id), createdBy: String(w.user._id) })
    await w.setPeriod(w.november, 'closed')
    // 00:30 on 20 November in Sofia, 22:30 UTC on the 19th: the banner shows the org's day.
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.timezone': 'Europe/Sofia' } }).exec()
    const original: any = await createMovementValuationEntry(w.orgId, movement(1), [{ productId: String(w.bolt._id), quantity: 2, unitCost: 5 }], new Date('2026-11-19T22:30:00.000Z'))
    expect([original.status, original.heldBack?.code]).toEqual(['draft', 'period_closed'])

    // Reverted in December, which is open: the reversal waits for its original.
    const reversal: any = await createMovementReversalEntry(w.orgId, { ...movement(2), date: new Date('2026-12-05T10:00:00.000Z') }, original)
    const stored = await w.entry(reversal.id)
    expect([stored.status, stored.heldBack?.code, String(stored.heldBack?.originalId), stored.heldBack?.reason]).toEqual([
      'draft', 'original_held', String(original.id),
      `It reverses ${original.entryNumber}, which is held itself: post ${original.entryNumber} first, then this one.`,
    ])
    const banner = async () => (await w.call('GET', '/accounting/journal/postings')).json
    // Listed after it, each on the org's day.
    expect((await banner()).heldEntries.map((e: any) => [e.id, e.code, e.day])).toEqual([
      [String(original.id), 'period_closed', '2026-11-20'], [String(reversal.id), 'original_held', '2026-12-05'],
    ])

    // Posted before its original: refused in our words.
    const early = await w.call('POST', `/accounting/journal/${reversal.id}/post`)
    expect([early.status, early.json]).toEqual([409, {
      code: 'original_held', message: `This entry reverses ${original.entryNumber}, which is not posted: post ${original.entryNumber} first.`,
    }])

    // November reopened: the original posts from the banner, and the banner lists its reversal next.
    await w.setPeriod(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${original.id}/post`)).status).toBe(200)
    expect((await banner()).heldEntries.map((e: any) => e.id)).toEqual([String(reversal.id)])
    const posted = await w.call('POST', `/accounting/journal/${reversal.id}/post`)
    expect([posted.status, (await w.entry(reversal.id)).heldBack, (await banner()).held]).toEqual([200, undefined, 0])
  })
})

/** A November valuation held in its closed period, and its reversal held for it in an open December, on `day`. */
async function heldPair(w: World, day = '2026-12-05') {
  const movement = (n: number) => ({ id: new mongoose.Types.ObjectId().toString(), type: 'receipt', movementNumber: `MV-${n}`, toWarehouseId: String(w.main._id), createdBy: String(w.user._id) })
  await w.setPeriod(w.november, 'closed')
  const original: any = await createMovementValuationEntry(w.orgId, movement(1), [{ productId: String(w.bolt._id), quantity: 2, unitCost: 5 }], new Date('2026-11-20T10:00:00.000Z'))
  const reversal: any = await createMovementReversalEntry(w.orgId, { ...movement(2), date: new Date(`${day}T10:00:00.000Z`) }, original)
  expect([(await w.entry(original.id)).heldBack?.code, (await w.entry(reversal.id)).heldBack?.code]).toEqual(['period_closed', 'original_held'])
  return { original, reversal }
}
const banner = async (w: World) => (await w.call('GET', '/accounting/journal/postings')).json

describe('#1465: the reversal held for an entry follows it', () => {
  it('its original draft deleted by hand: the reversal is deleted with it, and the banner lists neither', async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    expect((await banner(w)).held).toBe(2)
    expect((await w.call('DELETE', `/accounting/journal/${original.id}`)).status).toBe(200)
    expect([await w.entry(original.id), await w.entry(reversal.id), (await banner(w)).held]).toEqual([null, null, 0])
  })

  it('its original draft voided (a withdrawn payment\'s retire): the reversal is voided with it', async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    await retireAutomaticPayments([{ journalEntryId: original.id }])
    expect([(await w.entry(original.id)).status, (await w.entry(reversal.id)).status, (await banner(w)).held]).toEqual(['voided', 'voided', 0])
  })

  it('its original posted once reopened, then voided by hand: the reversal still held for it is voided with it', async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    await w.setPeriod(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${original.id}/post`)).status).toBe(200)
    expect((await w.call('POST', `/accounting/journal/${original.id}/void`)).status).toBe(200)
    expect([(await w.entry(original.id)).status, (await w.entry(reversal.id)).status, (await banner(w)).held]).toEqual(['voided', 'voided', 0])
  })

  it('another entry deleted or voided leaves it held', async () => {
    const w = await world()
    const { reversal } = await heldPair(w)
    const other = await handDraft(w, '2026-12-07')
    expect((await w.call('DELETE', `/accounting/journal/${other}`)).status).toBe(200)
    expect([(await w.entry(reversal.id)).status, (await w.entry(reversal.id)).heldBack?.code]).toEqual(['draft', 'original_held'])
  })

  it('its original dated again after it: posting it is refused in our words until it is dated on or after its original', async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    // The accountant moves the held original out of the closed November into an open December, after its reversal.
    expect((await w.call('PUT', `/accounting/journal/${original.id}`, { date: '2026-12-10' })).status).toBe(200)
    expect((await w.call('POST', `/accounting/journal/${original.id}/post`)).status).toBe(200)
    const early = await w.call('POST', `/accounting/journal/${reversal.id}/post`)
    expect([early.status, early.json]).toEqual([409, {
      code: 'reversal_before_original',
      message: `This entry reverses ${original.entryNumber}, dated 2026-12-10, after this entry's 2026-12-05: date this entry 2026-12-10 or later, then post it.`,
    }])
    expect((await w.entry(reversal.id)).status).toBe('draft')
    // Dated on its original's day, it posts.
    expect((await w.call('PUT', `/accounting/journal/${reversal.id}`, { date: '2026-12-10' })).status).toBe(200)
    expect((await w.call('POST', `/accounting/journal/${reversal.id}/post`)).status).toBe(200)
  })
})

/** What the books hold on `account`: its posted lines, debit less credit, as every report reads them. */
async function booked(w: World, account: any): Promise<number> {
  const entries: any[] = await JournalEntry.find({ orgId: w.org._id, status: 'posted' }).lean().exec()
  const lines = entries.flatMap(e => e.lines).filter((l: any) => String(l.accountId) === String(account._id))
  return Math.round(lines.reduce((sum: number, l: any) => sum + l.baseDebit - l.baseCredit, 0) * 100) / 100
}

describe('#1467: an entry is never undone twice', () => {
  /** A counter payment's entry of 12 on cash, posted on `date` (what `payment.recorded` makes). */
  const payment = (w: World, date: string) => createPaymentJournalEntry(w.orgId, {
    id: new mongoose.Types.ObjectId().toString(), direction: 'outgoing', type: 'invoice', invoiceNumber: 'INV-9', contactId: String(w.customer._id),
    currency: 'EUR', exchangeRate: 1, createdBy: String(w.user._id),
  }, { amount: 12, method: 'cash', date: new Date(date) }, { receivableAccountId: String(w.receivable._id) }, { journalId: String(w.cashJ._id) }, true) as Promise<any>
  const retiredOf = (w: World, id: unknown) => JournalEntry.findOne({ orgId: w.org._id, postingKey: `retired:${id}` }).lean().exec() as Promise<any>

  /** Both of a pair voided, and the inventory they booked: what the books hold of them. */
  const statuses = async (w: World, ...ids: unknown[]) => Promise.all(ids.map(async id => (await w.entry(id))?.status))
  const alone = (reversal: string, original: string) => ({
    code: 'reversal_follows_original',
    message: `This entry reverses ${original}, which is posted: void ${original}, which takes this entry with it.`,
  })

  it("a held reversal posted after its original: voided alone it is refused in our words; the original's void takes it with it (inventory 0, never −10)", async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    await w.setPeriod(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${original.id}/post`)).status).toBe(200)
    expect((await w.call('POST', `/accounting/journal/${reversal.id}/post`)).status).toBe(200)
    expect([String((await w.entry(reversal.id)).reverses), await booked(w, w.inventory), await balanceOf(w.inventory)]).toEqual([String(original.id), 0, 0])

    // The reversal on its own: refused, nothing moved. Before, this was the first of two steps, and between the two the
    // original stood undone by nothing.
    const refused = await w.call('POST', `/accounting/journal/${reversal.id}/void`)
    expect([refused.status, refused.json]).toEqual([409, alone(reversal.entryNumber, original.entryNumber)])
    expect([await statuses(w, original.id, reversal.id), await booked(w, w.inventory)]).toEqual([['posted', 'posted'], 0])

    // The original: both go, in one transaction, the balances of both with them.
    const voided = await w.call('POST', `/accounting/journal/${original.id}/void`)
    expect(voided.status).toBe(200)
    expect([await statuses(w, original.id, reversal.id), await booked(w, w.inventory), await balanceOf(w.inventory)]).toEqual([['voided', 'voided'], 0, 0])
  })

  it('a reversal held before #1467, linked by `heldBack.originalId` alone, keeps the link once posted: it is not voided alone, and goes with its original', async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    await JournalEntry.updateOne({ _id: reversal.id }, { $unset: { reverses: 1 } }).exec()
    await w.setPeriod(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${original.id}/post`)).status).toBe(200)
    expect((await w.call('POST', `/accounting/journal/${reversal.id}/post`)).status).toBe(200)
    const stored = await w.entry(reversal.id)
    expect([stored.heldBack, String(stored.reverses)]).toEqual([undefined, String(original.id)])
    expect((await w.call('POST', `/accounting/journal/${reversal.id}/void`)).json?.code).toBe('reversal_follows_original')
    expect((await w.call('POST', `/accounting/journal/${original.id}/void`)).status).toBe(200)
    expect([await statuses(w, original.id, reversal.id), await booked(w, w.inventory)]).toEqual([['voided', 'voided'], 0])
  })

  it("a withdrawn payment's `retired:` reversal is never voided alone (cash stays 0, never back to 12); its original's void takes it, refused naming both while either's books are closed; held, it goes with it", async () => {
    const w = await world()
    // Posted: the payment's period closed, today's open.
    const first = await payment(w, '2026-11-20T10:00:00.000Z')
    await w.setPeriod(w.november, 'closed')
    await retireAutomaticPayments([{ journalEntryId: first.id }])
    const posted = await retiredOf(w, first.id)
    expect([posted.status, String(posted.reverses), await booked(w, w.cash)]).toEqual(['posted', String(first.id), 0])
    // As #1465 made it, linked by its key alone: every rule reads the key too.
    await JournalEntry.updateOne({ _id: posted._id }, { $unset: { reverses: 1 } }).exec()

    // The review's probe T1: the reversal voided alone, the payment's 12 stood in the cash again with nothing undoing it.
    const refused = await w.call('POST', `/accounting/journal/${posted._id}/void`)
    expect([refused.status, refused.json]).toEqual([409, alone(posted.entryNumber, first.entryNumber)])
    expect([await statuses(w, first.id, posted._id), await booked(w, w.cash)]).toEqual([['posted', 'posted'], 0])

    // The payment voided while its own November is closed: refused, naming both.
    const closedOwn = await w.call('POST', `/accounting/journal/${first.id}/void`)
    expect([closedOwn.status, closedOwn.json.code, closedOwn.json.message]).toEqual([409, 'period_closed', expect.stringContaining(`${first.entryNumber} and its reversal ${posted.entryNumber}, which goes with it, are voided together`)])
    // November open, the reversal's own period closed: refused, naming both, nothing moved.
    await w.setPeriod(w.november, 'open')
    await w.setPeriod(w.now, 'closed')
    const closedTheirs = await w.call('POST', `/accounting/journal/${first.id}/void`)
    expect([closedTheirs.status, closedTheirs.json.code, closedTheirs.json.message]).toEqual([409, 'period_closed', expect.stringContaining(`${first.entryNumber} is undone by its reversal ${posted.entryNumber}, which goes with it, and ${posted.entryNumber}'s books are closed`)])
    expect([await statuses(w, first.id, posted._id), await booked(w, w.cash), await balanceOf(w.cash)]).toEqual([['posted', 'posted'], 0, 0])
    // Both open: both go.
    await w.setPeriod(w.now, 'open')
    expect((await w.call('POST', `/accounting/journal/${first.id}/void`)).status).toBe(200)
    expect([await statuses(w, first.id, posted._id), await booked(w, w.cash)]).toEqual([['voided', 'voided'], 0])

    // Held: today's period closed too, its reversal waits (`period_closed`); the payment's period reopened, the payment
    // voided by hand takes its held reversal with it.
    const second = await payment(w, '2026-11-21T10:00:00.000Z')
    await w.setPeriod(w.november, 'closed')
    await w.setPeriod(w.now, 'closed')
    await retireAutomaticPayments([{ journalEntryId: second.id }])
    const held = await retiredOf(w, second.id)
    expect([held.status, held.heldBack?.code, await booked(w, w.cash)]).toEqual(['draft', 'period_closed', 12])
    await w.setPeriod(w.november, 'open')
    expect((await w.call('POST', `/accounting/journal/${second.id}/void`)).status).toBe(200)
    expect([(await w.entry(held._id)).status, await booked(w, w.cash), (await banner(w)).held]).toEqual(['voided', 0, 0])
  })

  it("a reverted movement's reversal posted beside its posted original, in an open period: not voided alone; the original's void takes it", async () => {
    const w = await world()
    const movement = (n: number) => ({ id: new mongoose.Types.ObjectId().toString(), type: 'receipt', movementNumber: `MV-${n}`, toWarehouseId: String(w.main._id), createdBy: String(w.user._id) })
    const original: any = await createMovementValuationEntry(w.orgId, movement(1), [{ productId: String(w.bolt._id), quantity: 2, unitCost: 5 }], new Date('2026-11-20T10:00:00.000Z'))
    const reversal: any = await createMovementReversalEntry(w.orgId, { ...movement(2), date: new Date('2026-11-25T10:00:00.000Z') }, original)
    expect([await statuses(w, original.id, reversal.id), await booked(w, w.inventory)]).toEqual([['posted', 'posted'], 0])
    const refused = await w.call('POST', `/accounting/journal/${reversal.id}/void`)
    expect([refused.status, refused.json.code, await statuses(w, original.id, reversal.id)]).toEqual([409, 'reversal_follows_original', ['posted', 'posted']])
    expect((await w.call('POST', `/accounting/journal/${original.id}/void`)).status).toBe(200)
    expect([await statuses(w, original.id, reversal.id), await booked(w, w.inventory)]).toEqual([['voided', 'voided'], 0])
  })

  it("the review's probe T2: a reversal is never posted before its original, and a draft original is never deleted under a posted reversal (inventory never −10)", async () => {
    const w = await world()
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.autoPostJournalEntries': false } }).exec()
    const movement = (n: number) => ({ id: new mongoose.Types.ObjectId().toString(), type: 'receipt', movementNumber: `MV-${n}`, toWarehouseId: String(w.main._id), createdBy: String(w.user._id) })
    const original: any = await createMovementValuationEntry(w.orgId, movement(1), [{ productId: String(w.bolt._id), quantity: 2, unitCost: 5 }], new Date('2026-12-05T10:00:00.000Z'))
    const reversal: any = await createMovementReversalEntry(w.orgId, { ...movement(2), date: new Date('2026-12-06T10:00:00.000Z') }, original)
    const both = await statuses(w, original.id, reversal.id)
    expect([both, (await w.entry(reversal.id)).heldBack, String((await w.entry(reversal.id)).reverses)]).toEqual([['draft', 'draft'], undefined, String(original.id)])

    // A plain draft reversal (no `heldBack`) posted first: refused in our words, as a held one is.
    const early = await w.call('POST', `/accounting/journal/${reversal.id}/post`)
    expect([early.status, early.json]).toEqual([409, {
      code: 'original_held', message: `This entry reverses ${original.entryNumber}, which is not posted: post ${original.entryNumber} first.`,
    }])
    // Deleted alone, the original would stand, once posted, undone by nothing.
    expect((await w.call('DELETE', `/accounting/journal/${reversal.id}`)).json?.code).toBe('reversal_follows_original')

    // A reversal posted first all the same (made so before this rule): its draft original is not deleted under it.
    await JournalEntry.updateOne({ _id: reversal.id }, { $set: { status: 'posted' } }).exec()
    const refused = await w.call('DELETE', `/accounting/journal/${original.id}`)
    expect([refused.status, refused.json]).toEqual([409, {
      code: 'reversal_stands',
      message: `${original.entryNumber} is undone by its reversal ${reversal.entryNumber}, which is posted: post ${original.entryNumber}, which ${reversal.entryNumber} then undoes, or void ${reversal.entryNumber} first.`,
    }])
    expect([await statuses(w, original.id, reversal.id), await booked(w, w.inventory)]).toEqual([['draft', 'posted'], -10])
    // Posted, the original nets it: inventory 0.
    expect((await w.call('POST', `/accounting/journal/${original.id}/post`)).status).toBe(200)
    expect(await booked(w, w.inventory)).toBe(0)
  })

  it("the review's probe T5: a reversal's lines are not edited (its date is)", async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    const lines = [{ accountId: String(w.inventory._id), debit: 0, credit: 3 }, { accountId: String(w.cash._id), debit: 3, credit: 0 }]
    const refused = await w.call('PUT', `/accounting/journal/${reversal.id}`, { lines })
    expect([refused.status, refused.json]).toEqual([409, {
      code: 'reversal_lines',
      message: `This entry reverses ${original.entryNumber}: its lines are that entry's, swapped, and are not edited. Its date may be.`,
    }])
    expect((await w.call('PUT', `/accounting/journal/${reversal.id}`, { totalDebit: 3, totalCredit: 3 })).json?.code).toBe('reversal_lines')
    const stored = await w.entry(reversal.id)
    expect([stored.totalDebit, stored.lines.length]).toEqual([10, reversal.lines.length])
    // Its date may move.
    const dated = await w.call('PUT', `/accounting/journal/${reversal.id}`, { date: '2026-12-07' })
    expect([dated.status, String(dated.json.journalEntry.date).slice(0, 10)]).toEqual([200, '2026-12-07'])
    // The web form sends every line back with a date edit: its own lines and totals are no edit (review 2 of #1468).
    const own = (await w.entry(reversal.id)) as any
    const asTheFormSends = own.lines.map((l: any) => ({ accountId: String(l.accountId), description: 'any words', debit: l.debit, credit: l.credit }))
    const formSave = await w.call('PUT', `/accounting/journal/${reversal.id}`, { date: '2026-12-08', lines: asTheFormSends, totalDebit: own.totalDebit, totalCredit: own.totalCredit })
    expect([formSave.status, String(formSave.json.journalEntry?.date).slice(0, 10)]).toEqual([200, '2026-12-08'])
    expect([(await w.entry(reversal.id)).totalDebit, (await w.entry(reversal.id)).lines.length]).toEqual([10, reversal.lines.length])
    // One cent off is an edit.
    const nudged = asTheFormSends.map((l: any, i: number) => i === 0 ? { ...l, debit: l.debit ? l.debit + 0.01 : 0, credit: l.credit ? l.credit + 0.01 : 0 } : l)
    expect((await w.call('PUT', `/accounting/journal/${reversal.id}`, { lines: nudged })).json?.code).toBe('reversal_lines')
    // Any link counts: one linked by its key alone, as a withdrawn payment's is.
    await JournalEntry.updateOne({ _id: reversal.id }, { $unset: { reverses: 1, heldBack: 1 }, $set: { postingKey: `retired:${original.id}` } }).exec()
    expect((await w.call('PUT', `/accounting/journal/${reversal.id}`, { lines })).json?.code).toBe('reversal_lines')
  })

  it("the review's probe T6: a retire of two entries whose second is refused moves no balance at all (the first's void rolls back with it)", async () => {
    const w = await world()
    const first = await payment(w, '2026-12-05T10:00:00.000Z')
    const second = await payment(w, '2026-12-06T10:00:00.000Z')
    // The second is undone already by a posted reversal in a closed November: its void would take that with it, refused.
    await w.setPeriod(w.november, 'open')
    const reversal: any = await createReversalEntry(w.orgId, second, {
      date: new Date('2026-11-25T10:00:00.000Z'), description: 'An undo of the second', sourceModule: 'invoicing', createdBy: String(w.user._id),
    })
    await w.setPeriod(w.november, 'closed')
    await Account.updateOne({ _id: w.cash._id }, { $set: { balance: 24 } }).exec()
    const before = [await balanceOf(w.cash), await balanceOf(w.receivable)]

    const err = await captureRejection(retireAutomaticPayments([{ journalEntryId: first.id }, { journalEntryId: second.id }]))
    expect([err?.code, String(err?.message)]).toEqual(['period_closed', expect.stringContaining(`${second.entryNumber} is undone by its reversal ${reversal.entryNumber}`)])
    // Neither entry, nor any balance: the first's void and its balances were in the transaction the second aborted.
    expect(await statuses(w, first.id, second.id, reversal.id)).toEqual(['posted', 'posted', 'posted'])
    expect([await balanceOf(w.cash), await balanceOf(w.receivable)]).toEqual(before)
  })

  it('a held reversal is not deleted alone while its original stands, of either kind; its original deleted, it goes with it', async () => {
    const w = await world()
    const { original, reversal } = await heldPair(w)
    const refused = await w.call('DELETE', `/accounting/journal/${reversal.id}`)
    expect([refused.status, refused.json]).toEqual([409, {
      code: 'reversal_follows_original',
      message: `This entry reverses ${original.entryNumber}, which stands: it is posted after ${original.entryNumber}, or goes with it when ${original.entryNumber} is voided or deleted, never alone.`,
    }])
    expect((await w.entry(reversal.id)).status).toBe('draft')

    // A withdrawn payment's, held for today's closed period while the payment stands posted in a closed November.
    await w.setPeriod(w.november, 'open')
    const paid = await payment(w, '2026-11-20T10:00:00.000Z')
    await w.setPeriod(w.november, 'closed')
    await w.setPeriod(w.now, 'closed')
    await retireAutomaticPayments([{ journalEntryId: paid.id }])
    const held = await retiredOf(w, paid.id)
    const refusedToo = await w.call('DELETE', `/accounting/journal/${held._id}`)
    expect([refusedToo.status, refusedToo.json.code, (await w.entry(held._id)).status]).toEqual([409, 'reversal_follows_original', 'draft'])

    expect((await w.call('DELETE', `/accounting/journal/${original.id}`)).status).toBe(200)
    expect([await w.entry(original.id), await w.entry(reversal.id)]).toEqual([null, null])
  })

  it("an entry of another org that names this one by every link is never touched by its delete or void", async () => {
    const w = await world()
    const other = await world()
    const deleted = await handDraft(w, '2026-12-07')
    const voided = await handDraft(w, '2026-12-08')
    // Ids are unique across orgs: only a copy or a bug makes such a link. Held drafts, so each is what a cascade reaches.
    const naming = (originalId: string) => createTestJournalEntry(other.org._id, other.now as any, other.user._id, {
      status: 'draft', reverses: originalId, postingKey: `retired:${originalId}`,
      heldBack: { code: 'original_held', reason: 'It names an entry of another org.', at: new Date(), originalId },
    } as any)
    const [a, b] = [await naming(deleted), await naming(voided)]
    expect((await w.call('DELETE', `/accounting/journal/${deleted}`)).status).toBe(200)
    await retireAutomaticPayments([{ journalEntryId: voided }])
    expect([await w.entry(deleted), (await w.entry(voided)).status]).toEqual([null, 'voided'])
    expect([(await other.entry(a.id))?.status, (await other.entry(b.id))?.status]).toEqual(['draft', 'draft'])
  })

  it("the order check reads days in the org's zone near midnight: the same day in Sofia posts, the day before is refused, whatever the UTC dates say", async () => {
    const w = await world()
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.timezone': 'Europe/Sofia' } }).exec()
    const dated = (id: unknown, iso: string) => JournalEntry.updateOne({ _id: id }, { $set: { date: new Date(iso) } }).exec()

    // 11 December in Sofia, both: 07:00 the original, 00:10 the reversal (22:10 UTC on the 10th). It posts.
    const same = await heldPair(w)
    await dated(same.original.id, '2026-12-11T05:00:00.000Z')
    await dated(same.reversal.id, '2026-12-10T22:10:00.000Z')
    expect((await w.call('POST', `/accounting/journal/${same.original.id}/post`)).status).toBe(200)
    expect((await w.call('POST', `/accounting/journal/${same.reversal.id}/post`)).status).toBe(200)

    // One UTC day, two in Sofia: the original 00:30 on the 11th, the reversal 23:30 on the 10th. Refused.
    const apart = await heldPair(w)
    await dated(apart.original.id, '2026-12-10T22:30:00.000Z')
    await dated(apart.reversal.id, '2026-12-10T21:30:00.000Z')
    expect((await w.call('POST', `/accounting/journal/${apart.original.id}/post`)).status).toBe(200)
    const early = await w.call('POST', `/accounting/journal/${apart.reversal.id}/post`)
    expect([early.status, early.json]).toEqual([409, {
      code: 'reversal_before_original',
      message: `This entry reverses ${apart.original.entryNumber}, dated 2026-12-11, after this entry's 2026-12-10: date this entry 2026-12-11 or later, then post it.`,
    }])
  })
})
