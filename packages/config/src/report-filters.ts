/**
 * FR-34.20 to .22 (#1324): the two filter parameters a report may take, `productFilter` and `contactFilter`, as pure
 * functions shared by the server (`validateParams`, `services/biz/report-filters.ts`) and the runner (its fields and
 * its URL). No Vue, no Mongo: `unit/report-filters.test.ts` holds the rules.
 *
 * `productFilter` is the Products list's query (`productListParams`' keys, the values a querystring carries), resolved
 * on the server by the list's own builder (`resolveProductListFilter`), plus a multi-selection of articles (`ids`),
 * ANDed. `categoryId` is the old single product group of a report (an id, with its sub-groups), kept so that an old
 * link still opens on it (FR-34.43); the list's own `category` is a category's NAME.
 *
 * `contactFilter` is the Contacts list's query (search, type, tags) plus a multi-selection (`ids`) and the tick for
 * sales with no customer (`noClient`: include / only / exclude).
 */

/** The Products list's query keys (`productListParams`), each a string as the querystring carries it. */
export const PRODUCT_FILTER_LIST_KEYS = [
  'search', 'category', 'type', 'tags', 'priceTags', 'warehouseId', 'isActive',
  'supplierId', 'noSupplier', 'stockMin', 'stockMax', 'belowMin', 'basis',
] as const
export type ProductFilterListKey = (typeof PRODUCT_FILTER_LIST_KEYS)[number]

/** Every key of a `productFilter` value: the list's, the chosen articles, and the old link's product group. */
export const PRODUCT_FILTER_KEYS = [...PRODUCT_FILTER_LIST_KEYS, 'ids', 'categoryId'] as const

export type ProductFilterValue = Partial<Record<ProductFilterListKey, string>> & {
  /** Articles chosen one by one, ANDed with the rest. */
  ids?: string[]
  /** An old link's product group (FR-34.43): the group and its sub-groups. */
  categoryId?: string
}

export const NO_CLIENT_MODES = ['include', 'only', 'exclude'] as const
export type NoClientMode = (typeof NO_CLIENT_MODES)[number]

export const CONTACT_FILTER_KEYS = ['search', 'type', 'tags', 'ids', 'noClient'] as const
export const CONTACT_TYPES = ['customer', 'supplier', 'both'] as const

export interface ContactFilterValue {
  search?: string
  type?: (typeof CONTACT_TYPES)[number]
  tags?: string[]
  ids?: string[]
  /** Sales with no customer (a cash sale without an invoice): with the rest, alone, or not at all. */
  noClient?: NoClientMode
}

/**
 * The old single parameters a report took before these two (FR-34.43), and the key of the new value each becomes:
 * `?productId=…` opens on that article, `?categoryId=…` on that product group, `?contactId=…` on that contact.
 */
export const LEGACY_PRODUCT_KEYS: Record<string, 'ids' | 'categoryId'> = { productId: 'ids', categoryId: 'categoryId' }
export const LEGACY_CONTACT_KEYS: Record<string, 'ids'> = { contactId: 'ids' }

/** A list of chosen ids may be long, never unbounded: past this many it is cut (the products list's selection is 500). */
export const MAX_FILTER_IDS = 1000
/** A typed search or a tag, cut at this length. */
const MAX_TEXT = 200

const OBJECT_ID = /^[0-9a-f]{24}$/i

export const isObjectId = (v: unknown): v is string => typeof v === 'string' && OBJECT_ID.test(v)

/** A list as a querystring (CSV) or a JSON body (an array) carries it, trimmed, blanks dropped, each once. */
function listOf(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' && typeof item !== 'number') continue
    const s = String(item).trim().slice(0, MAX_TEXT)
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/** The ids of a list that are ObjectIds; anything else is dropped (FR-34.22). */
export function objectIdList(v: unknown): string[] {
  return listOf(v).filter(isObjectId).slice(0, MAX_FILTER_IDS)
}

function text(v: unknown): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined
  const s = String(v).trim().slice(0, MAX_TEXT)
  return s || undefined
}

const isTrue = (v: unknown) => v === true || v === 'true' || v === '1' || v === 1

