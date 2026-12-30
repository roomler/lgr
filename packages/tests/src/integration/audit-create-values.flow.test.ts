import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { contactController } from 'api/src/invoicing/controllers/contact.controller'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { productController } from 'api/src/warehouse/controllers/product.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { AuditLog, Contact } from 'db/models'
import { mongoose } from 'db/connection'
import { auditHealth, createAuditEntry, queryAuditLogs, queryByCorrelationId } from 'services/biz/audit-log.service'
import { ENTRY_VALUES_CAP, LIST_CAP } from 'services/biz/audit-create-values'
import { ALL, PRICE_LEVEL_CAPS, type Grant } from 'config/access'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'

/**
 * An audit entry for a `create` shows the values the record was created with (owner, 2026-12-09): a call site that
 * says nothing of what it made gets the record's own values, `{ field, oldValue: null, newValue }`, looked up when the
 * entry is written (`services/biz/audit-create-values.ts`). A reader is given only the figures their role sees
 * (`services/biz/audit-visible.ts`, FR-27.11.C.5), down to a key inside a line.
 *
 * Driven over HTTP through the real controllers. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see
 * Known Issues).
 */

let app: Elysia
let orgId: string
let userId: string
let token: string
let warehouseId: string
let customerId: string
let supplierId: string
let productId: string
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

