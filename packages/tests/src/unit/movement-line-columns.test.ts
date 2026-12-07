import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
import { Vue, memoryStorage } from '../helpers/vue-harness'
import {
  MOVEMENT_LINE_COLUMNS, movementColumnStyle, movementFooter, useMovementLineColumns,
} from 'ui-shared/composables/useMovementLineColumns'
import { PRODUCT_UPDATE_COLUMNS } from 'ui-shared/composables/useInvoiceLineColumns'

/**
 * The stock movement's line grid (2026-12-07): ONE column choice in every mode, the supplier bill's way. The article is
 * the anchor; its codes are off by default; the cost and the total are columns only for a role that sees costs; the
 * product columns are listed only while a receipt updates its products, and start from what its old „Configure columns"
 * dialog saved.
 */

const storage = memoryStorage()
afterAll(() => storage.restore())
beforeEach(() => localStorage.clear())

const ORG = 'org-1'
const KEY = `lgr:line-grid-cols:user-1:${ORG}:movement`
const OLD_PRODUCT = (user = 'user-1') => `lgr:gr-columns:${user}:${ORG}`
const LINE_DEFAULTS = ['product', 'stock', 'qty', 'unitCost', 'total']
const PRODUCT_DEFAULTS = ['gr:purchasePrice', 'gr:sellingPrice', 'gr:tier_1', 'gr:tier_2', 'gr:tier_3']

function movement(opts: { productUpdate?: boolean; seesCosts?: boolean } = {}) {
  const productUpdate = Vue.ref(!!opts.productUpdate)
  const seesCosts = Vue.ref(opts.seesCosts ?? true)
  const cols = useMovementLineColumns({
    userId: () => 'user-1', orgId: () => ORG, productUpdate: () => productUpdate.value, seesCosts: () => seesCosts.value,
  })
  return { productUpdate, seesCosts, cols }
}

describe('the movement grid\'s columns', () => {
  it('start as the form always drew them: the article, its stock, the quantity, the cost, the total; the codes listed, off', () => {
    const { cols } = movement()
    expect(cols.selected.value).toEqual(LINE_DEFAULTS)
    expect(cols.availableColumns.value.map((c) => c.key)).toEqual(['product', 'code', 'tariffCode', 'stock', 'qty', 'unitCost', 'total'])
    expect(cols.entries.value[0]).toMatchObject({ key: 'product', locked: true, visible: true })
    expect(localStorage.length).toBe(0)
  })

  it('a role that sees no costs is offered neither the cost nor the total, and keeps its choice for both', () => {
    const { seesCosts, cols } = movement({ seesCosts: false })
    expect(cols.availableColumns.value.map((c) => c.key)).toEqual(['product', 'code', 'tariffCode', 'stock', 'qty'])
    expect(cols.selected.value).toEqual(['product', 'stock', 'qty'])
    cols.selectAll()
    seesCosts.value = true
    expect(cols.selected.value).toEqual(['product', 'code', 'tariffCode', 'stock', 'qty', 'unitCost', 'total'])
  })

  it('a receipt updating its products lists the product columns after the line\'s, the old dialog\'s defaults on', () => {
    const { productUpdate, cols } = movement({ productUpdate: true })
    expect(cols.availableColumns.value.map((c) => c.key))
      .toEqual([...MOVEMENT_LINE_COLUMNS.map((c) => c.key), ...PRODUCT_UPDATE_COLUMNS.map((c) => c.key)])
    expect(cols.selected.value).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])
    expect(cols.activeColumns.value.find((c) => c.key === 'gr:tier_1')?.gr?.tierName).toBe('Цена 1')
    productUpdate.value = false
    expect(cols.selected.value).toEqual(LINE_DEFAULTS)
  })

  it('the codes, shown and moved, are drawn there and kept under the user and the org, for every movement type', () => {
    const { cols } = movement()
    cols.toggle('code')
    cols.toggle('tariffCode')
    cols.move('qty', -1)
    cols.move('qty', -1)
    expect(cols.selected.value).toEqual(['product', 'code', 'qty', 'tariffCode', 'stock', 'unitCost', 'total'])
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ v: 2, shown: ['code', 'tariffCode'] })
    expect(movement().cols.selected.value).toEqual(['product', 'code', 'qty', 'tariffCode', 'stock', 'unitCost', 'total'])
  })
})

