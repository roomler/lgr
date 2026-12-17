<template>
  <v-dialog
    :model-value="modelValue"
    @update:model-value="emit('update:modelValue', $event)"
    max-width="1400"
    scrollable
  >
    <v-card>
      <v-toolbar color="surface" flat density="compact">
        <v-toolbar-title class="text-body-1 font-weight-bold">
          {{ $t('invoicing.searchContact') }}
        </v-toolbar-title>
        <v-spacer />
        <v-btn :aria-label="$t('common.close')" :title="$t('common.close')" icon="mdi-close" variant="text" size="small" @click="emit('update:modelValue', false)" />
      </v-toolbar>

      <v-card-text class="pa-3">
        <v-row dense class="mb-2">
          <v-col cols="12" md="6">
            <v-text-field
              v-model="search"
              prepend-inner-icon="mdi-magnify"
              :placeholder="$t('common.search')"
              clearable
              hide-details
              density="compact"
              variant="outlined"
              autofocus
            />
          </v-col>
          <v-col v-if="!type" cols="12" md="3">
            <v-select
              v-model="typeFilter"
              :label="$t('common.type')"
              :items="typeOptions"
              item-title="title"
              item-value="value"
              clearable
              hide-details
              density="compact"
              variant="outlined"
            />
          </v-col>
        </v-row>

        <v-data-table-server
          v-model="selectedIds"
          :show-select="multiple"
          :headers="headers"
          :items="items"
          :items-length="pagination.total"
          :loading="loading"
          :page="pagination.page + 1"
          :items-per-page="pagination.size"
          :items-per-page-options="[10, 25, 50, 100]"
          @update:options="onUpdateOptions"
          item-value="_id"
          density="compact"
          hover
          :row-props="rowProps"
          @click:row="onRowClick"
          class="picker-table"
        >
          <template #item.companyName="{ item }">
            {{ item.companyName || [item.firstName, item.lastName].filter(Boolean).join(' ') }}
            <!-- A deactivated contact: listed so a search for it says why it cannot be had (`inactive-contact.ts`). -->
            <v-chip v-if="isInactiveContact(item)" size="x-small" color="error" variant="tonal" label class="ml-1" data-testid="contact-inactive-chip">
              {{ $t('common.inactive') }}
            </v-chip>
          </template>
          <template #item.type="{ item }">
            <v-chip size="x-small" variant="tonal" :color="item.type === 'supplier' ? 'info' : item.type === 'both' ? 'primary' : undefined">
              {{ $t(`invoicing.${item.type}`, item.type) }}
            </v-chip>
          </template>
        </v-data-table-server>
      </v-card-text>

      <!-- #1341: several contacts at once (a report's filter): a click ticks a row, Add hands the ticked ones back. -->
      <v-card-actions v-if="multiple" class="px-4 pb-3">
        <span class="text-body-2 text-medium-emphasis" data-testid="contact-picker-selected">
          {{ selectedIds.length ? $t('invoicing.productDialog.selected', { n: selectedIds.length }) : $t('invoicing.contactDialog.tickHint') }}
        </span>
        <v-spacer />
        <v-btn variant="text" data-testid="contact-picker-cancel" @click="emit('update:modelValue', false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!selectedIds.length" data-testid="contact-picker-add" @click="confirm">
          {{ $t('invoicing.contactDialog.add', selectedIds.length) }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { usePaginatedTable } from '../composables/usePaginatedTable'
import { useSearchDebounce } from '../composables/useSearchDebounce'
import { useSnackbar } from '../composables/useSnackbar'
import { canChooseContact, isInactiveContact } from '../composables/inactive-contact'

export interface PickerContact {
  _id: string
  companyName?: string
  firstName?: string
  lastName?: string
  type: string
  taxNumber?: string
  taxId?: string
  vatNumber?: string
  email?: string
  phone?: string
  /** False once the contact is deleted on the Contacts page; absent means active. */
  isActive?: boolean
}

const props = defineProps<{
  modelValue: boolean
  orgUrl: string
  /** Fixed type filter (customer|supplier — 'both'-typed contacts are included server-side).
   *  Omit to search all contacts with an in-dialog type filter. */
  type?: 'customer' | 'supplier'
  /**
   * The contacts that stay choosable although deactivated: the field's own value and the stored document's party.
   * Every other deactivated contact is listed in its own colour and cannot be chosen.
   */
  keepIds?: ReadonlyArray<string | null | undefined>
  /** #1341: tick several and add them at once (`select-many`); a click ticks a row instead of picking it. */
  multiple?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'select': [contact: PickerContact]
  'select-many': [contacts: PickerContact[]]
}>()

const { t } = useI18n()
const { search, debouncedSearch } = useSearchDebounce()
const typeFilter = ref<string | null>(null)

const typeOptions = computed(() => [
  { title: t('invoicing.customer'), value: 'customer' },
  { title: t('invoicing.supplier'), value: 'supplier' },
  { title: t('invoicing.both'), value: 'both' },
])

const filters = computed(() => {
  const f: Record<string, any> = {}
  if (debouncedSearch.value) f.search = debouncedSearch.value
  const type = props.type || typeFilter.value
  if (type) f.type = type
  return f
})

const url = computed(() => `${props.orgUrl}/invoicing/contact`)
const { items, loading, pagination, fetchItems, onUpdateOptions } = usePaginatedTable({
  url,
  entityKey: 'contacts',
  filters,
  defaultSize: 25,
  // By the company's name, A to Z (owner, 2026-12-08), unless the user sorts by the column.
  defaultSortBy: 'companyName',
  defaultSortOrder: 'asc',
  // FR-30.7: the picker's rows, not whole contacts.
  listFields: true,
})

const headers = computed(() => [
  { title: t('invoicing.companyName'), key: 'companyName', sortable: true },
  { title: t('invoicing.taxNumber'), key: 'taxNumber', sortable: false },
  { title: t('invoicing.vatNumber'), key: 'vatNumber', sortable: false },
  { title: t('invoicing.email'), key: 'email', sortable: false },
  { title: t('invoicing.phone'), key: 'phone', sortable: false },
  { title: t('common.type'), key: 'type', sortable: false },
])

const { showError } = useSnackbar()

/** A deactivated contact's row reads in its own colour; one that cannot be chosen says so to the pointer too. */
function rowProps({ item }: { item: PickerContact }) {
  if (!isInactiveContact(item)) return {}
  const blocked = !canChooseContact(item, props.keepIds ?? [])
  return { class: ['picker-row--inactive', { 'picker-row--blocked': blocked }], 'data-inactive': 'true' }
}

/** The ticked contacts, and every row seen while ticking, so a tick on another page still hands back its contact. */
const selectedIds = ref<string[]>([])
const seen = new Map<string, PickerContact>()
watch(items, (rows: PickerContact[]) => { for (const r of rows) seen.set(r._id, r) }, { immediate: true })

function confirm() {
  const rows = selectedIds.value.map(id => seen.get(id)).filter((c): c is PickerContact => !!c)
  if (!rows.length) return
  emit('select-many', rows)
  emit('update:modelValue', false)
}

function onRowClick(_e: Event, row: { item: PickerContact }) {
  if (props.multiple) {
    const id = row.item._id
    selectedIds.value = selectedIds.value.includes(id) ? selectedIds.value.filter(x => x !== id) : [...selectedIds.value, id]
    return
  }
  if (!canChooseContact(row.item, props.keepIds ?? [])) {
    // The sentence the server refuses such a save with: the picker stays open for another choice.
    const name = row.item.companyName || [row.item.firstName, row.item.lastName].filter(Boolean).join(' ')
    showError(t('warehouse.refusals.contact_inactive', { name }))
    return
  }
  emit('select', row.item)
  emit('update:modelValue', false)
}

// Lazy-fetch on first open
watch(() => props.modelValue, (open) => {
  if (!open) return
  selectedIds.value = []
  fetchItems()
})
</script>

<style scoped>
.picker-table :deep(tbody tr) {
  cursor: pointer;
}
/* A deactivated contact: tinted with the theme's error colour, its text at medium emphasis, in light and dark alike. */
.picker-table :deep(tbody tr.picker-row--inactive) {
  background-color: rgba(var(--v-theme-error), 0.08);
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.picker-table :deep(tbody tr.picker-row--blocked) {
  cursor: not-allowed;
}
</style>
