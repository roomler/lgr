import { PRICE_TIERS, PRICE_TIER_COLUMN_PREFIX } from './constants'
import { capOfTier, seesLevel } from './access/fields'
import type { CapabilityId } from './access/catalogue'
import type { Grant } from './access/grant'
import { marginOver, priceAtMargin } from './price-precision'
import { marginsAfterPurchaseChange } from './price-tiers'

/**
 * #1224 — Update Prices (the Products page): which prices of an article one run changes, what a role needs to see each,
 * and what a run does to ONE article. `POST /warehouse/bulk-pricing/update` takes the keys, the dialog lists them, and
 * the route's service applies `planPriceUpdate` to every article of the scope.
 *
 * Import-pure: `unit/price-update.test.ts` holds the arithmetic.
 */

/** A price a run can change: the purchase price, the selling price, a slot (`tier_<key>`), or every other price. */
export type PriceUpdateKey = 'purchasePrice' | 'sellingPrice' | 'other' | `${typeof PRICE_TIER_COLUMN_PREFIX}${string}`

export interface PriceUpdateRow {
  key: PriceUpdateKey
  /** A slot's STORED name (`PRICE_TIERS`); drawn through `tierLabel`, never as it is. */
  tier?: string
  /** What a role needs to see the price, and so to change it (FR-27.11: what writes prices sees them). */
  cap: CapabilityId
}

/**
 * The prices in the order the dialog lists them. A slot's key is the Products list's own sort key for its column
 * (`tier_4`), and „Доставна цена" is a cost figure (`capOfTier`). "Every other price" is the older prices by contact, by
 * tag and by category (`customPrices`, `tagPrices`, `categoryPrices`); a slot named outside `PRICE_TIERS` is no row.
 */
export const PRICE_UPDATE_ROWS: readonly PriceUpdateRow[] = [
  { key: 'purchasePrice', cap: 'products.costs' },
  { key: 'sellingPrice', cap: 'products.price:selling' },
  ...PRICE_TIERS.map((t): PriceUpdateRow => ({ key: `${PRICE_TIER_COLUMN_PREFIX}${t.key}`, tier: t.name, cap: capOfTier(t.name) })),
  { key: 'other', cap: 'products.price:other' },
]

export const PRICE_UPDATE_KEYS: readonly PriceUpdateKey[] = PRICE_UPDATE_ROWS.map((r) => r.key)

/**
 * A percentage a run takes: above -100 (a price of 0 is what -100 % makes, and below it a negative one) and at most
 * 1000. Negative lowers.
 */
export const PRICE_UPDATE_PERCENT = { above: -100, max: 1000 } as const

export function priceUpdateRow(key: unknown): PriceUpdateRow | undefined {
  return PRICE_UPDATE_ROWS.find((r) => r.key === key)
}

/** The keys this grant may change: those whose price it sees. */
export function hiddenPriceUpdateKeys(grant: Grant | null | undefined, keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const row = priceUpdateRow(key)
    return !row || !seesLevel(grant, row.cap)
  })
}

const squash = (name: unknown) => String(name ?? '').replace(/\s+/g, '').toLowerCase()
const KEY_OF_TIER = new Map(PRICE_TIERS.map((t) => [squash(t.name), `${PRICE_TIER_COLUMN_PREFIX}${t.key}` as PriceUpdateKey]))

/** The key of a stored slot, found by name as the grids find it (spaces and case ignored); none for a name outside the slots. */
export function priceUpdateKeyOfTier(name: unknown): PriceUpdateKey | undefined {
  return KEY_OF_TIER.get(squash(name))
}

/** An article's prices as a run reads them (the projection of the service's batch read). */
export interface PricedArticle {
  purchasePrice?: number | null
  sellingPrice?: number | null
  priceTiers?: ReadonlyArray<{ name?: string | null; percent?: number | null; finalPrice?: number | null; manualOverride?: boolean | null } | null> | null
  customPrices?: ReadonlyArray<{ price?: number | null } | null> | null
  tagPrices?: ReadonlyArray<{ price?: number | null } | null> | null
  categoryPrices?: ReadonlyArray<{ price?: number | null } | null> | null
}

