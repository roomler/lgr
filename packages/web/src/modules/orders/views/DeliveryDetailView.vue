<template>
  <!-- FR-35: one delivery: its lines and quantities, its document, its handover protocol (PPP) and the certificate (CERT)
       covering it; printed from here, reversed by a storno (R5). Under it, all of its document's deliveries and
       certificates, where a certificate over several is made. -->
  <v-container fluid>
    <div class="d-flex align-center flex-wrap ga-2 mb-3">
      <v-btn variant="text" prepend-icon="mdi-arrow-left" :to="{ name: 'orders.deliveries' }">{{ $t('nav.deliveries') }}</v-btn>
      <h1 class="text-h5">{{ detail ? $t('orders.deliveries.detailTitle', { number: detail.delivery.number }) : $t('nav.deliveries') }}</h1>
      <v-chip v-if="detail" size="small" label :color="detail.delivery.status === 'active' ? 'success' : 'grey'" data-testid="delivery-status">
        {{ $t(`orders.deliveries.status.${detail.delivery.status}`) }}
      </v-chip>
      <v-spacer />
      <template v-if="detail">
        <v-btn variant="outlined" prepend-icon="mdi-printer" :loading="busy === detail.delivery._id" data-testid="delivery-detail-print" @click="printPpp(detail.delivery)">
          {{ $t('orders.deliveries.printPpp') }}
        </v-btn>
        <v-btn
          v-if="detail.delivery.status === 'active'"
          v-cap="['sales-docs.create', 'sales-docs.edit']"
          variant="outlined"
          color="error"
          prepend-icon="mdi-cancel"
          data-testid="delivery-detail-storno"
          @click="storno.askDelivery({ ...detail.delivery, certificateNumber: detail.certificate?.number ?? null })"
        >
          {{ $t('orders.deliveries.storno') }}
        </v-btn>
      </template>
    </div>

    <v-progress-linear v-if="loading" indeterminate color="primary" class="mb-2" />
    <v-alert v-if="loadError" type="error" variant="tonal" class="mb-3">{{ loadError }}</v-alert>

    <template v-if="detail">
      <v-card variant="outlined" class="mb-4">
        <v-card-text>
          <v-row dense>
            <v-col cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ $t('orders.deliveries.colPpp') }}</div>
              <div class="font-weight-medium" data-testid="delivery-detail-ppp">{{ detail.delivery.pppNumber }}</div>
            </v-col>
            <v-col cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ $t('orders.deliveries.colDocument') }}</div>
              <EntityLink v-if="detail.invoice" :label="detail.invoice.invoiceNumber" :href="appHref('invoicing', `/invoicing/invoices/${detail.invoice._id}/edit`)" />
              <span v-if="detail.invoice" class="text-caption text-medium-emphasis ml-1">{{ $t(`invoicing.docType.${detail.invoice.type}`) }}</span>
            </v-col>
            <v-col cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ $t('invoicing.customer') }}</div>
              <div>{{ detail.delivery.contactName || '—' }}</div>
            </v-col>
            <v-col cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ $t('common.date') }}</div>
              <div>{{ formatDate(detail.delivery.date) }}</div>
            </v-col>
            <v-col cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ $t('orders.deliveries.colCert') }}</div>
              <div v-if="detail.certificate" class="d-flex align-center ga-1">
                <span class="font-weight-medium" data-testid="delivery-detail-cert">{{ detail.certificate.number }}</span>
                <v-btn icon="mdi-printer" size="x-small" variant="text" :loading="busy === detail.certificate._id" :title="$t('orders.deliveries.printCert')" :aria-label="$t('orders.deliveries.printCert')" @click="printCert(detail.certificate)" />
                <v-btn
                  v-cap="['sales-docs.create', 'sales-docs.edit']"
                  icon="mdi-cancel"
                  size="x-small"
                  variant="text"
                  color="error"
                  :title="$t('orders.deliveries.storno')"
                  :aria-label="$t('orders.deliveries.storno')"
                  @click="storno.askCertificate(detail.certificate)"
                />
              </div>
              <div v-else>—</div>
            </v-col>
            <v-col cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ $t('orders.deliveries.receivedBy') }}</div>
              <div>{{ detail.delivery.receivedBy || '—' }}</div>
            </v-col>
            <v-col cols="12" md="6">
              <div class="text-caption text-medium-emphasis">{{ $t('orders.deliveries.note') }}</div>
              <div class="text-pre-wrap">{{ detail.delivery.note || '—' }}</div>
            </v-col>
            <v-col v-if="detail.delivery.status === 'storno'" cols="12">
              <v-alert type="info" variant="tonal" density="compact" data-testid="delivery-detail-storno-info">
                {{ $t('orders.deliveries.stornoInfo', { date: formatDate(detail.delivery.stornoAt), reason: detail.delivery.stornoReason || '' }) }}
              </v-alert>
            </v-col>
          </v-row>
        </v-card-text>
      </v-card>

      <strong class="d-block mb-1">{{ $t('orders.deliveries.lines') }}</strong>
      <v-table density="compact" class="mb-6" data-testid="delivery-detail-lines">
        <thead>
          <tr>
            <th>#</th>
            <th>{{ $t('orders.deliveries.line') }}</th>
            <th>{{ $t('orders.deliveries.unit') }}</th>
            <th class="text-end">{{ $t('orders.deliveries.quantity') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(l, i) in detail.delivery.lines" :key="l.lineId">
            <td>{{ i + 1 }}</td>
            <td>{{ l.name }}</td>
            <td>{{ l.unit }}</td>
            <td class="text-end">{{ formatQuantity(l.quantity) }}</td>
          </tr>
        </tbody>
      </v-table>

      <h2 class="text-h6 mb-2">{{ $t('orders.deliveries.panelTitle', { number: detail.invoice?.invoiceNumber || '' }) }}</h2>
      <DocumentDeliveriesPanel ref="panel" :invoice-id="detail.delivery.invoiceId" @changed="load" />
    </template>

    <DeliveryStornoDialog
      v-model="storno.open.value"
      :title="storno.title.value"
      :warning="storno.warning.value"
      :loading="storno.saving.value"
      @confirm="storno.confirm"
    />
  </v-container>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { formatDate, formatQuantity } from 'ui-shared/format'
import { appHref } from 'ui-shared/nav/navigate'
import EntityLink from 'ui-shared/components/EntityLink'
import { getDelivery, type DeliveryDetail } from '../../invoicing/api/deliveries'
import { deliveryRefusal, useDeliveryPrints } from '../../invoicing/composables/deliveries'
import { useDeliveryStorno } from '../../invoicing/composables/delivery-storno'
import DocumentDeliveriesPanel from '../../invoicing/components/deliveries/DocumentDeliveriesPanel.vue'
import DeliveryStornoDialog from '../../invoicing/components/deliveries/DeliveryStornoDialog.vue'

const { t } = useI18n()
const route = useRoute()
const { busy, printPpp, printCert } = useDeliveryPrints()

const detail = ref<DeliveryDetail | null>(null)
const loading = ref(false)
const loadError = ref('')
const panel = ref<InstanceType<typeof DocumentDeliveriesPanel> | null>(null)

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    detail.value = await getDelivery(String(route.params.id))
  } catch (e: unknown) {
    loadError.value = deliveryRefusal(e, t('common.operationFailed'))
  } finally {
    loading.value = false
  }
}

const storno = useDeliveryStorno(async () => {
  await load()
  await panel.value?.reload()
})

onMounted(load)
</script>
