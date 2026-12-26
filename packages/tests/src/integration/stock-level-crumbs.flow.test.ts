import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestProduct, createTestWarehouse } from '../helpers/factories'
import { StockLevel } from 'db/models'
import { mongoose } from 'db/connection'
import { adjustStock } from 'services/biz/warehouse.service'
import { syncReservedQuantities } from 'services/biz/reservation.service'

/**
 * #1245 — a stock level keeps eight decimal places (six until #1254, when a line's quantity took eight). The database
 * worked a level out in binary floating point and never
 * rounded it: on 2026-12-15 a shop's level of 1040.74 less a dispatch of 1000 was stored as 40.74000000000001, an
 * adjustment of −40.74 then left 7.1e-15, and the movement form printed that where the shop meant 0.
 *
 * Each write path that stores a level is driven here as the services run it: the booking's one write
 * (`warehouse.service#moveLevel`), a level's first write, and the reservations' sums (`syncReservedQuantities`).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const WAC = { method: 'wac' as const }

async function world() {
  const org = await createTestOrg()
  const product = await createTestProduct(org._id)
  const warehouse = await createTestWarehouse(org._id)
  const orgId = String(org._id)
  const productId = String(product._id)
  const warehouseId = String(warehouse._id)
  const move = (quantity: number) => adjustStock(orgId, productId, warehouseId, quantity, 0.07, undefined, WAC)
  const level = async () => (await StockLevel.findOne({ orgId: org._id, productId: product._id, warehouseId: warehouse._id }).lean()) as any
  return { org, product, warehouse, orgId, move, level }
}

describe('a stock level is rounded at each write (#1245)', () => {
  it('1040.74 less 1000 is 40.74, and an adjustment of −40.74 more is 0, not 7.1e-15', async () => {
    expect(1040.74 - 1000 - 40.74).toBe(7.105427357601002e-15) // what the level was, unrounded
    const w = await world()
    await w.move(1040.74)
    await w.move(-1000)
    let l = await w.level()
    expect(l.quantity).toBe(40.74)
    expect(l.availableQuantity).toBe(40.74)
    await w.move(-40.74)
    l = await w.level()
    expect(Object.is(l.quantity, 0)).toBe(true)
    expect(Object.is(l.availableQuantity, 0)).toBe(true)
  })

  it('a level that already holds a crumb loses it at its next write, below zero too, and never reads -0', async () => {
    const w = await world()
    const below = 40.74 - 2 ** -47
    expect(below).not.toBe(40.74)
    // A level as the release before left one: the crumb below 40.74.
    await mongoose.connection.db!.collection('stocklevels').insertOne({
      orgId: w.org._id, productId: w.product._id, warehouseId: w.warehouse._id,
      quantity: below, reservedQuantity: 0, availableQuantity: below, avgCost: 0.07,
    })
    await w.move(-40.74)
    const l = await w.level()
    expect(Object.is(l.quantity, 0)).toBe(true)
    expect(Object.is(l.availableQuantity, 0)).toBe(true)
  })

  it('a level\'s first write is stored rounded, and the sums of small quantities stay exact', async () => {
    const w = await world()
    await w.move(0.1 + 0.2)
    expect((await w.level()).quantity).toBe(0.3)
    await w.move(0.1)
    await w.move(0.2)
    const l = await w.level()
    expect(l.quantity).toBe(0.6)
    expect(l.availableQuantity).toBe(0.6)
  })

  it('a real level finer than a line\'s three places keeps its places', async () => {
    const w = await world()
    await w.move(2.38024)
    await w.move(-0.001)
    expect((await w.level()).quantity).toBe(2.37924)
  })

  it('a line of eight decimals moves the level by all eight, and taken back leaves exactly 0 (#1254)', async () => {
    const w = await world()
    await w.move(1040.12345678)
    await w.move(-1000.00000001)
    expect((await w.level()).quantity).toBe(40.12345677)
    await w.move(-40.12345677)
    const l = await w.level()
    expect(Object.is(l.quantity, 0)).toBe(true)
    expect(Object.is(l.availableQuantity, 0)).toBe(true)
  })

  it('the reservations\' sums are rounded as a level is: holds of 0.1 and 0.2 reserve 0.3', async () => {
    expect(0.1 + 0.2).not.toBe(0.3)
    const w = await world()
    await w.move(1)
    const reservations = mongoose.connection.db!.collection('reservations')
    for (const [n, quantity] of [0.1, 0.2].entries()) {
      await reservations.insertOne({
        orgId: w.org._id, reservationNumber: `RES-2026-0000${n + 1}`, source: 'stock', status: 'active',
        productId: w.product._id, warehouseId: w.warehouse._id, quantity, dispatchedQuantity: 0,
      })
    }
    await syncReservedQuantities(w.orgId)
    const l = await w.level()
    expect(l.reservedQuantity).toBe(0.3)
    expect(l.availableQuantity).toBe(0.7)
    expect(l.quantity).toBe(1)
  })
})
