import { describe, it, expect, beforeAll, afterAll, afterEach, setSystemTime, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  allowSalesWithoutPrinter, createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestStockLevel,
  createTestStockMovement, createTestUser, createTestWarehouse,
} from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { customerOrderCtx } from 'api/src/invoicing/lib/internal-order-pdf'
import { config } from 'config'
import { Invoice, Order, Org, User } from 'db/models'
import * as page from 'reporting/pdf/base.pdf'
import { tokenize } from 'services/biz/auth.service'

/**
 * #1919: a printed date is the organisation's day. A PDF printed every date on the server's clock, UTC: a cash sale rung
 * at 00:30 in Sofia printed the day before, and so did the tax event of the invoice made for it, beside an e-mail that
 * said the right day (#1910).
 *
 * Two kinds of value are printed. A MOMENT (a till's sale, a movement a document booked, „generated") is the day the
 * organisation's clock showed. A STORED DAY (00:00 UTC of it: an invoice's date, a due date, a delivery's) is that day
 * in every zone, also in New York, where 00:00 UTC is still the evening before.
 *
 * Every print here goes through its route; the page is read as it is handed to the renderer, and no Chromium starts.
 * The process runs in UTC as the container does; `SERVER_TZ=Europe/Sofia` runs it as a shop's own server does, on the PC's zone.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let tzBefore: string | undefined
let printed = ''
let renderer: { mockRestore(): void }

beforeAll(async () => {
  tzBefore = process.env.TZ
  process.env.TZ = process.env.SERVER_TZ || 'UTC'
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  renderer = spyOn(page, 'markdownToPdf').mockImplementation(async (content: string) => { printed = content; return Buffer.from('%PDF-') as any })
}, 60_000)
afterEach(async () => {
  setSystemTime()
  await clearCollections()
}, 30_000)
afterAll(async () => {
  renderer.mockRestore()
  setSystemTime()
  if (tzBefore === undefined) delete process.env.TZ
  else process.env.TZ = tzBefore
  await teardownTestDB()
}, 60_000)

const stored = (day: string) => new Date(`${day}T00:00:00.000Z`)
/** `2026-12-31` as a form prints it. */
const dotted = (day: string) => day.split('-').reverse().join('.')

