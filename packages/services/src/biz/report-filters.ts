import type { Filter, IContact } from 'dal'
import { ALL } from 'config/access'
import {
  PRODUCT_FILTER_LIST_KEYS,
  cleanContactFilter,
  cleanProductFilter,
  noClientOf,
  withLegacyContactKeys,
  withLegacyProductKeys,
  type NoClientMode,
} from 'config/report-filters'
import { Product, ProductCategory } from 'db/models'
import { getRepos } from '../context.js'
import type { AccessCaller } from './access/evaluate.js'
import { buildContactListFilter } from './contact-list-filter.js'
import { productIdsMatching } from './product-list-filter.js'
import { resolveProductListFilter, type ProductListRefusal } from './product-list-query.js'

/**
 * FR-34.20 / .21 (#1324): a report's `productFilter` and `contactFilter`, resolved to ids by the lists' own builders,
 * so a report narrowed "as the Products list" narrows to exactly the articles the list shows for the same filters.
 *
 * A handler calls these with its parameter (`productFilterParam(ctx.params)`) and its caller (`ctx.caller`); the run
 * and export routes turn a `ReportFilterRefusal` into the answer the Products list gives (403 `capability_required`).
 */

/** A filter the caller's role may not use: the Products list's own refusal, thrown so a handler need not carry it. */
export class ReportFilterRefusal extends Error {
  readonly statusCode: ProductListRefusal['statusCode']
  readonly body: ProductListRefusal['body']
  constructor(refusal: ProductListRefusal) {
    super(refusal.body.message)
    this.name = 'ReportFilterRefusal'
    this.statusCode = refusal.statusCode
    this.body = refusal.body
  }
}

const oid = (v: string) => new Product.base.Types.ObjectId(v)

/** A product group and its sub-groups, ten levels down at most (the reports' rule before FR-34). */
async function categoryWithDescendants(orgId: string, categoryId: string): Promise<string[]> {
  const ids = [categoryId]
  let frontier = [oid(categoryId)]
  for (let depth = 0; depth < 10 && frontier.length; depth++) {
    const children: any[] = await ProductCategory.find({ orgId: oid(orgId), parentId: { $in: frontier } }, { _id: 1 }).lean().exec()
    frontier = children.map(c => c._id)
    ids.push(...frontier.map(String))
  }
  return ids
}

/** The `productFilter` of a run's parameters, an old link's (or an old caller's) `productId` / `categoryId` folded in. */
export function productFilterParam(params: Record<string, any> | undefined, key = 'productFilter'): unknown {
  return withLegacyProductKeys(params?.[key], params)
}

/** The `contactFilter` of a run's parameters, an old `contactId` folded in. */
export function contactFilterParam(params: Record<string, any> | undefined, key = 'contactFilter'): unknown {
  return withLegacyContactKeys(params?.[key], params)
}

/**
 * The articles a `productFilter` narrows a report to, or null when it narrows nothing (an empty filter is every
 * article). The list's query goes through `resolveProductListFilter`, the chosen articles (`ids`) and an old link's
 * product group (`categoryId`) are ANDed with it. A supplier filter without `bills.view` throws `ReportFilterRefusal`.
 *
 * `caller` undefined is a run with no caller (a test, the digest), which reads everything; a request always has one.
 */
export async function resolveReportProductIds(
  orgId: string,
  value: unknown,
  caller: AccessCaller | null | undefined,
): Promise<string[] | null> {
  const filter = cleanProductFilter(value)
  if (!filter) return null

  let ids: string[] | null = null
  const narrow = (next: string[]) => {
    const set = new Set(next)
    ids = ids === null ? [...set] : ids.filter(id => set.has(id))
  }

  const listQuery: Record<string, unknown> = {}
  for (const key of PRODUCT_FILTER_LIST_KEYS) if (filter[key] !== undefined) listQuery[key] = filter[key]
  if (Object.keys(listQuery).length) {
    const resolved = await resolveProductListFilter(orgId, listQuery, caller === undefined ? { access: ALL } : caller)
    if (resolved.refusal) throw new ReportFilterRefusal(resolved.refusal)
    narrow(await productIdsMatching(getRepos().products, resolved.filter))
  }
  if (filter.categoryId) {
    const groups = await categoryWithDescendants(orgId, filter.categoryId)
    const articles: any[] = await Product.find({ orgId: oid(orgId), categoryId: { $in: groups.map(oid) } }, { _id: 1 }).lean().exec()
    narrow(articles.map(a => String(a._id)))
  }
  if (filter.ids?.length) narrow(filter.ids)
  return ids
}

/**
 * The `productId` condition of a report over the stock levels, or null when every level counts: the articles of its
 * `productFilter`, without the deleted ones. A deleted product that a document names is only deactivated and keeps its
 * levels (#1576, #1578): it is in no row and no total, unless the filter asks for the inactive ones.
 */
export async function stockedProductCondition(
  orgId: string,
  value: unknown,
  caller: AccessCaller | null | undefined,
): Promise<Record<string, any> | null> {
  const ids = await resolveReportProductIds(orgId, value, caller)
  const condition: Record<string, any> = ids ? { $in: ids.map(oid) } : {}
  if (cleanProductFilter(value)?.isActive !== 'false') {
    const deleted = await Product.find({ orgId: oid(orgId), isActive: false }, { _id: 1 }).lean<{ _id: unknown }[]>().exec()
    if (deleted.length) condition.$nin = deleted.map(p => p._id)
  }
  return Object.keys(condition).length ? condition : null
}

/**
 * The contacts a `contactFilter` narrows a report to (null: no narrowing) and what it does with sales that have no
 * customer (`noClient`): `include` them beside the contacts, `only` them, or `exclude` them. When the value does not
 * say, a filter that names contacts excludes them and an empty one includes them (`noClientOf`).
 */
export async function resolveReportContactIds(
  orgId: string,
  value: unknown,
): Promise<{ ids: string[] | null; noClient: NoClientMode }> {
  const filter = cleanContactFilter(value)
  const noClient = noClientOf(filter)
  if (!filter || !(filter.search || filter.type || filter.tags?.length || filter.ids?.length)) return { ids: null, noClient }
  const { filter: query } = buildContactListFilter(orgId, { search: filter.search, type: filter.type, tags: filter.tags })
  if (filter.ids?.length) query.id = { $in: filter.ids }
  const found = await getRepos().contacts.findMany(query as Filter<IContact>, undefined, { select: ['id'] })
  return { ids: found.map(c => String(c.id)), noClient }
}

/**
 * A `$match` stage's condition on a contact field for a resolved contact filter, or null when it filters nothing.
 * `field` holds the contact id (an ObjectId) or nothing for a sale with no customer.
 */
export function contactMatch(field: string, resolved: { ids: string[] | null; noClient: NoClientMode }): Record<string, any> | null {
  const none = { $or: [{ [field]: null }, { [field]: { $exists: false } }] }
  if (resolved.noClient === 'only') return none
  const some = resolved.ids === null ? null : { [field]: { $in: resolved.ids.map(oid) } }
  if (resolved.noClient === 'exclude') return some ? some : { [field]: { $ne: null } }
  // include
  return some ? { $or: [some, ...none.$or] } : null
}
