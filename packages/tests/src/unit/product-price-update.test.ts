import { describe, it, expect } from 'bun:test'
import {
  canApply, createRunKeys, defaultPriceScope, doneText, emptyForm, isStillRunning, mayHaveRun, offeredPriceRows, percentError,
  percentOf, previewText, priceLabel, pricesToSend, scopeBody, signedPercent, updateBody, updateFailure, type PriceUpdateForm,
} from '../../../web/src/modules/inventory/composables/product-price-update'
import type { UpdatePricesBody } from '../../../web/src/modules/inventory/api/pricing'
import { newIdempotencyKey } from 'ui-shared/composables/idempotency'
import { readIdempotencyKey } from 'services/biz/hot-path-key'
import { PRICE_UPDATE_ROWS } from 'config/price-update'
import { PRICE_LEVEL_CAPS, type CapabilityId } from 'config/access'

/**
 * #1224 — the Products page's Update Prices dialog, as it decides (`inventory/composables/product-price-update.ts`):
 * the prices it offers and their names, what a typed percentage means, when Apply can be pressed, which articles it
 * sends, the run's key (#1231) and what it says. The route's own rules are `integration/bulk-pricing.flow.test.ts`'s.
 */

const t = (key: string, params?: Record<string, unknown>) => (params ? `‹${key}›${JSON.stringify(params)}` : `‹${key}›`)
const fmt = (n: number) => String(n)
const everything = new Set<string>([...PRICE_LEVEL_CAPS, 'products.costs'])
const sees = (caps: Set<string>) => (cap: CapabilityId) => caps.has(cap)
const form = (over: Partial<PriceUpdateForm> = {}): PriceUpdateForm => ({ ...emptyForm(PRICE_UPDATE_ROWS, (r) => r.key), ...over })
const ticked = (f: PriceUpdateForm, percents: Record<string, string>): PriceUpdateForm => ({
  ...f,
  lines: f.lines.map((l) => (l.key in percents ? { ...l, ticked: true, percent: percents[l.key]! } : l)),
})

describe('the prices the dialog offers', () => {
  it('every price the role sees, in the route\'s order: 16 for a role that sees them all', () => {
    expect(offeredPriceRows(sees(everything)).map((r) => r.key)).toEqual(PRICE_UPDATE_ROWS.map((r) => r.key))
    expect(offeredPriceRows(sees(everything))).toHaveLength(16)
  })

  it('no purchase price and no „Доставна цена" without the costs; no slot whose level the role lacks', () => {
    const seller = new Set<string>(['products.price:selling', 'products.price:4', 'products.price:other'])
    expect(offeredPriceRows(sees(seller)).map((r) => r.key)).toEqual(['sellingPrice', 'tier_4', 'other'])
  })

  it('names a slot by its label in the reader\'s language, never by its stored name', () => {
    const delivery = PRICE_UPDATE_ROWS.find((r) => r.key === 'tier_delivery')!
    expect(priceLabel(delivery, t, 'bg')).toBe('Цена с ТО')
    expect(priceLabel(delivery, t, 'en')).toBe('Price with trade discount')
    expect(priceLabel(PRICE_UPDATE_ROWS.find((r) => r.key === 'tier_4')!, t, 'en')).toBe('Цена 4')
    expect(priceLabel(PRICE_UPDATE_ROWS[0]!, t)).toBe('‹warehouse.purchasePrice›')
    expect(priceLabel(PRICE_UPDATE_ROWS.at(-1)!, t)).toBe('‹productPrices.other›')
  })

  it('opens with nothing ticked and no percentage', () => {
    const f = form()
    expect(f.same).toBe(false)
    expect(f.lines.every((l) => !l.ticked && l.percent === '')).toBe(true)
  })
})

describe('a percentage as typed', () => {
  it('is a number with a point or a comma, negative to lower; nothing is none', () => {
    expect(percentOf('10')).toBe(10)
    expect(percentOf('-5,5')).toBe(-5.5)
    expect(percentOf(' ')).toBeNull()
  })

  it('is refused above 1000 and at or below -100, and when it is no number, with words under the field', () => {
    for (const bad of ['-100', '-150', '1000.5', 'abc']) {
      expect(Number.isNaN(percentOf(bad))).toBe(true)
      expect(percentError(bad, t)).toBe('‹productPrices.percentRange›{"above":-100,"max":1000}')
    }
    expect(percentError('-99.9', t)).toBe('')
    expect(percentError('', t)).toBe('')
  })
})

