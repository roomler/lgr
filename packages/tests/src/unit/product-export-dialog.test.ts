import { describe, it, expect } from 'bun:test'
import { PRODUCT_EXPORT_COLUMNS, PRODUCT_EXPORT_LIMITS } from 'config/product-export'
import type { CapabilityId } from 'config/access'
import { productColumnHeaders } from 'ui-shared/composables/product-list/useProductColumns'
import {
  EXPORT_FORMATS,
  allScopeCountQuery,
  choiceOf,
  chosenColumns,
  clearColumns,
  columnOffered,
  defaultScope,
  exportChoiceKey,
  exportFailure,
  exportHeadings,
  exportMeta,
  exportRequest,
  fileHeadings,
  filterMeta,
  formatAllowed,
  formatFor,
  formatRefusal,
  initialColumns,
  moveColumn,
  offeredColumns,
  readLastChoice,
  reorderColumns,
  scopeAvailable,
  selectAllColumns,
  toggleColumn,
  writeLastChoice,
  type ExportRequestInput,
  type ExportViewer,
} from 'ui-shared/components/product-list/product-export-dialog'

/**
 * The Products page's Export (owner, 2026-12-10), as its dialog decides it: what can be exported and in which format
 * (the limits: no e2e seed reaches 5,000 articles, so this is where they are proven), which columns are offered to a
 * role and which the dialog opens with, their headings, the filters in words, and the request the choices make.
 */

// A translator that names the key and its parameters, so every word is traceable.
const t = (key: string, params?: Record<string, unknown>) => (params ? `‹${key}${JSON.stringify(params)}›` : `‹${key}›`)
const fmt = (n: number) => n.toLocaleString('en-US')

const EVERYONE: ExportViewer = { seesCosts: true, seesSuppliers: true, sees: () => true }
const TIER_KEYS = PRODUCT_EXPORT_COLUMNS.filter((c) => c.tier).map((c) => c.key)

describe('what to export', () => {
  it('offers the ticked articles only while some are ticked, and starts from them', () => {
    expect(scopeAvailable('selected', { selected: 0, filter: 12, all: 40 })).toBe(false)
    expect(scopeAvailable('selected', { selected: 2, filter: 12, all: 40 })).toBe(true)
    expect(scopeAvailable('filter', { selected: 0, filter: 0, all: 40 })).toBe(true)
    expect(scopeAvailable('all', { selected: 0, filter: 0, all: null })).toBe(true)
    expect(defaultScope({ selected: 2, filter: 12, all: 40 })).toBe('selected')
    expect(defaultScope({ selected: 0, filter: 12, all: 40 })).toBe('filter')
  })

  it('counts every active article with the list\'s default filter alone and a page of one', () => {
    expect(allScopeCountQuery()).toEqual({ isActive: 'true', page: '0', size: '1' })
  })
})

describe('the format limits', () => {
  it('are the contract\'s: a PDF holds 5,000 articles, an Excel file 50,000', () => {
    expect(PRODUCT_EXPORT_LIMITS).toEqual({ xlsx: 50_000, pdf: 5_000 })
    expect(EXPORT_FORMATS[0]).toBe('xlsx')
  })

  it('refuse a format the count passes, and only past the limit', () => {
    expect(formatAllowed('pdf', 5_000)).toBe(true)
    expect(formatAllowed('pdf', 5_001)).toBe(false)
    expect(formatAllowed('xlsx', 23_478)).toBe(true)
    expect(formatAllowed('xlsx', 50_000)).toBe(true)
    expect(formatAllowed('xlsx', 50_001)).toBe(false)
  })

  it('refuse nothing while the count is not known: the server answers too_many itself', () => {
    expect(formatAllowed('pdf', null)).toBe(true)
    expect(formatRefusal('pdf', null, t, fmt)).toBe('')
  })

  it('move a refused format to one that holds the articles, and keep an allowed one', () => {
    // The whole catalogue: PDF cannot take it.
    expect(formatFor('pdf', 23_478)).toBe('xlsx')
    expect(formatFor('pdf', 4_000)).toBe('pdf')
    expect(formatFor('xlsx', 4_000)).toBe('xlsx')
    // None holds it: the choice stays, and Download is what refuses.
    expect(formatFor('xlsx', 60_000)).toBe('xlsx')
  })

  it('say why in words, naming the other format only when it holds them', () => {
    expect(formatRefusal('pdf', 23_478, t, fmt)).toBe('‹productExport.limit{"format":"PDF","limit":"5,000","other":"Excel"}›')
    expect(formatRefusal('xlsx', 23_478, t, fmt)).toBe('')
    expect(formatRefusal('pdf', 60_000, t, fmt)).toBe('‹productExport.limitNarrow{"format":"PDF","limit":"5,000"}›')
    expect(formatRefusal('xlsx', 60_000, t, fmt)).toBe('‹productExport.limitNarrow{"format":"Excel","limit":"50,000"}›')
  })
})