async function world(zone: string | null) {
  const org: any = await createTestOrg()
  await Org.collection.updateOne({ _id: org._id }, zone ? { $set: { 'settings.timezone': zone } } : { $unset: { 'settings.timezone': 1 } })
  await allowSalesWithoutPrinter(org._id)
  const user: any = await createTestUser(org._id)
  const customer: any = await createTestContact(org._id, { companyName: 'Купувач ООД', type: 'customer' } as any)
  const warehouse: any = await createTestWarehouse(org._id)
  const bolt: any = await createTestProduct(org._id, { name: 'Болт М8', sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, bolt._id, warehouse._id, { quantity: 100 })
  const token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(user._id).exec())!))

  const send = (method: string, path: string, body?: unknown) => app.handle(new Request(`http://localhost/api/org/${org._id}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }))
  /** Every date the printed page shows, in its order. */
  async function dates(method: string, path: string, body?: unknown): Promise<string[]> {
    printed = ''
    const res = await send(method, path, body)
    if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`)
    return printed.match(/\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2}/g) ?? []
  }
  const pdf = (id: unknown, query = '') => dates('GET', `/invoicing/export/${id}?format=pdf&locale=bg${query}`)
  /** The date cells of a sheet. */
  async function cells(method: string, path: string, body?: unknown): Promise<string[]> {
    const res = await send(method, path, body)
    if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`)
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(await res.arrayBuffer() as any)
    const found: string[] = []
    book.worksheets[0]!.eachRow(row => row.eachCell((cell) => {
      if (cell.value instanceof Date) found.push(cell.value.toISOString())
      else found.push(...String(cell.value ?? '').match(/\d{2}\.\d{2}\.\d{4}/g) ?? [])
    }))
    return [...new Set(found)]
  }
  async function sale() {
    const res = await send('POST', '/invoices', {
      type: 'cash_sale', direction: 'outgoing', issueDate: new Date().toISOString(), currency: 'EUR', paymentMethod: 'cash', subtotal: 20, taxTotal: 4, total: 24,
      lines: [{ productId: String(bolt._id), warehouseId: String(warehouse._id), description: 'Болт М8', quantity: 2, unitPrice: 10, taxRate: 20, taxAmount: 4, lineTotal: 24 }],
    })
    expect(res.status).toBe(200)
    return Invoice.findById((await res.json() as any).invoice.id).lean().exec() as any
  }
  const invoiceFor = async (cs: any, issueDate?: string) => {
    const res = await send('POST', `/invoices/${cs._id}/to-invoice`, { contactId: String(customer._id), ...(issueDate ? { issueDate } : {}) })
    expect(res.status).toBe(200)
    return (await res.json() as any).invoice
  }
  return { org, orgId: String(org._id), user, customer, warehouse, bolt, dates, pdf, cells, sale, invoiceFor }
}

// The org's zone, the moment (UTC), the org's day then, the day after.
const NIGHTS: Array<[string | null, string, string, string]> = [
  ['Europe/Sofia', '2026-12-30T22:30:00.000Z', '2026-12-31', '2027-01-01'],
  ['Europe/Sofia', '2026-07-14T21:30:00.000Z', '2026-07-15', '2026-07-16'],
  ['America/New_York', '2026-12-31T03:30:00.000Z', '2026-12-30', '2026-12-31'],
  [null, '2026-12-30T22:30:00.000Z', '2026-12-31', '2027-01-01'],
]

for (const [zone, moment, day, next] of NIGHTS) {
  describe(`${zone ?? 'an org with no zone (Bulgarian time)'} at ${moment}`, () => {
    const today = dotted(day)

    it("a cash sale prints the shop's day, and the invoice for it names the sale and its tax event by it, beside its own stored day", async () => {
      setSystemTime(new Date(moment))
      const w = await world(zone)
      const cs = await w.sale()
      expect(new Set(await w.pdf(cs._id))).toEqual(new Set([today]))
      const inv = await w.invoiceFor(cs, next)
      // The original and the copy: the invoice's own date, the sale's, the tax event's.
      const one = [dotted(next), today, today]
      expect(await w.pdf(inv.id)).toEqual([...one, ...one])
    }, 60_000)

    it("the articles' sheet dates a last purchase by the shop's day where only a movement names the supplier, and a bill by its own", async () => {
      setSystemTime(new Date(moment))
      const w = await world(zone)
      const supplier: any = await createTestContact(w.org._id, { companyName: 'Доставчик ООД', type: 'supplier' } as any)
      await createTestStockMovement(w.org._id, {
        type: 'receipt', status: 'completed', date: new Date(moment), contactId: supplier._id, toWarehouseId: w.warehouse._id, createdBy: w.user._id,
        lines: [{ productId: w.bolt._id, quantity: 5, unitCost: 1, totalCost: 5 }],
      } as any)
      const nut: any = await createTestProduct(w.org._id, { name: 'Гайка М8' } as any)
      await createTestInvoice(w.org._id, supplier._id, {
        direction: 'incoming', status: 'received', issueDate: stored(next),
        lines: [{ productId: nut._id, description: 'Гайка М8', quantity: 1, unit: 'бр', unitPrice: 1, discount: 0, taxRate: 20, taxAmount: 0.2, lineTotal: 1.2 }],
      } as any)
      const dated = (p: any) => w.cells('POST', '/warehouse/product/export', { format: 'xlsx', scope: 'selected', productIds: [String(p._id)], columns: ['name', 'lastPurchase'], labels: {}, locale: 'bg' })
      expect([await dated(w.bolt), await dated(nut)]).toEqual([[stored(day).toISOString()], [stored(next).toISOString()]])
    }, 60_000)

    it('a storno names its sale by the day, a receipt the invoice it paid, and its handover protocol the sale', async () => {
      setSystemTime(new Date(moment))
      const w = await world(zone)
      const cs = await w.sale()
      const paid: any = await createTestInvoice(w.org._id, w.customer._id, { invoiceNumber: 'INV-7', status: 'sent', issueDate: stored('2026-06-05'), dueDate: stored('2026-07-05') } as any)
      const storno: any = await createTestInvoice(w.org._id, w.customer._id, {
        invoiceNumber: 'CST-1', type: 'cash_storno', status: 'paid', issueDate: new Date(), relatedInvoiceId: cs._id,
        register: { origin: 'pos', storno: { originalId: cs._id, originalDate: cs.issueDate, reason: 'operator_error' } },
      } as any)
      expect(await w.pdf(storno._id)).toEqual([today, today, today])
      const receipt: any = await createTestInvoice(w.org._id, w.customer._id, { invoiceNumber: 'PR-1', type: 'payment_receipt', status: 'paid', issueDate: new Date(), register: { origin: 'pos', paidInvoiceId: paid._id } } as any)
      expect(await w.pdf(receipt._id)).toEqual([today, '05.06.2026', today])
      expect(await w.pdf(cs._id, '&doc=ppprotocol')).toEqual([today, today])
      expect(await w.cells('GET', `/invoicing/export/${cs._id}?format=xlsx&locale=bg&doc=ppprotocol`)).toEqual([today])
    }, 60_000)

    it('a stored day prints as it is: an invoice, a note and the invoice it corrects, a bill, a protocol', async () => {
      setSystemTime(new Date(moment))
      const w = await world(zone)
      const inv: any = await createTestInvoice(w.org._id, w.customer._id, { invoiceNumber: 'INV-9', status: 'sent', issueDate: stored('2026-06-01'), dueDate: stored('2026-07-01'), ppProtocolNumber: 'PPP-1' } as any)
      expect(new Set(await w.pdf(inv._id))).toEqual(new Set(['01.06.2026']))
      const note: any = await createTestInvoice(w.org._id, w.customer._id, { invoiceNumber: 'CN-1', type: 'credit_note', status: 'sent', issueDate: stored('2027-01-01'), relatedInvoiceId: inv._id } as any)
      const one = ['01.01.2027', '01.06.2026', '01.01.2027']
      expect(await w.pdf(note._id)).toEqual([...one, ...one])
      const bill: any = await createTestInvoice(w.org._id, w.customer._id, { invoiceNumber: 'B-1', direction: 'incoming', status: 'received', issueDate: stored('2026-01-01') } as any)
      expect(await w.pdf(bill._id)).toEqual(['01.01.2026', '01.01.2026'])
      expect(await w.pdf(inv._id, '&doc=ppprotocol')).toEqual(['01.06.2026', '01.06.2026'])
    }, 60_000)

    it('a list, its sheet and the articles of the till: the rows by their days, „generated" today', async () => {
      setSystemTime(new Date(moment))
      const w = await world(zone)
      const cs = await w.sale()
      await createTestInvoice(w.org._id, w.customer._id, { invoiceNumber: 'INV-9', status: 'sent', issueDate: stored('2026-06-01'), dueDate: stored('2026-07-01') } as any)
      const list = (docType: string, format: string, more = {}) => ['POST', '/invoicing/export/list', { docType, format, mode: 'compact', locale: 'bg', ...(format === 'pdf' && !('aggregated' in more) ? { columns: ['number', 'issueDate', 'dueDate'] } : {}), ...more }] as const
      expect(await w.dates(...list('cash_sale', 'pdf'))).toEqual([today, today, today]) // generated, its date, its due date
      expect(await w.dates(...list('invoice', 'pdf'))).toEqual([today, '01.06.2026', '01.07.2026'])
      expect(await w.dates(...list('cash_sale', 'pdf', { aggregated: true }))).toEqual([today])
      expect(await w.dates('POST', '/invoicing/export/kind/cash_register', { format: 'pdf', mode: 'compact', locale: 'bg', columns: ['number', 'issueDate', 'dueDate'] })).toEqual([today, today, today])
      expect(await w.cells(...list('cash_sale', 'xlsx'))).toEqual([`${day}T00:00:00.000Z`])
      expect(await w.cells(...list('invoice', 'xlsx'))).toEqual(['2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'])
      expect(await w.cells('GET', `/invoicing/export/${cs._id}?format=xlsx&locale=bg`)).toEqual([`${day}T00:00:00.000Z`])
    }, 60_000)

    it('a stock movement: the moment it was booked, the day a form gave it, the document behind it and the day of its prices', async () => {
      setSystemTime(new Date(moment))
      const w = await world(zone)
      const cs = await w.sale()
      const lines = [{ productId: w.bolt._id, quantity: 1, unitCost: 1, totalCost: 1 }]
      const booked: any = await createTestStockMovement(w.org._id, { type: 'dispatch', status: 'completed', date: new Date(), fromWarehouseId: w.warehouse._id, invoiceId: cs._id, lines } as any)
      expect(await w.dates('GET', `/warehouse/movement/${booked._id}/export?locale=bg`)).toEqual([today, today])
      const typed: any = await createTestStockMovement(w.org._id, { type: 'receipt', status: 'completed', date: stored('2026-06-01'), toWarehouseId: w.warehouse._id, lines } as any)
      expect(await w.dates('GET', `/warehouse/movement/${typed._id}/export?locale=bg`)).toEqual(['01.06.2026'])
      // The catalogue's prices of now, „Цени към".
      expect((await w.dates('GET', `/warehouse/movement/${typed._id}/export?locale=bg&priceLevels=selling`)).sort()).toEqual(['01.06.2026', today].sort())
      // Kept prices taken on the movement's own day: no „Цени към".
      const kept: any = await createTestStockMovement(w.org._id, {
        type: 'receipt', status: 'completed', date: stored(day), pricesAt: new Date(), pricesFrom: 'booking', toWarehouseId: w.warehouse._id,
        lines: [{ ...lines[0], prices: [{ level: 'selling', price: 10 }] }],
      } as any)
      expect(await w.dates('GET', `/warehouse/movement/${kept._id}/export?locale=bg&priceLevels=selling`)).toEqual([today])
    }, 60_000)

    it('an order to a supplier, an order of a customer, a report, a payroll list and the articles are made today', async () => {
      setSystemTime(new Date(moment))
      const w = await world(zone)
      const order: any = await Order.create({
        orgId: w.org._id, orderNumber: 'ORD-1', status: 'draft', issueDate: stored('2026-06-01'), expectedDate: stored('2026-06-20'), currency: 'EUR', exchangeRate: 1, createdBy: w.user._id,
        supplierGroups: [{ supplierId: w.customer._id, lines: [{ productId: w.bolt._id, description: 'Болт М8', quantity: 1, unitPrice: 1 }] }],
      } as any)
      expect(await w.dates('GET', `/invoicing/orders/${order._id}/export?format=pdf&groupId=${order.supplierGroups[0]._id}`)).toEqual(['2026-06-01', '2026-06-20', day])
      expect((await customerOrderCtx(w.orgId, { lines: [] }, 'bg')).generatedAt).toEqual(stored(day))
      expect(await w.dates('POST', '/reports/stock-levels/export', { format: 'pdf' })).toEqual([today])
      expect(await w.dates('GET', '/payroll/employee/export?format=pdf')).toEqual([today])
      expect(await w.dates('POST', '/warehouse/product/export', { format: 'pdf', scope: 'all', columns: ['sku'], labels: { sku: 'Код' }, locale: 'bg' })).toEqual([today])
    }, 60_000)
  })
}
