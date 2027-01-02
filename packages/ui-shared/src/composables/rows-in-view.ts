import { nextTick, shallowReactive, shallowRef } from 'vue'
import { rowKey } from './row-key'

/**
 * #1833: a long document draws the fields of the rows in view only. A sale of 700 lines had 2,800 fields: it opened in
 * 12 s, held 725 MB, and each key took 0.8 s.
 *
 * Every line keeps its `<tr>`, so its number, the page's own find (Ctrl+F), printing, the scroll bar and whoever takes a
 * row by its place read all of them. A row out of view is its text (`drawn` false) and becomes fields as it comes near.
 *
 * Drawn, wherever it is:
 *   - every row of a document of up to `DRAWN_WHOLE_UP_TO` lines, as before;
 *   - the row the person is in (`touched`): scrolled away, it keeps the cursor, an open menu and what is typed;
 *   - the row they leave, until its field has told what was typed in it: ⚠ a press on a far row comes before the field is
 *     left, and a price typed and not entered went with its row, unsaid;
 *   - the row the keyboard goes to (`drawRow`), before the cursor is put there;
 *   - an `unfinished` row: ⚠ a field that ASKS for something (a line's price) asks only while it is drawn, so a row must
 *     not turn into text before its answer came, or the document's total would wait for the person to scroll. Nor while a
 *     field holds a text that is no figure (#1882): gone with the row, „3,,50" was saved as 3.
 */
export const DRAWN_WHOLE_UP_TO = 60
/** Rows this near the screen are drawn already, so a scroll or the next key meets fields. */
const NEAR_PX = 400

type Seen = { target: Element; isIntersecting: boolean }
type Observer = Pick<IntersectionObserver, 'observe' | 'unobserve' | 'disconnect'>

export interface RowsInViewOptions<L extends object> {
  lines: () => readonly L[]
  /** `row`: the line's own, to ask what stands in it. */
  unfinished?: (line: L, row: Element | undefined) => boolean
  /** The tests' own observer. */
  observer?: (report: (seen: Seen[]) => void) => Observer
}

function browserObserver(report: (seen: Seen[]) => void): Observer {
  // `scrollMargin`: the same nearness where the page scrolls inside an element and not the window.
  const near = { rootMargin: `${NEAR_PX}px 0px`, scrollMargin: `${NEAR_PX}px 0px` } as IntersectionObserverInit
  return new IntersectionObserver(report, near)
}

export function useRowsInView<L extends object>(opts: RowsInViewOptions<L>) {
  const keys = new WeakMap<Element, number>()
  const rows = new Map<number, Element>()
  const inView = shallowReactive(new Set<number>())
  /** The row the person is in, and the one the keyboard is about to enter. */
  const held = shallowRef<number>()
  const wanted = shallowRef<number>()
  /** The row pressed last, if it had no fields then. */
  let pressedText: Element | null = null
  /** The rows left just now, or still with the cursor in them (a finger that scrolls presses another row and leaves nothing). */
  const leaving = shallowReactive(new Set<number>())

  const observer = (opts.observer ?? browserObserver)((seen) => {
    for (const { target, isIntersecting } of seen) {
      const key = keys.get(target)
      if (key === undefined) continue
      if (isIntersecting) inView.add(key)
      else inView.delete(key)
    }
  })

  /** On each `<tr>`: `v-row-in-view="rowKey(line)"`. The key is the line's, so it never changes on a row. */
  const vRowInView = {
    mounted(el: Element, { value }: { value: number }) {
      keys.set(el, value)
      rows.set(value, el)
      observer.observe(el)
    },
    beforeUnmount(el: Element) {
      observer.unobserve(el)
      const key = keys.get(el)
      if (key !== undefined) for (const known of [inView, rows, leaving]) known.delete(key)
      keys.delete(el)
    },
  }

  function drawn(line: L): boolean {
    if (opts.lines().length <= DRAWN_WHOLE_UP_TO) return true
    const key = rowKey(line)
    return held.value === key || wanted.value === key || inView.has(key) || leaving.has(key) || !!opts.unfinished?.(line, rows.get(key))
  }

  /** On the `<tbody>`, `@focusin` and `@pointerdown`. */
  function touched(e: Event) {
    const row = (e.target as Element | null)?.closest?.('tr')
    const key = row ? keys.get(row) : undefined
    if (key === undefined) return
    if (e.type === 'pointerdown') pressedText = row?.querySelector('input') ? null : row ?? null
    if (held.value !== undefined && held.value !== key) leaving.add(held.value)
    held.value = key
    wanted.value = undefined
    // The fields tell what they hold as they are left, and that is over by then.
    if (leaving.size) setTimeout(() => { for (const left of leaving) if (!rows.get(left)?.matches(':focus-within')) leaving.delete(left) })
  }

  /** On the `<tbody>`, `@mouseup`. A press on a row still a text drew its fields and went to none: it goes to the one under it. */
  function released(e: MouseEvent) {
    const row = pressedText
    pressedText = null
    if (!row || row.contains(document.activeElement)) return
    const cell = document.elementFromPoint(e.clientX, e.clientY)?.closest('td')
    if (cell && row.contains(cell)) cell.querySelector('input')?.focus()
  }

  /** The row's fields are in the page when this ends. */
  async function drawRow(row: Element): Promise<void> {
    const key = keys.get(row)
    if (key === undefined) return
    wanted.value = key
    await nextTick()
  }

  return { drawn, touched, released, drawRow, vRowInView, stop: () => observer.disconnect() }
}
