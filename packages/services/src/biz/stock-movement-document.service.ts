import { Contact, Invoice, Org, Product, StockMovement, Warehouse } from 'db/models'
import { kindOfDocument, readsKind, type Grant } from 'config/access'
import type { StockReceiptPriceLevel } from 'config/stock-receipt-price'
import { generateStockMovementPDF, type StockMovementData } from 'reporting/pdf/stock-movement.pdf'
import { stockMovementDocumentKind } from 'reporting/stock-movement.i18n'
import { getOrgLogoDataUri } from './org-logo.service.js'
import { orgFooterLine } from './org-footer-line.js'
import { sideIsExternal } from 'config/external-warehouse'
import { isSupplierBill, RELEASED_BILL_STATUSES } from './bill-stock-receipt.service.js'
import { personNameOf } from './creator-name.js'
import { documentDay, localDayOf, zoneOrBulgarian } from './local-day.js'
import { catalogueFields, linePrices, movementKeepsPrices, sheetPricesOf, stockReceiptCurrency } from './stock-movement-prices.js'

/**
 * A stock movement as a printed document (`reporting/pdf/stock-movement.pdf`).
 *
 * One function builds it, for the print routes and for anything that sends the sheet on: an
 * attachment made here is the print, byte for byte.
 *
 * Since 2026-12-10 (owner) it is the one „Print Stock Movement", with the prices the person printing
 * chose (`config/stock-receipt-price`, `./stock-movement-prices`): none prints the sheet the movement
 * e-mail attaches, which carries no price, because a line's `unitCost` is a cost figure not every role
 * sees and that sheet leaves the org. Which prices a session may print is the print route's check
 * (`./stock-movement-print.service`); nothing here asks.
 */

export type RenderStockMovementPdfResult =
  | { ok: true; buffer: Buffer | Uint8Array; filename: string; movement: any }
  | { ok: false; status: 404 | 503; message: string; detail?: string }

const OBJECT_ID = /^[0-9a-f]{24}$/i
const idOf = (v: unknown): string => (v ? String(v) : '')

/** The partner as the lists name one: the company, else the person. */
function partnerName(c: any): string {
  return c ? c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ') || '' : ''
}

/** What the sheet reads of the document that booked a movement. */
const DOCUMENT_FIELDS = {
  type: 1, direction: 1, status: 1, invoiceNumber: 1, issueDate: 1, currency: 1, createdBy: 1,
  'stockSource.marker': 1, 'lines.productId': 1, 'lines.description': 1, 'lines.unit': 1,
}

/**
 * Whether the goods came into one of our warehouses on a booked movement: a To side whose stock it changed, and a line
 * that received a quantity. Its sheet names who received them („Приел"), as the stock receipt did.
 */
function receivedGoods(movement: any): boolean {
  return movement?.status === 'completed' && !movement?.recordOnly && !!movement?.toWarehouseId
    && (movement.lines || []).some((l: any) => Number(l?.quantity) > 0)
}

export interface StockMovementDocumentOptions {
  locale?: string
  /** The prices the sheet prints, in order (`config/stock-receipt-price`). None: no price, the sheet the e-mail attaches. */
  levels?: StockReceiptPriceLevel[]
  /**
   * A print by a session (a route), never the e-mail's. `grant` decides whether the document that booked the movement
   * (`invoiceId`) is named on it, as the movement's own page names it (#493, FR-27.6: a document of a kind the session
   * does not read does not exist for it), and the sheet names who received the goods. `document`: that document, when
   * the caller has read it and may show it already (a bill printing the receipts it booked).
   */
  session?: { grant: Grant | null | undefined; document?: Record<string, any> | null }
}

/**
 * What the sheet prints, read from the movement of this org as it stands. Exported so the content
 * can be asserted without launching Chromium.
 */
