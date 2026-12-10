import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestProduct } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { movementPriceSnapshot } from 'migrations/migrations/0029-movement-price-snapshot'
import type { Types } from 'mongoose'

/**
 * 0029 — a booked movement keeps its articles' prices (owner, 2026-12-10). The movements booked before the release
 * take them from the catalogue as it stands when the migration runs (`pricesFrom: 'backfill'`).
 *
 * What matters is what it must NOT touch: a draft, a cancelled movement, one that keeps its own already (booked since
 * the release), one a booking, an edit or a document's save takes meanwhile, an org outside the node's `orgFilter`.
 * And a second run is a no-op.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const ctx = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) => ({ db: db(), log, orgFilter })
const mv = (id: unknown) => db().collection('stockmovements').findOne({ _id: id as any }) as Promise<any>
const BOLT = [{ level: 'selling', price: 10 }, { level: 'Доставна цена', price: 6 }, { level: 'Цена на едро', price: 8 }]

async function seed() {
  const org = await createTestOrg()
  const other = await createTestOrg()
  const orgId = org._id as Types.ObjectId
  const tiers = [{ name: 'Цена на едро', percent: 0, finalPrice: 8, manualOverride: true }, { name: 'Доставна цена', percent: 0, finalPrice: 6, manualOverride: true }]
  const bolt = await createTestProduct(orgId, { name: 'Болт М8', sellingPrice: 10, priceTiers: tiers } as any)
  const nut = await createTestProduct(orgId, { name: 'Гайка М8', sellingPrice: 4, priceTiers: [] } as any)
  const theirs = await createTestProduct(other._id as Types.ObjectId, { name: 'Болт', sellingPrice: 3, priceTiers: [] } as any)
  const gone = new mongoose.Types.ObjectId()

  let n = 0
  const movement = async (over: Record<string, any>) => (await db().collection('stockmovements').insertOne({
    orgId, movementNumber: `SM-2026-${String(++n).padStart(5, '0')}`, type: 'receipt', status: 'completed',
    date: new Date('2026-11-20'), totalAmount: 0, createdBy: new mongoose.Types.ObjectId(), ...over,
  })).insertedId
  const line = (product: any, quantity = 1, extra: Record<string, any> = {}) => ({ _id: new mongoose.Types.ObjectId(), productId: product._id ?? product, quantity, unitCost: 5, totalCost: 5 * quantity, ...extra })

  const booked = await movement({ lines: [line(bolt, 2), line(nut, 1)] })
  const older = await movement({ status: 'confirmed', lines: [line(nut, 3)] })
  const edited = await movement({ revision: 2, lines: [line(bolt, 1)] })
  const orphan = await movement({ lines: [line(gone, 1), line(gone, 1, { prices: [{ level: 'selling', price: 2 }] })] })
  const empty = await movement({ lines: [] })
  const since = await movement({ pricesAt: new Date('2026-12-09'), pricesFrom: 'booking', lines: [line(bolt, 1, { prices: [{ level: 'selling', price: 99 }] })] })
  const draft = await movement({ status: 'draft', lines: [line(bolt, 1)] })
  const cancelled = await movement({ status: 'cancelled', lines: [line(bolt, 1)] })
  const foreign = await movement({ orgId: other._id, lines: [line(theirs, 1)] })
  return { org, other, bolt, nut, booked, older, edited, orphan, empty, since, draft, cancelled, foreign }
}

describe('0029-movement-price-snapshot', () => {
  it('every booked movement without prices takes the catalogue\'s, and nothing else is touched', async () => {
    const s = await seed()
    const logged: string[] = []
    const before = Date.now()
    await movementPriceSnapshot.up(ctx({}, m => logged.push(m)))

    const m = await mv(s.booked)
    expect(m.lines.map((l: any) => l.prices)).toEqual([BOLT, [{ level: 'selling', price: 4 }]])
    expect(m.pricesFrom).toBe('backfill')
    expect(m.pricesAt.getTime()).toBeGreaterThanOrEqual(before - 1000)
    // The older status a booked movement may carry, and an edited one (as its revision stood).
    expect((await mv(s.older)).lines[0].prices).toEqual([{ level: 'selling', price: 4 }])
    expect((await mv(s.edited)).lines[0].prices).toEqual(BOLT)
    // An article the catalogue no longer holds: what its line held, else none.
    expect((await mv(s.orphan)).lines.map((l: any) => l.prices)).toEqual([[], [{ level: 'selling', price: 2 }]])
    expect((await mv(s.empty)).pricesFrom).toBe('backfill')
    // One run, one moment.
    expect((await mv(s.older)).pricesAt.getTime()).toBe(m.pricesAt.getTime())
    // The rest of a line is as it was.
    expect(m.lines[0]).toMatchObject({ quantity: 2, unitCost: 5, totalCost: 10 })

    // Kept already, a draft, a cancelled one: as they were.
    const since = await mv(s.since)
    expect([since.pricesFrom, since.pricesAt.toISOString(), since.lines[0].prices]).toEqual(['booking', '2026-12-09T00:00:00.000Z', [{ level: 'selling', price: 99 }]])
    for (const id of [s.draft, s.cancelled]) {
      const x = await mv(id)
      expect([x.pricesAt, x.pricesFrom, x.lines[0].prices]).toEqual([undefined, undefined, undefined])
    }
    // The other org's, from its own catalogue.
    expect((await mv(s.foreign)).lines[0].prices).toEqual([{ level: 'selling', price: 3 }])

    expect(logged).toContain(`${s.org.slug}: 5 booked movement(s) take their articles' prices (6 line(s), 3 article(s)); 1 keep their own`)
    expect(logged).toContain(`${s.org.slug}: 5 of 5 movement(s) took their articles' prices (6 line(s); 3 article read(s) over the batches)`)
    expect(logged.at(-1)).toMatch(/^movements that took their articles' prices as of \d{4}-\d\d-\d\dT[\d:.]+Z: 6 of 6$/)

    // A second run finds nothing, and changes nothing.
    const again: string[] = []
    await movementPriceSnapshot.up(ctx({}, x => again.push(x)))
    expect(again).toHaveLength(1)
    expect(again[0]).toMatch(/: 0 of 0$/)
    expect((await mv(s.booked)).pricesAt.getTime()).toBe(m.pricesAt.getTime())
    expect(await movementPriceSnapshot.preview!(ctx())).toEqual(['nothing to change'])
  }, 60_000)

  it('the dry run counts per org, and writes nothing', async () => {
    const s = await seed()
    const lines = await movementPriceSnapshot.preview!(ctx())
    expect(lines).toHaveLength(2)
    expect(lines).toEqual(expect.arrayContaining([
      `${s.org.slug}: 5 booked movement(s) take their articles' prices (6 line(s), 3 article(s)); 1 keep their own`,
      `${s.other.slug}: 1 booked movement(s) take their articles' prices (1 line(s), 1 article(s)); 0 keep their own`,
    ]))
    expect((await mv(s.booked)).pricesAt).toBeUndefined()
    expect((await mv(s.booked)).lines[0].prices).toBeUndefined()
  }, 60_000)

  it('touches only the orgs of this node', async () => {
    const s = await seed()
    await movementPriceSnapshot.up(ctx({ orgId: s.other._id }))
    expect((await mv(s.booked)).pricesAt).toBeUndefined()
    expect((await mv(s.foreign)).pricesFrom).toBe('backfill')
    await movementPriceSnapshot.up(ctx({ orgId: s.org._id }))
    expect((await mv(s.booked)).pricesFrom).toBe('backfill')
  }, 60_000)

  it('a movement that took its prices, or was edited, since its batch read it is left as that made it', async () => {
    const s = await seed()
    // Between the batch's read and its write: a document's save took the prices, and an edit raised a revision.
    const coll = db().collection('stockmovements')
    const real = coll.updateOne.bind(coll)
    const spy = (db() as any).collection
    let fired = false
    ;(db() as any).collection = (name: string, ...rest: any[]) => {
      const c = spy.call(db(), name, ...rest)
      if (name !== 'stockmovements' || fired) return c
      const bulk = c.bulkWrite.bind(c)
      c.bulkWrite = async (ops: any[], o: any) => {
        fired = true
        await real({ _id: s.booked }, { $set: { pricesAt: new Date('2026-12-10T09:00:00Z'), pricesFrom: 'document', 'lines.0.prices': [{ level: 'selling', price: 11 }] } })
        await real({ _id: s.edited }, { $set: { revision: 3 } })
        return bulk(ops, o)
      }
      return c
    }
    const logged: string[] = []
    try {
      await movementPriceSnapshot.up(ctx({}, m => logged.push(m)))
    } finally {
      ;(db() as any).collection = spy
    }
    expect(fired).toBe(true)
    const booked = await mv(s.booked)
    expect([booked.pricesFrom, booked.pricesAt.toISOString(), booked.lines[0].prices]).toEqual(['document', '2026-12-10T09:00:00.000Z', [{ level: 'selling', price: 11 }]])
    expect(booked.lines[1].prices).toBeUndefined()
    const edited = await mv(s.edited)
    expect([edited.pricesAt, edited.lines[0].prices]).toEqual([undefined, undefined])
    expect(logged).toContain(`${s.org.slug}: 3 of 5 movement(s) took their articles' prices (6 line(s); 3 article read(s) over the batches)`)
    // The next run takes the edited one, as the release before left it.
    await movementPriceSnapshot.up(ctx())
    expect((await mv(s.edited)).pricesFrom).toBe('backfill')
    expect((await mv(s.booked)).pricesFrom).toBe('document')
  }, 60_000)

  it('an org with more movements than a batch is taken whole, a batch at a time', async () => {
    const org = await createTestOrg()
    const orgId = org._id as Types.ObjectId
    const products = await Promise.all([1, 2, 3].map(i => createTestProduct(orgId, { name: `Артикул ${i}`, sellingPrice: i, priceTiers: [] } as any)))
    const docs = Array.from({ length: 1_100 }, (_, i) => ({
      orgId, movementNumber: `SM-2026-${String(i + 1).padStart(5, '0')}`, type: 'receipt', status: 'completed', date: new Date('2026-11-20'),
      totalAmount: 0, createdBy: new mongoose.Types.ObjectId(),
      lines: [{ productId: products[i % 3]._id, quantity: 1, unitCost: 1, totalCost: 1 }],
    }))
    await db().collection('stockmovements').insertMany(docs)
    const logged: string[] = []
    await movementPriceSnapshot.up(ctx({}, m => logged.push(m)))
    expect(await db().collection('stockmovements').countDocuments({ orgId, pricesFrom: 'backfill' })).toBe(1_100)
    // The 1100th sells the second article (1099 % 3).
    const last = await db().collection('stockmovements').findOne({ orgId, movementNumber: 'SM-2026-01100' }) as any
    expect(last.lines[0].prices).toEqual([{ level: 'selling', price: 2 }])
    // Three batches, each reading the three articles it names.
    expect(logged).toContain(`${org.slug}: 1100 of 1100 movement(s) took their articles' prices (1100 line(s); 9 article read(s) over the batches)`)
  }, 120_000)
})
