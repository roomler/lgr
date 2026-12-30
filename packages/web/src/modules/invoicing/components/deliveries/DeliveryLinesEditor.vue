<template>
  <!-- FR-35 R4: what a new delivery hands over, line by line: any subset of the document's lines, each up to what is
       still undelivered. Every line starts at all it has left (the owner's default); a line with nothing left is shown,
       greyed, so the person sees the whole document. -->
  <div data-testid="delivery-lines">
    <div class="d-flex align-center ga-2 mb-1">
      <strong>{{ $t('orders.deliveries.lines') }}</strong>
      <v-spacer />
      <v-btn size="x-small" variant="text" data-testid="delivery-lines-all" @click="setAll(true)">{{ $t('orders.deliveries.allRemaining') }}</v-btn>
      <v-btn size="x-small" variant="text" data-testid="delivery-lines-none" @click="setAll(false)">{{ $t('orders.deliveries.noneChosen') }}</v-btn>
    </div>
    <v-table density="compact" class="delivery-lines">
      <thead>
        <tr>
          <th class="text-start">{{ $t('orders.deliveries.line') }}</th>
          <th class="text-start">{{ $t('orders.deliveries.unit') }}</th>
          <th class="text-end">{{ $t('orders.deliveries.ordered') }}</th>
          <th class="text-end">{{ $t('orders.deliveries.delivered') }}</th>
          <th class="text-end">{{ $t('orders.deliveries.remaining') }}</th>
          <th class="text-end qty-col">{{ $t('orders.deliveries.quantity') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="line in lines" :key="line.lineId" :class="{ 'text-disabled': line.remaining <= 0 }" :data-testid="`delivery-line-${line.index}`">
          <td class="cell-clip" :title="line.name">{{ line.name || '—' }}</td>
          <td>{{ line.unit }}</td>
          <td class="text-end">{{ formatQuantity(line.quantity) }}</td>
          <td class="text-end">{{ formatQuantity(line.delivered) }}</td>
          <td class="text-end">{{ formatQuantity(line.remaining) }}</td>
          <td class="text-end qty-col">
            <DecimalField
              v-if="line.remaining > 0"
              :key="filled"
              :model-value="modelValue[line.lineId] ?? 0"
              :decimals="QTY_DECIMALS"
              :min-decimals="0"
              min="0"
              density="compact"
              variant="underlined"
              hide-details="auto"
              :error-messages="over(line) ? $t('orders.deliveries.overRemaining', { remaining: formatQuantity(line.remaining) }) : undefined"
              :data-testid="`delivery-qty-${line.index}`"
              @update:model-value="set(line.lineId, $event)"
              @cleared="set(line.lineId, 0)"
            />
            <span v-else>—</span>
          </td>
        </tr>
      </tbody>
    </v-table>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { QTY_DECIMALS } from 'config/price-precision'
import { formatQuantity } from 'ui-shared/format'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import type { DeliverableLine } from '../../api/deliveries'

/** `modelValue`: the quantity to deliver of each line, by its `lineId`; a line at 0 is left out of the delivery. */
const props = defineProps<{ lines: DeliverableLine[]; modelValue: Record<string, number> }>()
const emit = defineEmits<{ 'update:modelValue': [value: Record<string, number>] }>()

const over = (line: DeliverableLine) => (props.modelValue[line.lineId] ?? 0) > line.remaining

function set(lineId: string, quantity: number) {
  emit('update:modelValue', { ...props.modelValue, [lineId]: Number(quantity) || 0 })
}

/** Bumped to mount the fields anew: „All" or „None" goes over a text that is no figure too (#1882). */
const filled = ref(0)
function setAll(all: boolean) {
  filled.value++
  emit('update:modelValue', Object.fromEntries(props.lines.filter(l => l.remaining > 0).map(l => [l.lineId, all ? l.remaining : 0])))
}
</script>

<style scoped>
.delivery-lines .qty-col {
  width: 140px;
}
.delivery-lines td.cell-clip {
  max-width: 18em;
}
</style>
