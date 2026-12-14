import type { Filter, IProduct } from 'dal'
import { sortRefusal } from 'config/access'
import { LIST_SORTS, chooseListSort } from 'config/list-sorts'
import type { ProductExportRequest } from 'config/product-export'
import { getRepos } from '../context.js'
import { grantOf, type AccessCaller } from './access/evaluate.js'
import { resolveProductListFilter, type ProductListQuery } from './product-list-query.js'
import { orderedProductIdsByStockColumn, stockColumnForSortKey } from './product-stock-sort.js'
import { orderedProductIdsByTierPrice, tierForSortKey } from './product-tier-sort.js'

/**
 * Which articles the Products export carries, in which order (`config/product-export`): the list's own filter builder
 * and the list's own orders, read past the list's ceiling.
 *
 *   - `selected`: the ticked articles (`productIds`, this org's, active or not: a person may tick a deactivated one
 *     the Status filter shows) AND, when the person chose "all that match the filter", that filter's matches, which
 *     follow the filter's own Status — the union, as the order dialogs read a selection (FR-28.14,
 *     `orders-from-products.service#resolveSelection`), without their active-only rule: an export is a read;
 *   - `filter`: what `GET /warehouse/product` matches for the same query, every page;
 *   - `all`: every active article, as the list counts them with its default filter. The filter is not read.
 *
 * The order and the stock figures are how the list SHOWS its rows, for every scope: the request's `sortBy`/`sortOrder`
 * and `warehouseId`, else the filter's (`all` reads none), else the list's default and every warehouse. They select
 * nothing; a union is sorted as one list.
 *
 * Only the ids are read here, in order (a 25,000-article catalogue is 25,000 short strings): the count is known before
 * anything is rendered, and the rows are read in batches by whoever renders them.
 */

/** The list's query keys that page, which an export of every page ignores. */
const PAGING_KEYS = new Set(['page', 'size', 'count', 'fields'])

const OBJECT_ID = /^[0-9a-f]{24}$/i

/** The list answers these refusals itself, with the same body: a supplier filter, or a sort on a hidden price. */
export interface ExportRowsRefusal {
  statusCode: 403
  body: { code: 'capability_required'; capabilities: string[]; message: string }
}

export interface ExportRowIds {
  ids: string[]
  /** The warehouse the stock figures are of, or undefined for every warehouse. */
  warehouseId?: string
}

/**
 * The request as the route takes it: the contract's, its filter as a querystring or a JSON body carries the list's,
 * and `null` for "not given" where a grid's state may hold one (no sort, every warehouse).
 */
export type ProductExportInput = Omit<ProductExportRequest, 'filter' | 'sortBy' | 'sortOrder' | 'warehouseId'> & {
  filter?: Readonly<Record<string, unknown>> | null
  sortBy?: string | null
  sortOrder?: 'asc' | 'desc' | null
  warehouseId?: string | null
}

/** The request's filter as the list's querystring would carry it: strings (a tag list may be a list), no paging. */
export function listQueryOf(filter: Readonly<Record<string, unknown>> | null | undefined): ProductListQuery {
  const query: ProductListQuery = {}
  for (const [key, value] of Object.entries(filter ?? {})) {
    if (PAGING_KEYS.has(key) || value === undefined || value === null) continue
    if (Array.isArray(value)) query[key] = value.map(String)
    else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') query[key] = String(value)
  }
  return query
}

/** The ids a body names, well-formed and each once; anything else matches nothing. */
function idsOf(ids: readonly unknown[] | undefined): string[] {
  return [...new Set((ids ?? []).map((id) => String(id ?? '').trim().toLowerCase()).filter((id) => OBJECT_ID.test(id)))]
}

const given = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** How the list shows its rows: the request's, else the filter's (a sort travels as a pair). */
export function shownOf(
  req: Pick<ProductExportInput, 'sortBy' | 'sortOrder' | 'warehouseId'>,
  query: ProductListQuery,
): { sortBy?: string; sortOrder?: string; warehouseId?: string } {
  const own = given(req.sortBy) !== undefined
  return {
    sortBy: own ? given(req.sortBy) : given(query.sortBy),
    sortOrder: own ? given(req.sortOrder) : given(query.sortOrder),
    warehouseId: given(req.warehouseId) ?? given(query.warehouseId),
  }
}

