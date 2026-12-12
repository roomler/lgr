import {
  adoptRefreshed,
  decodeClaims,
  getToken,
  msLeft,
  onTokenChange,
  refreshBearer,
  sameSession,
  type SessionApi,
} from './session'

/**
 * Refresh tokens (2026-12), the browser's half: what keeps a tab signed in past its 24-hour session.
 *
 * The browser holds a refresh token in the httpOnly `__Host-refresh` cookie, which no script can read. A tab trades
 * it, with its own token as the bearer (even an expired one: it names which session goes on), at
 * `POST /api/auth/refresh` for a fresh session token, and the server rotates the cookie on every trade. The new token
 * goes into this tab through `adoptRefreshed`, which takes it only while the tab still holds the token presented, so
 * a switch or a sign-in that happened meanwhile wins.
 *
 *   - Proactive: when less than an hour is left, at start, on focus and on becoming visible, and by a timer armed for
 *     an hour before the token runs out. A refresh that got no answer is tried again a minute later, then less often.
 *   - Reactive: a 401 from the API refreshes once and the request is sent again, once (`after401`, `useHttpClient`);
 *     only when the refresh is refused does the tab sign out (`recoverFrom401`). A refresh that failed for want of a
 *     network signs nobody out.
 *   - A NEW tab whose new-tab default has run out comes back signed in from the cookie (`restoreSession`, which the
 *     router guard awaits before its first decision): no flash of the login page.
 *
 * One refresh at a time: in a tab (single flight) and across the browser's tabs (`navigator.locks`, where there is
 * one; without it the server's 60-second grace lets two tabs trade the same token). A token the server refused is
 * not offered again by this tab. Only a PERSON's session is refreshed (a token with `iid`): a membership no person is
 * linked to has no refresh token to trade. A till's PIN session is a person's too, and the server keeps it one.
 *
 * ⚠ The storage keys stay in `./session.ts`: this module reads and writes the tab's session only through it.
 */

/** Refresh proactively once less than this is left. */
export const REFRESH_AHEAD_MS = 60 * 60 * 1000
/** A refresh that has not answered by then failed; the tab keeps what it has. */
const REFRESH_TIMEOUT_MS = 15_000
/** A proactive refresh that got no answer is tried again after this, doubling up to `RETRY_MAX_MS`. */
export const RETRY_MS = 60_000
const RETRY_MAX_MS = 15 * 60_000
/** setTimeout's ceiling (2^31 - 1 ms): a longer delay would fire at once. */
const MAX_TIMER_MS = 2_147_483_647
const LOCK_NAME = 'lgr-session-refresh'
/**
 * After a refresh, the proactive paths wait this long before the next. Only a wrong clock makes them want one sooner:
 * a till whose clock runs a day ahead sees every fresh token as already run out, and would otherwise trade the cookie
 * in a loop. The reactive path (a 401) is never held back: the server's refusal is not a matter of this clock.
 */
export const MIN_PROACTIVE_GAP_MS = 10 * 60 * 1000

/**
 * - `refreshed`: the tab holds a fresh token now;
 * - `refused`: the server refused (signed out, reused, the password changed, the membership ended): sign in again;
 * - `failed`: no answer, or not one that says anything (a network failure, a 5xx): try again later;
 * - `none`: nothing to refresh (no session, or one that has no refresh token), or the tab moved on meanwhile.
 */
export type RefreshOutcome = 'refreshed' | 'refused' | 'failed' | 'none'

/**
 * What a 401 leads to (`after401`):
 * - `retry`: send the request again, once, with the token the tab holds now (refreshed, or a newer one of the same
 *   session that another request brought);
 * - `keep`: the refresh got no answer: only this request fails, the tab keeps its session;
 * - `give-up`: nothing to retry with: the 401 signs this tab out, as it always did.
 */
export type RefusalStep = 'retry' | 'keep' | 'give-up'

export interface RefreshDeps {
  session: Pick<SessionApi, 'getToken' | 'refreshBearer' | 'adoptRefreshed' | 'msLeft'>
  /** `POST /api/auth/refresh` with this bearer: the status and the token answered. Rejects when there is no answer. */
  post(bearer: string): Promise<{ status: number; token?: string }>
  /** Run `fn` holding the browser-wide refresh lock; without one, just run it. */
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  now?: () => number
}

