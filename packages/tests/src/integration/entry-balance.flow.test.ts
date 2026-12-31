import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { FiscalPeriod, Invoice, Journal, JournalEntry, Order, Org, POSSession } from 'db/models'
import { journalController } from 'api/src/accounting/controllers/journal.controller'
import { mapInvoiceExtraction } from 'services/biz/doc-import/map-invoice'
import { persistInvoiceDraft } from 'services/biz/doc-import/persist'
import { plusminusInvoiceToExtraction } from 'services/biz/doc-import/map-plusminus-invoice'
import { postInvoiceJournal } from 'services/biz/postings/post-entries'
import { createPOSSessionJournalEntry, createReversalEntry } from 'services/biz/auto-journal.service'
import { postJournalEntry } from 'services/biz/accounting.service'
import { getRepos } from 'services/context'
import type { DraftResult } from 'services/biz/doc-import/types'
import { formLineOf, linePayloadOf } from '../../../web/src/modules/accounting/views/accounting/journal-entry-lines'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestAccount, createTestContact, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/** #1535: a document's discount reaches its lines, and no entry whose debits and credits differ is posted. */

const EIK = '123456786'
const OURS = { name: 'ПРОБА ООД', company_id: EIK, vat_id: `BG${EIK}` }
const THEIRS = { name: 'ЕТ ПРИМЕРОВ П', company_id: '999000214', vat_id: 'BG999000214' }
// Compiled, as the API runs: without it a field no body schema names is not dropped, and a lost partner would pass.
const app = new Elysia().use(journalController)
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { await clearCollections() })

