<template>
  <!-- The order tree's column choice (2026-12-07): the article's codes, off by default, in the line grids' dialog. -->
  <v-btn size="x-small" variant="text" icon="mdi-cog" :title="$t('invoicing.linePicker.title')" :aria-label="$t('invoicing.linePicker.title')" data-testid="line-columns-button" @click="open = true" />
  <LineColumnPickerDialog
    v-if="open"
    v-model="open"
    :entries="codes.entries.value"
    @toggle="codes.toggle"
    @reorder="codes.reorder"
    @move="codes.move"
    @select-all="codes.selectAll"
    @select-none="codes.selectNone"
    @reset-defaults="codes.resetDefaults"
  />
</template>

<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue'
import type { TreeCodeColumns } from '../../composables/order-form/tree-codes'

// FR-30.23: the drag library comes with the column dialog, when it opens, and not with the screen.
const LineColumnPickerDialog = defineAsyncComponent(() => import('ui-shared/components/LineColumnPickerDialog.vue'))

defineProps<{ codes: TreeCodeColumns }>()
const open = ref(false)
</script>
