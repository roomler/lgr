import { Identity, Invite, ServerNode, User, type IIdentity, type IInvite, type IOrg } from 'db/models'
import { homeOf } from 'db/home/home'
import { IdentityError } from './identity.service.js'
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
async function homeServerTakesJoins(orgId: unknown): Promise<boolean> {
  const home = await homeOf(orgId, { fresh: true })
  if (home.home === 'global' || home.state !== 'active') return false
  const node: any = await ServerNode.findOne({ _id: home.home, orgIds: orgId, status: 'active' }, { cloneAlarm: 1 }).lean().exec()
  return !!node && !node.cloneAlarm?.at
}

/**
 * Accept an invitation that the org's server proposed, as the signed-in person. `joinOrgByInvite` has
 * checked the invitation, its address and the person's own credential. Then, in order: the org's server
 * can take a join (`home_unavailable`), and the person is not a member already. Then ONE conditional
 * update that only an unused, active, unexpired invitation without a join passes: it claims the use, so
 * the server's revoke answers `already_accepted` from then on, and writes the join. No membership is
 * written and no session enters the org. A request that loses that update to the same person's answers
 * the same.
 */
export async function acceptNodeInvite(
  identity: Pick<IIdentity, '_id' | 'email'>,
  invite: Pick<IInvite, '_id'>,
  org: IOrg,
  now = new Date(),
): Promise<NodeJoinAnswer> {
  if (!(await homeServerTakesJoins(org._id))) throw new IdentityError('home_unavailable')
  await assertNotMember(identity, org._id)
  const claimed = await Invite.findOneAndUpdate(
    { _id: invite._id, origin: 'node', status: 'active', useCount: 0, join: { $exists: false }, expiresAt: { $gt: now } },
    { $inc: { useCount: 1 }, $set: { status: 'exhausted', join: { identityId: identity._id, acceptedAt: now, state: 'accepted' } } },
  ).lean().exec()
  if (!claimed) {
    // Two at once: the other request's update won. When that was this person's, the answer is the same.
    const row = await Invite.findById(invite._id, { origin: 1, join: 1 }).lean().exec()
    if (row && isOwnWaitingJoin(row, identity._id)) return { joined: 'pending', org }
    throw new IdentityError('invite_invalid')
  }
  return { joined: 'pending', org }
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
 * the invitation: after a move the new server takes what waits. Nothing of another org is read.
 */
export async function memberJoinsFor(node: any): Promise<MemberJoinsAnswer> {
  if (node.cloneAlarm?.at) return CLONE_ALARM
  const orgIds = await homedOn(node)
  if (!orgIds.length) return { status: 200, body: { items: [] } }
  const rows: any[] = await Invite.find(
    { orgId: { $in: orgIds }, origin: 'node', 'join.state': 'accepted' },
    { orgId: 1, proposalId: 1, inviterId: 1, assignRoleId: 1, join: 1 },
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
    })
  }
  return { status: 200, body: { items } }
}
