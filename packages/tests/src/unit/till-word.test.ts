import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  IDLE_MS, IN_HAND_MS, RETRY_MS, TICK_MS, TILL_BACKOFF_IN_HAND_MS, TILL_BACKOFF_MAX_MS, createTillWord, pageEnv,
  cashSaleHoldOfForm, saleHold, saleHoldOfPage, startTillWord, stornoHold, stornoHoldOfDialog,
  type TillHold, type TillWordEnv,
} from 'ui-shared/cash-register/till-word'
import { useTillWordHold } from 'ui-shared/cash-register/use-till-word-hold'
import { Vue, settle, withSetup } from '../helpers/vue-harness'

/**
 * #1286: the page's side of "the server knows which till sells" (`ui-shared/cash-register/till-word.ts`), on a fake
 * clock and a fake `fetch`: the word at the app's load in a till's window, signed in or not; the words in hand on the
 * till's own route and the person's, and their re-say timings; a word not heard said again every 10 s (a 503 is not
 * heard); a refusal of the person's route that holds for that person only, and a refusal of the till's route that is
 * tried again after a back-off, never given up unless the request carried no till's credential at all; a browser
 * outside a till's window, which says only words in hand and their "done"; the app's start (`web/src/main.ts`); and
 * the holds of the sale page and the storno's dialog, through their one wiring (`useTillWordHold`).
 */

interface Sent { url: string; body: any; auth: boolean }
type Answer = number | 'down' | { status: number; body: unknown }

function world(opts: { tillWindow?: boolean; org?: string | undefined; person?: string; respond?: (url: string) => Answer | undefined } = {}) {
  let clock = 1_000_000
  const sent: Sent[] = []
  /** What the next answers are, in order, unless `respond` answers: a status, a body, or 'down' for a network failure. */
  const answers: Answer[] = []
  let org: string | undefined = 'org' in opts ? opts.org : 'org-1'
  let person = opts.person ?? (org ? 'user:seller' : '')
  let beat: (() => void) | null = null
  let online: (() => void) | null = null
  const env: TillWordEnv = {
    now: () => clock,
    async fetch(url, init) {
      sent.push({ url, body: JSON.parse(String(init.body)), auth: !!(init.headers as any)?.authorization })
      const a = opts.respond?.(url) ?? answers.shift() ?? 200
      if (a === 'down') throw new TypeError('network')
      if (typeof a === 'object') return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } })
      const till = url === '/api/till-word' || opts.tillWindow === true
      return new Response(JSON.stringify(a === 200 ? { ok: true, taken: true, till } : { message: 'no' }), { status: a })
    },
    orgId: () => org,
    token: async () => (org ? 'bearer' : null),
    person: () => person,
    build: () => 'build-1',
    tillWindow: () => opts.tillWindow ?? false,
    every: (fn, ms) => { expect(ms).toBe(TICK_MS); beat = fn },
    onOnline: fn => { online = fn },
    randomId: () => 'load-0001',
  }
  const word = createTillWord(env)
  return {
    word,
    sent,
    answers,
    signIn: (who = 'user:seller') => { org = 'org-1'; person = who },
    /** Move the clock, beating the timer every 5 s as the browser would, and let every word on its way land. */
    async pass(ms: number) {
      const end = clock + ms
      while (clock + TICK_MS <= end) {
        clock += TICK_MS
        beat?.()
        await word.idle()
      }
      clock = end
      await word.idle()
    },
    online: () => online?.(),
  }
}

const PERSON_ROUTE = '/api/org/org-1/trade/pos/till-word'
const TILL_ROUTE = '/api/till-word'