describe('the columns a role is offered', () => {
  it('are every contract column for a role that sees everything, in the contract\'s order', () => {
    expect(offeredColumns(EVERYONE)).toEqual(PRODUCT_EXPORT_COLUMNS.map((c) => c.key))
  })

  it('leave out every cost figure without products.costs: the purchase price, the last cost, the cost slot', () => {
    const offered = offeredColumns({ ...EVERYONE, seesCosts: false })
    expect(offered).not.toContain('purchasePrice')
    expect(offered).not.toContain('lastCost')
    expect(offered).not.toContain('tier_delivery')
    // The other slots are price levels, not costs.
    expect(offered).toContain('tier_wholesale')
    expect(offered).toContain('tier_1')
    expect(offered).toContain('sellingPrice')
  })

  it('leave out the supplier facts without bills.view, the last cost with them', () => {
    const offered = offeredColumns({ ...EVERYONE, seesSuppliers: false })
    for (const k of ['suppliers', 'lastPurchase', 'lastCost']) expect(offered).not.toContain(k)
    expect(offered).toContain('purchasePrice')
  })

  it('leave out a price level the role does not see: the selling price, a slot by its own level', () => {
    const hides = new Set<CapabilityId>(['products.price:selling', 'products.price:0', 'products.price:wholesale'])
    const offered = offeredColumns({ ...EVERYONE, sees: (cap) => !hides.has(cap) })
    expect(offered).not.toContain('sellingPrice')
    expect(offered).not.toContain('tier_0')
    expect(offered).not.toContain('tier_wholesale')
    expect(offered).toContain('tier_1')
    // „Доставна цена" asks the cost figures, never a level.
    expect(offered).toContain('tier_delivery')
  })

  it('ask nothing of a column that needs nothing', () => {
    const plain = PRODUCT_EXPORT_COLUMNS.filter((c) => !c.needs?.length)
    const nobody: ExportViewer = { seesCosts: false, seesSuppliers: false, sees: () => false }
    for (const c of plain) expect(columnOffered(c, nobody)).toBe(true)
    expect(offeredColumns(nobody)).toEqual(plain.map((c) => c.key))
  })
})

