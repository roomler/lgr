<template>
  <v-dialog v-model="shown" max-width="520">
    <v-card data-testid="go-back-dialog">
      <v-card-title>{{ $t('desktops.rollout.back.title', { name: till?.name }) }}</v-card-title>
      <v-card-text>
        <!-- Says what happens, as the revoke dialog does. -->
        <v-alert type="warning" variant="tonal" density="comfortable" class="mb-3">
          {{ $t('desktops.rollout.back.warning', { from: till?.appVersion, to: till?.wayBackTo }) }}
        </v-alert>
        <v-text-field
          v-model="reason"
          :label="$t('desktops.rollout.endTurnReason')"
          maxlength="500"
          density="compact"
          variant="outlined"
          hide-details
          data-testid="go-back-reason"
        />
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="shown = false">{{ $t('common.cancel') }}</v-btn>
        <v-btn v-if="isAdministrator" color="error" :disabled="!reason.trim()" :loading="saving" data-testid="go-back-confirm" @click="send">
          {{ $t('desktops.rollout.back.action', { version: till?.wayBackTo }) }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { grantOfViewer } from 'ui-shared/nav/page-registry'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { useAppStore } from '../../store/app.store'
import type { Desktop } from '../../store/desktop.store'

/** FR-20.128: an Administrator sends a till back to the version it keeps. The server refuses anyone else (`…/go-back`). */
const emit = defineEmits<{ done: [] }>()
const { t, te } = useI18n()
const { showSnackbar } = useSnackbar()
const appStore = useAppStore()

/** Every capability, read live: a role taken away while the dialog is open takes the button with it. */
const isAdministrator = computed(() => grantOfViewer(sessionViewer()).all === true)
const shown = ref(false)
const saving = ref(false)
const reason = ref('')
const till = ref<Desktop | null>(null)

function open(item: Desktop) {
  // As the page showed it: the version named to the server is the one the person read.
  till.value = { ...item }
  reason.value = ''
  shown.value = true
}

async function send() {
  if (!isAdministrator.value || !till.value || !reason.value.trim()) return
  saving.value = true
  try {
    await httpClient.post(`${appStore.orgUrl()}/desktops/rollout/tills/${encodeURIComponent(till.value.id)}/go-back`, { version: till.value.appVersion, reason: reason.value.trim() })
    shown.value = false
    showSnackbar(t('desktops.rollout.done'), 'success', 3000)
  } catch (e: any) {
    const said = e?.response?.data
    const key = `desktops.rollout.refusal.${said?.code}`
    if (e?.response?.status < 500) showSnackbar(said?.code && te(key) ? t(key) : said?.message ?? t('desktops.rollout.refused'), 'error', 6000)
  } finally {
    saving.value = false
  }
  emit('done')
}

defineExpose({ open })
</script>
