import { Identity, Org, Role, User, Warehouse, type IIdentity, type IUser } from 'db/models'
import { isHomeHere } from 'db/home/home'
import { roleDisplay } from 'config/access'
import { isWarehouseColor, type OrgWarehouse } from 'config/warehouse-colors'
import { readingRoles } from '../access/live'
import { ageOf, momentNow, type Moment } from '../../utils/moment'
import { normalizeEmail } from './email.js'

/**
 * Signing in as a PERSON (multi-org sign-in, Phase 2): who a sign-in names, which org it lands
 * in, the identity-only token for someone who has not picked one yet, and session revocation.
 *
 * A session stays org-scoped: the token `tokenize()` mints for ONE membership, so the tenant guard
 * and every permission check are untouched. A person in several orgs holds one such token per org
 * they switch into; `iid` and `tv` on it tie it back to the person, which is what lets a password
 * change end every session they hold (`identityStillValid`).
 *
 * Imports nothing from `auth.service`, which builds sessions on top of this (no import cycle).
 */

// ── Who a sign-in names ─────────────────────────────────────────────────────────────────────

/** Never-activated memberships count (the person learns why they cannot sign in); deactivated do not. */
const LIVE_OR_PENDING = { $or: [{ isActive: true }, { isActive: false, deactivatedAt: null }] }
const ANY_CASE = { locale: 'en', strength: 2 } as const

export type LoginCandidate =
  | { kind: 'identity'; identity: IIdentity }
  /** A user the migration has not linked yet: it signs in as before, to its own org only. */
  | { kind: 'user'; user: IUser }

/**
 * Every person a sign-in identifier could name. An email names at most one person; a username
 * names everyone who uses it in an org (it is unique per org only). A user whose `identityId`
 * points at nothing (a per-org backup restored without `identities`) is treated as unlinked, so a
 * restore never locks its people out.
 *
 * Password hashes are selected: the caller verifies exactly one of them (`verifyPassword`).
 */
export async function findLoginCandidates(identifier: string): Promise<LoginCandidate[]> {
  const id = (identifier ?? '').trim()
  if (!id) return []

  if (id.includes('@')) {
    const address = normalizeEmail(id)
    const identity = await Identity.findOne({ email: address }).select('+password').exec()
    const users = await User.find({ email: address, ...LIVE_OR_PENDING }).collation(ANY_CASE).exec()
    return withUnlinked(identity ? [identity] : [], users)
  }

  const users = await User.find({ username: id, ...LIVE_OR_PENDING }).exec()
  const ids = [...new Set(users.filter(u => u.identityId).map(u => String(u.identityId)))]
  const identities = ids.length ? await Identity.find({ _id: { $in: ids } }).select('+password').exec() : []
  return withUnlinked(identities, users)
}

function withUnlinked(identities: IIdentity[], users: IUser[]): LoginCandidate[] {
  const known = new Set(identities.map(i => String(i._id)))
  const unlinked = users.filter(u => !u.identityId || !known.has(String(u.identityId)))
  return [
    ...identities.map(identity => ({ kind: 'identity' as const, identity })),
    ...unlinked.map(user => ({ kind: 'user' as const, user })),
  ]
}

// ── One bounded password check ──────────────────────────────────────────────────────────────

/**
 * argon2id costs ~64 MiB per verify. Unbounded, a burst of sign-in attempts is a memory
 * exhaustion attack on the pod; a semaphore makes the burst queue instead. Rule 1 of the plan:
 * at most ONE verify per sign-in request, and at most this many at once in the process.
 */
const MAX_CONCURRENT_VERIFIES = 4
let verifying = 0
const queue: Array<() => void> = []

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (verifying >= MAX_CONCURRENT_VERIFIES) await new Promise<void>(resolve => queue.push(resolve))
  verifying++
  try {
    return await Bun.password.verify(password, hash)
  } catch {
    return false // a malformed stored hash is a wrong password, never a 500
  } finally {
    verifying--
    queue.shift()?.()
  }
}

// ── Where a person lands ────────────────────────────────────────────────────────────────────

