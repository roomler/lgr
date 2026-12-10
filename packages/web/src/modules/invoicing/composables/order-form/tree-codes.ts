import { computed } from 'vue'
import { useLineColumnChoice } from 'ui-shared/composables/useInvoiceLineColumns'
import { isProductCodeKey, useLineProductCodes } from 'ui-shared/composables/line-product-codes'
import { jwtUserId } from 'ui-shared/composables/useStorageIdentity'
import { listProducts } from '../../api/products'
import { useAppStore } from '../../store/app.store'
import type { TreeColumn, TreeNode } from '../order-tree/types'
import type { Translate } from './shared'
import { treeCodeChoice } from './tree-code-choice'

/**
 * The article's codes on the order trees (2026-12-07): the supplier order's and the customer order's line grids offer
 * the two code columns of every line grid (`PRODUCT_CODE_COLUMNS`), off by default, in a column choice of their own —
 * the line grids' dialog and storage (`lgr:line-grid-cols:<user>:<org>:<grid>`). The tree's other columns are as they
 * were, and not in the choice: it lists the article (the anchor) and its two codes.
 *
 * A code column is drawn by the tree itself, right after the article (`TreeColumn.text`): a line's row shows its
 * article's current code, any other row nothing. The codes are read by id only while a code column is shown.
 */
export function useTreeCodeColumns(opts: {
  /** The grid the choice is kept for. */
  grid: 'order' | 'internal_order'
  /** The heading of the tree's first column, the anchor of the choice. */
  itemI18n: string
  t: Translate
  /** Every article on the order, for the codes to read. */
  productIds: () => readonly unknown[]
  /** The article of a line's row. */
  productIdOf: (node: TreeNode) => unknown
}) {
  const appStore = useAppStore()
  const choice = useLineColumnChoice(treeCodeChoice(opts.grid, { userId: jwtUserId, orgId: () => appStore.currentOrg?.id }, opts.itemI18n))
  const codes = useLineProductCodes({
    productIds: opts.productIds,
    enabled: () => choice.selected.value.some(isProductCodeKey),
    read: async (ids) => (await listProducts({ ids: ids.join(','), size: ids.length })).products,
  })

  /** The code columns the person shows, in their order, each drawing its line's code. */
  const columns = computed<TreeColumn[]>(() => choice.activeColumns.value.flatMap((c) => {
    const key = c.key
    if (!isProductCodeKey(key)) return []
    const text = (node: TreeNode) => (node.kind === 'line' ? codes.codeOf(opts.productIdOf(node), key) : '')
    return [{ key, title: opts.t(c.i18n || ''), width: c.width, text }]
  }))

  return {
    columns,
    /** The code columns shown, in their order: the order sheet's `lineColumns`, printed after the article's name. */
    printKeys: computed<string[]>(() => choice.selected.value.filter(isProductCodeKey)),
    /** The tree's columns with the code columns right after the first, where the tree draws them. */
    withCodes: (base: TreeColumn[]): TreeColumn[] => [...base.slice(0, 1), ...columns.value, ...base.slice(1)],
    /** The codes of an article just picked: shown without reading it again. */
    remember: codes.remember,
    // the dialog's (`TreeColumnsButton.vue`)
    entries: choice.entries,
    toggle: choice.toggle,
    move: choice.move,
    reorder: choice.reorder,
    selectAll: choice.selectAll,
    selectNone: choice.selectNone,
    resetDefaults: choice.resetDefaults,
  }
}

export type TreeCodeColumns = ReturnType<typeof useTreeCodeColumns>
