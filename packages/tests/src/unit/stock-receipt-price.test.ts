import { describe, it, expect } from 'bun:test'
import { ALL, NOTHING, type CapabilityId, type Grant } from 'config/access'
import { PRICE_TIER_NAMES } from 'config/constants'
import {
  MAX_STOCK_RECEIPT_LEVELS, STOCK_RECEIPT_PRICE_LEVELS, capOfStockReceiptLevel, startingStockReceiptLevel, stockReceiptLevelFor, stockReceiptLevelOf,
  bookedPriceWord, stockReceiptLevelsFor, stockReceiptLevelsQuery, visibleStockReceiptLevels,
} from 'config/stock-receipt-price'

/**
 * Owner, 2026-11-15: a supplier bill's „Складова разписка" is the sheet the warehouse prices the goods from, so the
 * print asks which price to show: „Цена на едро" until the person chooses another, and that choice is remembered.
 *
 * One list serves the dialog and the route, and one rule says who sees a level (FR-27.11). These hold both.
 */

const grant = (...caps: string[]): Grant => ({ caps: new Set(caps as CapabilityId[]) })
const keys = (levels: readonly { key: string }[]) => levels.map((l) => l.key)
const LEVEL_CAPS = ['products.price:selling', 'products.costs', 'products.price:wholesale', ...Array.from({ length: 11 }, (_, i) => `products.price:${i}`)]

describe('the levels a stock receipt can print', () => {
  it('the selling price, every canonical slot by its stored name, and "as booked" last', () => {
    expect(keys(STOCK_RECEIPT_PRICE_LEVELS)).toEqual(['selling', ...PRICE_TIER_NAMES, 'booked'])
    expect(keys(STOCK_RECEIPT_PRICE_LEVELS)).toContain('Цена на едро')
    // The slot drawn as „Цена с ТО" is a level under the name it is stored by.
    expect(keys(STOCK_RECEIPT_PRICE_LEVELS)).toContain('Доставна цена')
    expect(new Set(keys(STOCK_RECEIPT_PRICE_LEVELS)).size).toBe(STOCK_RECEIPT_PRICE_LEVELS.length)
  })

  it('each needs what the product routes ask for that figure; "as booked" asks nothing more than the print', () => {
    expect(STOCK_RECEIPT_PRICE_LEVELS.map(capOfStockReceiptLevel)).toEqual([...LEVEL_CAPS, null])
  })

  it('a key names its level; a slot is found as every reader of a slot name finds it', () => {
    expect(stockReceiptLevelOf('selling')).toEqual({ key: 'selling', kind: 'selling' })
    expect(stockReceiptLevelOf('booked')).toEqual({ key: 'booked', kind: 'booked' })
    expect(stockReceiptLevelOf('Цена на едро')).toEqual({ key: 'Цена на едро', kind: 'tier', tier: 'Цена на едро' })
    expect(stockReceiptLevelOf(' Цена2 ')?.key).toBe('Цена 2')
    // A label goes back to its slot: nothing stores or sends a label, but a person may type one.
    expect(stockReceiptLevelOf('Цена с ТО')?.key).toBe('Доставна цена')
  })

  it('anything else names no level', () => {
    for (const junk of ['', '  ', 'Цена 11', 'Price 1', 'wholesale', 'SELLING', 'purchasePrice', undefined, null, 7, ['selling'], {}]) {
      expect({ junk, level: stockReceiptLevelOf(junk) }).toEqual({ junk, level: null })
    }
  })
})

describe('who may print which level', () => {
  it('an Administrator, and a legacy role that reads products: every level', () => {
    expect(keys(visibleStockReceiptLevels(ALL))).toEqual(keys(STOCK_RECEIPT_PRICE_LEVELS))
    expect(keys(visibleStockReceiptLevels(grant(...LEVEL_CAPS)))).toEqual(keys(STOCK_RECEIPT_PRICE_LEVELS))
  })

  it('a role sees the levels it was given, in the list\'s order, and "as booked"', () => {
    const seller = grant('products.price:selling', 'products.price:1', 'products.price:2', 'products.price:other')
    expect(keys(visibleStockReceiptLevels(seller))).toEqual(['selling', 'Цена 1', 'Цена 2', 'booked'])
    // The cost slot goes with the cost figures, not with a price level.
    expect(keys(visibleStockReceiptLevels(grant('products.costs')))).toEqual(['Доставна цена', 'booked'])
  })

  it('no grant at all still has "as booked": what the print needs is asked by the route, not here', () => {
    expect(keys(visibleStockReceiptLevels(NOTHING))).toEqual(['booked'])
    expect(keys(visibleStockReceiptLevels(null))).toEqual(['booked'])
  })
})

