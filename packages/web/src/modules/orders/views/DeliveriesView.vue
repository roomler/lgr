<template>
  <!-- FR-35 (#1437): the deliveries of the sales documents, newest first: each with its handover protocol (PPP) and the
       certificate (CERT) covering it. A delivery is made here (a document picked first), from the sales list's badge
       or from the document's form and Print dialog. -->
  <ListScaffold
    grid-id="orders.deliveries"
    :title="$t('nav.deliveries')"
    :headers="headers"
    :items="items"
    :loading="loading"
    :pagination="pagination"
    :has-active-filters="hasActiveFilters"
    :empty="{ icon: 'mdi-truck-delivery-outline', title: $t('orders.deliveries.empty'), description: $t('orders.deliveries.emptyHint') }"
    :empty-filtered="{ title: $t('list.noMatches'), description: $t('list.adjustFilters') }"
    @update:options="onUpdateOptions"
  >
    <template #actions>
      <responsive-btn v-cap="['sales-docs.create', 'sales-docs.edit']" color="primary" icon="mdi-plus" data-testid="delivery-new" @click="createOpen = true">
        {{ $t('orders.deliveries.create') }}
      </responsive-btn>
    </template>

    <template #empty-actions="{ filtered }">
      <responsive-btn v-if="!filtered" v-cap="['sales-docs.create', 'sales-docs.edit']" color="primary" icon="mdi-plus" @click="createOpen = true">
        {{ $t('orders.deliveries.create') }}
      </responsive-btn>
    </template>

    <template #filters>
      <FilterBar v-model:search="search">
        <v-col cols="12" sm="6" md="3">
          <SalesDocumentPicker v-model="documentFilter" any-status :preset="documentPreset" :label="$t('orders.deliveries.colDocument')" @picked="onDocumentPicked" />
        </v-col>
        <v-col cols="12" sm="6" md="3">
          <ContactFilterField v-model="contactFilter" :org-url="appStore.orgUrl()" side="customer" />
        </v-col>
        <v-col cols="12" sm="6" md="2">
          <v-select
            v-model="statusFilter"
            :items="statusOptions"
            :label="$t('common.status')"
            density="compact"
            hide-details
            clearable
            data-testid="deliveries-status-filter"
          />
        </v-col>
        <v-col cols="12" sm="6" md="2">
          <DateField v-model="dateFrom" :label="$t('invoicing.dateFrom')" />
        </v-col>
        <v-col cols="12" sm="6" md="2">
          <DateField v-model="dateTo" :label="$t('invoicing.dateTo')" />
        </v-col>
      </FilterBar>
    </template>

    <template #item.number="{ item }">
      <span class="text-no-wrap"><EntityLink :label="item.number" :to="{ name: 'orders.deliveries.detail', params: { id: item._id } }" /></span>
    </template>
    <template #item.pppNumber="{ item }">
      <button type="button" class="print-link text-primary text-no-wrap" :title="$t('orders.deliveries.printPpp')" :data-testid="`deliveries-ppp-${item.number}`" @click.stop="printPpp(item)">
        <v-icon size="12" class="mr-1">mdi-file-pdf-box</v-icon>{{ item.pppNumber }}
      </button>
    </template>
    <template #item.invoiceNumber="{ item }">
      <EntityLink class="text-no-wrap" :label="item.invoiceNumber || '…'" :href="documentHref(item.invoiceId)" />
      <div v-if="item.invoiceType" class="text-caption text-medium-emphasis">{{ $t(`invoicing.docType.${item.invoiceType}`) }}</div>
    </template>
    <template #item.contactName="{ item }">
      <span class="cell-clip" :title="item.contactName">{{ item.contactName || '—' }}</span>
    </template>
    <template #item.date="{ item }">{{ formatDate(item.date) }}</template>
    <template #item.certificateNumber="{ item }">
      <span class="text-no-wrap">{{ item.certificateNumber || '—' }}</span>
    </template>
    <template #item.status="{ item }">
      <v-chip size="x-small" label :color="item.status === 'active' ? 'success' : 'grey'">{{ $t(`orders.deliveries.status.${item.status}`) }}</v-chip>
    </template>
    <template #item.actions="{ item }">
      <RowActionsMenu :actions="rowActions(item)" />
    </template>

    <DeliveryCreateDialog v-model="createOpen" :invoice-id="createFor" @created="onCreated" />
    <DeliveryStornoDialog
      v-model="storno.open.value"
      :title="storno.title.value"
      :warning="storno.warning.value"
      :loading="storno.saving.value"
      @confirm="storno.confirm"
    />
  </ListScaffold>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { formatDate } from 'ui-shared/format'
import { usePaginatedTable } from 'ui-shared/composables/usePaginatedTable'
import { useSearchDebounce } from 'ui-shared/composables/useSearchDebounce'
import { useListQueryState } from 'ui-shared/composables/useListQueryState'
import { useContactFilter } from 'ui-shared/composables/useContactFilter'
import { useAccess } from 'ui-shared/access/useAccess'
import { appHref } from 'ui-shared/nav/navigate'
import ContactFilterField from 'ui-shared/components/ContactFilterField.vue'
import EntityLink from 'ui-shared/components/EntityLink'
import ResponsiveBtn from 'ui-shared/components/ResponsiveBtn'
import ListScaffold from 'ui-shared/components/ListScaffold.vue'
import FilterBar from 'ui-shared/components/FilterBar.vue'
import DateField from 'ui-shared/components/DateField.vue'
import RowActionsMenu, { type RowAction } from 'ui-shared/components/RowActionsMenu.vue'
import { useAppStore } from '../../invoicing/store/app.store'
import { deliveriesListPath, getDocumentDeliveries, type DeliveryRow } from '../../invoicing/api/deliveries'
import type { DocumentRow } from '../../invoicing/api/documents'
import { useDeliveryPrints } from '../../invoicing/composables/deliveries'
import { useDeliveryStorno } from '../../invoicing/composables/delivery-storno'
import SalesDocumentPicker from '../../invoicing/components/deliveries/SalesDocumentPicker.vue'
import DeliveryCreateDialog from '../../invoicing/components/deliveries/DeliveryCreateDialog.vue'
import DeliveryStornoDialog from '../../invoicing/components/deliveries/DeliveryStornoDialog.vue'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const appStore = useAppStore()
const access = useAccess()
const { printPpp } = useDeliveryPrints()

const { search, debouncedSearch } = useSearchDebounce()
const { contactFilter, contactQueryParam, withContactFilter } = useContactFilter()
const documentFilter = ref<string | null>(null)
const statusFilter = ref<'active' | 'storno' | null>(null)
const dateFrom = ref('')
const dateTo = ref('')
const createOpen = ref(false)
/** The document a create opened from the address (`?new=1&invoiceId=`) is for; null: picked in the dialog. */
const createFor = ref<string | null>(null)

const statusOptions = computed(() => (['active', 'storno'] as const).map(value => ({ value, title: t(`orders.deliveries.status.${value}`) })))
const hasActiveFilters = computed(() => !!debouncedSearch.value || !!contactFilter.value || !!documentFilter.value || !!statusFilter.value || !!dateFrom.value || !!dateTo.value)

const filters = computed(() => {
  const f: Record<string, string> = {}
  if (debouncedSearch.value) f.q = debouncedSearch.value
  if (documentFilter.value) f.invoiceId = documentFilter.value
  if (statusFilter.value) f.status = statusFilter.value
  if (dateFrom.value) f.startDate = dateFrom.value
  if (dateTo.value) f.endDate = dateTo.value
  return withContactFilter(f)
})

// FR-05 (#12): the grid's state in the querystring; declared before usePaginatedTable.
useListQueryState([
  { key: 'q', ref: search, mirror: debouncedSearch },
  contactQueryParam,
  { key: 'invoiceId', ref: documentFilter, sanitize: (v: unknown) => (typeof v === 'string' && /^[a-f\d]{24}$/i.test(v) ? v : undefined) },
  { key: 'status', ref: statusFilter, sanitize: (v: unknown) => (v === 'active' || v === 'storno' ? v : undefined) },
  { key: 'from', ref: dateFrom, codec: 'date' },
  { key: 'to', ref: dateTo, codec: 'date' },
])

/**
 * The filter's document by its number: opened with `?invoiceId=` (a document's „Доставки" link, a bookmark), the
 * picker's first page may not hold it, and it showed the bare id.
 */
const documentPreset = ref<{ _id: string; number: string; contactName?: string } | null>(null)
function onDocumentPicked(row: DocumentRow | null) {
  documentPreset.value = row ? { _id: row._id, number: row.number || row.invoiceNumber || '', contactName: row.contactName } : null
}
watch(documentFilter, async (id) => {
  if (!id || documentPreset.value?._id === id) return
  try {
    const answer = await getDocumentDeliveries(id)
    if (documentFilter.value === id) documentPreset.value = { _id: id, number: answer.invoice.invoiceNumber }
  } catch {
    // Not found, or not this role's: the filter still holds, and the list says what it finds.
  }
}, { immediate: true })

const { items, loading, pagination, fetchItems, onUpdateOptions } = usePaginatedTable({
  url: computed(() => deliveriesListPath()),
  entityKey: 'deliveries',
  filters,
  urlSync: true,
  // The server lists newest first, by date then number, and sorts by nothing else.
  defaultSortBy: 'date',
  defaultSortOrder: 'desc',
  defaultSize: 50,
  firstPage: 1,
})

const headers = computed(() => [
  { title: 'DEL', key: 'number', sortable: false },
  { title: t('orders.deliveries.colPpp'), key: 'pppNumber', sortable: false },
  { title: t('orders.deliveries.colDocument'), key: 'invoiceNumber', sortable: false },
  { title: t('invoicing.customer'), key: 'contactName', sortable: false },
  { title: t('common.date'), key: 'date', sortable: false },
  { title: t('orders.deliveries.colCert'), key: 'certificateNumber', sortable: false },
  { title: t('common.status'), key: 'status', sortable: false },
  { title: '', key: 'actions', sortable: false, align: 'end' as const, width: 48 },
])

/** The sales document's form: a page of Invoicing, so a path (`appHref`), never a route name of another module. */
const documentHref = (id: string) => appHref('invoicing', `/invoicing/invoices/${id}/edit`)

const writes = access.can(['sales-docs.create', 'sales-docs.edit'])

function rowActions(item: DeliveryRow): RowAction[] {
  return [
    { key: 'open', label: t('common.open'), icon: 'mdi-open-in-app', to: { name: 'orders.deliveries.detail', params: { id: item._id } } },
    { key: 'print', label: t('orders.deliveries.printPpp'), icon: 'mdi-printer', handler: () => printPpp(item) },
    { key: 'document', label: t('orders.deliveries.openDocument'), icon: 'mdi-file-document-outline', href: documentHref(item.invoiceId) },
    { key: 'storno', label: t('orders.deliveries.storno'), icon: 'mdi-cancel', color: 'error', divider: true, show: item.status === 'active' && writes, handler: () => storno.askDelivery(item) },
  ]
}

const storno = useDeliveryStorno(() => fetchItems())

function onCreated() {
  void fetchItems()
}

/** `?new=1` (optionally `&for=<document id>`) opens the create dialog, then leaves the address. */
function openFromQuery() {
  if (route.query.new === undefined) return
  const forId = typeof route.query.for === 'string' ? route.query.for : null
  const { new: _new, for: _for, ...rest } = route.query
  router.replace({ query: rest }).catch(() => { /* duplicate navigation */ })
  createFor.value = forId
  createOpen.value = true
}
watch(() => route.query.new, () => openFromQuery())
watch(createOpen, (open) => { if (!open) createFor.value = null })

onMounted(() => {
  void fetchItems()
  openFromQuery()
})
</script>

<style scoped>
.print-link {
  display: inline-flex;
  align-items: center;
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  cursor: pointer;
}
.print-link:hover,
.print-link:focus-visible {
  text-decoration: underline;
}
</style>
