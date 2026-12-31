import { describe, it, expect, beforeAll, afterAll, afterEach, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  allowSalesWithoutPrinter, createTestAccount, createTestContact, createTestInvoice, createTestJournalEntry, createTestOrg, createTestProduct, createTestStockLevel,
  createTestStockMovement, createTestUser, createTestWarehouse,
} from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { docEmailRenderers, sendDocEmail } from 'api/src/invoicing/lib/doc-email'
import { emailMovements, movementEmailRenderers } from 'api/src/warehouse/lib/movement-email'
import { config } from 'config'
import { templateGrant } from 'config/access'
import { mongoose } from 'db/connection'
import { BankAccount, Invoice, Org, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { reconciliationView } from 'services/biz/bank-reconciliation/bank-reconciliation.service'
import { leftOutSheet } from 'services/biz/move/left-out-sheet'

/**
 * #1910: the shop's day begins at 00:00 on its own clock, 22:00 UTC the evening before in a Sofia winter and 21:00 UTC
 * in summer. From then to 00:00 UTC the UTC day is still the day before. Here a sale is rung at 00:30 in Sofia, and
 * what LGR names by a day is asked for its day: an invoice made from the sale (never dated before the sale's day, and
 * never refused for a right one), the date in a document's e-mail, and the date in an export file's name.
 *
 * The clock: `setSystemTime` sets the API's (this process's), and the process runs in UTC as the container does. The
 * sale's moment is the API's to write. MongoDB's own clock is not moved, and nothing here reads it: no query on these
 * paths uses `$$NOW` or `$currentDate`.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const realFetch = globalThis.fetch
const saved = { key: config.email.sendgridApiKey, invoice: docEmailRenderers.invoice, movement: movementEmailRenderers.movement }
let app: Elysia
let tzBefore: string | undefined

beforeAll(async () => {
  tzBefore = process.env.TZ
  process.env.TZ = process.env.SERVER_TZ || 'UTC'
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 60_000)
afterEach(async () => {
  setSystemTime()
  globalThis.fetch = realFetch
  ;(config.email as any).sendgridApiKey = saved.key
  docEmailRenderers.invoice = saved.invoice
  movementEmailRenderers.movement = saved.movement
  await clearCollections()
}, 30_000)
afterAll(async () => {
  setSystemTime()
  if (tzBefore === undefined) delete process.env.TZ
  else process.env.TZ = tzBefore
  await teardownTestDB()
}, 60_000)

const at = (iso: string) => setSystemTime(new Date(iso))
const day = (d: unknown) => new Date(d as string).toISOString()

/** An org that counts its days in `zone`; `null`: one that names no zone. */
async function world(zone: string | null = 'Europe/Sofia') {
  const org: any = await createTestOrg()
  await Org.collection.updateOne({ _id: org._id }, zone ? { $set: { 'settings.timezone': zone } } : { $unset: { 'settings.timezone': 1 } })
  await allowSalesWithoutPrinter(org._id)
  const orgId = String(org._id)
  const user: any = await createTestUser(org._id)
  const customer: any = await createTestContact(org._id, { companyName: 'Купувач ООД', type: 'customer' } as any)
  const warehouse: any = await createTestWarehouse(org._id)
  const bolt: any = await createTestProduct(org._id, { name: 'Болт М8', sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, bolt._id, warehouse._id, { quantity: 100 })
  const token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(user._id).exec())!))

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }))
    const json = (res.headers.get('content-type') || '').includes('json') ? await res.json() as any : null
    return { status: res.status, json, filename: /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] }
  }
  /** A cash sale rung now: it keeps its moment, as the till's do. `on` gives it a calendar date instead, as a form does. */
  async function sale(on?: string) {
    const issueDate = on ?? new Date().toISOString()
    const res = await call('POST', '/invoices', {
      type: 'cash_sale', direction: 'outgoing', issueDate, currency: 'EUR', paymentMethod: 'cash', subtotal: 20, taxTotal: 4, total: 24,
      lines: [{ productId: String(bolt._id), warehouseId: String(warehouse._id), description: 'Болт М8', quantity: 2, unitPrice: 10, taxRate: 20, taxAmount: 4, lineTotal: 24 }],
    })
    expect(res.status).toBe(200)
    const cs: any = await Invoice.findById(res.json.invoice.id).lean().exec()
    expect(day(cs.issueDate)).toBe(new Date(issueDate).toISOString())
    return cs
  }
  /** „Към фактура", dated `issueDate`, or by the server when none is given: its day, its number's year, or the refusal. */
  async function toInvoice(cs: any, issueDate?: string) {
    const res = await call('POST', `/invoices/${cs._id}/to-invoice`, { contactId: String(customer._id), ...(issueDate ? { issueDate } : {}) })
    if (res.status !== 200) return { status: res.status, code: res.json.code, message: res.json.message }
    const inv = res.json.invoice
    return { date: day(inv.issueDate), year: /-(\d{4})-/.exec(inv.invoiceNumber)?.[1] }
  }
  return { org, orgId, user, customer, warehouse, bolt, call, sale, toInvoice, caller: { id: String(user._id), access: templateGrant('admin') } }
}

