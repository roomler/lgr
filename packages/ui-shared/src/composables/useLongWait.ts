import { onScopeDispose, readonly, ref, watch, type Ref } from 'vue'

/** After this long a person wonders whether anything is happening. */
export const LONG_WAIT_MS = 8_000

/** True once `busy` has lasted for longer than a request usually takes, until it ends (#1758: a large one waits its turn). */
export function useLongWait(busy: () => boolean, afterMs = LONG_WAIT_MS): Readonly<Ref<boolean>> {
  const long = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    clearTimeout(timer)
    long.value = false
  }
  watch(busy, (is) => {
    stop()
    if (is) timer = setTimeout(() => { long.value = true }, afterMs)
  }, { immediate: true })
  onScopeDispose(stop)
  return readonly(long)
}
