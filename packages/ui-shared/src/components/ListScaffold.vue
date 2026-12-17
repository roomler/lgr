<template>
  <v-container fluid>
    <!-- Header: title + actions -->
    <!-- The title and its buttons wrap: on a phone the buttons go under the title, and among themselves. -->
    <div class="d-flex align-center mb-4 ga-2 flex-wrap" :data-testid="headerTestid">
      <!-- What stands before the title: a report's way back to the Reports hub (FR-34.40). -->
      <slot name="title-prepend" />
      <div>
        <h1 class="text-h5">{{ title }}</h1>
        <div v-if="subtitle" class="text-body-2 text-medium-emphasis">{{ subtitle }}</div>
      </div>
      <v-spacer />
      <div class="d-flex ga-2 align-center flex-wrap justify-end">
        <slot name="actions" />
      </div>
    </div>

    <!-- KPI summary row -->
    <div v-if="$slots.kpis || kpis?.length" class="mb-4">
      <slot name="kpis">
        <v-row dense>
          <v-col v-for="k in kpis" :key="k.key" cols="6" sm="3">
            <StatCard
              :label="k.label"
              :value="k.value"
              :icon="k.icon"
              :color="k.color"
              :trend="k.trend"
              :loading="k.loading"
              :active="k.active"
              :clickable="!!k.filter"
              @click="$emit('kpi-click', k)"
            />
          </v-col>
        </v-row>
      </slot>
    </div>

    <!-- Filters -->
    <slot name="filters" />

    <!-- Body -->
    <template v-if="view === 'list'">
      <v-card :class="{ 'list-fit': fit }">
        <v-card-text>
          <div class="d-flex align-center mb-2">
            <span v-if="showResultsCount" class="text-body-2 text-medium-emphasis">
              {{ pagination.total }} {{ $t('common.results') }}
            </span>
            <v-spacer />
            <slot name="results-actions" />
            <v-btn
              icon="mdi-cog"
              size="x-small"
              variant="text"
              :color="colsCustomized ? 'primary' : undefined"
              :title="$t('grid.columns')"
              :aria-label="$t('grid.columns')"
              @click="colDialogOpen = true"
            />
          </div>

          <GridColumnPickerDialog
            v-if="colDialogOpen"
            v-model="colDialogOpen"
            :entries="colEntries"
            @toggle="toggleCol"
            @reorder="reorderCols"
            @reset="resetCols"
          />

          <!-- FR-28.13: what a list does with its ticked rows (a bar, a banner). Only a selectable list has the slot. -->
          <slot v-if="selectable" name="bulk-bar" :selected="selected" />

          <!-- A list the server pages (`v-data-table-server`), or, `clientSide`, rows the page already holds (a report's
               run, FR-34.40): the same table, density, hover and footer, paged and sorted here. -->
          <component
            :is="clientSide ? VDataTable : VDataTableServer"
            v-bind="tableBindings"
            :headers="effectiveHeaders"
            :items="items"
            :loading="loading"
            :items-per-page-options="sizeOptions"
            :item-value="itemValue"
            :density="density"
            hover
          >
            <!-- First-load skeleton; thin progress bar on subsequent page loads -->
            <template #loading>
              <v-skeleton-loader v-if="!items.length" :type="`table-row@${skeletonRows}`" />
            </template>

            <!-- Empty state (distinguishes "no matches for filters" vs "nothing here yet"). FR-31.7: a request that
                 failed or was refused is neither: the list says so, with Retry. -->
            <template #no-data>
              <ListLoadError v-if="pagination.loadError" :failure="pagination.loadError" @retry="retry" />
              <EmptyState
                v-else
                :icon="resolvedEmpty.icon"
                :title="resolvedEmpty.title"
                :description="resolvedEmpty.description"
              >
                <template v-if="$slots['empty-actions']" #actions>
                  <slot name="empty-actions" :filtered="hasActiveFilters" />
                </template>
              </EmptyState>
            </template>

            <!-- Forward item.* / header.* / etc. cell slots to the inner table -->
            <template v-for="name in forwardedSlots()" #[name]="slotData">
              <slot :name="name" v-bind="slotData ?? {}" />
            </template>
          </component>
        </v-card-text>
      </v-card>
    </template>

    <!-- Alternate view (kanban / pivot / chart) -->
    <template v-else>
      <slot name="view" :view="view" />
    </template>

    <!-- Dialogs / extras (payment, delete, create-edit modal, transfer …) -->
    <slot />
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref, toRef, useSlots, watch, defineAsyncComponent } from 'vue'
import { useRoute } from 'vue-router'
import { VDataTable, VDataTableServer } from 'vuetify/components'
import StatCard, { type StatCardDef } from './StatCard.vue'
import EmptyState from './EmptyState.vue'
import ListLoadError from './ListLoadError.vue'
// FR-30.23: the drag library comes with the picker, when it opens, and not with the screen.
const GridColumnPickerDialog = defineAsyncComponent(() => import('./GridColumnPickerDialog.vue'))
import { useGridColumns } from '../composables/useGridColumns'
import type { PaginationState } from '../composables/usePaginatedTable'
import { pageSizeOptions } from '../composables/page-sizes'

