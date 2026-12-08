import { SESSION_COOKIE, isSameSiteRequest } from 'services/biz/session-token'
import { REFRESH_TTL_SECONDS } from 'services/biz/identity/refresh-token.service'

/** How long a session token — and the session cookie carrying it — lives. */
export const SESSION_TTL_SECONDS = 24 * 60 * 60

/** An Elysia cookie jar, as far as these helpers need it. */
type CookieJar = Record<string, { set: (options: Record<string, unknown>) => unknown }>

/**
 * The `__Host-auth` cookie for a freshly signed session token: one set of flags for every place
 * that signs one (password login, OAuth callback, OAuth and desktop redeems, OAuth sign-up, an org
 * switch).
 *
 * ⚠ Its lifetime is the TOKEN's. The OAuth callback used to set `maxAge: 7 days` on a 24-hour token,
 * so the cookie outlived the session it carried; five hand-copied blocks are how such a thing drifts.
 *
 * ⚠ `Secure` ALWAYS, `Path=/` and no `Domain`: the `__Host-` prefix requires all three, and a
 * browser silently drops a `__Host-` cookie that lacks one. Browsers treat `http://localhost` as
 * secure, so development and the e2e suite are unaffected (FR-20.72, plan step P0a-8).
 *
 * The SPAs authenticate with the bearer token they store, and the auth plugins prefer it
 * (`services/biz/session-token.ts`); this cookie serves only requests that carry no header.
 */
export function sessionCookie(token: string, ttlSeconds: number = SESSION_TTL_SECONDS) {
  return {
    value: token,
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    maxAge: ttlSeconds,
    path: '/',
  }
}

/**
 * Put a session in the browser: `__Host-auth` alone. The plain `auth` name, written beside it for
 * one release (P0a-8 release N), is neither written nor read since release N+1.
 */
export function setSessionCookie(cookie: CookieJar, token: string, ttlSeconds: number = SESSION_TTL_SECONDS): void {
  cookie[SESSION_COOKIE].set(sessionCookie(token, ttlSeconds))
}

/**
 * Sign the browser out of its session, with the attributes the cookie was set with.
 *
 * ⚠ Never `cookie.x.remove()`. Elysia's `remove()` sends no `Path` and no `Secure`, and a browser
 * ignores a `__Host-` cookie without them, so the removal of one is silently dropped.
 */
export function clearSessionCookie(cookie: CookieJar): void {
  cookie[SESSION_COOKIE].set({ ...sessionCookie('', 0), expires: new Date(0) })
}

// ── The refresh token (2026-12) ─────────────────────────────────────────────────────────────

/**
 * The refresh token's cookie: what keeps a person signed in past the 24-hour session
 * (`services/biz/identity/refresh-token.service.ts`). Only `POST /api/auth/refresh` and `POST /api/auth/logout` read
 * it; no auth plugin ever takes it for a session.
 *
 * ⚠ It is the one place the token lives on the client: never in a response body, never where page script can read it.
 * `SameSite=Strict`, so no other site's page makes the browser spend it, and `__Host-` (Secure, `Path=/`, no `Domain`)
 * for the reason the session cookie has it. It lives as long as the token it carries, and a refresh rotates both.
 */
export const REFRESH_COOKIE = '__Host-refresh'

export function refreshCookie(token: string, ttlSeconds: number = REFRESH_TTL_SECONDS) {
  return {
    value: token,
    httpOnly: true,
    secure: true,
    sameSite: 'strict' as const,
    maxAge: ttlSeconds,
    path: '/',
  }
}

export function setRefreshCookie(cookie: CookieJar, token: string): void {
  cookie[REFRESH_COOKIE].set(refreshCookie(token))
}

/** ⚠ With the attributes it was set with, never `cookie.x.remove()` (see `clearSessionCookie`). */
export function clearRefreshCookie(cookie: CookieJar): void {
  cookie[REFRESH_COOKIE].set({ ...refreshCookie('', 0), expires: new Date(0) })
}

/**
 * The refresh token a request presents, if any. Like the session cookie (FR-20.72), it is ignored on a request from
 * another origin of the same site: `SameSite` stops other SITES, not an org's own address under lgrai.app.
 */
export function refreshCookieValue(
  cookie: Record<string, { value?: unknown } | undefined> | undefined,
  headers: Record<string, string | undefined> | undefined,
): string {
  if (isSameSiteRequest(headers)) return ''
  const value = cookie?.[REFRESH_COOKIE]?.value
  return typeof value === 'string' ? value : ''
}