const midnight = (d: string) => `${d}T00:00:00.000Z`
const refused = (saleDay: string) => ({ status: 422, code: 'issue_date_before_sale', message: `The invoice cannot be dated before the sale (${saleDay})` })

describe("an invoice from a till sale is not dated before the sale's day in the shop (#1910)", () => {
  // The moment the sale is rung and invoiced (UTC), its day in the shop, the day before.
  const nights: Array<[string, string, string, string]> = [
    ['in winter, 22:30 UTC', '2026-12-30T22:30:00.000Z', '2026-12-31', '2026-12-30'],
    ['in summer, 21:30 UTC', '2026-07-14T21:30:00.000Z', '2026-07-15', '2026-07-14'],
    ['on the 1st of a month', '2027-01-31T22:30:00.000Z', '2027-02-01', '2027-01-31'],
    ['on 1 January', '2026-12-31T22:30:00.000Z', '2027-01-01', '2026-12-31'],
  ]
  for (const [when, moment, today, before] of nights) {
    it(`rung at 00:30 ${when}: the day before is refused and the sale's day named; the same day is taken, typed or not, in its own year's numbers`, async () => {
      at(moment)
      const w = await world()
      expect(await w.toInvoice(await w.sale(), before)).toEqual(refused(today))
      const taken = { date: midnight(today), year: today.slice(0, 4) }
      expect(await w.toInvoice(await w.sale(), today)).toEqual(taken)
      expect(await w.toInvoice(await w.sale())).toEqual(taken)
    }, 60_000)
  }

  it('rung at 23:50 on 31 December and invoiced at 00:10: dated the 1st with a number of the new year, or the 31st with one of the old', async () => {
    at('2026-12-31T21:50:00.000Z')
    const w = await world()
    const sales = [await w.sale(), await w.sale(), await w.sale(), await w.sale()]
    at('2026-12-31T22:10:00.000Z')
    expect(await w.toInvoice(sales[0])).toEqual({ date: midnight('2027-01-01'), year: '2027' })
    expect(await w.toInvoice(sales[1], '2027-01-01')).toEqual({ date: midnight('2027-01-01'), year: '2027' })
    expect(await w.toInvoice(sales[2], '2026-12-31')).toEqual({ date: midnight('2026-12-31'), year: '2026' })
    expect(await w.toInvoice(sales[3], '2026-12-30')).toEqual(refused('2026-12-31'))
  }, 60_000)

  // The org's zone, the moment, the sale's day there, the day before.
  const zones: Array<[string | null, string, string, string]> = [
    // 23:30 on the 30th in Berlin, where a shop in Sofia is on the 31st already.
    ['Europe/Berlin', '2026-12-30T22:30:00.000Z', '2026-12-30', '2026-12-29'],
    // 22:30 on the 30th in New York: the UTC day is the 31st, and the right date was refused.
    ['America/New_York', '2026-12-31T03:30:00.000Z', '2026-12-30', '2026-12-29'],
    [null, '2026-12-30T22:30:00.000Z', '2026-12-31', '2026-12-30'],
  ]
  for (const [zone, moment, today, before] of zones) {
    it(`an organisation in ${zone ?? 'no zone of its own (Bulgarian time)'} counts its own days`, async () => {
      at(moment)
      const w = await world(zone)
      expect(await w.toInvoice(await w.sale(), before)).toEqual(refused(today))
      expect(await w.toInvoice(await w.sale(), today)).toMatchObject({ date: midnight(today) })
      expect(await w.toInvoice(await w.sale())).toMatchObject({ date: midnight(today) })
    }, 60_000)
  }

  it('a sale that keeps a calendar date is of that day in every zone', async () => {
    at('2026-10-21T12:00:00.000Z')
    for (const zone of ['Europe/Sofia', 'America/New_York']) {
      const w = await world(zone)
      expect(await w.toInvoice(await w.sale('2026-10-20'), '2026-10-19')).toEqual(refused('2026-10-20'))
      expect(await w.toInvoice(await w.sale('2026-10-20'), '2026-10-20')).toMatchObject({ date: midnight('2026-10-20') })
    }
  }, 60_000)
})

