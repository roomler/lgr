<template>
  <v-select
    v-if="col.key === 'type'"
    :model-value="productUpdate.type"
    :items="productTypeItems()"
    density="compact"
    hide-details
    variant="underlined"
    @update:model-value="emit('set-field', 'type', $event)"
  />
  <v-autocomplete
    v-else-if="col.key === 'categoryId'"
    :model-value="productUpdate.categoryId"
    :items="categories"
    item-title="name"
    item-value="_id"
    density="compact"
    hide-details
    variant="underlined"
    clearable
    @update:model-value="emit('set-field', 'categoryId', $event)"
  />
  <v-autocomplete
    v-else-if="col.key === 'unit'"
    :model-value="productUpdate.unit"
    :items="uomOptions"
    item-title="title"
    item-value="value"
    density="compact"
    hide-details
    variant="underlined"
    @update:model-value="emit('set-field', 'unit', $event)"
  />
  <!-- A tier by its NAME: blank when the article holds no tier of that name; a price typed there
       adds it under that name (`gr-product-update.ts#setTierPrice`). A price shows four decimals, like every price. -->
  <DecimalField
    v-else-if="col.tierName"
    :model-value="tierPriceOf(priceTiers, col.tierName)"
    :decimals="PRICE_DECIMALS"
    :min-decimals="PRICE_MIN_DECIMALS"
    density="compact"
    hide-details
    variant="underlined"
    @update:model-value="emit('set-tier', col.tierName!, $event)"
  />
  <!-- The buying and the selling price: four decimals. An emptied one stages nothing (the article keeps its price),
       as the number field before it did (`gr-product-update.ts#setProductField`). -->
  <DecimalField
    v-else-if="PRICE_FIELDS.has(col.productField || '')"
    :model-value="productUpdate[col.productField!]"
    :decimals="PRICE_DECIMALS"
    :min-decimals="PRICE_MIN_DECIMALS"
    density="compact"
    hide-details
    variant="underlined"
    @update:model-value="emit('set-field', col.productField!, $event)"
    @cleared="emit('set-field', col.productField!, '')"
  />
  <DecimalField
    v-else-if="col.inputType === 'number'"
    :model-value="productUpdate[col.productField!]"
    density="compact"
    hide-details
    variant="underlined"
    @update:model-value="emit('set-field', col.productField!, $event)"
    @cleared="emit('set-field', col.productField!, '')"
  />
  <v-text-field
    v-else
    :model-value="productUpdate[col.productField!]"
    density="compact"
    hide-details
    variant="underlined"
    @update:model-value="emit('set-field', col.productField!, $event)"
  />
</template>

<script setup lang="ts">
import type { GRColumn } from '../composables/useGRColumns'
import { tierPriceOf, type GRTier } from '../composables/gr-product-update'
import { useProductTypes } from '../composables/useProductTypes'
import { PRICE_DECIMALS, PRICE_MIN_DECIMALS } from '../composables/price-precision'
import DecimalField from './DecimalField.vue'

// Presentational cell for one goods-receipt product-update column: a supplier bill's product columns and a goods
// receipt's (the inventory module's MovementFormView) both draw it, so the two show and stage a price alike.

const { productTypeItems } = useProductTypes()

/** The article's fields that are a unit price. */
const PRICE_FIELDS = new Set(['purchasePrice', 'sellingPrice'])

defineProps<{
  col: GRColumn
  productUpdate: Record<string, any>
  priceTiers: GRTier[]
  categories: Array<{ _id: string; name: string }>
  uomOptions: Array<{ title: string; value: string }>
}>()

const emit = defineEmits<{
  'set-field': [field: string, value: any]
  'set-tier': [tierName: string, value: any]
}>()
</script>
