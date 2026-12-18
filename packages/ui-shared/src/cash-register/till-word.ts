import { getOrg } from '../session/session'
import { freshToken } from '../session/refresh'

/**
 * #1286, "The server knows which till sells": the page's word to the hub about what it holds, so that a till with a
 * cart that has lines, a payment under way or a storno in hand is never taken for one that does not sell, and an
 * idle till whose page has loaded is never taken for one whose page is from before this version.
 *
 * - **At the app's load, in a till's window**, whatever page it opens on (the PIN pad, the journal, the devices, a
 *   `startPath`), signed in or not: "idle", and again every 60 s (`web/src/main.ts` starts it). A till's window is
 *   the shell's loopback proxy, `http://127.0.0.1:<port>` (`desktop/src-tauri/src/proxy.rs`), which adds the till's
 *   own credential to every request: the word goes to `POST /api/till-word`, which needs no signed-in person and
 *   takes "idle" only. Its answer confirms the window is a till's (`till: true`); a refusal ends these words.
 * - **A sale or a storno in hand** (`tillWordHold`), from the sale page and the storno's dialog: said at once with
 *   the person's session (`POST /org/:orgId/trade/pos/till-word`), again every 30 s while it is, and "done" when it
 *   ends. Outside a till's window (a browser, a desktop registered to the cloud) only these are said.
 * - Every word not answered is said again every 10 s, so the page says it as soon as it reaches the hub after the
 *   hub or its own shell was away; a 503 (its row taken by others every time) is not an answer.
 * - Each word names this page's load and counts on within it, and names its build (`<meta name="lgr-build">`).
 *
 * ⚠ Its own `fetch`, never the app's HTTP client: that one shows a snackbar for every network failure, and a word
 * said again every 10 s while the hub is away would fill the cashier's screen with them. Nothing here is ever shown.
 */

export const IN_HAND_MS = 30_000
export const IDLE_MS = 60_000
export const RETRY_MS = 10_000
export const TICK_MS = 5_000
const ANSWER_MS = 10_000

export type TillWordState = 'idle' | 'sale' | 'storno'
export interface TillHold {
  state: 'sale' | 'storno'
  /** The till session the sale is rung into, whose warehouse's device prints it. */
  sessionId?: string
  /** The sale a storno reverses. */
  documentId?: string
}

/** What the page needs from its world: the globals, or a test's fakes. */
export interface TillWordEnv {
  now: () => number
  fetch: (url: string, init: RequestInit) => Promise<Response>
  /** The signed-in org, if any. */
  orgId: () => string | undefined
  /** The person's bearer, fresh. */
  token: () => Promise<string | null | undefined>
  build: () => string
  /** Whether this page runs in a till's window behind a shop's server: the shell's loopback origin. */
  tillWindow: () => boolean
  every: (fn: () => void, ms: number) => void
  onOnline: (fn: () => void) => void
  randomId: () => string
}

/** The sale page's hold: a cart with lines, a payment under way, or its answer lost. */
export function saleHold(p: { lines: number; selling: boolean; answerLost: boolean; sessionId?: string | null }): TillHold | null {
  if (!(p.lines > 0 || p.selling || p.answerLost)) return null
  return { state: 'sale', ...(p.sessionId ? { sessionId: p.sessionId } : {}) }
}

/**
 * The storno dialog's hold: from its opening until it closes, its request on its way and an answer lost among it
 * (the dialog stays open on either). A back-office sale's storno prints nothing (`printsOnTill` false): no hold.
 */
export function stornoHold(p: { open: boolean; submitting: boolean; saleId?: string | null; printsOnTill: boolean; sessionId?: string | null }): TillHold | null {
  if (!(p.open || p.submitting) || !p.saleId || !p.printsOnTill) return null
  return { state: 'storno', documentId: p.saleId, ...(p.sessionId ? { sessionId: p.sessionId } : {}) }
}

export interface TillWord {
  /** The page has loaded: say so, and keep saying what it holds. Once per load. */
  start: () => void
  hold: () => { set: (hold: TillHold | null) => void; release: () => void }
  /** The timer's beat (exported for the tests, which beat it by hand). */
  tick: () => void
  /** Settles once every word on its way has its answer (tests). */
  idle: () => Promise<void>
  readonly load: string
}

const IDLE_KEY = JSON.stringify({ state: 'idle' })

