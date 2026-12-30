import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestProduct, createTestStockMovement, createTestUser, createTestWarehouse } from '../helpers/factories'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { suptoExportController } from 'api/src/controllers/supto-export.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { StockLevel } from 'db/models'

/**
 * #1775: the SUPTO tables of deliveries and of stock (Н-18, Annex 29, 18.6 to 18.8) read every movement of the period,
 * whatever its status: a receipt somebody was still writing stood there as goods delivered, and 18.8's turnover did not
 * agree with the stock it stands beside. A draft is in none of them now, and 18.8 counts only what was booked.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(movementController).use(suptoExportController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const DAY = '2026-12-07'

/** One shop and one store: 10 bolts came into the shop and 4 left it, 7 nuts came into the store and 2 went back. */
async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const shop = await createTestWarehouse(org._id, { name: 'Магазин', isDefault: true } as any)
  const store = await createTestWarehouse(org._id, { name: 'Склад' } as any)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20 } as any)
  const nut = await createTestProduct(org._id, { sku: 'PRD-0002', name: 'Гайка М8', purchasePrice: 2, sellingPrice: 4, taxRate: 20 } as any)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(admin._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS.admin ?? [], ownRecordsModules: [],
  })
  const ask = (method: string, path: string, body?: any) => app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))

  /** A movement written through the API, as the form writes it: a draft. */
  async function drafted(type: string, sides: Record<string, unknown>, product: any, quantity: number, unitCost: number) {
    const made = await ask('POST', '/warehouse/movement', {
      type, date: DAY, ...sides,
      lines: [{ productId: String(product._id), quantity, unitCost, totalCost: quantity * unitCost }],
      totalAmount: quantity * unitCost,
    })
    expect(made.status).toBe(200)
    const { stockMovement } = await made.json() as any
    return { id: String(stockMovement._id || stockMovement.id), number: String(stockMovement.movementNumber) }
  }
  async function booked(...args: Parameters<typeof drafted>) {
    const m = await drafted(...args)
    expect((await ask('POST', `/warehouse/movement/${m.id}/confirm`, {})).status).toBe(200)
    return m
  }
  /** Written past the API: a status no page gives, or a record-only one. */
  const written = (status: string, type: string, sides: Record<string, unknown>, product: any, quantity: number, unitCost: number, more: any = {}) =>
    createTestStockMovement(org._id, {
      type, status, date: new Date(DAY), ...sides,
      lines: [{ productId: product._id, quantity, unitCost, totalCost: quantity * unitCost }] as any, totalAmount: quantity * unitCost, ...more,
    } as any)

  /** The rows of a table as an inspector gets it, the header left out. */
  async function rows(table: string, warehouse?: any): Promise<any[][]> {
    const res = await ask('GET', `/supto/export/${table}?dateFrom=${DAY}&dateTo=${DAY}${warehouse ? `&warehouseId=${String(warehouse._id)}` : ''}`)
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await res.arrayBuffer() as any)
    const out: any[][] = []
    wb.worksheets[0]!.eachRow((r, n) => { if (n > 1) out.push((r.values as any[]).slice(1)) })
    return out
  }
  /** 18.8's row of each article: what stands on the shelf, what came in, what went out. */
  const turnover = async (warehouse?: any) =>
    Object.fromEntries((await rows('18.8', warehouse)).map(r => [r[1], { stands: r[2], came: r[4], went: r[6] }]))
  const shelf = async (product: any, warehouse: any) =>
    ((await StockLevel.findOne({ orgId, productId: product._id, warehouseId: warehouse._id }).lean().exec()) as any)?.quantity

  const intoShop = { toWarehouseId: String(shop._id) }, outOfShop = { fromWarehouseId: String(shop._id) }
  const intoStore = { toWarehouseId: String(store._id) }, outOfStore = { fromWarehouseId: String(store._id) }
  const bolts = await booked('receipt', intoShop, bolt, 10, 5)
  await booked('dispatch', outOfShop, bolt, 4, 5)
  const nuts = await booked('receipt', intoStore, nut, 7, 2)
  await booked('return', outOfStore, nut, 2, 2)

  return { shop, store, bolt, nut, bolts, nuts, drafted, written, rows, turnover, shelf, intoShop, outOfShop, intoStore, outOfStore }
}

