<template>
  <v-alert v-if="waiting.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="unsent-sales">
    {{ $t(text) }}
    <div v-for="s in shown" :key="s.id" class="d-flex align-center flex-wrap ga-2 mt-2" data-testid="unsent-sale">
      <span>{{ s.number || $t('cashRegister.receipt.saleAt', { time: timeOf(s) }) }} · {{ money(s) }}</span>
      <v-btn size="small" variant="outlined" prepend-icon="mdi-printer" :loading="printing === s.id" :disabled="!!printing" data-testid="unsent-sale-print" @click="print(s)">
        {{ $t('cashRegister.receipt.printLater') }}
      </v-btn>
    </div>
    <v-btn v-if="shown.length < waiting.length" size="small" variant="text" class="mt-2 px-0" data-testid="unsent-sales-all" @click="all = true">{{ $t('cashRegister.receipt.unsentShowAll', { n: waiting.length }) }}</v-btn>
    <ByHandFirst ref="byHandFirst" />
  </v-alert>
</template>

<script setup lang="ts">
/**
 * #1553: the sales of an open session nothing was ever sent of to the printer, each with its Print: above the catalogue
 * after a reload, and in the close. It never holds what is under it. `done` after each press: whoever shows it looks again.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { intlLocale, timeInZone } from 'ui-shared/format'
import { useCurrency } from 'ui-shared/composables/useCurrency'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { printReceiptLater } from 'ui-shared/cash-register/print-later'
import { receiptRefusalMessage, saleReceiptMessage } from 'ui-shared/cash-register/receipt-refusal'
import ByHandFirst from 'ui-shared/components/cash-register/ByHandFirst.vue'
import type { UnsentSale } from '../../api/pos'

const props = defineProps<{ sales: UnsentSale[]; orgUrl: string; text: string }>()
const emit = defineEmits<{ done: [] }>()

const { t, locale } = useI18n()
const { formatCurrency } = useCurrency()
const { showSuccess, showError } = useSnackbar()

const waiting = computed(() => props.sales.filter(s => !s.running))
/** #1712: a printer away for a day leaves a day's sales here, above the catalogue: the last few of those, and the rest by a press. ⚠ Any other sale without a receipt always stands here. */
const FEW = 3
const all = ref(false)
const shown = computed(() => {
  const few = waiting.value.filter(s => s.away).slice(-FEW)
  return all.value ? waiting.value : waiting.value.filter(s => !s.away || few.includes(s))
})
const byHandFirst = ref<InstanceType<typeof ByHandFirst>>()
const money = (s: UnsentSale) => formatCurrency(s.total, s.currency, intlLocale(locale.value))
const timeOf = (s: UnsentSale) => timeInZone(s.at)

const printing = ref('')
async function print(s: UnsentSale) {
  if (s.away && !(await byHandFirst.value?.ask())) return
  printing.value = s.id
  try {
    const r = await printReceiptLater(props.orgUrl, s.id, !!s.away)
    if (r.printed) showSuccess(t('cashRegister.receipt.printedLater'))
    else showError(saleReceiptMessage(t, r.document?.row?.fiscal, r.receiptError))
  } catch (e) {
    showError(receiptRefusalMessage(t, e, t('common.operationFailed')))
  } finally {
    printing.value = ''
    emit('done')
  }
}
</script>