export function createTillWord(env: TillWordEnv): TillWord {
  const load = env.randomId()
  const loadedAt = new Date(env.now()).toISOString()
  let seq = 0
  let started = false
  /** In a till's window, until the hub says it is not (its credential refused). */
  let tillWindow = false
  /** The hub tied this page's word to its till. */
  let tied = false
  /** This person may not say a word in hand (403): said no more. */
  let personRefused = false
  let inFlight: Promise<void> | null = null
  let pending = false
  let answeredAt = 0
  let triedAt = 0
  /** The last word the hub heard, '' before any. */
  let lastAnswered = ''
  const holds = new Map<symbol, TillHold>()

  /** What the page holds now: a storno before a sale, since it names the sale it reverses. */
  function current(): { state: TillWordState; sessionId?: string; documentId?: string } {
    const all = [...holds.values()]
    const storno = all.find(h => h.state === 'storno')
    const sale = all.find(h => h.state === 'sale')
    if (!storno && !sale) return { state: 'idle' }
    const sessionId = sale?.sessionId ?? storno?.sessionId
    return {
      state: storno ? 'storno' : 'sale',
      ...(sessionId ? { sessionId } : {}),
      ...(storno?.documentId ? { documentId: storno.documentId } : {}),
    }
  }

  /** Where a word goes: the till's own route, the person's, nowhere (nothing to say), or later (no session yet). */
  function routeOf(word: { state: TillWordState }): 'till' | 'person' | 'nothing' | 'later' {
    if (word.state === 'idle') {
      if (tillWindow) return 'till'
      // Outside a till's window an idle word names no till: said only as the "done" of a word in hand.
      return lastAnswered && lastAnswered !== IDLE_KEY && env.orgId() && !personRefused ? 'person' : 'nothing'
    }
    if (personRefused) return 'nothing'
    return env.orgId() ? 'person' : 'later'
  }

  async function send(word: ReturnType<typeof current>, via: 'till' | 'person'): Promise<Response> {
    const body = JSON.stringify({ load, seq: ++seq, build: env.build(), loadedAt, ...word })
    if (via === 'till') {
      return env.fetch('/api/till-word', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(ANSWER_MS),
      })
    }
    const token = await env.token()
    return env.fetch(`/api/org/${env.orgId()}/trade/pos/till-word`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body,
      signal: AbortSignal.timeout(ANSWER_MS),
    })
  }

  async function sayNow(): Promise<void> {
    const word = current()
    const key = JSON.stringify(word)
    const via = routeOf(word)
    if (via === 'nothing') {
      pending = false
      lastAnswered = key
      return
    }
    if (via === 'later') {
      pending = true
      triedAt = env.now()
      return
    }
    triedAt = env.now()
    try {
      const res = await send(word, via)
      if (via === 'till' && (res.status === 401 || res.status === 403 || res.status === 404)) {
        // Not a till's window after all (a loopback address that is no shell's proxy): only words in hand, then.
        tillWindow = false
        tied = false
        pending = false
        lastAnswered = ''
        return
      }
      if (via === 'person' && res.status === 403) {
        personRefused = true
        pending = false
        lastAnswered = key
        return
      }
      if (!res.ok) throw new Error(String(res.status))
      const data: any = await res.json().catch(() => /* a body that is not JSON: the word was heard, the tie is unknown */ null)
      if (via === 'till') tied = !!data?.till
      pending = false
      answeredAt = env.now()
      lastAnswered = key
    } catch {
      pending = true
    }
  }

  function say(): void {
    if (inFlight) return
    inFlight = sayNow().finally(() => {
      inFlight = null
      // What it holds changed while the word was on its way: say the new one now.
      if (!pending && JSON.stringify(current()) !== lastAnswered) say()
    })
  }

  function tick(): void {
    const now = env.now()
    if (pending) {
      if (now - triedAt >= RETRY_MS) say()
      return
    }
    const word = current()
    if (JSON.stringify(word) !== lastAnswered) say()
    else if (word.state !== 'idle' ? now - answeredAt >= IN_HAND_MS : tied && now - answeredAt >= IDLE_MS) say()
  }

  function start(): void {
    if (started) return
    started = true
    tillWindow = env.tillWindow()
    say()
    env.every(tick, TICK_MS)
    env.onOnline(say)
  }

  return {
    load,
    start,
    hold() {
      const me = Symbol('till-hold')
      const changed = () => {
        if (!started) start()
        else if (JSON.stringify(current()) !== lastAnswered) say()
      }
      return {
        set(hold) {
          const before = JSON.stringify(holds.get(me) ?? null)
          if (hold) holds.set(me, hold)
          else holds.delete(me)
          if (JSON.stringify(hold) !== before) changed()
        },
        release() {
          if (holds.delete(me)) changed()
        },
      }
    },
    tick,
    async idle() {
      while (inFlight) await inFlight
    },
  }
}

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

let page: TillWord | null = null
function thisPage(): TillWord {
  page ??= createTillWord({
    now: () => Date.now(),
    fetch: (url, init) => fetch(url, init),
    orgId: () => getOrg()?.id,
    token: () => freshToken(30_000),
    build: () => (typeof document !== 'undefined' ? document.querySelector('meta[name="lgr-build"]')?.getAttribute('content') ?? '' : ''),
    tillWindow: () => typeof location !== 'undefined' && location.hostname === '127.0.0.1',
    every: (fn, ms) => { setInterval(fn, ms) },
    onOnline: fn => window.addEventListener('online', () => fn()),
    randomId,
  })
  return page
}

/** The page has loaded: say so, and keep saying what it holds. Once per load; the app calls it at its start. */
export function startTillWord(): void {
  if (typeof window === 'undefined') return
  thisPage().start()
}

/**
 * A sale or a storno this page holds: `set` it while it is in hand (null when it is not), `release` it when the
 * part that held it goes. Each change is said at once.
 */
export function tillWordHold(): { set: (hold: TillHold | null) => void; release: () => void } {
  if (typeof window === 'undefined') return { set: () => undefined, release: () => undefined }
  return thisPage().hold()
}
