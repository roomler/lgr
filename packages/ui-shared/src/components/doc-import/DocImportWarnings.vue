<template>
  <div v-if="rows.length || doc.arithmetic?.length || doc.readFrom === 'scan'" class="mb-3">
    <DocReadFrom :from="doc.readFrom" :prices="showsPrices" class="mb-1" />
    <div v-if="doc.readFrom === 'scan'" class="text-body-2 text-warning mb-1">{{ $t(readFromHint('scan', showsPrices)) }}</div>
    <DocArithmetic :mismatches="doc.arithmetic" :stock="isStockDocument(doc)" :no-total="scanWithoutTotal(doc)" class="text-body-2 mb-1" />
    <div v-for="(r, i) in rows" :key="i" class="text-body-2 mb-1" :class="r.severity === 'error' ? 'text-error' : 'text-warning'">
      <v-icon :icon="r.severity === 'error' ? 'mdi-close-circle-outline' : 'mdi-alert-outline'" size="x-small" class="mr-1" />
      {{ warningText(r.text, t) }}
    </div>
    <HandInFiles :hand="doc.duplicate?.hand" :single="single" />
  </div>
</template>

<script setup lang="ts">
/**
 * Everything the engine flagged about one analysed document, in the order it matters:
 * an already-imported duplicate first, then mapping warnings, then failed arithmetic
 * checks from the deterministic validator.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { warningText } from '../../composables/docWarningText'
import { useAccess } from '../../access/useAccess'
import { docWarnings, documentPrice, isStockDocument, readFromHint, scanWithoutTotal, type AnalyzedDoc } from '../../composables/useDocImport'
import DocArithmetic from './DocArithmetic.vue'
import DocReadFrom from './DocReadFrom.vue'
import HandInFiles from './HandInFiles.vue'

const props = defineProps<{ doc: AnalyzedDoc; /** Onto an open form, not in a list of documents. */ single?: boolean }>()
const { t } = useI18n()

/** Does the list under this show a price of the document's own (`DocImportLines`)? The hint names prices only then. */
const showsPrices = computed(() => (props.doc.mapped?.lines || []).some((l: any) =>
  documentPrice(l, useAccess().can('products.costs')) != null))

const rows = computed(() => docWarnings(props.doc))
</script>
