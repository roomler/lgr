import type { Filter, IProduct, IStockLevel } from 'dal'
import { PRICE_DECIMALS, QTY_DECIMALS, roundTo } from 'config/price-precision'
import { tierFinalPrice } from 'config/price-tiers'
import type { ProductExportColumn } from 'config/product-export'
import { hasNoReorderLevels, reorderPosition, toOrderQuantity } from 'config/reorder-quantity'
import { invoiceDocI18n } from 'reporting/invoice-doc.i18n'
import { getRepos } from '../context.js'
import { documentDay } from './local-day.js'
import { getProductsSupplyTotals, type SupplyTotals } from './product-supply.service.js'
import { getSupplierFacts, type SupplierFact } from './product-suppliers.service.js'
import { getRecordedSupplierNames, type RecordedSupplierName } from './recorded-suppliers.service.js'

/**
 * The cells of the Products export (`config/product-export`): each column read as the Products grid reads it
 * (`ui-shared/.../ProductCell.vue`, `useProductList`), from the same services, a batch of articles at a time.
 *
 *   - stock and the stock badges: the stock levels, of the filter's warehouse or of all of them;
 *   - reserved and on order: `getProductsSupplyTotals`, the call behind the grid's badges (FR-22.45);
 *   - suppliers, last purchase, last cost: `getSupplierFacts` + the recorded suppliers (FR-28.6, FR-28.9);
 *   - to order: `config/reorder-quantity`, the grid's and the order dialog's one rule.
 *
 * A figure the grid shows as a dash is an empty cell; every figure is a number (so Excel sums it), rounded to the
 * app's precision (`config/price-precision`), and a date is a date.
 */

/** The columns that read the stock levels, the supply totals, and the supplier facts. */
const STOCK_KEYS: ReadonlySet<string> = new Set(['stock', 'stockByWarehouse', 'toOrder'])
const SUPPLY_KEYS: ReadonlySet<string> = new Set(['reserved', 'onOrder', 'toOrder'])
const SUPPLIER_KEYS: ReadonlySet<string> = new Set(['suppliers', 'lastPurchase', 'lastCost'])

/** The article fields a column reads (the id always comes). A tier reads the slots' names and prices only. */
const FIELDS_OF: Readonly<Record<string, readonly string[]>> = {
  sku: ['sku'], code: ['code'], tariffCode: ['tariffCode'], barcode: ['barcode'], name: ['name'],
  description: ['description'], category: ['category'], type: ['type'], tags: ['tags'], unit: ['unit'],
  minStockLevel: ['minStockLevel'], maxStockLevel: ['maxStockLevel'],
  toOrder: ['trackInventory', 'minStockLevel', 'maxStockLevel'],
  purchasePrice: ['purchasePrice'], sellingPrice: ['sellingPrice'], taxRate: ['taxRate'], isActive: ['isActive'],
}
const TIER_FIELDS = ['priceTiers.name', 'priceTiers.finalPrice']

/** The projection the batches are read with: the fields of the columns asked, nothing else (an empty one reads all). */
export function productFieldsFor(columns: readonly ProductExportColumn[]): string[] {
  const fields = new Set<string>(['id'])
  for (const c of columns) for (const f of c.tier ? TIER_FIELDS : FIELDS_OF[c.key] ?? []) fields.add(f)
  return [...fields]
}

interface Level { warehouseId: string; quantity: number }

/** What a batch of articles needs from elsewhere: read once per batch, and only for the columns asked. */
export interface SideData {
  levels: Map<string, Level[]>
  supply: Record<string, SupplyTotals>
  facts: Record<string, SupplierFact[]>
  recorded: Map<string, RecordedSupplierName[]>
}

export interface SideDataNeeds {
  /** The filter's warehouse: the stock and supply figures are of it alone. */
  warehouseId?: string
  /** The last cost is asked and shown: the facts carry their prices. */
  includePrices: boolean
}

export async function loadSideData(orgId: string, ids: string[], keys: ReadonlySet<string>, needs: SideDataNeeds): Promise<SideData> {
  const wants = (set: ReadonlySet<string>) => [...keys].some((k) => set.has(k))
  const [levels, supply, facts, recorded] = await Promise.all([
    wants(STOCK_KEYS) ? stockLevelsOf(orgId, ids, needs.warehouseId) : new Map<string, Level[]>(),
    wants(SUPPLY_KEYS) ? getProductsSupplyTotals(orgId, ids, { warehouseId: needs.warehouseId }) : {},
    wants(SUPPLIER_KEYS) ? getSupplierFacts(orgId, ids, { includePrices: needs.includePrices }) : {},
    keys.has('suppliers') ? getRecordedSupplierNames(orgId, ids) : new Map<string, RecordedSupplierName[]>(),
  ])
  return { levels, supply, facts, recorded }
}

async function stockLevelsOf(orgId: string, ids: string[], warehouseId: string | undefined): Promise<Map<string, Level[]>> {
  const where: Filter<IStockLevel> = { orgId, productId: { $in: ids }, ...(warehouseId ? { warehouseId } : {}) }
  const rows = await getRepos().stockLevels.findMany(where, {}, { select: ['productId', 'warehouseId', 'quantity'] })
  const out = new Map<string, Level[]>()
  for (const s of rows) {
    if (!s.productId) continue
    const list = out.get(String(s.productId)) ?? []
    list.push({ warehouseId: String(s.warehouseId), quantity: Number(s.quantity) || 0 })
    out.set(String(s.productId), list)
  }
  return out
}