export interface PriceChange {
  /** What the audit entry names: `purchasePrice`, `sellingPrice`, `priceTiers.<stored name>`, `tagPrices.<index>`. */
  field: string
  oldValue: number
  newValue: number
}

export interface PriceUpdatePlan {
  /** The article's `$set`, by dotted path, so that nothing else of it is written. Empty when nothing changes. */
  set: Record<string, number | boolean>
  /** Each price that changes, before and after: one per price, which is what a run counts. */
  changes: PriceChange[]
}

const OTHER_PRICES = ['customPrices', 'tagPrices', 'categoryPrices'] as const

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * What a run with these percentages (by key; 0 or absent: that price is left) does to one article.
 *
 *   - A ticked price becomes `old × (1 + pct/100)`, rounded as every price is (`priceAtMargin`, four decimals). A price
 *     that comes out the same (0 stays 0, and so does a figure too small to move at four decimals) is no change.
 *   - ONLY the ticked prices change their figures. A slot that changes is fixed by hand (`manualOverride`), with its
 *     margin over the purchase price it now stands on, exactly as the product form leaves a slot whose price is typed
 *     (`useProductForm#onTierFinalPriceChange`); with no purchase price its margin stays as stored, as there.
 *   - When the purchase price moves, the slots whose price does not move keep their price, and their margins follow
 *     the one-time correction's rule (`marginsAfterPurchaseChange`): a slot fixed by hand or following the purchase
 *     price takes the margin that gives its price over the new one; any other (a backfilled slot at 0 %) is left. The
 *     product form's cascade would move a following slot's PRICE instead, which a run must not do: nothing unticked moves.
 *   - "Every other price" scales each price by contact, by tag and by category alike.
 */
export function planPriceUpdate(article: PricedArticle, percents: Readonly<Partial<Record<string, number>>>): PriceUpdatePlan {
  const set: Record<string, number | boolean> = {}
  const changes: PriceChange[] = []
  const pctOf = (key: string) => num(percents[key])
  /** The new figure at `path`, or null when the percentage leaves it as it is. */
  const scale = (field: string, path: string, old: unknown, pct: number): number | null => {
    if (!pct) return null
    const before = num(old)
    const after = priceAtMargin(before, pct)
    if (after === before) return null
    set[path] = after
    changes.push({ field, oldValue: before, newValue: after })
    return after
  }

  const oldPurchase = num(article.purchasePrice)
  const purchase = scale('purchasePrice', 'purchasePrice', article.purchasePrice, pctOf('purchasePrice')) ?? oldPurchase
  scale('sellingPrice', 'sellingPrice', article.sellingPrice, pctOf('sellingPrice'))

  const tiers = Array.isArray(article.priceTiers) ? article.priceTiers : []
  const margins = purchase !== oldPurchase
    ? marginsAfterPurchaseChange(tiers.map((t) => t ?? {}), oldPurchase, purchase)
    : new Map<number, number>()
  tiers.forEach((tier, i) => {
    const key = priceUpdateKeyOfTier(tier?.name)
    const after = key ? scale(`priceTiers.${tier?.name}`, `priceTiers.${i}.finalPrice`, tier?.finalPrice, pctOf(key)) : null
    if (after !== null) {
      set[`priceTiers.${i}.manualOverride`] = true
      if (purchase) set[`priceTiers.${i}.percent`] = marginOver(purchase, after)
    } else if (margins.has(i)) {
      set[`priceTiers.${i}.percent`] = margins.get(i)!
    }
  })

  const other = pctOf('other')
  for (const field of OTHER_PRICES) {
    const entries = Array.isArray(article[field]) ? article[field]! : []
    entries.forEach((entry, j) => { scale(`${field}.${j}`, `${field}.${j}.price`, entry?.price, other) })
  }
  return { set, changes }
}
