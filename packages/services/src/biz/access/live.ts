import { can, grantOfRole, ownerGrantedOf, roleDisplay, type CapabilityId, type Grant } from 'config/access'
import { mongoose } from 'db/connection'
import { Identity, Role, User } from 'db/models'
import { ageOf, momentNow, type Moment } from '../../utils/moment'

/**
 * FR-27.5 (#529) — an org on `roles`: each request's grant comes from the person's role, read live.
 *
 * The membership's role and the role itself are cached per process for a minute, as `identityStillValid` caches a
 * person: a role edit, or a change of a person's role, reaches every pod within the minute, and nobody is signed
 * out. A change made in this process is seen at once (`forgetMember`, `forgetRole`). #1628: a minute whatever the clock
 * is set to (`utils/moment.ts`).
 *
 * FR-27 P3-5: the session carries the grant and nothing of the legacy model. Its token names no `role`, `permissions`
 * or `areas` any more, and what used to read them reads the grant (`evaluate.ts#grantOf`, `can`). A person with no
 * role gets no grant, and every org route refuses them (`decideAccess`, `no_role`).
 *
 * #1628: a lookup has three outcomes, a role, no role and not read, and only the first two are remembered or answered.
 * One that failed is `RoleCheckUnavailableError`, wherever the role is asked for.
 *
 * ⚠ Read through the driver: a request's own queries are what the query budgets count.
 */

const TTL_MS = 60_000
const MAX = 10_000

/**
 * #1628: the person's role could not be read (the database did not answer). Not an answer, so never "no role": the
 * request is told to try again (503 `role_check_unavailable`, `spaErrorHandler`), and nobody gets in on it.
 */
export class RoleCheckUnavailableError extends Error {
  readonly code = 'role_check_unavailable'
  readonly statusCode = 503
  constructor(readonly cause?: unknown) {
    super('The role could not be checked just now. Try again in a moment.')
    this.name = 'RoleCheckUnavailableError'
  }
}

/** A read of roles whose failure is `RoleCheckUnavailableError` (#1628), for the readers outside this file. */
export function readingRoles<T>(read: Promise<T>): Promise<T> {
  return read.catch((e: unknown) => { throw new RoleCheckUnavailableError(e) })
}

interface LiveRole {
  _id: unknown
  all?: boolean
  isBuiltin?: boolean
  edited?: boolean
  templateKey?: string
  caps?: string[]
  version?: number
  /** FR-27.4: the page the role's people start on. */
  landing?: string
  name?: string
}

const memberRoles = new Map<string, { at: Moment; roleId: string | null }>()
const roles = new Map<string, { at: Moment; role: LiveRole | null }>()

const fresh = (at: Moment) => ageOf(at) < TTL_MS
const collection = (name: string) => mongoose.connection.db!.collection(name)
const oid = (id: string) => (mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : null)

async function roleIdOf(userId: string, orgId: string): Promise<string | null> {
  const hit = memberRoles.get(userId)
  if (hit && fresh(hit.at)) return hit.roleId
  const id = oid(userId)
  const org = oid(orgId)
  const doc: any = id && org ? await collection(User.collection.collectionName).findOne({ _id: id, orgId: org }, { projection: { roleId: 1 } }) : null
  const roleId = doc?.roleId ? String(doc.roleId) : null
  if (memberRoles.size >= MAX) memberRoles.clear()
  memberRoles.set(userId, { at: momentNow(), roleId })
  return roleId
}

async function roleById(roleId: string, orgId: string): Promise<LiveRole | null> {
  const hit = roles.get(roleId)
  if (hit && fresh(hit.at)) return hit.role
  const id = oid(roleId)
  const org = oid(orgId)
  // Tenant-scoped (FR-27.8): another org's role id resolves to nothing, as a set does in tokenize().
  const role = (id && org ? await collection(Role.collection.collectionName).findOne({ _id: id, orgId: org }) : null) as LiveRole | null
  if (roles.size >= MAX) roles.clear()
  roles.set(roleId, { at: momentNow(), role })
  return role
}

/** Drop a person's cached role: their role just changed in this process. */
export function forgetMember(userId: unknown): void {
  memberRoles.delete(String(userId))
}

/** Drop a role's cache: it was just edited or deleted in this process. */
export function forgetRole(roleId: unknown): void {
  roles.delete(String(roleId))
}

export interface LiveSession {
  id: string
  orgId: string
  amr?: readonly string[]
}

/**
 * What `/auth/me` and the sign-in answers say of a role (FR-27.5): its id, name, version and landing page, and how the
 * user menu names it (`display`, `roleDisplay`: a built-in role's template key the SPA translates, any other its name;
 * owner, 2026-12-13).
 */
export function accessRoleOf(role: LiveRole): { id: string; name: string; display: string; version: string; landing: string | null } {
  return {
    id: String(role._id),
    name: role.name ?? '',
    display: roleDisplay(role),
    version: `${String(role._id)}:${role.version ?? 1}`,
    landing: role.landing ?? null,
  }
}

