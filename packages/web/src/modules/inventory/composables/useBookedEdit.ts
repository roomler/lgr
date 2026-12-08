import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAccess } from 'ui-shared/access/useAccess'
import type { FormAction } from 'ui-shared/components/EntityFormShell.vue'
import { revertEndsOf, type StockMovementDetail } from '../api/movements'

/** The marker an import writes into `notes`: such a movement is corrected at its source (`movement-edit.service`). */
const IMPORT_MARKER = /\b(?:stokrazp|sklrazp|sklisk|corr|storeOperations):\S/

/**
 * Owner, 2026-12-08: a completed movement no document holds (a transfer, a correction), edited in place and booked
 * again under its own number (`movement-edit.service`), by the Administrator and a role ticked for it on the role page
 * (`movements.edit-booked`). The page loads it read-only; Edit opens it, Save books it again, Cancel loads it as it is.
 *
 * Whether the action is offered is the page's best reading of what the server allows: a reversal, a reverted movement,
 * a record of goods another movement moved, one a bill or a sales invoice holds, and an import's are not offered. The
 * server has the last word and names anything else that holds it.
 */
export function useBookedEdit() {
  const { t } = useI18n()
  const editing = ref(false)
  /** The revision the page loaded, sent with the save: a movement changed since is refused (`movement_changed`). */
  const revision = ref(0)
  const editable = ref(false)

  /** A load: the movement as it is now, and the page out of editing. */
  function loaded(detail: StockMovementDetail) {
    editing.value = false
    revision.value = detail.revision ?? 0
    editable.value = detail.status === 'completed' && !revertEndsOf(detail).blocked && !detail.invoiceId && !detail.sale && !detail.bill
      && !IMPORT_MARKER.test(detail.notes ?? '') && useAccess().can('movements.edit-booked')
  }

  /** What the page offers: Edit on a booked movement it may change; Save and Cancel while it is being changed. */
  function actions(save: () => void, cancel: () => void, saving: boolean): FormAction[] {
    if (editing.value) {
      return [
        { label: t('warehouse.bookedEdit.save'), color: 'primary', icon: 'mdi-content-save-check', key: 'booked-save', testId: 'movement-booked-save', handler: save, loading: saving, primary: true },
        { label: t('common.cancel'), color: '', variant: 'outlined', icon: 'mdi-close', key: 'booked-cancel', testId: 'movement-booked-cancel', handler: cancel, disabled: saving },
      ]
    }
    if (!editable.value) return []
    return [{
      label: t('warehouse.bookedEdit.action'), color: 'primary', variant: 'outlined', icon: 'mdi-pencil', key: 'edit-booked',
      testId: 'movement-edit-booked', title: t('warehouse.bookedEdit.hint'), handler: () => { editing.value = true },
    }]
  }

  return { editing, revision, loaded, actions }
}
