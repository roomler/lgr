<template>
  <DecimalField
    :model-value="modelValue"
    :decimals="2"
    :label="label"
    :rules="rules"
    :readonly="readonly"
    :disabled="disabled"
    :density="density"
    :variant="variant"
    :hide-details="hideDetails"
    min="0"
    :prefix="currencySymbol"
    class="text-end"
    @update:model-value="emit('update:modelValue', $event)"
  />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import DecimalField from './DecimalField.vue'

const props = withDefaults(defineProps<{
  modelValue: number
  label?: string
  currency?: string
  rules?: Array<(v: unknown) => boolean | string>
  readonly?: boolean
  disabled?: boolean
  density?: 'default' | 'comfortable' | 'compact'
  variant?: 'filled' | 'outlined' | 'plain' | 'underlined' | 'solo' | 'solo-inverted' | 'solo-filled'
  hideDetails?: boolean | 'auto'
}>(), {
  label: '',
  currency: 'EUR',
  rules: () => [],
  readonly: false,
  disabled: false,
  density: 'default',
  variant: 'filled',
  hideDetails: false,
})

const emit = defineEmits<{
  'update:modelValue': [value: number]
}>()

const currencySymbol = computed(() => {
  const symbols: Record<string, string> = { EUR: '\u20AC', USD: '$', GBP: '\u00A3', MKD: '\u0434\u0435\u043D' }
  return symbols[props.currency] || props.currency
})
</script>
