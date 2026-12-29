---
paths:
  - "packages/services/src/biz/node/**"
  - "packages/services/src/biz/licence/**"
  - "packages/services/src/biz/idp/**"
  - "packages/services/src/biz/relay/**"
  - "packages/services/src/biz/backup/**"
  - "packages/services/src/biz/route-permission.ts"
  - "packages/services/src/biz/route-class.ts"
  - "packages/services/src/biz/identity/identity-feed.service.ts"
  - "packages/services/src/biz/identity/local-credentials.service.ts"
  - "packages/services/src/biz/crypto/ed-jws.ts"
  - "packages/api/src/auth/till.ts"
  - "packages/api/src/controllers/local-auth.controller.ts"
  - "packages/api/src/controllers/node*"
  - "packages/api/src/controllers/admin-nodes.controller.ts"
  - "packages/api/src/controllers/admin-licences.controller.ts"
  - "packages/api/src/controllers/idp.controller.ts"
  - "packages/api/src/websocket/uplink.ts"
  - "packages/web/src/modules/invoicing/pos/composables/useTillPin.ts"
  - "packages/config/src/licence-keys.json"
  - "packages/db/src/models/{server-node,node-presence,node-state,local-credential,org-licence,licence-grace,outbox,node-enrollment}.model.ts"
  - "packages/server/src/{register,uplink,licence,node_key,node_token,ingress}.rs"
  - "packages/db/src/home/node-state.ts"
  - "packages/desktop/src-tauri/src/web.rs"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: A master's link services and local features

Part of [`nodes.md`](../nodes.md), the rule of its area: masters registered with global, node tokens and revocation, the uplink and clone check, licences, mail and VAT relays through lgrai.app, Sign in with LGR, the identity feed, till PINs, a master's own backups
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## A master's own backups (2026-10-25, FR-20.21, plan step P1-9)

- ⚠ A format of its own, so a reader that only knows `-1` (paths under `docs/`) refuses it
  rather than putting files where they never lived.

- The restore anchors at whichever root the header names, and never writes into `backups/`:
  a crafted entry there could otherwise overwrite the bundles a later restore needs.
  `restoreTarget` judges every path, on the RESOLVED form (`./backups/x` passed a check of
  the raw string, and on Windows so did `Backups/x` and `backups./x`).

- ⚠ **Read sidecar lines through `splitLines`, never `chunk.toString()` per chunk.** A chunk
  boundary inside a Cyrillic character turned it into U+FFFD, and the restore wrote the file
  under a name nothing points at: 3 of 3000 `фактура-*.pdf` paths on a real zstd stream (16 KB
  and 8 KB chunks). The checksum covers the content, not the name, so nothing said so.

- ⚠ A location that is not there is a `failed` destination, never a failed run, and it is
  never created: a "copy" made on the master's own disk would be no copy at all.

- ⚠ **And on a master, a location on the disk the uploads are on is `failed` too**
  (`localDisk.sameAsData`, `stat().dev`; the volume on Windows). On Linux an unplugged drive
  leaves its mount point behind, an empty folder on the system disk, and "is it there?" passed
  it: the copy landed beside the database, read back fine and said `reached` every night.
  Tests whose folders all share one disk stand a second disk in through that seam (`freshLocal`).

- ⚠ The region alone proves little: `us-east-1` is SigV4's default answer.

- ⚠ **The cloud is told, not stopped.** FR-20.97 binds its copies too (§2.8). Enforcing it the
  day this deployed would have stopped production's off-site backups until someone attested a
  region, which is the owner's decision. It logs a warning once a process.

## Till PINs on a master (2026-10-25, FR-20.40, plan step P1-5)

