<template>
  <v-dialog :model-value="!!belowZero" max-width="560" scrollable @update:model-value="!$event && belowZero?.answer(false)">
    <v-card v-if="belowZero" data-testid="below-zero-dialog">
      <v-card-title class="text-wrap">{{ $t('warehouse.belowZero.title') }}</v-card-title>
      <v-card-text>
        <div v-for="(l, i) in belowZero.lines" :key="i" class="one mb-2" data-testid="below-zero-line">
          <span class="font-weight-medium">{{ l.product }}</span><span v-if="l.sku && l.sku !== l.product" class="text-medium-emphasis"> · {{ l.sku }}</span>
          <div>{{ l.price === undefined
            ? $t('warehouse.belowZero.lineNoPrice', { quantity: quantityOf(l) })
            : $t('warehouse.belowZero.line', { quantity: quantityOf(l), price: formatPrice(l.price, l.currency || currency) }) }}</div>
        </div>
        <p class="mt-3 mb-0">{{ $t('warehouse.belowZero.text') }}</p>
      </v-card-text>
      <v-card-actions class="flex-wrap ga-2 px-4 pb-4">
        <v-spacer />
        <v-btn color="warning" variant="outlined" class="ml-0" data-testid="below-zero-yes" @click="belowZero.answer(true)">{{ $t('warehouse.belowZero.yes') }}</v-btn>
        <v-btn color="primary" variant="flat" class="ml-0" autofocus data-testid="below-zero-no" @click="belowZero.answer(false)">{{ $t('warehouse.belowZero.no') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/** #1841: goods are about to come in at a price below zero, most often a slip of a sign. Asked, never refused. */
import { belowZero, type BelowZeroLine } from '../composables/price-below-zero'
import { formatPrice, formatQuantity } from '../format/format'

defineProps<{ currency?: string }>()
const quantityOf = (l: BelowZeroLine) => [formatQuantity(l.quantity), l.unit].filter(Boolean).join(' ')
</script>

<style scoped>
.one { overflow-wrap: anywhere; }
</style>
