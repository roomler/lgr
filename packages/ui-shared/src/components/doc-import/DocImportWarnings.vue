<template>
  <div v-if="rows.length || doc.arithmetic?.length || doc.readFrom === 'scan'" class="mb-3">
    <DocReadFrom :from="doc.readFrom" :prices="showsPrices" class="mb-1" />
    <div v-if="doc.readFrom === 'scan'" class="text-body-2 text-warning mb-1">{{ $t(readFromHint('scan', showsPrices)) }}</div>
    <DocArithmetic :mismatches="doc.arithmetic" class="text-body-2 mb-1" />
    <div v-for="(r, i) in rows" :key="i" class="text-body-2 mb-1" :class="r.severity === 'error' ? 'text-error' : 'text-warning'">
      <v-icon :icon="r.severity === 'error' ? 'mdi-close-circle-outline' : 'mdi-alert-outline'" size="x-small" class="mr-1" />
      {{ r.text }}
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * Everything the engine flagged about one analysed document, in the order it matters:
 * an already-imported duplicate first, then mapping warnings, then failed arithmetic
 * checks from the deterministic validator.
 */
import { computed } from 'vue'
import { useAccess } from '../../access/useAccess'
import { readFromHint, type AnalyzedDoc } from '../../composables/useDocImport'
import DocArithmetic from './DocArithmetic.vue'
import DocReadFrom from './DocReadFrom.vue'

const props = defineProps<{ doc: AnalyzedDoc }>()

/** Does the list under this show a price of the document's own (`DocImportLines`)? The hint names prices only then. */
const showsPrices = computed(() => (props.doc.mapped?.lines || []).some((l: any) =>
  l.unitPrice != null || (l.printedPrice != null && useAccess().can('products.costs'))))

/** The reader's own arithmetic: `doc.arithmetic` says it, with an allowance for rounding. */
const ARITHMETIC = /^(line_\d+_arithmetic|lines_sum_net|totals_net_vat_gross)$/

const rows = computed(() => {
  const out: Array<{ text: string; severity: 'warning' | 'error' }> = []
  const d = props.doc
  if (d.duplicate) out.push({ text: `${d.duplicate.reason} (${d.duplicate.number})`, severity: 'warning' })
  for (const w of d.diagnostics?.warnings || []) out.push({ text: w, severity: 'warning' })
  for (const c of d.validation?.checks || []) {
    if (c.status === 'fail' && !(d.arithmetic && ARITHMETIC.test(c.check))) out.push({ text: `${c.check}: ${c.details}`, severity: 'error' })
  }
  return out
})
</script>
