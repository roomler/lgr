import { getOrg } from '../session/session'
import { freshToken } from '../session/refresh'

/**
 * #1286, "The server knows which till sells": the page's word to the hub about what it holds, so that a till with a
 * cart that has lines, a payment under way or a storno in hand is never taken for one that does not sell.
 *
 * - At its load (the sale page starts it), with nothing in hand.
 * - When a sale or a storno is in hand (`tillWordHold`), and again every 30 s while it is; when it is done.
 * - Every word not answered is said again every 10 s, so the page says it as soon as it reaches the hub after the
 *   hub or its own shell was away. A page the hub ties to its till (behind a shop's server, by the till's token)
 *   says its idle word again every 60 s too, so a hub back from an absence hears it soon.
 * - Each word names this page's load and counts on within it, and names its build (`<meta name="lgr-build">`).
 *
 * ⚠ Its own `fetch`, never the app's HTTP client: that one shows a snackbar for every network failure, and a word
 * said again every 10 s while the hub is away would fill the cashier's screen with them. Nothing here is ever shown.
 */

const IN_HAND_MS = 30_000
const IDLE_MS = 60_000
const RETRY_MS = 10_000
const TICK_MS = 5_000
const ANSWER_MS = 10_000

export type TillWordState = 'idle' | 'sale' | 'storno'
export interface TillHold {
  state: 'sale' | 'storno'
  /** The till session the sale is rung into, whose warehouse's device prints it. */
  sessionId?: string
  /** The sale a storno reverses. */
  documentId?: string
}

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

const load = randomId()
const loadedAt = new Date().toISOString()
let seq = 0
let started = false
/** The hub tied this page's word to its till. */
let tied = false
/** This session may not say it (403): said no more. */
let refused = false
let inFlight = false
let pending = false
let answeredAt = 0
let triedAt = 0
let lastAnswered = ''
const holds = new Map<symbol, TillHold>()

function build(): string {
  return typeof document !== 'undefined' ? document.querySelector('meta[name="lgr-build"]')?.getAttribute('content') ?? '' : ''
}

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

async function say(): Promise<void> {
  if (inFlight || refused) return
  const orgId = getOrg()?.id
  if (!orgId) return
  const word = current()
  const key = JSON.stringify(word)
  inFlight = true
  triedAt = Date.now()
  try {
    const token = await freshToken(30_000)
    const res = await fetch(`/api/org/${orgId}/trade/pos/till-word`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ load, seq: ++seq, build: build(), loadedAt, ...word }),
      signal: AbortSignal.timeout(ANSWER_MS),
    })
    if (res.status === 403) refused = true
    if (!res.ok) throw new Error(String(res.status))
    const data = await res.json().catch(() => /* a body that is not JSON: the word was heard, the tie is unknown */ null)
    tied = !!data?.till
    pending = false
    answeredAt = Date.now()
    lastAnswered = key
  } catch {
    pending = true
  } finally {
    inFlight = false
  }
  // What it holds changed while the word was on its way: say the new one now.
  if (!pending && JSON.stringify(current()) !== lastAnswered) void say()
}

function tick(): void {
  const now = Date.now()
  if (pending) {
    if (now - triedAt >= RETRY_MS) void say()
    return
  }
  const word = current()
  if (JSON.stringify(word) !== lastAnswered) void say()
  else if (word.state !== 'idle' ? now - answeredAt >= IN_HAND_MS : tied && now - answeredAt >= IDLE_MS) void say()
}

/** The page has loaded: say so, with nothing in hand, and keep saying what it holds. Once per load. */
export function startTillWord(): void {
  if (started || typeof window === 'undefined') return
  started = true
  void say()
  setInterval(tick, TICK_MS)
  window.addEventListener('online', () => { void say() })
}

/**
 * A sale or a storno this page holds: `set` it while it is in hand (null when it is not), `release` it when the
 * part that held it goes. Each change is said at once.
 */
export function tillWordHold(): { set: (hold: TillHold | null) => void; release: () => void } {
  const me = Symbol('till-hold')
  const changed = () => {
    if (!started) startTillWord()
    else if (JSON.stringify(current()) !== lastAnswered) void say()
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
}
