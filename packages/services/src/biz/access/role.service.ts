import {
  CAPABILITIES, PAGE_ACCESS, ROLE_TEMPLATES, TEMPLATE_WITHHOLDS, canOpen, grantOfRole, isCapability, isLockedRole, isOwnerGranted,
  ownerGrantedOf, templateDefaults, templateOf, unknownCaps, withImplied, type CapabilityId, type Grant,
} from 'config/access'
import { Org, Role, User, type IRoleHistoryEntry, type IUser } from 'db/models'
import type { ClientSession } from 'mongoose'
import { mongoose } from 'db/connection'
import { createAuditEntry, recordAuditEntry } from '../audit-log.service'
import { grantOf, type AccessCaller } from './evaluate'
import { inTransaction } from '../transaction'
import { RoleCheckUnavailableError, forgetMember, forgetRole, readingRoles } from './live'

/**
 * FR-27.3, FR-27.8 (#529) — roles: create, copy, edit, delete, and give one to a person. The one place that writes
 * them, so the safety rules hold whichever route asks.
 *
 * Safety (FR-27.8):
 *   - managing roles takes `roles.edit`;
 *   - nobody edits their own role, nor changes their own;
 *   - nobody makes, edits or gives a role that holds a capability they do not hold;
 *   - only an Administrator gives the Administrator role, or `roles.edit` / `roles.view`;
 *   - the Administrator role cannot be edited or deleted, and the last active Administrator cannot lose it;
 *   - the NRA Auditor (Read Only) role is locked as the Administrator is (#529, owner 2026-11-18): not edited, not
 *     renamed, not deleted (`config/access/roles.ts#isLockedRole`); one an org changed before keeps what it holds;
 *   - roles are the org's own: another org's role id is not found;
 *   - every create, edit, delete and assignment is audited with what it grants before and after.
 *
 * FR-27 P3-5: only the role model is written. Until then a role kept a legacy projection (`legacy`, `needsRelease`) and
 * a permission set that carried it ("Role · <name>"), and a person given a role was put on that set with the role's
 * legacy key. None of that is written any more: every node reads roles (G3). What a role or a person from before
 * holds stays as it was, frozen, for a rollback (P3-7 archives it).
 */

export class RoleRefusal extends Error {
  constructor(public status: number, public body: { code: string; message: string; [k: string]: unknown }) {
    super(body.message)
    this.name = 'RoleRefusal'
  }
}

const refuse = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): never => {
  throw new RoleRefusal(status, { code, message, ...extra })
}

const ROLE_CAPS: readonly CapabilityId[] = ['roles.edit', 'roles.view']

interface Actor extends AccessCaller {
  id: string
}

function assertManages(actor: Actor): void {
  const grant = grantOf(actor)
  if (!grant.all && !grant.caps.has('roles.edit')) refuse(403, 'roles_required', 'Managing roles is not part of your role.')
}

/**
 * FR-27.8: what this actor may give: nothing beyond their own grant; `*` and the roles capabilities an Administrator's only.
 * An owner-granted capability is not judged here: the org's owner gives it whatever their own role holds (`assertOwnerOnly`).
 */
function assertWithin(actor: Actor, grant: Grant): void {
  const mine = grantOf(actor)
  if (mine.all) return
  if (grant.all) refuse(403, 'administrator_only', 'Only an Administrator gives the Administrator role.')
  for (const cap of grant.all ? [] : grant.caps) {
    if (isOwnerGranted(cap)) continue
    if (ROLE_CAPS.includes(cap)) refuse(403, 'administrator_only', 'Only an Administrator gives the right to manage roles.', { capability: cap })
    if (!mine.caps.has(cap)) refuse(403, 'beyond_your_role', `You cannot give what your own role does not hold: ${cap}.`, { capability: cap })
  }
}

/** A role's capabilities as stored and answered. An Administrator's: only what the org's owner gave it beyond `all`. */
const capsOf = (grant: Grant): CapabilityId[] => (grant.all ? ownerGrantedOf(grant) : [...grant.caps].sort())

/** Whether this person is the org's owner: their membership is `Org.ownerId` (FR-13.26 P2, owner 2026-12-13). */
export async function isOrgOwner(actor: { id?: string } | null | undefined, orgId: string): Promise<boolean> {
  if (!actor?.id || !mongoose.isValidObjectId(orgId)) return false
  const org: any = await Org.findById(orgId, { ownerId: 1 }).lean().exec()
  return !!org?.ownerId && String(org.ownerId) === String(actor.id)
}

