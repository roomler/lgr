<template>
  <v-table density="compact" class="doc-import-lines" :class="{ phone: xs }">
    <thead>
      <tr>
        <th style="width: 32px" />
        <th>{{ $t('docImport.description') }}</th>
        <th v-if="!xs" class="text-right" style="width: 90px">{{ $t('common.qty') }}</th>
        <th v-if="!xs" class="text-right" style="width: 110px">{{ $t('invoicing.unitPrice') }}</th>
        <th v-if="!xs && !stock" class="text-right" style="width: 110px">{{ $t('docImport.lineNet') }}</th>
        <th :style="{ width: xs ? '84px' : '140px' }">{{ $t('docImport.product') }}</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="(l, i) in lines" :key="i">
        <td>
          <v-icon
            :icon="diag(i).matched ? 'mdi-check-circle' : 'mdi-help-circle-outline'"
            :color="diag(i).matched ? 'success' : 'warning'"
            size="x-small"
          />
        </td>
        <td class="text-body-2">
          {{ l.description }}
          <div v-if="l.sourceText && l.sourceText !== l.description" class="text-caption text-medium-emphasis">
            {{ l.sourceText }}
          </div>
          <!-- A phone has no room for the columns, and these are what is checked before the import (#1530). -->
          <div v-if="xs" class="text-caption font-weight-medium">
            {{ $t('common.qty') }} {{ l.quantity }} · {{ $t('invoicing.unitPrice') }} <DocLinePrice v-bind="price(l)" />
          </div>
        </td>
        <td v-if="!xs" class="text-body-2 text-right">{{ l.quantity }}</td>
        <!-- A unit price to four decimals, an amount to two (FR-31 D-5), as the document they go into shows them. -->
        <td v-if="!xs" class="text-body-2 text-right"><DocLinePrice v-bind="price(l)" /></td>
        <!-- The document's own value of the line: `lineTotal` is with VAT, and the paper prints it without (#1530). -->
        <td v-if="!xs && !stock" class="text-body-2 text-right">{{ formatNumber(l.lineTotal - (l.taxAmount || 0), { decimals: 2, grouping: false }) }}</td>
        <td>
          <v-chip v-if="diag(i).matched" size="x-small" variant="tonal" :color="matchColor(diag(i).matchedBy)">
            {{ diag(i).matchedBy ? $t('docImport.matchedBy.' + diag(i).matchedBy) : $t('docImport.matchedBy.manual') }}
          </v-chip>
          <v-btn v-else size="x-small" variant="tonal" color="primary" @click="$emit('pick', { doc, index: i })">
            {{ $t('docImport.pickProduct') }}
          </v-btn>
        </td>
      </tr>
      <tr v-if="!lines.length">
        <td colspan="6" class="text-center text-medium-emphasis py-3">{{ $t('docImport.noLines') }}</td>
      </tr>
    </tbody>
  </v-table>
</template>

<script setup lang="ts">
/**
 * One analysed document's lines, showing how each found its product — and offering a
 * picker for the ones that didn't. An unmatched invoice line is still importable (it
 * stays free-text and the totals remain right), but it will not move stock, so the
 * distinction has to be visible before committing.
 */
import { computed } from 'vue'
import { useDisplay } from 'vuetify'
import { useAccess } from '../../access/useAccess'
import { formatNumber } from '../../format/format'
import DocLinePrice from './DocLinePrice.vue'
import { documentPrice, isStockDocument, storedPrice, type AnalyzedDoc, type LineDiagnostic } from '../../composables/useDocImport'

const props = defineProps<{ doc: AnalyzedDoc }>()
defineEmits<{ pick: [payload: { doc: AnalyzedDoc; index: number }] }>()

const { xs } = useDisplay()
/** A stock document's printed price is a cost: shown to a role that sees costs (FR-27.11.D). `unitCost` is our
 *  own average, never shown as the document's (#1530). */
const seesCosts = computed(() => useAccess().can('products.costs'))
function price(l: any) {
  const n = documentPrice(l, seesCosts.value)
  return { price: n, stored: storedPrice(l.unitPrice, n) }
}
const stock = computed(() => isStockDocument(props.doc))
const lines = computed<any[]>(() => props.doc.mapped?.lines || [])
const EMPTY: LineDiagnostic = { sourceText: '', matched: false, matchedBy: null }
const diag = (i: number): LineDiagnostic => props.doc.diagnostics?.perLine?.[i] || EMPTY

/** Alias and exact matches are trustworthy; an AI match deserves a second look. */
function matchColor(by: LineDiagnostic['matchedBy']): string {
  if (by === 'ai') return 'warning'
  if (by === 'alias') return 'info'
  return 'success'
}
</script>

<style scoped>
/* As wide as the dialog: a wider one hid how a line found its product, and the button that picks one. */
.phone :deep(table) {
  table-layout: fixed;
  overflow-wrap: anywhere;
}
.doc-import-lines :deep(td),
.doc-import-lines :deep(th) {
  padding-inline: 8px !important;
}
</style>
