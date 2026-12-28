import { httpClient, saysLost } from 'ui-shared/composables/useHttpClient'
import { orgPath, type ListPage } from './org-path'
import type { OtherDevice } from 'ui-shared/cash-register/other-devices'
import type { PriceStep } from './documents'
import type { FiscalCapabilities } from './fiscal-devices'

/**
 * `api/src/invoicing/controllers/pos.controller.ts`, `/org/:orgId/trade/pos`: the till's sessions and its sales.
 *
 * ⚠ What opens a session, rings a sale or closes the day reaches the fiscal device: it is sent with the attempt's
 * `Idempotency-Key` (`headers`), so a retry whose answer never came gets that session, sale or close back, never a
 * second one (#155). A refusal carries its `code` (`ui-shared/cash-register/receipt-refusal` says it).
 */
const BASE = '/trade/pos/session'
type Headers = Record<string, string>

/** A till session as the routes answer it (the repository's entity). */
export interface PosSession {
  _id: string
  id: string
  sessionNumber: string
  warehouseId: string
  cashierId: string
  openedAt: string
  closedAt?: string
  status: string
  openingBalance: number
  currency: string
  totalSales: number
  transactionCount: number
  /** #473: the opening amount on the fiscal device; `pending` until the device has it. */
  deviceFloat?: { state: 'pending' | 'registered'; deviceNumber?: string; error?: string }
  fiscalStatus?: 'closed' | 'skipped' | 'failed'
  zReportNumber?: string
}

export interface PosSessionListParams {
  status?: string
  cashierId?: string
  page?: number
  size?: number
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
  /** #1553: also the sales of the open sessions among them that nothing was sent of (`unsentSales`). */
  unsent?: 'true'
}

/** #1553: a sale recorded with nothing of it sent to the printer. `running`: its request may still be at work. */
export interface UnsentSale { id: string; number: string | null; total: number; currency: string; at: string; running?: true; /** #1712: it may have a receipt by hand. */ away?: true }

export async function listPosSessions(params: PosSessionListParams): Promise<ListPage & { sessions: PosSession[]; unsentSales?: UnsentSale[]; /** FR-20.135: this server knows `cancelSale`. */ cancelsSales?: boolean }> {
  const { data } = await httpClient.get(orgPath(BASE), { params })
  return data
}

/** The body of `POST /session`, as its schema declares it. */
export interface PosSessionOpenBody {
  warehouseId: string
  openingBalance: number
  currency: string
}

/** Opens the cashier's session; a retry with its key answers the session it opened. */
export async function openPosSession(body: PosSessionOpenBody, headers: Headers): Promise<{ session: PosSession }> {
  const { data } = await httpClient.post(orgPath(BASE), body, { headers })
  return data
}

/** A line of a till sale, as the sale's schema (`SALE_BODY`) declares it. */
export interface PosSaleLine {
  productId: string
  name: string
  quantity: number
  unitPrice: number
  discount?: number
  taxRate?: number
  taxAmount?: number
  lineTotal: number
  type?: string
  priceExplanation?: PriceStep[]
}

/** The body of `POST /session/:id/transaction`, as its schema declares it. Only a sale is rung up at the till. */
export interface PosSaleBody {
  type: 'sale' | 'return' | 'exchange'
  customerId?: string
  lines: PosSaleLine[]
  subtotal: number
  discountTotal?: number
  taxTotal?: number
  total: number
  payments: Array<{ method: string; amount: number; reference?: string }>
  changeDue?: number
}

/**
 * The sale as the till's POS row (`saleResponse`). `receiptError`: its receipt did not print, or nobody
 * knows, or it printed with a problem, which `fiscal.state` says (`saleReceiptMessage`), and the sale stands;
 * `stockError`: what the stock could not take.
 */
