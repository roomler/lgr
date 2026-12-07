import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestProduct } from '../helpers/factories'
import { Product } from 'db/models'
import { SEARCH_FIELD_SEPARATOR } from 'db/plugins/search-field'
import { buildProductSearchFilter } from 'services/biz/search.utils'
import { importProductCodes, importReport } from '../../../../scripts/import-product-codes'

/**
 * `scripts/import-product-codes.ts` against a real database: the codes of a PlusMinus stock snapshot onto the org's
 * articles, matched by name. A dry run writes nothing; a run sets the code with its search mirror; a second run is a
 * no-op; a different code an article holds is kept unless `overwrite`; an ambiguous name is written nowhere; another
 * org and a deactivated article are left alone. Every article name here is invented.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

/** A snapshot as `pull-plusminus-api` writes one: one object, `<GROUP>:<name>` keys, a code on some `СТОКИ:` rows. */
const SNAPSHOT = {
  'Тестов склад': {
    'СТОКИ:0001 ТЕСТОВ БОЛТ М8Х20': { code: '000101', measure: 'бр.', quantity: '12' },
    'СТОКИ:0002 ТЕСТОВА ГАЙКА М8': { code: '000202', measure: 'бр.' },
    'СТОКИ:0003 ТЕСТОВА ШАЙБА М10': { code: '4006381333931', measure: 'бр.' },
    'СТОКИ:0004 ТЕСТОВ ДЮБЕЛ 8Х40': { code: '000404', measure: 'бр.' },
    'СТОКИ:КОМПЛЕКТ:0005 ТЕСТОВ ВИНТ 1/2"': { code: '000505', measure: 'бр.' },
    'СТОКИ:0006 ТЕСТОВА СКОБА': { code: '000606', measure: 'бр.' },
    'СТОКИ:0006  ТЕСТОВА СКОБА': { measure: 'бр.' },
    'СТОКИ:0007 ТЕСТОВО СВРЕДЛО': { code: '000707', measure: 'бр.' },
    'СТОКИ:0008 НЯМА ГО В LGR': { code: '000808', measure: 'бр.' },
    'СТОКИ:0009 ТЕСТОВ АНКЕР': { measure: 'бр.' },
    'УСЛУГИ:ТЕСТОВО РЯЗАНЕ': { measure: 'бр.' },
  },
}

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const make = (sku: string, name: string, extra: Record<string, unknown> = {}) => createTestProduct(org._id, { sku, name, ...extra } as any)
  const a = {
    bolt: await make('T-1', '0001 ТЕСТОВ БОЛТ М8Х20'),
    nut: await make('T-2', '0002  тестова гайка м8'),
    washer: await make('T-3', '0003 ТЕСТОВА ШАЙБА М10', { code: '9999' }),
    // Two articles under one name, spelled the same: the code cannot tell them apart.
    dowel1: await make('T-4A', '0004 ТЕСТОВ ДЮБЕЛ 8Х40'),
    dowel2: await make('T-4B', '0004 ТЕСТОВ ДЮБЕЛ 8Х40'),
    screw: await make('T-5', '0005 ТЕСТОВ ВИНТ 1/2'),
    // Named by two entries of the snapshot (one with a code, one without).
    clamp: await make('T-6', '0006 ТЕСТОВА СКОБА'),
    drill: await make('T-7', '0007 ТЕСТОВО СВРЕДЛО', { isActive: false }),
    anchor: await make('T-9', '0009 ТЕСТОВ АНКЕР'),
  }
  const stored = async (p: { _id: unknown }): Promise<any> => Product.findById(p._id).lean().exec()
  return { org, orgId, a, stored }
}

