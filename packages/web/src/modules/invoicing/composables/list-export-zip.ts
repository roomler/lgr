import { ref } from 'vue'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useInvoicingExport, lineColumnsParam, triggerBlobDownload, type DocType, type ExportFormat } from 'ui-shared/composables/useInvoicingExport'
import { buildZip, uniqueNames, zipSafeName } from 'ui-shared/composables/zip'
import { useAppStore } from '../store/app.store'
import { readPrintSettings } from './print-settings'
import { documentLineColumns, lineColumnsContext, type PrintedDoc } from './print-line-columns'

/** A document of the export, as `POST /invoicing/export/documents` answers it. */
export interface ZipDocument extends PrintedDoc {
  _id: string
  invoiceNumber: string
}

/** Prints asked at once: enough to keep the line busy, few enough not to crowd the server's PDF renderer. */
const PARALLEL = 3

/**
 * #1431, a list Export's „Original / ZIP" (the owner, 2026-12-20): every document the export holds, printed as its
 * Print makes it, one file each, in one ZIP. Each is the row's „Печат" (`useRowPrint#printRow`): the user's last print
 * settings (mode and columns, FR-22.20), the line grid's columns of the document's own type, the page's language;
 * the format is the one the Export dialog chose. One request per document, so no request nears the server's 30 s.
 *
 * Any print refused stops the ZIP and says which document: a ZIP with a document missing would read as complete.
 */
export function useListZipExport() {
  const appStore = useAppStore()
  const { printedFile } = useInvoicingExport(() => appStore.orgUrl())
  /** How far the ZIP is: documents printed of all. Null when none is being made. */
  const progress = ref<{ done: number; total: number } | null>(null)

  async function exportZip(
    docType: DocType,
    format: ExportFormat,
    filters: Record<string, any>,
    opts: { sortBy?: string; sortOrder?: 'asc' | 'desc'; locale?: string } = {},
  ): Promise<void> {
    progress.value = { done: 0, total: 0 }
    try {
      const body: Record<string, any> = { docType }
      for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== '') body[key] = value
      if (opts.sortBy) body.sortBy = opts.sortBy
      if (opts.sortOrder) body.sortOrder = opts.sortOrder
      const { data } = await httpClient.post(`${appStore.orgUrl()}/invoicing/export/documents`, body)
      const docs: ZipDocument[] = data?.documents ?? []
      progress.value = { done: 0, total: docs.length }

      const settings = readPrintSettings()
      const context = lineColumnsContext(appStore.currentOrg)
      const files: { name: string; data: Uint8Array }[] = new Array(docs.length)
      let next = 0
      let failed: unknown

      async function worker() {
        while (failed === undefined && next < docs.length) {
          const index = next++
          const doc = docs[index]
          const number = doc.invoiceNumber || doc._id
          try {
            const lines = lineColumnsParam(documentLineColumns(doc, context))
            const { blob, filename } = await printedFile(doc._id, number, format, settings.mode, settings.columns, opts.locale, lines)
            files[index] = { name: zipSafeName(filename), data: new Uint8Array(await blob.arrayBuffer()) }
            if (progress.value) progress.value = { done: progress.value.done + 1, total: docs.length }
          } catch (e: any) {
            // The message names the document the ZIP stopped at.
            const said = e?.response?.data?.message
            if (e?.response?.data && typeof e.response.data === 'object') e.response.data.message = `${number}: ${said || ''}`.replace(/: $/, '')
            failed ??= e
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(PARALLEL, docs.length) }, worker))
      if (failed !== undefined) throw failed

      const names = uniqueNames(files.map((f) => f.name))
      const zip = buildZip(files.map((f, i) => ({ name: names[i], data: f.data })))
      const date = new Date().toISOString().split('T')[0]
      triggerBlobDownload(new Blob([zip], { type: 'application/zip' }), `${docType}-${date}.zip`)
    } finally {
      progress.value = null
    }
  }

  return { progress, exportZip }
}
