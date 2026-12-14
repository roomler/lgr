import { Product } from 'db/models'
import { tierLabel } from 'config/price-tiers'
import { PRICE_UPDATE_PERCENT, hiddenPriceUpdateKeys, planPriceUpdate, priceUpdateRow, type PriceChange } from 'config/price-update'
import { getRepos } from '../context.js'
import { grantOf, type AccessCaller } from './access/evaluate.js'
import { listQueryOf, selectionFilter } from './product-export-rows.js'
import { productIdsMatching } from './product-list-filter.js'

/**
 * #1224 — Update Prices: the Products page's prices, changed by a percentage on every article of the list's result
 * (every page) or on the ticked ones. It replaces the Bulk Pricing page, which changed the prices of the articles of
 * some tags.
 *
 * Which articles: the export's own resolution of a selection (`product-export-rows#selectionFilter`): the ticked ids,
 * and the list's filter resolved by the list's builder, the union. A filter travels as the filter, never as ids.
 *
 * What each does to an article is `config/price-update#planPriceUpdate`. An organisation holds up to ~25,000 articles:
 * they are read in batches with their prices alone and written with one `bulkWrite` per batch, each article's prices by
 * their dotted paths and only if the article is as it was read (`updatedAt`): an article saved in between is read and
 * planned again, once.
 */

export interface PriceUpdateRequest {
  /** The ticked articles. */
  productIds?: string[]
  /** The list's query, as `GET /warehouse/product` takes it: every article it matches, on every page. */
  filter?: Readonly<Record<string, unknown>> | null
  /** The prices to change, each with its percentage (`config/price-update#PRICE_UPDATE_KEYS`). */
  prices: ReadonlyArray<{ key: string; percent: number }>
  /** Count what would change, and write nothing. */
  dryRun?: boolean
}

export interface ProductPriceChange {
  productId: string
  productName: string
  changes: PriceChange[]
}

export interface PriceUpdateResult {
  dryRun: boolean
  /** How many articles the scope names. */
  matched: number
  /** The articles whose prices change (or would). */
  productsUpdated: number
  /** The prices that change (or would), every article's. */
  pricesAdjusted: number
  /** Articles saved by someone else between the read and the write, twice in a row: left as they are. */
  skipped: number
  /** What changed on each article, for its audit entry. Empty on a dry run. */
  productChanges: ProductPriceChange[]
}

/** A refusal the route answers with its status and these words (never a 500). */
export class PriceUpdateError extends Error {
  constructor(public statusCode: 403 | 422, message: string, public details: Record<string, unknown> = {}) {
    super(message)
  }
}

/** Articles read and written together. */
export const PRICE_UPDATE_BATCH = 1000

/** What a run reads of an article: its prices, what names it in the audit, and the stamp a write is held to. */
const PRICE_FIELDS = {
  name: 1, sku: 1, purchasePrice: 1, sellingPrice: 1, priceTiers: 1, customPrices: 1, tagPrices: 1, categoryPrices: 1, updatedAt: 1,
} as const

/** A price as a person reads its name in a refusal. */
function priceName(key: string): string {
  if (key === 'purchasePrice') return 'the purchase price'
  if (key === 'sellingPrice') return 'the selling price'
  if (key === 'other') return 'the prices by contact, tag and category'
  const tier = priceUpdateRow(key)?.tier
  return tier ? `„${tierLabel(tier, 'en')}"` : key
}

