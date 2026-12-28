<template>
  <v-dialog v-model="open" max-width="520">
    <v-card data-testid="by-hand-first">
      <v-card-title class="text-wrap">{{ $t('cashRegister.receipt.byHandFirst.title') }}</v-card-title>
      <v-card-text>{{ $t('cashRegister.receipt.byHandFirst.text') }}</v-card-text>
      <v-card-actions class="flex-wrap">
        <v-spacer />
        <v-btn variant="text" data-testid="by-hand-first-cancel" @click="answer(false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" prepend-icon="mdi-printer" data-testid="by-hand-first-print" @click="answer(true)">{{ $t('cashRegister.receipt.byHandFirst.print') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'

/**
 * #1712: before LGR prints the receipt of a sale made while the printer was away. The device works without LGR, so a person may
 * have printed that receipt on it by hand, and LGR cannot see it: a second one is two fiscal receipts for one payment.
 */
const open = ref(false)
let pending: ((print: boolean) => void) | null = null

/** Asks, and answers whether to print. */
function ask(): Promise<boolean> {
  open.value = true
  return new Promise(resolve => { pending = resolve })
}

function answer(print: boolean) {
  const resolve = pending
  pending = null
  open.value = false
  resolve?.(print)
}

// Escape or a click outside closes the dialog: that is a "no".
watch(open, (isOpen) => { if (!isOpen && pending) answer(false) })

defineExpose({ ask })
</script>