describe('the columns the dialog opens with', () => {
  const offered = offeredColumns(EVERYONE)

  it('are the person\'s last export, in its order, without what is no longer offered', () => {
    expect(initialColumns({ offered, last: ['name', 'barcode', 'sku', 'gone'], grid: ['sku', 'name'] })).toEqual(['name', 'barcode', 'sku'])
  })

  it('are the grid\'s visible columns in the grid\'s order when there is no last export (the keys are the same)', () => {
    const grid = ['name', 'sku', 'stock', 'unit', 'sellingPrice', 'actions']
    expect(initialColumns({ offered, last: null, grid })).toEqual(['name', 'sku', 'stock', 'unit', 'sellingPrice'])
  })

  it('drop a grid column the role is not offered, and a last choice that names nothing offered counts as none', () => {
    const noCosts = offeredColumns({ ...EVERYONE, seesCosts: false })
    expect(initialColumns({ offered: noCosts, last: ['purchasePrice'], grid: ['sku', 'purchasePrice', 'name'] })).toEqual(['sku', 'name'])
  })

  it('fall back to the grid\'s columns the export offers when neither names one', () => {
    const got = initialColumns({ offered, last: [], grid: [] })
    expect(got).toEqual(PRODUCT_EXPORT_COLUMNS.filter((c) => c.grid).map((c) => c.key))
    expect(got).not.toContain('barcode')
  })
})

describe('the column list', () => {
  const offered = ['sku', 'code', 'barcode', 'name', 'stock', 'unit']

  it('lists every offered column: the chosen in their order and ticked, the rest after the column before them', () => {
    const choice = choiceOf(offered, ['name', 'sku', 'unit'])
    // „code" and „barcode" follow „sku" wherever it went; „stock" follows „name".
    expect(choice.order).toEqual(['name', 'stock', 'sku', 'code', 'barcode', 'unit'])
    expect(chosenColumns(choice)).toEqual(['name', 'sku', 'unit'])
  })

  it('ticks and unticks, and a ticked column is exported where it stands in the list', () => {
    let choice = choiceOf(offered, ['name', 'sku'])
    choice = toggleColumn(choice, 'barcode')
    expect(chosenColumns(choice)).toEqual(['name', 'sku', 'barcode'])
    choice = toggleColumn(choice, 'name')
    expect(chosenColumns(choice)).toEqual(['sku', 'barcode'])
    expect(toggleColumn(choice, 'nope')).toBe(choice)
  })

  it('moves a column one place, and not past either end', () => {
    const choice = choiceOf(offered, offered)
    expect(moveColumn(choice, 'name', -1).order).toEqual(['sku', 'code', 'name', 'barcode', 'stock', 'unit'])
    expect(moveColumn(choice, 'sku', -1)).toBe(choice)
    expect(moveColumn(choice, 'unit', 1)).toBe(choice)
  })

  it('takes a drag\'s order, keeping a column the drag did not name', () => {
    const choice = choiceOf(offered, ['sku', 'name'])
    expect(reorderColumns(choice, ['name', 'sku', 'unit', 'x']).order).toEqual(['name', 'sku', 'unit', 'code', 'barcode', 'stock'])
    expect(chosenColumns(reorderColumns(choice, ['name', 'sku']))).toEqual(['name', 'sku'])
  })

  it('selects all and clears, keeping the order', () => {
    const choice = choiceOf(offered, ['name'])
    expect(chosenColumns(selectAllColumns(choice))).toEqual(choice.order)
    expect(chosenColumns(clearColumns(choice))).toEqual([])
    expect(clearColumns(choice).order).toEqual(choice.order)
  })
})

describe('the person\'s last choice', () => {
  it('is kept per person and org', () => {
    expect(exportChoiceKey('u1', 'o1')).toBe('lgr:product-export:u1:o1')
  })

  it('reads back what was written, and nothing from what is not a choice', () => {
    expect(readLastChoice(writeLastChoice(['name', 'sku']))).toEqual(['name', 'sku'])
    expect(readLastChoice(null)).toBeNull()
    expect(readLastChoice('not json')).toBeNull()
    expect(readLastChoice('{"columns":[]}')).toBeNull()
    expect(readLastChoice('{"columns":["sku",3,null]}')).toEqual(['sku'])
  })
})