/** The organization's warehouse names, for „<warehouse>: <qty>". A handful: read whole, once per export. */
export async function warehouseNamesOf(orgId: string): Promise<Map<string, string>> {
  const rows = await getRepos().warehouses.findMany({ orgId }, {}, { select: ['name'] })
  return new Map(rows.map((w) => [String(w.id), String(w.name ?? '')]))
}

export interface CellContext {
  locale: string
  /** `labels.yes` / `labels.no`: an active article, and a deactivated one. */
  yes: string
  no: string
  warehouseNames: ReadonlyMap<string, string>
  /** The org's zone: a last purchase known only from a movement is the moment it was booked (#1919). */
  zone: string
}

const NUMBER_LOCALE: Readonly<Record<string, string>> = { en: 'en-US', bg: 'bg-BG', de: 'de-DE', mk: 'mk-MK' }
const LIST_SEPARATOR = '; '

const price = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : roundTo(v, PRICE_DECIMALS))
const qty = (v: number): number => roundTo(v, QTY_DECIMALS)
/** A figure the grid shows only when it is there: none, or zero, is a dash. */
const figure = (v: unknown): number | null => (Number(v) ? qty(Number(v)) : null)
const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v))

const QTY_FORMATS = new Map<string, Intl.NumberFormat>()

/** A quantity as the grid's badge prints it, in the reader's language (one formatter per language, not per cell). */
function qtyText(n: number, locale: string): string {
  let format = QTY_FORMATS.get(locale)
  if (!format) {
    format = new Intl.NumberFormat(NUMBER_LOCALE[locale] ?? 'en-US', { maximumFractionDigits: QTY_DECIMALS })
    QTY_FORMATS.set(locale, format)
  }
  return format.format(n)
}

/** On hand, over the warehouses in scope: what the grid's stock badges add up to. */
function onHand(levels: readonly Level[]): number {
  return qty(levels.reduce((sum, l) => sum + l.quantity, 0))
}

/** The supplier names the grid's Suppliers cell lists: who the documents name (most recent first), then who a person recorded. */
function supplierNames(facts: readonly SupplierFact[], recorded: readonly RecordedSupplierName[]): string {
  const names = facts.map((f) => f.supplierName || '—')
  const named = new Set(facts.map((f) => f.supplierId))
  for (const r of recorded) if (!named.has(r.supplierId)) names.push(r.supplierName || '—')
  return names.join(LIST_SEPARATOR)
}

const NO_SUPPLY: SupplyTotals = { reserved: 0, incoming: 0, reservedIncoming: 0, planned: 0 }

/** One cell: the column's value for the article, as the grid shows it (`null` where the grid shows a dash). */
export function cellOf(col: ProductExportColumn, p: Partial<IProduct> & { id: string }, side: SideData, ctx: CellContext): unknown {
  if (col.tier) {
    const v = tierFinalPrice(p.priceTiers, col.tier)
    return v > 0 ? price(v) : null
  }
  const levels = side.levels.get(p.id) ?? []
  const supply = side.supply[p.id] ?? NO_SUPPLY
  const facts = side.facts[p.id] ?? []
  switch (col.key) {
    case 'type': return invoiceDocI18n(ctx.locale).article.types[p.type as keyof ReturnType<typeof invoiceDocI18n>['article']['types']] ?? text(p.type)
    case 'tags': return (p.tags ?? []).join(LIST_SEPARATOR)
    case 'stock': return levels.some((l) => l.quantity !== 0) ? onHand(levels) : null
    case 'stockByWarehouse':
      return levels
        .filter((l) => l.quantity !== 0)
        .map((l) => ({ name: ctx.warehouseNames.get(l.warehouseId) ?? '', quantity: l.quantity }))
        .sort((a, b) => a.name.localeCompare(b.name, 'bg'))
        .map((l) => `${l.name}: ${qtyText(l.quantity, ctx.locale)}`)
        .join(LIST_SEPARATOR)
    case 'reserved': return figure(supply.reserved)
    case 'onOrder': return figure(supply.incoming)
    case 'suppliers': return supplierNames(facts, side.recorded.get(p.id) ?? [])
    case 'lastPurchase': return documentDay(facts[0]?.lastPurchasedAt, ctx.zone) || null
    case 'lastCost': return price(facts[0]?.lastUnitPrice)
    case 'minStockLevel': return figure(p.minStockLevel)
    case 'maxStockLevel': return figure(p.maxStockLevel)
    case 'toOrder': {
      if (hasNoReorderLevels(p)) return null
      const q = toOrderQuantity(p, reorderPosition(onHand(levels), supply.reserved, supply.incoming))
      return q === null ? null : qty(q)
    }
    case 'purchasePrice': return price(p.purchasePrice)
    case 'sellingPrice': return price(p.sellingPrice)
    case 'taxRate': return p.taxRate === undefined || p.taxRate === null ? null : roundTo(p.taxRate, 3)
    case 'isActive': return p.isActive !== false ? ctx.yes : ctx.no
    default: return text((p as Record<string, unknown>)[col.key])
  }
}
