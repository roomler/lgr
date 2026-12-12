<template>
  <!-- Owner, 2026-12-07: the two ends of a revert, each linking to the other (`movement-revert.service`). -->
  <v-alert v-if="ends?.reversedBy" type="warning" variant="tonal" density="compact" class="mb-3" icon="mdi-undo-variant" data-testid="movement-reversed-by">
    {{ $t('warehouse.revert.reversedBy') }}
    <entity-link :label="ends.reversedBy.number" :to="{ name: 'inventory.movements.view', params: { id: ends.reversedBy.id } }" />
  </v-alert>
  <v-alert v-if="ends?.reversalOf" type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-undo-variant" data-testid="movement-reversal-of">
    {{ $t('warehouse.revert.reversalOf') }}
    <entity-link :label="ends.reversalOf.number" :to="{ name: 'inventory.movements.view', params: { id: ends.reversalOf.id } }" />
  </v-alert>

  <v-dialog v-model="open" max-width="560">
    <v-card data-testid="revert-dialog">
      <v-card-title class="text-wrap">{{ $t('warehouse.revert.title', { number }) }}</v-card-title>
      <v-card-text>
        <p>{{ $t('warehouse.revert.body') }}</p>
        <p v-if="hasCount" class="mt-3">{{ $t('warehouse.revert.countCancelled') }}</p>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" :disabled="busy" @click="open = false">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="error" variant="flat" :loading="busy" data-testid="revert-confirm" @click="confirm">{{ $t('warehouse.revert.confirm') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import EntityLink from 'ui-shared/components/EntityLink'
import { revertMovement, type MovementReverted } from '../api/movements'
import type { RevertEnds } from '../composables/movement-actions'

const props = defineProps<{
  movementId: string
  number?: string
  ends?: RevertEnds
  /** It came with an inventory count, which is cancelled with it. */
  hasCount?: boolean
}>()
const emit = defineEmits<{ reverted: [result: MovementReverted]; refused: [error: unknown] }>()

const open = ref(false)
const busy = ref(false)

async function confirm() {
  busy.value = true
  try {
    const result = await revertMovement(props.movementId)
    open.value = false
    emit('reverted', result)
  } catch (e) {
    open.value = false
    emit('refused', e)
  } finally {
    busy.value = false
  }
}

/** Asks first: the revert is booked at once, and only another movement could undo it. */
function ask() {
  open.value = true
}

defineExpose({ ask })
</script>
