import { describe, it, expect } from 'bun:test'
import { PRICE_TIER_NAMES } from 'config/constants'
import { STOCK_RECEIPT_BOOKED, STOCK_RECEIPT_PRICE_LEVELS } from 'config/stock-receipt-price'
import {
  MOVEMENT_PRICE_LEVELS, MOVEMENT_PRICES_FROM, hasMovementPrices, movementLinePrice, movementPricesOf,
} from 'config/movement-prices'
import { StockMovement } from 'db/models'

/**
 * Owner, 2026-12-10: „Print Stock Movement" shows one or more price levels, at the values they had when the movement
 * happened, however often it is printed. A movement line keeps its article's price at every level the print offers.
 */

describe('the levels a movement keeps', () => {
  it('every level the print offers except "booked", in the print\'s order', () => {
    expect(MOVEMENT_PRICE_LEVELS).toEqual(['selling', ...PRICE_TIER_NAMES])
    expect(MOVEMENT_PRICE_LEVELS).toEqual(STOCK_RECEIPT_PRICE_LEVELS.map((l) => l.key).filter((k) => k !== STOCK_RECEIPT_BOOKED))
  })
})

describe('an article\'s prices as a line keeps them', () => {
  it('the selling price and each slot with a price, in the levels\' order, by the slot\'s stored name', () => {
    const prices = movementPricesOf({
      sellingPrice: 12.5,
      // Out of order, one under a legacy spelling: kept by the canonical name, in the canonical order.
      priceTiers: [{ name: 'Цена 1', finalPrice: 11 }, { name: 'Цена на едро', finalPrice: 10 }, { name: 'Доставна цена', finalPrice: 8.4 }, { name: 'Цена2', finalPrice: 9 }],
    })
    expect(prices).toEqual([
      { level: 'selling', price: 12.5 },
      { level: 'Доставна цена', price: 8.4 },
      { level: 'Цена на едро', price: 10 },
      { level: 'Цена 1', price: 11 },
      { level: 'Цена 2', price: 9 },
    ])
  })

  it('no level for a price that is absent, zero, negative or not a number; nothing for no article', () => {
    expect(movementPricesOf({ sellingPrice: 0, priceTiers: [{ name: 'Цена 3', finalPrice: -1 }, { name: 'Цена 4', finalPrice: null }, { name: 'Цена 5', finalPrice: Number.NaN }] })).toEqual([])
    expect(movementPricesOf({ sellingPrice: 'x' as unknown, priceTiers: null })).toEqual([])
    expect(movementPricesOf(null)).toEqual([])
    expect(movementPricesOf(undefined)).toEqual([])
  })

  it('a slot an org named itself is no level of the print, and is not kept', () => {
    expect(movementPricesOf({ priceTiers: [{ name: 'VIP', finalPrice: 7 }] })).toEqual([])
  })
})

describe('reading a line\'s price at a level', () => {
  const line = { prices: [{ level: 'selling', price: 12.5 }, { level: 'Цена на едро', price: 10 }] }

  it('the price as it was taken, null where none was', () => {
    expect(movementLinePrice(line, 'selling')).toBe(12.5)
    expect(movementLinePrice(line, 'Цена на едро')).toBe(10)
    expect(movementLinePrice(line, 'Цена 3')).toBeNull()
    expect(movementLinePrice({}, 'selling')).toBeNull()
    expect(movementLinePrice({ prices: null }, 'selling')).toBeNull()
    expect(movementLinePrice(null, 'selling')).toBeNull()
  })
})

describe('whether a movement carries its prices', () => {
  it('only when it says when they were taken', () => {
    expect(hasMovementPrices({ pricesAt: new Date('2026-12-10T10:00:00Z') })).toBe(true)
    expect(hasMovementPrices({ pricesAt: '2026-12-10T10:00:00Z' })).toBe(true)
    expect(hasMovementPrices({ pricesAt: new Date('nonsense') })).toBe(false)
    expect(hasMovementPrices({ pricesAt: '' })).toBe(false)
    expect(hasMovementPrices({})).toBe(false)
    expect(hasMovementPrices(null)).toBe(false)
  })
})

describe('the model keeps them', () => {
  it('a line holds its prices without ids, and a movement says when and on what they were taken', () => {
    expect(MOVEMENT_PRICES_FROM).toEqual(['booking', 'edit', 'document', 'backfill'])
    const doc = new StockMovement({
      orgId: '6a0000000000000000000001', movementNumber: 'SM-2026-00001', type: 'receipt', createdBy: '6a0000000000000000000002',
      pricesAt: new Date('2026-12-10T10:00:00Z'), pricesFrom: 'booking',
      lines: [{ productId: '6a0000000000000000000003', quantity: 2, unitCost: 5, totalCost: 10, prices: [{ level: 'selling', price: 12.5 }] }],
    })
    expect(doc.validateSync()).toBeUndefined()
    const line = doc.toObject().lines[0]
    expect(line.prices).toEqual([{ level: 'selling', price: 12.5 }])
    expect(doc.pricesFrom).toBe('booking')
    // A line whose prices were never taken carries none, not an empty list: absent and "no price at any level" differ.
    const bare = new StockMovement({ orgId: '6a0000000000000000000001', movementNumber: 'SM-2026-00002', type: 'receipt', createdBy: '6a0000000000000000000002', lines: [{ productId: '6a0000000000000000000003', quantity: 1, unitCost: 1, totalCost: 1 }] })
    expect(bare.toObject().lines[0].prices).toBeUndefined()
    expect(new StockMovement({ orgId: '6a0000000000000000000001', movementNumber: 'x', type: 'receipt', createdBy: '6a0000000000000000000002', pricesFrom: 'guess' }).validateSync()?.errors?.pricesFrom).toBeDefined()
  })
})