describe('the headings', () => {
  it('head every contract column', () => {
    const headings = exportHeadings(t, 'en')
    for (const c of PRODUCT_EXPORT_COLUMNS) expect(headings[c.key], c.key).toBeTruthy()
  })

  it('are the grid\'s own for a grid column', () => {
    const headings = exportHeadings(t, 'en')
    const grid = productColumnHeaders((k) => t(k), { seesSuppliers: true, activeFilter: 'all', withActions: false, locale: 'en' })
    for (const h of grid) expect(headings[h.key]).toBe(h.title)
    expect(headings.minStockLevel).toBe('‹warehouse.supplierFacts.minimum›')
  })

  it('name a slot by its label in the reader\'s language, never by its stored name where they differ', () => {
    expect(exportHeadings(t, 'bg').tier_delivery).toBe('Цена с ТО')
    expect(exportHeadings(t, 'bg').tier_1).toBe('Цена 1')
    for (const k of TIER_KEYS) expect(exportHeadings(t, 'en')[k]).not.toMatch(/^‹/)
  })

  it('give the article\'s other fields keys of their own', () => {
    const headings = exportHeadings(t, 'en')
    for (const k of ['barcode', 'description', 'tags', 'stockByWarehouse', 'maxStockLevel', 'taxRate']) {
      expect(headings[k]).toBe(`‹productExport.column.${k}›`)
    }
  })

  it('in the FILE head the unit column with the short word every export prints; the dialog keeps the grid\'s (owner, 2026-12-10)', () => {
    const screen = exportHeadings(t, 'en')
    const before = { ...screen }
    const file = fileHeadings(t, screen)
    expect(file.unit).toBe('‹export.heading.unit›')
    expect(screen).toEqual(before)
    expect(screen.unit).toBe('‹warehouse.unit›')
    for (const k of Object.keys(screen).filter((k) => k !== 'unit')) expect(file[k], k).toBe(screen[k])
    // …and the request carries the file's word.
    const body = exportRequest({
      scope: 'all', format: 'xlsx', columns: ['name', 'unit'], selection: {}, listFilter: {}, headings: file, yes: 'Yes', no: 'No',
    })
    expect(body.labels).toEqual({ yes: 'Yes', no: 'No', name: screen.name, unit: '‹export.heading.unit›' })
  })
})

describe('the filters in words', () => {
  const words = {
    t,
    warehouseName: (id: string) => ({ w1: 'Main' } as Record<string, string>)[id],
    supplierName: (id: string) => ({ s1: 'Supplier A' } as Record<string, string>)[id],
    typeName: (type: string) => `type:${type}`,
  }

  it('are none for the default filter: active articles is what an export of the list means', () => {
    expect(filterMeta({ isActive: 'true' }, words)).toEqual([])
    expect(filterMeta(undefined, words)).toEqual([])
  })

  it('name each filter that narrows, in the filter bar\'s order and words, ids as names', () => {
    const meta = filterMeta({
      isActive: 'false', search: 'bolt', warehouseId: 'w1', category: 'Fasteners', type: 'goods', tags: 'a,b', priceTags: 'Цена 4,loyal',
      supplierId: 's1,s9', stockMin: '1', stockMax: '5', belowMin: 'true', basis: 'projected',
    }, words)
    expect(meta).toEqual([
      { label: '‹common.search›', value: 'bolt' },
      { label: '‹warehouse.warehouse›', value: 'Main' },
      { label: '‹warehouse.category›', value: 'Fasteners' },
      { label: '‹common.type›', value: 'type:goods' },
      // #1224: two tag filters, each line saying whose tags.
      { label: '‹warehouse.productTags›', value: 'a, b' },
      { label: '‹warehouse.priceTags›', value: 'Цена 4, loyal' },
      { label: '‹common.status›', value: '‹warehouse.activeFilter.inactive›' },
      // An id the page has no name for stays an id.
      { label: '‹warehouse.supplierFacts.filterSupplier›', value: 'Supplier A, s9' },
      { label: '‹warehouse.supplierFacts.stockFrom›', value: '1' },
      { label: '‹warehouse.supplierFacts.stockTo›', value: '5' },
      { label: '‹warehouse.supplierFacts.belowMinimum›', value: '‹common.yes›' },
      { label: '‹warehouse.supplierFacts.countOpenOrders›', value: '‹common.yes›' },
    ])
  })

  it('say "all" for a list of every status, and "no supplier" when asked', () => {
    expect(filterMeta({ noSupplier: 'true' }, words)).toEqual([
      { label: '‹common.status›', value: '‹common.all›' },
      { label: '‹warehouse.supplierFacts.noSupplier›', value: '‹common.yes›' },
    ])
  })
})