export interface PosSaleAnswer {
  transaction: {
    _id: string
    transactionNumber: string
    total: number
    changeDue?: number
    payments?: Array<{ method: string; amount: number }>
    fiscalReceiptNumber?: string
    unpNumber?: string
    isFiscal?: boolean
    fiscal?: { state?: string; mode?: string }
  }
  receiptError?: string
  /** #1712: why, where the page says it in its own words: `printer_away`. */
  receiptCode?: string
  stockError?: string
}

export async function ringUpSale(sessionId: string, body: PosSaleBody, headers: Headers): Promise<PosSaleAnswer> {
  const { data } = await httpClient.post(orgPath(`${BASE}/${sessionId}/transaction`), body, saysLost({ headers }))
  return data
}

/**
 * FR-20.135: the customer of a sale with no answer left. The sale, when it was made; `cancelled`: it was not, and a request with
 * its key never makes it. ⚠ Any error decides nothing (`cash-register/cancel-sale.ts`).
 */
export async function cancelSale(sessionId: string, key: string): Promise<Partial<PosSaleAnswer> & { cancelled?: true }> {
  const { data } = await httpClient.post(orgPath(`${BASE}/${sessionId}/cancel-sale`), {}, saysLost({ headers: { 'Idempotency-Key': key } }))
  return data
}

/** `services/biz/cash-register/session-report.ts#SessionReport`: the session's figures, as its report prints them. */
export interface SessionReport {
  sessionNumber: string
  currency: string
  counts: { sales: number; stornos: number; voided: number; fiscal: number; text: number; unprinted: number; payments?: number }
  vat: Array<{ rate: number; net: number; vat: number; gross: number }>
  total: number
  byMethod: { cash: number; card: number; other: number; cashOnDelivery?: number }
  change: number
  drawer: { opening: number; onDevice?: boolean; expected?: number; counted?: number; difference?: number }
  documents?: { first: string; last: string }
  receipts?: { first: string; last: string }
  zReportNumber?: string
  amounts?: { fiscal: number; text: number; unprinted: number }
  deviceZ?: { fmTotal?: number; turnover: Array<{ group: string; amount: number }> }
}

/** A receipt or a document that stands in the close's way, named. */
export interface UnfinishedReceipt { id: string; number?: string; invoice?: string }

/** What the close will find: what is expected per method, the report so far, and what stands in its way. */
export interface ClosePreview {
  expected: Record<string, number>
  currency: string
  report: SessionReport
  openSessionsOnWarehouse: number
  unfinishedReceipts: UnfinishedReceipt[]
  deadSales: Array<{ id: string; number: string | null; settles: boolean; notSent?: true }>
  /** #1553: whose receipt can still be printed, before the close. */
  unsentSales?: UnsentSale[]
  deadDocuments: UnfinishedReceipt[]
  fiscalDevice: { id: string; name: string; deviceNumber: string; connected: boolean } | null
  /** #1266: the close will run no Z: the org needs no connected printer and nothing holds its device, so its Z is printed on it. */
  zOnDevice?: boolean
  /**
   * #1349 (eleventh review): the session carries LGR's Z (an earlier close's, not recorded): its fiscal day is closed, and
   * it closes without a fiscal report. With `zOnDevice` only when that Z printed on another device (`byHandOn`).
   */
  lgrsZ?: LgrsZ
  /** #1646: the other devices the session printed on, whose Z its close does not print. None: no field. */
  otherDevices?: OtherDevice[]
}

/**
 * #1349: LGR's Z a session carries, by its number when the device gave one. Thirteenth review: printed on another device
 * than the close's (`printedOn`); with the printer gate off, the device this close runs no Z on (`byHandOn`), whose day
 * is closed on it by hand if it has the session's sales. `askManager`: this person's press would be refused.
 */
export interface LgrsZ {
  zReportNumber?: string
  askManager?: boolean
  printedOn?: { name: string; deviceNumber?: string }
  byHandOn?: { name: string; deviceNumber?: string }
}

export async function getClosePreview(sessionId: string): Promise<ClosePreview> {
  const { data } = await httpClient.get(orgPath(`${BASE}/${sessionId}/close-preview`))
  return data
}

