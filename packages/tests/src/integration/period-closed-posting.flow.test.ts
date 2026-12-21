import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestAccount, createTestContact, createTestJournalEntry, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { journalController } from '../../../api/src/accounting/controllers/journal.controller.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { ensureFiscalPeriod } from 'services/biz/accounting.service'
import {
  createMovementReversalEntry, createMovementValuationEntry, createPaymentJournalEntry, createPOSSessionJournalEntry,
} from 'services/biz/auto-journal.service'
import { drainPostings } from 'services/biz/postings/posting.service'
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
  return { org, orgId, user, customer, main, bolt, cash, receivable, revenue, cashJ, november: String(november), now: String(now), call, setPeriod, setYear, entry }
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
    const refused = await w.call('POST', `/accounting/journal/${id}/post`)
    expect([refused.status, refused.json.code]).toEqual([409, 'period_closed'])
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
  })
})
