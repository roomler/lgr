import { logger } from '../../logger/logger.js'
import { retakeDocumentPrices } from '../movement-prices.service.js'
import { applyLinkedBillPrices, isReceiptLinked } from '../receipt-bill.service.js'

/**
 * A bill made from goods receipts, received (`/receive`) or issued (`/send`): it carries its prices to the articles of
 * the receipts it was made from (`receipt-bill.service#applyLinkedBillPrices`), and THEN those receipts take their
 * articles' prices again (`movement-prices.service#retakeDocumentPrices`, owner 2026-12-10: a save of the document
 * that holds a movement takes them again). In that order, so a level the carry ever writes is the one they keep.
 *
 * The receipts were booked before the bill, so they hold the prices of their booking: this brings them to the prices
 * of the bill's receive, and writes nothing where those are the same. A failure of the re-take is logged and put
 * right by the bill's next save: the bill is received either way.
 */
export async function carryLinkedBillPrices(orgId: string, bill: any, userId: string): Promise<string[]> {
  const repriced = await applyLinkedBillPrices(orgId, bill, userId)
  if (isReceiptLinked(bill)) {
    await retakeDocumentPrices(orgId, bill, userId)
      .catch(e => logger.warn({ orgId, documentId: String(bill?._id ?? bill?.id ?? ''), err: e?.message }, 'movement-prices: the receipts kept the prices they had'))
  }
  return repriced
}
