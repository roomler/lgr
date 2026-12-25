import { shallowRef, watch } from 'vue'
import { isCapability, isOwnerGranted, type CapabilityId, type Grant } from 'config/access'
import { claims } from '../session/session'

/**
 * FR-27.5 (#529) — the session's grant, live.
 *
 * `/auth/me` and every sign-in answer `access` (`{ all, caps, role: { id, name, version } }`), the person's role; null
 * for a person with no role. FR-27 P3-5: the token carries no legacy claims, so this is the only grant the SPA has. Every org response then carries `x-access-version` (`<roleId>:<version>`), and a new
 * value means the role was edited or another one given: `useHttpClient` asks `/auth/me` again (`followAccessVersion`),
 * so menus, ★ and „+ Нов" follow within a request, with no sign-out.
 *
 * Reactive: `sessionViewer()` carries this grant, so a computed menu re-evaluates when it changes. It belongs to one
 * membership (the claims' `id` + `orgId`): a tab that signs in elsewhere never reads another session's grant.
 */
export interface LiveAccess {
  all: boolean
  caps: readonly string[]
  /** `display` (owner, 2026-12-13): how the user menu names the role, `roleDisplay` (a template key or the name). */
  role: { id: string; name: string; display?: string; version: string } | null
  /** FR-27.4: the page the role starts its people on, or null. */
  landing?: string | null
}

interface Held {
  who: string
  grant: Grant
  version: string | null
  landing: string | null
  /** The role as the user menu names it (`roleDisplay`); empty: none said. */
  role: string
}

const held = shallowRef<Held | null>(null)
/** The membership `/auth/me` last answered for (with a grant or with null), or failed to. */
const answered = shallowRef<string | null>(null)

export function currentMembership(): string | null {
  const c = claims()
  return c?.id && c?.orgId ? `${c.id}@${c.orgId}` : null
}

/** What `/auth/me` or a sign-in said about the session's access; null: the person holds no role, so nothing. */
export function setLiveAccess(access: LiveAccess | null | undefined): void {
  const who = currentMembership()
  answered.value = who
  if (!access || !who) {
    held.value = null
    return
  }
  // An Administrator's `caps` name only what the org's owner gave the role beyond `all` (FR-13.26 P2).
  const extras = access.caps.filter(c => isOwnerGranted(c)) as CapabilityId[]
  const grant: Grant = access.all
    ? (extras.length ? { all: true, caps: new Set(extras) } : { all: true })
    : { caps: new Set(access.caps.filter(isCapability) as CapabilityId[]) }
  held.value = {
    who,
    grant,
    version: access.role?.version ?? null,
    landing: access.landing ?? null,
    role: access.role?.display || access.role?.name || '',
  }
}

/** FR-27.4: the role's landing page id, live, or null (no role decides, or it names none). */
export function liveLanding(): string | null {
  const h = held.value
  return h && h.who === currentMembership() ? h.landing : null
}

/**
 * The person's role in this tab's org, as the user menu names it (owner, 2026-12-13): a built-in role's template key
 * (the SPA translates `settings.roles.<key>`) or the role's name; empty while not known or with no role. Live: a role
 * given or renamed follows with the grant.
 */
export function liveRoleDisplay(): string {
  const h = held.value
  return h && h.who === currentMembership() ? h.role : ''
}

/**
 * Whether the session's grant is known: `/auth/me` or the sign-in has answered for this membership. A token with no
 * `rid` (a session from before roles, an identity-only one) has nothing to wait for. Until then a page waits rather
 * than says no (FR-27 P3-5: the token says nothing of what the role allows).
 */
export function accessSettled(): boolean {
  const about = answered.value // read first, so whoever watches this is woken by an answer whatever the session was
  const c = claims()
  if (!c?.rid) return true
  return about === currentMembership()
}

/**
 * #1628: `/auth/me` said nothing of the person: the role could not be read (503), the server or what stands before it
 * failed (500, 502, 504), no answer came, or a 401 the tab is still signed in after: its token ran out and the refresh was
 * told to try again (one that is over signs the tab out, `useHttpClient`). The grant then stays unknown, the page waits, and it is asked again by
 * itself after 2 s, then at most 6 s apart, so a page goes on within seconds of the role being read again. Only a
 * refusal (any other 4xx) settles as a person who holds nothing. It used to be every failure, and every page said "Not
 * available for your role".
 *
 * Many tabs: each waits a little less than its time, so they do not ask together, and a tab nobody looks at asks at
 * most every 30 s, and at once when it is looked at.
 */