/**
 * Whether `token` is a session the server may keep a refresh token for: a person's (`iid`). A till's PIN session too
 * (2026-12): the server decides, and refreshes it into a PIN session again, at its till only, or refuses.
 */
export function refreshable(token: string): boolean {
  return !!decodeClaims(token)?.iid
}

export function createRefresher(deps: RefreshDeps) {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const withLock = deps.withLock ?? (<T>(fn: () => Promise<T>) => fn())
  const now = deps.now ?? (() => Date.now())
  /** Bearers the server refused: offering them again would only be refused again. */
  const refused = new Set<string>()
  let inFlight: Promise<RefreshOutcome> | null = null
  let timer: unknown = null
  let lastRefreshed: number | null = null
  /** Proactive refreshes in a row that got no answer: how long the next one waits. */
  let failures = 0
  /** A proactive refresh so soon after the last would only mean this clock is wrong. */
  const tooSoon = () => lastRefreshed !== null && now() - lastRefreshed < MIN_PROACTIVE_GAP_MS

  async function attempt(): Promise<RefreshOutcome> {
    // Read under the lock: another tab's refresh may have rotated the cookie while this one waited.
    const bearer = deps.session.refreshBearer()
    if (!bearer || !refreshable(bearer)) return 'none'
    if (refused.has(bearer)) return 'refused'
    let answer: { status: number; token?: string }
    try {
      answer = await deps.post(bearer)
    } catch {
      // No answer (offline, a timeout): nothing is known about the session, so nothing changes.
      return 'failed'
    }
    if (answer.status === 200 && answer.token) {
      // Before the adoption, whose token-change event re-arms the timer and must already see this refresh.
      lastRefreshed = now()
      failures = 0
      return deps.session.adoptRefreshed(bearer, answer.token) ? 'refreshed' : 'none'
    }
    if (answer.status === 400 || answer.status === 401) {
      refused.add(bearer)
      return 'refused'
    }
    return 'failed'
  }

  /** Trade the refresh cookie for a fresh token for this tab. Concurrent callers share one trade. */
  function refreshSession(): Promise<RefreshOutcome> {
    if (!inFlight) {
      inFlight = withLock(attempt)
        .catch((): RefreshOutcome => {
          // The lock itself failed (an attempt never throws): as good as no answer.
          return 'failed'
        })
        .finally(() => {
          inFlight = null
        })
    }
    return inFlight
  }

  /** The token to judge: this tab's own, or the new-tab default it has not adopted yet. */
  const current = () => deps.session.getToken() || deps.session.refreshBearer()

  function stop(): void {
    if (timer !== null) clearTimer(timer)
    timer = null
  }

  function arm(ms: number): void {
    stop()
    timer = setTimer(() => {
      timer = null
      void check()
    }, Math.min(Math.max(ms, 0), MAX_TIMER_MS))
  }

  /** A proactive refresh, tried again later when it got no answer. */
  async function proactive(): Promise<RefreshOutcome> {
    const outcome = await refreshSession()
    if (outcome === 'failed') {
      failures++
      arm(Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS))
    }
    return outcome
  }

  /** Arm the timer for an hour before this tab's token runs out (or refresh now when that is past). */
  function schedule(): void {
    stop()
    const token = current()
    if (!token || !refreshable(token) || refused.has(token)) return
    const due = deps.session.msLeft(token) - REFRESH_AHEAD_MS
    if (!Number.isFinite(due)) return
    const gap = tooSoon() ? MIN_PROACTIVE_GAP_MS - (now() - (lastRefreshed ?? 0)) : 0
    const wait = Math.max(due, gap)
    if (wait <= 0) {
      void proactive()
      return
    }
    arm(wait)
  }

  /** Refresh when less than an hour is left, else (re)arm the timer. At start, on focus, on becoming visible. */
  function check(): Promise<RefreshOutcome> {
    const token = current()
    if (token && refreshable(token) && deps.session.msLeft(token) < REFRESH_AHEAD_MS && !tooSoon()) return proactive()
    schedule()
    return Promise.resolve('none')
  }

  /**
   * A token with at least `minMs` left, refreshed first when it has less: for every request (`useHttpClient`) and for
   * whoever hands the token on outside it (a WebSocket's first message). '' when the tab has no session.
   */
  async function freshToken(minMs = 60_000): Promise<string> {
    const token = current()
    if (token && refreshable(token) && deps.session.msLeft(token) < minMs && !tooSoon()) await refreshSession()
    return deps.session.getToken()
  }

  /**
   * Before a page decides whether this tab is signed in: a tab whose token ran out, or a new tab whose default did,
   * is signed in again from the refresh cookie first. Quick when the token is live.
   */
  async function restoreSession(): Promise<void> {
    const own = deps.session.getToken()
    if (own && (deps.session.msLeft(own) > 0 || tooSoon())) return
    const bearer = deps.session.refreshBearer()
    if (bearer && refreshable(bearer)) await refreshSession()
  }

  /**
   * The API refused a request that carried `sent` (a 401). Refresh, unless the tab already holds a newer token of the
   * same session, and say whether the request is worth sending again. The caller sends it again at most once.
   */
  async function after401(sent: string): Promise<RefusalStep> {
    let held = deps.session.getToken()
    if (!held || held === sent) {
      if ((await refreshSession()) === 'failed') return 'keep'
      held = deps.session.getToken()
    }
    if (!held || held === sent) return 'give-up'
    // Never as another person, nor in another org: a switch meanwhile reloads the tab instead (`recoverFrom401`).
    if (sent && !sameSession(decodeClaims(held), decodeClaims(sent))) return 'give-up'
    return 'retry'
  }

  return { refreshSession, schedule, check, freshToken, restoreSession, after401, stop }
}

