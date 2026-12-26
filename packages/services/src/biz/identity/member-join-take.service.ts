import { config } from 'config'
import { Identity, LocalCredential, Outbox, Role, User, type OutboxJoin } from 'db/models'
import { homeOf, thisNode } from 'db/home/home'
import type { ClientSession } from 'mongoose'
import { logger } from '../../logger/logger.js'
import { callCut } from '../../scheduler/run-signal.js'
import { giveStartingRole, roleHistoryEntry } from '../access/role.service.js'
import { createAuditEntry, systemActor } from '../audit-log.service.js'
import { isLinkedMaster } from '../node/link.js'
import { fetchWithTimeout } from '../outbound-fetch.js'
import { addressOfMember } from '../relay/invite-proposal.service.js'
import { backoff, readNodeToken, type NodeToken } from '../relay/outbox-worker.js'
import { allocateOperatorCode } from '../sequence.service.js'
import { inTransaction, isDuplicateKey } from '../transaction.js'
import { freeUsername, preferredUsername } from './account.service.js'
import { normalizeEmail } from './email.js'
import { afterPersonChange, personChanges, type IdentityChange } from './identity-feed.service.js'
import { JOINS_PER_CALL, JOIN_REFUSALS, ackProblem, type JoinAck, type JoinRefusal, type MemberJoinItem } from './member-join.service.js'
import { RECORDED_WAITS, joinVerdict, type HeldMemberFacts, type JoinFacts, type JoinWait } from './member-join-verdict.js'
import { revokeRefreshTokensOf } from './refresh-token.service.js'
import { forgetIdentity } from './session.service.js'

/**
 * FR-20.42 (B29, the server's half): a linked server takes the joins the cloud lists (message 3). The
 * cloud's side is `member-join.service.ts`; the decision is `member-join-verdict.ts`.
 *
 * - **Rule 1 of the design**: a membership never reaches a server without its person. `applyMemberJoins`
 *   writes the person first and the membership second, in one transaction, and writes no membership whose
 *   person it cannot read back inside it. A membership already here is acknowledged only beside its person,
 *   written from the join's message when it is absent. The person is copied with the identity feed's fields
 *   only (who the person is, never a credential); `createIdentity` refuses on a linked server.
 * - **The membership's fields are the home's**: its id is the join's `userId` (the invitation's
 *   `proposalId`), a user name free in the org, an operator code by the atomic assignment, active, and the
 *   starting role: this server's own record of it when it holds the invite item, else the message's, given
 *   only when it is a role of the org. Otherwise the membership is made without a role; it grants nothing
 *   until an administrator gives one.
 * - A join already taken (its acknowledgement was lost) is present: it gets its starting role if it has
 *   none, by the same rule, and nothing else changes.
 * - B40: a join of an invitation that named a membership this server made before B29 adopts it (`adopt`):
 *   the membership takes the cloud's person, and no membership is made. #1412: a local person who holds memberships of
 *   several organisations here is adopted in all of them at once, or in none: only when every one of those memberships
 *   has its own invitation's join, accepted by the SAME person of lgrai.app, in the same round
 *   ({@link decideTogether}). Until then each such join waits (`member_others`), and joins of different people are
 *   refused (`member_accounts_differ`, mend 1: B40's `member_shared` keeps its own meaning and words).
 * - The invite item of the join, when this server holds it, records what became of it (`OutboxJoin`):
 *   joined (in the take's own transaction), refused, or waiting for a person to end the wait. The list
 *   of invitations shows that record (`relay/invite-items.service.ts`).
 */

const HEX = /^[0-9a-f]{24}$/

/** What became of one join: what the round acknowledges, or why it waits (never sent). */
export type JoinApplied =
  | { joinId: string; verdict: 'take' | 'present' | 'adopt'; operatorCode?: string; withoutRole?: true }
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

/** This server's invite item of a join: the one of its `proposalId`, in its org. */
function itemOf(j: MemberJoinItem) {
  return { _id: j.userId, kind: 'invite', orgId: j.orgId }
}

type JoinRecord = Omit<OutboxJoin, 'joinId' | 'iid'>

function recordOf(j: MemberJoinItem, r: JoinRecord): OutboxJoin {
  return { ...r, joinId: j.joinId, iid: j.person.iid }
}

