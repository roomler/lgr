import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  createTestOrg,
  createTestUser,
  createTestContact,
  createTestProduct,
  createTestWarehouse,
  createTestStockLevel,
} from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { reservationController } from 'api/src/invoicing/controllers/reservation.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { AuditLog, InternalOrder, Invoice, Order, Reservation, StockMovement } from 'db/models'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'

/**
 * #1391 (owner, 2026-12-19): the party of an order changes in EVERY status, and what the order made follows it, never
 * upward, and only the party moves.
 *
 * - A customer order (ORDI): `PUT /invoicing/internal-orders/:id/contact { contactId }`. Its reservations take the new
 *   client (an ORDI's reservation names the ORDI's client), its invoices follow with their dispatches.
 * - A supplier order (ORDO): `PUT /invoicing/orders/:id/groups/:groupId/supplier { supplierId }`. That group's bills
 *   follow with their receipts; the other groups and their bills stay.
 * - A closed order still refuses the full PUT: a line does not change.
 *
 * Through the real endpoints. NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock in the Known Issues table).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia()
    .onError(spaErrorHandler({}) as any)
    .use(invoiceController)
    .use(internalOrderController)
    .use(orderController)
    .use(reservationController)
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const TODAY = new Date().toISOString().split('T')[0]
const IN_TWO_WEEKS = new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0]
const idOf = (doc: any) => String(doc?.id || doc?._id)
const str = (v: unknown) => String(v ?? '')

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const address = (street: string) => [{ type: 'billing', isDefault: true, street, city: 'София', postalCode: '1000', country: 'BG' }]
  const clientA = await createTestContact(org._id, { companyName: 'Клиент А', type: 'customer', addresses: address('ул. Първа 1') } as any)
  const clientB = await createTestContact(org._id, { companyName: 'Клиент Б', type: 'customer', addresses: address('ул. Втора 2') } as any)
  const s1 = await createTestContact(org._id, { companyName: 'Доставчик 1', type: 'supplier' } as any)
  const s2 = await createTestContact(org._id, { companyName: 'Доставчик 2', type: 'supplier' } as any)
  const s3 = await createTestContact(org._id, { companyName: 'Доставчик 3', type: 'supplier' } as any)
  const product = await createTestProduct(org._id, { name: 'Болт М8', sellingPrice: 10 } as any)
  const wh = await createTestWarehouse(org._id, { isDefault: true })
  await createTestStockLevel(org._id, product._id, wh._id, { quantity: 100, availableQuantity: 100, avgCost: 1 } as any)

  async function api(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  async function ok(method: string, path: string, body?: any) {
    const res = await api(method, path, body)
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.json)}`).toBe(200)
    return res.json
  }
  const ordiBody = (contactId: string, quantity: number, lineId?: string) => ({
    contactId, issueDate: TODAY, requestedDeliveryDate: IN_TWO_WEEKS, warehouseId: String(wh._id),
    lines: [{ ...(lineId ? { _id: lineId } : {}), productId: String(product._id), description: product.name, quantity, unit: 'pcs' }],
  })
  /** A customer order of client A, confirmed and reserved from the shelf. */
  async function reservedOrdi(quantity = 4) {
    const { internalOrder } = await ok('POST', '/invoicing/internal-orders', ordiBody(String(clientA._id), quantity))
    const id = String(internalOrder._id)
    await ok('POST', `/invoicing/internal-orders/${id}/confirm`)
    await ok('POST', `/invoicing/internal-orders/${id}/reserve-available`, {})
    return id
  }
  return { org, orgId, clientA, clientB, s1, s2, s3, product, wh, api, ok, ordiBody, reservedOrdi }
}

const movementsOf = (id: string) => StockMovement.find({ invoiceId: id }).lean().exec() as Promise<any[]>
const raw = (id: string) => Invoice.findById(id).lean().exec() as Promise<any>
const linesOf = (doc: any) => doc.lines.map((l: any) => [l.quantity, l.unitPrice, l.lineTotal, str(l.productId)])

/** An audit entry is written after the response: wait for it. */
async function auditRow(filter: Record<string, unknown>): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const row = await AuditLog.findOne(filter).lean().exec()
    if (row) return row
    await Bun.sleep(20)
  }
  return null
}

