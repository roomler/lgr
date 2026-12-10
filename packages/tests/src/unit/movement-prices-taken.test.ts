import { describe, it, expect } from 'bun:test'
import { capOfMovementPrice, redactMovement, redactMovementLine, type CapabilityId } from 'config/access'
import { visibleChanges } from 'services/biz/audit-visible'
import { MOVEMENT_PRICE_LEVELS, movementPricesOf, type MovementLinePrice } from 'config/movement-prices'
import { priceTakeChanges, pricesAtBooking, pricesAtEdit, samePrices, withPrices } from 'services/biz/movement-prices.service'

/**
 * Owner, 2026-12-10: a movement keeps its articles' prices from the moment it happened (`movement-prices.service`).
 * These are the pure parts: what a booking and an edit write, what counts as a change, what the audit says, and what
 * a role reads of the kept prices. The writes themselves are `integration/movement-prices.flow.test.ts`.
 */

const p = (level: string, price: number): MovementLinePrice => ({ level, price })
const article = { sellingPrice: 10, priceTiers: [{ name: 'Цена на едро', finalPrice: 8 }, { name: 'Доставна цена', finalPrice: 6 }, { name: 'Цена 3', finalPrice: 0 }] }
const now = new Map([['a', movementPricesOf(article)], ['b', [p('selling', 4)]]])

describe('what a line keeps', () => {
  it('each level the article has a price at, in the print\'s order: a zero is not kept', () => {
    expect(movementPricesOf(article)).toEqual([p('selling', 10), p('Доставна цена', 6), p('Цена на едро', 8)])
    expect(MOVEMENT_PRICE_LEVELS.slice(0, 3)).toEqual(['selling', 'Доставна цена', 'Цена на едро'])
  })

  it('an article the catalogue no longer holds keeps what its line held, else none', () => {
    const lines = [{ productId: 'a' }, { productId: 'gone', prices: [p('selling', 3)] }, { productId: 'gone too' }]
    expect(withPrices(lines, now, l => l.prices).map(l => l.prices)).toEqual([movementPricesOf(article), [p('selling', 3)], []])
  })

  it('the same figures at every level are the same prices, whatever the order; none and empty are the same', () => {
    expect(samePrices([p('selling', 10), p('Цена 1', 5)], [p('Цена 1', 5), p('selling', 10)])).toBe(true)
    expect(samePrices(undefined, [])).toBe(true)
    expect(samePrices(null, undefined)).toBe(true)
    expect(samePrices([p('selling', 10)], [p('selling', 10.01)])).toBe(false)
    expect(samePrices([p('selling', 10)], [p('Цена 1', 10)])).toBe(false)
    expect(samePrices([p('selling', 10)], [p('selling', 10), p('Цена 1', 5)])).toBe(false)
  })
})

describe('a booking', () => {
  const at = new Date('2026-12-10T08:00:00Z')

  it('keeps each line\'s article\'s prices, with when and on what', () => {
    const done = pricesAtBooking({}, [{ productId: 'a', quantity: 2 }, { productId: 'b', quantity: 1 }], now, at)
    expect(done).toEqual({
      lines: [{ productId: 'a', quantity: 2, prices: movementPricesOf(article) }, { productId: 'b', quantity: 1, prices: [p('selling', 4)] }],
      pricesAt: at, pricesFrom: 'booking',
    })
  })

  it('a movement a site replays keeps the snapshot the site took, and one without takes it here', () => {
    const theirs = [{ productId: 'a', prices: [p('selling', 99)] }]
    const kept = pricesAtBooking({ pricesAt: new Date('2026-11-01'), importedFrom: { at: new Date() } } as any, theirs, now, at)
    expect(kept).toEqual({ lines: theirs })
    const taken = pricesAtBooking({ importedFrom: { at: new Date() } } as any, [{ productId: 'a' }], now, at)
    expect(taken.pricesFrom).toBe('booking')
    expect(taken.lines[0].prices).toEqual(movementPricesOf(article))
  })

  it('a draft that carries prices from elsewhere takes today\'s: only a replay keeps its own', () => {
    const done = pricesAtBooking({ pricesAt: new Date('2026-11-01') }, [{ productId: 'a', prices: [p('selling', 99)] }], now, at)
    expect(done.lines[0].prices).toEqual(movementPricesOf(article))
    expect(done.pricesAt).toBe(at)
  })
})

