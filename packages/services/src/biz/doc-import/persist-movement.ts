/**
 * Writing imported stock documents: create any catalog-new products, then book and confirm
 * the movement.
 *
 * A movement line REQUIRES a productId, so an unmatched row cannot simply be carried as
 * free text the way an invoice line can — it would vanish, and a silently skipped receipt
 * line is permanent stock drift. Hence `createMissingProducts`, which mirrors
 * `receive-new-products`: the next SKU of the org's series (`product-sku.service`), open the
 * product at the разписка's cost, and build its price tiers with the tier-name tags that make
 * tag-based price resolution work.
 *
 * The movement is created `draft` and immediately confirmed — confirming is the only step
 * that writes stock.
 */
import type { ClientSession } from 'mongoose'
import type { IStockMovement } from 'dal/entities'
import { Org, Product, ProductCategory, StockMovement } from 'db/models'
import { getRepos } from '../../context.js'
import { MovementClaimedError, announceMovementConfirmed, confirmMovement, unclaimedMovement } from '../warehouse.service.js'
import { MOVEMENT_NUMBER_ATTEMPTS, createNumberedMovement } from '../movement-number.js'
import { inTransaction } from '../transaction.js'
import { createAuditEntry } from '../audit-log.service.js'
import { createWithNextSku } from '../product-sku.service.js'
import { isCostJump } from 'config/cost-jump'
import { purchasePriceForNewProduct } from 'config/price-tiers'
import { costJumpBooked } from './line-cost.js'
import { avgCostMap, buildTiers, marginOver, repriceTiers, PROTECTED_TIERS } from './map-movement.js'
import { findSeparatorTwins } from './matching.js'
import type { MappedMovement, NewProductDraft } from './types.js'

/** Default markup when a разписка carries a cost but no sale price. */
const DEFAULT_MARKUP = 1.1
/** Where catalog-new import products land until `assign-din-tags` recategorises them. */
export const DEFAULT_CATEGORY = 'Общи'

/**
 * A catalog-new product as an import creates it: its sale price the document's (or the cost plus
 * the default markup), its tiers the org's tier template with the tier-name tags that make
 * tag-based pricing pick a slot. Shared with the inline „+ Нов продукт" of a receipt or bill line
 * (FR-22.30), so there is one way a new article is born.
 *
 * The purchase price (owner, 2026-11-15): „Цена 2" / 1.2 when the document carries a „Цена 2", else
 * the document's cost as before (`config/price-tiers#purchasePriceForNewProduct`). The cost itself, a
 * receipt's delivery price, goes into the „Доставна цена" slot either way, and each slot's margin is
 * over the purchase price. The inline „+ Нов продукт" carries no tiers, so what the person typed stands.
 */
export function newProductDoc(
  orgId: string,
  d: NewProductDraft,
  o: { sku: string; categoryName: string; categoryId?: unknown; currency: string; taxRate: number },
): Record<string, any> {
  const selling = d.selling ?? (d.cost > 0 ? +(d.cost * DEFAULT_MARKUP).toFixed(4) : 0)
  const purchase = purchasePriceForNewProduct(d.cost, d.tiers)
  return {
    orgId,
    sku: o.sku,
    name: d.name,
    category: o.categoryName,
    ...(o.categoryId ? { categoryId: o.categoryId } : {}),
    type: 'goods',
    unit: d.unit || 'pcs',
    purchasePrice: purchase,
    sellingPrice: selling,
    currency: o.currency,
    taxRate: o.taxRate,
    trackInventory: true,
    isActive: true,
    priceTiers: buildTiers(d.cost, d.tiers, purchase),
  }
}

export interface CreatedProduct {
  productId: string
  sku: string
  name: string
  created: boolean
  /** The name the DOCUMENT used. Differs from `name` when a separator twin was reused. */
  requestedName: string
}

/**
 * Create (or reprice) the products a document delivered.
 *
 * Re-running is deliberately not a no-op for PRICES: an already-existing product has its
 * cost and delivered tiers refreshed, while its quantity is booked exactly once by the
 * movement's own marker check. That is how prices get back-filled for deliveries booked
 * before a product carried them.
 */
