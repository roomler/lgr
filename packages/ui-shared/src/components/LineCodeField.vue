<template>
  <!-- One of the article's codes, typed in a line grid while the document updates its products: a supplier bill's and
       a goods receipt's. The tariff code since 2026-12-07 (owner), the code since 2026-12-08. Emptied, it clears the
       article's (`gr-product-update.ts`). One component for both codes and both grids, so they cannot drift. It reads
       at the size of the read-only codes beside it, so a 13-digit EAN or a 10-digit TARIC code is whole in the column
       the read-only one fits. -->
  <v-text-field
    :model-value="modelValue"
    :maxlength="field === 'code' ? PRODUCT_CODE_MAX : PRODUCT_TARIFF_CODE_MAX"
    density="compact"
    hide-details
    variant="underlined"
    :aria-label="$t(field === 'code' ? 'warehouse.code' : 'warehouse.tariffCode')"
    class="line-code-input"
    :data-testid="`line-${field}-input`"
    @update:model-value="emit('update:modelValue', $event)"
  />
</template>

<script setup lang="ts">
import { PRODUCT_CODE_MAX, PRODUCT_TARIFF_CODE_MAX } from 'config/constants'

defineProps<{
  /** Which of the article's codes the cell edits. */
  field: 'code' | 'tariffCode'
  /** The staged code, else the article's current one. */
  modelValue?: string | null
}>()

const emit = defineEmits<{
  'update:modelValue': [code: string]
}>()
</script>

<style scoped>
.line-code-input :deep(input) {
  font-size: 0.875rem;
  /* An underlined field has no side padding of its own, but the document form gives every field 8px a side
     (`EntityFormShell`'s `.form-paper .v-field`). In a column sized for the read-only code, that left a 13-digit EAN
     7px short (#1158). The text now starts where the read-only code's does. */
  padding-inline: 0;
}
</style>
