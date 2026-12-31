import type { IProduct } from 'dal'
import { capOfTier, redactProducts, seesCosts, seesLevel } from 'config/access'
import {
  PRODUCT_EXPORT_LIMITS,
  productExportColumn,
  type ProductExportColumn,
  type ProductExportFormat,
  type ProductExportRequest,
  type ProductExportTooMany,
} from 'config/product-export'
import type { CellType } from 'reporting/excel/base.excel'
import { generateReportExcel, type ReportSheetColumn } from 'reporting/excel/report.excel'
import { exportI18n } from 'reporting/i18n'
import { generateReportPdf, type ReportPdfColumn, type ReportPdfOptions } from 'reporting/pdf/report.pdf'
import { getRepos } from '../context.js'
import { can, grantOf, type AccessCaller } from './access/evaluate.js'
import { orgDayName, orgTimeZone } from './org-day.js'
import { getOrgLogoDataUri } from './org-logo.service.js'
import { cellOf, loadSideData, productFieldsFor, warehouseNamesOf, type CellContext } from './product-export-cells.js'
import { exportRowIds, type ExportRowsRefusal, type ProductExportInput } from './product-export-rows.js'
import { canSeeSupplierFacts } from './product-suppliers.service.js'

/**
 * The Products page's Export (owner, 2026-12-10): `POST /org/:orgId/warehouse/product/export`, the contract in
 * `config/product-export`. The ticked articles, every article the list's filter matches, or every active one, in the
 * list's order, with the columns the person chose, as an Excel sheet or a PDF in the reports' house style.
 *
 *   - Who: `products.export` (the route rule and the controller). Each column also needs what the grid needs to
 *     show it (`needs`), decided from the session, never from the request; a column the caller may not see is
 *     dropped and its figures are never read. The articles go through `redactProducts` as the list's do.
 *   - How many: the ids are read first, in order; more than the format holds (`PRODUCT_EXPORT_LIMITS`) is a 422
 *     `too_many` and nothing is rendered.
 *   - How: the rows are read a batch at a time with only the fields the columns read, each batch's stock, supply and
 *     supplier facts in one call each (`product-export-cells.ts`). The Excel sheet is written batch by batch (the
 *     streaming writer), so a whole catalogue is never held as rows; a PDF holds at most 5,000.
 *   - No audit entry: the invoicing list exports write none either.
 */

export interface ProductExportOptions {
  /** The rows a format holds (tests pass small ones); the contract's otherwise. */
  limits?: Partial<Record<ProductExportFormat, number>>
  /** Articles read per batch. */
  batchSize?: number
}

export type ProductExportRefusal =
  | ExportRowsRefusal
  | { statusCode: 422; body: ProductExportTooMany }
  | { statusCode: 422; body: { code: 'no_columns'; message: string } }
  | { statusCode: 503; body: { code: 'pdf_unavailable'; message: string; detail?: string } }

export interface ProductExportFile {
  /** A plain byte array: a response body takes no `Buffer<ArrayBufferLike>`. */
  bytes: Uint8Array<ArrayBuffer>
  contentType: string
  filename: string
}

const BATCH_SIZE = 500
/**
 * Rows handed to the renderer at a time. A streamed sheet gives the event loop a turn after each group, so building
 * and writing them is never one long stretch (a whole 1000-row batch held other requests up for ~0.5 s).
 */
const GROUP = 200

const LOCALES = new Set(['en', 'bg', 'de', 'mk'])
/** The file's title when the SPA sends none, and the PDF's row count label. */
const ARTICLES: Readonly<Record<string, string>> = { en: 'Articles', bg: 'Артикули', de: 'Artikel', mk: 'Артикли' }

const CONTENT_TYPE: Readonly<Record<ProductExportFormat, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
}

/** The columns that read the stock levels: the grid reads them through `warehouse/stock-level`, which asks for this. */
const STOCK_COLUMNS: ReadonlySet<string> = new Set(['stock', 'stockByWarehouse', 'reserved', 'onOrder', 'toOrder'])

/** May this session see the column? The contract's `needs`, and the stock lookup the grid's figures come through. */
function mayShow(col: ProductExportColumn, user: AccessCaller | null | undefined): boolean {
  const grant = grantOf(user)
  if (STOCK_COLUMNS.has(col.key) && !can(user, 'stock-levels.lookup')) return false
  return (col.needs ?? []).every((need) => {
    switch (need) {
      case 'costs': return seesCosts(grant)
      case 'suppliers': return canSeeSupplierFacts(user)
      case 'selling': return seesLevel(grant, 'products.price:selling')
      case 'tier': return seesLevel(grant, capOfTier(col.tier))
      default: return false
    }
  })
}