/** Every price level, and no cost figure: what a Seller who sees each level is given. */
const NO_COSTS: Grant = { caps: new Set(PRICE_LEVEL_CAPS) }

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any)
    .use(contactController).use(productController).use(invoiceController).use(movementController)
  const org = await createTestOrg({ slug: 'audit-create-values' } as any)
  orgId = String(org._id)
  const user = await createTestUser(org._id)
  userId = String(user._id)
  token = await (signer as any).decorator.jwt.sign({
    id: userId, orgId, role: 'admin', email: 'admin@create-values.test', username: 'admin',
    firstName: 'A', lastName: 'A', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  warehouseId = String((await createTestWarehouse(org._id, { name: 'Main', isDefault: true } as any))._id)
  customerId = String((await createTestContact(org._id, { companyName: 'Customer Ltd', type: 'customer' } as any))._id)
  supplierId = String((await createTestContact(org._id, { companyName: 'Supplier Ltd', type: 'supplier' } as any))._id)
  productId = String((await createTestProduct(org._id, { sku: 'ACV-1', name: 'Bolt M8', unit: 'pcs', purchasePrice: 9, sellingPrice: 20 } as any))._id)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)

async function call(method: string, path: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

const idOf = (id: string) => new mongoose.Types.ObjectId(id)
const idIn = (doc: any) => String(doc?._id ?? doc?.id)

/** The entry of an action about a record, once its fire-and-forget write has landed. */
async function entryOf(entityType: string, entityId: string, action = 'create'): Promise<any> {
  const end = Date.now() + 5000
  for (;;) {
    const row: any = await AuditLog.findOne({ orgId, action, entityType, entityId: { $in: [entityId, idOf(entityId)] } }).lean().exec()
    if (row) return row
    if (Date.now() > end) throw new Error(`no ${action} entry for ${entityType} ${entityId}`)
    await Bun.sleep(20)
  }
}

/** An entry's values by field. */
const valuesOf = (entry: any): Record<string, any> => Object.fromEntries((entry.changes ?? []).map((c: any) => [c.field, c.newValue]))

/** Fields a reader learns nothing from, which a create's values never hold. */
const bookkeeping = (values: Record<string, unknown>) =>
  Object.keys(values).filter(f => /[a-z0-9]Lower$/.test(f) || ['_id', 'id', 'orgId', 'createdAt', 'updatedAt', '__v', 'numberHead', 'numberSeq', 'createdBy', 'clientKey', 'requestHash', 'leaseUntil', 'completedAt'].includes(f))

/** The trail's entry about a record, as a reader with this grant is given it. */
async function asRead(entityType: string, entityId: string, viewer: Grant) {
  const page = await queryAuditLogs(orgId, { entityType, entityIds: [entityId], actions: ['create'], viewer })
  expect(page.auditLogs.length).toBe(1)
  return page.auditLogs[0]!
}

describe('a create entry holds the values the record was created with', () => {
  it('a contact', async () => {
    const res = await call('POST', '/invoicing/contact', {
      type: 'customer', companyName: 'Values Ltd', email: 'values@example.test', phone: '+359 2 000 0000', taxNumber: '123456789',
    })
    expect(res.status).toBe(200)
    const entry = await entryOf('contact', idIn(res.json.contact))
    const values = valuesOf(entry)
    expect(values).toMatchObject({ type: 'customer', companyName: 'Values Ltd', email: 'values@example.test', taxNumber: '123456789' })
    // Created, so nothing was there before.
    expect(entry.changes.every((c: any) => c.oldValue === null)).toBe(true)
    // No bookkeeping: the search mirrors, the id, the org, the timestamps.
    expect(bookkeeping(values)).toEqual([])
  })

  it('a product: its prices and its code, and none of its search mirrors', async () => {
    const res = await call('POST', '/warehouse/product', {
      sku: 'ACV-2', name: 'Nut M8', category: 'Fasteners', type: 'goods', unit: 'pcs', purchasePrice: 3.5, sellingPrice: 7.9, barcode: '3800000000017',
    })
    expect(res.status).toBe(200)
    const values = valuesOf(await entryOf('product', idIn(res.json.product)))
    expect(values).toMatchObject({ sku: 'ACV-2', name: 'Nut M8', unit: 'pcs', purchasePrice: 3.5, sellingPrice: 7.9, barcode: '3800000000017' })
    expect(bookkeeping(values)).toEqual([])
  })

  it('an invoice: its number, its customer and its lines', async () => {
    const res = await call('POST', '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: customerId, issueDate: '2026-12-09', currency: 'EUR',
      lines: [{ productId, description: 'Bolt M8', quantity: 4, unit: 'pcs', unitPrice: 20, taxRate: 20, warehouseId }],
      subtotal: 80, taxTotal: 16, total: 96,
    })
    expect(res.status).toBe(200)
    const invoice = res.json.invoice
    const values = valuesOf(await entryOf('invoice', idIn(invoice)))
    expect(values).toMatchObject({ invoiceNumber: invoice.invoiceNumber, direction: 'outgoing', contactId: customerId, currency: 'EUR', total: 96 })
    expect(values.lines).toHaveLength(1)
    expect(values.lines[0]).toMatchObject({ productId, description: 'Bolt M8', quantity: 4, unitPrice: 20 })
    // A line says nothing of its own id.
    expect('_id' in values.lines[0]).toBe(false)
    expect(bookkeeping(values)).toEqual([])
  })

  it('a stock movement: its type, its warehouse and its lines', async () => {
    const res = await call('POST', '/warehouse/movement', {
      type: 'receipt', date: '2026-12-09', toWarehouseId: warehouseId, contactId: supplierId,
      lines: [{ productId, quantity: 3, unitCost: 9, totalCost: 27 }], totalAmount: 27,
    })
    expect(res.status).toBe(200)
    const movement = res.json.stockMovement
    const values = valuesOf(await entryOf('stock_movement', idIn(movement)))
    expect(values).toMatchObject({ movementNumber: movement.movementNumber, type: 'receipt', toWarehouseId: warehouseId, totalAmount: 27 })
    expect(values.lines[0]).toMatchObject({ productId, quantity: 3, unitCost: 9, totalCost: 27 })
    expect(bookkeeping(values)).toEqual([])
  })

  it('a call site that passes its own changes keeps them', async () => {
    const contact = await createTestContact(idOf(orgId), { companyName: 'Own Changes Ltd' } as any)
    const own = [{ field: 'source', oldValue: null, newValue: 'import' }]
    createAuditEntry({ orgId, userId, action: 'create', module: 'invoicing', entityType: 'contact', entityId: String(contact._id), changes: own })
    const entry = await entryOf('contact', String(contact._id))
    expect(entry.changes.map(({ field, oldValue, newValue }: any) => ({ field, oldValue, newValue }))).toEqual(own)
  })

  it('a record whose lookup fails: the entry is written without values, and no write failed', async () => {
    const contact = await createTestContact(idOf(orgId), { companyName: 'Unreadable Ltd' } as any)
    const failuresBefore = auditHealth().writeFailures
    const findOne = Contact.findOne
    ;(Contact as any).findOne = () => ({ lean: () => ({ exec: () => Promise.reject(new Error('the database is gone')) }) })
    try {
      createAuditEntry({ orgId, userId, action: 'create', module: 'invoicing', entityType: 'contact', entityId: String(contact._id), entityName: 'Unreadable Ltd' })
      const entry = await entryOf('contact', String(contact._id))
      expect(entry.entityName).toBe('Unreadable Ltd')
      expect(entry.changes ?? []).toEqual([])
    } finally {
      ;(Contact as any).findOne = findOne
    }
    expect(auditHealth().writeFailures).toBe(failuresBefore)
  })
})

describe('an entry stays small', () => {
  const line = (i: number, description: string) => ({
    productId, description, quantity: i + 1, unit: 'pcs', unitPrice: 2, taxRate: 20, taxAmount: 0.4 * (i + 1), lineTotal: 2.4 * (i + 1),
  })

  it(`a list keeps its first ${LIST_CAP} items and says how many it had`, async () => {
    const invoice: any = await createTestInvoice(idOf(orgId), idOf(customerId), { invoiceNumber: 'ACV-LIST-1', lines: Array.from({ length: 120 }, (_, i) => line(i, `Line ${i + 1}`)) } as any)
    createAuditEntry({ orgId, userId, action: 'create', module: 'invoicing', entityType: 'invoice', entityId: String(invoice._id) })
    const lines = valuesOf(await entryOf('invoice', String(invoice._id))).lines
    expect(lines).toHaveLength(LIST_CAP + 1)
    expect(lines[0].description).toBe('Line 1')
    expect(lines[LIST_CAP]).toEqual({ truncated: true, total: 120 })
  })

  it(`one entry's values weigh at most ${ENTRY_VALUES_CAP} bytes: the heaviest gives way, a list by half`, async () => {
    const long = 'Ж'.repeat(5000)
    const invoice: any = await createTestInvoice(idOf(orgId), idOf(customerId), { invoiceNumber: 'ACV-BIG-1', notes: 'Kept whole', lines: Array.from({ length: 120 }, (_, i) => line(i, long)) } as any)
    createAuditEntry({ orgId, userId, action: 'create', module: 'invoicing', entityType: 'invoice', entityId: String(invoice._id) })
    const entry = await entryOf('invoice', String(invoice._id))
    const weight = Buffer.byteLength(JSON.stringify(entry.changes.map((c: any) => c.newValue)), 'utf8')
    expect(weight).toBeLessThanOrEqual(ENTRY_VALUES_CAP)
    const values = valuesOf(entry)
    expect(values.notes).toBe('Kept whole')
    // Each description cut to its first thousand characters, and the list cut by half until the entry fits.
    expect(values.lines[0].description.length).toBeLessThanOrEqual(1001)
    expect(values.lines.length).toBeLessThan(LIST_CAP)
    expect(values.lines.at(-1)).toEqual({ truncated: true, total: 120 })
  })
})

describe('FR-27.11.C.5: a create\'s values give no cost figure to a role without the costs', () => {
  it('a movement: neither its lines nor its total; the Administrator reads both', async () => {
    const res = await call('POST', '/warehouse/movement', {
      type: 'receipt', date: '2026-12-09', toWarehouseId: warehouseId, contactId: supplierId,
      lines: [{ productId, quantity: 2, unitCost: 41.5, totalCost: 83 }], totalAmount: 83,
    })
    expect(res.status).toBe(200)
    const id = idIn(res.json.stockMovement)
    await entryOf('stock_movement', id)
    const mine = await asRead('stock_movement', id, NO_COSTS)
    expect(mine.changes.map((c: any) => c.field)).toContain('type')
    expect(mine.changes.map((c: any) => c.field)).not.toContain('lines')
    expect(mine.changes.map((c: any) => c.field)).not.toContain('totalAmount')
    expect(JSON.stringify(mine.changes)).not.toMatch(/(?<!\d\d:\d\d:|\d)41\.5|\b83\b|unitCost|totalCost/)
    const theirs = await asRead('stock_movement', id, ALL)
    expect(valuesOf(theirs)).toMatchObject({ totalAmount: 83, lines: [{ unitCost: 41.5, totalCost: 83 }] })
  })

  it('a bill: its lines without the cost level in their price trails; the Administrator reads the whole trail', async () => {
    const res = await call('POST', '/invoices', {
      type: 'invoice', direction: 'incoming', contactId: supplierId, issueDate: '2026-12-09', currency: 'EUR', reference: 'SUP-1',
      lines: [{
        productId, description: 'Bolt M8', quantity: 2, unit: 'pcs', unitPrice: 15, taxRate: 20, warehouseId,
        priceExplanation: [{ type: 'tier', name: 'Доставна цена', label: 'Доставна цена', price: 8.75 }, { type: 'override', label: 'Manual', price: 15 }],
      }],
      subtotal: 30, taxTotal: 6, total: 36,
    })
    expect(res.status).toBe(200)
    const id = idIn(res.json.invoice)
    await entryOf('invoice', id)
    const mine = await asRead('invoice', id, NO_COSTS)
    const line = valuesOf(mine).lines[0]
    expect(line).toMatchObject({ quantity: 2, unitPrice: 15 })
    expect(line.priceExplanation.map((s: any) => s.type)).toEqual(['override'])
    // The figure, not the seconds of the moment the bill was made (`…:58.752Z`, #1787).
    expect(JSON.stringify(mine.changes)).not.toMatch(/(?<!\d\d:\d\d:|\d)8\.75|Доставна/)
    const theirs = await asRead('invoice', id, ALL)
    expect(valuesOf(theirs).lines[0].priceExplanation.map((s: any) => s.price)).toEqual([8.75, 15])
  })

  it('a key of a cost figure goes at any depth, and through the correlated entries too', async () => {
    const correlationId = new mongoose.Types.ObjectId().toHexString()
    await AuditLog.create({
      orgId: idOf(orgId), userId: idOf(userId), action: 'create', module: 'invoicing', entityType: 'order', entityId: new mongoose.Types.ObjectId(),
      correlationId: idOf(correlationId), timestamp: new Date(),
      changes: [{ field: 'supplierGroups', oldValue: null, newValue: [{ supplierName: 'Supplier Ltd', lines: [{ productId, quantity: 5, expectedUnitPrice: 6.25 }] }] }],
    } as any)
    const [entry] = await queryByCorrelationId(orgId, correlationId, NO_COSTS)
    expect(entry!.changes[0]!.newValue).toEqual([{ supplierName: 'Supplier Ltd', lines: [{ productId, quantity: 5 }] }])
    const [whole] = await queryByCorrelationId(orgId, correlationId, ALL)
    expect((whole!.changes[0]!.newValue as any)[0].lines[0].expectedUnitPrice).toBe(6.25)
  })
})

describe('a change that says nothing is absent, for every action', () => {
  it('a row with no field (stored as `[{ _id }]`) and a search mirror are not shown; an entry left with none has no changes', async () => {
    const invoiceId = new mongoose.Types.ObjectId()
    await AuditLog.create([
      { orgId: idOf(orgId), userId: idOf(userId), action: 'send', module: 'invoicing', entityType: 'invoice', entityId: invoiceId, timestamp: new Date(), changes: [{}, {}] },
      {
        orgId: idOf(orgId), userId: idOf(userId), action: 'update', module: 'invoicing', entityType: 'invoice', entityId: invoiceId, timestamp: new Date(),
        changes: [{ field: 'notes', oldValue: 'a', newValue: 'b' }, { field: 'notesLower', oldValue: 'a', newValue: 'b' }, {}],
      },
    ] as any)
    const stored: any = await AuditLog.findOne({ orgId, action: 'send', entityId: invoiceId }).lean().exec()
    expect(stored.changes).toHaveLength(2)
    expect(Object.keys(stored.changes[0])).toEqual(['_id'])
    for (const viewer of [ALL, NO_COSTS, undefined]) {
      const page = await queryAuditLogs(orgId, { entityIds: [String(invoiceId)], viewer })
      const byAction = Object.fromEntries(page.auditLogs.map((l: any) => [l.action, l.changes.map((c: any) => c.field)]))
      expect(byAction).toEqual({ send: [], update: ['notes'] })
    }
  })
})
