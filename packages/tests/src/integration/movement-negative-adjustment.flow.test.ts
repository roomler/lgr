import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { movementQuantityRefusal } from 'config/movement-warehouses'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { InventoryCount, StockLevel, StockMovement } from 'db/models'

/**
 * Owner, 2026-12-07: an adjustment into its To warehouse takes a negative quantity, which takes the stock there away.
 * The API refused every negative quantity, so a reduction was typed as positive quantities into To and doubled the
 * stock it meant to cut. Nowhere else takes one: every other type moves goods the way its warehouses say, and a
 * write-off (From) would ADD with one (`config/movement-warehouses#movementQuantityRefusal`).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(movementController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const oid = () => new mongoose.Types.ObjectId()

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const main = await createTestWarehouse(org._id, { isDefault: true } as any)
  const second = await createTestWarehouse(org._id, { name: 'Втори склад', code: `W2-${Date.now() % 100000}` } as any)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20 } as any)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })

  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  const movement = (type: string, sides: Record<string, unknown>, quantity: number, unitCost = 5) => ({
    type, date: '2026-12-07', ...sides,
    lines: [{ productId: String(bolt._id), quantity, unitCost, totalCost: quantity * unitCost }],
    totalAmount: quantity * unitCost,
  })
  const idOf = (res: any) => res.json.stockMovement._id || res.json.stockMovement.id
  const level = async (warehouse: any = main) =>
    (await StockLevel.findOne({ orgId, productId: bolt._id, warehouseId: warehouse._id }).lean().exec()) as any
  /** 10 on the shelf at 5 each. */
  const stocked = async () => {
    const res = await call('POST', '/warehouse/movement', movement('receipt', { toWarehouseId: String(main._id) }, 10))
    expect(res.status).toBe(200)
    expect((await call('POST', `/warehouse/movement/${idOf(res)}/confirm`, {})).status).toBe(200)
  }

  return { org, orgId, user, main, second, bolt, call, movement, idOf, level, stocked }
}

describe('a negative quantity on an adjustment into To (owner, 2026-12-07)', () => {
  it('is saved, takes the stock away at its average, and its count reads the reduction', async () => {
    const w = await world()
    await w.stocked()
    const into = { toWarehouseId: String(w.main._id) }

    const made = await w.call('POST', '/warehouse/movement', w.movement('adjustment', into, -3))
    expect(made.status).toBe(200)
    const id = w.idOf(made)
    const confirmed = await w.call('POST', `/warehouse/movement/${id}/confirm`, { createCount: true })
    expect(confirmed.status).toBe(200)

    const after = await w.level()
    expect(after.quantity).toBe(7)
    expect(after.avgCost).toBe(5) // what leaves a level never moves its average

    // The count the form's confirm makes: 10 counted down to 7.
    const count: any = await InventoryCount.findOne({ adjustmentMovementId: id }).lean().exec()
    expect(count.lines.map((l: any) => [l.systemQuantity, l.countedQuantity, l.variance])).toEqual([[10, 7, -3]])
  })

  it('an adjustment may carry both signs: one line adds, another takes away', async () => {
    const w = await world()
    await w.stocked()
    const nut = await createTestProduct(w.org._id, { sku: 'PRD-0002', name: 'Гайка М8', purchasePrice: 2 } as any)
    const body = {
      type: 'adjustment', date: '2026-12-07', toWarehouseId: String(w.main._id),
      lines: [
        { productId: String(w.bolt._id), quantity: -4, unitCost: 5, totalCost: -20 },
        { productId: String(nut._id), quantity: 6, unitCost: 2, totalCost: 12 },
      ],
      totalAmount: -8,
    }
    const made = await w.call('POST', '/warehouse/movement', body)
    expect(made.status).toBe(200)
    expect((await w.call('POST', `/warehouse/movement/${w.idOf(made)}/confirm`, {})).status).toBe(200)
    expect((await w.level()).quantity).toBe(6)
    const nutLevel: any = await StockLevel.findOne({ orgId: w.orgId, productId: nut._id, warehouseId: w.main._id }).lean().exec()
    expect(nutLevel.quantity).toBe(6)
  })
})

