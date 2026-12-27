import { onMounted, onUnmounted, ref } from 'vue'
import { createIdempotentAction } from 'ui-shared/composables/idempotency'
import { ringUpSale, type PosSaleAnswer, type PosSaleBody } from '../api/pos'
import { browserEnv, createKeptSales, KEPT_PREFIX, sortKept, type KeptSale, type Till } from './kept-sales'

/** FR-20.135: the sale page's half of `kept-sales.ts`. `take`: puts a kept sale's basket on the page, held; `answeredElsewhere`: lets it go. */
export function useKeptSale(page: { till: () => Till; free: () => boolean; selling: () => boolean; take: (sale: KeptSale) => void; answeredElsewhere: () => void }) {
  const store = createKeptSales(browserEnv())
  /** The sale on this page with no final answer yet. Its body goes again to the letter, never the basket summed anew. */
  const held = ref<KeptSale | null>(null)
  /** Whether it is kept outside the page too: a full disk takes nothing, and then nobody is told that it stays. */
  const stays = ref(false)
  const mine = ref<KeptSale[]>([])
  const others = ref<KeptSale[]>([])
  /** The key of the one being finished from its notice. */
  const finishing = ref('')

  /** What is kept, as this page's cashier and session see it now. */
  async function look(): Promise<void> {
    const found = sortKept((await store.all()).filter(s => s.key !== held.value?.key), page.till())
    if (found.here && !held.value && page.free()) {
      held.value = found.here
      stays.value = true
      page.take(found.here)
    } else if (found.here) found.mine.unshift(found.here)
    mine.value = found.mine
    others.value = found.others
  }
  /** Before the first send of a sale. The same sale pressed again is kept already. */
  async function keep(key: string, sessionId: string, body: PosSaleBody): Promise<void> {
    const { orgId, cashierId } = page.till()
    if ((held.value?.key === key && stays.value) || !orgId || !cashierId) return
    // As it is sent: what the basket holds is the page's, and changes with it.
    const sale: KeptSale = held.value?.key === key ? held.value : { v: 1, key, at: Date.now(), orgId, cashierId, sessionId, body: JSON.parse(JSON.stringify(body)) }
    stays.value = await store.keep(sale)
    held.value = sale
  }
  /** ⚠ The answer is known: never before. */
  async function answered(): Promise<void> {
    const key = held.value?.key
    held.value = null
    if (key) await store.drop(key)
  }
  /** Asks the server about one that is not the basket here. Its answer, or what was thrown and whether that is final. */
  async function finish(sale: KeptSale): Promise<{ data?: PosSaleAnswer; error?: any; unknown?: boolean }> {
    finishing.value = sale.key
    const attempt = createIdempotentAction()
    attempt.resume(sale.body, sale.key)
    try {
      const data = await ringUpSale(sale.sessionId, sale.body, attempt.headers(sale.body))
      attempt.settle()
      await store.drop(sale.key)
      return { data }
    } catch (error) {
      const unknown = attempt.settle(error)
      if (!unknown) await store.drop(sale.key)
      return { error, unknown }
    } finally {
      finishing.value = ''
    }
  }

  // Another window of this browser had the answer. ⚠ Only a removal says so. A sale just kept there is on its way, and nobody's to finish here.
  function onStorage(e: StorageEvent) {
    if (!e.key?.startsWith(KEPT_PREFIX) || e.newValue !== null) return
    const key = e.key.slice(KEPT_PREFIX.length)
    mine.value = mine.value.filter(s => s.key !== key)
    others.value = others.value.filter(s => s.key !== key)
    if (held.value?.key !== key || page.selling()) return
    held.value = null
    page.answeredElsewhere()
  }
  onMounted(() => window.addEventListener('storage', onStorage))
  onUnmounted(() => window.removeEventListener('storage', onStorage))

  return { held, stays, mine, others, finishing, look, keep, answered, finish }
}
