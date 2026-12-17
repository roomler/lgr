<template>
  <!-- #1341: several contacts, as a document finds its party: typed into the autocomplete, or ticked in the contact
       dialog the magnifier opens, both adding to the same chips. The value is the contacts' ids. -->
  <div class="d-flex align-center ga-1" data-testid="multi-contact-field">
    <v-autocomplete
      :model-value="modelValue"
      v-model:search="text"
      :items="items"
      item-title="title"
      item-value="value"
      :label="label"
      :placeholder="$t('invoicing.searchContact')"
      prepend-inner-icon="mdi-account-multiple-outline"
      multiple
      chips
      closable-chips
      clearable
      no-filter
      hide-selected
      hide-details
      density="compact"
      :loading="search.loading.value"
      :no-data-text="$t('list.noMatches')"
      class="flex-grow-1"
      data-testid="multi-contact-input"
      @focus="ensureLoaded"
      @update:model-value="onPick"
    >
      <template #chip="{ item, props: chipProps }">
        <v-chip v-bind="chipProps" size="small" :data-testid="`multi-contact-chip-${item.raw.value}`">{{ item.raw.title }}</v-chip>
      </template>
    </v-autocomplete>
    <v-btn
      icon="mdi-magnify-expand"
      size="small"
      variant="text"
      :title="$t('invoicing.searchContact')"
      :aria-label="$t('invoicing.searchContact')"
      data-testid="multi-contact-dialog"
      @click="dialog = true"
    />
    <ContactPickerDialog v-model="dialog" :org-url="orgUrl" :type="type" multiple @select-many="addMany" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import ContactPickerDialog from './ContactPickerDialog.vue'
import { contactTitle, useContactSearch } from '../composables/useContactSearch'

const props = defineProps<{
  modelValue: string[]
  orgUrl: string
  label?: string
  /** The side searched (`both` contacts count as either); nothing: every contact. */
  type?: 'customer' | 'supplier'
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

const text = ref('')
const dialog = ref(false)

const search = useContactSearch({
  orgUrl: () => props.orgUrl,
  type: () => props.type,
  selected: () => props.modelValue,
  sortBy: 'companyName',
  sortOrder: 'asc',
})
const items = computed(() => search.contacts.value.map(c => ({ value: c._id, title: contactTitle(c) || c._id })))

let loaded = false
async function ensureLoaded() {
  if (loaded) return
  loaded = true
  await Promise.all([search.search(text.value), search.ensureSelected()])
}
watch(text, (q) => { if (loaded) search.onSearch(q) })

function onPick(ids: string[] | null) {
  emit('update:modelValue', [...new Set((ids ?? []).map(String))])
  text.value = ''
}

function addMany(contacts: any[]) {
  for (const c of contacts) search.add(c)
  emit('update:modelValue', [...new Set([...props.modelValue, ...contacts.map(c => String(c._id || c.id))])])
}

// The chips of the contacts an address carried are named at once.
onMounted(() => { if (props.modelValue.length) void search.ensureSelected() })
watch(() => props.modelValue, () => { void search.ensureSelected() })
</script>
