import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestProduct, createTestWarehouse, createTestStockMovement } from '../helpers/factories'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { reservationController } from 'api/src/invoicing/controllers/reservation.controller'
import { paymentOrderController } from 'api/src/invoicing/controllers/payment-order.controller'
import { cashOrderController } from 'api/src/invoicing/controllers/cash-order.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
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
    .use(movementController)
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
  /** What a list answers for a query (the first ten, unless it names a page). */
  const answer = async (path: string, query = '') => {
    const paged = /(^|&)page=/.test(query) ? query.replace(/^&/, '') : `page=0&size=10${query}`
    const res = await app.handle(new Request(`http://localhost/org/${org._id}${path}?${paged}`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    expect(res.status).toBe(200)
    return (await res.json()) as any
  }
  /** The numbers a list answers, sorted as `query` asks, or by the list's own default when it names no sort. */
  const numbers = async (path: string, key: string, query = '') => (await answer(path, query))[key].map((row: any) => row.number)
  const list = (path: string, key: string, sortOrder: 'asc' | 'desc') => numbers(path, key, `&sortBy=number&sortOrder=${sortOrder}`)
  return {
    org,
    answer,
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

/**
 * #1296 (owner, 2026-12-15: "yes, drafts first on every list"). Under the number, the list's default or the № column's
 * sort in either order, the client orders, the supplier orders, the payment orders and the stock movements put their
 * drafts first, then the rest, each by the number; a sort on another column leaves them where it puts them. A new
 * order's draft number (`DRF-…`) sorted after every issued one on the order lists, off the page „Запази" returns to.
 * Reservations and cash orders have no draft status: their lists are as they were (the suite above).
 */
describe('the drafts first under the number (#1296)', () => {
  const ISSUED_DATES: Record<number, string> = { 1: '2026-01-10', 2: '2026-02-10', 3: '2026-03-10' }
  const DRAFT_DATES: Record<number, string> = { 1: '2026-01-20', 2: '2026-02-20', 3: '2026-03-20' }
  const byDate = (prefix: string) => [1, 2, 3].flatMap((n) => [numbered(prefix, n), numbered(`DRF-${prefix}`, n)])
  const draftsFirst = (prefix: string, order: 'asc' | 'desc') => order === 'asc'
    ? [1, 2, 3].map((n) => numbered(`DRF-${prefix}`, n)).concat([1, 2, 3].map((n) => numbered(prefix, n)))
    : [3, 2, 1].map((n) => numbered(`DRF-${prefix}`, n)).concat([3, 2, 1].map((n) => numbered(prefix, n)))

  async function clientOrders() {
    const w = await world()
    for (const [prefix, status, dates] of [['ORDI', 'confirmed', ISSUED_DATES], ['DRF-ORDI', 'draft', DRAFT_DATES]] as const) {
      for (const n of OUT_OF_ORDER) {
        await InternalOrder.create({
          orgId: w.org._id, orderNumber: numbered(prefix, n), status, contactId: w.client._id,
          issueDate: new Date(dates[n]!), requestedDeliveryDate: new Date(),
          lines: [{ productId: w.product._id, description: 'x', quantity: 1, unit: 'pcs' }],
          createdBy: new Types.ObjectId(),
        } as any)
      }
    }
    return w
  }

  it('client orders (ORDI): the drafts lead, highest first and lowest first, and with no sort named', async () => {
    const w = await clientOrders()
    expect(await w.list('/invoicing/internal-orders', 'internalOrders', 'desc')).toEqual(draftsFirst('ORDI', 'desc'))
    expect(await w.list('/invoicing/internal-orders', 'internalOrders', 'asc')).toEqual(draftsFirst('ORDI', 'asc'))
    expect(await w.numbers('/invoicing/internal-orders', 'internalOrders')).toEqual(draftsFirst('ORDI', 'desc'))
  })

  it('client orders page by page: before the last draft, on its page, exactly at it and past it; the total on each', async () => {
    const w = await clientOrders()
    const page = async (p: number, size: number) => {
      const res = await w.answer('/invoicing/internal-orders', `&page=${p}&size=${size}&sortBy=number&sortOrder=desc`)
      expect({ p, size, total: res.total }).toEqual({ p, size, total: 6 })
      return res.internalOrders.map((o: any) => o.number)
    }
    const all = draftsFirst('ORDI', 'desc')
    expect([await page(0, 2), await page(1, 2), await page(2, 2)]).toEqual([all.slice(0, 2), all.slice(2, 4), all.slice(4, 6)])
    expect([await page(0, 3), await page(1, 3)]).toEqual([all.slice(0, 3), all.slice(3, 6)])
    expect(await page(1, 4)).toEqual(all.slice(4, 6))
  })

  it('client orders: a status filter, a search, and a sort on another column', async () => {
    const w = await clientOrders()
    const path = '/invoicing/internal-orders'
    expect(await w.numbers(path, 'internalOrders', '&status=confirmed&sortBy=number&sortOrder=desc')).toEqual([3, 2, 1].map((n) => numbered('ORDI', n)))
    expect(await w.numbers(path, 'internalOrders', '&status=confirmed,draft&sortBy=number&sortOrder=desc')).toEqual(draftsFirst('ORDI', 'desc'))
    expect(await w.numbers(path, 'internalOrders', '&status=draft&sortBy=number&sortOrder=asc')).toEqual([1, 2, 3].map((n) => numbered('DRF-ORDI', n)))
    expect(await w.numbers(path, 'internalOrders', '&search=00002&sortBy=number&sortOrder=desc')).toEqual([numbered('DRF-ORDI', 2), numbered('ORDI', 2)])
    expect(await w.numbers(path, 'internalOrders', '&sortBy=issueDate&sortOrder=asc')).toEqual(byDate('ORDI'))
  })

  it('supplier orders (ORDO): the drafts lead under the number, and not under the date', async () => {
    const w = await world()
    for (const [prefix, status, dates] of [['ORDO', 'sent', ISSUED_DATES], ['DRF-ORDO', 'draft', DRAFT_DATES]] as const) {
      for (const n of OUT_OF_ORDER) {
        await Order.create({
          orgId: w.org._id, orderNumber: numbered(prefix, n), status, issueDate: new Date(dates[n]!),
          supplierGroups: [{ supplierId: w.supplier._id, lines: [{ productId: w.product._id, description: 'x', quantity: 1, unit: 'pcs', allocations: [] }] }],
          createdBy: new Types.ObjectId(),
        } as any)
      }
    }
    expect(await w.list('/invoicing/orders', 'orders', 'desc')).toEqual(draftsFirst('ORDO', 'desc'))
    expect(await w.list('/invoicing/orders', 'orders', 'asc')).toEqual(draftsFirst('ORDO', 'asc'))
    expect(await w.numbers('/invoicing/orders', 'orders')).toEqual(draftsFirst('ORDO', 'desc'))
    expect(await w.numbers('/invoicing/orders', 'orders', '&page=1&size=4&sortBy=number&sortOrder=desc')).toEqual(draftsFirst('ORDO', 'desc').slice(4))
    expect(await w.numbers('/invoicing/orders', 'orders', '&status=sent')).toEqual([3, 2, 1].map((n) => numbered('ORDO', n)))
    expect(await w.numbers('/invoicing/orders', 'orders', '&sortBy=issueDate&sortOrder=asc')).toEqual(byDate('ORDO'))
  })

  it('payment orders: one series, the drafts first; the cash orders, which have no status, as they were', async () => {
    const w = await world()
    // № 2 and № 5 are drafts; the others approved or executed.
    const status: Record<number, string> = { 1: 'executed', 2: 'draft', 3: 'approved', 4: 'executed', 5: 'draft', 6: 'approved' }
    for (const n of [4, 1, 6, 2, 5, 3]) {
      await PaymentOrder.create({
        orgId: w.org._id, orderNumber: numbered('PO', n), type: 'payment', status: status[n], date: new Date(`2026-01-1${n}`), contactId: w.supplier._id, amount: n,
        createdBy: new Types.ObjectId(),
      } as any)
      await CashOrder.create({
        orgId: w.org._id, orderNumber: numbered('CO', n), type: 'receipt', date: new Date(`2026-01-1${n}`), party: 'Walk-in', amount: n,
        createdBy: new Types.ObjectId(),
      } as any)
    }
    const po = (...ns: number[]) => ns.map((n) => numbered('PO', n))
    expect(await w.numbers('/invoicing/payment-order', 'paymentOrders')).toEqual(po(5, 2, 6, 4, 3, 1))
    expect(await w.list('/invoicing/payment-order', 'paymentOrders', 'desc')).toEqual(po(5, 2, 6, 4, 3, 1))
    expect(await w.list('/invoicing/payment-order', 'paymentOrders', 'asc')).toEqual(po(2, 5, 1, 3, 4, 6))
    expect(await w.numbers('/invoicing/payment-order', 'paymentOrders', '&page=1&size=4&sortBy=number&sortOrder=asc')).toEqual(po(4, 6))
    expect(await w.numbers('/invoicing/payment-order', 'paymentOrders', '&status=approved&sortBy=number&sortOrder=asc')).toEqual(po(3, 6))
    expect(await w.numbers('/invoicing/payment-order', 'paymentOrders', '&search=00005&sortBy=number&sortOrder=asc')).toEqual(po(5))
    expect(await w.numbers('/invoicing/payment-order', 'paymentOrders', '&sortBy=date&sortOrder=asc')).toEqual(po(1, 2, 3, 4, 5, 6))
    expect(await w.list('/invoicing/cash-order', 'cashOrders', 'desc')).toEqual([6, 5, 4, 3, 2, 1].map((n) => numbered('CO', n)))
  })

  it('stock movements: the drafts first under the number, in pages, and not under the date', async () => {
    const w = await world()
    const statusOf: Record<number, string> = { 1: 'completed', 2: 'draft', 3: 'confirmed', 4: 'draft', 5: 'completed', 6: 'draft' }
    for (const n of [4, 1, 6, 2, 5, 3]) {
      await createTestStockMovement(w.org._id, { movementNumber: numbered('SM', n), status: statusOf[n], date: new Date(`2026-01-1${n}`), toWarehouseId: w.wh._id } as any)
    }
    const sm = (...ns: number[]) => ns.map((n) => numbered('SM', n))
    const path = '/warehouse/movement'
    expect(await w.numbers(path, 'stockMovements')).toEqual(sm(6, 4, 2, 5, 3, 1))
    expect(await w.list(path, 'stockMovements', 'asc')).toEqual(sm(2, 4, 6, 1, 3, 5))
    const page = async (p: number, size: number) => {
      const res = await w.answer(path, `&page=${p}&size=${size}&sortBy=number&sortOrder=desc`)
      expect({ p, size, total: res.total }).toEqual({ p, size, total: 6 })
      return res.stockMovements.map((m: any) => m.number)
    }
    expect([await page(0, 2), await page(1, 2), await page(2, 2)]).toEqual([sm(6, 4), sm(2, 5), sm(3, 1)])
    expect([await page(0, 3), await page(1, 3)]).toEqual([sm(6, 4, 2), sm(5, 3, 1)])
    expect(await w.numbers(path, 'stockMovements', '&status=completed&sortBy=number&sortOrder=desc')).toEqual(sm(5, 1))
    expect(await w.numbers(path, 'stockMovements', '&search=SM-2026-0000&sortBy=number&sortOrder=desc')).toEqual(sm(6, 4, 2, 5, 3, 1))
    expect(await w.numbers(path, 'stockMovements', '&sortBy=date&sortOrder=asc')).toEqual(sm(1, 2, 3, 4, 5, 6))
  })
})
