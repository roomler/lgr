import { httpClient } from 'ui-shared/composables/useHttpClient'
import type { PriceUpdateKey } from 'config/price-update'
import { orgPath } from './org-path'

/**
 * #1224: the body of `POST /warehouse/bulk-pricing/update` (`api/src/warehouse/controllers/bulk-pricing.controller.ts`),
 * as its schema declares it. Which articles: the ticked ones (`productIds`) and the list's filter (`filter`, every
 * article it matches on every page), the union, exactly as the export and the order dialogs send a selection. Which
 * prices: each with its percentage, negative to lower it.
 */
export interface UpdatePricesBody {
  productIds?: string[]
  filter?: Record<string, string>
  prices: Array<{ key: PriceUpdateKey; percent: number }>
  /** Count what would change, and change nothing. */
  dryRun?: boolean
}

/** `services/biz/bulk-pricing.service.ts#PriceUpdateResult`, as the route answers it. */
export interface UpdatePricesResult {
  dryRun: boolean
  /** How many articles the choice names. */
  matched: number
  productsUpdated: number
  pricesAdjusted: number
  /** Articles saved by someone else while the run wrote: left as they are. */
  skipped: number
}

/**
 * #1231: a confirmed run goes with its `Idempotency-Key` (`product-price-update#createRunKeys`), so a request repeated
 * under it is that run, answered with its outcome, never a second one. A dry run takes none.
 */
export async function updatePrices(body: UpdatePricesBody, idempotencyKey?: string): Promise<UpdatePricesResult> {
  const { data } = await httpClient.post(
    orgPath('/warehouse/bulk-pricing/update'),
    body,
    idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined,
  )
  return data
}
