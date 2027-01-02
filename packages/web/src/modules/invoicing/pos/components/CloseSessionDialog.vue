<template>
  <v-dialog v-model="open" max-width="620" persistent>
    <v-card>
      <v-card-title class="d-flex align-center ga-2">
        <v-icon>mdi-cash-register</v-icon>
        {{ $t('pos.close.title') }}
      </v-card-title>

      <v-card-text>
        <!-- Result states (FR-9.10). Rendered instead of the form once we have an outcome. -->
        <template v-if="result">
          <v-alert
            :type="result.kind === 'error' ? 'error' : result.kind === 'unknown' ? 'warning' : result.kind === 'skipped' ? 'info' : 'success'"
            variant="tonal"
            class="mb-2"
          >
            <div class="font-weight-medium">{{ result.title }}</div>
            <div v-if="result.detail" class="text-body-2 mt-1">{{ result.detail }}</div>
          </v-alert>
          <!-- The session's own figures, printed after the Z-report; the session is closed either way. -->
          <v-alert v-if="result.reportError" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="session-report-error">
            {{ result.reportError }}
          </v-alert>
          <!-- #1646: another device the session printed on: this close printed no Z there. -->
          <v-alert v-for="line in otherDevicesOwing(t, result.otherDevices)" :key="line" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="closed-other-device">
            {{ line }}
          </v-alert>
          <SessionReportCard v-if="result.report" :report="result.report" />
        </template>

        <template v-else>
          <div v-if="loadingPreview" class="d-flex justify-center py-6">
            <v-progress-circular indeterminate color="primary" />
          </div>

          <template v-else>
            <!-- A Z-report zeroes the DEVICE's day, not just this session. -->
            <v-alert
              v-if="preview && preview.openSessionsOnWarehouse > 0"
              type="warning"
              variant="tonal"
              density="compact"
              class="mb-3"
            >
              {{ $t('pos.close.otherSessionsOpen', { n: preview.openSessionsOnWarehouse }) }}
            </v-alert>

            <!-- FR-23: what the close will refuse over: one still running, and one held for a person. What it
                 finishes first is the next two, and does not stop it. -->
            <v-alert
              v-if="unfinishedReceipts"
              type="warning"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-receipts-unfinished"
            >
              {{ $t('cashRegister.receipt.unfinished', { numbers: unfinishedReceipts }) }}
            </v-alert>

            <!-- FR-23: sales whose request died. The close books them, printing nothing, so they count below. Only
                 one nothing can prove is a person's to settle: a text sale, or one that printed, has nothing to say. -->
            <v-alert
              v-if="deadSales"
              type="warning"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-dead-sales"
            >
              {{ $t('pos.close.deadSales', { numbers: deadSales }) }}
            </v-alert>
            <!-- #1553: printed before the close or never; what is counted stays as the operator typed it. -->
            <UnsentSales :sales="preview?.unsentSales ?? []" :org-url="orgUrl()" text="pos.close.deadSalesUnsent" data-testid="close-dead-sales-unsent" @done="refreshUnsent" />
            <v-alert v-if="deadSalesUnsent" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="close-dead-sales-no-receipt">
              {{ deadSalesUnsent }}: {{ $t('cashRegister.receipt.notSentClosed') }}
            </v-alert>
            <v-alert
              v-if="deadSalesBooked"
              type="warning"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-dead-sales-booked"
            >
              {{ $t('pos.close.deadSalesBooked', { numbers: deadSalesBooked }) }}
            </v-alert>

            <!-- FR-23: receipts and stornos whose request died. The close finishes them first, and what they took or
                 gave back counts below. One nothing can prove stops it, for a person to settle. -->
            <v-alert
              v-if="deadDocuments"
              type="warning"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-dead-documents"
            >
              {{ $t('pos.close.deadDocuments', { numbers: deadDocuments }) }}
            </v-alert>

            <!-- FR-23: the last close stopped in its Z. The session is open again, and only the device can say
                 which way on: the checkbox below if the Z printed, the close if it did not. -->
            <v-alert
              v-if="interrupted"
              type="warning"
              variant="tonal"
              class="mb-3"
              data-testid="close-interrupted"
            >
              <div class="font-weight-medium">{{ $t('pos.close.interruptedTitle') }}</div>
              <div class="text-body-2 mt-1">{{ interrupted }}</div>
            </v-alert>

            <v-alert
              v-if="preview && !preview.fiscalDevice"
              type="info"
              variant="tonal"
              density="compact"
              class="mb-3"
            >
              {{ $t('pos.close.noFiscalDevice') }}
            </v-alert>

            <!-- #1266: the org needs no connected printer and nothing holds its device: no Z from here, it is
                 printed on the device itself (regal-sf). -->
            <v-alert
              v-if="preview?.zOnDevice && !preview.lgrsZ"
              type="info"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-z-on-device"
            >
              {{ $t('pos.close.zOnDevice') }}
            </v-alert>

            <!-- #1349 (eleventh review): LGR's Z of an earlier close (not recorded) closed this session's fiscal day: it
                 closes without a fiscal report, and no Z is printed on the device by hand. Thirteenth review: LGR's Z on
                 another device is named, and with the gate off so is this one, whose day is closed by hand. -->
            <v-alert
              v-if="preview?.lgrsZ"
              type="info"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-lgrs-z"
            >
              {{ lgrsZWords(preview.lgrsZ) }}
            </v-alert>

            <!-- #1646: a storno printed on its sale's own device: the close prints the Z of its device alone, never this one's. -->
            <v-alert
              v-for="line in otherDevicesOwing(t, preview?.otherDevices)"
              :key="line"
              type="warning"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-other-device"
            >
              {{ line }}
            </v-alert>

            <!-- Before the Z prints: it will leave out the session's text receipts, all of them on a unit not yet
                 fiscalized, and read 0.00 against a session that sold (2026-11-08). -->
            <v-alert
              v-if="textNotOnDevice"
              type="info"
              variant="tonal"
              density="compact"
              class="mb-3"
              data-testid="close-text-not-on-device"
            >
              {{ textNotOnDevice }}
            </v-alert>

            <v-table density="compact" class="mb-3">
              <thead>
                <tr>
                  <th />
                  <th class="text-end">{{ $t('pos.close.expected') }}</th>
                  <th class="text-end" style="width: 180px">{{ $t('pos.close.counted') }}</th>
                  <th class="text-end">{{ $t('pos.close.difference') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="m in visibleMethods" :key="m">
                  <td>
                    <v-icon size="small" class="mr-2">{{ METHOD_ICON[m] }}</v-icon>
                    {{ $t(`pos.close.method.${m}`) }}
                  </td>
                  <td class="text-end">{{ fmt(expected[m]) }}</td>
                  <td class="text-end">
                    <DecimalField
                      v-model="counted[m]" :aria-label="$t(`pos.close.method.${m}`)"
                      :decimals="2"
                      blank
                      density="compact"
                      hide-details
                      variant="outlined"
                      class="text-end"
                    />
                  </td>
                  <td class="text-end" :class="diffClass(m)">{{ fmt(difference(m)) }}</td>
                </tr>
                <!-- What couriers owe: expected, and never counted. It is not at the till. -->
                <tr v-if="expected.cashOnDelivery" data-testid="close-cash-on-delivery">
                  <td>
                    <v-icon size="small" class="mr-2">mdi-truck-delivery-outline</v-icon>
                    {{ $t('pos.close.method.cashOnDelivery') }}
                  </td>
                  <td class="text-end">{{ fmt(expected.cashOnDelivery) }}</td>
                  <td colspan="2" class="text-end text-medium-emphasis">{{ $t('pos.close.notCounted') }}</td>
                </tr>
              </tbody>
            </v-table>

            <v-textarea
              v-model="notes"
              :label="$t('pos.close.notes')"
              rows="2"
              auto-grow
              density="compact"
              hide-details
            />

            <!-- Only a manager may bypass a device that exists; the server enforces it too. A close that runs no Z
                 (#1266) has nothing to bypass. -->
            <v-checkbox
              v-if="preview?.fiscalDevice && !preview.zOnDevice && canSkipFiscal"
              v-model="closeWithoutFiscal"
              :label="$t('pos.close.closeWithoutFiscal')"
              density="compact"
              hide-details
              class="mt-2"
            />
          </template>
        </template>
      </v-card-text>

      <v-card-actions>
        <v-spacer />
        <template v-if="result">
          <v-btn v-if="result.report" variant="outlined" prepend-icon="mdi-printer" :loading="reprinting" @click="reprint">
            {{ $t('pos.sessionReport.print') }}
          </v-btn>
          <v-btn variant="text" @click="finish">{{ $t('common.close') }}</v-btn>
          <!-- #1349 (tenth review): a session that carries LGR's Z is never retried as it was (the same body asks a
               fiscal report, a second Z): a manager gets one action, the close without a fiscal report, and a cashier
               is told to ask one (`pos.close.zNotRecorded`). -->
          <v-btn
            v-if="result.zNotRecorded && canSkipFiscal"
            color="primary"
            variant="flat"
            :loading="submitting"
            data-testid="close-without-fiscal-after-z"
            @click="closeWithoutFiscalNow"
          >
            {{ $t('pos.close.closeWithoutFiscal') }}
          </v-btn>
          <v-btn v-else-if="!result.zNotRecorded && (result.kind === 'error' || result.kind === 'unknown')" color="primary" variant="flat" :loading="submitting" @click="submit">
            {{ $t('pos.close.retry') }}
          </v-btn>
        </template>
        <template v-else>
          <v-btn variant="text" :disabled="submitting" @click="open = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="submitting" :disabled="loadingPreview" @click="submit">
            {{ $t('pos.close.confirm') }}
          </v-btn>
        </template>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { formatMoney } from 'ui-shared/format'
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { closePosSession, getClosePreview, printSessionReport, type ClosePreview, type LgrsZ } from '../../api/pos'
import { createIdempotentAction } from 'ui-shared/composables/idempotency'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { receiptRefusalMessage, sessionReportError, zOwedMessage } from 'ui-shared/cash-register/receipt-refusal'
import { otherDevicesOwing, type OtherDevice } from 'ui-shared/cash-register/other-devices'
import { useAppStore } from '../../store/app.store'
import UnsentSales from './UnsentSales.vue'
import SessionReportCard, { type SessionReportData } from './SessionReportCard.vue'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import { useFigures } from 'ui-shared/composables/typed-figures'

/**
 * FR-9.9/9.10 (#18) — the end-of-day close, modeled on the legacy PlusMinus screen: one row
 * per payment method showing НАЛИЧНОСТ (expected) / ДЕЙСТВ. НАЛИЧНОСТ (counted) / РАЗЛИКА.
 *
 * It replaces a dialog that asked for a single number and closed the session unconditionally
 * without ever talking to the fiscal device.
 *
 * The three outcomes are visually distinct on purpose: on a fiscal error the session is
 * still OPEN, and the operator must see that rather than assume the day is done.
 */

const props = defineProps<{
  modelValue: boolean
  sessionId: string
  currency?: string
  /** Only admin/manager may bypass a configured device. */
  canSkipFiscal?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  closed: []
}>()

const METHOD_ICON: Record<string, string> = {
  cash: 'mdi-cash',
  card: 'mdi-credit-card-outline',
  other: 'mdi-ticket-percent-outline',
}

const { t } = useI18n()
const { figuresRead } = useFigures()
const { showSuccess, showError } = useSnackbar()
const appStore = useAppStore()

const open = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

const loadingPreview = ref(false)
const submitting = ref(false)
const preview = ref<ClosePreview | null>(null)
const expected = ref<Record<string, number>>({ cash: 0, card: 0, other: 0 })
const counted = ref<Record<string, number>>({ cash: 0, card: 0, other: 0 })
const notes = ref('')
const closeWithoutFiscal = ref(false)
const interrupted = ref('')
const result = ref<{
  kind: 'success' | 'skipped' | 'error' | 'unknown'
  title: string
  detail?: string
  /** The session's own figures, which the close printed after the Z-report — or why it did not. */
  report?: SessionReportData
  /** Why the report did not print, said in the org's language (`sessionReportError`). */
  reportError?: string
  /** #1349 (tenth review): the session carries LGR's Z (`z_not_recorded`): it closes only without a fiscal report. */
  zNotRecorded?: boolean
  /** #1646: the other devices the session printed on. */
  otherDevices?: OtherDevice[]
} | null>(null)

/**
 * #1349 (eleventh review): LGR's Z that closed the session's fiscal day, by its number when the device gave one. Twelfth
 * review: what this person's press does; a cashier whose press would be refused is told a manager closes it.
 */
function lgrsZWords(z: LgrsZ, done = false): string {
  // #1349 (thirteenth review): LGR's Z printed on another device (`printedOn`) names it; a gate-off close of such a session
  // (`byHandOn`) names this device too, whose day is closed on it by hand if it has sales of the session.
  const key = z.byHandOn ? `pos.close.lgrsZElsewhereByHand${done ? 'Done' : ''}`
    : done ? 'pos.close.lgrsZDone' : `${z.printedOn ? 'pos.close.lgrsZElsewhere' : 'pos.close.lgrsZ'}${z.askManager ? 'AskManager' : ''}`
  const params = { n: z.zReportNumber, device: deviceLabel(z.printedOn), here: deviceLabel(z.byHandOn) }
  return z.zReportNumber ? t(key, params) : t(`${key}NoNumber`, params)
}
const deviceLabel = (d?: { name: string; deviceNumber?: string }) => !d ? '' : d.deviceNumber ? `${d.name} (${d.deviceNumber})` : d.name

/** „Other" is noise unless this register actually took some — hide it when it is 0. */
const visibleMethods = computed(() =>
  ['cash', 'card', 'other'].filter(m => m !== 'other' || expected.value.other > 0 || counted.value.other > 0),
)

function fmt(v: number | undefined) {
  const cur = props.currency || appStore.currentOrg?.baseCurrency || 'EUR'
  try {
    return formatMoney(v || 0, cur)
  } catch {
    return (v || 0).toFixed(2)
  }
}

function difference(method: string): number {
  return Math.round(((Number(counted.value[method]) || 0) - (expected.value[method] || 0)) * 100) / 100
}
function diffClass(method: string): string {
  const d = difference(method)
  if (d === 0) return 'text-medium-emphasis'
  return d > 0 ? 'text-success' : 'text-error'
}

const unfinishedReceipts = computed(() => (preview.value?.unfinishedReceipts ?? []).map((r: any) => r.number ?? r.invoice ?? r.id).join(', '))
const orgUrl = () => `/org/${appStore.currentOrg?.id}`
const namesOf = (sales: any[]) => sales.map((s: any) => s.number ?? s.id).join(', ')
const deadSales = computed(() => namesOf((preview.value?.deadSales ?? []).filter((s: any) => s.settles)))
const deadSalesBooked = computed(() => namesOf((preview.value?.deadSales ?? []).filter((s: any) => !s.settles && !s.notSent)))
/** #1553: nothing of these was sent either, and their session is past `open`: they cannot be printed, only said. */
const deadSalesUnsent = computed(() => namesOf((preview.value?.deadSales ?? []).filter((s: any) => s.notSent && !preview.value?.unsentSales?.some(u => u.id === s.id))))
/** #1553: after a print. The money was counted before it, so what the operator typed and ticked stays. */
async function refreshUnsent() {
  try { preview.value = await getClosePreview(props.sessionId) } catch { /* what it showed stands; the close looks again */ }
}
const deadDocuments = computed(() => (preview.value?.deadDocuments ?? []).map((r: any) => r.number ?? r.invoice ?? r.id).join(', '))
/** The Device reports menu's words (`GET …/device-report`): the device records only fiscal receipts. */
const textNotOnDevice = computed(() => {
  const report = preview.value?.report
  if (!preview.value?.fiscalDevice || preview.value.zOnDevice || !report?.counts?.text) return ''
  const amount = report.amounts?.text
  return amount === undefined || amount === null
    ? t('pos.deviceReport.notOnDeviceCount', { receipts: report.counts.text })
    : t('pos.deviceReport.notOnDevice', { receipts: report.counts.text, amount: fmt(amount) })
})

async function loadPreview() {
  loadingPreview.value = true
  result.value = null
  interrupted.value = ''
  closeWithoutFiscal.value = false
  notes.value = ''
  try {
    const data = await getClosePreview(props.sessionId)
    preview.value = data
    expected.value = { cash: 0, card: 0, other: 0, ...data.expected }
    // Prefill the counted column with what is expected: the common case is "it matches",
    // and the operator only edits what differs.
    counted.value = { ...expected.value }
    // #1349 (eleventh review): a session that carries LGR's Z closes only without a fiscal report: a manager's ticked.
    closeWithoutFiscal.value = !!data.lgrsZ && !data.zOnDevice && !!props.canSkipFiscal
  } catch {
    preview.value = null
  } finally {
    loadingPreview.value = false
  }
}

// #155: one Idempotency-Key per close attempt (see ui-shared/composables/idempotency).
const attempt = createIdempotentAction()

async function submit() {
  if (!figuresRead()) return
  submitting.value = true
  result.value = null
  try {
    const body = {
      counted: {
        cash: Number(counted.value.cash) || 0,
        card: Number(counted.value.card) || 0,
        other: Number(counted.value.other) || 0,
      },
      notes: notes.value || undefined,
      closeWithoutFiscal: closeWithoutFiscal.value || undefined,
    }
    const data = await closePosSession(props.sessionId, body, attempt.headers(body))
    attempt.settle()

    if (data.fiscalStatus === 'closed') {
      result.value = {
        kind: 'success',
        title: t('pos.close.fiscalClosed'),
        // Tremol reports no number; showing the literal "unknown" would be worse than nothing.
        detail: data.zReportNumber ? t('pos.close.zReportNumber', { n: data.zReportNumber }) : undefined,
        otherDevices: data.otherDevices,
        report: data.report,
        reportError: sessionReportError(t, data.reportError, data.reportErrorCode, data.reportErrorRef),
      }
    } else {
      result.value = {
        kind: 'skipped',
        title: t('pos.close.fiscalSkipped'),
        // #1349 (eleventh review): never "print it on the device" over LGR's Z: a second Z by hand.
        detail: data.lgrsZ ? lgrsZWords(data.lgrsZ, true) : data.zOnDevice ? t('pos.close.zOnDeviceDone') : undefined,
        otherDevices: data.otherDevices,
        report: data.report,
        reportError: sessionReportError(t, data.reportError, data.reportErrorCode, data.reportErrorRef),
      }
    }
  } catch (e: any) {
    // An unanswered attempt keeps its key: closing again returns that close, never a second Z-report.
    const unknown = attempt.settle(e)
    // ⚠ With no answer nobody knows: a Z runs for longer than a request is let wait, so that close may be running
    // now. Read as "still open", the next sale went into a session whose day had been counted.
    if (unknown) {
      result.value = { kind: 'unknown', title: t('pos.close.outcomeUnknownTitle'), detail: t('pos.close.outcomeUnknown') }
      return
    }
    // The server answered: it reverted the session, and it is open. Say so plainly.
    const refused = e?.response?.data
    if (refused?.code === 'close_interrupted') {
      // Back to the form, read afresh: what to do next is theirs to choose once they have looked.
      await loadPreview()
      interrupted.value = receiptRefusalMessage(t, e, refused.message)
      return
    }
    // FR-9.11: the automatic close closed it, or holds its close now: under its own title, never "still open".
    if (refused?.code === 'session_closed_automatically' || refused?.code === 'session_closing_automatically') {
      const closed = refused.code === 'session_closed_automatically'
      result.value = {
        kind: closed ? 'skipped' : 'unknown',
        title: t(closed ? 'pos.close.closedAutomaticallyTitle' : 'pos.close.closingAutomaticallyTitle'),
        detail: receiptRefusalMessage(t, e, refused.message),
      }
      return
    }
    // #1349 (fourth review): another close took this one's hold on the session while it waited for the device. Nothing
    // printed for this one, and the session may be open or closed by now: under its own title, never "still open".
    // Twentieth review: another press is closing it (`session_closing`): the same, in the org's language by its code.
    if (refused?.code === 'close_taken_over' || refused?.code === 'session_closing') {
      result.value = { kind: 'unknown', title: t('pos.close.takenOverTitle'), detail: receiptRefusalMessage(t, e, refused.message) }
      return
    }
    // #1349 (seventh review): the close could not be recorded. What happened on the device, in the org's language: the
    // fiscal day is said to be closed only when LGR printed the Z.
    // #1349 (tenth review): `z_not_recorded` (LGR's Z printed, in this close or an earlier one) offers no Retry: the same
    // body asks a fiscal report, a second Z, which the server refuses. A manager closes without one; a cashier asks one.
    if (['close_not_recorded', 'close_not_recorded_without_fiscal', 'z_not_recorded', 'z_in_doubt_not_recorded'].includes(refused?.code)) {
      result.value = {
        kind: 'error', title: t('pos.close.notRecordedTitle'), detail: receiptRefusalMessage(t, e, refused.message),
        // #1349 (twelfth review): with the printer gate off (`gateOff`) the cashier closes it again, the same way: a Retry.
        ...(refused.code === 'z_not_recorded' && !refused.gateOff ? { zNotRecorded: true } : {}),
      }
      return
    }
    // #1349 (eighth and ninth reviews): a Tremol refused the Z with a receipt open on it: maybe a sale of LGR's still in
    // doubt, to settle first, or one a manager finishes on the device. Never "a sale is printing" (that is LGR's own turn
    // in flight), and never "cancel".
    if (refused?.code === 'device_receipt_open' || refused?.code === 'device_receipt_open_in_doubt') {
      result.value = { kind: 'error', title: t('pos.close.receiptOpenTitle'), detail: receiptRefusalMessage(t, e, refused.message) }
      return
    }
    result.value = refused?.code === 'receipt_open'
      // Not a failure: a sale is printing on the device, and closing again after it works.
      ? { kind: 'error', title: t('pos.close.receiptOpenTitle'), detail: t('pos.close.receiptOpen') }
      : refused?.code === 'receipts_unfinished' || refused?.code === 'z_owed' || refused?.code === 'close_session_unread' || refused?.code === 'close_not_run_owed_z'
        // FR-23: nothing failed and no Z printed. It says which receipts stand in the way. FR-9.12: the device owes an
        // earlier session's Z, which did not print, and says why in the org's language. #1349 (eleventh review): the
        // session could not be read before its Z: nothing printed, and it is open again. Fourteenth review: this
        // session's Z did not run, and an owed Z of an earlier session may have printed first.
        ? { kind: 'error', title: t('pos.close.receiptOpenTitle'), detail: receiptRefusalMessage(t, e, refused.message) }
        : { kind: 'error', title: t('pos.close.fiscalFailed'), detail: refused?.message || t('common.operationFailed') }
  } finally {
    submitting.value = false
  }
}

/**
 * #1349 (tenth review): a manager's one action on a session that carries LGR's Z: the close without a fiscal report, its
 * day already closed on the device. Never the same body again, which asks a second Z.
 */
function closeWithoutFiscalNow() {
  closeWithoutFiscal.value = true
  return submit()
}

/** Print the session's report again on the warehouse's device. */
const reprinting = ref(false)
async function reprint() {
  reprinting.value = true
  try {
    await printSessionReport(props.sessionId)
    if (result.value) result.value = { ...result.value, reportError: undefined }
    showSuccess(t('pos.sessionReport.printed'))
  } catch (e: any) {
    showError(zOwedMessage(t, e) ?? (e?.response?.data?.message || t('common.operationFailed')))
  } finally {
    reprinting.value = false
  }
}

function finish() {
  const wasClosed = result.value?.kind === 'success' || result.value?.kind === 'skipped'
  open.value = false
  if (wasClosed) emit('closed')
}

// Immediately: the sessions list mounts this already open.
watch(open, (isOpen) => {
  if (isOpen) loadPreview()
}, { immediate: true })
</script>
