<template>
  <!-- Owner, 2026-12-10: ONE „Print Stock Movement", on a movement (its row in the list, its page) and on the bill that
       booked it (its row, its page). It asks which prices the sheet shows: none, one, or several, a row each, added
       with „+ Add a price", sorted with the arrows and removed with the cross, the last one too. With no row the sheet
       is the movement document without prices. Nothing prints before „Печат"; Cancel and Esc leave everything as it
       was. Since 2026-11-15 this was a bill's „Складова разписка" dialog, which always printed one price at least. -->
  <v-dialog v-model="open" max-width="480" @after-enter="focusPrint">
    <v-card data-testid="stock-receipt-dialog">
      <v-card-title class="d-flex align-center ga-2 text-wrap">
        <v-icon>mdi-printer</v-icon>
        {{ $t('warehouse.printMovement') }}
      </v-card-title>
      <v-card-text>
        <p v-if="!rows.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="stock-receipt-no-prices">
          {{ $t('invoicing.stockReceipt.noPrices') }}
        </p>
        <div
          v-for="(row, index) in rows"
          :key="row.id"
          class="d-flex align-center ga-1"
          :class="{ 'mt-3': index > 0 }"
          data-testid="stock-receipt-price-row"
        >
          <v-select
            :ref="selectRef(row.id)"
            :model-value="row.key || null"
            :items="priceRowChoices(items, keys, index)"
            :label="rowLabel(index)"
            density="compact"
            variant="outlined"
            hide-details
            class="flex-grow-1"
            :data-testid="index === 0 ? 'stock-receipt-price' : `stock-receipt-price-${index + 1}`"
            @update:model-value="setRow(index, $event)"
          />
          <template v-if="rows.length > 1">
            <v-btn
              icon="mdi-chevron-up"
              size="small"
              variant="text"
              density="comfortable"
              :disabled="index === 0"
              :title="`${$t('grid.moveUp')}: ${rowLabel(index)}`"
              :aria-label="`${$t('grid.moveUp')}: ${rowLabel(index)}`"
              :data-testid="`stock-receipt-price-up-${index + 1}`"
              @click="move(index, -1)"
            />
            <v-btn
              icon="mdi-chevron-down"
              size="small"
              variant="text"
              density="comfortable"
              :disabled="index === rows.length - 1"
              :title="`${$t('grid.moveDown')}: ${rowLabel(index)}`"
              :aria-label="`${$t('grid.moveDown')}: ${rowLabel(index)}`"
              :data-testid="`stock-receipt-price-down-${index + 1}`"
              @click="move(index, 1)"
            />
          </template>
          <v-btn
            icon="mdi-close"
            size="small"
            variant="text"
            density="comfortable"
            :title="`${$t('common.remove')}: ${rowLabel(index)}`"
            :aria-label="`${$t('common.remove')}: ${rowLabel(index)}`"
            :data-testid="`stock-receipt-price-remove-${index + 1}`"
            @click="remove(index)"
          />
        </div>
        <v-btn
          v-if="canAddPriceRow(items, rows)"
          class="mt-2"
          size="small"
          variant="text"
          prepend-icon="mdi-plus"
          data-testid="stock-receipt-add-price"
          @click="addRow"
        >
          {{ $t('invoicing.stockReceipt.addPrice') }}
        </v-btn>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" data-testid="stock-receipt-cancel" @click="open = false">{{ $t('common.cancel') }}</v-btn>
        <v-btn
          ref="printButton"
          color="primary"
          variant="flat"
          prepend-icon="mdi-printer"
          :loading="loading"
          :disabled="!chosen"
          data-testid="stock-receipt-confirm"
          @click="confirm"
        >
          {{ $t('common.print') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { accessGrant } from '../access/useAccess'
import { bookedPriceWord, type StockReceiptSource } from 'config/stock-receipt-price'
import {
  canAddPriceRow, chosenPriceLevels, movePriceRow, priceLevelItems, priceRowChoices, rememberPriceLevels, removePriceRow,
  startingPriceLevels, type PriceLevelItem,
} from '../composables/movement-print-prices'

const props = defineProps<{
  modelValue: boolean
  /** The print is being rendered: the button spins, and a second press does nothing. */
  loading?: boolean
  /**
   * What prints: a bill's movements (the default), or one movement, whose booked cost is offered only to a role that
   * sees costs (`config/stock-receipt-price`, S-39).
   */
  source?: StockReceiptSource
  /**
   * The movement printed (`source: 'movement'`): its type and From side say which word its own price takes, as the
   * sheet prints it (`bookedPriceWord`). A bill's movements brought goods in.
   */
  movement?: { type?: unknown; fromWarehouseId?: unknown; externalFromWarehouseId?: unknown } | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  /**
   * „Печат" was pressed: print at these levels, in this order, none for the sheet without prices
   * (`config/stock-receipt-price#stockReceiptLevelsQuery` makes the request's part).
   */
  confirm: [priceLevels: string[]]
}>()

const { t, locale } = useI18n()

const open = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

/** A row: the level chosen in it ('' until one is), under an id that follows the row when it moves. */
interface PriceRow { id: number; key: string }

const items = ref<PriceLevelItem[]>([])
const rows = ref<PriceRow[]>([])
const keys = computed(() => rows.value.map((row) => row.key))
/** What „Печат" prints; null while a row has no level, and the button is disabled. No row: no price. */
const chosen = computed(() => chosenPriceLevels(keys.value))
const printButton = ref<{ $el?: HTMLElement } | null>(null)
const selects = new Map<number, { focus?: () => void }>()
let nextRowId = 0
const toRows = (levelKeys: string[]): PriceRow[] => levelKeys.map((key) => ({ id: nextRowId++, key }))

// Read again on every open: the last print may have been of another movement or bill, and the role may have changed
// since (FR-27.5). Only the levels the role sees are offered; the routes refuse the others whatever is sent. A role that
// sees no level of this print opens on no row and nothing to add: it prints without prices.
watch(open, (isOpen) => {
  if (!isOpen) return
  const grant = accessGrant()
  const source = props.source ?? 'bill'
  items.value = priceLevelItems(grant, (key) => t(key), locale.value, source, bookedPriceWord(props.movement, source))
  rows.value = toRows(startingPriceLevels(grant, props.source))
}, { immediate: true })

/** One row is what it always was; of several, each is the column it prints as, left to right. */
function rowLabel(index: number): string {
  return rows.value.length === 1 ? t('invoicing.stockReceipt.price') : t('invoicing.stockReceipt.column', { n: index + 1 })
}

function selectRef(id: number) {
  return (el: unknown) => {
    if (el) selects.set(id, el as { focus?: () => void })
    else selects.delete(id)
  }
}

function setRow(index: number, key: unknown) {
  const row = rows.value[index]
  if (row) row.key = typeof key === 'string' ? key : ''
}

/** A row with no level yet, at the end; the caret goes to it, where the next choice is made. */
async function addRow() {
  if (!canAddPriceRow(items.value, rows.value)) return
  const [row] = toRows([''])
  rows.value = [...rows.value, row]
  await nextTick()
  selects.get(row.id)?.focus?.()
}

function move(index: number, by: -1 | 1) {
  rows.value = movePriceRow(rows.value, index, by)
}

function remove(index: number) {
  rows.value = removePriceRow(rows.value, index)
}

/** The levels it opens on are the ones most often wanted (none included): Enter prints them. */
function focusPrint() {
  printButton.value?.$el?.focus?.()
}

function confirm() {
  const levels = chosen.value
  if (!levels) return
  rememberPriceLevels(levels)
  emit('confirm', levels)
}
</script>
