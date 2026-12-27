/**
 * Legacy stock documents → a form-shaped StockMovement mapping. **Nothing is persisted.**
 *
 * Four PDF kinds and one spreadsheet, each with a different sign and a different warehouse
 * side:
 *
 *   стокова разписка (stokrazp)      receipt     → toWarehouseId          +
 *   2000 КОРЕКЦИЯ                    split       → both                   ±  (signed lines)
 *   складова разписка (sklrazp)      transfer    → fromWarehouseId only   −  (destination untracked)
 *   искане (sklisk)                  adjustment  → fromWarehouseId only   −  (written off)
 *   storeOperations XLSX             receipt     → toWarehouseId          +
 *
 * Two rules carried over verbatim from the CLI skills, both of which are easy to get wrong
 * and expensive to discover later:
 *
 *  1. **Costing.** Goods a разписка brings in are booked at what it says they cost, and the article's average follows
 *     by weight, as on a receipt entered by hand (#1602, the owner's ruling of 2026-12-23). A cost far from the average
 *     is said before the booking (`config/cost-jump`). ⚠ A line without a cost, a free one, one whose cost is not
 *     certain, a КОРЕКЦИЯ and goods that come back take the CURRENT average, which makes the confirm-time recompute a
 *     no-op: 0 would silently drag it down. An article without an average opens at a price somebody stated (#1571), and
 *     at 0 only where nobody stated one, which the review says before the commit (`withArrivalCosts`). ⚠ The price is
 *     what the line COST (`line-cost.ts`), not its `Цена`.
 *  2. **Idempotency.** StockMovement has no `reference` field, so the marker lives in
 *     `notes` (`stokrazp:<n>`, `corr:<n>`, `sklrazp:<n>`, `sklisk:<n>`,
 *     `storeOperations:<date>`) — the same markers `check-doc-sequences` looks for.
 */
import { deliveryNote, movementMarker as noteMarker } from 'config/movement-notes'
import { isCostJump } from 'config/cost-jump'
import { tierNameOfLabel } from 'config/price-tiers'
import { Org, Product, StockLevel, Warehouse } from 'db/models'
import { normalizeUomBg } from '../uom.utils.js'
import { clean, num } from './detect.js'
import { averageKeptWarning, costJumpWarning, currencyWarning, documentCurrency, freeLineWarning, lineCost, misfits, misfitWarning, noCostWarning, paidShares, printedValue, VAT_UNSURE, type DocumentCurrency, type KeptBecause } from './line-cost.js'
import { matchContact, matchProductsExact } from './matching.js'
import { bgDateToIso, storeLeaf } from './parse-text.js'
import { unmatchedPartnerWarning } from './supplier-name.js'
import { round2, type StoreOperationsResult } from './xlsx.js'
import type {
  DocKind,
  DocumentExtraction,
  LineDiagnostic,
  MappedMovement,
  MappedMovementLine,
  NewProductDraft,
} from './types.js'

/** Canonical price-tier slots, in order. Mirrors `seed-products` / `receive-new-products`. */
export const TIER_NAMES = [
  'Доставна цена', 'Цена на едро',
  'Цена 0', 'Цена 1', 'Цена 2', 'Цена 3', 'Цена 4', 'Цена 5',
  'Цена 6', 'Цена 7', 'Цена 8', 'Цена 9', 'Цена 10',
]

export type MovementType = 'receipt' | 'dispatch' | 'transfer' | 'adjustment' | 'return'

/** How each document kind books: movement type and which warehouse side it touches. */
export const MOVEMENT_RULES: Record<string, { type: MovementType; side: 'to' | 'from' }> = {
  goods_receipt: { type: 'receipt', side: 'to' },
  correction: { type: 'receipt', side: 'to' }, // negative lines split out as an adjustment
  transfer_note: { type: 'transfer', side: 'from' },
  issue_note: { type: 'adjustment', side: 'from' },
  store_operations: { type: 'receipt', side: 'to' },
}

export function movementMarker(kind: DocKind, key: string): string {
  return noteMarker(kind, key)
}

export interface MapMovementOptions {
  /** Warehouse to use when the document's own `Склад` doesn't resolve. */
  warehouseId?: string
  /** Override the derived movement type (the user can force one in the dialog). */
  movementType?: MovementType
  /** Fallback date when the document carries none. */
  date?: string
  /** Source file name, so the movement can carry the document it came from. */
  filename?: string
  /** The document's text: what it says of its currency and of a discount on the whole of it (`line-cost.ts`). */
  text?: string
}

/**
 * File-name family per document kind. This is NOT the marker prefix: a 2000 КОРЕКЦИЯ marks itself
 * `corr:` for idempotency but arrives in a `stokrazp_*.pdf`, and the reference names the FILE.
 */
