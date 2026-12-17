import { Product, ProductCategory, Warehouse } from 'db/models'
import type { Grant } from 'config/access'
import type { DocEmailItem } from 'config/doc-email'
import {
  ORDER_SHEET_LINE_COLUMN_KEYS, PRODUCT_COLUMN_PREFIX, UnknownLineColumnsError, parseLineColumns, visibleLineColumns,
} from 'config/print-line-columns'
import type { PrintArticle, PrintLineSpec } from 'reporting/print-line-columns'
import type { InvoiceExportRow } from 'reporting/excel/invoicing-list.excel'

/**
 * `lineColumns` on the routes that print a document (2026-12-10): `GET /invoicing/export/:id`, the single mail
 * (`POST /invoicing/export/:id/email`), the mail of ticked documents (`doc-email.controller.ts`), and the order sheets.
 * The routes make one call each here; what the keys mean is `config/print-line-columns`, what they print is
 * `reporting/print-line-columns`.
 */

/** A `lineColumns` that names a key the print does not know: 422, naming every one. */
export interface LineColumnsRefusal {
  code: 'unknown_line_column'
  message: string
  unknown: string[]
  /** The batch mail: the item whose own list named them. Absent when the request's list did. */
  id?: string
}

/** The keys asked for (undefined: no `lineColumns`, the legacy print), or the refusal. */
export type LineColumnsAsked = { keys: string[] | undefined; refused?: undefined } | { keys?: undefined; refused: LineColumnsRefusal }

export function lineColumnsAsked(raw: unknown, allowed?: readonly string[]): LineColumnsAsked {
  try {
    return { keys: parseLineColumns(raw, allowed) }
  } catch (e) {
    if (!(e instanceof UnknownLineColumnsError)) throw e
    return { refused: { code: 'unknown_line_column', message: e.message, unknown: e.unknown } }
  }
}

/**
 * A mail's `lineColumns`: checked as the download's are (an unknown key is still 422), then without its `gr:` keys.
 * A mail leaves the house, so it never carries the article's own fields (its buying price, its price slots, its
 * category): only the download of a supplier bill prints them, to a role that sees them.
 */
export function mailLineColumnsAsked(raw: unknown, allowed?: readonly string[]): LineColumnsAsked {
  const asked = lineColumnsAsked(raw, allowed)
  return asked.keys ? { keys: asked.keys.filter((k) => !k.startsWith(PRODUCT_COLUMN_PREFIX)) } : asked
}

/**
 * The batch mail's columns (`POST /invoicing/export/email`): the request's `lineColumns`, for every kind, and on an
 * item of the invoice collection its own, which wins. One batch may hold an invoice, a credit note and a proforma, and
 * each type has its own grid choice. Each list is checked like the request's, and a refusal of an item's names the
 * item; every list then loses its `gr:` keys (`mailLineColumnsAsked`). An order's item carries no list of its own.
 */
export function batchMailLineColumns(kind: string, raw: unknown, items: readonly DocEmailItem[]):
  { refused: LineColumnsRefusal } | { refused?: undefined; lineColumns: string[] | undefined; items: DocEmailItem[] } {
  const invoice = kind === 'invoice'
  const asked = mailLineColumnsAsked(raw, invoice ? undefined : ORDER_SHEET_LINE_COLUMN_KEYS)
  if (asked.refused) return { refused: asked.refused }
  const out: DocEmailItem[] = []
  for (const { lineColumns, ...item } of items) {
    const own = invoice ? mailLineColumnsAsked(lineColumns) : { keys: undefined }
    if (own.refused) return { refused: { ...own.refused, id: item.id } }
    out.push(own.keys ? { ...item, lineColumns: own.keys } : item)
  }
  return { lineColumns: asked.keys, items: out }
}

const ARTICLE_FIELDS = { code: 1, tariffCode: 1, type: 1, category: 1, categoryId: 1, unit: 1, purchasePrice: 1, sellingPrice: 1, taxRate: 1, priceTiers: 1 }