describe('a customer order\'s client changes in every status, and what it made follows (#1391)', () => {
  it('a completed order with an issued invoice moves to another client: its invoice, dispatch and reservations follow, lines untouched', async () => {
    const w = await world()
    const id = await w.reservedOrdi(4)
    const { invoice } = await w.ok('POST', `/invoicing/internal-orders/${id}/convert`)
    const invId = idOf(invoice)
    await w.ok('POST', `/invoices/${invId}/send`, {})
    const dispatched = await movementsOf(invId)
    expect(dispatched.length).toBeGreaterThan(0)
    for (const m of dispatched) expect(str(m.contactId)).toBe(str(w.clientA._id))
    const delivered = (await w.api('GET', `/invoicing/internal-orders/${id}`)).json.internalOrder
    expect(delivered.status).toBe('delivered')
    await w.ok('POST', `/invoicing/internal-orders/${id}/complete`)
    const before = await raw(invId)
    const ordiBefore: any = await InternalOrder.findById(id).lean()
    expect(ordiBefore.status).toBe('completed')

    // A closed order still refuses a line edit.
    const lineEdit = await w.api('PUT', `/invoicing/internal-orders/${id}`, w.ordiBody(str(w.clientA._id), 9, str(ordiBefore.lines[0]._id)))
    expect(lineEdit.status).toBe(400)

    const r = await w.api('PUT', `/invoicing/internal-orders/${id}/contact`, { contactId: str(w.clientB._id) })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(str(r.json.internalOrder.contactId)).toBe(str(w.clientB._id))
    expect(r.json.changed.kept).toEqual([])
    expect(r.json.changed.documents.map((d: any) => d.id)).toContain(invId)

    // The order: only its client moved.
    const ordiAfter: any = await InternalOrder.findById(id).lean()
    expect(ordiAfter.status).toBe('completed')
    expect(ordiAfter.lines.map((l: any) => [l.quantity, l.deliveredQuantity])).toEqual(ordiBefore.lines.map((l: any) => [l.quantity, l.deliveredQuantity]))

    // Its invoice: the party and its address, nothing else.
    const after = await raw(invId)
    expect(str(after.contactId)).toBe(str(w.clientB._id))
    expect(after.billingAddress.street).toBe('ул. Втора 2')
    expect(after.total).toBe(before.total)
    expect(after.status).toBe(before.status)
    expect(linesOf(after)).toEqual(linesOf(before))
    for (const m of await movementsOf(invId)) expect(str(m.contactId)).toBe(str(w.clientB._id))

    // Its reservations name the order's client, so the rule that they match still holds.
    const reservations: any[] = await Reservation.find({ internalOrderId: id }).lean()
    expect(reservations.length).toBeGreaterThan(0)
    for (const res of reservations) expect(str(res.contactId)).toBe(str(w.clientB._id))

    // Each write is on the record, correlated by the order.
    const orderAudit = await auditRow({ orgId: w.org._id, entityType: 'internal_order', action: 'update', 'changes.field': 'contactId' })
    expect(orderAudit?.changes?.[0]).toMatchObject({ oldValue: str(w.clientA._id), newValue: str(w.clientB._id) })
    const invAudit = await auditRow({ orgId: w.org._id, entityType: 'invoice', entityId: after._id, action: 'update', 'changes.field': 'contactId', 'changes.newValue': str(w.clientB._id) })
    expect(str(invAudit?.correlationId)).toBe(id)

    // A second change to the same client writes nothing again.
    const again = await w.api('PUT', `/invoicing/internal-orders/${id}/contact`, { contactId: str(w.clientB._id) })
    expect(again.status).toBe(200)
    expect(again.json.changed.documents).toEqual([])
    expect(again.json.changed.reservations).toBe(0)
  }, 60_000)

  it('an open order\'s full save with a new client carries it to its reservations and its draft invoice', async () => {
    const w = await world()
    const id = await w.reservedOrdi(4)
    const { invoice } = await w.ok('POST', `/invoicing/internal-orders/${id}/convert`)
    const ordi: any = await InternalOrder.findById(id).lean()
    expect(ordi.status).toBe('confirmed')
    await w.ok('PUT', `/invoicing/internal-orders/${id}`, w.ordiBody(str(w.clientB._id), 4, str(ordi.lines[0]._id)))
    expect(str((await raw(idOf(invoice))).contactId)).toBe(str(w.clientB._id))
    for (const res of await Reservation.find({ internalOrderId: id }).lean()) expect(str((res as any).contactId)).toBe(str(w.clientB._id))
  }, 60_000)

  it('refuses a contact that is no client, and an order of another org', async () => {
    const w = await world()
    const id = await w.reservedOrdi(2)
    const supplier = await w.api('PUT', `/invoicing/internal-orders/${id}/contact`, { contactId: str(w.s1._id) })
    expect(supplier.status).toBe(422)
    expect(str((await InternalOrder.findById(id).lean() as any).contactId)).toBe(str(w.clientA._id))
    const other = await world()
    const foreign = await w.api('PUT', `/invoicing/internal-orders/${await other.reservedOrdi(2)}/contact`, { contactId: str(w.clientB._id) })
    expect(foreign.status).toBe(404)
  }, 60_000)
})

