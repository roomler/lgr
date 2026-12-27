import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob } from 'bun'
import { memoryStorage } from '../helpers/vue-harness'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import en from '../../../ui-shared/src/locales/en.json'
import mk from '../../../ui-shared/src/locales/mk.json'

const storage = memoryStorage()
localStorage.setItem('lgr_locale', 'en')
const { setSession } = await import('ui-shared/session/session')
const { createHttpClient, saysLost, SERVER_UPDATING_CODE, setRefusalTranslator } = await import('ui-shared/composables/useHttpClient')
const { createIdempotentAction, isOutcomeUnknown } = await import('ui-shared/composables/idempotency')
const { refusalWords } = await import('ui-shared/composables/refusal-words')
const { useSnackbar } = await import('ui-shared/composables/useSnackbar')
// The tab's session, once the modules are loaded, as `refusal-words.test.ts` sets it.
const g = globalThis as any
const real = { window: g.window, document: g.document }
g.window = { sessionStorage: g.sessionStorage, localStorage: g.localStorage, addEventListener() {}, location: { pathname: '/', hash: '' } }
g.document = { addEventListener() {}, querySelector: () => null, visibilityState: 'visible' }

/**
 * FR-20.134 (#1281): a request the server's ingress never sent (its 503 with the code `server_updating`) is sent again by
 * the client itself, and nothing else is. A stub adapter stands in for the server, and the clock's waits are written down
 * and end at once.
 */

const token = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`
const person = (iid: string, orgId = 'o1') => token({ id: `m-${iid}`, iid, orgId, n: Math.random(), exp: 4102444800 })
const signIn = (iid: string, orgId = 'o1') => setSession(person(iid, orgId), { id: orgId, slug: orgId, name: orgId } as any)

type Answer = { status: number; data?: unknown; headers?: Record<string, string> } | 'no answer'
/** The ingress's own answer (`ingress.rs#not_sent`). */
const updating = (after: string | null = '5'): Answer => ({ status: 503, data: { code: 'server_updating', detail: 'x' }, headers: after === null ? {} : { 'retry-after': after } })

let waits: number[] = []
/** What happens while the client waits, before it sends again. */
let meanwhile = () => {}
const realTimeout = globalThis.setTimeout
const { snackbar, hideSnackbar } = useSnackbar()

beforeEach(() => {
  waits = []
  meanwhile = () => {}
  globalThis.setTimeout = ((fn: () => void, ms = 0, ...rest: unknown[]) => {
    // The waits of this client alone: a session's timers are hours long, a snackbar's go by.
    if (ms > 5000) return realTimeout(fn, ms, ...rest as [])
    waits.push(ms)
    return realTimeout(() => { meanwhile(); fn() }, 0)
  }) as typeof setTimeout
  signIn('p1')
})
afterEach(() => {
  globalThis.setTimeout = realTimeout
  setSession('', null)
  snackbar.queue = []
  hideSnackbar()
})
afterAll(() => {
  storage.restore()
  g.window = real.window
  g.document = real.document
})

/** A client whose server answers these in turn, and what it was sent. */
function serverSays(...answers: Answer[]) {
  const sent: Array<{ method: string; url: string; data: unknown; key?: string; bearer: string }> = []
  const client = createHttpClient('/api')
  client.defaults.adapter = async (config: any) => {
    sent.push({ method: config.method, url: config.url, data: config.data, key: config.headers['Idempotency-Key'], bearer: String(config.headers.Authorization ?? '') })
    const a = answers[Math.min(sent.length, answers.length) - 1]
    if (a === 'no answer') throw Object.assign(new Error('Network Error'), { config })
    const response = { status: a.status, statusText: '', data: a.data, headers: a.headers ?? {}, config }
    if (a.status < 300) return response as any
    throw Object.assign(new Error(`HTTP ${a.status}`), { config, response })
  }
  return { client, sent }
}
const outcome = (p: Promise<any>) => p.then(r => ({ status: r.status, error: null as any }), e => ({ status: e.response?.status ?? null, error: e }))
const sale = { type: 'sale', total: 24 }

