import { AuthToken, Identity, Invite, MirrorState, ServerNode, User, type IIdentity, type IInvite, type IOrg } from 'db/models'
import { mongoose } from 'db/connection'
import type { ClientSession } from 'mongoose'
import { homeOf } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { bornMembership } from '../replication/apply.js'
import { IdentityError, JOIN_WAIT_MS, addressTurns } from './identity.service.js'
import { forgetIdentity } from './session.service.js'
import { inTransaction } from '../transaction.js'
import { PERSON_FIELDS, identityChangeOf, type IdentityChange } from './identity-feed.service.js'

/**
 * FR-20.42 (B29): a person joins an organisation that lives on its own server, by an invitation that
 * server proposed (`relay/invite-relay.service.ts`). Global records the JOIN on the invitation and
 * makes no membership: the org's server makes the person and then the membership when it takes the
 * join. The membership's fields (role, operator code, user name) are the home's.
 */

/** What an acceptance answers when the org's server makes the membership: the join waits for it. */
export interface NodeJoinAnswer {
  joined: 'pending'
  org: IOrg
}

/**
 * Today's answer to a member who accepts an invitation: an active membership is `already_member`, an ended
 * one `membership_deactivated`. Global's copy of the org's people is what it reads.
 */
export async function assertNotMember(identity: Pick<IIdentity, '_id' | 'email'>, orgId: unknown): Promise<void> {
  const existing = await User.findOne({ identityId: identity._id, orgId }).exec()
  if (existing) throw new IdentityError(existing.isActive ? 'already_member' : 'membership_deactivated')
  // Before the migration, the person may still be an unlinked user of that org.
  if (await User.exists({ orgId, email: identity.email }).collation({ locale: 'en', strength: 2 }).exec()) {
    throw new IdentityError('already_member')
  }
}

/**
 * A person's name for the invitation's landing page: a server's invitation names its inviter's person
 * (`inviterIdentityId`), whose membership row global may not hold. Null when there is none to give.
 */
export async function personNameOf(identityId: unknown): Promise<string | null> {
  if (!identityId) return null
  const person: any = await Identity.findById(identityId, { firstName: 1, lastName: 1 }).lean().exec()
  return person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() || null : null
}

/** The person's own join of a server's invitation, waiting for the server: asked again, it is answered the same. */
export function isOwnWaitingJoin(invite: Pick<IInvite, 'origin' | 'join'>, identityId: unknown): boolean {
  return invite.origin === 'node' && invite.join?.state === 'accepted' && String(invite.join.identityId) === String(identityId)
}

/**
 * The org's server can take a join now, all read fresh: the org lives on a server in the active state,
 * that server is registered, serves the org, and has no clone alarm.
 */
export async function homeServerTakesJoins(orgId: unknown): Promise<boolean> {
  const home = await homeOf(orgId, { fresh: true })
  if (home.home === 'global' || home.state !== 'active') return false
  const node: any = await ServerNode.findOne({ _id: home.home, orgIds: orgId, status: 'active' }, { cloneAlarm: 1 }).lean().exec()
  return !!node && !node.cloneAlarm?.at
}

/**
 * B40 (mend 4): the proof that the person read the invited mailbox at the acceptance of a member's invitation
 * (`member-confirmation.service.ts#redeemMemberConfirmation`): the membership the invitation named and the address the
 * code went to, as they were, and when it came back.
 */
export interface MemberProof {
  proposalId: unknown
  targetEmail: string
  at: Date
  /**
   * #1412: the code's token, checked and still open. It is marked used only in the transaction that records what the code
   * proves (`acceptNodeInvite`, or the address's proof), never before it: a record that gives way (a credential changed at
   * that moment) leaves the code open, so the person tries it again.
   */
  tokenId: unknown
}

/**
 * #1412: the code of a proof is used, inside the transaction that records what it proves; false when it was used or
 * ended meanwhile (another confirmation recorded it, or a turn of the address ended it), and then nothing is recorded.
 */
