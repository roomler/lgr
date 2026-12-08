import { Identity, Outbox, Role, User } from 'db/models'
import { homeOf, thisNode } from 'db/home/home'
import type { ClientSession } from 'mongoose'
import { logger } from '../../logger/logger.js'
import { giveStartingRole, roleHistoryEntry } from '../access/role.service.js'
import { createAuditEntry, systemActor } from '../audit-log.service.js'
import { isLinkedMaster } from '../node/link.js'
import { allocateOperatorCode } from '../sequence.service.js'
import { inTransaction } from '../transaction.js'
import { freeUsername, preferredUsername } from './account.service.js'
import { normalizeEmail } from './email.js'
import { afterPersonChange, personChanges, type IdentityChange } from './identity-feed.service.js'
import type { JoinRefusal, MemberJoinItem } from './member-join.service.js'
import { joinVerdict, type JoinFacts, type JoinWait } from './member-join-verdict.js'

/**
 * FR-20.42 (B29, the server's half): a linked server takes the joins the cloud lists (message 3). The
 * cloud's side is `member-join.service.ts`; the decision is `member-join-verdict.ts`.
 *
 * - **Rule 1 of the design**: a membership never reaches a server without its person. `applyMemberJoins`
 *   writes the person first and the membership second, in one transaction, and writes no membership whose
 *   person it cannot read back inside it. The person is copied with the identity feed's fields only (who
 *   the person is, never a credential); `createIdentity` refuses on a linked server.
 * - **The membership's fields are the home's**: its id is the join's `userId` (the invitation's
 *   `proposalId`), a user name free in the org, an operator code by the atomic assignment, active, and the
 *   starting role: this server's own record of it when it holds the invite item, else the message's, given
 *   only when it is a role of the org. Otherwise the membership is made without a role; it grants nothing
 *   until an administrator gives one.
 * - A join already taken (its acknowledgement was lost) is present: it gets its starting role if it has
 *   none, by the same rule, and nothing else changes.
 */

const HEX = /^[0-9a-f]{24}$/

/** What became of one join: what the round acknowledges, or why it waits (never sent). */
export type JoinApplied =
  | { joinId: string; verdict: 'take' | 'present'; operatorCode?: string; withoutRole?: true }
  | { joinId: string; verdict: 'refuse'; reason: JoinRefusal }
  | { joinId: string; verdict: 'wait'; why: JoinWait | 'malformed' | 'failed'; detail?: string }

/** What is wrong with a listed join's shape, or null. The cloud is trusted; a server still reads what it parses. */
function malformed(j: any): string | null {
  if (!j || typeof j !== 'object') return 'a join is an object'
  for (const key of ['joinId', 'orgId', 'userId'] as const) if (typeof j[key] !== 'string' || !HEX.test(j[key])) return `${key} is an id`
  const p = j.person
  if (!p || typeof p !== 'object' || typeof p.iid !== 'string' || !HEX.test(p.iid)) return 'person.iid is an id'
  if (typeof p.email !== 'string' || !p.email.includes('@')) return 'person.email is an address'
  if (j.assignRoleId !== undefined && (typeof j.assignRoleId !== 'string' || !HEX.test(j.assignRoleId))) return 'assignRoleId is an id'
  return null
}

/** The person as the feed names them, with the defaults the feed's `identityChangeOf` gives. */
function personOf(p: any): IdentityChange {
  return {
    iid: p.iid,
    email: normalizeEmail(p.email),
    firstName: typeof p.firstName === 'string' ? p.firstName : '',
    lastName: typeof p.lastName === 'string' ? p.lastName : '',
    tv: Number.isFinite(p.tv) ? Number(p.tv) : 0,
    active: p.active === true,
  }
}

/** What this server holds of a join: the facts of its verdict, and its item and id row for the action. */
async function readJoin(j: MemberJoinItem, person: IdentityChange) {
  const home = await homeOf(j.orgId, { fresh: true })
  const here = thisNode()
  const item: any = await Outbox.findOne({ _id: j.userId, kind: 'invite', orgId: j.orgId }, { state: 1, payload: 1 }).lean().exec()
  const row: any = await User.findById(j.userId, { orgId: 1, identityId: 1, operatorCode: 1, roleId: 1 }).lean().exec()
  const other = await User.exists({ orgId: j.orgId, identityId: person.iid, _id: { $ne: j.userId } }).exec()
  const holder: any = await Identity.findOne({ email: person.email, _id: { $ne: person.iid } }, { _id: 1 }).lean().exec()
  const facts: JoinFacts = {
    linked: isLinkedMaster(),
    homeHere: !!here && home.home === here && home.state === 'active',
    item: item ? { state: String(item.state) } : null,
    memberRow: row ? { orgId: String(row.orgId), identityId: row.identityId ? String(row.identityId) : null } : null,
    otherMembership: !!other,
    // ⚠ Nothing on a server tells a person the cloud knows from one it does not: the identity feed and the move
    // recognise a person by id only, and no field of a person says where they came from. Null, so such a join
    // waits; a refusal could not be taken back.
    addressHeldBy: holder ? { iid: String(holder._id), cloudKnows: null } : null,
  }
  return { facts, item, row }
}

