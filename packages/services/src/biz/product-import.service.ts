import type { IProduct, IProductCategory, IStockLevel } from 'dal'
import { capOfTier, seesCosts, seesLevel } from 'config/access'
import { MAX_PRICE_TIERS, PRODUCT_CODE_MAX, PRODUCT_TARIFF_CODE_MAX } from 'config/constants'
import { QTY_DECIMALS, cascadeTiers, fixTierPrice, markFollowers, roundPrice, roundTo, type CascadeTier } from 'config/price-precision'
import {
  PRODUCT_IMPORT_FIELDS,
  PRODUCT_IMPORT_HEADING_SCAN,
  PRODUCT_IMPORT_KEY_COLUMN,
  PRODUCT_IMPORT_LIMITS,
  PRODUCT_IMPORT_LIST_CAP,
  productImportField,
  type ProductImportField,
  type ProductImportFieldRefusal,
  type ProductImportOptions,
  type ProductImportProblem,
  type ProductImportRowRef,
  type ProductImportSummary,
} from 'config/product-import'
import { readFirstSheet, type SheetRow, type SheetValue } from 'reporting/excel/read-sheet.excel'
import { getRepos } from '../context.js'
import { can, grantOf, type AccessCaller } from './access/evaluate.js'
import { createAuditEntry, generateCorrelationId, recordAuditEntry } from './audit-log.service.js'
import { nextCountNumber } from './count-number.js'
import { completeInventoryCount } from './inventory-count-complete.service.js'
import { priceCountLines } from './inventory-count-pricing.js'
import {
  cellText, chooseQuantity, findHeadingRow, headerValue, headingDictionary, headingKey, isBlank, parseNumber, parseStockByWarehouse, typeWords,
} from './product-import-parse.js'
import { updateProductAs } from './product-save.service.js'

/**
 * The Products page's Import (owner, 2026-12-14, #1225): `POST /org/:orgId/warehouse/product/import`, the contract in
 * `config/product-import`. The Export's Excel file back, with any of its columns in any order.
 *
 *   - Read: the first sheet (`reporting/excel/read-sheet.excel`), its heading row found by the words the dialog sends
 *     in all four languages (`product-import-parse.ts`), each row matched to an article by SKU.
 *   - Planned: per article, each ticked field the file states and that differs, as the product form would save it
 *     (a slot's price fixed by hand, `fixTierPrice`; a new purchase price moving the slots that follow it,
 *     `cascadeTiers`); per warehouse, each quantity that differs.
 *   - A preview (`dryRun`) answers the plan and writes nothing. An apply reads the file again and writes: the missing
 *     categories (as the Categories page creates one), each changed article through the form's save
 *     (`product-save.service.ts`), and per warehouse ONE inventory count of the changed articles, completed as the
 *     count page completes one (`inventory-count-complete.service.ts`), which books its adjustment movement. One parent
 *     audit entry for the import, and each article's `update` entry under it (`correlationId`).
 *   - Who: `products.edit` (the route); a price only for a role that sees its level, a quantity only with
 *     `inventory-counts.create`, a new category only with `categories.create`. Asked for anyway: 403, nothing written.
 */

export interface ProductImportRefusal {
  statusCode: 400 | 403 | 413 | 422
  body: { code: string; message: string; [k: string]: unknown }
}

export interface ImportUpload {
  bytes: Uint8Array
  fileName: string
  options: ProductImportOptions
}

type Caller = AccessCaller & { id: string }

