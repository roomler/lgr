<template>
  <v-alert v-if="waiting.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="unsent-sales">
    {{ $t(text) }}
    <div v-for="s in waiting" :key="s.id" class="d-flex align-center flex-wrap ga-2 mt-2" data-testid="unsent-sale">
      <span>{{ s.number || $t('cashRegister.receipt.saleAt', { time: timeOf(s) }) }} · {{ money(s) }}</span>
      <v-btn size="small" variant="outlined" prepend-icon="mdi-printer" :loading="printing === s.id" :disabled="!!printing" data-testid="unsent-sale-print" @click="print(s)">
        {{ $t('cashRegister.receipt.printLater') }}
      </v-btn>
    </div>
  </v-alert>
</template>

<script setup lang="ts">
/**
 * #1553: the sales of an open session nothing was ever sent of to the printer, each with its Print: above the catalogue
 * after a reload, and in the close. It never holds what is under it. `done` after each press: whoever shows it looks again.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { intlLocale } from 'ui-shared/format'
import { useCurrency } from 'ui-shared/composables/useCurrency'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { printReceiptLater } from 'ui-shared/cash-register/print-later'
import { receiptRefusalMessage } from 'ui-shared/cash-register/receipt-refusal'
import { saleTimeOf } from './unsent-sales'
import type { UnsentSale } from '../../api/pos'

const props = defineProps<{ sales: UnsentSale[]; orgUrl: string; text: string }>()
const emit = defineEmits<{ done: [] }>()

const { t, locale } = useI18n()
const { formatCurrency } = useCurrency()
const { showSuccess, showError } = useSnackbar()

const waiting = computed(() => props.sales.filter(s => !s.running))
const money = (s: UnsentSale) => formatCurrency(s.total, s.currency, intlLocale(locale.value))
const timeOf = (s: UnsentSale) => saleTimeOf(s, locale.value)

const printing = ref('')
async function print(s: UnsentSale) {
  printing.value = s.id
  try {
    const r = await printReceiptLater(props.orgUrl, s.id)
    if (r.printed) showSuccess(t('cashRegister.receipt.printedLater'))
    else showError(t('pos.receiptNotPrinted', { reason: r.receiptError ?? '' }))
  } catch (e) {
    showError(receiptRefusalMessage(t, e, t('common.operationFailed')))
  } finally {
    printing.value = ''
    emit('done')
  }
}
</script>