export const ASK_AGAIN_MS = 2_000
export const ASK_AGAIN_MAX_MS = 6_000
const ASK_AGAIN_HIDDEN_MS = 30_000
let unanswered = 0
let askAgain: ReturnType<typeof setTimeout> | null = null
let looksOutOn: Document | null = null

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/** Whether this failure of `/auth/me` is an answer about the person. */
function refused(e: unknown): boolean {
  const status = (e as { response?: { status?: number } } | null)?.response?.status
  return !!status && status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429
}

function askNow(): void {
  if (askAgain) clearTimeout(askAgain)
  askAgain = null
  settleAccess()
}

function askLater(): void {
  if (askAgain) return
  if (typeof document !== 'undefined' && looksOutOn !== document) {
    looksOutOn = document
    document.addEventListener('visibilitychange', () => { if (askAgain && !hidden()) askNow() })
  }
  const wait = Math.min(ASK_AGAIN_MS * 2 ** Math.max(0, unanswered - 1), hidden() ? ASK_AGAIN_HIDDEN_MS : ASK_AGAIN_MAX_MS)
  askAgain = setTimeout(askNow, wait * (0.75 + Math.random() / 4))
}

/**
 * Asks `/auth/me`, one question at a time. ⚠ Whoever asked, and whatever came of it, a grant still unknown afterwards is
 * asked for again: a question about another organisation, or one that failed beside the timer, once ended the asking.
 */
function ask(): void {
  if (!refetch || inFlight) return
  const who = currentMembership()
  if (who !== askedFor) unanswered = 0
  askedFor = who
  inFlight = refetch(unanswered > 0)
    .then((access) => {
      if (who !== currentMembership()) return
      unanswered = 0
      setLiveAccess(access)
    })
    .catch((e: unknown) => {
      if (who !== currentMembership()) return
      if (refused(e)) answered.value = who
      else unanswered++
    })
    .finally(() => {
      inFlight = null
      if (!accessSettled()) askLater()
    })
}

/** Ask `/auth/me` for the grant now, once, when it is not known yet (a page waits on it). A repeat is quiet. */
export function settleAccess(): void {
  if (accessSettled()) return
  if (!refetch) answered.value = currentMembership()
  else ask()
}

/**
 * FR-27 P3-5: resolves once the session's grant is known, asking `/auth/me` when it is not (a page load, a new tab).
 * The router waits on it before its first decision. Never rejects: a refusal settles with no grant, and a `/auth/me` that
 * said nothing (above) leaves it unknown (`accessSettled` false), which decides nothing.
 */
export function whenAccessSettled(): Promise<void> {
  if (accessSettled()) return Promise.resolve()
  settleAccess()
  return inFlight ?? Promise.resolve()
}

/**
 * #1628: resolves when the grant IS known, however long that takes (`whenAccessSettled` waits for one answer): for what a
 * layout asks once and then keeps (the apps, a menu entry).
 */
export function untilAccessSettled(): Promise<void> {
  if (accessSettled()) return Promise.resolve()
  return new Promise((resolve) => {
    const stop = watch(accessSettled, (settled) => {
      if (!settled) return
      stop()
      resolve()
    })
  })
}

/** The live grant of this tab's session, or null while it is not known (or the person holds no role). */
export function liveGrant(): Grant | null {
  const h = held.value
  return h && h.who === currentMembership() ? h.grant : null
}

/** The access version the live grant was read at. */
export function liveAccessVersion(): string | null {
  const h = held.value
  return h && h.who === currentMembership() ? h.version : null
}

let refetch: ((quiet?: boolean) => Promise<LiveAccess | null | undefined>) | null = null
let inFlight: Promise<void> | null = null
/** The membership the last question was about. */
let askedFor: string | null = null
/** When a response without a version last asked: a route outside the auth plugins never sends one, so at most a minute. */
let askedWithout = 0

/**
 * How to ask `/auth/me` again; the app store registers it (the HTTP client cannot import the store). `quiet`: a failure
 * is not shown again, the first one was.
 */
export function setAccessRefetch(fn: (quiet?: boolean) => Promise<LiveAccess | null | undefined>): void {
  refetch = fn
}

/**
 * A response's `x-access-version` (absent: undefined). A version that is not the one held asks `/auth/me` once, however
 * many responses arrive meanwhile. An org response with none while a live grant is held means the org left `roles`:
 * asked once too, and `/auth/me` then answers null.
 */
export function followAccessVersion(version: string | undefined, orgResponse: boolean): void {
  const current = liveAccessVersion()
  const left = !version && orgResponse && liveGrant() !== null && Date.now() - askedWithout > 60_000
  const stale = version ? version !== current : left
  if (!stale || !refetch || inFlight) return
  if (left) askedWithout = Date.now()
  ask() // of a grant already held, a failure changes nothing: the next response asks again
}