describe('the file\'s header block for a scope', () => {
  const words = {
    t,
    warehouseName: (id: string) => ({ w1: 'Main', w2: 'Annex' } as Record<string, string>)[id],
    stockHeading: 'Stock',
  }
  const page = (view: { warehouseId?: string | null }, selection: { productIds?: string[]; filter?: Record<string, string> } = {}) => ({
    selection,
    listFilter: { isActive: 'true', search: 'bolt', ...(view.warehouseId ? { warehouseId: view.warehouseId } : {}) },
    view,
  })

  it('names the list\'s filter for `filter`, its warehouse once', () => {
    expect(exportMeta('filter', page({ warehouseId: 'w1' }), words)).toEqual([
      { label: '‹common.search›', value: 'bolt' },
      { label: '‹warehouse.warehouse›', value: 'Main' },
    ])
  })

  it('names, for ticked ids alone and for every article, only the warehouse the stock figures are of, under Stock', () => {
    // Ticked ids alone have no filter line; "Warehouse" there would read as a restriction the rows do not have.
    expect(exportMeta('selected', page({ warehouseId: 'w1' }, { productIds: ['p1'] }), words)).toEqual([
      { label: 'Stock', value: 'Main' },
    ])
    expect(exportMeta('all', page({ warehouseId: 'w1' }), words)).toEqual([{ label: 'Stock', value: 'Main' }])
    expect(exportMeta('all', page({ warehouseId: null }), words)).toEqual([])
  })

  it('names the filter "all that match" was chosen under, and the list\'s own warehouse when it is another one', () => {
    const taken = page({ warehouseId: 'w2' }, { productIds: ['p1'], filter: { isActive: 'true', warehouseId: 'w1' } })
    expect(exportMeta('selected', taken, words)).toEqual([
      { label: '‹warehouse.warehouse›', value: 'Main' },
      { label: 'Stock', value: 'Annex' },
    ])
  })
})

