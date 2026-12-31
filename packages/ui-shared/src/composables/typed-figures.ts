import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSnackbar } from './useSnackbar'

/**
 * #1882: what a person typed into a figure's field and is no figure („3,,50"). The old value came back over it, and the
 * document was saved with that. So the text stays, the field is marked once it is left, and what acts on the form (Save,
 * Confirm, Pay) does not run: it names the line and the field, and puts the cursor there (`useFigures`).
 *
 * Told by the page, as `pending-scans.ts` and for its reason: the form's actions are above the lines or beside them.
 */
interface TypedText {
  text: () => string
  mark: () => void
  /** Takes what is typed and not yet entered: a list takes its text when it is left, and Ctrl+S leaves nothing. */
  enter?: () => void
  root: () => HTMLElement | null | undefined
}

const fields = new Set<TypedText>()

/** A field's own part: the text in it that is no figure (empty: none), and whether it is marked for it. */
export function useTypedText(root: () => HTMLElement | null | undefined, enter?: () => void) {
  const text = ref('')
  const marked = ref(false)
  const field: TypedText = { text: () => text.value, mark: () => { marked.value = true }, enter, root }
  fields.add(field)
  onBeforeUnmount(() => { fields.delete(field) })
  return {
    text,
    marked,
    hold: (typed: string, mark = false) => { text.value = typed; if (mark) marked.value = true },
    mark: () => { marked.value = !!text.value },
    clear: () => { text.value = ''; marked.value = false },
  }
}

const words = (el: Element | null | undefined) => el?.textContent?.trim().replace(/\s+/g, ' ') ?? ''

/** The line's number and the field's name, as the page shows them; none outside a list of lines. */
export function placeOf(root: HTMLElement): { line: string; field: string } {
  const cell = root.closest('td')
  const row = root.closest('tr, .v-list-item')
  const named = root.querySelector('input')?.getAttribute('aria-label') || words(root.querySelector('.v-label'))
  const head = cell && row ? row.closest('table')?.querySelectorAll('thead tr:last-child > th')[[...row.children].indexOf(cell)] : null
  let line = words(row?.querySelector('.line-no, [data-testid="count-line-no"]'))
  if (row && !line) {
    const rows = [...(row.parentElement?.children ?? [])].filter((r) => r.matches('tr, .v-list-item'))
    // A tree's rows are its lines and what hangs under them: a line is the one with an article's field.
    const articles = rows.filter((r) => r.querySelector('[data-testid="product-field"]'))
    line = String((articles.includes(row) ? articles : rows).indexOf(row) + 1)
  }
  return { line, field: named || words(head) }
}

/** Which figure was none, as it was said last: untrue once every figure is read (#1897). */
let refused = ''

export function useFigures() {
  const { t } = useI18n()
  const { showSnackbar, withdraw } = useSnackbar()

  /** Is every figure typed on the page (in the dialog over it, if one is) a figure? If not: which, marked, the cursor in it. */
  function figuresRead(): boolean {
    const over = [...document.querySelectorAll('.v-dialog.v-overlay--active')].at(-1) ?? document
    const here = [...fields].flatMap((f) => { const root = f.root(); return root && over.contains(root) ? [{ ...f, root }] : [] })
    for (const f of here) f.enter?.()
    const wrong = here.filter((f) => f.text())
      .sort((a, b) => (a.root.compareDocumentPosition(b.root) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    if (refused) withdraw(refused)
    refused = ''
    if (!wrong.length) return true
    for (const f of wrong) f.mark()
    const { line, field } = placeOf(wrong[0].root)
    refused = t('typedFigure.notRun', { where: line ? t('typedFigure.onLine', { line, field }) : field, text: wrong[0].text() })
    showSnackbar(refused, 'warning', 8000)
    wrong[0].root.querySelector('input')?.focus()
    return false
  }

  return { figuresRead }
}