const FILE_PREFIX: Partial<Record<DocKind, string>> = {
  goods_receipt: 'stokrazp',
  correction: 'stokrazp',
  transfer_note: 'sklrazp',
  issue_note: 'sklisk',
  store_operations: 'storeOperations',
  invoice: 'invoicem',
  cash_register: 'salesAnalysis',
}

/** The document a movement was booked from, as its file stem: `sklrazp_0000615698`. */
export function documentReference(kind: DocKind, docNumber: string, filename?: string): string | undefined {
  const stem = String(filename || '').replace(/.[A-Za-z0-9]+$/, '').trim()
  if (stem) return stem
  const prefix = FILE_PREFIX[kind]
  return prefix && docNumber ? `${prefix}_${docNumber}` : undefined
}

export interface MapMovementResult {
  /** Read fine, but the document delivers nothing (price-only разписка). */
  nothingToMove?: boolean
  /**
   * The zero-quantity lines of a price-only разписка, carrying the sale prices and tiers it
   * restates. Set only when `nothingToMove` and only for receipt-side families — a transfer or
   * write-off must not reprice. Without this the lines died here: they cannot enter a movement,
   * so the whole document committed as a no-op and its prices were lost.
   */
  priceOnly?: MappedMovementLine[]
  /** One entry per booked movement — a correction yields two (the + and the − halves). */
  movements: MappedMovement[]
  perLine: LineDiagnostic[]
  warnings: string[]
}

/**
 * Resolve the store printed on a note to one of our warehouses. Matched on the full value
 * and on the leaf after a colon, because the exports print `ОБЕКТИ:СКЛАД - 1`.
 *
 * ⚠ One of OUR warehouses: an external one (another site's, named here for transfers) is never the
 * answer, even under the same name. The note books stock, and an external warehouse keeps none.
 */
export async function resolveWarehouse(orgId: string, printed?: string | null): Promise<string | null> {
  const raw = clean(printed)
  if (!raw || /всички\s+складове/i.test(raw)) return null
  const candidates = [raw, storeLeaf(raw)].map(s => s.toLocaleLowerCase('bg'))
  const all: any[] = await Warehouse.find({ orgId, isActive: { $ne: false }, isExternal: { $ne: true } } as any, { name: 1, code: 1 }).lean()
  const hit = all.find(w =>
    candidates.includes(String(w.name || '').toLocaleLowerCase('bg'))
    || candidates.includes(String(w.code || '').toLocaleLowerCase('bg')),
  )
  return hit ? String(hit._id) : null
}

/** Current average cost per product at a warehouse — the avgCost-invariant unit cost. */
export async function avgCostMap(orgId: string, productIds: string[], warehouseId?: string): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!productIds.length) return out
  const rows: any[] = await StockLevel.find(
    { orgId, productId: { $in: productIds }, ...(warehouseId ? { warehouseId } : {}) } as any,
    { productId: 1, avgCost: 1 },
  ).lean()
  for (const r of rows) {
    const id = String(r.productId)
    if (!out.has(id)) out.set(id, Number(r.avgCost) || 0)
  }
  return out
}

/**
 * Each matched product's CURRENT tiers and buying price. The staged overlay has to start from what
 * the product already has: `line.priceTiers` REPLACES the product's array on commit, so building
 * it from a blank slate silently wiped every slot the разписка didn't carry.
 */
async function productPriceMap(orgId: string, productIds: string[]): Promise<Map<string, { tiers: any[]; purchasePrice: number }>> {
  const out = new Map<string, { tiers: any[]; purchasePrice: number }>()
  if (!productIds.length) return out
  const rows: any[] = await Product.find(
    { orgId, _id: { $in: productIds } } as any,
    { priceTiers: 1, purchasePrice: 1 },
  ).lean()
  for (const r of rows) out.set(String(r._id), { tiers: r.priceTiers || [], purchasePrice: Number(r.purchasePrice) || 0 })
  return out
}

/** The org's own currency, and the document's in it (`line-cost.ts#documentCurrency`). */
async function moneyOf(orgId: string, stated: string | null | undefined, text: string | undefined, date?: string | null): Promise<{ base: string; money: DocumentCurrency }> {
  const org: any = await Org.findById(orgId, { 'settings.baseCurrency': 1 }).lean()
  const base = String(org?.settings?.baseCurrency || 'EUR').toUpperCase()
  return { base, money: documentCurrency(stated, text, base, date) }
}

