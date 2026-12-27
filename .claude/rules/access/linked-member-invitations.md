---
paths:
  - "packages/services/src/biz/relay/invite-*"
  - "packages/services/src/biz/relay/outbox-*"
  - "packages/services/src/biz/identity/member-*"
  - "packages/services/src/biz/identity/identity.service.ts"
  - "packages/services/src/biz/replication/apply.ts"
  - "packages/services/src/biz/backup/backup-bundle.service.ts"
  - "packages/api/src/controllers/invite.controller.ts"
  - "packages/api/src/controllers/node-v1.controller.ts"
  - "packages/db/src/models/invite.model.ts"
  - "packages/web/src/modules/portal/views/settings/*Invite*"
  - "packages/web/src/modules/portal/views/settings/invite-*"
  - "packages/tests/src/integration/linked-*"
---

# Rules and traps: Access: people, orgs, sessions, roles: A member a linked server made before invitations

Part of [`access.md`](../access.md), the rule of its area: a member a linked server made before invitations (B40): its invitation under the membership's id, its acceptance, confirmation and join, its renewal (#1412), and each invitation named on the wire (`offerId`, `replacesOfferId`, #1464, #1484)
The B40 section stands here as it stood in [`access.md`](../access.md) until #1464 mend 1 moved it whole, to keep that file under its size. Why each one exists: [`docs/history/access.md`](../../../docs/history/access.md).

## A member a linked server made before invitations (FR-20 B40, #1109)

- `POST /org/:orgId/invite { memberId }` on a linked server proposes an invitation whose `proposalId` IS that
  membership's id (`existingMember` on the item and on the cloud's row), at the address the server holds for the
  member and no other (`member_address`), with no role (`member_keeps_role`), one item a member (`member_invited`),
  and only for a role the inviter may give (`assertAssignable`). The cloud records it only when its copy of that id is
  of that org and names no person, and the person the membership names (`memberIid`) is not one it knows
  (`member_person_known`).