describe('a request the ingress never sent is sent again', () => {
  it('a 503 with the code and then a 200 give the 200: two sends, one key, one body, and nothing is said', async () => {
    const { client, sent } = serverSays(updating(), { status: 200, data: 'sold' })
    const got = await outcome(client.post('/org/o1/sale', sale, saysLost({ headers: createIdempotentAction().headers(sale) })))
    expect(got.status).toBe(200)
    expect(sent).toHaveLength(2)
    expect(sent[0].key).toMatch(/^[0-9a-f]{32}$/)
    expect(sent[1]).toEqual(sent[0])
    expect(waits).toEqual([5000])
    expect(snackbar.visible).toBe(false)
  })

  it('three of them give the 503, once, in the reader\'s words; the next press is a new sale\'s key', async () => {
    const stop = setRefusalTranslator((code, data) => refusalWords({ t: k => (k === 'common.serverUpdating' ? bg.common.serverUpdating : k), te: () => true }, code, data))
    try {
      const { client, sent } = serverSays(updating())
      const attempt = createIdempotentAction()
      const got = await outcome(client.post('/org/o1/sale', sale, saysLost({ headers: attempt.headers(sale) })))
      expect(sent).toHaveLength(3)
      expect(new Set(sent.map(s => s.key)).size).toBe(1)
      expect(waits.filter(ms => ms === 5000)).toHaveLength(2)
      expect(got.error.response.data.message).toBe(bg.common.serverUpdating)
      expect([snackbar.message, snackbar.queue.length]).toEqual([bg.common.serverUpdating, 0])
      // It never ran: a final answer, whose key is not kept.
      expect(isOutcomeUnknown(got.error)).toBe(false)
      attempt.settle(got.error)
      expect(attempt.headers(sale)['Idempotency-Key']).not.toBe(sent[0].key)
    } finally {
      stop()
    }
  })

  it('it waits what Retry-After says, 5 seconds at most, and 5 when it says nothing it can read', async () => {
    for (const [said, waited] of [['0', 0], ['2', 2000], ['5', 5000], ['60', 5000], ['-1', 5000], ['Sun, 27 Dec 2026 12:00:00 GMT', 5000], ['', 5000], [null, 5000]] as const) {
      waits = []
      const { client, sent } = serverSays(updating(said), { status: 200 })
      await client.get('/org/o1/x')
      expect([said, waits, sent.length]).toEqual([said, [waited], 2])
    }
  })
})

describe('nothing else is sent again', () => {
  const never: Array<[string, Answer]> = [
    ['a 503 without a code', { status: 503, data: 'The server is restarting. Try again in a moment.', headers: { 'retry-after': '5' } }],
    ['an org\'s address whose server is not connected, which may have run it', { status: 503, data: { code: 'address_offline' }, headers: { 'retry-after': '60' } }],
    ['a standby', { status: 503, data: { code: 'standby' }, headers: { 'retry-after': '5' } }],
    ['a device\'s holder that did not answer', { status: 503, data: { code: 'fiscal_holder_unreachable' }, headers: { 'retry-after': '5' } }],
    ['the 502 of a request whose sending began', { status: 502, data: 'The server is starting or restarting. Try again in a moment.' }],
    ['the code under another status', { status: 502, data: { code: 'server_updating' }, headers: { 'retry-after': '5' } }],
    ['no answer', 'no answer'],
  ]
  for (const [what, answer] of never) {
    it(what, async () => {
      const { client, sent } = serverSays(answer, { status: 200 })
      const got = await outcome(client.post('/org/o1/sale', sale, saysLost({ headers: { 'Idempotency-Key': 'k' } })))
      expect([sent.length, got.status]).toEqual([1, answer === 'no answer' ? null : answer.status])
    })
  }

  it('after another answer the count goes on: two of them and a 502 give the 502', async () => {
    const { client, sent } = serverSays(updating(), updating(), { status: 502 })
    const got = await outcome(client.post('/org/o1/sale', sale, { headers: { 'Idempotency-Key': 'k' } }))
    expect([sent.length, got.status, isOutcomeUnknown(got.error)]).toEqual([3, 502, true])
  })

  it('a request its caller gave up on while the client waited: it ends then, as given up', async () => {
    const gone = new AbortController()
    meanwhile = () => gone.abort()
    const { client, sent } = serverSays(updating(), { status: 200 })
    const got = await outcome(client.get('/org/o1/x', { signal: gone.signal }))
    expect([sent.length, got.error?.code, snackbar.visible]).toEqual([1, 'ERR_CANCELED', false])
  })
})

it('a request given up on ends the wait itself, not at its end', async () => {
  globalThis.setTimeout = realTimeout
  const gone = new AbortController()
  const { client, sent } = serverSays(updating(), { status: 200 })
  const asked = outcome(client.get('/org/o1/x', { signal: gone.signal }))
  realTimeout(() => gone.abort(), 20)
  const began = performance.now()
  expect([(await asked).error?.code, sent.length]).toEqual(['ERR_CANCELED', 1])
  expect(performance.now() - began).toBeLessThan(2000)
})

