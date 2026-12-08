<template>
  <!-- Owner, 2026-12-08: a document list found by its contact (`useContactFilter`). -->
  <v-autocomplete
    :model-value="modelValue"
    :items="contacts"
    :item-title="contactTitle"
    item-value="_id"
    :item-props="itemProps"
    :loading="loading"
    prepend-inner-icon="mdi-account-outline"
    :label="$t('invoicing.contact')"
    clearable
    hide-details
    density="compact"
    no-filter
    data-testid="contact-filter"
    @update:model-value="onChosen"
    @update:search="onTyped"
    @update:focused="onFocused"
  />
</template>

<script setup lang="ts">
import { watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { contactTitle, useContactSearch } from '../composables/useContactSearch'
import { inactiveContactItemProps } from '../composables/inactive-contact'

const props = defineProps<{
  modelValue: string | null
  /** `/org/<id>` of the tab's org. */
  orgUrl: string
  /** The list's side: its choices are the customers or the suppliers (a `both` contact is either). Nothing = all. */
  side?: 'customer' | 'supplier'
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string | null] }>()
const { t } = useI18n()

// The server searches (a thousand contacts are never loaded, and a tax number finds its contact); a page reads by name.
const { contacts, loading, search, onSearch, ensureSelected } = useContactSearch({
  orgUrl: () => props.orgUrl,
  type: () => props.side,
  selected: () => [props.modelValue],
  sortBy: 'companyName',
  sortOrder: 'asc',
})

// A filter makes nobody a party to anything: a deleted contact's documents are still found by it. So a deactivated
// contact is marked in the error colour, and stays choosable.
const itemProps = inactiveContactItemProps(() => t('common.inactive'), () => [props.modelValue], { markOnly: true })

function onChosen(value: unknown) {
  emit('update:modelValue', typeof value === 'string' && value ? value : null)
}

/** Vuetify writes the chosen contact's name back into the search box. That is no query: it would list only that one. */
function onTyped(text: string | null) {
  const chosen = contacts.value.find((c) => c._id === props.modelValue)
  if (chosen && text === contactTitle(chosen)) return
  onSearch(text)
}

// The first page is asked for when the field is first used, not by every list that opens.
let firstPage = false
function onFocused(focused: boolean) {
  if (!focused || firstPage) return
  firstPage = true
  void search('')
}

// A contact that comes from the URL (a shared link, Back) is shown by its name, not by its id.
watch(() => props.modelValue, (id) => { if (id) void ensureSelected() }, { immediate: true })
</script>
