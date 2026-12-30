<template>
  <!-- #1833: a line out of view, as text: the cells of `DocumentLineTable`'s row, each as tall as its field, so the row
       changes neither its height nor its place when its fields are drawn. -->
  <td class="line-no text-medium-emphasis">{{ no }}</td>
  <td>
    <div class="line-text text-truncate">{{ line.description }}</div>
    <div v-if="linkedName" class="line-text-chip"><v-chip size="x-small" color="primary">{{ linkedName }}</v-chip></div>
    <div v-if="refusal" class="text-caption text-error" role="alert" data-testid="line-refusal">{{ refusal }}</div>
  </td>
  <td v-for="col in cells" :key="col.key" :class="lineCellAlign(col)">
    <div class="line-text text-no-wrap">{{ text(line, col) }}</div>
    <div v-if="col.key === 'unitPrice' && note" class="text-caption text-warning text-no-wrap">{{ note }}</div>
  </td>
  <td></td>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { lineCellAlign, type LineGridColumn } from 'ui-shared/composables/useInvoiceLineColumns'

const props = defineProps<{
  line: any
  no: number
  cells: LineGridColumn[]
  text: (line: any, col: LineGridColumn) => string
  refusal?: string
  /** What stands under the price (a bill's receipt cost). */
  note?: string
}>()

const linkedName = computed(() => {
  const { productId, knownProduct } = props.line
  return productId && knownProduct?.id === String(productId) ? knownProduct.name : ''
})
</script>

<style scoped>
.line-no {
  width: 36px;
  text-align: end;
  white-space: nowrap;
}
.line-text {
  height: var(--line-grid-control);
}
/* The name takes no more than its field did: a long one never widens the column. */
td > .line-text.text-truncate {
  width: 0;
  min-width: 100%;
}
.line-text-chip {
  display: flex;
  min-width: 0;
  margin-top: 2px;
  line-height: 1.5;
}
</style>
