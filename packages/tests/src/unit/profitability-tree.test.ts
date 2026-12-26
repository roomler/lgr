import { describe, it, expect } from 'bun:test'
import {
  buildProfitTree,
  filterProfitTree,
  flattenProfitTree,
  normalizeProfitGroupBy,
  pageProfitTree,
  profitParentIds,
  profitTotals,
  sortProfitTree,
  type ProfitBaseRow,
  type ProfitDict,
  type ProfitNode,
} from 'config/profitability-tree'

/**
 * FR-34.5, .7, .11 to .14: the profitability tree, built from the run's base groups by the one import-pure builder
 * the view and the file share. The heart: a node counts the DISTINCT base rows under it, never its children's sum.
 */

const LABELS = { noTag: '(no tag)', noClient: 'No client (cash register)', noSupplier: '(no supplier)' }

const DICT: ProfitDict = {
  products: {
    p1: { name: 'Bolt M8', sku: 'B-8', unit: 'pcs', tags: ['steel', 'fasteners'] },
    p2: { name: 'Nut M8', sku: 'N-8', unit: 'pcs', tags: ['fasteners', 'fasteners'] },
    p3: { name: 'Glue', sku: 'G-1', unit: 'l', tags: [] },
  },
  contacts: {
    c1: { name: 'Acme', tags: ['vip', 'wholesale'] },
    c2: { name: 'Beta', tags: [] },
    s1: { name: 'Steelworks', tags: ['metal'] },
  },
}

const ROWS: ProfitBaseRow[] = [
  { productId: 'p1', clientId: 'c1', supplierId: 's1', quantity: 10, revenue: 100, cost: 60 },
  { productId: 'p1', clientId: null, supplierId: 's1', quantity: 2, revenue: 20, cost: 12 },
  { productId: 'p2', clientId: 'c1', supplierId: null, quantity: 5, revenue: 15, cost: 5 },
  { productId: 'p3', clientId: 'c2', supplierId: null, quantity: 1, revenue: 0, cost: 3 },
]

const find = (nodes: ProfitNode[], label: string) => nodes.find(n => n.label === label)!

describe('a node counts the distinct rows under it (FR-34.5)', () => {
  it('a line under two tags counts in each tag, once in their common parent and once in the grand total', () => {
    const tree = buildProfitTree(ROWS, DICT, ['client', 'productTag'], LABELS)
    const acme = find(tree, 'Acme')
    // Acme bought p1 (steel + fasteners) and p2 (fasteners): its tags add to 100 + 115 = 215, Acme itself is 115.
    expect(acme.revenue).toBe(115)
    expect(acme.quantity).toBe(15)
    const steel = find(acme.children, 'steel')
    const fasteners = find(acme.children, 'fasteners')
    expect(steel.revenue).toBe(100)
    expect(fasteners.revenue).toBe(115)
    expect(steel.revenue + fasteners.revenue).toBeGreaterThan(acme.revenue)
    expect(profitTotals(ROWS).revenue).toBe(135)
  })

  it('a tag listed twice on one article counts that article once under it', () => {
    const tree = buildProfitTree(ROWS, DICT, ['productTag'], LABELS)
    const fasteners = find(tree, 'fasteners')
    expect(fasteners.quantity).toBe(17)
    expect(fasteners.revenue).toBe(135)
  })

  it('a parent at the top of two tag levels is its own rows, not its tags summed', () => {
    const tree = buildProfitTree(ROWS, DICT, ['clientTag', 'productTag'], LABELS)
    const vip = find(tree, 'vip')
    expect(vip.revenue).toBe(115)
    expect(vip.children.reduce((s, n) => s + n.revenue, 0)).toBe(215)
  })

  it('figures: profit is revenue less cost; margin is profit over revenue in percent, empty when revenue is 0', () => {
    const tree = buildProfitTree(ROWS, DICT, ['product'], LABELS)
    const bolt = find(tree, 'Bolt M8')
    expect(bolt).toMatchObject({ quantity: 12, revenue: 120, cost: 72, profit: 48, margin: 40, sku: 'B-8', key: 'p1' })
    const glue = find(tree, 'Glue')
    expect(glue.profit).toBe(-3)
    expect(glue.margin).toBeNull()
  })

  it('sums of cents carry no float noise', () => {
    const rows = [0.1, 0.2, 0.7].map(v => ({ productId: 'p1', quantity: 1, revenue: v, cost: 0 }))
    expect(profitTotals(rows).revenue).toBe(1)
  })
})