interface EmptyDef {
  icon?: string
  title?: string
  description?: string
}

const props = withDefaults(defineProps<{
  title: string
  /** A second line under the title, e.g. which way an order goes (FR-22 D-1). */
  subtitle?: string
  headers: any[]
  items: any[]
  loading: boolean
  pagination: PaginationState
  kpis?: StatCardDef[]
  /** current view mode; 'list' renders the built-in table, anything else uses the #view slot */
  view?: string
  itemValue?: string
  density?: 'compact' | 'comfortable' | 'default'
  showResultsCount?: boolean
  skeletonRows?: number
  itemsPerPageOptions?: any[]
  /** true when any filter/search is active — switches the empty state to the "no matches" variant */
  hasActiveFilters?: boolean
  empty?: EmptyDef
  emptyFiltered?: EmptyDef
  /**
   * FR-22.23: the list fits a 1366 px laptop — every row one line, tighter cell gutters. A cell
   * that can run long (a partner's name) marks its content `cell-clip`: it is cut short with an
   * ellipsis past 12em (`--cell-clip` sets another width), the full text in its `title`.
   * The rules are `styles/list-fit.css` (class `list-fit`), which a list with a table of its own carries too.
   */
  fit?: boolean
  /**
   * Where the column choices are kept. Defaults to the route name; a grid mounted in two apps
   * (FR-21's cash-register journal) names itself, so both remember the same columns.
   */
  gridId?: string
  /**
   * FR-28.13: a tick column and a header checkbox for the page. `v-model:selected` holds the IDS of the ticked rows
   * (`itemValue`), never the rows, so the selection holds across pages, sorts and filters. A list that does not set
   * `selectable` is unchanged.
   */
  selectable?: boolean
  selected?: string[]
  /** A `data-testid` for the title row, for a list whose tests measure it (Movements, FR-31.19). */
  headerTestid?: string
  /**
   * FR-34.40: the rows are all here (a report's run): the table pages and sorts them itself, `pagination.total` is the
   * count the results line says, and the sort is `v-model:sort-by`. `update:options` is not emitted.
   */
  clientSide?: boolean
  /** `clientSide` only: the table's sort, `{ key, order }[]`. */
  sortBy?: { key: string; order?: 'asc' | 'desc' }[]
  /** `clientSide` only: the page size the table opens on. */
  defaultSize?: number
  /**
   * More of the table's own props and listeners, for a list whose rows are not one page of records: the profitability
   * tree (FR-34.11, .12) holds its sort and its page itself (`sortBy`, `mustSort`, `onUpdate:page`) and marks its
   * parent rows (`rowProps`). A list that does not set it is unchanged.
   */
  tableProps?: Record<string, unknown>
}>(), {
  view: 'list',
  itemValue: '_id',
  density: 'compact',
  showResultsCount: true,
  skeletonRows: 8,
  hasActiveFilters: false,
  itemsPerPageOptions: () => [
    { value: 10, title: '10' },
    { value: 25, title: '25' },
    { value: 50, title: '50' },
    { value: 100, title: '100' },
    { value: -1, title: '$vuetify.dataFooter.itemsPerPageAll' },
  ],
})

