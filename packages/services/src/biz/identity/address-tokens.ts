import type { ClientSession } from 'mongoose'
import { Code } from 'db/models'

/**
 * B40 (mend 4): what a person's open mail links prove is the address they were mailed to. When the address changes,
 * every link and code still open for the person ends: a password reset, an activation of the person, the confirmation
 * of a member's invitation (`AuthToken`), and the activation links of their memberships (`Code`). Whoever still reads
 * the old mailbox can then neither reset the password, nor prove the new address, nor take a membership with them.
 *
 * #1411 (mend 4): a person's change of address ends them in `identity.service.ts#addressTurns` (`change`), with their
 * provider links and sessions, called by every writer of a person's address: an administrator's edit
 * (`identity.service.ts#applyAdminIdentityEdit`) and, on a server, the identity feed and the join
 * (`identity-feed.service.ts#afterPersonChange`). What is left here: a membership with no person, whose own address
 * changed, ends its own activation links.
 */
export async function endMemberActivations(memberIds: readonly unknown[], session?: ClientSession): Promise<void> {
  await Code.deleteMany({ userId: { $in: memberIds }, type: 'user_activation' }, { session }).exec()
}
