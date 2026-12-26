<template>
  <v-dialog :model-value="modelValue" max-width="520" @update:model-value="emit('update:modelValue', $event)">
    <v-card data-testid="bring-receipt-dialog">
      <v-card-title>{{ $t('cashRegister.foreignReceipt.title', { invoice: invoice?.number || '' }) }}</v-card-title>
      <v-card-text>
        <p class="text-body-2 mb-4">{{ $t('cashRegister.foreignReceipt.intro') }}</p>
        <v-alert v-if="refusal" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="bring-receipt-refusal">
          {{ refusal }}
        </v-alert>
        <v-form ref="formRef" :disabled="loading">
          <v-text-field
            :model-value="form.unp"
            :label="$t('cashRegister.foreignReceipt.unp')"
            :hint="$t('cashRegister.foreignReceipt.unpHint')"
            persistent-hint
            :rules="[rules.required, rules.unp]"
            maxlength="21"
            class="mb-2"
            data-testid="bring-receipt-unp"
            @update:model-value="form.unp = String($event ?? '').trim().toUpperCase()"
          />
          <v-text-field
            v-model="form.receiptNumber"
            :label="$t('cashRegister.foreignReceipt.receiptNumber')"
            :hint="$t('cashRegister.foreignReceipt.receiptNumberHint')"
            persistent-hint
            inputmode="numeric"
            :rules="[rules.required, rules.digits]"
            maxlength="10"
            class="mb-2"
            data-testid="bring-receipt-number"
          />
          <div class="d-flex ga-3">
            <DateField v-model="form.date" :label="$t('cashRegister.foreignReceipt.date')" :rules="[rules.required]" class="flex-grow-1" data-testid="bring-receipt-date" />
            <v-text-field
              v-model="form.time"
              type="time"
              :label="$t('cashRegister.foreignReceipt.time')"
              :rules="[rules.required, rules.time]"
              class="flex-grow-1"
              data-testid="bring-receipt-time"
            />
          </div>
        </v-form>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="emit('update:modelValue', false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="saving" :disabled="loading" data-testid="bring-receipt-save" @click="save">
          {{ $t(then === 'issue' ? 'cashRegister.foreignReceipt.saveAndIssue' : 'cashRegister.foreignReceipt.saveAndRefund') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/**
 * #1248: the receipt another system (PlusMinus) printed for an imported invoice, copied off the customer's slip: its
 * УНП, its number, its date and time. A credit note's refund at the counter then storno-es it, on the device the УНП
 * names. Opened from a refusal `no_receipt_to_storno` / `imported` (`bringsForeignReceipt`), on the document form and in
 * the refund dialog; once the receipt is stored the caller issues or refunds again (`brought`).
 *
 * It opens on what is known: a receipt brought before (a correction, until a storno cites it), else the УНП the
 * invoice's notes carry and the invoice's date. The server checks everything again and says why it refuses.
 */
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import DateField from 'ui-shared/components/DateField.vue'
import { dayInZone, timeInZone } from 'ui-shared/format'
import { foreignReceiptRefusalKey, unpInNotes, UNP_FORMAT } from 'ui-shared/cash-register/receipt-refusal'
import { bringForeignReceipt, getDocument } from '../api/documents'

const props = defineProps<{
  modelValue: boolean
  /** The imported invoice, as the refusal names it. */
  invoice: { id?: string; number?: string } | null | undefined
  /** What saving leads to, for its button's words: the note is issued, or its refund recorded. */
  then: 'issue' | 'refund'
}>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean]; brought: [] }>()

const { t } = useI18n()

/** Fiscal devices keep Bulgarian time, and the slip prints it: the moment is read and shown in it. */
const SHOP_TIME_ZONE = 'Europe/Sofia'

const formRef = ref()
const loading = ref(false)
const saving = ref(false)
const refusal = ref('')
const form = ref({ unp: '', receiptNumber: '', date: '', time: '' })

/** What of the invoice the dialog starts from: a receipt brought before, its notes, its date. */
interface ImportedInvoice {
  notes?: string
  issueDate?: string
  register?: { foreignReceipt?: { unp?: string; receiptNumber?: string; printedAt?: string } }
}

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return
    refusal.value = ''
    form.value = { unp: '', receiptNumber: '', date: '', time: '' }
    const id = props.invoice?.id
    if (!id) return
    loading.value = true
    try {
      const invoice = (await getDocument(id)).invoice as unknown as ImportedInvoice
      const brought = invoice?.register?.foreignReceipt
      if (brought?.unp) {
        form.value = {
          unp: brought.unp,
          receiptNumber: String(brought.receiptNumber ?? ''),
          // As the slip printed it: the day and the time in the shop's zone.
          date: dayInZone(brought.printedAt, SHOP_TIME_ZONE),
          time: timeInZone(brought.printedAt, SHOP_TIME_ZONE),
        }
      } else {
        // The slip was printed the day the invoice was: its date is where the field starts.
        form.value = { unp: unpInNotes(invoice?.notes), receiptNumber: '', date: String(invoice?.issueDate ?? '').slice(0, 10), time: '' }
      }
    } catch {
      // Nothing to start from: the person types it all, and the server says what is wrong.
    } finally {
      loading.value = false
    }
  },
  { immediate: true },
)

const rules = {
  required: (v: string) => !!String(v ?? '').trim() || t('validation.required'),
  unp: (v: string) => UNP_FORMAT.test(String(v ?? '')) || t('cashRegister.foreignReceipt.refused.unp'),
  digits: (v: string) => /^\d{1,10}$/.test(String(v ?? '').trim()) || t('cashRegister.foreignReceipt.refused.number'),
  time: (v: string) => /^\d{2}:\d{2}(:\d{2})?$/.test(String(v ?? '')) || t('validation.required'),
}

async function save() {
  const { valid } = await formRef.value.validate()
  const id = props.invoice?.id
  if (!valid || !id) return
  saving.value = true
  refusal.value = ''
  try {
    await bringForeignReceipt(id, {
      unp: form.value.unp,
      receiptNumber: form.value.receiptNumber.trim(),
      printedAt: `${form.value.date}T${form.value.time}`,
    })
    emit('update:modelValue', false)
    emit('brought')
  } catch (e: any) {
    const data = e?.response?.data
    const key = foreignReceiptRefusalKey(data)
    refusal.value = key
      ? t(key, { invoice: props.invoice?.number || '', document: data?.document || '', device: data?.deviceNumber || '' })
      : data?.message || t('common.operationFailed')
  } finally {
    saving.value = false
  }
}
</script>