describe('Apply, and the prices it sends', () => {
  it('is off until a ticked price has a percentage that is not 0', () => {
    expect(canApply(form())).toBe(false)
    expect(canApply(ticked(form(), { sellingPrice: '' }))).toBe(false)
    expect(canApply(ticked(form(), { sellingPrice: '0' }))).toBe(false)
    // A percentage on a price that is not ticked sends nothing.
    expect(canApply({ ...form(), lines: form().lines.map((l) => (l.key === 'sellingPrice' ? { ...l, percent: '10' } : l)) })).toBe(false)
    expect(canApply(ticked(form(), { sellingPrice: '10' }))).toBe(true)
  })

  it('is off while a ticked price has a percentage that cannot be taken', () => {
    expect(canApply(ticked(form(), { sellingPrice: '10', tier_1: '-120' }))).toBe(false)
  })

  it('sends each ticked price with its own percentage, and leaves a ticked one at 0 or empty out', () => {
    const f = ticked(form(), { purchasePrice: '5', tier_4: '-2,5', tier_5: '0', other: '' })
    expect(pricesToSend(f)).toEqual([{ key: 'purchasePrice', percent: 5 }, { key: 'tier_4', percent: -2.5 }])
  })

  it('with "the same percentage", sends that one for every ticked price, whatever each line held', () => {
    const f = { ...ticked(form(), { sellingPrice: '1', tier_wholesale: '' }), same: true, samePercent: '7' }
    expect(pricesToSend(f)).toEqual([{ key: 'sellingPrice', percent: 7 }, { key: 'tier_wholesale', percent: 7 }])
    expect(canApply({ ...f, samePercent: '' })).toBe(false)
    expect(canApply({ ...f, samePercent: '2000' })).toBe(false)
  })
})

describe('the articles it sends', () => {
  const list = { isActive: 'true', priceTags: 'Цена 4', search: 'болт' }
  const selection = { productIds: ['a', 'b'], filter: { isActive: 'true', tags: 'x' } }

  it('opens on the ticked articles when some are ticked, else on the list\'s result', () => {
    expect(defaultPriceScope(3)).toBe('ticked')
    expect(defaultPriceScope(0)).toBe('result')
  })

  it('the result: the list\'s query, every page of it, never as ids', () => {
    expect(scopeBody('result', selection, list)).toEqual({ filter: list })
  })

  it('the ticked: exactly the selection as the export and the order dialogs send it, the ids and "all that match" as its filter', () => {
    expect(scopeBody('ticked', selection, list)).toEqual(selection)
    expect(scopeBody('ticked', { productIds: ['a'] }, list)).toEqual({ productIds: ['a'] })
    expect(scopeBody('ticked', { filter: { isActive: 'true' } }, list)).toEqual({ filter: { isActive: 'true' } })
  })

  it('the request: the articles, the prices, and dryRun only when it counts', () => {
    const f = ticked(form(), { sellingPrice: '10' })
    expect(updateBody('result', selection, list, f, true)).toEqual({ filter: list, prices: [{ key: 'sellingPrice', percent: 10 }], dryRun: true })
    expect(updateBody('ticked', selection, list, f, false)).toEqual({ ...selection, prices: [{ key: 'sellingPrice', percent: 10 }] })
  })
})