describe('a draft invoice for a till sale is not moved before the sale by an edit (#1919)', () => {
  // The org's zone, the moment the sale is rung (UTC), its day in the shop, the day before.
  const cases: Array<[string | null, string, string, string]> = [
    ['Europe/Sofia', '2026-12-30T22:30:00.000Z', '2026-12-31', '2026-12-30'],
    ['Europe/Sofia', '2026-07-14T21:30:00.000Z', '2026-07-15', '2026-07-14'],
    ['Europe/Berlin', '2026-12-30T22:30:00.000Z', '2026-12-30', '2026-12-29'],
    ['America/New_York', '2026-12-31T03:30:00.000Z', '2026-12-30', '2026-12-29'],
    [null, '2026-12-30T22:30:00.000Z', '2026-12-31', '2026-12-30'],
  ]
  for (const [zone, moment, today, before] of cases) {
    it(`${zone ?? 'no zone (Bulgarian time)'} at ${moment}: the day before is refused in the words of the making and nothing is saved; the sale's day and a later one are taken`, async () => {
      at(moment)
      const w = await world(zone)
      const cs = await w.sale()
      const made = await w.call('POST', `/invoices/${cs._id}/to-invoice`, { contactId: String(w.customer._id), issue: false })
      expect(made.status).toBe(200)
      const id = made.json.invoice.id
      const read = async () => { const d: any = await Invoice.findById(id).lean().exec(); return [d.status, day(d.issueDate), d.notes, d.lines[0].quantity] }
      const [status, dated, notes, quantity] = await read()
      expect([status, dated, quantity]).toEqual(['draft', midnight(today), 2])
      const edit = async (body: Record<string, unknown>) => {
        const res = await w.call('PUT', `/invoices/${id}`, body)
        return res.status === 200 ? 200 : { status: res.status, code: res.json.code, message: res.json.message }
      }
      const doc: any = await Invoice.findById(id).lean().exec()
      // With its lines, as the form sends it, and the date alone.
      const lines = doc.lines.map((l: any) => ({ ...l, _id: undefined, quantity: 1, productId: String(l.productId), warehouseId: String(l.warehouseId), cashSaleLineId: String(l.cashSaleLineId) }))
      expect(await edit({ issueDate: before, notes: 'x' })).toEqual(refused(today))
      expect(await edit({ issueDate: before, lines })).toEqual(refused(today))
      expect(await read()).toEqual(['draft', midnight(today), notes, 2])
      expect(await edit({ issueDate: today })).toBe(200)
      expect(await edit({ notes: 'y' })).toBe(200)
      const later = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10)
      expect(await edit({ issueDate: later, lines })).toBe(200)
      expect(await read()).toEqual(['draft', midnight(later), 'y', 1])
    }, 60_000)
  }
})