describe('the none groups (§1.3)', () => {
  it('a sale with no customer is the no-client group, under client and under client tag', () => {
    const byClient = buildProfitTree(ROWS, DICT, ['client'], LABELS)
    const none = find(byClient, LABELS.noClient)
    expect(none).toMatchObject({ key: null, none: 'client', revenue: 20 })
    const byTag = buildProfitTree(ROWS, DICT, ['clientTag'], LABELS)
    expect(find(byTag, LABELS.noClient)).toMatchObject({ key: null, none: 'client', revenue: 20 })
    // Beta has no tag: "(no tag)", a group of its own beside "No client".
    expect(find(byTag, LABELS.noTag)).toMatchObject({ key: null, none: 'tag', revenue: 0 })
  })

  it('no supplier is the no-supplier group under supplier and supplier tag', () => {
    const bySupplier = buildProfitTree(ROWS, DICT, ['supplier'], LABELS)
    expect(find(bySupplier, LABELS.noSupplier)).toMatchObject({ none: 'supplier', revenue: 15 })
    expect(find(bySupplier, 'Steelworks')).toMatchObject({ key: 's1', revenue: 120 })
    const byTag = buildProfitTree(ROWS, DICT, ['supplierTag'], LABELS)
    expect(byTag.map(n => n.label).sort()).toEqual(['(no supplier)', 'metal'])
  })

  it('an article with no tag is "(no tag)"', () => {
    const tree = buildProfitTree(ROWS, DICT, ['productTag'], LABELS)
    expect(find(tree, LABELS.noTag)).toMatchObject({ none: 'tag', key: null, quantity: 1 })
  })

  it('an id the dictionary misses shows the id', () => {
    const tree = buildProfitTree([{ productId: 'px', quantity: 1, revenue: 1, cost: 0 }], DICT, ['product'], LABELS)
    expect(tree[0].label).toBe('px')
  })
})

