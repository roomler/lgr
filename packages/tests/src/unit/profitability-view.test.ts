import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PROFIT_COLUMNS,
  cleanGroupBy,
  moveDimension,
  offeredDimensions,
  profitExportBody,
  profitGrandTotal,
  profitGrid,
  profitHeading,
  profitNodePath,
  profitTreeLabels,
  profitTreeOf,
  type ProfitRunResult,
} from '../../../web/src/modules/reports/views/profitability-view'
import { manifest } from '../../../web/src/modules/reports/manifest'
import { filterAddressDefs } from '../../../web/src/modules/reports/report-filter-address'
import type { Ref } from 'vue'

/** A plain holder stands in for the page's `values` ref: `vue` resolves from the web package, not from here. */
const ref = <T>(value: T) => ({ value }) as Ref<T>

/**
 * FR-34.10 to .16: the profitability page against a stubbed run answer (the handler's contract, FR-34.7): the grid's
 * rows for a sort, a search, a page and the open nodes; the heading; the links; the totals; the export's body.
 */

const WEB = join(import.meta.dir, '../../../web/src/modules/reports')
const LOCALES = join(import.meta.dir, '../../../ui-shared/src/locales')

const en = JSON.parse(readFileSync(join(LOCALES, 'en.json'), 'utf8'))
const t = (key: string): string => {
  const v = key.split('.').reduce<any>((o, k) => (o && typeof o === 'object' ? o[k] : undefined), en)
  return typeof v === 'string' ? v : key
}

const P1 = 'a00000000000000000000001'
const P2 = 'a00000000000000000000002'
const C1 = 'c00000000000000000000001'
const C2 = 'c00000000000000000000002'

const RUN: ProfitRunResult = {
  rows: [
    { productId: P1, clientId: C1, quantity: 10, revenue: 100, cost: 60 },
    { productId: P1, clientId: null, quantity: 2, revenue: 20, cost: 12 },
    { productId: P2, clientId: C1, quantity: 5, revenue: 15, cost: 5 },
    { productId: P2, clientId: C2, quantity: 1, revenue: 10, cost: 30 },
  ],
  totals: { quantity: 18, revenue: 145, cost: 107, profit: 38 },
  meta: {
    groupBy: ['client', 'product'],
    dict: {
      products: { [P1]: { name: 'Bolt', sku: 'B-1', unit: 'pcs', tags: ['steel'] }, [P2]: { name: 'Nut', sku: 'N-1', unit: 'pcs', tags: [] } },
      contacts: { [C1]: { name: 'Acme', tags: ['vip'] }, [C2]: { name: 'Beta', tags: [] } },
    },
  },
}

const tree = profitTreeOf(RUN, ['product'], profitTreeLabels(t))
const state = { page: 1, size: 25, open: new Set<string>() }

describe('the tree of a run', () => {
  it('is built by the groupBy the run answered for', () => {
    expect(tree.map(n => n.dim)).toEqual(['client', 'client', 'client'])
    expect(tree.map(n => n.label).sort()).toEqual(['Acme', 'Beta', 'No client (cash register)'])
  })

  it('the heading is the dimensions in their order', () => {
    expect(profitHeading(['client', 'product'], t)).toBe('Client / Product')
    expect(profitHeading([], t)).toBe('Product')
  })

  it('the totals are the server\'s (each line once), its margin computed', () => {
    expect(profitGrandTotal(RUN)).toEqual({ quantity: 18, revenue: 145, cost: 107, profit: 38, margin: 26.21 })
    expect(profitGrandTotal({ rows: RUN.rows }).revenue).toBe(145)
    expect(profitGrandTotal(null).margin).toBeNull()
  })
})

