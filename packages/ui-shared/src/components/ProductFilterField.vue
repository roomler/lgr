<template>
  <!-- Owner, 2026-12-07: a list found by the articles on its documents' lines (`useProductFilter`). -->
  <v-text-field
    :model-value="modelValue"
    prepend-inner-icon="mdi-package-variant-closed"
    :label="$t('common.searchProducts')"
    clearable
    hide-details
    density="compact"
    data-testid="product-filter"
    @update:model-value="emit('update:modelValue', $event ?? '')"
  />
</template>

<script setup lang="ts">
defineProps<{ modelValue: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
</script>
