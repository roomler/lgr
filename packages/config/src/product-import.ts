import { PRICE_TIERS, PRICE_TIER_COLUMN_PREFIX } from './constants'

/**
 * The Products page's Import (owner, 2026-12-14, #1225): "import … same exported Excel of products (dynamic columns)
 * with the option to update: code, tariff code, category (if doesnt exist, gets created), type, price, unit, min qty,
 * qty per WH".
 *
 * ONE contract for the route (`POST /org/:orgId/warehouse/product/import`, `services/biz/product-import.service.ts`)
 * and the SPA's dialog (`ui-shared/components/product-list/ProductImportDialog.vue`). Import-pure.
 *
 *   - The file is the one the Export writes (`config/product-export`), with any of its columns in any order: the
 *     heading row is found by its words, in any of the four languages (the SPA sends them: the catalogues are its).
 *     A column the import does not take (the name, the stock figures but `stock` and `stockByWarehouse`, the
 *     suppliers …) is ignored without a word; a heading nobody knows is listed.
 *   - A row names its article by SKU, exactly, after trimming, in the org. Not found is reported and never created; an
 *     SKU two articles share is skipped as ambiguous; an SKU the file repeats applies its first row only.
 *   - An EMPTY cell changes nothing. A field changes only when the person ticked it and the value differs.
 *   - The same request answers a preview (`dryRun`) and applies (without it): the preview writes nothing.
 */

export type ProductImportNeed = 'costs' | 'selling' | 'tier' | 'counts'

export type ProductImportKind = 'text' | 'category' | 'type' | 'quantity-level' | 'price' | 'stock'

export interface ProductImportField {
  /** What the person ticks; a price slot's is its export column's key (`tier_1`). */
  key: string
  /** The Export's columns that carry it. */
  columns: readonly string[]
  kind: ProductImportKind
  /** Every need listed must be met (besides `products.edit`, which the route asks). */
  needs?: readonly ProductImportNeed[]
  /** A price slot's stored name („Цена 1"). */
  tier?: string
}

/** The column that names the article. */
export const PRODUCT_IMPORT_KEY_COLUMN = 'sku'

/** Every field an import may change, in the order the dialog lists them. */
export const PRODUCT_IMPORT_FIELDS: readonly ProductImportField[] = [
  { key: 'code', columns: ['code'], kind: 'text' },
  { key: 'tariffCode', columns: ['tariffCode'], kind: 'text' },
  { key: 'category', columns: ['category'], kind: 'category' },
  { key: 'type', columns: ['type'], kind: 'type' },
  { key: 'unit', columns: ['unit'], kind: 'text' },
  { key: 'minStockLevel', columns: ['minStockLevel'], kind: 'quantity-level' },
  { key: 'purchasePrice', columns: ['purchasePrice'], kind: 'price', needs: ['costs'] },
  { key: 'sellingPrice', columns: ['sellingPrice'], kind: 'price', needs: ['selling'] },
  ...PRICE_TIERS.map((t): ProductImportField => ({
    key: `${PRICE_TIER_COLUMN_PREFIX}${t.key}`, columns: [`${PRICE_TIER_COLUMN_PREFIX}${t.key}`], kind: 'price', needs: ['tier'], tier: t.name,
  })),
  // A stock change is booked as stock is: a count per warehouse, completed (its adjustment movement).
  { key: 'quantity', columns: ['stock', 'stockByWarehouse'], kind: 'stock', needs: ['counts'] },
]

const BY_KEY = new Map(PRODUCT_IMPORT_FIELDS.map((f) => [f.key, f]))

export function productImportField(key: string): ProductImportField | undefined {
  return BY_KEY.get(key)
}

/** The Export's columns the import reads: the SKU and every field's. Their headings are what the SPA sends. */
export const PRODUCT_IMPORT_COLUMNS: readonly string[] = [PRODUCT_IMPORT_KEY_COLUMN, ...PRODUCT_IMPORT_FIELDS.flatMap((f) => f.columns)]

/**
 * What a file may hold. A shop's whole catalogue is ~25,000 articles, and the Export writes up to 50,000 rows
 * (`PRODUCT_EXPORT_LIMITS.xlsx`); 50,000 rows with every column is ~12 MB.
 */
export const PRODUCT_IMPORT_LIMITS = { rows: 50_000, bytes: 30 * 1024 * 1024 } as const

/** The heading row is looked for in the sheet's first rows: the Export writes the title, the org and its filters above it. */
export const PRODUCT_IMPORT_HEADING_SCAN = 30

