import { httpClient } from 'ui-shared/composables/useHttpClient'
import { decodeBlobError, documentNumberOf, triggerBlobDownload, type ExportFormat } from 'ui-shared/composables/useInvoicingExport'
import { orgPath } from './org-path'

/**
 * FR-35 (#1437): `api/src/invoicing/controllers/delivery.controller.ts`. A delivery (DEL) of a sales document with its
 * one handover protocol (PPP), and the certificates (CERT) over one or more deliveries of one document. Paperwork only
 * (R1). A refusal answers `{ code, message, …details }`, its `message` written for the person (`deliveryRefusal`).
 * The contract: `docs/fr/FR-35-deliveries.md` §4.
 */
const BASE = '/invoicing/deliveries'
const CERTS = '/invoicing/delivery-certificates'

export type DeliveryRecordStatus = 'active' | 'storno'
export type DocumentDeliveryStatus = 'none' | 'partial' | 'full'

export interface DeliveryLine {
  lineId: string
  productId?: string
  name: string
  unit: string
  quantity: number
}

export interface Delivery {
  _id: string
  number: string
  pppNumber: string
  invoiceId: string
  invoiceNumber?: string
  invoiceType?: string
  contactId?: string
  date: string
  lines: DeliveryLine[]
  receivedBy?: string
  note?: string
  status: DeliveryRecordStatus
  /** Its ACTIVE certificate. */
  certificateId?: string
  stornoAt?: string
  stornoBy?: string
  stornoReason?: string
  /** Made by migration 0034 from the document's old PPP/CERT numbers (R7). */
  migrated?: boolean
  createdAt?: string
}

export interface DeliveryCertificate {
  _id: string
  number: string
  invoiceId: string
  invoiceNumber?: string
  invoiceType?: string
  contactId?: string
  date: string
  deliveryIds: string[]
  status: DeliveryRecordStatus
  stornoAt?: string
  stornoReason?: string
  migrated?: boolean
}

/** A row of `GET /deliveries`: the delivery with its customer's name and its active certificate's number. */
export interface DeliveryRow extends Delivery {
  contactName: string
  certificateNumber: string | null
}

/** What a write leaves on the document (`deliveryStatus`, `deliveryCount`, `certificateCount`). */
export interface DeliveryState {
  deliveryStatus: DocumentDeliveryStatus
  deliveryCount: number
  certificateCount: number
}

export interface DeliveryListParams {
  invoiceId?: string
  contactId?: string
  status?: DeliveryRecordStatus
  startDate?: string
  endDate?: string
  q?: string
  /** 1-based. */
  page?: number
  size?: number
}

/** The list's own address, for the shared grid (`usePaginatedTable`), which reads it page by page. */
export const deliveriesListPath = () => orgPath(BASE)

export async function listDeliveries(params: DeliveryListParams): Promise<{ deliveries: DeliveryRow[]; total: number; page: number; pageSize: number }> {
  const { data } = await httpClient.get(orgPath(BASE), { params })
  return data
}

export interface DeliveryDetail {
  delivery: Delivery & { contactName: string }
  invoice: { _id: string; invoiceNumber: string; type: string; status: string; issueDate: string; contactId?: string } | null
  /** Its ACTIVE certificate, or null. */
  certificate: DeliveryCertificate | null
}

/** One delivery. A 404 for one not of this org. */
export async function getDelivery(id: string): Promise<DeliveryDetail> {
  const { data } = await httpClient.get(orgPath(`${BASE}/${id}`))
  return data
}

export interface DeliveryBody {
  invoiceId: string
  /** `YYYY-MM-DD`; left out, the org's today. */
  date?: string
  lines: Array<{ lineId: string; quantity: number }>
  receivedBy?: string
  note?: string
  withCertificate?: boolean
}

export async function createDelivery(body: DeliveryBody): Promise<{ delivery: Delivery; certificate: DeliveryCertificate | null; state: DeliveryState }> {
  const { data } = await httpClient.post(orgPath(BASE), body)
  return data
}

