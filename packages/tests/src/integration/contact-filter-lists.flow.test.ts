import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { setupTestDB, teardownTestDB } from '../setup'
import {
  createTestOrg, createTestUser, createTestProduct, createTestWarehouse, createTestContact, createTestInvoice,
  createTestPaymentOrder, createTestCashOrder,
} from '../helpers/factories'
import { migrateTill } from '../helpers/migrate-till'
import { InternalOrder, Order, Reservation, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { cashRegisterController } from 'api/src/invoicing/controllers/cash-register.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { reservationController } from 'api/src/invoicing/controllers/reservation.controller'
import { paymentOrderController } from 'api/src/invoicing/controllers/payment-order.controller'
import { cashOrderController } from 'api/src/invoicing/controllers/cash-order.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { config } from 'config'

/**
 * Owner, 2026-12-08: every document list is found by its contact (`contactId`, the lists' Contact filter): the sales
 * and purchase documents with their totals strip, the cash-sales journal, the supplier (ORDO) and customer (ORDI)
 * orders, the reservations, the payment and cash orders, the stock movements. Each answers only that contact's rows,
 * every row without it, and nothing (200, never a CastError's 500) for a value that is no id.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const { Types } = mongoose
let app: Elysia
let token: string
let orgId: string
const C: Record<string, string> = {}
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const q = encodeURIComponent

async function get(path: string) {
  const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, { headers: { authorization: `Bearer ${token}` } }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

/** The numbers a list answers, sorted: which documents, not in which order. */
async function numbers(path: string, key: string, rowKey = 'number'): Promise<string[]> {
  const { status, json } = await get(path)
  expect({ path, status }).toEqual({ path, status: 200 })
  return json[key].map((r: any) => r[rowKey]).sort()
}

/** What is no id: a typed word, JavaScript's `undefined` written into a URL, an id one character short. */
const NOT_IDS = ['abc', 'undefined', '6a00000000000000000000a']

/** A list's three answers: one contact's rows, every row without the filter, nothing for what is no id. */
async function expectFilteredBy(
  list: (qs: string) => Promise<string[]>,
  rows: { alpha: string[]; beta: string[]; all: string[] },
) {
  expect(await list(`contactId=${C.alpha}`)).toEqual(rows.alpha)
  expect(await list(`contactId=${C.beta}`)).toEqual(rows.beta)
  expect(await list('')).toEqual(rows.all)
  // An empty value is no filter: the lists send none when nothing is chosen.
  expect(await list('contactId=')).toEqual(rows.all)
  for (const bad of NOT_IDS) expect(await list(`contactId=${bad}`)).toEqual([])
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia()
    .use(invoiceController).use(cashRegisterController).use(orderController).use(internalOrderController)
    .use(reservationController).use(paymentOrderController).use(cashOrderController).use(movementController)

  const org = await createTestOrg()
  orgId = String(org._id)
  const user = await createTestUser(org._id)
  token = await (signer as any).decorator.jwt.sign({ ...(await tokenize((await User.findById(user._id).exec()) as any)), orgId })

  const product = await createTestProduct(org._id, { name: 'Болт М8', sku: 'CFL-1' } as any)
  const wh = await createTestWarehouse(org._id, { name: 'Склад' } as any)
  const alpha = await createTestContact(org._id, { companyName: 'Алфа ООД', type: 'both' } as any)
  const beta = await createTestContact(org._id, { companyName: 'Бета ЕООД', type: 'both' } as any)
  C.alpha = String(alpha._id)
  C.beta = String(beta._id)

  // Documents: sales, a quote, a bill, cash sales (the journal reads them once the till is migrated).
  const doc = (contact: any, invoiceNumber: string, extra: Record<string, any> = {}) =>
    createTestInvoice(org._id, contact._id, { invoiceNumber, type: 'invoice', direction: 'outgoing', status: 'sent', ...extra } as any)
  await doc(alpha, 'INV-2026-00001')
  await doc(beta, 'INV-2026-00002')
  await doc(alpha, 'INV-2026-00003', { status: 'paid', amountPaid: 1180, amountDue: 0, paidAt: new Date() })
  await doc(alpha, 'PRF-2026-00001', { type: 'proforma' })
  await doc(beta, 'BILL-2026-00001', { direction: 'incoming', status: 'received' })
  await doc(alpha, 'CS-2026-00001', { type: 'cash_sale', status: 'paid', amountPaid: 1180, amountDue: 0, paymentMethod: 'cash' })
  await doc(beta, 'CS-2026-00002', { type: 'cash_sale', status: 'paid', amountPaid: 1180, amountDue: 0, paymentMethod: 'cash' })
  await migrateTill(org._id)

  // Supplier orders: one to each supplier, and one with a group for each.
  const group = (supplier: any) => ({
    supplierId: supplier._id,
    lines: [{ productId: product._id, description: 'x', quantity: 5, unit: 'бр.', allocations: [{ warehouseId: wh._id, quantity: 5 }] }],
  })
  const ordo = (orderNumber: string, suppliers: any[]) => Order.create({
    orgId: org._id, orderNumber, status: 'draft', statusHistory: [{ status: 'draft', changedAt: new Date() }],
    issueDate: new Date(), currency: 'EUR', exchangeRate: 1, createdBy: user._id, supplierGroups: suppliers.map(group),
  } as any)
  await ordo('ORDO-2026-00001', [alpha])
  await ordo('ORDO-2026-00002', [beta])
  await ordo('ORDO-2026-00003', [alpha, beta])

  const ordi = (orderNumber: string, contact: any) => InternalOrder.create({
    orgId: org._id, orderNumber, status: 'draft', contactId: contact._id, issueDate: new Date(), requestedDeliveryDate: new Date(),
    currency: 'EUR', exchangeRate: 1, createdBy: user._id, lines: [{ productId: product._id, description: 'x', quantity: 3 }],
  } as any)
  await ordi('ORDI-2026-00001', alpha)
  await ordi('ORDI-2026-00002', beta)

  const res = (reservationNumber: string, contact: any) => Reservation.create({
    orgId: org._id, reservationNumber, status: 'active', contactId: contact._id, source: 'stock', warehouseId: wh._id,
    productId: product._id, quantity: 1, createdBy: user._id,
  } as any)
  await res('RES-2026-00001', alpha)
  await res('RES-2026-00002', beta)

  await createTestPaymentOrder(org._id, alpha._id, new Types.ObjectId(), { orderNumber: 'PO-2026-00001' } as any)
  await createTestPaymentOrder(org._id, beta._id, new Types.ObjectId(), { orderNumber: 'PO-2026-00002', status: 'approved' } as any)

  // A cash order may name its party as text only: no contact finds it.
  await createTestCashOrder(org._id, { orderNumber: 'CO-2026-00001', contactId: alpha._id } as any)
  await createTestCashOrder(org._id, { orderNumber: 'CO-2026-00002', contactId: beta._id, type: 'disbursement' } as any)
  await createTestCashOrder(org._id, { orderNumber: 'CO-2026-00003', party: 'Минувач' } as any)

  const sm = (n: number, contact: any) => StockMovement.create({
    orgId: org._id, movementNumber: `SM-2026-0000${n}`, type: 'receipt', status: 'completed', date: new Date(`2026-01-0${n}`),
    toWarehouseId: wh._id, lines: [{ productId: product._id, quantity: 1, unitCost: 10, totalCost: 10 }], totalAmount: 10,
    createdBy: user._id, ...(contact ? { contactId: contact._id } : {}),
  })
  await sm(1, alpha)
  await sm(2, beta)
  await sm(3, null)
}, 60_000)