const refuse = (statusCode: ProductImportRefusal['statusCode'], code: string, message: string, extra: Record<string, unknown> = {}) =>
  ({ refusal: { statusCode, body: { code, message, ...extra } } })

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** The options as the dialog sends them; a request without any is a preview, so it never writes by mistake. */
function optionsOf(raw: unknown): ProductImportOptions | null {
  let v: unknown = raw
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { return null }
  }
  if (v === undefined || v === null) v = {}
  if (!isObject(v)) return null
  const headings: ProductImportOptions['headings'] = {}
  if (isObject(v.headings)) {
    for (const [language, words] of Object.entries(v.headings)) {
      if (!isObject(words)) continue
      headings[language.slice(0, 5)] = Object.fromEntries(Object.entries(words)
        .filter(([, w]) => typeof w === 'string' || (Array.isArray(w) && w.every((x) => typeof x === 'string')))
        .map(([k, w]) => [k.slice(0, 64), Array.isArray(w) ? w.slice(0, 5).map((x) => String(x).slice(0, 300)) : String(w).slice(0, 300)]))
    }
  }
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string').map((s) => s.slice(0, 200)).slice(0, 100) : undefined)
  const wh = v.stockWarehouseId
  return {
    dryRun: v.dryRun !== false,
    headings,
    ...(typeof v.language === 'string' ? { language: v.language.slice(0, 5) } : {}),
    warehouseLabels: strings(v.warehouseLabels) ?? [],
    ...(Array.isArray(v.fields) ? { fields: strings(v.fields) } : {}),
    ...(wh === null ? { stockWarehouseId: null } : typeof wh === 'string' && wh ? { stockWarehouseId: wh } : {}),
  }
}

/**
 * The upload: `file` and `options` from the multipart form. Elysia's own parse of the form is taken when it made one
 * (no body schema: `unit/write-route-bodies`), else the form is read here.
 */
export async function readImportUpload(body: unknown, request: Request): Promise<{ refusal: ProductImportRefusal } | ImportUpload> {
  const b = isObject(body) ? body : {}
  let file: unknown = b.file
  let rawOptions: unknown = b.options
  if (!(file instanceof Blob)) {
    try {
      const form = await request.formData()
      file = form.get('file')
      rawOptions = rawOptions ?? form.get('options')
    } catch { /* not a form, or already read */ }
  }
  if (!(file instanceof Blob)) return refuse(400, 'no_file', 'No file was sent: choose the Excel file the Products export wrote.')
  if (file.size > PRODUCT_IMPORT_LIMITS.bytes) {
    return refuse(413, 'too_large', `The file is larger than an import takes (${Math.round(PRODUCT_IMPORT_LIMITS.bytes / 1024 / 1024)} MB).`, { size: file.size, limit: PRODUCT_IMPORT_LIMITS.bytes })
  }
  const options = optionsOf(rawOptions)
  if (!options) return refuse(400, 'bad_options', 'The import options could not be read.')
  const fileName = file instanceof File ? String(file.name || '').slice(0, 200) : ''
  return { bytes: new Uint8Array(await file.arrayBuffer()), fileName, options }
}

// ── who may change what ──

interface ImportAccess {
  grant: ReturnType<typeof grantOf>
  counts: boolean
  createCategories: boolean
}

function refusalOf(field: ProductImportField, access: ImportAccess): ProductImportFieldRefusal | null {
  for (const need of field.needs ?? []) {
    if (need === 'costs' && !seesCosts(access.grant)) return 'costs'
    if (need === 'selling' && !seesLevel(access.grant, 'products.price:selling')) return 'level'
    if (need === 'tier') {
      const cap = capOfTier(field.tier)
      if (!seesLevel(access.grant, cap)) return cap === 'products.costs' ? 'costs' : 'level'
    }
    if (need === 'counts' && !access.counts) return 'counts'
  }
  return null
}

// ── the plan ──

interface StockChange { warehouseId: string; current: number; counted: number }

interface ArticlePlan {
  row: number
  product: IProduct
  /** The save's body: only what changes. */
  set: Record<string, unknown>
  /** The import fields that change. */
  changed: Set<string>
  /** A category to create first (its key), whose id the article then takes. */
  newCategory?: string
  stock: StockChange[]
  /** A slot the file does not state moved with the purchase price. */
  followersMoved: boolean
}

