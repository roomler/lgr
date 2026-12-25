/**
 * FR-24.1: the one app store, the superset of what the eight SPAs each held under the Pinia id
 * `app`. Every package's `store/app.store.ts` re-exports this, so no view's import changes, and
 * once the SPAs share one Pinia (FR-24 Phase 2) the id resolves to a store with every action.
 *
 * Two actions behave as the app that calls them always did: `logout` and `fetchProfile` (see
 * each). `onPortal` tells them apart by the page's path.
 */
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { httpClient, quietly } from '../composables/useHttpClient'
import {
  getOrg,
  getToken,
  lastOrgId,
  logoutEverywhere,
  onTokenChange,
  setSession,
  updateOrg,
} from '../session/session'
import type { OrgChoice } from '../session/useOrgSession'
import { getI18n, getVuetify } from '../plugins'
import { initialLocale, loadLocale } from '../plugins/i18n'
import { portalHref } from '../nav/navigate'
import { currentAppId } from '../session/useOrgSession'
import { currentMembership, setAccessRefetch, setLiveAccess, type LiveAccess } from '../access/live-grant'
import type { OrgWarehouse } from 'config/warehouse-colors'

export interface User {
  _id: string
  id: string
  username: string
  email: string
  firstName: string
  lastName: string
  orgId: string
}

export interface OrgAddress {
  type: string
  street: string
  city: string
  state?: string
  postalCode: string
  country: string
  isDefault?: boolean
}

export interface OrgBankDetail {
  bankName: string
  accountNumber?: string
  iban?: string
  swift?: string
  currency?: string
  isDefault?: boolean
}

/**
 * The org's settings as `orgForClient` sends them (no integration tokens). Only what the screens read
 * is named here.
 */
export interface OrgClientSettings {
  taxConfig?: { vatEnabled?: boolean; defaultVatRate?: number; vatRates?: { name: string; rate: number }[]; taxIdLabel?: string }
  cashRegister?: { requireConnectedDevice?: boolean }
  /** FR-35 R6: the payment methods whose documents must be delivered; unset reads `['bank_transfer']` (`config/deliveries`). */
  invoicing?: { deliveryRequiredPaymentMethods?: string[]; /** #1485: unset is allowed (`config/zero-lines`). */ allowTypedLines?: boolean; /** #1537: unset is no (`config/line-rounding`). */ roundLines?: boolean }
  timezone?: string
}

export interface Organization {
  id: string
  name: string
  slug: string
  /** The PROD / DEV marker (`Org.settings.environment`); absent = no badge. */
  environment?: 'prod' | 'dev'
  /** The org's own warehouse, its badge in the top bar (owner, 2026-12-13); absent = none. */
  warehouse?: OrgWarehouse
  baseCurrency?: string
  locale?: string
  taxNumber?: string
  vatNumber?: string
  email?: string
  phone?: string
  website?: string
  /** FR-25a: the company's МОЛ, printed under its name on every document it issues. */
  representative?: string
  /** FR-25a: where its documents are issued: printed where a document names no place of its own. */
  placeOfIssue?: string
  /** FR-25a: its economic activity code. No document prints it. */
  activityCode?: string
  addresses?: OrgAddress[]
  bankDetails?: OrgBankDetail[]
  settings?: OrgClientSettings
}

/** Who is signed in, as a person (from `/auth/me` or a sign-in that has not chosen an org). */
export interface Person {
  id: string
  email: string
  firstName: string
  middleName?: string | null
  lastName: string
  emailVerified?: boolean
  hasPassword?: boolean
  passwordSetBy?: 'self' | 'registration' | 'admin' | 'legacy' | null
  providers?: { provider: string; verified: boolean }[]
  /** FR-20.42: on a linked master, the lgrai.app where the person's name, email and password are changed. */
  manageOn?: string | null
}

/** What `/auth/login` and the OAuth redeem answer. */
export interface SignInAnswer {
  token: string
  needsOrgChoice: boolean
  user?: User
  org?: Organization
  orgs?: OrgChoice[]
  identity?: Person
  /** FR-27 P3-5: the role's grant in the org entered (the token carries none). */
  access?: LiveAccess | null
}

/** How long the page waits for one `/auth/me` before it asks again (#1628). */
const ACCESS_ASK_MS = 20_000