export interface Membership {
  user: IUser
  /** `warehouse`: the org's own warehouse (`orgWarehouses`), never for a membership kept on its server. */
  org: { id: string; name: string; slug: string; environment?: 'prod' | 'dev'; warehouse?: OrgWarehouse }
  /** FR-27 P3-5: the person's role there, for display (`roleDisplay`). */
  role?: string
  /** B29: the membership is kept on its server (`keptOnServer`): listed, never landed in, never switched into. */
  keptOnServer?: true
  /**
   * #1447: the person is an Administrator there (their role is `all`, as `administratorFilter` reads it). A link that
   * names an org for its admins (the grace mail's pay link) moves the tab into it only then. Read from the role, never
   * from its display name.
   */
  administrator?: true
}

/**
 * B29: a membership with no role in an org whose home is a server is the cloud's copy of a member
 * who joined there. It grants nothing here: its server keeps the membership, the role included.
 */
export async function keptOnServer(member: Pick<IUser, 'roleId' | 'orgId'>): Promise<boolean> {
  return !member.roleId && !(await isHomeHere(member.orgId))
}

/**
 * #1447: the memberships whose role is the Administrator (`all`), by user id. The role counts only in the membership's
 * own org (#1455), as `administratorFilter` reads it (`Role {orgId, all}`): a `roleId` naming another org's
 * Administrator role (a copy, a restore, a hand-made row) makes nobody an Administrator here.
 */
export async function administratorMembers(users: readonly Pick<IUser, '_id' | 'roleId' | 'orgId'>[]): Promise<Set<string>> {
  const ids = users.map(u => u.roleId).filter(Boolean)
  if (!ids.length) return new Set()
  const roles = await readingRoles(Role.find({ _id: { $in: ids }, all: true }, { _id: 1, orgId: 1 }).lean().exec())
  const all = new Set(roles.map(r => `${String(r._id)}:${String(r.orgId)}`))
  return new Set(users.filter(u => u.roleId && all.has(`${String(u.roleId)}:${String(u.orgId)}`)).map(u => String(u._id)))
}

/** The display of each membership's role (`roleDisplay`), by user id; empty without one (FR-27 P3-9: no legacy key). */
export async function roleDisplaysOf(users: readonly Pick<IUser, '_id' | 'roleId'>[]): Promise<Map<string, string>> {
  const ids = users.map(u => u.roleId).filter(Boolean)
  const roles = ids.length ? await readingRoles(Role.find({ _id: { $in: ids } }, { name: 1, isBuiltin: 1, templateKey: 1 }).lean().exec()) : []
  const byId = new Map(roles.map(r => [String(r._id), roleDisplay(r)]))
  return new Map(users.map(u => [String(u._id), (u.roleId && byId.get(String(u.roleId))) || '']))
}

/** One membership's role, for display (`roleDisplay`): where a session names no person, its org is all it lists. */
export async function roleDisplayOfMember(userId: unknown): Promise<string> {
  const member = await User.findById(userId, { roleId: 1 }).lean().exec()
  return member ? ((await roleDisplaysOf([member])).get(String(member._id)) ?? '') : ''
}

/**
 * Each org's own warehouse, by org id (owner, 2026-12-13): what the org menu names a shop by, so two orgs of one company
 * (one name) are told apart. The org's default warehouse that is active and not external; of several, the oldest. An
 * org with none is absent. One query for all the orgs asked.
 */
export async function orgWarehouses(orgIds: readonly unknown[]): Promise<Map<string, OrgWarehouse>> {
  const found = new Map<string, OrgWarehouse>()
  if (!orgIds.length) return found
  const rows = await Warehouse.find(
    { orgId: { $in: orgIds }, isDefault: true, isActive: true, isExternal: { $ne: true } },
    { orgId: 1, name: 1, color: 1 },
  ).sort({ createdAt: 1, _id: 1 }).lean().exec()
  for (const w of rows) {
    const key = String(w.orgId)
    if (found.has(key)) continue
    found.set(key, { name: w.name, ...(isWarehouseColor(w.color) ? { color: w.color } : {}) })
  }
  return found
}

/** One org's own warehouse (`orgWarehouses`), or undefined. */
export async function orgWarehouseOf(orgId: unknown): Promise<OrgWarehouse | undefined> {
  return orgId ? (await orgWarehouses([orgId])).get(String(orgId)) : undefined
}