describe('the level a print starts from', () => {
  const noWholesale = grant('products.price:selling', 'products.price:1')

  it('„Цена на едро", for whoever sees it', () => {
    expect(startingStockReceiptLevel(ALL).key).toBe('Цена на едро')
    expect(startingStockReceiptLevel(ALL, null).key).toBe('Цена на едро')
    expect(startingStockReceiptLevel(grant('products.price:wholesale', 'products.price:selling')).key).toBe('Цена на едро')
  })

  it('the first level the role sees, when it does not see „Цена на едро"', () => {
    expect(startingStockReceiptLevel(noWholesale).key).toBe('selling')
    expect(startingStockReceiptLevel(grant('products.price:3')).key).toBe('Цена 3')
    expect(startingStockReceiptLevel(NOTHING).key).toBe('booked')
  })

  it('the person\'s last choice, while it is still a level the role sees', () => {
    expect(startingStockReceiptLevel(ALL, 'Цена 4').key).toBe('Цена 4')
    expect(startingStockReceiptLevel(ALL, 'booked').key).toBe('booked')
    expect(startingStockReceiptLevel(noWholesale, 'Цена 1').key).toBe('Цена 1')
  })

  it('a remembered level that is no level any more, or one the role no longer sees, gives way to the default', () => {
    expect(startingStockReceiptLevel(ALL, 'Цена 99').key).toBe('Цена на едро')
    expect(startingStockReceiptLevel(ALL, { key: 'selling' }).key).toBe('Цена на едро')
    expect(startingStockReceiptLevel(noWholesale, 'Цена на едро').key).toBe('selling')
    expect(startingStockReceiptLevel(noWholesale, 'Цена 5').key).toBe('selling')
  })
})

describe('what a print request comes to', () => {
  const noWholesale = grant('products.price:selling', 'products.price:1')

  it('no level asked: the one the dialog would open on, so an older caller prints the default', () => {
    for (const none of [undefined, null, '']) {
      expect(stockReceiptLevelFor(ALL, none)).toEqual({ level: { key: 'Цена на едро', kind: 'tier', tier: 'Цена на едро' } })
      expect(stockReceiptLevelFor(noWholesale, none)).toEqual({ level: { key: 'selling', kind: 'selling' } })
      expect(stockReceiptLevelFor(NOTHING, none)).toEqual({ level: { key: 'booked', kind: 'booked' } })
    }
  })

  it('a level the role sees: that level', () => {
    expect(stockReceiptLevelFor(ALL, 'selling')).toEqual({ level: { key: 'selling', kind: 'selling' } })
    expect(stockReceiptLevelFor(ALL, 'Цена 7')).toEqual({ level: { key: 'Цена 7', kind: 'tier', tier: 'Цена 7' } })
    expect(stockReceiptLevelFor(noWholesale, 'Цена 1')).toEqual({ level: { key: 'Цена 1', kind: 'tier', tier: 'Цена 1' } })
    // „As booked" asks for no level of its own.
    expect(stockReceiptLevelFor(NOTHING, 'booked')).toEqual({ level: { key: 'booked', kind: 'booked' } })
  })

  it('a level the role does not see is refused by the capability it takes, never swapped for another', () => {
    expect(stockReceiptLevelFor(noWholesale, 'Цена на едро')).toEqual({ refused: 'capability_required', capability: 'products.price:wholesale' })
    expect(stockReceiptLevelFor(noWholesale, 'Доставна цена')).toEqual({ refused: 'capability_required', capability: 'products.costs' })
    expect(stockReceiptLevelFor(noWholesale, 'Цена с ТО')).toEqual({ refused: 'capability_required', capability: 'products.costs' })
    expect(stockReceiptLevelFor(grant('products.price:1'), 'selling')).toEqual({ refused: 'capability_required', capability: 'products.price:selling' })
    expect(stockReceiptLevelFor(null, 'Цена 3')).toEqual({ refused: 'capability_required', capability: 'products.price:3' })
  })

  it('a name that is no level is refused as unknown: it is not read as the default', () => {
    for (const junk of ['Цена 11', 'wholesale', 'total', '   ', 0, {}, ['selling', 'booked']]) {
      expect({ junk, answer: stockReceiptLevelFor(ALL, junk) }).toEqual({ junk, answer: { refused: 'unknown_price_level' } })
    }
  })
})

