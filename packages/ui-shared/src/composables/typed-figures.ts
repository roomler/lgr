import { onBeforeUnmount, ref, shallowReactive } from 'vue'
import { useI18n } from 'vue-i18n'
import { useWayTo } from './way-to-field'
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
  /** The cursor into it, its tab or its folded card opened first. */
  bring: () => void
}

const fields = new Set<TypedText>()
/** Those whose text is no figure now. */
const wrongNow = shallowReactive(new Set<TypedText>())

/** Does a text that is no figure stand in here? What would take its field away asks (a row out of view, `rows-in-view.ts`). */
export const textStandsIn = (el: Element | undefined) => !!el && [...wrongNow].some((f) => el.contains(f.root() ?? null))

/** A field's own part: the text in it that is no figure (empty: none), and whether it is marked for it. */
export function useTypedText(root: () => HTMLElement | null | undefined, enter?: () => void) {
  const text = ref('')
  const marked = ref(false)
  const bring = useWayTo(root)
  const field: TypedText = { text: () => text.value, mark: () => { marked.value = true }, enter, root, bring }
  fields.add(field)
  onBeforeUnmount(() => { fields.delete(field); wrongNow.delete(field) })
  return {
    text,
    marked,
    hold: (typed: string, mark = false) => { text.value = typed; if (mark) marked.value = true; wrongNow.add(field) },
    mark: () => { marked.value = !!text.value },
    clear: () => { text.value = ''; marked.value = false; wrongNow.delete(field) },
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

/** Which figure was none, as it was said last: untrue once that one is read, or gone (#1897). */
let refused: { said: string; field: TypedText } | null = null

/** A figure on the form that its Save does not send (a report's number): it is asked about by its own button alone. */
const APART = '[data-figures-apart]'

export function useFigures() {
  const { t } = useI18n()
  const { showSnackbar, withdraw } = useSnackbar()

  /**
   * Is every figure typed on the page (in the dialog over it, if one is) a figure? If not: which, marked, the cursor in it.
   * `mine`: only of these fields, for what acts on a part of the page, or is about to take that part away (a fold, a switch).
   */
  function figuresRead(mine = (root: HTMLElement) => !root.closest(APART)): boolean {
    const over = [...document.querySelectorAll('.v-dialog.v-overlay--active')].at(-1) ?? document
    const here = [...fields].flatMap((f) => { const root = f.root(); return root && over.contains(root) && mine(root) ? [{ field: f, root }] : [] })
    for (const { field } of here) field.enter?.()
    const wrong = here.filter(({ field }) => field.text())
      .sort((a, b) => (a.root.compareDocumentPosition(b.root) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    if (refused && (wrong.length || !fields.has(refused.field) || !refused.field.text())) {
      withdraw(refused.said)
      refused = null
    }
    if (!wrong.length) return true
    for (const { field } of wrong) field.mark()
    const [first] = wrong
    const { line, field } = placeOf(first.root)
    const said = t('typedFigure.notRun', { where: line ? t('typedFigure.onLine', { line, field }) : field, text: first.field.text() })
    refused = { said, field: first.field }
    showSnackbar(said, 'warning', 8000)
    first.field.bring()
    return false
  }

  /** The same of the fields kept apart from the form's own (`data-figures-apart`), for the button that sends them. */
  const apartRead = () => figuresRead((root) => !!root.closest(APART))

  /**
   * For a switch that takes its fields off the form (`@click.capture` around it): over a text that is no figure it stays as
   * it is. Gone with its field, the text went without a word, and the 3 of „3,,50" was saved.
   */
  function staysOver(e: Event, under: string) {
    if (figuresRead((root) => !!root.closest(under))) return
    // Before the switch hears of it: a box ticked by the browser and not by its form shows one thing and says another.
    e.preventDefault()
    e.stopPropagation()
  }

  return { figuresRead, apartRead, staysOver }
}
