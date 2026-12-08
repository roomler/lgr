import { describe, it, expect } from 'bun:test'
import { Vue } from '../helpers/vue-harness'
import { isProductCodeKey, productCodesOf, useLineProductCodes } from 'ui-shared/composables/line-product-codes'

/**
 * The article's codes in a line grid (2026-12-07): a line stores neither code, so a cell shows the article's CURRENT one,
 * known from a pick or read by id — in batches, and only while a code column is shown.
 */

/** Lets the watcher's read and its promise settle. */
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await Vue.nextTick()
    await new Promise((r) => setTimeout(r, 0))
  }
}

/** The grid's state, a fake `GET /warehouse/product?ids=` that records each request, and the composable over them. */
function grid(opts: { ids: (string | undefined)[]; enabled?: boolean; catalog?: Record<string, any>; fail?: boolean }) {
  const ids = Vue.ref(opts.ids)
  const enabled = Vue.ref(!!opts.enabled)
  const requests: string[][] = []
  const catalog = opts.catalog ?? {}
  const codes = useLineProductCodes({
    productIds: () => ids.value,
    enabled: () => enabled.value,
    read: async (batch) => {
      requests.push(batch)
      if (opts.fail) throw new Error('offline')
      return batch.filter((id) => catalog[id]).map((id) => ({ _id: id, ...catalog[id] }))
    },
  })
  return { ids, enabled, requests, codes }
}

describe('productCodesOf', () => {
  it('keeps a code with text in it, trimmed, and nothing else', () => {
    expect(productCodesOf({ code: ' 3800123456789 ', tariffCode: '73181595' })).toEqual({ code: '3800123456789', tariffCode: '73181595' })
    expect(productCodesOf({ code: '', tariffCode: '   ' })).toEqual({})
    expect(productCodesOf({ code: 42, name: 'x' })).toEqual({})
    expect(productCodesOf(null)).toEqual({})
  })

  it('names exactly the two code columns', () => {
    expect(isProductCodeKey('code')).toBe(true)
    expect(isProductCodeKey('tariffCode')).toBe(true)
    for (const key of ['sku', 'barcode', 'description', 'qty', 'gr:code']) expect(isProductCodeKey(key), key).toBe(false)
  })
})

describe('useLineProductCodes', () => {
  const CATALOG = {
    a: { code: '3800123456789', tariffCode: '73181595' },
    b: { code: 'X-17' },
    c: {},
  }

  it('reads nothing while no code column is shown', async () => {
    const g = grid({ ids: ['a', 'b'], catalog: CATALOG })
    await settle()
    expect(g.requests).toEqual([])
    expect(g.codes.codeOf('a', 'code')).toBe('')
  })

  it('reads every article of the grid in ONE request once a column is shown, each id once', async () => {
    const g = grid({ ids: ['a', 'b', undefined, 'a', 'c'], catalog: CATALOG })
    g.enabled.value = true
    await settle()
    expect(g.requests).toEqual([['a', 'b', 'c']])
    expect(g.codes.codeOf('a', 'code')).toBe('3800123456789')
    expect(g.codes.codeOf('a', 'tariffCode')).toBe('73181595')
    expect(g.codes.codeOf('b', 'tariffCode')).toBe('')
    expect(g.codes.codeOf('c', 'code')).toBe('')
    // A line without an article is blank.
    expect(g.codes.codeOf(undefined, 'code')).toBe('')
    expect(g.codes.codeOf('', 'code')).toBe('')
  })

  it('a grid of more than one batch asks a batch at a time, never one request per line', async () => {
    const many = Array.from({ length: 450 }, (_, i) => `p${i}`)
    const g = grid({ ids: many, enabled: true })
    await settle()
    expect(g.requests.map((r) => r.length)).toEqual([200, 200, 50])
  })

  it('a line added later reads only its own article; one known already is not read again', async () => {
    const g = grid({ ids: ['a'], enabled: true, catalog: CATALOG })
    await settle()
    g.ids.value = ['a', 'b', 'c']
    await settle()
    g.ids.value = ['c', 'a', 'b']
    await settle()
    expect(g.requests).toEqual([['a'], ['b', 'c']])
  })

  it('an article a pick hands over is shown without a read', async () => {
    const g = grid({ ids: [], enabled: true, catalog: CATALOG })
    g.codes.remember({ _id: 'z', code: 'Z1', tariffCode: '84713000' })
    g.ids.value = ['z']
    await settle()
    expect(g.requests).toEqual([])
    expect(g.codes.codeOf('z', 'code')).toBe('Z1')
    expect(g.codes.codeOf('z', 'tariffCode')).toBe('84713000')
  })

  it('a read that fails leaves the cells blank and is asked again with the next change, not before', async () => {
    const g = grid({ ids: ['a'], enabled: true, fail: true })
    await settle()
    expect(g.codes.codeOf('a', 'code')).toBe('')
    expect(g.requests).toEqual([['a']])
    g.ids.value = ['a', 'b']
    await settle()
    expect(g.requests).toEqual([['a'], ['a', 'b']])
  })
})
