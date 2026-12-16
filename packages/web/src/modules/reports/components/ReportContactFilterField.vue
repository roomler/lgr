<template>
  <!-- FR-34.21 (#1324): the Contacts list's filters (search, type, tags), contacts chosen one by one, and the sales with
       no client (include / only / exclude). Left unset, "no client" follows the filter: excluded once contacts are
       named, included when nothing is. -->
  <div class="report-contact-filter" data-testid="report-contact-filter">
    <div class="text-caption text-medium-emphasis mb-2">{{ $t(def.labelKey) }}</div>
    <v-row dense>
      <v-col cols="12" md="3">
        <v-text-field
          v-model="search"
          prepend-inner-icon="mdi-magnify"
          :label="$t('common.search')"
          clearable
          hide-details
          density="compact"
          data-testid="report-contact-search"
        />
      </v-col>
      <v-col cols="12" md="2">
        <v-select
          v-model="type"
          :label="$t('common.type')"
          :items="typeItems"
          clearable
          hide-details
          density="compact"
        />
      </v-col>
      <v-col cols="12" md="2">
        <TagInput v-model="tags" type="contact" :org-url="appStore.orgUrl()" :label="$t('common.filterByTags')" />
      </v-col>
      <v-col cols="12" md="3">
        <!-- What the server found for the text typed, plus the chosen ones so their chips keep a name (`useContactSearch`). -->
        <v-autocomplete
          v-model="ids"
          v-model:search="pickerText"
          :items="pickerItems"
          item-title="title"
          item-value="value"
          :label="$t('reports.filters.contacts')"
          prepend-inner-icon="mdi-account-multiple-outline"
          multiple
          chips
          closable-chips
          clearable
          no-filter
          hide-selected
          hide-details
          density="compact"
          :loading="contacts.loading.value"
          :no-data-text="$t('list.noMatches')"
          data-testid="report-contact-ids"
          @focus="ensureContacts"
        />
      </v-col>
      <v-col cols="12" md="2">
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
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import TagInput from 'ui-shared/components/TagInput.vue'
import { contactTitle, useContactSearch } from 'ui-shared/composables/useContactSearch'
import { useSearchDebounce } from 'ui-shared/composables/useSearchDebounce'
import { CONTACT_TYPES, NO_CLIENT_MODES, type ContactFilterValue, type NoClientMode } from 'config/report-filters'
import { useAppStore } from '../store/app.store'
import type { ParamDef } from '../types/report'

const props = defineProps<{
  def: ParamDef
  modelValue: ContactFilterValue | null | undefined
  /** The sibling params: `contactSideFrom` names the side the chosen contacts are searched on. */
  siblings?: Record<string, any>
}>()
const emit = defineEmits<{ 'update:modelValue': [value: ContactFilterValue | undefined] }>()

const { t } = useI18n()
const appStore = useAppStore()

const { search, debouncedSearch } = useSearchDebounce()
const type = ref<ContactFilterValue['type'] | null>(null)
const tags = ref<string[]>([])
const ids = ref<string[]>([])
const noClient = ref<NoClientMode | null>(null)
const pickerText = ref('')

const typeItems = computed(() => CONTACT_TYPES.map(value => ({ title: t(`invoicing.${value}`), value })))
const noClientItems = computed(() => NO_CLIENT_MODES.map(value => ({
  title: t(`reports.filters.noClient${value[0].toUpperCase()}${value.slice(1)}`),
  value,
})))

/** Sales list customers, purchases suppliers (the docx's rule): the side the picker searches. */
const side = computed(() => {
  const spec = props.def.contactSideFrom
  if (spec) return spec.map[String(props.siblings?.[spec.param] ?? '')]
  return props.def.contactSide
})

const contacts = useContactSearch({
  orgUrl: () => appStore.orgUrl(),
  type: () => side.value,
  selected: () => ids.value,
  sortBy: 'companyName',
  sortOrder: 'asc',
})
const pickerItems = computed(() => contacts.contacts.value.map(c => ({ value: c._id, title: contactTitle(c) || c._id })))
let contactsLoaded = false
async function ensureContacts() {
  if (contactsLoaded) return
  contactsLoaded = true
  await Promise.all([contacts.search(pickerText.value), contacts.ensureSelected()])
}
watch(pickerText, (q) => { if (contactsLoaded) contacts.onSearch(q) })
watch(side, () => { if (contactsLoaded) void contacts.search(pickerText.value) })

const current = computed<ContactFilterValue | undefined>(() => {
  const v: ContactFilterValue = {}
  if (debouncedSearch.value) v.search = debouncedSearch.value
  if (type.value) v.type = type.value
  if (tags.value.length) v.tags = [...tags.value]
  if (ids.value.length) v.ids = [...ids.value]
  if (noClient.value) v.noClient = noClient.value
  return Object.keys(v).length ? v : undefined
})

const key = (v: ContactFilterValue | null | undefined) => JSON.stringify(v ?? null)
let emitted = key(props.modelValue)
let applying = false

function apply(v: ContactFilterValue | null | undefined) {
  applying = true
  search.value = v?.search ?? ''
  debouncedSearch.value = v?.search ?? ''
  type.value = v?.type ?? null
  tags.value = [...(v?.tags ?? [])]
  ids.value = [...(v?.ids ?? [])]
  noClient.value = v?.noClient ?? null
  void nextTick(() => { applying = false })
}
apply(props.modelValue)

watch(() => props.modelValue, (v) => {
  if (key(v) === emitted) return
  emitted = key(v)
  apply(v)
  void contacts.ensureSelected()
})
watch(current, (v) => {
  if (applying || key(v) === emitted) return
  emitted = key(v)
  emit('update:modelValue', v)
}, { deep: true })

// The chips of contacts an address carried are named at once.
onMounted(() => { if (ids.value.length) void ensureContacts() })
</script>
