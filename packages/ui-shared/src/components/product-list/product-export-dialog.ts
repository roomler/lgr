import { capOfTier, type CapabilityId } from 'config/access'
import { tierLabel } from 'config/price-tiers'
import {
  PRODUCT_EXPORT_COLUMNS,
  PRODUCT_EXPORT_LIMITS,
  productExportColumn,
  type ProductExportColumn,
  type ProductExportFormat,
  type ProductExportRequest,
  type ProductExportScope,
} from 'config/product-export'
import { DEFAULT_PRODUCT_FILTERS, productListParams } from '../../composables/product-list/product-list-params'
import { productColumnHeaders } from '../../composables/product-list/useProductColumns'
import { orderColumnKeys } from '../../composables/useGridColumns'

/**
 * The Products page's Export (owner, 2026-12-10), as the dialog decides it: which scopes and formats can be chosen and
 * why not, which columns are offered and which ones the dialog opens with, their headings, the filters in words, and
 * the request the choices make (`config/product-export`, the route's contract). Pure: `unit/product-export-dialog.test.ts`
 * holds every rule, the format limits above all (no e2e seed reaches 5,000 articles). `ProductExportDialog.vue` only
 * wires them to the page.
 */

export const EXPORT_SCOPES: readonly ProductExportScope[] = ['selected', 'filter', 'all']
/** Excel first: it is the default, and the one that takes the whole catalogue. */
export const EXPORT_FORMATS: readonly ProductExportFormat[] = ['xlsx', 'pdf']
/** A format as a reason names it: brand names, the same in every language (the print dialog's own words). */
export const FORMAT_NAMES: Readonly<Record<ProductExportFormat, string>> = { xlsx: 'Excel', pdf: 'PDF' }

type Translate = (key: string, params?: Record<string, unknown>) => string

// ── what is exported ──

/** How many articles each scope names; `all` is `null` until the server has counted the active articles. */
export interface ScopeCounts {
  selected: number
  filter: number
  all: number | null
}

/** A scope can be chosen when it names something: the ticked articles only while some are ticked. */
export function scopeAvailable(scope: ProductExportScope, counts: ScopeCounts): boolean {
  return scope !== 'selected' || counts.selected > 0
}

/** The ticked articles when there are any, else what the list's filter shows. */
export function defaultScope(counts: ScopeCounts): ProductExportScope {
  return counts.selected > 0 ? 'selected' : 'filter'
}

/** The count a scope names. */
export function countOf(scope: ProductExportScope, counts: ScopeCounts): number | null {
  return counts[scope]
}

/**
 * The one question "every active article" asks the server: how many, with the list's DEFAULT filter alone (whatever the
 * person filtered by) and a page of one. The answer's `total` is the count.
 */
export function allScopeCountQuery(): Record<string, string> {
  return { ...productListParams(DEFAULT_PRODUCT_FILTERS, { seesSuppliers: false }), page: '0', size: '1' }
}

// ── the format ──

/**
 * Whether a format holds a scope's articles (`PRODUCT_EXPORT_LIMITS`). A count not known yet refuses nothing: past the
 * limit the server still answers 422 `too_many`, and the dialog says that in words.
 */
export function formatAllowed(format: ProductExportFormat, count: number | null): boolean {
  return count == null || count <= PRODUCT_EXPORT_LIMITS[format]
}

/** The format the dialog keeps when the scope changes: the chosen one while it holds the articles, else the first that does. */
export function formatFor(current: ProductExportFormat, count: number | null): ProductExportFormat {
  if (formatAllowed(current, count)) return current
  return EXPORT_FORMATS.find((f) => formatAllowed(f, count)) ?? current
}

/**
 * Why a format cannot take the scope, in words („PDF holds up to 5,000 articles: choose Excel or narrow the filter."),
 * or '' when it can. Another format is named only when it holds them.
 */
export function formatRefusal(format: ProductExportFormat, count: number | null, t: Translate, fmt: (n: number) => string): string {
  if (formatAllowed(format, count)) return ''
  const other = EXPORT_FORMATS.find((f) => f !== format && formatAllowed(f, count))
  const params = { format: FORMAT_NAMES[format], limit: fmt(PRODUCT_EXPORT_LIMITS[format]) }
  return other
    ? t('productExport.limit', { ...params, other: FORMAT_NAMES[other] })
    : t('productExport.limitNarrow', params)
}