describe("an invoice attaches to the till's sale of its day in the organisation's zone (#1919)", () => {
  // The org's zone, the moment the sale is rung (UTC), its day in the shop, the day before and the day after.
  const cases: Array<[string | null, string, string, string, string]> = [
    ['Europe/Sofia', '2026-12-30T22:30:00.000Z', '2026-12-31', '2026-12-30', '2027-01-01'],
    // 23:30 on the 30th in Berlin, 00:30 on the 31st in Sofia.
    ['Europe/Berlin', '2026-12-30T22:30:00.000Z', '2026-12-30', '2026-12-29', '2026-12-31'],
    // 22:30 on the 30th in New York.
    ['America/New_York', '2026-12-31T03:30:00.000Z', '2026-12-30', '2026-12-29', '2026-12-31'],
    [null, '2026-12-30T22:30:00.000Z', '2026-12-31', '2026-12-30', '2027-01-01'],
  ]
  for (const [zone, moment, today, before, after] of cases) {
    it(`${zone ?? 'no zone (Bulgarian time)'}: the sale is offered to an invoice of its day and to no other, with the sale that keeps a stored day`, async () => {
      at(moment)
      const w = await world(zone)
      const [rung, typed] = [await w.sale(), await w.sale(today)]
      const issued = async (issueDate: string) => {
        const res = await w.call('POST', '/invoices', {
          type: 'invoice', direction: 'outgoing', contactId: String(w.customer._id), issueDate, currency: 'EUR', paymentMethod: 'bank_transfer', subtotal: 10, taxTotal: 2, total: 12,
          lines: [{ productId: String(w.bolt._id), warehouseId: String(w.warehouse._id), description: 'Болт М8', quantity: 1, unitPrice: 10, taxRate: 20, taxAmount: 2, lineTotal: 12 }],
        })
        expect(res.status).toBe(200)
        expect((await w.call('POST', `/invoices/${res.json.invoice.id}/send`, {})).status).toBe(200)
        return res.json.invoice.id as string
      }
      const offered = async (id: string) => {
        const { json } = await w.call('GET', `/invoices/${id}/cash-sale-candidates`)
        return { day: json.day, considered: json.considered, numbers: json.candidates.map((c: any) => c.number).sort() }
      }
      const attach = (id: string, cs: any) => w.call('POST', `/invoices/${id}/attach-to-cash-sale`, { cashSaleId: String(cs._id) })
      const [mine, other] = [await issued(today), await issued(today)]
      expect(await offered(mine)).toEqual({ day: today, considered: 2, numbers: [rung.invoiceNumber, typed.invoiceNumber].sort() })
      for (const wrong of [before, after]) {
        const id = await issued(wrong)
        expect(await offered(id)).toEqual({ day: wrong, considered: 0, numbers: [] })
        for (const cs of [rung, typed]) {
          const res = await attach(id, cs)
          expect([res.status, res.json.code]).toEqual([422, 'different_day'])
          expect(res.json.message).toContain(`is dated ${wrong} and ${cs.invoiceNumber} ${today} `)
        }
      }
      expect((await attach(mine, rung)).status).toBe(200)
      expect((await attach(other, typed)).status).toBe(200)
    }, 60_000)
  }
})

describe("the date in a document's e-mail is the organisation's day (#1910)", () => {
  function fakeSendGrid() {
    ;(config.email as any).sendgridApiKey = 'SG.test-key'
    const sent: any[] = []
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://api.sendgrid.com/')) return realFetch(url, init)
      sent.push(JSON.parse(init.body))
      return new Response('', { status: 202 })
    }) as any
    const printed = async (_org: string, id: string) => ({ ok: true, buffer: Buffer.from('%PDF'), filename: `${id}.pdf` })
    docEmailRenderers.invoice = printed as any
    movementEmailRenderers.movement = printed as any
    return () => (sent.pop()?.content[0].value as string).match(/\d{4}-\d{2}-\d{2}/g)
  }

  // The org's zone, the moment of the sale and of the movement, its day there.
  const cases: Array<[string, string, string]> = [
    ['Europe/Sofia', '2026-12-30T22:30:00.000Z', '2026-12-31'],
    ['Europe/Sofia', '2026-07-14T21:30:00.000Z', '2026-07-15'],
    ['America/New_York', '2026-12-31T03:30:00.000Z', '2026-12-30'],
  ]
  for (const [zone, moment, today] of cases) {
    it(`${zone} at ${moment}: a cash sale alone, among several, and a stock movement; an invoice's calendar date stays`, async () => {
      at(moment)
      const w = await world(zone)
      const dates = fakeSendGrid()
      const cs = await w.sale()
      const inv: any = await createTestInvoice(w.org._id, w.customer._id, { invoiceNumber: 'INV-9', status: 'sent', issueDate: new Date('2026-06-05') } as any)
      const mail = async (...ids: unknown[]) => {
        const reply = await sendDocEmail({ orgId: w.orgId, user: w.caller, kind: 'invoice', to: 'a@buyer.test', items: ids.map(id => ({ id: String(id) })), locale: 'en' } as any)
        expect(reply.status).toBe(200)
        return dates()
      }
      expect(await mail(cs._id)).toEqual([today])
      expect(await mail(inv._id)).toEqual(['2026-06-05'])
      setSystemTime(new Date(Date.parse(moment) + 5 * 60_000)) // past the window a second mail of the same document waits
      expect(await mail(cs._id, inv._id)).toEqual([today, '2026-06-05'])

      const sm: any = await createTestStockMovement(w.org._id, { type: 'dispatch', status: 'completed', date: new Date(moment), fromWarehouseId: w.warehouse._id } as any)
      const reply = await emailMovements({ orgId: w.orgId, user: w.caller, to: 'a@buyer.test', items: [{ id: String(sm._id) }], locale: 'en' } as any)
      expect(reply.status).toBe(200)
      expect(dates()).toEqual([today])
    }, 60_000)
  }
})

