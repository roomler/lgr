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

## Parts

Each sub-area's rules are in a part of their own, so a session loads the sub-area it works on and not the whole area. A part loads by itself when a session reads or edits a file it names, inside the folder the session started in. **Working anywhere else (another worktree), read the part before you change its sub-area.**

| Part | What is in it | Loads with |
|---|---|---|
| [`access/address-proof.md`](access/address-proof.md) | a proof or a change of a person's address (`addressTurns`), activation, reset and invitation codes, codes as credentials, restores of people, a proven address's credentials, a person's change of their own address, the reset-link, "Add now" and IdP code limits (#1411, #1426), the code an on-prem credential takes without a password (#1444) | `packages/services/src/biz/identity/**`, `packages/services/src/biz/auth.service.ts`, `packages/api/src/controllers/auth.controller.ts`, … (12 in all) |
| [`access/linked-member-invitations.md`](access/linked-member-invitations.md) | a member a linked server made before invitations (B40): its invitation under the membership's id, its acceptance, confirmation and join, its renewal (#1412), and each invitation named on the wire (`offerId`, `replacesOfferId`, #1464, #1484) | `packages/services/src/biz/relay/invite-*`, `packages/services/src/biz/identity/member-*`, `packages/db/src/models/invite.model.ts`, … (12 in all) |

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
  their own email or password there (their address: `POST /auth/email`, #1426, in
  [`access/address-proof.md`](access/address-proof.md)).

- **Backups carry the people.** Each org bundle has an `Identity` section with the persons its
  users point at, password hash included (`backup-bundle.service.ts#PEOPLE_MODEL`). ⚠ A restore
  only ever INSERTS a missing person. It never updates, deletes or remaps one, in either mode,
  because the person is shared with other orgs and the live row holds the current password and
  `tokenVersion`. A rollback removes only the people that restore added.

- ⚠ **`PUT /user` writes the role, the person and the membership in one transaction** (#1832). A new field of a person or a
  role is written inside it (`planAdminIdentityEdit().write`, `writeRoleChange`), and what cannot be undone (a session
  forgotten, a mail, the trail) waits for the commit.

- ⚠ **Whatever takes an active Administrator away asks `role.service#assertNotLastAdministrator` inside its own transaction** (#1835):
  another role, switched off, deleted, and any new way. It writes the Administrator role's row (`adminChanges`), so two at once
  meet there. Asked before the transaction alone, each still sees the other, and the organisation is left with none.

- ⚠ **What switches a member off or on is told from the row read inside the transaction**, and a field the form sends back as it
  was read is not written (`unchangedPersonFields`, #1835): else a save under way puts back a name the person changed meanwhile. A form that stood open still does.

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

## Each browser tab keeps its own org (the SPAs, Phase 3)

- ⚠ **Never read `lgr_token` / `lgr_org` yourself.** Every SPA reads and writes its session
  through `ui-shared/src/session/session.ts` (`getToken`, `getOrg`, `claims`, `setSession`,
  `logoutEverywhere`), and `unit/session-keys.test.ts` fails if any other UI source names the
  keys. A tab's session is in `sessionStorage`; `localStorage` only holds what a NEW tab starts in
  (adopted once, never read live). A tab reading localStorage directly would act in whichever
  org another tab switched to last, with a valid token: requests succeed, in the wrong org.

- ⚠ **A link may name its org** (`?orgId=<id>`, #1447), on the pages `ui-shared/session/org-link.ts#ORG_LINK_PAGES`
  lists (billing only: the grace mail's pay link). The router follows it before any page: it moves the tab into that
  org only when `/auth/orgs` says `administrator` there (the role's `all`, never `role`, which is display only);
  anyone else stays, and the page says why (`?orgLink=<reason>`, one warning per reason, #1455). ⚠ `administrator`
  counts a role only in the membership's own org (`administratorMembers` reads `Role {_id, orgId, all}`, as
  `administratorFilter` does, #1455): a `roleId` naming another org's Administrator role is no Administrator. Never `?org=`: the old dev handoff's, which
  `safeReturnPath` drops, so a sign-in would lose the link.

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

## A role that could not be read (2026-12-25, #1628)

- ⚠ **A role read has three outcomes: a role, no role (403 `no_role`), and not read (503 `role_check_unavailable`).**
  `access/live.ts` throws `RoleCheckUnavailableError` for the third, where the role is ASKED for: reading `user.access`
  throws, so the guard, `can`, `grantOf` and `/auth/me` answer 503 with no line of their own, and a door that asks for no
  role (a sign-out) stays open. Never catch a role read into null, false or "no": `mayAssign` is the yes-or-no of
  `assertAssignable`, and a socket sends the code and closes.
- ⚠ **Ask for the role before the step that cannot be undone** (a refresh token traded, a password, an address, a name):
  a 503 after it says "try again" for something that is done.
- ⚠ **A new membership is written WITH its role** (`startingRoleFields`), and that role is read (`startingRoleOf`) before
  anything else is written: an invitation accepted, confirmed, registered by or signed in by a provider, a user an admin
  makes. What fails after the join is never "try again" (asked again it is `already_member`): `enterJoined` signs the
  person in as themselves, and they pick the org.
- A till's own row not read is `desktop_check_unavailable`, a server's `server_check_unavailable` (uplink close 4503):
  never `unauthenticated`, 4401 or 4403, on which each gives up or signs in anew. A master's LAN gate says it too.
- ⚠ **In the SPA only a refusal (a 4xx but 401, 408 and 429) of `/auth/me` settles the grant** (`live-grant.ts`). A 5xx, a
  gateway's too, a 401 the tab stays signed in after, or no answer leaves it unknown, and it is asked again by itself, quietly, at most 6 s apart.
- ⚠ **Every page of an org waits until the grant is known** (`usePageAccess`), one no rule covers too, but a route marked
  `meta.public` or `meta.person`. What runs outside a page asks for itself: a guard `accessSettled()` before it moves a
  person, what a layout loads once `untilAccessSettled()` (`whenAccessSettled` waits for one answer, which may be none).
- **A role, a person and a membership are remembered for 60 s, whatever the clock is set to**: `utils/moment.ts` takes the
  greater age of the steady clock and the wall clock. ⚠ The steady clock does not count sleep on Linux; the wall clock does.
  Only a machine that slept AND had its clock set back by as long serves an older entry.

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