export async function createMissingProducts(
  orgId: string,
  drafts: NewProductDraft[],
  opts: { categoryName?: string } = {},
): Promise<CreatedProduct[]> {
  if (!drafts.length) return []

  const categoryName = opts.categoryName || DEFAULT_CATEGORY
  const category: any = await ProductCategory.findOne({ orgId, name: categoryName } as any).lean()
  // Its prices are the org's money, as those of an article made in a form (`quick-product.service`, #1587).
  const org = await Org.findById(orgId, { 'settings.baseCurrency': 1 }).lean()
  const currency = org?.settings?.baseCurrency || 'EUR'

  const out: CreatedProduct[] = []

  for (const d of drafts) {
    const lower = d.name.toLocaleLowerCase('bg')
    let existing: any = await Product.findOne({ orgId, nameLower: lower } as any).lean()
    if (!existing) {
      // No row spells it this way. Before adding one, check for a row that differs only in
      // separators: the matcher refuses an AMBIGUOUS name (several such twins) and reports the
      // same `null` as a genuine miss, so without this the refusal would land here and fork the
      // group a third time. ⚠ Several twins is refused outright rather than guessed or dropped —
      // dropping loses the quantity silently, which for a receipt is permanent stock drift.
      const twins = await findSeparatorTwins(orgId, d.name)
      if (twins.length > 1) {
        throw new Error(
          `"${d.name}" matches ${twins.length} catalog products that differ from it only in separators `
          + `(${twins.map(t => `${t.sku} ${JSON.stringify(t.name)}`).join(', ')}). `
          + 'Point the line at one of them, or merge the duplicates — booking it would either pick one '
          + 'at random or add a third copy.',
        )
      }
      if (twins.length === 1) existing = await Product.findOne({ _id: twins[0]._id } as any).lean()
    }
    if (existing) {
      // Already there (created by a concurrent line, or matched loosely): refresh the SALE prices
      // only — the buying price stays put. `selling` is the разписка's „Прод. цена" and is absent
      // on the older narrow layout; falling back to `cost` there would price the goods at what we
      // paid for them, so leave sellingPrice untouched instead.
      const selling = Number(d.selling) || 0
      await Product.updateOne({ _id: existing._id } as any, {
        $set: {
          ...(selling > 0 ? { sellingPrice: selling } : {}),
          priceTiers: repriceTiers(existing.priceTiers, d.tiers, Number(existing.purchasePrice) || 0),
        },
      })
      out.push({ productId: String(existing._id), sku: existing.sku, name: existing.name, created: false, requestedName: d.name })
      continue
    }

    // The next SKU of the org's series. The import's own default VAT is unchanged by the extraction.
    const created: any = await createWithNextSku(orgId, sku => Product.create(newProductDoc(orgId, d, {
      sku, categoryName, categoryId: category?._id, currency, taxRate: 20,
    })))
    out.push({ productId: String(created._id), sku: created.sku, name: d.name, created: true, requestedName: d.name })
  }

  return out
}

export interface PersistMovementResult {
  id: string
  movementNumber: string
  status: string
  createdProducts: CreatedProduct[]
  /** Lines dropped because their product still had no match and creation was declined. */
  droppedLines: string[]
  /** #1602: of goods booked at a cost far from the average they met, with both figures. */
  warnings: string[]
}

/**
 * #1602: what the lines that bring goods in are booked at, against the average as it is now: the documents before this one
 * in the batch may have moved it since the analysis. A line that keeps the average takes today's; `take`: a person takes the
 * costs that are not certain too.
 */
async function withAveragesOfToday(orgId: string, mapped: MappedMovement, usable: MappedMovement['lines'], take: boolean): Promise<{ lines: MappedMovement['lines']; warnings: string[] }> {
  if (!mapped.toWarehouseId || mapped.fromWarehouseId) return { lines: usable, warnings: [] }
  const averages = await avgCostMap(orgId, usable.map(l => String(l.productId)), String(mapped.toWarehouseId))
  const warnings = new Set<string>()
  const lines = usable.map((l) => {
    const average = averages.get(String(l.productId)) ?? 0, stated = Number(l.statedCost)
    const line = take && stated > 0 && Number.isFinite(stated) ? { ...l, unitCost: stated, documentCost: true, atAverage: false }
      : l.atAverage && average > 0 ? { ...l, unitCost: average } : l
    if (!line.atAverage && isCostJump(line.unitCost, average)) warnings.add(costJumpBooked(l.sourceText ?? l.productName, line.unitCost, average))
    return line
  })
  return { lines, warnings: [...warnings] }
}

/**
 * Write the SALE prices a разписка delivered onto the product master.
 *
 * Shared by two callers, deliberately: the ordinary receipt path below, and the price-only
 * разписка, which has no movement at all. PlusMinus issues those (empty „Кол" throughout, zero
 * footer) for exactly one purpose — to restate prices — and until 2026-10-08 it committed as a
 * total no-op: the mapper computed every `productUpdate` and tier and then dropped the lines on
 * the floor because they could not enter a movement. Four pz documents and two sf ones went by
 * that way, 43 priced lines that never reached the catalog.
 *
 * Receipt-side documents only. A transfer or a write-off out of the warehouse must not reprice
 * anything, which is why the caller checks the family rather than this function assuming it.
 *
 * Returns how many products were written, so a caller with nothing else to report can say it.
 */
