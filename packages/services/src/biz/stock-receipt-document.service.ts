import { Invoice, Org, StockMovement, Warehouse } from 'db/models'
import type { Grant } from 'config/access'
import { MAX_STOCK_RECEIPT_LEVELS, stockReceiptLevelsFor, type StockReceiptLevelsAnswer, type StockReceiptLevelsAsk, type StockReceiptPriceLevel } from 'config/stock-receipt-price'
import { sideIsExternal } from 'config/external-warehouse'
import { generateStockReceiptPDF, type StockReceiptData } from 'reporting/pdf/stock-receipt.pdf'
import { billStockReceiptSections, isSupplierBill, RELEASED_BILL_STATUSES, stockReceiptCurrency, stockReceiptSections } from './bill-stock-receipt.service.js'
import { idText, personNameOf } from './creator-name.js'
import { getOrgLogoDataUri } from './org-logo.service.js'
import { orgFooterLine } from './org-footer-line.js'

/**
 * „Складова разписка" as a printed document (`reporting/pdf/stock-receipt.pdf`): what the goods that came into a
 * warehouse were, priced at the level the person printing chose (`config/stock-receipt-price`).
 *
 * Printed from a supplier bill (`GET /invoicing/export/:id?doc=stock_receipt`), one section per receipt it booked;
 * or, since 2026-12-07 (owner), from a movement (`GET /warehouse/movement/:id/stock-receipt`). A movement a bill
 * booked prints that bill's receipt, the same bytes under the same name; any other movement that brought goods into
 * one of our warehouses prints its own, one section in the same layout.
 *
 * „Приел" is who received the goods, by the name they carry now (`creator-name`): the bill's creator on a bill's
 * receipt, the movement's on a movement's own.
 */

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

async function letterhead(orgId: string) {
  const org: any = await Org.findById(orgId).lean().exec()
  return {
    org,
    footerText: orgFooterLine(org),
    // Same letterhead the invoice form prints; the generator falls back to the bundled asset.
    logo: (await getOrgLogoDataUri(orgId)) ?? org?.logo,
  }
}

/**
 * The stock receipt of `bill`: one section per receipt it booked, the bill named by OUR number
 * and date (no supplier block, no supplier invoice number), its lines priced at each of `levels`, in
 * their order (`config/stock-receipt-price`). `null` when it booked no goods.
 *
 * Exported for the flow test, which reads what the page is rendered from without launching Chromium.
 */
export async function buildStockReceiptData(orgId: string, bill: any, locale: string, levels: StockReceiptPriceLevel[]): Promise<StockReceiptData | null> {
  const sections = await billStockReceiptSections(orgId, bill, levels)
  if (!sections.length) return null
  const [{ org, footerText, logo }, receivedBy] = await Promise.all([letterhead(orgId), personNameOf(orgId, bill.createdBy)])
  return {
    sections,
    bill: { number: bill.invoiceNumber, date: bill.issueDate, draft: bill.status === 'draft' },
    receivedBy,
    prices: levels,
    currencies: levels.map((level) => stockReceiptCurrency(bill, org?.settings?.baseCurrency, level)),
    footerText,
    logo,
    locale,
  }
}

/** Why a movement prints no stock receipt of its own: the route's status, the code the screens word, and a sentence. */
export interface MovementStockReceiptRefusal {
  status: 422
  code: 'stock_receipt_voided' | 'not_a_stock_receipt' | 'no_goods_received'
  message: string
}

/** A line that brought goods in: a positive quantity (an adjustment into a warehouse may take some away). */
const receivesGoods = (l: any) => num(l?.quantity) > 0

const OBJECT_ID = /^[0-9a-f]{24}$/i

/**
 * The movement `GET /warehouse/movement/:id/stock-receipt` prints, read in its org, with the supplier bill that
 * booked it when one did (a receipt whose `invoiceId` names a bill of the same org). `null` when the org has no
 * such movement. The caller decides what the session is told of the bill (#493).
 */
export async function movementStockReceiptSubject(
  orgId: string,
  movementId: string,
): Promise<{ movement: Record<string, any>; bill: Record<string, any> | null } | null> {
  const movement = OBJECT_ID.test(movementId)
    ? await StockMovement.findOne({ _id: movementId, orgId }).lean<Record<string, any>>().exec()
    : null
  if (!movement) return null
  const billId = movement.type === 'receipt' ? idText(movement.invoiceId) : ''
  const found = OBJECT_ID.test(billId) ? await Invoice.findOne({ _id: billId, orgId }).lean<Record<string, any>>().exec() : null
  return { movement, bill: found && isSupplierBill(found) ? found : null }
}

