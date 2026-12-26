<template>
  <!-- FR-35: one sales document's deliveries (DEL, each with its PPP) and certificates (CERT): each printable, each
       reversed by a storno, and a new delivery while anything remains. The sales list's badge, the document form's
       Deliveries button and a delivery's page all show this. -->
  <div data-testid="document-deliveries">
    <v-progress-linear v-if="loading" indeterminate color="primary" class="mb-2" />
    <v-alert v-if="loadError" type="error" variant="tonal" density="compact" class="mb-2">{{ loadError }}</v-alert>

    <template v-if="info">
      <div class="d-flex align-center flex-wrap ga-2 mb-3">
        <v-chip size="small" label :color="deliveryStatusColor(info.deliveryStatus)" data-testid="document-delivery-status">
          {{ $t(`orders.deliveries.docStatus.${info.deliveryStatus}`) }}
        </v-chip>
        <v-chip
          v-if="info.required && info.deliveryStatus !== 'full'"
          size="small"
          label
          color="warning"
          prepend-icon="mdi-alert-outline"
          data-testid="document-delivery-required"
        >
          {{ $t('orders.deliveries.notFullyDelivered') }}
        </v-chip>
        <v-spacer />
        <v-btn
          v-if="info.inScope && deliverable && anyRemaining"
          v-cap="['sales-docs.create', 'sales-docs.edit']"
          color="primary"
          size="small"
          prepend-icon="mdi-plus"
          data-testid="delivery-add"
          @click="createOpen = true"
        >
          {{ $t('orders.deliveries.add') }}
        </v-btn>
        <v-btn
          v-if="uncertified.length"
          v-cap="['sales-docs.create', 'sales-docs.edit']"
          variant="outlined"
          size="small"
          prepend-icon="mdi-certificate-outline"
          data-testid="certificate-add"
          @click="startCertificate"
        >
          {{ $t('orders.deliveries.certCreate') }}
        </v-btn>
      </div>

      <v-alert v-if="!info.inScope" type="info" variant="tonal" density="compact" class="mb-2">{{ $t('orders.deliveries.notInScope') }}</v-alert>

      <!-- A certificate over chosen deliveries of this document (R3): the active ones no certificate covers. -->
      <v-card v-if="certPicking" variant="outlined" class="mb-3 pa-3" data-testid="certificate-pick">
        <div class="text-body-2 mb-2">{{ $t('orders.deliveries.certPickHint') }}</div>
        <v-checkbox-btn
          v-for="d in uncertified"
          :key="d._id"
          v-model="certPick"
          :value="d._id"
          class="flex-0-0"
          :label="`${d.number} · ${d.pppNumber} · ${formatDate(d.date)}`"
          :data-testid="`certificate-pick-${d.number}`"
        />
        <div class="d-flex ga-2 mt-2">
          <v-spacer />
          <v-btn size="small" @click="certPicking = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn
            v-cap="['sales-docs.create', 'sales-docs.edit']"
            size="small"
            color="primary"
            :disabled="!certPick.length"
            :loading="certSaving"
            data-testid="certificate-pick-confirm"
            @click="makeCertificate"
          >
            {{ $t('orders.deliveries.certCreateConfirm') }}
          </v-btn>
        </div>
      </v-card>

      <strong class="d-block mb-1">{{ $t('nav.deliveries') }}</strong>
      <v-table v-if="info.deliveries.length" density="compact" class="mb-4" data-testid="document-deliveries-table">
        <thead>
          <tr>
            <th>DEL</th>
            <th>{{ $t('orders.deliveries.colPpp') }}</th>
            <th>{{ $t('common.date') }}</th>
            <th>{{ $t('orders.deliveries.receivedBy') }}</th>
            <th>{{ $t('orders.deliveries.colCert') }}</th>
            <th>{{ $t('common.status') }}</th>
            <th class="text-end" />
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in info.deliveries" :key="d._id" :class="{ 'text-disabled': d.status === 'storno' }" :data-testid="`delivery-row-${d.number}`">
            <td class="text-no-wrap">
              <a :href="appHref('orders', `/orders/deliveries/${d._id}`)" class="entity-link" @click="emit('navigate')">{{ d.number }}</a>
            </td>
            <td class="text-no-wrap">{{ d.pppNumber }}</td>
            <td class="text-no-wrap">{{ formatDate(d.date) }}</td>
            <td class="cell-clip" :title="d.receivedBy">{{ d.receivedBy || '—' }}</td>
            <td class="text-no-wrap">{{ d.certificateNumber || '—' }}</td>
            <td>
              <v-chip size="x-small" label :color="d.status === 'active' ? 'success' : 'grey'">{{ $t(`orders.deliveries.status.${d.status}`) }}</v-chip>
              <div v-if="d.status === 'storno' && d.stornoReason" class="text-caption cell-clip" :title="d.stornoReason">{{ d.stornoReason }}</div>
            </td>
            <td class="text-end text-no-wrap">
              <v-btn
                icon="mdi-printer"
                size="small"
                variant="text"
                :loading="busy === d._id"
                :title="$t('orders.deliveries.printPpp')"
                :aria-label="$t('orders.deliveries.printPpp')"
                :data-testid="`delivery-print-${d.number}`"
                @click="printPpp(d)"
              />
              <v-btn
                v-if="d.status === 'active'"
                v-cap="['sales-docs.create', 'sales-docs.edit']"
                icon="mdi-cancel"
                size="small"
                variant="text"
                color="error"
                :title="$t('orders.deliveries.storno')"
                :aria-label="$t('orders.deliveries.storno')"
                :data-testid="`delivery-storno-${d.number}`"
                @click="storno.askDelivery(d)"
              />
            </td>
          </tr>
        </tbody>
      </v-table>
      <div v-else class="text-body-2 text-medium-emphasis mb-4">{{ $t('orders.deliveries.noneYet') }}</div>

      <strong class="d-block mb-1">{{ $t('orders.deliveries.certificates') }}</strong>
      <v-table v-if="info.certificates.length" density="compact" class="mb-2" data-testid="document-certificates-table">
        <thead>
          <tr>
            <th>CERT</th>
            <th>{{ $t('orders.deliveries.covers') }}</th>
            <th>{{ $t('common.date') }}</th>
            <th>{{ $t('common.status') }}</th>
            <th class="text-end" />
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in info.certificates" :key="c._id" :class="{ 'text-disabled': c.status === 'storno' }" :data-testid="`certificate-row-${c.number}`">
            <td class="text-no-wrap">{{ c.number }}</td>
            <td>{{ coveredNumbers(c) }}</td>
            <td class="text-no-wrap">{{ formatDate(c.date) }}</td>
            <td>
              <v-chip size="x-small" label :color="c.status === 'active' ? 'success' : 'grey'">{{ $t(`orders.deliveries.status.${c.status}`) }}</v-chip>
              <div v-if="c.status === 'storno' && c.stornoReason" class="text-caption cell-clip" :title="c.stornoReason">{{ c.stornoReason }}</div>
            </td>
            <td class="text-end text-no-wrap">
              <v-btn
                icon="mdi-printer"
                size="small"
                variant="text"
                :loading="busy === c._id"
                :title="$t('orders.deliveries.printCert')"
                :aria-label="$t('orders.deliveries.printCert')"
                :data-testid="`certificate-print-${c.number}`"
                @click="printCert(c)"
              />
              <v-btn
                v-if="c.status === 'active'"
                v-cap="['sales-docs.create', 'sales-docs.edit']"
                icon="mdi-cancel"
                size="small"
                variant="text"
                color="error"
                :title="$t('orders.deliveries.storno')"
                :aria-label="$t('orders.deliveries.storno')"
                :data-testid="`certificate-storno-${c.number}`"
                @click="storno.askCertificate(c)"
              />
            </td>
          </tr>
        </tbody>
      </v-table>
      <div v-else class="text-body-2 text-medium-emphasis mb-2">{{ $t('orders.deliveries.noCertificates') }}</div>

      <!-- R7: a document printed before its numbers became a delivery (the migration has not reached it yet): its numbers,
           reprinted by the old print, which issues none. -->
      <div v-if="legacy.length" class="text-caption mt-2" data-testid="document-deliveries-legacy">
        {{ $t('orders.deliveries.legacy') }}:
        <a v-for="c in legacy" :key="c.kind" href="#" class="mr-2" @click.prevent="printCompanion({ _id: info.invoice._id }, c)">{{ c.number }}</a>
      </div>
    </template>

    <DeliveryCreateDialog v-model="createOpen" :invoice-id="invoiceId" @created="onWritten($event.state)" />
    <DeliveryStornoDialog
      v-model="storno.open.value"
      :title="storno.title.value"
      :warning="storno.warning.value"
      :loading="storno.saving.value"
      @confirm="storno.confirm"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatDate } from 'ui-shared/format'