describe('a till\'s window: the word at the app\'s load, signed in or not', () => {
  it('says "idle" at its load on the till\'s own route, with no person\'s session, and again every 60 s', async () => {
    const w = world({ tillWindow: true, org: undefined })
    w.word.start()
    await w.word.idle()
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]).toMatchObject({ url: TILL_ROUTE, auth: false, body: { load: 'load-0001', seq: 1, state: 'idle', build: 'build-1' } })
    await w.pass(IDLE_MS - TICK_MS)
    expect(w.sent).toHaveLength(1)
    await w.pass(TICK_MS)
    expect(w.sent).toHaveLength(2)
    expect(w.sent[1].body).toMatchObject({ seq: 2, state: 'idle' })
    // Once per load.
    w.word.start()
    await w.word.idle()
    expect(w.sent).toHaveLength(2)
  })

  it('a word not heard is said again every 10 s until it is, a 503 too, and at once when the link is back', async () => {
    const w = world({ tillWindow: true })
    w.answers.push('down', 503)
    w.word.start()
    await w.word.idle()
    await w.pass(RETRY_MS - TICK_MS)
    expect(w.sent).toHaveLength(1)
    await w.pass(TICK_MS)
    expect(w.sent).toHaveLength(2) // the 503
    await w.pass(RETRY_MS)
    expect(w.sent).toHaveLength(3) // heard
    await w.pass(RETRY_MS)
    expect(w.sent).toHaveLength(3)
    // Its idle word again 60 s after it was heard, and the link is down then.
    w.answers.push('down')
    await w.pass(IDLE_MS - RETRY_MS)
    expect(w.sent).toHaveLength(4)
    w.online()
    await w.word.idle()
    expect(w.sent).toHaveLength(5)
    expect(w.sent.map(s => s.body.seq)).toEqual([1, 2, 3, 4, 5])
  })

  it('a sale in hand goes on the till\'s route and the person\'s, again every 30 s, and its "done" on both', async () => {
    const w = world({ tillWindow: true })
    w.word.start()
    await w.word.idle()
    const hold = w.word.hold()
    hold.set({ state: 'sale', sessionId: 's-1' })
    await w.word.idle()
    // The till's route first; the person's after it, with a higher count, names the device it prints on.
    expect(w.sent.slice(1)).toMatchObject([
      { url: TILL_ROUTE, auth: false, body: { seq: 2, state: 'sale', sessionId: 's-1' } },
      { url: PERSON_ROUTE, auth: true, body: { seq: 3, state: 'sale', sessionId: 's-1' } },
    ])
    await w.pass(IN_HAND_MS)
    expect(w.sent.slice(3).map(s => [s.url, s.body.seq, s.body.state])).toEqual([[TILL_ROUTE, 4, 'sale'], [PERSON_ROUTE, 5, 'sale']])
    hold.set(null)
    await w.word.idle()
    expect(w.sent.slice(5).map(s => [s.url, s.body.seq, s.body.state])).toEqual([[TILL_ROUTE, 6, 'idle'], [PERSON_ROUTE, 7, 'idle']])
    // Then idle words on the till's route alone.
    await w.pass(IDLE_MS)
    expect(w.sent.slice(7).map(s => [s.url, s.body.state])).toEqual([[TILL_ROUTE, 'idle']])
  })

  it('a member who may not sell touches the cart, a seller signs in by PIN: the till is held all along, and the seller\'s word goes at once', async () => {
    const refused = new Set(['user:member'])
    let who = 'user:member'
    const w = world({ tillWindow: true, person: who, respond: url => (url === PERSON_ROUTE && refused.has(who) ? 403 : undefined) })
    w.word.start()
    await w.word.idle()
    const hold = w.word.hold()
    hold.set({ state: 'sale', sessionId: 's-1' })
    await w.word.idle()
    expect(w.sent.slice(1).map(s => [s.url, s.body.state])).toEqual([[TILL_ROUTE, 'sale'], [PERSON_ROUTE, 'sale']])
    // Refused for the member: the person's route is not asked again for them, and the till's route goes on holding.
    await w.pass(IN_HAND_MS)
    expect(w.sent.slice(3).map(s => [s.url, s.body.state])).toEqual([[TILL_ROUTE, 'sale']])
    // A PIN sign-in changes the person without a reload: the seller's word goes at the timer's next beat.
    who = 'user:seller'
    w.signIn(who)
    await w.pass(TICK_MS)
    expect(w.sent.slice(4).map(s => [s.url, s.body.state])).toEqual([[TILL_ROUTE, 'sale'], [PERSON_ROUTE, 'sale']])
    // The cart rung up: its "done" on both routes.
    hold.set(null)
    await w.word.idle()
    expect(w.sent.slice(6).map(s => [s.url, s.body.state])).toEqual([[TILL_ROUTE, 'idle'], [PERSON_ROUTE, 'idle']])
  })

  it('the person\'s route failing for good while a cart is open: the till\'s route holds the till, every 10 s', async () => {
    const w = world({ tillWindow: true, respond: url => (url === PERSON_ROUTE ? 409 : undefined) })
    w.word.start()
    await w.word.idle()
    w.word.hold().set({ state: 'sale', sessionId: 's-1' })
    await w.word.idle()
    await w.pass(5 * RETRY_MS)
    const tillWords = w.sent.slice(1).filter(s => s.url === TILL_ROUTE)
    expect(tillWords.length).toBeGreaterThanOrEqual(5)
    expect(tillWords.every(s => s.body.state === 'sale')).toBe(true)
    // Never an idle word while the cart is open.
    expect(w.sent.slice(1).some(s => s.body.state === 'idle')).toBe(false)
  })

  it('a refusal of the till\'s route is tried again after a back-off, 10 s doubling up to 5 minutes, never given up', async () => {
    // A key rotated: the front answers 401 `key_rotated` through the shell's proxy, for a while.
    let refusing = true
    const w = world({ tillWindow: true, respond: url => (url === TILL_ROUTE && refusing ? { status: 401, body: { code: 'key_rotated' } } : undefined) })
    w.word.start()
    await w.word.idle()
    const tries = () => w.sent.filter(s => s.url === TILL_ROUTE).length
    expect(tries()).toBe(1)
    await w.pass(RETRY_MS)
    expect(tries()).toBe(2)
    await w.pass(2 * RETRY_MS)
    expect(tries()).toBe(3)
    await w.pass(4 * RETRY_MS)
    expect(tries()).toBe(4)
    // At most 5 minutes apart, for as long as it is refused.
    await w.pass(60 * 60_000)
    const apart = tries()
    expect(apart).toBeGreaterThanOrEqual(4 + Math.floor((60 * 60_000) / TILL_BACKOFF_MAX_MS) - 1)
    // A 403 and a 404 are tried again too.
    for (const status of [403, 404]) {
      const x = world({ tillWindow: true })
      x.answers.push(status)
      x.word.start()
      await x.word.idle()
      await x.pass(RETRY_MS)
      expect(x.sent).toHaveLength(2)
    }
    // Accepted again: heard, and back to its 60 s.
    refusing = false
    await w.pass(TILL_BACKOFF_MAX_MS + RETRY_MS)
    const heardAt = tries()
    await w.pass(IDLE_MS)
    expect(tries()).toBe(heardAt + 1)
  })

  it('while a sale or a storno is in hand the till\'s route is tried again at most 20 s apart, whenever it backed off', async () => {
    // Refused for an hour while the page held nothing: its back-off reached 5 minutes.
    const w = world({ tillWindow: true, org: undefined, respond: url => (url === TILL_ROUTE ? { status: 401, body: { code: 'key_rotated' } } : undefined) })
    w.word.start()
    await w.word.idle()
    await w.pass(60 * 60_000)
    const tries = () => w.sent.filter(s => s.url === TILL_ROUTE)
    // A member's cart, nobody signed in who may say it: the till's route is its only way, and its word must be heard
    // again well within the 90 s a word holds.
    const cart = w.word.hold()
    cart.set({ state: 'sale', sessionId: 's-1' })
    await w.word.idle()
    const before = tries().length
    await w.pass(10 * 60_000)
    const inHand = tries().slice(before)
    expect(inHand.every(s => s.body.state === 'sale')).toBe(true)
    // About every 20 s, the timer's beat of 10 s between tries allowed for: well within a word's 90 s.
    expect(inHand.length).toBeGreaterThanOrEqual(Math.floor((10 * 60_000) / (TILL_BACKOFF_IN_HAND_MS + RETRY_MS)))
    expect(TILL_BACKOFF_IN_HAND_MS + RETRY_MS).toBeLessThan(90_000 / 2)
    // Idle again: back to the long back-off.
    cart.set(null)
    await w.word.idle()
    await w.pass(RETRY_MS)
    const idleFrom = tries().length
    await w.pass(10 * 60_000)
    expect(tries().length - idleFrom).toBeLessThanOrEqual(Math.ceil((10 * 60_000) / TILL_BACKOFF_MAX_MS) + 1)
  })

  it('a word in hand while the till\'s route backs off still goes on the person\'s route', async () => {
    const w = world({ tillWindow: true, respond: url => (url === TILL_ROUTE ? { status: 401, body: { code: 'till_token_refused' } } : undefined) })
    w.word.start()
    await w.word.idle()
    w.word.hold().set({ state: 'storno', documentId: 'd-1', sessionId: 's-1' })
    await w.word.idle()
    expect(w.sent.filter(s => s.url === PERSON_ROUTE).map(s => s.body.state)).toEqual(['storno'])
  })

  it('only a request that carried no till\'s credential at all ends the till\'s route: a loopback page that is no shell\'s', async () => {
    const w = world({ tillWindow: true })
    w.answers.push({ status: 401, body: { code: 'till_required' } })
    w.word.start()
    await w.word.idle()
    await w.pass(5 * IDLE_MS)
    expect(w.sent).toHaveLength(1)
    // Its words in hand go on the person's route alone, as a browser's do.
    w.word.hold().set({ state: 'sale', sessionId: 's-1' })
    await w.word.idle()
    expect(w.sent.slice(1).map(s => s.url)).toEqual([PERSON_ROUTE])
  })
})