afterAll(async () => { await teardownTestDB() })

describe('the documents (GET /invoices)', () => {
  const sales = (qs: string) => numbers(`/invoices?size=50&direction=outgoing&types=invoice&${qs}`, 'invoices')

  it("the sales documents: one contact's", async () => {
    await expectFilteredBy(sales, {
      alpha: ['INV-2026-00001', 'INV-2026-00003'],
      beta: ['INV-2026-00002'],
      all: ['INV-2026-00001', 'INV-2026-00002', 'INV-2026-00003'],
    })
  })

  it('the quotes and the bills, through the same route', async () => {
    expect(await numbers(`/invoices?size=50&type=proforma&contactId=${C.alpha}`, 'invoices')).toEqual(['PRF-2026-00001'])
    expect(await numbers(`/invoices?size=50&type=proforma&contactId=${C.beta}`, 'invoices')).toEqual([])
    expect(await numbers(`/invoices?size=50&direction=incoming&contactId=${C.beta}`, 'invoices')).toEqual(['BILL-2026-00001'])
    expect(await numbers(`/invoices?size=50&direction=incoming&contactId=${C.alpha}`, 'invoices')).toEqual([])
  })

  it("together with the list's search, which finds contacts by name too", async () => {
    expect(await sales(`search=${q('Алфа')}&contactId=${C.alpha}`)).toEqual(['INV-2026-00001', 'INV-2026-00003'])
    expect(await sales(`search=${q('Алфа')}&contactId=${C.beta}`)).toEqual([])
    expect(await sales(`search=${q('INV-2026-00002')}&contactId=${C.beta}`)).toEqual(['INV-2026-00002'])
  })

  it('the totals strip counts what the filtered list shows', async () => {
    const summary = async (qs: string) => {
      const { status, json } = await get(`/invoices/summary?direction=outgoing&type=invoice&${qs}`)
      expect(status).toBe(200)
      const s = json.summary
      return { outstanding: s.outstanding.count, paid: s.paid30d.count }
    }
    expect(await summary('')).toEqual({ outstanding: 2, paid: 1 })
    expect(await summary(`contactId=${C.alpha}`)).toEqual({ outstanding: 1, paid: 1 })
    expect(await summary(`contactId=${C.beta}`)).toEqual({ outstanding: 1, paid: 0 })
    expect(await summary('contactId=abc')).toEqual({ outstanding: 0, paid: 0 })
  })
})