export async function spendProof(proof: MemberProof, session: ClientSession, now: Date): Promise<boolean> {
  if (!proof.tokenId) return false
  const r = await AuthToken.updateOne({ _id: proof.tokenId, purpose: 'member_confirmation', usedAt: null }, { $set: { usedAt: now } }, { session }).exec()
  return r.matchedCount === 1
}

/** B40 (mend 6): what the confirmation of a member's invitation sets on the person: the new password they chose (a hash). */
export interface MemberReset {
  passwordHash: string
}

/**
 * Accept an invitation that the org's server proposed, as the signed-in person. `joinOrgByInvite` has
 * checked the invitation, its address and the person's own credential. Then, in order: the org's server
 * can take a join (`home_unavailable`), and the person is not a member already. Then ONE conditional
 * update that only an unused, active, unexpired invitation without a join passes: it claims the use, so
 * the server's revoke answers `already_accepted` from then on, and writes the join. No membership is
 * written and no session enters the org. A request that loses that update to the same person's answers
 * the same.
 *
 * B40 (mend 4): a member's invitation (`existingMember`) gives whoever accepts it the membership the server holds,
 * so it is recorded only with `proof`, the one-time code mailed to the invited address at this acceptance and given
 * back (`account.service.ts#confirmJoinByInvite`). The claim then also asks that the invitation still names that
 * membership and that address, and the join records when the mailbox was proven (`addressProvenAt`): the server
 * adopts only such a join (route 3's `addressProven`). Without proof nothing is written.
 *
 * B40 (mend 5): from the moment it is recorded the join counts as a membership elsewhere
 * (`identity.service.ts#JOIN_STATES_HELD`), so no organisation's admin may set the person's password or address from
 * then on. The claim and a write of the person are one transaction, which goes through only while the person still
 * holds the credential and the address the acceptance read (`identity`: `tokenVersion`, which an admin's new password
 * moves, and `email`). An admin's edit asks again in its own transaction, which writes the person too: of the two,
 * one gives way. A credential that changed meanwhile records nothing (`own_password_required`, or
 * `invite_for_other_email` for a changed address).
 *
 * B40 (mend 6): for a member's invitation the confirmation TAKES THE ACCOUNT OVER, in the same transaction (`reset`):
 * the person's password becomes the new one they chose at the confirmation (`passwordSetBy: self`), their address is
 * proven (`emailVerified`), every provider link goes, `tokenVersion` moves, and `endCredentialsOf` revokes every
 * refresh family, removes every on-prem credential and ends every open reset, activation and confirmation token. So
 * whoever set a credential on the account before (an administrator's "Add user", someone who changed its password, a
 * session) holds nothing once the join is recorded, whatever the order in which those credentials were set. The join is
 * recorded under the new `tokenVersion`: route 3 gives the server the person as the reset left them.
 */