interface Arrivals {
  /** What the document says each line cost (`lineCost`). */
  paid: Map<MappedMovementLine, number | undefined>
  current: Map<string, { purchasePrice: number }>
  /** A line's own sentence that its figures do not agree, said where its cost is taken from them. */
  misfit?: Map<MappedMovementLine, string>
  /** Whose price the document prints: what we paid; an export's, no authority on it; what we sell for. The purchase price goes before the last two. */
  priceIs: 'cost' | 'unsure' | 'sale'
  /** #1602: a delivery, whose stated cost moves an average. A correction and goods that come back leave it. */
  delivery: boolean
  /** Lines whose price and quantity do not give their value. */
  figuresOff?: Set<MappedMovementLine>
  base: string
  money: DocumentCurrency
  /** The document's prices may be with VAT (`paidShares`). */
  vatUnsure?: boolean
}

/**
 * #1571, #1602: lines whose goods come in, each at a cost: what the document says it cost, else the average the article
 * has, else its purchase price. An average moves only by a delivery's certain cost (`overAverage`). ⚠ A wrong cost is worse than a 0, because nobody sees it: whatever is not certain is said,
 * and holds the document back from the pre-selection. Where nobody states a cost the line stays at 0: booked so, it pulls
 * down the average of whatever arrives later, and yet a free sample does cost 0. A person decides.
 */
function withArrivalCosts(lines: MappedMovementLine[], from: Arrivals, warnings: string[]): MappedMovementLine[] {
  // Two lines of one article ask once.
  const asked = new Set<string>()
  const ask = (of: 'currency' | 'cost' | 'misfit' | 'vat' | 'average', l: MappedMovementLine, warning: string | null | undefined) => {
    const key = of === 'vat' ? of : of === 'average' ? warning ?? '' : `${of} ${l.productId ?? l.sourceText ?? l.productName}`
    if (warning && !asked.has(key)) { asked.add(key); warnings.push(warning) }
  }
  return lines.map((l) => {
    const text = l.sourceText ?? l.productName
    const unsureOf = currencyWarning(text, from.money, from.base)
    if (l.productId && l.unitCost > 0) {
      // Whatever its average does, the prices it brings are written to the article.
      if (l.productUpdate) ask('currency', l, unsureOf)
      const { line, warning } = overAverage(l, text, from)
      ask('average', l, warning)
      return line
    }
    const paid = from.paid.get(l), purchase = from.current.get(String(l.productId))?.purchasePrice || undefined
    // A price in a currency nothing converts is no better than what the article is bought at.
    // A value of 0 on a document of goods we bought says that the line is free, whatever the article costs otherwise.
    const free = paid === 0
    const unitCost = (free ? 0 : from.priceIs !== 'cost' || from.money.foreign ? purchase ?? paid : paid ?? purchase) ?? 0
    if (paid) ask('currency', l, unsureOf)
    if (unitCost && unitCost === paid) {
      ask('misfit', l, from.misfit?.get(l))
      if (from.vatUnsure) ask('vat', l, VAT_UNSURE)
      if (from.priceIs === 'sale' && !purchase) ask('cost', l, `"${text}": only the price it was sold at is known — it will be booked at that cost, VERIFY before committing`)
    }
    if (free) ask('cost', l, freeLineWarning(text))
    else if (!unitCost) ask('cost', l, noCostWarning(text))
    return { ...l, unitCost, ...(free ? { free: true } : {}), ...(from.delivery && paid && unitCost === paid ? { documentCost: true } : {}) }
  })
}

/**
 * #1602: a line of an article that has an average, `l.unitCost`. A cost the document states for certain is what the goods
 * come in at. One that is not certain leaves the average, and stands beside it for a person to take.
 */
function overAverage(l: MappedMovementLine, text: string, from: Arrivals): { line: MappedMovementLine; warning?: string } {
  const average = l.unitCost, paid = from.paid.get(l), kept = { ...l, atAverage: true }
  if (!from.delivery || paid === undefined) return { line: kept }
  const because = keptBecause(l, paid, from)
  if (!because) return { line: { ...l, unitCost: paid, documentCost: true }, ...(isCostJump(paid, average) ? { warning: costJumpWarning(text, paid, average) } : {}) }
  const warning = averageKeptWarning(text, average, because)
  if (because.why === 'free' || because.why === 'foreign') return { line: kept, warning }
  return Math.abs(paid - average) < 1e-6 ? { line: { ...kept, statedAsAverage: paid } } : { line: { ...kept, statedCost: paid }, warning }
}

function keptBecause(l: MappedMovementLine, cost: number, from: Arrivals): KeptBecause | null {
  if (cost === 0) return { why: 'free' }
  if (from.money.foreign) return { why: 'foreign', currency: from.money.currency, base: from.base }
  if (from.money.unsure) return { why: 'currency', currency: from.money.currency, cost }
  if (from.vatUnsure) return { why: 'vat', cost }
  if (from.figuresOff?.has(l)) return { why: 'figures', cost }
  return from.priceIs === 'cost' ? null : { why: 'export', cost }
}

