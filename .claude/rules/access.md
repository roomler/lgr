---
paths:
  - "packages/api/src/auth/**"
  - "packages/api/src/controllers/**"
  - "packages/services/src/biz/access/**"
  - "packages/services/src/biz/identity/**"
  - "packages/services/src/biz/*auth*"
  - "packages/services/src/biz/org-clone/**"
  - "packages/services/src/http/**"
  - "packages/ui-shared/src/session/**"
  - "packages/ui-shell/**"
  - "packages/web/src/modules/portal/**"
  - "packages/config/src/**"
  - "scripts/access-model.ts"
  - "packages/db/src/models/user.model.ts"
  - "packages/db/src/models/invite.model.ts"
  - "packages/db/src/models/role.model.ts"
---

# Rules and traps: Access: people, orgs, sessions, roles

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/access.md`](../../docs/history/access.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## People and their orgs (multi-org sign-in, 2026-10)

- ⚠ A linked membership signs in with its **person's** password, never its legacy per-org
  `User.password` copy.

- The same check reads the MEMBERSHIP (`membershipSwitchedOff`): a session whose membership says
  `isActive: false` is refused, whoever switched it off (the two user routes end the person's sessions
  themselves; a script, a restore or an import used to leave the session good for up to a day, and so did a
  membership with no person linked). ⚠ Only a row that is there and switched off refuses: one that is missing
  or cannot be read decides nothing, because this runs on every request of every org. "Active" is cached a
  minute; "switched off" never, so a member switched on again is not kept out.

- An org admin never sets the password, email or name of someone active in another org
  (`identity_shared`), and never creates a user at an address that is already someone's
  (`identity_exists`: they invite instead). A person's NAME is still theirs to change: on their
  account page (`PUT /auth/profile`), and as an admin on their own row (the session's `iid`), never
  their own email or password there.

- **Backups carry the people.** Each org bundle has an `Identity` section with the persons its
  users point at, password hash included (`backup-bundle.service.ts#PEOPLE_MODEL`). ⚠ A restore
  only ever INSERTS a missing person. It never updates, deletes or remaps one, in either mode,
  because the person is shared with other orgs and the live row holds the current password and
  `tokenVersion`. A rollback removes only the people that restore added.

## Adding someone who already has an account (owner, 2026-12-13)

