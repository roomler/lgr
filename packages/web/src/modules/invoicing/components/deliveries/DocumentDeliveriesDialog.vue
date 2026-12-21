<template>
  <!-- FR-35: a sales document's deliveries and certificates over the list or the form that opened them. -->
  <v-dialog :model-value="modelValue" max-width="920" scrollable @update:model-value="emit('update:modelValue', $event)">
    <v-card data-testid="document-deliveries-dialog">
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2">mdi-truck-delivery-outline</v-icon>
        <span>{{ $t('orders.deliveries.panelTitle', { number: documentNumber || '' }) }}</span>
        <v-spacer />
        <v-btn icon="mdi-close" variant="text" size="small" :aria-label="$t('common.close')" @click="emit('update:modelValue', false)" />
      </v-card-title>
      <v-card-text>
        <DocumentDeliveriesPanel
          v-if="modelValue && invoiceId"
          :invoice-id="invoiceId"
          @changed="emit('changed', $event)"
          @navigate="emit('update:modelValue', false)"
        />
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import type { DeliveryState } from '../../api/deliveries'
import DocumentDeliveriesPanel from './DocumentDeliveriesPanel.vue'

defineProps<{ modelValue: boolean; invoiceId: string | null; documentNumber?: string }>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean]; changed: [state: DeliveryState] }>()
</script>