/**
 * FR-13.26 P2 (owner, 2026-12-13): an owner-granted capability (`OWNER_GRANTED`, `backup.restore`) is added to a role or
 * taken from it by the org's owner only, on any role, the Administrator's included. Anyone else who would change one
 * is refused before anything is written: 403 `owner_only_capability`.
 */
async function assertOwnerOnly(actor: Actor, orgId: string, before: readonly string[], after: readonly string[]): Promise<void> {
  const was = new Set(before.filter(isOwnerGranted))
  const now = new Set(after.filter(isOwnerGranted))
  const changed = [...new Set([...was, ...now])].filter(c => was.has(c) !== now.has(c))
  if (!changed.length || (await isOrgOwner(actor, orgId))) return
  refuse(403, 'owner_only_capability', 'Only the owner of the organization can give or take away “Restore from a backup”.', { capabilities: changed })
}

/** The stored ids a body names: unknown ones are kept out (FR-27.8), and listed back. */
function cleanCaps(caps: readonly string[] | undefined): { caps: CapabilityId[]; unknown: string[] } {
  const all = [...new Set(caps ?? [])]
  return { caps: all.filter(isCapability) as CapabilityId[], unknown: all.filter(c => !isCapability(c)) }
}

async function roleInOrg(orgId: string, roleId: string, session?: ClientSession): Promise<any> {
  const role = await Role.findOne({ _id: roleId, orgId }).session(session ?? null).lean().exec().catch((e: unknown) => {
    // #1835: the transaction's own conflict is not a role that could not be read: it runs again on this very error.
    if (session && (e as { hasErrorLabel?: (l: string) => boolean })?.hasErrorLabel?.('TransientTransactionError')) throw e
    // An id that is no id is a role that is not there. A read that failed is not (#1628).
    if ((e as { name?: string })?.name === 'CastError') return null
    throw new RoleCheckUnavailableError(e)
  })
  if (!role) refuse(404, 'role_not_found', 'Role not found')
  return role
}

/** Whether a stored role is an Administrator's: every capability. */
const isAdministratorRole = (role: any) => !!role?.all

/**
 * #529 (owner, 2026-11-18): a locked role (`isLockedRole`) is not edited, by a person or a script: the Administrator
 * (409 `administrator_role_fixed`, as before) and the NRA Auditor (Read Only) (409 `nra_auditor_role_fixed`). Nothing
 * about the role is changed: name, description, capabilities, landing. ⚠ What a role holds is never rewritten here: an
 * NRA Auditor role an org edited before the lock keeps it, and only further edits are refused.
 */
function assertEditable(role: any): void {
  if (isAdministratorRole(role)) refuse(409, 'administrator_role_fixed', 'The Administrator role cannot be edited.')
  if (isLockedRole(role)) refuse(409, 'nra_auditor_role_fixed', 'The NRA Auditor (Read Only) role cannot be edited: it is the audit profile the SUPTO documents describe.')
}

async function administratorRoleIds(orgId: string, session?: ClientSession): Promise<string[]> {
  return (await Role.find({ orgId, all: true }, { _id: 1 }).session(session ?? null).lean().exec()).map(r => String(r._id))
}

/**
 * The filter for an org's Administrators: their role is (`all`). Scripts that act as "the org's first admin" use this.
 * FR-27 P3-6: a person without a role is no Administrator (the legacy key `admin` counted for one until then).
 */
export async function administratorFilter(orgId: unknown, session?: ClientSession): Promise<Record<string, unknown>> {
  const adminRoles = await administratorRoleIds(String(orgId), session)
  return { orgId, roleId: { $in: adminRoles } }
}

/** The active people of an org who are an Administrator (`administratorFilter`). */
async function activeAdministrators(orgId: string, session?: ClientSession): Promise<string[]> {
  const people = await User.find({ ...(await administratorFilter(orgId, session)), isActive: { $ne: false } }, { _id: 1 }).session(session ?? null).lean().exec()
  return people.map(p => String(p._id))
}

/** #1835: the row that everyone who takes an Administrator away writes. Not `version`: that sends every Administrator's tab for its role again. */
async function meetAtTheAdministratorRole(orgId: string, session: ClientSession): Promise<void> {
  await Role.updateMany({ orgId, all: true }, { $inc: { adminChanges: 1 } }, { session, timestamps: false }).exec()
}

