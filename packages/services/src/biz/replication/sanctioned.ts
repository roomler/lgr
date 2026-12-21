import { Invite, User } from 'db/models'

/**
 * FR-20.63: whom global sanctions as a person of an org it does not write (the org's home is a server). One rule, read
 * by the mirror's apply (`apply.ts#membership`, a page's membership naming a person) and by the grace mail's list from
 * the home (`licence/grace-admins.ts#recordHomeFacts`, #1445, an identity id the server says is an Administrator):
 *
 * - global's own `User` row of the org names the person (the move's initial copy, or a link global made), or
 * - a join global recorded names them (FR-20.42, B29): an invitation of THIS org, accepted or joined by THIS person, or
 *   ended here (`not_taken`, `home_changed`: `member-join.service.ts#JOIN_ENDINGS`), because the home's word that the
 *   membership exists outranks global's conclusion that nobody took the join, as a late `joined` acknowledgement does.
 *   A `refused` join sanctions nothing, and a member's join (`existingMember`) without `join.addressProvenAt` neither
 *   (B40 mend 6: the proof of the invited mailbox, as `linkHeld` asks at the acknowledgement).
 *
 * Nothing else: not the same person in another org. ⚠ A change here changes both readers.
 */

/** The join states of an invitation that sanction its person, as a fresh filter (a caller may add to it). */
export function sanctioningJoin(): Record<string, unknown> {
  return {
    $and: [
      { $or: [{ 'join.state': { $in: ['accepted', 'joined'] } }, { 'join.state': 'ended', 'join.reason': { $in: ['not_taken', 'home_changed'] } }] },
      { $or: [{ existingMember: { $ne: true } }, { 'join.addressProvenAt': { $type: 'date' } }] },
    ],
  }
}

/** The key {@link sanctionedPeople} answers with: an org and a person of it. */
export const personOfOrg = (orgId: unknown, identityId: unknown): string => `${String(orgId)}:${String(identityId)}`

/**
 * Which of `identityIds` global sanctions as people of which of `orgIds`, as {@link personOfOrg} keys. Reads only the
 * org and the person of each row.
 */
export async function sanctionedPeople(orgIds: readonly unknown[], identityIds: readonly unknown[]): Promise<Set<string>> {
  if (!orgIds.length || !identityIds.length) return new Set()
  const [users, joins] = await Promise.all([
    User.find({ orgId: { $in: orgIds }, identityId: { $in: identityIds } }, { orgId: 1, identityId: 1 }).lean<Array<{ orgId: unknown; identityId: unknown }>>(),
    Invite.find({ orgId: { $in: orgIds }, 'join.identityId': { $in: identityIds }, ...sanctioningJoin() }, { orgId: 1, 'join.identityId': 1 })
      .lean<Array<{ orgId: unknown; join?: { identityId: unknown } }>>(),
  ])
  return new Set([
    ...users.map(u => personOfOrg(u.orgId, u.identityId)),
    ...joins.map(j => personOfOrg(j.orgId, j.join?.identityId)),
  ])
}
