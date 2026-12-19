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
import { AuditLog, InternalOrder, Invoice, Order, Reservation, Role, StockMovement, User } from 'db/models'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'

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

  async function api(method: string, path: string, body?: any, as = token) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  /** The session of a person whose role holds exactly `caps` (FR-27: the role decides, read live). */
  async function tokenOfRole(caps: string[]): Promise<string> {
    const role: any = await Role.create({ orgId: org._id, name: `Role ${Math.random().toString(36).slice(2, 8)}`, caps, isBuiltin: false, edited: true, version: 1, legacy: { role: 'member', permissions: [] } } as any)
    const person = await createTestUser(org._id, { role: 'member', roleId: role._id } as any)
    forgetMember(person._id)
    forgetRole(role._id)
    return (signer as any).decorator.jwt.sign(await tokenize((await User.findById(person._id).exec())!))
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
  const groupBody = (supplier: any, quantity = 5) => ({
    supplierId: str(supplier._id),
    lines: [{ productId: str(product._id), description: product.name, quantity, unit: 'pcs', expectedUnitPrice: 1, allocations: [{ warehouseId: str(wh._id), quantity }] }],
  })
  /** A supplier order with one group per supplier, sent. */
  async function sentOrdo(...suppliers: any[]) {
    const { order } = await ok('POST', '/invoicing/orders', { issueDate: TODAY, supplierGroups: suppliers.map((s) => groupBody(s)) })
    return (await ok('POST', `/invoicing/orders/${order._id}/send`)).order
  }
  /** A bill of group `gi` of the order, from `supplier`, received. */
  async function billFor(order: any, gi: number, supplier: any, quantity = 5) {
    const g = order.supplierGroups[gi]
    const l = g.lines[0]
    const a = l.allocations[0]
    const { invoice } = await ok('POST', '/invoices', {
      type: 'invoice', direction: 'incoming', contactId: str(supplier._id), issueDate: TODAY, currency: 'EUR',
      orderId: str(order._id), orderGroupId: str(g._id),
      lines: [{
        productId: str(product._id), description: product.name, quantity, unit: 'pcs', unitPrice: 1, taxRate: 20,
        warehouseId: str(a.warehouseId), orderRef: { orderId: str(order._id), groupId: str(g._id), lineId: str(l._id), allocationId: str(a._id) },
      }],
      subtotal: quantity, total: quantity * 1.2,
    })
    await ok('POST', `/invoices/${idOf(invoice)}/receive`)
    return idOf(invoice)
  }
  /** The order's full PUT, as the form sends it: every group with its ids, `suppliers[gi]` its supplier. */
  const fullOrdoBody = (order: any, suppliers: any[]) => ({
    issueDate: TODAY,
    supplierGroups: order.supplierGroups.map((g: any, gi: number) => ({
      _id: str(g._id), supplierId: str(suppliers[gi]._id),
      lines: g.lines.map((l: any) => ({
        _id: str(l._id), productId: str(l.productId), description: l.description, quantity: l.quantity, unit: l.unit,
        expectedUnitPrice: l.expectedUnitPrice,
        allocations: l.allocations.map((a: any) => ({ _id: str(a._id), warehouseId: str(a.warehouseId), quantity: a.quantity })),
      })),
    })),
  })
  return {
    org, orgId, clientA, clientB, s1, s2, s3, product, wh, api, ok, ordiBody, reservedOrdi, tokenOfRole, sentOrdo, billFor, fullOrdoBody,
  }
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

  it('a document the role may not change refuses the whole change; one re-pointed to a third client keeps its party and asks nothing', async () => {
    const w = await world()
    const id = await w.reservedOrdi(4)
    const { invoice } = await w.ok('POST', `/invoicing/internal-orders/${id}/convert`)
    const invId = idOf(invoice)
    const clerk = await w.tokenOfRole(['orders.view', 'orders.create', 'orders.edit', 'contacts.view', 'contacts.lookup', 'products.lookup', 'sales-docs.view'])
    const ordi: any = await InternalOrder.findById(id).lean()

    // The order made an invoice of client A, which this role may not change: neither route writes anything.
    const refused = await w.api('PUT', `/invoicing/internal-orders/${id}/contact`, { contactId: str(w.clientB._id) }, clerk)
    expect(refused.status, JSON.stringify(refused.json)).toBe(403)
    expect(refused.json).toMatchObject({ code: 'capability_required', capabilities: ['sales-docs.edit'] })
    const full = await w.api('PUT', `/invoicing/internal-orders/${id}`, w.ordiBody(str(w.clientB._id), 4, str(ordi.lines[0]._id)), clerk)
    expect([full.status, full.json?.code]).toEqual([403, 'capability_required'])
    expect(str(((await InternalOrder.findById(id).lean()) as any).contactId)).toBe(str(w.clientA._id))
    expect(str((await raw(invId)).contactId)).toBe(str(w.clientA._id))
    for (const res of await Reservation.find({ internalOrderId: id }).lean()) expect(str((res as any).contactId)).toBe(str(w.clientA._id))

    // The invoice was made out to a third client since: it no longer names the order's client, so it stays, and the
    // role is asked nothing about it.
    const clientC = await createTestContact(w.org._id, { companyName: 'Клиент В', type: 'customer' } as any)
    await Invoice.updateOne({ _id: invId }, { $set: { contactId: clientC._id } }).exec()
    const r = await w.api('PUT', `/invoicing/internal-orders/${id}/contact`, { contactId: str(w.clientB._id) }, clerk)
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.changed.documents).toEqual([])
    expect(str(r.json.internalOrder.contactId)).toBe(str(w.clientB._id))
    expect(str((await raw(invId)).contactId)).toBe(str(clientC._id))
    for (const res of await Reservation.find({ internalOrderId: id }).lean()) expect(str((res as any).contactId)).toBe(str(w.clientB._id))
  }, 60_000)

  it('an id in capitals is the same id: the same client again is no conflict', async () => {
    const w = await world()
    const id = await w.reservedOrdi(2)
    const upper = str(w.clientB._id).toUpperCase()
    expect((await w.api('PUT', `/invoicing/internal-orders/${id.toUpperCase()}/contact`, { contactId: upper })).status).toBe(200)
    const again = await w.api('PUT', `/invoicing/internal-orders/${id}/contact`, { contactId: upper })
    expect(again.status, JSON.stringify(again.json)).toBe(200)
    expect(again.json.changed.documents).toEqual([])
    const ordi: any = await InternalOrder.findById(id).lean()
    const full = await w.api('PUT', `/invoicing/internal-orders/${id}`, w.ordiBody(upper, 2, str(ordi.lines[0]._id)))
    expect(full.status, JSON.stringify(full.json)).toBe(200)
    expect(str(((await InternalOrder.findById(id).lean()) as any).contactId)).toBe(str(w.clientB._id))

    // A supplier order's group and supplier, in capitals too.
    const order = await w.sentOrdo(w.s1)
    const g = str(order.supplierGroups[0]._id).toUpperCase()
    const moved = await w.api('PUT', `/invoicing/orders/${str(order._id).toUpperCase()}/groups/${g}/supplier`, { supplierId: str(w.s3._id).toUpperCase() })
    expect(moved.status, JSON.stringify(moved.json)).toBe(200)
    expect(str(((await Order.findById(order._id).lean()) as any).supplierGroups[0].supplierId)).toBe(str(w.s3._id))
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

  it('a bill follows its group only if it named the group\'s old supplier; an ungrouped one only where no other group names it', async () => {
    const w = await world()
    const s4 = await createTestContact(w.org._id, { companyName: 'Доставчик 4', type: 'supplier' } as any)
    const s5 = await createTestContact(w.org._id, { companyName: 'Доставчик 5', type: 'supplier' } as any)
    // Groups 1 and 2 share supplier 1; group 3 is supplier 2's.
    const order = await w.sentOrdo(w.s1, w.s1, w.s2)
    const [g1, , g3] = order.supplierGroups.map((g: any) => str(g._id))
    const bill1 = await w.billFor(order, 0, w.s1)
    const bill3 = await w.billFor(order, 2, w.s2)
    // Group 3's bill was made out to another supplier since.
    await Invoice.updateOne({ _id: bill3 }, { $set: { contactId: s5._id } }).exec()
    // Two bills of the order that name no group of it.
    const ungrouped = async (supplier: any) => {
      const { invoice } = await w.ok('POST', '/invoices', {
        type: 'invoice', direction: 'incoming', contactId: str(supplier._id), issueDate: TODAY, currency: 'EUR',
        lines: [{ productId: str(w.product._id), description: w.product.name, quantity: 1, unit: 'pcs', unitPrice: 1, taxRate: 20 }],
        subtotal: 1, total: 1.2,
      })
      await Invoice.updateOne({ _id: idOf(invoice) }, { $set: { orderId: order._id } }).exec()
      return idOf(invoice)
    }
    const looseS1 = await ungrouped(w.s1)
    const looseS2 = await ungrouped(w.s2)

    // Group 1 to supplier 3: its bill follows; the loose bill of supplier 1 is group 2's as much, and stays.
    const r1 = await w.api('PUT', `/invoicing/orders/${order._id}/groups/${g1}/supplier`, { supplierId: str(w.s3._id) })
    expect(r1.status, JSON.stringify(r1.json)).toBe(200)
    expect(str((await raw(bill1)).contactId)).toBe(str(w.s3._id))
    expect(str((await raw(looseS1)).contactId)).toBe(str(w.s1._id))

    // Group 3 to supplier 3, now group 1's: refused in a person's words, nothing written.
    const twice = await w.api('PUT', `/invoicing/orders/${order._id}/groups/${g3}/supplier`, { supplierId: str(w.s3._id) })
    expect(twice.status, JSON.stringify(twice.json)).toBe(422)
    expect(twice.json.message).toContain('Доставчик 3')
    expect(str(((await Order.findById(order._id).lean()) as any).supplierGroups[2].supplierId)).toBe(str(w.s2._id))
    expect(str((await raw(looseS2)).contactId)).toBe(str(w.s2._id))

    // Group 3 to supplier 4: its re-pointed bill keeps its supplier; the loose bill of supplier 2 is group 3's alone and follows.
    const r3 = await w.api('PUT', `/invoicing/orders/${order._id}/groups/${g3}/supplier`, { supplierId: str(s4._id) })
    expect(r3.status, JSON.stringify(r3.json)).toBe(200)
    expect(str((await raw(bill3)).contactId)).toBe(str(s5._id))
    expect(str((await raw(looseS2)).contactId)).toBe(str(s4._id))
    expect(str((await raw(looseS1)).contactId)).toBe(str(w.s1._id))
  }, 60_000)

  it('an open order\'s full save carries a group\'s new supplier to its bills, swaps two, and refuses two groups one supplier', async () => {
    const w = await world()
    const order = await w.sentOrdo(w.s1, w.s2)
    const bill1 = await w.billFor(order, 0, w.s1)
    const bill2 = await w.billFor(order, 1, w.s2)
    const stored = async () => w.ok('GET', `/invoicing/orders/${order._id}`).then((x: any) => x.order)

    expect((await w.api('PUT', `/invoicing/orders/${order._id}`, w.fullOrdoBody(await stored(), [w.s3, w.s2]))).status).toBe(200)
    expect(str((await raw(bill1)).contactId)).toBe(str(w.s3._id))
    expect(str((await raw(bill2)).contactId)).toBe(str(w.s2._id))
    for (const m of await movementsOf(bill1)) expect(str(m.contactId)).toBe(str(w.s3._id))

    // A swap in one save: each group's bill takes its group's new supplier.
    const swap = await w.api('PUT', `/invoicing/orders/${order._id}`, w.fullOrdoBody(await stored(), [w.s2, w.s3]))
    expect(swap.status, JSON.stringify(swap.json)).toBe(200)
    expect(str((await raw(bill1)).contactId)).toBe(str(w.s2._id))
    expect(str((await raw(bill2)).contactId)).toBe(str(w.s3._id))

    // Group 1 to group 2's supplier: refused, nothing written.
    const same = await w.api('PUT', `/invoicing/orders/${order._id}`, w.fullOrdoBody(await stored(), [w.s3, w.s3]))
    expect(same.status, JSON.stringify(same.json)).toBe(422)
    expect(same.json.code).toBe('supplier_in_another_group')
    const after: any = await Order.findById(order._id).lean()
    expect(after.supplierGroups.map((g: any) => str(g.supplierId))).toEqual([str(w.s2._id), str(w.s3._id)])
    expect(str((await raw(bill1)).contactId)).toBe(str(w.s2._id))
  }, 60_000)

  it('a client\'s invoice made from the order\'s reservation stays the client\'s when the supplier changes', async () => {
    const w = await world()
    const order = await w.sentOrdo(w.s1)
    const g = order.supplierGroups[0]
    await w.ok('POST', '/invoicing/reservations', {
      source: 'order', productId: str(w.product._id), quantity: 5, contactId: str(w.clientA._id),
      orderId: str(order._id), groupId: str(g._id), lineId: str(g.lines[0]._id), allocationId: str(g.lines[0].allocations[0]._id),
    })
    const bill = await w.billFor(order, 0, w.s1)
    const conv = await w.ok('POST', `/invoicing/orders/${order._id}/convert`, { contactId: str(w.clientA._id) })
    const sale = idOf(conv.invoice)
    expect(str((await raw(sale)).contactId)).toBe(str(w.clientA._id))

    const r = await w.api('PUT', `/invoicing/orders/${order._id}/groups/${str(g._id)}/supplier`, { supplierId: str(w.s3._id) })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(str((await raw(bill)).contactId)).toBe(str(w.s3._id))
    expect(str((await raw(sale)).contactId)).toBe(str(w.clientA._id))
    for (const res of await Reservation.find({ orderId: order._id }).lean()) expect(str((res as any).contactId)).toBe(str(w.clientA._id))
  }, 60_000)

  it('a role that may edit orders but not bills is refused the supplier of a group with a bill, and nothing is written', async () => {
    const w = await world()
    const order = await w.sentOrdo(w.s1)
    const bill = await w.billFor(order, 0, w.s1)
    const clerk = await w.tokenOfRole(['orders.view', 'orders.create', 'orders.edit', 'contacts.view', 'contacts.lookup', 'products.lookup', 'bills.view'])
    const g = str(order.supplierGroups[0]._id)
    const r = await w.api('PUT', `/invoicing/orders/${order._id}/groups/${g}/supplier`, { supplierId: str(w.s3._id) }, clerk)
    expect(r.status, JSON.stringify(r.json)).toBe(403)
    expect(r.json).toMatchObject({ code: 'capability_required', capabilities: ['bills.edit'] })
    expect(str(((await Order.findById(order._id).lean()) as any).supplierGroups[0].supplierId)).toBe(str(w.s1._id))
    expect(str((await raw(bill)).contactId)).toBe(str(w.s1._id))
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