describe('several levels in an order (owner, 2026-12-10: "add and sort multiple prices")', () => {
  const noWholesale = grant('products.price:selling', 'products.price:1')
  const printed = (answer: ReturnType<typeof stockReceiptLevelsFor>) => ('levels' in answer ? keys(answer.levels) : answer)

  it('without priceLevels, priceLevel as it always was: one level, refused as it always was', () => {
    // Sent EMPTY, priceLevels asks for no price at all (2026-12-10): see below.
    for (const none of [undefined, null]) {
      expect(stockReceiptLevelsFor(ALL, { priceLevel: 'Цена 1', priceLevels: none })).toEqual({ levels: [stockReceiptLevelOf('Цена 1')!] })
      expect(stockReceiptLevelsFor(ALL, { priceLevels: none })).toEqual({ levels: [stockReceiptLevelOf('Цена на едро')!] })
    }
    expect(stockReceiptLevelsFor(noWholesale, {})).toEqual({ levels: [stockReceiptLevelOf('selling')!] })
    expect(stockReceiptLevelsFor(ALL, { priceLevel: 'Цена 11' })).toEqual({ refused: 'unknown_price_level', asked: 'Цена 11' })
    expect(stockReceiptLevelsFor(noWholesale, { priceLevel: 'Цена на едро' })).toEqual({ refused: 'capability_required', capabilities: ['products.price:wholesale'] })
  })

  it('the levels named, in the order named, each found as priceLevel finds its one', () => {
    expect(printed(stockReceiptLevelsFor(ALL, { priceLevels: 'booked,Цена 1,selling' }))).toEqual(['booked', 'Цена 1', 'selling'])
    expect(printed(stockReceiptLevelsFor(ALL, { priceLevels: ' Цена2 , Цена с ТО ' }))).toEqual(['Цена 2', 'Доставна цена'])
    // A parameter sent twice reads as one list, in order.
    expect(printed(stockReceiptLevelsFor(ALL, { priceLevels: ['selling,Цена 3', 'booked'] }))).toEqual(['selling', 'Цена 3', 'booked'])
    // Every level there is, each once, is not too many.
    expect(MAX_STOCK_RECEIPT_LEVELS).toBe(STOCK_RECEIPT_PRICE_LEVELS.length)
    expect(printed(stockReceiptLevelsFor(ALL, { priceLevels: keys(STOCK_RECEIPT_PRICE_LEVELS).join(',') }))).toEqual(keys(STOCK_RECEIPT_PRICE_LEVELS))
  })

  it('refused, never printed with a level dropped or swapped for another', () => {
    expect(stockReceiptLevelsFor(ALL, { priceLevels: 'selling,Цена 11' })).toEqual({ refused: 'unknown_price_level', asked: 'Цена 11' })
    // An empty name between two commas is no level either.
    expect(stockReceiptLevelsFor(ALL, { priceLevels: 'selling,,booked' })).toEqual({ refused: 'unknown_price_level', asked: '' })
    // Twice under any spelling: „Цена2" is „Цена 2", a label is its slot.
    expect(stockReceiptLevelsFor(ALL, { priceLevels: 'Цена 2,selling,Цена2' })).toEqual({ refused: 'duplicate_price_level', asked: 'Цена2' })
    expect(stockReceiptLevelsFor(ALL, { priceLevels: 'Доставна цена,Цена с ТО' })).toEqual({ refused: 'duplicate_price_level', asked: 'Цена с ТО' })
    const tooMany = [...keys(STOCK_RECEIPT_PRICE_LEVELS), 'selling'].join(',')
    expect(stockReceiptLevelsFor(ALL, { priceLevels: tooMany })).toEqual({ refused: 'too_many_price_levels' })
    expect(stockReceiptLevelsFor(ALL, { priceLevel: 'selling', priceLevels: 'selling' })).toEqual({ refused: 'conflicting_price_levels' })
  })

  it('every level passes the role check: one unseen refuses the whole print, by all the capabilities missing, each once', () => {
    expect(printed(stockReceiptLevelsFor(noWholesale, { priceLevels: 'Цена 1,selling,booked' }))).toEqual(['Цена 1', 'selling', 'booked'])
    expect(stockReceiptLevelsFor(noWholesale, { priceLevels: 'Цена 1,Цена на едро' })).toEqual({ refused: 'capability_required', capabilities: ['products.price:wholesale'] })
    expect(stockReceiptLevelsFor(noWholesale, { priceLevels: 'Цена на едро,Цена 1,Доставна цена,Цена 3' }))
      .toEqual({ refused: 'capability_required', capabilities: ['products.price:wholesale', 'products.costs', 'products.price:3'] })
    // On a movement „as booked" is a cost: beside „Цена с ТО" it is the same capability, named once.
    expect(stockReceiptLevelsFor(noWholesale, { priceLevels: 'Доставна цена,booked' }, 'movement')).toEqual({ refused: 'capability_required', capabilities: ['products.costs'] })
    expect(printed(stockReceiptLevelsFor(grant('products.costs'), { priceLevels: 'booked,Доставна цена' }, 'movement'))).toEqual(['booked', 'Доставна цена'])
  })

  it('what a print sends: one level as priceLevel, the request it always was; several as priceLevels; the route reads back what was sent', () => {
    expect(stockReceiptLevelsQuery(['selling'])).toEqual({ priceLevel: 'selling' })
    expect(stockReceiptLevelsQuery(['Цена 1', 'selling', 'booked'])).toEqual({ priceLevels: 'Цена 1,selling,booked' })
    // None: priceLevels sent empty, never no parameter, which the bill's route reads as an older client asking for the default.
    expect(stockReceiptLevelsQuery([])).toEqual({ priceLevels: '' })
    for (const absent of ['default', 'none'] as const) {
      expect(printed(stockReceiptLevelsFor(ALL, stockReceiptLevelsQuery([]), 'bill', absent))).toEqual([])
    }
    for (const sent of [['Цена на едро'], ['booked', 'Доставна цена', 'Цена 10'], keys(STOCK_RECEIPT_PRICE_LEVELS)]) {
      expect(printed(stockReceiptLevelsFor(ALL, stockReceiptLevelsQuery(sent)))).toEqual(sent)
    }
    // No key holds the comma that separates them.
    expect(STOCK_RECEIPT_PRICE_LEVELS.some((l) => l.key.includes(','))).toBe(false)
  })
})

