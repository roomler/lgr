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
export function useListExportLines(docType: InvoiceDocType, follow?: { types: readonly InvoiceDocType[]; pick: () => InvoiceDocType }) {
  const appStore = useAppStore()
  // #1357: the Sales and Bills lists hold notes too, and each note type keeps its own grid choice. Filtered to one note
  // type, the Export takes that type's (`listExportDocType`); a list of several types takes the invoice's (the bill's).
  // Each type's choice is made here, in setup: it watches its storage key, and a watch made later would outlive the view.
  const choices = new Map<InvoiceDocType, ReturnType<typeof useInvoiceLineColumns>>()
  for (const type of [docType, ...(follow?.types ?? [])]) {
    if (!choices.has(type)) choices.set(type, useInvoiceLineColumns(type, { userId: jwtUserId, orgId: () => appStore.currentOrg?.id }))
  }
  const choiceOf = (type: InvoiceDocType) => choices.get(type) ?? choices.get(docType)!
  const current = () => (follow ? follow.pick() : docType)
  const choice = computed(() => choiceOf(current()))
  const lineChoice = computed<LineColumnControls>(() => {
    const c = choice.value
    return {
      entries: c.entries.value,
      toggle: c.toggle,
      move: c.move,
      reorder: c.reorder,
      selectAll: c.selectAll,
      selectNone: c.selectNone,
      resetDefaults: c.resetDefaults,
    }
  })

  function exportColumns(opts: { mode: 'compact' | 'detailed'; columns?: string[] }): { columns?: string[]; lineColumns?: string[] } {
    if (opts.mode !== 'detailed') return { columns: opts.columns }
    return { columns: documentColumns(opts.columns), lineColumns: [...choice.value.selected.value] }
  }

  return { lineChoice, exportColumns }
}

/**
 * The line grid whose choice a list's Export takes (#1357): the one note type a list is filtered to, else the list's own
 * document. A bill's notes are the purchase notes (`purchase_credit_note`, `purchase_debit_note`).
 */
export function listExportDocType(types: readonly string[], list: 'invoice' | 'purchase_invoice'): InvoiceDocType {
  const only = types.length === 1 ? types[0] : ''
  if (only === 'credit_note' || only === 'debit_note') return (list === 'purchase_invoice' ? `purchase_${only}` : only) as InvoiceDocType
  return list
}
