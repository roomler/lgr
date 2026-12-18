import { createApp } from 'vue'
import App from './App.vue'
import { registerPlugins, whenI18nReady } from 'ui-shared/plugins'
import { router } from './router'
import { installChunkRecovery, watchBuild } from './stale'
import { startTillWord } from 'ui-shared/cash-register/till-word'

// FR-24.10: the one SPA — the portal and every module, one Vue app, one router, one Pinia, one bridge.
const app = createApp(App)
registerPlugins(app, { router })
watchBuild()
installChunkRecovery(router)
// #1286: in a till's window the page says at its load that it holds nothing, whatever it opens on and signed in or
// not, so the hub never takes an idle till for one whose page is from before this version.
startTillWord()
void whenI18nReady().then(() => {
  app.mount('#app')
  // FR-24.14: the entry loaded; index.html's bounded retry starts over on the next failure.
  try { sessionStorage.removeItem('lgr_boot_retry') } catch { /* nothing was counted there either */ }
})
