import { PRICE_TIERS, PRICE_TIER_COLUMN_PREFIX } from './constants'

/**
 * The Products page's Export (owner, 2026-12-10): "add Export to export either selected/filtered products or all
 * (even those visible on other pages, even all 23478), with a choice of columns like the invoice's print".
 *
 * ONE contract for the route (`POST /org/:orgId/warehouse/product/export`, `services/biz/product-export`) and the
 * SPA's dialog. Import-pure: the server and the SPA both read it.
 *
 *   - What is exported (`ProductExportScope`):
 *       `selected` = what the page's selection names, exactly as the order dialogs of FR-28.14 receive it
 *                    (`selection.body()`) and read it (`orders-from-products.service#selectedIds`): the ticked
 *                    articles (`productIds`) AND, when the person chose "all that match the filter", that filter's
 *                    matches (`filter`) — the UNION of the two. Ticked articles the filter hides stay in (the page
 *                    counts them too). Ids alone come with no `filter`; a filter alone, with no ids;
 *       `filter`   = every article the list's current filter matches, on every page, in the list's order;
 *       `all`      = every ACTIVE article of the organisation, whatever the filter (the count the list shows with
 *                    its default filter). A deactivated article is reached through the Status filter + `filter`.
 *   - The rows keep the list's order, whichever scope chose them (a union is sorted as one list): the request's
 *     `sortBy`/`sortOrder`, else the filter's, else the list's default.
 *   - The stock figures are of the list's warehouse: the request's `warehouseId`, else the filter's, else every
 *     warehouse. `sortBy`, `sortOrder` and `warehouseId` describe how the list SHOWS its rows; they select nothing.
 *   - The columns are the request's, in its order. A key the server does not know, or one the caller may not see,
 *     is dropped, never an error: a cost figure without `products.costs`, a supplier fact without `bills.view`, a
 *     price slot the role's level does not show (`config/access#capOfTier`), the selling price without
 *     `products.price:selling`. The server decides that from the caller's session, never from the request.
 *   - The headings are the SPA's (`labels`): the message catalogue lives in the SPA, as for the reports (FR-06).
 *   - A format holds at most `PRODUCT_EXPORT_LIMITS[format]` rows. More → 422 `{ code: 'too_many', count, limit,
 *     format }`, nothing rendered: the dialog says so before asking (it knows the counts). Nothing to export → 200
 *     with the headings alone, as the invoicing exports do.
 */

export type ProductExportFormat = 'xlsx' | 'pdf'
export type ProductExportScope = 'selected' | 'filter' | 'all'

/**
 * Rows per file. Excel takes the whole catalogue (a shop's is ~25,000 articles); a PDF of more than 5,000 rows is
 * over a hundred pages that nobody prints, and its rendering is what a server pod cannot afford (the reports'
 * cap, FR-6.15).
 */
export const PRODUCT_EXPORT_LIMITS: Readonly<Record<ProductExportFormat, number>> = { xlsx: 50_000, pdf: 5_000 }

/** What a column needs before the server hands it out (besides `products.export`, which the route asks). */
export type ProductExportNeed = 'costs' | 'suppliers' | 'selling' | 'tier'

export interface ProductExportColumn {
  /** The column's key; a key the Products grid has is the grid's own (`useProductColumns`), so a saved grid choice maps 1:1. */
  key: string
  /** Figures read from the right. */
  align?: 'end'
  /** Every need listed must be met. `tier`: the slot's own level (`capOfTier(tier)`). */
  needs?: readonly ProductExportNeed[]
  /** A price slot's stored name („Цена 1"); its heading is the slot's label in the reader's language (`tierLabel`). */
  tier?: string
  /** The Products grid has this column too (same key). */
  grid?: boolean
}

