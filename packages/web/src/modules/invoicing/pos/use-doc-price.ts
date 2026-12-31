import { onBeforeUnmount, ref, toRaw, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { priceAsked } from 'ui-shared/composables/price-lookups'
import { fetchPriceOptions, priceOptionLabel, type PriceOption } from 'ui-shared/composables/usePriceOptions'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import type { TillCartLine as CartItem } from './till-sale'

// ── #145: choosing a price, per line or for the whole document ────────────────────────────
//
// The options are the product's own named prices (`/pricing/options?all=true`: the selling price
// and every „Цена N" tier). POS prices are NET, like those prices, so a chosen price drops
// straight into `unitPrice`; the fiscal receipt adds VAT as it does for any line.

/** The till's prices by name, per line and for the whole cart. `frozen`: a sale is on its way, and its lines hold still. */
export function useDocPrice(page: { cart: Ref<CartItem[]>; frozen: Ref<boolean>; orgUrl: () => string }) {
  const { t, locale } = useI18n()
  const { showSnackbar } = useSnackbar()

  /** The selling price is the one option with no name of its own; tiers match by name. */
  const BASE_PRICE = '__base__'
  const priceCache = new Map<string, PriceOption[]>()
  async function optionsFor(productId: string): Promise<PriceOption[]> {
    if (!priceCache.has(productId)) {
      const res = await fetchPriceOptions(page.orgUrl(), productId, undefined, 1, true)
      if (res.failed) throw new Error('no answer') // never kept as "no such price"
      priceCache.set(productId, res.options || [])
    }
    return priceCache.get(productId)!
  }
  function optionValue(o: PriceOption) { return o.type === 'base' ? BASE_PRICE : o.name }

  function onLinePriceSelected(idx: number, opt: PriceOption) {
    const line = page.cart.value[idx]
    if (!line || page.frozen.value) return
    pricePicks.set(toRaw(line), (pricePicks.get(toRaw(line)) ?? 0) + 1)
    putPrice(line, opt)
  }
  /** How often the cashier picked a line's own price: a price for the whole document asked for before leaves it (#1892). */
  const pricePicks = new WeakMap<object, number>()
  function putPrice(line: CartItem, opt: PriceOption) {
    line.unitPrice = opt.price
    line.priceName = opt.type === 'base' ? undefined : opt.name
  }

  const docPriceName = ref<string | null>(null)
  // The page is left: nobody waits for its prices any more, and one that failed is no word for the next page's Save.
  onBeforeUnmount(() => { docPriceName.value = null })
  const docPriceLoading = ref(false)
  const docPriceItems = ref<{ title: string; value: string }[]>([])

  /** Every price name any line in the cart has — the choices for the whole document. */
  async function loadDocPriceNames() {
    docPriceLoading.value = true
    try {
      const seen = new Map<string, string>()
      for (const line of page.cart.value) {
        // No answer: its names are missing from the list, and the next opening asks again.
        const options = await optionsFor(line.productId).catch((): PriceOption[] => { /* said by the request itself */ return [] })
        for (const o of options) {
          const v = optionValue(o)
          if (!seen.has(v)) seen.set(v, priceOptionLabel(o, t, locale.value))
        }
      }
      docPriceItems.value = [...seen].map(([value, title]) => ({ value, title }))
    } finally {
      docPriceLoading.value = false
    }
  }

  /**
   * Put a line on the price called `name`. Returns false when the product has no such price. ⚠ The line itself, never its
   * place: a line removed while the prices loaded put this one's price on the article under it (#1892). A line that is
   * gone, sold or given its own price meanwhile is left, and so is every line once another price was chosen. "Complete sale"
   * waits for it (#1897); undefined when no answer came.
   */
  function applyNamedPrice(line: CartItem, name: string): Promise<boolean | undefined> {
    const picks = pricePicks.get(toRaw(line))
    const wanted = () => docPriceName.value === name && page.cart.value.includes(line) && pricePicks.get(toRaw(line)) === picks
    return priceAsked(async () => {
      const opt = (await optionsFor(line.productId)).find(o => optionValue(o) === name)
      if (page.frozen.value || !wanted()) return true
      if (!opt) return false
      putPrice(line, opt)
      return true
    }, wanted)
  }

  async function applyDocPrice(name: string | null) {
    if (!name) return // cleared: lines keep the prices they have
    // All asked for at once: asked in turn, a sale pressed between two of them would not know of the second.
    const missing = (await Promise.all(page.cart.value.map(line => applyNamedPrice(line, name)))).filter(had => had === false).length
    // ⚠ Say so rather than leave a mixed basket looking uniform.
    if (missing) showSnackbar(t('pos.priceForAllMissing', { count: missing }), 'warning')
  }

  return { docPriceName, docPriceLoading, docPriceItems, loadDocPriceNames, applyNamedPrice, applyDocPrice, onLinePriceSelected }
}
