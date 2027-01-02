<template>
  <div>
    <div class="d-flex align-center mt-4 mb-2">
      <h3 class="text-subtitle-2 font-weight-bold">{{ $t('invoicing.lineItems') }}</h3>
      <!-- On by default and remembered per user and org. Not on a bill made from goods receipts:
           that one updates no product (FR-22 D-2). -->
      <v-chip
        v-if="productUpdateOffered"
        class="ml-3"
        size="small"
        :color="withProductUpdate ? 'primary' : undefined"
        :variant="withProductUpdate ? 'flat' : 'outlined'"
        data-testid="bill-product-update"
      >
        <v-switch :model-value="withProductUpdate" density="compact" hide-details class="mr-2" color="white" style="width: 36px" @update:model-value="onWithProductUpdateChange" />
        {{ $t(withProductUpdate ? 'warehouse.withProductUpdate' : 'warehouse.withoutProductUpdate') }}
      </v-chip>
      <v-chip v-else-if="foreignBillCurrency" class="ml-3" size="small" variant="outlined" data-testid="bill-no-product-update">
        {{ $t('warehouse.foreignCurrencyNoUpdate', { currency: foreignBillCurrency }) }}
      </v-chip>
      <v-spacer />
      <v-btn color="primary" variant="outlined" size="small" prepend-icon="mdi-plus" @click="addLine">
        {{ $t('invoicing.addLine') }}
      </v-btn>
      <!-- The grid's one column dialog: the line's columns and, while the bill updates its products, the product ones. -->
      <v-btn class="ml-2" variant="outlined" size="small" icon="mdi-cog" :title="$t('invoicing.linePicker.title')" :aria-label="$t('invoicing.linePicker.title')" data-testid="line-columns-button" @click="columnPickerOpen = true" />
    </div>

    <!-- Doc-level single-value controls — tax rate / warehouse while the per-line column is hidden,
         and (outgoing documents) one price for every line. Changing a value applies it to every
         line; new lines seed from it. -->
    <div v-if="!isColActive('taxRate') || !isColActive('warehouse') || docPriceEnabled" class="d-flex align-center ga-4 mb-2 flex-wrap">
      <div v-if="!isColActive('taxRate')" style="width: 180px">
        <TaxRateCombobox
          :model-value="docTaxRate"
          :rates="vatRates"
          :default-rate="defaultVatRate"
          :org-url="appStore.orgUrl()"
          :label="$t('invoicing.taxRate')"
          @update:model-value="onDocTaxRateChange"
        />
      </div>
      <div v-if="!isColActive('warehouse')" class="d-flex align-center ga-1" style="width: 280px">
        <v-autocomplete
          :model-value="docWarehouseId"
          :items="warehouses"
          item-title="name"
          item-value="_id"
          :label="$t('warehouse.warehouse')"
          density="compact"
          hide-details
          variant="underlined"
          clearable
          @update:model-value="onDocWarehouseChange"
        />
        <v-btn
          :icon="isPinnedDefaultWarehouse ? 'mdi-pin' : 'mdi-pin-outline'"
          size="x-small"
          variant="text"
          tabindex="-1"
          :color="isPinnedDefaultWarehouse ? 'primary' : undefined"
          :title="$t('invoicing.saveDefaultWarehouse')"
          :aria-label="$t('invoicing.saveDefaultWarehouse')"
          @click="pinDefaultWarehouse"
        />
      </div>
      <!-- One named price (Цена 1…N, selling price, …) for the whole document: each line takes its
           own product's price of that name. The list is what the lines' price pickers offer. -->
      <div v-if="docPriceEnabled" style="width: 280px">
        <v-select
          :model-value="docPriceKey ?? ''"
          :items="docPriceItems"
          item-title="title"
          item-value="value"
          :label="$t('invoicing.docPrice.label')"
          :loading="docPriceLoading"
          :disabled="!hasPricedLines"
          :title="hasPricedLines ? undefined : $t('invoicing.docPrice.noProducts')"
          prepend-inner-icon="mdi-tag-multiple-outline"
          density="compact"
          hide-details
          variant="underlined"
          data-testid="doc-price-select"
          @update:menu="(open: boolean) => open && loadDocPriceChoices()"
          @update:model-value="(key: string) => applyDocPrice(key || null)"
        >
          <template #item="{ item, props: ip }">
            <v-list-item v-bind="ip" :subtitle="item.raw.subtitle" />
          </template>
        </v-select>
      </div>
      <!-- #145: each line at the price this customer was last charged for the product. -->
      <v-checkbox
        v-if="lastPriceEnabled"
        :model-value="useLastPrice"
        :label="$t('invoicing.lastPrice.label')"
        :title="form.contactId ? $t('invoicing.lastPrice.hint') : $t('invoicing.lastPrice.noContact')"
        :disabled="!form.contactId"
        :loading="lastPriceLoading"
        density="compact"
        hide-details
        color="primary"
        data-testid="last-price-checkbox"
        @update:model-value="onUseLastPriceChange"
      />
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

    <ScanMissed :missed="missed" :waiting="waiting" @clear="clearMissed" />
    <div ref="gridRef" style="overflow-x: auto;" @keydown.capture="onGridKeydown">
      <!-- The description takes whatever the fixed-width columns leave. It used to demand half the
           viewport (min-width: 50vw), which pushed Price and Total off-screen on a laptop with the
           side panel open — the row could not be read without scrolling sideways.
           `line-grid` (ui-shared/styles/line-grid.css): every field of a row is underlined on one line, with the
           linked article's chip hanging under it. -->
      <v-table density="compact" class="line-table line-grid" hover>
      <thead>
        <tr>
          <th class="line-no">{{ $t('invoicing.lineNoShort') }}</th>
          <th style="min-width:220px">{{ $t('common.description') }}</th>
          <!-- A product column (a bill updating its products) is headed as the article's field: a tier by its label.
               A figure's heading and its cells take their alignment from one function (`lineCellAlign`). -->
          <th
            v-for="col in lineCells"
            :key="col.key"
            :class="lineCellAlign(col)"
            :style="col.gr ? 'min-width: 110px' : col.width ? `width:${col.width};min-width:${col.width}` : ''"
          >{{ col.gr ? grColumnLabel(col.gr, $t, $i18n.locale) : $t(col.i18n || '') }}</th>
          <th style="width:32px"></th>
        </tr>
      </thead>
      <tbody @focusin="touched" @pointerdown="touched" @mouseup="released">
        <!-- #1833: past sixty lines a row out of view is its text (`rows-in-view.ts`); every line keeps its row. -->
        <tr v-for="(line, idx) in form.lines" :key="rowKey(line)" v-row-in-view="rowKey(line)" :class="{ 'line-refused': !!lineRefusalOf(line) }">
          <DocumentLineText
            v-if="!drawn(line)" :line="line" :no="idx + 1" :cells="lineCells" :text="cellText"
            :refusal="lineRefusalOf(line) || undefined" :note="receiptCostNote(line) || undefined"
          />
          <template v-else>
          <td class="line-no text-medium-emphasis">{{ idx + 1 }}</td>
          <td>
            <!-- From the top: the button stays beside the field, not beside the field and its chip. -->
            <div class="d-flex align-start ga-1">
              <ProductLineDescription
                :description="line.description"
                :product-id="line.productId"
                :known="line.knownProduct"
                :price-field="config.priceField"
                :allow-create="!!config.allowCreateProduct"
                :stock-warehouse-id="docWarehouseId"
                class="flex-grow-1"
                @update:description="line.description = $event"
                @update:product-id="line.productId = $event"
                @product-selected="onProductSelected(idx, $event)"
                @product-cleared="onProductCleared(idx)"
                @create-product="openQuickProduct(idx, $event)"
                @details="openProductPicker(idx, $event)"
              />
              <ProductDetailsButton @click="openProductPicker(idx)" />
              <!-- Owner, 2026-12-14: a new article from the line, in the Products page's form; what was typed is its name. -->
              <NewProductButton :org-url="orgUrl()" :name="line.productId ? '' : line.description" @created="onNewProduct(idx, $event)" />
            </div>
            <!-- FR-31.8: a refused issue says on the line what it is about (the stock it lacks), beside the alert at the top. -->
            <div v-if="lineRefusalOf(line)" class="text-caption text-error" role="alert" data-testid="line-refusal">
              <v-icon icon="mdi-alert-circle-outline" size="x-small" class="mr-1" />{{ lineRefusalOf(line) }}
            </div>
          </td>
          <!-- The cells in the order of their headings: the catalog's, or the one the person dragged them into in
               the column picker. They kept an order of their own (subtotal before tax rate and warehouse), so with
               one of those two switched on a heading stood over another column's cells. Each takes its heading's
               alignment (`lineCellAlign`): a figure's field shows its value at the end, under the heading
               (`ui-shared/styles/line-grid.css`, owner 2026-12-10). -->
          <template v-for="col in lineCells" :key="col.key">
          <!-- The article's codes while the bill updates its products: its own, to edit (LineCodeField). -->
          <td v-if="isProductCodeKey(col.key) && grColumnsVisible && line.productId" :class="lineCellAlign(col)">
            <LineCodeField
              :field="col.key"
              :model-value="line.productUpdate?.[col.key] ?? codeOf(line.productId, col.key)"
              @update:model-value="setGRField(line, col.key, $event)"
            />
          </td>
          <!-- The article's codes (2026-12-07): its current ones, read only; blank without an article or a code. A code
               is read whole, on one line (a 13-digit EAN fits the column); only one longer than the box is cut. -->
          <td v-else-if="isProductCodeKey(col.key)" :class="lineCellAlign(col)">
            <div class="text-truncate" style="max-width: 180px" :title="codeOf(line.productId, col.key) || undefined" :data-testid="`line-${col.key}`">{{ codeOf(line.productId, col.key) }}</div>
          </td>
          <td v-else-if="col.key === 'qty'" :class="lineCellAlign(col)">
            <!-- the column width (catalog) fits 5-digit quantities plus the number-input spinner -->
            <!-- FR-31.5: the price follows the quantity once the typing stops; leaving the field looks it up at once. -->
            <DecimalField v-model="line.quantity" :decimals="QTY_DECIMALS" :min-decimals="0" min="0" density="compact" hide-details variant="underlined" @blur="flushPriceLookups" />
          </td>
          <td v-else-if="col.key === 'unit'" :class="lineCellAlign(col)">
            <!-- Owner, 2026-11-12: on an outgoing document the unit is the article's once the line has one. -->
            <LineUnitSelect
              v-model="line.unit"
              :items="uomOptions"
              :readonly="unitLocked(line)"
              :title="unitLocked(line) ? $t('invoicing.unitFromProduct') : undefined"
              data-testid="line-unit"
            />
          </td>
          <td v-else-if="col.key === 'unitPrice'" :class="lineCellAlign(col)">
            <div class="d-flex align-center ga-1">
              <!-- Explicit price picker: selling + every named tier (Цена1..N). Sits to the
                   LEFT of the price editor, mirroring the explain-price icon on Total. -->
              <PriceSelectButton
                :product-id="line.productId"
                :contact-id="form.contactId"
                :quantity="line.quantity"
                :org-url="orgUrl()"
                :currency="form.currency"
                @select="onLinePriceSelected(idx, $event)"
              />
              <PriceCombobox
                v-if="config.priceEditor === 'combobox'"
                :model-value="line.unitPrice"
                :product-id="line.productId"
                :contact-id="form.contactId"
                :quantity="line.quantity"
                :org-url="orgUrl()"
                :currency="form.currency"
                :resolved-price="line.resolvedPrice"
                :price-explanation="line.priceExplanation"
                :auto-apply-resolved="!line.loaded && !line.pricePinned"
                :given="linePriceGivenTimes(line)"
                :came="linePriceCameTimes(line)"
                :typed="typesPrice"
                :answered="priceAnswered(line)"
                class="flex-grow-1"
                @update:model-value="onLinePriceChange(idx, $event)"
                @update:price-explanation="line.priceExplanation = $event"
                @resolved="onLinePriceCame(line)"
                @chosen="onLinePriceGiven(line)"
                @answered="answeredPrices.set(rowKey(line), $event)"
              />
              <!-- A credit note (outgoing) and the bills take a typed figure here; on a SALES document only a role
                   that may type a price does (FR-27 `sales-docs.manual-price`): the others pick with the icon. -->
              <DecimalField
                v-else
                v-model="line.unitPrice"
                :decimals="PRICE_DECIMALS"
                :min-decimals="PRICE_MIN_DECIMALS"
                density="compact"
                hide-details
                variant="underlined"
                class="flex-grow-1"
                :readonly="!typesPrice"
                :title="typesPrice ? undefined : $t('invoicing.pricePickOnly')"
                data-testid="price-plain"
                @update:model-value="onLinePriceGiven(line)"
                @unread="onLinePriceGiven(line)"
                @change="onLinePriceManualChange(idx)"
              />
            </div>
            <!-- FR-22 D-2: the bill keeps the supplier's price; the cost it was received at is shown. -->
            <div v-if="receiptCostOf && receiptCostOf(line)" class="text-caption text-warning text-no-wrap" data-testid="receipt-cost">
              {{ receiptCostNote(line) }}
            </div>
          </td>
          <td v-else-if="col.key === 'discount'" :class="lineCellAlign(col)">
            <DecimalField v-model="line.discount" :decimals="2" :min-decimals="0" min="0" max="100" suffix="%" density="compact" hide-details variant="underlined" />
          </td>
          <td v-else-if="col.key === 'lineSubtotal'" :class="lineCellAlign(col)" style="white-space: nowrap;">
            <PriceExplainButton v-if="!isColActive('lineTotal') && line.priceExplanation?.length" :steps="line.priceExplanation" :currency="form.currency" />
            <span>{{ fmtAmount(computeLineSubtotal(line)) }}</span>
          </td>
          <td v-else-if="col.key === 'taxRate'" :class="lineCellAlign(col)">
            <TaxRateCombobox v-model="line.taxRate" :rates="vatRates" :default-rate="defaultVatRate" :org-url="appStore.orgUrl()" />
          </td>
          <td v-else-if="col.key === 'warehouse'" :class="lineCellAlign(col)">
            <v-autocomplete v-model="line.warehouseId" :items="warehouses" item-title="name" item-value="_id" density="compact" hide-details variant="underlined" clearable />
          </td>
          <td v-else-if="col.key === 'lineTotal'" :class="lineCellAlign(col)" style="white-space: nowrap;">
            <PriceExplainButton v-if="line.priceExplanation?.length" :steps="line.priceExplanation" :currency="form.currency" />
            <span>{{ fmtAmount(computeLineTotal(line)) }}</span>
          </td>
          <!-- A product column (a bill with „With product update" on): what the line writes to its article. -->
          <td v-else-if="col.gr" :class="lineCellAlign(col)">
            <GRProductUpdateCell
              :col="col.gr"
              :product-update="line.productUpdate || {}"
              :price-tiers="line.priceTiers || []"
              :categories="grCategories"
              :uom-options="uomOptions"
              @set-field="(f, v) => setGRField(line, f, v)"
              @set-tier="(name, v) => setGRTierPrice(line, name, v)"
            />
          </td>
          </template>
          <td>
            <v-btn icon="mdi-close" size="x-small" variant="text" tabindex="-1" :title="$t('common.remove')" :aria-label="$t('common.remove')" @click="removeLine(idx)" />
          </td>
          </template>
        </tr>
      </tbody>
      </v-table>
    </div>

    <!-- FR-22.30: the article the line's search did not find, created without leaving the document. -->
    <NewProductDialog
      v-if="quickOpen"
      v-model="quickOpen"
      :org-url="orgUrl()"
      :initial-name="quickName"
      @created="onNewProduct(quickLine, $event)"
    />
  </div>
</template>

<script setup lang="ts">
import { rowKey } from 'ui-shared/composables/row-key'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import { PRICE_DECIMALS, PRICE_MIN_DECIMALS, QTY_DECIMALS } from 'ui-shared/composables/price-precision'
import DocumentLineText from './DocumentLineText.vue'
import { lineText, type LineTextContext } from './line-text'
import ProductLineDescription from '../ProductLineDescription.vue'
import ProductDetailsButton from 'ui-shared/components/ProductDetailsButton.vue'
import PriceCombobox from 'ui-shared/components/PriceCombobox.vue'
import PriceSelectButton from 'ui-shared/components/PriceSelectButton'
import { grColumnLabel } from 'ui-shared/composables/useGRColumns'
import PriceExplainButton from 'ui-shared/components/PriceExplainButton.vue'
import TaxRateCombobox from 'ui-shared/components/TaxRateCombobox'
import LineUnitSelect from 'ui-shared/components/LineUnitSelect.vue'
// FR-30.23: the drag library comes with the picker, when it opens, and not with the screen.
const LineColumnPickerDialog = defineAsyncComponent(() => import('ui-shared/components/LineColumnPickerDialog.vue'))
import GRProductUpdateCell from 'ui-shared/components/GRProductUpdateCell.vue'
import LineCodeField from 'ui-shared/components/LineCodeField.vue'
import { lineCellAlign, type LineGridColumn } from 'ui-shared/composables/useInvoiceLineColumns'
import { isProductCodeKey } from 'ui-shared/composables/line-product-codes'
import NewProductButton from 'ui-shared/components/product-form/NewProductButton.vue'
// The product form comes with its dialog, when it opens (as the column picker above).
const NewProductDialog = defineAsyncComponent(() => import('ui-shared/components/product-form/NewProductDialog.vue'))
import { computed, onBeforeUnmount, ref, shallowReactive, watch, defineAsyncComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import type { DocumentFormApi } from '../../composables/document-form/useDocumentForm'
import { useGridNavigation } from 'ui-shared/composables/useGridNavigation'
import { flushPriceLookups, priceQuestion } from 'ui-shared/composables/price-lookups'
import { useRowsInView } from 'ui-shared/composables/rows-in-view'
import { textStandsIn } from 'ui-shared/composables/typed-figures'
import { useProductTypes } from 'ui-shared/composables/useProductTypes'
import ScanMissed from 'ui-shared/components/ScanMissed.vue'
import { useLineScan } from 'ui-shared/composables/line-scan'
import { useAccess } from 'ui-shared/access/useAccess'

const props = defineProps<{
  doc: DocumentFormApi
  /** A bill made from goods receipts: the cost a line's article was received at, when it differs. */
  receiptCostOf?: (line: any) => { cost: number; diff: number } | null
}>()

const {
  config,
  form,
  warehouses,
  uomOptions,
  vatRates,
  defaultVatRate,
  appStore,
  orgUrl,
  // A line's amounts as the document shows them: a credit note's with a minus (#1340).
  fmtAmount,
  fmtPrice,
  computeLineTotal,
  computeLineSubtotal,
  docTaxRate,
  docWarehouseId,
  onDocTaxRateChange,
  onDocWarehouseChange,
  pinDefaultWarehouse,
  isPinnedDefaultWarehouse,
  addLine,
  removeLine,
  onProductSelected,
  onProductCleared,
  onProductScanned,
  openProductPicker,
  onLinePriceChange,
  onLinePriceGiven, linePriceGivenTimes, onLinePriceCame, linePriceCameTimes,
  onLinePriceManualChange,
  onLinePriceSelected,
  docPriceEnabled,
  docPriceKey,
  docPriceItems,
  docPriceLoading,
  hasPricedLines,
  loadDocPriceChoices,
  applyDocPrice,
  lastPriceEnabled,
  useLastPrice,
  lastPriceLoading,
  onUseLastPriceChange,
  isColActive,
  codeOf,
  columnPickerOpen,
  activeLineColumns,
  lineColumnEntries,
  toggleCol,
  moveCol,
  reorderCol,
  selectAllCols,
  selectNoCols,
  resetColDefaults,
  withProductUpdate,
  onWithProductUpdateChange,
  productUpdateOffered,
  foreignBillCurrency,
  grCategories,
  grColumnsVisible,
  setGRField,
  setGRTierPrice,
  lineRefusalOf,
} = props.doc

/**
 * FR-27 `sales-docs.manual-price` (owner, 2026-11-12): on a SALES document a price the person TYPES is their role's to
 * give (the Seller picks, the Sales Consultant may type). The bills are not sales documents: their price is the
 * supplier's, typed as ever.
 */
const typesPrice = computed(() => config.direction !== 'outgoing' || useAccess().can('sales-docs.manual-price'))

/**
 * The columns after the description, in the order the headings and each line's cells share: the line's own and, on a
 * bill updating its products, the product columns, wherever the person put them in the column dialog.
 */
const lineCells = computed<LineGridColumn[]>(() =>
  activeLineColumns.value.filter((c: LineGridColumn) => c.key !== 'description'))

// Spreadsheet-like Tab/Enter navigation across the line-item cells.
const { onGridKeydown } = useGridNavigation({ addLine, getLines: () => form.lines, drawRow: (row) => drawRow(row) })

// ── #1833: past sixty lines only the rows in view have their fields ──
/** What each line's price field was last answered for: a row leaves its fields only with its price on it. */
const answeredPrices = shallowReactive(new Map<number, string>())
const priceAnswered = (line: any) =>
  answeredPrices.get(rowKey(line)) === priceQuestion(line.productId, form.contactId, line.quantity)
// ⚠ Another question, and the answer is forgotten: asked again (customer A, B, then A), the line may have B's price by then.
watch(() => form.lines.filter((line: any) => answeredPrices.has(rowKey(line)) && !priceAnswered(line)),
  (changed: any[]) => { for (const line of changed) answeredPrices.delete(rowKey(line)) })
const { drawn, touched, released, drawRow, vRowInView, stop } = useRowsInView<any>({
  lines: () => form.lines,
  unfinished: (line, row) =>
    textStandsIn(row) ||
    config.priceEditor === 'combobox' && !!line.productId && !line.loaded && !line.pricePinned && !priceAnswered(line),
})
onBeforeUnmount(stop)

const { t } = useI18n()
const { productTypeItems } = useProductTypes()
const textContext = computed<LineTextContext>(() => ({
  codeOf,
  fmtAmount,
  subtotalOf: computeLineSubtotal,
  totalOf: computeLineTotal,
  units: uomOptions.value,
  warehouses: warehouses.value,
  categories: grCategories.value,
  productTypes: productTypeItems(),
  editsCodes: grColumnsVisible.value,
}))
const cellText = (line: any, col: LineGridColumn) => lineText(line, col, textContext.value)

/** What the article was received at, under a bill's price when it differs (FR-22 D-2). */
function receiptCostNote(line: any): string {
  const cost = props.receiptCostOf?.(line)
  if (!cost) return ''
  return `${t('invoicing.linkDelivery.receiptCost', { price: fmtPrice(cost.cost) })} (${cost.diff > 0 ? '+' : ''}${fmtPrice(cost.diff)})`
}

// FR-33.21: a code scanned on the lines, wherever the cursor stands, gives its line.
const gridRef = ref<HTMLElement>()
const gridRows = () => [...(gridRef.value?.querySelectorAll(':scope .line-table tbody > tr') ?? [])]
const { missed, waiting, clearMissed } = useLineScan({
  orgUrl,
  enabled: () => true,
  lineOf: (el) => form.lines[gridRows().indexOf(el.closest('tr')!)] ?? null,
  place: onProductScanned,
  focusQuantity: async (line) => {
    const row = () => gridRows()[form.lines.indexOf(line)]
    // #1833: the line may be out of view, and its row a text.
    if (row()) await drawRow(row())
    const input = row()?.querySelector<HTMLInputElement>('.decimal-field input')
    if (!input || input.disabled || input.readOnly) return
    input.focus()
    input.select()
  },
})

/**
 * Owner, 2026-11-12: an outgoing document (invoice, credit and debit note, proforma) sells the article in ITS unit, so
 * once a line has a product the unit is read-only (the product's, set by `onProductSelected`). A line without one (a
 * typed service) keeps its unit editable, and an incoming bill keeps the supplier's.
 */
function unitLocked(line: any): boolean {
  return config.direction === 'outgoing' && !!line?.productId
}

// ── FR-22.30: „+ Нов продукт „…"" on a line, and the New Product button beside its search ──
const quickOpen = ref(false)
const quickName = ref('')
const quickLine = ref(-1)

function openQuickProduct(idx: number, name: string) {
  quickLine.value = idx
  quickName.value = name
  quickOpen.value = true
}

/** The new article (or the catalog's own, when it had it) goes on the line it was asked from: the route's answer. */
async function onNewProduct(idx: number, product: any) {
  const line = form.lines[idx]
  if (!line || !product) return
  line.productId = product._id
  line.description = product.name
  await onProductSelected(idx, product)
}
</script>

<style scoped>
/* v-table's 16px cell gutters cost 32px per column — on a grid of up to ten columns that is a
   whole column's worth of width. */
.line-table :deep(th),
.line-table :deep(td) {
  padding-left: 6px !important;
  padding-right: 6px !important;
}
/* FR-31.8: the line a refusal is about. */
.line-refused > td:first-child {
  box-shadow: inset 3px 0 0 rgb(var(--v-theme-error));
}
.line-no {
  width: 36px;
  text-align: end;
  white-space: nowrap;
}
</style>