const PRODUCT_FIELDS = [
  'sku', 'name', 'code', 'tariffCode', 'category', 'categoryId', 'type', 'unit', 'minStockLevel', 'purchasePrice', 'sellingPrice',
  'priceTiers', 'trackInventory', 'isActive',
]
const TEXT_MAX: Readonly<Record<string, number>> = { code: PRODUCT_CODE_MAX, tariffCode: PRODUCT_TARIFF_CODE_MAX, unit: 50 }
const BATCH = 1000

const lower = (s: unknown) => String(s ?? '').trim().toLocaleLowerCase('bg')
const squash = (s: unknown) => String(s ?? '').replace(/\s+/g, '').toLowerCase()
const qty = (v: unknown) => roundTo(Number(v) || 0, QTY_DECIMALS)
/** An article that keeps no stock: a service, or one whose stock is not tracked. */
const keepsNoStock = (p: IProduct) => p.type === 'service' || p.trackInventory === false
/** The stored value of a field the import names by its key (`code`, `unit`, `minStockLevel` …: each a product field). */
const storedOf = (p: IProduct, key: string): unknown => p[key as keyof IProduct]

/** A price slot as stored. */
type StoredTier = IProduct['priceTiers'][number]
/** A price slot as the plan moves it: the stored slot, and the form's note of whether it follows the purchase price. */
type PlanTier = StoredTier & CascadeTier

function plainTier(t: StoredTier): PlanTier {
  return { ...t, percent: Number(t.percent) || 0, finalPrice: Number(t.finalPrice) || 0, manualOverride: !!t.manualOverride }
}

async function eachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
}

/** The org's category of this name (case and spaces around it ignored): an active one first, then one of that exact spelling. */
function categoryIndex(rows: { id: string; name: string; isActive?: boolean }[]): Map<string, { id: string; name: string; active: boolean }> {
  const out = new Map<string, { id: string; name: string; active: boolean }>()
  for (const c of rows) {
    const k = lower(c.name)
    if (!k) continue
    const had = out.get(k)
    const active = c.isActive !== false
    if (!had || (active && !had.active)) out.set(k, { id: String(c.id), name: String(c.name), active })
  }
  return out
}

export interface ProductImportRunOptions {
  /** Articles saved at a time. */
  concurrency?: number
}

