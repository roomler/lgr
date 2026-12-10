import type { Grant } from 'config/access'
import {
  MAX_STOCK_RECEIPT_LEVELS,
  stockReceiptLevelsFor,
  type StockReceiptLevelsAbsent,
  type StockReceiptLevelsAnswer,
  type StockReceiptLevelsAsk,
  type StockReceiptPriceLevel,
} from 'config/stock-receipt-price'
import type { StockMovementData } from 'reporting/pdf/stock-movement.pdf'
import { bookedReceipts, isSupplierBill, RELEASED_BILL_STATUSES } from './bill-stock-receipt.service.js'
import { renderStockMovementSheets, stockMovementDocumentData, stockMovementFileStem, stockMovementOf } from './stock-movement-document.service.js'

/**
 * „Print Stock Movement" (owner, 2026-12-10): ONE printed document per movement, the stock movement document
 * (`reporting/pdf/stock-movement.pdf`), for every type and status, with none or several prices in an order
 * (`config/stock-receipt-price`), as each route answers it:
 *
 *   - `GET /warehouse/movement/:id/export`: the movement's document, for whoever may read the movement. A request that
 *     names no price prints none, the sheet it always was. Each level asked for is the role's to see (FR-27.11), and
 *     `booked`, the line's own price, a cost figure, asks `products.costs` (S-39);
 *   - `GET /warehouse/movement/:id/stock-receipt`: the same, for a tab of the SPA left open across the release, which
 *     prints the default level when it names none, as it did. It refuses no movement any more: the stock receipt it
 *     printed until 2026-12-10 refused a dispatch, a write-off, a draft and goods taken back
 *     (`not_a_stock_receipt`, `stock_receipt_voided`, `no_goods_received`), and the movement document prints any;
 *   - `GET /invoicing/export/:id?doc=stock_receipt`: a supplier bill's booked receipts, each its own document on its own
 *     page, the same as that movement's own print but for `booked`, which is the bill's price and asks nothing more
 *     than the print itself. Named `<movement number>.pdf` for one receipt, `<bill number>-SM.pdf` for several.
 */

/** What a print answers: the file, or the status and body of its refusal. */
export type StockMovementPrint =
  | { ok: true; buffer: Buffer<ArrayBuffer>; filename: string }
  | { ok: false; status: 403 | 404 | 422 | 503; body: Record<string, unknown> }

/** What a print request asks of the sheet: its levels (`config/stock-receipt-price`), and the language. */
export type StockMovementPrintQuery = StockReceiptLevelsAsk & { locale?: unknown }

/** The refusal of the levels asked for, as every print route says it (`stockReceiptLevelsFor`). */
function levelRefusal(answer: Exclude<StockReceiptLevelsAnswer, { levels: StockReceiptPriceLevel[] }>): StockMovementPrint {
  const refused = (message: string): StockMovementPrint => ({ ok: false, status: 422, body: { code: answer.refused, message } })
  switch (answer.refused) {
    case 'unknown_price_level': return refused(`Unknown price level: ${answer.asked.slice(0, 80)}`)
    case 'duplicate_price_level': return refused(`A price level is asked for twice: ${answer.asked.slice(0, 80)}`)
    case 'too_many_price_levels': return refused(`At most ${MAX_STOCK_RECEIPT_LEVELS} price levels: every level once.`)
    case 'conflicting_price_levels': return refused('Ask for priceLevel or for priceLevels, not both.')
    case 'capability_required': {
      const message = answer.capabilities.length > 1 ? 'Your role does not see these price levels.' : 'Your role does not see this price level.'
      return { ok: false, status: 403, body: { code: 'capability_required', capabilities: answer.capabilities, message } }
    }
  }
}

const localeOf = (query: StockMovementPrintQuery) => String(query.locale || 'en')

/** The sheets as one PDF named `filename`, or the renderer's 503. */
async function printed(sheets: StockMovementData[], filename: string): Promise<StockMovementPrint> {
  const rendered = await renderStockMovementSheets(sheets)
  if (!rendered.ok) return { ok: false, status: 503, body: { message: rendered.message, ...(rendered.detail ? { detail: rendered.detail } : {}) } }
  return { ok: true, buffer: rendered.buffer, filename }
}

