import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestStockLevel, createTestStockMovement,
  createTestUser, createTestWarehouse,
} from '../helpers/factories'
import { productController } from 'api/src/warehouse/controllers/product.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { AuditLog, Product, ProductGroupMap, StockLevel } from 'db/models'
import { mongoose } from 'db/connection'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { productIsUsed } from 'services/biz/product-delete.service'

/**
 * Owner, 2026-12-23 (#1564): Delete on a product nothing uses removes it for good; one that a record names or that is
 * in stock is deactivated, as every delete did until then.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(productController) as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const raw = (name: string) => mongoose.connection.db!.collection(name)

/** An audit entry is written after the response: wait for it. */
async function auditAction(entityId: unknown): Promise<string | undefined> {
  for (let i = 0; i < 100; i++) {
    const row: any = await AuditLog.findOne({ entityType: 'product', entityId } as any).lean().exec()
    if (row) return row.action
    await Bun.sleep(20)
  }
  return undefined
}

async function world() {
  const org = await createTestOrg()
  const orgId = org._id as any
  const user = await createTestUser(orgId)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId: String(orgId), role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const wh = await createTestWarehouse(orgId)
  const p = await createTestProduct(orgId, { sku: 'P-1', name: 'БОЛТОВЕ' })
  const id = p._id as any
  async function del() {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/warehouse/product/${id}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${token}` },
    }))
    return { status: res.status, json: await res.json() as any }
  }
  /** Refused for good: deactivated, its stock untouched. */
  async function expectDeactivated() {
    const levels = await StockLevel.countDocuments({ orgId, productId: id })
    const r = await del()
    expect(r.status).toBe(200)
    expect(r.json.deleted).toBe(false)
    const kept: any = await Product.findOne({ _id: id, orgId }).lean()
    expect(kept.isActive).toBe(false)
    expect(kept.deactivatedAt).toBeTruthy()
    expect(await StockLevel.countDocuments({ orgId, productId: id })).toBe(levels)
    expect(await auditAction(id)).toBe('deactivate')
  }
  return { orgId, wh: wh._id as any, id, del, expectDeactivated }
}

describe('DELETE /warehouse/product/:id (#1564)', () => {
  it('removes an unused product for good, with its empty and negative levels and its books-group mapping', async () => {
    const w = await world()
    const wh2 = await createTestWarehouse(w.orgId, { name: 'Second', code: 'WH-2' } as any)
    const other = await createTestProduct(w.orgId, { sku: 'P-2', name: 'Other' })
    await createTestStockLevel(w.orgId, w.id, w.wh, { quantity: -3120, availableQuantity: -3120 })
    await createTestStockLevel(w.orgId, w.id, wh2._id as any, { quantity: 0, availableQuantity: 0 })
    await createTestStockLevel(w.orgId, other._id as any, w.wh, { quantity: 0, availableQuantity: 0 })
    await raw('productgroupmaps').insertOne({ orgId: w.orgId, productId: w.id, analyticId: new mongoose.Types.ObjectId(), source: 'manual' })

    const r = await w.del()
    expect(r.status).toBe(200)
    expect(r.json.deleted).toBe(true)
    expect(await Product.countDocuments({ _id: w.id, orgId: w.orgId })).toBe(0)
    expect(await StockLevel.countDocuments({ orgId: w.orgId, productId: w.id })).toBe(0)
    expect(await ProductGroupMap.countDocuments({ orgId: w.orgId, productId: w.id })).toBe(0)
    expect(await auditAction(w.id)).toBe('delete')
    // Nothing of another product went with it.
    expect(await Product.countDocuments({ _id: other._id, orgId: w.orgId })).toBe(1)
    expect(await StockLevel.countDocuments({ orgId: w.orgId, productId: other._id })).toBe(1)
    expect((await w.del()).status).toBe(404)
  })

  it('deactivates one a document names, a draft included', async () => {
    const w = await world()
    const c = await createTestContact(w.orgId)
    await createTestInvoice(w.orgId, c._id as any, {
      status: 'draft', lines: [{ productId: w.id, description: 'x', quantity: 1, unit: 'pcs', unitPrice: 1, taxRate: 20, taxAmount: 0.2, lineTotal: 1.2 }] as any,
    })
    await w.expectDeactivated()
  })

  it('deactivates one a stock movement names', async () => {
    const w = await world()
    await createTestStockMovement(w.orgId, { toWarehouseId: w.wh, lines: [{ productId: w.id, quantity: 1, unitCost: 1, totalCost: 1 }] as any })
    await w.expectDeactivated()
  })

  it('deactivates one in stock, or reserved, in any warehouse', async () => {
    const a = await world()
    await createTestStockLevel(a.orgId, a.id, a.wh, { quantity: 5, availableQuantity: 5 })
    await a.expectDeactivated()
    const b = await world()
    await createTestStockLevel(b.orgId, b.id, b.wh, { quantity: 0, reservedQuantity: 2, availableQuantity: -2 })
    await b.expectDeactivated()
  })

  it('deactivates one that a filed document not yet booked names in its analysis', async () => {
    const w = await world()
    await raw('docfiles').insertOne({ orgId: w.orgId, analysis: { mapped: { lines: [{ productId: String(w.id) }] } } })
    await w.expectDeactivated()
  })

  it('takes no account of another organization\'s records', async () => {
    const w = await world()
    const foreign = await createTestOrg()
    await raw('stockmovements').insertOne({ orgId: foreign._id, movementNumber: 'X-1', lines: [{ productId: w.id }] })
    expect((await w.del()).json.deleted).toBe(true)
  })
})

describe('what counts as use', () => {
  const PATHS: Array<[string, (id: unknown) => Record<string, unknown>]> = [
    ['costlayers', id => ({ productId: id })],
    ['deliveries', id => ({ lines: [{ productId: id }] })],
    ['docfiles', id => ({ createdProductIds: [id] })],
    ['internalorders', id => ({ lines: [{ productId: id }] })],
    ['inventorycounts', id => ({ lines: [{ productId: id }] })],
    ['invoices', id => ({ lines: [{ productId: id }] })],
    ['orders', id => ({ supplierGroups: [{ lines: [{ productId: id }] }] })],
    ['postransactions', id => ({ lines: [{ productId: id }] })],
    ['pricelists', id => ({ items: [{ productId: id }] })],
    ['productsuppliers', id => ({ productId: id })],
    ['reservations', id => ({ productId: id })],
    ['stocklots', id => ({ productId: id })],
    ['stockmovements', id => ({ lines: [{ productId: id }] })],
    ['supplierproductaliases', id => ({ productId: id })],
  ]

  it('every kind of record that names a product', async () => {
    const org = await createTestOrg()
    const missed: string[] = []
    for (const [coll, doc] of PATHS) {
      const id = new mongoose.Types.ObjectId()
      if (await productIsUsed(String(org._id), String(id))) missed.push(`${coll}: used before`)
      const { insertedId } = await raw(coll).insertOne({ orgId: org._id, ...doc(id) })
      if (!await productIsUsed(String(org._id), String(id))) missed.push(coll)
      await raw(coll).deleteOne({ _id: insertedId })
    }
    expect(missed).toEqual([])
  })
})