describe('no price at all, and a request that names none (owner, 2026-12-10: one „Print Stock Movement")', () => {
  const printed = (answer: ReturnType<typeof stockReceiptLevelsFor>) => ('levels' in answer ? keys(answer.levels) : answer)

  it('priceLevels sent EMPTY asks for no price, on every route and for any role: none needs a capability', () => {
    for (const source of ['bill', 'movement'] as const) {
      for (const absent of ['default', 'none'] as const) {
        for (const who of [ALL, NOTHING, grant('products.price:1')]) {
          expect(stockReceiptLevelsFor(who, { priceLevels: '' }, source, absent)).toEqual({ levels: [] })
        }
      }
    }
  })

  it('beside a priceLevel it is refused as conflicting: the two disagree on what prints', () => {
    expect(stockReceiptLevelsFor(ALL, { priceLevel: 'selling', priceLevels: '' })).toEqual({ refused: 'conflicting_price_levels' })
    expect(stockReceiptLevelsFor(ALL, { priceLevel: 'selling', priceLevels: '' }, 'movement', 'none')).toEqual({ refused: 'conflicting_price_levels' })
  })

  it('neither parameter: the default level where an older client expects one (`default`), no price where the sheet never had one (`none`)', () => {
    expect(printed(stockReceiptLevelsFor(ALL, {}, 'bill', 'default'))).toEqual(['Цена на едро'])
    expect(printed(stockReceiptLevelsFor(ALL, {}, 'movement', 'default'))).toEqual(['Цена на едро'])
    expect(stockReceiptLevelsFor(ALL, {}, 'movement', 'none')).toEqual({ levels: [] })
    // A grant that sees no level at all asks for nothing it may not see when none is printed.
    expect(stockReceiptLevelsFor(NOTHING, {}, 'movement', 'none')).toEqual({ levels: [] })
    expect(stockReceiptLevelsFor(NOTHING, {}, 'movement', 'default')).toEqual({ refused: 'capability_required', capabilities: ['products.costs'] })
    // An empty priceLevel is no level asked, as it always was.
    expect(stockReceiptLevelsFor(ALL, { priceLevel: '' }, 'movement', 'none')).toEqual({ levels: [] })
    expect(printed(stockReceiptLevelsFor(ALL, { priceLevel: '' }, 'bill', 'default'))).toEqual(['Цена на едро'])
  })

  it('a level asked is printed and checked the same whatever a request without one would print', () => {
    expect(printed(stockReceiptLevelsFor(ALL, { priceLevel: 'Цена 1' }, 'movement', 'none'))).toEqual(['Цена 1'])
    expect(printed(stockReceiptLevelsFor(ALL, { priceLevels: 'booked,selling' }, 'movement', 'none'))).toEqual(['booked', 'selling'])
    expect(stockReceiptLevelsFor(grant('products.price:1'), { priceLevel: 'booked' }, 'movement', 'none'))
      .toEqual({ refused: 'capability_required', capabilities: ['products.costs'] })
  })
})