/** The request's columns the export carries, in its order: each known one, once, that the caller may see. */
export function visibleExportColumns(keys: readonly string[], user: AccessCaller | null | undefined): ProductExportColumn[] {
  const out: ProductExportColumn[] = []
  const seen = new Set<string>()
  for (const key of keys) {
    const col = productExportColumn(key)
    if (!col || seen.has(key) || !mayShow(col, user)) continue
    seen.add(key)
    out.push(col)
  }
  return out
}

function cellTypeOf(col: ProductExportColumn): CellType {
  if (col.tier) return 'price'
  switch (col.key) {
    case 'stock': case 'reserved': case 'onOrder': case 'minStockLevel': case 'maxStockLevel': case 'toOrder': return 'quantity'
    case 'lastCost': case 'purchasePrice': case 'sellingPrice': return 'price'
    case 'taxRate': return 'percent'
    case 'lastPurchase': return 'date'
    default: return 'text'
  }
}

/** Room for the long texts: Excel widths (characters) and PDF weights (relative). */
const SHEET_WIDTH: Readonly<Record<string, number>> = { name: 50, description: 50, suppliers: 40, stockByWarehouse: 40, tags: 30 }
const PDF_WEIGHT: Readonly<Record<string, number>> = { name: 40, description: 30, suppliers: 24, stockByWarehouse: 24 }

const localeOf = (req: Pick<ProductExportRequest, 'locale'>): string => {
  const l = String(req.locale ?? '').toLowerCase().slice(0, 2)
  return LOCALES.has(l) ? l : 'en'
}

/** A column's heading: the SPA's word for it (`labels`), else the slot's stored name, else the key. */
const headingOf = (col: ProductExportColumn, labels: Record<string, string>): string => labels[col.key]?.trim() || col.tier || col.key

interface PreparedExport {
  columns: ProductExportColumn[]
  count: number
  rows: () => AsyncGenerator<Record<string, unknown>[]>
  locale: string
  title: string
}

/**
 * Who may see what, which articles, how many: everything the export decides before it renders. Its rows are read
 * when asked for, a batch at a time.
 */
export async function prepareProductExport(
  orgId: string,
  req: ProductExportInput,
  user: AccessCaller | null | undefined,
  opts: ProductExportOptions = {},
): Promise<{ refusal: ProductExportRefusal } | PreparedExport> {
  const columns = visibleExportColumns(req.columns ?? [], user)
  if (!columns.length) {
    return { refusal: { statusCode: 422, body: { code: 'no_columns', message: 'None of the columns asked for is one this export carries for your role.' } } }
  }
  const scoped = await exportRowIds(orgId, req, user)
  if ('refusal' in scoped) return scoped
  const limit = opts.limits?.[req.format] ?? PRODUCT_EXPORT_LIMITS[req.format]
  if (scoped.ids.length > limit) {
    return { refusal: { statusCode: 422, body: { code: 'too_many', count: scoped.ids.length, limit, format: req.format } } }
  }

  const locale = localeOf(req)
  const labels = req.labels ?? {}
  const keys = new Set(columns.map((c) => c.key))
  const ctx: CellContext = {
    locale,
    yes: labels.yes?.trim() || 'Yes',
    no: labels.no?.trim() || 'No',
    warehouseNames: keys.has('stockByWarehouse') ? await warehouseNamesOf(orgId) : new Map(),
    zone: await orgTimeZone(orgId),
  }
  const select = productFieldsFor(columns)
  const batchSize = Math.max(1, opts.batchSize ?? BATCH_SIZE)
  const { ids, warehouseId } = scoped
  const grant = grantOf(user)

  async function* rows(): AsyncGenerator<Record<string, unknown>[]> {
    const products = getRepos().products
    for (let i = 0; i < ids.length; i += batchSize) {
      const chunk = ids.slice(i, i + batchSize)
      const [found, side] = await Promise.all([
        products.findMany({ orgId, id: { $in: chunk } }, {}, { select }),
        loadSideData(orgId, chunk, keys, { warehouseId, includePrices: keys.has('lastCost') }),
      ])
      // FR-27.6 / FR-27.11: absent, not blanked, as the list's rows are; the columns were already cut to the role.
      const byId = new Map(redactProducts(grant, found).map((p: IProduct) => [String(p.id), p]))
      let group: Record<string, unknown>[] = []
      for (const id of chunk) {
        const p = byId.get(id)
        if (!p) continue
        group.push(Object.fromEntries(columns.map((c) => [c.key, cellOf(c, p, side, ctx)])))
        if (group.length === GROUP) {
          yield group
          group = []
        }
      }
      if (group.length) yield group
    }
  }

  return { columns, count: ids.length, rows, locale, title: req.title?.trim() || ARTICLES[locale] }
}

