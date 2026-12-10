import { PRICE_TIERS, PRICE_TIER_COLUMN_PREFIX } from './constants'
import { capsOfSortKey, seesLevel } from './access/fields'
import type { CapabilityId } from './access/catalogue'
import type { Grant } from './access/grant'

/**
 * A document's print takes its line grid's columns, in their order (owner, 2026-12-10).
 *
 * The line grid of a document form keeps one column choice per user × org × document type
 * (`ui-shared/composables/useInvoiceLineColumns.ts`). The print takes that choice as `lineColumns`, a list of the GRID'S
 * keys: `GET /invoicing/export/:id?lineColumns=a,b,c`, and an array on the routes that print a document to mail it. The
 * server may not import `ui-shared`, so the keys are listed here; `unit/print-line-columns.test.ts` holds this list
 * and the grid's catalog together.
 *
 * ⚠ Two parameters, two vocabularies. The legacy `columns` (the export dialog's catalog, `useExportColumns.ts`) says
 * `quantity`, `lineNo` and `lineTotal`, and ITS `lineTotal` prints the line's NET value. Here the grid's words hold:
 * `qty`, `lineSubtotal` is the NET value and `lineTotal` the GROSS one (the stored `lineTotal`, gross on every document
 * since migration 0023). A request without `lineColumns` prints as it always did.
 *
 * Import-pure: the SPA and the server read the same list.
 */

export { PRICE_TIER_COLUMN_PREFIX }

/** A line's own columns, in the grid's catalog order (`INVOICE_LINE_COLUMNS`). */
export const LINE_COLUMN_KEYS = [
  'description', 'code', 'tariffCode', 'qty', 'unit', 'unitPrice', 'discount', 'taxRate', 'warehouse',
  'lineSubtotal', 'lineTotal',
] as const

/** The anchor: always printed, right after the line number, wherever a list puts it (the grid never hides it). */
export const ANCHOR_LINE_COLUMN = 'description'

/** A product column's key in the line grid (`useInvoiceLineColumns#PRODUCT_COLUMN_PREFIX`). */
export const PRODUCT_COLUMN_PREFIX = 'gr:'

/**
 * The product columns of a supplier bill's grid, in its order (`useGRColumns#GR_COLUMNS`): the article's own fields,
 * and a column per canonical price slot, keyed by the slot (`tier_1`) and finding the tier on the article by NAME.
 */
export const PRODUCT_UPDATE_KEYS: readonly string[] = [
  'type', 'categoryId', 'unit', 'purchasePrice', 'sellingPrice', 'taxRate',
  ...PRICE_TIERS.map((t) => `${PRICE_TIER_COLUMN_PREFIX}${t.key}`),
]

/** Every key `lineColumns` may name on a document of the invoice collection. */
export const PRINT_LINE_COLUMN_KEYS: readonly string[] = [
  ...LINE_COLUMN_KEYS,
  ...PRODUCT_UPDATE_KEYS.map((k) => `${PRODUCT_COLUMN_PREFIX}${k}`),
]

/** An order sheet's (ORDO, ORDI): the article's two codes, as the order trees offer them (`tree-codes.ts`). */
export const ORDER_SHEET_LINE_COLUMN_KEYS: readonly string[] = ['code', 'tariffCode']

const KNOWN = new Set(PRINT_LINE_COLUMN_KEYS)

export function isPrintLineColumnKey(key: string): boolean {
  return KNOWN.has(key)
}

/** `lineColumns` named keys this print does not know. The routes answer it 422, naming them. */
export class UnknownLineColumnsError extends Error {
  readonly unknown: string[]
  constructor(unknown: string[]) {
    super(`Unknown line columns: ${unknown.join(', ')}`)
    this.unknown = unknown
  }
}

/**
 * The keys a `lineColumns` asks for, in its order: undefined when it is absent (the legacy print), a list otherwise,
 * an empty one included (the description alone). A string is split at its commas (a GET), and so is each string of a
 * list (a POST, or a GET that repeats the parameter). Blanks go, and a repeated key counts once, where it first stands.
 * A key outside `allowed`, or anything but strings, throws `UnknownLineColumnsError` naming every one.
 */
export function parseLineColumns(raw: unknown, allowed: readonly string[] = PRINT_LINE_COLUMN_KEYS): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  const items = typeof raw === 'string' ? [raw] : raw
  if (!Array.isArray(items)) throw new UnknownLineColumnsError([String(raw)])
  const known = allowed === PRINT_LINE_COLUMN_KEYS ? KNOWN : new Set(allowed)
  const keys: string[] = []
  const unknown: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') {
      unknown.push(String(item))
      continue
    }
    for (const part of item.split(',')) {
      const key = part.trim()
      if (!key) continue
      if (!known.has(key)) {
        if (!unknown.includes(key)) unknown.push(key)
      } else if (!keys.includes(key)) {
        keys.push(key)
      }
    }
  }
  if (unknown.length) throw new UnknownLineColumnsError(unknown)
  return keys
}

/**
 * What a column's figure takes to be seen. A `gr:` column prints the ARTICLE's field, and its key is the Products
 * list's column key for that field, so the list's rule prices it (`capsOfSortKey`, FR-27.11.C.3): the buying price and
 * „Доставна цена" the cost figures, the selling price and every other slot its level. A line's own column prints the
 * document, which whoever may open it reads whole.
 */
export function capsOfLineColumn(key: string): CapabilityId[] {
  return key.startsWith(PRODUCT_COLUMN_PREFIX) ? capsOfSortKey(key.slice(PRODUCT_COLUMN_PREFIX.length)) : []
}

/** The keys this grant prints: a `gr:` column whose figure its role does not see goes, whatever was asked (FR-27). */
export function visibleLineColumns(grant: Grant | null | undefined, keys: readonly string[]): string[] {
  return keys.filter((key) => capsOfLineColumn(key).every((cap) => seesLevel(grant, cap)))
}

/** The price slot a `gr:` tier column prints, by its stored name („Цена 1"), or null for any other column. */
export function tierOfLineColumn(key: string): string | null {
  const prefix = `${PRODUCT_COLUMN_PREFIX}${PRICE_TIER_COLUMN_PREFIX}`
  if (!key.startsWith(prefix)) return null
  return PRICE_TIERS.find((t) => t.key === key.slice(prefix.length))?.name ?? null
}
