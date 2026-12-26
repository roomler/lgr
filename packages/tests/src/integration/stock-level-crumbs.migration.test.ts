import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { stockLevelCrumbs } from 'migrations/migrations/0030-stock-level-crumbs'

/**
 * 0030 — a stock level keeps six decimal places (#1245): the crumbs the running sums gathered go, in `quantity`,
 * `availableQuantity` and `reservedQuantity`.
 *
 * What matters is what it must NOT touch: a clean level, a real figure finer than a line's places, a null or missing
 * field, an org outside the node's `orgFilter`. And -0 is never written, and a second run is a no-op.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const levels = () => db().collection('stocklevels')
const ctx = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) => ({ db: db(), log, orgFilter })
const level = (id: unknown) => levels().findOne({ _id: id as any }) as Promise<any>
const CRUMB = 7.105427357601002e-15

async function seed() {
  const org = await createTestOrg()
  const other = await createTestOrg()
  const add = async (orgId: unknown, figures: Record<string, unknown>) => (await levels().insertOne({
    orgId, productId: new mongoose.Types.ObjectId(), warehouseId: new mongoose.Types.ObjectId(), avgCost: 0.07, ...figures,
  })).insertedId
  const crumbUp = await add(org._id, { quantity: 40.74000000000001, reservedQuantity: 0, availableQuantity: 40.74000000000001 })
  const crumbZero = await add(org._id, { quantity: CRUMB, reservedQuantity: 0, availableQuantity: CRUMB })
  const crumbBelow = await add(org._id, { quantity: -CRUMB, reservedQuantity: 0.30000000000000004, availableQuantity: -0.30000000000000004 })
  const clean = await add(org._id, { quantity: 5, reservedQuantity: 1.5, availableQuantity: 3.5 })
  const fine = await add(org._id, { quantity: 2.38024, reservedQuantity: 0, availableQuantity: 2.38024 })
  const partial = await add(org._id, { quantity: 1040.74 - 1000, reservedQuantity: null })
  const theirs = await add(other._id, { quantity: CRUMB, reservedQuantity: 0, availableQuantity: CRUMB })
  return { org, other, crumbUp, crumbZero, crumbBelow, clean, fine, partial, theirs }
}

describe('0030-stock-level-crumbs', () => {
  it('rounds every crumbed figure of the node\'s orgs to six places, and touches nothing else', async () => {
    const s = await seed()
    const mine = { orgId: { $in: [s.org._id] } }
    const preview = await stockLevelCrumbs.preview!(ctx(mine))
    expect(preview).toHaveLength(1)
    expect(preview[0]).toContain('4 level(s) to round to 6 places')
    expect(preview[0]).toContain('quantity 40.74000000000001 → 40.74')

    const logged: string[] = []
    await stockLevelCrumbs.up(ctx(mine, m => logged.push(m)))
    expect(logged.at(-1)).toBe('stock levels rounded to 6 places: 4 of 4')

    const up = await level(s.crumbUp)
    expect([up.quantity, up.availableQuantity, up.reservedQuantity]).toEqual([40.74, 40.74, 0])
    const zero = await level(s.crumbZero)
    expect(Object.is(zero.quantity, 0) && Object.is(zero.availableQuantity, 0)).toBe(true)
    const below = await level(s.crumbBelow)
    expect(Object.is(below.quantity, 0)).toBe(true) // never -0
    expect([below.reservedQuantity, below.availableQuantity]).toEqual([0.3, -0.3])
    const partial = await level(s.partial)
    expect(partial.quantity).toBe(40.74)
    expect(partial.reservedQuantity).toBeNull()
    expect('availableQuantity' in partial).toBe(false)

    // Untouched: a clean level, a real figure of five places, and an org outside the filter.
    expect([(await level(s.clean)).quantity, (await level(s.clean)).availableQuantity]).toEqual([5, 3.5])
    expect((await level(s.fine)).quantity).toBe(2.38024)
    expect((await level(s.theirs)).quantity).toBe(CRUMB)
  })

  it('a second run changes nothing, and a run over every org takes the rest', async () => {
    const s = await seed()
    await stockLevelCrumbs.up(ctx({ orgId: { $in: [s.org._id] } }))
    const after = await levels().find({ orgId: s.org._id }).sort({ _id: 1 }).toArray()

    expect(await stockLevelCrumbs.preview!(ctx({ orgId: { $in: [s.org._id] } }))).toEqual(['nothing to change'])
    const logged: string[] = []
    await stockLevelCrumbs.up(ctx({ orgId: { $in: [s.org._id] } }, m => logged.push(m)))
    expect(logged).toEqual([])
    expect(await levels().find({ orgId: s.org._id }).sort({ _id: 1 }).toArray()).toEqual(after)

    await stockLevelCrumbs.up(ctx())
    expect(Object.is((await level(s.theirs)).quantity, 0)).toBe(true)
  })
})