/**
 * FR-27.8: the last active Administrator keeps the role and stays active. Asked by EVERY way a person stops being one:
 * another role, switched off, deleted.
 *
 * ⚠ #1835: it holds only inside the transaction that takes the Administrator away (`session`). Two who demoted each other
 * at once each still saw the other, and the organisation had none. So both write one row, the Administrator role: the
 * second meets a write conflict, runs again on what the first left, and is refused in words. Without a session it is a
 * first look, before anything is hashed or written. Only a change that takes an active Administrator away writes the
 * row: no sign-in, no sale and no other role change does.
 */
export async function assertNotLastAdministrator(orgId: string, userId: string, session?: ClientSession): Promise<void> {
  const admins = await activeAdministrators(orgId, session)
  if (!admins.includes(String(userId))) return
  if (session) await meetAtTheAdministratorRole(orgId, session)
  if (admins.length === 1) {
    refuse(409, 'last_administrator', 'This is the last active Administrator of the organization: give another person the Administrator role first.')
  }
}

/** Whether the org has an active Administrator. */
export async function hasAdministrator(orgId: string): Promise<boolean> {
  return (await activeAdministrators(orgId)).length > 0
}

/**
 * #1835: the same rule for what replaces the people and the roles whole (a restore): asked at its end, on the row a change
 * of one person writes too, so none of those slips by between the last row written and the answer.
 */
export async function administratorIsLeft(orgId: string): Promise<boolean> {
  return inTransaction(async session => {
    await meetAtTheAdministratorRole(orgId, session)
    return (await activeAdministrators(orgId, session)).length > 0
  })
}

/**
 * FR-27 P3-5: a role history entry (Appendix 29) names the role by id and by its name at the time. The legacy key
 * (`role`) is no longer written; entries from before keep it.
 */
export function roleHistoryEntry(role: { _id: unknown; name: string }, at: Date, assignedBy?: unknown): IRoleHistoryEntry {
  const id = (v: unknown) => new mongoose.Types.ObjectId(String(v))
  return { roleId: id(role._id), roleName: role.name, startDate: at, assignedAt: at, ...(assignedBy ? { assignedBy: id(assignedBy) } : {}) }
}

/** The history with its open period closed at `at` and the new role's opened. */
function historyWith(history: readonly IRoleHistoryEntry[] | undefined, role: { _id: unknown; name: string }, at: Date, assignedBy?: unknown): IRoleHistoryEntry[] {
  const next = [...(history ?? [])].map((h: any) => (h.endDate ? h : { ...h, endDate: at }))
  next.push(roleHistoryEntry(role, at, assignedBy))
  return next
}

export interface RoleView {
  id: string
  name: string
  description?: string
  isBuiltin: boolean
  templateKey?: string
  edited: boolean
  /** #529: the Administrator or the NRA Auditor (Read Only): not edited (`isLockedRole`); the editor shows it read-only. */
  locked: boolean
  all: boolean
  caps: string[]
  unknownCaps: string[]
  version: number
  people: number
  /** FR-27.4: the page the role's people start on (a page id it opens), or null: the App Hub's default. */
  landing: string | null
}

function view(role: any, people: number): RoleView {
  const grant = grantOfRole(role)
  return {
    id: String(role._id), name: role.name, description: role.description, isBuiltin: !!role.isBuiltin, templateKey: role.templateKey,
    edited: !!role.edited, locked: isLockedRole(role), all: !!role.all, caps: capsOf(grant), unknownCaps: unknownCaps(role),
    version: role.version ?? 1, people, landing: role.landing ?? null,
  }
}

/**
 * FR-27.4: a landing is a page the role opens (`config/access/pages.ts`), never a variant with a query: where the
 * person starts after signing in, entering the org, or a page their role does not open. Empty clears it.
 */
function cleanLanding(landing: string | null | undefined, grant: Grant): string | null {
  if (landing == null || landing === '') return null
  if (landing.includes('?') || !PAGE_ACCESS[landing]) refuse(422, 'landing_unknown', `No page „${landing}".`)
  if (!canOpen(landing, grant)) refuse(422, 'landing_not_open', 'The landing page must be one the role opens.')
  return landing
}

export async function listRoles(orgId: string): Promise<RoleView[]> {
  const roles = await Role.find({ orgId }).sort({ isBuiltin: -1, name: 1 }).lean().exec()
  const counts = await User.aggregate([{ $match: { orgId: roles[0]?.orgId ?? null, isActive: { $ne: false }, roleId: { $exists: true } } }, { $group: { _id: '$roleId', n: { $sum: 1 } } }])
  const byRole = new Map(counts.map((c: any) => [String(c._id), c.n]))
  return roles.map(r => view(r, byRole.get(String(r._id)) ?? 0))
}

