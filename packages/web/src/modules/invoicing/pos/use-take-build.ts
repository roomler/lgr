import { onMounted, onUnmounted, ref } from 'vue'
import { bridgeForReload } from 'ui-shared/composables/useFiscalBridge'
import { newIdempotencyKey } from 'ui-shared/composables/idempotency'
import { hasUnsavedWork } from 'ui-shared/session/switch-guards'
import { otherBuild, pageBuild, pageServedNow, reloadNow, requestsUnderWay, servedNow } from '../../../stale'
import { askPageReload, givePageReloadBack, listFiscalDevices } from '../api/fiscal-devices'
import { createMissedScans } from './missed-scans'
import { ANSWER_MS, createBuildTaker, mayLoad, withLoad, type Load, type TakeBuildEnv } from './take-build'

/** The loads this tab has made by itself (`Load`). Kept across the load, and gone with the tab. */
const TAKEN_KEY = 'lgr_builds_taken'
/** The tab that last loaded by itself, and when: shared by the tabs of this browser. */
const LOADING_KEY = 'lgr_build_load'
const OTHER_TAB_MS = 30_000

const taken = (): Load[] => JSON.parse(sessionStorage.getItem(TAKEN_KEY) || '[]')

/** An open dialog, menu or picker, the shell's own among them. The shell's offer of the new build is a snackbar, always open. */
const overlayOpen = () => !!document.querySelector('.v-overlay--active:not(.v-snackbar):not(.v-tooltip)')

/** The answer within the page's own 10 seconds, or `unknown`: the client sets no deadline of its own. */
async function answered<T>(ask: (signal: AbortSignal) => Promise<T>, refused: T, unknown: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const gone = new AbortController()
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => { gone.abort(); resolve(unknown) }, ANSWER_MS) })
  const said = ask(gone.signal).catch((e: any) => {
    const code = e?.response?.status
    return code >= 400 && code < 500 && code !== 408 ? refused : unknown
  })
  try {
    return await Promise.race([said, late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * FR-20.129: the sale page takes the build served between two sales (`take-build.ts` decides when). `inHand`: what the
 * page holds. `leaving`: right before the load. `scansMissed`: something was scanned while a load by itself was under way, and it is in
 * no cart (`missed-scans.ts`); the page says so until the cashier has read it.
 */
export function useTakeBuild(page: { inHand: () => boolean; leaving: () => void }) {
  const takingBuild = ref(false)
  const scansMissed = ref(false)
  const missed = createMissedScans({
    // Asked for at each use: a browser that blocks storage throws at the name itself.
    storage: { getItem: k => sessionStorage.getItem(k), setItem: (k, v) => sessionStorage.setItem(k, v), removeItem: k => sessionStorage.removeItem(k) },
    wall: () => Date.now(),
    listen: on => window.addEventListener('keydown', on, true),
    unlisten: on => window.removeEventListener('keydown', on, true),
  })
  /** What a load by itself missed, once this page takes scans again: after that load, or when it was called off. */
  function takesScans(): { loaded: boolean } {
    // The page's own first lines listened until now (`web/index.html`).
    const early = (window as { lgrMissedScan?: (e: KeyboardEvent) => void }).lgrMissedScan
    if (early) window.removeEventListener('keydown', early, true)
    const said = missed.end()
    if (said.missed) scansMissed.value = true
    return said
  }
  let deviceId = ''

  const env: TakeBuildEnv = {
    now: () => performance.now(),
    wall: () => Date.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    other: otherBuild,
    servedNow,
    pageServedNow,
    inHand: () => page.inHand() || hasUnsavedWork() || overlayOpen(),
    loading: () => requestsUnderWay() > 0,
    bridge: bridgeForReload,
    name: newIdempotencyKey,
    async ask(name) {
      const number = bridgeForReload.deviceNumber()
      const tab = bridgeForReload.page()
      // Nothing is asked yet, so whatever fails here is a no.
      const devices = await answered(signal => listFiscalDevices({ size: 0, isActive: 'true' }, signal).then(r => r.fiscalDevices), [], [])
      deviceId = devices.find(d => d.deviceNumber === number)?._id ?? ''
      if (!deviceId || !tab) return 'no'
      return answered<'yes' | 'no' | 'unknown'>(
        signal => askPageReload(deviceId, { name, page: tab }, signal).then(a => (a?.answer === 'yes' && a.name === name ? 'yes' : a?.answer === 'no' ? 'no' : 'unknown')),
        'no', 'unknown',
      )
    },
    giveBack: name => answered<'heard' | 'refused' | 'unknown'>(
      signal => givePageReloadBack(deviceId, name, signal).then(a => (a?.ack === true ? 'heard' : 'unknown')),
      'refused', 'unknown',
    ),
    spent(build) {
      try { return !mayLoad(taken(), pageBuild(), build, Date.now()) } catch { return true }
    },
    spend(build) {
      try {
        sessionStorage.setItem(TAKEN_KEY, JSON.stringify(withLoad(taken(), pageBuild(), build, Date.now())))
        localStorage.setItem(LOADING_KEY, JSON.stringify({ tab: bridgeForReload.page(), at: Date.now() }))
        return !mayLoad(taken(), pageBuild(), build, Date.now())
      } catch {
        return false // nowhere to count it, so no way to know this is the first
      }
    },
    alone() {
      try {
        const last = JSON.parse(localStorage.getItem(LOADING_KEY) || 'null')
        return !last || last.tab === bridgeForReload.page() || Math.abs(Date.now() - last.at) >= OTHER_TAB_MS
      } catch {
        return false
      }
    },
    going(is) {
      takingBuild.value = is
      if (!is) return void takesScans()
      missed.begin(scansMissed.value)
      try { page.leaving() } catch { /* the last sale is not kept: its document is */ }
    },
    reload: reloadNow,
    callOff: () => window.stop(),
  }

  const taker = createBuildTaker(env)
  let timer: ReturnType<typeof setInterval> | undefined
  let left = false
  onMounted(() => {
    window.addEventListener('keydown', taker.touched, true)
    window.addEventListener('pointerdown', taker.touched, true)
    timer = setInterval(() => {
      taker.tick()
      if (left && !taker.owes()) clearInterval(timer)
    }, 1_000)
  })
  onUnmounted(() => {
    window.removeEventListener('keydown', taker.touched, true)
    window.removeEventListener('pointerdown', taker.touched, true)
    left = true
    taker.leave()
  })
  return { takingBuild, saleDone: taker.saleDone, scansMissed, takesScans, scanMissed: missed.note }
}