export async function applyDeliveredPrices(orgId: string, lines: MappedMovement['lines']): Promise<number> {
  let repriced = 0
  for (const l of lines) {
    if (!l.productId) continue
    const set: Record<string, any> = { ...(l.productUpdate || {}) }
    // purchasePrice is never written from a разписка — guard the staged payload too, so an
    // analysis produced before this rule (or an API client) cannot reintroduce it.
    delete set.purchasePrice
    if (l.priceTiers?.length) {
      // Overlay by NAME onto what the product holds now. Assigning the staged array outright
      // would carry that array's cost slots over the product's, and a stale analysis would put
      // the разписка's Цена back into Доставна цена — the exact write this rule removes.
      const prod: any = await Product.findOne({ orgId, _id: l.productId } as any, { priceTiers: 1, purchasePrice: 1 }).lean()
      const slots = (prod?.priceTiers?.length ? prod.priceTiers : buildTiers(0, {})).map((t: any) => ({ ...t }))
      for (const staged of l.priceTiers as any[]) {
        if (!staged?.name || PROTECTED_TIERS.has(staged.name)) continue
        const t = slots.find((x: any) => x.name === staged.name)
        if (!t || !(Number(staged.finalPrice) > 0)) continue
        // A margin left out was not shown to who imports (#1536), and the analysis that had it is gone: a price that
        // stays keeps its own, a new one has it over the purchase price.
        const margin = staged.percent ?? (Number(t.finalPrice) === Number(staged.finalPrice) ? t.percent : marginOver(Number(staged.finalPrice), Number(prod?.purchasePrice) || 0))
        Object.assign(t, {
          finalPrice: Number(staged.finalPrice),
          percent: Number(margin) || 0,
          manualOverride: true,
          tags: t.tags?.length ? t.tags : [staged.name],
          contactIds: t.contactIds || [],
        })
      }
      set.priceTiers = slots
    }
    if (Object.keys(set).length) {
      await Product.updateOne({ orgId, _id: l.productId } as any, { $set: set })
      repriced++
    }
  }
  return repriced
}

export interface PersistMovementOptions { createMissingProducts?: boolean; confirm?: boolean; takeStatedCosts?: boolean }

/** A movement as it will be booked, and what its import did and has to say of it. */
export interface PreparedMovement {
  data: Record<string, any>
  confirm: boolean
  createdProducts: CreatedProduct[]
  droppedLines: string[]
  warnings: string[]
  /** #1563: the draft an import that was cut left of it: it is booked as this, under its number. */
  draft?: { _id: unknown; movementNumber: string; updatedAt: Date }
}

/**
 * All that comes before the booking: its new articles, the prices it delivers, its lines. Done again after a cut it
 * changes nothing: an article is found by its name, a price is absolute.
 */
