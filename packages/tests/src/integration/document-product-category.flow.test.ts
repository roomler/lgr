import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser, createTestProduct, createTestWarehouse, createTestContact, createTestInvoice } from '../helpers/factories'
import { migrateTill } from '../helpers/migrate-till'
import { InternalOrder, Order, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { cashRegisterController } from 'api/src/invoicing/controllers/cash-register.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { contactLedgerController } from 'api/src/invoicing/controllers/contact-ledger.controller'
import { config } from 'config'

/**
 * Owner, 2026-12-08: "category should be matched only via the category DDL". The typed product search no longer
 * matches an article's category (#1152), so every list that finds its documents by the articles on their lines takes
 * the category as a choice of its own, `productCategory` (the Products list's category filter: the article's category
 * by its exact name): the sales and purchase documents, the cash sales, both kinds of order, and the contact ledger.
 * With the typed search too, ONE article on a line must satisfy both.
 *
 * The searches here (`М8`, `М10`) are words of the articles' names and of no category's, so they find the same
 * articles whether or not the search still reads the category.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const { Types } = mongoose
let app: Elysia
let token: string
let orgId: string
const P: Record<string, string> = {}
const C: Record<string, string> = {}
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const q = encodeURIComponent

const BOLTS = 'Болтове'
const WASHERS = 'Шайби'
/** A name of several words, as a URL carries it. */
const ANCHORS = 'Анкери и дюбели'

async function get(path: string) {
  const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, { headers: { authorization: `Bearer ${token}` } }))
  return { status: res.status, json: await res.json().catch((e: unknown) => ({ unparsed: String(e) })) as any }
}

/** The numbers a list answers, sorted: which documents, not in which order. */
async function numbers(path: string, key: string): Promise<string[]> {
  const { status, json } = await get(path)
  expect({ path, status }).toEqual({ path, status: 200 })
  return json[key].map((r: any) => r.number).sort()
}
const sales = (qs: string) => numbers(`/invoices?size=50&direction=outgoing&types=invoice&${qs}`, 'invoices')

/** A contact's ledger rows as `<document> <article>`, sorted, and its summary. */
async function ledger(contact: string, qs: string): Promise<{ rows: string[]; summary: any }> {
  const { status, json } = await get(`/invoicing/contact-ledger/${C[contact]}?size=50&${qs}`)
  expect({ qs, status }).toEqual({ qs, status: 200 })
  return { rows: json.entries.map((e: any) => `${e.documentNumber} ${e.productName}`).sort(), summary: json.summary }
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia()
    .use(invoiceController).use(cashRegisterController).use(orderController).use(internalOrderController).use(contactLedgerController)

  const org = await createTestOrg()
  orgId = String(org._id)
  const user = await createTestUser(org._id)
  token = await (signer as any).decorator.jwt.sign({ ...(await tokenize((await User.findById(user._id).exec()) as any)), orgId })

  const make = async (key: string, name: string, category: string) => {
    P[key] = String((await createTestProduct(org._id, { name, sku: `DPC-${key}`, category } as any))._id)
  }
  await make('bolt8', 'Болт DIN 933 М8х40', BOLTS)
  await make('bolt10', 'Болт DIN 931 М10х60', BOLTS)
  await make('washer8', 'Шайба DIN 125 М8', WASHERS)
  await make('anchor8', 'Анкер болт М8х100', ANCHORS)

  const wh = await createTestWarehouse(org._id, { name: 'Склад' } as any)
  const alpha = await createTestContact(org._id, { companyName: 'Алфа ООД' })
  const beta = await createTestContact(org._id, { companyName: 'Бета ЕООД' })
  C.alpha = String(alpha._id)
  C.beta = String(beta._id)
  // A line of 10 net, 2 VAT; the document's own totals are its lines', so a ledger's summary can be read off them.
  const line = (key: string) => ({
    productId: new Types.ObjectId(P[key]), description: key, quantity: 1, unit: 'бр.', unitPrice: 10, discount: 0,
    taxRate: 20, taxAmount: 2, lineTotal: 12, warehouseId: wh._id,
  })
  const doc = (contact: any, invoiceNumber: string, keys: string[], extra: Record<string, any> = {}) =>
    createTestInvoice(org._id, contact._id, {
      invoiceNumber, type: 'invoice', direction: 'outgoing', status: 'sent', lines: keys.map(line),
      subtotal: 10 * keys.length, taxTotal: 2 * keys.length, total: 12 * keys.length, totalBase: 12 * keys.length, amountDue: 12 * keys.length,
      ...extra,
    } as any)

  await doc(alpha, 'INV-2026-00001', ['bolt8'])
  await doc(beta, 'INV-2026-00002', ['washer8'])
  // Two categories on one document, the M10 on the bolt and the M8 on the washer.
  await doc(beta, 'INV-2026-00003', ['bolt10', 'washer8'])
  await doc(alpha, 'INV-2026-00004', ['anchor8'])
  await doc(alpha, 'BILL-2026-00001', ['bolt10'], { direction: 'incoming', status: 'received' })
  await doc(alpha, 'CS-2026-00001', ['washer8'], { type: 'cash_sale', status: 'paid', amountPaid: 12, amountDue: 0, paymentMethod: 'cash' })
  await doc(alpha, 'CS-2026-00002', ['bolt8'], { type: 'cash_sale', status: 'paid', amountPaid: 12, amountDue: 0, paymentMethod: 'cash' })
  await migrateTill(org._id)

  const ordo = (orderNumber: string, keys: string[]) => Order.create({
    orgId: org._id, orderNumber, status: 'draft', statusHistory: [{ status: 'draft', changedAt: new Date() }],
    issueDate: new Date(), currency: 'EUR', exchangeRate: 1, createdBy: user._id,
    supplierGroups: [{
      supplierId: beta._id,
      lines: keys.map(key => ({ productId: P[key], description: key, quantity: 5, unit: 'бр.', allocations: [{ warehouseId: wh._id, quantity: 5 }] })),
    }],
  } as any)
  await ordo('ORDO-2026-00001', ['bolt8'])
  await ordo('ORDO-2026-00002', ['washer8', 'anchor8'])

  const ordi = (orderNumber: string, key: string) => InternalOrder.create({
    orgId: org._id, orderNumber, status: 'draft', contactId: alpha._id, issueDate: new Date(), requestedDeliveryDate: new Date(),
    currency: 'EUR', exchangeRate: 1, createdBy: user._id, lines: [{ productId: P[key], description: key, quantity: 3 }],
  } as any)
  await ordi('ORDI-2026-00001', 'anchor8')
  await ordi('ORDI-2026-00002', 'bolt10')
}, 60_000)

