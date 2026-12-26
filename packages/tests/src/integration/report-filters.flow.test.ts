import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  createTestOrg,
  createTestUser,
  createTestPerson,
  createTestContact,
  createTestProduct,
  createTestWarehouse,
  createTestStockLevel,
  createTestStockMovement,
} from '../helpers/factories'
import { Product, ProductCategory } from 'db/models'
import { reportById, validateParams } from 'services/biz/report-registry'
import { resolveReportContactIds, resolveReportProductIds } from 'services/biz/report-filters'
import { tokenize } from 'services/biz/auth.service'
import { reportsController } from '../../../api/src/reports/controllers/report.controller'
import { config } from 'config'
import type { Types } from 'mongoose'

/**
 * FR-34.20 to .22, .42, .43 (#1324): the five inventory reports take the Products list's filters and a multi-selection
 * of articles (`productFilter`), warehouse operations the Contacts list's filters, contacts and "no client"
 * (`contactFilter`); the product ledger keeps its one article. An old link's `productId` / `categoryId` /
 * `contactId` opens the report on that filter, and a supplier filter is refused to a role that may not read bills,
 * with the Products list's own 403.
 */

let app: Elysia
beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(reportsController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const DAY = '2026-11-10'
const PERIOD = { period: { preset: 'custom', from: '2026-11-01', to: '2026-11-30' } }

async function seed() {
  const org = await createTestOrg()
  const orgId = org._id as Types.ObjectId
  const wh = await createTestWarehouse(orgId)
  const whId = wh._id as Types.ObjectId
  const fasteners = await ProductCategory.create({ orgId, name: 'Fasteners' } as any)
  const bolts = await ProductCategory.create({ orgId, name: 'Bolts', parentId: fasteners._id } as any)
  const bolt = await createTestProduct(orgId, { sku: 'BOLT-1', name: 'Bolt', category: 'Bolts', categoryId: bolts._id, tags: ['din'] } as any)
  const nut = await createTestProduct(orgId, { sku: 'NUT-1', name: 'Nut', category: 'Nuts', categoryId: fasteners._id, tags: ['iso'] } as any)
  const washer = await createTestProduct(orgId, { sku: 'WSH-1', name: 'Washer', category: 'Washers', isActive: false } as any)
  for (const [p, quantity] of [[bolt, 10], [nut, 20], [washer, 30]] as const) {
    await createTestStockLevel(orgId, p._id as Types.ObjectId, whId, { quantity, availableQuantity: quantity, avgCost: 1 })
  }
  const alpha = await createTestContact(orgId, { type: 'customer', companyName: 'Alpha', tags: ['vip'] } as any)
  const beta = await createTestContact(orgId, { type: 'customer', companyName: 'Beta' } as any)
  const dispatch = (contact: any, lines: Array<[any, number]>) => createTestStockMovement(orgId, {
    type: 'dispatch', status: 'completed', date: new Date(`${DAY}T10:00:00`), fromWarehouseId: whId,
    ...(contact ? { contactId: contact._id } : {}),
    lines: lines.map(([p, quantity]) => ({ productId: p._id, quantity, unitCost: 2, totalCost: 2 * quantity })),
  } as any)
  await dispatch(alpha, [[bolt, 2]])
  await dispatch(beta, [[nut, 3]])
  // A cash sale with no customer.
  await dispatch(null, [[washer, 4], [bolt, 1]])

  const user = await createTestUser(orgId)
  const token = async (claims?: { role: string; permissions: string[] }) => {
    const who = claims ? await createTestPerson(orgId, claims) : user
    return (signer as any).decorator.jwt.sign(await tokenize(who))
  }
  return { orgId: String(orgId), whId: String(whId), fasteners, bolts, bolt, nut, washer, alpha, beta, token }
}

type World = Awaited<ReturnType<typeof seed>>

/** A report run as the run route runs it: the parameters validated, no caller (reads everything). */
async function run(w: World, id: string, params: Record<string, any>) {
  const entry = reportById(id)!
  return entry.handler!({ orgId: w.orgId, params: validateParams(entry, params), output: 'table' })
}

const skus = (rows: Record<string, any>[]) => [...new Set(rows.map(r => r.sku))].sort()
const id = (doc: any) => String(doc._id)

describe('the five inventory reports take a productFilter (FR-34.42)', () => {
  it('the product parameters are productFilter, the product ledger keeps its one article', () => {
    for (const report of ['inventory-valuation', 'warehouse-operations', 'stock-levels', 'stock-movements']) {
      const types = reportById(report)!.params.map(p => p.type)
      expect(types).toContain('productFilter')
      expect(types).not.toContain('product')
      expect(types).not.toContain('category')
    }
    const ledger = reportById('product-ledger')!.params.find(p => p.key === 'productId')!
    expect(ledger).toMatchObject({ type: 'product', required: true })
    expect(reportById('warehouse-operations')!.params.map(p => p.type)).toContain('contactFilter')
  })

  it('inventory valuation: the list’s filters and the chosen articles, ANDed; empty is every article but the deleted', async () => {
    const w = await seed()
    expect(skus((await run(w, 'inventory-valuation', {})).rows)).toEqual(['BOLT-1', 'NUT-1'])
    expect(skus((await run(w, 'inventory-valuation', { productFilter: { tags: 'din' } })).rows)).toEqual(['BOLT-1'])
    expect(skus((await run(w, 'inventory-valuation', { productFilter: { isActive: 'false' } })).rows)).toEqual(['WSH-1'])
    expect(skus((await run(w, 'inventory-valuation', { productFilter: { ids: [id(w.nut), id(w.washer)] } })).rows)).toEqual(['NUT-1'])
    expect((await run(w, 'inventory-valuation', { productFilter: { tags: 'din', ids: [id(w.nut)] } })).rows).toEqual([])
  })

  it('stock levels and valuation: a deleted product’s stock is in no row and no total, unless the filter asks for the inactive', async () => {
    const w = await seed()
    for (const params of [{}, { includeZero: true }, { warehouseId: w.whId }]) {
      const all = await run(w, 'inventory-valuation', params)
      expect(skus(all.rows)).toEqual(['BOLT-1', 'NUT-1'])
      expect(all.totals).toMatchObject({ quantity: 30, totalValue: 30 })
    }
    expect((await run(w, 'inventory-valuation', { productFilter: { isActive: 'false' } })).totals).toMatchObject({ quantity: 30, totalValue: 30 })
    for (const params of [{}, { groupBy: 'product' }, { includeZero: true }]) {
      const all = await run(w, 'stock-levels', params)
      expect(skus(all.rows)).toEqual(['BOLT-1', 'NUT-1'])
      expect(all.totals).toMatchObject({ quantity: 30, totalValue: 30 })
    }
    await Product.updateMany({ orgId: w.orgId }, { $set: { minStockLevel: 100 } })
    expect(skus((await run(w, 'stock-levels', { belowMin: true })).rows)).toEqual(['BOLT-1', 'NUT-1'])
    expect(skus((await run(w, 'stock-levels', { productFilter: { ids: [id(w.nut), id(w.washer)] } })).rows)).toEqual(['NUT-1'])
    expect(skus((await run(w, 'stock-levels', { productFilter: { isActive: 'false' } })).rows)).toEqual(['WSH-1'])
  })

  it('stock levels: the list’s category (a name), and an old link’s product group with its sub-groups', async () => {
    const w = await seed()
    expect(skus((await run(w, 'stock-levels', { productFilter: { category: 'Nuts' } })).rows)).toEqual(['NUT-1'])
    expect(skus((await run(w, 'stock-levels', { categoryId: id(w.fasteners) })).rows)).toEqual(['BOLT-1', 'NUT-1'])
    expect(skus((await run(w, 'stock-levels', { categoryId: id(w.bolts), productId: id(w.nut) })).rows)).toEqual([])
    expect(skus((await run(w, 'stock-levels', { productId: id(w.nut) })).rows)).toEqual(['NUT-1'])
  })

  it('stock movements: only the lines of the articles chosen, by filter or by an old link', async () => {
    const w = await seed()
    const tagged = await run(w, 'stock-movements', { ...PERIOD, productFilter: { tags: 'din,iso' } })
    expect(skus(tagged.rows)).toEqual(['BOLT-1', 'NUT-1'])
    const old = await run(w, 'stock-movements', { ...PERIOD, productId: id(w.washer) })
    expect(skus(old.rows)).toEqual(['WSH-1'])
    expect(old.rows).toHaveLength(1)
  })

  it('warehouse operations: the product filter narrows the lines', async () => {
    const w = await seed()
    const res = await run(w, 'warehouse-operations', { ...PERIOD, productFilter: { tags: 'iso' } })
    expect(res.rows.map(r => [r.sku, r.quantity])).toEqual([['NUT-1', 3]])
    const old = await run(w, 'warehouse-operations', { ...PERIOD, productId: id(w.bolt) })
    expect(old.rows.map(r => [r.sku, r.quantity])).toEqual([['BOLT-1', 3]])
  })
})

describe('warehouse operations take a contactFilter, with "no client" (FR-34.21, .42)', () => {
  const qty = (rows: Record<string, any>[]) => Object.fromEntries(rows.map(r => [r.sku, r.quantity]))

  it('by the Contacts list’s tags: that client’s sales, without the ones with no client', async () => {
    const w = await seed()
    expect(qty((await run(w, 'warehouse-operations', { ...PERIOD, contactFilter: { tags: ['vip'] } })).rows)).toEqual({ 'BOLT-1': 2 })
  })

  it('"no client": only them, beside the chosen contacts, or none of them', async () => {
    const w = await seed()
    expect(qty((await run(w, 'warehouse-operations', { ...PERIOD, contactFilter: { noClient: 'only' } })).rows))
      .toEqual({ 'BOLT-1': 1, 'WSH-1': 4 })
    expect(qty((await run(w, 'warehouse-operations', { ...PERIOD, contactFilter: { ids: [id(w.beta)], noClient: 'include' } })).rows))
      .toEqual({ 'BOLT-1': 1, 'NUT-1': 3, 'WSH-1': 4 })
    expect(qty((await run(w, 'warehouse-operations', { ...PERIOD, contactFilter: { noClient: 'exclude' } })).rows))
      .toEqual({ 'BOLT-1': 2, 'NUT-1': 3 })
    expect(qty((await run(w, 'warehouse-operations', PERIOD)).rows)).toEqual({ 'BOLT-1': 3, 'NUT-1': 3, 'WSH-1': 4 })
  })

  it('an old link’s contactId opens on that contact alone (FR-34.43)', async () => {
    const w = await seed()
    expect(qty((await run(w, 'warehouse-operations', { ...PERIOD, contactId: id(w.alpha) })).rows)).toEqual({ 'BOLT-1': 2 })
  })

  it('the contacts are the list’s: a search finds a contact by its name', async () => {
    const w = await seed()
    const found = await resolveReportContactIds(w.orgId, { search: 'Beta' })
    expect(found).toEqual({ ids: [id(w.beta)], noClient: 'exclude' })
    expect(await resolveReportContactIds(w.orgId, {})).toEqual({ ids: null, noClient: 'include' })
  })
})

describe('the helpers other reports code against', () => {
  it('resolveReportProductIds: null for no filter, the ids otherwise', async () => {
    const w = await seed()
    expect(await resolveReportProductIds(w.orgId, undefined, undefined)).toBeNull()
    expect(await resolveReportProductIds(w.orgId, { evil: 1 }, undefined)).toBeNull()
    expect(await resolveReportProductIds(w.orgId, { tags: 'din' }, undefined)).toEqual([id(w.bolt)])
  })
})

describe('over the run route', () => {
  async function post(w: World, token: string, report: string, params: Record<string, any>) {
    const res = await app.handle(new Request(`http://localhost/org/${w.orgId}/reports/${report}/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ params }),
    }))
    return { status: res.status, json: await res.json() as any }
  }

  it('an old link’s productId still opens the report on that article (FR-34.43)', async () => {
    const w = await seed()
    const res = await post(w, await w.token(), 'stock-levels', { productId: id(w.bolt) })
    expect(res.status).toBe(200)
    expect(skus(res.json.rows)).toEqual(['BOLT-1'])
  })

  it('a supplier filter: the Products list’s 403 for a role that may not read bills, run for one that may', async () => {
    const w = await seed()
    const supplier = await createTestContact(w.orgId as any, { type: 'supplier', companyName: 'Gamma' } as any)
    const params = { productFilter: { supplierId: id(supplier) } }
    const refused = await post(w, await w.token({ role: 'member', permissions: ['inventory.read', 'reports.read'] }), 'stock-levels', params)
    expect(refused.status).toBe(403)
    expect(refused.json).toMatchObject({ code: 'capability_required', capabilities: ['bills.view'] })
    const noSupplier = await post(w, await w.token({ role: 'member', permissions: ['inventory.read', 'reports.read'] }), 'stock-levels', { productFilter: { noSupplier: 'true' } })
    expect(noSupplier.status).toBe(403)
    const admin = await post(w, await w.token(), 'stock-levels', params)
    expect(admin.status).toBe(200)
    // Nobody was bought from Gamma: the filter narrows to nothing.
    expect(admin.json.rows).toEqual([])
  })
})
