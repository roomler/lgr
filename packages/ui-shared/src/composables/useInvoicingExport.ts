import { ref } from 'vue'
import { httpClient } from './useHttpClient'

export type ExportFormat = 'xlsx' | 'pdf'
export type ExportMode = 'compact' | 'detailed'
export type DocType = 'invoice' | 'proforma' | 'offer' | 'credit_note' | 'debit_note' | 'cash_sale' | 'bill'
/** Extra documents printable alongside an outgoing document, each rendered as its own file. */
export type CompanionDoc = 'certificate' | 'ppprotocol'
/**
 * What `exportOne` can render instead of the document itself: a companion, or the stock movements a bill booked
 * (`stock_receipt`, its „Складова разписка" until 2026-12-10, printed as the movements' own documents since).
 */
export type PrintDoc = CompanionDoc | 'stock_receipt'

const MIME: Record<ExportFormat, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
}

export function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

/** A list export's file as the server names it, by the org's day (#1910): a name made here had the UTC day. */
function listFilename(headers: any, docType: DocType, mode: ExportMode, format: ExportFormat): string {
  return filenameFromDisposition(headers?.['content-disposition'] as string | undefined) || `${docType}-${mode}.${format}`
}

/**
 * Under responseType:'blob' server errors arrive as a Blob of JSON, so callers reading
 * e.response.data.message see undefined. Decode in place, then rethrow.
 */
export async function decodeBlobError(e: any): Promise<never> {
  const data = e?.response?.data
  if (data instanceof Blob) {
    try {
      e.response.data = JSON.parse(await data.text())
    } catch {
      // not JSON — leave the original blob in place
    }
  }
  throw e
}

/** What a single print answers besides its file. */
export interface ExportOneResult {
  /**
   * A companion document's own number (`CERT-2026-00005`), given at its first print and kept by every reprint: the
   * server says it in `x-document-number`. Undefined for the document itself.
   */
  documentNumber?: string
}

/**
 * The number a companion print answered with, or undefined: `x-document-number`, URI-encoded by the server. The page
 * and the API are one origin, so the header is readable without an expose list (as `x-truncated` is).
 */
export function documentNumberOf(headers: Record<string, unknown> | undefined): string | undefined {
  const raw = headers?.['x-document-number']
  if (typeof raw !== 'string' || !raw) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** The filename a `Content-Disposition` header names (RFC 6266 `filename*` first), or ''. */
export function filenameFromDisposition(disposition?: string | null): string {
  if (!disposition) return ''
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)
  const raw = extended?.[1] ?? plain?.[1] ?? ''
  try {
    return decodeURIComponent(raw.trim())
  } catch {
    return raw.trim()
  }
}

/**
 * The name a single print is saved under. A companion document by its own number, which every reprint keeps; the stock
 * movements a bill booked by the server's name (owner, 2026-12-10: the movement's number when the bill booked one,
 * `<bill number>-SM` when several), `fallback` when it names none; anything else by `fallback`, the caller's.
 */
export function printedFilename(doc: PrintDoc | undefined, headers: Record<string, unknown> | undefined, fallback: string, format: ExportFormat): string {
  if (doc === 'certificate' || doc === 'ppprotocol') return `${documentNumberOf(headers) || fallback}.${format}`
  const served = doc === 'stock_receipt' ? filenameFromDisposition(headers?.['content-disposition'] as string | undefined) : ''
  return served || `${fallback}.${format}`
}

/**
 * A document print's line table as `exportOne`'s `extra`: the line grid's keys in its order (`lineColumns`, owner
 * 2026-12-10), the description first. Nothing to add when there are none: the print is then the one it always was.
 */
export function lineColumnsParam(keys: readonly string[] | undefined): Record<string, string> | undefined {
  return keys?.length ? { lineColumns: keys.join(',') } : undefined
}

export interface ExportListOpts {
  columns?: string[]
  /**
   * Detailed mode's line table: the line grid's keys in its order (`lineColumns`, #1348), as a document's print sends
   * them. Left out, the lines print as they always did.
   */
  lineColumns?: string[]
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
  locale?: string
}