export async function acceptNodeInvite(
  identity: Pick<IIdentity, '_id' | 'email' | 'tokenVersion'>,
  invite: Pick<IInvite, '_id' | 'existingMember'>,
  org: IOrg,
  now = new Date(),
  proof?: MemberProof,
  reset?: MemberReset,
): Promise<NodeJoinAnswer> {
  if (invite.existingMember === true && (!proof?.tokenId || !reset?.passwordHash)) throw new IdentityError('confirmation_spent')
  if (!(await homeServerTakesJoins(org._id))) throw new IdentityError('home_unavailable')
  await assertNotMember(identity, org._id)
  const changed = new Error('the person changed')
  const spent = new Error('the code was used')
  let claimed: unknown
  try {
    claimed = await inTransaction(async session => {
      const row = await Invite.findOneAndUpdate(
        {
          _id: invite._id, origin: 'node', status: 'active', useCount: 0, join: { $exists: false }, expiresAt: { $gt: now },
          ...(proof ? { existingMember: true, proposalId: proof.proposalId, targetEmail: proof.targetEmail } : {}),
        },
        { $inc: { useCount: 1 }, $set: { status: 'exhausted', join: { identityId: identity._id, acceptedAt: now, state: 'accepted', ...(proof ? { addressProvenAt: proof.at } : {}) } } },
        { session },
      ).lean().exec()
      if (!row) return null
      // #1412: the code is used here, with the record, and before the reset ends every open code of the person: a record
      // that gives way below leaves it open (this transaction writes nothing), so a credential changed at this moment
      // never burns it.
      if (proof && !(await spendProof(proof, session, now))) throw spent
      // The person as the acceptance read them. The write always changes the row (one millisecond past its
      // `updatedAt` at the least, or the reset of a member's confirmation), so that it meets an admin's edit of the same
      // person.
      const asRead = { _id: identity._id, tokenVersion: identity.tokenVersion ? identity.tokenVersion : { $in: [0, null] }, email: identity.email }
      // #1411 (mend 4): the reset is a proof by mail, through the one function every proof goes through
      // (`identity.service.ts#addressTurns`), on the person as the acceptance read them.
      const held = reset
        ? await addressTurns(identity._id, { kind: 'mail', mailedTo: identity.email, passwordHash: reset.passwordHash, asRead: { tokenVersion: asRead.tokenVersion } }, session, now)
        : (await Identity.updateOne(
          asRead,
          [{ $set: { updatedAt: { $add: [{ $max: ['$updatedAt', '$$NOW'] }, 1] } } }],
          { session, timestamps: false },
        ).exec()).matchedCount > 0
      if (!held) throw changed
      return row
    }, { attempts: 1 })
  } catch (err) {
    if (err !== changed && err !== spent) throw err
    // A turn of the address ends the code too: that is said first.
    const person: any = await Identity.findById(identity._id, { email: 1 }).lean().exec()
    if (person?.email !== identity.email) throw new IdentityError('invite_for_other_email')
    throw new IdentityError(err === spent ? 'confirmation_spent' : 'own_password_required')
  }
  if (!claimed) {
    // #1412: a code is used only by the record that won; the other confirmation is refused as its code was, never handed
    // a session for a record it did not make.
    if (proof) throw new IdentityError('confirmation_spent')
    // Two at once: the other request's update won. When that was this person's, the answer is the same.
    const row = await Invite.findById(invite._id, { origin: 1, join: 1 }).lean().exec()
    if (row && isOwnWaitingJoin(row, identity._id)) return { joined: 'pending', org }
    throw new IdentityError('invite_invalid')
  }
  // Mend 6: this process stops honouring the person's sessions at once (the new `tokenVersion` ends them everywhere).
  if (reset) forgetIdentity(identity._id)
  return { joined: 'pending', org }
}

/**
 * B40 (mend 5): the org's home changed (a move to a server, a move back to lgrai.app: `move.service.ts#flip`,
 * `move-back.service.ts#flipBack`, in their transaction). A member's invitation that waits to be accepted names a
 * membership of the server that held the org, which no longer takes its join, so it ends (`revoked`), and with it every
 * code mailed for it (the redemption reads the invitation). A join recorded already is settled like every other
 * (`settleJoin`: `home_changed`). Answers how many ended.
 */
export async function endMemberInvitations(orgId: unknown, session: ClientSession): Promise<number> {
  const r = await Invite.updateMany(
    { orgId, origin: 'node', existingMember: true, status: 'active', join: { $exists: false } },
    { $set: { status: 'revoked' } },
    { session },
  ).exec()
  return r.modifiedCount
}

// ── A join that no server takes ─────────────────────────────────────────────────────────────────

/** How long a join waits for its org's server after the acceptance, before it ends `not_taken` (`identity.service.ts`). */
export { JOIN_WAIT_MS }

/** Why global ended a join that no server took: a fixed list, because the newcomer is shown it. */
export const JOIN_ENDINGS = ['home_changed', 'not_taken'] as const
export type JoinEnding = (typeof JOIN_ENDINGS)[number]

type Join = NonNullable<IInvite['join']>