export async function prepareMovement(orgId: string, userId: string, mapped: MappedMovement, opts: PersistMovementOptions = {}): Promise<PreparedMovement> {
  let createdProducts: CreatedProduct[] = []
  if (opts.createMissingProducts && mapped.newProducts?.length) {
    createdProducts = await createMissingProducts(orgId, mapped.newProducts)
    // Attach the resolved products to the lines that asked for them. Keyed on the name the
    // DOCUMENT used, not the product's: a reused separator twin is spelled differently by
    // definition, so keying on the product's name would leave that line without a productId —
    // and a movement line with no product is dropped, which for a receipt is silent stock drift.
    const byName = new Map(createdProducts.map(p => [p.requestedName.toLocaleLowerCase('bg'), p]))
    for (const line of mapped.lines) {
      if (line.productId) continue
      const hit = byName.get((line.sourceText || line.productName || '').toLocaleLowerCase('bg'))
      if (hit) line.productId = hit.productId
    }
  }

  // Delivered prices refresh the product master. The mapper computes them per line, but only
  // the /movement/with-update endpoint ever consumed them — through this path they were dropped,
  // so a receipt booked its quantities while the catalog kept stale costs and empty tiers.
  // Receipts only: a transfer or write-off out of the warehouse must not reprice anything.
  if (mapped.type === 'receipt') await applyDeliveredPrices(orgId, mapped.lines)

  const matched = mapped.lines.filter(l => l.productId)
  const droppedLines = mapped.lines.filter(l => !l.productId).map(l => l.productName || l.sourceText || '')
  if (!matched.length) {
    throw new Error(
      droppedLines.length
        ? `none of the ${droppedLines.length} line(s) matched a product — create them first`
        : 'the document has no lines',
    )
  }

  const { lines: usable, warnings } = await withAveragesOfToday(orgId, mapped, matched, opts.takeStatedCosts === true)

  const data = {
    type: mapped.type,
    status: 'draft',
    date: mapped.date ? new Date(mapped.date) : new Date(),
    fromWarehouseId: mapped.fromWarehouseId,
    toWarehouseId: mapped.toWarehouseId,
    contactId: mapped.contactId,
    reference: mapped.reference,
    notes: mapped.notes,
    lines: usable.map(l => ({
      productId: l.productId,
      quantity: l.quantity,
      unitCost: l.unitCost,
      totalCost: +(l.quantity * l.unitCost).toFixed(2),
      // A new version of the document takes the goods back at it (`files/doc-reconcile.service`).
      ...(l.documentCost ? { documentCost: true } : {}),
      // Record what the разписка delivered so reopening the movement shows
      // "With product update" with the Цена / Цена1..Цена5 it actually carried.
      ...(mapped.type === 'receipt' && l.productUpdate ? { productUpdate: l.productUpdate } : {}),
      ...(mapped.type === 'receipt' && l.priceTiers ? { priceTiers: l.priceTiers } : {}),
    })),
    totalAmount: +usable.reduce((s, l) => s + l.quantity * l.unitCost, 0).toFixed(2),
    createdBy: userId,
  }
  const confirm = opts.confirm !== false
  return { data, confirm, createdProducts, droppedLines, warnings: confirm ? warnings : [] }
}

/**
 * The movements of one document, written and confirmed in one transaction (#1563): a correction books two, and both
 * land or neither. A draft was written first and confirmed after it, and an import cut between the two left it with
 * its goods unmoved. `within` runs in it, before (`hold`) and after with the ids (what names the document's booking).
 */
export async function bookMovements(
  orgId: string,
  prepared: PreparedMovement[],
  within: { before?: (session: ClientSession) => Promise<void>; after?: (ids: string[], session: ClientSession) => Promise<void> } = {},
): Promise<PersistMovementResult[]> {
  const r = getRepos()
  const booked = await inTransaction(async (session) => {
    await within.before?.(session)
    const out: Array<{ id: string; movementNumber: string; confirmed?: IStockMovement }> = []
    for (const { data, confirm, draft } of prepared) {
      // `SM-<year>-NNNNN`, continuing the org's movement sequence, whoever else books at this moment.
      const movement: any = draft
        ? await StockMovement.findOneAndUpdate({ _id: draft._id, orgId, status: 'draft', updatedAt: draft.updatedAt, ...unclaimedMovement() } as any, { $set: data }, { new: true, session }).lean()
        : await createNumberedMovement(r, orgId, data, { session })
      if (!movement) throw new MovementClaimedError(draft?.movementNumber)
      const id = String(movement.id || movement._id)
      // Confirming is the only step that writes stock.
      const confirmed = confirm ? await confirmMovement(id, r, { keepsLevel: true, session }) : undefined
      out.push({ id, movementNumber: movement.movementNumber, confirmed })
    }
    await within.after?.(out.map(m => m.id), session)
    return out
  }, { attempts: MOVEMENT_NUMBER_ATTEMPTS })

  return booked.map(({ id, movementNumber, confirmed }, i) => {
    const { data, createdProducts, droppedLines, warnings } = prepared[i]!
    if (confirmed) announceMovementConfirmed(confirmed)
    createAuditEntry({
      orgId, userId: data.createdBy, action: 'create', module: 'warehouse', entityType: 'stock_movement',
      entityId: id, entityName: movementNumber,
    })
    return { id, movementNumber, status: confirmed?.status ?? 'draft', createdProducts, droppedLines, warnings }
  })
}

export async function persistMovement(orgId: string, userId: string, mapped: MappedMovement, opts: PersistMovementOptions = {}): Promise<PersistMovementResult> {
  const [booked] = await bookMovements(orgId, [await prepareMovement(orgId, userId, mapped, opts)])
  return booked!
}

/** Movements carrying this marker already exist — the marker lives inside `notes`. */
export async function movementExists(orgId: string, marker: string): Promise<boolean> {
  const rows: any[] = await StockMovement.find(
    { orgId, notes: { $regex: marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }, status: { $ne: 'cancelled' } } as any,
    { notes: 1 },
  ).limit(20).lean()
  return rows.some(r => String(r.notes || '').includes(marker))
}