export async function exportRowIds(
  orgId: string,
  req: Pick<ProductExportInput, 'scope' | 'productIds' | 'filter' | 'sortBy' | 'sortOrder' | 'warehouseId'>,
  user: AccessCaller | null | undefined,
): Promise<{ refusal: ExportRowsRefusal } | ExportRowIds> {
  // `filter` always reads one (none = the list unfiltered); `selected` only when it carries one; `all` never.
  const hasFilter = req.scope === 'filter' || (req.scope === 'selected' && !!req.filter && typeof req.filter === 'object')
  const query = hasFilter ? listQueryOf(req.filter) : {}
  const shown = shownOf(req, query)
  // FR-27.11.C.3: the order of the rows would give a hidden price away, as the list's would.
  const sorted = sortRefusal(grantOf(user), shown.sortBy)
  if (sorted) return { refusal: { statusCode: 403, body: sorted } }
  const scoped = shown.warehouseId ? { warehouseId: shown.warehouseId } : {}

  const union = await selectionFilter(
    orgId,
    req.scope === 'selected' ? req.productIds : undefined,
    req.scope === 'all' ? { isActive: 'true' } : hasFilter ? query : null,
    user,
  )
  if ('refusal' in union) return union
  if (!union.filter) return { ids: [], ...scoped }
  return { ids: await orderedIds(orgId, union.filter, shown), ...scoped }
}

/**
 * The articles a selection names, as ONE filter: the ticked ids (this org's, active or not) and, given a list query,
 * what the list's own builder matches for it (`resolveProductListFilter`, its Status included): the union. Null when it
 * names nothing. The export reads its scopes here, and so does Update Prices (#1224), which changes exactly the
 * articles an export of the same choice would carry.
 */
export async function selectionFilter(
  orgId: string,
  productIds: readonly unknown[] | undefined,
  query: ProductListQuery | null,
  user: AccessCaller | null | undefined,
): Promise<{ refusal: ExportRowsRefusal } | { filter: Filter<IProduct> | null }> {
  const parts: Filter<IProduct>[] = []
  const ticked = idsOf(productIds)
  if (ticked.length) parts.push({ orgId, id: { $in: ticked } } as Filter<IProduct>)
  if (query) {
    const resolved = await resolveProductListFilter(orgId, query, user)
    if (resolved.refusal) return { refusal: { statusCode: 403, body: { ...resolved.refusal.body, capabilities: [...resolved.refusal.body.capabilities] } } }
    parts.push(resolved.filter as Filter<IProduct>)
  }
  if (!parts.length) return { filter: null }
  return { filter: parts.length === 1 ? parts[0]! : ({ orgId, $or: parts } as Filter<IProduct>) }
}

/**
 * Every id the filter matches, in the list's order (`GET /warehouse/product`): a declared sort, a price tier's column
 * by the slot's price, a stock column by its figure (of the shown warehouse), else the list's default.
 */
async function orderedIds(orgId: string, filter: Filter<IProduct>, shown: ReturnType<typeof shownOf>): Promise<string[]> {
  const products = getRepos().products
  const chosen = chooseListSort('products', shown.sortBy, shown.sortOrder)
  const tier = tierForSortKey(chosen.key)
  if (tier) return orderedProductIdsByTierPrice(products, filter, tier, chosen.order)
  const stockColumn = stockColumnForSortKey(chosen.key)
  if (stockColumn) return orderedProductIdsByStockColumn(products, orgId, filter, stockColumn, shown.warehouseId, chosen.order)
  const plain = LIST_SORTS.products.keys[chosen.key] ? chosen : chooseListSort('products', undefined, undefined)
  // Only the sort's field goes through the sort; ties fall to the id, so the order is the same on every read.
  const rows = await products.aggregate<{ _id: unknown }>([
    { $match: filter },
    { $project: { [plain.field]: 1 as const } },
    { $sort: plain.field === '_id' ? { _id: plain.order } : { [plain.field]: plain.order, _id: 1 } },
    { $project: { _id: 1 } },
  ])
  return rows.map((r) => String(r._id))
}
