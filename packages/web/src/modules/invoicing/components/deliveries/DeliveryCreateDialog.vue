<template>
  <!-- FR-35: a new delivery of a sales document, with its handover protocol (PPP) issued with it (R3), and optionally a
       certificate (CERT) over it. Its lines start at all that remains (R4); the server refuses an over-delivery. -->
  <v-dialog :model-value="modelValue" max-width="860" scrollable @update:model-value="emit('update:modelValue', $event)">
    <v-card data-testid="delivery-create-dialog">
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2">mdi-truck-delivery-outline</v-icon>
        <span>{{ $t('orders.deliveries.createTitle') }}</span>
        <span v-if="info" class="ml-2 text-medium-emphasis">· {{ info.invoice.invoiceNumber }}</span>
      </v-card-title>
      <v-card-text>
        <SalesDocumentPicker v-if="!invoiceId" v-model="docId" class="mb-3" />
        <v-progress-linear v-if="loadingInfo" indeterminate color="primary" class="mb-2" />
        <v-alert v-if="loadError" type="error" variant="tonal" density="compact" class="mb-2">{{ loadError }}</v-alert>
        <template v-if="info">
          <v-alert v-if="!deliverable" type="info" variant="tonal" density="compact" class="mb-2" data-testid="delivery-not-deliverable">
            {{ $t(info.inScope ? 'orders.deliveries.notDeliverable' : 'orders.deliveries.notInScope') }}
          </v-alert>
          <v-alert v-else-if="!anyRemaining" type="success" variant="tonal" density="compact" class="mb-2" data-testid="delivery-nothing-remains">
            {{ $t('orders.deliveries.nothingRemains') }}
          </v-alert>
          <template v-else>
            <DeliveryLinesEditor v-model="quantities" :lines="info.lines" />
            <v-row dense class="mt-3">
              <v-col cols="12" sm="4">
                <DateField v-model="date" :label="$t('orders.deliveries.date')" :min="earliest" :max="latest" data-testid="delivery-date" />
              </v-col>
              <v-col cols="12" sm="8">
                <v-text-field v-model="receivedBy" :label="$t('orders.deliveries.receivedBy')" :maxlength="200" density="compact" hide-details="auto" data-testid="delivery-received-by" />
              </v-col>
              <v-col cols="12">
                <v-textarea
                  v-model="note"
                  :label="$t('orders.deliveries.note')"
                  :hint="$t('orders.deliveries.noteHint')"
                  persistent-hint
                  :counter="1000"
                  :maxlength="1000"
                  rows="2"
                  auto-grow
                  density="compact"
                  data-testid="delivery-note"
                />
              </v-col>
            </v-row>
            <v-checkbox-btn v-model="withCertificate" class="flex-0-0" :label="$t('orders.deliveries.withCertificate')" data-testid="delivery-with-certificate" />
            <v-checkbox-btn v-model="printAfter" class="flex-0-0" :label="$t('orders.deliveries.printAfter')" data-testid="delivery-print-after" />
          </template>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn :disabled="saving" @click="emit('update:modelValue', false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn
          v-cap="['sales-docs.create', 'sales-docs.edit']"
          color="primary"
          :loading="saving"
          :disabled="!canSave"
          data-testid="delivery-create-confirm"
          @click="save"
        >
          {{ $t('orders.deliveries.create') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useFigures } from 'ui-shared/composables/typed-figures'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import DateField from 'ui-shared/components/DateField.vue'
import { useOrgDay } from 'ui-shared/composables/useOrgDay'
import { createDelivery, getDocumentDeliveries, type Delivery, type DeliveryCertificate, type DeliveryState, type DocumentDeliveries } from '../../api/deliveries'
import { allRemaining, chosenLines, deliveryRefusal, overRemaining, useDeliveryPrints } from '../../composables/deliveries'
import SalesDocumentPicker from './SalesDocumentPicker.vue'
import DeliveryLinesEditor from './DeliveryLinesEditor.vue'

const props = defineProps<{
  modelValue: boolean
  /** The document; null: the person picks one in the dialog. */
  invoiceId?: string | null
}>()
const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  created: [made: { delivery: Delivery; certificate: DeliveryCertificate | null; state: DeliveryState }]
}>()

