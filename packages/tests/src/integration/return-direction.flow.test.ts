import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { productLedgerController } from 'api/src/warehouse/controllers/product-ledger.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { exportStockMovementSummary } from 'services/biz/supto-export.service'
import { generateTable188 } from 'reporting/excel/supto.excel'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { StockLevel } from 'db/models'

/**
 * #1378: a `return` goes the way its warehouses say. The revert of a goods receipt books a return naming only the
 * warehouse the goods leave (`movement-revert.service#reversalShape`), and so does a return to a supplier. The stock
 * engine takes those goods out; the product ledger and SUPTO 18.8 read every return as goods in, so the ledger showed
 * the revert as +10 at no warehouse and a current quantity of 20 where the shelf held 0. A customer's return, into a
 * warehouse, is goods in, as it always was.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(movementController).use(productLedgerController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const shop = await createTestWarehouse(org._id, { name: 'Магазин', isDefault: true } as any)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20 } as any)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(admin._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS.admin ?? [], ownRecordsModules: [],
  })

  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const idOf = (res: any) => String(res.json.stockMovement._id || res.json.stockMovement.id)
  /** A movement made and booked through the API, as the form makes it. */
  async function booked(type: string, sides: Record<string, unknown>, quantity: number, unitCost = 5) {
    const made = await call('POST', '/warehouse/movement', {
      type, date: '2026-12-07', ...sides,
      lines: [{ productId: String(bolt._id), quantity, unitCost, totalCost: quantity * unitCost }],
      totalAmount: quantity * unitCost,
    })
    expect(made.status).toBe(200)
    const id = idOf(made)
    expect((await call('POST', `/warehouse/movement/${id}/confirm`, {})).status).toBe(200)
    return id
  }
  const shelf = async () =>
    ((await StockLevel.findOne({ orgId, productId: bolt._id, warehouseId: shop._id }).lean().exec()) as any)?.quantity
  const ledger = async (query = '') => {
    const res = await call('GET', `/warehouse/product-ledger/${String(bolt._id)}?size=0${query}`)
    expect(res.status).toBe(200)
    return res.json
  }
  /** Each row as [event, warehouse, change, running quantity, running value]. */
  const rowsOf = (l: any) => l.entries.map((e: any) => [e.eventType, e.warehouseName, e.quantityChange, e.runningQty, e.runningValue])
  /** SUPTO 18.8's period receipts and dispatches of the article, as the workbook says them. */
  async function table188(): Promise<{ receipts: number; dispatches: number }> {
    const data = await exportStockMovementSummary({ orgId, dateFrom: new Date('2026-01-01'), dateTo: new Date('2027-12-31') })
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await generateTable188(data.stockLevels, data.movements, data.productMap) as any)
    const ws = wb.getWorksheet('18.8 Stock Movements')!
    const row = ws.getRow(2)
    expect(String(row.getCell(1).value)).toBe(String(bolt._id))
    return { receipts: Number(row.getCell(5).value), dispatches: Number(row.getCell(7).value) }
  }

  return { orgId, shop, bolt, call, booked, shelf, ledger, rowsOf, table188 }
}

describe('a return goes the way its warehouses say (#1378)', () => {
  it('the revert of a goods receipt is -qty at its warehouse, and the ledger ends where the shelf does', async () => {
    const w = await world()
    const receipt = await w.booked('receipt', { toWarehouseId: String(w.shop._id) }, 10, 5)
    expect(await w.shelf()).toBe(10)

    const res = await w.call('POST', `/warehouse/movement/${receipt}/revert`)
    expect(res.status).toBe(200)
    expect(res.json.stockMovement).toMatchObject({ type: 'return' })
    expect(await w.shelf()).toBe(0)

    const l = await w.ledger()
    expect(w.rowsOf(l)).toEqual([
      ['received', 'Магазин', 10, 10, 50],
      ['returned', 'Магазин', -10, 0, 0],
    ])
    expect(l.entries[1].warehouseId).toBe(String(w.shop._id))
    expect(l.summary).toMatchObject({ totalIn: 10, totalOut: 10, currentQty: 0, currentValue: 0 })
    expect(l.summary.currentQty).toBe(await w.shelf())
    // Filtered to its warehouse, the revert is still there.
    expect(w.rowsOf(await w.ledger(`&warehouseId=${String(w.shop._id)}`)).map((r: any[]) => r[2])).toEqual([10, -10])

    // SUPTO 18.8: the goods came in and went out again.
    expect(await w.table188()).toEqual({ receipts: 10, dispatches: 10 })
  })

  it('a customer\'s return into a warehouse stays +qty; a return to a supplier is -qty', async () => {
    const w = await world()
    const into = { toWarehouseId: String(w.shop._id) }
    const outOf = { fromWarehouseId: String(w.shop._id) }
    await w.booked('receipt', into, 10, 5)
    await w.booked('dispatch', outOf, 4, 5)
    await w.booked('return', into, 3, 5)
    await w.booked('return', outOf, 2, 5)
    expect(await w.shelf()).toBe(7)

    const l = await w.ledger()
    expect(w.rowsOf(l)).toEqual([
      ['received', 'Магазин', 10, 10, 50],
      ['dispatched', 'Магазин', -4, 6, 30],
      ['returned', 'Магазин', 3, 9, 45],
      ['returned', 'Магазин', -2, 7, 35],
    ])
    expect(l.summary.currentQty).toBe(await w.shelf())

    expect(await w.table188()).toEqual({ receipts: 13, dispatches: 6 })
  })
})