// ── the columns ──

/**
 * What this session sees, as the server decides it for the same columns (`config/product-export`: a column it may not
 * see is dropped there, never an error). The dialog offers no more, so it never promises a column the file will lack.
 */
export interface ExportViewer {
  /** `products.costs`: the purchase price, the last purchase's cost, „Доставна цена". */
  seesCosts: boolean
  /** Supplier facts are incoming-document data (`bills.view`): the Products list's own `seesSuppliers`. */
  seesSuppliers: boolean
  /** A price level: the selling price, a slot (`capOfTier`). */
  sees: (cap: CapabilityId) => boolean
}

/** Every need the column lists is met. A slot needs its own level: a cost slot is a cost figure. */
export function columnOffered(col: ProductExportColumn, who: ExportViewer): boolean {
  return (col.needs ?? []).every((need) => {
    if (need === 'costs') return who.seesCosts
    if (need === 'suppliers') return who.seesSuppliers
    if (need === 'selling') return who.sees('products.price:selling')
    const cap = capOfTier(col.tier)
    return cap === 'products.costs' ? who.seesCosts : who.sees(cap)
  })
}

/** The keys of the columns offered to this session, in the contract's order. */
export function offeredColumns(who: ExportViewer): string[] {
  return PRODUCT_EXPORT_COLUMNS.filter((c) => columnOffered(c, who)).map((c) => c.key)
}

/**
 * The columns the dialog opens with: the person's last export (what of it is still offered, in its order); without
 * one, the columns the Products grid shows, in the grid's order (its keys ARE the export's); and should neither name an
 * offered column, the grid's columns the export offers.
 */
export function initialColumns(input: { offered: readonly string[]; last?: readonly string[] | null; grid: readonly string[] }): string[] {
  const offered = new Set(input.offered)
  const keep = (keys: readonly string[]) => [...new Set(keys)].filter((k) => offered.has(k))
  const last = keep(input.last ?? [])
  if (last.length) return last
  const grid = keep(input.grid)
  if (grid.length) return grid
  return input.offered.filter((k) => productExportColumn(k)?.grid)
}

/**
 * The dialog's column list: every offered column, the chosen ones in their order and ticked; one not chosen stands
 * right after the column before it in the contract's order, as a grid places a column it has not seen
 * (`useGridColumns#orderColumnKeys`), so the barcode is offered beside the SKU.
 */
export interface ColumnChoice {
  order: string[]
  ticked: string[]
}

export function choiceOf(offered: readonly string[], chosen: readonly string[]): ColumnChoice {
  const ticked = chosen.filter((k) => offered.includes(k))
  return { order: orderColumnKeys(offered, ticked), ticked }
}

/** The columns the file carries: the ticked ones, in the list's order. */
export function chosenColumns(choice: ColumnChoice): string[] {
  const ticked = new Set(choice.ticked)
  return choice.order.filter((k) => ticked.has(k))
}

export function toggleColumn(choice: ColumnChoice, key: string): ColumnChoice {
  if (!choice.order.includes(key)) return choice
  const ticked = choice.ticked.includes(key) ? choice.ticked.filter((k) => k !== key) : [...choice.ticked, key]
  return { order: choice.order, ticked }
}

/** One place up (-1) or down (1). */
export function moveColumn(choice: ColumnChoice, key: string, dir: -1 | 1): ColumnChoice {
  const order = [...choice.order]
  const from = order.indexOf(key)
  const to = from + dir
  if (from === -1 || to < 0 || to >= order.length) return choice
  order.splice(from, 1)
  order.splice(to, 0, key)
  return { order, ticked: choice.ticked }
}

/** The order a drag left: keys it did not name (a list that changed under it) keep their place at the end. */
export function reorderColumns(choice: ColumnChoice, keys: readonly string[]): ColumnChoice {
  const known = new Set(choice.order)
  const order = [...new Set(keys)].filter((k) => known.has(k))
  for (const k of choice.order) if (!order.includes(k)) order.push(k)
  return { order, ticked: choice.ticked }
}

export const selectAllColumns = (choice: ColumnChoice): ColumnChoice => ({ order: choice.order, ticked: [...choice.order] })
export const clearColumns = (choice: ColumnChoice): ColumnChoice => ({ order: choice.order, ticked: [] })

// ── the person's last choice ──