/** The person's active memberships, with their orgs, in a stable order (org name). */
export async function membershipsOf(identityId: unknown): Promise<Membership[]> {
  const users = await User.find({ identityId, isActive: true }).exec()
  const orgs = await Org.find({ _id: { $in: users.map(u => u.orgId) } }, { name: 1, slug: 1, 'settings.environment': 1 }).lean().exec()
  const byId = new Map(orgs.map(o => [String(o._id), o]))
  const roles = await roleDisplaysOf(users)
  const admins = await administratorMembers(users)
  const kept = new Set<string>()
  for (const u of users) if (await keptOnServer(u)) kept.add(String(u._id))
  // B29: a membership its server keeps is listed and never entered here: no warehouse of that org is read.
  const warehouses = await orgWarehouses(users.filter(u => !kept.has(String(u._id))).map(u => u.orgId))
  return users
    .filter(u => byId.has(String(u.orgId)))
    .map(user => {
      const o = byId.get(String(user.orgId))!
      const isKept = kept.has(String(user._id))
      const warehouse = isKept ? undefined : warehouses.get(String(o._id))
      return {
        user,
        role: roles.get(String(user._id)) ?? '',
        org: {
          id: String(o._id),
          name: o.name,
          slug: o.slug,
          ...(o.settings?.environment ? { environment: o.settings.environment } : {}),
          ...(warehouse ? { warehouse } : {}),
        },
        ...(isKept ? { keptOnServer: true as const } : {}),
        ...(admins.has(String(user._id)) ? { administrator: true as const } : {}),
      }
    })
    .sort((a, b) => a.org.name.localeCompare(b.org.name))
}

/**
 * Rule 5: never land in an org the person did not pick. In order: the org this browser was last
 * in (`preferredOrgId`, sent by the client), the person's last org, their only membership.
 * Otherwise `null`: they choose (and an org a membership was planted in is never a default).
 * B29: a membership kept on its server is never a landing: the rules choose among the others.
 */
export function chooseLanding(
  identity: Pick<IIdentity, 'lastOrgId'>,
  memberships: Membership[],
  preferredOrgId?: string,
): Membership | null {
  const landable = memberships.filter(m => !m.keptOnServer)
  const pick = (orgId: unknown) => (orgId ? landable.find(m => m.org.id === String(orgId)) : undefined)
  return pick(preferredOrgId) ?? pick(identity.lastOrgId) ?? (landable.length === 1 ? landable[0] : null)
}

// ── The identity-only token ─────────────────────────────────────────────────────────────────

/**
 * A person who has proven who they are and is in no org yet. It carries no `id`/`orgId`, so
 * `asSessionUser` refuses it and no org route can be reached with it; only the identity routes
 * (`services/biz/identity-routes.ts`) accept it.
 */
export interface IdentityClaims {
  type: 'identity'
  iid: string
  tv: number
  email: string
}

export function identityClaims(identity: Pick<IIdentity, '_id' | 'tokenVersion' | 'email'>): IdentityClaims {
  return { type: 'identity', iid: String(identity._id), tv: identity.tokenVersion ?? 0, email: identity.email }
}

export function asIdentityClaims(payload: unknown): IdentityClaims | null {
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  if (p.type !== 'identity' || typeof p.iid !== 'string' || !p.iid) return null
  return p as unknown as IdentityClaims
}

// ── Revocation ──────────────────────────────────────────────────────────────────────────────

/**
 * A token naming a person (`iid`) is live only while the person is active and its `tv` is their
 * current `tokenVersion`: a password change or reset bumps it and every older session ends.
 *
 * Cached per process for a minute, because the auth derive runs on every request. A change made
 * in this process is seen at once (`forgetIdentity`); another pod sees it within a minute. A token
 * without `iid` (a membership the migration has not linked, or one issued before Phase 2) is not
 * checked here: it expires on its own within the session TTL. #1628: a minute whatever the clock is set to
 * (`utils/moment.ts`).
 */
const REVOCATION_TTL_MS = 60_000
const MAX_CACHED = 10_000
const live = new Map<string, { at: Moment; isActive: boolean; tokenVersion: number }>()

/**
 * FR-29.23: the lookup a session's check needs could not be made (the database did not answer). Not an answer: the
 * request is told to try again (503 `session_check_unavailable`, `spaErrorHandler`), and the session is kept.
 */
export class SessionCheckUnavailableError extends Error {
  readonly code = 'session_check_unavailable'
  readonly statusCode = 503
  constructor(readonly cause?: unknown) {
    super('The session could not be checked just now. Try again in a moment.')
    this.name = 'SessionCheckUnavailableError'
  }
}

