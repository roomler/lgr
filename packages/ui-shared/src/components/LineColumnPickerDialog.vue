<template>
  <v-dialog
    :model-value="modelValue"
    max-width="640"
    scrollable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-card data-testid="line-column-picker">
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2">mdi-view-column-outline</v-icon>
        {{ $t('invoicing.linePicker.title') }}
      </v-card-title>
      <v-card-text class="pa-2">
        <p class="text-body-2 text-medium-emphasis px-2 mb-2">
          {{ $t('invoicing.linePicker.hint') }}
        </p>
        <LineColumnList
          :entries="entries"
          @toggle="emit('toggle', $event)"
          @reorder="emit('reorder', $event)"
          @move="(key, dir) => emit('move', key, dir)"
        />
      </v-card-text>
      <v-card-actions class="px-4 py-2">
        <v-btn size="small" variant="text" @click="emit('select-all')">{{ $t('common.selectAll') }}</v-btn>
        <v-btn size="small" variant="text" @click="emit('select-none')">{{ $t('common.selectNone') }}</v-btn>
        <v-btn size="small" variant="text" prepend-icon="mdi-restore" @click="emit('reset-defaults')">{{ $t('grid.reset') }}</v-btn>
        <v-spacer />
        <v-btn color="primary" variant="flat" @click="emit('update:modelValue', false)">{{ $t('common.close') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import type { LineColumnEntry } from '../composables/useInvoiceLineColumns'
import LineColumnList from './LineColumnList.vue'

/**
 * The line grid's one column dialog (2026-12-07): every column of the mode the grid is in — a line's own, and on a
 * supplier bill with „With product update" on, the product columns that write to the article — each shown or not, in
 * the order the person drags them into or moves them up and down. It replaced the bill's second dialog,
 * „Configure columns", which chose the product columns apart and always drew them after the line's. The list itself is
 * `LineColumnList`, which a document's Print dialog draws over the same choice (2026-12-10).
 */
defineProps<{
  modelValue: boolean
  entries: LineColumnEntry[]
}>()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  toggle: [key: string]
  /** Reorderable (non-anchor) keys after a drag; the composable re-pins the anchor. */
  reorder: [keys: string[]]
  /** One place up (-1) or down (1). */
  move: [key: string, dir: -1 | 1]
  'select-all': []
  'select-none': []
  'reset-defaults': []
}>()
</script>