export async function getRole(orgId: string, roleId: string): Promise<{ role: RoleView; people: Array<{ id: string; username: string; name: string }> }> {
  const role = await roleInOrg(orgId, roleId)
  const people = await User.find({ orgId, roleId: role._id, isActive: { $ne: false } }, { username: 1, firstName: 1, lastName: 1 }).lean().exec()
  return {
    role: view(role, people.length),
    people: people.map((p: any) => ({ id: String(p._id), username: p.username, name: `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() })),
  }
}

export interface RoleInput {
  name?: string
  description?: string
  caps?: string[]
  /** FR-27.4: where the role's people start; null or empty clears it. */
  landing?: string | null
  /** Copy a template's or another role's access (FR-27.4). */
  from?: { templateKey?: string; roleId?: string }
  /**
   * FR-13.26 P2: the owner-granted capabilities the role holds, whole, and nothing else in the body: the owner's switch
   * on any role's page, the Administrator's included (`setOwnerGranted`).
   */
  ownerCaps?: string[]
}

export async function createRole(actor: Actor, orgId: string, input: RoleInput): Promise<RoleView> {
  assertManages(actor)
  const name = input.name?.trim()
  if (!name) refuse(422, 'role_name_required', 'A role needs a name.')
  if (await Role.exists({ orgId, name }).exec()) refuse(409, 'role_name_taken', `A role named „${name}" exists.`)
  let grant: Grant
  if (input.from?.templateKey) {
    if (!ROLE_TEMPLATES.some(t => t.key === input.from!.templateKey)) refuse(422, 'template_unknown', 'No such template.')
    // FR-27.11.B: a role made from a template starts with what the template ships with (D-11, D-12).
    grant = templateDefaults(input.from.templateKey)
  } else if (input.from?.roleId) {
    grant = grantOfRole(await roleInOrg(orgId, input.from.roleId))
  } else {
    grant = { caps: new Set(withImplied(cleanCaps(input.caps).caps)) }
  }
  // A copy of the Administrator is a role with every capability there is today, not `*`: the owner-granted ones only
  // where the copied role holds them (FR-13.26 P2), as `all` does.
  if (grant.all) grant = { caps: new Set([...CAPABILITIES].filter(c => !isOwnerGranted(c)).concat(ownerGrantedOf(grant)) as CapabilityId[]) }
  assertWithin(actor, grant)
  await assertOwnerOnly(actor, orgId, [], capsOf(grant))
  const landing = cleanLanding(input.landing, grant)
  const role = await Role.create({ orgId, name, description: input.description, isBuiltin: false, edited: false, all: false, caps: capsOf(grant), version: 1, ...(landing ? { landing } : {}) })
  createAuditEntry({ orgId, userId: actor.id, action: 'create', module: 'admin', entityType: 'role', entityId: String(role._id), entityName: name, changes: [{ field: 'caps', oldValue: [], newValue: capsOf(grant) }] })
  return view(role.toObject(), 0)
}

export async function updateRole(actor: Actor, orgId: string, roleId: string, input: RoleInput): Promise<RoleView> {
  assertManages(actor)
  const role = await roleInOrg(orgId, roleId)
  if (input.ownerCaps !== undefined) return setOwnerGranted(actor, orgId, role, input)
  assertEditable(role)
  const me = await User.findOne({ _id: actor.id, orgId }, { roleId: 1 }).lean().exec()
  if (me && String((me as any).roleId) === String(role._id)) refuse(403, 'own_role', 'You cannot edit your own role.')
  // FR-13.26 P2: the owner-granted capabilities the body names are the role's own as they stand, unless the owner asks.
  if (input.caps !== undefined) await assertOwnerOnly(actor, orgId, capsOf(grantOfRole(role)), input.caps)

  return applyRoleUpdate(orgId, role, input, { userId: actor.id }, (before, after) => {
    assertWithin(actor, after)
    // Taking a capability away is the actor's to do only within their own reach too: what they do not hold, they
    // neither give nor remove.
    assertWithin(actor, { caps: new Set([...(before.all ? [] : before.caps)].filter(c => !(after as any).caps.has(c))) })
  })
}

/**
 * FR-13.26 P2 (owner, 2026-12-13): the owner's switch. Sets the owner-granted capabilities a role holds, whole, and
 * changes nothing else of it: not its name, its other capabilities or its landing, and not `edited` (a built-in role
 * still follows its template, the Administrator stays `all`). So it is allowed on the Administrator, which is otherwise
 * never edited, and on the owner's own role (the owner-granted capabilities are the owner's to decide). The NRA Auditor
 * stays locked (409). A new version (FR-27.5), so the people on the role follow at once, and an audit row.
 */
async function setOwnerGranted(actor: Actor, orgId: string, role: any, input: RoleInput): Promise<RoleView> {
  const asked = [...new Set(input.ownerCaps ?? [])]
  if (!(await isOrgOwner(actor, orgId))) {
    refuse(403, 'owner_only_capability', 'Only the owner of the organization can give or take away “Restore from a backup”.', { capabilities: asked })
  }
  if (input.name !== undefined || input.description !== undefined || input.caps !== undefined || input.landing !== undefined || input.from !== undefined) {
    refuse(422, 'owner_caps_alone', 'The owner-granted capabilities are saved on their own.')
  }
  const foreign = asked.filter(c => !isOwnerGranted(c))
  if (foreign.length) refuse(422, 'not_owner_granted', `Not an owner-granted capability: ${foreign.join(', ')}.`, { capabilities: foreign })
  if (!role.all && isLockedRole(role)) assertEditable(role)
  const before = ownerGrantedOf(grantOfRole(role))
  const after = [...asked].sort() as CapabilityId[]
  const stored = ((role.caps ?? []) as string[]).filter(c => !isOwnerGranted(c))
  const changed = before.join(',') !== after.join(',')
  const updated = changed
    ? await Role.findOneAndUpdate({ _id: role._id, orgId }, { $set: { caps: [...stored, ...after] }, $inc: { version: 1 } }, { new: true }).lean().exec()
    : role
  forgetRole(role._id)
  if (changed) {
    createAuditEntry({ orgId, userId: actor.id, action: 'update', module: 'admin', entityType: 'role', entityId: String(role._id), entityName: String(role.name), changes: [{ field: 'ownerCaps', oldValue: before, newValue: after }] })
  }
  return view(updated, await User.countDocuments({ orgId, roleId: role._id, isActive: { $ne: false } }))
}

/**
 * #529 — the same edit as the role editor's save, made by a sys-admin's script rather than a person: no actor, so no
 * actor checks, and the audit row says where it came from (`via`). A locked role (the Administrator, the NRA Auditor) is
 * still refused. Used by
 * `scripts/role-price-levels.ts`.
 */
export async function setRoleCapsBySystem(
  orgId: string,
  roleId: string,
  caps: readonly string[],
  via: string,
): Promise<{ before: CapabilityId[]; after: CapabilityId[]; role: RoleView }> {
  const role = await roleInOrg(orgId, roleId)
  assertEditable(role)
  const before = capsOf(grantOfRole(role))
  // FR-13.26 P2: a script never gives or takes an owner-granted capability; the role keeps the ones it holds.
  const kept = [...caps.filter(c => !isOwnerGranted(c)), ...ownerGrantedOf(grantOfRole(role))]
  const view = await applyRoleUpdate(orgId, role, { caps: kept }, { userId: '', via })
  return { before, after: view.caps as CapabilityId[], role: view }
}

/**
 * What an edit writes, whoever asked (`updateRole`, `setRoleCapsBySystem`): the capabilities with their implied
 * helpers, a new version, and the audit row. `check` sees the grant before and after, before anything is written.
 * The people on the role follow it live (`access/live.ts`).
 */
async function applyRoleUpdate(
  orgId: string,
  role: any,
  input: RoleInput,
  audit: { userId: string; via?: string },
  check?: (before: Grant, after: Grant) => void,
): Promise<RoleView> {
  const before = grantOfRole(role)
  const set: Record<string, unknown> = {}
  if (input.name !== undefined) {
    const name = input.name.trim()
    if (!name) refuse(422, 'role_name_required', 'A role needs a name.')
    if (name !== role.name && (await Role.exists({ orgId, name }).exec())) refuse(409, 'role_name_taken', `A role named „${name}" exists.`)
    set.name = name
  }
  if (input.description !== undefined) set.description = input.description
  let after = before
  if (input.caps !== undefined) {
    after = { caps: new Set(withImplied(cleanCaps(input.caps).caps)) }
    check?.(before, after)
    set.caps = capsOf(after)
    set.edited = true
  }
  // FR-27.4: a landing the role opens. One the new capabilities no longer open is dropped, unless it was just named.
  const stored = (role as any).landing ?? null
  let landing = stored
  if (input.landing !== undefined) landing = cleanLanding(input.landing, after)
  else if (stored && !canOpen(stored, after)) landing = null
  const unset: Record<string, ''> = {}
  if (landing !== stored) {
    if (landing) set.landing = landing
    else unset.landing = ''
  }
  // A new version: the people's tabs ask `/auth/me` again (`x-access-version`), and a landing is part of the answer.
  const changed = input.caps !== undefined || set.name !== undefined || landing !== stored
  const updated = await Role.findOneAndUpdate(
    { _id: role._id, orgId },
    { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}), ...(changed ? { $inc: { version: 1 } } : {}) },
    { new: true },
  ).lean().exec()
  forgetRole(role._id)
  const entry = { orgId, userId: audit.userId, action: 'update', module: 'admin', entityType: 'role', entityId: String(role._id), entityName: String(updated!.name), changes: [{ field: 'caps', oldValue: capsOf(before), newValue: capsOf(after) }] }
  // A script exits once this returns: its row is written before, and says where it came from.
  if (audit.via) await recordAuditEntry({ ...entry, via: audit.via })
  else createAuditEntry(entry)
  return view(updated, await User.countDocuments({ orgId, roleId: role._id, isActive: { $ne: false } }))
}

/** FR-27.3: the role an invite that names none starts a person with (null: the built-in role of its legacy one). */
export async function setDefaultRole(actor: Actor, orgId: string, roleId: string | null): Promise<void> {
  assertManages(actor)
  if (roleId) {
    // Naming the default is giving it to whoever joins: within the actor's reach, as an assignment is.
    assertWithin(actor, grantOfRole(await roleInOrg(orgId, roleId)))
  }
  const before: any = await Org.findById(orgId, { 'settings.access.defaultRoleId': 1 }).lean().exec()
  await Org.updateOne({ _id: orgId }, roleId ? { $set: { 'settings.access.defaultRoleId': roleId } } : { $unset: { 'settings.access.defaultRoleId': 1 } }).exec()
  createAuditEntry({ orgId, userId: actor.id, action: 'update', module: 'admin', entityType: 'org', entityId: orgId, entityName: 'default role', changes: [{ field: 'settings.access.defaultRoleId', oldValue: before?.settings?.access?.defaultRoleId ? String(before.settings.access.defaultRoleId) : null, newValue: roleId }] })
}

/** The org's default role, for the roles page. */
export async function defaultRoleOf(orgId: string): Promise<string | null> {
  const org: any = await Org.findById(orgId, { 'settings.access.defaultRoleId': 1 }).lean().exec()
  return org?.settings?.access?.defaultRoleId ? String(org.settings.access.defaultRoleId) : null
}

export async function deleteRole(actor: Actor, orgId: string, roleId: string): Promise<void> {
  assertManages(actor)
  const role = await roleInOrg(orgId, roleId)
  if (role.isBuiltin) refuse(409, 'builtin_role', 'A built-in role cannot be deleted.')
  // #1835: asked and deleted at one moment.
  await inTransaction(async session => {
    if (await User.exists({ orgId, roleId: role._id }).session(session).exec()) refuse(409, 'role_in_use', 'Give its people another role first.')
    await Role.deleteOne({ _id: role._id, orgId }, { session }).exec()
  })
  // A role from before FR-27 P3-5 may name the system set of its projection: nothing reads sets since P3-6, and
  // migration 0017 archives them with the rest (#820).
  forgetRole(role._id)
  createAuditEntry({ orgId, userId: actor.id, action: 'delete', module: 'admin', entityType: 'role', entityId: roleId, entityName: role.name, changes: [{ field: 'caps', oldValue: capsOf(grantOfRole(role)), newValue: [] }] })
}

/** FR-27.3: the ten built-in roles of an org, made where missing (a new org; migration 0015 made them for the rest). */
export async function seedBuiltinRoles(orgId: unknown): Promise<void> {
  // The schema's timestamps fill createdAt/updatedAt: naming them here too is a conflicting update.
  for (const t of ROLE_TEMPLATES) {
    // FR-27.11.B (D-11, D-12): a NEW organization's Seller and Sales Consultant start without the cost figures,
    // Цена на едро and Цена 0. Stored, as an edited role's are (so they no longer follow the template). An existing
    // organization's built-ins are never touched (`$setOnInsert`). FR-27 P3-5: no legacy projection.
    const withholds = !!TEMPLATE_WITHHOLDS[t.key]?.length
    const grant = withholds ? templateDefaults(t.key) : grantOfRole({ isBuiltin: true, templateKey: t.key, all: t.key === 'admin' })
    await Role.updateOne(
      { orgId, isBuiltin: true, templateKey: t.key },
      { $setOnInsert: { orgId, name: t.name, templateKey: t.key, isBuiltin: true, edited: withholds, all: t.key === 'admin', caps: capsOf(grant), version: 1 } },
      { upsert: true },
    ).exec()
  }
}

/** Where a person's first role came from: chosen (named, or the org's default) or the built-in role of a key. */
export interface StartingRole {
  role: any
  /** Chosen: named, or the org's default. Otherwise the built-in role of a key a caller named (`legacyRole`). */
  chosen: boolean
}

/**
 * The role a person joining the org starts with (FR-27.3): the one named (an invite's, a create's), else, when no
 * key was named either, the org's default role, else the built-in role of the key (`legacyRole`: the founder's
 * `admin`, a script's `--role`), else the built-in Member. Null in an org that has no roles. FR-27 P3-9: an invitation
 * names its role by id only (its legacy `assignRole` went with migrations 0017 and 0020).
 *
 * ⚠ #1628: asked BEFORE anything is written: one that could not be read throws (503, try again), and trying again must
 * find nothing done.
 */
export async function startingRoleOf(orgId: unknown, opts: { roleId?: unknown; legacyRole?: string }): Promise<StartingRole | null> {
  if (opts.roleId) {
    const named = await readingRoles(Role.findOne({ _id: opts.roleId, orgId }).lean().exec())
    if (named) return { role: named, chosen: true }
  }
  if (!opts.legacyRole) {
    const fallback = await defaultRoleOf(String(orgId))
    const role = fallback ? await readingRoles(Role.findOne({ _id: fallback, orgId }).lean().exec()) : null
    if (role) return { role, chosen: true }
  }
  const builtin = await readingRoles(Role.findOne({ orgId, isBuiltin: true, templateKey: opts.legacyRole || 'member' }).lean().exec())
  return builtin ? { role: builtin, chosen: false } : null
}

/**
 * A first role as a NEW membership's row carries it: written with the row, so no membership is ever there without its
 * role (#1628), as a join on the org's server writes it (`member-join-take.service.ts`).
 */
export function startingRoleFields(start: StartingRole | null, assignedBy?: unknown): Pick<IUser, 'roleId' | 'roleHistory'> | Record<string, never> {
  return start ? { roleId: start.role._id, roleHistory: [roleHistoryEntry(start.role, new Date(), assignedBy)] } : {}
}

/**
 * A person's first role, given by the org itself (an invite accepted, a member created, an org founded): no actor to
 * hold to FR-27.8, which was asked of whoever made the invite or the member. FR-27 P3-2 (#529): sign-in refuses a
 * membership without one. FR-27 P3-5: the role alone is written, with its history entry (id and name); never the
 * legacy key, sets or permissions.
 */
export async function giveStartingRole(orgId: unknown, userId: unknown, start: StartingRole | null, assignedBy?: unknown): Promise<void> {
  if (!start) return
  const person: any = await User.findOne({ _id: userId, orgId }, { roleId: 1, roleHistory: 1 }).lean().exec()
  if (!person || person.roleId) return
  await User.updateOne(
    { _id: userId, orgId, roleId: { $exists: false } },
    { $set: { roleId: start.role._id, roleHistory: historyWith(person.roleHistory, start.role, new Date(), assignedBy) } },
  ).exec()
  forgetMember(userId)
}

/** Whether this actor may give this role (FR-27.8), before anything that would carry it is created. Answers the role as it was read. */
export async function assertAssignable(actor: Actor, orgId: string, roleId: string): Promise<StartingRole['role']> {
  const role = await roleInOrg(orgId, roleId)
  assertWithin(actor, grantOfRole(role))
  return role
}

/** The same as a yes or a no. ⚠ A role that could not be read is neither, and throws (#1628). */
export async function mayAssign(actor: Actor, orgId: string, roleId: string): Promise<boolean> {
  try {
    await assertAssignable(actor, orgId, roleId)
    return true
  } catch (e) {
    if (e instanceof RoleRefusal) return false
    throw e
  }
}

/**
 * FR-27.3 (#529): what a `POST`/`PUT /user` body names as the person's role: `roleId` (the org's role) or `roleKey` (the
 * org's built-in role of that template key, which scripts and API callers can name in every org, since a role id
 * differs per org). Undefined when neither is named. One of the two, never both (422).
 *
 * #866: a legacy `role` key is no longer read here. The user routes refuse it (422 `legacy_role_field`), as invitations
 * refuse `assignRole`.
 */
export async function namedRoleId(orgId: string, body: { roleId?: string; roleKey?: string }): Promise<string | undefined> {
  const { roleId, roleKey } = body
  if (roleId && roleKey) refuse(422, 'role_id_and_key', 'Name the role once: by its id (roleId) or by its key (roleKey), not both.')
  if (roleId) return roleId
  if (!roleKey) return undefined
  if (!templateOf(roleKey)) {
    refuse(422, 'unknown_role_key', `No built-in role has the key "${roleKey}".`, { keys: ROLE_TEMPLATES.map(t => t.key) })
  }
  const builtin = await Role.findOne({ orgId, isBuiltin: true, templateKey: roleKey }, { _id: 1 }).lean().exec()
  if (!builtin) refuse(422, 'role_not_found', 'This organization has no built-in role of that key.')
  return String(builtin!._id)
}

/** FR-27.3: give a person their one role. */
export async function assignRole(actor: Actor, orgId: string, userId: string, roleId: string): Promise<void> {
  // #1835: judged where it is written.
  const change = await inTransaction(async session => {
    const given = await roleChange(actor, orgId, userId, roleId, session)
    if (given) await writeRoleChange(orgId, given, session)
    return given
  })
  if (change) roleChanged(actor, orgId, change)
}

/** A role a person is about to have: read and allowed, not written. */
export interface RoleChange { person: any; role: any; previous: any; set: Record<string, unknown> }

/**
 * #1832: `assignRole` in its three steps, for a save that writes more than the role in one transaction (`PUT /user`):
 * every refusal (null: they have it already), the write, and what follows once it is committed.
 */
export async function roleChange(actor: Actor, orgId: string, userId: string, roleId: string, session?: ClientSession): Promise<RoleChange | null> {
  if (String(actor.id) === String(userId)) refuse(403, 'own_role', 'You cannot change your own role.')
  const role = await roleInOrg(orgId, roleId, session)
  assertWithin(actor, grantOfRole(role))
  const person: any = await User.findOne({ _id: userId, orgId }).session(session ?? null).lean().exec()
  if (!person) refuse(404, 'user_not_found', 'User not found')
  if (String(person.roleId ?? '') === String(role._id)) return null
  if (!isAdministratorRole(role)) await assertNotLastAdministrator(orgId, userId, session)
  const previous: any = person.roleId ? await Role.findOne({ _id: person.roleId, orgId }).session(session ?? null).lean().exec() : null
  // From one role of every capability to another: they stay an Administrator only while that one is not deleted at this moment.
  if (session && isAdministratorRole(role) && isAdministratorRole(previous)) await meetAtTheAdministratorRole(orgId, session)

  // Appendix 29: the role history keeps the role's id and its name at the time.
  return { person, role, previous, set: { roleId: role._id, roleHistory: historyWith(person.roleHistory, role, new Date(), actor.id) } }
}

export async function writeRoleChange(orgId: string, change: RoleChange, session?: ClientSession): Promise<void> {
  await User.updateOne({ _id: change.person._id, orgId }, { $set: change.set }, { session }).exec()
}

/** After the commit: this process reads the role afresh, and the trail names it. */
export function roleChanged(actor: Actor, orgId: string, { person, role, previous }: RoleChange): void {
  forgetMember(person._id)
  auditRoleGiven(actor, orgId, person, role, previous)
}

/** The trail's entry of a role a person gave: to a member who is there, or with one made by them (`previous`: none). */
export function auditRoleGiven(actor: Actor, orgId: string, person: { _id: unknown; username?: string; role?: unknown }, role: any, previous: any = null): void {
  createAuditEntry({
    orgId, userId: actor.id, action: 'update', module: 'admin', entityType: 'user', entityId: String(person._id), entityName: person.username,
    changes: [
      { field: 'role', oldValue: previous?.name ?? person.role, newValue: role.name },
      { field: 'caps', oldValue: previous ? capsOf(grantOfRole(previous)) : null, newValue: capsOf(grantOfRole(role)) },
    ],
  })
}