// ── The browser binding ──────────────────────────────────────────────────────────────────────

async function postRefresh(bearer: string): Promise<{ status: number; token?: string }> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS)
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}` },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!res.ok) return { status: res.status }
    const body: unknown = await res.json().catch(() => {
      // An answer that is not JSON carries no token: the trade failed.
      return null
    })
    const token = body && typeof body === 'object' ? (body as { token?: unknown }).token : undefined
    return typeof token === 'string' && token ? { status: res.status, token } : { status: 502 }
  } finally {
    clearTimeout(timeout)
  }
}

/** One refresh at a time across the browser's tabs, where the browser has Web Locks (a secure context does). */
async function browserLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks || typeof locks.request !== 'function') return fn()
  // The lock is held until the callback's promise settles, and `request` resolves with that promise's value. The DOM
  // typing says Promise<Promise<T>>; `await` unwraps it to what it is.
  return await locks.request(LOCK_NAME, () => fn())
}

let browser: ReturnType<typeof createRefresher> | null = null
let started = false

function refresher(): ReturnType<typeof createRefresher> {
  if (!browser) {
    browser = createRefresher({
      session: { getToken, refreshBearer, adoptRefreshed, msLeft },
      post: postRefresh,
      withLock: browserLock,
    })
  }
  return browser
}

/**
 * Install the proactive refresh in this tab, once: a check now, on focus and on becoming visible, and the timer,
 * re-armed whenever the tab's token changes. The HTTP client and the router guard call it, so no app can forget it.
 * Without a window (server code, a test) it does nothing.
 */
export function startSessionRefresh(): void {
  if (started || typeof window === 'undefined' || typeof document === 'undefined') return
  if (typeof window.addEventListener !== 'function' || typeof document.addEventListener !== 'function') return
  if (typeof fetch !== 'function' || typeof AbortController === 'undefined') return
  started = true
  const r = refresher()
  onTokenChange(() => r.schedule())
  window.addEventListener('focus', () => void r.check())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void r.check()
  })
  void r.check()
}

export const refreshSession = () => refresher().refreshSession()
export const freshToken = (minMs?: number) => {
  startSessionRefresh()
  return refresher().freshToken(minMs)
}
export const restoreSession = () => {
  startSessionRefresh()
  return refresher().restoreSession()
}
export const after401 = (sent: string) => refresher().after401(sent)
