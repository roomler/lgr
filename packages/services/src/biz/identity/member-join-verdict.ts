import type { JoinRefusal } from './member-join.service.js'

/**
 * FR-20.42 (B29): what a linked server does with one join the cloud lists (message 3), decided from the
 * join and what the server holds, with no database in it. `member-join-take.service.ts` reads the facts
 * and acts on the answer.
 *
 * - **take**: the person, then the membership, in one transaction; acknowledged `joined`.
 * - **present**: the membership under the join's id is already this person's, in this org (an
 *   acknowledgement was lost); acknowledged `joined` again.
 * - **adopt** (B40): the membership under the join's id is one this server made before B29, and the
 *   invitation named it (`held`): it takes the join's person in place of its local one, and no membership
 *   is made; acknowledged `joined`.
 * - **refuse**: one of the cloud's reasons (`JOIN_REFUSALS`); acknowledged `refused`. Nothing is tried
 *   again by itself.
 * - **wait**: nothing is written and nothing acknowledged; a later round decides.
 *
 * The rules are checked in this order, which is their precedence.
 */

/** What the server holds that decides a join. */
export interface JoinFacts {
  /** This server is linked to the cloud. */
  linked: boolean
  /** The join's org lives on this server now, in the active state. */
  homeHere: boolean
  /** This server's invite item of the join's `proposalId` in that org, if it holds one. */
  item: { state: string } | null
  /** The membership under the join's `userId`, in any org, if there is one. */
  memberRow: { orgId: string; identityId: string | null } | null
  /** B40: this server's invite item of the join named that membership as one it held (`existingMember`). */
  held: boolean
  /** The join's person holds another membership in the join's org. */
  otherMembership: boolean
  /**
   * A person here with the join's address and another id. `cloudKnows`: whether the cloud knows that
   * person, or null when nothing on this server tells.
   */
  addressHeldBy: { iid: string; cloudKnows: boolean | null } | null
  /**
   * Another membership of the join's org has the join's address: one of another person, or of no person. The
   * join's membership cannot be written beside it (an address is one membership's in an org).
   */
  addressInOrg: boolean
}

/** Why a join waits: never sent. */
export type JoinWait = 'not_linked' | 'not_home' | 'address_governed' | 'address_untold' | 'address_member'

/**
 * The waits a person can end, which the invite item records: another person here has the address, or another
 * membership of the org has it. The join goes on once that address is changed, or the invitation is withdrawn.
 */
export const RECORDED_WAITS: readonly JoinWait[] = ['address_untold', 'address_member']

export type JoinVerdict =
  | { verdict: 'take' }
  | { verdict: 'present' }
  | { verdict: 'adopt' }
  | { verdict: 'refuse'; reason: JoinRefusal }
  | { verdict: 'wait'; why: JoinWait }

export function joinVerdict(join: { orgId: string; person: { iid: string } }, facts: JoinFacts): JoinVerdict {
  if (!facts.linked) return { verdict: 'wait', why: 'not_linked' }
  if (!facts.homeHere) return { verdict: 'wait', why: 'not_home' }
  // What exists is acknowledged, whatever the item says: a membership already this person's is present.
  const row = facts.memberRow
  if (row) {
    const theirs = row.orgId === join.orgId && row.identityId !== null && row.identityId === join.person.iid
    if (theirs) return { verdict: 'present' }
    // B40: a membership of the join's org that the invitation named goes on to the checks below, and is adopted.
    if (!(facts.held && row.orgId === join.orgId)) return { verdict: 'refuse', reason: 'member_id_taken' }
  }
  // Only a withdrawal refuses: after a move the new server holds no item of what the old one proposed, and an
  // item given up after 45 days was never withdrawn by anybody.
  if (facts.item?.state === 'withdrawn') return { verdict: 'refuse', reason: 'withdrawn' }
  if (facts.otherMembership) return { verdict: 'refuse', reason: 'already_member' }
  // The membership's own local person, whom the adoption replaces, holds the address by right.
  const holder = facts.addressHeldBy && !(row && facts.addressHeldBy.iid === row.identityId) ? facts.addressHeldBy : null
  if (holder) {
    // A person the cloud knows has another address there now (an address is one person's on the cloud): the
    // identity feed changes it here, and a later round takes the join. Only one it does not know refuses.
    if (holder.cloudKnows === true) return { verdict: 'wait', why: 'address_governed' }
    if (holder.cloudKnows === false) return { verdict: 'refuse', reason: 'address_held' }
    return { verdict: 'wait', why: 'address_untold' }
  }
  // Another membership of the org has the address: the join goes on once that address is changed there, or
  // the invitation is withdrawn.
  if (facts.addressInOrg) return { verdict: 'wait', why: 'address_member' }
  return row ? { verdict: 'adopt' } : { verdict: 'take' }
}