describe('an edit', () => {
  const kept = { pricesAt: new Date('2026-12-01'), lines: [{ productId: 'a', prices: movementPricesOf(article) }, { productId: 'b', prices: [p('selling', 4)] }] }

  it('nothing repriced: the lines hold the same figures, and the movement keeps its pricesAt', () => {
    const done = pricesAtEdit(kept, [{ productId: 'b' }, { productId: 'a' }], now)
    expect([done.repriced, done.changed]).toEqual([0, false])
    expect(done.lines.map(l => l.prices)).toEqual([[p('selling', 4)], movementPricesOf(article)])
  })

  it('an article repriced since, and an article it did not carry, are each a line repriced', () => {
    const later = new Map([...now, ['b', [p('selling', 5)]], ['c', [p('selling', 1)]]])
    const done = pricesAtEdit(kept, [{ productId: 'a' }, { productId: 'b' }, { productId: 'c' }], later)
    expect([done.repriced, done.changed]).toEqual([2, true])
  })

  it('a movement that kept none takes them, even with nothing repriced', () => {
    const none = pricesAtEdit({ lines: [{ productId: 'x' }] }, [{ productId: 'x' }], new Map())
    expect([none.repriced, none.changed]).toEqual([0, true])
    expect(none.lines[0].prices).toEqual([])
  })
})

describe('the audit of a re-take', () => {
  it('names when and on what, before and after, and how many lines: never the figures', () => {
    const before = { pricesAt: new Date('2026-12-01'), pricesFrom: 'booking' }
    const after = { pricesAt: new Date('2026-12-10'), pricesFrom: 'document' }
    const changes = priceTakeChanges(before, after, 3)
    expect(changes).toEqual([
      { field: 'pricesAt', oldValue: before.pricesAt, newValue: after.pricesAt },
      { field: 'pricesFrom', oldValue: 'booking', newValue: 'document' },
      { field: 'repricedLines', oldValue: null, newValue: 3 },
    ])
    expect(priceTakeChanges({}, after, 0)[0]).toEqual({ field: 'pricesAt', oldValue: null, newValue: after.pricesAt })
  })
})

describe('what a role reads of the kept prices (FR-27.11.C)', () => {
  const caps = (...c: string[]) => ({ caps: new Set(['products.view', 'movements.view', ...c] as CapabilityId[]) })
  const line = { productId: 'a', quantity: 2, unitCost: 5, totalCost: 10, prices: [p('selling', 10), p('Доставна цена', 6), p('Цена на едро', 8), p('Цена 3', 7)] }

  it('each level by its own grant; „Доставна цена" is a cost figure', () => {
    expect(capOfMovementPrice('selling')).toBe('products.price:selling')
    expect(capOfMovementPrice('Доставна цена')).toBe('products.costs')
    expect(capOfMovementPrice('Цена на едро')).toBe('products.price:wholesale')
    expect(capOfMovementPrice('Цена 3')).toBe('products.price:3')
  })

  it('a role sees only its levels, and nothing of the costs without them', () => {
    const shown: any = redactMovementLine(caps('products.price:wholesale'), line)
    expect(shown.prices).toEqual([p('Цена на едро', 8)])
    expect(shown.unitCost).toBeUndefined()
    const costs: any = redactMovementLine(caps('products.costs', 'products.price:selling'), line)
    expect(costs.prices).toEqual([p('selling', 10), p('Доставна цена', 6)])
    expect(costs.unitCost).toBe(5)
    // The stored line is not touched.
    expect(line.prices).toHaveLength(4)
  })

  it('a role that sees every price gets the line as it is', () => {
    expect(redactMovementLine({ all: true } as any, line)).toBe(line)
  })

  it('a whole movement: every line so, and its total by the costs; one without lines keeps none', () => {
    const movement = { movementNumber: 'SM-2026-00001', totalAmount: 10, lines: [line, { ...line, productId: 'b' }] }
    const shown: any = redactMovement(caps('products.price:3'), movement)
    expect(shown.lines.map((l: any) => l.prices)).toEqual([[p('Цена 3', 7)], [p('Цена 3', 7)]])
    expect(shown.totalAmount).toBeUndefined()
    expect(movement.lines[0]!.prices).toHaveLength(4)
    expect('lines' in (redactMovement(caps(), { movementNumber: 'x' }) as object)).toBe(false)
    expect(redactMovement({ all: true } as any, movement)).toBe(movement)
  })

  it('the audit trail: a create entry of a booked movement holds its lines, and a reader reads only its levels there too', () => {
    const created = [{ field: 'lines', oldValue: null, newValue: [line] }, { field: 'pricesFrom', oldValue: null, newValue: 'booking' }]
    // Sees the costs, not the selling price, not „Цена 3".
    const clerk = visibleChanges(caps('products.costs', 'products.price:wholesale'), 'stock_movement', created)
    expect((clerk[0]!.newValue as any)[0].prices).toEqual([p('Доставна цена', 6), p('Цена на едро', 8)])
    expect((clerk[0]!.newValue as any)[0].unitCost).toBe(5)
    expect(clerk[1]).toEqual(created[1]!)
    // No costs: no lines of a movement at all (FR-27.11.C.5), as before.
    expect(visibleChanges(caps('products.price:selling'), 'stock_movement', created).map(c => c.field)).toEqual(['pricesFrom'])
    // The system's own reader, and a role that sees every price: as stored.
    expect((visibleChanges(undefined, 'stock_movement', created)[0]!.newValue as any)[0].prices).toHaveLength(4)
  })
})