describe('nowhere else (owner, 2026-12-07)', () => {
  it('every other type refuses a negative quantity, and saves nothing', async () => {
    const w = await world()
    const cases: [string, Record<string, unknown>][] = [
      ['receipt', { toWarehouseId: String(w.main._id) }],
      ['dispatch', { fromWarehouseId: String(w.main._id) }],
      ['transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }],
    ]
    for (const [type, sides] of cases) {
      const res = await w.call('POST', '/warehouse/movement', w.movement(type, sides, -2))
      expect({ type, status: res.status, code: res.json?.code }).toEqual({ type, status: 422, code: 'negative_quantity_not_adjustment' })
    }
    expect(await StockMovement.countDocuments({ orgId: w.orgId })).toBe(0)
  })

  it('a write-off (an adjustment From a warehouse) refuses one: it would add', async () => {
    const w = await world()
    const res = await w.call('POST', '/warehouse/movement', w.movement('adjustment', { fromWarehouseId: String(w.main._id) }, -2))
    expect(res.status).toBe(422)
    expect(res.json.code).toBe('negative_quantity_write_off')
  })

  it('a negative value on a positive quantity is refused as well: the value carries the sign', async () => {
    const w = await world()
    const body = { ...w.movement('receipt', { toWarehouseId: String(w.main._id) }, 2) }
    body.lines[0]!.totalCost = -10
    const res = await w.call('POST', '/warehouse/movement', body)
    expect(res.status).toBe(422)
    expect(res.json.code).toBe('negative_quantity_not_adjustment')
  })

  it('an edit cannot move a negative draft onto the From side, nor give a negative line to another type', async () => {
    const w = await world()
    const made = await w.call('POST', '/warehouse/movement', w.movement('adjustment', { toWarehouseId: String(w.main._id) }, -2))
    expect(made.status).toBe(200)
    const id = w.idOf(made)
    const moved = await w.call('PUT', `/warehouse/movement/${id}`, { toWarehouseId: null, fromWarehouseId: String(w.main._id) })
    expect(moved.status).toBe(422)
    expect(moved.json.code).toBe('negative_quantity_write_off')

    const dispatch = await w.call('POST', '/warehouse/movement', w.movement('dispatch', { fromWarehouseId: String(w.main._id) }, 2))
    const edited = await w.call('PUT', `/warehouse/movement/${w.idOf(dispatch)}`, {
      lines: [{ productId: String(w.bolt._id), quantity: -2, unitCost: 5, totalCost: -10 }],
    })
    expect(edited.status).toBe(422)
    expect(edited.json.code).toBe('negative_quantity_not_adjustment')
  })

  it('confirm is the last door: a draft saved past the rule books nothing', async () => {
    const w = await world()
    await w.stocked()
    const draft = await StockMovement.create({
      orgId: w.orgId, movementNumber: `SM-OLD-${oid()}`, status: 'draft', createdBy: w.user._id,
      ...w.movement('dispatch', { fromWarehouseId: String(w.main._id) }, -2),
    } as any)
    const res = await w.call('POST', `/warehouse/movement/${draft._id}/confirm`, {})
    expect(res.status).toBe(422)
    expect(res.json.code).toBe('negative_quantity_not_adjustment')
    expect((await w.level()).quantity).toBe(10)
  })

  it('the rule itself, as the form reads it', () => {
    const line = (quantity: number) => [{ quantity, totalCost: quantity * 5 }]
    expect(movementQuantityRefusal({ type: 'adjustment', lines: line(-1) })).toBeNull()
    expect(movementQuantityRefusal({ type: 'adjustment', fromWarehouseId: 'w', lines: line(-1) })?.code).toBe('negative_quantity_write_off')
    expect(movementQuantityRefusal({ type: 'transfer', lines: line(-1) })?.code).toBe('negative_quantity_not_adjustment')
    expect(movementQuantityRefusal({ type: 'transfer', lines: line(1) })).toBeNull()
    expect(movementQuantityRefusal({ type: 'dispatch', lines: [] })).toBeNull()
  })
})
