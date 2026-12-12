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
import { config } from 'config'

/**
 * Owner, 2026-12-07: the invoicing grids find their documents by the articles on their lines (`productSearch`, the
 * Products list's search: every keyword must match), as the Movements list does — sales documents, bills, cash sales,
 * external (ORDO) and internal (ORDI) orders. Articles picked by id (`productId`) narrow it further.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const { Types } = mongoose
let app: Elysia
let token: string
let orgId: string
const P: Record<string, string> = {}
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const q = encodeURIComponent

async function get(path: string) {
  const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, { headers: { authorization: `Bearer ${token}` } }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

/** The numbers a list answers, sorted: which documents, not in which order. */
async function numbers(path: string, key: string, rowKey = 'number'): Promise<string[]> {
  const { status, json } = await get(path)
  expect(status).toBe(200)
  return json[key].map((r: any) => r[rowKey]).sort()
}
const invoices = (qs: string) => numbers(`/invoices?size=50&${qs}`, 'invoices')

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(invoiceController).use(cashRegisterController).use(orderController).use(internalOrderController)

  const org = await createTestOrg()
  orgId = String(org._id)
  const user = await createTestUser(org._id)
  token = await (signer as any).decorator.jwt.sign({ ...(await tokenize((await User.findById(user._id).exec()) as any)), orgId })

  // The shop's own names: the words in any order, a Cyrillic М, and one word ("L") a single letter.
  const make = async (key: string, name: string) => {
    P[key] = String((await createTestProduct(org._id, { name, sku: `DPS-${key}` } as any))._id)
  }
  await make('l120', 'L - БОЛТ - 120 - М12')
  await make('l60', 'L - БОЛТ - 60 - М12')
  await make('din', 'БОЛТ DIN 933 М12х40')
  await make('profile', 'L ПРОФИЛ 40х40')

  const wh = await createTestWarehouse(org._id, { name: 'Склад' } as any)
  const alpha = await createTestContact(org._id, { companyName: 'Алфа ООД' })
  const beta = await createTestContact(org._id, { companyName: 'Бета ЕООД' })
  const line = (key: string) => ({
    productId: new Types.ObjectId(P[key]), description: key, quantity: 1, unit: 'бр.', unitPrice: 10, discount: 0,
    taxRate: 20, taxAmount: 2, lineTotal: 12, warehouseId: wh._id,
  })
  const doc = (contact: any, invoiceNumber: string, keys: string[], extra: Record<string, any> = {}) =>
    createTestInvoice(org._id, contact._id, { invoiceNumber, type: 'invoice', direction: 'outgoing', status: 'sent', lines: keys.map(line), ...extra } as any)

  await doc(alpha, 'INV-2026-00001', ['l120'])
  await doc(beta, 'INV-2026-00002', ['din'])
  await doc(beta, 'INV-2026-00003', ['profile', 'l60'])
  await doc(alpha, 'BILL-2026-00001', ['l120'], { direction: 'incoming', status: 'received' })
  await doc(alpha, 'CS-2026-00001', ['l60'], { type: 'cash_sale', status: 'paid', amountPaid: 12, amountDue: 0, paymentMethod: 'cash' })
  await doc(alpha, 'CS-2026-00002', ['din'], { type: 'cash_sale', status: 'paid', amountPaid: 12, amountDue: 0, paymentMethod: 'cash' })
  await migrateTill(org._id)

  const ordo = (orderNumber: string, key: string) => Order.create({
    orgId: org._id, orderNumber, status: 'draft', statusHistory: [{ status: 'draft', changedAt: new Date() }],
    issueDate: new Date(), currency: 'EUR', exchangeRate: 1, createdBy: user._id,
    supplierGroups: [{ supplierId: beta._id, lines: [{ productId: P[key], description: key, quantity: 5, unit: 'бр.', allocations: [{ warehouseId: wh._id, quantity: 5 }] }] }],
  } as any)
  await ordo('ORDO-2026-00001', 'l120')
  await ordo('ORDO-2026-00002', 'din')

  const ordi = (orderNumber: string, key: string) => InternalOrder.create({
    orgId: org._id, orderNumber, status: 'draft', contactId: alpha._id, issueDate: new Date(), requestedDeliveryDate: new Date(),
    currency: 'EUR', exchangeRate: 1, createdBy: user._id, lines: [{ productId: P[key], description: key, quantity: 3 }],
  } as any)
  await ordi('ORDI-2026-00001', 'din')
  await ordi('ORDI-2026-00002', 'l60')
}, 60_000)