describe('the word „as booked" takes on a movement: one rule for its print and its print dialog (owner, 2026-12-10)', () => {
  const OURS = '6a8d0000000000000000aaaa'
  const THEIRS = '6a8d0000000000000000bbbb'

  it('goods that came in were booked at it: a receipt, a production in, and whatever a bill prints', () => {
    expect(bookedPriceWord({ type: 'receipt', toWarehouseId: OURS })).toBe('in')
    // A receipt names no From side, whatever a draft form held.
    expect(bookedPriceWord({ type: 'receipt', fromWarehouseId: OURS })).toBe('in')
    expect(bookedPriceWord({ type: 'production_in', toWarehouseId: OURS })).toBe('in')
    expect(bookedPriceWord({ type: 'dispatch', fromWarehouseId: OURS }, 'bill')).toBe('in')
    expect(bookedPriceWord(null, 'bill')).toBe('in')
  })

  it('goods that left a warehouse, or moved between two, left at it: a dispatch, a transfer, a production out', () => {
    expect(bookedPriceWord({ type: 'dispatch', fromWarehouseId: OURS })).toBe('out')
    expect(bookedPriceWord({ type: 'transfer', fromWarehouseId: OURS, toWarehouseId: THEIRS })).toBe('out')
    expect(bookedPriceWord({ type: 'production_out', fromWarehouseId: OURS })).toBe('out')
  })

  it('a type that does not say it is read by its sides: an adjustment or a return out of a warehouse is out, into one is in', () => {
    expect(bookedPriceWord({ type: 'adjustment', fromWarehouseId: OURS })).toBe('out')
    expect(bookedPriceWord({ type: 'adjustment', toWarehouseId: OURS })).toBe('in')
    expect(bookedPriceWord({ type: 'return', fromWarehouseId: OURS })).toBe('out')
    expect(bookedPriceWord({ type: 'return', toWarehouseId: OURS })).toBe('in')
    // A side a completed movement keeps apart (an external warehouse) is a side all the same.
    expect(bookedPriceWord({ type: 'return', externalFromWarehouseId: THEIRS })).toBe('out')
    expect(bookedPriceWord({ type: 'mystery' })).toBe('in')
    expect(bookedPriceWord(undefined)).toBe('in')
  })
})