describe('outside a till\'s window', () => {
  it('says nothing at its load, and only a word in hand and its "done"', async () => {
    const w = world({ tillWindow: false })
    w.word.start()
    await w.pass(3 * IDLE_MS)
    expect(w.sent).toHaveLength(0)
    const hold = w.word.hold()
    hold.set({ state: 'storno', documentId: 'd-1', sessionId: 's-1' })
    await w.word.idle()
    expect(w.sent[0]).toMatchObject({ url: PERSON_ROUTE, body: { state: 'storno', documentId: 'd-1' } })
    hold.release()
    await w.word.idle()
    expect(w.sent[1].body).toMatchObject({ state: 'idle' })
    await w.pass(3 * IDLE_MS)
    expect(w.sent).toHaveLength(2)
  })

  it('a hold with no session yet waits for one, and is said once there is', async () => {
    const w = world({ tillWindow: false, org: undefined })
    w.word.start()
    w.word.hold().set({ state: 'sale' })
    await w.pass(3 * RETRY_MS)
    expect(w.sent).toHaveLength(0)
    w.signIn()
    await w.pass(RETRY_MS)
    expect(w.sent.map(x => x.body.state)).toEqual(['sale'])
  })

  it('a person who may not say it (403) is not asked again; another person is, at once', async () => {
    const w = world({ tillWindow: false, person: 'user:member' })
    w.answers.push(403)
    w.word.start()
    const hold = w.word.hold()
    hold.set({ state: 'sale' })
    await w.word.idle()
    await w.pass(3 * IN_HAND_MS)
    expect(w.sent).toHaveLength(1)
    w.signIn('user:seller')
    await w.pass(TICK_MS)
    expect(w.sent.map(s => s.body.state)).toEqual(['sale', 'sale'])
    hold.set(null)
    await w.word.idle()
    expect(w.sent.map(s => s.body.state)).toEqual(['sale', 'sale', 'idle'])
  })
})