/**
 * Whether `movement` prints a stock receipt, or why not. `bill` is the supplier bill that booked it, when one did.
 *
 *   - Its goods were taken back: the movement was cancelled or reverted (`reversedBy`, a Files rollback or a revert),
 *     or the bill that booked it was voided, which reversed them.
 *   - It brought nothing into a warehouse of ours: a draft (nothing is booked yet), a record of goods another movement
 *     moved (`recordOnly`), or a movement with no stock To side once booked (a dispatch, a write-off, goods sent to an
 *     external warehouse, whose id a booked movement keeps apart in `externalToWarehouseId`).
 *   - No line received a quantity.
 */
export function movementStockReceiptRefusal(movement: any, bill?: any): MovementStockReceiptRefusal | null {
  if (movement?.status === 'cancelled' || movement?.reversedBy || (bill && RELEASED_BILL_STATUSES.includes(bill.status))) {
    return { status: 422, code: 'stock_receipt_voided', message: 'The goods of this movement were taken back: it prints no stock receipt.' }
  }
  if (movement?.status !== 'completed' || movement?.recordOnly || !movement?.toWarehouseId) {
    return {
      status: 422,
      code: 'not_a_stock_receipt',
      message: 'A stock receipt prints the goods a booked movement brought into one of our warehouses; this one brought none in.',
    }
  }
  if (!(movement.lines || []).some(receivesGoods)) {
    return { status: 422, code: 'no_goods_received', message: 'This movement received no quantity into the warehouse: there is nothing to print.' }
  }
  return null
}

/**
 * The stock receipt of a movement no bill booked: one section, the goods it brought into its To warehouse, the
 * lines that received a quantity, priced at each of `levels` (`booked` is each line's own cost: the route asks the
 * cost figures for it). A transfer names the warehouse the goods came from. `null` when it received nothing.
 */
export async function buildMovementStockReceiptData(orgId: string, movement: any, locale: string, levels: StockReceiptPriceLevel[]): Promise<StockReceiptData | null> {
  const lines = (movement.lines || []).filter(receivesGoods)
  if (!lines.length) return null
  const fromId = idText(movement.fromWarehouseId) || idText(movement.externalFromWarehouseId)
  const [sections, { org, footerText, logo }, receivedBy, source] = await Promise.all([
    stockReceiptSections(orgId, [{ ...movement, lines }], levels, { keepLine: () => true }),
    letterhead(orgId),
    personNameOf(orgId, movement.createdBy),
    /^[0-9a-f]{24}$/i.test(fromId)
      ? Warehouse.findOne({ _id: fromId, orgId }, { name: 1, isExternal: 1 }).lean<{ name?: string; isExternal?: boolean }>().exec()
      : null,
  ])
  return {
    sections,
    ...(source?.name
      ? { from: { name: String(source.name), external: sideIsExternal(movement, movement.fromWarehouseId, movement.externalFromWarehouseId, !!source.isExternal) } }
      : {}),
    receivedBy,
    prices: levels,
    // A level is the catalogue's figure and a booked cost the valuation's: both in the org's currency.
    currencies: levels.map(() => org?.settings?.baseCurrency || ''),
    footerText,
    logo,
    locale,
  }
}

export type StockReceiptPdfResult =
  | { ok: true; buffer: Buffer<ArrayBuffer>; filename: string }
  | { ok: false; status: 503; body: { message: string; detail?: string } }

/** The sheet of `data` as a PDF named `filename`: one function for a bill's print and a movement's. */
export async function renderStockReceiptPdf(data: StockReceiptData, filename: string): Promise<StockReceiptPdfResult> {
  try {
    const buffer = await generateStockReceiptPDF(data)
    if (!buffer) return { ok: false, status: 503, body: { message: 'PDF renderer unavailable' } }
    return { ok: true, buffer, filename }
  } catch (e: any) {
    return { ok: false, status: 503, body: { message: 'PDF export is temporarily unavailable. Retry in a moment.', detail: e?.message?.slice(0, 300) } }
  }
}

