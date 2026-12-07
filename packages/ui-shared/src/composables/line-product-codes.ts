import { ref, watch } from 'vue'
import { productsForSeed } from './gr-product-update'

/**
 * The article's codes in a line grid (2026-12-07): the code the previous system knew it by and its customs tariff code,
 * two optional columns of every line grid (`PRODUCT_CODE_COLUMNS`: the invoicing documents, the stock movement, the
 * supplier and the customer order).
 *
 * A line stores neither. A cell shows the article's CURRENT code, blank on a line without an article or for an article
 * without one. The codes are known from the article a pick hands over (`remember`), and for every other line (a loaded
 * document, a copy, an import) read by id, a batch of ids at a time (`productsForSeed`) — and only while a code column
 * is shown: a grid without one reads nothing it did not read before.
 */
export const PRODUCT_CODE_KEYS = ['code', 'tariffCode'] as const
export type ProductCodeKey = (typeof PRODUCT_CODE_KEYS)[number]

export function isProductCodeKey(key: string): key is ProductCodeKey {
  return (PRODUCT_CODE_KEYS as readonly string[]).includes(key)
}

type Codes = Partial<Record<ProductCodeKey, string>>

/** An article's codes, as the article answers them (absent when it has none). */
export function productCodesOf(product: any): Codes {
  const out: Codes = {}
  for (const key of PRODUCT_CODE_KEYS) {
    const value = product?.[key]
    if (typeof value === 'string' && value.trim()) out[key] = value.trim()
  }
  return out
}

export interface UseLineProductCodesOpts {
  /** The article of each line of the grid: an id, or nothing for a line without one. */
  productIds: () => readonly unknown[]
  /** Whether a code column is shown. Nothing is read while none is. */
  enabled: () => boolean
  /** These articles, by id (the module's `GET /warehouse/product?ids=`): one request per batch, never one per line. */
  read: (ids: string[]) => Promise<any[]>
}

export function useLineProductCodes(opts: UseLineProductCodesOpts) {
  /** The codes of every article read or picked, by id. An article read without a code is in it, with none. */
  const known = ref<Record<string, Codes>>({})
  /** Ids being read: a line added meanwhile does not ask for them again. */
  const reading = new Set<string>()

  /** An article a pick hands over: its codes are known without a read. */
  function remember(product: any) {
    const id = String(product?._id ?? product?.id ?? '')
    if (id) known.value = { ...known.value, [id]: productCodesOf(product) }
  }

  /** The code the line's article has now; blank without an article, or for an article without one. */
  function codeOf(productId: unknown, key: ProductCodeKey): string {
    return productId ? known.value[String(productId)]?.[key] ?? '' : ''
  }

  async function readMissing() {
    if (!opts.enabled()) return
    const ids = [...new Set(opts.productIds().filter(Boolean).map(String))]
      .filter((id) => !(id in known.value) && !reading.has(id))
    if (!ids.length) return
    for (const id of ids) reading.add(id)
    const products = await productsForSeed(opts.read, ids)
    const next = { ...known.value }
    for (const [id, product] of products) if (!(id in next)) next[id] = productCodesOf(product)
    known.value = next
    // An article the read did not return (a batch that failed) stays blank, and is asked for again with the next change.
    for (const id of ids) reading.delete(id)
  }

  watch(
    () => `${opts.enabled()}|${opts.productIds().filter(Boolean).map(String).join(',')}`,
    () => { void readMissing() },
    { immediate: true },
  )

  return { codeOf, remember }
}
