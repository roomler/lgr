import axios, { type AxiosInstance, type AxiosRequestConfig, type InternalAxiosRequestConfig } from 'axios'
import { useSnackbar } from './useSnackbar'
import { decodeClaims, getToken, recoverFrom401, sameSession } from '../session/session'
import { after401, freshToken, startSessionRefresh, type RefusalStep } from '../session/refresh'
import { portalHref } from '../nav/navigate'
import { currentReturnPath, signInPath } from '../nav/return-path'
import { followAccessVersion } from '../access/live-grant'
import { isAbort } from './latest-only'
import { isOutcomeUnknown, onlyAnEarlierTryIsUnknown } from './idempotency'
import { missingIdRefusal, missingPathValue } from './missing-id'

/**
 * FR-20.75 (P3-5): the app's words for a refusal the server names by code (`refusal-words.ts`). The client has no
 * i18n of its own, and every view shows `data.message`: the app registers this once, as it starts, and a
 * refusal it knows reaches every view in the reader's language.
 */
type RefusalTranslator = (code: string, data?: Record<string, unknown>) => string | null
let translateRefusal: RefusalTranslator | null = null
/** #1628: the reader's language is loaded: a page's first question may fail before it is. */
let wordsReady: Promise<void> | undefined

/**
 * FR-31.9: the code the translator is asked for when an answer says nothing a person can read (a network failure,
 * a server error with no message). Its words are the last fallback, in the reader's language.
 */
export const UNEXPECTED_ERROR_CODE = 'unexpected_error'

/** FR-20.134: asked for when a try was refused and an earlier one of the same key had no answer: "nothing was done" is not known. */
export const EARLIER_TRY_CODE = 'earlier_try_unanswered'

/** FR-20.134: the client's own refusal of a request whose person or organisation changed while its token was renewed. Never sent. */
export const SESSION_CHANGED_CODE = 'session_changed'

/** Returns the way to take it back. ⚠ That undoes THIS translator only, never one set after it. */
export function setRefusalTranslator(fn: RefusalTranslator, ready?: Promise<void>): () => void {
  translateRefusal = fn
  wordsReady = ready
  return () => {
    if (translateRefusal === fn) translateRefusal = null
  }
}