- ⚠ **Whoever accepts it TAKES the membership, its role and operator code, so possession of the invited mailbox is
  proven AT THE ACCEPTANCE** (mend 4): accepting mails a fresh one-time code to the invitation's `targetEmail`
  (`identity/member-confirmation.service.ts`: 15 minutes, used once, 5 tries, at most 3 mailed per 15 minutes, bound to
  the invitation, the person and the address, void when any changes), and the join is recorded only when it comes back
  (`POST /invite/:code/confirm`), with `join.addressProvenAt`. Route 3's `addressProven` is that and nothing else; the
  server adopts only on `=== true`. ⚠ Never trust a stored `emailVerified` or the secrecy of an invitation code for
  this: "Add user" makes an ACTIVE account at any address, a reset link can outlive the address, and codes leak. Its
  code and link are in no answer, list (cloud, server, the person's `/auth/orgs`) or backup bundle
  (`backup-bundle.service.ts#withoutInviteCodes`, every invitation's since #1411 mend 3): it goes only by mail. So with
  the org's mail through lgrai.app off for the server it is refused `relay_disabled` (FR-20.132, #1674), and never
  answered with its link as a newcomer's is.
- A person's address change ends every token mailed to the old one (`identity.service.ts#addressTurns`, `change`, from
  the admin edit and the feed's `afterPersonChange`; #1411 mend 4), and a reset or an activation verifies only the
  address on its token (`email`).
- The cloud refuses a member's proposal with no `memberIid` when the server's pages named a person for it
  (`MirrorState.unlinkedMembers`, `member_person_untold`).
- A spent invitation is renewable on both sides: the server frees an item whose join was refused AND whose refusal the
  cloud took (`join.ackedAt`: until then the cloud lists the join, and the refusal stays sticky), whose recorded wait
  outlived the cloud's `JOIN_WAIT_MS` and a day (#1412 mend 1, `waitEnded`; mend 2, N3: `JOIN_GONE_MS`, so a master's
  clock moved forward never ends a wait the cloud still lists; the cloud settles it first, `spentToReplace`), that
  expired unjoined, or whose withdrawal the cloud CONFIRMED (`revokeConfirmed`: `revoked` or `unknown_proposal`;
  `invite-proposal.service.ts#spentItem`). ⚠ A revoke answered `already_accepted` confirms nothing: the old join is
  still listed, and the item stays until it is refused here and the refusal taken (a re-invitation waits, 202
  `accepted_first`). Else the cloud answers the new proposal as a repeat of its accepted row, and the next round adopts
  the old acceptance. Mend 2 (F1): with no join of it recorded here, it is spent `JOIN_GONE_MS` after that answer
  (`acceptanceGone`): the acceptance came before the revoke, so the cloud has ended or refuses that join by then; else
  a join this server never listed locks the member out for good. Likewise a join refused here whose acknowledgement
  was lost (`join.ackedAt` never set: the cloud acknowledges only joins it still lists) is spent once the refusal is
  `JOIN_GONE_MS` old (`spentItem`'s refused branch; a renewal kept under `already_accepted` then goes on the tick).
  And only after the re-invitation
  passed its checks (`memberRequestRefusal`); the cloud lets a new proposal take the
  id of a spent row (`invite-relay.service.ts#SPENT_MEMBER_ROW`, the old row keeps `replacedProposalId`), never of a
  live one: one live invitation per membership. #1412: one the cloud may still hold (withdrawn with its revoke `owed` or
  `given_up`, or `failed` unanswered) is renewed too (`renewMemberItem`): the item keeps the new invitation (`renewal`),
  the revoke goes (asked again, `revoke.armedAt`), and `renewSpent` puts the new one in its place only once the item is
  spent (`outboxTick`: revokes, renewals, then the send). ⚠ Never propose a member's id again before its revoke is done:
  the revoke of an item queued before #1464 names only that id, and reaching the cloud after the new proposal it would
  cancel it.
- ⚠ **A revoke names the invitation it withdraws** (#1464): every message 1 carries an id of its own, `offerId`, minted
  only in `invite-proposal.service.ts#messageOf` (fresh for each, a renewal's too; `proposalId` stays the membership's),
  and a revoke names the item's `payload.offerId` (`outbox-revoke.ts#invitationOf`), never the waiting renewal's. The
  cloud (`invite-relay.service.ts#revokeInvite`) revokes only the named row, answers an older one (`replacedProposalId`,
  kept `offerId`) `revoked`, and refuses `invite_not_current` one it never held while another is live; route 1
  (`repeatOf`) answers by the invitation, so a late retry never brings a spent one back and another beside a live one
  is `already_invited`. A message without `offerId` is handled as before (no migration: absent = legacy). Design:
  `docs/architecture/nodes.md`, "One invitation of a membership, named on the wire".
- ⚠ **A row with no `offerId` is legacy on both routes** (#1464 mend 1, F1): an older cloud drops the field, so it records
  such rows from a server of #1464 too. Match them by `proposalId` alone whatever a message names, and never write the
  named `offerId` onto one afterwards: it may be another invitation of the membership, whose revoke would then be refused.
- ⚠ **A member's renewal names the invitation it renews** (#1464 mend 1, F2): `replacesOfferId`, put in only by
  `messageOf`, read from the item renewed (`renewMemberItem`) or the spent one freed (`memberItemFree`, which deletes
  it, so it hands the name to `proposeForMember`). ⚠ An item the cloud holds nothing of passes on its OWN
  `replacesOfferId` instead (`renewedOf`): one refused with a code, or (#1484 mend 1) withdrawn with no `revoke` and no
  `attempts`, never sent. So `attempts` must stay written before the post (`outbox-worker.ts#claim`) and never go down
  on an item: "no attempt" that meant "sent, not recorded" would lose a live invitation. The cloud (`strayToReplace`)
  revokes and replaces only the membership's current, untaken, live row of the org holding that `offerId` (B29's
  stray); never another row. Mend 2: read the result of that conditional update: a late revoke of the stray can land
  first, and the insert then meets the revoked row under the id. Route 1 runs its insert round once more
  (`placeInvite`), never a loop; a second miss is 503 `proposal_busy` in our words (the server's worker retries a
  5xx), never a raw 500.
- ⚠ **A revoke names what the withdrawn invitation renews, too** (#1484): `outbox-revoke.ts#invitationOf` puts the item's
  `payload.replacesOfferId` beside its `offerId` (both or neither; never the waiting renewal's). When the cloud never
  held the named one, `revokeInvite` revokes the membership's current row only if `strayNamed` finds it (route 1's F2
  guards: a member's, of this org, holding that `offerId`, untaken) and the update conditional on `strayStill` matches;
  with none revoked, found or not (mend 1), the NAMED row is tried once more (its message 1 may have landed in the
  stray's place since the first look), then the answer is as before. #1490: so it is when the legacy branch misses (the
  spent row with no `offerId` gave the id up meanwhile); never retry there by the id alone.
  Never widen it to another row, a used one or a plain invitation; never match by the cloud row's `_id` (one field
  suffices: design in `docs/architecture/nodes.md`, "One invitation of a membership, named on the wire").
- ⚠ **Accepting it never makes a second membership**: the join comes back under the membership's own id and is
  ADOPTED (`member-join-verdict.ts`), never taken: a person holding another membership of the org is refused
  `already_member`, and the cloud's copy is linked in place (`apply.ts#linkHeld`), its `{identityId, orgId}` index
  holding one per person. An item whose membership is gone is refused `member_changed`, never taken.
- ⚠ **The adoption moves one membership, and only as invited** (`adoptionRefusal`): its person is local (nothing here
  says the cloud knows them: `member-join-take.service.ts#cloudKnowsPerson`), still at the address invited, which is
  the join's (both normalised), else `member_changed`. A person who holds memberships of other orgs here (any org) is
  adopted only with ALL of them at once (#1412, `member-join-take.service.ts#decideTogether`): each membership has its
  own invitation's join in the SAME round, all of one cloud person, then one transaction moves them all and the local
  person goes; until then each waits `member_others` (recorded; the list's `waitsFor` names only the orgs the viewer
  is an active member of, FR-27's visibility, and counts the rest: mend 1, the count is the other ACTIVE memberships the
  viewer is no member of, accepted or not, so it never tells another tenant's acceptance; an inactive membership still
  holds the wait, fail closed, and is flagged `inactive`, said with no number, `waitsForOtherMemberships`, never
  "nobody left"); joins of different people
  are all `member_accounts_differ` (mend 1: B40's `member_shared` keeps its meaning and words). A join's outcome is
  recorded only on its item as the round read it (`asRead`): a renewal put in its place keeps none. ⚠ `joined` lands
  only on an item made at or before the join's acceptance (mend 2, N2, `recordJoined`: `createdAt <= acceptedAt` plus
  `JOIN_CLOCK_SKEW_MS`, 5 minutes for a master's clock ahead of the cloud's, as B39 allows; in the take's and the
  adoption's transaction): a renewal keeps the id, so a listing read before the old item went (a
  second API process) would otherwise adopt the old acceptance onto the new invitation.
  ⚠ Never move one membership of a shared local person alone: the address stays theirs for the others. A duplicate key in its transaction is a refusal, never a failure every round repeats. A replayed join
  (`present`) gives back no role the join gave or the adoption kept (`givenByJoin`): an administrator took it.
- ⚠ A new join refusal code reaches the cloud first: one it does not know refuses the whole acknowledgement (`ackProblem`).
- ⚠ **A join recorded for a person makes them shared** (mend 5): `activeMembershipsElsewhere` counts their node joins
  in `JOIN_STATES_HELD` (`accepted`, `joined`, `ended`; not `refused`) beside their active memberships, so no org admin
  sets their password, address or name (`identity_shared`) from the record on, and the users list marks them
  (`peopleSharedElsewhere`). Else the admin of the one org the person works in here sets the password while the join
  waits, and signs in as them after the adoption. The record (`acceptNodeInvite`) and an admin's edit each write the
  person in a transaction (the record bumps `updatedAt` only while `tokenVersion` and `email` are as read), so one gives
  way; the confirmation sets the account's password itself (mend 6, below). Any new path that changes another
  person's password, address or providers asks `adminCredentialsRefusal` (#1411 mend 5) the same way.
- A member's invitation dies with its server's home: refused at accept and confirm once the org lives on lgrai.app
  (`invite_invalid`, never a plain join), and ended (`revoked`) by both flips (`endMemberInvitations`). Its mail and
  the confirmation code's are never in `EmailLog` (`log: false`); the code is stored as an HMAC keyed off
  `config.jwt.secret`; the three-mails limit and the newest code are one conditional update of the invitation
  (`confirmationsMailedAt`, `confirmationSeq`; a token's `seq`). `apply.ts#linkHeld` links a copy only for a join with
  `addressProvenAt`.
- ⚠ **The confirmation is RESET-GRADE** (mend 6): proving the mailbox there TAKES THE ACCOUNT OVER. The confirm form
  asks the code AND a new password (`POST /invite/:code/confirm { confirmation, newPassword }`, 12 to 256 characters,
  else `confirmation_password`), and the record of the join, in its one transaction
  (`member-join.service.ts#acceptNodeInvite`'s `reset`), sets that password (`passwordSetBy: self`), proves the
  address, removes EVERY provider link (the person's and their home-here memberships': one is linked again at their
  next provider sign-in), moves `tokenVersion`, and `identity.service.ts#endCredentialsOf` revokes every refresh
  family, tombstones every `OnpremCredential`, sets the legacy password copies and ends every open reset, activation
  and confirmation token. The confirming browser gets a fresh session in the answer (`token`). ⚠ The code is used
  only inside that transaction, before the reset (`member-join.service.ts#spendProof`, #1412; the address's proof
  likewise): `redeemMemberConfirmation` checks it and never uses it, so a record that gives way burns no code. So the order in which
  anyone set a credential before it never matters; never add a check that chases one credential instead. Everyone sets
  a password there, a Google-only person too: the session token does not say which provider signed it in.
- ⚠ **A provider's FIRST proof of an address ends what was set before it, for every account** (mend 6, pre-account
  takeover): `identity.service.ts#provenByProvider`, run by `linkProviderToIdentity` and by `signInWithOAuth`, clears
  the password (and its legacy copies, and the memberships' own provider links, #1411 mend 2), moves `tokenVersion`,
  revokes the refresh families, tombstones on-prem credentials and drops EVERY other provider link, verified or not
  (#1411 mend 4: all but the one making the proof), then sets `emailVerified`; ONLY when `emailVerified` was false. A person
  proven by mail keeps everything when they add a provider. An inactive person keeps `emailVerified` false
  (`activatePerson` refuses a proven one) and loses the password. Any new place that sets `emailVerified` from a
  provider goes through it, and the session it issues is read after it (the new `tokenVersion`).
- A recorded join holds the person shared only while it can still give a membership (mend 6,
  `identity.service.ts#joinsHeld`): `accepted` always; `joined` while the cloud's copy of the membership is there,
  active or not (#1411, finding 4: its server may switch it on again, so switching it off there hands the person's
  credentials back to no admin here); `ended` inside `JOIN_WAIT_MS` from the acceptance or while that copy names no
  person. An ordinary membership elsewhere (an org whose home is here) counts only while active. The admin edit's re-check
  inside its transaction is proven by a test that records the join between the two checks. A page links a member's
  copy only for a join with `addressProvenAt` (`apply.ts#membership`), and `register()` and the OAuth invite path
  refuse a member's invitation (`invite_invalid`).
- ⚠ Known limits: the invited address is the one the server held for the member, never proven to be theirs, so
  whoever reads that mailbox takes the membership (N3); a person-activation link mailed before mend 4's deploy carries
  no address and answers "bad link" (N5). #1412: a shared person's joins must all be listed together, so every org
  accepts within 30 days of the first acceptance (`JOIN_WAIT_MS`), within one call's 100 joins; a membership of an org
  not homed on the server can have no join, so such a person waits for good. Mend 1 (N1): route 3 lists the oldest
  acceptances first, 100 per call, so 100 joins that wait (a shared person's, an address wait) hold the page for their
  30 days and newer joins of the server's orgs are not listed until those end. Mend 1 (N6), closed by #1464 (the
  `offerId` above) except for an item a server queued before #1464: its revoke names only the `proposalId` every
  invitation of the membership shares, so one that timed out here but reaches the cloud after the renewal's proposal
  can still cancel the renewal (narrow: a renewal goes only after a revoke answered `revoked`). B29's own stays: a
  proposal that reaches the cloud after its revoke was answered `unknown_proposal` is recorded live (a renewal's too,
  after its revoke revoked the stray it renews, #1484, or landed between route 1's update of the stray and its insert;
  the next invitation heals it). #1464 mend 2's rollback case (a
  stray answered as the renewal's repeat by an older cloud) and mend 1's renewal whose message 1 never arrived are
  closed by #1484 for a server of #1484 (a server before it keeps them: its revoke names no `replacesOfferId`); a
  stray whose member's address changed on the server is not replaced: the renewal is refused `proposal_conflict` until
  the stray expires (safe). Mend 2 (N4): the list's `waitsFor.inactive`
  flag and a changing `others` count tell an administrator, as one bit and never a name, that something changed for
  the person in an organisation the administrator is not in (a membership switched off or on, made or gone).