/**
 * A `productFilter` value as the server takes it: known keys only (an unknown key is dropped), each in the form the
 * Products list's query has it, ids that are no ObjectId dropped. Undefined when nothing is left: no narrowing.
 */
export function cleanProductFilter(raw: unknown): ProductFilterValue | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const v = raw as Record<string, unknown>
  const out: ProductFilterValue = {}
  for (const key of ['search', 'category', 'type'] as const) {
    const s = text(v[key])
    if (s) out[key] = s
  }
  for (const key of ['tags', 'priceTags'] as const) {
    const list = listOf(v[key])
    if (list.length) out[key] = list.join(',')
  }
  if (isObjectId(v.warehouseId)) out.warehouseId = v.warehouseId
  if (v.isActive === 'true' || v.isActive === true) out.isActive = 'true'
  else if (v.isActive === 'false' || v.isActive === false) out.isActive = 'false'
  const suppliers = objectIdList(v.supplierId)
  if (suppliers.length) out.supplierId = suppliers.join(',')
  if (isTrue(v.noSupplier)) out.noSupplier = 'true'
  for (const key of ['stockMin', 'stockMax'] as const) {
    const s = text(v[key])
    if (s !== undefined && Number.isFinite(Number(s))) out[key] = s
  }
  if (isTrue(v.belowMin)) out.belowMin = 'true'
  if (v.basis === 'projected') out.basis = 'projected'
  const ids = objectIdList(v.ids)
  if (ids.length) out.ids = ids
  if (isObjectId(v.categoryId)) out.categoryId = v.categoryId
  return Object.keys(out).length ? out : undefined
}

/** A `contactFilter` value as the server takes it, by the same rules. Undefined when nothing is left. */
export function cleanContactFilter(raw: unknown): ContactFilterValue | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const v = raw as Record<string, unknown>
  const out: ContactFilterValue = {}
  const search = text(v.search)
  if (search) out.search = search
  if ((CONTACT_TYPES as readonly unknown[]).includes(v.type)) out.type = v.type as ContactFilterValue['type']
  const tags = listOf(v.tags)
  if (tags.length) out.tags = tags
  const ids = objectIdList(v.ids)
  if (ids.length) out.ids = ids
  if ((NO_CLIENT_MODES as readonly unknown[]).includes(v.noClient)) out.noClient = v.noClient as NoClientMode
  return Object.keys(out).length ? out : undefined
}

/**
 * FR-34.43: the value with an old link's single parameters folded in (`?productId=…` → `ids`, `?categoryId=…` →
 * `categoryId`). `raw` is the whole set of parameters the caller sent; the value's own keys win.
 */
export function withLegacyProductKeys(value: unknown, raw: Record<string, unknown> | undefined): unknown {
  return foldLegacy(value, raw, LEGACY_PRODUCT_KEYS)
}

/** FR-34.43: `?contactId=…` → `ids`. */
export function withLegacyContactKeys(value: unknown, raw: Record<string, unknown> | undefined): unknown {
  return foldLegacy(value, raw, LEGACY_CONTACT_KEYS)
}

function foldLegacy(value: unknown, raw: Record<string, unknown> | undefined, keys: Record<string, string>): unknown {
  const legacy: Record<string, unknown> = {}
  for (const [old, into] of Object.entries(keys)) {
    const given = raw?.[old]
    if (!isObjectId(given)) continue
    legacy[into] = into === 'ids' ? [given] : given
  }
  if (!Object.keys(legacy).length) return value
  const base = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const merged: Record<string, unknown> = { ...legacy, ...base }
  // An article (or contact) the old link named, and ones chosen in the new field: all of them.
  if (legacy.ids && base.ids) merged.ids = [...new Set([...(legacy.ids as string[]), ...listOf(base.ids)])]
  return merged
}

/**
 * The resolved `noClient`: what the value says, else `exclude` when it narrows to some contacts (a filter that names
 * a client means that client's sales), else `include` (no filter at all).
 */
export function noClientOf(value: ContactFilterValue | undefined): NoClientMode {
  if (value?.noClient) return value.noClient
  return value && (value.search || value.type || value.tags?.length || value.ids?.length) ? 'exclude' : 'include'
}
