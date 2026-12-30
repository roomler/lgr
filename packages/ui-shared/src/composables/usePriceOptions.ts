import { priceRefused } from './price-lookups'
import { formatNumber } from '../format/format'
import { PRICE_DECIMALS, PRICE_MIN_DECIMALS } from 'config/price-precision'
import { tierLabel, type TierLabelForm } from 'config/price-tiers'
import { httpClient } from './useHttpClient'

export interface PriceOption {
  key: string
  name: string
  price: number
  /**
   * `customer`: FR-27.11.C.6, the customer's own price at a level the role does not see. `cost`: a cost figure a
   * screen offers of its own (a stock movement's average cost or purchase price), named already in the UI's language;
   * the server never sends one.
   */
  type: 'base' | 'tag' | 'contact' | 'category' | 'tier' | 'customer' | 'cost'
}

export interface PriceOptionsResult {
  options: PriceOption[]
  resolvedKey: string
  /** The server did not answer. */
  failed?: boolean
}

export async function fetchPriceOptions(
  orgUrl: string,
  productId: string,
  contactId?: string,
  quantity?: number,
  all = false,
  signal?: AbortSignal,
): Promise<PriceOptionsResult> {
  try {
    const params: Record<string, string> = { productId }
    if (contactId) params.contactId = contactId
    if (quantity) params.quantity = String(quantity)
    if (all) params.all = 'true'
    const { data } = await httpClient.get(`${orgUrl}/pricing/options`, { params, signal })
    return data
  } catch (e) {
    return { options: [], resolvedKey: '', failed: !priceRefused(e) }
  }
}

/**
 * The name to show for an option. The server names the base option "Selling price" in English
 * whatever the UI language; tier, tag and custom prices carry the names users gave them.
 *
 * A tier slot is drawn by its label in `locale` (`config/price-tiers`: „Доставна цена" reads „Цена с ТО"). The
 * option's own `name` stays the stored one: it is what a chosen price is recorded under (a line's price trail) and
 * what the server's access rules read.
 */
export function priceOptionLabel(option: Pick<PriceOption, 'name' | 'type'>, t: (key: string) => string, locale?: string): string {
  if (option.type === 'base') return t('warehouse.sellingPrice')
  // FR-27.11.C.6: never the level's name; the server sends none.
  if (option.type === 'customer') return t('pricing.customerPrice')
  return option.type === 'tier' ? tierLabel(option.name, locale) : option.name
}

/** A stored price-trail step's label (`priceExplanation`) as a person reads it: a tier step by its slot's label. */
export function priceStepLabel(step: { type?: string; label?: string }, locale?: string, form: TierLabelForm = 'long'): string {
  return step.type === 'tier' ? tierLabel(step.label, locale, form) : String(step.label ?? '')
}

/** An offered price and its name: the price as every price is shown, four decimals at least (D-5: `12.5000`, `0.0071`). */
export function formatPriceItem(option: PriceOption, currency?: string): string {
  const price = formatNumber(option.price, { minDecimals: PRICE_MIN_DECIMALS, maxDecimals: PRICE_DECIMALS, grouping: false })
  return `${price} — ${option.name}`
}
