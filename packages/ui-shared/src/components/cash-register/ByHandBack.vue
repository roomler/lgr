<template>
  <v-btn size="x-small" variant="text" class="by-hand-back px-0" data-testid="by-hand-back-open" @click="open = true">{{ $t('cashRegister.byHand.takeBack.button') }}</v-btn>
  <v-dialog v-model="open" max-width="520" :persistent="saving">
    <v-card data-testid="by-hand-back-dialog">
      <v-card-title class="text-wrap">{{ $t('cashRegister.byHand.takeBack.title') }}</v-card-title>
      <v-card-text>{{ $t('cashRegister.byHand.takeBack.text') }}</v-card-text>
      <v-card-actions class="flex-wrap">
        <v-spacer />
        <v-btn variant="text" :disabled="saving" @click="open = false">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="saving" data-testid="by-hand-back-confirm" @click="takeBack">{{ $t('cashRegister.byHand.takeBack.yes') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/** #1712: "printed by hand" was said of the wrong sale: whoever may settle takes it back (`services/biz/cash-register/by-hand-back.ts`). */
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from '../../composables/useHttpClient'
import { useSnackbar } from '../../composables/useSnackbar'
import { receiptRefusalMessage } from '../../cash-register/receipt-refusal'

const props = defineProps<{ orgUrl: string; id: string }>()
const emit = defineEmits<{ done: [] }>()
const { t } = useI18n()
const { showSuccess, showError } = useSnackbar()
const open = ref(false)
const saving = ref(false)

async function takeBack() {
  if (saving.value) return
  saving.value = true
  try {
    await httpClient.post(`${props.orgUrl}/cash-register/documents/${props.id}/settle`, { printed: false, byHandBack: true })
    showSuccess(t('cashRegister.byHand.takeBack.done'))
  } catch (e: unknown) {
    showError(receiptRefusalMessage(t, e, t('common.operationFailed')))
  } finally {
    saving.value = false
    open.value = false
    emit('done')
  }
}
</script>

<style scoped>
.by-hand-back { height: auto !important; min-height: 24px; max-width: 100%; }
.by-hand-back :deep(.v-btn__content) { white-space: normal; text-align: start; }
</style>