/**
 * FR-29.23: a lookup has three outcomes, found, not there and failed, and only the first two are remembered. A person
 * who is gone or switched off is signed out as before, and a positive answer is kept as long as before; a read that
 * failed throws `SessionCheckUnavailableError` and is asked again on the next request. It used to be remembered for
 * a minute as a person who is gone, so a database that stuttered signed everybody out.
 */
export async function identityStillValid(iid: string, tv: unknown): Promise<boolean> {
  let entry = live.get(iid)
  if (!entry || ageOf(entry.at) > REVOCATION_TTL_MS) {
    let doc: { isActive?: boolean; tokenVersion?: number } | null
    try {
      doc = await Identity.findById(iid, { isActive: 1, tokenVersion: 1 }).lean().exec()
    } catch (e) {
      // An id that is no id is a person who is not there, not a read that failed.
      if ((e as { name?: string })?.name === 'CastError') doc = null
      else throw new SessionCheckUnavailableError(e)
    }
    if (live.size >= MAX_CACHED) live.clear()
    entry = { at: momentNow(), isActive: !!doc?.isActive, tokenVersion: doc ? (doc.tokenVersion ?? 0) : -1 }
    live.set(iid, entry)
  }
  return entry.isActive && entry.tokenVersion === (typeof tv === 'number' ? tv : 0)
}

/** Drop the cached state of a person whose password or activity just changed in this process. */
export function forgetIdentity(iid: unknown): void {
  live.delete(String(iid))
}

/**
 * FR-26.9.4: a change of what a person may do ends every session they hold, within the minute
 * `identityStillValid` caches for, as a password change does. ⚠ The counter is the person's, so
 * this signs them out of every org (D-10). A membership linked to no person carries no `tv`: its
 * sessions run out on their own (24 h). (In `permission-set.service.ts` until FR-27 P3-6.)
 */
export async function endSessionsOf(identityId: unknown): Promise<boolean> {
  if (!identityId) return false
  await Identity.updateOne({ _id: identityId }, { $inc: { tokenVersion: 1 } }).exec()
  forgetIdentity(identityId)
  return true
}

/**
 * A session is one membership's (`id`), and it is live only while that membership is not switched off.
 *
 * The two routes that switch a member off end the person's sessions themselves (`endSessionsOf`). This is for
 * every other way a membership stops being active — a script, a restore, an import — which left its session good
 * until the token expired, up to a day. It also covers a membership no person is linked to (a token without
 * `iid`), which nothing checked.
 *
 * ⚠ Refused only on a membership that IS there and says `isActive: false`. One that cannot be read, or is not
 * there, decides nothing here: this runs on every request of every org, and a lookup that fails must not sign
 * people out (a deleted person's sessions end by `identityStillValid`).
 *
 * "Active" is cached a minute per process, like the person's state. "Switched off" is never cached, so a member
 * switched on again is not kept out by a stale answer.
 */
const activeMembers = new Map<string, Moment>()

export async function membershipSwitchedOff(userId: string): Promise<boolean> {
  const seen = activeMembers.get(userId)
  if (seen !== undefined && ageOf(seen) <= REVOCATION_TTL_MS) return false
  // No database to ask (a unit test, a server still starting): a read would wait out the driver's buffer.
  if (User.db.readyState !== 1) return false
  const doc: any = await User.findById(userId, { isActive: 1 }).lean().exec().catch(() => undefined)
  if (doc && doc.isActive === false) {
    activeMembers.delete(userId)
    return true
  }
  // Only what was read as active is remembered: a missing row or a failed read is asked again next time.
  if (doc) {
    if (activeMembers.size >= MAX_CACHED) activeMembers.clear()
    activeMembers.set(userId, momentNow())
  }
  return false
}

/** Drop the cached state of a membership that was just switched off or on in this process. */
export function forgetMembership(userId: unknown): void {
  activeMembers.delete(String(userId))
}

/**
 * The session a verified token stands for, if it is still live: a token naming a person must
 * match their current state (`identityStillValid`), and its membership must not be switched off
 * (`membershipSwitchedOff`). Called by all eight auth plugins right after `asSessionUser`, so the
 * rule cannot drift between them.
 */
export async function liveSessionUser<T extends object>(user: T | null): Promise<T | null> {
  const claims = user as { iid?: unknown; tv?: unknown; id?: unknown } | null
  if (claims && typeof claims.iid === 'string' && !(await identityStillValid(claims.iid, claims.tv))) return null
  if (claims && typeof claims.id === 'string' && claims.id && (await membershipSwitchedOff(claims.id))) return null
  return user
}
