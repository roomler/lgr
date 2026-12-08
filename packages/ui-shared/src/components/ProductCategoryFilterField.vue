<template>
  <!-- Owner, 2026-12-08: a list found by the category of the articles on its documents' lines (`useProductFilter`),
       beside `ProductFilterField`. A category is chosen here, never typed: the product search's text matches none. -->
  <v-select
    :model-value="modelValue"
    :items="names"
    :loading="loading"
    prepend-inner-icon="mdi-shape"
    :label="$t('common.productCategory')"
    clearable
    hide-details
    density="compact"
    data-testid="product-category-filter"
    @update:model-value="onChosen"
    @update:menu="onMenu"
  />
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { productCategoryNames } from '../composables/product-category-names'

const props = defineProps<{
  /** The category's name, as the list sends it (`productCategory`); null is every category. */
  modelValue: string | null
  /** `/org/<id>` of the tab's org. */
  orgUrl: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string | null] }>()

const names = ref<string[]>([])
const loading = ref(false)

function onChosen(value: unknown) {
  emit('update:modelValue', typeof value === 'string' && value ? value : null)
}

/**
 * The choices are asked for when the field is first opened, not by every list that opens, and the tab's lists share
 * them (`productCategoryNames`). A category from the address (a shared link, Back) shows meanwhile: its value is its name.
 */
async function onMenu(open: boolean) {
  if (!open) return
  loading.value = names.value.length === 0
  try {
    names.value = await productCategoryNames(props.orgUrl)
  } finally {
    loading.value = false
  }
}
</script>
