<template>
  <div v-if="shown.length" class="text-error">
    <!-- A document that charges no VAT adds up; what is wrong is the rate its lines were read at. -->
    <div v-if="shown.some(m => m.figure !== 'noVat' && m.figure !== 'unchecked')" class="font-weight-medium">
      <v-icon icon="mdi-calculator-variant-outline" size="x-small" class="mr-1" />{{ $t('docImport.arithmetic.title') }}
    </div>
    <div v-for="(m, i) in shown" :key="i">{{ sentence(m) }}</div>
  </div>
  <div v-if="noTotal" class="text-warning">{{ $t(`docImport.noTotal.${noTotal}`) }}</div>
</template>

<script setup lang="ts">
/** #1530: which figure of a document does not fit the others, and by how much (`doc-import/arithmetic.ts`). */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAccess } from '../../access/useAccess'
import { formatNumber, formatPrice } from '../../format/format'
import { shownMismatches, type ArithmeticMismatch } from '../../composables/useDocImport'

const props = defineProps<{
  mismatches?: ArithmeticMismatch[] | null
  /** A stock document: its value is a cost, so a role without costs reads only that it does not add up. */
  stock: boolean
  /** A scan with no total to check its lines against (`scanWithoutTotal`). */
  noTotal: 'scan' | 'unknown' | null
}>()
const { t } = useI18n()
const shown = computed(() => shownMismatches(props.mismatches, props.stock, useAccess().can('products.costs')))

const money = (n?: number) => (n == null ? '' : formatNumber(n, { decimals: 2, grouping: false }))

function sentence(m: ArithmeticMismatch): string {
  return t(`docImport.arithmetic.${m.figure}`, {
    line: m.line ?? '',
    text: m.text ?? '',
    quantity: m.quantity ?? '',
    price: m.unitPrice == null ? '' : formatPrice(m.unitPrice, null, { grouping: false }),
    rate: m.rate ?? '',
    expected: money(m.expected),
    stated: money(m.stated),
    difference: money(Math.abs((m.stated ?? 0) - (m.expected ?? 0))),
  })
}
</script>
