import type { QueryParamDef } from './useListQueryState'
import { useSearchDebounce } from './useSearchDebounce'

/**
 * Owner, 2026-12-07: a document list found by the articles on its lines, as the Movements list is (`productSearch`):
 * the Products list's search, so every word must match and a short word starts a word (`config/search-text`). The
 * field is `ProductFilterField`; the list sends `productSearch` and keeps it in the querystring as `product` (FR-05).
 */
export function useProductFilter() {
  const { search: productSearch, debouncedSearch: debouncedProductSearch } = useSearchDebounce()
  const productQueryParam: QueryParamDef = { key: 'product', ref: productSearch, mirror: debouncedProductSearch }
  /** Adds the search to a list's request, when there is one. */
  function withProductSearch<T extends Record<string, unknown>>(params: T): T {
    const text = debouncedProductSearch.value.trim()
    return text ? { ...params, productSearch: text } : params
  }
  return { productSearch, debouncedProductSearch, productQueryParam, withProductSearch }
}