/** The org lives on a server registered for it, in whatever state of a move: its joins can still be taken. */
async function livesOnRegisteredServer(orgId: unknown): Promise<boolean> {
  const home = await homeOf(orgId, { fresh: true })
  return home.home !== 'global' && !!(await ServerNode.exists({ _id: home.home, orgIds: orgId, status: 'active' }).exec())
}

/**
 * The ONE place a join that no server takes is settled. There is no scheduler: the readers that show a
 * join or decide by it call this first: route 3, the invitation's page, a repeated acceptance, and the
 * check for a live invitation of an address. Route 4 and the mirror need not, because they act on the
 * server's own word: an acknowledgement moves an `accepted` join whatever its age, and its `joined`
 * takes back a join that ended here; a page sanctions a link by the join's person, id and org in any
 * state but `refused`. A join in `accepted` ends `home_changed` when its org no longer lives on a
 * registered server, and otherwise `not_taken` once it has waited {@link JOIN_WAIT_MS}. Before one is
 * ended, the org's own data is read: a membership there with the join's id, org and person means a
 * server took it, and the join becomes `joined` instead, recording `join.joinedAt` as route 4's move does
 * (the identity feed places the person by it). Every move is a conditional update out of
 * `accepted`, so a second settle, or one that meets an acknowledgement, changes nothing. Answers the
 * join as it stands after.
 */
export async function settleJoin(
  row: { _id: unknown; orgId: unknown; proposalId?: unknown; join?: Join | null },
  now = new Date(),
): Promise<Join | undefined> {
  const join = row.join ?? undefined
  if (join?.state !== 'accepted') return join
  const ending: JoinEnding | null = !(await livesOnRegisteredServer(row.orgId))
    ? 'home_changed'
    : now.getTime() - new Date(join.acceptedAt).getTime() >= JOIN_WAIT_MS ? 'not_taken' : null
  if (!ending) return join
  const taken = await User.exists({ _id: row.proposalId, orgId: row.orgId, identityId: join.identityId }).exec()
  const set = taken ? { 'join.state': 'joined', 'join.joinedAt': now } : { 'join.state': 'ended', 'join.reason': ending }
  await Invite.updateOne({ _id: row._id, 'join.state': 'accepted' }, { $set: set }).exec()
  const settled: any = await Invite.findById(row._id, { join: 1 }).lean().exec()
  return settled?.join ?? undefined
}

// ── The server takes the joins (routes 3 and 4) ─────────────────────────────────────────────────

/** A join as a server is given it (route 3): the whole message, the person read when it is listed. */
export interface MemberJoinItem {
  joinId: string
  orgId: string
  /** The invitation's `proposalId`: the id the membership has on both sides. */
  userId: string
  person: IdentityChange
  assignRoleId?: string
  /** Global's copy of the inviter's membership, which has the same id on the server. */
  inviterUserId: string
  acceptedAt: Date
  /**
   * B40, for an invitation that named a membership the server holds (`existingMember`) only: the person proved, at
   * the acceptance, that they read the invited mailbox (mend 4: the one-time code mailed to `targetEmail` came back,
   * `join.addressProvenAt`). Never a stored flag of the person. The server adopts the membership only when it is `true`.
   */
  addressProven?: boolean
  /** B40 (mend 4), with `addressProven: true`: when the code came back. */
  addressProvenAt?: Date
}

export type MemberJoinsAnswer =
  | { status: 200; body: Record<string, unknown> }
  | { status: 409 | 422; body: { code: string; message: string } }

/** The most joins a server is given, or acknowledges, in one call. */
export const JOINS_PER_CALL = 100

const CLONE_ALARM = { status: 409 as const, body: { code: 'clone_alarm', message: 'Another machine is connected as this server: no join is given or taken until an administrator registers the real one again.' } }

/**
 * The orgs that live on `node` now, in the active state, each home read fresh: of the orgs the server
 * is registered for, the only ones whose joins it is given or may move. A state of freezing, frozen
 * or moving is not home.
 */
