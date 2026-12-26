import { describe, it, expect } from 'bun:test'
import {
  PRICE_UPDATE_KEYS, PRICE_UPDATE_ROWS, hiddenPriceUpdateKeys, planPriceUpdate, priceUpdateKeyOfTier, type PricedArticle,
} from 'config/price-update'
import { PRICE_TIERS } from 'config/constants'
import { marginOver } from 'config/price-precision'
import type { CapabilityId, Grant } from 'config/access'

/**
 * #1224 — Update Prices: what one run does to one article (`config/price-update#planPriceUpdate`), and which prices a
 * role may name. The route applies the same plan to every article of its scope (`integration/bulk-pricing.flow.test.ts`).
 */

const grant = (...caps: string[]): Grant => ({ caps: new Set(caps as CapabilityId[]) }) as Grant
const tier = (name: string, finalPrice: number, percent = 0, manualOverride = false) => ({ name, finalPrice, percent, manualOverride })

describe('the prices a run can change', () => {
  it('are the purchase price, the selling price, the 13 slots by their sort keys, and every other price, in that order', () => {
    expect(PRICE_UPDATE_KEYS).toEqual([
      'purchasePrice', 'sellingPrice', ...PRICE_TIERS.map((t) => `tier_${t.key}`), 'other',
    ])
    expect(PRICE_UPDATE_ROWS.find((r) => r.key === 'tier_delivery')).toEqual({ key: 'tier_delivery', tier: 'Доставна цена', cap: 'products.costs' })
    expect(PRICE_UPDATE_ROWS.find((r) => r.key === 'tier_4')?.cap).toBe('products.price:4')
  })

  it('finds a slot by its stored name, spaces and case ignored; a name outside the slots is none', () => {
    expect(priceUpdateKeyOfTier('Цена 4')).toBe('tier_4')
    expect(priceUpdateKeyOfTier('цена4')).toBe('tier_4')
    expect(priceUpdateKeyOfTier('Доставна цена')).toBe('tier_delivery')
    expect(priceUpdateKeyOfTier('VIP')).toBeUndefined()
  })

  it('refuses a price the role does not see: the costs for the purchase price and „Доставна цена", a level for each slot', () => {
    const seller = grant('products.price:selling', 'products.price:4')
    expect(hiddenPriceUpdateKeys(seller, ['sellingPrice', 'tier_4'])).toEqual([])
    expect(hiddenPriceUpdateKeys(seller, ['purchasePrice', 'tier_delivery', 'tier_5', 'other', 'nonsense'])).toEqual(['purchasePrice', 'tier_delivery', 'tier_5', 'other', 'nonsense'])
    expect(hiddenPriceUpdateKeys({ all: true, caps: new Set() } as unknown as Grant, PRICE_UPDATE_KEYS)).toEqual([])
  })
})