describe('the grid', () => {
  it('shows the top level closed, sorted by profit descending', () => {
    const { rows, topCount } = profitGrid(tree, state)
    expect(topCount).toBe(3)
    expect(rows.map(r => r.label)).toEqual(['Acme', 'No client (cash register)', 'Beta'])
    expect(rows.every(r => r.depth === 0 && r.hasChildren && !r.open)).toBe(true)
  })

  it('an open node shows its children under it, sorted the same way', () => {
    const acme = tree.find(n => n.label === 'Acme')!
    const { rows } = profitGrid(tree, { ...state, open: new Set([acme.id]) })
    expect(rows.map(r => `${r.depth}:${r.label}`)).toEqual(['0:Acme', '1:Bolt', '1:Nut', '0:No client (cash register)', '0:Beta'])
    expect(rows[0].open).toBe(true)
  })

  it('a sort by label keeps the open node open', () => {
    const acme = tree.find(n => n.label === 'Acme')!
    const { rows } = profitGrid(tree, { ...state, sortKey: 'label', sortOrder: 'desc', open: new Set([acme.id]) })
    expect(rows.map(r => r.label)).toEqual(['No client (cash register)', 'Beta', 'Acme', 'Nut', 'Bolt'])
  })

  it('the search keeps the match and opens its ancestors; the footer counts the top nodes left', () => {
    const { rows, topCount, searchOpen } = profitGrid(tree, { ...state, search: 'nut' })
    expect(rows.map(r => r.label)).toEqual(['Acme', 'Nut', 'Beta', 'Nut'])
    expect(topCount).toBe(2)
    expect(searchOpen).toHaveLength(2)
  })

  it('pages the top level and keeps a node\'s children with it', () => {
    const all = new Set(tree.map(n => n.id))
    const page2 = profitGrid(tree, { ...state, size: 2, page: 2, open: all })
    expect(page2.rows.map(r => r.label)).toEqual(['Beta', 'Nut'])
    expect(profitGrid(tree, { ...state, size: -1 }).rows).toHaveLength(3)
  })

  it('links an article and a contact; a tag and a none group have no page', () => {
    expect(profitNodePath({ dim: 'product', key: P1 })).toBe(`/inventory/products/${P1}/edit`)
    expect(profitNodePath({ dim: 'client', key: C1 })).toBe(`/invoicing/contacts/${C1}/edit`)
    expect(profitNodePath({ dim: 'supplier', key: C2 })).toBe(`/invoicing/contacts/${C2}/edit`)
    expect(profitNodePath({ dim: 'productTag', key: 'steel' })).toBeUndefined()
    expect(profitNodePath({ dim: 'client', key: null })).toBeUndefined()
    const rows = profitGrid(tree, state).rows
    expect(rows.find(r => r.none === 'client')!.path).toBeUndefined()
  })
})

describe('the group-by picker', () => {
  it('offers the supplier dimensions only with bills.view (FR-34.6)', () => {
    expect(offeredDimensions(true)).toHaveLength(6)
    expect(offeredDimensions(false)).toEqual(['product', 'productTag', 'client', 'clientTag'])
    expect(cleanGroupBy(['supplier', 'client'], offeredDimensions(false))).toEqual(['client'])
    expect(cleanGroupBy(['supplier'], offeredDimensions(false))).toEqual(['product'])
  })

  it('moves a level earlier or later', () => {
    expect(moveDimension(['product', 'client', 'clientTag'], 2, -1)).toEqual(['product', 'clientTag', 'client'])
    expect(moveDimension(['product', 'client'], 0, -1)).toEqual(['product', 'client'])
  })
})

describe('the export body', () => {
  it('sends the label column first, the columns shown, the sort and the words of the file', () => {
    const body = profitExportBody({
      format: 'xlsx',
      params: { period: { preset: 'this_month' } },
      columns: ['profit', 'label', 'revenue'],
      sortKey: 'revenue',
      sortOrder: 'asc',
      groupBy: ['client', 'product'],
      t,
      exportHeading: k => k,
      locale: 'en',
      title: 'Profitability',
    })
    expect(body.columns).toEqual(['label', 'profit', 'revenue'])
    expect(body.sortBy).toEqual([{ key: 'revenue', order: 'asc' }])
    expect((body.labels as Record<string, string>).label).toBe('Client / Product')
    expect((body.labels as Record<string, string>).level).toBe('Level')
    expect(body.treeLabels).toEqual({ noTag: '(no tag)', noClient: 'No client (cash register)', noSupplier: '(no supplier)' })
  })
})

describe('the address of the two filters (FR-34.20, .21, .43)', () => {
  it('is a key per field of the filter, a list comma-joined, and an empty filter is gone', () => {
    const values = ref<Record<string, any>>({})
    const product = filterAddressDefs(values, 'productFilter', 'productFilter')
    const contact = filterAddressDefs(values, 'contactFilter', 'contactFilter')
    const at = (defs: typeof product, key: string) => defs.find(d => d.key === key)!
    expect(at(product, 'productFilter.ids').codec).toBe('csv')
    expect(at(product, 'productFilter.tags').codec).toBe('string')
    expect(at(contact, 'contactFilter.tags').codec).toBe('csv')
    expect(contact.map(d => d.key)).toContain('contactFilter.noClient')

    at(product, 'productFilter.tags').ref.value = 'din'
    at(contact, 'contactFilter.noClient').ref.value = 'exclude'
    expect(values.value).toEqual({ productFilter: { tags: 'din' }, contactFilter: { noClient: 'exclude' } })
    at(product, 'productFilter.tags').ref.value = ''
    expect(values.value.productFilter).toBeUndefined()
  })

  it('reads an old link\'s single id into the filter and never writes it back', () => {
    const values = ref<Record<string, any>>({ contactFilter: { ids: ['a'] } })
    const contact = filterAddressDefs(values, 'contactFilter', 'contactFilter')
    const old = contact.find(d => d.key === 'contactId')!
    old.ref.value = 'b'
    expect(values.value.contactFilter).toEqual({ ids: ['a', 'b'] })
    expect(old.ref.value).toBeUndefined()
  })
})

