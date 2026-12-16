/**
 * FR-34.5, .7, .10 to .14: the profitability report's tree, built from the run's BASE groups.
 *
 * The run (`POST /reports/profitability/run`) answers one row per distinct `(productId, clientId|null,
 * supplierId|null)` with its quantity, revenue and cost, and a dictionary of the articles and contacts they name. This
 * file turns those rows into the tree the person asked for with `groupBy` (an ordered list of one to six dimensions),
 * and is the ONE place that does: the view draws it, the server prints it into the xlsx and the pdf.
 *
 *  - **A node's figures are its DISTINCT base rows' sum, never its children's sum** (FR-34.5). A line whose article
 *    carries two tags sits under both tags, so the tags of one level may add up to more than their parent: the parent
 *    is summed over the rows under it, each once. The grand total is all the rows' sum (`profitTotals`).
 *  - The "none" groups (§1.3): an article with no tag and a contact with no tag are "(no tag)"; a sale with no customer
 *    is "No client", and so are its client tags; a sale with no supplier is "(no supplier)", and so are its supplier
 *    tags. Their node has `key: null` and says which it is in `none`.
 *  - A node's `id` is the path of its keys from the top, so it is the same in every run with the same `groupBy`: the
 *    view keeps a node's open state across a sort, a page and a re-run by it (FR-34.14).
 *  - Siblings sort at every level by one column (`sortProfitTree`, the reports' one comparator `config/report-sort`:
 *    a blank margin last both ways, ties by label); the search keeps a matching node, its subtree and its ancestors
 *    (`filterProfitTree`); the top level pages (`pageProfitTree`); `flattenProfitTree` lists the nodes open.
 *
 * Import-pure: the browser and the server run this same file.
 */

import { compareReportRows, type ReportSortOrder, type ReportSortType } from './report-sort'
import { searchTextMatcher } from './search-text'

export const PROFIT_DIMENSIONS = ['product', 'productTag', 'client', 'clientTag', 'supplier', 'supplierTag'] as const

export type ProfitDimension = typeof PROFIT_DIMENSIONS[number]

/** The dimensions that read incoming documents (FR-34.6): offered only with `bills.view`. */
export const PROFIT_SUPPLIER_DIMENSIONS: readonly ProfitDimension[] = ['supplier', 'supplierTag']

export function isProfitDimension(value: unknown): value is ProfitDimension {
  return typeof value === 'string' && (PROFIT_DIMENSIONS as readonly string[]).includes(value)
}

/** One base group of the run (FR-34.7). A key is present only when `groupBy` needs it; `null` is "none". */
export interface ProfitBaseRow {
  productId?: string | null
  clientId?: string | null
  supplierId?: string | null
  quantity: number
  revenue: number
  cost: number
}

export interface ProfitDictProduct { name: string; sku?: string; unit?: string; tags?: string[] }
export interface ProfitDictContact { name: string; tags?: string[] }

/** `meta.dict` of the run: the articles and the contacts (clients and suppliers alike) the rows name. */
export interface ProfitDict {
  products?: Record<string, ProfitDictProduct>
  contacts?: Record<string, ProfitDictContact>
}

/** The words of the "none" groups, in the reader's language (§1.3). */
export interface ProfitTreeLabels {
  /** „(без етикет)" / "(no tag)" */
  noTag: string
  /** „Без клиент (касова продажба)" / "No client (cash register)" */
  noClient: string
  /** „(без доставчик)" / "(no supplier)" */
  noSupplier: string
}

export interface ProfitFigures {
  quantity: number
  revenue: number
  cost: number
  profit: number
  /** Profit over revenue, in percent; `null` when revenue is 0. */
  margin: number | null
}

export type ProfitNone = 'tag' | 'client' | 'supplier'

export interface ProfitNode extends ProfitFigures {
  /** The path of the keys from the top: stable across runs with the same `groupBy`. */
  id: string
  dim: ProfitDimension
  /** The article's id, the contact's id or the tag; `null` for a "none" group (`none` says which). */
  key: string | null
  none?: ProfitNone
  label: string
  /** The article's code, on a product node. */
  sku?: string
  /** 0 at the top. */
  depth: number
  children: ProfitNode[]
}

/** A figure column of the grid and the file, and how it sorts. */
export const PROFIT_FIGURE_COLUMNS = [
  { key: 'quantity', type: 'quantity' },
  { key: 'revenue', type: 'money' },
  { key: 'cost', type: 'money' },
  { key: 'profit', type: 'money' },
  { key: 'margin', type: 'percent' },
] as const satisfies readonly { key: keyof ProfitFigures; type: ReportSortType }[]

export type ProfitSortKey = 'label' | keyof ProfitFigures

/** FR-34.12: profit, descending. */
export const PROFIT_DEFAULT_SORT: { key: ProfitSortKey; order: ReportSortOrder } = { key: 'profit', order: 'desc' }

