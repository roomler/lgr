<template>
  <router-view />
  <v-snackbar
    v-model="snackbar.visible"
    :color="snackbar.color"
    :timeout="snackbar.timeout"
    location="bottom right"
  >
    {{ snackbar.message }}
    <template #actions>
      <v-btn variant="text" @click="hideSnackbar">{{ $t('shell.common.close') }}</v-btn>
    </template>
  </v-snackbar>
  <!-- B56 (#1287): the notice of an install in its turn, with Not now. -->
  <v-dialog :model-value="!!notice" persistent max-width="440" data-notice="update">
    <v-card v-if="notice">
      <v-card-title>{{ $t(notice.start ? 'shell.notice.startTitle' : notice.back ? 'shell.notice.backTitle' : 'shell.notice.title') }}</v-card-title>
      <v-card-text>{{ $t(notice.start ? 'shell.notice.startBody' : notice.back ? 'shell.notice.backBody' : 'shell.notice.body', { version: notice.version, seconds: left }) }}</v-card-text>
      <!-- FR-20.131: at the shell's start the till is not open yet, so there is nothing to put off. -->
      <v-card-actions v-if="!notice.start">
        <v-spacer />
        <v-btn variant="flat" color="primary" data-action="not-now" @click="notNow">{{ $t('shell.notice.notNow') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { onViewRequested, reportReady, takePendingDeepLink, takePendingView, getSettings, onUpdateNotice, updateNotice, updateNotNow } from './shell'
import type { UpdateNotice } from './shell'
import { resolveLocale } from './plugins/i18n'
import { useShellState } from './composables/useShellState'

const { snackbar, hideSnackbar } = useSnackbar()
const router = useRouter()
const { locale } = useI18n()
const { pendingDeepLink } = useShellState()

// B56: the notice counts down its seconds; *Not now* puts the install off.
const notice = ref<UpdateNotice | null>(null)
const left = ref(0)
let tick: ReturnType<typeof setInterval> | undefined
function showNotice(n: UpdateNotice) {
  notice.value = n
  left.value = n.seconds
  clearInterval(tick)
  tick = setInterval(() => {
    left.value = Math.max(0, left.value - 1)
  }, 1000)
}
function hideNotice() {
  notice.value = null
  clearInterval(tick)
}
async function notNow() {
  try {
    await updateNotNow()
  } catch {
    /* an older shell, with no Not now: the notice runs out, as it would have */
  }
  hideNotice()
}

onMounted(async () => {
  // ⚠ First, and before anything that could fail: this line in the log is what distinguishes
  // "the page never rendered" from "the app never started" (FR-14.10), and a blank window looks
  // identical either way to whoever reports it.
  await reportReady()

  onUpdateNotice(showNotice, hideNotice)
  try {
    const up = await updateNotice()
    if (up) showNotice({ ...up, seconds: 10 })
  } catch {
    /* an older shell has no notice to show */
  }

  // ⚠ The stored choice wins; an empty `locale` means follow the OS, which the i18n instance
  // already did at construction. Doing this here rather than in `main.ts` keeps the mount
  // synchronous — reading settings is IPC, and a window that renders nothing until Rust
  // answers is the blank window FR-14.10 exists to tell apart from a crash.
  try {
    const cfg = await getSettings()
    if (cfg) locale.value = resolveLocale(cfg.locale)
  } catch {
    /* no shell, or an older one: the OS locale stands */
  }

  // A `--view=` argument or a tray item picked a view before this page existed (FR-14.5).
  const pending = await takePendingView()
  if (pending) await router.push({ name: pending }).catch(() => {})

  // The tray and second-instance launches push views while it runs.
  onViewRequested(view => {
    router.push({ name: view }).catch(() => {})
  })

  // ⚠ A deep link is CONSUMED here and acted on nowhere. `enroll` must ask for confirmation
  // (FR-14.12), and the view that asks is Onboarding — so the payload is parked for it rather
  // than dropped. Rust hands the link over only once, which is why exactly one place may call
  // the command.
  const link = await takePendingDeepLink()
  if (link) {
    pendingDeepLink.value = link
    const isEnroll = /^lgr:\/\/enroll\b/i.test(link) || /^lgr:\/{0,2}enroll\b/i.test(link)
    if (isEnroll) await router.push({ name: 'onboarding' }).catch(() => {})
  }
})
</script>
