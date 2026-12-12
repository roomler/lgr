import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { setupTestDB, teardownTestDB } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { mongoose } from 'db/connection'
import { Product, StockLevel } from 'db/models'
import { getRepos } from 'services/context'
import { LIST_CEILING } from 'config/list-rows'
import { byArticleName, findStockLevelPageByName } from 'services/biz/stock-level-order'

/**
 * Owner, 2026-12-08: the Stock levels list opens by its article's name (`services/biz/stock-level-order`). The rules a
 * page keeps, in an organization with more articles than one read takes (1 000), so the deep pages read them in
 * chunks: every level once, by its article's name, an article's levels together, the levels whose article is gone
 * last, and a filter that names the articles (a search). `list-plans.flow.test.ts` holds the route to a page's reads.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const oid = () => new mongoose.Types.ObjectId()
const ARTICLES = 1_250
const org = oid()
const orgId = String(org)
const [w1, w2] = [oid(), oid()]
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Every level of ours: its id, its article and warehouse, and the article's name ('' when the article is gone). */
let levels: Array<{ id: string; productId: string; warehouseId: string; name: string }> = []
let articleIds: string[] = []
const gone = [oid(), oid(), oid()]

beforeAll(async () => {
  await setupTestDB()
  // Names in an order that is not the order they were made in, and articles that share a name.
  const name = (i: number) => (i % 500 === 7 || i % 500 === 8 ? `Близнак ${i % 2}` : `Артикул ${String((i * 7919) % ARTICLES).padStart(4, '0')}`)
  const articles = Array.from({ length: ARTICLES }, (_, i) => ({
    _id: oid(), orgId: org, sku: `SL-${i}`, name: name(i), type: 'goods', unit: 'pcs', isActive: true, priceTiers: [], tags: [],
  }))
  // Another organization's articles, which would come first by name.
  const theirs = Array.from({ length: 5 }, (_, i) => ({ _id: oid(), orgId: oid(), sku: `X-${i}`, name: `А ${i}`, type: 'goods', unit: 'pcs', priceTiers: [], tags: [] }))
  await Product.collection.insertMany([...articles, ...theirs] as any[])
  articleIds = articles.map((a) => String(a._id))

  // One warehouse, the other, or both; one article in ten has no level at all.
  const rows: any[] = []
  articles.forEach((a, i) => {
    if (i % 10 === 5) return
    if (i % 3 !== 1) rows.push({ _id: oid(), orgId: org, productId: a._id, warehouseId: w1, quantity: i % 7 })
    if (i % 3 !== 0) rows.push({ _id: oid(), orgId: org, productId: a._id, warehouseId: w2, quantity: i % 5 })
  })
  for (const p of gone) rows.push({ _id: oid(), orgId: org, productId: p, warehouseId: w1, quantity: 1 })
  rows.push(...theirs.map((p) => ({ _id: oid(), orgId: p.orgId, productId: p._id, warehouseId: w1, quantity: 1 })))
  await StockLevel.collection.insertMany(rows)

  const names = new Map(articles.map((a) => [String(a._id), a.name]))
  levels = rows.filter((r) => String(r.orgId) === orgId).map((r) => ({
    id: String(r._id), productId: String(r.productId), warehouseId: String(r.warehouseId), name: names.get(String(r.productId)) ?? '',
  }))
}, 120_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

/** The order expected: the article's name (twins in the order they were made in), the warehouse; orphans last, by id. */
function expected(rows: typeof levels, order: 1 | -1): string[] {
  const made = new Map(articleIds.map((id, i) => [id, i]))
  return [...rows]
    .sort((a, b) => Number(!a.name) - Number(!b.name)
      || (cmp(a.name, b.name) || (made.get(a.productId) ?? 0) - (made.get(b.productId) ?? 0)) * order
      || cmp(a.warehouseId, b.warehouseId)
      || cmp(a.id, b.id))
    .map((l) => l.id)
}

/** Every page of `size` from the first, as a client pages: the ids in order, and the totals each page said. */
async function walk(filter: Record<string, unknown>, order: 1 | -1, size: number): Promise<{ ids: string[]; totals: number[] }> {
  const ids: string[] = []
  const totals: number[] = []
  for (let page = 0; page < 100; page++) {
    const result = await findStockLevelPageByName(getRepos().stockLevels, filter as any, order, page, size)
    totals.push(result.total)
    if (!result.items.length) break
    ids.push(...result.items.map((l: any) => String(l.id)))
  }
  return { ids, totals }
}

describe('Stock levels by the article\'s name, page after page (owner, 2026-12-08)', () => {
  it('A to Z: every level once, an article\'s levels together, the levels whose article is gone last', async () => {
    const { ids, totals } = await walk({ orgId }, 1, 100)
    expect(levels.length).toBeGreaterThan(1_000)
    expect(ids).toEqual(expected(levels, 1))
    expect(new Set(totals)).toEqual(new Set([levels.length]))
    expect(ids.slice(-gone.length).every((id) => levels.find((l) => l.id === id)!.name === '')).toBe(true)
  })

  it('Z to A', async () => {
    expect((await walk({ orgId }, -1, 100)).ids).toEqual(expected(levels, -1))
  })

  it('in one warehouse, a page of ten deep in the list', async () => {
    const inW2 = levels.filter((l) => l.warehouseId === String(w2))
    const all = expected(inW2, 1)
    for (const page of [0, 1, 60, Math.floor((all.length - 1) / 10)]) {
      const result = await findStockLevelPageByName(getRepos().stockLevels, { orgId, warehouseId: String(w2) } as any, 1, page, 10)
      expect({ page, ids: result.items.map((l: any) => String(l.id)), total: result.total })
        .toEqual({ page, ids: all.slice(page * 10, page * 10 + 10), total: inW2.length })
    }
  })

  it('a filter that names the articles (a search): by their names, an id of no article last', async () => {
    const named = [articleIds[3]!, articleIds[507]!, articleIds[7]!, articleIds[1_000]!, articleIds[5]!]
    const filter = { orgId, productId: { $in: [...named, String(gone[0])] } }
    const kept = levels.filter((l) => named.includes(l.productId) || l.productId === String(gone[0]))
    const result = await findStockLevelPageByName(getRepos().stockLevels, filter as any, 1, 0, 50)
    expect({ ids: result.items.map((l: any) => String(l.id)), total: result.total }).toEqual({ ids: expected(kept, 1), total: kept.length })
    // One article, as `productId=` names it.
    const one = await findStockLevelPageByName(getRepos().stockLevels, { orgId, productId: articleIds[2] } as any, 1, 0, 10)
    expect(one.items.map((l: any) => String(l.id))).toEqual(expected(levels.filter((l) => l.productId === articleIds[2]), 1))
  })

  it('"All" is the ceiling, unless the caller reads every row', async () => {
    const all = await findStockLevelPageByName(getRepos().stockLevels, { orgId } as any, 1, 0, 0)
    expect({ rows: all.items.length, truncated: all.truncated, total: all.total }).toEqual({ rows: LIST_CEILING, truncated: true, total: levels.length })
    expect(all.items.map((l: any) => String(l.id))).toEqual(expected(levels, 1).slice(0, LIST_CEILING))
    const every = await findStockLevelPageByName(getRepos().stockLevels, { orgId } as any, 1, 0, 0, undefined, true)
    expect(every.items.map((l: any) => String(l.id))).toEqual(expected(levels, 1))
  })

  it('refuses a filter it would not apply, rather than leave it out', async () => {
    const err = await captureRejection(findStockLevelPageByName(getRepos().stockLevels, { orgId, quantity: { $gt: 0 } } as any, 1, 0, 10))
    expect(String(err?.message)).toContain('quantity')
  })

  it('the count form\'s lean read, put in order once it has its names, keeps the same order', () => {
    const rows = levels.map((l) => ({ ...l, productName: l.name }))
    expect([...rows].sort(byArticleName(1)).map((l) => l.id)).toEqual(expected(levels, 1))
    // Z to A, the levels whose article is gone still last.
    expect([...rows].sort(byArticleName(-1)).slice(-gone.length).every((l) => l.productName === '')).toBe(true)
  })
})