afterAll(async () => { await teardownTestDB() })

describe('GET /invoices — by the category of the articles on the lines', () => {
  it('finds the documents with an article of the category on a line, and not by another category', async () => {
    expect(await sales(`productCategory=${q(BOLTS)}`)).toEqual(['INV-2026-00001', 'INV-2026-00003'])
    expect(await sales(`productCategory=${q(WASHERS)}`)).toEqual(['INV-2026-00002', 'INV-2026-00003'])
    expect(await sales(`productCategory=${q(ANCHORS)}`)).toEqual(['INV-2026-00004'])
    // A category no article is in finds nothing, never everything.
    expect(await sales(`productCategory=${q('Няма такава')}`)).toEqual([])
    // A category is matched whole, as the Products list matches it: part of a name is no category.
    expect(await sales(`productCategory=${q('Болт')}`)).toEqual([])
  })

  it('with the typed search, one article on a line must satisfy both', async () => {
    expect(await sales(`productCategory=${q(BOLTS)}&productSearch=${q('М8')}`)).toEqual(['INV-2026-00001'])
    expect(await sales(`productCategory=${q(BOLTS)}&productSearch=${q('М10')}`)).toEqual(['INV-2026-00003'])
    // INV-3 holds a washer and an M10, on two different articles: no article of it is both.
    expect(await sales(`productCategory=${q(WASHERS)}&productSearch=${q('М10')}`)).toEqual([])
    expect(await sales(`productCategory=${q(ANCHORS)}&productSearch=${q('М8')}`)).toEqual(['INV-2026-00004'])
  })

  it('an article picked by id is narrowed by the category too', async () => {
    expect(await sales(`productId=${P.bolt10}&productCategory=${q(BOLTS)}`)).toEqual(['INV-2026-00003'])
    expect(await sales(`productId=${P.washer8}&productCategory=${q(BOLTS)}`)).toEqual([])
  })

  it('a blank category is no filter: the list is as before', async () => {
    const all = ['INV-2026-00001', 'INV-2026-00002', 'INV-2026-00003', 'INV-2026-00004']
    expect(await sales('')).toEqual(all)
    expect(await sales('productCategory=')).toEqual(all)
    expect(await sales(`productCategory=${q('  ')}`)).toEqual(all)
  })

  it('the purchase documents, within their own direction', async () => {
    expect(await numbers(`/invoices?size=50&direction=incoming&productCategory=${q(BOLTS)}`, 'invoices')).toEqual(['BILL-2026-00001'])
    expect(await numbers(`/invoices?size=50&direction=incoming&productCategory=${q(WASHERS)}`, 'invoices')).toEqual([])
  })
})

