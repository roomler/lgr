import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { scansSettled } from './pending-scans'
import { useSnackbar } from './useSnackbar'

/**
 * FR-33.21 (#1833): what is pressed while a scanned code waits for its answer (Save, Confirm, Print) runs once the code has
 * its line. It does not run, and says so, when the code got none: the document would go without the article. With no code
 * waiting it runs in the very click. One at a time: a second press while the first waits is nothing.
 */
export function useAfterScans() {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  /** What waits now, by its id: its button turns. */
  const held = ref<string | null>(null)
  let gone = false
  onBeforeUnmount(() => { gone = true })

  function afterScans(run: () => void, id = 'save') {
    if (held.value) return
    const waits = scansSettled()
    if (!waits) return run()
    held.value = id
    void waits.then((taken) => {
      held.value = null
      if (gone) return
      if (taken) run()
      else showSnackbar(t('lineScan.notRun'), 'warning', 8000)
    })
  }

  return { held, afterScans }
}
