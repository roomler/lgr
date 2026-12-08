import { computed, ref } from 'vue'
import type { QueryParamDef } from './useListQueryState'
import { useSearchDebounce } from './useSearchDebounce'

/**
 * Owner, 2026-12-07: a document list found by the articles on its lines, as the Movements list is (`productSearch`):
 * the Products list's search, so every word must match and a short word starts a word (`config/search-text`). The
 * field is `ProductFilterField`; the list sends `productSearch` and keeps it in the querystring as `product` (FR-05).
 *
 * Owner, 2026-12-08: "category should be matched only via the category DDL". The typed search matches no category,
 * so the category is a choice of its own: `ProductCategoryFilterField` beside the field. The list sends
 * `productCategory` (an article's category by its name, as the Products list's category filter matches it) and keeps
 * it as `pcategory`, the Movements list's key. With both, one article on a line must satisfy both.
 */
export function useProductFilter() {
  const { search: productSearch, debouncedSearch: debouncedProductSearch } = useSearchDebounce()
  /** The category's name; null is every category. */
  const productCategory = ref<string | null>(null)
  const productQueryParam: QueryParamDef = { key: 'product', ref: productSearch, mirror: debouncedProductSearch }
  const productCategoryQueryParam: QueryParamDef = { key: 'pcategory', ref: productCategory }
  /** Whether the articles narrow the list: an empty answer is then "no matches", not "nothing here yet". */
  const productFilterActive = computed(() => !!debouncedProductSearch.value.trim() || !!productCategory.value)
  /** Adds the search and the category to a list's request, each when there is one. */
  function withProductSearch<T extends Record<string, unknown>>(params: T): T {
    const text = debouncedProductSearch.value.trim()
    const category = productCategory.value
    if (!text && !category) return params
    return { ...params, ...(text ? { productSearch: text } : {}), ...(category ? { productCategory: category } : {}) }
  }
  return {
    productSearch, debouncedProductSearch, productCategory,
    productQueryParam, productCategoryQueryParam, productFilterActive, withProductSearch,
  }
}
