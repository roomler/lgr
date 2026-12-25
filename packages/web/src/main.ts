import { createApp } from 'vue'
import App from './App.vue'
import { getI18n, registerPlugins, whenI18nReady } from 'ui-shared/plugins'
import { sayRefusalsIn } from 'ui-shared/composables/refusal-words'
import { router } from './router'
import { installChunkRecovery, watchBuild } from './stale'
import { startTillWord } from 'ui-shared/cash-register/till-word'
import { orgZoneKnown } from 'ui-shared/composables/useOrgDay'

// FR-24.10: the one SPA — the portal and every module, one Vue app, one router, one Pinia, one bridge.
const app = createApp(App)
registerPlugins(app, { router })
// #1628: before any request answers, so no refusal is said in the server's English.
sayRefusalsIn(getI18n(), whenI18nReady())
watchBuild()
installChunkRecovery(router)
// #1286: in a till's window the page says at its load that it holds nothing, whatever it opens on and signed in or
// not, so the hub never takes an idle till for one whose page is from before this version.
startTillWord()
// #1402: a tab whose stored org names no zone (stored before the sign-in answer carried it) asks `/auth/me` first,
// bounded, so a form opened as the page loads defaults to the org's day, not Bulgarian time's.
void Promise.all([whenI18nReady(), orgZoneKnown()]).then(() => {
  app.mount('#app')
  // FR-24.14: the entry loaded; index.html's bounded retry starts over on the next failure.
  try { sessionStorage.removeItem('lgr_boot_retry') } catch { /* nothing was counted there either */ }
})
