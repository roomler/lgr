import { PRICE_TIERS, PRICE_TIER_COLUMN_PREFIX } from 'config/constants'
import type { Filter, IBatchRepository, IProduct, PageResult, Projection } from 'dal'
import { findPageSortedBy, orderedIdsBy } from './sorted-page.js'

/**
 * The Products list sorts by a price tier's column (`web/src/modules/inventory/.../product-price-columns.ts`).
 * A tier's price is an element of `priceTiers[]`, which a plain find cannot sort by.
 */

/** The tier a Products-list sort key names (`tier_1` → „Цена 1"), or null when it names none. */
export function tierForSortKey(sortBy: string | undefined | null): string | null {
  if (!sortBy?.startsWith(PRICE_TIER_COLUMN_PREFIX)) return null
  const slot = sortBy.slice(PRICE_TIER_COLUMN_PREFIX.length)
  return PRICE_TIERS.find((t) => t.key === slot)?.name ?? null
}

/**
 * One page of the filtered products, ordered by a tier's price: the tier found by name, spaces
 * ignored, as the list's cell finds it. An article with no price there (no such slot, or a zero
 * one) goes last either way, then by name.
 */
export function findProductsByTierPrice(
  products: IBatchRepository<IProduct>,
  filter: Filter<IProduct>,
  tierName: string,
  order: 1 | -1,
  page: number,
  size: number,
  select?: Projection,
): Promise<PageResult<IProduct>> {
  return findPageSortedBy(products, filter, tierPriceKeyStages(tierName), order, page, size, { name: 1 }, select)
}

/** Every filtered article's id, in the order `findProductsByTierPrice` pages them (the Products export). */
export function orderedProductIdsByTierPrice(
  products: IBatchRepository<IProduct>,
  filter: Filter<IProduct>,
  tierName: string,
  order: 1 | -1,
): Promise<string[]> {
  return orderedIdsBy(products, filter, tierPriceKeyStages(tierName), order, { name: 1 })
}

/** The stage that keys an article by its price in the tier of this name (null when it has none there). */
function tierPriceKeyStages(tierName: string): Record<string, unknown>[] {
  const squashed = tierName.replace(/\s+/g, '')
  const tierPrice = {
    $let: {
      vars: {
        t: {
          $first: {
            $filter: {
              input: { $ifNull: ['$priceTiers', []] },
              cond: { $eq: [{ $replaceAll: { input: { $ifNull: ['$$this.name', ''] }, find: ' ', replacement: '' } }, squashed] },
            },
          },
        },
      },
      in: { $cond: [{ $gt: ['$$t.finalPrice', 0] }, '$$t.finalPrice', null] },
    },
  }
  return [{ $addFields: { sortKey: tierPrice } }]
}
