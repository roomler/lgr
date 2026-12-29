import type { ComputedRef, Ref } from 'vue'

/**
 * #1808: what is on a movement's page is what its actions act on (Print, the bill, the invoice, Revert). A draft's unsaved
 * edit, or a completed movement's partner changed on its page, is saved first, and the page stays. Refused, or waiting for
 * the person's choice, the action does not run.
 */
export function useStoredFirst(page: {
  unsaved: ComputedRef<boolean>
  saving: Ref<boolean>
  isDraft: () => boolean
  partyMoved: () => boolean
  /** The draft may be saved as it is: its fields are valid, and the person was asked what has to be asked. */
  fits: () => Promise<boolean>
  /** False: not written, the page says why. */
  saveDraft: () => Promise<unknown>
  putParty: () => Promise<void>
  reload: () => Promise<boolean>
  succeeded: () => void
  failed: (e: unknown) => Promise<void>
}) {
  async function save(): Promise<boolean> {
    const draft = page.isDraft()
    // A completed movement takes its partner alone: anything else on it is its own edit, saved by its own button.
    if (!draft && !page.partyMoved()) return true
    if (draft && !(await page.fits())) return false
    page.saving.value = true
    try {
      if (draft && !(await page.saveDraft())) return false
      if (!draft) await page.putParty()
      page.succeeded()
      return await page.reload()
    } catch (e) {
      await page.failed(e)
      return false
    } finally {
      page.saving.value = false
    }
  }

  return async function onStored(act: () => unknown): Promise<void> {
    if (page.saving.value) return
    if (page.unsaved.value && !(await save())) return
    await act()
  }
}
