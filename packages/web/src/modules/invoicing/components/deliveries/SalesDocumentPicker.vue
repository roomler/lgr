<template>
  <!-- FR-35 R2: a sales document deliveries are made for: an issued invoice, credit note or debit note, searched on the
       server as the person types (its number, its customer). -->
  <v-autocomplete
    :model-value="modelValue"
    :items="items"
    item-title="title"
    item-value="value"
    :label="label || $t('orders.deliveries.pickDocument')"
    :loading="loading"
    :no-data-text="$t('orders.deliveries.noDocuments')"
    no-filter
    clearable
    density="compact"
    hide-details="auto"
    persistent-placeholder
    data-testid="delivery-document-picker"
    @update:search="onSearch"
    @update:model-value="onPick"
  >
    <template #item="{ props: itemProps, item }">
      <v-list-item v-bind="itemProps" :subtitle="item.raw.subtitle" />
    </template>
  </v-autocomplete>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatDate } from 'ui-shared/format'
import { DELIVERY_DOCUMENT_TYPES } from 'config/deliveries'
import { listDocuments, type DocumentRow } from '../../api/documents'

/** The statuses of an issued document a delivery can be made for (not a draft, not voided). */
const ISSUED = ['sent', 'partially_paid', 'paid', 'overdue']

const props = defineProps<{
  modelValue: string | null
  label?: string
  /** Also list voided ones (a filter, not a create). */
  anyStatus?: boolean
  /** A document to show before any search (its row, as the caller holds it). */
  preset?: { _id: string; number: string; contactName?: string } | null
}>()
const emit = defineEmits<{ 'update:modelValue': [id: string | null]; picked: [row: DocumentRow | null] }>()
const { t } = useI18n()

const rows = ref<DocumentRow[]>([])
const loading = ref(false)
let asked = 0
let timer: ReturnType<typeof setTimeout> | undefined

const items = computed(() => {
  const list = rows.value.map(r => ({
    value: r._id,
    title: `${r.number || r.invoiceNumber} · ${r.contactName || ''}`,
    subtitle: `${t(`invoicing.docType.${r.type}`)} · ${formatDate(r.issueDate)}`,
  }))
  const p = props.preset
  if (p && !list.some(i => i.value === p._id)) list.unshift({ value: p._id, title: `${p.number} · ${p.contactName || ''}`, subtitle: '' })
  return list
})

async function load(search: string) {
  const mine = ++asked
  loading.value = true
  try {
    const answer = await listDocuments({
      direction: 'outgoing',
      types: DELIVERY_DOCUMENT_TYPES.join(','),
      ...(props.anyStatus ? {} : { status: ISSUED.join(',') }),
      ...(search ? { search } : {}),
      size: 20,
      fields: 'list',
    })
    if (mine === asked) rows.value = answer.invoices
  } catch {
    if (mine === asked) rows.value = []
  } finally {
    if (mine === asked) loading.value = false
  }
}

function onSearch(text: string | null) {
  clearTimeout(timer)
  const chosen = items.value.find(i => i.value === props.modelValue)
  // The chosen item's own title is put in the box: not a search.
  if (chosen && text === chosen.title) return
  timer = setTimeout(() => load((text || '').trim()), 250)
}

function onPick(id: string | null) {
  emit('update:modelValue', id ?? null)
  emit('picked', rows.value.find(r => r._id === id) ?? null)
}

watch(() => props.anyStatus, () => load(''))
onMounted(() => load(''))
</script>
