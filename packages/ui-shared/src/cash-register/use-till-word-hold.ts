import { onBeforeUnmount, watch } from 'vue'
import { tillWordHold, type TillHold } from './till-word'

/**
 * #1286: a part of a page that holds its till while something is in hand (the sale page's cart, the storno's dialog):
 * every change of `held` is said at once (`till-word.ts`), and the hold goes with the part. The hold is a test's in
 * the tests, the page's own word otherwise.
 */
export function useTillWordHold(held: () => TillHold | null, hold = tillWordHold()): void {
  // By its text: a new object of the same hold is no change, and says nothing.
  watch(() => JSON.stringify(held()), text => hold.set(JSON.parse(text)), { immediate: true })
  onBeforeUnmount(() => hold.release())
}
