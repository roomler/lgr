<template>
  <v-card variant="outlined" data-testid="document-totals">
    <v-card-text>
      <div class="d-flex justify-space-between mb-2">
        <span>{{ $t('invoicing.subtotal') }}</span>
        <span class="font-weight-medium">{{ fmtAmount(subtotal) }}</span>
      </div>
      <!-- #1784: a discount of the whole document: a bill always offers it, another document only while it has one. -->
      <div v-if="showWhole" class="d-flex justify-space-between align-center ga-4 mb-2">
        <span id="whole-discount-label">{{ $t('invoicing.wholeDiscount') }}</span>
        <div style="width: 140px" class="flex-shrink-0">
          <DecimalField
            v-model="form.documentDiscount"
            :decimals="2"
            :min-decimals="2"
            min="0"
            :suffix="form.currency"
            :rules="[wholeFits]"
            density="compact"
            hide-details="auto"
            variant="underlined"
            aria-labelledby="whole-discount-label"
            data-testid="whole-discount"
          />
        </div>
      </div>
      <template v-if="showDiscount">
        <div class="d-flex justify-space-between mb-2">
          <span>{{ $t('invoicing.discountTotal') }}</span>
          <span class="text-error">-{{ fmtCurrency(discountTotal) }}</span>
        </div>
        <!-- The sum of the line amounts, which are shown after their discount. -->
        <div class="d-flex justify-space-between mb-2">
          <span>{{ $t('invoicing.taxBase') }}</span>
          <span class="font-weight-medium">{{ fmtAmount(taxBase) }}</span>
        </div>
      </template>
      <div class="d-flex justify-space-between mb-2">
        <span>{{ uniformTaxRate !== null ? $t('invoicing.taxTotalWithRate', { rate: uniformTaxRate }) : $t('invoicing.taxTotal') }}</span>
        <span>{{ fmtAmount(taxTotal) }}</span>
      </div>
      <v-divider class="my-2" />
      <div class="d-flex justify-space-between text-h6">
        <span>{{ $t('common.total') }}</span>
        <span>{{ fmtAmount(documentTotal) }}</span>
      </div>
      <!-- What has been paid and what is still due. A payment has no page of its own, so this is
           where the form shows it (it used to be a „Payments" smart button that opened nothing). -->
      <template v-if="amountPaid > 0">
        <div class="d-flex justify-space-between mt-2" data-testid="totals-amount-paid">
          <span>{{ $t('invoicing.amountPaid') }}</span>
          <span>{{ fmtAmount(amountPaid) }}</span>
        </div>
        <div class="d-flex justify-space-between" data-testid="totals-amount-due">
          <span>{{ $t('invoicing.amountDue') }}</span>
          <span class="font-weight-medium">{{ fmtAmount(amountDue) }}</span>
        </div>
      </template>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { wholeDiscountOf } from 'config/document-discount'
import DecimalField from 'ui-shared/components/DecimalField.vue'

const props = defineProps<{ doc: any }>()
// A credit note's amounts are shown with their minus (`fmtAmount`, #1340); the discount row keeps its own „-" before the
// discount, which is a term of the lines, not money of the note.
const { t } = useI18n()
const { config, form, linesNet, subtotal, discountTotal, taxBase, taxTotal, documentTotal, uniformTaxRate, fmtCurrency, fmtAmount, isColActive, invoiceData } = props.doc

// Shown whenever a line HAS a discount, not only while the Discount column is visible: hiding
// the row while a discount still applied left a subtotal and VAT that did not add up to the total.
const showDiscount = computed(() =>
  config.totals.showDiscountRow && (isColActive('discount') || discountTotal.value > 0),
)

// On a document read with one it stays while it is typed away, and comes back while a note's invoice brings one.
const showWhole = computed(() => config.totals.takesWholeDiscount || Number(form.documentDiscount) > 0 || wholeDiscountOf(invoiceData.value) > 0 || !!form.invoiceDiscount)
const wholeFits = () => {
  const whole = Number(form.documentDiscount) || 0
  if (whole < 0) return t('invoicing.wholeDiscountNegative')
  return whole === 0 || (whole <= Math.round(linesNet.value * 100) / 100) || t('invoicing.wholeDiscountTooLarge')
}

const amountPaid = computed(() => Number(invoiceData.value?.amountPaid) || 0)
// Against the total on screen, so an edit shows what will be due once it is saved.
const amountDue = computed(() => Math.max(0, Math.round((documentTotal.value - amountPaid.value) * 100) / 100))
</script>
