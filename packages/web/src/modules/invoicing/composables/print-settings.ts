import { rememberedSetting } from 'ui-shared/composables/useUserDefaults'
import { defaultSelection, documentColumns, type ExportMode } from 'ui-shared/composables/useExportColumns'

/**
 * FR-22.20: where a print starts — the user's last print settings, per user and org
 * (`lgr:doc-print:<user>:<org>`): the document form's „Печат" and a list row's „Печат" alike. Until
 * the user prints otherwise it is what the print dialog starts with: a PDF of the detailed form with
 * its default columns. The companion documents are never carried over: each is a numbered document
 * of its own, printed only when asked for.
 *
 * The lines are not in it (owner, 2026-12-10): a document's lines print with its line grid's own columns, in the grid's
 * order (`lineColumns`, `print-line-columns.ts`). `columns` keeps what it still decides — the compact mode's columns
 * and the Excel sheet's header fields — and a line key an older print stored there is dropped when it is read.
 */
export interface PrintSettings {
  format: 'pdf' | 'xlsx'
  mode: ExportMode
  columns: string[]
}

const store = rememberedSetting<PrintSettings>('doc-print')

export function readPrintSettings(): PrintSettings {
  const s = store.read()
  const mode: ExportMode = s?.mode === 'compact' ? 'compact' : 'detailed'
  const columns = documentColumns(Array.isArray(s?.columns) ? s!.columns.filter((c) => typeof c === 'string') : [])
  return {
    format: s?.format === 'xlsx' ? 'xlsx' : 'pdf',
    mode,
    columns: columns.length ? columns : documentColumns(defaultSelection(mode, 'invoice')),
  }
}

export function writePrintSettings(settings: PrintSettings): void {
  store.write(settings)
}