describe('the page is wired', () => {
  it('has its route before the runner\'s catch-all', () => {
    const paths = manifest.routes.map(r => r.path)
    expect(paths).toContain('profitability')
    expect(paths.indexOf('profitability')).toBeLessThan(paths.indexOf(':id'))
  })

  it('draws the simplified filters (#1341): articles, their tags and price tags, counterparties, their tags, no client', () => {
    const sfc = readFileSync(join(WEB, 'components/ProfitabilityReport.vue'), 'utf8')
    const runner = readFileSync(join(WEB, 'components/ReportRunner.vue'), 'utf8')
    expect(sfc).toContain('<MultiProductField')
    expect(sfc).toContain('<MultiContactField')
    expect(sfc).toMatch(/<TagPickerField[\s\S]*?type="product"/)
    expect(sfc).toMatch(/<TagPickerField[\s\S]*?type="price"/)
    expect(sfc).toMatch(/<TagPickerField[\s\S]*?type="contact"/)
    expect(sfc).toContain('data-testid="report-no-client"')
    // Only the keys it offers are in the address, under the runner's names; the runner keeps every key.
    expect(sfc).toContain('filterAddressDefs(values, p.key, p.type, OFFERED_KEYS[p.type])')
    expect(runner).toContain('filterAddressDefs(values, p.key, p.type)')
    expect(sfc).not.toContain('TODO(#1324)')
  })

  it('every word of the filters is in every language (#1341)', () => {
    const files = ['components/ProfitabilityReport.vue'].map(f => readFileSync(join(WEB, f), 'utf8'))
    for (const f of ['TagPickerField.vue', 'MultiProductField.vue', 'MultiContactField.vue']) {
      files.push(readFileSync(join(WEB, '../../../../ui-shared/src/components', f), 'utf8'))
    }
    const keys = ['reports.params.costBasis', 'reports.costBases.stock', 'reports.costBases.purchase']
    for (const sfc of files) for (const m of sfc.matchAll(/\$?t\('(reports\.filters\.[a-zA-Z.]+)'/g)) keys.push(m[1])
    for (const lang of ['bg', 'de', 'en', 'mk']) {
      const json = JSON.parse(readFileSync(join(LOCALES, `${lang}.json`), 'utf8'))
      for (const key of keys) {
        const v = key.split('.').reduce<any>((o, k) => (o && typeof o === 'object' ? o[k] : undefined), json)
        expect(typeof v === 'string' ? `${lang}:${key}` : `${lang}:${key} missing`).toBe(`${lang}:${key}`)
      }
    }
  })

  it('every language has every word the page uses', () => {
    const keys = [
      ...PROFIT_COLUMNS.filter(c => c.labelKey).map(c => c.labelKey!),
      ...['product', 'productTag', 'client', 'clientTag', 'supplier', 'supplierTag'].map(d => `reports.profitTree.dim.${d}`),
      ...['tag', 'client', 'supplier'].map(n => `reports.profitTree.none.${n}`),
    ]
    const sfc = readFileSync(join(WEB, 'components/ProfitabilityReport.vue'), 'utf8')
    for (const m of sfc.matchAll(/\$?t\('(reports\.profitTree\.[a-zA-Z.]+)'\)/g)) keys.push(m[1])
    for (const lang of ['bg', 'de', 'en', 'mk']) {
      const json = JSON.parse(readFileSync(join(LOCALES, `${lang}.json`), 'utf8'))
      for (const key of keys) {
        const v = key.split('.').reduce<any>((o, k) => (o && typeof o === 'object' ? o[k] : undefined), json)
        expect(typeof v === 'string' ? `${lang}:${key}` : `${lang}:${key} missing`).toBe(`${lang}:${key}`)
      }
    }
  })
})