export const useAppStore = defineStore('app', () => {
  // Auth state: this tab's session (multi-org: each tab keeps its own org, see ui-shared/session).
  const token = ref(getToken())
  // A refresh (2026-12), a sign-out elsewhere or a 401 changes the tab's token outside this store.
  onTokenChange(() => {
    token.value = getToken()
  })
  const user = ref<User | null>(null)
  const currentOrg = ref<Organization | null>(getOrg<Organization>())
  /** The signed-in person, when known (a linked account). */
  const person = ref<Person | null>(null)

  // UI state
  const leftDrawer = ref(true)
  // The language the screen is in (`initialLocale`), never a second guess: this is what every
  // export, print and date asks, and it has to be the language the person is reading.
  const locale = ref(initialLocale())
  const theme = ref(localStorage.getItem('lgr_theme') || 'light')

  // Getters
  const isAuth = computed(() => !!token.value)
  const isDark = computed(() => theme.value === 'dark')
  const orgId = computed(() => currentOrg.value?.id || '')
  const fullName = computed(() => {
    if (!user.value) return ''
    return `${user.value.firstName} ${user.value.lastName}`.trim()
  })
  const initials = computed(() => {
    if (!user.value) return ''
    return `${user.value.firstName?.[0] || ''}${user.value.lastName?.[0] || ''}`
  })

  function orgUrl() {
    return `/org/${currentOrg.value?.id}`
  }

  // Actions
  /**
   * Sign in with a username or an email. `orgSlug` is optional: without it the person lands in
   * the org this browser was last in, or one they chose before, or chooses (`needsOrgChoice`).
   */
  async function login(username: string, password: string, orgSlug?: string): Promise<SignInAnswer> {
    const body: Record<string, string> = { username, password }
    if (orgSlug?.trim()) body.orgSlug = orgSlug.trim()
    const preferred = lastOrgId()
    if (preferred) body.preferredOrgId = preferred
    const { data } = await httpClient.post('/auth/login', body)
    applySession(data)
    return data
  }

  async function register(payload: {
    /** The organisation's two fields come only from someone founding one, the invitation from someone joining one. */
    orgName?: string
    orgSlug?: string
    email: string
    username: string
    password: string
    firstName: string
    lastName: string
    baseCurrency: string
    locale: string
    inviteCode?: string
  }) {
    // ⚠ A password registration does NOT sign anyone in. The account is created inactive and is
    // activated from the emailed link (S-06), so there is no token to store. This used to write
    // `data.token` regardless, which stored the string "undefined" as the session: the router then
    // believed the visitor was signed in, and the first API call bounced them out with a 401.
    const { data } = await httpClient.post('/auth/register', payload)
    return data as { message: string; userId: string; org: { id: string; name: string; slug: string } }
  }

  /** S-06 — ask for a new activation link. The server answers the same for every address. */
  async function resendActivation(email: string): Promise<string> {
    const { data } = await httpClient.post('/auth/activate/resend', { email })
    return data.message as string
  }

  /**
   * S-06 — redeem an activation link (`body`: its person or membership and its code), with the password its reader
   * chooses (#1411): it becomes the account's only credential, and every earlier session ends. The answer signs this
   * browser in (the login's answer) when there is somewhere to land; without a `token` the person signs in themselves.
   */
  async function activate(
    body: { userId: string; token: string } | { identityId: string; token: string },
    newPassword: string,
  ): Promise<Partial<SignInAnswer> & { message: string }> {
    const { data } = await httpClient.post('/auth/activate', { ...body, newPassword })
    if (data?.token) applySession(data)
    return data
  }

  /**
   * Who is signing up, for the register form's prefill, after the OAuth callback (register mode)
   * sent the browser to `/auth/register?oauth=1`.
   *
   * The identity comes from the httpOnly `oauth_pending` cookie the callback set, read on the
   * server — never from the URL, which used to carry it as a JWT (security review S-19). Rejects
   * with a 400 when no sign-up is in progress in this browser.
   */
  async function fetchOAuthSignup(): Promise<{ provider: string; email: string; name: string }> {
    const { data } = await httpClient.get('/oauth/pending')
    return data
  }

  /**
   * Finish an OAuth sign-up. The body says what to create; WHO it is for is the `oauth_pending`
   * cookie's business, so there is no token to pass in.
   */
  async function registerOAuth(payload: {
    orgName: string
    orgSlug: string
    username: string
  }) {
    const { data } = await httpClient.post('/oauth/pending/register', payload)
    applySession(data)
  }

  /**
   * Finish an OAuth sign-in started in this browser.
   *
   * The same shape as `login()`, deliberately: the callback's response body is the login
   * response body. The credential is the single-use, httpOnly `oauth_handoff` cookie the OAuth
   * callback set — there is nothing to pass in, and nothing was read from the URL. The URL used
   * to carry the JWT, which let anyone sign a visitor into their own account.
   */
  async function completeOAuthLogin(): Promise<SignInAnswer> {
    const { data } = await httpClient.post('/auth/oauth-code/redeem')
    applySession(data)
    return data
  }

  /**
   * FR-14.14 — finish a DESKTOP OAuth sign-in.
   *
   * ⚠ Both halves are required and neither came from a place an attacker can reach: the code
   * arrived over `lgr://login` and the verifier never left the shell until it put both in this
   * window's URL fragment, which no server and no log sees.
   */
  async function completeDesktopOAuthLogin(code: string, verifier: string) {
    const { data } = await httpClient.post('/auth/desktop-code/redeem', { code, verifier })
    applySession(data)
  }

  /** FR-20.39: on a master, the code lgrai.app sent the person back with, redeemed by the server. */
  async function completeLgrSignIn(code: string, codeVerifier: string, redirectUri: string): Promise<SignInAnswer> {
    const { data } = await httpClient.post('/auth/idp/redeem', { code, codeVerifier, redirectUri })
    applySession(data)
    return data
  }

  /**
   * ⚠ Every sign-in answer becomes this tab's session here, in one place. The SPAs treat a tab as
   * signed in only when it holds a session token and send it as a bearer header, so a cookie
   * alone leaves the app looking signed out to its own router. That is why both redeem paths
   * mirror the login response rather than inventing a shape.
   *
   * A person who has not chosen an org yet (`needsOrgChoice`) holds an identity-only token: it
   * reaches their org list and the switch, nothing else, and the router sends them to the picker.
   */
  function applySession(data: SignInAnswer) {
    token.value = data.token
    if (data.needsOrgChoice) {
      setSession(data.token, null)
      user.value = null
      currentOrg.value = null
      person.value = data.identity ?? null
      return
    }
    setSession(data.token, data.org ?? null)
    // FR-27 P3-5: the token carries no grant; the sign-in answer says the role's (absent from an older server: asked).
    if ('access' in data) setLiveAccess(data.access ?? null)
    user.value = data.user ?? null
    currentOrg.value = data.org ?? null
  }

  /** Sign out of this tab and of every other tab where the same person is signed in. */
  async function logout() {
    await logoutEverywhere(() => httpClient.post('/auth/logout'))
    token.value = ''
    user.value = null
    currentOrg.value = null
    person.value = null
    // A domain app's page has no sign-in of its own; the portal's router takes over itself.
    if (!onPortal()) window.location.href = portalHref('/auth/login')
  }

  function setTheme(newTheme: string) {
    theme.value = newTheme
    localStorage.setItem('lgr_theme', newTheme)
    getVuetify().theme.global.name.value = newTheme
  }

  function toggleTheme() {
    setTheme(theme.value === 'light' ? 'dark' : 'light')
  }

  function setLocale(newLocale: string) {
    locale.value = newLocale
    void loadLocale(getI18n(), newLocale)
    localStorage.setItem('lgr_locale', newLocale)
  }

  /**
   * The session's user and org from `/auth/me`. On the portal a failure is the caller's to handle
   * (its router and the account page). On a domain app's page it is not: a 401 has already signed
   * this tab out and sent it to the sign-in page, which brings the person back here (useHttpClient,
   * FR-22.53), and anything else (offline, a 5xx) is no reason to sign the person out of every tab.
   *
   * ⚠ So a failure here moves the tab nowhere. The page's other requests are refused at the same
   * moment, each sends the tab to that sign-in page, and the move asked for last wins. A move to `/`
   * from here won whenever `/auth/me` was answered last, and from `/` a tab nobody is signed in to
   * went on to the landing page, with the way back lost (#906).
   */
  async function fetchProfile() {
    if (onPortal()) {
      const { data } = await httpClient.get('/auth/me')
      applyProfile(data)
      return
    }
    try {
      const { data } = await httpClient.get(`/auth/me`)
      applyProfile(data)
    } catch {
      // Nothing to do here: see above.
    }
  }

  // FR-27.5: a response's new access version asks `/auth/me` again through here.
  setAccessRefetch(async (quiet) => {
    const who = currentMembership()
    // #1628: a deadline, or a question nobody answers is the last one: the next waits for it.
    const config = { timeout: ACCESS_ASK_MS }
    const { data } = await httpClient.get('/auth/me', quiet ? quietly(config) : config)
    // The tab went to another organisation meanwhile: this answer is not about it.
    if (who === currentMembership()) applyProfile(data)
    return data.access ?? null
  })

  function applyProfile(data: any) {
    // FR-27.5: the session's grant from its role (null: the person holds no role).
    setLiveAccess(data.access ?? null)
    user.value = data.user
    currentOrg.value = data.org
    person.value = data.identity ?? null
    if (data.org) updateOrg(data.org)
  }

  /** This tab's session after a password change (the server ended every other one) or a new name. */
  function replaceToken(next: string) {
    setSession(next, currentOrg.value)
    token.value = next
  }

  function toggleDrawer() {
    leftDrawer.value = !leftDrawer.value
  }

  return {
    // State
    token,
    user,
    currentOrg,
    person,
    leftDrawer,
    locale,
    theme,
    // Getters
    isAuth,
    isDark,
    orgId,
    fullName,
    initials,
    // Helpers
    orgUrl,
    // Actions
    login,
    register,
    resendActivation,
    activate,
    fetchOAuthSignup,
    registerOAuth,
    completeOAuthLogin,
    completeDesktopOAuthLogin,
    completeLgrSignIn,
    applySession,
    replaceToken,
    logout,
    setTheme,
    toggleTheme,
    setLocale,
    fetchProfile,
    toggleDrawer,
  }
})

/** The page is the portal's (sign-in, App Hub, settings), not a domain app's. */
function onPortal(): boolean {
  return currentAppId() === 'portal'
}