export async function importProducts(
  orgId: string,
  upload: ImportUpload,
  user: Caller,
  run: ProductImportRunOptions = {},
): Promise<{ refusal: ProductImportRefusal } | { summary: ProductImportSummary }> {
  const { options } = upload
  const r = getRepos()

  // ── the sheet ──
  let sheet: Awaited<ReturnType<typeof readFirstSheet>>
  try {
    sheet = await readFirstSheet(upload.bytes, { maxRows: PRODUCT_IMPORT_LIMITS.rows + PRODUCT_IMPORT_HEADING_SCAN })
  } catch {
    return refuse(422, 'unreadable', 'The file could not be read as an Excel workbook (.xlsx). Choose the file the Products export wrote.')
  }
  const heading = findHeadingRow(sheet.rows, headingDictionary(options.headings), { prefer: options.language })
  if (!heading) {
    return refuse(422, 'no_headings', `None of the file's first ${PRODUCT_IMPORT_HEADING_SCAN} rows has the SKU column's heading beside another column's: is it a file the Products export wrote?`)
  }
  const data = sheet.rows.slice(heading.index + 1)
  if (data.length + sheet.more > PRODUCT_IMPORT_LIMITS.rows) {
    return refuse(422, 'too_many_rows', `The file has more rows than an import takes (${PRODUCT_IMPORT_LIMITS.rows}).`, { rows: data.length + sheet.more, limit: PRODUCT_IMPORT_LIMITS.rows })
  }

  // ── who may change what, and what is asked ──
  const access: ImportAccess = { grant: grantOf(user), counts: can(user, 'inventory-counts.create'), createCategories: can(user, 'categories.create') }
  const inFile = PRODUCT_IMPORT_FIELDS.filter((f) => f.columns.some((c) => heading.columns.has(c)))
  const asked = options.dryRun ? inFile.map((f) => f.key) : [...new Set(options.fields ?? [])]
  // A preview reports what the role may not change (`allowed: false`); an apply that asks for it is refused.
  const refused = options.dryRun ? [] : asked.filter((k) => {
    const f = productImportField(k)
    return f && refusalOf(f, access)
  })
  if (refused.length) {
    return refuse(403, 'field_not_allowed', `Your role may not change: ${refused.join(', ')}.`, { fields: refused })
  }
  const reading = inFile.filter((f) => asked.includes(f.key) && !refusalOf(f, access))
  if (!options.dryRun && !reading.length) return refuse(422, 'no_fields', 'Tick at least one field the file carries to update.')
  const reads = new Set(reading.map((f) => f.key))

  // ── the warehouses a quantity may go to ──
  const warehouses = await r.warehouses.findMany({ orgId }, {}, { select: ['name', 'isExternal', 'isActive'] })
  const ownWarehouses = warehouses.filter((w) => !w.isExternal && w.isActive !== false)
  const warehouseByName = new Map(warehouses.map((w) => [lower(w.name), w]))
  const stockWords = Object.values(options.headings).flatMap((h) => [h.stock].flat().filter((x): x is string => typeof x === 'string'))
  const named = headerValue(sheet.rows, heading.index, [...(options.warehouseLabels ?? []), ...stockWords])
  const fromFile = named ? ownWarehouses.find((w) => lower(w.name) === lower(named)) : undefined
  const suggestedWarehouseId = fromFile ? String(fromFile.id) : ownWarehouses.length === 1 ? String(ownWarehouses[0].id) : null
  let stockWarehouseId: string | null = options.stockWarehouseId === undefined ? suggestedWarehouseId : options.stockWarehouseId
  if (stockWarehouseId && !ownWarehouses.some((w) => String(w.id) === stockWarehouseId)) {
    return refuse(422, 'bad_warehouse', 'The warehouse chosen for the Stock column is not one of this organisation\'s own warehouses.')
  }
  if (!heading.columns.has('stock')) stockWarehouseId = null

  // ── the rows, matched by SKU ──
  const cellOf = (row: SheetRow, key: string): SheetValue => {
    const c = heading.columns.get(key)
    return c ? row.cells[c.col] ?? null : null
  }
  const readColumns = reading.flatMap((f) => f.columns)
  const problems: ProductImportProblem[] = []
  const notFound: ProductImportRowRef[] = []
  const ambiguous: ProductImportRowRef[] = []
  const repeated: (ProductImportRowRef & { firstRow: number })[] = []

  const skuRows = await r.products.findMany({ orgId }, {}, { select: ['sku'] })
  const bySku = new Map<string, string[]>()
  for (const p of skuRows) {
    const k = String(p.sku ?? '').trim()
    if (!k) continue
    const list = bySku.get(k) ?? []
    list.push(String(p.id))
    bySku.set(k, list)
  }

  const firstRowOf = new Map<string, number>()
  const matches: { row: SheetRow; sku: string; productId: string }[] = []
  for (const row of data) {
    const sku = cellText(cellOf(row, PRODUCT_IMPORT_KEY_COLUMN))
    if (!sku) {
      if (readColumns.some((c) => !isBlank(cellOf(row, c)))) problems.push({ row: row.number, code: 'no_sku' })
      continue
    }
    const first = firstRowOf.get(sku)
    if (first !== undefined) {
      repeated.push({ row: row.number, sku, firstRow: first })
      continue
    }
    firstRowOf.set(sku, row.number)
    const ids = bySku.get(sku) ?? []
    if (!ids.length) notFound.push({ row: row.number, sku })
    else if (ids.length > 1) ambiguous.push({ row: row.number, sku })
    else matches.push({ row, sku, productId: ids[0] })
  }

  // ── the articles, and what the plan reads beside them ──
  const products = new Map<string, IProduct>()
  const levels = new Map<string, Map<string, number>>()
  for (let i = 0; i < matches.length; i += BATCH) {
    const ids = matches.slice(i, i + BATCH).map((m) => m.productId)
    const [found, stock] = await Promise.all([
      r.products.findMany({ orgId, id: { $in: ids } }, {}, { select: PRODUCT_FIELDS }),
      reads.has('quantity')
        ? r.stockLevels.findMany({ orgId, productId: { $in: ids } }, {}, { select: ['productId', 'warehouseId', 'quantity'] })
        : Promise.resolve<IStockLevel[]>([]),
    ])
    for (const p of found) products.set(String(p.id), p)
    for (const s of stock) {
      const byWarehouse = levels.get(String(s.productId)) ?? new Map<string, number>()
      byWarehouse.set(String(s.warehouseId), (byWarehouse.get(String(s.warehouseId)) ?? 0) + (Number(s.quantity) || 0))
      levels.set(String(s.productId), byWarehouse)
    }
  }
  const categories = reads.has('category')
    ? categoryIndex(await r.productCategories.findMany({ orgId }, {}, { select: ['name', 'isActive'] }))
    : new Map<string, { id: string; name: string; active: boolean }>()
  const types = typeWords()
  const language = heading.language
  const newCategories = new Map<string, string>()
  const deletedCategories = new Set<string>()

  const plans: ArticlePlan[] = []
  for (const m of matches) {
    const p = products.get(m.productId)
    if (!p) continue
    const plan: ArticlePlan = { row: m.row.number, product: p, set: {}, changed: new Set(), stock: [], followersMoved: false }
    const problem = (field: string, code: ProductImportProblem['code'], value?: unknown) =>
      problems.push({ row: m.row.number, sku: m.sku, field, code, ...(value !== undefined ? { value: String(value).slice(0, 200) } : {}) })
    /** A number a field takes: none for an empty cell, a problem for one that is no number or under zero. */
    const numberOf = (key: string): number | null => {
      const v = cellOf(m.row, key)
      if (isBlank(v)) return null
      const n = parseNumber(v, language)
      if (n === null) { problem(key, 'bad_number', v); return null }
      if (n < 0) { problem(key, 'negative', v); return null }
      return n
    }
    const tierValues = new Map<string, number>()
    let newPurchase: number | undefined

    for (const f of reading) {
      if (f.kind === 'stock') continue
      const col = f.columns[0]
      const v = cellOf(m.row, col)
      if (isBlank(v)) continue
      if (f.kind === 'text') {
        const text = cellText(v)
        if (text.length > (TEXT_MAX[f.key] ?? 300)) { problem(f.key, 'too_long', text); continue }
        if (text !== String(storedOf(p, f.key) ?? '').trim()) { plan.set[f.key] = text; plan.changed.add(f.key) }
      } else if (f.kind === 'category') {
        const name = cellText(v)
        // The name the article carries, in any case, changes nothing, with a category of it or without (an article
        // may carry only the name: `products.md`).
        if (lower(name) === lower(p.category)) continue
        const cat = categories.get(lower(name))
        if (cat) {
          if (String(p.categoryId ?? '') !== cat.id || String(p.category ?? '') !== cat.name) {
            plan.set.category = cat.name
            plan.set.categoryId = cat.id
            plan.changed.add('category')
            // #1832: as before, the article goes into it and it stays deleted; the person is told before they apply.
            if (!cat.active) deletedCategories.add(cat.name)
          }
        } else if (!access.createCategories) {
          problem('category', 'category_not_allowed', name)
        } else {
          if (!newCategories.has(lower(name))) newCategories.set(lower(name), name)
          plan.newCategory = lower(name)
          plan.set.category = newCategories.get(lower(name))
          plan.changed.add('category')
        }
      } else if (f.kind === 'type') {
        const t = types.get(headingKey(cellText(v)))
        if (!t) { problem('type', 'unknown_type', v); continue }
        if (t !== p.type) { plan.set.type = t; plan.changed.add('type') }
      } else if (f.kind === 'quantity-level') {
        const n = numberOf(col)
        if (n !== null && qty(n) !== qty(storedOf(p, f.key))) { plan.set[f.key] = qty(n); plan.changed.add(f.key) }
      } else if (f.kind === 'price') {
        const n = numberOf(col)
        if (n === null) continue
        const price = roundPrice(n)
        if (f.tier) tierValues.set(f.key, price)
        else if (f.key === 'purchasePrice') {
          if (price !== roundPrice(p.purchasePrice)) { newPurchase = price; plan.set.purchasePrice = price; plan.changed.add(f.key) }
        } else if (price !== roundPrice(storedOf(p, f.key))) { plan.set[f.key] = price; plan.changed.add(f.key) }
      }
    }

    // The slots, as the product form saves them: a new purchase price moves the slots that follow it (and the margins
    // of those fixed by hand), then a price the file states for a slot is fixed by hand at it.
    if (newPurchase !== undefined || tierValues.size) {
      const stored = Array.isArray(p.priceTiers) ? p.priceTiers.map(plainTier) : []
      const tiers: PlanTier[] = stored.map((t) => ({ ...t }))
      const visible = tiers.filter((t) => seesLevel(access.grant, capOfTier(t.name)))
      const purchase = newPurchase ?? (Number(p.purchasePrice) || 0)
      markFollowers(visible, p.purchasePrice)
      if (newPurchase !== undefined) cascadeTiers(visible, newPurchase)
      const before = new Map(stored.map((t) => [squash(t.name), t]))
      const stated = new Set<string>()
      for (const [key, price] of tierValues) {
        const name = productImportField(key)!.tier!
        const k = squash(name)
        // A cell that restates the stored price states nothing: a slot that follows the purchase price moves with it.
        if (before.has(k) && roundPrice(before.get(k)!.finalPrice) === price) continue
        let tier = tiers.find((t) => squash(t.name) === k)
        if (!tier) {
          if (tiers.length >= MAX_PRICE_TIERS) { problem(key, 'no_free_slot', price); continue }
          tier = { name, percent: 0, finalPrice: 0, manualOverride: false, contactIds: [], tags: [] }
          tiers.push(tier)
        }
        stated.add(k)
        if (roundPrice(tier.finalPrice) !== price) {
          tier.finalPrice = price
          fixTierPrice(tier, purchase)
        }
        plan.changed.add(key)
      }
      const moved = tiers.some((t) => {
        const was = before.get(squash(t.name))
        return !was || was.finalPrice !== t.finalPrice || was.percent !== t.percent || was.manualOverride !== t.manualOverride
      })
      plan.followersMoved = tiers.some((t) => !stated.has(squash(t.name)) && before.get(squash(t.name))?.finalPrice !== t.finalPrice)
      if (moved) plan.set.priceTiers = tiers.map(({ followsPurchase: _note, ...t }): StoredTier => t)
    }

    // The quantity per warehouse: what the stock-by-warehouse cell names, and the Stock column for its warehouse.
    if (reads.has('quantity')) {
      const wanted = new Map<string, number[]>()
      const listed = cellOf(m.row, 'stockByWarehouse')
      const single = stockWarehouseId ? cellOf(m.row, 'stock') : null
      if ((!isBlank(listed) || !isBlank(single)) && keepsNoStock(p)) {
        problem('quantity', 'not_tracked')
      } else {
        if (!isBlank(listed)) {
          const { entries, bad } = parseStockByWarehouse(cellText(listed), language)
          for (const part of bad) problem('stockByWarehouse', 'bad_quantity', part)
          for (const e of entries) {
            const w = warehouseByName.get(lower(e.name))
            if (!w) problem('stockByWarehouse', 'unknown_warehouse', e.name)
            else if (w.isExternal) problem('stockByWarehouse', 'external_warehouse', e.name)
            else wanted.set(String(w.id), [...(wanted.get(String(w.id)) ?? []), e.quantity])
          }
        }
        if (stockWarehouseId && !isBlank(single)) {
          const n = parseNumber(single, language)
          if (n === null) problem('stock', 'bad_number', single)
          else wanted.set(stockWarehouseId, [...(wanted.get(stockWarehouseId) ?? []), qty(n)])
        }
        for (const [warehouseId, values] of wanted) {
          const current = qty(levels.get(m.productId)?.get(warehouseId))
          const chosen = chooseQuantity(current, values)
          if ('conflict' in chosen) { problem('quantity', 'quantity_conflict', chosen.conflict.join(' / ')); continue }
          if (chosen.quantity === current) continue
          if (chosen.quantity < 0) { problem('quantity', 'negative', chosen.quantity); continue }
          plan.stock.push({ warehouseId, current, counted: chosen.quantity })
        }
        if (plan.stock.length) plan.changed.add('quantity')
      }
    }
    plans.push(plan)
  }

  // ── the answer ──
  const changes = new Map<string, number>()
  for (const plan of plans) for (const k of plan.changed) changes.set(k, (changes.get(k) ?? 0) + 1)
  const stockByWarehouse = new Map<string, { articles: number; difference: number }>()
  for (const plan of plans) {
    for (const s of plan.stock) {
      const t = stockByWarehouse.get(s.warehouseId) ?? { articles: 0, difference: 0 }
      t.articles++
      t.difference = qty(t.difference + s.counted - s.current)
      stockByWarehouse.set(s.warehouseId, t)
    }
  }
  const nameOf = (id: string) => String(warehouses.find((w) => String(w.id) === id)?.name ?? '')
  const cap = <T>(list: T[]) => list.slice(0, PRODUCT_IMPORT_LIST_CAP)
  const changed = plans.filter((p) => p.changed.size)
  const summary: ProductImportSummary = {
    dryRun: options.dryRun,
    rows: data.length,
    headingRow: heading.number,
    language,
    columns: [...heading.columns].map(([key, c]) => ({ key, heading: c.heading })),
    unknownColumns: heading.unknown,
    matched: matches.length,
    changedArticles: changed.length,
    notFound: cap(notFound),
    notFoundCount: notFound.length,
    ambiguous: cap(ambiguous),
    ambiguousCount: ambiguous.length,
    repeated: cap(repeated),
    repeatedCount: repeated.length,
    fields: inFile.map((f) => {
      const why = refusalOf(f, access)
      return {
        key: f.key,
        headings: f.columns.filter((c) => heading.columns.has(c)).map((c) => heading.columns.get(c)!.heading),
        allowed: !why,
        ...(why ? { refusal: why } : {}),
        changes: changes.get(f.key) ?? 0,
      }
    }),
    tiersFollowPurchase: plans.filter((p) => p.followersMoved).length,
    newCategories: [...newCategories.values()],
    mayCreateCategories: access.createCategories,
    deletedCategories: [...deletedCategories],
    stock: {
      columns: ['stock', 'stockByWarehouse'].filter((c) => heading.columns.has(c)),
      warehouseId: stockWarehouseId,
      suggestedWarehouseId,
      warehouses: ownWarehouses.map((w) => ({ id: String(w.id), name: String(w.name ?? '') })),
      changes: [...stockByWarehouse].map(([warehouseId, t]) => ({ warehouseId, name: nameOf(warehouseId), ...t }))
        .sort((a, b) => a.name.localeCompare(b.name, 'bg')),
    },
    problems: cap(problems),
    problemCount: problems.length,
  }
  if (options.dryRun) return { summary }

  // ── the apply ──
  const correlationId = generateCorrelationId()
  const createdCategories: { id: string; name: string }[] = []
  const categoryOf = new Map<string, { id: string; name: string }>()
  for (const [key, name] of newCategories) {
    // As the Categories page's New creates one; one created meanwhile (the same name) is taken instead.
    let cat: IProductCategory | null = await r.productCategories.findOne({ orgId, name })
    if (!cat) {
      try {
        cat = await r.productCategories.create({ orgId, name, description: '', icon: '', color: '', sortOrder: 0, isActive: true, isSystem: false })
        createdCategories.push({ id: String(cat.id), name: String(cat.name) })
      } catch (e) {
        cat = await r.productCategories.findOne({ orgId, name })
        if (!cat) throw e
      }
    }
    categoryOf.set(key, { id: String(cat.id), name: String(cat.name) })
  }

  let updated = 0
  const saves = changed.filter((p) => Object.keys(p.set).length)
  await eachLimited(saves, run.concurrency ?? 8, async (plan) => {
    const body: Record<string, unknown> = { ...plan.set }
    if (plan.newCategory) {
      const cat = categoryOf.get(plan.newCategory)!
      body.category = cat.name
      body.categoryId = cat.id
    }
    const saved = await updateProductAs(orgId, String(plan.product.id), body, user, {
      existing: plan.product, correlationId, auditFields: Object.keys(body), awaitAudit: true,
    })
    if (saved) updated++
  })

  const counts: NonNullable<ProductImportSummary['applied']>['counts'] = []
  for (const w of summary.stock.changes) {
    const lines = plans.flatMap((plan) => plan.stock.filter((s) => s.warehouseId === w.warehouseId).map((s) => ({
      productId: String(plan.product.id), systemQuantity: s.current, countedQuantity: s.counted, variance: qty(s.counted - s.current),
    })))
    // Priced as the count page's save prices a count, at the stock level's average cost.
    const priced = await priceCountLines(orgId, w.warehouseId, lines)
    // One moment dates the count and gives its number its year (#1402).
    const at = new Date()
    const countNumber = await nextCountNumber(orgId, at)
    const count = await r.inventoryCounts.create({
      orgId, warehouseId: w.warehouseId, date: at, type: 'partial', status: 'in_progress', lines: priced, createdBy: user.id, countNumber,
      notes: `Products import${upload.fileName ? `: ${upload.fileName}` : ''}`,
    })
    createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'warehouse', entityType: 'inventory_count', entityId: String(count.id), entityName: countNumber, correlationId })
    const done = await completeInventoryCount(orgId, String(count.id), user, { correlationId })
    if ('refusal' in done) throw new Error(`Inventory count ${countNumber} was created but could not be completed: ${String(done.refusal.body.message ?? '')}`)
    const movementId = done.completed?.adjustmentMovementId ? String(done.completed.adjustmentMovementId) : undefined
    const movement = movementId ? await r.stockMovements.findOne({ id: movementId, orgId }) : null
    counts.push({
      id: String(count.id), number: countNumber, warehouseId: w.warehouseId,
      ...(movementId ? { movementId, movementNumber: String(movement?.movementNumber ?? '') } : {}),
    })
  }

  summary.applied = { updated, categories: createdCategories, counts }
  await recordAuditEntry({
    orgId, userId: user.id, action: 'import', module: 'warehouse', entityType: 'product', entityId: orgId, entityName: 'Products import',
    correlationId,
    changes: [{
      field: 'import', oldValue: null,
      newValue: {
        file: upload.fileName, rows: summary.rows, matched: summary.matched, fields: reading.map((f) => f.key), updated,
        categories: createdCategories.map((c) => c.name), counts: counts.map((c) => c.number),
      },
    }],
  })
  return { summary }
}
