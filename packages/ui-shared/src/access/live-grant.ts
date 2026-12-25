import { shallowRef } from 'vue'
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

function membership(): string | null {
  const c = claims()
  return c?.id && c?.orgId ? `${c.id}@${c.orgId}` : null
}

/** What `/auth/me` or a sign-in said about the session's access; null: the person holds no role, so nothing. */
export function setLiveAccess(access: LiveAccess | null | undefined): void {
  const who = membership()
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
  return h && h.who === membership() ? h.landing : null
}

/**
 * The person's role in this tab's org, as the user menu names it (owner, 2026-12-13): a built-in role's template key
 * (the SPA translates `settings.roles.<key>`) or the role's name; empty while not known or with no role. Live: a role
 * given or renamed follows with the grant.
 */
export function liveRoleDisplay(): string {
  const h = held.value
  return h && h.who === membership() ? h.role : ''
}

/**
 * Whether the session's grant is known: `/auth/me` or the sign-in has answered for this membership. A token with no
 * `rid` (a session from before roles, an identity-only one) has nothing to wait for. Until then a page waits rather
 * than says no (FR-27 P3-5: the token says nothing of what the role allows).
 */
export function accessSettled(): boolean {
  const c = claims()
  if (!c?.rid) return true
  return answered.value === membership()
}

/**
 * #1628: `/auth/me` answered that it could not say (503, `role_check_unavailable` or the session's own): no answer, so
 * the grant stays unknown, the page waits, and it is asked again by itself after 2 s, then less often, at most 30 s
 * apart. It used to settle as a person who holds nothing, and every page said "Not available for your role".
 */
export const ASK_AGAIN_MS = 2_000
const ASK_AGAIN_MAX_MS = 30_000
let unanswered = 0
let askAgain: ReturnType<typeof setTimeout> | null = null

const couldNotSay = (e: unknown) => (e as { response?: { status?: number } } | null)?.response?.status === 503

function askLater(who: string | null): void {
  if (askAgain) return
  askAgain = setTimeout(() => {
    askAgain = null
    if (who === membership()) settleAccess(true)
  }, Math.min(ASK_AGAIN_MS * 2 ** unanswered++, ASK_AGAIN_MAX_MS))
}

/** Ask `/auth/me` for the grant now, once, when it is not known yet (a page waits on it). `again`: by itself, so quietly. */
export function settleAccess(again = false): void {
  if (accessSettled() || !refetch || inFlight) {
    if (!refetch && !accessSettled()) answered.value = membership()
    return
  }
  const who = membership()
  inFlight = refetch(again)
    .then(access => { unanswered = 0; setLiveAccess(access) })
    .catch((e: unknown) => {
      if (couldNotSay(e)) askLater(who)
      else answered.value = who
    })
    .finally(() => { inFlight = null })
}

/**
 * FR-27 P3-5: resolves once the session's grant is known, asking `/auth/me` when it is not (a page load, a new tab).
 * The router waits on it before its first decision. Never rejects: a failed `/auth/me` settles with no grant, and one
 * that could not say (503) leaves it unknown (`accessSettled` false), which decides nothing.
 */
export function whenAccessSettled(): Promise<void> {
  if (accessSettled()) return Promise.resolve()
  settleAccess()
  return inFlight ?? Promise.resolve()
}

/** The live grant of this tab's session, or null while it is not known (or the person holds no role). */
export function liveGrant(): Grant | null {
  const h = held.value
  return h && h.who === membership() ? h.grant : null
}

/** The access version the live grant was read at. */
export function liveAccessVersion(): string | null {
  const h = held.value
  return h && h.who === membership() ? h.version : null
}

let refetch: ((quiet?: boolean) => Promise<LiveAccess | null | undefined>) | null = null
let inFlight: Promise<void> | null = null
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
  inFlight = refetch()
    .then(access => setLiveAccess(access))
    .catch(() => { /* the next response asks again */ })
    .finally(() => { inFlight = null })
}
