import { describe, expect, it } from 'bun:test'
import {
  IDLE_MS, IN_HAND_MS, RETRY_MS, TICK_MS, createTillWord, saleHold, stornoHold, type TillWordEnv,
} from 'ui-shared/cash-register/till-word'

/**
 * #1286: the page's side of "the server knows which till sells" (`ui-shared/cash-register/till-word.ts`), on a fake
 * clock and a fake `fetch`: the word at the app's load in a till's window, signed in or not; the words in hand and
 * their re-say timings; a word not heard said again every 10 s (a 503 is not heard); a browser outside a till's
 * window, which says only words in hand and their "done"; and the holds of the sale page and the storno's dialog.
 */

interface Sent { url: string; body: any; auth: boolean }

function world(opts: { tillWindow?: boolean; org?: string | undefined } = {}) {
  let clock = 1_000_000
  const sent: Sent[] = []
  /** What the next answers are: a status, or 'down' for a network failure. */
  const answers: Array<number | 'down'> = []
  let org: string | undefined = 'org' in opts ? opts.org : 'org-1'
  let beat: (() => void) | null = null
  let online: (() => void) | null = null
  const env: TillWordEnv = {
    now: () => clock,
    async fetch(url, init) {
      sent.push({ url, body: JSON.parse(String(init.body)), auth: !!(init.headers as any)?.authorization })
      const a = answers.shift() ?? 200
      if (a === 'down') throw new TypeError('network')
      const till = url === '/api/till-word' || opts.tillWindow === true
      return new Response(JSON.stringify(a === 200 ? { ok: true, taken: true, till } : { message: 'no' }), { status: a })
    },
    orgId: () => org,
    token: async () => (org ? 'bearer' : null),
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
    signIn: () => { org = 'org-1' },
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

describe('a till\'s window: the word at the app\'s load, signed in or not', () => {
  it('says "idle" at its load on the till\'s own route, with no person\'s session, and again every 60 s', async () => {
    const w = world({ tillWindow: true, org: undefined })
    w.word.start()
    await w.word.idle()
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]).toMatchObject({ url: '/api/till-word', auth: false, body: { load: 'load-0001', seq: 1, state: 'idle', build: 'build-1' } })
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

  it('a sale in hand goes with the person\'s session, again every 30 s, and its "done" on the till\'s route', async () => {
    const w = world({ tillWindow: true })
    w.word.start()
    await w.word.idle()
    const hold = w.word.hold()
    hold.set({ state: 'sale', sessionId: 's-1' })
    await w.word.idle()
    expect(w.sent[1]).toMatchObject({ url: '/api/org/org-1/trade/pos/till-word', auth: true, body: { seq: 2, state: 'sale', sessionId: 's-1' } })
    await w.pass(IN_HAND_MS)
    expect(w.sent).toHaveLength(3)
    expect(w.sent[2].body).toMatchObject({ seq: 3, state: 'sale' })
    hold.set(null)
    await w.word.idle()
    expect(w.sent[3]).toMatchObject({ url: '/api/till-word', body: { seq: 4, state: 'idle' } })
  })

  it('a refusal of the till\'s credential ends the idle words: a loopback page that is no till\'s', async () => {
    const w = world({ tillWindow: true })
    w.answers.push(401)
    w.word.start()
    await w.word.idle()
    await w.pass(5 * IDLE_MS)
    expect(w.sent).toHaveLength(1)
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
    expect(w.sent[0]).toMatchObject({ url: '/api/org/org-1/trade/pos/till-word', body: { state: 'storno', documentId: 'd-1' } })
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

  it('a person who may not say it (403) is not asked again', async () => {
    const w = world({ tillWindow: false })
    w.answers.push(403)
    w.word.start()
    const hold = w.word.hold()
    hold.set({ state: 'sale' })
    await w.word.idle()
    await w.pass(3 * IN_HAND_MS)
    hold.set(null)
    await w.pass(IDLE_MS)
    expect(w.sent).toHaveLength(1)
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
})
