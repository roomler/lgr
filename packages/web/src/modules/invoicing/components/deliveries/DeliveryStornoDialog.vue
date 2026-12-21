<template>
  <!-- FR-35 R5: a storno, never a delete. It asks for the reason, and says what else it reverses before it does it. -->
  <v-dialog :model-value="modelValue" max-width="480" @update:model-value="emit('update:modelValue', $event)">
    <v-card data-testid="delivery-storno-dialog">
      <v-card-title>{{ title }}</v-card-title>
      <v-card-text>
        <v-alert v-if="warning" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="delivery-storno-warning">
          {{ warning }}
        </v-alert>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ $t('orders.deliveries.stornoKeepsNumbers') }}</p>
        <v-textarea
          v-model="reason"
          :label="$t('orders.deliveries.stornoReason')"
          :counter="500"
          :maxlength="500"
          rows="2"
          auto-grow
          autofocus
          data-testid="delivery-storno-reason"
        />
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn :disabled="loading" @click="emit('update:modelValue', false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="error" :loading="loading" :disabled="!reason.trim()" data-testid="delivery-storno-confirm" @click="emit('confirm', reason.trim())">
          {{ $t('orders.deliveries.storno') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'

const props = defineProps<{ modelValue: boolean; title: string; warning?: string; loading?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean]; confirm: [reason: string] }>()

const reason = ref('')
watch(() => props.modelValue, (open) => { if (open) reason.value = '' })
</script>
