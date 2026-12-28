<template>
  <v-dialog v-model="open" max-width="560" persistent>
    <v-card data-testid="printer-gate-question">
      <v-card-title class="text-wrap">{{ $t('settings.cashRegister.gateQuestion.title') }}</v-card-title>
      <v-card-text>
        <p>{{ $t('settings.cashRegister.gateQuestion.text') }}</p>
        <p class="mt-3 text-medium-emphasis">{{ $t(mayChange ? 'settings.cashRegister.gateQuestion.also' : 'settings.cashRegister.gateQuestion.who') }}</p>
      </v-card-text>
      <v-card-actions class="flex-wrap">
        <v-spacer />
        <v-btn variant="text" :disabled="saving" data-testid="printer-gate-keep" @click="done">{{ $t(mayChange ? 'settings.cashRegister.gateQuestion.keep' : 'common.close') }}</v-btn>
        <v-btn v-if="mayChange" color="primary" variant="flat" :loading="saving" data-testid="printer-gate-require" @click="requirePrinter">{{ $t('settings.cashRegister.gateQuestion.require') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/**
 * #1712: an org starts with sales allowed without a printer, for it has none. Once its first fiscal device is registered,
 * a sale made while that device is away has no receipt, so whoever registers it is asked whether that is still meant.
 * Nothing changes until they answer, and the setting stays in Settings → Organization → Cash register.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { can } from 'config/access'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { grantOfViewer } from 'ui-shared/nav/page-registry'
import { useAppStore } from '../../store/app.store'
import { listFiscalDevices, requirePrinterForSales } from '../../api/fiscal-devices'

const { t } = useI18n()
const { showSuccess, showError } = useSnackbar()
const appStore = useAppStore()

const open = ref(false)
const saving = ref(false)
const mayChange = computed(() => can(grantOfViewer(sessionViewer()), 'org-settings.edit'))
let answered: (() => void) | null = null

/** Asks after a device was registered, if it is the org's first active one and the setting is off. Goes on when it is answered. */
async function askAfterFirst(): Promise<void> {
  // Unset reads as on.
  if (appStore.currentOrg?.settings?.cashRegister?.requireConnectedDevice !== false) return
  try {
    if ((await listFiscalDevices({ isActive: 'true', size: 1 })).total !== 1) return
  } catch { return } // The device is registered either way, and the setting can be changed any time.
  open.value = true
  await new Promise<void>(resolve => { answered = resolve })
}

function done() {
  open.value = false
  answered?.()
  answered = null
}

async function requirePrinter() {
  saving.value = true
  try {
    await requirePrinterForSales()
    // The till reads it from the tab's org.
    const org = appStore.currentOrg
    if (org) org.settings = { ...org.settings, cashRegister: { ...org.settings?.cashRegister, requireConnectedDevice: true } }
    showSuccess(t('common.savedSuccessfully'))
    done()
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    saving.value = false
  }
}

defineExpose({ askAfterFirst })
</script>