async function world() {
  const org = await createTestOrg({ taxNumber: EIK } as any)
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const account = async (name: string, type: string) => String((await createTestAccount(org._id, { name, type } as any))._id)
  const [receivable, payable, revenue, expense, vatOut, vatIn] = [
    await account('Receivable', 'asset'), await account('Payable', 'liability'), await account('Revenue', 'revenue'),
    await account('Expense', 'expense'), await account('VAT out', 'liability'), await account('VAT in', 'asset'),
  ]
  const sale = await Journal.create({ orgId, name: 'Sales', code: 'S1', type: 'sale' })
  const bills = await Journal.create({ orgId, name: 'Bills', code: 'B1', type: 'purchase' })
  await Org.updateOne({ _id: orgId }, { $set: Object.fromEntries(Object.entries({
    defaultSaleJournalId: sale._id, defaultPurchaseJournalId: bills._id, defaultReceivableAccountId: receivable, defaultPayableAccountId: payable,
    defaultRevenueAccountId: revenue, defaultExpenseAccountId: expense, defaultOutputVatAccountId: vatOut, defaultInputVatAccountId: vatIn,
    autoPostInvoiceEntries: true,
  }).map(([k, v]) => [`settings.accounting.${k}`, v])) }).exec()
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin', firstName: 'Test', lastName: 'Admin',
    permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/accounting${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const names: Record<string, string> = { [receivable]: 'receivable', [payable]: 'payable', [revenue]: 'revenue', [expense]: 'expense', [vatOut]: 'vat', [vatIn]: 'vat' }
  /** `account debit/credit` in the document's currency, then in the base one where it differs. */
  const shown = (e: any) => e.lines.map((l: any) =>
    `${names[String(l.accountId)]} ${l.debit}/${l.credit}${l.exchangeRate !== 1 ? ` = ${l.baseDebit}/${l.baseCredit}` : ''}`)
  /** The document imported as a draft, then its entry as issuing it owes it. */
  const book = async (lines: any[], totals: { net_total?: number; vat_total?: number; gross_total?: number; currency?: string; exchange_rate?: number }, o: { bill?: boolean; type?: string; text?: string } = {}) => {
    const draft: DraftResult = {
      extraction: {
        document_number: '2000725757', issue_date: '2026-12-10', currency: 'EUR', exchange_rate: 1,
        supplier: o.bill ? THEIRS : OURS, customer: o.bill ? OURS : THEIRS, line_items: lines, ...totals,
      },
      validation: { status: 'valid', checks: [] }, model: 'test', engine: 'test',
    }
    const { mapped, warnings } = await mapInvoiceExtraction(orgId, draft, o.text ?? '', { direction: o.bill ? 'incoming' : 'outgoing', type: o.type })
    const invoice = await persistInvoiceDraft(orgId, String(user._id), mapped)
    return { mapped, warnings, invoice, entry: await post(String(invoice.id)) }
  }
  const post = async (invoiceId: string) => {
    const id = await postInvoiceJournal({ orgId, invoiceId, userId: String(user._id) })
    return JournalEntry.findById(id).lean().exec() as Promise<any>
  }
  const invoiceOf = async (lines: any[], more: Record<string, unknown>) => String((await Invoice.create({
    orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: 'INV-1', issueDate: new Date('2026-12-10'), dueDate: new Date('2026-12-20'),
    currency: 'EUR', exchangeRate: 1, status: 'sent', createdBy: user._id, billingAddress: { street: '-', city: '-', postalCode: '-', country: 'BG' },
    lines: lines.map(([lineTotal, taxAmount]) => ({ description: 'x', quantity: 1, unit: 'pcs', unitPrice: lineTotal - taxAmount, taxRate: 20, taxAmount, lineTotal })), ...more,
  } as any))._id)
  return { orgId, user, revenue, expense, receivable, payable, vatOut, vatIn, call, shown, book, post, invoiceOf }
}

const item = (total: number, vat_rate: number | null = 20, quantity = 10) => ({ description: `Стока ${total}`, quantity, unit: 'бр', unit_price: total / quantity, vat_rate, total })
const lineSum = (m: any) => +m.lines.reduce((s: number, l: any) => s + l.lineTotal, 0).toFixed(2)

describe('an imported document with a discount on the whole of it', () => {
  it('a sale: 10 x 10.00 less 5 % adds up to its header and books 114 on both sides', async () => {
    const w = await world()
    const { mapped, entry, warnings } = await w.book([item(100)], { net_total: 95, vat_total: 19, gross_total: 114 }, { text: 'Отстъпка ( 5% )' })
    expect(mapped.lines.map(l => [l.unitPrice, l.taxAmount, l.lineTotal])).toEqual([[9.5, 19, 114]])
    expect(warnings).toContain('the document\'s discount of 5 % is spread over its lines')
    expect([entry.status, w.shown(entry)]).toEqual(['posted', ['receivable 114/0', 'revenue 0/95', 'vat 0/19']])
  })

  it('a bill at two rates: each rate\'s base and VAT are the document\'s', async () => {
    const w = await world()
    const { mapped, entry } = await w.book([item(33.33), item(66.67), item(50, 9)], { net_total: 135, vat_total: 22.05, gross_total: 157.05 }, { bill: true })
    expect(mapped.lines.map(l => [+(l.lineTotal - l.taxAmount).toFixed(2), l.taxAmount])).toEqual([[30, 6], [60, 12], [45, 4.05]])
    expect([entry.status, w.shown(entry)]).toEqual(['posted', ['expense 135/0', 'vat 22.05/0', 'payable 0/157.05']])
  })

  it('a credit note, printed negative', async () => {
    const w = await world()
    const { mapped, entry } = await w.book([{ ...item(-100), quantity: -10, unit_price: 10 }], { net_total: -90, vat_total: -18, gross_total: -108 }, { type: 'credit_note', text: 'Отстъпка (10%)' })
    expect(mapped.lines.map(l => [l.quantity, l.unitPrice, l.lineTotal])).toEqual([[10, 9, 108]])
    expect([entry.status, w.shown(entry)]).toEqual(['posted', ['receivable 0/108', 'revenue 90/0', 'vat 18/0']])
  })

  it('in a currency with a rate: both the currency and the base add up', async () => {
    const w = await world()
    const { entry } = await w.book([item(100.1)], { net_total: 95.1, vat_total: 19.02, gross_total: 114.12, currency: 'USD', exchange_rate: 0.8571 }, { text: 'Отстъпка (5%)' })
    expect(entry.status).toBe('posted')
    // 114.12 is 97.81 and 19.02 is 16.30: the revenue takes 81.51, what its own conversion gives, or the cent beside it.
    expect(w.shown(entry)).toEqual(['receivable 114.12/0 = 97.81/0', 'revenue 0/95.1 = 0/81.51', 'vat 0/19.02 = 0/16.3'])
  })

  it('from PlusMinus, as the history import read it: no net stated, 10 % under its lines', async () => {
    const w = await world()
    const ext = plusminusInvoiceToExtraction({
      header: { docNumber: '3000101029', docDate: '20260911', partner: 'КЛИЕНТИ:ЕТ ПРИМЕРОВ П', sum: 19.6, vat: 3.27 },
      lines: [{ name: 'Гайка', quantity: 1, price: 18.14, sum: 18.14, measure: 'бр' }],
    }, { name: OURS.name, eik: EIK })
    const { mapped } = await mapInvoiceExtraction(w.orgId, { extraction: ext, validation: { status: 'valid', checks: [] } } as any, '', { type: 'invoice' })
    expect([lineSum(mapped), mapped.subtotal, mapped.taxTotal, mapped.total]).toEqual([19.6, 16.33, 3.27, 19.6])
  })

  it('a gap nobody explains stays on the lines, and its entry waits as a draft that says why', async () => {
    const w = await world()
    const { mapped, entry, invoice } = await w.book([item(100)], { net_total: 92.65, vat_total: 18.53, gross_total: 111.18 })
    expect([lineSum(mapped), mapped.total]).toEqual([120, 111.18])
    expect([entry.status, entry.heldBack.code, entry.postedAt]).toEqual(['draft', 'unbalanced', undefined])
    expect(entry.heldBack.reason).toStartWith('The debits are 111.18 and the credits 120.00 EUR: they differ by 8.82.')
    expect(String((await Invoice.findById(invoice.id).lean() as any).journalEntryId)).toBe(String(entry._id))

    const listed = await w.call('GET', '/journal/postings')
    expect(listed.json.heldEntries.map((e: any) => [e.code, e.reason])).toEqual([['unbalanced', entry.heldBack.reason]])
    const refused = await w.call('POST', `/journal/${entry._id}/post`)
    expect([refused.status, refused.json.message]).toEqual([400, 'Total debits must equal total credits. The debits are 111.18 and the credits 120.00 EUR: they differ by 8.82. Correct its lines, then post it.'])
    const lines = [[w.receivable, 111.18, 0], [w.revenue, 0, 92.65], [w.vatOut, 0, 18.53]].map(([accountId, debit, credit]) => ({ accountId, debit, credit }))
    expect((await w.call('PUT', `/journal/${entry._id}`, { lines })).status).toBe(200)
    expect((await w.call('POST', `/journal/${entry._id}/post`)).json.journalEntry.status).toBe('posted')
  })

  it('a bill without VAT whose lines have no rate takes 0 %; one that charges VAT keeps 20 %', async () => {
    const w = await world()
    const free = await w.book([item(100, null)], { net_total: 100, vat_total: 0, gross_total: 100 }, { bill: true })
    expect(free.mapped.lines.map(l => [l.taxRate, l.taxAmount, l.lineTotal])).toEqual([[0, 0, 100]])
    expect([free.entry.status, w.shown(free.entry)]).toEqual(['posted', ['expense 100/0', 'payable 0/100']])
    const taxed = await w.book([item(100, null)], { net_total: 100, vat_total: 20, gross_total: 120 }, { bill: true })
    expect(taxed.mapped.lines[0].taxRate).toBe(20)
    // Only its total was read: that says nothing of its VAT.
    const total = await w.book([item(100, null)], { gross_total: 120 }, { bill: true })
    expect(total.mapped.lines[0].taxRate).toBe(20)
  })

  it('a discount the document does not state is said as a guess, and its document is not pre-selected', async () => {
    const w = await world()
    const guess = await w.book([item(100, 20, 3)], { net_total: 95, vat_total: 19, gross_total: 114 })
    expect(guess.mapped.guessedDiscount).toEqual({ percent: 5, amount: 5 })
    // `VERIFY before committing` is what keeps a document out of the batch review's pre-selection.
    expect(guess.warnings).toContain('The lines come to 5.00 more than the total; read as a discount of 5 %, which the document does not state: VERIFY before committing')
    const stated = await w.book([item(100, 20, 3)], { net_total: 95, vat_total: 19, gross_total: 114 }, { text: 'Отстъпка (5%)' })
    expect([stated.mapped.guessedDiscount, stated.warnings.some(m => m.includes('VERIFY'))]).toEqual([undefined, false])
    // Read twice: 5.00 of 100.00 is five percent, and is the line itself.
    const twice = await w.book([item(90), item(5, 20, 1), item(5, 20, 1)], { net_total: 95, vat_total: 19, gross_total: 114 })
    expect([twice.mapped.guessedDiscount, lineSum(twice.mapped), twice.entry.heldBack.code]).toEqual([undefined, 120, 'unbalanced'])
  })

  it('a line split over an order\'s warehouses keeps its VAT: the last part takes what is left', async () => {
    const w = await world()
    const org = w.user.orgId as any
    const contact = await createTestContact(org, { type: 'supplier', companyName: THEIRS.name, taxNumber: THEIRS.company_id, vatNumber: THEIRS.vat_id } as any)
    const product = await createTestProduct(org, { name: 'Стока 10.1', unit: 'бр' } as any)
    const warehouse = await createTestWarehouse(org)
    const order = await Order.create({ orgId: org, orderNumber: 'ORD-1', status: 'sent', issueDate: new Date(), currency: 'EUR', exchangeRate: 1, createdBy: w.user._id, supplierGroups: [{ supplierId: contact._id, lines: [{
      productId: product._id, description: product.name, sku: product.sku, quantity: 4, unit: 'pcs', allocations: [1, 1, 1, 1].map(quantity => ({ warehouseId: warehouse._id, quantity })),
    }] }] } as any)
    const { mapped } = await mapInvoiceExtraction(w.orgId, { extraction: {
      document_number: '1', issue_date: '2026-12-10', currency: 'EUR', supplier: THEIRS, customer: OURS, line_items: [item(10.1, 20, 4)], net_total: 10.1, vat_total: 2.02, gross_total: 12.12,
    }, validation: { status: 'valid', checks: [] } } as any, '', { direction: 'incoming', orderId: String(order._id) })
    expect(mapped.lines.map(l => l.taxAmount)).toEqual([0.5, 0.5, 0.5, 0.52])
    expect(lineSum(mapped)).toBe(12.12)
  })
})

describe('rounding on an automatic posting', () => {
  it('a cent a line and one more goes onto the revenue, the receivable stays the total; one cent past it is held', async () => {
    const w = await world()
    const lines = [[12, 2], [12, 2], [12, 2]]
    const at = await w.post(await w.invoiceOf(lines, { subtotal: 29.96, taxTotal: 6, total: 35.96 }))
    expect([at.status, w.shown(at)]).toEqual(['posted', ['receivable 35.96/0', 'revenue 0/29.96', 'vat 0/6']])
    const past = await w.post(await w.invoiceOf(lines, { invoiceNumber: 'INV-2', subtotal: 29.95, taxTotal: 6, total: 35.95 }))
    expect([past.status, past.heldBack.code]).toEqual(['draft', 'unbalanced'])
  })

  it('a document below zero books its VAT too', async () => {
    const w = await world()
    const entry = await w.post(await w.invoiceOf([[-12, -2]], { subtotal: -10, taxTotal: -2, total: -12 }))
    expect([entry.status, w.shown(entry)]).toEqual(['posted', ['receivable 0/12', 'revenue 10/0', 'vat 2/0']])
  })

  it('a till session: half a cent a figure goes onto the revenue', async () => {
    const w = await world()
    const session = await POSSession.create({
      orgId: w.orgId, sessionNumber: 'POS-1', warehouseId: w.user._id, cashierId: w.user._id, openedAt: new Date(), openingBalance: 0, status: 'closed', currency: 'EUR',
    } as any)
    // 9.995 and 2.005 round to 10.00 and 2.01 against 12.00 taken.
    const row = { type: 'sale', status: 'completed', total: 12, taxTotal: 2.005, payments: [{ method: 'card', amount: 12 }] }
    const made = await createPOSSessionJournalEntry(w.orgId, { ...session.toObject(), id: String(session._id) }, [row], { receivableAccountId: w.receivable, revenueAccountId: w.revenue, outputVatAccountId: w.vatOut }, {}, true)
    expect([made!.journalEntry.status, w.shown(made!.journalEntry)]).toEqual(['posted', ['receivable 12/0', 'revenue 0/9.99', 'vat 0/2.01']])
  })
})

describe('by hand, and undone', () => {
  const hand = (w: Awaited<ReturnType<typeof world>>, debit: number, credit: number, more = {}) => w.call('POST', '/journal', {
    date: '2026-12-10', description: 'By hand', lines: [{ accountId: w.receivable, debit, credit: 0 }, { accountId: w.revenue, debit: 0, credit }], ...more,
  })

  it('a cent apart is refused in words, and totals that agree do not hide lines that differ', async () => {
    const w = await world()
    const cent = await hand(w, 10.01, 10)
    expect([cent.status, cent.json]).toEqual([400, { code: 'entry_unbalanced', message: 'Total debit must equal total credit. The debits are 10.01 and the credits 10.00 EUR: they differ by 0.01.' }])
    expect((await hand(w, 50, 10, { totalDebit: 10, totalCredit: 10 })).status).toBe(400)
    expect((await hand(w, 10, 10)).status).toBe(200)
  })

  it('a stored draft whose totals agree over lines that do not is not posted', async () => {
    const w = await world()
    const { json } = await hand(w, 10, 10)
    await JournalEntry.updateOne({ _id: json.journalEntry.id }, { $set: { 'lines.0.debit': 11, 'lines.0.baseDebit': 11 } })
    const refused = await w.call('POST', `/journal/${json.journalEntry.id}/post`)
    expect([refused.status, refused.json.message]).toEqual([400, 'Total debits must equal total credits. The debits are 11.00 and the credits 10.00 EUR: they differ by 1.00. Correct its lines, then post it.'])
  })

  it('a reversal keeps its original\'s base amounts, and one of an entry that does not balance is held', async () => {
    const w = await world()
    const posted = await postJournalEntry((await hand(w, 10, 10)).json.journalEntry.id, String(w.user._id))
    const reverse = async (id: string) => createReversalEntry(w.orgId, (await getRepos().journalEntries.findByIdInOrg(id, w.orgId))!, { date: new Date('2026-12-11'), description: 'Undone', sourceModule: 'invoicing', createdBy: String(w.user._id) })
    await JournalEntry.updateOne({ _id: posted.id }, { $set: { 'lines.0.exchangeRate': 0.333, 'lines.1.exchangeRate': 0.333, 'lines.0.baseDebit': 3.34, 'lines.1.baseCredit': 3.34 } })
    const good = await reverse(posted.id)
    expect([good!.status, good!.totalDebit, good!.totalCredit]).toEqual(['posted', 3.34, 3.34])
    await JournalEntry.updateOne({ _id: posted.id }, { $set: { 'lines.0.debit': 12, 'lines.0.baseDebit': 4 } })
    const bad = await reverse(posted.id)
    expect([bad!.status, bad!.heldBack?.code, bad!.heldBack?.reason.endsWith('void that one instead.')]).toEqual(['draft', 'unbalanced', true])
  })
})

describe('an automatic draft, posted by hand', () => {
  /** A draft as it was stored until #1535: amounts as computed, balanced in the base currency alone, a cent at most. */
  const old = async (w: Awaited<ReturnType<typeof world>>, sides: [string, string, number, number][], rate: number, currency: string, more = {}) => {
    const cents = (n: number) => Math.round(n * 100) / 100
    const lines = sides.map(([accountId, description, debit, credit]) => ({ accountId, description, debit, credit, currency, exchangeRate: rate, baseDebit: cents(debit * rate), baseCredit: cents(credit * rate) }))
    const total = (f: 'baseDebit' | 'baseCredit') => cents(lines.reduce((s, l) => s + l[f], 0))
    const diff = cents(total('baseDebit') - total('baseCredit'))
    if (Math.abs(diff) > 0 && Math.abs(diff) <= 0.01) {
      const [base, own] = diff > 0 ? ['baseDebit', 'debit'] as const : ['baseCredit', 'credit'] as const
      const largest = lines.reduce((max, l) => (l[base] > max[base] ? l : max))
      largest[base] = cents(largest[base] - Math.abs(diff))
      largest[own] = cents(largest[own] - Math.abs(diff) / rate)
    }
    const made: any = await JournalEntry.create({ orgId: w.orgId, entryNumber: `JE-${Math.random()}`, date: new Date('2026-12-10'), fiscalPeriodId: new mongoose.Types.ObjectId(), description: 'x', type: 'standard', status: 'draft',
      sourceModule: 'invoicing', createdBy: w.user._id, lines, totalDebit: total('baseDebit'), totalCredit: total('baseCredit'), ...more } as any)
    return { id: String(made._id), posts: Math.abs(total('baseDebit') - total('baseCredit')) <= 0.01, lines }
  }

  it('its cent goes onto the revenue: the receivable and the VAT stay', async () => {
    const w = await world()
    const { json: { journalEntry: made } } = await w.call('POST', '/journal', { date: '2026-12-10', description: 'x', lines: [{ accountId: w.receivable, debit: 1.18, credit: 0 }, { accountId: w.revenue, debit: 0, credit: 1.18 }] })
    const lines = [[w.receivable, 'Receivable: 1', 1.18, 0], [w.revenue, 'Revenue: 1', 0, 0.975], [w.vatOut, 'Tax: 1', 0, 0.195]].map(([accountId, description, debit, credit]) =>
      ({ accountId, description, debit, credit, currency: 'EUR', exchangeRate: 1, baseDebit: debit, baseCredit: Math.round(Number(credit) * 100 + 1e-9) / 100 }))
    lines[1]!.baseCredit = 0.97
    await JournalEntry.updateOne({ _id: made.id }, { $set: { lines, sourceModule: 'invoicing', totalDebit: 1.18, totalCredit: 1.17 } })
    const posted = (await w.call('POST', `/journal/${made.id}/post`)).json.journalEntry
    expect([posted.status, w.shown(posted), posted.totalCredit]).toEqual(['posted', ['receivable 1.18/0', 'revenue 0/0.98', 'vat 0/0.2'], 1.18])
  })

  it('one in a foreign currency that posted yesterday posts today, its base amounts kept', async () => {
    const w = await world()
    let seed = 7
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    let posted = 0
    for (let n = 0; n < 40; n++) {
      const rate = [0.8571, 0.0085, 1.17, 0.511292][n % 4]!
      const nets = Array.from({ length: 1 + Math.floor(random() * 6) }, () => random() * 200)
      const net = nets.reduce((s, x) => s + x, 0)
      const total = Math.round(net * 100) / 100 + Math.round(net * 20) / 100
      const draft = await old(w, [[w.receivable, 'Receivable: 1', total, 0], [w.revenue, 'Revenue: 1', 0, net], [w.vatOut, 'Tax: 1', 0, net / 5]], rate, 'USD')
      if (!draft.posts) continue
      const entry = await postJournalEntry(draft.id, String(w.user._id))
      posted++
      const [receivable, , vat] = entry.lines as any[]
      expect([receivable.baseDebit, vat.baseCredit]).toEqual([draft.lines[0]!.baseDebit, draft.lines[2]!.baseCredit])
      expect(receivable.debit).toBeCloseTo(draft.lines[0]!.debit, 2)
      expect(Math.round((entry.lines as any[]).reduce((s, l) => s + l.debit - l.credit, 0) * 100)).toBeCloseTo(0, 6)
    }
    expect(posted).toBeGreaterThan(30)
  })

  it('a held entry corrected on the form keeps its currency, its rate and its partner, and stays listed as ready until it is posted', async () => {
    const w = await world()
    for (const [currency, exchange_rate, net, total] of [['USD', 0.8571, 79.41, 95.29], ['EUR', 1, 92.65, 111.18]] as const) {
      const { entry } = await w.book([item(100)], { net_total: 92.65, vat_total: 18.53, gross_total: 111.18, currency, exchange_rate })
      const contact = new mongoose.Types.ObjectId()
      await JournalEntry.updateOne({ _id: entry._id }, { $set: { 'lines.0.contactId': contact } })
      const banner = (await w.call('GET', '/journal/postings')).json
      expect([banner.heldFor, banner.heldEntries[0].sums]).toEqual([{ period_closed: 0, original_held: 0, unbalanced: 1, ready: 0, made_again: 0 }, { debit: 111.18, credit: 120, currency, base: false }])

      // As the form does it: the entry read, one amount typed, every line sent back.
      const lines = (await w.call('GET', `/journal/${entry._id}`)).json.journalEntry.lines.map(formLineOf)
      lines[1].credit = 92.65
      lines[2].credit = 18.53
      const saved = await w.call('PUT', `/journal/${entry._id}`, { lines: lines.map(linePayloadOf) })
      expect([saved.status, saved.json.journalEntry.heldBack?.code, saved.json.journalEntry.status]).toEqual([200, 'ready', 'draft'])
      // The totals in the base currency, as the journal's list shows every entry's.
      expect([saved.json.journalEntry.totalDebit, saved.json.journalEntry.totalCredit]).toEqual([total, total])
      const after = (await w.call('GET', '/journal/postings')).json
      expect([after.held, after.heldFor, after.heldEntries.map((e: any) => [e.id, e.code, e.sums])])
        .toEqual([1, { period_closed: 0, original_held: 0, unbalanced: 0, ready: 1, made_again: 0 }, [[String(entry._id), 'ready', undefined]]])
      const posted = (await w.call('POST', `/journal/${entry._id}/post`)).json.journalEntry
      expect([posted.status, posted.heldBack ?? null, (await w.call('GET', '/journal/postings')).json.held]).toEqual(['posted', null, 0])
      expect(posted.lines.map((l: any) => [l.currency, l.exchangeRate])).toEqual(Array(3).fill([currency, exchange_rate]))
      expect([String(posted.lines[0].contactId), posted.lines[1].baseCredit]).toEqual([String(contact), net])
    }
  })

  it('corrected while its period is closed, it waits on for that, and says so', async () => {
    const w = await world()
    const { entry } = await w.book([item(100)], { net_total: 92.65, vat_total: 18.53, gross_total: 111.18 })
    await FiscalPeriod.updateMany({ orgId: w.orgId }, { $set: { status: 'closed' } })
    const lines = entry.lines.map(formLineOf)
    lines[1].credit = 92.65
    lines[2].credit = 18.53
    expect((await w.call('PUT', `/journal/${entry._id}`, { lines: lines.map(linePayloadOf) })).status).toBe(200)
    expect((await w.call('GET', '/journal/postings')).json.heldEntries.map((e: any) => [e.code, e.sums])).toEqual([['period_closed', undefined]])
  })

  it('a ready entry: a save out of balance is refused and changes nothing, a closed day holds it, and what reverses it is listed too', async () => {
    const w = await world()
    const { entry } = await w.book([item(100)], { net_total: 92.65, vat_total: 18.53, gross_total: 111.18 })
    const lines = (net: number) => entry.lines.map(formLineOf).map(linePayloadOf).map((l: any, i: number) => ({ ...l, credit: [0, net, 18.53][i]! }))
    const put = async (body: unknown) => {
      const { status } = await w.call('PUT', `/journal/${entry._id}`, body)
      const { heldBack, lines: [, revenue] } = await JournalEntry.findById(entry._id).lean().exec() as any
      return [status, heldBack?.code, revenue.credit]
    }
    // Out of balance it is never stored, so it stays unbalanced until corrected, and ready once it is.
    expect(await put({ lines: lines(90) })).toEqual([400, 'unbalanced', 100])
    expect(await put({ description: 'Looked at' })).toEqual([200, 'unbalanced', 100])
    expect(await put({ lines: lines(92.65) })).toEqual([200, 'ready', 92.65])
    expect(await put({ lines: lines(90) })).toEqual([400, 'ready', 92.65])
    expect(await put({ description: 'Looked at again' })).toEqual([200, 'ready', 92.65])

    const undone = await createReversalEntry(w.orgId, (await getRepos().journalEntries.findByIdInOrg(String(entry._id), w.orgId))!, { date: new Date('2026-12-11'), description: 'Undone', sourceModule: 'invoicing', createdBy: String(w.user._id) })
    expect([undone!.status, undone!.heldBack?.code]).toEqual(['draft', 'original_held'])
    expect((await w.call('GET', '/journal/postings')).json.heldEntries.map((e: any) => e.code)).toEqual(['ready', 'original_held'])

    await FiscalPeriod.updateMany({ orgId: w.orgId }, { $set: { status: 'closed' } })
    expect(await put({ date: '2026-12-10' })).toEqual([200, 'period_closed', 92.65])
  })

  it('a draft\'s stored totals follow its lines on a save, whatever the body says', async () => {
    const w = await world()
    const lines = (n: number) => [{ accountId: w.receivable, debit: n, credit: 0 }, { accountId: w.revenue, debit: 0, credit: n }]
    const { json } = await w.call('POST', '/journal', { date: '2026-12-10', description: 'x', lines: lines(10) })
    await w.call('PUT', `/journal/${json.journalEntry.id}`, { lines: lines(25), totalDebit: 7, totalCredit: 7 })
    const stored: any = await JournalEntry.findById(json.journalEntry.id).lean()
    expect([stored.totalDebit, stored.totalCredit]).toEqual([25, 25])
  })

  it('a bill\'s cent goes onto the expense, never the VAT, even where the VAT is the larger', async () => {
    const w = await world()
    const id = await w.invoiceOf([[10.01, 8]], { direction: 'incoming', subtotal: 2, taxTotal: 8, total: 10 })
    expect(w.shown(await w.post(id))).toEqual(['expense 2/0', 'vat 8/0', 'payable 0/10'])
  })
})
