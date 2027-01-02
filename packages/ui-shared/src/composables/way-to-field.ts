import { inject, provide, type InjectionKey } from 'vue'

/**
 * #1882: a figure that holds a form back may stand on another tab, or in a folded card. The message named it and nothing
 * opened. So what can hide a field says how it opens, to the fields in it, and the field is brought to the person: opened,
 * outermost first, then the cursor into it (`typed-figures.ts`).
 *
 * A folding card says it by `providesWay`. Vuetify's tabs say it themselves: a `v-tabs-window` gives its pages its group.
 * ⚠ The page must follow: `v-model` on the `v-tabs-window`, or `@update:model-value` (the product form's tab is its address).
 */
const WAY: InjectionKey<() => void> = Symbol('way-to-field')
interface PageGroup { select: (id: string, value: boolean) => void }
/** `VWindowGroupSymbol` of Vuetify, and the id it gives each of its pages. */
const PAGES: InjectionKey<PageGroup> = Symbol.for('vuetify:v-window-group')
const PAGE_ID: InjectionKey<string> = Symbol.for('vuetify:v-window-group:id')

/** The way in from outside: what hides this very component, outermost first. */
function wayIn(): () => void {
  const outer = inject(WAY, null)
  const pages = inject(PAGES, null)
  const page = inject(PAGE_ID, null)
  return () => {
    outer?.()
    if (pages && page !== null) pages.select(page, true)
  }
}

/** For what folds: `open` shows it again. */
export function providesWay(open: () => void) {
  const outer = wayIn()
  provide(WAY, () => { outer(); open() })
}

const inSight = (el: HTMLElement) => el.getClientRects().length > 0
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
/** A tab that is an address opens after its navigation: this many frames are waited for it, about two seconds. */
const FRAMES = 120
/** A page slides in, a card unfolds: only then does the field stand where it can be scrolled to. */
const OPENED_MS = 400

/** The cursor into the field under `root`, opened first when it is out of sight. */
export function useWayTo(root: () => HTMLElement | null | undefined): () => void {
  const open = wayIn()
  const input = () => root()?.querySelector('input')
  return () => {
    const el = root()
    if (!el || inSight(el)) return input()?.focus()
    open()
    void (async () => {
      for (let i = 0; i < FRAMES && !inSight(el); i++) await frame()
      // One more: a tab that puts the cursor into a field of its own does it as it is drawn (the New Product dialog's prices).
      await frame()
      // A focus that scrolls while the page slides in moves the window's content sideways for good.
      input()?.focus({ preventScroll: true })
      setTimeout(() => { if (el.contains(document.activeElement)) el.scrollIntoView({ block: 'nearest' }) }, OPENED_MS)
    })()
  }
}