/** Review of #1703: that a later press did not run says nothing of the first, whose answer was lost. */
describe('a press whose earlier try had no answer', () => {
  const words = () => setRefusalTranslator((code, data) => refusalWords({ t: k => k, te: () => true }, code, data))
  /** One key's presses, and what each says: sold, may be recorded, or nothing was done. */
  function till(...answers: Answer[]) {
    const { client, sent } = serverSays(...answers)
    const attempt = createIdempotentAction()
    const press = async () => {
      const got = await outcome(client.post('/org/o1/sale', sale, saysLost({ headers: attempt.headers(sale) })))
      const lost = isOutcomeUnknown(got.error)
      return !got.error ? (attempt.settle(), 'sold') : attempt.settle(got.error) && lost ? 'may be recorded' : 'final'
    }
    return { press, sent }
  }

  it('a 502, then the hold three times, then the server: one key throughout, and never "nothing was done"', async () => {
    const stop = words()
    try {
      const { press, sent } = till({ status: 502 }, updating(), updating(), updating(), { status: 200 })
      expect([await press(), await press()]).toEqual(['may be recorded', 'may be recorded'])
      expect(snackbar.visible).toBe(false)
      expect(await press()).toBe('sold')
      expect(sent).toHaveLength(5)
      expect(new Set(sent.map(s => s.key)).size).toBe(1)
    } finally {
      stop()
    }
  })

  const beside: Array<[string, Answer]> = [
    ['a check before the route', { status: 503, data: { code: 'session_check_unavailable' } }],
    ['a device that moved', { status: 409, data: { code: 'fiscal_holder_moved' } }],
    ['a till in its update', { status: 409, data: { code: 'till_updating', waits: false } }],
    ['a right taken away', { status: 403, data: { code: 'capability_required' } }],
    ['the rate limit', { status: 429 }],
    ['the server\'s own fault', { status: 500 }],
    ['an org\'s address whose server is away', { status: 503, data: { code: 'address_offline' } }],
  ]
  for (const [what, answer] of beside) {
    it(`${what} does not end it`, async () => {
      const { press, sent } = till('no answer', answer, { status: 200 })
      expect([await press(), await press(), await press()]).toEqual(['may be recorded', 'may be recorded', 'sold'])
      expect(new Set(sent.map(s => s.key)).size).toBe(1)
    })
  }

  it('a refusal by the route, which looked for the key, ends it, and the next press is a new one', async () => {
    const { press, sent } = till('no answer', { status: 409, data: { code: 'fiscal_device_not_connected' }, headers: { 'idempotency-key-read': '1' } }, { status: 200 })
    expect([await press(), await press(), await press()]).toEqual(['may be recorded', 'final', 'sold'])
    expect(sent[1].key).toBe(sent[0].key)
    expect(sent[2].key).not.toBe(sent[0].key)
  })

  it('an org\'s address whose server is away may have sent it: the first press too keeps its key', async () => {
    const { press, sent } = till({ status: 503, data: { code: 'address_offline' } }, { status: 200 })
    expect([await press(), await press()]).toEqual(['may be recorded', 'sold'])
    expect(sent[1].key).toBe(sent[0].key)
  })

  it('a form that shows the server\'s words is told that it may be done, and one with no lost try keeps its own', async () => {
    const stop = words()
    try {
      const { client } = serverSays({ status: 502 }, updating('0'))
      const attempt = createIdempotentAction()
      const ask = async () => { const got = await outcome(client.post('/org/o1/pay', sale, { headers: attempt.headers(sale) })); attempt.settle(got.error); return got.error.response.data?.message }
      await ask()
      expect(await ask()).toBe('common.earlierTryUnanswered')
    } finally {
      stop()
    }
  })
})

/** ⚠ The code says "never sent". Said of a request that may have run, it books a sale twice. */
it('the ingress says the code the client knows, and nothing else of LGR says it', () => {
  const root = join(import.meta.dir, '../../../..')
  expect(readFileSync(join(root, 'packages/server/src/ingress.rs'), 'utf8')).toContain(`pub const HOLD_CODE: &str = "${SERVER_UPDATING_CODE}";`)
  const files = ['packages/*/src/**/*.{ts,vue,rs}', 'packages/desktop/src-tauri/src/**/*.rs'].flatMap(g => [...new Glob(g).scanSync({ cwd: root })])
  expect(files.length).toBeGreaterThan(1000)
  const says = files
    .map(p => p.replaceAll('\\', '/'))
    .filter(p => !p.startsWith('packages/tests/') && !p.includes('/node_modules/'))
    .filter(p => readFileSync(join(root, p), 'utf8').includes(SERVER_UPDATING_CODE))
  expect(says.sort()).toEqual(['packages/server/src/ingress.rs', 'packages/ui-shared/src/composables/idempotency.ts', 'packages/ui-shared/src/composables/useHttpClient.ts'])
})

