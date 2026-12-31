import { ref } from 'vue'
import { useInvoicingExport, lineColumnsParam, triggerBlobDownload, type DocType, type ExportFormat } from 'ui-shared/composables/useInvoicingExport'
import { useOrgDay } from 'ui-shared/composables/useOrgDay'
import { buildZip, uniqueNames, zipSafeName } from 'ui-shared/composables/zip'
import { useAppStore } from '../store/app.store'
import { exportDocuments, type ExportDocumentsBody } from '../api/export-documents'
import type { ExportMode } from 'ui-shared/composables/useExportColumns'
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
 * Print makes it, one file each, in one ZIP. Each is printed as the Print dialog prints it: the format, the mode and the
 * document's columns the Export dialog chose (#1438: it offers them as the Print dialog does), the line grid's columns
 * of the document's own type, the page's language, and the ОРИГИНАЛ page alone (`copy=original`, #1438: never the
 * unmarked copy an invoice prints after it). One request per document, so no request nears the server's 30 s.
 *
 * Any print refused stops the ZIP and says which document: a ZIP with a document missing would read as complete.
 */
export function useListZipExport() {
  const appStore = useAppStore()
  const { today } = useOrgDay()
  const { printedFile } = useInvoicingExport(() => appStore.orgUrl())
  /** How far the ZIP is: documents printed of all. Null when none is being made. */
  const progress = ref<{ done: number; total: number } | null>(null)

  async function exportZip(
    docType: DocType,
    format: ExportFormat,
    filters: Record<string, any>,
    opts: { sortBy?: string; sortOrder?: 'asc' | 'desc'; locale?: string; mode: ExportMode; columns: string[] },
  ): Promise<void> {
    progress.value = { done: 0, total: 0 }
    try {
      const body: Record<string, unknown> = { docType }
      for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== '') body[key] = value
      if (opts.sortBy) body.sortBy = opts.sortBy
      if (opts.sortOrder) body.sortOrder = opts.sortOrder
      const docs: ZipDocument[] = (await exportDocuments(body as unknown as ExportDocumentsBody)).documents ?? []
      progress.value = { done: 0, total: docs.length }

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
            const extra = { copy: 'original', ...lineColumnsParam(documentLineColumns(doc, context)) }
            const { blob, filename } = await printedFile(doc._id, number, format, opts.mode, opts.columns, opts.locale, extra)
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
      triggerBlobDownload(new Blob([zip], { type: 'application/zip' }), `${docType}-${today()}.zip`)
    } finally {
      progress.value = null
    }
  }

  return { progress, exportZip }
}
