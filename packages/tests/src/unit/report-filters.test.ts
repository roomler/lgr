import { describe, it, expect } from 'bun:test'
// Import-pure: the types module and `config/report-filters` boot no Mongoose (see report-registry.test.ts).
import { validateParams, ReportParamError, type ReportEntry } from 'services/biz/report-registry.types'
import {
  cleanContactFilter,
  cleanProductFilter,
  noClientOf,
  objectIdList,
  withLegacyContactKeys,
  withLegacyProductKeys,
  MAX_FILTER_IDS,
} from 'config/report-filters'
import {
  DEFAULT_PRODUCT_FILTERS,
  productFilterStateFromParams,
  productListParams,
} from 'ui-shared/composables/product-list/product-list-params'

/**
 * FR-34.20 to .22, .43 (#1324): `productFilter` and `contactFilter`, the two filter parameters of a report. A value is
 * an object of known keys only (unknown keys dropped), ids that are no ObjectId are dropped, an empty filter is no
 * filter, and an old link's single `productId` / `categoryId` / `contactId` still opens the report on its filter.
 */

const A = '0123456789abcdef01234567'
const B = '89abcdef0123456789abcdef'
const C = 'aaaaaaaaaaaaaaaaaaaaaaaa'

function entry(params: ReportEntry['params']): ReportEntry {
  return {
    id: 'test', category: 'inventory', labelKey: 'l', descriptionKey: 'd', icon: 'mdi-x',
    outputs: ['table'], params, view: 'runner', route: '/test', permission: 'inventory.read', cap: 'movements.view',
  }
}

const withProducts = entry([{ key: 'productFilter', type: 'productFilter', labelKey: 'p' }])
const withContacts = entry([{ key: 'contactFilter', type: 'contactFilter', labelKey: 'c' }])

describe('productFilter: the Products list’s query plus chosen articles', () => {
  it('keeps the list’s keys in the list’s form, and the ids', () => {
    expect(cleanProductFilter({
      search: ' bolt ', category: 'Крепеж', type: 'goods', tags: ['din', 'iso'], priceTags: 'Цена 4',
      warehouseId: A, isActive: 'true', supplierId: [A, B], noSupplier: false, stockMin: '0', stockMax: '10',
      belowMin: 'true', basis: 'projected', ids: [A, B],
    })).toEqual({
      search: 'bolt', category: 'Крепеж', type: 'goods', tags: 'din,iso', priceTags: 'Цена 4',
      warehouseId: A, isActive: 'true', supplierId: `${A},${B}`, stockMin: '0', stockMax: '10',
      belowMin: 'true', basis: 'projected', ids: [A, B],
    })
  })

  it('drops an unknown key, an id that is no ObjectId, a bound that is no number', () => {
    expect(cleanProductFilter({ orgId: A, $where: '1', ids: [A, 'x', '{"$gt":""}'], supplierId: 'nope', warehouseId: 'w1', stockMin: 'abc', categoryId: 'c1' }))
      .toEqual({ ids: [A] })
  })

  it('an empty or malformed value is no filter', () => {
    expect(cleanProductFilter(undefined)).toBeUndefined()
    expect(cleanProductFilter({})).toBeUndefined()
    expect(cleanProductFilter('search=bolt')).toBeUndefined()
    expect(cleanProductFilter([A])).toBeUndefined()
    expect(cleanProductFilter({ search: '  ', tags: [], ids: ['x'] })).toBeUndefined()
  })

  it('takes ids as a CSV too, each once, and cuts a long list', () => {
    expect(cleanProductFilter({ ids: `${A},${B},${A}` })).toEqual({ ids: [A, B] })
    const many = Array.from({ length: MAX_FILTER_IDS + 5 }, (_, i) => i.toString(16).padStart(24, '0'))
    expect(objectIdList(many)).toHaveLength(MAX_FILTER_IDS)
  })
})

describe('contactFilter: the Contacts list’s query plus chosen contacts and "no client"', () => {
  it('keeps search, type, tags, ids and noClient', () => {
    expect(cleanContactFilter({ search: 'Регал', type: 'customer', tags: 'vip,eu', ids: [A], noClient: 'only' }))
      .toEqual({ search: 'Регал', type: 'customer', tags: ['vip', 'eu'], ids: [A], noClient: 'only' })
  })

  it('drops an unknown key, an unknown type or mode, an id that is no ObjectId', () => {
    expect(cleanContactFilter({ orgId: A, type: 'admin', noClient: 'maybe', ids: ['1'] })).toBeUndefined()
  })

  it('"no client": as the value says; else excluded once contacts are named, included with no filter', () => {
    expect(noClientOf(undefined)).toBe('include')
    expect(noClientOf({ noClient: 'only' })).toBe('only')
    expect(noClientOf({ ids: [A] })).toBe('exclude')
    expect(noClientOf({ tags: ['vip'], noClient: 'include' })).toBe('include')
  })
})

describe('an old link’s single parameters (FR-34.43)', () => {
  it('productId and categoryId fold into the product filter; the value’s own ids join them', () => {
    expect(withLegacyProductKeys(undefined, { productId: A })).toEqual({ ids: [A] })
    expect(withLegacyProductKeys(undefined, { categoryId: B })).toEqual({ categoryId: B })
    expect(withLegacyProductKeys({ ids: [B] }, { productId: A })).toEqual({ ids: [A, B] })
    expect(withLegacyProductKeys({ search: 'x' }, { productId: 'not-an-id' })).toEqual({ search: 'x' })
  })

  it('contactId folds into the contact filter', () => {
    expect(withLegacyContactKeys(undefined, { contactId: C })).toEqual({ ids: [C] })
  })
})

describe('the field opens on the filter its address carries', () => {
  it('productFilterStateFromParams is productListParams read back; no isActive is every article', () => {
    const state = {
      ...DEFAULT_PRODUCT_FILTERS, search: 'bolt', category: 'Крепеж', type: 'goods', tags: ['din', 'iso'], priceTags: ['Цена 4'],
      warehouse: A, status: 'inactive' as const, supplierIds: [B], noSupplier: false, stockMin: '0', stockMax: '5', belowMin: true, projected: true,
    }
    const query = productListParams(state, { seesSuppliers: true })
    expect(productFilterStateFromParams(query)).toEqual(state)
    expect(productFilterStateFromParams({}).status).toBe('all')
    expect(productListParams(productFilterStateFromParams({}), { seesSuppliers: true })).toEqual({})
  })
})

describe('validateParams with the two filter types (FR-34.22)', () => {
  it('cleans a filter and drops it when empty', () => {
    expect(validateParams(withProducts, { productFilter: { search: 'bolt', evil: 1 } })).toEqual({ productFilter: { search: 'bolt' } })
    expect(validateParams(withProducts, { productFilter: {} })).toEqual({})
    expect(validateParams(withContacts, { contactFilter: { ids: [A, 'x'], noClient: 'exclude' } }))
      .toEqual({ contactFilter: { ids: [A], noClient: 'exclude' } })
  })

  it('opens an old link on its filter, and never passes the old key itself through', () => {
    expect(validateParams(withProducts, { productId: A, categoryId: B })).toEqual({ productFilter: { ids: [A], categoryId: B } })
    expect(validateParams(withContacts, { contactId: C })).toEqual({ contactFilter: { ids: [C] } })
  })

  it('a required filter with nothing in it is refused', () => {
    const required = entry([{ key: 'productFilter', type: 'productFilter', labelKey: 'p', required: true }])
    expect(() => validateParams(required, { productFilter: { ids: ['x'] } })).toThrow(ReportParamError)
  })
})
