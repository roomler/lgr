<template>
  <div>
    <!-- FR-20.70 (P3-7f): the copy made equal to the server again, after it lost the record of its changes. -->
    <div v-if="mirror.reconcile" class="text-body-2 mt-3" data-test="mirror-reconcile">
      <template v-if="mirror.reconcile.doneAt">{{ $t(mirror.reconcile.byHand ? 'servers.reconcile.doneByHand' : 'servers.reconcile.done', { name: name, when: fmtDate(mirror.reconcile.doneAt), count: mirror.reconcile.deleted }) }}</template>
      <template v-else>{{ $t(mirror.reconcile.byHand ? 'servers.reconcile.runningByHand' : 'servers.reconcile.running', { name: name, since: fmtDate(mirror.reconcile.since) }) }}</template>
      <div v-if="mirror.reconcile.kept.length" class="text-warning mt-1" data-test="mirror-reconcile-kept">
        {{ $t('servers.reconcile.kept', { count: mirror.reconcile.kept.length, numbers: mirror.reconcile.kept.slice(0, 10).map(k => k.number).join(', ') }) }}
      </div>
    </div>
    <!-- B32: the same reconcile, asked for by the org's administrator. -->
    <div v-if="mirror.ask" class="text-body-2 mt-3" data-test="mirror-reconcile-ask">
      <v-progress-linear v-if="underWay" indeterminate color="primary" class="mb-2" data-test="mirror-reconcile-progress" />
      <div v-if="mirror.ask.askedAt" data-test="mirror-reconcile-asked">{{ $t(mirror.ask.lapsed ? 'servers.reconcile.lapsed' : 'servers.reconcile.asked', { name: name, when: fmtDate(mirror.ask.askedAt) }) }}</div>
      <template v-if="mirror.ask.can">
        <p class="text-medium-emphasis mb-2">{{ $t('servers.reconcile.hint', { name: name }) }}</p>
        <v-btn v-cap="'servers.manage'" size="small" color="primary" variant="tonal" prepend-icon="mdi-sync" :loading="busy" data-test="mirror-reconcile-start" @click="ask">{{ $t('servers.reconcile.ask') }}</v-btn>
      </template>
      <span v-else-if="mirror.ask.why && te(`servers.reconcile.why.${mirror.ask.why}`)" class="text-medium-emphasis" data-test="mirror-reconcile-why">{{ $t(`servers.reconcile.why.${mirror.ask.why}`) }}</span>
    </div>
    <!-- B32: the files no record names any more, which lgrai.app counts, and removes only once it is told to. -->
    <div v-if="mirror.sweep && (mirror.sweep.unnamed || mirror.sweep.lastRemoved || mirror.sweep.held.length)" class="text-body-2 mt-3" data-test="mirror-sweep">
      <template v-if="mirror.sweep.unnamed">
        {{ $t('servers.reconcile.sweep.unnamed', { count: mirror.sweep.unnamed, mb: megabytes(mirror.sweep.unnamedBytes) }) }}
        <template v-if="mirror.sweep.mode === 'report' || !mirror.sweep.held.length">{{ $t(`servers.reconcile.sweep.${mirror.sweep.mode}`, { days: mirror.sweep.graceDays }) }}</template>
      </template>
      <div v-if="mirror.sweep.held.length" data-test="mirror-sweep-held">
        {{ $t('servers.reconcile.sweep.held', { when: fmtDate(mirror.sweep.at) }) }}
        {{ mirror.sweep.held.map(h => $t(`servers.reconcile.sweep.why.${h}`)).join(' ') }}
      </div>
      <div v-if="mirror.sweep.lastRemoved">{{ $t('servers.reconcile.sweep.removed', { count: mirror.sweep.lastRemoved.files, mb: megabytes(mirror.sweep.lastRemoved.bytes), when: fmtDate(mirror.sweep.lastRemoved.at) }) }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * FR-20.70, B32 (#1101): lgrai.app's copy of an org whose home is one of its servers, on the Servers page: made equal
 * to the server again, by itself after lost history or because an administrator asks here, and the files no record names.
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { formatDateTime } from 'ui-shared/format'
import type { MirrorFiles } from './servers.types'

const props = defineProps<{ mirror: MirrorFiles; name: string; url: string }>()
const emit = defineEmits<{ read: [mirror: MirrorFiles] }>()
const { t, te } = useI18n()
const { showSnackbar } = useSnackbar()

const fmtDate = (v?: string | null) => (v ? formatDateTime(v) : '—')
const megabytes = (n: number) => (n / 2 ** 20).toFixed(1)
/** Asked for and not started, or running: read again until it ends. */
const underWay = computed(() => (!!props.mirror.reconcile && !props.mirror.reconcile.doneAt) || (!!props.mirror.ask?.askedAt && !props.mirror.ask.lapsed))

let timer: ReturnType<typeof setTimeout> | null = null
let left = false
const again = () => {
  if (timer) clearTimeout(timer)
  timer = underWay.value && !left ? setTimeout(poll, 5000) : null
}
async function read() {
  const m = (await httpClient.get(props.url)).data.mirror
  if (!left) emit('read', m)
}
async function poll() {
  try {
    await read()
  } catch {
    // No connection just now: the card stays as it is, and is read again.
    again()
  }
}
watch(() => props.mirror, again, { immediate: true })
onUnmounted(() => { left = true; again() })

const busy = ref(false)
async function ask() {
  busy.value = true
  try {
    emit('read', (await httpClient.post(`${props.url}/reconcile`)).data.mirror)
    showSnackbar(t('servers.reconcile.started'), 'success')
  } catch {
    // The client shows the refusal in words; the card then says what stands in the way.
    await poll()
  } finally {
    busy.value = false
  }
}
</script>
