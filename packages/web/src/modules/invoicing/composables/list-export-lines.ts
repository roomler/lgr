import { computed } from 'vue'
import { useInvoiceLineColumns, type InvoiceDocType, type LineColumnControls } from 'ui-shared/composables/useInvoiceLineColumns'
import { jwtUserId } from 'ui-shared/composables/useStorageIdentity'
import { documentColumns } from 'ui-shared/composables/useExportColumns'
import { useAppStore } from '../store/app.store'

/**
 * A document list's Export chooses its line columns as a document's Print dialog does (owner, 2026-12-17, #1348): the
 * line grid of the list's document type, its columns, ticks and order, the same choice the form's grid and its Print
 * dialog edit. The list's product columns (a bill's `gr:` fields) are left out: they are the article's own figures, a
 * column of the form that updates them, not of a list of documents.
 *
 * `exportColumns` splits the dialog's answer for `exportList`: `columns` the document's and the contact's fields,
 * `lineColumns` the grid's keys, sent in detailed mode only.
 */
export function useListExportLines(docType: InvoiceDocType) {
  const appStore = useAppStore()
  const choice = useInvoiceLineColumns(docType, {
    userId: jwtUserId,
    orgId: () => appStore.currentOrg?.id,
  })
  const lineChoice = computed<LineColumnControls>(() => ({
    entries: choice.entries.value,
    toggle: choice.toggle,
    move: choice.move,
    reorder: choice.reorder,
    selectAll: choice.selectAll,
    selectNone: choice.selectNone,
    resetDefaults: choice.resetDefaults,
  }))

  function exportColumns(opts: { mode: 'compact' | 'detailed'; columns?: string[] }): { columns?: string[]; lineColumns?: string[] } {
    if (opts.mode !== 'detailed') return { columns: opts.columns }
    return { columns: documentColumns(opts.columns), lineColumns: [...choice.selected.value] }
  }

  return { lineChoice, exportColumns }
}