export function useInvoicingExport(orgUrl: () => string) {
  const loading = ref(false)

  async function exportList(
    docType: DocType,
    format: ExportFormat,
    mode: ExportMode,
    extraFilters: Record<string, any> = {},
    opts: ExportListOpts = {},
  ): Promise<void> {
    loading.value = true
    try {
      const body: Record<string, any> = { docType, format, mode, ...extraFilters }
      if (opts.columns?.length) body.columns = opts.columns
      if (mode === 'detailed' && opts.lineColumns?.length) body.lineColumns = opts.lineColumns
      if (opts.sortBy) body.sortBy = opts.sortBy
      if (opts.sortOrder) body.sortOrder = opts.sortOrder
      if (opts.locale) body.locale = opts.locale
      const { data, headers } = await httpClient.post(
        `${orgUrl()}/invoicing/export/list`,
        body,
        { responseType: 'blob' },
      )
      const blob = data instanceof Blob ? data : new Blob([data], { type: MIME[format] })
      triggerBlobDownload(blob, listFilename(headers, docType, mode, format))
    } catch (e: any) {
      await decodeBlobError(e)
    } finally {
      loading.value = false
    }
  }

  async function exportOne(
    invoiceId: string,
    invoiceNumber: string,
    format: ExportFormat,
    mode: ExportMode = 'detailed',
    columns?: string[],
    locale?: string,
    /** A companion document (or the stock movements a bill booked) to render instead of the document itself. */
    doc?: PrintDoc,
    /**
     * Free text for this print only, printed under the number block. Not stored on the
     * document — it travels with the request and is forgotten afterwards.
     */
    note?: string,
    /** What else the rendered document asks for, as query parameters: a stock movement print's `priceLevels`. */
    extra?: Record<string, string>,
  ): Promise<ExportOneResult> {
    loading.value = true
    try {
      const params = printParams(format, mode, columns, locale, doc, note, extra)
      const { data, headers } = await httpClient.get(
        `${orgUrl()}/invoicing/export/${invoiceId}?${params.toString()}`,
        { responseType: 'blob' },
      )
      const blob = data instanceof Blob ? data : new Blob([data], { type: MIME[format] })
      // A companion document is named by its own number, which every reprint keeps: the same file each time.
      const documentNumber = doc === 'certificate' || doc === 'ppprotocol' ? documentNumberOf(headers) : undefined
      triggerBlobDownload(blob, printedFilename(doc, headers, invoiceNumber, format))
      return { documentNumber }
    } catch (e: any) {
      return await decodeBlobError(e)
    } finally {
      loading.value = false
    }
  }

  /**
   * #1431: a document's print as `exportOne` makes it, the same request and the same file name, handed back instead of
   * downloaded: the list Export's „Original / ZIP" bundles them. Says nothing in `loading`; a refusal is thrown with
   * its message decoded.
   */
  async function printedFile(
    invoiceId: string,
    invoiceNumber: string,
    format: ExportFormat,
    mode: ExportMode,
    columns?: string[],
    locale?: string,
    extra?: Record<string, string>,
  ): Promise<{ blob: Blob; filename: string }> {
    try {
      const params = printParams(format, mode, columns, locale, undefined, undefined, extra)
      const { data, headers } = await httpClient.get(
        `${orgUrl()}/invoicing/export/${invoiceId}?${params.toString()}`,
        { responseType: 'blob' },
      )
      const blob = data instanceof Blob ? data : new Blob([data], { type: MIME[format] })
      return { blob, filename: printedFilename(undefined, headers, invoiceNumber, format) }
    } catch (e: any) {
      return await decodeBlobError(e)
    }
  }

  return { loading, exportList, exportOne, printedFile }
}

/** A single print's query: `exportOne` and `printedFile` ask the same. */
function printParams(
  format: ExportFormat,
  mode: ExportMode,
  columns?: string[],
  locale?: string,
  doc?: PrintDoc,
  note?: string,
  extra?: Record<string, string>,
): URLSearchParams {
  const params = new URLSearchParams({ format, mode })
  if (columns?.length) params.set('columns', columns.join(','))
  if (locale) params.set('locale', locale)
  if (doc) params.set('doc', doc)
  if (note?.trim()) params.set('note', note.trim())
  for (const [name, value] of Object.entries(extra ?? {})) params.set(name, value)
  return params
}
