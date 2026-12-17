<template>
  <div data-testid="cash-sale-invoice-lines">
    <div class="d-flex align-center mt-4 mb-2">
      <h3 class="text-subtitle-2 font-weight-bold">{{ $t('invoicing.lineItems') }}</h3>
      <v-spacer />
      <!-- The invoice grid's own column choice (#1351): the same dialog, the same stored choice, the same Print. -->
      <v-btn class="ml-2" variant="outlined" size="small" icon="mdi-cog" :title="$t('invoicing.linePicker.title')" :aria-label="$t('invoicing.linePicker.title')" data-testid="line-columns-button" @click="columnPickerOpen = true" />
    </div>

    <LineColumnPickerDialog
      v-if="columnPickerOpen"
      v-model="columnPickerOpen"
      :entries="lineColumnEntries"
      @toggle="toggleCol"
      @reorder="reorderCol"
      @move="moveCol"
      @select-all="selectAllCols"
      @select-none="selectNoCols"
      @reset-defaults="resetColDefaults"
    />

    <div style="overflow-x: auto;">
      <v-table density="compact" class="line-table mb-2">
        <thead>
          <tr>
            <th class="line-no">{{ $t('invoicing.lineNoShort') }}</th>
            <th>{{ $t('common.description') }}</th>
            <th v-for="col in lineCells" :key="col.key" :class="lineCellAlign(col)">{{ $t(col.i18n || '') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(line, idx) in shownLines" :key="idx">
            <td class="line-no text-medium-emphasis">{{ idx + 1 }}</td>
            <td>{{ line.description }}</td>
            <td v-for="col in lineCells" :key="col.key" :class="lineCellAlign(col)" class="text-no-wrap" :data-testid="`line-${col.key}`">{{ cellText(line, col.key) }}</td>
          </tr>
        </tbody>
      </v-table>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * #1351: the lines of an invoice made for a cash sale (#171). They are the sale's, at its prices, and are changed on the
 * sale, so they are shown and never edited; but in the columns the invoice grid shows (Subtotal by default), in its
 * order, chosen with its dialog. The Print dialog edits that very choice and the print takes it (`lineColumns`), so the
 * page and the PDF show the same columns. The product columns of a bill never apply: this is an outgoing invoice.
 */
import { computed, defineAsyncComponent } from 'vue'
import { formatNumber } from 'ui-shared/format'
import { QTY_DECIMALS } from 'ui-shared/composables/price-precision'
import { lineCellAlign, type LineGridColumn } from 'ui-shared/composables/useInvoiceLineColumns'
import { isProductCodeKey } from 'ui-shared/composables/line-product-codes'
import type { DocumentFormApi } from '../../composables/document-form/useDocumentForm'

// FR-30.23: the drag library comes with the picker, when it opens, and not with the screen.
const LineColumnPickerDialog = defineAsyncComponent(() => import('ui-shared/components/LineColumnPickerDialog.vue'))

const props = defineProps<{ doc: DocumentFormApi }>()

const {
  form, warehouses, uomOptions, fmtAmount, fmtPrice, computeLineTotal, computeLineSubtotal, codeOf,
  columnPickerOpen, activeLineColumns, lineColumnEntries, toggleCol, moveCol, reorderCol, selectAllCols, selectNoCols,
  resetColDefaults,
} = props.doc

const shownLines = computed(() => form.lines.filter((l: any) => l.productId || l.description))

/** Every column after the description, in the grid's order: the line's own (an outgoing invoice has no product ones). */
const lineCells = computed<LineGridColumn[]>(() =>
  activeLineColumns.value.filter((c: LineGridColumn) => c.key !== 'description' && !c.gr))

function unitText(unit: string | undefined): string {
  if (!unit) return ''
  const option = (uomOptions.value as Array<{ value: string; short?: string; title?: string }>).find((o) => o.value === unit)
  return option?.short || option?.title || unit
}

function warehouseName(id: unknown): string {
  if (!id) return ''
  return (warehouses.value as Array<{ _id: string; name?: string }>).find((w) => String(w._id) === String(id))?.name || ''
}

/** A cell as the editable grid shows its value: the same figures (`computeLine*`), the same formats. */
function cellText(line: any, key: string): string {
  if (isProductCodeKey(key)) return codeOf(line.productId, key) || ''
  switch (key) {
    case 'qty': return formatNumber(Number(line.quantity) || 0, { maxDecimals: QTY_DECIMALS })
    case 'unit': return unitText(line.unit)
    case 'unitPrice': return fmtPrice(Number(line.unitPrice) || 0)
    case 'discount': return Number(line.discount) ? `${formatNumber(Number(line.discount))}%` : ''
    case 'taxRate': return line.taxRate === undefined || line.taxRate === null ? '' : `${line.taxRate}%`
    case 'warehouse': return warehouseName(line.warehouseId)
    case 'lineSubtotal': return fmtAmount(computeLineSubtotal(line))
    case 'lineTotal': return fmtAmount(computeLineTotal(line))
    default: return ''
  }
}
</script>

<style scoped>
.line-table :deep(th),
.line-table :deep(td) {
  padding-left: 6px !important;
  padding-right: 6px !important;
}
.line-no {
  width: 36px;
  text-align: end;
  white-space: nowrap;
}
</style>