/**
 * #1412 mend 1 (N3): the item as this round read it: its state, its proposal, when it was made, and the join it
 * recorded. An item put in its place since (a renewal, `invite-proposal.service.ts#renewSpent`, which keeps the id),
 * withdrawn or decided by another round since, matches no more.
 */
function asRead(item: any): Record<string, unknown> {
  return {
    state: item.state,
    createdAt: item.createdAt ?? { $exists: false },
    'payload.proposalId': item.payload?.proposalId ?? { $exists: false },
    ...(item.join ? { 'join.joinId': item.join.joinId, 'join.outcome': item.join.outcome } : { join: { $exists: false } }),
  }
}

/**
 * The item's record of what became of its join, written when the outcome is new or changes (a refusal's or a
 * wait's reason with it, or another join), never once more in every round. None when this server holds no item of
 * the join. #1412 mend 1 (N3): written only onto the item the join was decided by ({@link asRead}); a record for an item
 * replaced or changed meanwhile is dropped, and the next round decides the join again against what is there.
 */
async function record(j: MemberJoinItem, item: any, r: JoinRecord): Promise<void> {
  if (!item || (item.join?.outcome === r.outcome && item.join?.reason === r.reason && item.join?.joinId === j.joinId)) return
  await Outbox.updateOne({ ...itemOf(j), ...asRead(item) }, { $set: { join: recordOf(j, r) } }).exec()
}

/**
 * #1412 mend 2: how far the master's clock (an item's `createdAt`) may run ahead of the cloud's (a join's `acceptedAt`)
 * before {@link recordJoined} counts the join as older than its item: the 5 minutes B39 allows between a server's clock
 * and lgrai.app's. Without it a master a few minutes fast refuses a person who accepts at once, every round, for the
 * join's 30 days. A stale join is older than its item by far more: its acceptance came before the revoke, the round that
 * refused it, the acknowledgement and the renewal.
 */
export const JOIN_CLOCK_SKEW_MS = 5 * 60_000

/**
 * A take's or an adoption's `joined`, written on the join's item inside its transaction, or the transaction ends. An item
 * withdrawn since it was read ends it: the next round refuses the join as withdrawn. #1412 mend 2 (N2): so does an item
 * made after the join was accepted (`createdAt` past `acceptedAt` and {@link JOIN_CLOCK_SKEW_MS}): that join answered the invitation before it, as a
 * renewal keeps the membership's id (`invite-proposal.service.ts#renewSpent`), and a round that listed it before the
 * old item went (another API process, a slow one) never adopts it onto the new one. Its next listing has it no more.
 */
async function recordJoined(j: MemberJoinItem, r: JoinRecord, session: ClientSession): Promise<void> {
  const live = { ...itemOf(j), state: { $ne: 'withdrawn' } }
  const accepted = new Date(j.acceptedAt)
  if (Number.isNaN(accepted.getTime())) throw new Error('the join says no time of its acceptance')
  const answered = { $or: [{ createdAt: { $lte: new Date(accepted.getTime() + JOIN_CLOCK_SKEW_MS) } }, { createdAt: { $exists: false } }] }
  const written = await Outbox.updateOne({ ...live, ...answered }, { $set: { join: recordOf(j, r) } }, { session }).exec()
  if (written.matchedCount) return
  if (await Outbox.exists(live).session(session).exec()) throw new Error('the invitation was made after this join was accepted')
  throw new Error('the invitation was withdrawn meanwhile')
}

/**
 * B40: whether something on this server says the cloud knows this person. A person carries no mark of where they
 * came from (see `readJoin`), so only two traces tell: a credential the cloud's feed delivered for them (set on
 * lgrai.app), or a join this server took for them (they accepted an invitation there). Neither is there for a person
 * this server made itself; a person a move brought may have neither, which the cloud's own check of the proposal
 * covers (`invite-relay.service.ts#memberIdRefusal`, `member_person_known`).
 */
export async function cloudKnowsPerson(iid: unknown): Promise<boolean> {
  if (await LocalCredential.exists({ identityId: iid, source: 'lgrai' }).exec()) return true
  return !!(await Outbox.exists({ kind: 'invite', 'join.iid': String(iid), 'join.outcome': 'joined' }).exec())
}

