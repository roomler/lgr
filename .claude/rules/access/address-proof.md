---
paths:
  - "packages/services/src/biz/identity/**"
  - "packages/services/src/biz/auth.service.ts"
  - "packages/services/src/biz/oauth.service.ts"
  - "packages/services/src/biz/login-throttle.service.ts"
  - "packages/services/src/biz/idp/**"
  - "packages/services/src/biz/backup/**"
  - "packages/api/src/controllers/auth.controller.ts"
  - "packages/api/src/controllers/user.controller.ts"
  - "packages/api/src/controllers/invite.controller.ts"
  - "packages/db/src/models/auth-token.model.ts"
  - "packages/web/src/modules/portal/views/account/**"
  - "packages/tests/src/integration/*address*"
---

# Rules and traps: Access: people, orgs, sessions, roles: A proof or a change of an address

Part of [`access.md`](../access.md), the rule of its area: a proof or a change of a person's address (`addressTurns`), activation, reset and invitation codes, codes as credentials, restores of people, a proven address's credentials, a person's change of their own address, the reset-link, "Add now" and IdP code limits, the code an on-prem credential takes without a password
The #1411 section stands here as it stood in [`access.md`](../access.md) until #1426 moved it whole, to keep that file under its size. Why each one exists: [`docs/history/access.md`](../../../docs/history/access.md).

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

## A person changes their own address by a code mailed to the new one (#1426, #1430)

- ⚠ **A person's own address changes only by a code mailed to the NEW address** (`identity/address-change.service.ts`):
  `POST /auth/email { email, currentPassword }` mails it, `POST /auth/email/confirm { code, oldCode, newPassword }`
  changes the address and proves it in ONE transaction by `addressTurns` `change` then `mail` (reset-grade: the password
  chosen there becomes the account's only one, and every provider link, session, on-prem credential and open link ends;
  the route signs the confirming browser in again, and the old address is told, with no undo link). On a linked master
  both steps answer `edit_on_lgrai`.