describe('ids, depth and groupBy', () => {
  it('a node id is the path of its keys, the same in every run with the same groupBy', () => {
    const a = buildProfitTree(ROWS, DICT, ['client', 'product'], LABELS)
    const b = buildProfitTree([...ROWS].reverse(), DICT, ['client', 'product'], LABELS)
    const ids = (t: ProfitNode[]) => flattenProfitTree(t).map(n => n.id).sort()
    expect(ids(a)).toEqual(ids(b))
    const acme = find(a, 'Acme')
    expect(acme.depth).toBe(0)
    expect(acme.children[0].depth).toBe(1)
    expect(acme.children[0].id.startsWith(`${acme.id}/`)).toBe(true)
    expect(new Set(ids(a)).size).toBe(ids(a).length)
  })

  it('the no-client and the no-tag groups of one level have distinct ids', () => {
    const ids = buildProfitTree(ROWS, DICT, ['clientTag'], LABELS).map(n => n.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('an unknown or repeated dimension is dropped; none left is product', () => {
    expect(normalizeProfitGroupBy(['client', 'bogus', 'client', 'productTag'])).toEqual(['client', 'productTag'])
    expect(normalizeProfitGroupBy([])).toEqual(['product'])
    expect(normalizeProfitGroupBy(undefined)).toEqual(['product'])
    expect(buildProfitTree(ROWS, DICT, [], LABELS).every(n => n.dim === 'product')).toBe(true)
  })

  it('the leaves are the last dimension and have no children', () => {
    const tree = buildProfitTree(ROWS, DICT, ['supplier', 'client', 'product'], LABELS)
    const leaves = flattenProfitTree(tree).filter(n => n.depth === 2)
    expect(leaves.length).toBeGreaterThan(0)
    expect(leaves.every(n => n.dim === 'product' && n.children.length === 0)).toBe(true)
  })
})

describe('sort (FR-34.12)', () => {
  it('sorts the siblings of every level, profit descending by default', () => {
    const tree = sortProfitTree(buildProfitTree(ROWS, DICT, ['client', 'product'], LABELS))
    expect(tree.map(n => n.profit)).toEqual([...tree.map(n => n.profit)].sort((a, b) => b - a))
    const acme = find(tree, 'Acme')
    expect(acme.children.map(n => n.label)).toEqual(['Bolt M8', 'Nut M8'])
  })

  it('by label sorts by name, naturally; ascending and descending', () => {
    const tree = buildProfitTree(ROWS, DICT, ['product'], LABELS)
    expect(sortProfitTree(tree, 'label', 'asc').map(n => n.label)).toEqual(['Bolt M8', 'Glue', 'Nut M8'])
    expect(sortProfitTree(tree, 'label', 'desc').map(n => n.label)).toEqual(['Nut M8', 'Glue', 'Bolt M8'])
  })

  it('a blank margin goes last both ways', () => {
    const tree = buildProfitTree(ROWS, DICT, ['product'], LABELS)
    expect(sortProfitTree(tree, 'margin', 'asc').at(-1)!.label).toBe('Glue')
    expect(sortProfitTree(tree, 'margin', 'desc').at(-1)!.label).toBe('Glue')
  })

  it('does not change the tree it is given', () => {
    const tree = buildProfitTree(ROWS, DICT, ['client', 'product'], LABELS)
    const before = JSON.stringify(tree)
    sortProfitTree(tree, 'revenue', 'asc')
    expect(JSON.stringify(tree)).toBe(before)
  })
})

describe('filter (FR-34.13)', () => {
  it('keeps a matching node with its subtree and its ancestors, and opens the path', () => {
    const tree = buildProfitTree(ROWS, DICT, ['client', 'product'], LABELS)
    const { nodes, openIds } = filterProfitTree(tree, 'nut')
    expect(nodes.map(n => n.label)).toEqual(['Acme'])
    expect(nodes[0].children.map(n => n.label)).toEqual(['Nut M8'])
    expect(openIds).toEqual([nodes[0].id])
    // The search narrows what is shown, never what is counted.
    expect(nodes[0].revenue).toBe(115)
  })

  it('a top node that matches keeps all its children', () => {
    const tree = buildProfitTree(ROWS, DICT, ['client', 'product'], LABELS)
    const { nodes, openIds } = filterProfitTree(tree, 'acme')
    expect(nodes[0].children).toHaveLength(2)
    expect(openIds).toEqual([])
  })

  it('matches a product by its code and a Cyrillic look-alike letter', () => {
    const tree = buildProfitTree(ROWS, DICT, ['product'], LABELS)
    expect(filterProfitTree(tree, 'G-1').nodes.map(n => n.label)).toEqual(['Glue'])
    expect(filterProfitTree(tree, 'М8').nodes).toHaveLength(2)
  })

  it('an empty search keeps everything; no match keeps nothing', () => {
    const tree = buildProfitTree(ROWS, DICT, ['client'], LABELS)
    expect(filterProfitTree(tree, '  ').nodes).toHaveLength(tree.length)
    expect(filterProfitTree(tree, 'zzz').nodes).toEqual([])
  })
})

describe('paging (FR-34.11) and flatten (FR-34.8, .14)', () => {
  const rows: ProfitBaseRow[] = Array.from({ length: 25 }, (_, i) => ({
    productId: `p${i}`, clientId: i % 2 ? 'c1' : 'c2', quantity: 1, revenue: i, cost: 0,
  }))
  const tree = buildProfitTree(rows, {}, ['product', 'client'], LABELS)

  it('pages the top level; each node keeps its children', () => {
    expect(pageProfitTree(tree, 1, 10)).toHaveLength(10)
    expect(pageProfitTree(tree, 3, 10)).toHaveLength(5)
    expect(pageProfitTree(tree, 3, 10)[0]).toBe(tree[20])
    expect(pageProfitTree(tree, 2, 10).every(n => n.children.length === 1)).toBe(true)
    expect(pageProfitTree(tree, 1, -1)).toHaveLength(25)
    expect(pageProfitTree(tree, 0, 10)[0]).toBe(tree[0])
  })

  it('flattens every node open, in reading order', () => {
    const flat = flattenProfitTree(tree)
    expect(flat).toHaveLength(50)
    expect(flat[0].depth).toBe(0)
    expect(flat[1].depth).toBe(1)
    expect(flat[1].id.startsWith(flat[0].id)).toBe(true)
  })

  it('flattens only the open nodes when told which', () => {
    const open = new Set([tree[0].id])
    expect(flattenProfitTree(tree, n => open.has(n.id))).toHaveLength(26)
    expect(profitParentIds(tree)).toHaveLength(25)
  })
})
