import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { receiptRefusalMessage } from 'ui-shared/cash-register/receipt-refusal'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { voidDocument } from '../api/documents'
import type { DeliveryState } from '../api/deliveries'

/** Who may finish a void: whoever may void a sales document (`access/partition#writesKind`, `edit`). */
export const VOID_FINISH_CAPS = ['sales-docs.create', 'sales-docs.edit'] as const

/** What a finished void leaves: all of its deliveries and certificates reversed, or the server refuses (`stornoAfterVoid`). */
const NOTHING_STANDS: DeliveryState = { deliveryStatus: 'none', deliveryCount: 0, certificateCount: 0 }

/**
 * #1620: a void whose storno of the deliveries failed left its document voided and its deliveries standing
 * (`config/deliveries#voidUnfinished`). Voiding the document again is what finishes it (FR-35 R5): the server reverses
 * what still stands, all of it or none, and nothing twice. It asks nothing first, since the void itself was confirmed.
 *
 * `done` gets the document's deliveries as they are now. After a refusal too, with no state: somebody else may have
 * finished it, so the screen reads it again.
 */
export function useVoidFinish(done: (state: DeliveryState | null) => void | Promise<void>) {
  const { t } = useI18n()
  const { showSuccess, showError } = useSnackbar()
  /** The document being finished. */
  const finishing = ref('')

  async function finish(doc: { _id: string; number: string }) {
    if (finishing.value) return
    finishing.value = doc._id
    try {
      await voidDocument(doc._id)
      showSuccess(t('orders.deliveries.voidFinished', { number: doc.number }))
      await done(NOTHING_STANDS)
    } catch (e: unknown) {
      showError(receiptRefusalMessage(t, e, t('common.operationFailed')))
      await done(null)
    } finally {
      finishing.value = ''
    }
  }

  return { finishing, finish }
}
