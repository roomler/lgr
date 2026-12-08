import type { Filter, IBatchRepository, IProduct } from 'dal'
import { getRepos } from '../context.js'
import { buildProductSearchFilter } from './search.utils.js'

/**
 * The Products list's filters — its search (`buildProductSearchFilter`: name, SKU, barcode, …,
 * Latin/Cyrillic look-alikes as one letter), category, type, tags and status — as one product
 * query. The Movements list finds its documents by the same filters, applied to the articles
 * their lines carry, so a search finds the same articles on both pages.
 *
 * Which warehouse holds them is not here: on the Products list that is a stock question, and a
 * movement names its warehouses itself.
 */
export interface ProductListQuery {
  search?: string
  category?: string
  type?: string
  /** Any of these tags: a CSV string, or the repeated query parameter's array. */
  tags?: string | string[]
  /** FR-22.48: 'true' = active, 'false' = deactivated, anything else = both. */
  isActive?: string
  /**
   * FR-28.10: per keyword of `search`, the articles whose RECORDED supplier code matches it
   * (`findProductIdsBySupplierCode`). Only the caller who may see supplier data passes them.
   */
  supplierCodeIds?: string[][]
  /** FR-30.11: every article of the org carries the search field (`productSearchFieldComplete`): the search reads it alone. */
  searchComplete?: boolean
}

export function buildProductListFilter(orgId: string, q: ProductListQuery): Record<string, any> {
  const filter: Record<string, any> = { orgId }
  if (q.category) filter.category = q.category
  if (q.type) filter.type = q.type
  if (q.search) Object.assign(filter, buildProductSearchFilter(q.search, { alsoIds: q.supplierCodeIds, complete: q.searchComplete }))
  if (q.tags) {
    const tagList = Array.isArray(q.tags) ? q.tags : q.tags.split(',')
    filter.tags = { $in: tagList }
  }
  // "Active" is `$ne: false`, not `true`: a product saved before the field existed has none, and
  // has always been listed as active.
  if (q.isActive === 'true') filter.isActive = { $ne: false }
  else if (q.isActive === 'false') filter.isActive = false
  return filter
}

/** True when the query narrows the articles at all (the org alone does not). */
export function hasProductListFilter(q: ProductListQuery): boolean {
  return !!(q.search || q.category || q.type || q.tags?.length || q.isActive === 'true' || q.isActive === 'false')
}

/** The ids of every article the filter finds; ids only, since an org holds tens of thousands. */
export async function productIdsMatching(products: IBatchRepository<IProduct>, filter: Record<string, any>): Promise<string[]> {
  const rows = await products.aggregate<{ _id: unknown }>([{ $match: filter as Filter<IProduct> }, { $project: { _id: 1 } }] as any)
  return rows.map((r) => String(r._id))
}

/**
 * Owner, 2026-12-07: the articles a document list finds its documents by, as the Movements list finds its movements —
 * the Products list's search (`productSearch`: every keyword must match) and articles picked by id (`productId`,
 * comma-separated), the one narrowing the other. Null when the list asks for neither; an empty list finds nothing.
 *
 * Owner, 2026-12-08: and the articles of one category (`productCategory`, the Products list's category filter), the
 * one way a list finds them by category: the typed search never matches a category. With the search too, an article
 * must satisfy both.
 */
export async function productIdsForList(
  orgId: string,
  query: { productSearch?: unknown; productCategory?: unknown; productId?: unknown },
): Promise<string[] | null> {
  let ids: string[] | null = typeof query.productId === 'string' && query.productId.trim()
    ? query.productId.split(',').map(id => id.trim()).filter(id => /^[0-9a-f]{24}$/i.test(id))
    : null
  const search = typeof query.productSearch === 'string' ? query.productSearch.trim() : ''
  const category = listProductCategory(query.productCategory)
  if (search || category) {
    const matching = new Set(await productIdsMatching(getRepos().products, buildProductListFilter(orgId, { search, category })))
    ids = ids ? ids.filter(id => matching.has(id)) : [...matching]
  }
  return ids
}

/**
 * A list's product category: a name, matched whole against the article's `category` as the Products list matches it
 * (so never trimmed: a stored name keeps its spaces). A blank one, or a parameter sent twice, is none.
 */
export function listProductCategory(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}
