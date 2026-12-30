import { PRICED_LINES_PER_REQUEST } from 'config/stock-lines'
import { askedTogether, pricedLineText } from 'ui-shared/composables/asked-together'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { orgPath } from './org-path'
import type { PriceStep } from './documents'

/** `api/src/warehouse/controllers/pricing.controller.ts`, `/org/:orgId/pricing`: a line's price, and the last ones. */
const BASE = '/pricing'

/** The query of `GET /resolve`: the article, for whom, how many. */
export interface PriceResolveParams {
  productId: string
  contactId?: string
  /** As text: the route reads `Number(quantity)`. */
  quantity?: string
}

/**
 * `services/biz/pricing.service.ts#PriceResolution`, through `redactResolution`: the price the chain ends on, and its
 * steps. A role that does not see a price level is not told its step (FR-27.11.C.6).
 */
export interface PriceResolution {
  finalPrice: number
  steps: PriceStep[]
}

const lineText = (p: PriceResolveParams) => pricedLineText(p.productId, Number(p.quantity) || undefined)

/** A line's price; null when its article is gone. The lines asked about in one moment go in one request (#1833). */
export const resolvePrice = askedTogether<PriceResolveParams, PriceResolution | null>({
  key: p => (lineText(p) ? `${orgPath('')}|${p.contactId ?? ''}` : JSON.stringify(p)),
  most: PRICED_LINES_PER_REQUEST,
  async send(asked) {
    const lines = asked.map(lineText)
    if (asked.length < 2 || lines.includes(null)) {
      return Promise.all(asked.map(async params => (await httpClient.get(orgPath(`${BASE}/resolve`), { params })).data))
    }
    const { contactId } = asked[0]
    const { data } = await httpClient.get(orgPath(`${BASE}/resolve/for-lines`), { params: { lines: lines.join(','), ...(contactId ? { contactId } : {}) } })
    return data.lines
  },
})

/** The query of `GET /last-prices`. */
export interface LastPricesParams {
  contactId: string
  /** Ids, comma-separated. */
  productIds: string
  currency?: string
  /** The document being edited: its own lines are not its last price. */
  excludeId?: string
}

/** The last price the customer paid for an article, and the document it was on. */
export interface LastPrice {
  price: number
  invoiceId: string
  invoiceNumber: string
  /** ISO text on the wire. */
  issueDate: string
  currency: string
}

/** By article id; an article never sold to the customer is not named. */
export async function getLastPrices(params: LastPricesParams): Promise<{ prices: Record<string, LastPrice> }> {
  const { data } = await httpClient.get(orgPath(`${BASE}/last-prices`), { params })
  return data
}
