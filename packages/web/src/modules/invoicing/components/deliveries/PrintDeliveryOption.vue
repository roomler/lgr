<template>
  <!-- FR-35: the Print dialog of an invoice, a credit or a debit note, in place of its CERT/PPP boxes: a new delivery
       with its handover protocol (PPP), all that remains unless the person changes it, optionally a certificate (CERT)
       over it, each printed with the document; and the protocols and certificates it already has, to print again.
       Opt-in on every print, as the boxes were. -->
  <div data-testid="print-deliveries">
    <div class="mb-1"><strong>{{ $t('orders.deliveries.printSection') }}</strong></div>
    <v-progress-linear v-if="loading" indeterminate color="primary" class="mb-1" />
    <div v-if="loadError" class="text-caption text-error mb-1">{{ loadError }}</div>

    <template v-if="offersCreate">
      <v-checkbox
        v-cap="['sales-docs.create', 'sales-docs.edit']"
        :model-value="modelValue.create"
        :label="$t('orders.deliveries.printCreate')"
        density="compact"
        hide-details
        data-testid="print-delivery-create"
        @update:model-value="patch({ create: !!$event })"
      />
      <div class="text-caption text-medium-emphasis option-hint">{{ $t('orders.deliveries.printCreateHint') }}</div>
      <template v-if="modelValue.create">
        <v-checkbox
          :model-value="modelValue.withCertificate"
          :label="$t('orders.deliveries.printWithCert')"
          density="compact"
          hide-details
          class="option-indent"
          data-testid="print-delivery-with-cert"
          @update:model-value="patch({ withCertificate: !!$event })"
        />
        <template v-if="editable && info">
          <button type="button" class="lines-toggle d-flex align-center ga-1 option-indent mt-1" data-testid="print-delivery-lines-toggle" @click="linesOpen = !linesOpen">
            <v-icon size="small">{{ linesOpen ? 'mdi-chevron-down' : 'mdi-chevron-right' }}</v-icon>
            <span>{{ $t('orders.deliveries.printEdit') }}</span>
          </button>
          <v-expand-transition>
            <div v-show="linesOpen" class="mt-1">
              <DeliveryLinesEditor :model-value="quantities" :lines="info.lines" @update:model-value="setQuantities" />
            </div>
          </v-expand-transition>
        </template>
      </template>
    </template>
    <div v-else-if="deliverable && info" class="text-caption text-medium-emphasis mb-1" data-testid="print-delivery-nothing-remains">
      {{ $t('orders.deliveries.printNothingRemains') }}
    </div>

    <template v-if="activeDeliveries.length || activeCertificates.length">
      <div class="text-caption text-medium-emphasis mt-2">{{ $t('orders.deliveries.printReprint') }}</div>
      <v-row dense>
        <v-col v-for="d in activeDeliveries" :key="d._id" cols="12" sm="6">
          <v-checkbox
            :model-value="modelValue.reprintDeliveries.includes(d._id)"
            :label="`${d.pppNumber} (${d.number})`"
            density="compact"
            hide-details
            :data-testid="`print-reprint-${d.pppNumber}`"
            @update:model-value="toggle('reprintDeliveries', d._id, !!$event)"
          />
        </v-col>
        <v-col v-for="c in activeCertificates" :key="c._id" cols="12" sm="6">
          <v-checkbox
            :model-value="modelValue.reprintCertificates.includes(c._id)"
            :label="c.number"
            density="compact"
            hide-details
            :data-testid="`print-reprint-${c.number}`"
            @update:model-value="toggle('reprintCertificates', c._id, !!$event)"
          />
        </v-col>
      </v-row>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { getDocumentDeliveries, type DocumentDeliveries } from '../../api/deliveries'
import { allRemaining, deliveryRefusal } from '../../composables/deliveries'
import type { PrintDeliveryChoice } from '../../composables/document-form/types'
import DeliveryLinesEditor from './DeliveryLinesEditor.vue'

const props = defineProps<{
  modelValue: PrintDeliveryChoice
  /** The stored document; null: a new one, issued by this print. */
  invoiceId: string | null
  /** The dialog is open: read the document's deliveries afresh each time. */
  open: boolean
  /**
   * Its lines may be chosen: an issued document. One this print issues has its lines saved again first (their ids
   * change), so its delivery takes all that remains when it is made.
   */
  editable: boolean
  /**
   * A delivery may be made by this print: it issues the document, or the stored document is issued and not reversed
   * (`printDeliverable`). A draft printed as it stands, or a voided document, would print and then be refused.
   */
  deliverable: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [choice: PrintDeliveryChoice] }>()

const info = ref<DocumentDeliveries | null>(null)
const loading = ref(false)
const linesOpen = ref(false)
const loadError = ref('')

const anyRemaining = computed(() => !info.value || info.value.lines.some(l => l.remaining > 0))
/** A delivery is offered while anything remains (and for a document this print issues), never where it is refused. */
const offersCreate = computed(() => props.deliverable && (!props.editable || anyRemaining.value))
const activeDeliveries = computed(() => (info.value?.deliveries ?? []).filter(d => d.status === 'active'))
const activeCertificates = computed(() => (info.value?.certificates ?? []).filter(c => c.status === 'active'))
const quantities = computed(() => props.modelValue.quantities ?? (info.value ? allRemaining(info.value.lines) : {}))

function patch(part: Partial<PrintDeliveryChoice>) {
  emit('update:modelValue', { ...props.modelValue, ...part })
}
function setQuantities(q: Record<string, number>) {
  patch({ quantities: q })
}
function toggle(key: 'reprintDeliveries' | 'reprintCertificates', id: string, on: boolean) {
  const set = new Set(props.modelValue[key])
  if (on) set.add(id)
  else set.delete(id)
  patch({ [key]: [...set] })
}

let asked = 0
async function load() {
  const mine = ++asked
  info.value = null
  loadError.value = ''
  if (!props.invoiceId) return
  loading.value = true
  try {
    const answer = await getDocumentDeliveries(props.invoiceId)
    if (mine === asked) info.value = answer
  } catch (e: unknown) {
    // Nothing to offer but the new delivery; why is said under it, and the print itself says what fails.
    if (mine === asked) loadError.value = deliveryRefusal(e, '')
  } finally {
    if (mine === asked) loading.value = false
  }
}

/**
 * `reload`: read the document's deliveries again, the choice kept: a print refused (an over-delivery since it opened)
 * calls it. `showLines`: a line's quantity stopped the print, and the lines may be folded.
 */
defineExpose({ reload: load, showLines: () => { linesOpen.value = true } })

watch(() => props.open, (open) => {
  if (!open) return
  linesOpen.value = false
  emit('update:modelValue', { create: false, quantities: null, withCertificate: false, reprintDeliveries: [], reprintCertificates: [] })
  void load()
}, { immediate: true })
</script>

<style scoped>
.option-hint,
.option-indent {
  margin-left: 40px;
}
.option-hint {
  margin-top: -4px;
}
.lines-toggle {
  background: none;
  border: 0;
  padding: 2px 0;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
</style>