describe('what a run does to one article', () => {
  it('changes a ticked price by its percentage, rounded to eight decimals (four until #1254); a negative one lowers it', () => {
    const plan = planPriceUpdate({ purchasePrice: 0.0472, sellingPrice: 19.99 }, { purchasePrice: 10, sellingPrice: -15 })
    expect(plan.set).toEqual({ purchasePrice: 0.05192, sellingPrice: 16.9915 })
    expect(plan.changes).toEqual([
      { field: 'purchasePrice', oldValue: 0.0472, newValue: 0.05192 },
      { field: 'sellingPrice', oldValue: 19.99, newValue: 16.9915 },
    ])
  })

  it('a half at the ninth decimal goes away from zero, as every price rounds (100 × 1.1 is 110, not 110.00000000000001)', () => {
    expect(planPriceUpdate({ sellingPrice: 0.0000123425 }, { sellingPrice: 100 }).set).toEqual({ sellingPrice: 0.00002469 })
    expect(planPriceUpdate({ sellingPrice: 100 }, { sellingPrice: 10 }).set).toEqual({ sellingPrice: 110 })
  })

  it('leaves a price of 0, and a figure that rounds back to itself, as no change', () => {
    expect(planPriceUpdate({ sellingPrice: 0, purchasePrice: 0.00000001 }, { sellingPrice: 50, purchasePrice: 1 })).toEqual({ set: {}, changes: [] })
  })

  it('changes nothing it was not asked to: a percentage of 0 or none is no price', () => {
    const article: PricedArticle = { purchasePrice: 10, sellingPrice: 20, priceTiers: [tier('Цена 1', 15, 50, true)], tagPrices: [{ price: 7 }] }
    expect(planPriceUpdate(article, { sellingPrice: 0 })).toEqual({ set: {}, changes: [] })
    expect(planPriceUpdate(article, {})).toEqual({ set: {}, changes: [] })
  })

  it('a ticked slot is fixed by hand, with its margin over the purchase price, as the product form leaves a typed price', () => {
    const article: PricedArticle = {
      purchasePrice: 10,
      priceTiers: [tier('Доставна цена', 9, -10, true), tier('Цена 4', 12, 20), tier('Цена 5', 13, 30)],
    }
    const plan = planPriceUpdate(article, { tier_4: 10 })
    expect(plan.set).toEqual({ 'priceTiers.1.finalPrice': 13.2, 'priceTiers.1.manualOverride': true, 'priceTiers.1.percent': 32 })
    expect(plan.changes).toEqual([{ field: 'priceTiers.Цена 4', oldValue: 12, newValue: 13.2 }])
  })

  it('without a purchase price a ticked slot keeps its stored margin, as the form keeps it', () => {
    const plan = planPriceUpdate({ purchasePrice: 0, priceTiers: [tier('Цена 1', 5, 25)] }, { tier_1: 20 })
    expect(plan.set).toEqual({ 'priceTiers.0.finalPrice': 6, 'priceTiers.0.manualOverride': true })
  })

  it('when the purchase price moves, no unticked slot\'s price moves: a fixed or following slot takes the margin of its price over the new one', () => {
    const article: PricedArticle = {
      purchasePrice: 10,
      sellingPrice: 15,
      priceTiers: [
        tier('Цена 1', 12, 20), // follows the purchase price (10 + 20 %)
        tier('Цена 2', 14, 0, true), // fixed by hand
        tier('Цена 3', 15, 0), // the backfill's slot: the selling price at 0 %, follows nothing
        tier('Цена 4', 11, 10), // follows, and is ticked itself
      ],
    }
    const plan = planPriceUpdate(article, { purchasePrice: 10, tier_4: -10 })
    expect(plan.set).toEqual({
      purchasePrice: 11,
      'priceTiers.0.percent': marginOver(11, 12),
      'priceTiers.1.percent': marginOver(11, 14),
      'priceTiers.3.finalPrice': 9.9,
      'priceTiers.3.manualOverride': true,
      'priceTiers.3.percent': marginOver(11, 9.9),
    })
    // No finalPrice of an unticked slot is in the write, and Цена 3 is not touched at all.
    expect(Object.keys(plan.set).filter((k) => k.startsWith('priceTiers.2.'))).toEqual([])
    expect(plan.changes.map((c) => c.field)).toEqual(['purchasePrice', 'priceTiers.Цена 4'])
  })

  it('a slot named outside the 13 is no row: every percentage leaves it', () => {
    const plan = planPriceUpdate({ priceTiers: [tier('VIP', 10)] }, Object.fromEntries(PRICE_UPDATE_KEYS.map((k) => [k, 10])))
    expect(plan).toEqual({ set: {}, changes: [] })
  })

  it('"every other price" scales each price by contact, by tag and by category', () => {
    const plan = planPriceUpdate({
      customPrices: [{ price: 10 }, { price: 0 }],
      tagPrices: [{ price: 8 }],
      categoryPrices: [{ price: 4.5 }],
    }, { other: -10 })
    expect(plan.set).toEqual({ 'customPrices.0.price': 9, 'tagPrices.0.price': 7.2, 'categoryPrices.0.price': 4.05 })
    expect(plan.changes.map((c) => c.field)).toEqual(['customPrices.0', 'tagPrices.0', 'categoryPrices.0'])
  })

  it('reads an article whose price lists are absent or hold a gap', () => {
    expect(planPriceUpdate({ priceTiers: null, customPrices: [null], tagPrices: undefined }, { other: 10, tier_1: 10 })).toEqual({ set: {}, changes: [] })
  })
})
