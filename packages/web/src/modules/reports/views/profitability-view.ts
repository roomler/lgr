/**
 * FR-34.10 to .16: what the profitability page shows, as plain functions over the run's answer, so a unit test reads
 * them without a browser (`unit/profitability-view.test.ts`). The tree itself is `config/profitability-tree`, the one
 * builder the server's file uses too; this file only turns it into the grid's rows for one sort, one search, one page
 * and one set of open nodes, and names the columns, the heading and the links.
 *
 * Import-pure: no Vue, no store. The view (`ProfitabilityView.vue`) holds the state and calls these.
 */

import {
  PROFIT_DEFAULT_SORT,
  PROFIT_DIMENSIONS,
  PROFIT_SUPPLIER_DIMENSIONS,
  buildProfitTree,
  filterProfitTree,
  flattenProfitTree,
  normalizeProfitGroupBy,
  pageProfitTree,
  profitTotals,
  sortProfitTree,
  type ProfitBaseRow,
  type ProfitDict,
  type ProfitDimension,
  type ProfitFigures,
  type ProfitNode,
  type ProfitSortKey,
  type ProfitTreeLabels,
} from 'config/profitability-tree'

type Translate = (key: string) => string

/** The report's id in the registry; its page is `/reports/profitability` (FR-34.1). */
export const PROFIT_REPORT_ID = 'profitability'

/** The run's answer (FR-34.7): base groups, never the tree. */
export interface ProfitRunResult {
  rows?: ProfitBaseRow[]
  totals?: Partial<ProfitFigures>
  meta?: {
    groupBy?: string[]
    dict?: ProfitDict
    truncated?: boolean
    cap?: number
    costBasis?: unknown
    exportCaps?: { xlsx: number; pdf: number }
    [k: string]: unknown
  }
}

export type ProfitColumnType = 'text' | 'quantity' | 'money' | 'percent'

export interface ProfitColumn {
  key: ProfitSortKey
  /** The figure columns' screen label; the label column's heading is the chosen dimensions (`profitHeading`). */
  labelKey?: string
  type: ProfitColumnType
}

/** The grid's columns, in their default order; the cog picks and orders the figures (FR-34.16). */
export const PROFIT_COLUMNS: readonly ProfitColumn[] = [
  { key: 'label', type: 'text' },
  { key: 'quantity', labelKey: 'reports.columns.quantity', type: 'quantity' },
  { key: 'revenue', labelKey: 'reports.profitTree.revenue', type: 'money' },
  { key: 'cost', labelKey: 'reports.columns.cost', type: 'money' },
  { key: 'profit', labelKey: 'reports.columns.profit', type: 'money' },
  { key: 'margin', labelKey: 'reports.profitTree.margin', type: 'percent' },
]

/** The words of the none groups, in the reader's language (§1.3). */
export function profitTreeLabels(t: Translate): ProfitTreeLabels {
  return {
    noTag: t('reports.profitTree.none.tag'),
    noClient: t('reports.profitTree.none.client'),
    noSupplier: t('reports.profitTree.none.supplier'),
  }
}

/** The first column's heading: the chosen dimensions in their order, „Артикул / Клиент" (FR-34.10). */
export function profitHeading(groupBy: readonly string[], t: Translate): string {
  return normalizeProfitGroupBy(groupBy).map(d => t(`reports.profitTree.dim.${d}`)).join(' / ')
}

/** The dimensions a person may group by: the supplier two only with `bills.view` (FR-34.6). */
export function offeredDimensions(seesSuppliers: boolean): ProfitDimension[] {
  return PROFIT_DIMENSIONS.filter(d => seesSuppliers || !PROFIT_SUPPLIER_DIMENSIONS.includes(d))
}

/** `groupBy` as the page keeps it: the known and offered dimensions, each once, in order; none is product. */
export function cleanGroupBy(groupBy: readonly unknown[] | null | undefined, offered: readonly ProfitDimension[]): ProfitDimension[] {
  const kept = normalizeProfitGroupBy(groupBy).filter(d => offered.includes(d))
  return kept.length ? kept : ['product']
}

/** The chosen dimension at `index` moved one place earlier (-1) or later (+1); out of range, unchanged. */
export function moveDimension(groupBy: readonly ProfitDimension[], index: number, step: -1 | 1): ProfitDimension[] {
  const to = index + step
  if (index < 0 || index >= groupBy.length || to < 0 || to >= groupBy.length) return [...groupBy]
  const next = [...groupBy]
  ;[next[index], next[to]] = [next[to], next[index]]
  return next
}

/** The page of a node's link (FR-34.15): an article opens its form, a client or a supplier the contact's. */
export function profitNodePath(node: Pick<ProfitNode, 'dim' | 'key'>): string | undefined {
  if (!node.key || !/^[a-f0-9]{24}$/i.test(node.key)) return undefined
  if (node.dim === 'product') return `/inventory/products/${node.key}/edit`
  if (node.dim === 'client' || node.dim === 'supplier') return `/invoicing/contacts/${node.key}/edit`
  return undefined
}

/** One row of the grid: a node with what the grid needs to draw it. */
export interface ProfitGridRow extends ProfitFigures {
  id: string
  dim: ProfitDimension
  key: string | null
  none?: string
  label: string
  sku?: string
  depth: number
  hasChildren: boolean
  open: boolean
  path?: string
}

