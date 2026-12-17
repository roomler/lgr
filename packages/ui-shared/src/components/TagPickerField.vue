<template>
  <!-- #1341: several tags of one kind (articles', contacts', or the price tags the articles' prices carry): picked in
       the autocomplete, or in the dialog the magnifier opens, which lists every tag with how many carry it, to tick
       any of them or all at once. The value is the tags. -->
  <div class="d-flex align-center ga-1" :data-testid="testId">
    <v-autocomplete
      :model-value="modelValue"
      :items="items"
      item-title="title"
      item-value="value"
      :label="label"
      :prepend-inner-icon="icon"
      multiple
      chips
      closable-chips
      clearable
      hide-selected
      hide-details
      density="compact"
      :loading="loading"
      :no-data-text="$t('list.noMatches')"
      class="flex-grow-1"
      :data-testid="`${testId}-input`"
      @focus="ensureLoaded"
      @update:model-value="emit('update:modelValue', [...new Set($event ?? [])])"
    >
      <template #chip="{ item, props: chipProps }">
        <v-chip v-bind="chipProps" size="small" color="primary" label>{{ item.raw.value }}</v-chip>
      </template>
    </v-autocomplete>
    <v-btn
      icon="mdi-magnify-expand"
      size="small"
      variant="text"
      :title="$t('reports.filters.allTags')"
      :aria-label="`${$t('reports.filters.allTags')}: ${label || ''}`"
      :data-testid="`${testId}-dialog`"
      @click="openDialog"
    />

    <v-dialog v-model="dialog" max-width="560" scrollable>
      <v-card :data-testid="`${testId}-dialog-card`">
        <v-toolbar color="surface" flat density="compact">
          <v-toolbar-title class="text-body-1 font-weight-bold">{{ label }}</v-toolbar-title>
          <v-spacer />
          <v-btn :aria-label="$t('common.close')" :title="$t('common.close')" icon="mdi-close" variant="text" size="small" @click="dialog = false" />
        </v-toolbar>
        <v-card-text class="pa-3">
          <v-text-field
            v-model="filter"
            prepend-inner-icon="mdi-magnify"
            :placeholder="$t('common.search')"
            clearable
            hide-details
            density="compact"
            variant="outlined"
            autofocus
            class="mb-2"
            :data-testid="`${testId}-dialog-search`"
          />
          <div class="d-flex align-center ga-2 mb-1">
            <v-checkbox-btn
              class="flex-grow-0"
              :model-value="allShownTicked"
              :indeterminate="someShownTicked && !allShownTicked"
              :disabled="!shown.length"
              :aria-label="$t('reports.filters.tickAllShown')"
              :data-testid="`${testId}-dialog-all`"
              @update:model-value="tickShown(!!$event)"
            />
            <span class="text-body-2">{{ $t('reports.filters.tickAllShown') }} ({{ shown.length }})</span>
            <v-spacer />
            <v-btn size="small" variant="text" :disabled="!ticked.length" @click="ticked = []">{{ $t('reports.filters.untickAll') }}</v-btn>
          </div>
          <v-divider />
          <v-progress-linear v-if="loading" indeterminate color="primary" />
          <v-list density="compact" class="tag-list">
            <v-list-item
              v-for="tag in shown"
              :key="tag.value"
              :data-testid="`${testId}-dialog-tag`"
              @click="toggle(tag.value)"
            >
              <template #prepend>
                <v-checkbox-btn :model-value="ticked.includes(tag.value)" density="compact" tabindex="-1" @click.stop="toggle(tag.value)" />
              </template>
              <v-list-item-title>{{ tag.value }}</v-list-item-title>
              <template v-if="tag.count !== undefined" #append>
                <span class="text-caption text-medium-emphasis">{{ tag.count }}</span>
              </template>
            </v-list-item>
            <v-list-item v-if="!loading && !shown.length">
              <v-list-item-title class="text-medium-emphasis">{{ $t('list.noMatches') }}</v-list-item-title>
            </v-list-item>
          </v-list>
        </v-card-text>
        <v-card-actions class="px-4 pb-3">
          <span class="text-body-2 text-medium-emphasis">{{ $t('reports.filters.tagsTicked', { n: ticked.length }) }}</span>
          <v-spacer />
          <v-btn variant="text" @click="dialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :data-testid="`${testId}-dialog-apply`" @click="apply">{{ $t('common.apply') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { httpClient } from '../composables/useHttpClient'
import { searchTextMatcher } from 'config/search-text'

const props = defineProps<{
  modelValue: string[]
  /** Whose tags: an article's, a contact's, or `price`, the tags of the articles' prices. */
  type: 'product' | 'contact' | 'price'
  orgUrl: string
  label?: string
  icon?: string
  testId?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

const testId = computed(() => props.testId || `tag-picker-${props.type}`)

interface TagRow { value: string; count?: number }

const tags = ref<TagRow[]>([])
const loading = ref(false)
let loaded: Promise<void> | null = null

/** Every tag of the kind, once, with how many carry it: a vocabulary is short (the price tags are capped at 2 000). */
function ensureLoaded(): Promise<void> {
  if (!loaded) {
    loading.value = true
    loaded = httpClient.get(`${props.orgUrl}/tags`, { params: { type: props.type, counts: 'true' } })
      .then(({ data }) => {
        tags.value = (data.tags || []).map((t: any) => ({ value: String(t.value), count: t.count }))
      })
      .catch(() => { loaded = null /* asked again on the next focus */ })
      .finally(() => { loading.value = false })
  }
  return loaded
}

/** The known tags, and the chosen ones no list holds (an address's), so every chip has its item. */
const items = computed(() => {
  const known = new Set(tags.value.map(t => t.value))
  const extra: TagRow[] = props.modelValue.filter(v => !known.has(v)).map(v => ({ value: v }))
  return [...tags.value, ...extra].map(t => ({
    value: t.value,
    title: t.count !== undefined ? `${t.value} (${t.count})` : t.value,
  }))
})

// ── The dialog: every tag, a search over them, a tick each and one for all those shown ──
const dialog = ref(false)
const filter = ref('')
const ticked = ref<string[]>([])

const shown = computed<TagRow[]>(() => {
  const matches = searchTextMatcher(filter.value)
  return matches ? tags.value.filter(t => matches(t.value)) : tags.value
})
const allShownTicked = computed(() => shown.value.length > 0 && shown.value.every(t => ticked.value.includes(t.value)))
const someShownTicked = computed(() => shown.value.some(t => ticked.value.includes(t.value)))

function openDialog() {
  ticked.value = [...props.modelValue]
  filter.value = ''
  dialog.value = true
  void ensureLoaded()
}
function toggle(value: string) {
  ticked.value = ticked.value.includes(value) ? ticked.value.filter(v => v !== value) : [...ticked.value, value]
}
function tickShown(on: boolean) {
  const values = shown.value.map(t => t.value)
  ticked.value = on ? [...new Set([...ticked.value, ...values])] : ticked.value.filter(v => !values.includes(v))
}
function apply() {
  emit('update:modelValue', [...ticked.value])
  dialog.value = false
}

// Another org is another vocabulary.
watch(() => [props.orgUrl, props.type], () => { loaded = null; tags.value = [] })
onMounted(() => { if (props.modelValue.length) void ensureLoaded() })
</script>

<style scoped>
.tag-list {
  max-height: 420px;
  overflow-y: auto;
}
</style>