/** Where a person's last export choice is kept: per person and org, as every list preference is (`lgr:<feature>:<user>:<org>`). */
export function exportChoiceKey(userId: string, orgId: string): string {
  return `lgr:product-export:${userId}:${orgId}`
}

/** The columns a stored choice names, or null when there is none (or it is not one of ours). */
export function readLastChoice(raw: string | null | undefined): string[] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    const columns = Array.isArray(parsed?.columns) ? parsed.columns.filter((k: unknown): k is string => typeof k === 'string') : []
    return columns.length ? columns : null
  } catch {
    return null
  }
}

export function writeLastChoice(columns: readonly string[]): string {
  return JSON.stringify({ v: 1, columns: [...columns] })
}

// ── the words ──

/**
 * Each column's heading in the reader's language: a grid column's is the grid's own (`productColumnHeaders`, which heads
 * a slot by its label, `tierLabel`), the article's other fields have theirs (`productExport.column.*`).
 */
export function exportHeadings(t: Translate, locale?: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of productColumnHeaders((k) => t(k), { seesSuppliers: true, activeFilter: 'all', withActions: false, locale })) {
    out[h.key] = String(h.title)
  }
  for (const c of PRODUCT_EXPORT_COLUMNS) {
    if (!out[c.key]) out[c.key] = c.tier ? tierLabel(c.tier, locale) : t(`productExport.column.${c.key}`)
  }
  return out
}

/**
 * The headings the FILE takes: the dialog's own (`exportHeadings`), except the unit column's, which prints the short
 * word every export's unit column prints (owner, 2026-12-10: „Мяр.", „UoM", „ME", „Мер."). The dialog's list of
 * columns keeps the grid's word.
 */
export function fileHeadings(t: Translate, headings: Readonly<Record<string, string>>): Record<string, string> {
  return { ...headings, unit: t('export.heading.unit') }
}

/** What a filter's ids and codes read as: the names the page has loaded. A name it does not know keeps the id. */
export interface FilterWords {
  t: Translate
  warehouseName?: (id: string) => string | undefined
  supplierName?: (id: string) => string | undefined
  typeName?: (type: string) => string | undefined
}

/**
 * The file's header block: the filters that narrow what is exported, in the words of the list's own filter bar, in its
 * order. The default ("active articles") is not a line: it is what an export of the list means.
 */
export function filterMeta(filter: Record<string, string> | undefined, w: FilterWords): { label: string; value: string }[] {
  if (!filter) return []
  const out: { label: string; value: string }[] = []
  const add = (label: string, value: string | undefined) => { if (value) out.push({ label: w.t(label), value }) }
  const names = (csv: string, nameOf?: (id: string) => string | undefined) =>
    csv.split(',').filter(Boolean).map((id) => nameOf?.(id) || id).join(', ')
  add('common.search', filter.search)
  if (filter.warehouseId) add('warehouse.warehouse', names(filter.warehouseId, w.warehouseName))
  add('warehouse.category', filter.category)
  if (filter.type) add('common.type', w.typeName?.(filter.type) || filter.type)
  // #1224: two tag filters, so each line says whose tags they are.
  if (filter.tags) add('warehouse.productTags', filter.tags.split(',').filter(Boolean).join(', '))
  if (filter.priceTags) add('warehouse.priceTags', filter.priceTags.split(',').filter(Boolean).join(', '))
  if (filter.isActive !== 'true') {
    add('common.status', w.t(filter.isActive === 'false' ? 'warehouse.activeFilter.inactive' : 'common.all'))
  }
  if (filter.supplierId) add('warehouse.supplierFacts.filterSupplier', names(filter.supplierId, w.supplierName))
  if (filter.noSupplier === 'true') add('warehouse.supplierFacts.noSupplier', w.t('common.yes'))
  add('warehouse.supplierFacts.stockFrom', filter.stockMin)
  add('warehouse.supplierFacts.stockTo', filter.stockMax)
  if (filter.belowMin === 'true') add('warehouse.supplierFacts.belowMinimum', w.t('common.yes'))
  if (filter.basis === 'projected') add('warehouse.supplierFacts.countOpenOrders', w.t('common.yes'))
  return out
}

/**
 * How the list SHOWS its rows when the dialog opens: its order, and the warehouse its stock figures are of (the one
 * `useProductSelection().body()` carries). Every scope keeps them; they select nothing (`config/product-export`).
 */