- ⚠ **A session alone never changes what recovers the account** (#1430 F1): the users form never changes the admin's
  OWN address or password, proven or not (409 `change_on_account`); the account page asks the current password, and a
  wrong one counts under the password change's own sign-in key (`#password`). A new route that writes one's own
  password, address or a credential that recovers the account asks the current password (the till PIN does; an on-prem
  credential does whenever the person has a password).
- ⚠ **A stolen password does not move the address** (#1430 F4): the request also mails a code to the CURRENT address
  (it names the new one and says to reset the password if it was not them), and the confirmation needs both
  (`oldCodeHash`; a token without it moves nothing). Known limit: a proven person who lost their old mailbox cannot
  move it themselves; an LGR operator does.
- ⚠ **So only a proven current address and a password of the person's own may ask** (#1430 mend 2, B1, B2): else 409
  `confirm_current_address` (unproven: most store staff) or 403 `own_password_required` (`passwordSetBy` not `self`),
  before anything is mailed; the confirmation reads both again, in the transaction too. The account page says why and
  offers the reset link to the current address (`POST /auth/password/forgot`), which proves it and makes the password
  theirs; then the two codes apply. Never let the new address's code alone move an unproven address: whoever knew the
  password (a thief, or the administrator who set it) moved the account to their mailbox for good, and every reset
  with it. The users form still changes an unproven address of someone else's.
- ⚠ **A new address that is someone else's is answered exactly as a free one, at the request and at every code after
  it** (#1430 F2): its token is written OPEN under the hash of a code drawn and dropped, never mailed, so a wrong code is
  counted and refused as for a free one; its mail says the address is taken and holds no code. Never write it spent,
  never answer `email_taken` at the request; the confirmation answers it only for an address taken after a code went.
- ⚠ **A pending change is bound to the person's version, not to a session** (#1430 F3; mend 2, N1): the token keeps the
  asking session's `tv`; the confirmation needs its own session's `tv`, the token's and the person's `tokenVersion` to
  be one, the last read again in the transaction. Another session of the person at that version confirms too (review
  2's P4b); only a move of the version ends a request (and is read live: another pod's minute of `identityStillValid`
  cache honours an ended session). A session without `tv` asks nothing (`session_ended`); a missing `tv` is never read
  as 0. `setOwnPassword` and every `addressTurns` (in
  `endCredentialsOf`, any kind) end open `email_change` tokens: a reset ends a request a thief made.
- ⚠ **The confirmation route never answers a failure after the change committed** (#1430 F8): the membership is read
  before it, and after the commit a session it cannot give this browser answers 200 `signInAgain`. Both steps take an
  org session only (mend 2, N2): they are no identity route, and the account page offers them only in an org.
- The notice to the old address after the change sends the person to LGR support, never to the organisation's
  administrator, who may not change a proven address (`credentials_are_theirs`; #1430 mend 2).
- The codes are B40's kind: 8 characters, HMACs under a label of their own (`lgr-email-change/1`; the old address's
  apart), 15 minutes, five tries for the pair, only the newest open, bound to the person, the new address (`email`) and
  the address held when asked (`fromEmail`). A global `AuthToken`, so in no bundle; in no answer and no log
  (`log: false`). Limited per person (`email-change:<person>`, five, counting only requests that proved the password),
  per new address AND person (`email-change-addr:<address>|<person>`, three), and per client (`email-change-ip:<ip>`).
  ⚠ Never a key of the address alone: a stranger then blocked its owner's move to it (#1430 F5).
- ⚠ **An administrator's reset links are limited per org and address, under a per-address ceiling**
  (`login-throttle.service.ts#adminResetKeys`: `reset-admin:<org>|<address>`, three; `reset-admin-addr:<address>`,
  `ADMIN_RESETS_PER_ADDRESS`), never by a key of the address alone: one org's administrator then spent every other org's
  links for a person they share. "Add now"'s mail (`account.service.ts#inviteToConfirm`) likewise: `add-now:<invite>|<actor>`
  (three) and `add-now-org:<org>|<address>` (five) under `add-now-addr:<address>` (twenty: one org alone never reaches
  it, #1430 F6), read before anything is made and counted only for a mail that went out (429 `invite_mail_limit`).
- ⚠ **An IdP code carries the agreeing session's `tv`, and the redemption refuses it once the person's `tokenVersion`
  moved** (`idp.service.ts#redeem`; a code without one is refused, and a session without one stores none, #1430 F7): a
  session that a password change, a turn of the address or a change of role ended is still honoured for up to a minute
  (`identityStillValid`'s cache), and a code it issued must not outlive that.
- ⚠ **A password a person sets is written only on the person as the caller read them** (#1430 mend 3, F-1):
  `account.service.ts#setOwnPassword` takes the filter of what was read (a reset: the address its link went to; a
  change: the password hash it proved), in ONE conditional update, in one transaction with the refresh families, the
  memberships' copies and the open `email_change` tokens; else it writes nothing, and a reset answers `reset_invalid`,
  a change `session_ended`. A write by id after a read lands on whatever the account became during the hash (review
  3's R4: a reset link of the OLD address, used while the move confirmed, set the old mailbox reader's password on the
  moved account). A link without its address sets nothing. A new path that writes a credential by id filters on what
  it read.
- The notice to the old address and the account page name `support@lgrai.app` (`LGR_SUPPORT`), and the notice says
  whoever moved it could read that mailbox (mend 3, F-2, F-3). `confirm_current_address` points to the org's
  administrator only while the person works in ONE org, to `support@lgrai.app` for two or more (an administrator of
  one is refused `identity_shared`); its `details.orgs` is the person's own count (F-4). ⚠ An address in a
  `vue-i18n` message is written `support{'@'}lgrai.app`: a bare `@` starts a linked message.

## An on-prem credential without a password takes a mailed code (#1444)

- ⚠ **A person with no password proves an on-prem credential with a code mailed to their PROVEN address, never with a
  session alone** (#1444, `identity/onprem-code.service.ts`): a provider-only person's stolen session otherwise set a
  lasting way into the org's server. `POST /auth/onprem/code` mails it (409 `confirm_current_address` for an unproven
  address, before anything is mailed; 409 `password_proves` for a person with a password, whose password proves it),
  and `PUT /auth/onprem/:org/:kind { secret, code }` redeems it after every other check, so a refused PIN spends no
  code. The code is B40's kind: 8 characters, an HMAC under `lgr-onprem-credential/1`, 15 minutes, five tries
  (`code_attempts`), only the newest open, three a person in 15 minutes (`code_limit`), bound to the person, the
  address and their `tokenVersion`; an `AuthToken` of purpose `onprem_credential`, in no answer and no log
  (`log: false`). A new route that sets a credential of the person's from a session asks the password, or this code.
- The code is for ONE credential (mend 1): `POST /auth/onprem/code { org, kind }` (404 `not_a_member` for an org not the
  person's) mails it naming the org and what it sets ("a local password", "a PIN for the till"; en, bg, de, mk), and it
  sets only that (`AuthToken.onpremFor`, `<orgId>|<kind>`; a code mailed for another is `code_spent`, another org of the
  person on the same server included: a test fails without the org in the key, mend 2). A mail that names nothing lets
  a person approve what they did not mean.