async function homedOn(node: any): Promise<unknown[]> {
  const ids: unknown[] = node.orgIds ?? []
  const homes = await Promise.all(ids.map(id => homeOf(id, { fresh: true })))
  return ids.filter((_, n) => homes[n].home === String(node._id) && homes[n].state === 'active')
}

/**
 * Route 3: the accepted joins of the orgs that live on the asking server, oldest acceptance first, at
 * most {@link JOINS_PER_CALL}. Selected by where the org lives now, never by the server that proposed
 * the invitation: after a move the new server takes what waits. Nothing of another org is read. A join
 * that has waited its time is settled first ({@link settleJoin}) and never listed.
 */
export async function memberJoinsFor(node: any, now = new Date()): Promise<MemberJoinsAnswer> {
  if (node.cloneAlarm?.at) return CLONE_ALARM
  const orgIds = await homedOn(node)
  if (!orgIds.length) return { status: 200, body: { items: [] } }
  const waitedFrom = new Date(now.getTime() - JOIN_WAIT_MS)
  const waited: any[] = await Invite.find(
    { orgId: { $in: orgIds }, origin: 'node', 'join.state': 'accepted', 'join.acceptedAt': { $lte: waitedFrom } },
    { orgId: 1, proposalId: 1, join: 1 },
  ).limit(JOINS_PER_CALL).lean().exec()
  for (const row of waited) await settleJoin(row, now)
  const rows: any[] = await Invite.find(
    { orgId: { $in: orgIds }, origin: 'node', 'join.state': 'accepted', 'join.acceptedAt': { $gt: waitedFrom } },
    { orgId: 1, proposalId: 1, inviterId: 1, assignRoleId: 1, join: 1, existingMember: 1 },
  ).sort({ 'join.acceptedAt': 1, _id: 1 }).limit(JOINS_PER_CALL).lean().exec()
  const people: any[] = rows.length
    ? await Identity.find({ _id: { $in: rows.map(r => r.join.identityId) } }).select(PERSON_FIELDS).lean().exec()
    : []
  const byId = new Map(people.map(p => [String(p._id), p]))
  const items: MemberJoinItem[] = []
  for (const r of rows) {
    // A membership never reaches a server without its person: a join whose person is gone is not given.
    const person = byId.get(String(r.join.identityId))
    if (!person) continue
    items.push({
      joinId: String(r._id),
      orgId: String(r.orgId),
      userId: String(r.proposalId),
      person: identityChangeOf(person),
      ...(r.assignRoleId ? { assignRoleId: String(r.assignRoleId) } : {}),
      inviterUserId: String(r.inviterId),
      acceptedAt: r.join.acceptedAt,
      // B40 (mend 4): proven only by the code mailed to the invited address at the acceptance, which recorded when.
      ...(r.existingMember === true
        ? { addressProven: r.join.addressProvenAt instanceof Date, ...(r.join.addressProvenAt instanceof Date ? { addressProvenAt: r.join.addressProvenAt } : {}) }
        : {}),
    })
  }
  return { status: 200, body: { items } }
}

/**
 * Why a server could not add the person: a fixed list, because the newcomer is shown it. B40's three: `member_changed`,
 * the membership the invitation named is gone, names a person lgrai.app knows, or no longer has the address invited;
 * `member_shared`, its person on the server holds a membership of another organisation there too; `address_unproven`,
 * lgrai.app did not say that the person's address is proven (`addressProven`). #1412 mend 1 (N5):
 * `member_accounts_differ`, that person's memberships here were invited by their organisations and the invitations
 * accepted by different lgrai.app accounts (a code of its own, so that a B40 `member_shared` record keeps its words).
 * ⚠ The cloud learns a new code before a server sends it: one it does not know refuses the whole acknowledgement.
 */
export const JOIN_REFUSALS = ['address_held', 'member_id_taken', 'already_member', 'withdrawn', 'member_changed', 'member_shared', 'address_unproven', 'member_accounts_differ'] as const
export type JoinRefusal = (typeof JOIN_REFUSALS)[number]