/** A price as a margin over the purchase price, in percent; 0 where either is not known. */
export const marginOver = (price: number, purchase: number): number =>
  (purchase > 0 && price > 0 ? +(((price - purchase) / purchase) * 100).toFixed(1) : 0)

/**
 * Price-tier slots for a NEW product: the delivery price in Доставна цена, sale tiers tagged by name.
 *
 * `purchase` is the article's purchase price, which each slot's margin is over. It was the delivery price itself until
 * 2026-11-15; a new article's purchase price is now taken from its „Цена 2" (`config/price-tiers`), so the caller
 * that knows it passes it. The delivery price still fills the „Доставна цена" slot, whatever the purchase price is.
 */
export function buildTiers(cost: number, tiers: Record<string, number> | undefined, purchase: number = cost) {
  const delivered = canonicalTiers(tiers)
  return TIER_NAMES.map((name) => {
    const price = name === 'Доставна цена' ? cost : (delivered[name] ?? 0)
    return {
      name,
      percent: marginOver(price, purchase),
      finalPrice: price,
      manualOverride: price > 0,
      contactIds: [] as string[],
      // The tier-name tag is what makes tag-based price resolution pick this slot.
      tags: price > 0 && name !== 'Доставна цена' ? [name] : ([] as string[]),
    }
  })
}

/**
 * Overlay an EXISTING product's tiers with the sale prices a разписка delivered.
 *
 * A разписка carries Цена and Цена 1..N. Цена is the base SELLING price — it is not the cost,
 * and writing it into Доставна цена / purchasePrice (as this used to) overwrote the buying price
 * with a sale price on every receipt. So the cost slots — Доставна цена, Цена на едро, Цена 0 —
 * are never touched here, and neither is any Цена N the document does not carry: a receipt must
 * not wipe prices a snapshot seed set.
 *
 * `costBasis` is only used to express each tier as a margin percentage; it is never written.
 */
export function repriceTiers(existing: any[] | undefined, tiers: Record<string, number> | undefined, costBasis = 0) {
  const slots = (existing && existing.length ? existing.map((t: any) => ({ ...t })) : buildTiers(0, {}))
  for (const [name, raw] of Object.entries(canonicalTiers(tiers))) {
    if (PROTECTED_TIERS.has(name)) continue
    const price = Number(raw) || 0
    const t = slots.find((x: any) => x.name === name)
    if (!t || !(price > 0)) continue
    t.finalPrice = price
    t.percent = marginOver(price, costBasis)
    t.manualOverride = true
    t.tags = t.tags?.length ? t.tags : [name]
    t.contactIds = t.contactIds || []
  }
  return slots
}

/**
 * Cost-side slots a разписка must leave alone on a product that exists: none is a sale tier. They are matched by
 * their STORED names („Доставна цена" is the price with the trade discount, drawn as „Цена с ТО": `config/price-tiers`).
 */
export const PROTECTED_TIERS = new Set(['Доставна цена', 'Цена на едро', 'Цена 0', 'Прод. цена'])

/** The sale-tier subset of a line's price columns (everything except the cost column). */
/**
 * OCR reads the tier columns off the разписка header unspaced ("Цена1"), while the catalog's
 * slots are canonical ("Цена 1"). buildTiers looks each slot up BY NAME, so without this every
 * sale tier silently resolved to 0 — the product got its cost and nothing else.
 */
/**
 * Canonical slot names keyed by their whitespace-stripped form. A wrapped header folds its
 * fragments back together without separators — „Цена на едро" arrives as „Ценанаедро" and
 * „Прод. цена" as „Прод.цена" — and an unrecognised name silently skips its slot.
 */
const CANON_BY_SQUASH = new Map<string, string>(
  [...TIER_NAMES, 'Прод. цена'].map((n) => [n.replace(/\s+/g, '').toLocaleLowerCase('bg'), n]),
)

function canonicalTierName(k: string): string {
  // A heading that carries the slot's LABEL („Цена с ТО", `config/price-tiers`) is the slot it stands for.
  const labelled = tierNameOfLabel(k)
  if (labelled) return labelled
  const m = k.match(/^\s*Цена\s*(\d+)\s*$/)
  if (m) return 'Цена ' + m[1]
  return CANON_BY_SQUASH.get(k.replace(/\s+/g, '').toLocaleLowerCase('bg')) ?? k.trim()
}