import { appHref } from 'ui-shared/nav/navigate'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { createCertificate, getDocumentDeliveries, type DeliveryCertificate, type DeliveryState, type DocumentDeliveries } from '../../api/deliveries'
import { deliveryRefusal, deliveryStatusColor, useDeliveryPrints } from '../../composables/deliveries'
import { useDeliveryStorno } from '../../composables/delivery-storno'
import { useRowPrint, type RowCompanion } from '../../composables/useRowPrint'
import DeliveryCreateDialog from './DeliveryCreateDialog.vue'
import DeliveryStornoDialog from './DeliveryStornoDialog.vue'

const props = defineProps<{ invoiceId: string }>()
const emit = defineEmits<{
  /** A write changed the document's deliveries: its new state (the list's badge, the form's button). */
  changed: [state: DeliveryState]
  /** The person followed a link off the panel (a dialog holding it closes). */
  navigate: []
}>()

const { t } = useI18n()
const { showSuccess, showError } = useSnackbar()
const { busy, printPpp, printCert } = useDeliveryPrints()
const { printCompanion } = useRowPrint()

const info = ref<DocumentDeliveries | null>(null)
const loading = ref(false)
const loadError = ref('')
const createOpen = ref(false)
const certPicking = ref(false)
const certPick = ref<string[]>([])
const certSaving = ref(false)

