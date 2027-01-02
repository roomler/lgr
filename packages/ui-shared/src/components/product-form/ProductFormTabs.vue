<template>
  <!-- The product form's three tabs (owner, 2026-12-14: one form for the Products page and the New Product dialog of a
       document line). The host draws the tab bar and the frame, holds the `v-form` around this, and saves. -->
  <v-tabs-window :model-value="tab" class="pt-2" @update:model-value="emit('update:tab', $event as ProductFormTab)">
    <!-- Basic Info: SKU, Name, Description / Type, Category, Unit / Tariff code, Code, Barcode / Tags / Active -->
    <v-tabs-window-item value="edit">
      <v-row data-testid="product-basic-line-1">
        <v-col cols="12" md="4">
          <v-text-field v-model="form.sku" :label="$t('warehouse.sku')" :rules="isEdit() ? [rules.required] : []" v-bind="skuField" data-testid="product-sku" />
        </v-col>
        <v-col cols="12" md="4">
          <v-text-field ref="nameRef" v-model="form.name" :label="$t('common.name')" :rules="[rules.required]" data-testid="product-name" />
        </v-col>
        <v-col cols="12" md="4">
          <!-- One line while it is short, as its neighbours are; it grows with what is written. -->
          <v-textarea v-model="form.description" :label="$t('common.description')" rows="1" max-rows="8" auto-grow />
        </v-col>
      </v-row>
      <v-row data-testid="product-basic-line-2">
        <v-col cols="12" md="4">
          <v-select v-model="form.type" :label="$t('common.type')" :items="productTypeItems()" :rules="[rules.required]" />
        </v-col>
        <v-col cols="12" md="4">
          <!-- A category name no category carries is shown as the placeholder, and kept. -->
          <v-autocomplete
            v-model="form.categoryId"
            :label="$t('warehouse.category')"
            :items="categories"
            item-title="name"
            item-value="_id"
            :loading="loadingCategories"
            :placeholder="unlinkedCategory || undefined"
            :persistent-placeholder="!!unlinkedCategory"
            :hint="categoryHint"
            :persistent-hint="!!categoryHint"
            :rules="[categoryGiven]"
            data-testid="product-category"
            clearable
          />
        </v-col>
        <v-col cols="12" md="4">
          <v-autocomplete v-model="form.unit" :label="$t('warehouse.unit')" :items="uomOptions" item-title="title" item-value="value" data-testid="product-unit" />
        </v-col>
      </v-row>
      <!-- The code is the previous system's article code: text, so its leading zeros stay. -->
      <v-row data-testid="product-basic-line-3">
        <v-col cols="12" md="4">
          <v-text-field v-model="form.tariffCode" :label="$t('warehouse.tariffCode')" :maxlength="PRODUCT_TARIFF_CODE_MAX" data-testid="product-tariff-code" />
        </v-col>
        <v-col cols="12" md="4">
          <v-text-field v-model="form.code" :label="$t('warehouse.code')" :maxlength="PRODUCT_CODE_MAX" data-testid="product-code" />
        </v-col>
        <v-col cols="12" md="4">
          <v-text-field v-model="form.barcode" :label="$t('warehouse.barcode')" />
        </v-col>
      </v-row>
      <!-- The tags as tall as the fields above them (the tier rows keep the compact one). -->
      <v-row data-testid="product-basic-line-4">
        <v-col cols="12"><TagInput v-model="form.tags" type="product" :org-url="orgUrl()" density="default" /></v-col>
      </v-row>
      <v-row data-testid="product-basic-line-5">
        <v-col cols="12">
          <v-switch v-model="form.isActive" :label="$t('common.active')" color="primary" hide-details />
        </v-col>
      </v-row>
    </v-tabs-window-item>

    <!-- Pricing (base prices + custom prices merged) -->
    <v-tabs-window-item value="pricing">
      <!-- Base prices: 4 fields in one row. A price keeps four decimals and a margin three
           (`price-precision.ts`); the selling price's column is the wide one, for its margin beside it. -->
      <p class="text-subtitle-1 font-weight-bold mb-3">{{ $t('warehouse.basePrices') }}</p>
      <v-row>
        <v-col v-if="seesCosts" cols="12" sm="6" md="3">
          <DecimalField
            ref="purchaseRef"
            v-model="form.purchasePrice"
            :decimals="PRICE_DECIMALS"
            :min-decimals="PRICE_MIN_DECIMALS"
            :label="$t('warehouse.purchasePrice')"
            data-testid="base-purchase-price"
            @update:model-value="onPurchasePriceChange"
          />
        </v-col>
        <!-- FR-27.11.D: the selling price is a level of its own. -->
        <v-col v-if="seesSelling" cols="12" sm="6" :md="seesCosts ? 4 : 3">
          <!-- Side by side while both fit; in a narrow column the margin goes under the price. -->
          <div class="d-flex flex-wrap ga-2 align-start">
            <DecimalField
              ref="sellingRef"
              v-model="form.sellingPrice"
              :decimals="PRICE_DECIMALS"
              :min-decimals="PRICE_MIN_DECIMALS"
              :label="$t('warehouse.sellingPrice')"
              class="flex-grow-1 base-price"
              data-testid="base-selling-price"
              @update:model-value="onSellingPriceChange"
            />
            <DecimalField
              v-if="seesCosts"
              v-model="sellingPricePercent"
              :decimals="PERCENT_DECIMALS"
              :label="$t('warehouse.margin')"
              suffix="%"
              class="base-margin"
              :disabled="!form.purchasePrice"
              data-testid="base-selling-margin"
              @update:model-value="onSellingPercentChange"
            />
          </div>
        </v-col>
        <v-col cols="12" sm="6" :md="seesCosts ? 2 : 3">
          <DecimalField v-model="form.taxRate" :label="$t('warehouse.taxRate')" blank suffix="%" data-testid="product-tax-rate" />
        </v-col>
        <v-col v-if="seesCosts" cols="12" sm="6" md="3">
          <DecimalField
            :model-value="margin"
            :decimals="PERCENT_DECIMALS"
            :label="$t('warehouse.margin')"
            suffix="%"
            readonly
            data-testid="base-margin"
          />
        </v-col>
      </v-row>

      <v-divider class="my-4" />

      <!-- Price Tiers (13 slots: Доставна, Цена на едро, Цена 0..Цена 10) -->
      <div class="d-flex align-center mb-2">
        <!-- The slots the table shows below: 13 since 2026-08-06, fewer for a role that sees fewer levels. -->
        <p class="text-subtitle-1 font-weight-bold" data-testid="tier-title">{{ $t('warehouse.priceTiers', { count: priceTiers.length }) }}</p>
        <v-spacer />
        <div class="d-flex ga-1">
          <v-chip
            v-for="f in FILTER_KEYS" :key="f"
            :color="visibleFilters[f] ? 'primary' : undefined"
            :variant="visibleFilters[f] ? 'flat' : 'outlined'"
            size="x-small"
            @click="toggleColumn(f)"
          >
            {{ $t('warehouse.filter.' + f) }}
          </v-chip>
        </div>
      </div>
      <p class="text-body-2 text-medium-emphasis mb-3">{{ $t('warehouse.priceTiersHelp') }}</p>

      <v-table density="compact" class="mb-4" data-testid="tier-table">
        <thead>
          <tr>
            <th style="width: 40px">#</th>
            <th style="width: 220px">{{ $t('common.name') }}</th>
            <th v-if="seesCosts" style="width: 130px">%</th>
            <th style="width: 190px">{{ $t('warehouse.finalPrice') }}</th>
            <th v-if="visibleFilters.contact">{{ $t('invoicing.contact') }}</th>
            <th v-if="visibleFilters.tags">{{ $t('warehouse.contactTags') }}</th>
            <th v-if="visibleFilters.minQty" style="width: 110px">{{ $t('warehouse.minQuantity') }}</th>
            <th v-if="visibleFilters.validity" style="width: 160px">{{ $t('warehouse.validFrom') }}</th>
            <th v-if="visibleFilters.validity" style="width: 160px">{{ $t('warehouse.validTo') }}</th>
            <!-- Takes the width nothing else wants, so the figures keep their own and stay beside the names. -->
            <th v-if="spareColumn" aria-hidden="true" />
          </tr>
        </thead>
        <tbody>
          <!-- The article's two base prices again, where the tiers begin: the SAME figures as the fields above
               (one model each), so every price of the article reads down one column. Shown to whoever sees
               the field above, and no slot of the article: they are not numbered and never sent as tiers. -->
          <tr v-if="seesCosts" class="tier-base-row" data-testid="tier-base-purchase">
            <td />
            <td><span class="tier-base-name">{{ $t('warehouse.purchasePrice') }}</span></td>
            <td />
            <td>
              <DecimalField
                v-model="form.purchasePrice"
                :decimals="PRICE_DECIMALS"
                :min-decimals="PRICE_MIN_DECIMALS"
                density="compact"
                hide-details
                variant="plain"
                class="tier-price"
                :aria-label="$t('warehouse.purchasePrice')"
                @update:model-value="onPurchasePriceChange"
              />
            </td>
            <td v-if="trailingColumns" :colspan="trailingColumns" />
          </tr>
          <tr v-if="seesSelling" class="tier-base-row" data-testid="tier-base-selling">
            <td />
            <td><span class="tier-base-name">{{ $t('warehouse.sellingPrice') }}</span></td>
            <td v-if="seesCosts">
              <DecimalField
                v-model="sellingPricePercent"
                :decimals="PERCENT_DECIMALS"
                density="compact"
                hide-details
                variant="plain"
                class="tier-percent"
                :disabled="!form.purchasePrice"
                :aria-label="$t('warehouse.margin')"
                @update:model-value="onSellingPercentChange"
              />
            </td>
            <td>
              <DecimalField
                v-model="form.sellingPrice"
                :decimals="PRICE_DECIMALS"
                :min-decimals="PRICE_MIN_DECIMALS"
                density="compact"
                hide-details
                variant="plain"
                class="tier-price"
                :aria-label="$t('warehouse.sellingPrice')"
                @update:model-value="onSellingPriceChange"
              />
            </td>
            <td v-if="trailingColumns" :colspan="trailingColumns" />
          </tr>
          <tr v-for="(tier, i) in priceTiers" :key="rowKey(tier)" data-testid="tier-row" :data-tier="tier.name">
            <td class="text-medium-emphasis">{{ i + 1 }}</td>
            <td>
              <!-- A slot that reads differently from how it is stored („Доставна цена", the slot PlusMinus's
                   column of that name feeds, reads „Цена с ТО"; the hint spells the term out) shows its LABEL
                   and is not renamed here: the stored name is what the imports, the list's column and the
                   access rules find it by (`config/price-tiers`). -->
              <span
                v-if="hasTierLabel(tier.name)"
                class="tier-base-name tier-label-name"
                :title="$t('warehouse.deliveryTierHint')"
                data-testid="tier-label"
              >{{ tierLabel(tier.name, $i18n.locale, 'long') }}</span>
              <!-- A label typed as a name goes back to the slot it stands for: a label is never stored. -->
              <v-text-field
                v-else
                :model-value="tier.name"
                density="compact"
                hide-details
                variant="plain"
                class="tier-name"
                :rules="[rules.required]"
                @update:model-value="tier.name = tierNameOfLabel($event) ?? $event"
              />
            </td>
            <td v-if="seesCosts">
              <DecimalField
                v-model="tier.percent"
                :decimals="PERCENT_DECIMALS"
                density="compact"
                hide-details
                variant="plain"
                class="tier-percent"
                :disabled="!form.purchasePrice"
                @update:model-value="onTierPercentChange(i)"
              />
            </td>
            <td>
              <DecimalField
                v-model="tier.finalPrice"
                :decimals="PRICE_DECIMALS"
                :min-decimals="PRICE_MIN_DECIMALS"
                density="compact"
                hide-details
                variant="plain"
                class="tier-price"
                :append-inner-icon="tier.manualOverride ? 'mdi-pencil-lock' : undefined"
                @update:model-value="onTierFinalPriceChange(i)"
              />
            </td>
            <td v-if="visibleFilters.contact">
              <!-- Searched on the server (FR-22.6): every contact can be reached, and the
                   ones a tier already names are fetched so their chips show names. -->
              <v-autocomplete
                v-model="tier.contactIds"
                :items="tierContacts.contacts.value"
                :item-title="contactTitle"
                item-value="_id"
                :item-props="tierContactItemProps(tier)"
                :loading="tierContacts.loading.value"
                density="compact"
                hide-details
                variant="plain"
                multiple
                chips
                closable-chips
                @update:search="tierContacts.onSearch"
              />
            </td>
            <td v-if="visibleFilters.tags">
              <TagInput v-model="tier.tags" type="contact" :org-url="orgUrl()" />
            </td>
            <td v-if="visibleFilters.minQty" data-under="minQty">
              <DecimalField v-model="tier.minQuantity" blank density="compact" hide-details variant="plain" class="tier-min-qty" />
            </td>
            <td v-if="visibleFilters.validity">
              <v-text-field v-model="tier.validFrom" type="date" density="compact" hide-details variant="plain" class="tier-date" />
            </td>
            <td v-if="visibleFilters.validity">
              <v-text-field v-model="tier.validTo" type="date" density="compact" hide-details variant="plain" class="tier-date" />
            </td>
            <td v-if="spareColumn" />
          </tr>
        </tbody>
      </v-table>
    </v-tabs-window-item>

    <!-- Inventory Settings -->
    <v-tabs-window-item value="settings">
      <div @click.capture="staysOver($event, '[data-under=tracked]')">
        <v-switch v-model="form.trackInventory" :label="$t('warehouse.trackInventory')" color="primary" />
      </div>
      <v-row v-if="form.trackInventory" data-under="tracked">
        <v-col cols="12" md="4">
          <DecimalField v-model="form.minStockLevel" :label="$t('warehouse.minStockLevel')" blank min="0" />
        </v-col>
        <v-col cols="12" md="4">
          <DecimalField v-model="form.maxStockLevel" :label="$t('warehouse.maxStockLevel')" blank min="0" />
        </v-col>
        <v-col cols="12" md="4">
          <v-select
            :model-value="form.costingMethod"
            :label="$t('warehouse.costingMethod')"
            :items="costingMethodItems"
            clearable
            :hint="$t('warehouse.costingMethodHint')"
            persistent-hint
            @update:model-value="setCosting"
          />
        </v-col>
        <v-col v-if="seesCosts && form.costingMethod === 'standard'" cols="12" md="4" data-under="costing">
          <!-- A price like the others: eight decimals, four at least shown (`price-precision.ts`). -->
          <DecimalField v-model="form.standardCost" :decimals="PRICE_DECIMALS" :min-decimals="PRICE_MIN_DECIMALS" :label="$t('warehouse.standardCost')" data-testid="standard-cost" />
        </v-col>
      </v-row>
    </v-tabs-window-item>
  </v-tabs-window>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { PRODUCT_CODE_MAX, PRODUCT_TARIFF_CODE_MAX } from 'config/constants'
import { hasTierLabel, tierLabel, tierNameOfLabel } from 'config/price-tiers'
import { rowKey } from '../../composables/row-key'
import { contactTitle } from '../../composables/useContactSearch'
import { PERCENT_DECIMALS, PRICE_DECIMALS, PRICE_MIN_DECIMALS } from '../../composables/price-precision'
import { FILTER_KEYS, type ProductFormApi } from '../../composables/product-form/useProductForm'
import { useFigures } from '../../composables/typed-figures'
import type { ProductFormTab } from '../../composables/product-form/tabs'
import TagInput from '../TagInput.vue'
import DecimalField from '../DecimalField.vue'

const props = defineProps<{
  /** The form (`useProductForm`), whose state and rules these fields edit. */
  pf: ProductFormApi
  /** The tab shown. */
  tab: ProductFormTab
  /** Shown under the category while a new article would land in a category that does not exist yet. */
  categoryHint?: string
}>()

// The template reads the form as the Products page wrote it, before it was shared.
const {
  orgUrl, isEdit, seesCosts, seesSelling, form, categories, loadingCategories, skuField, costingMethodItems, uomOptions,
  productTypeItems, priceTiers, visibleFilters, spareColumn, trailingColumns, tierContacts, tierContactItemProps,
  sellingPricePercent, rules, margin, unlinkedCategory, categoryGiven, onTierPercentChange, onTierFinalPriceChange,
  onSellingPriceChange, onSellingPercentChange, onPurchasePriceChange,
} = props.pf

const emit = defineEmits<{ 'update:tab': [tab: ProductFormTab] }>()

const { figuresRead, staysOver } = useFigures()
// What takes a field off the form leaves it there over a text that is no figure (#1882).
function setCosting(method: typeof form.costingMethod) {
  if (figuresRead((root) => !!root.closest('[data-under=costing]'))) form.costingMethod = method
}
function toggleColumn(f: (typeof FILTER_KEYS)[number]) {
  if (figuresRead((root) => !!root.closest(`[data-under=${f}]`))) visibleFilters[f] = !visibleFilters[f]
}

const nameRef = ref<any>()
const purchaseRef = ref<any>()
const sellingRef = ref<any>()

/**
 * The caret into a field, scrolling nothing. Asked while its pane still slides in (the dialog's Price tab), a focus that
 * scrolls the field into view moved the window's clipped content sideways, and it stayed there: the pane's first letters
 * cut off on the left.
 */
function focusInPlace(field: any) {
  const input: HTMLElement | null = field?.$el?.querySelector?.('input') ?? null
  if (input) input.focus({ preventScroll: true })
  else field?.focus?.()
}

defineExpose({
  /** The caret into the name (a new article with nothing typed yet). */
  focusName: () => focusInPlace(nameRef.value),
  /** The caret into the first price this role types: the purchase price, else the selling price. */
  focusFirstPrice: () => focusInPlace(purchaseRef.value ?? sellingRef.value),
})
</script>

<style scoped>
/*
 * Wide enough for the figures these fields keep, whatever else the table shows: a margin of four digits and three
 * decimals with its sign (-2000.555), and a price of six digits and four decimals (123456.7891) beside the lock of a
 * price fixed by hand. `ch` is a digit's width in the field's own font; the pixels are the field's paddings, its
 * suffix and its icon.
 */
.tier-percent {
  min-width: calc(9ch + 16px);
}
.tier-price {
  min-width: calc(11ch + 16px + 32px);
}
.base-margin {
  flex: 0 0 calc(9ch + 16px + 28px);
}
.base-price {
  flex-basis: calc(11ch + 16px);
}

/*
 * The wider figures must not be paid for by the columns beside them: a date squeezed to "dd/m" says nothing. With
 * every filter shown in a narrow window the table scrolls sideways (`v-table` does) before a field is cut.
 */
.tier-name {
  min-width: 140px;
}
.tier-min-qty {
  min-width: 80px;
}
.tier-date {
  min-width: 136px;
}

/* The two base prices at the head of the tiers: the article's own prices, not slots of it. */
.tier-base-row {
  background: rgba(var(--v-theme-on-surface), 0.04);
}
/* A slot's label can be longer than the name column: it takes a second line there, never a cut. */
.tier-label-name {
  display: inline-block;
  white-space: normal;
  line-height: 1.25;
  padding-block: 4px;
}
/* Reads as the tier names under it, which are fields: their size, 8px in from the cell, 3px under its middle. */
.tier-base-name {
  display: inline-block;
  padding-inline-start: 8px;
  padding-top: 6px;
  font-size: 1rem;
  font-weight: 500;
}
</style>
