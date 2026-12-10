import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { downloadAsSession } from 'ui-shared/composables/useSessionDownload'
import { stockRefusalMessage } from 'ui-shared/composables/stock-refusals'
import { stockReceiptLevelsQuery } from 'config/stock-receipt-price'
import { useAppStore } from '../store/app.store'

/**
 * „Печат" on a stock movement: the movement as a document (`GET /warehouse/movement/:id/export`), in
 * the language the person works in. It goes with the goods, and on a transfer to the people at the
 * other site, so it carries no price.
 *
 * ⚠ Downloaded as this tab's session, never through a plain link: a link carries only the cookie,
 * which names the org this browser entered last, in any tab (`useSessionDownload`).
 */
export function useMovementPrint() {
  const { t } = useI18n()
  const appStore = useAppStore()
  const { showError } = useSnackbar()
  /** The movement being printed, so its own button shows it. */
  const printing = ref<string | null>(null)

  async function printMovement(item: { _id: string; number?: string }) {
    if (printing.value) return
    printing.value = item._id
    try {
      const locale = encodeURIComponent(appStore.locale || 'en')
      await downloadAsSession(`${appStore.orgUrl()}/warehouse/movement/${item._id}/export?locale=${locale}`, `${item.number || item._id}.pdf`)
    } catch (e: any) {
      showError(e?.response?.data?.message || t('export.failed'))
    } finally {
      printing.value = null
    }
  }

  /** The movement whose „Складова разписка" is being printed. */
  const printingStockReceipt = ref<string | null>(null)

  /**
   * „Складова разписка" of a movement that brought goods in (owner, 2026-12-07), at `priceLevels` in that order
   * (`GET /warehouse/movement/:id/stock-receipt`). A receipt a supplier bill booked is that bill's stock receipt, the
   * very file the bill prints; any other is the movement's own. The server names the file. True once it is
   * downloaded; a refusal is said in the person's language, and false.
   */
  async function printStockReceipt(item: { _id: string; number?: string }, priceLevels: string[]): Promise<boolean> {
    if (printingStockReceipt.value) return false
    printingStockReceipt.value = item._id
    try {
      const query = new URLSearchParams({ locale: appStore.locale || 'en', ...stockReceiptLevelsQuery(priceLevels) })
      await downloadAsSession(
        `${appStore.orgUrl()}/warehouse/movement/${item._id}/stock-receipt?${query.toString()}`,
        `${item.number || item._id}-stock-receipt.pdf`,
      )
      return true
    } catch (e: any) {
      showError(stockRefusalMessage(e, t) || t('export.failed'))
      return false
    } finally {
      printingStockReceipt.value = null
    }
  }

  return { printing, printMovement, printingStockReceipt, printStockReceipt }
}
