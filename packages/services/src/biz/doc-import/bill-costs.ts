/**
 * #1580: goods of a bill that would come in at a cost of 0, and so pull their article's average down. The bill keeps its
 * figures: what it charges is the supplier's to say. What its goods are booked at is `invoicing.service#receiptCostOf`.
 */
import { getRepos } from '../../context.js'
import { stockTrackedIds } from '../invoicing.service.js'
import { costsAt } from '../warehouse.service.js'
import { freeLineWarning, noCostWarning } from './line-cost.js'
import type { MappedInvoiceLine } from './types.js'

/**
 * What the review asks of them, once per article: that nobody states a cost (the document prints no price, and the article
 * has neither an average in that warehouse nor a purchase price), or that the document says the line is free. Each holds the
 * bill back from the pre-selection. An article that keeps no stock is asked nothing. `booked`: the goods are in already.
 */
export async function billCostWarnings(orgId: string, lines: MappedInvoiceLine[], booked = false): Promise<string[]> {
  const open = lines.filter(l => l.productId && l.quantity > 0 && !l.unitPrice)
  if (!open.length) return []
  const tracked = await stockTrackedIds(orgId, open)
  const warnings = new Map<string, string>()
  for (const l of open) {
    if (!tracked.has(l.productId!) || warnings.has(l.productId!)) continue
    const text = l.sourceText ?? l.description
    if (!l.priceUnstated) warnings.set(l.productId!, freeLineWarning(text, booked))
    else if (!(await costsAt(orgId, l.warehouseId ? [l.warehouseId] : [], [l.productId], getRepos())).size) warnings.set(l.productId!, noCostWarning(text, booked))
  }
  return [...warnings.values()]
}
