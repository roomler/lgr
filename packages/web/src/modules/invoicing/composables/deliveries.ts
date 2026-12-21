import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { deliveryRequired, deliveryRequiredMethodsOf, inDeliveryScope, UNDELIVERABLE_STATUSES } from 'config/deliveries'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useAppStore } from '../store/app.store'
import { printCertificate, printDelivery, type DeliverableLine, type DocumentDeliveryStatus } from '../api/deliveries'

/**
 * FR-35 (#1437): what the screens of deliveries share: a refusal said in the server's own words, the PPP and CERT
 * prints, and how a sales document's row reads its deliveries (R6: shown, never blocking).
 */

/** A refusal of a delivery route in the words the server wrote for the person; else `fallback`. */
export function deliveryRefusal(e: unknown, fallback: string): string {
  const message = (e as { response?: { data?: { message?: unknown } } })?.response?.data?.message
  return typeof message === 'string' && message.trim() ? message : fallback
}

/** A document row as the sales list holds it: what its deliveries badge reads. */
export interface DeliveredRow {
  type?: string
  direction?: string
  status?: string
  paymentMethod?: string | null
  payments?: Array<{ method?: string | null }> | null
  deliveryStatus?: DocumentDeliveryStatus | null
  deliveryCount?: number | null
  certificateCount?: number | null
}

/** R2: the documents delivered by deliveries; the sales list's rows are outgoing. */
export function rowInScope(row: DeliveredRow): boolean {
  return inDeliveryScope({ type: row.type, direction: row.direction ?? 'outgoing' })
}

/** Whether a delivery can be made for it: issued, not reversed. */
export function rowDeliverable(row: DeliveredRow): boolean {
  return rowInScope(row) && !(UNDELIVERABLE_STATUSES as readonly string[]).includes(String(row.status))
}

/** Active deliveries plus active certificates: the badge's count. */
export function deliveryBadgeCount(row: DeliveredRow): number {
  return (row.deliveryCount || 0) + (row.certificateCount || 0)
}

/**
 * R6 for the rows of this org: a document whose payment method requires deliveries and that is not fully delivered.
 * The methods are the org's (`settings.invoicing.deliveryRequiredPaymentMethods`, unset = bank transfer).
 */
export function useDeliveryRequired() {
  const appStore = useAppStore()
  return (row: DeliveredRow): boolean => {
    const methods = deliveryRequiredMethodsOf(appStore.currentOrg as Parameters<typeof deliveryRequiredMethodsOf>[0])
    return deliveryRequired({ ...row, direction: row.direction ?? 'outgoing' }, methods) && (row.deliveryStatus ?? 'none') !== 'full'
  }
}

/** R4, the owner's default: every line at all it still has to deliver. */
export function allRemaining(lines: ReadonlyArray<DeliverableLine>): Record<string, number> {
  return Object.fromEntries(lines.filter(l => l.remaining > 0).map(l => [l.lineId, l.remaining]))
}

/** The lines a delivery body names: those with a quantity above zero. */
export function chosenLines(lines: ReadonlyArray<DeliverableLine>, quantities: Record<string, number>): Array<{ lineId: string; quantity: number }> {
  return lines
    .map(l => ({ lineId: l.lineId, quantity: Number(quantities[l.lineId]) || 0 }))
    .filter(l => l.quantity > 0)
}

/** Whether a choice asks more of a line than it has left (the server refuses it as `over_delivered`). */
export function overRemaining(lines: ReadonlyArray<DeliverableLine>, quantities: Record<string, number>): boolean {
  return lines.some(l => (Number(quantities[l.lineId]) || 0) > l.remaining)
}

/** A document's delivery status as a chip colour. */
export function deliveryStatusColor(status: DocumentDeliveryStatus | null | undefined): string {
  return status === 'full' ? 'success' : status === 'partial' ? 'info' : 'grey'
}

/** The PPP and CERT prints, said in the snackbar; `busy` names the record being printed. */
export function useDeliveryPrints() {
  const { t } = useI18n()
  const appStore = useAppStore()
  const { showSuccess, showError } = useSnackbar()
  const busy = ref('')

  async function run(id: string, work: () => Promise<string>): Promise<boolean> {
    busy.value = id
    try {
      await work()
      showSuccess(t('export.success'))
      return true
    } catch (e: unknown) {
      showError(deliveryRefusal(e, t('export.failed')))
      return false
    } finally {
      busy.value = ''
    }
  }

  const printPpp = (d: { _id: string; pppNumber?: string }) => run(d._id, () => printDelivery(d, appStore.locale))
  const printCert = (c: { _id: string; number?: string }) => run(c._id, () => printCertificate(c, appStore.locale))

  return { busy, printPpp, printCert }
}