afterAll(async () => { await teardownTestDB() })

describe('GET /invoices — by the articles on the lines', () => {
  it('every keyword must match the same article, as on the Products list', async () => {
    expect(await invoices(`direction=outgoing&types=invoice&productSearch=${q('L БОЛТ М12')}`)).toEqual(['INV-2026-00001', 'INV-2026-00003'])
    expect(await invoices(`direction=outgoing&types=invoice&productSearch=${q('болт м12')}`)).toEqual(['INV-2026-00001', 'INV-2026-00002', 'INV-2026-00003'])
    // "L" and "ПРОФИЛ" are on INV-3, but on two different articles: no article carries both words AND "БОЛТ".
    expect(await invoices(`direction=outgoing&types=invoice&productSearch=${q('L ПРОФИЛ БОЛТ')}`)).toEqual([])
    expect(await invoices(`direction=outgoing&types=invoice&productSearch=${q('няма такъв')}`)).toEqual([])
  })

  it("together with the list's own search and filters", async () => {
    expect(await invoices(`direction=outgoing&types=invoice&productSearch=${q('L БОЛТ М12')}&search=${q('Алфа')}`)).toEqual(['INV-2026-00001'])
    expect(await invoices(`direction=incoming&productSearch=${q('L БОЛТ М12')}`)).toEqual(['BILL-2026-00001'])
    expect(await invoices(`direction=incoming&productSearch=${q('DIN 933')}`)).toEqual([])
  })

  it('an article picked by id, and the search narrowing it', async () => {
    expect(await invoices(`direction=outgoing&types=invoice&productId=${P.din}`)).toEqual(['INV-2026-00002'])
    expect(await invoices(`direction=outgoing&types=invoice&productId=${P.din}&productSearch=${q('L БОЛТ')}`)).toEqual([])
    // Without either, the list is as before.
    expect(await invoices('direction=outgoing&types=invoice')).toEqual(['INV-2026-00001', 'INV-2026-00002', 'INV-2026-00003'])
  })
})

describe('the other invoicing grids', () => {
  it('the cash-sales journal', async () => {
    expect(await numbers(`/cash-register/documents?productSearch=${q('L БОЛТ М12')}`, 'rows')).toEqual(['CS-2026-00001'])
    expect(await numbers(`/cash-register/documents?productSearch=${q('няма такъв')}`, 'rows')).toEqual([])
    expect(await numbers('/cash-register/documents', 'rows')).toEqual(['CS-2026-00001', 'CS-2026-00002'])
  })

  it('external orders (ORDO), by the lines of every supplier group', async () => {
    expect(await numbers(`/invoicing/orders?productSearch=${q('L БОЛТ М12')}`, 'orders')).toEqual(['ORDO-2026-00001'])
    expect(await numbers(`/invoicing/orders?productSearch=${q('DIN 933')}`, 'orders')).toEqual(['ORDO-2026-00002'])
    expect(await numbers('/invoicing/orders', 'orders')).toEqual(['ORDO-2026-00001', 'ORDO-2026-00002'])
  })

  it('internal orders (ORDI)', async () => {
    expect(await numbers(`/invoicing/internal-orders?productSearch=${q('L БОЛТ М12')}`, 'internalOrders')).toEqual(['ORDI-2026-00002'])
    expect(await numbers(`/invoicing/internal-orders?productId=${P.din}`, 'internalOrders')).toEqual(['ORDI-2026-00001'])
    expect(await numbers(`/invoicing/internal-orders?productSearch=${q('няма такъв')}`, 'internalOrders')).toEqual([])
  })
})
