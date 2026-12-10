import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
import { setSession } from 'ui-shared/session/session'
import { ALL, NOTHING, type CapabilityId, type Grant } from 'config/access'
import { PRICE_TIER_NAMES } from 'config/constants'
import { bookedPriceWord } from 'config/stock-receipt-price'
import {
  canAddPriceRow, chosenPriceLevels, movePriceRow, priceLevelItems, priceRowChoices, rememberPriceLevels, removePriceRow, startingPriceLevels,
} from 'ui-shared/composables/movement-print-prices'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

/**
 * Owner, 2026-11-15: a bill's „Складова разписка" opens a dialog with the price to print, „Цена на едро" until the
 * person chooses another, and the choice remembered per user. Owner, 2026-12-10: several prices, added and sorted, one
 * column each; and the same day, ONE „Print Stock Movement" on movements and bills, whose dialog this is, with zero
 * prices or more: no row prints the movement without prices. This holds what the dialog lists, what it opens on, and
 * what its rows offer and print.
 */

// A tab: the session lives in the window's sessionStorage; a remembered setting in localStorage, under the user and org.
class MemoryStorage {
  private map = new Map<string, string>()
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null }
  setItem(k: string, v: string) { this.map.set(k, v) }
  removeItem(k: string) { this.map.delete(k) }
  clear() { this.map.clear() }
  keys() { return [...this.map.keys()] }
}
const g = globalThis as any
const real = { window: g.window, document: g.document, localStorage: g.localStorage }
const remembered = new MemoryStorage()
if (typeof g.window === 'undefined') {
  g.window = { sessionStorage: new MemoryStorage(), localStorage: new MemoryStorage(), addEventListener() {}, location: { pathname: '/' } }
  g.document ??= { addEventListener() {}, visibilityState: 'visible' }
}
g.localStorage = remembered

// Every unit file shares one process: leave no session, storage or window behind.
afterAll(() => {
  setSession('', null)
  g.window = real.window
  g.document = real.document
  g.localStorage = real.localStorage
})