- `POST /org/:orgId/user/add-existing { email, roleId? }` (`account.service#addExistingMember`, the Users page's
  invitation dialog, "Add now") makes a membership without an invitation. Whoever may invite (`invites.manage`, the
  route's floor; `users.edit` is not asked) gives a role within reach (`assertAssignable`), the join's steps follow,
  and a switched-off membership here is switched on again with that role, never a second one.
- ⚠ **Only someone the actor already works with**: an ACTIVE member of another org where the actor is active too
  (`worksWith`). No account and a stranger get ONE answer, 422 `invite_instead`, same status and body: never answer
  "no such account" or "not shared" apart, or the route tells who has an account. The role is decided before the
  person is looked up, for the same reason.
- No seat limit (an accepted invitation applies none) and no rule 3 (the person does not act; the owner's staff hold
  passwords an administrator set). A linked server refuses it as its Add user (`invite_only`).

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
  (`backup-bundle.service.ts#withoutInviteCodes`, every invitation's since #1411 mend 3): it goes only by mail.
- A person's address change ends every token mailed to the old one (`identity.service.ts#addressTurns`, `change`, from
  the admin edit and the feed's `afterPersonChange`; #1411 mend 4), and a reset or an activation verifies only the
  address on its token (`email`).
- The cloud refuses a member's proposal with no `memberIid` when the server's pages named a person for it
  (`MirrorState.unlinkedMembers`, `member_person_untold`).
- A spent invitation is renewable on both sides: the server frees an item whose join was refused AND whose refusal the
  cloud took (`join.ackedAt`: until then the cloud lists the join, and the refusal stays sticky), that expired unjoined,
  or whose withdrawal the cloud confirmed (`invite-proposal.service.ts#spentItem`), and only after the re-invitation
  passed its checks (`memberRequestRefusal`); the cloud lets a new proposal take the
  id of a spent row (`invite-relay.service.ts#SPENT_MEMBER_ROW`, the old row keeps `replacedProposalId`), never of a
  live one: one live invitation per membership.
- ⚠ **Accepting it never makes a second membership**: the join comes back under the membership's own id and is
  ADOPTED (`member-join-verdict.ts`), never taken: a person holding another membership of the org is refused
  `already_member`, and the cloud's copy is linked in place (`apply.ts#linkHeld`), its `{identityId, orgId}` index
  holding one per person. An item whose membership is gone is refused `member_changed`, never taken.
- ⚠ **The adoption moves one membership, and only as invited** (`adoptionRefusal`): its person is local (nothing here
  says the cloud knows them: `member-join-take.service.ts#cloudKnowsPerson`), still at the address invited, which is
  the join's (both normalised), else `member_changed`; a person who holds another membership here, in any org, is
  `member_shared`, never moved with it. The local person and their local credentials go only with their last
  membership. A duplicate key in its transaction is a refusal, never a failure every round repeats. A replayed join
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
  and confirmation token. The confirming browser gets a fresh session in the answer (`token`). So the order in which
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
  no address and answers "bad link" (N5).

## A mailed link that proves the address ends every credential set before it (#1411)

- ⚠ **A proof of an address, or a change of it, ends what came before it, through ONE function**
  (`identity.service.ts#addressTurns`, mend 4): `provenByMail`, `provenByProvider`, B40's `acceptNodeInvite` `reset`,
  `adminActivated` (`registrant`), `applyAdminIdentityEdit` and the feed's `afterPersonChange` (`change`). Each drops
  EVERY provider link, the person's and the memberships', verified or not (but the one making a provider's proof), and
  ends every session; a change leaves the password and makes the address unproven (probes E, E2: a verified link
  crossed a change and a proof). A new path that proves or changes an address calls it; a link is never kept for being
  `verified`.

- ⚠ **A proof of the address by ANY channel ends every credential set before it** (pre-account takeover): a provider's
  (`provenByProvider`, above), and a link or code mailed to the address (`identity.service.ts#provenByMail`). An
  activation link, of a membership (`auth.service.ts#activateMembership`) or of a person (`activatePerson`), always; a
  reset link (`account.service.ts#resetPassword`) when it is the FIRST proof; an invitation's address code (below). In
  one transaction with the use of the code: the password becomes the one the reader chose (`passwordSetBy: self`, the
  legacy copies too, and the memberships' own provider links go), the address is proven and the person live,
  `tokenVersion` moves, `endCredentialsOf` revokes every refresh family, tombstones every `OnpremCredential` and ends
  every open reset, activation and confirmation token, and a provider link nobody confirmed goes. Any new place that
  sets `emailVerified` from a mailed link or code goes through it.
- ⚠ **The activation asks for the password** (`POST /auth/activate { userId | identityId, token, newPassword }`, 12 to
  256 characters, else 422 before anything is read); the registration's password never survives it (nothing reliably
  tells the registering browser from another). The activating browser gets the login's own answer
  (`auth.controller.ts#sessionAfterActivation`), read after the activation.
- A link that proves nothing (no address, or not the person's current one) activates nothing: one answer for every
  refusal, 400 `Invalid or expired activation token`, a code of the wrong length too (mend 3: a 7-character link of
  before #1411 is a bad link, never a 422; the page refuses it at once, `join-view.ts#readActivationLink`). A refused
  code that matched is spent; a proven person's membership link activates and rotates nothing (`unproven`).
- ⚠ **An administrator's switch-on never makes a registrant's password live** (mend 2): `register()` and
  `registerForServerInvite` mark it `passwordSetBy: 'registration'`, and `auth.service.ts#adminActivated`
  (`PUT /user/:id { isActive: true }`), for an unproven address and a registrant's password (`registration`, or `self`
  on a person who never activated), ends it in one transaction and mails the activation link.
- ⚠ **No sign-in is refused for an unproven address** (the coordinator's ruling): 81 of production's 94 active people
  sign in with an `admin` or `legacy` password at one (store staff). Never add such a refusal.
- ⚠ **An invitation pinned to an address nothing proved is accepted only with a code mailed to it** (mend 3,
  `account.service.ts#confirmsAddressFirst`: `targetEmail` and `emailVerified` not true, WHATEVER `passwordSetBy` says).
  An account at an address proves nothing of its mailbox: "Add user" makes one at any address, then an admin's
  `PUT /user/:id { password }`, the holder's own password change, or an address change to another's make it anyone's.
  `joinOrgByInvite` mails B40's code (`member-confirmation.service.ts#mailAddressConfirmation`, `confirms: 'address'`,
  no `proposalId`) and joins nothing; `POST /invite/:code/confirm { confirmation, newPassword }` redeems it, proves the
  address by `provenByMail` (reset-grade) and only then joins (`confirmAddressByInvite`; a membership here answers the
  org session). `/auth/orgs` lists such an invitation marked `confirmAddress`; the org picker sends the person to the
  invitation page. Mend 2's refusal of a registrant (`pinnedRefused`, `invite_address_unproven`) is gone. ⚠ Mend 4:
  `/auth/orgs` lists it WITHOUT its code (`inviteId`; `POST /auth/invitations/:inviteId/mail` mails it), and
  `addExistingMember` makes no new membership for an unproven address (`invite_instead`).
- ⚠ **A one-time code is a credential, and so is an invitation's code: none is stored readable or leaves in a backup**
  (mend 3). A membership's activation code is 256 bits and stored as its SHA-256 (`Code.tokenHash`,
  `code.dao.ts#hashActivationCode`), as every `AuthToken`. `Code` and `OAuthHandoff` are operational, in no bundle
  (`backup-bundle.service.ts#OPERATIONAL_COLLECTIONS`); every invitation's code is withheld from a bundle
  (`withoutInviteCodes`), and the mail log keeps a mail's body without its one-time link (`email.service.ts`
  `logBody` / `withoutLink`; a bundle strips older rows' links, `withoutMailedLinks`). The rest are global (no `orgId`)
  or hashed. A new one-time secret is hashed AND out of bundles; `backup-identities.flow.test.ts` (probe A) holds a
  built bundle to it.
- ⚠ **No wrong code spends a link, and the throttle names the address** (mend 3): a stranger's misses never lock a
  person out of their own link. `/auth/activate` counts refusals under `activate-pair:<ip>|<link>` and `activate-ip:`
  (`login-throttle.service.ts#activationKeys`), never a key of the link alone. ⚠ It reads the lock only AFTER a code was
  refused (mend 4): a correct code always passes. `/activate/resend` is limited as `/password/forgot` is. `ACTIVATION_TOKEN_TTL_MINUTES` defaults
  to 60.
- ⚠ **The org-slug OAuth path signs in through a membership only as its person would**
  (`identity/person-admits.ts#personAdmits`, mend 2).
- ⚠ **A restore inserts a person with their credentials only from a bundle this server made**
  (`backup/restore-bounds.ts#bundleTrusted`: its SHA-256 is a `BackupRun`'s or a restore's safety bundle's). From any
  other bundle a missing person comes with no password, no provider link and `emailVerified: false`
  (`withoutCredentials`); its memberships without passwords and links, linked only to a person this restore added or
  the one this org's live membership names (`untrustedMembership`); its `UNTRUSTED_RESTORE_SKIPS` (desktop keys and
  enrolment codes, and since mend 3 its INVITATIONS with their `join.*` records) not written; its roles as they are (they
  reach only this org); a row of another org refuses it (`untrustedRefusal`). ⚠ After a total loss of the database no
  bundle is trusted (the records of what this server made went with it): the org, its data, roles and memberships come
  back, every person proves their address (a reset) to sign in, and the org invites people again. Mend 4: its
  inspection and report name the people (addresses to a system administrator only) and roles it adds (`untrustedAdmits`).
- ⚠ **Every restore gives each restored invitation a fresh random code** (mend 4, probe F, `restoredInvites`): a
  bundle's `withheld-…` stand-in opens nothing (`findByCode`), and no list shows one.
- ⚠ **An untrusted restore never changes a LIVE membership row** (mend 5, N6, `liveMembershipsKept`): such rows are left
  out, its `User` section is a merge in a replace too, and `admits.changedRoles` names the live roles it rewrites.
- ⚠ **A proven address's credentials are its person's** (mend 5, G): an admin's write of another's password or address
  asks ONE check, `identity.service.ts#adminCredentialsRefusal` (`identity_shared`, then `credentials_are_theirs` for
  `emailVerified`); the admin mails `POST /org/:orgId/user/:id/reset-link`. Else the admin of the org planted before
  the proof sets the password it ended. A new admin path that writes someone's credentials calls it.
- Mend 5: the invitation's mail asks ownership FIRST (`ownInvitation`) and counts only a sent mail, per invitation and
  person (N1); `/auth/orgs` gives an unproven holder only `{ inviteId, confirmAddress }` (N3); "Add now" for an unproven
  coworker mails a pinned invitation (N2); a proof spends IdP codes and OAuth hand-offs (N5).

## Each browser tab keeps its own org (the SPAs, Phase 3)

- ⚠ **Never read `lgr_token` / `lgr_org` yourself.** Every SPA reads and writes its session
  through `ui-shared/src/session/session.ts` (`getToken`, `getOrg`, `claims`, `setSession`,
  `logoutEverywhere`), and `unit/session-keys.test.ts` fails if any other UI source names the
  keys. A tab's session is in `sessionStorage`; `localStorage` only holds what a NEW tab starts in
  (adopted once, never read live). A tab reading localStorage directly would act in whichever
  org another tab switched to last, with a valid token: requests succeed, in the wrong org.

- **Downloads go through the session, never a plain link** (`useSessionDownload.ts`): an
  `<a href="/api/…">` carries only the session cookie (`__Host-auth`), which names the org this
  browser entered LAST, in any tab.

- ⚠ **The portal's side menu offers what `canOpenPage` lets them open** (`portalPagesFor`, #461 D10): a till-only person
  and a PIN session see Apps and nothing else. Presentation, as ever: portal routes have no guard.

- ⚠ A session issued before its membership was linked to a person carries no `iid`: it sees only
  its own org (`/auth/orgs`) and cannot switch until it signs in again. That is deliberate: such a
  token has no `tv`, so letting it mint switched sessions would bypass revocation.

## Seller and Sales Consultant (2026-11-03, FR-26, #493)

- ⚠ **FR-27 P3-6 (#529): FR-26's areas are gone** (`AREAS`, `holdsArea`, `mergeAreas`, `DEFAULT_ROLE_AREAS`, `route-permission.ts#AREA_PREFIXES`, `PageDef.area`, the `areas` claim). What they carved out is what the two built-in roles' capabilities leave out (`config/access/template-caps.ts`), and the route rules (`config/access/routes.ts`) and page rules (`PAGE_ACCESS`) refuse it as for any role. The areas live on only in `config/access/legacy.ts`, frozen for migration 0015.

- **UI.** A session without the portal (`page-registry#holdsPortal`, `PORTAL_CAPS`) has no Portal tile and lands in its first app (`portalGuard`, `landingWithoutPortal`). The Products list's export is `exportsCatalog` (`products.export`). `isTransferOnly` gives the movement form Transfer only; `writesInventory` makes Products, Categories and Warehouses read-only.

- **Migration `0014-seller-permission-sets`** seeded both system sets in every org (released; it writes through the driver). Sets have no model since P3-6, migration 0017 (#820) archives them, and 0020 (P3-9) drops them.

## One access model: Phase 0 (FR-27, #529)

- **The role decides every request** (P3-2), and since P3-6 nothing else exists to decide. A new route needs a rule in
  `config/access/routes.ts` alone.

- ⚠ **`config/access/legacy.ts` is FROZEN** (`compileLegacy`, `legacyClaimsOf`, `LEGACY_BRIDGE`): released migration
  0015 imports it. `unit/access-legacy-frozen.test.ts` pins its checksum and that nothing outside `packages/migrations/`
  (and the access files 0015 reads it through) names it. Tests name an access by capabilities, a built-in role by
  `templateGrant(key)`, or a legacy permission's old capabilities by `tests/helpers/permission-caps.ts`.

- **Nothing outside the access model decides by the legacy one** (P3-8): `unit/access-no-legacy.test.ts` fails on a
  legacy role key used as a check, `permissions` / `areas` / `role` read off a token or session, the legacy compiler,
  or a person's stored `role` outside `config/access/`, `services/biz/access/`, the migrations and the tests. A
  display-only use goes on its allow-list with why; anything that decides takes the grant (`can`, `grantOf`).

- ⚠ **Where another app's session reaches it, `services/biz/access/partition.ts#seesBills` / `seesOrders`**: the
  partition's capabilities (`bills.view`; `orders.view|browse|lookup`). FR-27 P3-6 removed their legacy branch
  (FR-26's area, under which a warehouse manager was told of the bill behind a receipt); no session took it since
  P3-2. `product-supply` and the invoice's order links read `seesOrders`.

- ⚠ Legacy grants the three together from the invoicing permissions, and an `areas` list without `purchases`
  takes `bills` away, so nobody's answer changed. A grant that reads every kind and works
  on every kind costs no query.

## One access model: Phase 1, roles (FR-27, #529)

- Built-in (`isBuiltin`, `templateKey`): the ten legacy roles. Never edited, it takes its grant from its template (`config/access/templates.ts`, the role's defaults compiled), so it follows the catalogue.

- ⚠ It reads live code (`legacyClaimsOf`, `compileLegacy`) on purpose: they are the oracle. It checks each person before it assigns them (`sameGrant`); a person it cannot match keeps no role.

- The session gets the role's grant (`user.access`, non-enumerable, never serialised), and nothing else of the legacy model (P3-5).

- ⚠ FR-27 P3-5: only the role model is written. No projection (`legacy`), no `needsRelease`, no "Role · <name>" set,
  and nothing of the legacy model on a person or an invitation (`role`, `permissions`, `permissionSetIds`,
  `assignRole`; the schemas have no defaults for them). What a role or person from before holds stays, frozen, until P3-7.

- ⚠ **FR-27 P3-9 (#529): the legacy access paths are gone, and never come back.** No schema names `User.role` /
  `permissions` / `permissionSetIds` / `legacyArchive`, `Invite.assignRole` / `legacyArchive`, or `Role.legacy` /
  `needsRelease`. Migration 0017 took the fields off every person and invitation into `legacyArchive`; 0020
  (`0020-legacy-access-archive-drop`) unsets the archive and any leftover field, and deletes the permission sets
  (`permissionsets`, `permissionsets_archive`), dropping each collection only once no other org's sets are left in
  it. A path put back reads nothing, and with a default writes the legacy model back on every save. Released
  migrations (0014, 0015, 0017, 0020) and the test factory read and write the fields through the driver. One-way: the
  only way back is the backup taken before 0020 runs (a mongodump of `users`, `invites`, `permissionsets`,
  `permissionsets_archive`), or the one taken before 0017, restored by hand. `scripts/access-model.ts --give-roles`
  (0015 for the people from before roles) is refused: there are none left to read.

- Read off the legacy role (the built-in of that key): recorded only when it grants exactly what the person's
  legacy fields do, and those are left alone. ⚠ So an org whose system set was edited changes nobody's access: that
  person gets no role yet, and their claims decide.

- **A user route names the role by `roleId` or `roleKey`** (FR-27.3, #529, the owner's answer 3): `POST`/`PUT /user`
  take `roleKey`, a built-in role's template key (`seller`, `manager`…), which is the same in every org where a role id
  is not, resolved to that org's built-in role (`role.service#namedRoleId`). An unknown key is 422 `unknown_role_key`,
  `roleId` with `roleKey` 422 `role_id_and_key`. Tests and e2e files send `roleKey`.
  - ⚠ A legacy `role` key on `POST`/`PUT /user` is refused, 422 `legacy_role_field` (#866), as invitations refuse
    `assignRole`: never converted, never dropped, alone or beside `roleId`/`roleKey`. The schema declares it
    (`t.Unknown()`) only so that it reaches the refusal. From 2026-11-18 until #866 it named the built-in role of that
    key and each use was logged at warn; that conversion, its log and `role_and_legacy` are gone.

- **How a role is named outside the roles screens** (`config/access/roles.ts#roleDisplay`: the org menu, the org picker,
  an invitation, the SUPTO operators export): a built-in role by its template key, which the SPA translates, while it
  still carries its template's name; else the role's own name, as on the Roles screen.
  - ⚠ A built-in role the org renamed shows the org's name (#529, answer 4): the key would be translated back to the
    template's name, and the org menu and the export would disagree with the Roles screen.

- ⚠ **The NRA Auditor (Read Only) role is locked like the Administrator** (#529, owner 2026-11-18): it is the audit
  profile the SUPTO documents (`docs/supto/`) describe, so no org adds to it, takes from it or renames it.
  `config/access/roles.ts#isLockedRole` (the Administrator's `all`, or the built-in role of a `LOCKED_TEMPLATE_KEYS`
  template); `role.service#updateRole` and `setRoleCapsBySystem` refuse every edit (caps, name, description, landing),
  409 `nra_auditor_role_fixed` (the Administrator keeps `administrator_role_fixed`), and a built-in is never deleted
  (`builtin_role`). The roles API sends `locked`; `RoleEditorView` shows a locked role read-only. The lock rewrites
  nothing: a role an org changed before keeps its name and capabilities (no migration). A change to its template
  changes what the SUPTO documents say it reads: update them with it.

- **A page the role does not open (FR-27.7, Phase 2) shows "Not available for your role"** (`ui-shell/NotAvailable.vue`):
  both layouts (`ModuleLayout`, the portal's `DefaultLayout`) ask `ui-shared/access/page-access#usePageAccess`, and its
  view never mounts. The page is `pageAt(path, query)`: a registry page at its own path (a list, a new-document form)
  or a portal page under Settings or Admin, never the Dashboard; any other route shows. The rule is `canOpenPage`, the
  menus' own, so an offered page always opens.

- ⚠ A module's record route is never blocked: other apps link to records (an invoice's product, a bill's receipt)
  that their people read through the feature's `lookup`, so the server decides those.

- ⚠ An org on `roles` (`rid` in the claims) whose `/auth/me` has not answered yet: a page the claims (the role's
  projection, never more than the role) do not open WAITS (`accessSettled` / `settleAccess`, one `/auth/me`), then
  decides. A failed `/auth/me` ends the wait, and the claims decide. Legacy orgs decide at once and ask nothing.

- ⚠ The ratchet, `unit/access-read-only.test.ts`: a view that shows Save, Delete or an edit pencil, or sends a
  write, must consult access (`useAccess`, `v-cap`, a `cap`, a page rule), or be on `NOT_YET`, which only shrinks.
  Every capability id a view names must be in the catalogue (an unknown one hides the control).

- **Screens** (the portal's Settings → Roles & access, `RolesView` / `RoleEditorView`; `/settings/roles`, page rule
  `roles.edit`). The editor is a level per feature, None / View / Work / Full, plus the extras beyond it
  (`config/access/levels.ts`). A level is never stored: Save sends capabilities, and the server adds the helpers their
  forms read (`withImplied`). `summarize(grant)` gives the three lines under a role, in the editor and the Users
  dialog. Users and Invites show one Role select once the org has roles, the legacy controls until then.
  ⚠ A box of the editor reads the GRANT (`can(grant, c)`, `levelOf(f, grant)`), never `selected`: an `all` role's
  `caps` hold only the owner-granted ones, so the Administrator's extras read unticked until #1242.

- ⚠ Permission sets stay reachable (the empty Roles page links there) while an org has no roles, and hold the roles'
  projections. Phase 3 removes them.

- ⚠ The legacy compiler grants it with any product read (`PRODUCT_READERS`), so nobody's answer changes. The
  legacy model cannot withhold it (`LEGACY_CANNOT_WITHHOLD`): a role without it projects as `needsRelease`.

- ⚠ A new serializer that sends a product or a stock level's cost goes through `redactProduct` /
  `redactStockCost` (a cost on a line: `redactMovementLine`).

- **Reports**: a column with `fieldGroup: 'costs'` (`ReportColumn`) is dropped by the runner, its cells and total
  with it, on screen and in the file (`withoutFieldGroups`, `meta.withheld` names the keys): valuation, stock levels,
  product ledger, stock movements, and warehouse operations' cost and profit (on the purchases side its prices too,
  which are what the goods cost). ⚠ A new report column that carries a cost says so.
  A report that is nothing but costs (`inventory-valuation`) carries `fieldGroup: 'costs'` itself: not listed, and
  404 to run, for a role without them (`canAccessReport`).

- **A report is the role's per report** (FR-34.30 to .37, #1324): its own capability (`reports-<category>.<id>`,
  `config/access/report-ids.ts`), the app, its data and its costs, by one rule (`report-caps.ts#opensReport`) that the
  server's gate and the report pages read. ⚠ A new report needs its id in `report-ids.ts` and its line in
  `REPORT_NEEDS` (`unit/access-report-types.test.ts` fails otherwise), and a NEW migration giving its capability to
  every role holding `reports.view`, as `0031-report-capabilities` did (the templates get it from `REPORT_CAPS`).
  ⚠ `reports.view` is no tick of the editor: a report or `supto.view` implies it (`withImplied`).

- ⚠ Legacy grants every level with any product read (`PRICE_LEVEL_CAPS`, `LEGACY_CANNOT_WITHHOLD`): enforced only
  on `roles`, and a role hiding one is `needsRelease`. What sells implies the selling price; what writes prices
  (price lists, bulk pricing, opening stock, `movements.create`) implies them all; `products.edit` none.

- **Templates (D-11, D-12)**: `TEMPLATE_WITHHOLDS` (Seller, Sales Consultant: the costs, Цена на едро, Цена 0) applies
  only where a role is MADE (`templateDefaults`: a new org's `seedBuiltinRoles`, stored as edited; "New role → from
  a template"). ⚠ `templateGrant` stays the legacy role's access: unedited built-ins, migration 0015 and every
  "same access" check read it, so nobody's access changes.

- **C.6 a document's stored price trail** (`priceExplanation`): `access/price-trails#withVisibleTrails` on every
  answer of the invoice and the till controllers (their `onAfterHandle`), and on the draft the two order
  conversions answer with (`lib/reservation-convert#conversionAnswer`: `/internal-orders/:id/convert`,
  `/orders/:id/convert`). ⚠ A new route that answers an invoice from any other controller says it the same way.

- **A typed line price (2026-11-12) is `sales-docs.manual-price`**: `invoicing.write` grants it, the role NAME `seller` withholds
  it (`LEGACY_ROLE_WITHHOLDS`). The forms lock the field (`PriceCombobox :typed`), and since #724 the routes hold it too
  (`services/biz/sales-lines.ts#typedPriceRefusal`: `/invoices` POST/PUT of an outgoing document, the till's sale, a
  customer order's PINNED price): without it a line price must be one the form could have given, i.e. the selling price,
  a `listPriceOptions(all)` price or the resolved one, a price the document or its related invoice already carries, one
  the client was already charged for the article, or the customer order line it converts. Else **403
  `price_not_offered`** naming the lines (translated by `receiptRefusalKey`). ⚠ Widen that list, never narrow it, when
  a form gains a new way to put a price on a line: a price the form offers and the route refuses blocks the Seller's
  sale.

- **Owner-granted capabilities** (owner, 2026-12-13; FR-13.26 P2): `config/access/catalogue.ts#OWNER_GRANTED`, today
  `backup.restore` only. ⚠ `all` does NOT hold one (`grant.ts#can`): the Administrator holds it only when the org's
  owner (the membership `Org.ownerId`) gives it, stored in `caps` beside `all: true`; an unedited built-in role keeps
  its template and adds it (`roles.ts#grantOfRole`, never `edited`). No template ships one, the editor shows it as a
  switch (never a level: `EDITOR_FEATURES` leaves it out), and `/auth/me` answers it in an Administrator's `caps`.
  `role.service`: only the owner adds or removes one, on create, update and copy (403 `owner_only_capability`); the
  owner's switch is `PUT /roles/:id { ownerCaps }`, alone in its body, allowed on the Administrator and on the owner's
  own role, never on the NRA Auditor; a script's `setRoleCapsBySystem` keeps the ones a role holds. ⚠ A new
  owner-granted capability: no `anyOf` route rule may name it (`accessRefusal` lets `all` through every rule).

- **The SPA follows the role live** (`ui-shared/access/live-grant.ts`): `/auth/me` and every sign-in answer `access`
  (`{ all, caps, role }`, null for a person with no role). `sessionViewer()` carries it as `grant`, the only grant it has
  (FR-27 P3-5: the token carries no claims, and a viewer without its grant holds nothing), so every page gate and
  `useAccess()` follow it, reactively. ⚠ A page load or a new tab learns it before the router's first decision
  (`web/src/router.ts` awaits `whenAccessSettled`, one `/auth/me`). A response whose `x-access-version` is not the one held asks `/auth/me`
  again, once (`followAccessVersion`, from `useHttpClient`). The grant belongs to one membership (`id@orgId`).

## Test copies of real orgs, and the PROD / DEV badge (2026-11-09)

- ⚠ **`Org.settings.environment` (`prod` | `dev`, unset = no badge) is not an org admin's to set.** The `PUT /org/:orgId`
  body does not list it (asserted in `org-environment.flow.test.ts`); only `org-clone.ts mark` writes it. It is also
  the guard: a copy is written ONLY into an org marked `dev` and never from one (`assertCloneAllowed`), so a sync
  pointed at the wrong slug stops with `[target_not_dev]` instead of overwriting a company's books.

- ⚠ **"A source document's id" is wider than it looks, and a copy that keeps one is a link into another tenant.** The
  rewrite also follows a whole 24-hex token INSIDE a longer string (a tag `<word>:<24-hex>`, an audit entry's text),
  and the ids it knows are every `_id` of the real org in EVERY collection with an `orgId`, the never-copied and
  operational ones (backup runs, background tasks) included: an audit entry about a backup names a record the copy
  does not hold, and that id becomes the one the copy WOULD have (it points at nothing) instead of staying a real
  org's. Both gaps shipped in the first version and were found, on 2026-11-10, only by scanning the real copies (the
  fixture had neither shape; it has both now). **`bun scripts/org-clone.ts leaks --pairs …`** is that scan:
  read-only, counts only, every collection of the database, every 24-hex window of every document (stricter than
  the rewrite's whole-token rule, so a second opinion and not a repeat), exit 1 on a hit. Run it on the real copies
  after any change to `remap.ts` or a new model with an `orgId`; the fixture cannot stand in for it.

- ⚠ **Never copied** (`policy.ts#NEVER_CLONED`, and `org-clone.flow.test.ts` makes every model with an `orgId` take a
  side): the file store (files, documents, archives, backups; owner's rule), fiscal devices and workstations, enrolled
  desktops, invites, mail logs, inboxes, credentials. A model added to the app must be listed there or in the test's
  `CARRIED`, or the test fails: copied by default would be a leak by default. An org that keeps a company's books also
  keeps them out (`policy.ts#booksParts`: the books' models, and the audit trail's accounting and payroll lines, 2026-11-29).

- **Source wins** on a document both orgs hold; a tester's edit of a copied document is overwritten at the next run,
  documents only the test org holds are never touched, a deletion in the real org is not propagated, numbering is
  `max(copy, real)`, and a unique-index clash is a counted `clash`, not a failure.