describe('the same person in the same org, or not at all', () => {
  it('a newer token of the same session goes with the second send', async () => {
    const { client, sent } = serverSays(updating(), { status: 200 })
    meanwhile = () => signIn('p1')
    expect((await outcome(client.post('/org/o1/sale', sale))).status).toBe(200)
    expect(sent[1].bearer).not.toBe(sent[0].bearer)
  })

  for (const [what, change] of [
    ['another cashier signed in meanwhile', () => signIn('p2')],
    ['the tab went to another org', () => signIn('p1', 'o2')],
    ['the tab was signed out', () => setSession('', null)],
  ] as const) {
    it(`${what}: not sent again, and the 503 is the answer`, async () => {
      const { client, sent } = serverSays(updating(), { status: 200 })
      meanwhile = change
      const got = await outcome(client.post('/org/o1/sale', sale))
      expect([sent.length, got.status]).toEqual([1, 503])
    })
  }

  it('a sign-in, which nobody is signed in for, is sent again too', async () => {
    setSession('', null)
    const { client, sent } = serverSays(updating(), { status: 200 })
    expect((await outcome(client.post('/auth/login', { username: 'a' }))).status).toBe(200)
    expect(sent.map(s => s.bearer)).toEqual(['', ''])
  })

  /** A token this near its end is renewed before a request goes (`freshToken`). */
  const nearlyOver = (iid: string) => setSession(token({ id: `m-${iid}`, iid, orgId: 'o1', n: Math.random(), exp: Math.floor(Date.now() / 1000) + 5 }), { id: 'o1', slug: 'o1', name: 'o1' } as any)
  for (const [what, first] of [['a request sent again', [updating()]], ['a first send', []]] as const) {
    it(`${what}, another cashier signed in while its token was renewed: never sent as theirs`, async () => {
      const realFetch = globalThis.fetch
      g.fetch = async () => { await new Promise(r => realTimeout(r, 20)); signIn('p2'); return new Response('{}', { status: 503 }) }
      try {
        if (first.length) meanwhile = () => nearlyOver('p1')
        else nearlyOver('p1')
        const { client, sent } = serverSays(...first, { status: 200 })
        const got = await outcome(client.post('/org/o1/sale', sale))
        expect(sent).toHaveLength(first.length)
        expect(got.status).toBe(first.length ? 503 : 409)
        expect(got.error.response.data.code).toBe(first.length ? 'server_updating' : 'session_changed')
      } finally {
        g.fetch = realFetch
      }
    })
  }

  it('a sign-out in the hold is sent once: the tab stays signed in until its answer', async () => {
    const { client, sent } = serverSays(updating())
    expect((await outcome(client.post('/auth/logout'))).status).toBe(503)
    expect(sent).toHaveLength(1)
  })

  it('and not once somebody is: it was nobody\'s request', async () => {
    setSession('', null)
    const { client, sent } = serverSays(updating(), { status: 200 })
    meanwhile = () => signIn('p1')
    expect([(await outcome(client.post('/auth/login', { username: 'a' }))).status, sent.length]).toEqual([503, 1])
  })
})

describe('the words of the code', () => {
  for (const [lang, cat] of Object.entries({ en, bg, de, mk } as Record<string, any>)) {
    it(`${lang}: an earlier try with no answer, and a session that changed, have theirs`, () => {
      const say = (code: string) => refusalWords({ t: k => String(k.split('.').reduce((o: any, p) => o?.[p], cat) ?? k), te: () => true }, code)
      expect([say('earlier_try_unanswered'), say('session_changed')]).toEqual([cat.common.earlierTryUnanswered, cat.common.sessionChanged])
      expect(cat.common.earlierTryUnanswered.length * cat.common.sessionChanged.length).toBeGreaterThan(0)
    })
  }
  for (const [lang, cat] of Object.entries({ en, bg, de, mk } as Record<string, any>)) {
    it(`${lang}: has its own sentence`, () => {
      const said = refusalWords({ t: k => String(k.split('.').reduce((o: any, p) => o?.[p], cat) ?? k), te: () => true }, 'server_updating')
      expect(said).toBe(cat.common.serverUpdating)
      expect(said).not.toBe(cat.common.unexpectedError)
      expect(typeof said).toBe('string')
    })
  }
})