const token = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`
const signIn = (userId: string, orgId: string) =>
  setSession(token({ id: userId, orgId, role: 'member', permissions: [], exp: 4102444800 }), { id: orgId, slug: orgId, name: orgId } as any)

const grant = (...caps: string[]): Grant => ({ caps: new Set(caps as CapabilityId[]) })
const words = (cat: any) => (key: string) => String(key.split('.').reduce((o, k) => o?.[k], cat))

beforeEach(() => {
  remembered.clear()
  signIn('u1', 'o1')
})

describe('what the dialog lists', () => {
  it('the selling price, every slot, and the booked price last: each under the name a person reads', () => {
    const items = priceLevelItems(ALL, words(bg), 'bg')
    expect(items.map((i) => i.value)).toEqual(['selling', ...PRICE_TIER_NAMES, 'booked'])
    expect(items.map((i) => i.title)).toEqual([
      'Продажна цена', 'Цена с ТО', 'Цена на едро',
      ...Array.from({ length: 11 }, (_, n) => `Цена ${n}`),
      'Цена на заприходяване (по документа)',
    ])
  })

  it('the slot stored as „Доставна цена" is sent by that name and never shown by it', () => {
    for (const [locale, cat, label] of [['bg', bg, 'Цена с ТО'], ['en', en, 'Trade-discount price'], ['de', de, 'Preis mit Handelsrabatt'], ['mk', mk, 'Цена со ТП']] as const) {
      const items = priceLevelItems(ALL, words(cat), locale)
      expect({ locale, item: items.find((i) => i.value === 'Доставна цена') }).toEqual({ locale, item: { value: 'Доставна цена', title: label } })
      expect({ locale, shown: items.some((i) => i.title === 'Доставна цена') }).toEqual({ locale, shown: false })
    }
  })

  it('no title is a key: every word it needs is in the four catalogues, for goods that came in and that went out', () => {
    for (const [locale, cat] of Object.entries({ en, bg, de, mk })) {
      for (const word of ['in', 'out'] as const) {
        for (const item of priceLevelItems(ALL, words(cat), locale, 'movement', word)) {
          expect({ locale, word, value: item.value, named: !!item.title && item.title !== 'undefined' && !item.title.includes('.stockReceipt.') })
            .toEqual({ locale, word, value: item.value, named: true })
        }
      }
    }
  })

  it('the line\'s own price by the word the sheet prints: booked in on a bill and a receipt, discharged on what left', () => {
    const booked = (source: 'bill' | 'movement', movement: Record<string, unknown> | null) =>
      priceLevelItems(ALL, words(bg), 'bg', source, bookedPriceWord(movement, source)).find((i) => i.value === 'booked')?.title
    expect(booked('bill', null)).toBe('Цена на заприходяване (по документа)')
    expect(booked('movement', { type: 'receipt' })).toBe('Цена на заприходяване (по документа)')
    for (const type of ['dispatch', 'transfer', 'production_out']) expect(booked('movement', { type })).toBe('Цена на изписване (по документа)')
    // By the sides where the type does not say: an adjustment or a return out of a warehouse, or into one.
    expect(booked('movement', { type: 'adjustment', fromWarehouseId: 'w1' })).toBe('Цена на изписване (по документа)')
    expect(booked('movement', { type: 'return', externalFromWarehouseId: 'x1' })).toBe('Цена на изписване (по документа)')
    expect(booked('movement', { type: 'adjustment', toWarehouseId: 'w1' })).toBe('Цена на заприходяване (по документа)')
    expect(priceLevelItems(ALL, words(en), 'en', 'movement', 'out').find((i) => i.value === 'booked')?.title).toBe('Discharge price (as on the document)')
  })

  it('only the levels the role sees; the booked price needs nothing more than the print does', () => {
    const counter = grant('products.price:selling', 'products.price:1')
    expect(priceLevelItems(counter, words(bg), 'bg').map((i) => i.value)).toEqual(['selling', 'Цена 1', 'booked'])
    expect(priceLevelItems(NOTHING, words(bg), 'bg').map((i) => i.value)).toEqual(['booked'])
  })
})

/** Where the one level chosen before lists was kept (2026-11-15), and where the levels last printed are (2026-12-10). */
const ONE_LEVEL = 'lgr:stock-receipt-price:u1:o1'
const LEVELS = 'lgr:stock-receipt-prices:u1:o1'

describe('what the dialog opens on', () => {
  it('„Цена на едро" until the person has chosen', () => {
    expect(startingPriceLevels(ALL)).toEqual(['Цена на едро'])
  })

  it('the first level the role sees when it does not see „Цена на едро"; none when it sees none of the print\'s', () => {
    expect(startingPriceLevels(grant('products.price:selling', 'products.price:1'))).toEqual(['selling'])
    expect(startingPriceLevels(NOTHING)).toEqual(['booked'])
    // A movement's booked price is a cost: a role with no level and no costs opens on none, and prints without prices.
    expect(startingPriceLevels(NOTHING, 'movement')).toEqual([])
    expect(priceLevelItems(NOTHING, words(bg), 'bg', 'movement')).toEqual([])
    expect(chosenPriceLevels(startingPriceLevels(NOTHING, 'movement'))).toEqual([])
  })

  it('none, after a print without prices: the next print starts without them too, on a movement or a bill', () => {
    rememberPriceLevels([])
    expect(remembered.getItem(LEVELS)).toBe('[]')
    expect(startingPriceLevels(ALL)).toEqual([])
    expect(startingPriceLevels(ALL, 'movement')).toEqual([])
    // Even for someone who chose a level before lists: the empty list is a choice too.
    remembered.setItem(ONE_LEVEL, JSON.stringify('Цена 2'))
    expect(startingPriceLevels(ALL)).toEqual([])
    // And a print with prices again starts the next one with them.
    rememberPriceLevels(['selling'])
    expect(startingPriceLevels(ALL)).toEqual(['selling'])
  })

  it('the levels last printed, in their order, kept per user and org', () => {
    rememberPriceLevels(['Цена 2', 'selling', 'booked'])
    expect(startingPriceLevels(ALL)).toEqual(['Цена 2', 'selling', 'booked'])
    expect(remembered.keys()).toEqual([LEVELS])

    // Another person on the same PC, and the same person in another org, start from the default.
    signIn('u2', 'o1')
    expect(startingPriceLevels(ALL)).toEqual(['Цена на едро'])
    signIn('u1', 'o2')
    expect(startingPriceLevels(ALL)).toEqual(['Цена на едро'])
    rememberPriceLevels(['booked'])
    expect(startingPriceLevels(ALL)).toEqual(['booked'])

    signIn('u1', 'o1')
    expect(startingPriceLevels(ALL)).toEqual(['Цена 2', 'selling', 'booked'])
  })

  it('someone who never printed a list starts on the level they chose before lists, which is read and never written', () => {
    remembered.setItem(ONE_LEVEL, JSON.stringify('Цена 2'))
    expect(startingPriceLevels(ALL)).toEqual(['Цена 2'])
    rememberPriceLevels(['selling', 'Цена 1'])
    expect(startingPriceLevels(ALL)).toEqual(['selling', 'Цена 1'])
    // As it was: a rollback to the one-level dialog finds it.
    expect(remembered.getItem(ONE_LEVEL)).toBe('"Цена 2"')
  })

  it('a level the role no longer sees is left out, and kept: the role may get it back', () => {
    rememberPriceLevels(['Цена 2', 'selling', 'Цена на едро'])
    const narrowed = grant('products.price:selling', 'products.price:wholesale', 'products.price:1')
    expect(startingPriceLevels(narrowed)).toEqual(['selling', 'Цена на едро'])
    expect(startingPriceLevels(ALL)).toEqual(['Цена 2', 'selling', 'Цена на едро'])

    // All of them gone: the default, or the first level the role sees; never the level chosen before lists.
    remembered.setItem(ONE_LEVEL, JSON.stringify('Цена 1'))
    rememberPriceLevels(['Цена 2'])
    expect(startingPriceLevels(narrowed)).toEqual(['Цена на едро'])
    expect(startingPriceLevels(grant('products.price:selling', 'products.price:1'))).toEqual(['selling'])
  })

  it('what is stored is read for the levels it names, once each; with none it names, as if nothing were stored', () => {
    remembered.setItem(LEVELS, JSON.stringify(['Цена2', 'Цена 99', 7, 'Цена 2', 'selling']))
    expect(startingPriceLevels(ALL)).toEqual(['Цена 2', 'selling'])
    // Only a list stored EMPTY means "without prices"; one whose entries are no levels is junk, read as nothing.
    for (const stored of ['"selling"', '{"0":"selling"}', 'not json', '[7]', '[""]', '["Цена 99"]', 'null', '42']) {
      remembered.setItem(LEVELS, stored)
      expect({ stored, opensOn: startingPriceLevels(ALL) }).toEqual({ stored, opensOn: ['Цена на едро'] })
    }
  })

  it('the default when the level stored before lists is no level at all', () => {
    for (const stored of ['"Цена 99"', '{"key":"selling"}', 'not json', '""', 'null', '42']) {
      remembered.setItem(ONE_LEVEL, stored)
      expect({ stored, opensOn: startingPriceLevels(ALL) }).toEqual({ stored, opensOn: ['Цена на едро'] })
    }
  })
})

describe('the rows: one price each, added, sorted and removed', () => {
  // A role that sees the selling price, „Цена на едро" and „Цена 1"; a bill's booked price asks nothing more.
  const items = priceLevelItems(grant('products.price:selling', 'products.price:wholesale', 'products.price:1'), words(en), 'en')
  const values = (list: Array<{ value: string }>) => list.map((i) => i.value)

  it('a row offers the levels no other row has chosen, its own among them, in the list\'s order', () => {
    expect(values(items)).toEqual(['selling', 'Цена на едро', 'Цена 1', 'booked'])
    const rows = ['Цена 1', 'selling']
    expect(values(priceRowChoices(items, rows, 0))).toEqual(['Цена на едро', 'Цена 1', 'booked'])
    expect(values(priceRowChoices(items, rows, 1))).toEqual(['selling', 'Цена на едро', 'booked'])
    // A row just added offers only what is left.
    expect(values(priceRowChoices(items, [...rows, ''], 2))).toEqual(['Цена на едро', 'booked'])
  })

  it('„+ Add a price" while a level is left for one more row; not once every level has its row', () => {
    expect(canAddPriceRow(items, [])).toBe(true)
    expect(canAddPriceRow(items, ['selling'])).toBe(true)
    expect(canAddPriceRow(items, ['selling', 'Цена 1', ''])).toBe(true)
    expect(canAddPriceRow(items, ['selling', 'Цена 1', 'booked', ''])).toBe(false)
    expect(canAddPriceRow(items, ['selling', 'Цена 1', 'booked', 'Цена на едро'])).toBe(false)
    // A role that sees one level has nothing to add once it has its row; one that sees none, nothing at all.
    expect(canAddPriceRow(priceLevelItems(NOTHING, words(en), 'en'), ['booked'])).toBe(false)
    expect(canAddPriceRow(priceLevelItems(NOTHING, words(en), 'en'), [])).toBe(true)
    expect(canAddPriceRow(priceLevelItems(NOTHING, words(en), 'en', 'movement'), [])).toBe(false)
  })

  it('a row moves a place up or down; at either end it stays; the rows given are never changed', () => {
    const rows = ['a', 'b', 'c']
    expect(movePriceRow(rows, 1, -1)).toEqual(['b', 'a', 'c'])
    expect(movePriceRow(rows, 1, 1)).toEqual(['a', 'c', 'b'])
    expect(movePriceRow(rows, 0, -1)).toEqual(rows)
    expect(movePriceRow(rows, 2, 1)).toEqual(rows)
    expect(rows).toEqual(['a', 'b', 'c'])
  })

  it('a row is removed, the last one too: no row is the sheet without prices', () => {
    expect(removePriceRow(['a', 'b', 'c'], 1)).toEqual(['a', 'c'])
    expect(removePriceRow(['a'], 0)).toEqual([])
    expect(removePriceRow([], 0)).toEqual([])
    const rows = ['a']
    removePriceRow(rows, 0)
    expect(rows).toEqual(['a'])
  })

  it('„Печат" prints every row\'s level in order, no level with no row, and nothing while a row has none', () => {
    expect(chosenPriceLevels(['Цена 1', 'selling'])).toEqual(['Цена 1', 'selling'])
    expect(chosenPriceLevels([])).toEqual([])
    expect(chosenPriceLevels(['Цена 1', ''])).toBeNull()
    expect(chosenPriceLevels([''])).toBeNull()
  })

  it('its own words are in the four catalogues: its title, „+ Add a price", each row\'s column, and the line with no price', () => {
    for (const [locale, cat] of Object.entries({ en, bg, de, mk })) {
      const sr = (cat as any).invoicing.stockReceipt
      expect({
        locale, title: typeof (cat as any).warehouse.printMovement, addPrice: typeof sr.addPrice, noPrices: typeof sr.noPrices,
        column: String(sr.column).includes('{n}'),
      }).toEqual({ locale, title: 'string', addPrice: 'string', noPrices: 'string', column: true })
    }
  })
})
