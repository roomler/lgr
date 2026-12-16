<template>
  <!-- FR-34.20 (#1324): the Products list's own filters (`ProductFilterBar`, on the list's engine), and articles chosen
       one by one in the Products list's dialog, ANDed. The value is the list's query plus `ids`. -->
  <div class="report-product-filter" data-testid="report-product-filter">
    <div v-if="label" class="text-caption text-medium-emphasis mb-2">{{ label }}</div>
    <ProductFilterBar :list="list" :org-url="appStore.orgUrl()" :no-warehouse="noWarehouse" />
    <div class="d-flex flex-wrap align-center ga-2 mt-3">
      <v-btn
        size="small"
        variant="tonal"
        prepend-icon="mdi-package-variant-plus"
        data-testid="report-choose-articles"
        @click="pickerOpen = true"
      >
        {{ $t('reports.filters.chooseArticles') }}
      </v-btn>
      <v-chip
        v-for="p in chosen"
        :key="p.id"
        size="small"
        closable
        :data-testid="`report-article-${p.id}`"
        @click:close="removeArticle(p.id)"
      >
        {{ p.title }}
      </v-chip>
      <v-chip v-if="categoryId" size="small" closable data-testid="report-product-group" @click:close="categoryId = null">
        {{ $t('reports.filters.productGroup', { name: categoryName || categoryId }) }}
      </v-chip>
      <v-spacer />
      <v-btn v-if="hasAny" size="small" variant="text" prepend-icon="mdi-filter-remove-outline" @click="clearAll">
        {{ $t('reports.filters.clear') }}
      </v-btn>
    </div>

    <ProductPickerDialog
      v-model="pickerOpen"
      :org-url="appStore.orgUrl()"
      :base-currency="baseCurrency"
      :locale="localeCode"
      multiple
      :existing-product-ids="ids"
      @select-many="addArticles"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import ProductFilterBar from 'ui-shared/components/product-list/ProductFilterBar.vue'
import ProductPickerDialog from 'ui-shared/components/ProductPickerDialog'
import { useProductList } from 'ui-shared/composables/product-list/useProductList'
import { productFilterStateFromParams } from 'ui-shared/composables/product-list/product-list-params'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { intlLocale } from 'ui-shared/format'
import { PRODUCT_FILTER_LIST_KEYS, type ProductFilterValue } from 'config/report-filters'
import { useAppStore } from '../store/app.store'

const props = defineProps<{
  modelValue: ProductFilterValue | null | undefined
  /** The block's caption: what it filters (the report's Products). */
  label?: string
  /** The report has a warehouse of its own: the list's Warehouse filter is left out (`ProductFilterBar`). */
  noWarehouse?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: ProductFilterValue | undefined] }>()

const appStore = useAppStore()
const baseCurrency = computed(() => appStore.currentOrg?.baseCurrency || 'EUR')
const localeCode = computed(() => intlLocale(appStore.locale))

// The list's engine for its filters only: it never fetches a page here (`active`), so the bar is the list's and the
// request is the report's.
const list = useProductList({
  orgUrl: () => appStore.orgUrl(),
  baseCurrency: () => baseCurrency.value,
  locale: () => localeCode.value,
  active: () => false,
})

const ids = ref<string[]>([])
const categoryId = ref<string | null>(null)
const titles = ref<Record<string, string>>({})
const categoryName = ref('')
const pickerOpen = ref(false)

const chosen = computed(() => ids.value.map(id => ({ id, title: titles.value[id] || id })))

/** The value the filters make: the list's query, the chosen articles, an old link's product group. */
const current = computed<ProductFilterValue | undefined>(() => {
  const v: ProductFilterValue = { ...list.filters }
  if (ids.value.length) v.ids = [...ids.value]
  if (categoryId.value) v.categoryId = categoryId.value
  return Object.keys(v).length ? v : undefined
})
const hasAny = computed(() => !!current.value)

const key = (v: ProductFilterValue | null | undefined) => JSON.stringify(v ?? null)
let emitted = key(props.modelValue)
let applying = false

/** The filters from a value (the address a report was opened on, Back, a shared link). */
function apply(v: ProductFilterValue | null | undefined) {
  applying = true
  const listQuery: Record<string, unknown> = {}
  for (const k of PRODUCT_FILTER_LIST_KEYS) if (v?.[k] !== undefined) listQuery[k] = v[k]
  const s = productFilterStateFromParams(listQuery)
  list.search = s.search
  list.debouncedSearch = s.search
  list.categoryFilter = s.category
  list.typeFilter = s.type
  list.tagFilter = s.tags
  list.priceTagFilter = s.priceTags
  list.warehouseFilter = s.warehouse
  list.activeFilter = s.status
  list.supplierFilter = s.supplierIds
  list.noSupplier = s.noSupplier
  list.stockMin = s.stockMin
  list.stockMax = s.stockMax
  list.belowMin = s.belowMin
  list.projected = s.projected
  ids.value = [...(v?.ids ?? [])]
  categoryId.value = v?.categoryId ?? null
  void nextTick(() => { applying = false })
}

apply(props.modelValue)

watch(() => props.modelValue, (v) => {
  if (key(v) === emitted) return
  emitted = key(v)
  apply(v)
  void nameArticles()
})

watch(current, (v) => {
  if (applying || key(v) === emitted) return
  emitted = key(v)
  emit('update:modelValue', v)
}, { deep: true })

function addArticles(products: any[]) {
  for (const p of products) {
    const id = String(p._id || p.id)
    titles.value[id] = articleTitle(p)
    if (!ids.value.includes(id)) ids.value = [...ids.value, id]
  }
}
function removeArticle(id: string) {
  ids.value = ids.value.filter(x => x !== id)
}
function clearAll() {
  apply(undefined)
  emitted = key(undefined)
  emit('update:modelValue', undefined)
}

const articleTitle = (p: any) => `${p.sku ? `${p.sku} — ` : ''}${p.name || ''}`.trim()

/** The chips of the articles an address carried name them: one request for those without a name yet. */
async function nameArticles() {
  const missing = ids.value.filter(id => !titles.value[id])
  if (!missing.length) return
  try {
    const { data } = await httpClient.get(`${appStore.orgUrl()}/warehouse/product`, {
      params: { ids: missing.join(','), size: missing.length, fields: 'list' },
    })
    for (const p of data.products || []) titles.value[String(p._id || p.id)] = articleTitle(p)
  } catch { /* A chip keeps its id: the filter still applies. */ }
}

/** An old link's product group (an id) is named by its category. */
async function nameCategory() {
  if (!categoryId.value) return
  try {
    const { data } = await httpClient.get(`${appStore.orgUrl()}/warehouse/product-category`)
    const found = (data.productCategories || []).find((c: any) => String(c._id || c.id) === categoryId.value)
    categoryName.value = found?.name || ''
  } catch { /* The chip says the id. */ }
}

onMounted(() => {
  void list.loadOptions()
  if (list.seesSuppliers && list.supplierFilter.length) void list.ensureSupplierOptions()
  void nameArticles()
  void nameCategory()
})
watch(categoryId, () => { void nameCategory() })
</script>
