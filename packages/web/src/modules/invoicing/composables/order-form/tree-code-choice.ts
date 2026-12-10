import {
  PRODUCT_CODE_COLUMNS, storedLineGridKeys, type LineColumnChoiceSpec,
} from 'ui-shared/composables/useInvoiceLineColumns'
import { isProductCodeKey } from 'ui-shared/composables/line-product-codes'

/**
 * The order trees' column choice (`tree-codes.ts`): the article (the anchor) and its two codes, kept per user, org and
 * tree under the line grids' key. Pure, so a list row's print reads it as the tree does.
 */
export type OrderTreeGrid = 'order' | 'internal_order'

export function treeCodeChoice(grid: OrderTreeGrid, ids: { userId: () => string | undefined; orgId: () => string | undefined }, itemI18n = ''): LineColumnChoiceSpec {
  return {
    lineColumns: [{ key: 'item', i18n: itemI18n, defaultOn: true }, ...PRODUCT_CODE_COLUMNS],
    storageKey: () => `lgr:line-grid-cols:${ids.userId() || 'anon'}:${ids.orgId() || 'no-org'}:${grid}`,
  }
}

/**
 * The code columns an order's tree shows, in its order: what its sheet's `lineColumns` sends (⊆ `code`, `tariffCode`,
 * printed after the article's name). Read from storage, writing nothing.
 */
export function orderTreeCodeKeys(grid: OrderTreeGrid, userId: string | undefined, orgId: string | undefined): string[] {
  return storedLineGridKeys(treeCodeChoice(grid, { userId: () => userId, orgId: () => orgId })).filter(isProductCodeKey)
}