describe('what it says', () => {
  it('the confirm step: how many articles and prices will change, or that nothing would', () => {
    expect(previewText({ productsUpdated: 3, pricesAdjusted: 7 }, t, fmt)).toBe('‹productPrices.preview›{"products":"3","prices":"7"}')
    expect(previewText({ productsUpdated: 0, pricesAdjusted: 0 }, t, fmt)).toBe('‹productPrices.nothing›')
  })

  it('the summary signs every percentage', () => {
    expect(signedPercent(10, fmt)).toBe('+10 %')
    expect(signedPercent(-2.5, fmt)).toBe('−2.5 %')
  })

  it('the snackbar: what changed, and what was left because someone saved it meanwhile', () => {
    expect(doneText({ productsUpdated: 2, pricesAdjusted: 4, skipped: 0 }, t, fmt)).toBe('‹productPrices.done›{"products":"2","prices":"4"}')
    expect(doneText({ productsUpdated: 2, pricesAdjusted: 4, skipped: 1 }, t, fmt))
      .toBe('‹productPrices.done›{"products":"2","prices":"4"} ‹productPrices.skipped›{"n":"1"}')
  })

  it('a failure: the server\'s own words, else that it failed', () => {
    expect(updateFailure({ response: { data: { message: 'Your role does not see the purchase price: it cannot change it.' } } }, t))
      .toBe('Your role does not see the purchase price: it cannot change it.')
    expect(updateFailure(new Error('Network Error'), t)).toBe('‹common.operationFailed›')
  })
})

describe('#1231: the run\'s Idempotency-Key', () => {
  const counter = () => {
    let n = 0
    return () => `key-${++n}`
  }
  const body = (percent: number, over: Partial<UpdatePricesBody> = {}): UpdatePricesBody =>
    ({ filter: { tags: 'bolts' }, prices: [{ key: 'sellingPrice', percent }], ...over })

  it('one key per confirmed run: the same request again (after an error, a 409, the dialog opened anew) sends the same key', () => {
    const keys = createRunKeys(counter())
    expect(keys.keyFor(body(10))).toBe('key-1')
    expect(keys.keyFor(body(10))).toBe('key-1')
    // The body as `updateBody` builds it again from the same choice.
    expect(keys.keyFor(updateBody('result', {}, { tags: 'bolts' }, ticked(form(), { sellingPrice: '10' }), false))).toBe('key-1')
  })

  it('any other choice is another run: other articles, another tick, another percentage', () => {
    const keys = createRunKeys(counter())
    keys.keyFor(body(10))
    expect(keys.keyFor(body(11))).toBe('key-2')
    expect(keys.keyFor(body(11, { filter: { tags: 'nuts' } }))).toBe('key-3')
    expect(keys.keyFor(body(11, { filter: undefined, productIds: ['64b000000000000000000001'] }))).toBe('key-4')
    expect(keys.keyFor({ filter: { tags: 'nuts' }, prices: [{ key: 'sellingPrice', percent: 11 }, { key: 'purchasePrice', percent: 11 }] })).toBe('key-5')
    // Only the last request's key is held: going back to the first choice is a new run.
    expect(keys.keyFor(body(10))).toBe('key-6')
  })

  it('a run that answered is over: the same choice confirmed again is a new run', () => {
    const keys = createRunKeys(counter())
    keys.keyFor(body(10))
    keys.done()
    expect(keys.keyFor(body(10))).toBe('key-2')
  })

  it('the key made is one the server takes', () => {
    const key = newIdempotencyKey()
    expect(key).toMatch(/^[0-9a-f]{32}$/)
    expect(readIdempotencyKey({ 'idempotency-key': key })).toBe(key)
    expect(newIdempotencyKey()).not.toBe(key)
  })

  it('"still running" is the 409 of a key in progress, and nothing else', () => {
    expect(isStillRunning({ response: { status: 409, data: { code: 'idempotency_in_progress' } } })).toBe(true)
    expect(isStillRunning({ response: { status: 409, data: { code: 'org_home_elsewhere' } } })).toBe(false)
    expect(isStillRunning({ response: { status: 422, data: { code: 'idempotency_key_reused' } } })).toBe(false)
    expect(isStillRunning(new Error('Network Error'))).toBe(false)
  })

  it('a failure that may have changed prices: no answer, a proxy\'s, the server\'s own; a refusal changed nothing', () => {
    expect(mayHaveRun(new Error('Network Error'))).toBe(true)
    for (const status of [408, 500, 502, 503, 504]) expect(mayHaveRun({ response: { status } })).toBe(true)
    for (const status of [400, 403, 409, 422]) expect(mayHaveRun({ response: { status } })).toBe(false)
  })
})
