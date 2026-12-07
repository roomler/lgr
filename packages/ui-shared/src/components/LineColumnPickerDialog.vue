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
        <!-- A supplier bill with „With product update" on lists the columns that write to the article too. -->
        <p v-if="hasProductColumns" class="text-body-2 text-medium-emphasis px-2 mb-2" data-testid="line-column-product-hint">
          <v-icon size="small" class="mr-1">mdi-package-variant</v-icon>{{ $t('invoicing.linePicker.productHint') }}
        </p>
        <!-- FR-05 (#12): drag & drop reorder. The anchor row (description) is rendered
             outside the draggable zone — it can neither move nor be displaced. -->
        <v-list density="compact">
          <v-list-item v-if="anchorEntry" class="px-2">
            <template #prepend>
              <v-icon class="mr-1" size="small" color="medium-emphasis" style="opacity: 0.3">mdi-drag-vertical</v-icon>
              <v-checkbox-btn :model-value="anchorEntry.visible" :disabled="true" density="compact" />
            </template>
            <v-list-item-title>{{ titleOf(anchorEntry) }}</v-list-item-title>
          </v-list-item>
        </v-list>
        <draggable
          v-model="localEntries"
          item-key="key"
          handle=".drag-handle"
          :animation="150"
          :delay="150"
          :delay-on-touch-only="true"
          ghost-class="drag-ghost"
          tag="div"
          class="v-list v-list--density-compact"
          @end="onDragEnd"
        >
          <template #item="{ element: col, index }">
            <v-list-item class="px-2" :data-testid="`line-column-${col.key}`">
              <template #prepend>
                <v-icon class="drag-handle mr-1" size="small" color="medium-emphasis" style="cursor: grab">
                  mdi-drag-vertical
                </v-icon>
                <v-checkbox-btn
                  :model-value="col.visible"
                  :disabled="col.locked"
                  :aria-label="titleOf(col)"
                  density="compact"
                  @update:model-value="emit('toggle', col.key)"
                />
              </template>
              <v-list-item-title :class="col.visible ? '' : 'text-medium-emphasis'">
                {{ titleOf(col) }}
                <v-icon
                  v-if="col.gr"
                  size="x-small"
                  class="ml-1"
                  color="medium-emphasis"
                  :title="$t('invoicing.linePicker.productColumn')"
                  :aria-label="$t('invoicing.linePicker.productColumn')"
                >mdi-package-variant</v-icon>
              </v-list-item-title>
              <!-- The same order, without a drag: one place up or down (a keyboard reaches these). -->
              <template #append>
                <v-btn
                  icon="mdi-chevron-up"
                  size="x-small"
                  variant="text"
                  :disabled="index === 0"
                  :title="`${$t('grid.moveUp')}: ${titleOf(col)}`"
                  :aria-label="`${$t('grid.moveUp')}: ${titleOf(col)}`"
                  data-testid="line-column-up"
                  @click="emit('move', col.key, -1)"
                />
                <v-btn
                  icon="mdi-chevron-down"
                  size="x-small"
                  variant="text"
                  :disabled="index === localEntries.length - 1"
                  :title="`${$t('grid.moveDown')}: ${titleOf(col)}`"
                  :aria-label="`${$t('grid.moveDown')}: ${titleOf(col)}`"
                  data-testid="line-column-down"
                  @click="emit('move', col.key, 1)"
                />
              </template>
            </v-list-item>
          </template>
        </draggable>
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
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import draggable from 'vuedraggable'
import type { LineColumnEntry } from '../composables/useInvoiceLineColumns'
import { grColumnLabel } from '../composables/useGRColumns'

/**
 * The line grid's one column dialog (2026-12-07): every column of the mode the grid is in — a line's own, and on a
 * supplier bill with „With product update" on, the product columns that write to the article — each shown or not, in
 * the order the person drags them into or moves them up and down. It replaced the bill's second dialog,
 * „Configure columns", which chose the product columns apart and always drew them after the line's.
 */
const props = defineProps<{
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

const { t, locale } = useI18n()

/** A column as the grid heads it: a product column as `grColumnLabel` does (a tier by its label), else its locale key. */
function titleOf(col: LineColumnEntry): string {
  return col.gr ? grColumnLabel(col.gr, t, locale.value) : t(col.i18n || '')
}

const hasProductColumns = computed(() => props.entries.some((e) => !!e.gr))

// The anchor (first, locked) row stays put; only the rest participates in dragging.
const anchorEntry = computed(() => (props.entries[0]?.locked ? props.entries[0] : undefined))
const localEntries = ref<LineColumnEntry[]>([])
watch(
  () => props.entries,
  (v) => { localEntries.value = anchorEntry.value ? v.slice(1) : [...v] },
  { immediate: true },
)

function onDragEnd() {
  emit('reorder', localEntries.value.map(e => e.key))
}
</script>

<style scoped>
.drag-ghost {
  opacity: 0.4;
}
</style>
