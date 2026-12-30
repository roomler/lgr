<template>
  <v-alert v-if="kept?.state.value" ref="notice" :type="kept.state.value === 'unsaved' ? 'info' : 'warning'" variant="tonal" density="compact" class="ma-3 mb-0" icon="mdi-account-switch-outline" data-testid="record-kept">
    <div class="text-high-emphasis" data-testid="record-kept-text">{{ $t(`keptRecord.${kept.state.value}`) }}</div>
    <v-table v-if="rows.length" density="compact" class="kept-differences my-2" data-testid="record-kept-differences">
      <thead>
        <tr><th /><th>{{ $t('warehouse.keptEdit.mine') }}</th><th>{{ $t('warehouse.keptEdit.now') }}</th></tr>
      </thead>
      <tbody>
        <tr v-for="(row, i) in rows" :key="i">
          <td>{{ row.label }}</td>
          <td v-if="row.plain" colspan="2">{{ $t('keptRecord.differs') }}</td>
          <template v-else><td>{{ row.mine }}</td><td>{{ row.now }}</td></template>
        </tr>
      </tbody>
    </v-table>
    <div class="d-flex flex-wrap ga-2 mt-1">
      <v-btn v-if="kept.state.value !== 'unsaved'" size="small" variant="outlined" class="text-high-emphasis" data-testid="record-kept-mine" @click="kept.goOnWithMine()">{{ $t('warehouse.keptEdit.keepMine') }}</v-btn>
      <v-btn size="small" variant="outlined" class="text-high-emphasis" data-testid="record-kept-stored" @click="openAfresh(route.fullPath, router)">{{ $t('warehouse.keptEdit.showStored') }}</v-btn>
    </div>
    <div class="text-caption text-high-emphasis mt-2">{{ $t('warehouse.keptEdit.stays') }}</div>
  </v-alert>
</template>

<script setup lang="ts">
/**
 * #1808: the form shows a person's kept edit of a stored record, and the record was changed since (or takes no such edit
 * any more). Drawn by the form's shell for every form whose guard names its `record` (`usePendingChanges`), so a form
 * adds nothing for it. Neither side is lost whichever way the person goes on.
 */
import { computed, inject, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { KEPT_RECORD, type RecordDifference } from '../composables/kept-record'
import { formatDate, formatPrice, formatQuantity } from '../format/format'
import { openAfresh } from '../nav/open-page'

const kept = inject(KEPT_RECORD, null)
const route = useRoute()
const router = useRouter()
const { t } = useI18n()

/** The fields a person knows by name; any other is said to differ, once. */
const LABELS: Record<string, string> = {
  issueDate: 'invoicing.issueDate', dueDate: 'invoicing.dueDate', date: 'common.date', notes: 'common.notes', reason: 'common.notes',
  terms: 'invoicing.terms', contactId: 'invoicing.contact', warehouseId: 'warehouse.warehouse', fromWarehouseId: 'warehouse.fromWarehouse',
  toWarehouseId: 'warehouse.toWarehouse', currency: 'common.currency', name: 'common.name', companyName: 'invoicing.companyName', rate: 'accounting.exchangeRate', type: 'common.type', description: 'common.description',
  reference: 'accounting.reference', tags: 'common.tags', email: 'common.email', phone: 'common.phone', paymentMethod: 'invoicing.paymentMethod',
  quantity: 'warehouse.quantity', countedQuantity: 'warehouse.countedQty', unitPrice: 'invoicing.unitPrice', expectedUnitPrice: 'invoicing.expectedPrice',
  unitCost: 'warehouse.unitCost', discount: 'invoicing.discount', debit: 'accounting.debit', credit: 'accounting.credit',
  documentDiscount: 'invoicing.wholeDiscount', usefulLifeYears: 'accounting.usefulLife',
}
/** Shown as they are typed; an id, a code or a list only differs. */
const TEXTS = ['notes', 'reason', 'terms', 'currency', 'name', 'companyName', 'rate', 'description', 'reference', 'email', 'phone', 'usefulLifeYears', 'documentDiscount']

function show(d: RecordDifference, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (/date$/i.test(d.field)) return formatDate(String(value))
  if (d.field === 'documentDiscount') return formatPrice(Number(value))
  if (d.name === undefined) return String(value)
  return /quantity$/i.test(d.field) ? formatQuantity(Number(value)) : formatPrice(Number(value))
}
const rows = computed(() => {
  const out = (kept?.differences.value ?? []).map((d) => {
    const label = t(LABELS[d.field] ?? 'keptRecord.otherField')
    const plain = d.name === undefined && !TEXTS.includes(d.field) && !(/date$/i.test(d.field) && LABELS[d.field])
    return { label: d.name ? `${d.name}: ${label}` : label, plain, mine: show(d, d.mine), now: show(d, d.now) }
  })
  return out.filter((row, i) => !row.plain || out.findIndex(o => o.plain && o.label === row.label) === i)
})

const notice = ref<{ $el?: HTMLElement } | null>(null)
watch(() => kept?.asked.value, async () => {
  await nextTick()
  notice.value?.$el?.scrollIntoView?.({ block: 'center' })
})
</script>

<style scoped>
.kept-differences {
  background: transparent;
}
/* A phone's width: three columns, and a value longer than its own breaks. */
.kept-differences :is(th, td) {
  padding: 4px 6px !important;
}
.kept-differences td {
  overflow-wrap: anywhere;
}
</style>