/** One item of route 4: a join the server took (`joined`, with the operator code it gave) or could not take. */
export interface JoinAck {
  joinId: string
  outcome: string
  reason?: string
  operatorCode?: string
}

/** What is wrong with an item, or null: a reason only with `refused` and from the list, a code only with `joined`, four digits. */
export function ackProblem(item: JoinAck): string | null {
  if (item.outcome === 'refused') {
    if (!JOIN_REFUSALS.includes(item.reason as JoinRefusal)) return `a refusal names one of ${JOIN_REFUSALS.join(', ')}`
    return item.operatorCode === undefined ? null : 'a refusal names no operator code'
  }
  if (item.outcome !== 'joined') return 'the outcome is joined or refused'
  if (item.reason !== undefined) return 'a join that was made names no reason'
  return item.operatorCode === undefined || /^[0-9]{4}$/.test(item.operatorCode) ? null : 'an operator code is four digits'
}

/**
 * What route 4 answers for each join it was sent, in the order sent, so that a server tells "moved now",
 * "was already so" and "not moved" apart without a second request: `moved` (this call moved it),
 * `already` (it was in the named state before: a repeat, or a first answer that was lost), `kept` (it is
 * in another final state and stays there), `collision` (global's copy could not be written: the join
 * stays where it was, with the alarm) or `unknown` (no join of an org that lives on the asking server:
 * another server's join answers exactly this, so that nothing is told about it).
 */
export type JoinAckResultKind = 'moved' | 'already' | 'kept' | 'collision' | 'unknown'

/** One join's answer: `state` and `reason` are the join's after the call, both absent for `unknown`. */
export interface JoinAckResult {
  joinId: string
  result: JoinAckResultKind
  state?: string
  reason?: string
}

/** A join global ended that a `joined` still takes: the server's word that the membership exists outranks it. */
const ENDED_HERE = { 'join.state': 'ended', 'join.reason': { $in: [...JOIN_ENDINGS] } }

/**
 * The filter that moves this join for this outcome, or null when it stays as it is: out of `accepted`
 * either way, and out of `ended` (`not_taken`, `home_changed`) by `joined` only. Nothing leaves `joined`
 * or `refused`, and a `refused` changes no ended join.
 */
function movableFrom(join: Join, outcome: string): Record<string, unknown> | null {
  if (join.state === 'accepted') return { 'join.state': 'accepted' }
  return outcome === 'joined' && join.state === 'ended' && JOIN_ENDINGS.includes(join.reason as JoinEnding) ? ENDED_HERE : null
}

function answer(joinId: string, result: JoinAckResultKind, join: Pick<Join, 'state' | 'reason'>): JoinAckResult {
  return { joinId, result, state: join.state, ...(join.reason ? { reason: join.reason } : {}) }
}

/**
 * Route 4: the server took these joins, or could not. Every item is checked before anything is
 * written: one bad item refuses the call (422). It answers the count it moved and one result for every
 * item, in the order sent ({@link JoinAckResult}). A join moves only in an org that lives on the asking
 * server now, by a conditional update, out of `accepted`, or out of `ended` by a `joined` (the copy
 * first, as for an accepted join). `refused` writes the state and the reason, nothing else. A move to
 * `joined` records `join.joinedAt`: the `now` a caller passes, or else the time taken right before that
 * join's own update.
 */
export async function acknowledgeJoins(node: any, items: readonly JoinAck[], now?: Date): Promise<MemberJoinsAnswer> {
  if (node.cloneAlarm?.at) return CLONE_ALARM
  if (items.length > JOINS_PER_CALL) return { status: 422, body: { code: 'invalid_ack', message: `At most ${JOINS_PER_CALL} items in one call.` } }
  for (const [n, item] of items.entries()) {
    const problem = ackProblem(item)
    if (problem) return { status: 422, body: { code: 'invalid_ack', message: `Item ${n}: ${problem}.` } }
  }
  const orgIds = await homedOn(node)
  const results: JoinAckResult[] = []
  for (const item of items) results.push(await acknowledgeOne(item, orgIds, now))
  return { status: 200, body: { acked: results.filter(r => r.result === 'moved').length, results } }
}

