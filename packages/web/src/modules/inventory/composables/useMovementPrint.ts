import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { downloadAsSession } from 'ui-shared/composables/useSessionDownload'
import { stockRefusalMessage } from 'ui-shared/composables/stock-refusals'
import { stockReceiptLevelsQuery } from 'config/stock-receipt-price'
import { useAppStore } from '../store/app.store'

/**
 * A movement to print: its id, its number for the file's name when the server names none, and its type and From side,
 * which name its own price in the dialog as the sheet does (`config/stock-receipt-price#bookedPriceWord`).
 */
export interface PrintedMovement {
  _id: string
  number?: string
  type?: string
  fromWarehouseId?: unknown
  externalFromWarehouseId?: unknown
}

/**
 * „Print Stock Movement" (owner, 2026-12-10): the ONE print of a movement, on its row in the movements list and on its
 * page. It asks which prices the sheet shows (`ui-shared/MovementPrintDialog`: none, one or several, in an order) and
 * prints the movement document with those columns (`GET /warehouse/movement/:id/export`), in the language the person
 * works in. The prices are the ones of the moment the movement happened (its snapshot); with none it is the sheet
 * that goes with the goods, as it always was. The server names the file (`<number>.pdf`).
 *
 * ⚠ Downloaded as this tab's session, never through a plain link: a link carries only the cookie, which names the org
 * this browser entered last, in any tab (`useSessionDownload`).
 */
export function useMovementPrint() {
  const { t } = useI18n()
  const appStore = useAppStore()
  const { showError } = useSnackbar()
  /** The movement the dialog asks about: `askPrint` opens it, closing the dialog forgets it. */
  const asked = ref<PrintedMovement | null>(null)
  /** The dialog's `v-model`. */
  const printOpen = computed({
    get: () => !!asked.value,
    set: (open: boolean) => { if (!open) asked.value = null },
  })
  /** The movement being printed, so its own button shows it. */
  const printing = ref<string | null>(null)

  /** The print asks before it prints: nothing is rendered, and nothing downloaded, by opening the dialog. */
  function askPrint(item: PrintedMovement) {
    asked.value = item
  }

  /**
   * The dialog's „Печат": the movement asked about, at `priceLevels` in that order (none: no price column). The dialog
   * closes once the file is there; a refusal leaves it open, said in the person's language.
   */
  async function printAsked(priceLevels: string[]) {
    const item = asked.value
    if (!item || printing.value) return
    printing.value = item._id
    try {
      const query = new URLSearchParams({ locale: appStore.locale || 'en', ...stockReceiptLevelsQuery(priceLevels) })
      await downloadAsSession(`${appStore.orgUrl()}/warehouse/movement/${item._id}/export?${query.toString()}`, `${item.number || item._id}.pdf`)
      if (asked.value === item) asked.value = null
    } catch (e: unknown) {
      showError(stockRefusalMessage(e, t) || t('export.failed'))
    } finally {
      printing.value = null
    }
  }

  /** The movement the dialog asks about, for its `movement` prop. */
  const printedMovement = computed(() => asked.value)

  return { printing, printOpen, printedMovement, askPrint, printAsked }
}
