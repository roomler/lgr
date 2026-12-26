<template>
  <div>
    <!-- A till an administrator sent back: asked, taken, ended. One not over can be withdrawn until its turn is given. -->
    <div v-for="a in rollout.backAsks ?? []" :key="a.id" data-testid="rollout-back-ask" :data-state="a.state">
      {{ backAskText(t, a, nameOf) }}
      <v-btn v-if="isAdministrator && a.state !== 'ended'" size="small" variant="text" color="warning" :loading="saving" data-testid="rollout-back-withdraw" @click="withdraw(a)">
        {{ $t('desktops.rollout.back.withdraw') }}
      </v-btn>
    </div>
    <div v-for="p in rollout.backPresses ?? []" :key="p.desktopId" data-testid="rollout-back-press">
      {{ $t('desktops.rollout.back.pressed', { name: nameOf(p.desktopId), time: formatDateTime(p.at), times: p.times }) }}
    </div>
    <div v-for="m in rollout.backNotMade ?? []" :key="m.desktopId" class="text-warning" data-testid="rollout-back-not-made">
      {{ $t('desktops.rollout.back.notMade', { name: nameOf(m.desktopId), to: m.to ?? '—', version: rollout.version, time: formatDateTime(m.at), reason: m.reason ?? '—' }) }}
    </div>

    <v-dialog v-model="releaseShown" max-width="520">
      <v-card data-testid="release-dialog">
        <v-card-title>{{ $t('desktops.rollout.back.releaseTitle', { version: rollout.version }) }}</v-card-title>
        <v-card-text>{{ $t('desktops.rollout.back.releaseWarning', { names: asked.map(a => nameOf(a.desktopId)).join(', '), version: rollout.version }) }}</v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="releaseShown = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'desktops.manage'" color="primary" data-testid="release-confirm" @click="confirmRelease">{{ $t('desktops.rollout.releaseAgain') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { formatDateTime } from 'ui-shared/format'
import { grantOfViewer } from 'ui-shared/nav/page-registry'
import { useAppStore } from '../../store/app.store'
import { backAskText } from './rollout-back'
import type { BackAsk, Rollout } from './rollout.types'

/** FR-20.128: what a rollout's card says of its tills that go back, and what *Release again* does to those an administrator asked. */
const props = defineProps<{ rollout: Rollout; nameOf: (desktopId: string) => string }>()
const emit = defineEmits<{ done: []; release: [] }>()
const { t, te } = useI18n()
const { showSnackbar } = useSnackbar()
const appStore = useAppStore()

const isAdministrator = computed(() => grantOfViewer(sessionViewer()).all === true)
const asked = computed(() => (props.rollout.backAsks ?? []).filter(a => a.state !== 'ended'))
const saving = ref(false)
const releaseShown = ref(false)

/** *Release again*: at once, or, where a till is still asked to go back, once the dialog has said that the ask ends. */
function release() {
  if (asked.value.length) releaseShown.value = true
  else emit('release')
}
function confirmRelease() {
  releaseShown.value = false
  emit('release')
}

async function withdraw(a: BackAsk) {
  if (!isAdministrator.value) return
  saving.value = true
  try {
    await httpClient.post(`${appStore.orgUrl()}/desktops/rollout/tills/${encodeURIComponent(a.desktopId)}/go-back/withdraw`, { id: a.id })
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

defineExpose({ release })
</script>