/** One price column by its canonical name, whatever spacing the wrapped heading folded it into. */
function priceColumn(prices: Record<string, number> | null | undefined, name: string): number {
  const v = Number(canonicalTiers(prices)[name])
  return Number.isFinite(v) && v > 0 ? v : 0
}

/** A price-column record keyed by canonical slot names — slot lookup is by exact name. */
function canonicalTiers(tiers: Record<string, number> | null | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(tiers || {})) out[canonicalTierName(k)] = Number(v)
  return out
}

function saleTiers(prices: Record<string, number> | null | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(prices || {})) {
    if (k === 'Цена' || PROTECTED_TIERS.has(canonicalTierName(k))) continue
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) out[canonicalTierName(k)] = n
  }
  return out
}

// ── PDF stock documents ──────────────────────────────────────────────────────

export async function mapMovementExtraction(
  orgId: string,
  ext: DocumentExtraction,
  kind: DocKind,
  opts: MapMovementOptions = {},
): Promise<MapMovementResult> {
  const warnings: string[] = []
  const rule = MOVEMENT_RULES[kind]
  if (!rule) return { movements: [], perLine: [], warnings: [`unsupported document kind: ${kind}`] }

  const items = (ext.line_items || [])
    .map(li => ({ li, desc: clean(li.description) }))
    .filter(e => !!e.desc)

  const matches = await matchProductsExact(orgId, items.map(e => e.desc))

  const printedWarehouse = rule.side === 'to' ? ext.warehouse_to : ext.warehouse_from
  const resolved = await resolveWarehouse(orgId, printedWarehouse)
  if (printedWarehouse && !resolved) {
    warnings.push(`warehouse "${clean(printedWarehouse)}" did not match any of yours — using the selected one`)
  }
  const warehouseId = resolved || opts.warehouseId
  if (!warehouseId) warnings.push('no warehouse resolved — pick one before importing')

  const matchedIds = matches.filter(Boolean).map(m => m!.productId)
  const [costs, current, { base, money }] = await Promise.all([
    avgCostMap(orgId, matchedIds, warehouseId),
    productPriceMap(orgId, matchedIds),
    moneyOf(orgId, ext.currency, opts.text, ext.issue_date),
  ])
  const shares = paidShares(ext, opts.text)
  const paid: Arrivals['paid'] = new Map()
  /** The article's prices are kept in the org's currency. */
  const own = (price: number) => (money.rate === 1 ? price : +(price * money.rate).toFixed(6))

  const positive: MappedMovementLine[] = []
  /** Lines the document prices but does not deliver — see the classification below. */
  const zeroQty: MappedMovementLine[] = []
  const negative: MappedMovementLine[] = []
  const perLine: LineDiagnostic[] = []
  const newProducts: NewProductDraft[] = []

  const qtyWarnings: string[] = []
  const figuresOff = new Set<MappedMovementLine>()

  items.forEach(({ li, desc }, i) => {
    const m = matches[i]
    let qty = num(li.quantity), off = false
    // A quantity that wraps across physical lines in the PDF ("-79" / "43." / "000") can come
    // back TRUNCATED to its first fragment (-79 instead of -7943) — silent, and it books a
    // fraction of the real movement. The printed Стойност is the cross-check: qty × Цена must
    // reproduce it. Auto-repair ONLY the truncation signature (the extracted value is a
    // leading fragment of the recovered one); anything else is surfaced for a human.
    const printedTotal = num(li.total)
    // Prefer the EXACT unit price over the Цена column: an invoice or складова разписка prints
    // Цена rounded to 2 dp, so 600 x 0.06 "should" be 36.00 while the document says 36.42 — the
    // real price is 0.0607. Checking against the printed value flags rounding as corruption.
    const priceForCheck = num(li.unit_price ?? li.prices?.['Цена'])
    if (qty && priceForCheck > 0 && printedTotal) {
      const expected = Math.abs(qty * priceForCheck)
      if (Math.abs(expected - Math.abs(printedTotal)) > 0.02 + Math.abs(printedTotal) * 0.001) {
        const recovered = Math.abs(printedTotal) / priceForCheck
        const rounded = Math.round(recovered)
        const isTruncation = Math.abs(recovered - rounded) < 0.02
          && rounded > Math.abs(qty)
          && String(rounded).startsWith(String(Math.abs(qty)))
        if (isTruncation) {
          qtyWarnings.push(`"${desc}": quantity ${qty} did not reconcile with the printed value ${printedTotal} — read as ${qty < 0 ? -rounded : rounded} (wrapped-number truncation)`)
          qty = qty < 0 ? -rounded : rounded
        } else if (misfits({ quantity: qty, price: priceForCheck, value: printedTotal })) {
          off = true
          qtyWarnings.push(misfitWarning(desc, { quantity: qty, price: priceForCheck, value: printedTotal }))
        }
      }
    }
    // „Цена" is the DELIVERY price — the Excel's „Дост. цена": the product's „Доставна цена" slot (drawn as
    // „Цена с ТО", `config/price-tiers`) and its avgCost. ⚠ It is NOT the purchase price: until 2026-11-15 an
    // import wrote it there too, and the two were equal on every product. A new article's purchase price is its
    // „Цена 2" / 1.2 now (`newProductDoc`). What we SELL for is „Прод. цена", a separate column the wide layout
    // added. An older разписка carries no selling price at all, and then sellingPrice must be left
    // alone — filling it from „Цена" set every received product's price to what we paid for it.
    const priceCell = li.prices?.['Цена'] ?? li.unit_price
    const deliveryPrice = num(priceCell)
    const sellingPrice = own(priceColumn(li.prices, 'Прод. цена'))
    const tiers = Object.fromEntries(Object.entries(saleTiers(li.prices)).map(([name, price]) => [name, own(price)]))

    // Existing product: its average for now (`overAverage`). New product: what the line cost opens it.
    // On a note of goods that leave, a value of 0 says what they were sold for, never that they cost nothing.
    const value = printedValue(li.total)
    const cost = lineCost({ quantity: qty, ...(priceCell == null ? {} : { price: deliveryPrice }), value: rule.side === 'from' ? value || null : value }, { share: shares.of(li), rate: money.rate })
    const unitCost = m ? (costs.get(m.productId) ?? 0) : (cost ?? 0)

    const line: MappedMovementLine = {
      productId: m?.productId,
      productName: m?.name || desc,
      quantity: Math.abs(qty),
      unitCost,
      ...(deliveryPrice ? { printedPrice: deliveryPrice } : {}),
      sourceText: desc,
    }
    paid.set(line, cost)
    if (off) figuresOff.add(line)
    // Delivered SALE prices update the product master through the goods-receipt-with-update path.
    // The buying price is deliberately not among them: a разписка prices what we sell it for.
    if (m && (sellingPrice > 0 || Object.keys(tiers).length)) {
      const now = current.get(m.productId)
      line.productUpdate = sellingPrice > 0 ? { sellingPrice } : {}
      line.priceTiers = repriceTiers(now?.tiers, tiers, now?.purchasePrice ?? 0) as any
    }

    // A line that delivers nothing does not belong in a stock movement. PlusMinus issues
    // PRICE-ONLY разписки — an empty Кол column throughout and a zero footer — purely to restate
    // prices; booking them as a receipt of 0 would put an empty movement in the ledger, and a
    // document made entirely of such lines must produce no movement at all.
    if (qty === 0) zeroQty.push(line)
    else if (qty < 0) negative.push(line)
    else positive.push(line)

    const candidateNew: NewProductDraft | undefined = m
      ? undefined
      : { name: desc, unit: normalizeUomBg(li.unit), cost: cost ?? 0, ...(sellingPrice > 0 ? { selling: sellingPrice } : {}), tiers }
    if (candidateNew) newProducts.push(candidateNew)

    perLine.push({
      sourceText: desc,
      matched: !!m,
      productId: m?.productId,
      matchedBy: m?.matchedBy ?? null,
      candidateNew,
    })
  })

  const docNumber = clean(ext.document_number) || opts.date || 'unknown'
  const date = ext.issue_date || bgDateToIso(ext.issue_date) || opts.date
  const marker = movementMarker(kind, docNumber)
  const reference = documentReference(kind, docNumber, opts.filename)
  const baseNotes = `${labelFor(kind)} — ${date || ''} (${marker})`.replace(/\s+—\s+\(/, ' (')

  // The note's „Партньор" column, when it carries one. A store-to-store transfer leaves it blank;
  // a разписка handed to a customer names them, and that is what later identifies the invoice it
  // was converted into (`findStockNoteConversion`). Never CREATED here — a разписка naming an
  // unknown party is a document to look at, not a reason to add a counterparty.
  const partySide = rule.side === 'to' ? 'supplier' : 'customer'
  const party = partySide === 'supplier' ? ext.supplier : ext.customer
  let partnerRefused: string | undefined
  const partner = clean(party?.name)
    // #484: never created, and not filled either: an analysis persists nothing. The commit fills it.
    ? await matchContact(orgId, party!, partySide, { create: false, enrich: false, onRefused: reason => { partnerRefused = reason } })
    : null
  if (partnerRefused) {
    warnings.push(`partner: ${partnerRefused}. Booked without one, so the invoice this note may later be converted into will not be recognised as its conversion.`)
  } else if (clean(party?.name) && !partner) {
    warnings.push(unmatchedPartnerWarning(clean(party?.name)))
  }

  const movements: MappedMovement[] = []
  const build = (type: MovementType, side: 'to' | 'from', printed: MappedMovementLine[], suffix = ''): MappedMovement => {
    const lines = side === 'to'
      // What comes back over a note of goods that leave is priced as they are sold.
      ? withArrivalCosts(printed, { paid, current, priceIs: rule.side === 'from' ? 'sale' : 'cost', delivery: kind === 'goods_receipt' && (!opts.movementType || opts.movementType === 'receipt'), figuresOff, base, money, vatUnsure: shares.unsure }, warnings)
      : printed
    return {
      type,
      date,
      ...(side === 'to' ? { toWarehouseId: warehouseId } : { fromWarehouseId: warehouseId }),
      ...(resolved ? { namesWarehouse: true } : {}),
      ...(partner ? { contactId: partner.contactId } : {}),
      ...(!partner && clean(party?.name) ? { contactName: clean(party!.name) } : {}),
      ...(partner?.guessed ? { contactGuess: partner.contactId } : {}),
      ...(partner?.fill ? { contactFill: partner.fill } : {}),
      notes: suffix ? `${baseNotes} ${suffix}` : baseNotes,
      marker,
      ...(reference ? { reference } : {}),
      lines,
      totalAmount: round2(lines.reduce((s, l) => s + l.quantity * l.unitCost, 0)),
      newProducts: [],
    }
  }

  if (kind === 'correction') {
    // A КОРЕКЦИЯ mixes increases and decreases; each half books its own movement so the
    // sign is carried by the movement type rather than by a negative quantity.
    if (positive.length) movements.push(build('receipt', 'to', positive, '(+)'))
    if (negative.length) movements.push(build('adjustment', 'from', negative, '(−)'))
  } else {
    // A negative quantity means the goods moved the OTHER way, on every kind of note — not only
    // on a КОРЕКЦИЯ. Стокова разписка 3000619326 hands 40 БОЛТ М20Х100 back and takes 40 М20Х95
    // in, and prints a negative total (−12.86 €) to say so. Folding that line into the receipt as
    // |−40| ADDED what had just left the warehouse: the error is twice the line. So the sign rides
    // on the movement TYPE here too, and the two halves book separately.
    const baseType = (opts.movementType as MovementType) || rule.type
    const baseSide = opts.movementType ? (opts.movementType === 'receipt' ? 'to' : 'from') : rule.side
    const oppSide: 'to' | 'from' = baseSide === 'to' ? 'from' : 'to'
    const oppType: MovementType = oppSide === 'to' ? 'receipt' : 'adjustment'
    const split = positive.length > 0 && negative.length > 0
    if (positive.length) movements.push(build(baseType, baseSide, positive, split ? '(+)' : undefined))
    if (negative.length) {
      movements.push(build(oppType, oppSide, negative, '(−)'))
      warnings.push(`${negative.length} line(s) had a negative quantity — booked as a separate ${oppType} ${oppSide === 'from' ? 'out of' : 'into'} the warehouse`)
    }
  }

  // Say so rather than returning an empty result silently: a price-only разписка is a real
  // document that was read correctly and deliberately moves nothing.
  // Receipt-side only: `MOVEMENT_RULES[kind].type` is 'receipt' for a разписка, a КОРЕКЦИЯ and a
  // storeOperations delivery, and a transfer or write-off out of the warehouse never reprices.
  const repricing = MOVEMENT_RULES[kind]?.type === 'receipt'
  const priceOnly = zeroQty.filter(l => l.productId && (l.productUpdate || l.priceTiers?.length))
  if (repricing && !movements.length) {
    for (const l of priceOnly) {
      const unsure = currencyWarning(l.sourceText ?? l.productName, money, base)
      if (unsure) warnings.push(unsure)
    }
  }
  if (zeroQty.length && !movements.length) {
    warnings.push(
      `this document delivers nothing — ${zeroQty.length} line(s) carry prices with no quantity, so no stock movement is booked`
      + (repricing && priceOnly.length
        ? `; its prices are applied to ${priceOnly.length} product(s)`
        : ' and it restates no price we can apply'),
    )
  } else if (zeroQty.length) {
    warnings.push(`${zeroQty.length} line(s) carry no quantity and were left out of the movement`)
  }

  if (movements.length) movements[0].newProducts = newProducts
  if (newProducts.length) {
    warnings.push(`${newProducts.length} item(s) are not in the catalog — create them, or those quantities are lost`)
  }
  if (qtyWarnings.length) {
    // Quantity/value reconciliation failures are the loudest thing this mapper can say: they
    // mean the extracted number disagrees with the document's own arithmetic.
    warnings.push(...qtyWarnings)
  }
  if (!clean(ext.document_number)) {
    warnings.push('no document number — the idempotency marker falls back to the date, so a re-import may double-book')
  }

  const nothingToMove = !movements.length && zeroQty.length > 0
  return {
    movements, perLine, warnings, nothingToMove,
    ...(nothingToMove && repricing && priceOnly.length ? { priceOnly } : {}),
  }
}

function labelFor(kind: DocKind): string {
  if (kind === 'transfer_note') return 'Прехвърляне'
  if (kind === 'issue_note') return 'Отписване'
  if (kind === 'correction') return 'Корекция'
  return 'Доставки'
}

// ── storeOperations spreadsheet ──────────────────────────────────────────────

export async function mapStoreOperations(
  orgId: string,
  parsed: StoreOperationsResult,
  opts: MapMovementOptions & { date: string },
): Promise<MapMovementResult> {
  const warnings: string[] = []

  // A file whose period doesn't match the day being imported is a stale export in the
  // wrong folder — the single most common way to book a day twice.
  if (parsed.periodStart && parsed.periodStart !== opts.date) {
    warnings.push(`the export covers ${parsed.periodStart} but you are importing ${opts.date}`)
  }

  const resolved = await resolveWarehouse(orgId, parsed.warehouse)
  if (parsed.warehouse && !resolved && !/всички\s+складове/i.test(parsed.warehouse)) {
    warnings.push(`warehouse "${parsed.warehouse}" did not match any of yours — using the selected one`)
  }
  const warehouseId = resolved || opts.warehouseId
  if (!warehouseId) warnings.push('no warehouse resolved — pick one before importing')

  const matches = await matchProductsExact(orgId, parsed.rows.map(r => r.name))
  const matchedIds = matches.filter(Boolean).map(m => m!.productId)
  const costs = await avgCostMap(orgId, matchedIds, warehouseId)
  const [current, { base, money }] = await Promise.all([
    productPriceMap(orgId, matchedIds.filter(id => !(Number(costs.get(id)) > 0))),
    moneyOf(orgId, parsed.currency, undefined, opts.date),
  ])
  const paid: Arrivals['paid'] = new Map()
  const misfit = new Map<MappedMovementLine, string>()

  const printed: MappedMovementLine[] = []
  const perLine: LineDiagnostic[] = []
  const newProducts: NewProductDraft[] = []

  parsed.rows.forEach((r, i) => {
    const m = matches[i]
    // Quantities only: this export's `Цена` is not authoritative, and the receive-stock
    // skill deliberately never writes prices from it.
    // ⚠ An empty cell reads as 0 here: without a price beside it, it says nothing.
    const said = { quantity: r.qty, price: num(r.price), value: num(r.value) || num(r.price) ? r.value : null }
    const cost = lineCost(said, { share: 1, rate: money.rate })
    const unitCost = m ? (costs.get(m.productId) ?? 0) : (cost ?? 0)
    const line: MappedMovementLine = {
      productId: m?.productId,
      productName: m?.name || r.name,
      quantity: r.qty,
      unitCost,
      ...(num(r.price) ? { printedPrice: num(r.price) } : {}),
      sourceText: r.name,
    }
    paid.set(line, cost)
    if (misfits(said)) misfit.set(line, misfitWarning(r.name, said))
    printed.push(line)
    const candidateNew: NewProductDraft | undefined = m
      ? undefined
      : { name: r.name, unit: normalizeUomBg(r.unit), cost: cost ?? 0, tiers: {} }
    if (candidateNew) newProducts.push(candidateNew)
    perLine.push({
      sourceText: r.name,
      matched: !!m,
      productId: m?.productId,
      matchedBy: m?.matchedBy ?? null,
      candidateNew,
    })
  })

  if (newProducts.length) {
    warnings.push(`${newProducts.length} item(s) are not in the catalog — create them, or those quantities are lost`)
  }

  // This export's own price is the last to be asked: it is not authoritative, and still better than 0.
  const lines = withArrivalCosts(printed, { paid, misfit, current, priceIs: 'unsure', delivery: true, base, money }, warnings)

  const marker = movementMarker('store_operations', opts.date)
  const reference = documentReference('store_operations', opts.date, opts.filename)
  const movement: MappedMovement = {
    type: 'receipt',
    date: opts.date,
    toWarehouseId: warehouseId,
    ...(resolved ? { namesWarehouse: true } : {}),
    notes: deliveryNote(opts.date, marker),
    marker,
    ...(reference ? { reference } : {}),
    lines,
    totalAmount: round2(lines.reduce((s, l) => s + l.quantity * l.unitCost, 0)),
    newProducts,
  }

  return { movements: [movement], perLine, warnings }
}
