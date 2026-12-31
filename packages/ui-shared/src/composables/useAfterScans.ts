import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { leaveAnswered, waitsToBeSent } from './leave-first'
import { codesMissed, scansSettled } from './pending-scans'
import { pricesSettled } from './price-lookups'
import { useFigures } from './typed-figures'
import { useSnackbar } from './useSnackbar'

/**
 * FR-33.21 (#1833): what is pressed while a scanned code waits for its answer (Save, Confirm, Print) runs once the code has
 * its line. It does not run, and says so, when the code got none: the document would go without the article. With no code
 * waiting it runs in the very click. One at a time: a second press while the first waits is nothing.
 *
 * Nor does it run over a text that is no figure (#1882), nor before a price that was asked for (#1895), unless it is
 * `anyway`: a delete saves nothing. The figures first: what stands in a field may be the price, or ask for one.
 *
 * Left meanwhile, it does not run: the form is under Pending Changes, and the person is told (#1898, `leave-first.ts`).
 *
 * `noScan`: what is said when a code got no line; the till has no message over its lines to send the cashier to.
 */
export function useAfterScans(noScan = 'lineScan.notRun') {
  const { t } = useI18n()
  const { showFirst } = useSnackbar()
  const { figuresRead } = useFigures()
  /** What waits now, by its id: its button turns. */
  const held = ref<string | null>(null)
  let gone = false
  onBeforeUnmount(() => { gone = true })

  function afterScans(action: () => void, id = 'save', anyway = false, missed = codesMissed()) {
    if (held.value) return
    const after = (waits: Promise<boolean>, go: () => void, notRun: string) => {
      held.value = id
      let left = false
      const sent = waitsToBeSent((kept) => {
        left = true
        held.value = null
        if (kept) showFirst(t('pendingChanges.notSaved'), 'warning', 8000)
      })
      void waits.then(async (came) => {
        await leaveAnswered()
        sent()
        if (left || gone) return
        held.value = null
        // One read while a price was waited for, and answered before it came, is missed too.
        if (came && codesMissed() === missed) go()
        else showFirst(t(came ? noScan : notRun), 'warning', 8000)
      })
    }
    const priced = () => {
      if (anyway) return action()
      if (!figuresRead()) return
      const prices = pricesSettled()
      // From the start again: a code may have been read, or a figure typed, during the wait.
      if (prices) after(prices, () => afterScans(action, id, false, missed), 'linePrice.notRun')
      else action()
    }
    const scans = scansSettled()
    if (scans) after(scans, priced, noScan)
    else priced()
  }

  return { held, afterScans }
}
