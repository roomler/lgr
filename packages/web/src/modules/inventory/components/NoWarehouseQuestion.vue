<template>
  <!-- Neither warehouse set: the movement would change no stock. Asked, not refused. -->
  <v-dialog v-model="open" max-width="520">
    <v-card data-testid="no-warehouse-dialog">
      <v-card-title class="d-flex align-center ga-2">
        <v-icon color="warning">mdi-alert-outline</v-icon>
        {{ $t('warehouse.noWarehouseConfirm.title') }}
      </v-card-title>
      <v-card-text>
        {{ action === 'confirm' ? $t('warehouse.noWarehouseConfirm.confirmText') : $t('warehouse.noWarehouseConfirm.saveText') }}
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="answer(false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="warning" variant="flat" @click="answer(true)">
          {{ action === 'confirm' ? $t('warehouse.noWarehouseConfirm.confirmAnyway') : $t('warehouse.noWarehouseConfirm.saveAnyway') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'

/**
 * A movement with no "from" and no "to" warehouse moves nothing: `confirmMovement` adjusts only the warehouses that
 * are set, so confirming it marks it completed and changes no stock at all. Users asked for the warehouse to be
 * required; it is occasionally intended (a note kept for the record), so it is a question before saving or confirming
 * rather than a refusal. Out of `MovementFormView.vue` (2026-12-07), which may not grow (FR-32.26).
 */
const open = ref(false)
const action = ref<'save' | 'confirm'>('save')
let pending: ((proceed: boolean) => void) | null = null

/** Asks, and answers whether to go on. */
function ask(which: 'save' | 'confirm'): Promise<boolean> {
  action.value = which
  open.value = true
  return new Promise(resolve => { pending = resolve })
}

function answer(proceed: boolean) {
  const resolve = pending
  pending = null
  open.value = false
  resolve?.(proceed)
}

// Escape or a click outside closes the dialog: that is a "no".
watch(open, (isOpen) => { if (!isOpen && pending) answer(false) })

defineExpose({ ask })
</script>
