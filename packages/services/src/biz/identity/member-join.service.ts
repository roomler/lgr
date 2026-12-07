import { Identity, Invite, ServerNode, User, type IIdentity, type IInvite, type IOrg } from 'db/models'
import { homeOf } from 'db/home/home'
import { IdentityError } from './identity.service.js'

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