/**
 * Every column an export may carry, in the order the dialog offers them. The grid's columns keep the grid's keys and
 * meanings; the rest are the article's own fields that the grid does not show.
 *
 *   - `stock`: the article's quantity summed over the warehouses in scope (the request's `warehouseId`, else the
 *     filter's, else every warehouse) — what the grid's Stock chips add up to. `stockByWarehouse`: the same, one „<warehouse>: <qty>" per
 *     warehouse that holds a non-zero quantity, joined by „; ".
 *   - `reserved`, `onOrder`, `toOrder`, `suppliers`, `lastPurchase`, `lastCost`: what the grid's cells show
 *     (FR-22.45, FR-28.6), read the same way.
 *   - `isActive`: yes/no in the reader's language (the SPA sends both words in `labels.yes` / `labels.no`).
 */
export const PRODUCT_EXPORT_COLUMNS: readonly ProductExportColumn[] = [
  { key: 'sku', grid: true },
  { key: 'code', grid: true },
  { key: 'tariffCode', grid: true },
  { key: 'barcode' },
  { key: 'name', grid: true },
  { key: 'description' },
  { key: 'category', grid: true },
  { key: 'type', grid: true },
  { key: 'tags' },
  { key: 'unit', grid: true },
  { key: 'stock', align: 'end', grid: true },
  { key: 'stockByWarehouse' },
  { key: 'reserved', align: 'end', grid: true },
  { key: 'onOrder', align: 'end', grid: true },
  { key: 'suppliers', needs: ['suppliers'], grid: true },
  { key: 'lastPurchase', needs: ['suppliers'], grid: true },
  { key: 'lastCost', align: 'end', needs: ['suppliers', 'costs'], grid: true },
  { key: 'minStockLevel', align: 'end', grid: true },
  { key: 'maxStockLevel', align: 'end' },
  { key: 'toOrder', align: 'end', grid: true },
  { key: 'purchasePrice', align: 'end', needs: ['costs'], grid: true },
  { key: 'sellingPrice', align: 'end', needs: ['selling'], grid: true },
  ...PRICE_TIERS.map((t) => ({ key: `${PRICE_TIER_COLUMN_PREFIX}${t.key}`, align: 'end' as const, needs: ['tier'] as const, tier: t.name, grid: true })),
  { key: 'taxRate', align: 'end' },
  { key: 'isActive', grid: true },
]

const BY_KEY = new Map(PRODUCT_EXPORT_COLUMNS.map((c) => [c.key, c]))

/** The column of a key, or undefined for a key no export knows. */
export function productExportColumn(key: string): ProductExportColumn | undefined {
  return BY_KEY.get(key)
}

/** The body of `POST /org/:orgId/warehouse/product/export`. */
export interface ProductExportRequest {
  format: ProductExportFormat
  scope: ProductExportScope
  /** `selected`: the ticked articles' ids. Ids of another organisation match nothing. */
  productIds?: string[]
  /**
   * `filter`, and a `selected` that is "all that match the filter" (with or without ids beside it: the union): the
   * list's own query keys, exactly as `GET /warehouse/product` takes them (search, status, warehouseId, categoryId,
   * type, tags, supplierId, noSupplier, stockMin, stockMax, belowMin, basis, sortBy, sortOrder, …). Paging keys are
   * ignored. Ignored by `all`.
   */
  filter?: Record<string, string>
  /** The list's order, for every scope (ticked ids alone have no filter to carry it); else the filter's; else the default. */
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
  /** The warehouse the list's stock figures are of (`selection.body()` carries it), for every scope; else the filter's. */
  warehouseId?: string
  /** The columns, in order (keys of `PRODUCT_EXPORT_COLUMNS`). */
  columns: string[]
  /** Each column's heading in the reader's language, by key; plus `yes` / `no` for `isActive`. */
  labels: Record<string, string>
  /** Lines for the file's header block (the active filters), already in the reader's language. */
  meta?: { label: string; value: string }[]
  /** The file's title („Артикули"). */
  title?: string
  /** The reader's language, for numbers and dates (`bg`, `en`, `de`, `mk`). */
  locale?: string
}

/** The 422 a format's limit answers. */
export interface ProductExportTooMany {
  code: 'too_many'
  count: number
  limit: number
  format: ProductExportFormat
}
