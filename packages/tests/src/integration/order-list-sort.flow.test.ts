import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestProduct, createTestWarehouse } from '../helpers/factories'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { reservationController } from 'api/src/invoicing/controllers/reservation.controller'
import { paymentOrderController } from 'api/src/invoicing/controllers/payment-order.controller'
import { cashOrderController } from 'api/src/invoicing/controllers/cash-order.controller'
import { CashOrder, InternalOrder, Order, PaymentOrder, Reservation } from 'db/models'
import { mongoose } from 'db/connection'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'

/**
 * FR-22.10 (B-12): sorting by № works on the order and reservation lists.
 *
 * The grids sort by the key of the column they render, and the № column's key is `number` — a
 * field the controllers add to each row AFTER the query. Mongo sorted on a field no document has,
 * so the „№" header changed nothing. The documents are created out of numbering order here, so
 * neither creation order nor natural order can pass for a sort.
 *
 * Owner, 2026-12-08: a list that names no sort opens on the number, the highest first. The payment and cash orders
 * too, whose rows carry `number` since: their grids' № column read it from rows that had only `orderNumber`.
 */

const { Types } = mongoose
let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(internalOrderController).use(orderController).use(reservationController).use(paymentOrderController).use(cashOrderController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

async function world() {
  const org = await createTestOrg()
  const user = await createTestUser(org._id)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId: String(org._id), role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  /** The numbers a list answers, sorted as `query` asks, or by the list's own default when it names no sort. */
  const numbers = async (path: string, key: string, query = '') => {
    const res = await app.handle(new Request(`http://localhost/org/${org._id}${path}?page=0&size=10${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    expect(res.status).toBe(200)
    return ((await res.json()) as any)[key].map((row: any) => row.number)
  }
  const list = (path: string, key: string, sortOrder: 'asc' | 'desc') => numbers(path, key, `&sortBy=number&sortOrder=${sortOrder}`)
  return {
    org,
    numbers,
    list,
    client: await createTestContact(org._id),
    supplier: await createTestContact(org._id, { type: 'supplier' }),
    product: await createTestProduct(org._id),
    wh: await createTestWarehouse(org._id, { isDefault: true }),
  }
}

const OUT_OF_ORDER = [2, 3, 1]
const numbered = (prefix: string, n: number) => `${prefix}-2026-${String(n).padStart(5, '0')}`

describe('№ sorting on the order, reservation, payment and cash order lists (FR-22.10, B-12)', () => {
  it('client orders (ORDI)', async () => {
    const w = await world()
    for (const n of OUT_OF_ORDER) {
      await InternalOrder.create({
        orgId: w.org._id, orderNumber: numbered('ORDI', n), status: 'confirmed', contactId: w.client._id,
        issueDate: new Date(), requestedDeliveryDate: new Date(),
        lines: [{ productId: w.product._id, description: 'x', quantity: 1, unit: 'pcs' }],
        createdBy: new Types.ObjectId(),
      } as any)
    }
    expect(await w.list('/invoicing/internal-orders', 'internalOrders', 'asc')).toEqual([1, 2, 3].map((n) => numbered('ORDI', n)))
    expect(await w.list('/invoicing/internal-orders', 'internalOrders', 'desc')).toEqual([3, 2, 1].map((n) => numbered('ORDI', n)))
    expect(await w.numbers('/invoicing/internal-orders', 'internalOrders')).toEqual([3, 2, 1].map((n) => numbered('ORDI', n)))
  })

  it('supplier orders (ORDO)', async () => {
    const w = await world()
    for (const n of OUT_OF_ORDER) {
      await Order.create({
        orgId: w.org._id, orderNumber: numbered('ORDO', n), status: 'sent', issueDate: new Date(),
        supplierGroups: [{ supplierId: w.supplier._id, lines: [{ productId: w.product._id, description: 'x', quantity: 1, unit: 'pcs', allocations: [] }] }],
        createdBy: new Types.ObjectId(),
      } as any)
    }
    expect(await w.list('/invoicing/orders', 'orders', 'asc')).toEqual([1, 2, 3].map((n) => numbered('ORDO', n)))
    expect(await w.list('/invoicing/orders', 'orders', 'desc')).toEqual([3, 2, 1].map((n) => numbered('ORDO', n)))
    expect(await w.numbers('/invoicing/orders', 'orders')).toEqual([3, 2, 1].map((n) => numbered('ORDO', n)))
  })

  it('reservations (RES)', async () => {
    const w = await world()
    for (const n of OUT_OF_ORDER) {
      await Reservation.create({
        orgId: w.org._id, reservationNumber: numbered('RES', n), status: 'active', contactId: w.client._id,
        source: 'stock', warehouseId: w.wh._id, productId: w.product._id, quantity: 1,
        createdBy: new Types.ObjectId(),
      } as any)
    }
    expect(await w.list('/invoicing/reservations', 'reservations', 'asc')).toEqual([1, 2, 3].map((n) => numbered('RES', n)))
    expect(await w.list('/invoicing/reservations', 'reservations', 'desc')).toEqual([3, 2, 1].map((n) => numbered('RES', n)))
    expect(await w.numbers('/invoicing/reservations', 'reservations')).toEqual([3, 2, 1].map((n) => numbered('RES', n)))
  })

  it('payment orders and cash orders', async () => {
    const w = await world()
    // Dated in yet another order: № 1 first, then № 3, then № 2.
    const dated: Record<number, string> = { 1: '2026-01-10', 3: '2026-02-10', 2: '2026-03-10' }
    for (const n of OUT_OF_ORDER) {
      await PaymentOrder.create({
        orgId: w.org._id, orderNumber: numbered('PO', n), type: 'payment', date: new Date(dated[n]!), contactId: w.supplier._id, amount: n,
        createdBy: new Types.ObjectId(),
      } as any)
      await CashOrder.create({
        orgId: w.org._id, orderNumber: numbered('CO', n), type: 'receipt', date: new Date(dated[n]!), party: 'Walk-in', amount: n,
        createdBy: new Types.ObjectId(),
      } as any)
    }
    for (const [path, key, prefix] of [['/invoicing/payment-order', 'paymentOrders', 'PO'], ['/invoicing/cash-order', 'cashOrders', 'CO']] as const) {
      expect(await w.numbers(path, key)).toEqual([3, 2, 1].map((n) => numbered(prefix, n)))
      expect(await w.list(path, key, 'asc')).toEqual([1, 2, 3].map((n) => numbered(prefix, n)))
      expect(await w.list(path, key, 'desc')).toEqual([3, 2, 1].map((n) => numbered(prefix, n)))
      // A sort the grid names wins.
      expect(await w.numbers(path, key, '&sortBy=date&sortOrder=asc')).toEqual([1, 3, 2].map((n) => numbered(prefix, n)))
    }
  })

  it('a sort the grid names wins over the number', async () => {
    const w = await world()
    // Issued in yet another order: № 1 first, then № 3, then № 2.
    const issued: Record<number, string> = { 1: '2026-01-10', 3: '2026-02-10', 2: '2026-03-10' }
    for (const n of OUT_OF_ORDER) {
      await Order.create({
        orgId: w.org._id, orderNumber: numbered('ORDO', n), status: 'sent', issueDate: new Date(issued[n]!),
        supplierGroups: [{ supplierId: w.supplier._id, lines: [{ productId: w.product._id, description: 'x', quantity: 1, unit: 'pcs', allocations: [] }] }],
        createdBy: new Types.ObjectId(),
      } as any)
    }
    expect(await w.numbers('/invoicing/orders', 'orders', '&sortBy=issueDate&sortOrder=asc')).toEqual([1, 3, 2].map((n) => numbered('ORDO', n)))
  })
})
