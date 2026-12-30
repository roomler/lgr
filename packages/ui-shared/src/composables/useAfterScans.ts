import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { scansSettled } from './pending-scans'
import { useFigures } from './typed-figures'
import { useSnackbar } from './useSnackbar'

/**
 * FR-33.21 (#1833): what is pressed while a scanned code waits for its answer (Save, Confirm, Print) runs once the code has
 * its line. It does not run, and says so, when the code got none: the document would go without the article. With no code
 * waiting it runs in the very click. One at a time: a second press while the first waits is nothing.
 *
 * Nor does it run over a text that is no figure (#1882), unless it is `anyway`: a delete saves nothing.
 */
export function useAfterScans() {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const { figuresRead } = useFigures()
  /** What waits now, by its id: its button turns. */
  const held = ref<string | null>(null)
  let gone = false
  onBeforeUnmount(() => { gone = true })

  function afterScans(action: () => void, id = 'save', anyway = false) {
    if (held.value) return
    const run = () => { if (anyway || figuresRead()) action() }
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
