import { claims, getOrg, personKey } from '../session/session'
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
 *   holds the credential's own till only. Its answer confirms the window is a till's (`till: true`).
 * - **A sale or a storno in hand** (`tillWordHold`), from the sale page, the back office's cash-sale form and the
 *   storno's dialog: said at once, again every 30 s while it is, and "done" when it ends. With the person's session
 *   (`POST /org/:orgId/trade/pos/till-word`), which names the device it prints on; and in a till's window ALSO on the
 *   till's own route, by its credential, so that a person who may not say it (a 403), a session that has lapsed or a
 *   person's route that fails for good never leaves the till free while something is in hand. Outside a till's
 *   window (a browser, a desktop registered to the cloud) only these words are said, on the person's route alone.
 * - **The person** is read at every word: a refusal (403) silences the person's route for that person only, and a
 *   new person (a PIN sign-in, which changes the person without a reload) is asked again at once.
 * - Every word not answered is said again every 10 s, so the page says it as soon as it reaches the hub after the
 *   hub or its own shell was away; a 503 (its row taken by others every time) is not an answer. A refusal of the
 *   till's route (a key rotated, a credential refused for a while) is tried again after a back-off, 10 s doubling up
 *   to 5 minutes while the page holds nothing, and to 20 s while a sale or a storno is in hand (well within the 90 s a
 *   word holds), never given up: only an answer that the request carried no till's credential at all
 *   (`till_required`, a loopback page that is no shell's proxy) ends the till's route for the page's life.
 * - Each word names this page's load and counts on within it, and names its build (`<meta name="lgr-build">`).
 *
 * ⚠ Its own `fetch`, never the app's HTTP client: that one shows a snackbar for every network failure, and a word
 * said again every 10 s while the hub is away would fill the cashier's screen with them. Nothing here is ever shown.
 */

export const IN_HAND_MS = 30_000
export const IDLE_MS = 60_000
export const RETRY_MS = 10_000
export const TICK_MS = 5_000
/** The till's route, refused, is tried again after 10 s, doubling, at most this long apart while nothing is in hand. */
export const TILL_BACKOFF_MAX_MS = 5 * 60_000
/** ...and at most this long apart while a sale or a storno is in hand: well within the 90 s a word holds. */
export const TILL_BACKOFF_IN_HAND_MS = 20_000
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
  /** Who is signed in now ('' for nobody): a PIN sign-in changes it without a reload. */
  person: () => string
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

/**
 * The sale page's hold from its own state, named as `PosTerminalView.vue` names it: its cart, its payment under way
 * (`selling`), its answer lost, and its open session, whose `_id` the sale is rung into (`ringUpSale`).
 */
export function saleHoldOfPage(page: { cart: readonly unknown[]; selling: boolean; answerLost: boolean; activeSession: { _id: string } | null }): TillHold | null {
  return saleHold({ lines: page.cart.length, selling: page.selling, answerLost: page.answerLost, sessionId: page.activeSession?._id })
}

/**
 * The back office's cash-sale form's hold, from its own state as `CashSaleTerminal.vue` names it: a new sale (not
 * `readonly`, a saved one is) whose cart has lines (`form.lines` with a product), or its save under way (`loading`),
 * rung into the author's open session (`openSession`), on whose device it prints. A save whose answer was lost keeps
 * its lines on the form, and so its hold.
 */
export function cashSaleHoldOfForm(form: {
  readonly: boolean
  lines: ReadonlyArray<{ productId?: unknown }>
  loading: boolean
  openSession: { _id: string } | null
}): TillHold | null {
  if (form.readonly) return null
  return saleHold({ lines: form.lines.filter(l => !!l?.productId).length, selling: form.loading, answerLost: false, sessionId: form.openSession?._id })
}

/**
 * The storno dialog's hold from its own state, named as `StornoDialog.vue` names it: open (`modelValue`), its request
 * on its way (`submitting`), the sale it reverses, whether that sale prints on a till (`needsSession`: one rung in the
 * back office prints nothing), and the session it is reversed into (`targetSession`, by `id` or `_id` as its read gives
 * it), else the sale's own.
 */
export function stornoHoldOfDialog(dialog: {
  modelValue: boolean
  submitting: boolean
  sale?: { id?: string; sessionId?: string } | null
  needsSession: boolean
  targetSession?: { id?: string; _id?: string } | null
}): TillHold | null {
  return stornoHold({
    open: dialog.modelValue,
    submitting: dialog.submitting,
    saleId: dialog.sale?.id,
    printsOnTill: dialog.needsSession,
    sessionId: dialog.targetSession?.id ?? dialog.targetSession?._id ?? dialog.sale?.sessionId,
  })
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

type Route = 'till' | 'person'
type Word = { state: TillWordState; sessionId?: string; documentId?: string }
/** What became of a word on one route: kept, refused for good (said no more there), or to be said again. */
type Outcome = 'ok' | 'refused' | 'retry'

export function createTillWord(env: TillWordEnv): TillWord {
  const load = env.randomId()
  const loadedAt = new Date(env.now()).toISOString()
  let seq = 0
  let started = false
  /** In a till's window: until the hub answers that the request carried no till's credential at all. */
  let tillWindow = false
  /** The hub tied this page's word to its till. */
  let tied = false
  /** The till's route, refused: how many times in a row, and when last. */
  let tillRefusals = 0
  let tillRefusedAt = 0
  /** The person whose word in hand the hub refused (403): their route is said no more, until another signs in. */
  let refusedPerson: string | null = null
  /** A word in hand the person's route kept, which its "done" ends there too. */
  let personHolds = false
  let inFlight: Promise<void> | null = null
  let pending = false
  let answeredAt = 0
  let triedAt = 0
  /** The last word heard, the routes it went by and the person it went as; null before any. */
  let heard: { word: string; routes: Route[]; person: string } | null = null
  const holds = new Map<symbol, TillHold>()

  /** What the page holds now: a storno before a sale, since it names the sale it reverses. */
  function current(): Word {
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

  /**
   * Not before when the till's route is tried again after its refusals: 10 s doubling, up to 5 minutes while the page
   * holds nothing, and up to 20 s while it holds a sale or a storno, whenever it took it in hand.
   */
  function tillNextAt(word: Word): number {
    if (!tillRefusals) return 0
    const cap = word.state === 'idle' ? TILL_BACKOFF_MAX_MS : TILL_BACKOFF_IN_HAND_MS
    return tillRefusedAt + Math.min(RETRY_MS * 2 ** (tillRefusals - 1), cap)
  }

  function personMaySay(): boolean {
    return !!env.orgId() && refusedPerson !== env.person()
  }

  /**
   * Where a word goes. A word in hand: the till's own route in a till's window, and the person's whenever there is
   * one who may say it. Idle: the till's route in a till's window, and the person's as the "done" of a word in hand
   * it kept. 'later': a word in hand with nobody signed in outside a till's window, said once someone is.
   */
  function routesOf(word: Word): Route[] | 'later' {
    const routes: Route[] = []
    if (tillWindow) routes.push('till')
    if (word.state === 'idle') {
      if (personHolds && personMaySay()) routes.push('person')
      return routes
    }
    if (personMaySay()) routes.push('person')
    if (!routes.length && !env.orgId()) return 'later'
    return routes
  }

  /** Whether what the page holds, or who may say it, changed since the last word heard. */
  function needsSay(): boolean {
    const word = current()
    if (!heard || JSON.stringify(word) !== heard.word) return true
    const routes = routesOf(word)
    if (routes === 'later') return false
    // A person who may say it now and did not then: a PIN sign-in after a refusal, or after nobody.
    return routes.includes('person') && (!heard.routes.includes('person') || heard.person !== env.person())
  }

  async function send(word: Word, via: Route): Promise<Response> {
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

  async function sayOn(word: Word, via: Route): Promise<Outcome> {
    const person = env.person()
    let res: Response
    try {
      res = await send(word, via)
    } catch {
      return 'retry'
    }
    if (via === 'till') {
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        const data: any = await res.json().catch(() => /* a refusal with no body of ours: not a proof, tried again */ null)
        if (res.status === 401 && data?.code === 'till_required') {
          // The request carried no till's credential: no shell's proxy stands behind this page (a loopback page of
          // a developer's). Proven, so the till's route ends for the page's life.
          tillWindow = false
          tied = false
          return 'refused'
        }
        // A credential refused for a while (a key rotated, a token being renewed): tried again, later each time.
        tillRefusals++
        tillRefusedAt = env.now()
        return 'retry'
      }
      if (!res.ok) return 'retry'
      const data: any = await res.json().catch(() => /* a body that is not JSON: the word was heard, the tie is unknown */ null)
      tied = !!data?.till
      tillRefusals = 0
      return 'ok'
    }
    if (res.status === 403) {
      refusedPerson = person
      return 'refused'
    }
    if (!res.ok) return 'retry'
    personHolds = word.state !== 'idle'
    return 'ok'
  }

  async function sayNow(): Promise<void> {
    const word = current()
    const routes = routesOf(word)
    triedAt = env.now()
    if (routes === 'later') {
      pending = true
      return
    }
    const person = env.person()
    let again = false
    const said: Route[] = []
    // The till's route first: a word in hand the person's route keeps after it (a higher count) names its device.
    for (const via of routes) {
      if (via === 'till' && env.now() < tillNextAt(word)) {
        again = true
        continue
      }
      const outcome = await sayOn(word, via)
      if (outcome === 'retry') again = true
      if (outcome === 'ok') said.push(via)
    }
    if (word.state === 'idle' && !routes.includes('person')) personHolds = false
    pending = again
    if (again) return
    answeredAt = env.now()
    heard = { word: JSON.stringify(word), routes: said, person }
  }

  function say(): void {
    if (inFlight) return
    inFlight = sayNow().finally(() => {
      inFlight = null
      // What it holds, or who may say it, changed while the word was on its way: say it now.
      if (!pending && needsSay()) say()
    })
  }

  function tick(): void {
    const now = env.now()
    if (pending) {
      if (now - triedAt >= RETRY_MS) say()
      return
    }
    if (needsSay()) say()
    else if (current().state !== 'idle' ? now - answeredAt >= IN_HAND_MS : tied && now - answeredAt >= IDLE_MS) say()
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
        else if (needsSay()) say()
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

/** The globals a page's word reads: the browser's, or a test's. */
export interface PageGlobals {
  location?: { hostname: string }
  document?: { querySelector: (selector: string) => { getAttribute: (name: string) => string | null } | null }
  fetch: (url: string, init: RequestInit) => Promise<Response>
  setInterval: (fn: () => void, ms: number) => unknown
  addEventListener?: (type: string, fn: () => void) => void
}

/** The session's side of the word: the browser's session, or a test's. */
export type PageSession = Pick<TillWordEnv, 'orgId' | 'token' | 'person'>

const browserSession: PageSession = {
  orgId: () => getOrg()?.id,
  token: () => freshToken(30_000),
  person: () => personKey(claims()),
}

/**
 * The page's world from its globals. A till's window is the shell's loopback proxy (`127.0.0.1`); its build is the
 * one `index.html` names.
 */
export function pageEnv(g: PageGlobals, session: PageSession = browserSession): TillWordEnv {
  return {
    now: () => Date.now(),
    fetch: (url, init) => g.fetch(url, init),
    ...session,
    build: () => g.document?.querySelector('meta[name="lgr-build"]')?.getAttribute('content') ?? '',
    tillWindow: () => g.location?.hostname === '127.0.0.1',
    every: (fn, ms) => { g.setInterval(fn, ms) },
    onOnline: fn => g.addEventListener?.('online', () => fn()),
    randomId,
  }
}

let page: TillWord | null = null
function thisPage(): TillWord {
  page ??= createTillWord(pageEnv(window as unknown as PageGlobals))
  return page
}

/**
 * The page has loaded: say so, and keep saying what it holds. Once per load; the app calls it at its start
 * (`web/src/main.ts`), before anything else can fail, whatever page it opens on. Nothing outside a browser.
 */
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