describe('the first load keeps the product columns the receipt\'s old dialog saved', () => {
  it('its list of shown columns, a tier saved by its old heading included, stored at once under the grid\'s key', () => {
    localStorage.setItem(OLD_PRODUCT(), JSON.stringify(['type', 'purchasePrice', 'price3']))
    const { cols } = movement({ productUpdate: true })
    expect(cols.selected.value).toEqual([...LINE_DEFAULTS, 'gr:type', 'gr:purchasePrice', 'gr:tier_3'])
    expect(JSON.parse(localStorage.getItem(KEY)!).v).toBe(2)
    // The old key stays as it was: a rollback finds it.
    expect(JSON.parse(localStorage.getItem(OLD_PRODUCT())!)).toEqual(['type', 'purchasePrice', 'price3'])
    // …and the choice is read once: a reset sticks.
    cols.resetDefaults()
    expect(movement({ productUpdate: true }).cols.selected.value).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])
  })

  it('what was saved under `anon`, before the user was known; the user\'s own wins', () => {
    localStorage.setItem(OLD_PRODUCT('anon'), JSON.stringify(['unit']))
    expect(movement({ productUpdate: true }).cols.selected.value).toEqual([...LINE_DEFAULTS, 'gr:unit'])
    localStorage.clear()
    localStorage.setItem(OLD_PRODUCT('anon'), JSON.stringify(['unit']))
    localStorage.setItem(OLD_PRODUCT(), JSON.stringify(['taxRate']))
    expect(movement({ productUpdate: true }).cols.selected.value).toEqual([...LINE_DEFAULTS, 'gr:taxRate'])
  })

  it('an empty list was a choice too: no product column', () => {
    localStorage.setItem(OLD_PRODUCT(), JSON.stringify([]))
    expect(movement({ productUpdate: true }).cols.selected.value).toEqual(LINE_DEFAULTS)
  })

  it('nothing saved, nothing stored', () => {
    expect(movement({ productUpdate: true }).cols.selected.value).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])
    expect(localStorage.getItem(KEY)).toBeNull()
  })
})

describe('movementFooter', () => {
  const cells = (keys: string[]) => keys.map((key) => MOVEMENT_LINE_COLUMNS.find((c) => c.key === key) ?? { key, defaultOn: true })

  it('the label spans the article and the columns before Total, the sum stands under Total', () => {
    // article | stock | qty | unit cost | TOTAL | remove
    expect(movementFooter(cells(['stock', 'qty', 'unitCost', 'total']), true)).toEqual({ all: 6, label: 4, after: 1 })
    // article | code | stock | qty | unit cost | TOTAL | gr | gr  (read only: no remove column)
    expect(movementFooter(cells(['code', 'stock', 'qty', 'unitCost', 'total', 'gr:a', 'gr:b']), false)).toEqual({ all: 8, label: 5, after: 2 })
  })

  it('Total hidden: the sum stands under the last column', () => {
    expect(movementFooter(cells(['qty', 'unitCost']), true)).toEqual({ all: 4, label: 2, after: 1 })
    expect(movementFooter(cells(['qty']), false)).toEqual({ all: 2, label: 1, after: 0 })
  })

  it('every cell of a row is spanned once', () => {
    for (const keys of [['total'], ['qty', 'total', 'stock'], ['code', 'tariffCode', 'qty']]) {
      for (const remove of [true, false]) {
        const f = movementFooter(cells(keys), remove)
        expect(f.label + 1 + f.after).toBe(f.all)
      }
    }
  })
})

describe('movementColumnStyle', () => {
  it('the widths the form had; a product column 88 px; a code its catalog width', () => {
    const col = (key: string) => [...MOVEMENT_LINE_COLUMNS, ...PRODUCT_UPDATE_COLUMNS].find((c) => c.key === key)!
    expect(movementColumnStyle(col('stock'), false)).toBe('width:76px')
    expect(movementColumnStyle(col('unitCost'), true)).toBe('width:136px;min-width:128px')
    expect(movementColumnStyle(col('unitCost'), false)).toBe('width:104px;min-width:96px')
    expect(movementColumnStyle(col('gr:purchasePrice'), false)).toBe('width: 88px; min-width: 88px')
    expect(movementColumnStyle(col('code'), false)).toBe('width:124px;min-width:124px')
  })
})