const { t } = useI18n()
const { figuresRead } = useFigures()
const { showSuccess, showError } = useSnackbar()
const { printPpp, printCert } = useDeliveryPrints()

const docId = ref<string | null>(null)
const info = ref<DocumentDeliveries | null>(null)
const loadingInfo = ref(false)
const loadError = ref('')
const quantities = ref<Record<string, number>>({})
const date = ref('')
const receivedBy = ref('')
const note = ref('')
const withCertificate = ref(false)
const printAfter = ref(true)
const saving = ref(false)

/** The dates the server takes (`invalid_date` otherwise): from 1 January of last year to the org's today. */
const orgDay = useOrgDay()
const latest = computed(() => orgDay.today())
const earliest = computed(() => `${Number(latest.value.slice(0, 4)) - 1}-01-01`)

const deliverable = computed(() => !!info.value?.inScope && !['draft', 'voided', 'cancelled'].includes(info.value.invoice.status))
const anyRemaining = computed(() => !!info.value?.lines.some(l => l.remaining > 0))
const chosen = computed(() => (info.value ? chosenLines(info.value.lines, quantities.value) : []))
const canSave = computed(() => deliverable.value && chosen.value.length > 0 && !overRemaining(info.value!.lines, quantities.value))

let asked = 0
/** Read the document's lines and what remains of each; `keep`: the person's quantities stay (after a refusal). */
async function load(id: string | null, keep = false) {
  const mine = ++asked
  if (!keep) {
    info.value = null
    quantities.value = {}
  }
  loadError.value = ''
  if (!id) return
  loadingInfo.value = true
  try {
    const answer = await getDocumentDeliveries(id)
    if (mine !== asked) return
    info.value = answer
    if (!keep) quantities.value = allRemaining(answer.lines)
  } catch (e: unknown) {
    if (mine === asked) loadError.value = deliveryRefusal(e, t('common.operationFailed'))
  } finally {
    if (mine === asked) loadingInfo.value = false
  }
}

watch(() => props.modelValue, (open) => {
  if (!open) return
  docId.value = props.invoiceId ?? null
  date.value = ''
  receivedBy.value = ''
  note.value = ''
  withCertificate.value = false
  printAfter.value = true
  void load(docId.value)
}, { immediate: true })
watch(docId, (id) => { if (props.modelValue && id !== info.value?.invoice._id) void load(id) })

async function save() {
  if (!figuresRead()) return
  if (!info.value || !canSave.value) return
  saving.value = true
  try {
    const made = await createDelivery({
      invoiceId: info.value.invoice._id,
      lines: chosen.value,
      ...(date.value ? { date: date.value } : {}),
      ...(receivedBy.value.trim() ? { receivedBy: receivedBy.value.trim() } : {}),
      ...(note.value.trim() ? { note: note.value.trim() } : {}),
      ...(withCertificate.value ? { withCertificate: true } : {}),
    })
    showSuccess(made.certificate
      ? t('orders.deliveries.createdWithCert', { number: made.delivery.number, ppp: made.delivery.pppNumber, cert: made.certificate.number })
      : t('orders.deliveries.created', { number: made.delivery.number, ppp: made.delivery.pppNumber }))
    emit('created', made)
    emit('update:modelValue', false)
    if (printAfter.value) {
      await printPpp(made.delivery)
      if (made.certificate) await printCert(made.certificate)
    }
  } catch (e: unknown) {
    showError(deliveryRefusal(e, t('common.operationFailed')))
    // What remains may have changed under it (another delivery a moment ago): read it again.
    void load(info.value?.invoice._id ?? null, true)
  } finally {
    saving.value = false
  }
}
</script>