describe('the other lists', () => {
  it('the cash-sales journal', async () => {
    expect(await numbers(`/cash-register/documents?productCategory=${q(WASHERS)}`, 'rows')).toEqual(['CS-2026-00001'])
    expect(await numbers(`/cash-register/documents?productCategory=${q(BOLTS)}&productSearch=${q('М8')}`, 'rows')).toEqual(['CS-2026-00002'])
    expect(await numbers(`/cash-register/documents?productCategory=${q(ANCHORS)}`, 'rows')).toEqual([])
    expect(await numbers('/cash-register/documents', 'rows')).toEqual(['CS-2026-00001', 'CS-2026-00002'])
  })

  it('external orders (ORDO), by the lines of every supplier group', async () => {
    expect(await numbers(`/invoicing/orders?productCategory=${q(BOLTS)}`, 'orders')).toEqual(['ORDO-2026-00001'])
    expect(await numbers(`/invoicing/orders?productCategory=${q(ANCHORS)}`, 'orders')).toEqual(['ORDO-2026-00002'])
    expect(await numbers(`/invoicing/orders?productCategory=${q(BOLTS)}&productSearch=${q('М10')}`, 'orders')).toEqual([])
    expect(await numbers('/invoicing/orders', 'orders')).toEqual(['ORDO-2026-00001', 'ORDO-2026-00002'])
  })

  it('internal orders (ORDI)', async () => {
    expect(await numbers(`/invoicing/internal-orders?productCategory=${q(ANCHORS)}`, 'internalOrders')).toEqual(['ORDI-2026-00001'])
    expect(await numbers(`/invoicing/internal-orders?productCategory=${q(BOLTS)}`, 'internalOrders')).toEqual(['ORDI-2026-00002'])
    expect(await numbers(`/invoicing/internal-orders?productCategory=${q(BOLTS)}&productSearch=${q('М8')}`, 'internalOrders')).toEqual([])
    expect(await numbers(`/invoicing/internal-orders?productCategory=${q(WASHERS)}`, 'internalOrders')).toEqual([])
  })
})

describe("the contact ledger's lines", () => {
  it('only the lines of the articles of the category, and the summary of those lines alone', async () => {
    const washers = await ledger('beta', `productCategory=${q(WASHERS)}`)
    expect(washers.rows).toEqual(['INV-2026-00002 Шайба DIN 125 М8', 'INV-2026-00003 Шайба DIN 125 М8'])
    expect(washers.summary.totalSalesNet).toBeCloseTo(20, 6)
    expect(washers.summary.totalSalesGross).toBeCloseTo(24, 6)

    const bolts = await ledger('beta', `productCategory=${q(BOLTS)}`)
    expect(bolts.rows).toEqual(['INV-2026-00003 Болт DIN 931 М10х60'])
    expect(bolts.summary.totalSalesNet).toBeCloseTo(10, 6)

    expect((await ledger('beta', `productCategory=${q(ANCHORS)}`)).rows).toEqual([])
  })

  it('with the typed search, a line whose article satisfies both', async () => {
    expect((await ledger('beta', `productCategory=${q(WASHERS)}&productSearch=${q('М8')}`)).rows)
      .toEqual(['INV-2026-00002 Шайба DIN 125 М8', 'INV-2026-00003 Шайба DIN 125 М8'])
    // The M8 of INV-3 is its washer, its bolt is the M10.
    expect((await ledger('beta', `productCategory=${q(BOLTS)}&productSearch=${q('М8')}`)).rows).toEqual([])
  })

  it('the bills and the cash sales too, for a session that reads them; a blank category is no filter', async () => {
    expect((await ledger('alpha', `productCategory=${q(BOLTS)}`)).rows).toEqual([
      'BILL-2026-00001 Болт DIN 931 М10х60', 'CS-2026-00002 Болт DIN 933 М8х40', 'INV-2026-00001 Болт DIN 933 М8х40',
    ])
    const plain = await ledger('beta', '')
    expect(await ledger('beta', 'productCategory=')).toEqual(plain)
    expect(plain.rows).toHaveLength(3)
  })
})