describe('the app\'s start (`web/src/main.ts`)', () => {
  function globals(hostname: string) {
    const sent: string[] = []
    return {
      sent,
      g: {
        location: { hostname },
        document: { querySelector: (s: string) => (s === 'meta[name="lgr-build"]' ? { getAttribute: () => 'build-7' } : null) },
        fetch: async (url: string, init: RequestInit) => {
          sent.push(`${url} ${String(init.body)}`)
          return new Response(JSON.stringify({ ok: true, taken: true, till: true }), { status: 200 })
        },
        setInterval: () => 0,
      },
    }
  }
  const nobody = { orgId: () => undefined, token: async () => null, person: () => '' }

  it('in a till\'s window (the shell\'s loopback proxy) the page says its idle word with its build, signed in or not', async () => {
    const { g, sent } = globals('127.0.0.1')
    const word = createTillWord(pageEnv(g, nobody))
    word.start()
    await word.idle()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toStartWith(`${TILL_ROUTE} `)
    expect(JSON.parse(sent[0].slice(TILL_ROUTE.length + 1))).toMatchObject({ state: 'idle', build: 'build-7', seq: 1 })
  })

  it('anywhere else (lgrai.app, a browser) the page says nothing at its load', async () => {
    for (const host of ['lgrai.app', 'localhost', 'shop.example']) {
      const { g, sent } = globals(host)
      const word = createTillWord(pageEnv(g, nobody))
      word.start()
      await word.idle()
      expect(sent).toEqual([])
    }
  })

  it('outside a browser it does nothing', () => {
    expect((globalThis as any).window).toBeUndefined()
    expect(() => startTillWord()).not.toThrow()
  })

  it('the app starts it at its load, before anything else can fail, whatever page it opens on', () => {
    const main = readFileSync(join(import.meta.dir, '../../../web/src/main.ts'), 'utf8')
    expect(main).toContain('import { startTillWord } from \'ui-shared/cash-register/till-word\'')
    // At the top level, unconditioned: never inside a callback, a branch or a route's component.
    const call = main.split(/\r?\n/).find(l => l.includes('startTillWord()'))
    expect(call).toBe('startTillWord()')
    expect(main.indexOf('startTillWord()')).toBeLessThan(main.indexOf('app.mount('))
  })
})

