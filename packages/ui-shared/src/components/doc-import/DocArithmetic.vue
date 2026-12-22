<template>
  <div v-if="mismatches?.length" class="text-error">
    <!-- A document that charges no VAT adds up; what is wrong is the rate its lines were read at. -->
    <div v-if="mismatches.some(m => m.figure !== 'noVat')" class="font-weight-medium">
      <v-icon icon="mdi-calculator-variant-outline" size="x-small" class="mr-1" />{{ $t('docImport.arithmetic.title') }}
    </div>
    <div v-for="(m, i) in mismatches" :key="i">{{ sentence(m) }}</div>
  </div>
</template>

<script setup lang="ts">
/** #1530: which figure of a document does not fit the others, and by how much (`doc-import/arithmetic.ts`). */
import { useI18n } from 'vue-i18n'
import { formatNumber, formatPrice } from '../../format/format'
import type { ArithmeticMismatch } from '../../composables/useDocImport'

defineProps<{ mismatches?: ArithmeticMismatch[] | null }>()
const { t } = useI18n()

const money = (n: number) => formatNumber(n, { decimals: 2, grouping: false })

function sentence(m: ArithmeticMismatch): string {
  return t(`docImport.arithmetic.${m.figure}`, {
    line: m.line ?? '',
    text: m.text ?? '',
    quantity: m.quantity ?? '',
    price: m.unitPrice == null ? '' : formatPrice(m.unitPrice, null, { grouping: false }),
    rate: m.rate ?? '',
    expected: money(m.expected),
    stated: money(m.stated),
    difference: money(Math.abs(m.stated - m.expected)),
  })
}
</script>
