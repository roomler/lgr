import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { stornoCertificate, stornoDelivery, type DeliveryState } from '../api/deliveries'
import { deliveryRefusal } from './deliveries'

/**
 * FR-35 R5: the storno of a delivery or of a certificate, behind `DeliveryStornoDialog`. A delivery that an active
 * certificate covers takes that certificate with it (as built): the dialog says so before it confirms, naming the
 * certificate, and the answer says what was reversed. `done` runs after a refusal too, with no state: read it again.
 */
export function useDeliveryStorno(done: (state: DeliveryState | null) => void | Promise<void>) {
  const { t } = useI18n()
  const { showSuccess, showError } = useSnackbar()

  const open = ref(false)
  const title = ref('')
  const warning = ref('')
  const saving = ref(false)
  let target: { kind: 'delivery' | 'certificate'; id: string; number: string } | null = null

  function askDelivery(d: { _id: string; number: string; certificateId?: string | null; certificateNumber?: string | null }) {
    target = { kind: 'delivery', id: d._id, number: d.number }
    title.value = t('orders.deliveries.stornoTitle', { number: d.number })
    warning.value = d.certificateId || d.certificateNumber
      ? t('orders.deliveries.stornoWarnCert', { cert: d.certificateNumber || '' })
      : t('orders.deliveries.stornoWarnAnyCert')
    open.value = true
  }

  function askCertificate(c: { _id: string; number: string }) {
    target = { kind: 'certificate', id: c._id, number: c.number }
    title.value = t('orders.deliveries.certStornoTitle', { number: c.number })
    warning.value = t('orders.deliveries.certStornoWarn')
    open.value = true
  }

  async function confirm(reason: string) {
    if (!target || !reason) return
    const asked = target
    saving.value = true
    try {
      if (asked.kind === 'delivery') {
        const answer = await stornoDelivery(asked.id, reason)
        showSuccess(answer.certificate
          ? t('orders.deliveries.stornoDoneWithCert', { number: asked.number, cert: answer.certificate.number })
          : t('orders.deliveries.stornoDone', { number: asked.number }))
        open.value = false
        await done(answer.state)
      } else {
        const answer = await stornoCertificate(asked.id, reason)
        showSuccess(t('orders.deliveries.certStornoDone', { number: asked.number }))
        open.value = false
        await done(answer.state)
      }
    } catch (e: unknown) {
      showError(deliveryRefusal(e, t('common.operationFailed')))
      // A refusal (`already_storno`, `delivery_certified`) means the screen is behind: it is read again.
      await done(null)
    } finally {
      saving.value = false
    }
  }

  return { open, title, warning, saving, askDelivery, askCertificate, confirm }
}
