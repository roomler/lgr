import { computed, onMounted, onUnmounted, ref } from 'vue'
import { createIdempotentAction } from 'ui-shared/composables/idempotency'
import { cancelSale, ringUpSale, type PosSaleAnswer, type PosSaleBody } from '../api/pos'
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
  /** The key of the one being finished or cancelled. */
  const finishing = ref('')
  /** One that ended, where neither its removal nor a mark of its end could be written: the next page may offer it. */
  const notCleared = ref<KeptSale | null>(null)

  // Whether a sale with no answer may lie here that this page cannot show. ⚠ Until the till says, or a person has looked, no new
  // sale is sent: an empty till with no word is how one is rung up twice.
  const heard = ref(!browserEnv().shell)
  const unreadable = ref<string[]>([])
  /** What a person has looked for: the till's silence, or the keys of what cannot be read. */
  const looked = ref<string[]>([])
  const SILENCE = 'silence'
  const unsure = computed<'' | 'silent' | 'unreadable'>(() => {
    if (unreadable.value.some(key => !looked.value.includes(key))) return 'unreadable'
    return heard.value || looked.value.includes(SILENCE) ? '' : 'silent'
  })
  /** The till was asked and did not answer in time: said only then, for it answers at once as a rule. */
  const silent = ref(false)
  let left = false
  let again: ReturnType<typeof setTimeout> | undefined

  /** What is kept, as this page's cashier and session see it now. A till that does not answer is asked until it does. */
  async function look(patient = false): Promise<void> {
    const kept = await store.all(patient)
    if (left) return
    heard.value = kept.heard
    silent.value = !kept.heard
    unreadable.value = kept.unreadable
    clearTimeout(again)
    if (!kept.heard) again = setTimeout(() => void look(true), 1000)
    const found = sortKept(kept.sales.filter(s => s.key !== held.value?.key), page.till())
    if (found.here && !held.value && page.free()) {
      held.value = found.here
      stays.value = true
      page.take(found.here)
    } else if (found.here) found.mine.unshift(found.here)
    mine.value = found.mine
    others.value = found.others
  }
  /** A person says that they looked for the sale. What can be read by now is shown instead; the rest is put aside. */
  async function haveLooked(): Promise<void> {
    if (unsure.value === 'silent') looked.value.push(SILENCE)
    else {
      await look()
      const gone = [...unreadable.value]
      looked.value.push(...gone)
      for (const key of gone) await store.putAside(key)
    }
  }
  async function end(sale: KeptSale | null): Promise<void> {
    if (sale && !(await store.drop(sale.key))) notCleared.value = sale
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
    const sale = held.value
    held.value = null
    await end(sale)
  }
  /** Asks the server about one that is not the basket here. Its answer, or what was thrown and whether that is final. */
  async function finish(sale: KeptSale): Promise<{ data?: PosSaleAnswer; error?: any; unknown?: boolean }> {
    finishing.value = sale.key
    const attempt = createIdempotentAction()
    attempt.resume(sale.body, sale.key)
    try {
      const data = await ringUpSale(sale.sessionId, sale.body, attempt.headers(sale.body))
      attempt.settle()
      void end(sale)
      return { data }
    } catch (error) {
      const unknown = attempt.settle(error)
      if (!unknown) void end(sale)
      return { error, unknown }
    } finally {
      finishing.value = ''
    }
  }

  /**
   * The customer left. Its sale, when it was made; nothing, when it was not and never will be. ⚠ Only these two end it: thrown is
   * whatever else came, and the sale stays kept.
   */
  async function cancel(sale: KeptSale): Promise<PosSaleAnswer | null> {
    finishing.value = sale.key
    try {
      const said = await cancelSale(sale.sessionId, sale.key)
      if (!said.cancelled && !said.transaction) throw new Error('neither made nor cancelled')
      if (held.value?.key === sale.key) held.value = null
      void end(sale)
      return said.cancelled ? null : said as PosSaleAnswer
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
  onUnmounted(() => {
    window.removeEventListener('storage', onStorage)
    left = true
    clearTimeout(again)
  })

  return { held, stays, mine, others, finishing, unsure, silent, notCleared, look, haveLooked, keep, answered, finish, cancel }
}
