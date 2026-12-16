<template>
  <!-- FR-34.40: a report looks like a list, the Products list's scaffold: the title with its actions, the filter card,
       the results card with the count and the column cog, the same table, its density, hover, footer and page sizes. -->
  <ListScaffold
    :title="$t(meta.labelKey)"
    :subtitle="$t(meta.descriptionKey)"
    :headers="headers"
    :items="shownRows"
    :loading="loading"
    :pagination="resultsPagination"
    :has-active-filters="!!resultSearch"
    :empty="{ icon: 'mdi-file-search-outline', title: $t('list.noMatches'), description: $t('list.adjustFilters') }"
    :empty-filtered="{ title: $t('list.noMatches'), description: $t('reports.runner.searchNoMatches') }"
    :grid-id="`reports:${meta.id}`"
    client-side
    :default-size="25"
    v-model:sort-by="sortBy"
    @columns="onColumns"
  >
    <template #title-prepend>
      <v-btn
        icon="mdi-arrow-left"
        variant="text"
        size="small"
        :title="$t('reports.backToHub')"
        :aria-label="$t('reports.backToHub')"
        @click="router.push({ name: 'reports.hub' })"
      />
    </template>

    <template #actions>
      <v-btn
        v-if="exportFormats.length"
        v-cap="'reports.export'"
        variant="outlined"
        prepend-icon="mdi-download"
        :disabled="!rows.length"
        :loading="exportLoading"
        data-testid="report-export"
        @click="exportDialog = true"
      >
        {{ $t('common.export') }}
      </v-btn>
    </template>

    <!-- FR-8.7 „Обобщение" — the reconciliation block. Generic: any report whose meta
         carries a `summary` array gets it, keyed off the same per-currency shape. -->
    <template v-if="summary.length" #kpis>
      <v-row dense>
        <v-col v-for="s in summary" :key="s.currency" cols="12" :md="summary.length > 1 ? 6 : 12">
          <v-card variant="tonal" color="primary">
            <v-card-text class="d-flex flex-wrap ga-6 align-center py-3">
              <div>
                <div class="text-caption text-medium-emphasis">{{ $t('reports.summary.operations') }}</div>
                <div class="text-h6">{{ s.count }}</div>
              </div>
              <div>
                <div class="text-caption text-medium-emphasis">{{ $t('reports.summary.systemSales') }}</div>
                <div class="text-h6">{{ money(s.total, s.currency) }}</div>
              </div>
              <div>
                <div class="text-caption text-medium-emphasis">{{ $t('reports.summary.expectedCash') }}</div>
                <div class="text-h6">{{ money(s.cash, s.currency) }}</div>
              </div>
              <div>
                <div class="text-caption text-medium-emphasis">{{ $t('reports.summary.cardPayments') }}</div>
                <div class="text-h6">{{ money(s.card, s.currency) }}</div>
              </div>
              <div v-if="s.other">
                <div class="text-caption text-medium-emphasis">{{ $t('reports.summary.otherPayments') }}</div>
                <div class="text-h6">{{ money(s.other, s.currency) }}</div>
              </div>
              <div v-if="s.unpaid" data-testid="summary-unpaid">
                <div class="text-caption text-medium-emphasis">{{ $t('reports.summary.unpaid') }}</div>
                <div class="text-h6">{{ money(s.unpaid, s.currency) }}</div>
              </div>
            </v-card-text>
          </v-card>
        </v-col>
      </v-row>
    </template>

    <template #filters>
    <!-- Filter bar, built from the registry's `params` (FR-6.9), in the card the Products list's filters sit in -->
    <v-card v-if="meta.params.length" class="mb-4" data-testid="report-filters">
      <v-card-text class="pb-4">
        <v-row dense align="center">
          <template v-for="p in meta.params" :key="p.key">
            <!-- period: preset picker, with a from/to pair revealed for `custom` -->
            <template v-if="p.type === 'period'">
              <v-col cols="12" md="3">
                <v-select
                  :model-value="periodOf(p.key).preset"
                  :items="periodPresetItems"
                  item-title="title"
                  item-value="value"
                  :label="$t(p.labelKey)"
                  hide-details
                  density="compact"
                  @update:model-value="setPeriodField(p.key, 'preset', $event)"
                />
              </v-col>
              <template v-if="periodOf(p.key).preset === 'custom'">
                <v-col cols="12" md="2">
                  <DateField
                    :model-value="periodOf(p.key).from"
                    :label="$t('invoicing.dateFrom')"
                    hide-details
                    density="compact"
                    @update:model-value="setPeriodField(p.key, 'from', $event)"
                  />
                </v-col>
                <v-col cols="12" md="2">
                  <DateField
                    :model-value="periodOf(p.key).to"
                    :label="$t('invoicing.dateTo')"
                    hide-details
                    density="compact"
                    @update:model-value="setPeriodField(p.key, 'to', $event)"
                  />
                </v-col>
              </template>
            </template>

            <!-- A filter of a list (FR-34.20 / .21) takes the row: it is that list's whole filter bar. -->
            <v-col v-else cols="12" :md="isFilterParam(p) ? 12 : 3">
              <ReportParamField v-model="values[p.key]" :def="p" :siblings="values" :sibling-types="paramTypes" />
            </v-col>
          </template>

          <v-col cols="12" sm="auto">
            <v-btn
              color="primary"
              prepend-icon="mdi-play"
              :loading="loading"
              :disabled="missingRequired.length > 0"
              @click="run"
            >
              {{ $t('reports.runner.run') }}
            </v-btn>
          </v-col>
        </v-row>
      </v-card-text>
    </v-card>

    <!-- A report with a required entity param (the two ledgers) has nothing to show until it
         is chosen — say which one, instead of auto-running into a 422. -->
    <v-alert v-if="missingRequired.length" type="info" variant="tonal" density="compact" class="mb-3">
      {{ $t('reports.runner.chooseRequired', { params: missingRequired.map(p => $t(p.labelKey)).join(', ') }) }}
    </v-alert>

    <!-- FR-6.15: an explicit "narrow it down", never a silent truncation -->
    <v-alert v-if="result?.meta?.truncated" type="info" variant="tonal" density="compact" class="mb-3">
      {{ $t('reports.runner.truncated', { cap: result.meta.cap }) }}
    </v-alert>

    <!-- Rows imported as a whole-day aggregate carry no time of day; say so rather than
         leaving an unexplained blank column. -->
    <v-alert
      v-if="result?.meta?.rowsWithoutTime"
      type="info"
      variant="tonal"
      density="compact"
      class="mb-3"
    >
      {{ $t('reports.runner.noTimeFootnote', { n: result.meta.rowsWithoutTime }) }}
    </v-alert>

    </template>

    <!-- FR-34.41: a search over the results filters what is shown (every visible column, as it reads on screen), the
         count and the totals with it; the run is not asked again. -->
    <template #results-actions>
      <v-text-field
        :model-value="resultSearchInput"
        prepend-inner-icon="mdi-magnify"
        :placeholder="$t('reports.runner.searchResults')"
        :aria-label="$t('reports.runner.searchResults')"
        clearable
        hide-details
        density="compact"
        variant="outlined"
        class="results-search mr-2"
        data-testid="report-results-search"
        @update:model-value="resultSearchInput = $event ?? ''"
      />
    </template>

    <!-- A link in every column whose page the registry names (`_links`), several joined by ", "; a report
         with only a drill-down links its first visible column. A name column that may wrap keeps to its width. -->
    <template v-for="col in visibleColumns" :key="col.key" #[`item.${col.key}`]="{ item }">
      <span
        :class="{ 'report-cell--wrap': !!col.maxWidth }"
        :style="col.maxWidth ? { maxWidth: `${col.maxWidth}px` } : undefined"
      >
        <template v-if="cellLinks(item, col)">
          <template v-for="(link, i) in cellLinks(item, col)" :key="i"
            ><template v-if="i">, </template
            ><entity-link :label="link.label" :href="link.href"
          /></template>
        </template>
        <template v-else>{{ formatCell(item[col.key], col.type) }}</template>
      </span>
    </template>

    <template v-if="shownTotals" #body.append>
      <tr class="font-weight-bold totals-row">
        <td v-for="(col, i) in visibleColumns" :key="col.key" :class="col.align === 'end' ? 'text-end' : ''">
          <template v-if="i === 0">{{ $t('common.total') }}</template>
          <template v-else-if="shownTotals[col.key] !== undefined">
            {{ formatCell(shownTotals[col.key], col.type) }}
          </template>
        </td>
      </tr>
    </template>

    <!-- Format picker only — the column cog above already decides WHICH columns go in, and
         the export follows it. What the dialog owes the user is the other half: what the two
         formats are for, and what is actually about to land in the file. -->
    <v-dialog v-model="exportDialog" max-width="560">
      <v-card>
        <v-card-title class="d-flex align-center pt-4">
          <v-icon class="mr-3">mdi-download</v-icon>
          <div class="d-flex flex-column">
            <span>{{ $t('common.export') }}</span>
            <span class="text-caption text-medium-emphasis">{{ $t(meta.labelKey) }}</span>
          </div>
        </v-card-title>

        <v-card-text>
          <div class="text-body-2 font-weight-medium mb-2">{{ $t('common.format') }}</div>

          <!-- Cards rather than bare radios: the choice is between two different documents,
               and the difference is worth a sentence each. role=radio keeps it announced as
               the single choice it is. -->
          <v-row dense role="radiogroup" :aria-label="$t('common.format')">
            <v-col v-for="f in exportFormats" :key="f" cols="12" sm="6">
              <v-card
                :variant="exportFormat === f ? 'tonal' : 'outlined'"
                :color="exportFormat === f ? 'primary' : undefined"
                class="pa-3 h-100 format-card"
                role="radio"
                :aria-checked="exportFormat === f"
                tabindex="0"
                @click="exportFormat = f"
                @keydown.enter.prevent="exportFormat = f"
                @keydown.space.prevent="exportFormat = f"
              >
                <div class="d-flex align-center mb-1">
                  <v-icon size="small" class="mr-2">
                    {{ f === 'xlsx' ? 'mdi-file-excel-outline' : 'mdi-file-pdf-box' }}
                  </v-icon>
                  <span class="text-body-2 font-weight-medium">
                    {{ f === 'xlsx' ? 'Excel (.xlsx)' : 'PDF' }}
                  </span>
                  <v-spacer />
                  <v-icon v-if="exportFormat === f" size="small">mdi-check-circle</v-icon>
                </div>
                <div class="text-caption text-medium-emphasis">
                  {{ f === 'xlsx' ? $t('reports.exportDialog.xlsxHint') : $t('reports.exportDialog.pdfHint') }}
                </div>
              </v-card>
            </v-col>
          </v-row>

          <v-divider class="my-3" />

          <!-- What is about to be in the file. The column line matters because the cog can
               hide columns; the row line because a capped TABLE is not a capped FILE. -->
          <div class="d-flex align-center text-caption text-medium-emphasis mb-1">
            <v-icon size="x-small" class="mr-2">mdi-table-column</v-icon>
            {{ $t('reports.exportDialog.columnsNote', { n: visibleColumns.length, total: columns.length }) }}
          </div>
          <div class="d-flex align-center text-caption text-medium-emphasis">
            <v-icon size="x-small" class="mr-2">mdi-table-row</v-icon>
            <span v-if="exportRowCap && result?.meta?.truncated">
              {{ $t('reports.exportDialog.moreRowsNote', { cap: result.meta.cap, max: exportRowCap }) }}
            </span>
            <span v-else>{{ $t('reports.exportDialog.rowsNote', { n: rows.length }) }}</span>
          </div>
        </v-card-text>

        <v-card-actions class="px-4 pb-4">
          <v-spacer />
          <v-btn variant="text" :disabled="exportLoading" @click="exportDialog = false">
            {{ $t('common.cancel') }}
          </v-btn>
          <v-btn
            color="primary"
            variant="flat"
            prepend-icon="mdi-download"
            :loading="exportLoading"
            @click="doExport"
          >
            {{ $t('common.export') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </ListScaffold>
</template>

<script setup lang="ts">
import { formatDate, formatMoney, formatNumber, formatPrice, formatQuantity } from 'ui-shared/format'
import { ref, computed, watch, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useListQueryState, type QueryParamDef } from 'ui-shared/composables/useListQueryState'
import { decodeBlobError } from 'ui-shared/composables/useInvoicingExport'
import { useRouter } from 'vue-router'
import DateField from 'ui-shared/components/DateField.vue'
import EntityLink from 'ui-shared/components/EntityLink'
import ListScaffold from 'ui-shared/components/ListScaffold.vue'
import ReportParamField from './ReportParamField.vue'
import { searchTextMatcher } from 'config/search-text'
import { useSearchDebounce } from 'ui-shared/composables/useSearchDebounce'
import { appHref } from 'ui-shared/nav/navigate'
import { useAppStore } from '../store/app.store'
import { exportHeadingKey } from '../export-headings'
import { compareReportRows, type ReportSortContext } from 'config/report-sort'
import {
  CONTACT_FILTER_KEYS,
  LEGACY_CONTACT_KEYS,
  LEGACY_PRODUCT_KEYS,
  PRODUCT_FILTER_KEYS,
  type ContactFilterValue,
  type ProductFilterValue,
} from 'config/report-filters'
import {
  PERIOD_PRESETS,
  type ReportMeta,
  type ReportRunResult,
  type ReportColumn,
  type ReportCellLink,
  type ColumnType,
  type PeriodValue,
} from '../types/report'

/**
 * FR-6.9 — the generic report runner. It knows nothing about any individual report: the
 * filter bar is built from `params`, the grid from the run response's `columns`, and the
 * export offer from `outputs`. FR-07/FR-08 land as registry entries and render here without
 * a line of code in this file.
 *
 * Its parent mounts it only once `meta` is known, so the URL binding below can be declared
 * in setup, where `useListQueryState` needs to live.
 */

const props = defineProps<{ meta: ReportMeta }>()

const { t, te } = useI18n()

/** A document status in the user's words; an unknown one as it came. */
function statusLabel(value: string): string {
  return te(`invoicing.status.${value}`) ? t(`invoicing.status.${value}`) : value
}
const appStore = useAppStore()
const router = useRouter()
const { showError, showSuccess } = useSnackbar()

const loading = ref(false)
const result = ref<ReportRunResult | null>(null)

/** Flat param values; a `period` param's value is a `PeriodValue` object. */
const values = ref<Record<string, any>>({})

const exportDialog = ref(false)
const exportLoading = ref(false)
// The report's own default (the sales register starts on PDF), else Excel; the watch below falls back to what it offers.
const exportFormat = ref<'xlsx' | 'pdf'>(props.meta.defaultExport ?? 'xlsx')

const columns = computed(() => result.value?.columns || [])
const rows = computed(() => result.value?.rows || [])
const exportFormats = computed(() =>
  props.meta.outputs.filter((o): o is 'xlsx' | 'pdf' => o === 'xlsx' || o === 'pdf'),
)

/** The grid's sort; the export is sent it, so the file's rows come in the order on screen. */
const sortBy = ref<{ key: string; order?: 'asc' | 'desc' }[]>([])

/** A status is compared by the word on screen, in the person's language (`config/report-sort`). */
const sortContext = computed<ReportSortContext>(() => ({
  word: (_key, value) => statusLabel(String(value)),
  locale: appStore.locale,
}))

const headers = computed(() =>
  columns.value.map(c => ({
    title: t(c.labelKey),
    key: c.key,
    align: (c.align || (c.type && c.type !== 'text' && c.type !== 'date' ? 'end' : 'start')) as 'start' | 'end' | 'center',
    sortable: true,
    // A date and a document number on one line (owner, 2026-12-12).
    nowrap: c.nowrap ?? c.type === 'date',
    // The export's comparator, over the whole run, so page 2 follows page 1. Vuetify hands a descending sort the
    // pair swapped: it is swapped back here, which keeps a blank cell last both ways.
    sortRaw: (x: Record<string, unknown>, y: Record<string, unknown>) =>
      sortBy.value.find(s => s.key === c.key)?.order === 'desc'
        ? compareReportRows(y, x, c, 'desc', sortContext.value, columns.value)
        : compareReportRows(x, y, c, 'asc', sortContext.value, columns.value),
  })),
)

// ── Per-user column visibility + order (FR-7.9 / FR-8.9) ──────────────────────
// The scaffold's column cog keeps them, keyed per REPORT (`reports:<id>`), not per route: the runner serves every
// registry entry from one route, so a shared key would let one report's hidden columns follow the user into another
// whose column set is unrelated. It hands back the headers on screen (`@columns`).
const shownHeaders = ref<any[]>([])
function onColumns(h: any[]) { shownHeaders.value = h }

/**
 * The registry column defs behind the headers on screen, in the user's order — the cell
 * renderers, the totals row and the export all follow the visible set, so what is on
 * paper is what is on screen.
 */
const visibleColumns = computed(() => {
  const byKey = new Map(columns.value.map(c => [c.key, c]))
  return shownHeaders.value
    .map((h: any) => byKey.get(h?.key))
    .filter((c): c is (typeof columns.value)[number] => !!c)
})

// ── FR-34.41: a search over the results ──
// Debounced: a run holds up to TABLE_ROW_CAP rows, each read whole on every keystroke otherwise.
const { search: resultSearchInput, debouncedSearch: resultSearch } = useSearchDebounce(250)
/** A row as it reads on screen: every visible column's text, a link by its label. */
function rowText(row: Record<string, any>): string {
  return visibleColumns.value.map((col) => {
    const links = cellLinks(row, col)
    return links ? links.map(l => l.label).join(' ') : formatCell(row[col.key], col.type)
  }).join(' ')
}
const shownRows = computed(() => {
  const matches = searchTextMatcher(resultSearch.value)
  return matches ? rows.value.filter(row => matches(rowText(row))) : rows.value
})
/** The results line's count: what the search leaves. The table pages over it itself. */
const resultsPagination = computed(() => ({
  page: 0, size: 25, sortBy: '', sortOrder: 'asc' as const, total: shownRows.value.length, totalPages: 1,
}))
/**
 * The totals row: the run's, or, while a search narrows it, the same columns summed over what is shown (a total the
 * server gave is a sum: the columns it names are amounts and quantities).
 */
const shownTotals = computed<Record<string, number> | null>(() => {
  const totals = result.value?.totals
  if (!totals) return null
  if (shownRows.value === rows.value) return totals
  const out: Record<string, number> = {}
  for (const key of Object.keys(totals)) {
    out[key] = +shownRows.value.reduce((sum, r) => sum + (Number(r[key]) || 0), 0).toFixed(4)
  }
  return out
})

/** Drill-down anchors on the first VISIBLE column, so hiding one never hides the link. */
const firstColumnKey = computed(() => visibleColumns.value[0]?.key)

const periodPresetItems = computed(() =>
  PERIOD_PRESETS.map(p => ({ value: p, title: t(`reports.periods.${p}`) })),
)

/**
 * Required params with no value yet. A period always resolves (it has a preset), so in
 * practice this is the contact/product a ledger cannot be run without.
 */
const missingRequired = computed(() =>
  props.meta.params.filter(p => p.required && p.type !== 'period' && !values.value[p.key]),
)

/** Row cap the chosen format's export runs under — bigger than the table's (FR-6.15). */
const exportRowCap = computed(() => result.value?.meta?.exportCaps?.[exportFormat.value])

/** Per-currency reconciliation lines, when the handler produced any (FR-8.7). */
const summary = computed<any[]>(() => (result.value?.meta as any)?.summary || [])

/**
 * The non-default filters this run used, localized, for the exported PDF's header block —
 * so a report someone shares says what it is a report OF.
 *
 * Entity params carry ids, which mean nothing on paper; the picker's chosen label is not
 * available here, so they are reported by presence only where a raw id would be noise.
 */
const activeFilterMeta = computed(() => {
  const out: { label: string; value: string }[] = []
  for (const p of props.meta.params) {
    const v = values.value[p.key]
    if (v === undefined || v === null || v === '' || p.type === 'period') continue
    if (Array.isArray(v)) {
      if (!v.length) continue
      const labels = v.map(val => {
        const opt = (p.options || []).find(o => o.value === val)
        return opt ? t(opt.labelKey) : String(val)
      })
      out.push({ label: t(p.labelKey), value: labels.join(', ') })
    } else if (p.type === 'select') {
      const opt = (p.options || []).find(o => o.value === v)
      out.push({ label: t(p.labelKey), value: opt ? t(opt.labelKey) : String(v) })
    } else if (p.type === 'bool') {
      if (v === true) out.push({ label: t(p.labelKey), value: t('common.yes') })
    } else if (p.type === 'text' || p.type === 'date') {
      out.push({ label: t(p.labelKey), value: String(v) })
    } else if (p.type === 'productFilter' || p.type === 'contactFilter') {
      const words = filterSummary(p.type, v)
      if (words) out.push({ label: t(p.labelKey), value: words })
    }
    // Entity ids are deliberately omitted — "Warehouse: 6a8d…bbcd" helps nobody.
  }
  return out
})

const isFilterParam = (p: { type: string }) => p.type === 'productFilter' || p.type === 'contactFilter'
const paramTypes = computed(() => props.meta.params.map(p => p.type))

/**
 * A filter of a list in words, for the PDF's header block: what was typed and chosen (the search, a category, the
 * tags), and how many articles or contacts were picked. Ids alone help nobody on paper.
 */
function filterSummary(type: 'productFilter' | 'contactFilter', v: ProductFilterValue | ContactFilterValue): string {
  const parts: string[] = []
  if (v.search) parts.push(`„${v.search}"`)
  if (type === 'productFilter') {
    const f = v as ProductFilterValue
    if (f.category) parts.push(f.category)
    if (f.type) parts.push(f.type)
    if (f.tags) parts.push(f.tags)
    if (f.priceTags) parts.push(f.priceTags)
  } else {
    const f = v as ContactFilterValue
    if (f.type) parts.push(t(`invoicing.${f.type}`))
    if (f.tags?.length) parts.push(f.tags.join(', '))
    if (f.noClient) parts.push(`${t('reports.filters.noClient')}: ${t(`reports.filters.noClient${f.noClient[0].toUpperCase()}${f.noClient.slice(1)}`)}`)
  }
  const ids = (v as { ids?: string[] }).ids
  if (ids?.length) {
    parts.push(t(type === 'productFilter' ? 'reports.filters.summaryArticles' : 'reports.filters.summaryContacts', { n: ids.length }))
  }
  return parts.join('; ')
}

function money(value: number, currency: string): string {
  return formatMoney(value || 0, currency, { lang: appStore.locale })
}

// ── period params ──
// Presets resolve to dates SERVER-side — it never trusts the client's arithmetic — so the
// UI carries the preset plus, for `custom`, the explicit bounds.
function periodOf(key: string): PeriodValue {
  const v = values.value[key]
  return (v && typeof v === 'object' ? v : {}) as PeriodValue
}
function setPeriodField(key: string, field: keyof PeriodValue, value: any) {
  values.value[key] = { ...periodOf(key), [field]: value || undefined }
}

// ── URL sync (FR-05 / FR-6.9: a configured report is a shareable link) ──
// Declared in setup, before the first run. A `period` param spans three scalar keys, since
// useListQueryState's codecs are scalar.
;(() => {
  const defs: QueryParamDef[] = []
  for (const p of props.meta.params) {
    if (p.type === 'period') {
      const dflt = (p.default || {}) as PeriodValue
      values.value[p.key] = { preset: dflt.preset || 'this_month', from: dflt.from, to: dflt.to }
      defs.push(
        { key: `${p.key}Preset`, ref: periodField(p.key, 'preset'), default: dflt.preset || 'this_month' },
        { key: `${p.key}From`, ref: periodField(p.key, 'from'), codec: 'date' },
        { key: `${p.key}To`, ref: periodField(p.key, 'to'), codec: 'date' },
      )
    } else if (p.type === 'productFilter' || p.type === 'contactFilter') {
      // FR-34.20 / .21: a filter is an object; each of its keys is a key of the address of its own
      // (`productFilter.tags=din`), a list as a comma-joined one. FR-34.43: an old link's `productId` /
      // `categoryId` / `contactId` is read into it, and the address is written in the new form.
      const keys: readonly string[] = p.type === 'productFilter' ? PRODUCT_FILTER_KEYS : CONTACT_FILTER_KEYS
      const lists = p.type === 'productFilter' ? ['ids'] : ['ids', 'tags']
      for (const sub of keys) {
        defs.push({ key: `${p.key}.${sub}`, ref: filterField(p.key, sub), codec: lists.includes(sub) ? 'csv' : 'string' })
      }
      const legacy = p.type === 'productFilter' ? LEGACY_PRODUCT_KEYS : LEGACY_CONTACT_KEYS
      for (const [old, into] of Object.entries(legacy)) defs.push({ key: old, ref: legacyField(p.key, into) })
    } else {
      if (p.default !== undefined) values.value[p.key] = p.default
      defs.push({
        key: p.key,
        ref: scalarField(p.key),
        // multiselect round-trips as a comma-joined list, which is also the form the
        // server's validateParams accepts.
        codec: p.type === 'bool' ? 'bool' : p.type === 'multiselect' ? 'csv' : 'string',
        default: p.default,
      })
    }
  }
  // Hydration happens inside useListQueryState, synchronously — so the mount-time run below
  // already uses whatever the shared link carried.
  if (defs.length) useListQueryState(defs)
})()

function scalarField(key: string) {
  return computed({
    get: () => values.value[key],
    set: (v: any) => { values.value[key] = v },
  })
}
/** One key of a filter param's object; the param is gone once its object is empty. */
function filterField(key: string, sub: string) {
  return computed({
    get: () => (values.value[key] as Record<string, unknown> | undefined)?.[sub],
    set: (v: any) => {
      const next: Record<string, unknown> = { ...(values.value[key] || {}) }
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)
      if (empty) delete next[sub]
      else next[sub] = v
      values.value[key] = Object.keys(next).length ? next : undefined
    },
  })
}
/** FR-34.43: an old link's single id, read into the filter (an id into `ids`); never written back. */
function legacyField(key: string, into: string) {
  return computed({
    get: () => undefined,
    set: (v: any) => {
      if (typeof v !== 'string' || !v) return
      const cur: Record<string, unknown> = { ...(values.value[key] || {}) }
      if (into === 'ids') cur.ids = [...new Set([...((cur.ids as string[] | undefined) ?? []), v])]
      else cur[into] = v
      values.value[key] = cur
    },
  })
}
function periodField(key: string, field: keyof PeriodValue) {
  return computed({
    get: () => periodOf(key)[field],
    set: (v: any) => { values.value[key] = { ...periodOf(key), [field]: v } },
  })
}

function formatCell(value: any, type: ColumnType | undefined): string {
  if (value === null || value === undefined || value === '') return ''
  const lang = appStore.locale
  switch (type) {
    case 'money':
      return formatNumber(Number(value) || 0, { lang, decimals: 2 })
    // A unit price or cost: four decimals (owner, 2026-12-07).
    case 'price':
      return formatPrice(Number(value) || 0, null, { lang })
    case 'quantity':
      return formatQuantity(Number(value) || 0, { lang })
    case 'percent':
      return `${formatNumber(Number(value) || 0, { lang, maxDecimals: 2 })}%`
    case 'int':
      return String(Math.round(Number(value) || 0))
    case 'date':
      return formatDate(value, { lang })
    case 'status':
      return statusLabel(String(value))
    default:
      return String(value)
  }
}

/**
 * The links a cell shows, or null for plain text. A report whose registry entry names pages per column sends them per
 * row (`_links`, owner 2026-12-12): one page for the cell, under the cell's own text, or a page per name the cell
 * lists. A report with only a drill-down links its first visible column, as before.
 */
function cellLinks(row: Record<string, any>, col: ReportColumn): { label: string; href: string }[] | null {
  if (row._links && typeof row._links === 'object') {
    const link = (row._links as Record<string, ReportCellLink>)[col.key]
    if (typeof link === 'string') return [{ label: formatCell(row[col.key], col.type), href: hrefOf(link) }]
    if (Array.isArray(link) && link.length) return link.map(l => ({ label: l.label, href: hrefOf(l.href) }))
    return null
  }
  if (col.key !== firstColumnKey.value) return null
  const href = drilldownHref(row)
  return href ? [{ label: formatCell(row[col.key], col.type), href }] : null
}

/** A path of another app's SPA, as an href (never a route name: Vue Router cannot cross them). */
function hrefOf(path: string): string {
  return appHref(String(path).split('/')[1], path)
}

/**
 * FR-6.10 — drill-down. The registry's `drilldown` is a server-side function, so the row
 * carries the id and the runner builds the href here. Cross-app links MUST be hrefs, never
 * route names: each domain UI is a separate SPA and Vue Router cannot cross them.
 */
function drilldownHref(row: Record<string, any>): string | undefined {
  // A report whose registry entry has a rule gets it resolved per row by the server (`_href`):
  // a cash sale opens on its own page and a bill on the bill form, which the fallback below
  // cannot tell apart. Null means the rule names no page for this row.
  if ('_href' in row) return row._href ? appHref(String(row._href).split('/')[1], row._href) : undefined
  // Most specific id wins: a sales-history POS row and a warehouse-operations document row
  // both also carry a productId, and the source document is the more useful target.
  if (row.posId) return appHref('invoicing', `/invoicing/cash-sales/${row.posId}/view`)
  if (row.invoiceId) return appHref('invoicing', `/invoicing/invoices/${row.invoiceId}/edit`)
  if (row.productId) return appHref('inventory', `/inventory/products/${row.productId}/edit`)
  if (row.contactId && row.contactId !== 'unknown') return appHref('invoicing', `/invoicing/contacts/${row.contactId}/edit`)
  return undefined
}

async function run() {
  loading.value = true
  try {
    const { data } = await httpClient.post(`${appStore.orgUrl()}/reports/${props.meta.id}/run`, {
      params: values.value,
      locale: appStore.locale,
    })
    result.value = data
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
    result.value = null
  } finally {
    loading.value = false
  }
}

async function doExport() {
  exportLoading.value = true
  try {
    // Headers are localized here: the registry names columns by i18n key, and the message
    // catalogue that resolves them lives in the UI.
    // …and only the columns the user actually has on screen, in their order. The file's unit and quantity headings
    // are the short words every export prints (`export-headings.ts`); the table on screen keeps its own.
    const labels: Record<string, string> = {}
    for (const c of visibleColumns.value) labels[c.key] = t(exportHeadingKey(c.labelKey))
    // …and so are the statuses, the values the user reads on screen in their own words: every status column's, so
    // the file's rows follow a sort by one that is hidden, too.
    const valueLabels: Record<string, Record<string, string>> = {}
    for (const c of columns.value.filter(col => col.type === 'status')) {
      const seen = new Set((result.value?.rows || []).map(r => r[c.key]).filter(v => typeof v === 'string'))
      valueLabels[c.key] = Object.fromEntries([...seen].map(v => [v, statusLabel(v)]))
    }

    const res = await httpClient.post(
      `${appStore.orgUrl()}/reports/${props.meta.id}/export`,
      {
        format: exportFormat.value,
        params: values.value,
        columns: visibleColumns.value.map(c => c.key),
        // The rows in the order on screen: the server sorts what it re-reads with the grid's comparator.
        sortBy: sortBy.value,
        labels,
        valueLabels,
        title: t(props.meta.labelKey),
        totalsLabel: t('common.total'),
        // The PDF's header block is localized here for the same reason the column headers
        // are: the message catalogue lives in the UI, not in the renderer.
        labels_meta: {
          period: t('reports.params.period'),
          generated: t('reports.pdf.generated'),
          rows: t('reports.pdf.rows'),
          noRows: t('list.noMatches'),
          mixedCurrency: t('reports.pdf.mixedCurrency'),
        },
        summaryLabels: {
          operations: t('reports.summary.operations'),
          systemSales: t('reports.summary.systemSales'),
          expectedCash: t('reports.summary.expectedCash'),
          cardPayments: t('reports.summary.cardPayments'),
          otherPayments: t('reports.summary.otherPayments'),
          unpaid: t('reports.summary.unpaid'),
        },
        meta: activeFilterMeta.value,
        locale: appStore.locale,
      },
      { responseType: 'blob' },
    )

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
    // Server errors arrive as a Blob of JSON under responseType:'blob' — decode in place.
    await decodeBlobError(e).catch(() => {})
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    exportLoading.value = false
  }
}

watch(exportFormats, (formats) => {
  if (formats.length && !formats.includes(exportFormat.value)) exportFormat.value = formats[0]
}, { immediate: true })

// Each ReportParamField loads its own options, so the runner just runs — unless a required
// entity param is still empty, in which case running would only produce a 422.
onMounted(() => {
  if (!missingRequired.value.length) run()
})
</script>

<style scoped>
.totals-row {
  border-top: 2px solid rgba(var(--v-border-color), var(--v-border-opacity));
  background: rgba(var(--v-theme-surface-variant), 0.06);
}

/* The search over the results, on the results line beside the column cog. */
.results-search {
  width: 260px;
  max-width: 100%;
  flex: 0 1 auto;
}

/* A name that may wrap, within its column's width. */
.report-cell--wrap {
  display: inline-block;
  white-space: normal;
}

/* The whole card is the hit target, so it has to look like one. */
.format-card {
  cursor: pointer;
}
.format-card:hover {
  border-color: rgb(var(--v-theme-primary));
}
.format-card:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}
</style>