describe('the holds of the sale page and the storno\'s dialog', () => {
  it('the sale page holds its till while a cart has lines, a payment is under way or its answer was lost', () => {
    expect(saleHold({ lines: 0, selling: false, answerLost: false, sessionId: 's-1' })).toBeNull()
    expect(saleHold({ lines: 2, selling: false, answerLost: false, sessionId: 's-1' })).toEqual({ state: 'sale', sessionId: 's-1' })
    expect(saleHold({ lines: 0, selling: true, answerLost: false })).toEqual({ state: 'sale' })
    expect(saleHold({ lines: 0, selling: false, answerLost: true, sessionId: null })).toEqual({ state: 'sale' })
  })

  it('the storno\'s dialog holds it from its opening until it closes, its request on its way, and never for a back-office sale', () => {
    const base = { open: true, submitting: false, saleId: 'd-1', printsOnTill: true, sessionId: 's-1' }
    expect(stornoHold(base)).toEqual({ state: 'storno', documentId: 'd-1', sessionId: 's-1' })
    expect(stornoHold({ ...base, open: false, submitting: true })).toEqual({ state: 'storno', documentId: 'd-1', sessionId: 's-1' })
    expect(stornoHold({ ...base, open: false })).toBeNull()
    expect(stornoHold({ ...base, printsOnTill: false })).toBeNull()
    expect(stornoHold({ ...base, saleId: null })).toBeNull()
  })

  it('the sale page\'s own state feeds its hold: its cart, its payment, its lost answer and its open session\'s `_id`', () => {
    const session = { _id: 's-9', sessionNumber: '7', warehouseId: 'w-1', openedAt: '', status: 'open', currency: 'EUR', totalSales: 0 }
    expect(saleHoldOfPage({ cart: [], selling: false, answerLost: false, activeSession: session })).toBeNull()
    expect(saleHoldOfPage({ cart: [{ id: 'p-1' }], selling: false, answerLost: false, activeSession: session })).toEqual({ state: 'sale', sessionId: 's-9' })
    expect(saleHoldOfPage({ cart: [], selling: true, answerLost: false, activeSession: session })).toEqual({ state: 'sale', sessionId: 's-9' })
    expect(saleHoldOfPage({ cart: [], selling: false, answerLost: true, activeSession: null })).toEqual({ state: 'sale' })
  })

  it('the storno dialog\'s own state feeds its hold: open, its request, its sale, a till\'s sale only, and its session', () => {
    const sale = { id: 'd-1', number: '0000001', total: 5, sessionId: 's-sale', origin: 'pos' }
    const open = { modelValue: true, submitting: false, sale, needsSession: true }
    // The session the storno is reversed into, as its read gives it: `id`, or `_id`; else the sale's own.
    expect(stornoHoldOfDialog({ ...open, targetSession: { id: 's-1' } })).toEqual({ state: 'storno', documentId: 'd-1', sessionId: 's-1' })
    expect(stornoHoldOfDialog({ ...open, targetSession: { _id: 's-2' } })).toEqual({ state: 'storno', documentId: 'd-1', sessionId: 's-2' })
    expect(stornoHoldOfDialog({ ...open, targetSession: null })).toEqual({ state: 'storno', documentId: 'd-1', sessionId: 's-sale' })
    expect(stornoHoldOfDialog({ ...open, modelValue: false, submitting: true })).toEqual({ state: 'storno', documentId: 'd-1', sessionId: 's-sale' })
    expect(stornoHoldOfDialog({ ...open, modelValue: false })).toBeNull()
    expect(stornoHoldOfDialog({ ...open, needsSession: false })).toBeNull()
    expect(stornoHoldOfDialog({ ...open, sale: null })).toBeNull()
  })

  it('each part feeds its hold its own refs, as it names them, and sets them where it sells and reverses', () => {
    const root = join(import.meta.dir, '..', '..', '..')
    const view = readFileSync(join(root, 'web/src/modules/invoicing/pos/views/PosTerminalView.vue'), 'utf8')
    expect(view).toContain('useTillWordHold(() => saleHoldOfPage({ cart: cart.value, selling: selling.value, answerLost: answerLost.value, activeSession: activeSession.value }))')
    // The refs it feeds are the ones the sale sets: a payment under way, and an answer lost.
    const sale = view.slice(view.indexOf('async function completeSale()'))
    expect(sale.indexOf('selling.value = true')).toBeGreaterThan(-1)
    expect(sale).toContain('answerLost.value = saleAttempt.settle(e)')
    expect(sale).toContain('ringUpSale(activeSession.value._id')
    const dialog = readFileSync(join(root, 'ui-shared/src/components/cash-register/StornoDialog.vue'), 'utf8')
    const hold = dialog.slice(dialog.indexOf('useTillWordHold(() => stornoHoldOfDialog({'), dialog.indexOf('}))', dialog.indexOf('useTillWordHold(')))
    for (const field of ['modelValue: !!props.modelValue', 'submitting: submitting.value', 'sale: props.sale', 'needsSession: needsSession.value', 'targetSession: targetSession.value']) {
      expect(hold).toContain(field)
    }
    expect(dialog).toContain('submitting.value = true')
    expect(dialog).toContain("const needsSession = computed(() => props.sale?.origin !== 'backoffice')")
  })

  it('the back office\'s cash-sale form holds its till as the sale page does: a new sale\'s cart with lines, or its save under way', () => {
    const session = { _id: 's-7' }
    const line = (productId?: string) => ({ productId })
    // A new sale with no product on its lines (the form's empty line): nothing in hand.
    expect(cashSaleHoldOfForm({ readonly: false, lines: [line()], loading: false, openSession: session })).toBeNull()
    expect(cashSaleHoldOfForm({ readonly: false, lines: [line('p-1'), line()], loading: false, openSession: session })).toEqual({ state: 'sale', sessionId: 's-7' })
    expect(cashSaleHoldOfForm({ readonly: false, lines: [], loading: true, openSession: session })).toEqual({ state: 'sale', sessionId: 's-7' })
    // No open session: still held, naming no device (its till's own route names the till).
    expect(cashSaleHoldOfForm({ readonly: false, lines: [line('p-1')], loading: false, openSession: null })).toEqual({ state: 'sale' })
    // A saved sale is read-only, and holds nothing.
    expect(cashSaleHoldOfForm({ readonly: true, lines: [line('p-1')], loading: true, openSession: session })).toBeNull()
  })

  it('the cash-sale form feeds its hold its own refs, through the same wiring', async () => {
    const root = join(import.meta.dir, '..', '..', '..')
    const form = readFileSync(join(root, 'web/src/modules/invoicing/components/document-form/CashSaleTerminal.vue'), 'utf8')
    expect(form).toContain('useTillWordHold(() => cashSaleHoldOfForm({ readonly: readonly.value, lines: form.lines, loading: loading.value, openSession: openSession.value }))')
    expect(form).toContain('const readonly = computed(() => isEdit.value)')
    expect(form).toContain('const openSession = ref<{ _id: string; sessionNumber: string } | null>(null)')

    const calls: Array<TillHold | null | 'release'> = []
    const fake = { set: (h: TillHold | null) => { calls.push(h) }, release: () => { calls.push('release') } }
    const { result, unmount } = await withSetup(() => {
      const lines = Vue.reactive([{ productId: undefined as string | undefined }])
      const loading = Vue.ref(false)
      useTillWordHold(() => cashSaleHoldOfForm({ readonly: false, lines, loading: loading.value, openSession: { _id: 's-7' } }), fake)
      return { lines, loading }
    })
    expect(calls).toEqual([null])
    result.lines[0].productId = 'p-1'
    await settle()
    expect(calls).toEqual([null, { state: 'sale', sessionId: 's-7' }])
    result.lines.splice(0)
    result.loading.value = true
    await settle()
    expect(calls).toHaveLength(2)
    result.loading.value = false
    await settle()
    expect(calls.at(-1)).toBeNull()
    unmount()
    expect(calls.at(-1)).toBe('release')
  })

  it('their one wiring (`useTillWordHold`): each change is said at once, a same hold is no change, and the hold goes with the part', async () => {
    const calls: Array<TillHold | null | 'release'> = []
    const fake = { set: (h: TillHold | null) => { calls.push(h) }, release: () => { calls.push('release') } }
    const { result, unmount } = await withSetup(() => {
      const cart = Vue.ref(0)
      const selling = Vue.ref(false)
      useTillWordHold(() => saleHold({ lines: cart.value, selling: selling.value, answerLost: false, sessionId: 's-1' }), fake)
      return { cart, selling }
    })
    expect(calls).toEqual([null])
    result.cart.value = 2
    await settle()
    expect(calls).toEqual([null, { state: 'sale', sessionId: 's-1' }])
    result.cart.value = 3
    result.selling.value = true
    await settle()
    expect(calls).toHaveLength(2)
    result.cart.value = 0
    result.selling.value = false
    await settle()
    expect(calls).toEqual([null, { state: 'sale', sessionId: 's-1' }, null])
    unmount()
    expect(calls.at(-1)).toBe('release')

    // The storno's dialog, through the same wiring.
    const stornoCalls: Array<TillHold | null | 'release'> = []
    const stornoFake = { set: (h: TillHold | null) => { stornoCalls.push(h) }, release: () => { stornoCalls.push('release') } }
    const dialog = await withSetup(() => {
      const open = Vue.ref(false)
      useTillWordHold(() => stornoHold({ open: open.value, submitting: false, saleId: 'd-1', printsOnTill: true, sessionId: 's-1' }), stornoFake)
      return open
    })
    dialog.result.value = true
    await settle()
    expect(stornoCalls).toEqual([null, { state: 'storno', documentId: 'd-1', sessionId: 's-1' }])
    dialog.unmount()
    expect(stornoCalls.at(-1)).toBe('release')
  })
})