/**
 * The person's role, or null: no role, or a role that is gone. Every org since FR-27 P3-2 (`access.model` is no longer read).
 *
 * ⚠ Throws `RoleCheckUnavailableError` when it could not be read. With no connection it asks nothing and says so at
 * once, a remembered role too: the driver would hold each request for its 30 s.
 */
export async function liveRoleOf(user: LiveSession): Promise<LiveRole | null> {
  if (!user?.orgId || !user.id) return null
  if (mongoose.connection.readyState !== 1) throw new RoleCheckUnavailableError()
  try {
    const roleId = await roleIdOf(user.id, user.orgId)
    return roleId ? await roleById(roleId, user.orgId) : null
  } catch (e) {
    throw new RoleCheckUnavailableError(e)
  }
}

/**
 * FR-20.153: whether a person who asked for something earlier may still do it, for what acts on it later without a session of
 * theirs. ⚠ Read from the database and never from the minute's memory: what follows cannot be undone. Switched off, here or as a
 * person of lgrai.app, they may do nothing. Throws `RoleCheckUnavailableError` when it could not be read: that is no answer.
 */
export async function holdsNow(userId: string, orgId: string, cap: CapabilityId): Promise<boolean> {
  const [id, org] = [oid(userId), oid(orgId)]
  if (!id || !org) return false
  return await readingRoles((async () => {
    const member: any = await collection(User.collection.collectionName).findOne({ _id: id, orgId: org }, { projection: { roleId: 1, isActive: 1, identityId: 1 } })
    if (!member?.roleId || member.isActive === false) return false
    const person: any = member.identityId ? await collection(Identity.collection.collectionName).findOne({ _id: member.identityId }, { projection: { isActive: 1 } }) : { isActive: true }
    if (!person?.isActive) return false
    const roleId = oid(String(member.roleId))
    const role = roleId && (await collection(Role.collection.collectionName).findOne({ _id: roleId, orgId: org })) as LiveRole | null
    return !!role && can(grantOfRole(role), cap)
  })())
}

/**
 * Called by both auth plugins after `liveSessionUser`: the session's grant from its role (`access`, never serialised).
 * Returns the access version for the `x-access-version` header, or null when the person has no role.
 *
 * ⚠ #1628: a role that could not be read is thrown where it is ASKED for (`access`), not here: the guard,
 * `grantOf`, `can` and `/auth/me` each answer 503 without a line of their own, and a door that asks for no role (a
 * sign-out, a public route) stays open.
 */
export async function attachAccess(user: LiveSession | null | undefined): Promise<string | null> {
  if (!user) return null
  let role: LiveRole | null
  try {
    role = await liveRoleOf(user)
  } catch (e) {
    Object.defineProperty(user, 'access', { get(): never { throw e }, enumerable: false, configurable: true })
    return null
  }
  if (!role) return null
  const grant: Grant = grantOfRole(role)
  const version = `${String(role._id)}:${role.version ?? 1}`
  Object.defineProperty(user, 'access', { value: grant, enumerable: false, configurable: true })
  // For `/auth/me`: what the SPA follows (FR-27.5). Never serialised with the session either.
  Object.defineProperty(user, 'accessRole', { value: accessRoleOf(role), enumerable: false, configurable: true })
  return version
}

/** What `/auth/me` and the sign-in answers say of a session's access (FR-27.5): the role's grant, or null (no role). */
export interface AccessAnswer {
  all: boolean
  caps: string[]
  role: ReturnType<typeof accessRoleOf> | null
  /** FR-27.4: where the role starts its people (null: the App Hub's default). */
  landing: string | null
}

/** The access answer of a session `attachAccess` has seen. Throws `RoleCheckUnavailableError` for a role not read. */
export function accessAnswerOf(user: object | null | undefined): AccessAnswer | null {
  const grant = (user as { access?: Grant } | null | undefined)?.access
  if (!grant) return null
  const role = (user as { accessRole?: ReturnType<typeof accessRoleOf> }).accessRole ?? null
  // An Administrator's `caps` are the owner-granted capabilities the org's owner gave the role (FR-13.26 P2), only.
  return { all: !!grant.all, caps: grant.all ? ownerGrantedOf(grant) : [...grant.caps].sort(), role, landing: role?.landing ?? null }
}

/**
 * FR-27 P3-5 (#529): the access answer for a session being issued (a sign-in, a switch, a join). The token carries no
 * grant any more, so every answer that hands the SPA a session hands it the grant too.
 *
 * #1628: undefined when the role could not be read, and the answer then carries no `access`: the session is issued by
 * now, and the SPA asks `/auth/me` itself. Never null, which says the person holds no role.
 */
export async function accessAnswerFor(session: LiveSession): Promise<AccessAnswer | null | undefined> {
  const probe: LiveSession = { id: session.id, orgId: session.orgId }
  await attachAccess(probe)
  try {
    return accessAnswerOf(probe)
  } catch (e) {
    if (e instanceof RoleCheckUnavailableError) return undefined
    throw e
  }
}