/** A file name from a document number: what a header or a file system cannot hold becomes a dash. */
export function stockReceiptFilename(number: unknown, fallback: string): string {
  const name = String(number || fallback).replace(/[\\/:*?"<>|\r\n]+/g, '-')
  return `${name}-stock-receipt.pdf`
}

/** What a stock receipt print answers: the file, or the status and body of its refusal. */
export type StockReceiptPrint =
  | { ok: true; buffer: Buffer<ArrayBuffer>; filename: string }
  | { ok: false; status: 403 | 404 | 422 | 503; body: Record<string, unknown> }

/** What a print request asks of the sheet: its level or levels (`config/stock-receipt-price`), and the language. */
export type StockReceiptQuery = StockReceiptLevelsAsk & { locale?: unknown }

/** The refusal of the levels asked for, as both routes say it (`stockReceiptLevelsFor`). */
function levelRefusal(answer: Exclude<StockReceiptLevelsAnswer, { levels: StockReceiptPriceLevel[] }>): StockReceiptPrint {
  const refused = (message: string): StockReceiptPrint => ({ ok: false, status: 422, body: { code: answer.refused, message } })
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

/**
 * A supplier bill's „Складова разписка" as a route answers it, once the caller may export and read the bill: the
 * levels asked for (`config/stock-receipt-price`), their refusals, and the PDF named `<bill number>-stock-receipt.pdf`.
 * One function for `GET /invoicing/export/:id?doc=stock_receipt` and for a movement the bill booked, so both print
 * the same bytes under the same name.
 */
export async function billStockReceiptPrint(
  orgId: string,
  grant: Grant | null | undefined,
  bill: any,
  query: StockReceiptQuery,
): Promise<StockReceiptPrint> {
  if (!isSupplierBill(bill)) {
    return { ok: false, status: 422, body: { code: 'not_a_bill', message: 'A stock receipt is printed from a supplier bill' } }
  }
  if (RELEASED_BILL_STATUSES.includes(bill.status)) {
    return { ok: false, status: 422, body: { code: 'bill_voided', message: `${bill.invoiceNumber} is voided — the goods it booked are no longer its own` } }
  }
  // `?priceLevel=` / `?priceLevels=`: which price, or which prices in which order, the sheet shows. A request that
  // names none prints „Цена на едро", or the first level its caller sees: what the form's dialog starts on. FR-27.11:
  // a level the caller's role does not see is refused here, whatever the dialog offered.
  const answer = stockReceiptLevelsFor(grant, query)
  if ('refused' in answer) return levelRefusal(answer)
  const data = await buildStockReceiptData(orgId, bill, String(query.locale || 'en'), answer.levels)
  if (!data) {
    return { ok: false, status: 404, body: { code: 'no_goods_booked', message: `${bill.invoiceNumber} has booked no goods — a stock receipt prints once they are received` } }
  }
  const rendered = await renderStockReceiptPdf(data, stockReceiptFilename(bill.invoiceNumber, 'bill'))
  return rendered.ok ? rendered : { ok: false, status: rendered.status, body: rendered.body }
}

/**
 * A movement's own „Складова разписка" (no bill booked it, or the caller is told of none): its refusals
 * (`movementStockReceiptRefusal`), the levels, where `booked` is the line's own cost and asks the cost figures, and
 * the PDF named `<movement number>-stock-receipt.pdf`.
 */
export async function movementStockReceiptPrint(
  orgId: string,
  grant: Grant | null | undefined,
  movement: any,
  query: StockReceiptQuery,
): Promise<StockReceiptPrint> {
  const refusal = movementStockReceiptRefusal(movement)
  if (refusal) return { ok: false, status: refusal.status, body: { code: refusal.code, message: refusal.message } }
  const answer = stockReceiptLevelsFor(grant, query, 'movement')
  if ('refused' in answer) return levelRefusal(answer)
  const data = await buildMovementStockReceiptData(orgId, movement, String(query.locale || 'en'), answer.levels)
  if (!data) return { ok: false, status: 422, body: { code: 'no_goods_received', message: 'This movement received no quantity into the warehouse: there is nothing to print.' } }
  const rendered = await renderStockReceiptPdf(data, stockReceiptFilename(movement.movementNumber, 'stock-movement'))
  return rendered.ok ? rendered : { ok: false, status: rendered.status, body: rendered.body }
}
