import { AuthToken, Code, User } from 'db/models'

/**
 * B40 (mend 4): what a person's open mail links prove is the address they were mailed to. When the address changes,
 * every link and code still open for the person ends: a password reset, an activation of the person, the confirmation
 * of a member's invitation (`AuthToken`), and the activation links of their memberships (`Code`). Whoever still reads
 * the old mailbox can then neither reset the password, nor prove the new address, nor take a membership with them.
 *
 * Called by every writer of a person's address: an administrator's edit (`identity.service.ts#applyAdminIdentityEdit`)
 * and, on a server, the identity feed and the join (`identity-feed.service.ts#afterPersonChange`). `memberIds`: a
 * membership with no person, whose own address changed, ends its own activation links.
 */
export async function endAddressTokens(identityId: unknown, now = new Date()): Promise<void> {
  await AuthToken.updateMany({ identityId, usedAt: null }, { $set: { usedAt: now } }).exec()
  const members = await User.find({ identityId }, { _id: 1 }).lean().exec()
  if (members.length) await endMemberActivations(members.map(m => m._id))
}

/** The activation links of these memberships end (a membership's address changed, or its person's). */
export async function endMemberActivations(memberIds: readonly unknown[]): Promise<void> {
  await Code.deleteMany({ userId: { $in: memberIds }, type: 'user_activation' }).exec()
}
