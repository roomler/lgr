<template>
  <span>{{ price == null ? '—' : money(price) }}<span v-if="stored != null" class="stored text-medium-emphasis"> ({{ $t('docImport.storedPrice', { price: money(stored) }) }})</span></span>
</template>

<script setup lang="ts">
/**
 * #1530: a line's price as the document prints it, and, where the commit stores another (derived from the line's value: a
 * discount, a price per hundred, a rounded one), that one beside it.
 */
import { formatPrice } from '../../format/format'

defineProps<{ price: number | null; stored?: number | null }>()
const money = (n: number) => formatPrice(n, null, { grouping: false })
</script>

<style scoped>
.stored {
  font-weight: normal;
  white-space: nowrap;
}
</style>