/** One item of route 4. `again` is the one retry of an item whose join another writer moved between the read and the update. */
async function acknowledgeOne(item: JoinAck, orgIds: unknown[], now: Date | undefined, again = true): Promise<JoinAckResult> {
  // Global's own row: every value of the copy comes from it, never from the acknowledgement's body. One that a newer
  // invitation of its membership replaced (B40, no `proposalId` now) names no membership, and is unknown here.
  const row: any = orgIds.length
    ? await Invite.findOne({ _id: item.joinId, orgId: { $in: orgIds }, origin: 'node', proposalId: { $exists: true }, 'join.state': { $exists: true } }, { orgId: 1, proposalId: 1, join: 1 }).lean().exec()
    : null
  if (!row) return { joinId: item.joinId, result: 'unknown' }
  const named = item.outcome === 'refused' ? 'refused' : 'joined'
  const from = movableFrom(row.join, item.outcome)
  if (!from) return answer(item.joinId, row.join.state === named ? 'already' : 'kept', row.join)
  if (item.outcome === 'joined') {
    // The copy first, then the state: a stop between the two lists the join again.
    const born = await bornMembership(mongoose.connection.db as unknown as Parameters<typeof bornMembership>[0], { orgId: row.orgId, userId: row.proposalId, identityId: row.join.identityId }, { operatorCode: item.operatorCode, now })
    if (born === 'collision') await raiseCollision(row, now ?? new Date())
    if (born !== 'written' && born !== 'present') return answer(item.joinId, 'collision', row.join)
  }
  const update = item.outcome === 'refused'
    ? { $set: { 'join.state': 'refused', 'join.reason': item.reason } }
    : { $set: { 'join.state': 'joined', 'join.joinedAt': now ?? new Date() }, $unset: { 'join.reason': 1 } }
  if ((await Invite.updateOne({ _id: row._id, ...from }, update).exec()).modifiedCount) {
    return answer(item.joinId, 'moved', { state: named, reason: item.outcome === 'refused' ? item.reason : undefined })
  }
  // Another writer moved it first (a settle, a second acknowledgement): once more, from where it stands now.
  if (again) return acknowledgeOne(item, orgIds, now, false)
  const stands: any = await Invite.findById(row._id, { join: 1 }).lean().exec()
  return answer(item.joinId, stands?.join?.state === named ? 'already' : 'kept', stands?.join ?? row.join)
}

/** The alarms the mirror keeps for an org (`apply.ts`): the newest, at most this many. */
const ALARMS_KEPT = 20

/**
 * A join whose membership global cannot copy: the id is another org's or another person's, or the
 * person holds another membership there. The join waits, and global records `join_collision` where
 * the mirror records `membership_unsanctioned` (the org's `mirror_state` alarms), once a join. The
 * alarm is pushed first and the join is marked second, and a round that finds the mark raises
 * nothing: a round that stops between the two leaves the alarm, and the next one raises it again
 * and marks the join.
 */
async function raiseCollision(row: any, now: Date): Promise<void> {
  if (row.join?.alarmedAt) return
  const detail = `join ${String(row._id)}: membership ${String(row.proposalId)} of person ${String(row.join.identityId)} collides with a row global holds, and the join waits`
  await MirrorState.updateOne(
    { orgId: row.orgId },
    { $push: { alarms: { $each: [{ kind: 'join_collision', at: now, detail }], $slice: -ALARMS_KEPT } }, $setOnInsert: { watermark: 0, chainHash: '' } },
    { upsert: true, setDefaultsOnInsert: false },
  ).exec()
  logger.warn({ orgId: String(row.orgId), joinId: String(row._id) }, `Join: ${detail}`)
  // Marked in the state it was read in: an accepted join, or one ended here that a late `joined` names.
  await Invite.updateOne({ _id: row._id, 'join.state': row.join.state, 'join.alarmedAt': { $exists: false } }, { $set: { 'join.alarmedAt': now } }).exec()
}