describe('the request', () => {
  const base: ExportRequestInput = {
    scope: 'filter',
    format: 'xlsx',
    columns: ['sku', 'name', 'isActive'],
    selection: {},
    listFilter: { isActive: 'true', search: 'bolt', warehouseId: 'w1' },
    view: { sortBy: 'sku', sortOrder: 'desc', warehouseId: 'w1' },
    headings: { sku: 'SKU', name: 'Name', isActive: 'Active', barcode: 'Barcode' },
    yes: 'Yes',
    no: 'No',
  }
  const VIEW = { sortBy: 'sku', sortOrder: 'desc', warehouseId: 'w1' }

  it('exports the list\'s filter, every page, in the list\'s order', () => {
    const body = exportRequest(base)
    expect(body).toEqual({
      format: 'xlsx',
      scope: 'filter',
      filter: { isActive: 'true', search: 'bolt', warehouseId: 'w1' },
      ...VIEW,
      columns: ['sku', 'name', 'isActive'],
      labels: { sku: 'SKU', name: 'Name', isActive: 'Active', yes: 'Yes', no: 'No' },
    })
  })

  it('sends the ticked ids alone, with no filter: neither the sort nor the warehouse may make it "all that match"', () => {
    const body = exportRequest({ ...base, scope: 'selected', selection: { productIds: ['p2', 'p1'] } })
    expect(body.productIds).toEqual(['p2', 'p1'])
    expect(body.filter).toBeUndefined()
  })

  it('sends "all that match the filter" as that filter, never as ids', () => {
    const body = exportRequest({ ...base, scope: 'selected', selection: { filter: { isActive: 'true', belowMin: 'true' } } })
    expect(body.productIds).toBeUndefined()
    expect(body.filter).toEqual({ isActive: 'true', belowMin: 'true' })
  })

  it('sends both when ids the filter hides are ticked beside it (the server exports the union)', () => {
    const body = exportRequest({ ...base, scope: 'selected', selection: { productIds: ['p9'], filter: { isActive: 'true' } } })
    expect(body.productIds).toEqual(['p9'])
    expect(body.filter).toEqual({ isActive: 'true' })
  })

  it('sends neither ids nor a filter for every active article', () => {
    const body = exportRequest({ ...base, scope: 'all', selection: { productIds: ['p1'] } })
    expect(body.productIds).toBeUndefined()
    expect(body.filter).toBeUndefined()
  })

  it('carries the list\'s order and warehouse at the top level for every scope, where they select nothing', () => {
    const selections = {
      'ticked ids alone': { productIds: ['p1'] },
      'all that match': { filter: { isActive: 'true' } },
      'ids and all that match': { productIds: ['p1'], filter: { isActive: 'true' } },
    }
    const bodies = [
      exportRequest({ ...base, scope: 'filter' }),
      exportRequest({ ...base, scope: 'all' }),
      ...Object.values(selections).map((selection) => exportRequest({ ...base, scope: 'selected', selection })),
    ]
    for (const body of bodies) {
      expect({ sortBy: body.sortBy, sortOrder: body.sortOrder, warehouseId: body.warehouseId }).toEqual(VIEW)
      // Never inside a filter, where a sort or a warehouse alone would read as "all that match".
      if (body.filter) expect(Object.keys(body.filter)).not.toContain('sortBy')
    }
  })

  it('sends no view it was not given, and no order without the column it is of', () => {
    for (const scope of ['filter', 'all', 'selected'] as const) {
      const body = exportRequest({ ...base, scope, selection: { productIds: ['p1'] }, view: undefined })
      expect([body.sortBy, body.sortOrder, body.warehouseId]).toEqual([undefined, undefined, undefined])
    }
    const orderOnly = exportRequest({ ...base, view: { sortOrder: 'desc', warehouseId: null } })
    expect([orderOnly.sortBy, orderOnly.sortOrder, orderOnly.warehouseId]).toEqual([undefined, undefined, undefined])
  })

  it('carries a heading for each chosen column only, the yes/no words, the filters, the title and the language', () => {
    const body = exportRequest({ ...base, format: 'pdf', meta: [{ label: 'Search', value: 'bolt' }], title: 'Products', locale: 'bg' })
    expect(Object.keys(body.labels).sort()).toEqual(['isActive', 'name', 'no', 'sku', 'yes'])
    expect(body.meta).toEqual([{ label: 'Search', value: 'bolt' }])
    expect(body.title).toBe('Products')
    expect(body.locale).toBe('bg')
    expect(body.format).toBe('pdf')
  })

  it('sends the list\'s filter as it is', () => {
    expect(exportRequest(base).filter).toEqual(base.listFilter)
  })
})

describe('a failed export', () => {
  it('says the limit in words for too_many', () => {
    const e = { response: { status: 422, data: { code: 'too_many', count: 23478, limit: 5000, format: 'pdf' } } }
    expect(exportFailure(e, t, fmt)).toBe('‹productExport.tooMany{"count":"23,478","format":"PDF","limit":"5,000"}›')
  })

  it('says the server\'s words otherwise, and that it failed when there are none', () => {
    expect(exportFailure({ response: { status: 403, data: { message: 'Not allowed' } } }, t, fmt)).toBe('Not allowed')
    expect(exportFailure(new Error('network'), t, fmt)).toBe('‹export.failed›')
  })
})