/** The role a join's membership starts with: this server's record when it holds the item, else the message's; a role of the org, or none. */
async function startingRole(j: MemberJoinItem, item: any): Promise<{ _id: unknown; name: string } | null> {
  const roleId = item ? item.payload?.assignRoleId : j.assignRoleId
  if (typeof roleId !== 'string' || !HEX.test(roleId)) return null
  return Role.findOne({ _id: roleId, orgId: j.orgId }, { _id: 1, name: 1 }).lean().exec() as Promise<any>
}

/** The inviter's membership, when this server holds it in that org: the actor of what the join records. */
async function inviterHere(j: MemberJoinItem): Promise<string | undefined> {
  if (typeof j.inviterUserId !== 'string' || !HEX.test(j.inviterUserId)) return undefined
  return (await User.exists({ _id: j.inviterUserId, orgId: j.orgId }).exec()) ? j.inviterUserId : undefined
}

/** The person, written as the identity feed writes one: a copy when absent, else the feed's changes. */
async function writePerson(person: IdentityChange, session: ClientSession): Promise<Record<string, unknown> | null> {
  const local: any = await Identity.findById(person.iid).select('email firstName lastName tokenVersion isActive').session(session).lean().exec()
  if (!local) {
    await Identity.create([{ _id: person.iid, email: person.email, firstName: person.firstName, lastName: person.lastName, tokenVersion: person.tv, isActive: person.active }], { session })
    return null
  }
  const set = personChanges(local, person)
  if (Object.keys(set).length) await Identity.updateOne({ _id: person.iid }, { $set: set }, { session }).exec()
  return set
}

async function take(j: MemberJoinItem, person: IdentityChange, item: any, now: Date): Promise<JoinApplied> {
  const role = await startingRole(j, item)
  const actor = await inviterHere(j)
  const operatorCode = await allocateOperatorCode(j.orgId)
  let changed: Record<string, unknown> | null = null
  await inTransaction(async session => {
    changed = await writePerson(person, session)
    const held: any = await Identity.findById(person.iid).session(session).lean().exec()
    if (!held) throw new Error('the person cannot be read back')
    await User.create([{
      _id: j.userId,
      orgId: j.orgId,
      identityId: held._id,
      email: held.email,
      username: await freeUsername(j.orgId, await preferredUsername(held)),
      firstName: held.firstName,
      lastName: held.lastName,
      operatorCode,
      isActive: true,
      ...(role ? { roleId: role._id, roleHistory: [roleHistoryEntry(role, now, actor)] } : {}),
    }], { session })
  })
  if (changed && Object.keys(changed).length) await afterPersonChange(person, changed)
  createAuditEntry({
    orgId: j.orgId, ...(actor ? { userId: actor } : { actor: systemActor('member-join') }),
    action: 'create', module: 'admin', entityType: 'user', entityId: j.userId, entityName: `${person.firstName} ${person.lastName}`.trim(),
  })
  if (!role) logger.warn({ orgId: j.orgId, userId: j.userId, joinId: j.joinId }, 'Join: the membership is made without a role, as its role is not one of the organisation; an administrator gives one on the Users page')
  return { joinId: j.joinId, verdict: 'take', operatorCode, ...(role ? {} : { withoutRole: true as const }) }
}

async function present(j: MemberJoinItem, item: any, row: any): Promise<JoinApplied> {
  let withoutRole = false
  if (!row.roleId) {
    const role = await startingRole(j, item)
    if (role) await giveStartingRole(j.orgId, j.userId, { role, chosen: true }, await inviterHere(j))
    else withoutRole = true
  }
  return { joinId: j.joinId, verdict: 'present', ...(row.operatorCode ? { operatorCode: String(row.operatorCode) } : {}), ...(withoutRole ? { withoutRole: true as const } : {}) }
}

async function applyOne(raw: { joinId?: unknown } | null | undefined, now: Date): Promise<JoinApplied> {
  const joinId = String(raw?.joinId ?? '')
  const bad = malformed(raw)
  if (bad) {
    logger.warn({ joinId }, `Join: not taken, as ${bad}`)
    return { joinId, verdict: 'wait', why: 'malformed', detail: bad }
  }
  const j = raw as MemberJoinItem
  try {
    const person = personOf(j.person)
    const { facts, item, row } = await readJoin(j, person)
    const v = joinVerdict(j, facts)
    if (v.verdict === 'wait') return { joinId, verdict: 'wait', why: v.why }
    if (v.verdict === 'refuse') return { joinId, verdict: 'refuse', reason: v.reason }
    if (v.verdict === 'present') return await present(j, item, row)
    return await take(j, person, item, now)
  } catch (e: any) {
    const detail = String(e?.message ?? e).slice(0, 300)
    logger.warn({ joinId, orgId: j.orgId, err: detail }, 'Join: not taken this round')
    return { joinId, verdict: 'wait', why: 'failed', detail }
  }
}

/**
 * The joins in the order given: each decided (`joinVerdict`) and acted on. Refuses to run on the cloud and on
 * a server that is not linked: there a join is nobody's to take.
 */
export async function applyMemberJoins(items: readonly MemberJoinItem[], now = new Date()): Promise<JoinApplied[]> {
  if (!isLinkedMaster()) throw new Error('Joins are taken on a linked server only.')
  const out: JoinApplied[] = []
  for (const j of items) out.push(await applyOne(j, now))
  return out
}
