import { PRICE_TIER_NAMES } from './constants'
import { tierFinalPrice, type TierPriceLike } from './price-tiers'

/**
 * The prices a stock movement keeps of its articles (owner, 2026-12-10).
 *
 * „Print Stock Movement" may show one or more price levels of each article, and "the values should be exactly as they
 * were at the moment when the SM happened": a reprint a month later, at any levels, prints the same figures. So each
 * line of a booked movement carries its article's price at every level, taken from the catalogue when the movement
 * was booked (`pricesFrom: 'booking'`), and taken again when the movement is edited (`'edit'`) or the document that
 * booked it is saved (`'document'`). Movements booked before this existed carry the catalogue's prices of the day
 * they were filled in (`'backfill'`, migration 0029): the system kept no price history before.
 *
 * ONE list of levels, shared with the print's (`config/stock-receipt-price`): the selling price, then every canonical
 * slot (`PRICE_TIERS`) by its stored name. Not `booked`: that is the line's own `unitCost`, which a movement keeps
 * anyway. A level whose price is absent, zero or not a number is not kept: the print shows a dash there, as it does
 * for an article with no price at a level.
 *
 * Import-pure: the server writes the snapshot and reads it for the print; the SPA may read it too.
 */

/** The selling price's key, as `config/stock-receipt-price` names it. */
export const MOVEMENT_PRICE_SELLING = 'selling'

/** Every level a movement's snapshot holds, in the order the print dialog lists them. */
export const MOVEMENT_PRICE_LEVELS: readonly string[] = [MOVEMENT_PRICE_SELLING, ...PRICE_TIER_NAMES]

/** One level's price on a movement line, as it was taken. */
export interface MovementLinePrice {
  level: string
  price: number
}

/** When a movement's prices were taken (`IStockMovement.pricesFrom`). */
export const MOVEMENT_PRICES_FROM = ['booking', 'edit', 'document', 'backfill'] as const
export type MovementPricesFrom = (typeof MOVEMENT_PRICES_FROM)[number]

/** What the snapshot reads of an article: its selling price and its slots. */
export interface PricedArticle {
  sellingPrice?: unknown
  priceTiers?: readonly TierPriceLike[] | null
}

/** A price worth keeping: a finite number above zero. */
function kept(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * An article's prices as a movement line keeps them: each level of `MOVEMENT_PRICE_LEVELS` it has a price at, in that
 * order. Empty for an article with none (or no article): the line then prints a dash at every level.
 */
export function movementPricesOf(article: PricedArticle | null | undefined): MovementLinePrice[] {
  if (!article) return []
  const out: MovementLinePrice[] = []
  for (const level of MOVEMENT_PRICE_LEVELS) {
    const price = kept(level === MOVEMENT_PRICE_SELLING ? article.sellingPrice : tierFinalPrice(article.priceTiers, level))
    if (price !== null) out.push({ level, price })
  }
  return out
}

/** A line's price at `level` as it was taken; null where the snapshot holds none (the print shows a dash). */
export function movementLinePrice(line: { prices?: readonly MovementLinePrice[] | null } | null | undefined, level: string): number | null {
  const found = (Array.isArray(line?.prices) ? line!.prices! : []).find((p) => p?.level === level)
  return found ? kept(found.price) : null
}

/** Whether a movement carries a snapshot at all: one booked before it existed, or a draft, does not. */
export function hasMovementPrices(movement: { pricesAt?: unknown } | null | undefined): boolean {
  const at = movement?.pricesAt
  if (at instanceof Date) return !Number.isNaN(at.getTime())
  return typeof at === 'string' && at !== '' && !Number.isNaN(Date.parse(at))
}
