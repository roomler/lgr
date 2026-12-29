<template>
  <v-alert :type="changed ? 'warning' : 'info'" variant="tonal" density="compact" class="mb-3" :icon="changed ? 'mdi-account-switch-outline' : 'mdi-content-save-alert-outline'" data-testid="movement-kept">
    <div class="text-high-emphasis" data-testid="movement-kept-text">{{ $t(changed ? 'warehouse.keptEdit.changed' : 'warehouse.keptEdit.unsaved', { number }) }}</div>
    <v-table v-if="changed && differences.length" density="compact" class="kept-differences my-2" data-testid="movement-kept-differences">
      <thead>
        <tr><th /><th>{{ $t('warehouse.keptEdit.mine') }}</th><th>{{ $t('warehouse.keptEdit.now') }}</th></tr>
      </thead>
      <tbody>
        <tr v-for="(d, i) in differences" :key="i">
          <td>{{ d.name ? `${d.name}: ${label(d)}` : label(d) }}</td>
          <td>{{ show(d, d.mine) }}</td>
          <td>{{ show(d, d.now) }}</td>
        </tr>
      </tbody>
    </v-table>
    <div class="d-flex flex-wrap ga-2 mt-1">
      <v-btn v-if="changed && mayKeep" size="small" variant="outlined" class="text-high-emphasis" data-testid="movement-kept-mine" @click="$emit('mine')">{{ $t('warehouse.keptEdit.keepMine') }}</v-btn>
      <v-btn size="small" variant="outlined" class="text-high-emphasis" data-testid="movement-kept-stored" @click="$emit('stored')">{{ $t('warehouse.keptEdit.showStored') }}</v-btn>
    </div>
    <div class="text-caption text-high-emphasis mt-2">{{ $t('warehouse.keptEdit.stays') }}</div>
  </v-alert>
</template>

<script setup lang="ts">
/**
 * #1801: the page shows a person's unsaved edit of a movement. `changed`: somebody changed the movement after the edit was
 * made, so a save is refused (`movement_changed`); both are shown side by side, and neither is lost whichever way the person
 * goes on: their edit over what is there now (the movement's history keeps the other), or the movement as it is stored (the
 * edit stays under Pending Changes). Otherwise it only says that nothing here is saved.
 */
import { useI18n } from 'vue-i18n'
import { formatDate, formatPrice, formatQuantity } from 'ui-shared/format'
import type { Difference } from '../composables/kept-movement'

const props = defineProps<{
  changed: boolean
  number: string
  differences: Difference[]
  /** The edit may still be saved: the person edits the movement, or its partner alone. */
  mayKeep: boolean
  warehouseName: (id: string) => string
  partnerName: (id: string) => string
}>()
defineEmits<{ mine: []; stored: [] }>()

const { t } = useI18n()
const LABELS: Record<Difference['field'], string> = {
  date: 'common.date', from: 'warehouse.fromWarehouse', to: 'warehouse.toWarehouse', partner: 'invoicing.contact',
  notes: 'common.notes', quantity: 'warehouse.quantity', cost: 'warehouse.unitCost',
}
const label = (d: Difference) => t(LABELS[d.field])
function show(d: Difference, value: string | number | null): string {
  if (value === null || value === '') return '—'
  if (d.field === 'quantity') return formatQuantity(value)
  if (d.field === 'cost') return formatPrice(value)
  if (d.field === 'date') return formatDate(value)
  if (d.field === 'partner') return props.partnerName(String(value))
  return d.field === 'notes' ? String(value) : props.warehouseName(String(value))
}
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
