import { Product } from 'db/models'
import { mongoose } from 'db/connection'
import type { BaseEntity, Filter, IBatchRepository, PageResult, Projection } from 'dal'
import { pageUnderCeiling } from 'config/list-rows'
import { loadInOrder, pageOf } from './sorted-page.js'

/**
 * The Stock levels list by its article's name (owner, 2026-12-08: the list's default), one page.
 *
 * A level carries no name. Ordering the levels by a name looked up for each, as the Movements list orders by the
 * names its movements point at (`findPageSortedBy`), reads every level the filter keeps and the article of each:
 * 1.1 s a page at shop-year size (46 100 levels, measured 2026-12-08), where the list read a page off an index in
 * 1 ms (FR-30.1). So the order is read the other way round: the articles by name off `{ orgId, name }`, then each
 * one's levels in the filter off `{ orgId, productId, warehouseId }`, until the page is full. A page reads about as
 * many articles as it shows rows, and more only for articles with no level in the filter. A deep page reads the
 * articles before it, a chunk at a time.
 *
 * `filter` is the list's own: `orgId`, a `warehouseId`, and the articles a search, a category, tags or "low stock"
 * kept (`productId`: one id, or `$in`). It refuses anything else rather than leave it out of the order.
 *
 * One article's levels come together, in their warehouse's id order. Articles of the same name come in the index's
 * order, which is the order they were made in (by id when the filter names the articles), reversed Z to A. A level
 * whose article is gone comes last in either direction, as a row without a sort key does in `findPageSortedBy`.
 * FR-30.8: "All" is `LIST_CEILING` rows, unless the caller reads every row on purpose (`unbounded`).
 */
export async function findStockLevelPageByName<T extends BaseEntity>(
  repo: IBatchRepository<T>,
  filter: Filter<T>,
  order: 1 | -1,
  page: number,
  size: number,
  select?: Projection,
  unbounded = false,
): Promise<PageResult<T>> {
  const { take, asked } = pageUnderCeiling(size, unbounded)
  if (asked === Infinity) page = 0
  const [ids, total] = await Promise.all([
    levelIdsByName(repo, filter as Record<string, unknown>, order, page * (take === Infinity ? 0 : take), take),
    repo.count(filter),
  ])
  return pageOf(await loadInOrder(repo, ids, select), total, page, take, asked)
}

/** A level with its article's name, as the list answers it. */
interface NamedLevel { id?: string; _id?: string; productId?: unknown; warehouseId?: unknown; productName: string }

/**
 * The same order for levels already read with their article's name: the count form's lean read of a whole warehouse
 * (FR-30.8), which reads every level and the article of each anyway.
 */
export function byArticleName(order: 1 | -1): (a: NamedLevel, b: NamedLevel) => number {
  return (a, b) =>
    Number(!a.productName) - Number(!b.productName)
    || (compare(a.productName, b.productName) || compare(String(a.productId ?? ''), String(b.productId ?? ''))) * order
    || compare(String(a.warehouseId ?? ''), String(b.warehouseId ?? ''))
    || compare(String(a.id ?? a._id ?? ''), String(b.id ?? b._id ?? ''))
}

/** How many articles one read of levels names at most. */
const CHUNK = 1000

interface Level { id: string; productId?: unknown; warehouseId?: unknown }

/** Code-unit order, which is how the database orders strings without a collation. */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byWarehouse = (a: Level, b: Level) => compare(String(a.warehouseId ?? ''), String(b.warehouseId ?? '')) || compare(a.id, b.id)

/** The articles a filter names: one id, or `$in`. */
function namedArticles(articles: unknown): string[] {
  if (typeof articles === 'string' || articles instanceof mongoose.Types.ObjectId) return [String(articles)]
  const ids = (articles as { $in?: unknown } | null)?.$in
  if (Array.isArray(ids) && Object.keys(articles as object).length === 1) return ids.map(String)
  throw new Error('The stock levels\' order by name takes the articles as one id or `$in`')
}

/** The ids of the levels from `skip` on, `take` of them at most, in the order above. */
async function levelIdsByName<T extends BaseEntity>(
  repo: IBatchRepository<T>,
  filter: Record<string, unknown>,
  order: 1 | -1,
  skip: number,
  take: number,
): Promise<string[]> {
  const { productId: articles, ...scope } = filter
  for (const key of Object.keys(scope)) {
    if (key !== 'orgId' && key !== 'warehouseId') throw new Error(`The stock levels' order by name does not apply the filter's \`${key}\``)
  }
  const out: string[] = []
  let toSkip = skip
  const place = (id: string): boolean => {
    if (toSkip > 0) toSkip--
    else out.push(id)
    return out.length < take
  }

  /** The filter's levels of these articles (in the order given) onto the page. False once it is full. */
  async function add(ids: string[]): Promise<boolean> {
    if (!ids.length) return out.length < take
    const levels = (await repo.findMany({ ...scope, productId: { $in: ids } } as unknown as Filter<T>, {}, { select: ['productId', 'warehouseId'] })) as unknown as Level[]
    const byArticle = new Map<string, Level[]>()
    for (const level of levels) {
      const group = byArticle.get(String(level.productId))
      if (group) group.push(level)
      else byArticle.set(String(level.productId), [level])
    }
    for (const id of ids) {
      for (const level of (byArticle.get(id) ?? []).sort(byWarehouse)) if (!place(level.id)) return false
    }
    return true
  }

  /** The filter's levels whose article is gone (no article of the organization has the id), by id. */
  async function gone(productId: Record<string, string[]>): Promise<void> {
    const levels = (await repo.findMany({ ...scope, productId } as Filter<T>, {}, { select: ['_id'] })) as unknown as Level[]
    for (const level of levels.sort((a, b) => compare(a.id, b.id))) if (!place(level.id)) return
  }

  if (articles !== undefined) {
    // The filter names the articles: their names are read and ordered here. A search keeps a few hundred.
    const named = namedArticles(articles)
    const found = named.length ? await Product.find({ orgId: scope.orgId, _id: { $in: named } }, { name: 1 }).lean().exec() : []
    const ordered = found
      .map((p) => ({ id: String(p._id), name: String(p.name ?? '') }))
      .sort((a, b) => (compare(a.name, b.name) || compare(a.id, b.id)) * order)
      .map((p) => p.id)
    for (let i = 0; i < ordered.length; i += CHUNK) {
      if (!(await add(ordered.slice(i, i + CHUNK)))) return out
    }
    const known = new Set(ordered)
    const missing = named.filter((id) => !known.has(id))
    if (missing.length) await gone({ $in: missing })
    return out
  }

  // Every article of the organization, by name off `{ orgId, name }`: first as many as the page reaches, then, while
  // articles with no level in the filter leave it short, the next ones a chunk at a time.
  const byName = () => Product.find({ orgId: scope.orgId }, { _id: 1 }).sort({ name: order })
  const reach = Math.min(skip + take, CHUNK)
  const seen = (await byName().limit(reach).lean().exec()).map((p) => String(p._id))
  if (!(await add(seen))) return out
  if (seen.length === reach) {
    const cursor = byName().skip(reach).batchSize(CHUNK).lean().cursor()
    try {
      let chunk: string[] = []
      for await (const p of cursor) {
        chunk.push(String(p._id))
        if (chunk.length < CHUNK) continue
        seen.push(...chunk)
        if (!(await add(chunk))) return out
        chunk = []
      }
      seen.push(...chunk)
      if (!(await add(chunk))) return out
    } finally {
      await cursor.close()
    }
  }
  // Every article was read and the page is not full.
  await gone({ $nin: seen })
  return out
}