/** B40: the membership the item named, and its person, as they are now: what the adoption is checked against. */
async function heldMemberFacts(row: any, item: any): Promise<HeldMemberFacts> {
  const { address, iid } = await addressOfMember(row)
  return {
    personKnown: iid ? await cloudKnowsPerson(iid) : false,
    address,
    invited: normalizeEmail(typeof item?.payload?.targetEmail === 'string' ? item.payload.targetEmail : ''),
    shared: iid ? !!(await User.exists({ identityId: iid, _id: { $ne: row._id } }).exec()) : false,
  }
}

/** What this server holds of a join: the facts of its verdict, and its item and id row for the action. */
async function readJoin(j: MemberJoinItem, person: IdentityChange) {
  const home = await homeOf(j.orgId, { fresh: true })
  const here = thisNode()
  const item: any = await Outbox.findOne(itemOf(j), { state: 1, payload: 1, join: 1, createdAt: 1 }).lean().exec()
  const row: any = await User.findById(j.userId, { orgId: 1, identityId: 1, email: 1, operatorCode: 1, roleId: 1, createdAt: 1 }).lean().exec()
  const held = item?.payload?.existingMember === true
  const other = await User.exists({ orgId: j.orgId, identityId: person.iid, _id: { $ne: j.userId } }).exec()
  const holder: any = await Identity.findOne({ email: person.email, _id: { $ne: person.iid } }, { _id: 1 }).lean().exec()
  // A membership of the org with the address, not this person's: the membership could not be written beside it.
  const sameAddress = await User.exists({ orgId: j.orgId, email: person.email, _id: { $ne: j.userId }, identityId: { $ne: person.iid } }).exec()
  const facts: JoinFacts = {
    linked: isLinkedMaster(),
    homeHere: !!here && home.home === here && home.state === 'active',
    item: item ? { state: String(item.state) } : null,
    memberRow: row ? { orgId: String(row.orgId), identityId: row.identityId ? String(row.identityId) : null } : null,
    held,
    ...(held && row ? { heldMember: await heldMemberFacts(row, item) } : {}),
    // B40: the cloud's word, read when it listed the join; an older cloud says nothing, which adopts nothing.
    addressProven: j.addressProven === true,
    otherMembership: !!other,
    // ⚠ Nothing on a server tells a person the cloud knows from one it does not: the identity feed and the move
    // recognise a person by id only, and no field of a person says where they came from. Null, so such a join
    // waits; a refusal could not be taken back.
    addressHeldBy: holder ? { iid: String(holder._id), cloudKnows: null } : null,
    addressInOrg: !!sameAddress,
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
  let operatorCode = ''
  let changed: Record<string, unknown> | null = null
  await inTransaction(async session => {
    changed = await writePerson(person, session)
    const held: any = await Identity.findById(person.iid).session(session).lean().exec()
    if (!held) throw new Error('the person cannot be read back')
    // Drawn in the take's own transaction: a take that fails, whatever fails it, uses up no code.
    operatorCode = await allocateOperatorCode(j.orgId, { session })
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
    // The item's record is written with the membership, or neither is ({@link recordJoined}).
    if (item) await recordJoined(j, { outcome: 'joined', at: now, ...(role ? {} : { withoutRole: true as const }) }, session)
  })
  if (changed && Object.keys(changed).length) await afterPersonChange(person, changed)
  createAuditEntry({
    orgId: j.orgId, ...(actor ? { userId: actor } : { actor: systemActor('member-join') }),
    action: 'create', module: 'admin', entityType: 'user', entityId: j.userId, entityName: `${person.firstName} ${person.lastName}`.trim(),
  })
  if (!role) logger.warn({ orgId: j.orgId, userId: j.userId, joinId: j.joinId }, 'Join: the membership is made without a role, as its role is not one of the organisation; an administrator gives one on the Users page')
  return { joinId: j.joinId, verdict: 'take', operatorCode, ...(role ? {} : { withoutRole: true as const }) }
}

/**
 * The item says this join left the membership with a role: an adoption (B40, `existingMember`), which keeps the role the
 * member held, or a take recorded `joined` with its starting role.
 */
function givenByJoin(item: any): boolean {
  if (item?.payload?.existingMember === true) return true
  return item?.join?.outcome === 'joined' && item.join.withoutRole !== true
}

async function present(j: MemberJoinItem, person: IdentityChange, item: any, row: any, now: Date): Promise<JoinApplied> {
  // Rule 1 holds for a membership already here: it is acknowledged only beside its person. One here without its
  // person gets the person from the join's message first, as a take writes one; a person that cannot be written
  // or read back fails the join as a take does, with nothing recorded, and the next round decides it afresh.
  if (!(await Identity.exists({ _id: person.iid }).exec())) {
    let changed: Record<string, unknown> | null = null
    await inTransaction(async session => {
      changed = await writePerson(person, session)
      if (!(await Identity.exists({ _id: person.iid }).session(session).exec())) throw new Error('the person cannot be read back')
    })
    if (changed && Object.keys(changed).length) await afterPersonChange(person, changed)
    logger.warn({ orgId: j.orgId, userId: j.userId, joinId: j.joinId }, 'Join: the membership was here without its person; the person is written from the join\'s message')
  }
  let withoutRole = false
  if (!row.roleId) {
    // A role this join gave, or a membership it adopted with the role it held, is never given back here: without one
    // now, an administrator took it away, and a replayed join must not undo that. Only a membership this join made
    // without a role (or one taken before the item's record) gets its starting role.
    const role = givenByJoin(item) ? null : await startingRole(j, item)
    if (role) await giveStartingRole(j.orgId, j.userId, { role, chosen: true }, await inviterHere(j))
    else withoutRole = true
  }
  // A record the take did not write (the item arrived later, or an older version took the join): written once.
  await record(j, item, { outcome: 'joined', at: row.createdAt ?? now, ...(withoutRole ? { withoutRole: true as const } : {}) })
  return { joinId: j.joinId, verdict: 'present', ...(row.operatorCode ? { operatorCode: String(row.operatorCode) } : {}), ...(withoutRole ? { withoutRole: true as const } : {}) }
}

/** A member's join that adopts its membership, with what was read for it. */
interface Adoption {
  j: MemberJoinItem
  person: IdentityChange
  item: any
  row: any
}

/**
 * B40: the joins of invitations that named memberships this server made before B29, all of one local person (or one
 * membership that names no person). In one transaction: the cloud's person is written as a take writes one, and these
 * memberships, and no other, take it while each still names the local person the verdict read. Their ids, roles,
 * operator codes and user names stay: the person takes the memberships they hold, and none is made. The local person
 * goes, with the credentials set here (they are set again on the cloud), as these were all their memberships here: one
 * made meanwhile ends the transaction, and the next round decides again (#1412; a single join's verdict refused a person
 * who holds another, `member_shared`, and the round adopts such a person only with all of them, {@link decideTogether}).
 *
 * A duplicate key inside it (a person or a membership another writer gave the address, or the person a membership of
 * the organisation, after the verdict read) is said as a refusal of every join, never a failure the next 30 days of
 * rounds repeat.
 */
async function adopt(group: readonly Adoption[], now: Date): Promise<JoinApplied[]> {
  const [{ person, row: first }] = group
  const local = first.identityId ? String(first.identityId) : null
  const ids = group.map(a => a.j.userId)
  let changed: Record<string, unknown> | null = null
  let gone = false
  try {
    await inTransaction(async session => {
      gone = false
      // The address the verdict checked, read again inside: one changed since is decided afresh by the next round.
      const holds: any = local
        ? await Identity.findById(local, { email: 1 }).session(session).lean().exec()
        : await User.findById(first._id, { email: 1 }).session(session).lean().exec()
      if (holds && normalizeEmail(holds.email ?? '') !== person.email) throw new Error('the member\'s address changed meanwhile')
      if (local) {
        // #1412: these are every membership the local person holds here, or nothing moves: their person goes with them.
        if (await User.exists({ identityId: local, _id: { $nin: ids } }).session(session).exec()) throw new Error('the member\'s memberships changed meanwhile')
        // The person and their local credentials go first, so that the address is free.
        await LocalCredential.deleteMany({ identityId: local }, { session }).exec()
        await Identity.deleteOne({ _id: local }, { session }).exec()
        gone = true
      }
      changed = await writePerson(person, session)
      const held: any = await Identity.findById(person.iid).session(session).lean().exec()
      if (!held) throw new Error('the person cannot be read back')
      const fields = { identityId: held._id, email: held.email, firstName: held.firstName, lastName: held.lastName }
      for (const { j, item } of group) {
        const moved = await User.updateOne({ _id: j.userId, orgId: j.orgId, identityId: local ?? null }, { $set: fields }, { session }).exec()
        if (!moved.matchedCount) throw new Error('the membership changed meanwhile')
        if (item) await recordJoined(j, { outcome: 'joined', at: now }, session)
      }
    })
  } catch (e: any) {
    if (!isDuplicateKey(e)) throw e
    // The person holds a membership of an organisation already, or the address is another's here.
    const reason: JoinRefusal = e?.keyPattern?.identityId ? 'already_member' : 'address_held'
    const out: JoinApplied[] = []
    for (const { j, item } of group) {
      logger.warn({ orgId: j.orgId, userId: j.userId, joinId: j.joinId, keyPattern: e?.keyPattern }, `Join: the adoption met a duplicate key, refused as ${reason}`)
      await record(j, item, { outcome: 'refused', at: now, reason })
      out.push({ joinId: j.joinId, verdict: 'refuse', reason })
    }
    return out
  }
  if (local && gone) {
    forgetIdentity(local)
    await revokeRefreshTokensOf(local)
  }
  if (changed && Object.keys(changed).length) await afterPersonChange(person, changed)
  const out: JoinApplied[] = []
  for (const { j, row } of group) {
    // FR-20 B40: who was replaced and who took over, by id (never a credential).
    createAuditEntry({
      orgId: j.orgId, ...(await inviterHere(j).then(actor => (actor ? { userId: actor } : { actor: systemActor('member-join') }))),
      action: 'update', module: 'admin', entityType: 'user', entityId: j.userId, entityName: `${person.firstName} ${person.lastName}`.trim(),
      changes: { identityId: { from: local, to: person.iid } },
    })
    logger.info({ orgId: j.orgId, userId: j.userId, joinId: j.joinId, replaced: local, person: person.iid, removed: gone, together: group.length }, 'Join: a membership made here before invitations took its person from lgrai.app')
    out.push({ joinId: j.joinId, verdict: 'adopt', ...(row.operatorCode ? { operatorCode: String(row.operatorCode) } : {}) })
  }
  return out
}

/**
 * #1412: the joins of one local person who holds memberships of several organisations here (each join's verdict was an
 * adoption but for that, `member_shared`), as this round lists them. The person is adopted only when EVERY membership
 * they hold here, in any organisation, has its own join in the round, each from its own organisation's invitation, and
 * all of the same person of lgrai.app: then all at once ({@link adopt}, one transaction). The organisations agree that
 * way, each by its own invitation, its own administrator and the person's own proof of the mailbox, and none is adopted
 * alone (the address stays the local person's while any membership keeps them). Otherwise:
 * - joins of different people (or two of one membership) are all refused `member_accounts_differ` (mend 1, N5: a code
 *   of its own): the memberships of one person here cannot go to two;
 * - else each waits (`member_others`, recorded on its item, which the invitation list shows with the organisations
 *   still to accept). The cloud lists an accepted join in every round until it is taken or ends, so the wait is decided
 *   again in each; an invitation withdrawn meanwhile refuses its own join (`withdrawn`), and the others wait on until
 *   that organisation invites the member again and the invitation is accepted.
 */
async function decideTogether(local: string, group: readonly Adoption[], now: Date): Promise<JoinApplied[]> {
  const people = new Set(group.map(a => a.person.iid))
  const ids = group.map(a => a.j.userId)
  if (people.size > 1 || new Set(ids).size !== ids.length) {
    const out: JoinApplied[] = []
    for (const { j, item } of group) {
      await record(j, item, { outcome: 'refused', at: now, reason: 'member_accounts_differ' })
      out.push({ joinId: j.joinId, verdict: 'refuse', reason: 'member_accounts_differ' })
    }
    return out
  }
  const memberships: any[] = await User.find({ identityId: local }, { _id: 1, orgId: 1 }).lean().exec()
  const covered = memberships.length > 0 && memberships.every(m => group.some(a => a.j.userId === String(m._id) && a.j.orgId === String(m.orgId)))
  if (!covered || memberships.length !== group.length) {
    const out: JoinApplied[] = []
    for (const { j, item } of group) {
      once(`wait:${j.joinId}:member_others`, () => logger.info({ joinId: j.joinId, orgId: j.orgId, why: 'member_others' }, 'Join: waits, as member_others; every round decides it again'))
      await record(j, item, { outcome: 'waiting', at: now, reason: 'member_others' })
      out.push({ joinId: j.joinId, verdict: 'wait', why: 'member_others' })
    }
    return out
  }
  return adopt(group, now)
}

/**
 * One join, decided and acted on. A join that waits, or whose take failed, is said in the log the first time
 * this process sees it with that reason (`once`), never again in every round: each round decides it afresh.
 */
/** Mend 4 (F3): the reason this server refused this very join of a member's item for, when it did. */
function memberRefusalOf(j: MemberJoinItem, item: any): JoinRefusal | null {
  if (item?.payload?.existingMember !== true || item.join?.outcome !== 'refused' || item.join.joinId !== j.joinId) return null
  return (JOIN_REFUSALS as readonly string[]).includes(item.join.reason) ? (item.join.reason as JoinRefusal) : null
}

async function applyOne(raw: { joinId?: unknown } | null | undefined, now: Date, together: Adoption[]): Promise<JoinApplied> {
  const joinId = String(raw?.joinId ?? '')
  const bad = malformed(raw)
  if (bad) {
    once(`wait:${joinId}:malformed`, () => logger.warn({ joinId }, `Join: not taken, as ${bad}; every round reads it again`))
    return { joinId, verdict: 'wait', why: 'malformed', detail: bad }
  }
  const j = raw as MemberJoinItem
  try {
    const person = personOf(j.person)
    const { facts, item, row } = await readJoin(j, person)
    // Mend 4 (F3): a member's join refused here stays refused, for the same reason, until the cloud takes that refusal:
    // nothing that changed here since (an address put back, another membership ended) turns that join into an adoption.
    const refusedBefore = memberRefusalOf(j, item)
    if (refusedBefore) return { joinId, verdict: 'refuse', reason: refusedBefore }
    // The person as read (`personOf`): their address normalised, as the facts' addresses are.
    let v = joinVerdict({ orgId: j.orgId, person }, facts)
    // #1412: a local person who holds memberships of other organisations here is adopted with all of them or with none.
    // A join that would adopt but for that is decided with the round's others (`decideTogether`); one that would not
    // even alone keeps its own verdict.
    if (v.verdict === 'refuse' && v.reason === 'member_shared' && facts.heldMember && row?.identityId) {
      const alone = joinVerdict({ orgId: j.orgId, person }, { ...facts, heldMember: { ...facts.heldMember, shared: false } })
      if (alone.verdict === 'adopt') {
        together.push({ j, person, item, row })
        return { joinId, verdict: 'wait', why: 'member_others' }
      }
      v = alone
    }
    if (v.verdict === 'wait') {
      once(`wait:${joinId}:${v.why}`, () => logger.info({ joinId, orgId: j.orgId, why: v.why }, `Join: waits, as ${v.why}; every round decides it again`))
      // Only a wait a person can end is recorded; the record of an earlier outcome stays as it is otherwise.
      if (RECORDED_WAITS.includes(v.why)) await record(j, item, { outcome: 'waiting', at: now, reason: v.why })
      return { joinId, verdict: 'wait', why: v.why }
    }
    if (v.verdict === 'refuse') {
      await record(j, item, { outcome: 'refused', at: now, reason: v.reason })
      return { joinId, verdict: 'refuse', reason: v.reason }
    }
    if (v.verdict === 'present') return await present(j, person, item, row, now)
    if (v.verdict === 'adopt') return (await adopt([{ j, person, item, row }], now))[0]
    return await take(j, person, item, now)
  } catch (e: any) {
    const detail = String(e?.message ?? e).slice(0, 300)
    once(`wait:${joinId}:failed`, () => logger.warn({ joinId, orgId: j.orgId, err: detail }, 'Join: not taken, as its take failed; every round tries it again'))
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
  const together: Adoption[] = []
  for (const j of items) out.push(await applyOne(j, now, together))
  // #1412: the joins of a person who holds memberships of several organisations here, decided together, by person.
  const byPerson = new Map<string, Adoption[]>()
  for (const a of together) byPerson.set(String(a.row.identityId), [...(byPerson.get(String(a.row.identityId)) ?? []), a])
  for (const [local, group] of byPerson) {
    let decided: JoinApplied[]
    try {
      decided = await decideTogether(local, group, now)
    } catch (e: any) {
      const detail = String(e?.message ?? e).slice(0, 300)
      decided = group.map(({ j }) => {
        once(`wait:${j.joinId}:failed`, () => logger.warn({ joinId: j.joinId, orgId: j.orgId, err: detail }, 'Join: not taken, as its take failed; every round tries it again'))
        return { joinId: j.joinId, verdict: 'wait', why: 'failed', detail } as JoinApplied
      })
    }
    for (const d of decided) {
      const at = out.findIndex(o => o.joinId === d.joinId && o.verdict === 'wait' && o.why === 'member_others')
      if (at >= 0) out[at] = d
    }
  }
  return out
}

// ── The round ───────────────────────────────────────────────────────────────────────────────

/**
 * The round's memory, in this process only: a restart asks at once. `failures` counts the rounds in a row
 * that the cloud did not answer, and the next asks no sooner than the outbox's backoff for that many.
 */
const round = { running: false, failures: 0, nextAt: 0 }
/** What was said once in this process: the 404, the clone alarm, the cloud's results per join, and each join's wait per reason. */
const said = new Set<string>()

/** Forget the round's memory, as a restart does (tests). */
export function forgetJoinRound(): void {
  Object.assign(round, { running: false, failures: 0, nextAt: 0 })
  said.clear()
}

function once(key: string, say: () => void): void {
  if (said.has(key)) return
  said.add(key)
  say()
}

/** What one round did: for the log and the tests. */
export type JoinRound = 'idle' | 'not_due' | 'unreachable' | 'cloud_too_old' | 'clone_alarm' | 'nothing' | 'acknowledged' | 'unacknowledged'

/**
 * The acknowledgement of what was decided: `joined` for a take and for a present one (with the member's
 * operator code when it has four digits), `refused` with its reason; a wait is in no call. Each item is
 * checked against the cloud's own rule first (`ackProblem`): one it would refuse is left out and logged,
 * so that it can never refuse the others.
 */
export function acknowledgementOf(applied: readonly JoinApplied[]): JoinAck[] {
  const acks: JoinAck[] = []
  const seen = new Set<string>()
  for (const a of applied) {
    if (a.verdict === 'wait' || seen.has(a.joinId)) continue
    const ack: JoinAck = a.verdict === 'refuse'
      ? { joinId: a.joinId, outcome: 'refused', reason: a.reason }
      : { joinId: a.joinId, outcome: 'joined', ...(a.operatorCode && /^[0-9]{4}$/.test(a.operatorCode) ? { operatorCode: a.operatorCode } : {}) }
    const problem = HEX.test(ack.joinId) ? ackProblem(ack) : 'a join id is an id'
    if (problem) {
      logger.warn({ joinId: a.joinId }, `Joins: left out of the acknowledgement, as ${problem}`)
      continue
    }
    seen.add(a.joinId)
    acks.push(ack)
  }
  return acks
}

/** A call to the cloud with the node token: its status and body, or null when it could not be reached in time. */
async function callCloud(token: NodeToken, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<{ status: number; body: any } | null> {
  try {
    const res = await fetchWithTimeout(new URL(path, token.server), { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token.token}` } }, { timeoutMs: 20_000, fetchImpl })
    const body = await res.json().catch(() => {
      // Not JSON (a router's 404, a proxy's 5xx): the status decides.
      return null
    })
    // #1283: cut in the body, for a handover: no answer, whatever its status (`stopped`).
    if (callCut()) return null
    return { status: res.status, body }
  } catch (e: any) {
    logger.warn({ err: String(e?.message ?? e) }, 'Joins: lgrai.app could not be reached this round')
    return null
  }
}

/** A call that was not answered 200: the round backs off, and says why. */
function stopped(r: { status: number; body: any } | null, now: number): JoinRound | null {
  if (r && r.status === 200) return null
  // #1283: cut for a handover, not refused: no backoff, the round comes again after it.
  if (!r && callCut()) return 'unreachable'
  round.failures++
  round.nextAt = now + backoff(round.failures)
  if (!r) return 'unreachable'
  if (r.status === 404) {
    once('cloud_too_old', () => logger.info('Joins: lgrai.app does not hand joins to servers yet; this server asks again later'))
    return 'cloud_too_old'
  }
  if (r.status === 409 && r.body?.code === 'clone_alarm') {
    once('clone_alarm', () => logger.warn('Joins: lgrai.app holds a clone alarm for this server and gives no join until an administrator registers the real one again'))
    return 'clone_alarm'
  }
  logger.warn({ status: r.status, code: typeof r.body?.code === 'string' ? r.body.code : undefined }, 'Joins: lgrai.app did not answer this round')
  return 'unreachable'
}

/** What a newer cloud says of each acknowledged join. The membership stands whatever it says: this server is its home. */
function readResults(body: any): void {
  if (!Array.isArray(body?.results)) return
  for (const r of body.results) {
    const joinId = typeof r?.joinId === 'string' ? r.joinId : ''
    if (r?.result === 'collision' || r?.result === 'unknown') {
      once(`${r.result}:${joinId}`, () => logger.warn({ joinId, result: r.result }, `Joins: lgrai.app answered ${r.result} for a join this server took; the membership stands here`))
    } else if (r?.result === 'kept' && typeof r.state === 'string') {
      once(`kept:${joinId}`, () => logger.info({ joinId, state: r.state }, `Joins: lgrai.app kept the join as ${r.state}`))
    }
  }
}

/**
 * Mend 4 (F3): the cloud answered the acknowledgement, so each refusal in it is taken: the cloud lists that join no
 * more (it is `refused`, kept in another final state, or unknown there). Only then is a refused member's item spent and
 * freed for a new invitation (`invite-proposal.service.ts#spentItem`). A refusal the answer does not name, or names
 * `collision`, stays untaken. Before this, a lost acknowledgement, a new invitation and the next round could adopt the old join.
 */
async function refusalsTaken(acks: readonly JoinAck[], body: any, now: Date): Promise<void> {
  const results = Array.isArray(body?.results) ? new Map<string, unknown>(body.results.map((r: any) => [String(r?.joinId), r?.result])) : null
  for (const a of acks) {
    if (a.outcome !== 'refused') continue
    if (results && (!results.has(a.joinId) || results.get(a.joinId) === 'collision')) continue
    await Outbox.updateOne({ kind: 'invite', 'join.joinId': a.joinId, 'join.outcome': 'refused', 'join.ackedAt': { $exists: false } }, { $set: { 'join.ackedAt': now } }).exec()
  }
}

/**
 * The linked server's round (every 30 seconds): ask for the joins (message 3), decide and apply each in the
 * order given, then acknowledge in one call (message 4). A server without a current node token calls
 * nothing. Unreachable, a timeout, a 5xx, 401 and 404 leave everything as it is and back off as the outbox
 * does; a 404 means the cloud does not hand joins out yet. A lost acknowledgement is found on the next
 * round: the membership is present, and acknowledged again.
 */
export async function memberJoinsTick(now = new Date(), fetchImpl: typeof fetch = fetch): Promise<JoinRound> {
  if (round.running || !isLinkedMaster()) return 'idle'
  const token = readNodeToken(config.outbox.tokenFile, now.getTime())
  if (!token) return 'idle'
  if (now.getTime() < round.nextAt) return 'not_due'
  round.running = true
  try {
    const listed = await callCloud(token, '/api/node/v1/member-joins', { method: 'GET' }, fetchImpl)
    const notListed = stopped(listed, now.getTime())
    if (notListed) return notListed
    const items: MemberJoinItem[] = Array.isArray(listed!.body?.items) ? listed!.body.items.slice(0, JOINS_PER_CALL) : []
    round.failures = 0
    round.nextAt = 0
    if (!items.length) return 'nothing'
    const acks = acknowledgementOf(await applyMemberJoins(items, now))
    if (!acks.length) return 'nothing'
    const answer = await callCloud(token, '/api/node/v1/member-joins/ack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: acks }) }, fetchImpl)
    if (stopped(answer, now.getTime())) return 'unacknowledged'
    readResults(answer!.body)
    await refusalsTaken(acks, answer!.body, now)
    logger.info({ acknowledged: acks.length, acked: answer!.body?.acked }, 'Joins: acknowledged to lgrai.app')
    return 'acknowledged'
  } catch (e: any) {
    logger.warn({ err: String(e?.message ?? e) }, 'Joins: the round failed')
    return 'unreachable'
  } finally {
    round.running = false
  }
}