describe('import-product-codes', () => {
  it('a dry run counts and writes nothing', async () => {
    const w = await world()
    const before = await Product.find({ orgId: w.org._id }).sort({ _id: 1 }).lean().exec()
    const res = await importProductCodes(w.orgId, SNAPSHOT)
    expect(res.plan.counts).toEqual({
      entries: 11, withCode: 8, refused: 0,
      // bolt, nut, screw (the looser key), and the washer whose different code is kept.
      matched: 4, alreadyEqual: 0, toSet: 3, toChange: 1,
      // the two dowels; the clamp named twice.
      ambiguous: 2,
      // the article LGR lacks, and the drill, deactivated and so not matched.
      unmatched: 2,
    })
    expect({ products: res.products, inactiveLeftOut: res.inactiveLeftOut, written: res.written }).toEqual({ products: 8, inactiveLeftOut: 1, written: 0 })
    expect(await Product.find({ orgId: w.org._id }).sort({ _id: 1 }).lean().exec()).toEqual(before)
  }, 60_000)

  it('a run sets each code with its mirror, so the search finds the article by it; a second run writes nothing', async () => {
    const w = await world()
    const res = await importProductCodes(w.orgId, SNAPSHOT, { execute: true })
    expect(res.written).toBe(3)
    const bolt = await w.stored(w.a.bolt)
    expect([bolt.code, bolt.codeLower]).toEqual(['000101', '000101'])
    expect(bolt.searchLower.endsWith(`${SEARCH_FIELD_SEPARATOR}000101`)).toBe(true)
    expect((await w.stored(w.a.nut)).code).toBe('000202')
    expect((await w.stored(w.a.screw)).code).toBe('000505')
    const found = await Product.find({ orgId: w.org._id, ...buildProductSearchFilter('000505') }, { sku: 1 }).lean().exec()
    expect(found.map((p: any) => p.sku)).toEqual(['T-5'])

    // Never written: a different code, the ambiguous ones, the deactivated one, an article without an entry's code.
    expect((await w.stored(w.a.washer)).code).toBe('9999')
    for (const p of [w.a.dowel1, w.a.dowel2, w.a.clamp, w.a.drill, w.a.anchor]) expect((await w.stored(p)).code).toBeUndefined()

    const again = await importProductCodes(w.orgId, SNAPSHOT, { execute: true })
    expect(again.plan.counts).toMatchObject({ matched: 4, alreadyEqual: 3, toSet: 0, toChange: 1 })
    expect([again.plan.writes.length, again.written]).toEqual([0, 0])
  }, 60_000)

  it('replaces a different code only with overwrite', async () => {
    const w = await world()
    const res = await importProductCodes(w.orgId, SNAPSHOT, { execute: true, overwrite: true })
    expect(res.written).toBe(4)
    const washer = await w.stored(w.a.washer)
    expect([washer.code, washer.codeLower]).toEqual(['4006381333931', '4006381333931'])
    expect(res.plan.writes.find((x) => String(x.product._id) === String(w.a.washer._id))?.from).toBe('9999')
  }, 60_000)

  it('keeps a code somebody saved after the run read the article: the write names the code it read', async () => {
    const w = await world()
    // Somebody gives the nut a code between the run's read and its write.
    const model = Product as any
    const bulkWrite = model.bulkWrite
    model.bulkWrite = async function (this: any, ops: any[], options?: any) {
      await Product.collection.updateOne({ _id: w.a.nut._id }, { $set: { code: 'BY-HAND', codeLower: 'by-hand' } })
      return bulkWrite.call(this, ops, options)
    }
    let res
    try {
      res = await importProductCodes(w.orgId, SNAPSHOT, { execute: true })
    } finally {
      model.bulkWrite = bulkWrite
    }
    expect([res.plan.writes.length, res.written]).toEqual([3, 2])
    expect((await w.stored(w.a.nut)).code).toBe('BY-HAND')
    expect((await w.stored(w.a.bolt)).code).toBe('000101')
  }, 60_000)

  it('keeps a code the article already holds, and counts it', async () => {
    const w = await world()
    await Product.updateOne({ _id: w.a.nut._id }, { $set: { code: 'BY-HAND' } }).exec()
    const res = await importProductCodes(w.orgId, SNAPSHOT, { execute: true })
    expect(res.plan.kept.map((k) => [k.product.sku, k.from, k.to])).toContainEqual(['T-2', 'BY-HAND', '000202'])
    expect((await w.stored(w.a.nut)).code).toBe('BY-HAND')
  }, 60_000)

  it('matches a deactivated article only when asked to', async () => {
    const w = await world()
    const res = await importProductCodes(w.orgId, SNAPSHOT, { execute: true, includeInactive: true })
    expect(res.inactiveLeftOut).toBe(0)
    expect(res.plan.counts).toMatchObject({ matched: 5, toSet: 4, unmatched: 1 })
    expect((await w.stored(w.a.drill)).code).toBe('000707')
  }, 60_000)

  it('leaves another org\'s articles alone, though they carry the same names', async () => {
    const w = await world()
    const other = await createTestOrg()
    const twin = await createTestProduct(other._id, { sku: 'O-1', name: '0001 ТЕСТОВ БОЛТ М8Х20' } as any)
    await importProductCodes(w.orgId, SNAPSHOT, { execute: true })
    const kept: any = await Product.findById(twin._id).lean().exec()
    expect([kept.code, kept.codeLower]).toEqual([undefined, undefined])
    expect((await w.stored(w.a.bolt)).code).toBe('000101')
  }, 60_000)

  it('reports what it did, by article, and the entries it could not place', async () => {
    const w = await world()
    const res = await importProductCodes(w.orgId, SNAPSHOT)
    const report = importReport(res, { org: 'test' })
    expect(report.counts).toEqual(res.plan.counts)
    expect(report.writes.map((x: any) => [x.sku, x.from, x.to])).toEqual([['T-1', null, '000101'], ['T-2', null, '000202'], ['T-5', null, '000505']])
    expect(report.kept.map((x: any) => [x.sku, x.from, x.to])).toEqual([['T-3', '9999', '4006381333931']])
    expect(report.ambiguous.map((a: any) => [a.reason, a.products.map((p: any) => p.sku).sort()])).toEqual([
      ['several_products', ['T-4A', 'T-4B']],
      ['several_entries', ['T-6']],
    ])
    expect(report.unmatched.map((e: any) => e.code).sort()).toEqual(['000707', '000808'])
    expect(JSON.parse(JSON.stringify(report))).toEqual(report)
  }, 60_000)
})