export async function updateProductPrices(orgId: string, user: AccessCaller, req: PriceUpdateRequest): Promise<PriceUpdateResult> {
  // What it changes: each price once, and only one the role sees (FR-27.11: a role cannot write a figure it cannot see).
  const keys = req.prices.map((p) => p.key)
  if (new Set(keys).size !== keys.length) throw new PriceUpdateError(422, 'Each price can be named once.', { code: 'duplicate_price' })
  const hidden = hiddenPriceUpdateKeys(grantOf(user), keys)
  if (hidden.length) {
    const names = hidden.map(priceName).join(', ')
    throw new PriceUpdateError(422, `Your role does not see ${names}: it cannot change ${hidden.length > 1 ? 'them' : 'it'}.`, { code: 'price_not_visible', keys: hidden })
  }
  const percents: Record<string, number> = {}
  for (const p of req.prices) {
    if (!(p.percent > PRICE_UPDATE_PERCENT.above && p.percent <= PRICE_UPDATE_PERCENT.max)) {
      throw new PriceUpdateError(422, `A percentage is above ${PRICE_UPDATE_PERCENT.above} and at most ${PRICE_UPDATE_PERCENT.max}.`, { code: 'percent_out_of_range' })
    }
    if (p.percent) percents[p.key] = p.percent
  }

  // Which articles: exactly the ones an export of the same choice carries.
  const hasFilter = !!req.filter && typeof req.filter === 'object'
  if (!req.productIds?.length && !hasFilter) {
    throw new PriceUpdateError(422, 'Name the articles to change: the ticked ones, or the list\'s filter.', { code: 'no_articles' })
  }
  const scope = await selectionFilter(orgId, req.productIds, hasFilter ? listQueryOf(req.filter) : null, user)
  if ('refusal' in scope) throw new PriceUpdateError(scope.refusal.statusCode, scope.refusal.body.message, { ...scope.refusal.body })
  const ids = scope.filter ? await productIdsMatching(getRepos().products, scope.filter) : []

  const result: PriceUpdateResult = { dryRun: !!req.dryRun, matched: ids.length, productsUpdated: 0, pricesAdjusted: 0, skipped: 0, productChanges: [] }
  if (!Object.keys(percents).length) return result
  for (let i = 0; i < ids.length; i += PRICE_UPDATE_BATCH) {
    await updateBatch(orgId, ids.slice(i, i + PRICE_UPDATE_BATCH), percents, result)
  }
  return result
}

/** One batch: read, plan, write; what was saved in between is read and planned again, once. */
async function updateBatch(orgId: string, batch: string[], percents: Record<string, number>, result: PriceUpdateResult): Promise<void> {
  let pending = batch
  for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
    const rows: any[] = await Product.find({ orgId, _id: { $in: pending } } as any, PRICE_FIELDS).lean().exec()
    const planned = new Map<string, { row: any; plan: ReturnType<typeof planPriceUpdate> }>()
    for (const row of rows) {
      const plan = planPriceUpdate(row, percents)
      if (plan.changes.length) planned.set(String(row._id), { row, plan })
    }
    if (result.dryRun || !planned.size) {
      for (const { plan } of planned.values()) count(result, null, plan.changes)
      return
    }

    // Each article only as it was read: one saved meanwhile keeps what was saved, and is read again.
    const stamp = new Date()
    const ops = [...planned.values()].map(({ row, plan }) => ({
      updateOne: {
        filter: { _id: row._id, orgId, updatedAt: row.updatedAt ?? null },
        update: { $set: { ...plan.set, updatedAt: stamp } },
        timestamps: false,
      },
    }))
    const written = await Product.bulkWrite(ops as any, { ordered: false })
    let done: Set<string>
    if (written.matchedCount === ops.length) {
      done = new Set(planned.keys())
    } else {
      // Which ones the write took is told by the stamp it left.
      const stamped = await Product.find({ orgId, _id: { $in: [...planned.keys()] }, updatedAt: stamp } as any, { _id: 1 }).lean().exec()
      done = new Set(stamped.map((r: any) => String(r._id)))
    }
    for (const [id, { row, plan }] of planned) {
      if (done.has(id)) count(result, { productId: id, productName: String(row.name || row.sku || ''), changes: plan.changes }, plan.changes)
    }
    pending = [...planned.keys()].filter((id) => !done.has(id))
  }
  result.skipped += pending.length
}

function count(result: PriceUpdateResult, changed: ProductPriceChange | null, changes: PriceChange[]): void {
  result.productsUpdated++
  result.pricesAdjusted += changes.length
  if (changed) result.productChanges.push(changed)
}