describe('the other document lists', () => {
  it('the cash-sales journal', async () => {
    await expectFilteredBy((qs) => numbers(`/cash-register/documents?${qs}`, 'rows'), {
      alpha: ['CS-2026-00001'], beta: ['CS-2026-00002'], all: ['CS-2026-00001', 'CS-2026-00002'],
    })
  })

  it('supplier orders (ORDO): every order with a group for the supplier', async () => {
    const orders = (qs: string) => numbers(`/invoicing/orders?${qs}`, 'orders')
    await expectFilteredBy(orders, {
      alpha: ['ORDO-2026-00001', 'ORDO-2026-00003'],
      beta: ['ORDO-2026-00002', 'ORDO-2026-00003'],
      all: ['ORDO-2026-00001', 'ORDO-2026-00002', 'ORDO-2026-00003'],
    })
    // The search's own `$or` (the number, or a supplier by name) and the filter both hold.
    expect(await orders(`search=${q('Бета')}&contactId=${C.alpha}`)).toEqual(['ORDO-2026-00003'])
    expect(await orders(`search=${q('ORDO-2026-00001')}&contactId=${C.beta}`)).toEqual([])
  })

  it('customer orders (ORDI)', async () => {
    const orders = (qs: string) => numbers(`/invoicing/internal-orders?${qs}`, 'internalOrders')
    await expectFilteredBy(orders, {
      alpha: ['ORDI-2026-00001'], beta: ['ORDI-2026-00002'], all: ['ORDI-2026-00001', 'ORDI-2026-00002'],
    })
    expect(await orders(`search=${q('Бета')}&contactId=${C.alpha}`)).toEqual([])
  })

  it('reservations', async () => {
    const reservations = (qs: string) => numbers(`/invoicing/reservations?${qs}`, 'reservations')
    await expectFilteredBy(reservations, {
      alpha: ['RES-2026-00001'], beta: ['RES-2026-00002'], all: ['RES-2026-00001', 'RES-2026-00002'],
    })
  })

  it('payment orders', async () => {
    await expectFilteredBy((qs) => numbers(`/invoicing/payment-order?${qs}`, 'paymentOrders', 'orderNumber'), {
      alpha: ['PO-2026-00001'], beta: ['PO-2026-00002'], all: ['PO-2026-00001', 'PO-2026-00002'],
    })
  })

  it('cash orders: one made out to a party typed as text is found by no contact', async () => {
    await expectFilteredBy((qs) => numbers(`/invoicing/cash-order?${qs}`, 'cashOrders', 'orderNumber'), {
      alpha: ['CO-2026-00001'], beta: ['CO-2026-00002'], all: ['CO-2026-00001', 'CO-2026-00002', 'CO-2026-00003'],
    })
  })

  it("payment orders: the list's Status filter, which the route ignored until 2026-12-08", async () => {
    const list = (qs: string) => numbers(`/invoicing/payment-order?${qs}`, 'paymentOrders', 'orderNumber')
    expect(await list('status=draft')).toEqual(['PO-2026-00001'])
    expect(await list('status=approved')).toEqual(['PO-2026-00002'])
    expect(await list(`status=approved&contactId=${C.alpha}`)).toEqual([])
    expect(await list('status=')).toEqual(['PO-2026-00001', 'PO-2026-00002'])
    expect(await list('status=paid')).toEqual([])
  })

  it("cash orders: the list's Type filter, which the route ignored until 2026-12-08", async () => {
    const list = (qs: string) => numbers(`/invoicing/cash-order?${qs}`, 'cashOrders', 'orderNumber')
    expect(await list('type=receipt')).toEqual(['CO-2026-00001', 'CO-2026-00003'])
    expect(await list('type=disbursement')).toEqual(['CO-2026-00002'])
    expect(await list(`type=disbursement&contactId=${C.alpha}`)).toEqual([])
    expect(await list('type=')).toEqual(['CO-2026-00001', 'CO-2026-00002', 'CO-2026-00003'])
  })

  it('stock movements: an empty value too finds nothing there (the contact form counts by it)', async () => {
    const movements = (qs: string) => numbers(`/warehouse/movement?size=50&${qs}`, 'stockMovements')
    expect(await movements(`contactId=${C.alpha}`)).toEqual(['SM-2026-00001'])
    expect(await movements(`contactId=${C.beta}`)).toEqual(['SM-2026-00002'])
    expect(await movements('')).toEqual(['SM-2026-00001', 'SM-2026-00002', 'SM-2026-00003'])
    expect(await movements('contactId=')).toEqual([])
    for (const bad of NOT_IDS) expect(await movements(`contactId=${bad}`)).toEqual([])
  })
})
