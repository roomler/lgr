import { nextTick } from 'vue'

/**
 * The check of a form that has lines (#1802): every field of a `<v-form>` is asked, as the form's own `validate()` asks
 * them, but all at once.
 *
 * Vuetify's `validate()` waits for one field before it asks the next, and its watcher reads EVERY field of the form
 * again after each one: a document of 300 lines froze the page for ten seconds between the press of Save and the
 * request. Asked together, the fields answer together, and the watcher reads the form a few times in all.
 *
 * Only what `VForm` exposes is used (`items`, each with its `validate()`), so nothing of the library is replaced: every
 * field runs its own rules, shows its own message, and the form's `isValid` and `errors` follow by its own watcher.
 * `unit/check-form.test.ts` counts the reads against the library itself, and fails on a form with lines that
 * calls `validate()` on its own.
 */

/** What of a mounted `<v-form>` is used here. */
export interface CheckableForm {
  items: { id: number | string; validate: () => Promise<string[]> }[]
}

/** What the form's own `validate()` answers: whether every field is right, and each wrong one with its messages, in the form's order. */
export interface FormCheck {
  valid: boolean
  errors: { id: number | string; errorMessages: string[] }[]
}

export async function checkForm(form: CheckableForm): Promise<FormCheck> {
  // A value that code set just before the check has not reached its field yet, and the field would answer for the old one.
  await nextTick()
  const asked = await Promise.all(form.items.map(async ({ id, validate }) => ({ id, errorMessages: await validate() })))
  const errors = asked.filter(field => field.errorMessages.length > 0)
  return { valid: errors.length === 0, errors }
}
