<template>
  <!-- FR-34.10 to .16: the profitability report as one tree grid in the Products list's frame (`ListScaffold`): the
       filter card, the column cog, the footer and its page sizes are the list's. The rows are the tree of the run's
       base groups (`config/profitability-tree`), read out for the sort, the search, the page and the open nodes
       (`views/profitability-view.ts`): the footer pages the top level, a child is never paged away from its parent. -->
  <ListScaffold
    :title="$t(meta.labelKey)"
    :subtitle="$t(meta.descriptionKey)"
    :headers="headers"
    :items="grid.rows"
    :loading="loading"
    :pagination="pagination"
    :has-active-filters="!!search"
    item-value="id"
    :grid-id="GRID_ID"
    :table-props="tableProps"
    :empty="{ icon: 'mdi-chart-box', title: $t('reports.profitTree.empty'), description: $t('reports.profitTree.emptyHint') }"
    :empty-filtered="{ title: $t('list.noMatches'), description: $t('list.adjustFilters') }"
  >
    <template #actions>
      <v-btn
        variant="text"
        prepend-icon="mdi-arrow-left"
        :to="{ name: 'reports.hub' }"
        data-testid="profit-back"
      >{{ $t('reports.backToHub') }}</v-btn>
      <v-btn
        v-if="exportFormats.length"
        v-cap="'reports.export'"
        variant="outlined"
        prepend-icon="mdi-download"
        :disabled="!tree.length"
        data-testid="profit-export"
        @click="exportDialog = true"
      >{{ $t('common.export') }}</v-btn>
    </template>

    <template #filters>
      <v-card class="mb-4" data-testid="profit-filters">
        <v-card-text class="pb-4">
          <v-row dense align="center">
            <!-- The period: a preset, and from/to for `custom` (the runner's, FR-34.23). -->
            <template v-if="periodParam">
              <v-col cols="12" sm="6" md="3">
                <v-select
                  :model-value="periodValue.preset"
                  :items="periodPresetItems"
                  :label="$t(periodParam.labelKey)"
                  hide-details
                  density="compact"
                  data-testid="profit-period"
                  @update:model-value="setPeriod('preset', $event)"
                />
              </v-col>
              <template v-if="periodValue.preset === 'custom'">
                <v-col cols="6" md="2">
                  <DateField :model-value="periodValue.from" :label="$t('invoicing.dateFrom')" hide-details density="compact" @update:model-value="setPeriod('from', $event)" />
                </v-col>
                <v-col cols="6" md="2">
                  <DateField :model-value="periodValue.to" :label="$t('invoicing.dateTo')" hide-details density="compact" @update:model-value="setPeriod('to', $event)" />
                </v-col>
              </template>
            </template>

            <!-- The registry's other plain parameters (the warehouse, the document types, the cost: the stock's or
                 the purchase price, #1341), drawn as the runner draws them. -->
            <v-col v-for="p in plainParams" :key="p.key" cols="12" sm="6" md="3">
              <ReportParamField v-model="values[p.key]" :def="p" :siblings="values" :sibling-types="paramTypes" />
            </v-col>
          </v-row>

          <!-- #1341: the filters, simplified: articles, their tags and price tags; counterparties, their tags, and the
               sales without a client. Each list picks several, typed or in its search dialog. They are the keys of the
               report's `productFilter` / `contactFilter` it offers, kept in the address under the runner's keys
               (`productFilter.tags=…`); the "sales without a client" are the tree's "No client (cash register)". -->
          <v-row dense align="center" class="mt-1">
            <v-col v-if="productParam" cols="12" md="4" data-testid="profit-filter-products">
              <MultiProductField
                v-model="productIds"
                :org-url="appStore.orgUrl()"
                :label="$t('reports.filters.products')"
                :base-currency="appStore.currentOrg?.baseCurrency || 'EUR'"
                :locale="intlLocale(appStore.locale)"
              />
            </v-col>
            <v-col v-if="productParam" cols="12" sm="6" md="4">
              <TagPickerField
                v-model="productTags"
                type="product"
                :org-url="appStore.orgUrl()"
                :label="$t('reports.filters.productTags')"
                icon="mdi-tag-multiple-outline"
                test-id="profit-filter-product-tags"
              />
            </v-col>
            <v-col v-if="productParam" cols="12" sm="6" md="4">
              <TagPickerField
                v-model="priceTags"
                type="price"
                :org-url="appStore.orgUrl()"
                :label="$t('reports.filters.priceTags')"
                icon="mdi-tag-outline"
                test-id="profit-filter-price-tags"
              />
            </v-col>
            <v-col v-if="contactParam" cols="12" md="4" data-testid="profit-filter-contacts">
              <MultiContactField
                v-model="contactIds"
                :org-url="appStore.orgUrl()"
                :label="$t('reports.filters.counterparties')"
                :type="contactParam.contactSide"
              />
            </v-col>
            <v-col v-if="contactParam" cols="12" sm="6" md="4">
              <TagPickerField
                v-model="contactTags"
                type="contact"
                :org-url="appStore.orgUrl()"
                :label="$t('reports.filters.counterpartyTags')"
                icon="mdi-tag-multiple-outline"
                test-id="profit-filter-contact-tags"
              />
            </v-col>
            <v-col v-if="contactParam" cols="12" sm="6" md="4">
              <v-select
                v-model="noClient"
                :label="$t('reports.filters.noClient')"
                :items="noClientItems"
                clearable
                hide-details
                density="compact"
                data-testid="report-no-client"
              />
            </v-col>
          </v-row>

          <!-- FR-34.4: the ordered dimensions. A chip per level, in order; the arrows move one, the cross removes it;
               the menu adds one of those left. -->
          <div class="d-flex align-center flex-wrap ga-2 mt-3" data-testid="profit-group-by">
            <span class="text-body-2 text-medium-emphasis me-1" :title="$t('reports.profitTree.groupByHint')">
              {{ $t('reports.profitTree.groupBy') }}:
            </span>
            <v-chip
              v-for="(d, i) in groupBy"
              :key="d"
              size="small"
              color="primary"
              variant="tonal"
              :data-testid="`profit-dim-${d}`"
            >
              <span class="text-caption me-1">{{ i + 1 }}.</span>{{ $t(`reports.profitTree.dim.${d}`) }}
              <v-btn
                v-if="i > 0"
                icon="mdi-chevron-left"
                size="x-small"
                variant="text"
                density="compact"
                class="ms-1"
                :title="$t('reports.profitTree.moveEarlier')"
                :aria-label="`${$t('reports.profitTree.moveEarlier')} ${$t(`reports.profitTree.dim.${d}`)}`"
                @click="groupBy = moveDimension(groupBy, i, -1)"
              />
              <v-btn
                v-if="i < groupBy.length - 1"
                icon="mdi-chevron-right"
                size="x-small"
                variant="text"
                density="compact"
                :title="$t('reports.profitTree.moveLater')"
                :aria-label="`${$t('reports.profitTree.moveLater')} ${$t(`reports.profitTree.dim.${d}`)}`"
                @click="groupBy = moveDimension(groupBy, i, 1)"
              />
              <v-btn
                v-if="groupBy.length > 1"
                icon="mdi-close"
                size="x-small"
                variant="text"
                density="compact"
                :title="$t('reports.profitTree.remove')"
                :aria-label="`${$t('reports.profitTree.remove')} ${$t(`reports.profitTree.dim.${d}`)}`"
                :data-testid="`profit-dim-remove-${d}`"
                @click="groupBy = groupBy.filter(x => x !== d)"
              />
            </v-chip>
            <v-menu v-if="addable.length">
              <template #activator="{ props: menu }">
                <v-btn v-bind="menu" size="small" variant="text" prepend-icon="mdi-plus" data-testid="profit-dim-add">
                  {{ $t('reports.profitTree.addDimension') }}
                </v-btn>
              </template>
              <v-list density="compact">
                <v-list-item
                  v-for="d in addable"
                  :key="d"
                  :title="$t(`reports.profitTree.dim.${d}`)"
                  :data-testid="`profit-dim-add-${d}`"
                  @click="groupBy = [...groupBy, d]"
                />
              </v-list>
            </v-menu>
            <v-spacer />
            <v-btn color="primary" prepend-icon="mdi-play" :loading="loading" data-testid="profit-run" @click="run">
              {{ $t('reports.runner.run') }}
            </v-btn>
          </div>
        </v-card-text>
      </v-card>

      <!-- #1341: with the purchase price as the cost, the lines whose article has none are costed at 0. -->
      <v-alert v-if="result?.meta?.noPurchasePriceLines" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="profit-no-purchase-price">
        {{ $t('reports.profitTree.noPurchasePrice', { n: result.meta.noPurchasePriceLines }) }}
      </v-alert>
      <!-- FR-6.15: a run cut at its cap says so. -->
      <v-alert v-if="result?.meta?.truncated" type="info" variant="tonal" density="compact" class="mb-3">
        {{ $t('reports.runner.truncated', { cap: result.meta.cap }) }}
      </v-alert>
    </template>

    <!-- FR-34.13, .14: the search over what is shown, and every node open or closed at once. -->
    <template #results-actions>
      <v-text-field
        v-model="search"
        :placeholder="$t('reports.profitTree.search')"
        prepend-inner-icon="mdi-magnify"
        density="compact"
        variant="outlined"
        hide-details
        clearable
        class="profit-search me-2"
        data-testid="profit-search"
      />
      <v-btn size="small" variant="text" prepend-icon="mdi-unfold-more-horizontal" :disabled="!parentIds.length" data-testid="profit-expand-all" @click="expandAll">
        {{ $t('reports.profitTree.expandAll') }}
      </v-btn>
      <v-btn size="small" variant="text" prepend-icon="mdi-unfold-less-horizontal" :disabled="!open.size" class="me-1" data-testid="profit-collapse-all" @click="collapseAll">
        {{ $t('reports.profitTree.collapseAll') }}
      </v-btn>
    </template>

    <!-- FR-34.16: the totals, the distinct lines' total, above the grid's body, in the columns shown. -->
    <template #body.prepend="{ columns }">
      <tr v-if="tree.length" class="profit-totals font-weight-bold" data-testid="profit-totals">
        <td v-for="c in columns" :key="String(c.key)" :class="c.key !== 'label' ? 'text-end' : undefined">
          <template v-if="c.key === 'label'">{{ $t('common.total') }}</template>
          <template v-else>{{ figure(totals, String(c.key)) }}</template>
        </td>
      </tr>
    </template>

    <template #item.label="{ item }">
      <div class="d-flex align-center profit-label" :style="{ paddingInlineStart: `${item.depth * 20}px` }">
        <v-btn
          v-if="item.hasChildren"
          icon
          size="x-small"
          variant="text"
          class="flex-shrink-0"
          :aria-expanded="item.open ? 'true' : 'false'"
          :aria-label="`${$t(item.open ? 'common.collapse' : 'common.expand')} ${item.label}`"
          :title="`${$t(item.open ? 'common.collapse' : 'common.expand')} ${item.label}`"
          data-testid="profit-toggle"
          @click="toggle(item.id)"
        >
          <v-icon>{{ item.open ? 'mdi-chevron-down' : 'mdi-chevron-right' }}</v-icon>
        </v-btn>
        <span v-else class="profit-spacer flex-shrink-0" />
        <span :class="{ 'font-weight-bold': item.hasChildren, 'font-italic text-medium-emphasis': !!item.none }" data-testid="profit-label">
          <entity-link v-if="item.path" :label="item.label" :href="hrefOf(item.path)" :class="{ 'font-weight-bold': item.hasChildren }" />
          <template v-else>{{ item.label }}</template>
        </span>
        <span v-if="item.sku" class="text-caption text-medium-emphasis ms-2">{{ item.sku }}</span>
      </div>
    </template>
    <template v-for="c in FIGURES" :key="c.key" #[`item.${c.key}`]="{ item }">
      <span :class="{ 'font-weight-bold': item.hasChildren, 'text-error': c.key === 'profit' && item.profit < 0 }">{{ figure(item, c.key) }}</span>
    </template>

    <!-- The registry's export (`reports.export`): the tree with every node open, the columns shown, the sort. -->
    <v-dialog v-model="exportDialog" max-width="480">
      <v-card>
        <v-card-title class="d-flex align-center pt-4">
          <v-icon class="mr-3">mdi-download</v-icon>
          <div class="d-flex flex-column">
            <span>{{ $t('common.export') }}</span>
            <span class="text-caption text-medium-emphasis">{{ $t(meta.labelKey) }}</span>
          </div>
        </v-card-title>
        <v-card-text>
          <v-btn-toggle v-model="exportFormat" mandatory color="primary" variant="outlined" density="comfortable">
            <v-btn v-for="f in exportFormats" :key="f" :value="f" :prepend-icon="f === 'xlsx' ? 'mdi-file-excel-outline' : 'mdi-file-pdf-box'">
              {{ f === 'xlsx' ? 'Excel (.xlsx)' : 'PDF' }}
            </v-btn>
          </v-btn-toggle>
          <div class="text-caption text-medium-emphasis mt-3">
            {{ exportHint(exportFormat) }}
          </div>
        </v-card-text>
        <v-card-actions class="px-4 pb-4">
          <v-spacer />
          <v-btn variant="text" :disabled="exportLoading" @click="exportDialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" prepend-icon="mdi-download" :loading="exportLoading" data-testid="profit-export-go" @click="doExport">
            {{ $t('common.export') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </ListScaffold>
</template>

<script setup lang="ts">
import { formatNumber, formatQuantity } from 'ui-shared/format'
import { computed, effectScope, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import ListScaffold from 'ui-shared/components/ListScaffold.vue'
import DateField from 'ui-shared/components/DateField.vue'
import EntityLink from 'ui-shared/components/EntityLink'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useListQueryState, type QueryParamDef } from 'ui-shared/composables/useListQueryState'
import { useGridColumns } from 'ui-shared/composables/useGridColumns'
import { decodeBlobError } from 'ui-shared/composables/useInvoicingExport'
import { useAccess } from 'ui-shared/access/useAccess'
import { appHref } from 'ui-shared/nav/navigate'
import { profitParentIds, type ProfitDimension, type ProfitFigures } from 'config/profitability-tree'
import ReportParamField from './ReportParamField.vue'
import MultiProductField from 'ui-shared/components/MultiProductField.vue'
import MultiContactField from 'ui-shared/components/MultiContactField.vue'
import TagPickerField from 'ui-shared/components/TagPickerField.vue'
import { intlLocale } from 'ui-shared/format'
import { NO_CLIENT_MODES, type NoClientMode } from 'config/report-filters'
import { filterAddressDefs, isFilterParamType } from '../report-filter-address'
import { useAppStore } from '../store/app.store'
import { exportHeadingKey } from '../export-headings'
import { PERIOD_PRESETS, type ParamDef, type PeriodValue, type ReportMeta } from '../types/report'
import {
  PROFIT_COLUMNS,
  cleanGroupBy,
  moveDimension,
  offeredDimensions,
  profitExportBody,
  profitGrandTotal,
  profitGrid,
  profitHeading,
  profitTreeLabels,
  profitTreeOf,
  type ProfitRunResult,
} from '../views/profitability-view'

const props = defineProps<{ meta: ReportMeta }>()

const { t } = useI18n()
const appStore = useAppStore()
const { showError, showSuccess } = useSnackbar()

const FIGURES = PROFIT_COLUMNS.filter(c => c.key !== 'label')
/** Where the cog keeps this grid's columns. */
const GRID_ID = 'reports:profitability'

// ── The parameters (FR-34.23): the registry's, kept in the address so a run is a shareable link ──
const values = ref<Record<string, any>>({})
const periodParam = computed(() => props.meta.params.find(p => p.type === 'period'))
const groupByParam = computed(() => props.meta.params.find(p => p.key === 'groupBy'))
/** Drawn by the runner's field in a column each; the period and the groupBy chips are this page's own. */
const plainParams = computed(() =>
  props.meta.params.filter(p => p.type !== 'period' && p.key !== 'groupBy' && !isFilterParamType(p.type)),
)
/** The articles' and the clients' filter parameters (FR-34.20, .21), of which this page offers a few keys (#1341). */
const productParam = computed(() => props.meta.params.find(p => p.type === 'productFilter'))
const contactParam = computed(() => props.meta.params.find(p => p.type === 'contactFilter'))
/** #1341: the keys of each filter the page offers; an address's other keys are neither read nor sent. */
const OFFERED_KEYS: Record<'productFilter' | 'contactFilter', readonly string[]> = {
  productFilter: ['ids', 'tags', 'priceTags'],
  contactFilter: ['ids', 'tags', 'noClient'],
}

/** One key of a filter parameter's object; the parameter is gone once its object is empty. */
function filterKey<T>(param: () => ParamDef | undefined, sub: string, read: (v: unknown) => T, write: (v: T) => unknown) {
  return computed<T>({
    get: () => {
      const key = param()?.key
      return read(key ? (values.value[key] as Record<string, unknown> | undefined)?.[sub] : undefined)
    },
    set: (v: T) => {
      const key = param()?.key
      if (!key) return
      const next: Record<string, unknown> = { ...(values.value[key] || {}) }
      const w = write(v)
      if (w === undefined || w === null || w === '' || (Array.isArray(w) && !w.length)) delete next[sub]
      else next[sub] = w
      values.value[key] = Object.keys(next).length ? next : undefined
    },
  })
}
const asList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').map(s => s.trim()).filter(Boolean) : []
const sameList = (v: string[]) => v
/** The Products list's query carries a tag list comma-joined (`productFilter.tags=a,b`). */
const joined = (v: string[]) => v.join(',')

const productIds = filterKey(() => productParam.value, 'ids', asList, sameList)
const productTags = filterKey(() => productParam.value, 'tags', asList, joined)
const priceTags = filterKey(() => productParam.value, 'priceTags', asList, joined)
const contactIds = filterKey(() => contactParam.value, 'ids', asList, sameList)
const contactTags = filterKey(() => contactParam.value, 'tags', asList, sameList)
const noClient = filterKey<NoClientMode | null>(
  () => contactParam.value,
  'noClient',
  v => (NO_CLIENT_MODES as readonly unknown[]).includes(v) ? v as NoClientMode : null,
  v => v ?? undefined,
)
const noClientItems = computed(() => NO_CLIENT_MODES.map(value => ({
  title: t(`reports.filters.noClient${value[0].toUpperCase()}${value.slice(1)}`),
  value,
})))
/** The report's parameter types, so the product filter drops its own Warehouse beside the report's (as the runner). */
const paramTypes = computed(() => props.meta.params.map(p => p.type))

const offered = offeredDimensions(useAccess().can('bills.view'))
const groupBy = ref<ProfitDimension[]>(cleanGroupBy(groupByParam.value?.default as string[] | undefined, offered))
const addable = computed(() => offered.filter(d => !groupBy.value.includes(d)))
const search = ref('')

const periodValue = computed<PeriodValue>(() => {
  const key = periodParam.value?.key
  const v = key ? values.value[key] : undefined
  return (v && typeof v === 'object' ? v : {}) as PeriodValue
})
function setPeriod(field: keyof PeriodValue, value: unknown) {
  const key = periodParam.value?.key
  if (key) values.value[key] = { ...periodValue.value, [field]: value || undefined }
}
const periodPresetItems = computed(() => PERIOD_PRESETS.map(p => ({ value: p, title: t(`reports.periods.${p}`) })))

;(() => {
  const field = (key: string, sub?: keyof PeriodValue) => computed({
    get: () => (sub ? (values.value[key] || {})[sub] : values.value[key]),
    set: (v: any) => { values.value[key] = sub ? { ...(values.value[key] || {}), [sub]: v } : v },
  })
  const defs: QueryParamDef[] = []
  for (const p of props.meta.params as ParamDef[]) {
    if (p.key === 'groupBy') continue
    if (isFilterParamType(p.type)) {
      defs.push(...filterAddressDefs(values, p.key, p.type, OFFERED_KEYS[p.type]))
      continue
    }
    if (p.type === 'period') {
      const dflt = (p.default || {}) as PeriodValue
      values.value[p.key] = { preset: dflt.preset || 'this_month', from: dflt.from, to: dflt.to }
      defs.push(
        { key: `${p.key}Preset`, ref: field(p.key, 'preset'), default: dflt.preset || 'this_month' },
        { key: `${p.key}From`, ref: field(p.key, 'from'), codec: 'date' },
        { key: `${p.key}To`, ref: field(p.key, 'to'), codec: 'date' },
      )
      continue
    }
    if (p.default !== undefined) values.value[p.key] = p.default
    defs.push({
      key: p.key,
      ref: field(p.key),
      codec: p.type === 'bool' ? 'bool' : p.type === 'multiselect' ? 'csv' : 'string',
      default: p.default,
    })
  }
  const groupByRef = computed({
    get: () => groupBy.value,
    set: (v: unknown) => { groupBy.value = cleanGroupBy(Array.isArray(v) ? v : [], offered) },
  })
  defs.push({ key: 'groupBy', ref: groupByRef, codec: 'csv', default: cleanGroupBy(groupByParam.value?.default as string[] | undefined, offered) })
  defs.push({ key: 'q', ref: search, default: '' })
  useListQueryState(defs)
})()

// ── The run and its tree ──
const loading = ref(false)
const result = ref<ProfitRunResult | null>(null)
/** The groupBy the tree on screen was run with: the heading and the open nodes follow it, not the chips. */
const ranGroupBy = ref<ProfitDimension[]>([...groupBy.value])

const tree = computed(() => profitTreeOf(result.value, ranGroupBy.value, profitTreeLabels(t)))
const totals = computed(() => profitGrandTotal(result.value))
const parentIds = computed(() => profitParentIds(tree.value))

// ── What is shown: the sort, the page, the open nodes (FR-34.11, .12, .14) ──
const sortKey = ref('profit')
const sortOrder = ref<'asc' | 'desc'>('desc')
const page = ref(1)
const size = ref(25)
/** The nodes the person opened, by id (the path of their keys): they survive a sort, a page and a re-run by the same groupBy. */
const open = ref<Set<string>>(new Set())

const grid = computed(() => profitGrid(tree.value, {
  sortKey: sortKey.value,
  sortOrder: sortOrder.value,
  search: search.value,
  page: page.value,
  size: size.value,
  open: open.value,
  locale: appStore.locale,
}))

const pagination = computed(() => ({
  page: page.value - 1,
  size: size.value,
  sortBy: sortKey.value,
  sortOrder: sortOrder.value,
  total: grid.value.topCount,
  totalPages: size.value > 0 ? Math.max(1, Math.ceil(grid.value.topCount / size.value)) : 1,
  loadError: null,
}))

// A search starts on the first page; a page past the end (a narrower search, a smaller run) comes back to the last.
watch(search, () => { page.value = 1 })
watch(() => pagination.value.totalPages, (n) => { if (page.value > n) page.value = n })

const headers = computed(() => [
  { title: profitHeading(ranGroupBy.value, t), key: 'label', sortable: true, locked: true, minWidth: '260px' },
  ...FIGURES.map(c => ({ title: t(c.labelKey || ''), key: c.key, align: 'end' as const, sortable: true, nowrap: true })),
])

/** The table's sort and page are this page's (the tree sorts and pages itself); a parent row is bold. */
const tableProps = computed(() => ({
  sortBy: [{ key: sortKey.value, order: sortOrder.value }],
  mustSort: true,
  'onUpdate:sortBy': (v: { key: string; order?: 'asc' | 'desc' | boolean }[]) => {
    const s = v?.[0]
    if (!s) return
    sortKey.value = s.key
    sortOrder.value = s.order === 'desc' ? 'desc' : 'asc'
  },
  'onUpdate:page': (p: number) => { page.value = p },
  'onUpdate:itemsPerPage': (n: number) => { size.value = n; page.value = 1 },
  rowProps: ({ item }: { item: { id: string; hasChildren: boolean; depth: number } }) => ({
    class: item.hasChildren ? 'profit-row profit-row--parent' : 'profit-row',
    'data-node-id': item.id,
    'data-depth': item.depth,
    'data-testid': 'profit-row',
  }),
}))


function toggle(id: string) {
  const next = new Set(open.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  open.value = next
}
function expandAll() {
  open.value = new Set(parentIds.value)
}
function collapseAll() {
  open.value = new Set()
}

function figure(row: ProfitFigures | Record<string, any>, key: string): string {
  const v = (row as Record<string, any>)[key]
  if (v === null || v === undefined || v === '') return ''
  const lang = appStore.locale
  if (key === 'quantity') return formatQuantity(Number(v) || 0, { lang })
  if (key === 'margin') return `${formatNumber(Number(v) || 0, { lang, maxDecimals: 2 })}%`
  return formatNumber(Number(v) || 0, { lang, decimals: 2 })
}

/** A path of another app, as an href (Vue Router cannot cross the apps). */
function hrefOf(path: string): string {
  return appHref(String(path).split('/')[1], path)
}

async function run() {
  loading.value = true
  const asked = [...groupBy.value]
  try {
    const { data } = await httpClient.post(`${appStore.orgUrl()}/reports/${props.meta.id}/run`, {
      params: { ...values.value, groupBy: asked },
      locale: appStore.locale,
    })
    const answered = cleanGroupBy(data?.meta?.groupBy?.length ? data.meta.groupBy : asked, offered)
    // Another groupBy is another tree: the open nodes were of the old one (FR-34.14).
    if (answered.join() !== ranGroupBy.value.join()) open.value = new Set()
    ranGroupBy.value = answered
    result.value = data
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
    result.value = null
  } finally {
    loading.value = false
  }
}

/** #1341: the cost the run was asked for, in the reader's words (the cost parameter's option). */
const costLabel = computed(() => {
  const def = props.meta.params.find(p => p.key === 'costBasis')
  const opt = def?.options?.find(o => o.value === values.value.costBasis)
  return opt ? t(opt.labelKey) : undefined
})

// ── The export (the registry's, `reports.export`) ──
const exportDialog = ref(false)
const exportLoading = ref(false)
const exportFormats = computed(() => props.meta.outputs.filter((o): o is 'xlsx' | 'pdf' => o === 'xlsx' || o === 'pdf'))
const exportFormat = ref<'xlsx' | 'pdf'>(props.meta.defaultExport ?? 'xlsx')
watch(exportFormats, (formats) => {
  if (formats.length && !formats.includes(exportFormat.value)) exportFormat.value = formats[0]
}, { immediate: true })

function exportHint(format: 'xlsx' | 'pdf'): string {
  return format === 'xlsx' ? t('reports.exportDialog.xlsxHint') : t('reports.exportDialog.pdfHint')
}

/**
 * The columns on screen, in their order, as the cog left them: read afresh from where the cog keeps them (the grid's
 * `useGridColumns`, same `gridId`), so the file has what the person sees.
 */
function shownColumns(): string[] {
  const scope = effectScope()
  const keys = scope.run(() => {
    const { effectiveHeaders } = useGridColumns({ headers, gridId: () => GRID_ID })
    return effectiveHeaders.value.map((h: { key?: string }) => h?.key).filter((k): k is string => !!k)
  })
  scope.stop()
  return keys?.length ? keys : PROFIT_COLUMNS.map(c => c.key)
}

async function doExport() {
  exportLoading.value = true
  try {
    const body = profitExportBody({
      format: exportFormat.value,
      params: { ...values.value, groupBy: ranGroupBy.value },
      columns: shownColumns(),
      sortKey: sortKey.value,
      sortOrder: sortOrder.value,
      groupBy: ranGroupBy.value,
      t,
      exportHeading: exportHeadingKey,
      locale: appStore.locale,
      title: t(props.meta.labelKey),
      search: search.value || undefined,
      costLabel: costLabel.value,
    })
    const res = await httpClient.post(`${appStore.orgUrl()}/reports/${props.meta.id}/export`, body, { responseType: 'blob' })
    const blob = new Blob([res.data], { type: res.headers['content-type'] as string | undefined })
    const dispo = res.headers['content-disposition'] as string | undefined
    const filename = dispo?.match(/filename="([^"]+)"/)?.[1] || `${props.meta.id}.${exportFormat.value}`
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = filename
    link.click()
    URL.revokeObjectURL(link.href)
    showSuccess(t('common.downloadStarted'))
    exportDialog.value = false
  } catch (e: any) {
    // The server's message comes as a blob of JSON: decoded in place. A blob that is not JSON leaves the generic word.
    await decodeBlobError(e).catch(() => { /* not JSON: the snackbar says "operation failed" */ })
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    exportLoading.value = false
  }
}

onMounted(run)
</script>

<style scoped>
.profit-spacer {
  display: inline-block;
  width: 28px;
}
.profit-search {
  max-width: 260px;
  min-width: 180px;
}
.profit-totals {
  border-bottom: 2px solid rgba(var(--v-border-color), var(--v-border-opacity));
  background: rgba(var(--v-theme-surface-variant), 0.06);
}
</style>