/** The body of `POST /session/:id/close`, as its schema declares it (`closingBalance` is the legacy form). */
export interface PosSessionCloseBody {
  closingBalance?: number
  counted?: { cash: number; card?: number; other?: number }
  notes?: string
  closeWithoutFiscal?: boolean
}

/**
 * The close: the Z-report first, and the session closed only once the device confirms (FR-9.3). `reportError`: the
 * session's report did not print after it.
 */
export interface PosSessionClosed {
  session: PosSession
  fiscalStatus: 'closed' | 'skipped'
  zReportNumber?: string
  report: SessionReport
  reportError?: string
  /** #1349 (sixteenth review): `unreadable`: the server failed, not the device; said in the org's language. */
  reportErrorCode?: 'unreadable'
  /** #1349 (seventeenth review): the ref of the server's log line for `unreadable`, for a person to quote. */
  reportErrorRef?: string
  /** #1266: closed with no Z, which is printed on the device itself. */
  zOnDevice?: boolean
  /** #1349 (eleventh review): closed with no Z, its fiscal day closed by LGR's Z an earlier close printed: none by hand. */
  lgrsZ?: LgrsZ
  /** #1646: as the preview's. */
  otherDevices?: OtherDevice[]
}

export async function closePosSession(sessionId: string, body: PosSessionCloseBody, headers: Headers): Promise<PosSessionClosed> {
  const { data } = await httpClient.post(orgPath(`${BASE}/${sessionId}/close`), body, saysLost({ headers }))
  return data
}

/** The report its close printed, or, while it is open, its figures so far. */
export async function getSessionReport(sessionId: string): Promise<{ report: SessionReport; printedAt: string | null; error: string | null; errorCode?: 'unreadable'; errorRef?: string; otherDevices?: OtherDevice[] }> {
  const { data } = await httpClient.get(orgPath(`${BASE}/${sessionId}/report`))
  return data
}

/** Prints the session's report again, on its warehouse's device. Sent no body. */
export async function printSessionReport(sessionId: string): Promise<{ printed: true }> {
  const { data } = await httpClient.post(orgPath(`${BASE}/${sessionId}/report/print`))
  return data
}

/**
 * FR-9.12 (#1349): the Z a session closed by itself owes its device, printed now (a manager). `printed`: the manager's
 * word on an attempt that may have printed, after looking at the device. `found`: it had been printed or settled
 * already, and nothing printed now.
 */
export async function printOwedZ(sessionId: string, printed?: boolean): Promise<{ session: any; found?: boolean }> {
  const { data } = await httpClient.post(orgPath(`${BASE}/${sessionId}/owed-z`), printed === undefined ? {} : { printed })
  return data
}

/** The device a session's reports print on, and what of the session they leave out (its text receipts). */
export interface SessionDeviceReport {
  notOnDevice: { receipts: number; amount: number | null; currency: string } | null
  device: {
    id: string; name: string; deviceNumber: string; connected: boolean
    capabilities: FiscalCapabilities
  } | null
}

export async function getSessionDeviceReport(sessionId: string): Promise<SessionDeviceReport> {
  const { data } = await httpClient.get(orgPath(`${BASE}/${sessionId}/device-report`))
  return data
}

/** The body of `POST /session/:id/device-report`, as its schema declares it. A field left empty is sent null. */
export interface SessionDeviceReportBody {
  kind: 'x' | 'fm_date' | 'fm_number' | 'ej' | 'operator'
  startDate?: string | null
  endDate?: string | null
  startNumber?: number | string | null
  endNumber?: number | string | null
  detailed?: boolean | null
  operatorNumber?: number
}

/** A report on the session's device: an X while it is open, the fiscal memory, the journal, an operator's. No Z. */
export async function printSessionDeviceReport(sessionId: string, body: SessionDeviceReportBody): Promise<{ message: string }> {
  const { data } = await httpClient.post(orgPath(`${BASE}/${sessionId}/device-report`), body)
  return data
}