describe('a supplier order\'s group changes supplier in every status, and that group\'s bills follow (#1391)', () => {
  it('a completed order: group 1\'s received bill and its receipt follow, group 2 and its bill stay', async () => {
    const w = await world()
    const group = (supplier: any) => ({
      supplierId: str(supplier._id),
      lines: [{ productId: str(w.product._id), description: w.product.name, quantity: 5, unit: 'pcs', expectedUnitPrice: 1, allocations: [{ warehouseId: str(w.wh._id), quantity: 5 }] }],
    })
    const { order: made } = await w.ok('POST', '/invoicing/orders', { issueDate: TODAY, supplierGroups: [group(w.s1), group(w.s2)] })
    const { order } = await w.ok('POST', `/invoicing/orders/${made._id}/send`)
    const billFor = async (gi: number, supplier: any) => {
      const g = order.supplierGroups[gi]
      const l = g.lines[0]
      const a = l.allocations[0]
      const { invoice } = await w.ok('POST', '/invoices', {
        type: 'invoice', direction: 'incoming', contactId: str(supplier._id), issueDate: TODAY, currency: 'EUR',
        orderId: str(order._id), orderGroupId: str(g._id),
        lines: [{
          productId: str(w.product._id), description: w.product.name, quantity: 5, unit: 'pcs', unitPrice: 1, taxRate: 20,
          warehouseId: str(a.warehouseId), orderRef: { orderId: str(order._id), groupId: str(g._id), lineId: str(l._id), allocationId: str(a._id) },
        }],
        subtotal: 5, total: 6,
      })
      await w.ok('POST', `/invoices/${idOf(invoice)}/receive`)
      return idOf(invoice)
    }
    const bill1 = await billFor(0, w.s1)
    const bill2 = await billFor(1, w.s2)
    for (const m of await movementsOf(bill1)) expect(str(m.contactId)).toBe(str(w.s1._id))
    await w.ok('POST', `/invoicing/orders/${order._id}/complete`)
    const stored: any = await Order.findById(order._id).lean()
    expect(stored.status).toBe('completed')
    const before1 = await raw(bill1)

    // A closed order still refuses a line edit.
    const lineEdit = await w.api('PUT', `/invoicing/orders/${order._id}`, { issueDate: TODAY, supplierGroups: [group(w.s1), group(w.s2)] })
    expect(lineEdit.status).toBe(400)

    const g1 = str(order.supplierGroups[0]._id)
    const r = await w.api('PUT', `/invoicing/orders/${order._id}/groups/${g1}/supplier`, { supplierId: str(w.s3._id) })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.changed.kept).toEqual([])

    const after: any = await Order.findById(order._id).lean()
    expect(str(after.supplierGroups[0].supplierId)).toBe(str(w.s3._id))
    expect(str(after.supplierGroups[1].supplierId)).toBe(str(w.s2._id))
    expect(after.supplierGroups.map((g: any) => g.lines.map((l: any) => [l.quantity, l.receivedQuantity])))
      .toEqual(stored.supplierGroups.map((g: any) => g.lines.map((l: any) => [l.quantity, l.receivedQuantity])))

    const b1 = await raw(bill1)
    expect(str(b1.contactId)).toBe(str(w.s3._id))
    expect(b1.total).toBe(before1.total)
    expect(linesOf(b1)).toEqual(linesOf(before1))
    const received1 = await movementsOf(bill1)
    expect(received1.length).toBeGreaterThan(0)
    for (const m of received1) expect(str(m.contactId)).toBe(str(w.s3._id))

    expect(str((await raw(bill2)).contactId)).toBe(str(w.s2._id))
    for (const m of await movementsOf(bill2)) expect(str(m.contactId)).toBe(str(w.s2._id))

    const audit = await auditRow({ orgId: w.org._id, entityType: 'invoice', entityId: b1._id, action: 'update', 'changes.field': 'contactId', 'changes.newValue': str(w.s3._id) })
    expect(str(audit?.correlationId)).toBe(str(order._id))
  }, 60_000)

  it('refuses a contact that is no supplier and a group the order does not have', async () => {
    const w = await world()
    const { order } = await w.ok('POST', '/invoicing/orders', {
      issueDate: TODAY,
      supplierGroups: [{ supplierId: str(w.s1._id), lines: [{ productId: str(w.product._id), description: 'x', quantity: 1, unit: 'pcs', allocations: [] }] }],
    })
    const g = str(order.supplierGroups[0]._id)
    expect((await w.api('PUT', `/invoicing/orders/${order._id}/groups/${g}/supplier`, { supplierId: str(w.clientA._id) })).status).toBe(422)
    expect((await w.api('PUT', `/invoicing/orders/${order._id}/groups/${str(w.s2._id)}/supplier`, { supplierId: str(w.s2._id) })).status).toBe(404)
  }, 60_000)
})