export interface ProfitGridState {
  sortKey?: string
  sortOrder?: 'asc' | 'desc'
  search?: string
  /** From 1. */
  page: number
  /** -1: every top node. */
  size: number
  /** The nodes the person opened. */
  open: ReadonlySet<string>
  locale?: string
}

export interface ProfitGrid {
  rows: ProfitGridRow[]
  /** The top-level nodes the search leaves: what the footer pages. */
  topCount: number
  /** The nodes the search opened, to show the way to a match (FR-34.13). */
  searchOpen: string[]
}

/**
 * The grid's rows for one state (FR-34.11 to .14): the tree sorted at every level, narrowed by the search (a match,
 * its subtree and its ancestors, the ancestors opened), its top level paged, then read out with the open nodes'
 * children under them.
 */
export function profitGrid(tree: readonly ProfitNode[], state: ProfitGridState): ProfitGrid {
  const sorted = sortProfitTree(
    tree,
    state.sortKey || PROFIT_DEFAULT_SORT.key,
    state.sortOrder || (state.sortKey ? 'asc' : PROFIT_DEFAULT_SORT.order),
    { locale: state.locale },
  )
  const { nodes, openIds } = filterProfitTree(sorted, state.search)
  const searchOpen = new Set(openIds)
  const isOpen = (n: ProfitNode) => state.open.has(n.id) || searchOpen.has(n.id)
  const page = pageProfitTree(nodes, state.page, state.size)
  const rows = flattenProfitTree(page, isOpen).map((n): ProfitGridRow => ({
    id: n.id,
    dim: n.dim,
    key: n.key,
    none: n.none,
    label: n.label,
    sku: n.sku,
    depth: n.depth,
    quantity: n.quantity,
    revenue: n.revenue,
    cost: n.cost,
    profit: n.profit,
    margin: n.margin,
    hasChildren: n.children.length > 0,
    open: n.children.length > 0 && isOpen(n),
    path: profitNodePath(n),
  }))
  return { rows, topCount: nodes.length, searchOpen: openIds }
}

/** The tree of a run, by the `groupBy` it answered for (`meta.groupBy`), else the one asked. */
export function profitTreeOf(result: ProfitRunResult | null | undefined, asked: readonly string[], labels: ProfitTreeLabels): ProfitNode[] {
  if (!result) return []
  return buildProfitTree(result.rows || [], result.meta?.dict, result.meta?.groupBy?.length ? result.meta.groupBy : asked, labels)
}

/** The grand total (FR-34.16, .5): the server's, which counts each line once; else the base rows' own sum. */
export function profitGrandTotal(result: ProfitRunResult | null | undefined): ProfitFigures {
  const own = profitTotals(result?.rows || [])
  const t = result?.totals
  if (!t) return own
  const revenue = Number(t.revenue ?? own.revenue)
  const profit = Number(t.profit ?? own.profit)
  return {
    quantity: Number(t.quantity ?? own.quantity),
    revenue,
    cost: Number(t.cost ?? own.cost),
    profit,
    margin: revenue ? Math.round((profit / revenue) * 10000) / 100 : null,
  }
}

/**
 * The body of the registry's export (FR-34.8) for what is on screen: the columns shown, in their order (the label
 * column first), the sort, the words of the headings and of the none groups, the run's parameters and the results
 * search (#1341). The server builds the same tree from the same parameters with every node open, narrowed by the
 * search as the screen is.
 */
export function profitExportBody(input: {
  format: 'xlsx' | 'pdf'
  params: Record<string, unknown>
  columns: readonly string[]
  sortKey?: string
  sortOrder?: 'asc' | 'desc'
  groupBy: readonly string[]
  t: Translate
  exportHeading: (labelKey: string) => string
  locale: string
  title: string
  /** #1341: the results search on screen; the file keeps the nodes it keeps. */
  search?: string
  /** #1341: the cost chosen, in the reader's words, printed among the heading's parameters. */
  costLabel?: string
}): Record<string, unknown> {
  const { t } = input
  const shown = ['label', ...input.columns.filter(k => k !== 'label')]
  const labels: Record<string, string> = { level: t('reports.profitTree.level') }
  for (const key of shown) {
    const col = PROFIT_COLUMNS.find(c => c.key === key)
    if (!col) continue
    labels[key] = key === 'label' ? profitHeading(input.groupBy, t) : t(input.exportHeading(col.labelKey || ''))
  }
  return {
    format: input.format,
    params: input.params,
    columns: shown.filter(k => PROFIT_COLUMNS.some(c => c.key === k)),
    sortBy: [{ key: input.sortKey || PROFIT_DEFAULT_SORT.key, order: input.sortOrder || PROFIT_DEFAULT_SORT.order }],
    labels,
    treeLabels: profitTreeLabels(t),
    title: input.title,
    totalsLabel: t('common.total'),
    labels_meta: {
      period: t('reports.params.period'),
      generated: t('reports.pdf.generated'),
      rows: t('reports.pdf.rows'),
      noRows: t('list.noMatches'),
      mixedCurrency: t('reports.pdf.mixedCurrency'),
    },
    meta: [
      { label: t('reports.profitTree.groupBy'), value: profitHeading(input.groupBy, t) },
      ...(input.costLabel ? [{ label: t('reports.params.costBasis'), value: input.costLabel }] : []),
      ...(input.search?.trim() ? [{ label: t('reports.profitTree.search'), value: input.search.trim() }] : []),
    ],
    ...(input.search?.trim() ? { search: input.search.trim() } : {}),
    locale: input.locale,
  }
}