describe('SUPTO 18.6 and 18.7 (#1775)', () => {
  it('a receipt that is still a draft is no delivery, in all warehouses and in one', async () => {
    const w = await world()
    const before = { all: [await w.rows('18.6'), await w.rows('18.7')], shop: [await w.rows('18.6', w.shop), await w.rows('18.7', w.shop)] }
    expect(before.all.map(t => t.map(r => r[0]).sort())).toEqual([[w.bolts.number, w.nuts.number].sort(), [w.bolts.number, w.nuts.number].sort()])
    expect(before.shop.map(t => t.map(r => r[0]))).toEqual([[w.bolts.number], [w.bolts.number]])

    await w.drafted('receipt', w.intoShop, w.bolt, 100, 5)
    expect({ all: [await w.rows('18.6'), await w.rows('18.7')], shop: [await w.rows('18.6', w.shop), await w.rows('18.7', w.shop)] }).toEqual(before)
  })

  it('a receipt booked under the older word „confirmed" is one', async () => {
    const w = await world()
    const old = await w.written('confirmed', 'receipt', { toWarehouseId: w.shop._id }, w.bolt, 1, 5)
    for (const table of ['18.6', '18.7']) expect((await w.rows(table)).map(r => r[0])).toContain(old.movementNumber)
  })

  // The ordinance says nothing of it, and it is the owner's to rule: until then nothing changes (18.6 says its status).
  it('a cancelled one stands as it did', async () => {
    const w = await world()
    const cancelled = await w.written('cancelled', 'receipt', { toWarehouseId: w.shop._id }, w.bolt, 1, 5)
    expect((await w.rows('18.6')).find(r => r[0] === cancelled.movementNumber)?.[6]).toBe('cancelled')
    expect((await w.rows('18.7')).map(r => r[0])).toContain(cancelled.movementNumber)
  })
})

describe('SUPTO 18.8 (#1775)', () => {
  it('its turnover is what the stock moved by, for all warehouses and for one: no draft, no cancelled one, no record-only one', async () => {
    const w = await world()
    const bolt = { stands: 6, came: 10, went: 4 }, nut = { stands: 5, came: 7, went: 2 }
    expect(await w.turnover()).toEqual({ 'Болт М8': bolt, 'Гайка М8': nut })

    await w.drafted('receipt', w.intoShop, w.bolt, 100, 5)
    await w.drafted('dispatch', w.outOfStore, w.nut, 3, 2)
    await w.drafted('return', w.outOfShop, w.bolt, 1, 5)
    await w.written('cancelled', 'receipt', { toWarehouseId: w.store._id }, w.nut, 50, 2)
    await w.written('cancelled', 'dispatch', { fromWarehouseId: w.shop._id }, w.bolt, 2, 5)
    await w.written('completed', 'dispatch', { fromWarehouseId: w.shop._id }, w.bolt, 4, 5, { recordOnly: true })

    expect(await w.turnover()).toEqual({ 'Болт М8': bolt, 'Гайка М8': nut })
    expect(await w.turnover(w.shop)).toEqual({ 'Болт М8': bolt })
    expect(await w.turnover(w.store)).toEqual({ 'Гайка М8': nut })
    // Both began at nothing: what came in less what went out is what stands on the shelf.
    expect([bolt.came - bolt.went, nut.came - nut.went]).toEqual([await w.shelf(w.bolt, w.shop), await w.shelf(w.nut, w.store)])
  })

  it('a movement booked under the older word „confirmed" is counted', async () => {
    const w = await world()
    await w.written('confirmed', 'dispatch', { fromWarehouseId: w.shop._id }, w.bolt, 2, 5)
    expect((await w.turnover())['Болт М8']!.went).toBe(6)
  })
})