/**
 * A movement's „Print Stock Movement", as `GET /warehouse/movement/:id/export` (`absent: 'none'`) and its alias
 * `/stock-receipt` (`absent: 'default'`) answer it, once the session may read the movement: 404 when the org has no
 * such movement, the levels' refusals, else `<movement number>.pdf`. `grant` also decides whether the sheet names the
 * document that booked the movement (`stockMovementDocumentData`).
 */
export async function movementPrint(
  orgId: string,
  grant: Grant | null | undefined,
  movementId: string,
  query: StockMovementPrintQuery,
  absent: StockReceiptLevelsAbsent,
): Promise<StockMovementPrint> {
  const movement = await stockMovementOf(orgId, movementId)
  if (!movement) return { ok: false, status: 404, body: { message: 'Stock movement not found' } }
  const answer = stockReceiptLevelsFor(grant, query, 'movement', absent)
  if ('refused' in answer) return levelRefusal(answer)
  try {
    const sheet = await stockMovementDocumentData(orgId, movement, { locale: localeOf(query), levels: answer.levels, session: { grant } })
    return printed([sheet], `${stockMovementFileStem(movement.movementNumber, 'stock-movement')}.pdf`)
  } catch (e: any) {
    return { ok: false, status: 503, body: { message: 'PDF export is temporarily unavailable. Please retry.', detail: e?.message?.slice(0, 300) } }
  }
}

/**
 * The documents of the receipts `bill` booked, one per receipt, oldest first, at `levels`: each the receipt's own
 * document, with the bill's row and its creator as the receiver. `null` when it booked no goods. Exported for the flow
 * test, which reads what the pages are rendered from without launching Chromium.
 */
export async function billStockMovementsData(
  orgId: string,
  bill: any,
  locale: string,
  levels: StockReceiptPriceLevel[],
  grant?: Grant | null,
): Promise<{ movements: any[]; sheets: StockMovementData[] } | null> {
  const movements = await bookedReceipts(orgId, bill, { whole: true })
  if (!movements.length) return null
  const sheets = await Promise.all(movements.map((m) => stockMovementDocumentData(orgId, m, { locale, levels, session: { grant, document: bill } })))
  return { movements, sheets }
}

/**
 * A supplier bill's „Print Stock Movement", as `GET /invoicing/export/:id?doc=stock_receipt` answers it once the
 * caller may export and read the bill: the levels asked for (a request that names none prints the default level, as
 * a client of before 2026-12-10 expects; `priceLevels=` sent empty prints none), their refusals, and the PDF.
 */
export async function billMovementsPrint(
  orgId: string,
  grant: Grant | null | undefined,
  bill: any,
  query: StockMovementPrintQuery,
): Promise<StockMovementPrint> {
  if (!isSupplierBill(bill)) {
    return { ok: false, status: 422, body: { code: 'not_a_bill', message: 'A stock receipt is printed from a supplier bill' } }
  }
  if (RELEASED_BILL_STATUSES.includes(bill.status)) {
    return { ok: false, status: 422, body: { code: 'bill_voided', message: `${bill.invoiceNumber} is voided — the goods it booked are no longer its own` } }
  }
  // FR-27.11: a level the caller's role does not see is refused here, whatever the dialog offered.
  const answer = stockReceiptLevelsFor(grant, query, 'bill', 'default')
  if ('refused' in answer) return levelRefusal(answer)
  const data = await billStockMovementsData(orgId, bill, localeOf(query), answer.levels, grant)
  if (!data) {
    return { ok: false, status: 404, body: { code: 'no_goods_booked', message: `${bill.invoiceNumber} has booked no goods — a stock receipt prints once they are received` } }
  }
  const [only] = data.movements
  const filename = data.movements.length === 1
    ? `${stockMovementFileStem(only.movementNumber, 'stock-movement')}.pdf`
    : `${stockMovementFileStem(bill.invoiceNumber, 'bill')}-SM.pdf`
  return printed(data.sheets, filename)
}