export interface ListView {
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
  warehouseId?: string | null
}

/** The page as the dialog took it when it opened: what is ticked, the list's query, and how the list shows its rows. */
export interface TakenPage {
  selection: { productIds?: string[]; filter?: Record<string, string> }
  listFilter: Record<string, string>
  view: ListView
}

/**
 * The header block for a scope: the filter that chose the rows (the list's for `filter`, the one "all that match"
 * was chosen under for `selected`, none for ticked ids alone or for `all`) — and, when no filter line names it, the
 * warehouse the stock figures are of, under the Stock column's own heading: those figures are that warehouse's in
 * every scope, and a "Warehouse" line would read as a restriction the rows do not have.
 */
export function exportMeta(
  scope: ProductExportScope,
  taken: TakenPage,
  w: FilterWords & { stockHeading: string },
): { label: string; value: string }[] {
  const filter = scope === 'filter' ? taken.listFilter : scope === 'selected' ? taken.selection.filter : undefined
  const out = filterMeta(filter, w)
  const warehouseId = taken.view.warehouseId
  if (warehouseId && filter?.warehouseId !== warehouseId) {
    out.push({ label: w.stockHeading, value: w.warehouseName?.(warehouseId) || warehouseId })
  }
  return out
}

// ── the request ──

export interface ExportRequestInput {
  scope: ProductExportScope
  format: ProductExportFormat
  /** The ticked columns, in order (`chosenColumns`). */
  columns: readonly string[]
  /** The page's selection as the order dialogs take it (`useProductSelection().body()`). */
  selection: { productIds?: string[]; filter?: Record<string, string> }
  /** The list's own query (`useProductList().filters`). */
  listFilter: Record<string, string>
  /** How the list shows its rows: its order and its warehouse, which the file keeps whatever the scope. */
  view?: ListView
  headings: Record<string, string>
  yes: string
  no: string
  meta?: { label: string; value: string }[]
  title?: string
  locale?: string
}

/**
 * The body of `POST /warehouse/product/export` for the choices.
 *
 *   - `selected`: the ticked ids, and "all that match the filter" as that FILTER (never as ids), exactly as the order
 *     dialogs send them; the server exports the UNION. ⚠ A filter here MEANS "all that match": a selection of ids
 *     alone sends none (a filter of a sort or a warehouse alone would match the whole catalogue).
 *   - `filter`: the list's query.
 *   - `all`: no filter: every active article.
 * Every scope carries the list's view at the top level (`sortBy` / `sortOrder` / `warehouseId`), where it selects
 * nothing: the rows come in the order the person sees them, with the stock figures of the warehouse they see.
 */
export function exportRequest(i: ExportRequestInput): ProductExportRequest {
  const labels: Record<string, string> = { yes: i.yes, no: i.no }
  for (const k of i.columns) labels[k] = i.headings[k] ?? k
  const body: ProductExportRequest = { format: i.format, scope: i.scope, columns: [...i.columns], labels }
  if (i.view?.sortBy) {
    body.sortBy = i.view.sortBy
    if (i.view.sortOrder) body.sortOrder = i.view.sortOrder
  }
  if (i.view?.warehouseId) body.warehouseId = i.view.warehouseId
  if (i.scope === 'selected') {
    if (i.selection.productIds?.length) body.productIds = [...i.selection.productIds]
    if (i.selection.filter) body.filter = { ...i.selection.filter }
  } else if (i.scope === 'filter') {
    body.filter = { ...i.listFilter }
  }
  if (i.meta?.length) body.meta = i.meta.map((m) => ({ ...m }))
  if (i.title) body.title = i.title
  if (i.locale) body.locale = i.locale
  return body
}

/** What a failed export says: the limit in words for 422 `too_many`, else the server's own words, else that it failed. */
export function exportFailure(e: any, t: Translate, fmt: (n: number) => string): string {
  const data = e?.response?.data
  if (e?.response?.status === 422 && data?.code === 'too_many' && data.format in PRODUCT_EXPORT_LIMITS) {
    const format = data.format as ProductExportFormat
    return t('productExport.tooMany', {
      count: fmt(Number(data.count) || 0),
      format: FORMAT_NAMES[format],
      limit: fmt(Number(data.limit) || PRODUCT_EXPORT_LIMITS[format]),
    })
  }
  if (typeof data?.message === 'string' && data.message) return data.message
  return t('export.failed')
}