describe("an export file is named by the organisation's day (#1910)", () => {
  for (const [zone, moment, today] of [
    ['Europe/Sofia', '2026-12-30T22:30:00.000Z', '2026-12-31'],
    ['America/New_York', '2026-12-31T03:30:00.000Z', '2026-12-30'],
  ] as const) {
    it(`${zone} at ${moment}: the documents, the till's articles, the register, the articles, the chart, the payroll lists`, async () => {
      at(moment)
      const w = await world(zone)
      await w.sale()
      const names: Array<string | undefined> = []
      for (const [method, path, body] of [
        ['POST', '/invoicing/export/list', { docType: 'cash_sale', format: 'xlsx', mode: 'compact' }],
        ['POST', '/invoicing/export/list', { docType: 'cash_sale', format: 'xlsx', mode: 'compact', aggregated: true }],
        ['POST', '/invoicing/export/kind/cash_register', { format: 'xlsx', mode: 'compact' }],
        ['POST', '/warehouse/product/export', { format: 'xlsx', scope: 'all', columns: ['sku'], labels: { sku: 'Код' }, locale: 'bg' }],
        ['GET', '/accounting/analytics/export', undefined],
        ['GET', '/payroll/employee/export?format=xlsx', undefined],
      ] as const) {
        const res = await w.call(method, path, body)
        expect([path, res.status, res.json]).toEqual([path, 200, null])
        names.push(res.filename)
      }
      expect(names).toEqual([
        `cash_sale-compact-${today}.xlsx`, `cash-register-aggregated-${today}.xlsx`, `reporting-cash_register-compact-${today}.xlsx`,
        `products-${today}.xlsx`, `analytics-${today}.xlsx`, `employees-${today}.xlsx`,
      ])
      const left = await leftOutSheet({ files: [] }, { orgId: w.orgId, orgName: 'X', labels: undefined })
      expect(left.headers.get('content-disposition')).toBe(`attachment; filename="lgr-files-${today}.xlsx"`)
    }, 60_000)
  }
})

describe("a bank account's ledger read with no date runs to the organisation's today (#1910)", () => {
  it('at 00:30 in Sofia, what is booked on the new day is in it', async () => {
    at('2026-12-30T22:30:00.000Z')
    const w = await world()
    const account: any = await createTestAccount(w.org._id, { code: '503' } as any)
    const other: any = await createTestAccount(w.org._id, { code: '411' } as any)
    const bank: any = await BankAccount.create({ orgId: w.org._id, name: 'Bank', bankName: 'Bank', accountNumber: 'BG00TEST', iban: 'BG00TEST', currency: 'EUR', accountId: account._id } as any)
    const line = (id: unknown, side: 'debit' | 'credit') => ({
      accountId: id, side, opNo: 1, debit: side === 'debit' ? 50 : 0, credit: side === 'credit' ? 50 : 0, currency: 'EUR', exchangeRate: 1,
      baseDebit: side === 'debit' ? 50 : 0, baseCredit: side === 'credit' ? 50 : 0,
    })
    await createTestJournalEntry(w.org._id, new mongoose.Types.ObjectId() as any, w.user._id, {
      date: new Date('2026-12-31'), status: 'posted', totalDebit: 50, totalCredit: 50, lines: [line(account._id, 'debit'), line(other._id, 'credit')],
    } as any)
    expect((await reconciliationView(w.orgId, String(bank._id))).bookBalance).toBe(50)
    expect((await reconciliationView(w.orgId, String(bank._id), '2026-12-30')).bookBalance).toBe(0)
  }, 60_000)
})