export async function stockMovementDocumentData(orgId: string, movement: any, opts: StockMovementDocumentOptions = {}): Promise<StockMovementData> {
  const levels = opts.levels ?? []
  const session = opts.session
  // A side names the warehouse whose stock moved, or the external one a completed movement keeps apart.
  const fromId = idOf(movement.fromWarehouseId) || idOf(movement.externalFromWarehouseId)
  const toId = idOf(movement.toWarehouseId) || idOf(movement.externalToWarehouseId)
  const productIds = [...new Set((movement.lines || []).map((l: any) => idOf(l.productId)).filter(Boolean))]
  const warehouseIds = [...new Set([fromId, toId].filter(Boolean))]
  // Its prices are its own when it keeps them; else the catalogue's of today, read only for a level that needs them.
  const kept = movementKeepsPrices(movement)
  const live = !kept && levels.some((l) => l.kind !== 'booked')
  const docId = idOf(movement.invoiceId)
  // The document that booked it: for its row and its receiver (a session), and for what `booked` is in (a price).
  const wantsDocument = !session?.document && (!!session || levels.length > 0) && OBJECT_ID.test(docId)

  const [warehouses, products, contact, org, logo, found] = await Promise.all([
    warehouseIds.length ? Warehouse.find({ orgId, _id: { $in: warehouseIds } } as any, { name: 1, isExternal: 1 }).lean().exec() : [],
    productIds.length
      ? Product.find({ orgId, _id: { $in: productIds } } as any, { name: 1, unit: 1, ...(live ? catalogueFields(levels) : {}) }).lean().exec()
      : [],
    movement.contactId ? Contact.findOne({ _id: movement.contactId, orgId } as any, { companyName: 1, firstName: 1, lastName: 1 }).lean().exec() : null,
    Org.findById(orgId).lean().exec(),
    getOrgLogoDataUri(orgId),
    wantsDocument ? Invoice.findOne({ _id: docId, orgId }, DOCUMENT_FIELDS).lean().exec() : null,
  ])
  const warehouseOf = new Map((warehouses as any[]).map(w => [String(w._id), w]))
  const productOf = new Map((products as any[]).map(p => [String(p._id), p]))
  const doc: any = session?.document ?? found
  // Named only to a session that reads its kind, a bill does not exist for one without bills (#493), and only while
  // it stands: the movement's page names no voided or cancelled document either (`receiptBillingFor`).
  const shown = !!doc && !!session && !RELEASED_BILL_STATUSES.includes(doc.status)
    && (!!session.document || readsKind(session.grant, kindOfDocument(doc)))
  // The document's line of an article the catalogue no longer has names it, as the document does.
  const wording = new Map<string, any>()
  if (shown) for (const l of doc.lines || []) if (idOf(l.productId) && !wording.has(idOf(l.productId))) wording.set(idOf(l.productId), l)
  // „Приел": the bill's creator on a bill's receipt the session sees, else the movement's.
  const receivedBy = session && receivedGoods(movement)
    ? await personNameOf(orgId, shown && isSupplierBill(doc) ? doc.createdBy : movement.createdBy)
    : ''
  const base = org?.settings?.baseCurrency
  // Each date as the org's day (#1919): a movement keeps the day a form gave it, or the moment a document booked it.
  const zone = zoneOrBulgarian(org?.settings?.timezone)

  const side = (id: string, stockId: unknown, externalId: unknown) => {
    const w: any = id ? warehouseOf.get(id) : null
    return w ? { name: w.name || '', external: sideIsExternal(movement, stockId, externalId, !!w.isExternal) } : null
  }

  return {
    number: movement.movementNumber || '',
    date: documentDay(movement.date, zone),
    type: movement.type,
    draft: movement.status === 'draft',
    from: side(fromId, movement.fromWarehouseId, movement.externalFromWarehouseId),
    to: side(toId, movement.toWarehouseId, movement.externalToWarehouseId),
    partner: partnerName(contact),
    ...(shown
      ? { document: { kind: stockMovementDocumentKind(doc), number: String(doc.invoiceNumber || ''), date: documentDay(doc.issueDate, zone), draft: doc.status === 'draft' } }
      : {}),
    reference: movement.reference || '',
    note: movement.notes || '',
    lines: (movement.lines || []).map((l: any) => {
      const p: any = productOf.get(idOf(l.productId))
      const own = wording.get(idOf(l.productId))
      return {
        name: p?.name || own?.description || '',
        unit: p ? p.unit : own?.unit,
        quantity: Number(l.quantity) || 0,
        ...(levels.length ? { unitPrices: linePrices(l, p, levels, kept) } : {}),
      }
    }),
    ...(levels.length
      ? {
          prices: sheetPricesOf(levels, movement),
          currencies: levels.map((level) => stockReceiptCurrency(doc, base, level)),
          pricesTaken: kept ? { at: localDayOf(movement.pricesAt, zone) } : { at: localDayOf(new Date(), zone), live: true },
        }
      : {}),
    ...(receivedBy ? { receivedBy } : {}),
    logo: logo ?? (org as any)?.logo,
    footerText: orgFooterLine(org),
    locale: opts.locale || 'en',
  }
}

/** A file name from a document number: what a header or a file system cannot hold becomes a dash. */
export function stockMovementFileStem(number: unknown, fallback: string): string {
  return String(number || fallback).replace(/[\\/:*?"<>|\r\n]+/g, '-')
}

/** The sheets as one PDF: one movement, or several each on its own page. 503 when the renderer is unavailable or fails. */
export async function renderStockMovementSheets(
  sheets: StockMovementData | StockMovementData[],
): Promise<{ ok: true; buffer: Buffer<ArrayBuffer> } | { ok: false; status: 503; message: string; detail?: string }> {
  try {
    const buffer = await generateStockMovementPDF(sheets)
    return buffer ? { ok: true, buffer } : { ok: false, status: 503, message: 'PDF renderer unavailable' }
  } catch (e: any) {
    return { ok: false, status: 503, message: 'PDF export is temporarily unavailable. Please retry.', detail: e?.message?.slice(0, 300) }
  }
}

/** The movement of this org, by id; null when the org has none (or the id is no id). */
export async function stockMovementOf(orgId: string, movementId: string): Promise<any | null> {
  return OBJECT_ID.test(String(movementId)) ? StockMovement.findOne({ _id: movementId, orgId } as any).lean().exec() : null
}

/**
 * Render one movement of this org to a PDF named `<movementNumber>.pdf`, at `opts.levels` (none: the e-mail's sheet).
 * 404 when the org has no such movement; 503 when the renderer is unavailable or fails, as the invoice's print answers
 * (`renderInvoicePdf`).
 */
export async function renderStockMovementPdf(
  orgId: string,
  movementId: string,
  opts: StockMovementDocumentOptions = {},
): Promise<RenderStockMovementPdfResult> {
  const movement = await stockMovementOf(orgId, movementId)
  if (!movement) return { ok: false, status: 404, message: 'Stock movement not found' }
  try {
    const rendered = await renderStockMovementSheets(await stockMovementDocumentData(orgId, movement, opts))
    if (!rendered.ok) return rendered
    // The number names the file. One a caller chose may hold what a file name or a header cannot.
    return { ok: true, buffer: rendered.buffer, filename: `${stockMovementFileStem(movement.movementNumber, 'stock-movement')}.pdf`, movement }
  } catch (e: any) {
    return { ok: false, status: 503, message: 'PDF export is temporarily unavailable. Please retry.', detail: e?.message?.slice(0, 300) }
  }
}