const deliverable = computed(() => !!info.value && !['draft', 'voided', 'cancelled'].includes(info.value.invoice.status))
const anyRemaining = computed(() => !!info.value?.lines.some(l => l.remaining > 0))
/** Active deliveries no active certificate covers: what a new certificate may take (R3). */
const uncertified = computed(() => (info.value?.deliveries ?? []).filter(d => d.status === 'active' && !d.certificateId))
const legacy = computed<RowCompanion[]>(() => {
  const l = info.value?.legacy
  if (!l || info.value!.deliveries.length) return []
  return [
    ...(l.certificateNumber ? [{ kind: 'certificate' as const, number: l.certificateNumber, i18n: 'export.certificate' }] : []),
    ...(l.ppProtocolNumber ? [{ kind: 'ppprotocol' as const, number: l.ppProtocolNumber, i18n: 'export.ppProtocol' }] : []),
  ]
})

function coveredNumbers(c: DeliveryCertificate): string {
  const byId = new Map((info.value?.deliveries ?? []).map(d => [d._id, d]))
  return c.deliveryIds.map(id => {
    const d = byId.get(String(id))
    return d ? `${d.number} (${d.pppNumber})` : '…'
  }).join(', ')
}

let asked = 0
async function load() {
  const mine = ++asked
  loading.value = true
  loadError.value = ''
  try {
    const answer = await getDocumentDeliveries(props.invoiceId)
    if (mine === asked) info.value = answer
  } catch (e: unknown) {
    if (mine === asked) loadError.value = deliveryRefusal(e, t('common.operationFailed'))
  } finally {
    if (mine === asked) loading.value = false
  }
}

/** After a write, or a refused one (no state): read again, and say the document's state as it is now. */
async function onWritten(state: DeliveryState | null) {
  if (state) emit('changed', state)
  await load()
  const now = info.value
  if (!state && now) emit('changed', { deliveryStatus: now.deliveryStatus, deliveryCount: now.deliveryCount, certificateCount: now.certificateCount })
}

const storno = useDeliveryStorno((state) => onWritten(state))

function startCertificate() {
  certPick.value = uncertified.value.map(d => d._id)
  certPicking.value = true
}

async function makeCertificate() {
  if (!info.value || !certPick.value.length) return
  certSaving.value = true
  try {
    const made = await createCertificate({ invoiceId: info.value.invoice._id, deliveryIds: [...certPick.value] })
    showSuccess(t('orders.deliveries.certCreated', { number: made.certificate.number }))
    certPicking.value = false
    await onWritten(made.state)
    await printCert(made.certificate)
  } catch (e: unknown) {
    showError(deliveryRefusal(e, t('common.operationFailed')))
    await load()
  } finally {
    certSaving.value = false
  }
}

watch(() => props.invoiceId, () => { certPicking.value = false; void load() }, { immediate: true })

defineExpose({ reload: load })
</script>

<style scoped>
td.cell-clip {
  max-width: 12em;
}
</style>