/** How many entries each list of an answer carries (the counts stay whole). */
export const PRODUCT_IMPORT_LIST_CAP = 500

/**
 * The options part of the multipart request (`options`, JSON), beside `file`.
 *
 *   - `headings`: per language (`en`, `bg`, `de`, `mk`), each import column's heading words (`PRODUCT_IMPORT_COLUMNS`),
 *     as the Export writes them in that language (the dialog computes them with the Export's own `exportHeadings` /
 *     `fileHeadings`); a list where a column has had two words (the unit).
 *   - `warehouseLabels`: the word the file's header block names a warehouse filter by, in each language.
 *   - `fields`: what to change (keys of `PRODUCT_IMPORT_FIELDS`). A preview reads every field the file carries.
 *   - `stockWarehouseId`: the warehouse the `stock` column is of. Absent: the one the preview suggests; null: none, and
 *     the column changes nothing.
 */
export interface ProductImportOptions {
  dryRun: boolean
  headings: Record<string, Record<string, string | string[]>>
  warehouseLabels?: string[]
  /** The reader's language: the file's, when its headings are as much one language as another („SKU"). */
  language?: string
  fields?: string[]
  stockWarehouseId?: string | null
}

/** Why a field the file carries is not offered to this role. */
export type ProductImportFieldRefusal = 'costs' | 'level' | 'counts'

/** A problem of one row: what the dialog lists under it, in the person's words (`productImport.problem.<code>`). */
export type ProductImportProblemCode =
  | 'no_sku'
  | 'bad_number'
  | 'negative'
  | 'too_long'
  | 'unknown_type'
  | 'unknown_warehouse'
  | 'external_warehouse'
  | 'bad_quantity'
  | 'not_tracked'
  | 'category_not_allowed'
  | 'quantity_conflict'
  | 'no_free_slot'

export interface ProductImportProblem {
  row: number
  sku?: string
  field?: string
  code: ProductImportProblemCode
  value?: string
}

export interface ProductImportRowRef {
  row: number
  sku: string
}

export interface ProductImportFieldSummary {
  key: string
  /** The headings it was read from. */
  headings: string[]
  /** May this role change it? A field it may not is offered unticked and disabled, and refused if asked (403). */
  allowed: boolean
  refusal?: ProductImportFieldRefusal
  /** Articles whose value changes (0 for a field the role may not change: it is not read). */
  changes: number
}

export interface ProductImportStockWarehouse {
  warehouseId: string
  name: string
  /** Articles whose quantity there changes. */
  articles: number
  /** The sum of (file − stock): what the adjustment books. */
  difference: number
}

export interface ProductImportSummary {
  dryRun: boolean
  /** Rows read under the headings (empty rows not counted). */
  rows: number
  /** The heading row, as the sheet numbers it. */
  headingRow: number
  /** The language the headings were read in. */
  language: string
  /** The columns read: their key and heading. */
  columns: { key: string; heading: string }[]
  /** Headings the import does not know (columns it reads none of are not listed). */
  unknownColumns: string[]
  /** Rows whose SKU names one article. */
  matched: number
  /** Matched rows where something changes. */
  changedArticles: number
  notFound: ProductImportRowRef[]
  notFoundCount: number
  ambiguous: ProductImportRowRef[]
  ambiguousCount: number
  repeated: (ProductImportRowRef & { firstRow: number })[]
  repeatedCount: number
  fields: ProductImportFieldSummary[]
  /** Articles whose price slots that follow the purchase price move with it, as in the product form. */
  tiersFollowPurchase: number
  /** Categories the file names that do not exist: created by an apply (with `categories.create`). */
  newCategories: string[]
  /** May this role create them? Without it, those rows keep their category (a problem each). */
  mayCreateCategories: boolean
  /** #1832: the deleted categories articles are put into: their name matches no active one. Absent from an older server. */
  deletedCategories?: string[]
  stock: {
    /** The stock columns the file carries. */
    columns: string[]
    /** The warehouse the `stock` column is of (null: it changes nothing). */
    warehouseId: string | null
    /** What the preview suggests: the warehouse the file's header block names, else the org's only one. */
    suggestedWarehouseId: string | null
    /** The warehouses a stock change may go to (an external one keeps no stock here). */
    warehouses: { id: string; name: string }[]
    changes: ProductImportStockWarehouse[]
  }
  problems: ProductImportProblem[]
  problemCount: number
  /** An apply: what it wrote. */
  applied?: {
    updated: number
    categories: { id: string; name: string }[]
    counts: { id: string; number: string; warehouseId: string; movementId?: string; movementNumber?: string }[]
  }
}
