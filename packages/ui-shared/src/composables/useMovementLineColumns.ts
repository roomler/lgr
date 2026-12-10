import type { Ref } from 'vue'
import { savedGRSelection } from './useGRColumns'
import {
  PRODUCT_CODE_COLUMNS, PRODUCT_UPDATE_COLUMNS, migrateLineGridPref, unwrap, useLineColumnChoice, type LineGridColumn,
} from './useInvoiceLineColumns'

/** A heading and the cells under it take one alignment, as on a document's lines (figures at the end). */
export { lineCellAlign } from './useInvoiceLineColumns'

/**
 * The stock movement's line grid (2026-12-07): ONE column choice, the supplier bill's way (`useLineColumnChoice`). The
 * article is the anchor. Its codes (off by default), the stock, the quantity, the cost and the total are columns to show,
 * hide and move in one dialog, with the product columns among them while a receipt updates its products.
 *
 * Storage `lgr:line-grid-cols:<user>:<org>:movement`, one choice for every movement type. The first load starts from the
 * product columns the receipt's „Configure columns" saved (`lgr:gr-columns:<user>:<org>`, read and never written), so a
 * person keeps the ones they chose.
 */
export const MOVEMENT_LINE_COLUMNS: LineGridColumn[] = [
  { key: 'product', i18n: 'warehouse.product', defaultOn: true },
  ...PRODUCT_CODE_COLUMNS,
  { key: 'stock', i18n: 'warehouse.stock', defaultOn: true },
  { key: 'qty', i18n: 'warehouse.quantity', defaultOn: true, align: 'end' },
  { key: 'unitCost', i18n: 'warehouse.unitCost', defaultOn: true, align: 'end' },
  { key: 'total', i18n: 'common.total', defaultOn: true, align: 'end' },
]

/** FR-27.11.D: the cost figures, offered only to a role that sees costs (the server sends it none). */
const COST_COLUMNS = new Set(['unitCost', 'total'])

/**
 * A heading's width, as the form always had them: the cost wider while it carries the discharge-price picker (a
 * dispatch, a transfer), and a product column 88 px, never less, which holds 9999.9999 in its field.
 */
export function movementColumnStyle(col: LineGridColumn, discharge: boolean): string {
  if (col.gr) return 'width: 88px; min-width: 88px'
  if (col.key === 'stock') return 'width:76px'
  if (col.key === 'qty') return 'width:90px;min-width:80px'
  if (col.key === 'unitCost') return discharge ? 'width:136px;min-width:128px' : 'width:104px;min-width:96px'
  if (col.key === 'total') return 'width:96px'
  return col.width ? `width:${col.width};min-width:${col.width}` : ''
}

/**
 * The footer's cells, for the columns after the article (`cells`): the label „Total" spans the article and the columns
 * before Total, the sum stands under Total (under the last column while Total is hidden), and one empty cell spans the
 * rest, the remove button's column too.
 */
export function movementFooter(cells: readonly LineGridColumn[], withRemove: boolean): { all: number; label: number; after: number } {
  const all = 1 + cells.length + (withRemove ? 1 : 0)
  const total = cells.findIndex((c) => c.key === 'total')
  const label = total === -1 ? cells.length : total + 1
  return { all, label, after: all - label - 1 }
}

export interface UseMovementLineColumnsOpts {
  userId?: Ref<string | undefined> | (() => string | undefined)
  orgId?: Ref<string | undefined> | (() => string | undefined)
  /** A receipt „With product update": the product columns are in the grid. */
  productUpdate: () => boolean
  /** The role sees costs (`products.costs`): the cost and the total are columns. */
  seesCosts: () => boolean
}

export function useMovementLineColumns(opts: UseMovementLineColumnsOpts) {
  const userId = () => unwrap(opts.userId) || 'anon'
  const orgId = () => unwrap(opts.orgId) || 'no-org'
  return useLineColumnChoice({
    lineColumns: MOVEMENT_LINE_COLUMNS,
    productColumns: PRODUCT_UPDATE_COLUMNS,
    offered: (col) => (col.gr ? opts.productUpdate() : !COST_COLUMNS.has(col.key) || opts.seesCosts()),
    storageKey: () => `lgr:line-grid-cols:${userId()}:${orgId()}:movement`,
    migrate: () => migrateLineGridPref(
      MOVEMENT_LINE_COLUMNS, PRODUCT_UPDATE_COLUMNS, null, savedGRSelection(unwrap(opts.userId), unwrap(opts.orgId)),
    ),
  })
}