/** R5: a storno of a delivery that an active certificate covers storno's that certificate too (answered as `certificate`). */
export async function stornoDelivery(id: string, reason: string): Promise<{ delivery: Delivery; certificate: DeliveryCertificate | null; state: DeliveryState }> {
  const { data } = await httpClient.post(orgPath(`${BASE}/${id}/storno`), { reason })
  return data
}

/** A certificate with the numbers of the deliveries it covers. */
export interface CertificateRow extends DeliveryCertificate {
  deliveries: Array<{ _id: string; number: string | null; pppNumber: string | null }>
}

export async function listCertificates(params: { invoiceId?: string; status?: DeliveryRecordStatus }): Promise<{ certificates: CertificateRow[] }> {
  const { data } = await httpClient.get(orgPath(CERTS), { params })
  return data
}

export async function createCertificate(body: { invoiceId: string; deliveryIds: string[]; date?: string }): Promise<{ certificate: DeliveryCertificate; state: DeliveryState }> {
  const { data } = await httpClient.post(orgPath(CERTS), body)
  return data
}

export async function stornoCertificate(id: string, reason: string): Promise<{ certificate: DeliveryCertificate; state: DeliveryState }> {
  const { data } = await httpClient.post(orgPath(`${CERTS}/${id}/storno`), { reason })
  return data
}

/** A document line as a delivery sees it: what the document says, what was delivered, what remains. */
export interface DeliverableLine {
  lineId: string
  index: number
  productId?: string
  name: string
  unit: string
  quantity: number
  delivered: number
  remaining: number
}

/** `GET /invoices/:id/deliveries`: everything a document's deliveries panel shows. */
export interface DocumentDeliveries extends DeliveryState {
  invoice: { _id: string; invoiceNumber: string; type: string; status: string; issueDate: string; paymentMethod?: string }
  inScope: boolean
  /** All of them, storno'd too, oldest first. */
  deliveries: Array<Delivery & { certificateNumber: string | null }>
  certificates: DeliveryCertificate[]
  lines: DeliverableLine[]
  /** R6: its payment method requires it delivered. */
  required: boolean
  /** The numbers the document carried before deliveries (R7), until a later release drops them. */
  legacy: { ppProtocolNumber: string | null; certificateNumber: string | null }
}

export async function getDocumentDeliveries(invoiceId: string): Promise<DocumentDeliveries> {
  const { data } = await httpClient.get(orgPath(`/invoices/${invoiceId}/deliveries`))
  return data
}

/**
 * A PPP or a CERT downloaded through the session, named by the number the server answers in `x-document-number`
 * (as `useInvoicingExport#exportOne` names a companion). Returns that number.
 */
async function download(path: string, fallback: string, format: ExportFormat, locale: string): Promise<string> {
  try {
    const params = new URLSearchParams({ format, locale })
    const { data, headers } = await httpClient.get(orgPath(`${path}?${params.toString()}`), { responseType: 'blob' })
    const number = documentNumberOf(headers) || fallback
    const blob = data instanceof Blob ? data : new Blob([data])
    triggerBlobDownload(blob, `${number}.${format}`)
    return number
  } catch (e: unknown) {
    return decodeBlobError(e)
  }
}

/** The delivery's PPP: its own lines and quantities. */
export function printDelivery(delivery: { _id: string; pppNumber?: string }, locale: string, format: ExportFormat = 'pdf'): Promise<string> {
  return download(`${BASE}/${delivery._id}/print`, delivery.pppNumber || delivery._id, format, locale)
}

/** The CERT over the union of its deliveries' lines. */
export function printCertificate(certificate: { _id: string; number?: string }, locale: string, format: ExportFormat = 'pdf'): Promise<string> {
  return download(`${CERTS}/${certificate._id}/print`, certificate.number || certificate._id, format, locale)
}