/** Calls that never refresh the session: signing in, signing out, and the refresh itself. */
const SESSION_CALL = /\/auth\/(?:login|logout|refresh)(?:[?#]|$)/
type RetriableConfig = InternalAxiosRequestConfig & { lgrRetried?: boolean; lgrResent?: number; lgrSaysLost?: boolean; lgrQuiet?: boolean }

/**
 * #1496: a call whose screen says a lost answer itself (`isOutcomeUnknown`): a till sale, a close. The shell's "Something
 * went wrong. Try again." is not shown for it: it contradicts a page saying the sale may be recorded, and an error stays
 * until it is closed, over the menu. Every other failure of the call is said as always.
 */
export function saysLost(config: AxiosRequestConfig): AxiosRequestConfig {
  const said: AxiosRequestConfig & { lgrSaysLost: true } = { ...config, lgrSaysLost: true }
  return said
}

/** #1628: a call the page repeats by itself while the server cannot answer: the first failure was shown, these are not. */
export function quietly(config: AxiosRequestConfig = {}): AxiosRequestConfig {
  const quiet: AxiosRequestConfig & { lgrQuiet: true } = { ...config, lgrQuiet: true }
  return quiet
}

const bearerOf = (config?: RetriableConfig) => String(config?.headers?.Authorization ?? '').replace(/^Bearer\s+/i, '')

/**
 * Refresh tokens (2026-12): what a 401 does before anyone is signed out. Once per request, the tab's session is
 * refreshed from the refresh cookie (or a newer token the tab already holds for the same session is used) and the
 * request is sent again (`after401` in `session/refresh.ts`). A request that was already sent again, and the calls that
 * sign in, sign out or refresh, are never retried: their 401 is the answer.
 */
async function afterRefusal(config: RetriableConfig | undefined): Promise<RefusalStep> {
  if (!config || config.lgrRetried || SESSION_CALL.test(String(config.url ?? ''))) return 'give-up'
  const step = await after401(bearerOf(config))
  if (step === 'retry') config.lgrRetried = true
  return step
}

/**
 * FR-20.134 (#1281): what a shop's server says of a request it never sent to its API, which was away or taking over from
 * another for longer than the hold (`packages/server/src/ingress.rs#not_sent`). Nothing else says it.
 */
export const SERVER_UPDATING_CODE = 'server_updating'
const RESENDS = 2
const RESEND_WAIT_MS = 5000

/**
 * How long to wait before a request is sent again by the client itself, or null: never.
 *
 * ⚠ Only by the code. A 503 with `Retry-After` alone may have run: an org's address answers so when its server's link
 * drops after the request went (`address_offline`). And never as another person or in another org.
 */
function resendAfter(error: any): number | null {
  const { response, config } = error as { response?: { status: number; data?: any; headers?: any }; config?: RetriableConfig }
  if (!config || response?.status !== 503 || response.data?.code !== SERVER_UPDATING_CODE) return null
  if ((config.lgrResent ?? 0) >= RESENDS) return null
  // Who signs out waits for this answer, still signed in.
  if (/\/auth\/logout(?:[?#]|$)/.test(String(config.url ?? ''))) return null
  const said = response.headers?.['retry-after']
  return /^\d+$/.test(String(said)) ? Math.min(Number(said) * 1000, RESEND_WAIT_MS) : RESEND_WAIT_MS
}

/** Whether this tab is still whose request it was: the same person in the same org, or nobody still. */
const stillTheirs = (config: RetriableConfig) => theSame(bearerOf(config), getToken())
const theSame = (was: string, now: string) => was === now || sameSession(decodeClaims(now), decodeClaims(was))

function sessionChanged(config: RetriableConfig): Error {
  return Object.assign(new Error('Not sent: the session changed before it could be'), {
    config,
    response: { status: 409, data: { code: SESSION_CHANGED_CODE, message: 'Not sent: someone else signed in here, or the organization changed.' }, headers: {}, config },
  })
}

/** The wait, ended at once when the caller gives the request up: the next send then ends as given up. */
function pause(ms: number, signal?: RetriableConfig['signal']): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener?.('abort', done)
  })
}

/**
 * Factory function to create a configured HTTP client with auth interceptors.
 * Each app can call this with its own baseURL (e.g., 'http://localhost:4010/api').
 * The default baseURL is '/api' for backward compatibility.
 */
export function createHttpClient(baseURL = '/api'): AxiosInstance {
  const client = axios.create({
    baseURL,
    headers: {
      'Content-Type': 'application/json',
    },
  })

  // Request interceptor: send THIS tab's session as a bearer token (multi-org: each tab has its own). A token that
  // has run out is refreshed first (2026-12), rather than sent to be refused.
  client.interceptors.request.use(
    async (config) => {
      // #1474: an address that names a missing value (`/invoices/undefined`) is answered here, as a 404, and never sent.
      const missing = missingPathValue(config.url)
      if (missing) {
        // Never silent (review of #1475): the link or call that built this address is a bug, and this line is its
        // only trace. It names the address and the page it was asked from, never a body or a token.
        console.warn('[lgr] not sent: the address names no record', {
          url: config.url,
          page: typeof location === 'undefined' ? undefined : `${location.pathname}${location.hash}`,
        })
        throw missingIdRefusal(config, missing)
      }
      startSessionRefresh()
      const { lgrResent, lgrRetried } = config as RetriableConfig
      const whose = (lgrResent || lgrRetried ? bearerOf(config) : '') || getToken()
      const token = SESSION_CALL.test(String(config.url ?? '')) ? getToken() : await freshToken(30_000)
      // ⚠ After the wait and not before it: a sign-in during the refresh would send this request as the other person.
      if (whose && token && !theSame(whose, token)) throw sessionChanged(config)
      if (token) {
        config.headers.Authorization = `Bearer ${token}`
      }
      return config
    },
    (error) => Promise.reject(error)
  )

  // Response interceptor: on 401, refresh and retry once, else sign this tab out (only this tab); show snackbar for
  // other errors
  client.interceptors.response.use(
    (response) => {
      // FR-27.5: a role edited or changed shows in the next response; `/auth/me` is asked again, once.
      followAccessVersion(response.headers?.['x-access-version'] ?? undefined, /^\/?org\//.test(String(response.config?.url ?? '')))
      return response
    },
    async (error) => {
      // FR-20.134: it never ran, so it goes again with its own headers, a write's `Idempotency-Key` among them. Only the
      // last answer goes on from here.
      const wait = resendAfter(error)
      if (wait !== null) {
        const again: RetriableConfig = error.config
        await pause(wait, again.signal)
        if (stillTheirs(again)) await freshToken(30_000)
        if (stillTheirs(again)) {
          again.lgrResent = (again.lgrResent ?? 0) + 1
          return client(again)
        }
      }
      await wordsReady
      const data = error.response?.data
      // FR-31.9: a coded refusal the shell knows is said in the reader's language, whatever its status (it was a
      // 409's only); the server's English sentence is kept for a code the UI does not know.
      if (translateRefusal && typeof data?.code === 'string') {
        const said = translateRefusal(data.code, data)
        if (said) error.response.data = { ...data, message: said }
      }
      // ⚠ Never "nothing was done" of what an earlier try may have done. Who may not do it any more is told that.
      if (error.response && ![401, 403].includes(error.response.status) && onlyAnEarlierTryIsUnknown(error)) {
        const said = translateRefusal?.(EARLIER_TRY_CODE)
        if (said) error.response.data = { ...(typeof data === 'object' ? data : {}), message: said }
      }
      if (error.response?.status === 401) {
        const config: RetriableConfig | undefined = error.config
        const next = await afterRefusal(config)
        if (next === 'retry' && config) return client(config)
        if (next === 'keep') return Promise.reject(error)
        const sent = bearerOf(config)
        if (recoverFrom401(sent)) {
          // This tab still has a session: a newer token for the same org, or the refusal was about
          // a token it no longer holds. Reload so every view runs on the token it has now.
          if (sent && sent !== getToken()) window.location.reload()
        } else if (!window.location.pathname.startsWith('/auth')) {
          // To the portal's sign-in, which brings the person back to this page (FR-22.53).
          window.location.href = portalHref(signInPath(currentReturnPath()))
        }
      } else if (isAbort(error)) {
        // A request its caller gave up on (a newer search replaced it, FR-31.4): nobody is waiting for it, and it
        // failed nothing. It has no response, and without this it read as a network failure.
      } else if ((error.config as RetriableConfig | undefined)?.lgrSaysLost && isOutcomeUnknown(error)) {
        // The caller's screen says it, and what to do about it.
      } else if ((error.config as RetriableConfig | undefined)?.lgrQuiet) {
        // Said already (`quietly`).
      } else if (!error.response || error.response.status >= 500) {
        // Only show snackbar for server errors (5xx) and network failures.
        // 4xx errors are handled by the calling code (forms, views).
        // FR-31.9: the server's own sentence when it sent one; otherwise the shell's words, never the browser's
        // English ("Network Error"). The English literal is only what an app that set no words would show.
        const message = error.response?.data?.message || translateRefusal?.(UNEXPECTED_ERROR_CODE) || 'Something went wrong. Try again.'
        const { showError } = useSnackbar()
        showError(message)
      }
      return Promise.reject(error)
    }
  )

  return client
}

// Default singleton for backward compatibility (baseURL: '/api')
export const httpClient = createHttpClient()

export function useHttpClient() {
  return { http: httpClient }
}