const MONEY_DIGITS = 2
const QUANTITY_DIGITS = 4

function round(value: number, digits: number): number {
  const f = 10 ** digits
  const r = Math.round((value + Number.EPSILON * Math.sign(value)) * f) / f
  return r === 0 ? 0 : r
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** The figures of a set of base rows, each counted once. */
export function profitTotals(rows: readonly ProfitBaseRow[]): ProfitFigures {
  let quantity = 0
  let revenue = 0
  let cost = 0
  for (const r of rows) {
    quantity += num(r.quantity)
    revenue += num(r.revenue)
    cost += num(r.cost)
  }
  const rev = round(revenue, MONEY_DIGITS)
  const cst = round(cost, MONEY_DIGITS)
  const profit = round(revenue - cost, MONEY_DIGITS)
  return {
    quantity: round(quantity, QUANTITY_DIGITS),
    revenue: rev,
    cost: cst,
    profit,
    margin: rev === 0 ? null : round((profit / rev) * 100, 2),
  }
}

/** One group a row belongs to at one level. */
interface Membership { token: string; key: string | null; none?: ProfitNone; label: string; sku?: string }

const NONE_TOKEN: Record<ProfitNone, string> = { tag: '~notag', client: '~noclient', supplier: '~nosupplier' }

function uniqueTags(tags: readonly unknown[] | undefined): string[] {
  const out: string[] = []
  for (const t of tags || []) {
    if (typeof t !== 'string' || !t.trim() || out.includes(t)) continue
    out.push(t)
  }
  return out
}

function noneGroup(none: ProfitNone, labels: ProfitTreeLabels): Membership {
  const label = none === 'tag' ? labels.noTag : none === 'client' ? labels.noClient : labels.noSupplier
  return { token: NONE_TOKEN[none], key: null, none, label }
}

function tagGroups(tags: string[], labels: ProfitTreeLabels): Membership[] {
  if (!tags.length) return [noneGroup('tag', labels)]
  return tags.map(tag => ({ token: `#${tag}`, key: tag, label: tag }))
}

/** The groups a row belongs to under `dim`: one, or one per tag. */
function memberships(row: ProfitBaseRow, dim: ProfitDimension, dict: ProfitDict, labels: ProfitTreeLabels): Membership[] {
  if (dim === 'product' || dim === 'productTag') {
    const id = row.productId ? String(row.productId) : null
    const product = id ? dict.products?.[id] : undefined
    if (dim === 'product') {
      // The run always names the article when `groupBy` has it; a row without one still counts, under a dash.
      if (!id) return [{ token: '~noproduct', key: null, label: '—' }]
      return [{ token: `=${id}`, key: id, label: product?.name || id, sku: product?.sku || undefined }]
    }
    return tagGroups(uniqueTags(product?.tags), labels)
  }
  const isClient = dim === 'client' || dim === 'clientTag'
  const raw = isClient ? row.clientId : row.supplierId
  const id = raw ? String(raw) : null
  const none: ProfitNone = isClient ? 'client' : 'supplier'
  if (!id) return [noneGroup(none, labels)]
  const contact = dict.contacts?.[id]
  if (dim === 'client' || dim === 'supplier') return [{ token: `=${id}`, key: id, label: contact?.name || id }]
  return tagGroups(uniqueTags(contact?.tags), labels)
}

function buildLevel(
  rows: readonly ProfitBaseRow[],
  groupBy: readonly ProfitDimension[],
  depth: number,
  parentId: string,
  dict: ProfitDict,
  labels: ProfitTreeLabels,
): ProfitNode[] {
  const dim = groupBy[depth]
  const groups = new Map<string, { m: Membership; rows: ProfitBaseRow[] }>()
  for (const row of rows) {
    for (const m of memberships(row, dim, dict, labels)) {
      let g = groups.get(m.token)
      if (!g) {
        g = { m, rows: [] }
        groups.set(m.token, g)
      }
      // Each membership of one row is a distinct group (the tags are made unique), so a row enters a group once.
      g.rows.push(row)
    }
  }
  const nodes: ProfitNode[] = []
  for (const { m, rows: own } of groups.values()) {
    const id = `${parentId}${parentId ? '/' : ''}${dim}${m.token}`
    const node: ProfitNode = {
      id,
      dim,
      key: m.key,
      label: m.label,
      depth,
      ...profitTotals(own),
      children: depth + 1 < groupBy.length ? buildLevel(own, groupBy, depth + 1, id, dict, labels) : [],
    }
    if (m.none) node.none = m.none
    if (m.sku) node.sku = m.sku
    nodes.push(node)
  }
  return nodes
}

/**
 * The tree of `rows` by `groupBy`, top level first, its siblings in the order they first appear (sort with
 * `sortProfitTree`). A dimension that is not one of the six, or a repeated one, is dropped; none left is `['product']`.
 */
export function buildProfitTree(
  rows: readonly ProfitBaseRow[],
  dict: ProfitDict | null | undefined,
  groupBy: readonly string[] | null | undefined,
  labels: ProfitTreeLabels,
): ProfitNode[] {
  const dims = normalizeProfitGroupBy(groupBy)
  return buildLevel(rows || [], dims, 0, '', dict || {}, labels)
}

/** `groupBy` as the tree reads it: known dimensions, each once, in order; none is `['product']` (FR-34.4). */
export function normalizeProfitGroupBy(groupBy: readonly unknown[] | null | undefined): ProfitDimension[] {
  const out: ProfitDimension[] = []
  for (const d of groupBy || []) if (isProfitDimension(d) && !out.includes(d)) out.push(d)
  return out.length ? out : ['product']
}

export interface ProfitSortOptions {
  /** The language the labels are compared in (the reader's). */
  locale?: string
}

/**
 * The tree with the siblings of every level sorted by `key` (`label` sorts by name), as a new tree. A blank margin
 * goes last both ways; ties keep label order, then the build's.
 */
export function sortProfitTree(
  nodes: readonly ProfitNode[],
  key: ProfitSortKey | string = PROFIT_DEFAULT_SORT.key,
  order: ReportSortOrder = PROFIT_DEFAULT_SORT.order,
  opts: ProfitSortOptions = {},
): ProfitNode[] {
  const figure = PROFIT_FIGURE_COLUMNS.find(c => c.key === key)
  const column = figure ? { key: figure.key, type: figure.type as ReportSortType } : { key: 'label', type: 'text' as const }
  const byLabel = { key: 'label', type: 'text' as const }
  const ctx = { locale: opts.locale }
  const sortLevel = (level: readonly ProfitNode[]): ProfitNode[] =>
    level
      .map((node, index) => ({ node, index }))
      .sort((p, q) => {
        const a = p.node as unknown as Record<string, unknown>
        const b = q.node as unknown as Record<string, unknown>
        return compareReportRows(a, b, column, order, ctx)
          || compareReportRows(a, b, byLabel, 'asc', ctx)
          || p.index - q.index
      })
      .map(({ node }) => (node.children.length ? { ...node, children: sortLevel(node.children) } : node))
  return sortLevel(nodes)
}

export interface ProfitFilterResult {
  nodes: ProfitNode[]
  /** The ancestors of every match: the view opens them, so the path to a match shows (FR-34.13). */
  openIds: string[]
}

/**
 * FR-34.13: the nodes whose label matches `search` (the one search rule, `config/search-text`), each with its whole
 * subtree, and their ancestors. The figures stay as built: the search narrows what is shown, not what is counted. An
 * empty search keeps the tree as it is.
 */
export function filterProfitTree(nodes: readonly ProfitNode[], search: string | null | undefined): ProfitFilterResult {
  const match = searchTextMatcher(search)
  if (!match) return { nodes: [...nodes], openIds: [] }
  const openIds: string[] = []
  const walk = (level: readonly ProfitNode[]): ProfitNode[] => {
    const kept: ProfitNode[] = []
    for (const node of level) {
      if (match(node.sku ? `${node.label} ${node.sku}` : node.label)) {
        kept.push(node)
        continue
      }
      const children = walk(node.children)
      if (children.length) {
        openIds.push(node.id)
        kept.push({ ...node, children })
      }
    }
    return kept
  }
  return { nodes: walk(nodes), openIds }
}

/**
 * FR-34.11: one page of the top level (`page` from 1); `perPage` of -1 or 0 is every node. A child is never paged
 * away from its parent: the page carries its nodes' whole subtrees.
 */
export function pageProfitTree(nodes: readonly ProfitNode[], page: number, perPage: number): ProfitNode[] {
  if (!perPage || perPage < 0) return [...nodes]
  const p = Math.max(1, Math.floor(page) || 1)
  return nodes.slice((p - 1) * perPage, p * perPage)
}

/**
 * The nodes in reading order: a node, then its children when it is open. With no `isOpen`, every node is open: the
 * xlsx and the pdf print the whole tree so (FR-34.8).
 */
export function flattenProfitTree(
  nodes: readonly ProfitNode[],
  isOpen: (node: ProfitNode) => boolean = () => true,
): ProfitNode[] {
  const out: ProfitNode[] = []
  const walk = (level: readonly ProfitNode[]) => {
    for (const node of level) {
      out.push(node)
      if (node.children.length && isOpen(node)) walk(node.children)
    }
  }
  walk(nodes)
  return out
}

/** Every node's id that has children: "expand all" (FR-34.14). */
export function profitParentIds(nodes: readonly ProfitNode[]): string[] {
  return flattenProfitTree(nodes).filter(n => n.children.length).map(n => n.id)
}
