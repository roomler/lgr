<template>
  <!-- `scrollable`: the columns scroll between the title and the buttons, which stay in view. -->
  <v-dialog :model-value="modelValue" max-width="640" scrollable @update:model-value="onModel">
    <v-card data-testid="product-export-dialog">
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2">mdi-download</v-icon>
        <span>{{ $t('productExport.title') }}</span>
      </v-card-title>

      <v-card-text>
        <!-- What to export, each with how many articles it is. -->
        <v-radio-group v-model="scope" :label="$t('productExport.scope.label')" density="compact" hide-details data-testid="product-export-scope">
          <v-radio
            v-for="s in EXPORT_SCOPES"
            :key="s"
            :value="s"
            :label="scopeLabel(s)"
            :disabled="downloading || !scopeAvailable(s, counts)"
            :data-testid="`product-export-scope-${s}`"
          />
        </v-radio-group>

        <!-- Excel first: it is the default. A format the scope's count passes is disabled, and the reason is said. -->
        <v-radio-group v-model="format" :label="$t('common.format')" density="compact" inline hide-details class="mt-3" data-testid="product-export-format">
          <v-radio
            v-for="f in EXPORT_FORMATS"
            :key="f"
            :value="f"
            :label="FORMAT_LABELS[f]"
            :disabled="downloading || !formatAllowed(f, count)"
            :data-testid="`product-export-format-${f}`"
          />
        </v-radio-group>
        <div v-for="reason in refusals" :key="reason" class="text-body-2 text-medium-emphasis mt-1" data-testid="product-export-format-reason">
          <v-icon size="small" class="mr-1">mdi-information-outline</v-icon>{{ reason }}
        </div>

        <v-divider class="my-3" />

        <!-- The columns, as the invoice's Print dialog lists a grid's: tick, drag or move, Select all / Clear / Reset. -->
        <div class="d-flex align-center flex-wrap mb-1">
          <strong>{{ $t('export.columns') }}</strong>
          <span class="text-caption text-medium-emphasis ml-2" data-testid="product-export-columns-count">{{ $t('common.itemsSelected', { n: chosen.length }) }}</span>
          <v-spacer />
          <v-btn size="x-small" variant="text" data-testid="product-export-select-all" @click="choice = selectAllColumns(choice)">{{ $t('common.selectAll') }}</v-btn>
          <v-btn size="x-small" variant="text" data-testid="product-export-clear" @click="choice = clearColumns(choice)">{{ $t('common.selectNone') }}</v-btn>
          <v-btn size="x-small" variant="text" prepend-icon="mdi-restore" data-testid="product-export-reset" @click="resetColumns">{{ $t('grid.reset') }}</v-btn>
        </div>
        <p class="text-body-2 text-medium-emphasis px-2 mb-2">{{ $t('productExport.columnsHint') }}</p>
        <div data-testid="product-export-columns">
          <LineColumnList
            :entries="entries"
            @toggle="choice = toggleColumn(choice, $event)"
            @reorder="choice = reorderColumns(choice, $event)"
            @move="(key, dir) => { choice = moveColumn(choice, key, dir) }"
          />
        </div>

        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" data-testid="product-export-error">{{ error }}</v-alert>
      </v-card-text>

      <v-card-actions class="px-4 pb-3">
        <!-- A whole catalogue takes seconds: the button spins, and the line says what it waits for. -->
        <span v-if="downloading" class="text-body-2 text-medium-emphasis" data-testid="product-export-preparing">{{ $t('productExport.preparing') }}</span>
        <span v-else-if="!chosen.length" class="text-body-2 text-error" data-testid="product-export-no-columns">{{ $t('productExport.noColumns') }}</span>
        <v-spacer />
        <v-btn variant="text" :disabled="downloading" data-testid="product-export-cancel" @click="close">{{ $t('common.cancel') }}</v-btn>
        <v-btn
          color="primary"
          variant="flat"
          prepend-icon="mdi-download"
          :loading="downloading"
          :disabled="!canDownload"
          data-testid="product-export-download"
          @click="download"
        >
          {{ $t('common.download') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CapabilityId } from 'config/access'
import type { ProductExportFormat, ProductExportScope } from 'config/product-export'
import { formatNumber } from '../../format/format'
import { httpClient } from '../../composables/useHttpClient'
import { postDownloadAsSession } from '../../composables/useSessionDownload'
import { jwtUserId, orgIdFromStorage } from '../../composables/useStorageIdentity'
import { useGridColumns } from '../../composables/useGridColumns'
import { useProductTypes } from '../../composables/useProductTypes'
import { useProductColumns } from '../../composables/product-list/useProductColumns'
import type { ProductList } from '../../composables/product-list/useProductList'
import type { ProductSelection } from '../../composables/product-list/useProductSelection'
import type { LineColumnEntry } from '../../composables/useInvoiceLineColumns'
import { useAccess } from '../../access/useAccess'
import LineColumnList from '../LineColumnList.vue'
import {
  EXPORT_FORMATS,
  EXPORT_SCOPES,
  allScopeCountQuery,
  choiceOf,
  chosenColumns,
  clearColumns,
  countOf,
  defaultScope,
  exportChoiceKey,
  exportFailure,
  exportHeadings,
  exportRequest,
  filterMeta,
  formatAllowed,
  formatFor,
  formatRefusal,
  initialColumns,
  moveColumn,
  offeredColumns,
  readLastChoice,
  reorderColumns,
  scopeAvailable,
  selectAllColumns,
  toggleColumn,
  writeLastChoice,
  type ColumnChoice,
  type ScopeCounts,
} from './product-export-dialog'

/**
 * The Products page's Export (owner, 2026-12-10): the ticked articles, everything the filter shows on every page, or
 * every active article, as Excel or PDF, with the columns the person ticks and orders (`POST
 * /warehouse/product/export`, `config/product-export`). What it decides is `product-export-dialog.ts`'s; this wires it
 * to the page.
 *
 * Mounted when it opens (`v-if`): it reads the grid's column choice and the person's last export as they are then. The
 * selection, the filter and the counts are taken as they are at that moment too; the page cannot change behind a modal.
 */
const props = defineProps<{
  modelValue: boolean
  list: ProductList
  selection: ProductSelection
  orgUrl: string
  /** The page's title, which the file carries. */
  title: string
}>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>()

const { t, locale } = useI18n()
const tr = (key: string, params?: Record<string, unknown>) => (params ? t(key, params) : t(key))
const fmt = (n: number) => formatNumber(n, { lang: locale.value, maxDecimals: 0 })
const access = useAccess()
const { productTypeLabel } = useProductTypes()

const FORMAT_LABELS: Record<ProductExportFormat, string> = { xlsx: 'Excel (.xlsx)', pdf: 'PDF' }

// ── what the session may export, and how the grid shows it ──
const offered = computed(() => offeredColumns({
  seesCosts: access.can('products.costs'),
  seesSuppliers: props.list.seesSuppliers,
  sees: (cap: CapabilityId) => access.can(cap),
}))
// The grid's columns as the Products list draws them, under its key (`inventory.products`): its keys ARE the export's.
const { headers: gridHeaders } = useProductColumns({ seesSuppliers: props.list.seesSuppliers, activeFilter: toRef(props.list, 'activeFilter') })
const grid = useGridColumns({ headers: gridHeaders, gridId: () => 'inventory.products' })
const gridVisible = (): string[] => grid.effectiveHeaders.value.map((h: any) => String(h.key))
const headings = computed(() => exportHeadings(tr, String(locale.value)))

// ── the person's last choice ──
const storageKey = () => exportChoiceKey(jwtUserId(), orgIdFromStorage())
function lastChoice(): string[] | null {
  try { return readLastChoice(localStorage.getItem(storageKey())) } catch { return null }
}
function keepChoice(columns: readonly string[]) {
  try { localStorage.setItem(storageKey(), writeLastChoice(columns)) } catch { /* private browsing: the next export starts from the grid */ }
}

// ── the dialog's state ──
const scope = ref<ProductExportScope>('filter')
const format = ref<ProductExportFormat>('xlsx')
const counts = ref<ScopeCounts>({ selected: 0, filter: 0, all: null })
const countFailed = ref(false)
const choice = ref<ColumnChoice>({ order: [], ticked: [] })
const downloading = ref(false)
const error = ref('')
/** The page as it was when the dialog opened: what is ticked, the list's filter and its order. */
const taken = ref<{
  selection: { productIds?: string[]; filter?: Record<string, string> }
  listFilter: Record<string, string>
  sort: { sortBy?: string; sortOrder?: 'asc' | 'desc' }
}>({ selection: {}, listFilter: {}, sort: {} })

const count = computed(() => countOf(scope.value, counts.value))
const refusals = computed(() => EXPORT_FORMATS.map((f) => formatRefusal(f, count.value, tr, fmt)).filter(Boolean))
const chosen = computed(() => chosenColumns(choice.value))
const canDownload = computed(() => !downloading.value && chosen.value.length > 0 && scopeAvailable(scope.value, counts.value) && formatAllowed(format.value, count.value))
const entries = computed<LineColumnEntry[]>(() => {
  const ticked = new Set(choice.value.ticked)
  return choice.value.order.map((key) => ({ key, title: headings.value[key] ?? key, visible: ticked.has(key), locked: false }))
})

function scopeLabel(s: ProductExportScope): string {
  const n = counts.value[s]
  const shown = n != null ? fmt(n) : countFailed.value ? '–' : '…'
  return t(`productExport.scope.${s}`, { n: shown })
}

// A scope whose count a format cannot hold moves the format to one that can (the whole catalogue is no PDF).
watch(count, (n) => { format.value = formatFor(format.value, n) })

function resetColumns() {
  choice.value = choiceOf(offered.value, initialColumns({ offered: offered.value, last: null, grid: gridVisible() }))
}

/** One question: how many active articles there are, whatever the filter. A failed one leaves the count unknown. */
async function countAll() {
  countFailed.value = false
  try {
    const { data } = await httpClient.get(`${props.orgUrl}/warehouse/product`, { params: allScopeCountQuery() })
    counts.value = { ...counts.value, all: Number(data.total) || 0 }
  } catch {
    countFailed.value = true
  }
}

function open() {
  error.value = ''
  downloading.value = false
  const body = props.selection.body()
  taken.value = {
    // The warehouse the order dialogs take is no part of an export: a filter sent beside ids would mean "all that match".
    selection: { ...(body.productIds ? { productIds: body.productIds } : {}), ...(body.filter ? { filter: body.filter } : {}) },
    listFilter: { ...(props.list.filters as Record<string, string>) },
    sort: { sortBy: props.list.pagination.sortBy, sortOrder: props.list.pagination.sortOrder },
  }
  counts.value = { selected: props.selection.count, filter: props.list.pagination.total, all: null }
  scope.value = defaultScope(counts.value)
  format.value = formatFor('xlsx', countOf(scope.value, counts.value))
  choice.value = choiceOf(offered.value, initialColumns({ offered: offered.value, last: lastChoice(), grid: gridVisible() }))
  void countAll()
}

/** The filters the file's header names: the list's, or the one "all that match" was chosen under. */
function meta() {
  const words = {
    t: tr,
    warehouseName: (id: string) => props.list.warehouseOptions.find((w: any) => String(w._id) === id)?.name,
    supplierName: (id: string) => props.list.supplierOptions.find((s) => s._id === id)?.name,
    typeName: (type: string) => productTypeLabel(type),
  }
  if (scope.value === 'filter') return filterMeta(taken.value.listFilter, words)
  if (scope.value === 'selected') return filterMeta(taken.value.selection.filter, words)
  return []
}

async function download() {
  if (!canDownload.value) return
  const columns = chosen.value
  // The arrangement is the person's even if this export fails: the next one starts from it.
  keepChoice(columns)
  downloading.value = true
  error.value = ''
  try {
    const body = exportRequest({
      scope: scope.value,
      format: format.value,
      columns,
      selection: taken.value.selection,
      listFilter: taken.value.listFilter,
      sort: taken.value.sort,
      headings: headings.value,
      yes: t('common.yes'),
      no: t('common.no'),
      meta: meta(),
      title: props.title,
      locale: String(locale.value),
    })
    // Through the tab's session, never a link (CLAUDE.md "Downloads go through the session"); the server names the file.
    await postDownloadAsSession(`${props.orgUrl}/warehouse/product/export`, body, `products.${format.value}`)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = exportFailure(e, tr, fmt)
  } finally {
    downloading.value = false
  }
}

function close() { emit('update:modelValue', false) }
function onModel(v: boolean) { if (!v && !downloading.value) close() }

watch(() => props.modelValue, (isOpen) => { if (isOpen) open() }, { immediate: true })
</script>
