import { priceRefused } from './price-lookups'
import { formatNumber } from '../format/format'
import { PRICE_DECIMALS, PRICE_MIN_DECIMALS } from 'config/price-precision'
import { tierLabel, type TierLabelForm } from 'config/price-tiers'
import { PRICED_LINES_PER_REQUEST } from 'config/stock-lines'
import { httpClient } from './useHttpClient'
import { askedTogether, pricedLineText } from './asked-together'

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

interface OptionsQuestion { orgUrl: string; productId: string; contactId?: string; quantity?: number; all: boolean; signal?: AbortSignal }
const noOptions = (): PriceOptionsResult => ({ options: [], resolvedKey: '' })

/** The options of the lines asked about in one moment, in one request (#1833). */
const askOptions = askedTogether<OptionsQuestion, PriceOptionsResult>({
  // One the route for many lines cannot carry shares its key with nothing but its like.
  key: q => (pricedLineText(q.productId, q.quantity) ? [q.orgUrl, q.contactId ?? '', q.all].join('|') : `${q.productId}|${q.quantity}|${q.contactId}|${q.all}`),
  most: PRICED_LINES_PER_REQUEST,
  async send(questions) {
    const wanted = questions.filter(q => !q.signal?.aborted)
    const [{ orgUrl, contactId, all }] = questions
    const params: Record<string, string> = {}
    if (contactId) params.contactId = contactId
    if (all) params.all = 'true'
    const lines = wanted.map(q => pricedLineText(q.productId, q.quantity))
    if (wanted.length < 2 || lines.includes(null)) {
      const answers = new Map(await Promise.all(wanted.map(async (q) => {
        try {
          const { data } = await httpClient.get(`${orgUrl}/pricing/options`, { params: { productId: q.productId, ...params, ...(q.quantity ? { quantity: String(q.quantity) } : {}) }, signal: q.signal })
          return [q, data as PriceOptionsResult] as const
        } catch (e) {
          // One taken back is no refusal of the others.
          if (q.signal?.aborted) return [q, noOptions()] as const
          throw e
        }
      })))
      return questions.map(q => answers.get(q) ?? noOptions())
    }
    const { data } = await httpClient.get(`${orgUrl}/pricing/options/for-lines`, { params: { lines: lines.join(','), ...params } })
    // An article that is gone is null here and a refusal alone: no answer, either way (#1898).
    return questions.map(q => data.lines[wanted.indexOf(q)] ?? { ...noOptions(), failed: !q.signal?.aborted })
  },
})

export async function fetchPriceOptions(
  orgUrl: string,
  productId: string,
  contactId?: string,
  quantity?: number,
  all = false,
  signal?: AbortSignal,
): Promise<PriceOptionsResult> {
  try {
    return await askOptions({ orgUrl, productId, contactId, quantity, all, signal })
  } catch (e) {
    return { ...noOptions(), failed: !priceRefused(e) }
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