- **Where.** Only a paired desktop on the LAN ingress (`x-lgr-source: lan` plus its token: the
  desktop's org is the org signed in to), or the console. ⚠ Never the tunnel. `frontSource` is the
  supervisor's stamp, and a master with no front offers no PIN at all.

- **Stored** in `local_credentials` (`identityId`, `kind`, argon2id `verifier`, `tvAtSet`): node
  state, no `orgId`, never in a bundle. ⚠ Never on `Identity`, which travels in every bundle of
  the person's orgs.

- **Backs off, never locks** (trap 32): 3 free tries, then 1 s doubling to 60 s, per person
  (persisted) and per desktop (in memory). During the wait the answer is 429 with `Retry-After`,
  and the PIN is not checked. Every attempt costs one argon2 verify, decoy included, as `login()`
  does.

- ⚠ **A PIN session (`amr: ['pin']`, 12 h) reaches the till only** (`pinScopeRefusal`, first in
  `accessRefusal`, so the Administrator too): the POS routes, the shell's `me`/`logout`, and the PIN pad
  itself (the next operator signs in over the last one's session). Inside them the role still
  counts, so a manager's PIN authorises a storno. A new route the POS terminal calls must be added
  to `PIN_SCOPE_ORG`, or a till breaks on it. ⚠ Keep `/auth/switch` out: it would mint a FULL
  session from a PIN session.

- ⚠ Those calls use plain `fetch` (`web/src/modules/invoicing/pos/composables/useTillPin.ts`), never the shared
  HTTP client. They run with no session, or with the last operator's, and the client's 401
  recovery would sign the tab out or send it to the portal.

- ⚠ **A master's PASSWORD sign-in backs off too.** There the password is the person's local
  credential, so `/auth/login`'s S-08 throttle uses the PIN's curve once a counter reaches its
  limit, never the cloud's 15-minute lock. A lock would let anyone at a till lock the admin out
  for an outage. Password-reset requests still lock: that only stops a mail flood. The cloud is
  unchanged.

## Masters registered with global (2026-10-25, FR-20.2, plan step P2-1)

- ⚠ **Every node route is 404 on a master**, and `NODE_TOKEN_SECRET` is required in production on
  global only. It is sealed in `lgr-secret` (lgr-deploy 7d7d29a). Without it global refuses to
  start.

- ⚠ **Revocation is per org.** `POST /org/:orgId/nodes/:id/revoke` takes only that org off. The node
  is revoked with its last org (an ephemeral one is deleted), and each step is conditional on the
  row as read.

- ⚠ **`GLOBAL_STATE_WRITES` (route-class.ts) is the home gate's one exception**: routes under
  `/org/:orgId/` that write global's registry, never org data, so they work while the org's home is
  the master being revoked. The models carry no tenant plugin. They are node state, never bundled.

- Reusable keys for the field lanes need `Org.settings.node.ephemeralKeysEnabled`. Their nodes are
  reaped after 24 h of silence (`NODE_REAPER_INTERVAL_MS`, 0 in tests), and never a permanent node.

- Its key is `keys/node.key`: DPAPI at machine scope on Windows, a `0600` file elsewhere.
  ⚠ A key that does not open is a refusal, never a new key, since a new key would leave the master
  registered with one it no longer holds.

## The uplink, global's side (2026-10-25, FR-20.52, plan step P2-2a)

- ⚠ **`node_presence` (unique per node and channel) is the clone check.**

- ⚠ 4403 stops the uplink until the master registers again. It never stops the shop: the
  supervisor and the API keep running.

- Global keeps it sanitised on `ServerNode.health`. ⚠ Only known fields, bounded, with undefined
  dropped: a Mixed field would store each undefined as null. At most one per 20 s.

- ⚠ `ServerNode.cloneAlarm` is a single nested subdocument with `default: undefined`. As a nested
  path holding an array it defaulted to `{bootNonces: []}` on every node, and every hello read as an
  alarm.

## Licences on a master (2026-10-25, FR-20.55, plan step P2-3b)

- The keys a master accepts are `packages/config/src/licence-keys.json`, read by the API AND the
  supervisor (`include_str!`). ⚠ A production master accepts those and nothing else; outside
  production a process also accepts the key it signs with (`allowInDevelopment`).

- ⚠ **A session still opens** (FR-23, owner 2026-11-01). Where LGR prints, a payment on a document
  needs a session, so refusing one refused the payment the gate promises to leave alone. The sale is
  what stops: `/transaction` answers 402 in a session opened on or after `restrictedFrom`, and one
  opened before keeps selling (`licenceGate`'s `started`). A receipt for a document started since is
  refused too (`prepareReceipt`): only a debit note can be one, and its lines are whatever it was given.

- ⚠ **The auth plugins never read a body** for this: naming `body` in a shared Elysia hook makes
  every route parse its body, and the Stripe webhook needs its raw one. `POST /invoices`, which
  decides on its body (credit notes go through), asks `licenceGate` in its handler.

- `OrgLicence` is NODE STATE (`home/node-state.ts`): never in an org's bundle.

## The grace mail (2026-12-20, FR-20.55, B38, #1107)

- lgrai.app mails a linked server's org admins once a day in the licence's 30 days of grace
  (`grace-mail.service.ts#graceMailTick`, scheduler `licence-grace-mail`, global only); never a server. The days are the
  banner's (`graceMailDue` runs `licenceStatus`), from 09:00 on the org's clock. The date is the later of what global
  last signed for the org (`LicenceGrace.paidThrough`, written by `issueLicences`) and what it is entitled to now.

- ⚠ **Whose: orgs whose HOME is a server** (`org_homes.home` = a `ServerNode._id`, of ANY status: a revoked server
  keeps running on its licence), never the orgs on a node's `orgIds`, which outlive a move back to global. The mail
  names only that home server. ⚠ A server linked once and air-gapped (offline for good) since KEEPS its `ServerNode`,
  so its orgs are still mailed; only a server that never linked (a licence file from the start) has none, and its
  orgs get nothing.

- ⚠ **A timeout is not a refusal**: the day is given back only when every send got an HTTP status refusing it
  (`SendEmailResult.httpStatus`). A network error or the 60-second timeout settles the day `unclear` (not resent), and
  an error after a send was attempted settles the day, never gives it back. The claim's `at` is the moment of the
  claim (`clock()`), never the tick's start: a tick slowed by sends would leave later claims already stale.

- ⚠ **The mail says the last PAID day** (`grace-mail.ts#lastPaidDay`: the day before the first day of grace, in the
  org's zone), never "paid through" a date that is already a day of grace.

- **Known limits.** (1) At Control the admins are what the home server last sent (#1445, below): an admin made or
  removed while it is offline is not in it until it links again. (2) An org with no time zone is read as Sofia
  (`zoneOrBulgarian`), while the server's banner reads the server machine's zone: the two can disagree by a day at the
  edges. (3) `LicenceGrace.paidThrough` is what global SIGNED, recorded at signing: a licence the server never received
  still moves the date, and an org last signed before B38 has no row (no mail until it is signed again or is entitled).
  (4) Paid again while the server stays offline: no mail goes, yet the server, which has not received the new licence,
  still counts its grace down. It cannot know the org paid (#1455): a server learns a licence only over its link or
  from a licence file, and linked it receives the new one within minutes. So no "paid, link it" state: the banner's
  words cover both (`licence.grace`: renewed on lgrai.app AND received by the server; "Renewed already? Link this
  server"), as do `licence.restricted`, the till's 402 (`licenceRefusal`) and the mail's `receive` line. ⚠ Never
  write "renew on lgrai.app" alone where a server's licence runs out: an admin who just paid is told to pay again.

- ⚠ **An overtaken send is not sent twice** (#1447). The claim names its owner (`claim.by`, a random id): before each
  send one conditional write, matched by it, refreshes `claim.at` and records the address (`$addToSet: claim.sent`);
  no match, and the loop stops and settles nothing (the takeover does). So a live sender never goes stale however
  slow its list, and a takeover (which keeps `claim.sent`) sends only to the addresses no claim recorded; it lists
  them in `lastMail` as `earlierClaim` (and `unclear`: they may have gone). ⚠ Every write after the claim is matched
  by it AND checks `matchedCount` (#1455): the final settle and the give-back too. A process taken over during its
  LAST send finds nothing to match; it logs that and counts nothing, never "sent" of a day the row calls `unclear`.
  The record comes BEFORE the send: a
  process killed between the two leaves that ONE admin without the day's mail, never with two, and a send stalled past
  the 30 minutes has recorded its address, so the takeover skips it. Never move the record after the send.

- ⚠ **The pay link names the org** (#1447): `/settings/billing?orgId=<id>` (`graceMailPayUrl`). Stripe acts on the
  tab's current org, so without it an admin of several orgs paid for whichever the tab was in. The web app's router
  follows it first (`web/src/modules/portal/follow-org-link.ts`, the decision in `ui-shared/session/org-link.ts`):
  the tab moves into the org only for an Administrator of it (`/auth/orgs`' `administrator`, the role's `all` in the
  membership's OWN org (#1455), never its name); anyone else stays and the billing page says why, one warning per
  reason (`?orgLink=<reason>`, `settings.orgLinkRefused.*`). Never `?org=`: that is the old dev
  handoff's, which a return path drops, so a sign-in would lose it.

- ⚠ **Whose addresses, by the home server's link level** (#1445). Full: global's `User` rows (`administratorFilter`),
  which the mirror keeps current. Any other level (Control, the default): the list the home server sends over its
  uplink (`LicenceGrace.fromHome`: the identity ids of its active Administrators, resolved through global's `Identity`,
  active ones only), read only while its `nodeId` is the org's home. No list (a server before #1445, or not linked
  since), or one naming nobody lgrai.app can mail: the org's billing contact (`stripe.service.ts#billingContactEmail`,
  10 s, no retry; a failed lookup gives the day back; none settles `no_administrators`). `lastMail.source` says which
  (`users`, `server_list`, `billing_contact`), and the mail to a billing contact says it is one. The mail's language,
  zone and name are the ones the server sent, when it did: global's `Org` is as old as the move too. A list older than
  `GRACE_LIST_STALE_DAYS` (7) still counts, and the sys-admins' licences page flags it (`graceMailViews`).

- ⚠ **Identity ids only cross, never anything else of a person** (#1445). The API's account
  (`node/master-health.ts#orgAdminsOf`) reads only `orgId` and `identityId` of the people; the supervisor rebuilds each
  entry field by field (`uplink.rs#org_admins_of`: ObjectIds only, 50 an org, 100 orgs); global keeps an entry only for
  an org on the node's `orgIds` AND homed on it, and only ids of existing identities (`grace-admins.ts#recordHomeFacts`),
  on the org's `LicenceGrace` row, never in `ServerNode.health` (`sanitizeHealth` drops it). A field added to an entry
  needs the same care: `master-health.flow`, `node-uplink.flow` and `uplink.rs` scan for `@` and names.

- ⚠ **Only the org's own people are mailed** (#1456 mend 1). A server names identity ids; global keeps one only when it
  sanctions that person as one of the org's, by the SAME rule as the mirror's apply (`apply.ts#membership`, FR-20.63),
  shared in `replication/sanctioned.ts`: global's own `User {orgId, identityId}` (the move's copy), or a join it
  recorded (`Invite {orgId, 'join.identityId'}` in a sanctioning state, `sanctioningJoin`: B29). Anyone else is dropped,
  logged as a count, never the ids; a list that keeps nobody goes to the billing contact, as no list does. Without this
  a server could make lgrai.app mail ANY person it knows an identity id of. Change the rule there, never a copy here.
- **Why the server's org NAME is taken here, when B29 takes none of a server's words** (`invite-relay.service.ts`:
  "no word of its own" in an invitation, whose reader is a stranger to the org). The grace mail's readers are bounded
  to the org's own people (above) or its billing contact, who know the org by the name it gave itself on its home, and
  global's `Org` row is as old as the move: the newer name is the truer one, and it can mislead no outsider. It is kept
  only in its shape (trimmed, 200 characters) and escaped in the mail, like the language and zone.

- The supervisor sends `orgAdmins` in a session's first health frame, then when it changes and once an hour
  (`uplink.rs#OrgAdminsSent`). A frame without it (an older server, or the API not answering within 2 s) leaves the
  last list as it was; a cloud before #1445 ignores the field. ⚠ **It fails alone** (mend 1): `masterHealth` catches
  `orgAdminsOf`'s failure and leaves the field out, so the frame keeps `lastBackupAt`, `fenced` and `outboxQueued`,
  which raise the alarms (`master-health.flow`).
- The licences page (`LicencesView.vue`) names the last mail's status in the operator's language
  (`adminLicences.graceStatus`), and never says "no admins from its server yet" of an org at Full
  (`GraceMailView.full`): none is awaited there.

- ⚠ **The org's `LicenceGrace` row (`_id` = the org's id) is the day's lock**: one conditional write claims the
  org-local day (`mailedDay` not that day, and no claim of that day younger than 30 minutes), so two processes, or one
  after a restart, never mail a day twice. A claim a dead process left is taken over after 30 minutes; a day every
  send of which the provider refused is given back for the next tick; a day with no admin or no mail key is settled
  without mail (`lastMail.reason`).

- ⚠ **The grace mail writes none of the org's data**: the org's home is a server. No `EmailLog` row (`log: false`); the
  row's `lastMail` is the trace. ⚠ `LicenceGrace` is class `N` (node-local): that is what keeps it out of a move's
  bundle (`move-bundle.ts` takes `R` and `S`, and its `orgPath: '_id'` would name the org's row). A backup bundle
  takes only models with an `orgId` path, of which it has none.

## Mail through lgrai.app (2026-10-25, FR-20.59/86, plan step P2-6)

- On a master `sendEmail` QUEUES (`Outbox`, node state) and answers `{ok: true, queued: true}`.
  ⚠ Callers must say "queued", never "sent": the invoice email route answers 202, the digest run
  says `queued`, and an invoice's `emailedTo` changes only when the mail has gone.
- ⚠ A mail given the same `outboxId` again is queued once; only an item that `failed` is queued again, under that id and
  to the recipient of now (#1684, `files/backup.md`, One mail for one backup).
- ⚠ **Whatever lgrai.app mails for a server asks `relayEnabled(node, orgId, 'mail')`** (FR-20.132, #1674), the invitations of
  `invite-relay.service.ts` too, which have a route of their own. Off, a newcomer's invitation is still recorded, not
  mailed, and answered with its link and `mailReason: 'relay_disabled'`: never refuse it, since mail is off by default at
  Control and an invitation is the only way such a server gets a new person. A member's (B40) is refused `relay_disabled`.
- ⚠ `mail` in that answer stays `sent` or `not_sent`: a server in the field shows no line for a third word. Why goes beside it.

## A VAT number through lgrai.app (2026-12-08, FR-20.59/86, B37)

- ⚠ Only a link at Full carries a lookup, and both sides check it: the server reads its level from
  the supervisor's `status.json` and asks nothing below Full, and lgrai.app refuses a server whose
  link is not at Full (403 `relay_disabled`) before it looks anything up.
- ⚠ A failed call of the service (401, 403, 429, any 5xx, a call that throws) is unavailable, 503
  `lookup_unavailable`, never "not found".
- ⚠ A Bulgarian number never goes to lgrai.app: the server sends only what `takesEuCheck` takes,
  and lgrai.app refuses the rest (422 `not_eu_vat`).
- ⚠ The server holds no key and no address of the service: `VERIFYVAT_TOKEN` and `VERIFYVAT_URL`
  are lgrai.app's, and the route answers the lookup's fields by name (`relayedCompany`), nothing of
  its configuration.
- ⚠ The route never answers 404 of its own: a 404 tells the server that lgrai.app is older
  (`cloud_too_old`).

## Sign in with LGR (2026-10-25, FR-20.39, plan step P2-4)

- ⚠ The identity keys are not the licence keys, and the JWS types differ (`lgr-idp+jws`): an
  assertion can never pass for a licence. Both use `services/biz/crypto/ed-jws.ts`.

- ⚠ **On the setup console, lgrai.app's redirect back is a cross-site navigation, and the console's
  `SameSite=Strict` session does not come with one.** Until 2026-11-23, Cancel and Continue both landed
  on 403 "Setup needs its link", and a reload did not help because the browser keeps the cross-site
  start. Only a test that presses the button in a real browser could see it: the HTTP-level checks
  carry the cookie themselves. The console now answers that one request, a cookieless
  `GET /auth/idp/callback` whose Fetch Metadata says `cross-site`, `navigate` and `document`, with
  `IDP_RETURN_PAGE` (`ingress.rs`). That page requests the same address again from the console's own
  origin, and that request needs the cookie like any other, so nothing without the session reaches
  the API. ⚠ Never fix it with `SameSite=Lax`: then any other site's top-level GET carries the setup
  session. The desktop is not affected, because its shell takes the flow over with `lgr://login`
  (`web.rs`, `finish_master_idp`).

## The identity feed (2026-10-25, FR-20.43/44, plan step P2-5)

- ⚠ The payload is email, names, `tokenVersion` and active, nothing else (FR-20.44). A new field
  there needs the same care: `identity-feed.flow` scans for hash and token shapes.

- `NodeState` (`node_state`): a master's own small records by name. No `orgId`, so never bundled.

## A PIN set at a server goes up (2026-12-21, FR-20.40, B39, #1108)

- ⚠ **A PIN set at a linked server goes UP sealed, never as the PIN or a verifier in the clear** (criterion 23):
  `onprem-credentials.service.ts#credentialUpPass`, run by the identity feed's tick before the credential feed, seals
  each to lgrai.app's seal key (`cloudSealKey`, derived from its identity key) and binds it to the server and every
  clear field of its item (`upAad`, apart from the feed's `credentialAad`). The server takes that key only from a
  statement an identity key built into its package signed for it (`CLOUD_SEAL_TYPE`, `cloudSealOf`): a
  TLS-inspecting proxy that answers with a key of its own gets `bad_seal`, and nothing goes up.
- ⚠ **Only a PIN goes up.** A local password on a linked server is lgrai.app's to set, and only its feed writes one:
  no route at the server sets one, the round sends none, and lgrai.app refuses one sent up (`password_from_cloud`).
- lgrai.app keeps it as its account page keeps one (`OnpremCredential`, one per org of the person on the server: the
  person's credential, node state, never the org's data), only from the org's HOME server (`org_not_on_node`), for an
  active person with an active membership (`not_a_member`, ONE answer for an unknown person and a non-member: it says
  nothing of who exists), at the person's current `tokenVersion` (`stale`), and only an argon2id verifier within
  bounds (`not_a_verifier`). The credential feed then delivers it to every server of the org, so a replacement server
  receives it.
- ⚠ **ONE register per PERSON, with no topology** (mend 3, ruling 1; mend 4, ruling 1). lgrai.app keeps a credential
  per ORG row, a server ONE per person and kind, whichever org delivered it; a person may sit in orgs on several servers,
  and one org may be on two active servers during a replacement. So the register is EVERY server-relevant row of the
  person and kind: the row of every org a server node holds (`ServerNode.orgIds`, ANY status) or whose home is a server
  node (`OrgHome.home` not `global`, any state), plus the org of the act (`onprem-pin-register.ts#personPinState`). A PIN
  from a server is taken only when its shifted time is newer than the register's newest `removedAt`, and than its newest
  live `setAt` that the SENDING server's feed delivers live (a tie goes to the removal; a live tie to the one held).
  ⚠ **A removal takes EVERY live row of the person and kind**, an org no server holds today included (mend 5, ruling 1,
  P13b; `every`): from a server (`removeOne`, up to its bound plus the PIN it names) and on the account page
  (`removeFromRegister`, no org filter). Such a row is still the person's PIN, and its org comes back to a server (a
  move, a server registered again), whose feed delivered the removed PIN back to the till. ⚠ **So only a server the
  person is TIED to removes** (mend 6, ruling 1, rv6): the person holds a membership, in ANY state, of the very org the
  item NAMES (`receiveOne`: `User.exists({ identityId, orgId: it.org })` before `removeOne`, else `not_a_member`, the
  same answer), an org already checked as on the server and homed there. Without it any server removed a stranger's PIN
  in every org by naming them; an ended membership counts, so the person still removes at the till as it ends. ⚠ Never
  "a member of any org the server LISTS" (mend 7, ruling 1, rv7 G1): an org still listed but no longer homed there
  (moved back to lgrai.app, to another server, a move in flight) tied a person who was never a member of an org the
  server is home of. "A removal wins" reads `removedAt` over `every` as well (`register.removed`, mend 6, ruling 3): a removal
  whose rows are all of orgs no server holds still beats an older PIN sent up. A set on the account page writes its org's row, dated after the person's newest act of any row
  (`max(now, newest + 1 ms)`). ⚠ Never read the register as "the org and the orgs sharing a server
  with it": mend 3 did, and the fourth review's P11 (S1 {A, B}, S2 {B, C}) removed for A left C's row, which S2's feed
  delivered back. Patching one order at a time is what four reviews blocked on: a test plays every order
  (`pin-register-orders.flow.test.ts`, below). A set is per org, a removal per person: a removal at one server's till
  removes the person's PIN on every server, and so the account card has ONE Remove per kind, below the orgs, saying before
  and after that it acts on every server (mend 6, ruling 2; a Remove beside an org read as that org's). ⚠ `kept_newer` (for a PIN or a removal) counts only a newer row the
  sending server's feed DELIVERS LIVE: ONE predicate, `feedDeliversLive`, which the feed (`credentialChangesFor`) seals
  by too (the server holds the org, the person is active with an active membership of it, `tvAtSet` is their
  `tokenVersion`). Change it there, never copy it. The answer promises that the feed brings that PIN and the server's
  own yields to it: counted for another server's org (mend 4, found by the order test), the server's PIN stayed there
  with no row on lgrai.app and outlived the person's removal; counted for a row the feed delivers DEAD (an ended
  membership, a moved version: mend 5, ruling 3, P15), the server's PIN yielded to nothing and was lost. ⚠ The upsert's
  duplicate key (the org's row is newer, or a write landed since the read) answers the same way (mend 6, ruling 4): a
  removal at or after the PIN `removed`, a newer row `kept_newer` only by `feedDeliversLive`, a dead row is replaced as
  read, and anything else `raced`, which the server sends again next round. Known limit: the person and their
  memberships are read once per item, so a change in the milliseconds before the write is judged as read.
- ⚠ **The newest act wins, and a removal wins a tie.** A removal goes up with the time it was made at the server
  (`UpRemoval.at`; mend 2), and its `removedAt` is never before the `setAt` of the PIN it removed: a PIN item at or
  before a `removedAt` is refused (`removed`; the upsert's filter is `removedAt: { $lt: at }`), so the PIN sent again
  (an answer lost, a replay) never brings it back (mend 1).
- ⚠ **A removal NAMES the PIN it removes** (mend 3, ruling 2): its item carries the removed PIN's `setAt`
  (`pinSetAt`, and `pinClock: 'lgrai'` when that time is lgrai.app's own: a delivered PIN, or one whose `at` was
  adopted). lgrai.app removes every live row of the register with `setAt <= max(shifted at, pinSetAt on its own clock,
  or shifted pinSetAt + UP_DEADLINE_MS)`, and every row that IS that PIN (`srcSetAt`, the time a server sent a PIN it
  took, kept on the tombstone), whatever the transit and the clocks did (the third review's P9, and a clock set right
  between the set and the removal). The tombstone names the PIN, so it sent again, or arriving after its removal, is
  refused. On the server, a `removed` answer for any org of a PIN wins over an org that took it. ⚠ On `removed` the server DELETES its PIN (only as read),
  ends its PIN families and says `removed_on_lgrai` on the card, with no PIN there (`value.removedThere` in
  `credential-up`, forgotten by `setPin` and `removePin`): the person removed it on lgrai.app after setting it here
  (mend 2, ruling 3).
- ⚠ **One PIN per person per server** (mend 2, ruling 1): a server keeps one credential of a person per kind, whichever
  org delivered it, so `removeOnpremCredential` removes the person's row of every other org too. Removing only the
  org's own row lets the daily full pass deliver the PIN back through another org's row. Mend 3 made this one rule for
  every decision, and mend 4 the person's whole register (above).
- ⚠ **Clock skew, both ways** (mend 2, ruling 2): `POST /node/v1/credentials` carries the server's `now` as the request
  leaves. lgrai.app measures the offset, refuses the round whole beyond `UP_CLOCK_SKEW_MS` (5 min) either way (409
  `clock_skew`, `skew: 'ahead' | 'behind'`; the card says `clock_ahead` / `clock_behind`, the PINs stay pending and go
  up once the clock is right), and otherwise shifts each item's `setAt` by it, never past its own now; an item still
  more than 5 minutes past its now once shifted is refused alone (`future_set_at`, `clock_ahead`). Each result carries
  the `at` it keeps, and the server makes that the PIN's `setAt` before it marks `upAt` (taken only within 5 minutes of
  `setAt`, either way), so the feed delivers back the very PIN held (mend 1). A `kept_newer` answer (lgrai.app holds a
  newer PIN) says `cloud_newer` on the card (`pinCloudOf`); the feed then brings that one: mend 3, the PIN yields to
  any PIN or tombstone lgrai.app delivers, and the round forgets the feed's cursor.
- ⚠ **A removal is dated no later than lgrai.app's now plus 5 minutes, and is CLAMPED there, never refused** (mend 4,
  ruling 3, P12; mend 5, ruling 2, P14): `removeOne` clamps its `bound`, and removes every live row up to it. A removal
  naming a PIN a year ahead set the register's newest act a year ahead (P12); refused whole instead (`future_set_at`,
  mend 4), the server settled its tombstone and the PIN lgrai.app held before (one the removed PIN had replaced at that
  till) was delivered back and worked there again (P14). A SET dated ahead is unchanged: a PIN more than 5 minutes past
  lgrai.app's now once shifted is refused `future_set_at`, works at its server only, and its card says `clock_ahead`.
  The clamp dates the person's next act after it: for up to those 5 minutes a PIN set at a server yields to a set on
  the account page made after the removal (known, accepted).
- ⚠ **An up round's answer never touches a TOMBSTONE** (mend 4, ruling 2, P10): the `taken` / `held` write, the
  `removed` delete and the dead mark all ask `removedAt: { $exists: false }`. A PIN removed here while its request was on
  the way keeps its own `setAt`, the one its queued removal names and `settleRemovals` matches; rewritten to `at`, the
  tombstone outlived its removal and held back every newer PIN lgrai.app delivered.
- A move's preflight counts a removed credential (its tombstone) as none (`move.service.ts#credentialsMissing`).
- Known limit (mend 3, ruling 4): the offset lgrai.app measures includes the request's one-way delay, at most its 20 s
  deadline (`UP_DEADLINE_MS`), so a server's act counts up to that much later than it was: within 20 s an older server
  PIN may beat a newer one set on lgrai.app (the third review's P8). No NTP is built; the bound is the deadline.
- ⚠ **The cloud's half is rolled before a server release carries the server's half.** A cloud without
  `GET /node/v1/credential-seal` and `POST /node/v1/credentials` answers 404: the server says so (`cloud_too_old`,
  logged once, and on the person's PIN card through `GET /auth/local/pin`'s `cloud`), and the PIN works on the server
  meanwhile. Neither route answers 404 of its own.
- A PIN set at the server goes up until lgrai.app answers for it (`LocalCredential.upAt` is its `setAt`; a PIN set
  before B39 has none, so it goes up once). One that did not open there goes again next round; one refused for good
  keeps `upRefused`, and a dead one (its person's version moved) is set aside unsent. The feed's delivery of the same
  PIN back (same `setAt`, version and verifier) makes it `source: 'lgrai'` and keeps its failure streak
  (`applyCredentialChanges`); one PIN for two orgs is held whatever `forOrgId` says when its verifier is the same, so
  the daily full pass keeps its streak (mend 1).
- ⚠ **A PIN removed at a linked server ALWAYS goes up as a removal** (`sealed: null`, kept in `NodeState`
  `credential-up` until answered), whether or not lgrai.app is known to hold it: an answer lost on the way leaves no
  `upAt` (mend 1). The queue keeps ONE entry per person, the newest PIN's, with no cap that drops one (`queueRemoval`,
  one pipeline update; mend 2, ruling 5). Removals go first in the request, so a PIN set after one is judged after it.
- ⚠ **Until answered, the PIN stays a TOMBSTONE** (mend 3): `LocalCredential.removedAt`, `holdUntil` (its PIN's time
  or its own, whichever is later, plus 5 min 20 s), no verifier; every reader of a PIN asks `removedAt: { $exists:
  false }`. The tombstone and the queue entry are written in ONE transaction (`removePin`), and leave in one
  (`settleRemovals`, as read). `applyCredentialChanges` holds back a delivered PIN at or before `holdUntil`; ⚠ its write's
  FILTER is the person's row as read (a fresh `_id` when none was), so a removal made between its read and its write
  matches nothing and is not undone: no second read (mend 3, ruling 6). A pass that held an item back forgets its cursor
  when it ends, and so does a round answered `kept_newer`: the next pass delivers it, not the daily one (ruling 3).
- ⚠ **A PIN set here that lgrai.app has not judged is not replaced** by one delivered within 5 min 20 s of it (two
  clocks): the up round, which runs first, decides (not while it says `cloud_too_old` or `bad_seal`). A delivered
  tombstone takes away the org's delivered PIN, a PIN set here whose adopted `at` is the tombstone's `setAt`, and one
  answered `kept_newer`.
- **Every order is tested** (mend 3, ruling 5; mend 4, ruling 4): `pin-register-orders.flow.test.ts` plays every order
  of a PIN set at a server, one set on lgrai.app, a removal at each, the up round (its answer lost or not) and a feed
  pass, in three worlds: one server with two orgs; two servers sharing an org (S1 {A, B}, S2 {B, C}, the clocks off
  opposite ways); and the password kind. Events are 40 s apart but for one 15 s gap that goes round (the removal's bound
  and the tombstone's hold are reached), the server's clock 0 or 2 minutes either way, a 10 s transit. After EVERY event
  it asserts that a place a removal (the newest act) has reached never has a working credential again; after the link
  settles, that the newest act wins at every till it reaches and on lgrai.app. Within the documented limit (a server's
  act less than the transit plus the deadline before lgrai.app's newest) either act may win, and the judge allows both.
  A change to which act wins runs it, and `LGR_PIN_ORDERS=all` once (the whole product of clocks and lost answers).
  ⚠ The orders do not decide `kept_newer`'s scope (the newest act wins with it too wide or too narrow): a targeted test
  in the same file does (mend 5, ruling 4), and `onprem-credentials.flow` holds a removal answered `kept_newer`.
- The register lives in `onprem-pin-register.ts` (`personPinState`, `removeFromRegister`, `removeOne`, `feedDeliversLive`), split from
  `onprem-credentials.service.ts` (the 1 000-line ratchet).
- No rate limit on `POST /node/v1/credentials`, as on the other node routes: a node token is the gate, and a page is
  at most 500 items (400 sent).
- Known limit: a PIN lgrai.app refuses for good (a person it does not know, a membership it does not hold) stays on
  its server until set again, and the card says `refused`.