async function orgOf(orgId: string): Promise<{ name: string; logo?: unknown }> {
  const org = await getRepos().orgs.findById(orgId)
  return { name: org?.name ?? '', logo: org?.logo }
}

/** The PDF's whole input (at most `PRODUCT_EXPORT_LIMITS.pdf` rows): what `buildReportHtml` lays out. */
export async function productExportPdfOptions(
  orgId: string,
  req: ProductExportInput,
  user: AccessCaller | null | undefined,
  opts: ProductExportOptions = {},
): Promise<{ refusal: ProductExportRefusal } | { options: ReportPdfOptions & { generated: string } }> {
  const prepared = await prepareProductExport(orgId, { ...req, format: 'pdf' }, user, opts)
  if ('refusal' in prepared) return prepared
  const labels = req.labels ?? {}
  const rows: Record<string, unknown>[] = []
  for await (const batch of prepared.rows()) rows.push(...batch)
  const org = await orgOf(orgId)
  const columns: ReportPdfColumn[] = prepared.columns.map((c) => ({
    key: c.key, header: headingOf(c, labels), type: cellTypeOf(c), ...(PDF_WEIGHT[c.key] ? { weight: PDF_WEIGHT[c.key] } : {}),
  }))
  return {
    options: {
      title: prepared.title,
      orgName: org.name,
      columns,
      rows,
      generated: await orgDayName(orgId),
      locale: prepared.locale,
      logo: (await getOrgLogoDataUri(orgId)) ?? org.logo,
      labels: {
        generated: labels.generated?.trim() || exportI18n(prepared.locale).meta.generated,
        rows: labels.rows?.trim() || ARTICLES[prepared.locale],
      },
      extraMeta: (req.meta ?? []).slice(0, 8),
      headWhenEmpty: true,
    },
  }
}

/** The export as a file: the route's whole answer, or why there is none. */
export async function exportProducts(
  orgId: string,
  req: ProductExportInput,
  user: AccessCaller | null | undefined,
  opts: ProductExportOptions = {},
): Promise<{ refusal: ProductExportRefusal } | { file: ProductExportFile }> {
  const filename = `products-${await orgDayName(orgId)}.${req.format}`
  if (req.format === 'pdf') {
    const built = await productExportPdfOptions(orgId, req, user, opts)
    if ('refusal' in built) return built
    let bytes: Uint8Array<ArrayBuffer> | undefined
    let detail: string | undefined
    try {
      const pdf = await generateReportPdf(built.options)
      if (pdf) bytes = new Uint8Array(pdf)
    } catch (e) {
      detail = e instanceof Error ? e.message.slice(0, 300) : undefined
    }
    if (!bytes) {
      return { refusal: { statusCode: 503, body: { code: 'pdf_unavailable', message: 'PDF export is temporarily unavailable. Use Excel export or retry.', ...(detail ? { detail } : {}) } } }
    }
    return { file: { bytes, contentType: CONTENT_TYPE.pdf, filename } }
  }

  const prepared = await prepareProductExport(orgId, req, user, opts)
  if ('refusal' in prepared) return prepared
  const labels = req.labels ?? {}
  const org = await orgOf(orgId)
  const columns: ReportSheetColumn[] = prepared.columns.map((c) => ({
    key: c.key, header: headingOf(c, labels), type: cellTypeOf(c), ...(SHEET_WIDTH[c.key] ? { width: SHEET_WIDTH[c.key] } : {}),
  }))
  const xlsx = await generateReportExcel({
    title: prepared.title,
    orgName: org.name,
    columns,
    rows: prepared.rows(),
    meta: req.meta ?? [],
  })
  return { file: { bytes: new Uint8Array(xlsx), contentType: CONTENT_TYPE.xlsx, filename } }
}
