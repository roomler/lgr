<template>
  <!-- #1341: several articles, as a document's line finds one: typed into the autocomplete (the line's search, ten
       hits), or ticked in the product dialog the magnifier opens (the Products list in a window), both adding to the
       same chips. The value is the articles' ids. -->
  <div class="d-flex align-center ga-1" data-testid="multi-product-field">
    <v-autocomplete
      :model-value="modelValue"
      v-model:search="text"
      :items="items"
      item-title="title"
      item-value="value"
      :label="label"
      :placeholder="$t('invoicing.searchProduct')"
      prepend-inner-icon="mdi-package-variant-closed"
      multiple
      chips
      closable-chips
      clearable
      no-filter
      hide-selected
      hide-details
      density="compact"
      :loading="loading"
      :no-data-text="text && text.length >= SEARCH_MIN_CHARS ? $t('invoicing.noProductsFound') : $t('reports.filters.typeToSearch')"
      class="flex-grow-1"
      data-testid="multi-product-input"
      @update:model-value="onPick"
    >
      <template #item="{ item, props: itemProps }">
        <v-list-item v-bind="itemProps" :title="item.raw.title" :subtitle="item.raw.subtitle" />
      </template>
      <template #chip="{ item, props: chipProps }">
        <v-chip v-bind="chipProps" size="small" :data-testid="`multi-product-chip-${item.raw.value}`">{{ item.raw.name || item.raw.title }}</v-chip>
      </template>
    </v-autocomplete>
    <v-btn
      icon="mdi-magnify-expand"
      size="small"
      variant="text"
      :title="$t('reports.filters.searchArticles')"
      :aria-label="$t('reports.filters.searchArticles')"
      data-testid="multi-product-dialog"
      @click="dialog = true"
    />
    <ProductPickerDialog
      v-model="dialog"
      :org-url="orgUrl"
      :base-currency="baseCurrency"
      :locale="locale"
      multiple
      :existing-product-ids="modelValue"
      :initial-search="text || ''"
      @select-many="addMany"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import ProductPickerDialog from './ProductPickerDialog.vue'
import { httpClient } from '../composables/useHttpClient'
import { SEARCH_DEBOUNCE_MS, SEARCH_MIN_CHARS, hitSubtitle, searchProductHits } from '../composables/product-hit'

const props = defineProps<{
  modelValue: string[]
  orgUrl: string
  label?: string
  baseCurrency?: string
  locale?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

interface Known { name: string; sku: string; unit: string }

const text = ref('')
const loading = ref(false)
const dialog = ref(false)
/** Every article named so far, by id: the hits, the dialog's picks and the ids an address carried. */
const known = ref<Record<string, Known>>({})
const hits = ref<string[]>([])

const remember = (p: any) => {
  const id = String(p?._id || p?.id || '')
  if (id) known.value[id] = { name: String(p.name || p.displayName || ''), sku: String(p.sku || ''), unit: String(p.unit || '') }
  return id
}

/** The chosen ones first (so their chips keep a name), then the hits for what is typed. */
const items = computed(() => {
  const ids = [...new Set([...props.modelValue, ...hits.value])]
  return ids.map((id) => {
    const k = known.value[id]
    return {
      value: id,
      name: k?.name || id,
      title: k ? (k.sku ? `${k.sku} — ${k.name}` : k.name) : id,
      subtitle: k ? hitSubtitle({ sku: k.sku, unit: k.unit }) : '',
    }
  })
})

let timer: ReturnType<typeof setTimeout> | null = null
let asked = 0
watch(text, (q) => {
  if (timer) clearTimeout(timer)
  const typed = (q || '').trim()
  if (typed.length < SEARCH_MIN_CHARS) { hits.value = []; return }
  timer = setTimeout(async () => {
    const mine = ++asked
    loading.value = true
    try {
      const { products } = await searchProductHits(props.orgUrl, typed)
      if (mine !== asked) return
      hits.value = products.map(remember)
    } catch { /* The field keeps what it showed: the dialog still finds them. */ } finally {
      if (mine === asked) loading.value = false
    }
  }, SEARCH_DEBOUNCE_MS)
})

function onPick(ids: string[] | null) {
  emit('update:modelValue', [...new Set((ids ?? []).map(String))])
  // A pick clears what was typed, as a line's search does, so the next article is typed afresh.
  text.value = ''
}

function addMany(products: any[]) {
  const ids = products.map(remember).filter(Boolean)
  emit('update:modelValue', [...new Set([...props.modelValue, ...ids])])
}

/** The ids an address carried are named: one request for those without a name yet. */
async function nameChosen() {
  const missing = props.modelValue.filter(id => !known.value[id])
  if (!missing.length) return
  try {
    const { data } = await httpClient.get(`${props.orgUrl}/warehouse/product`, {
      params: { ids: missing.join(','), size: missing.length, fields: 'list' },
    })
    for (const p of data.products || []) remember(p)
  } catch { /* A chip keeps its id: the filter still applies. */ }
}

onMounted(nameChosen)
watch(() => props.modelValue, () => { void nameChosen() })
</script>