/**
 * What a document prints its lines with, for this caller: the keys it may see, and what the lines' ids name.
 *
 * - FR-27: a `gr:` column whose figure the caller's role does not see goes, whatever was asked (`visibleLineColumns`).
 * - A `gr:` column is a supplier bill's (its grid's product columns): only an INCOMING document prints one. An
 *   outgoing one goes to its customer, who is never shown what the goods cost.
 * - The lines' articles, their categories and their warehouses are read once each (`$in`), and only when a column
 *   reads them.
 */
export async function printLineSpec(orgId: string, invoice: any, keys: readonly string[] | undefined, grant: Grant | null | undefined): Promise<PrintLineSpec | undefined> {
  return lineSpecOf(orgId, invoice?.lines || [], keys, grant, invoice?.direction === 'incoming')
}

/**
 * A list export's line table (`POST /invoicing/export/list`, #1348): `printLineSpec` over every document of the list at
 * once, so the articles, their categories and the warehouses are read once for the whole list. A `gr:` column prints
 * only when every document is incoming, as on a single document.
 */
export async function listLineSpec(orgId: string, invoices: readonly any[], keys: readonly string[] | undefined, grant: Grant | null | undefined): Promise<PrintLineSpec | undefined> {
  const lines = invoices.flatMap((inv) => inv?.lines || [])
  return lineSpecOf(orgId, lines, keys, grant, invoices.length > 0 && invoices.every((inv) => inv?.direction === 'incoming'))
}

async function lineSpecOf(orgId: string, lines: readonly any[], keys: readonly string[] | undefined, grant: Grant | null | undefined, productColumns: boolean): Promise<PrintLineSpec | undefined> {
  if (!keys) return undefined
  const shown = visibleLineColumns(grant, keys).filter((k) => productColumns || !k.startsWith(PRODUCT_COLUMN_PREFIX))
  const idsOf = (field: string) => [...new Set(lines.map((l) => l?.[field]).filter(Boolean).map(String))]
  const readsArticles = shown.some((k) => k === 'code' || k === 'tariffCode' || k.startsWith(PRODUCT_COLUMN_PREFIX))
  const productIds = readsArticles ? idsOf('productId') : []
  const warehouseIds = shown.includes('warehouse') ? idsOf('warehouseId') : []

  const [products, warehouses] = await Promise.all([
    productIds.length ? Product.find({ orgId, _id: { $in: productIds } }, ARTICLE_FIELDS).lean().exec() : [],
    warehouseIds.length ? Warehouse.find({ orgId, _id: { $in: warehouseIds } }, { name: 1 }).lean().exec() : [],
  ])
  // A category by its name, as the grid's column shows it; the article's own copy of the name when it names none.
  const categoryIds = shown.includes(`${PRODUCT_COLUMN_PREFIX}categoryId`)
    ? [...new Set(products.map((p) => p.categoryId).filter(Boolean).map(String))]
    : []
  const categories = categoryIds.length
    ? await ProductCategory.find({ orgId, _id: { $in: categoryIds } }, { name: 1 }).lean().exec()
    : []
  const categoryName = new Map(categories.map((c) => [String(c._id), String(c.name ?? '')]))

  const articles = new Map<string, PrintArticle>(products.map((p): [string, PrintArticle] => [String(p._id), {
    code: p.code,
    tariffCode: p.tariffCode,
    type: p.type,
    category: (p.categoryId && categoryName.get(String(p.categoryId))) || p.category,
    unit: p.unit,
    purchasePrice: p.purchasePrice,
    sellingPrice: p.sellingPrice,
    taxRate: p.taxRate,
    priceTiers: p.priceTiers,
  }]))
  return {
    keys: shown,
    articles,
    warehouses: new Map(warehouses.map((w): [string, string] => [String(w._id), String(w.name ?? '')])),
  }
}

/**
 * The single sheet's row and line spec. With `lineColumns` the row takes the document's own lines: an export row's
 * keep no ids (`toExportRows`), and a document exported on its own keeps its own amounts, as its row does.
 */
export async function sheetWithLines(orgId: string, invoice: any, row: InvoiceExportRow, keys: readonly string[] | undefined, grant: Grant | null | undefined): Promise<{ row: InvoiceExportRow; spec?: PrintLineSpec }> {
  const spec = await printLineSpec(orgId, invoice, keys, grant)
  return spec ? { row: { ...row, lines: invoice.lines || [] }, spec } : { row }
}