const emit = defineEmits<{
  'update:options': [opts: any]
  'kpi-click': [kpi: StatCardDef]
  'update:selected': [ids: string[]]
  /** `clientSide`: the table's sort changed. */
  'update:sortBy': [sortBy: { key: string; order?: 'asc' | 'desc' }[]]
  /** The headers on screen, in the user's order (the column cog's choice), for a page that prints what is shown. */
  'columns': [headers: any[]]
}>()

// `clientSide`: the page and its size are the table's own; a new set of rows (a search, a new run) starts on page 1.
const clientPage = ref(1)
const clientSize = ref(props.defaultSize ?? 25)
watch(() => props.items, () => { clientPage.value = 1 })

/** What only one of the two tables takes: the server's page, or the rows' own paging and sort. */
const tableBindings = computed(() => (props.clientSide
  ? {
      sortBy: props.sortBy ?? [],
      'onUpdate:sortBy': (v: { key: string; order?: 'asc' | 'desc' }[]) => emit('update:sortBy', v),
      page: clientPage.value,
      'onUpdate:page': (v: number) => { clientPage.value = v },
      itemsPerPage: clientSize.value,
      'onUpdate:itemsPerPage': (v: number) => { clientSize.value = v },
    }
  : {
      ...(props.selectable ? { showSelect: true, modelValue: props.selected } : {}),
      itemsLength: props.pagination.total,
      page: props.pagination.page + 1,
      itemsPerPage: props.pagination.size,
      'onUpdate:options': (o: any) => emit('update:options', o),
      'onUpdate:modelValue': onSelectedChange,
      ...props.tableProps,
    }))

/** FR-30.9: "All" only while the list's total is within the ceiling of an answer. */
const sizeOptions = computed(() => pageSizeOptions(props.itemsPerPageOptions ?? [], props.pagination.total))

/** FR-31.7: ask for the same page again, as the table itself would (`update:options`, which every list binds). */
function retry() {
  const p = props.pagination
  emit('update:options', {
    page: p.page + 1,
    itemsPerPage: p.size,
    sortBy: p.sortBy ? [{ key: p.sortBy, order: p.sortOrder }] : [],
  })
}

function onSelectedChange(ids: unknown) {
  if (props.selectable) emit('update:selected', (Array.isArray(ids) ? ids : []).map(String))
}

// ── per-user column visibility + order (every ListScaffold grid gets this) ──
const route = useRoute()
const colDialogOpen = ref(false)
const {
  effectiveHeaders,
  entries: colEntries,
  toggle: toggleCol,
  reorder: reorderCols,
  reset: resetCols,
  customized: colsCustomized,
} = useGridColumns({
  headers: toRef(props, 'headers'),
  gridId: () => props.gridId || String(route?.name || route?.path || 'grid'),
})

watch(effectiveHeaders, (headers) => emit('columns', headers), { immediate: true })

const slots = useSlots()
const RESERVED = new Set([
  'actions', 'kpis', 'filters', 'view', 'empty-actions', 'results-actions', 'no-data', 'loading', 'default', 'bulk-bar',
  'title-prepend',
])
// Read on every render, never cached: `slots` is not reactive, and a page whose slots come and go (a report's cell
// slots appear with its first run, its totals row with a run that has totals, FR-34.40) would keep the first set.
const forwardedSlots = () => Object.keys(slots).filter((n) => !RESERVED.has(n))

const resolvedEmpty = computed(() => {
  const base = { icon: 'mdi-inbox-outline', title: '', description: '' }
  if (props.hasActiveFilters) {
    return { ...base, icon: 'mdi-filter-remove-outline', ...props.emptyFiltered }
  }
  return { ...base, ...props.empty }
})
</script>
