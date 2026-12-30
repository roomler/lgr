# History: Access: people, orgs, sessions, roles

What was built in this area, release by release: multi-org sign-in, each tab its own org, OAuth, FR-27 roles and areas, test copies of orgs.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/access.md`](../../.claude/rules/access.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## People and their orgs (multi-org sign-in, 2026-10)

A person is an **`Identity`** (global: email, password, OAuth links); each org's `User` is their
**membership** there (`identityId`). A session is still ORG-SCOPED (`tokenize()` of one membership),
so the tenant guard and every permission check are unchanged. Plan:
`~/.claude/plans/scalable-seeking-summit.md`; model page `docs/models/core/identity.md`.
- **Login** (`POST /api/auth/login`): `username` takes a username or an email. Without `orgSlug` it
  names a person and lands in the org this browser was last in (`preferredOrgId`), their last org,
  or their only one; otherwise it answers `needsOrgChoice` with an **identity-only token** (no
  `id`/`orgId`) that reaches only `services/biz/identity-routes.ts` (`GET /auth/orgs`,
  `POST /auth/switch`). A username several people use is **409 `ambiguous_login`**. `orgSlug`
  keeps the legacy one-org path that scripts, skills and the old UI use.
- ⚠ A linked membership signs in with its **person's** password, never its legacy per-org
  `User.password` copy.
- `iid`/`tv` on a session tie it to the person: a password change bumps `tokenVersion` and every
  session they hold stops working (`liveSessionUser`, cached a minute per process).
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
- Seed credentials: `admin@acme.com` / `test123` (org-less `admin` is ambiguous between acme-corp
  and beta-inc, by design), or `acme-corp` / `admin` / `test123` on the org path.
  `multi@lgr.test` / `test123` works in both demo orgs.
- **The person's own account** (`services/biz/identity/account.service.ts`):
  - `POST /auth/password`: change it, proving the current one;
  - `PUT /auth/profile`: their name, on every membership homed here; no session ends;
  - `POST /auth/password/forgot` + `/reset`: by email. The token is stored only as a SHA-256 in
    `auth_tokens` and rides in the link's fragment;
  - `POST /auth/orgs`: found an org;
  - `POST /invite/:code/accept`: join one.
  The last two need a credential the person OWNS (rule 3, `own_password_required`): a password
  set by an admin or carried over by the migration must be changed first, while provider-only
  sign-in passes.
- **Backups carry the people.** Each org bundle has an `Identity` section with the persons its
  users point at, password hash included (`backup-bundle.service.ts#PEOPLE_MODEL`). ⚠ A restore
  only ever INSERTS a missing person. It never updates, deletes or remaps one, in either mode,
  because the person is shared with other orgs and the live row holds the current password and
  `tokenVersion`. A rollback removes only the people that restore added.

## Each browser tab keeps its own org (the SPAs, Phase 3)

- ⚠ **Never read `lgr_token` / `lgr_org` yourself.** Every SPA reads and writes its session
  through `ui-shared/src/session/session.ts` (`getToken`, `getOrg`, `claims`, `setSession`,
  `logoutEverywhere`), and `unit/session-keys.test.ts` fails if any other UI source names the
  keys. A tab's session is in `sessionStorage`; `localStorage` only holds what a NEW tab starts in
  (adopted once, never read live). A tab reading localStorage directly would act in whichever
  org another tab switched to last, with a valid token: requests succeed, in the wrong org.
- **Switching** (`ui-shell/OrgSwitcher.vue`, `ui-shared/session/useOrgSession.ts`) moves THIS tab
  only: `POST /auth/switch`, then a full reload into the other org. It is refused while the tab
  holds something a reload would orphan (`session/switch-guards.ts`: a POS sale, a bridged fiscal
  printer) and asks first over unsaved form edits.
- **Downloads go through the session, never a plain link** (`useSessionDownload.ts`): an
  `<a href="/api/…">` carries only the session cookie (`__Host-auth`), which names the org this
  browser entered LAST, in any tab.
- **A 401 signs out this tab only**; a sign-out signs out every tab of the same person
  (BroadcastChannel). An identity-only session (no org chosen yet) may use only `/orgs`.
- ⚠ **The portal's side menu offers what `canOpenPage` lets them open** (`portalPagesFor`, #461 D10): a till-only person
  and a PIN session see Apps and nothing else. Presentation, as ever: portal routes have no guard.
- Portal pages: `/auth/login` (no org field until asked for), `/orgs` (picker), `/account`,
  `/auth/forgot-password`, `/auth/reset-password#token=…`. The OAuth callback redirects to
  `/auth/login?error=<code>`, and the page translates only codes it knows.
- ⚠ A session issued before its membership was linked to a person carries no `iid`: it sees only
  its own org (`/auth/orgs`) and cannot switch until it signs in again. That is deliberate: such a
  token has no `tv`, so letting it mint switched sessions would bypass revocation.

## OAuth Social Login

OAuth controller at `/api/oauth/:provider` supports Google, Facebook, GitHub, LinkedIn, Microsoft.

**Flow**: `GET /api/oauth/:provider` (optionally `?org_slug=xxx` for the one-org path, `?prefer=<orgId>` for where to land) → redirect to provider → callback at `/api/oauth/callback/:provider` → find the person → handoff cookie → `/auth/oauth-callback` (an org session, or the org picker). Which buttons the login page shows comes from `GET /api/oauth/providers`.

**Callback URLs** (register in provider apps):
```
http://localhost:4001/api/oauth/callback/google
http://localhost:4001/api/oauth/callback/facebook
http://localhost:4001/api/oauth/callback/github
http://localhost:4001/api/oauth/callback/linkedin
http://localhost:4001/api/oauth/callback/microsoft
```

**Env vars**: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `FACEBOOK_CLIENT_ID`, `FACEBOOK_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `OAUTH_BASE_URL`, `OAUTH_FRONTEND_URL`. Production values live on mars at `gjovanov@mars:/home/gjovanov/.lgr.oauth`.

OAuth users have `oauthProviders[]` on User model and `password` is optional (OAuth-only users have no password).

## NRA Auditor Role

Role `nra_auditor` — read-only access for Bulgarian tax inspectors: `accounting.read`, `trade.read`, `erp.read`, `admin.audit`. Can view all sales data, audit logs, and SUPTO exports. Cannot create/modify/delete.

## User Model Extensions (SUPTO)

- `middleName` — Bulgarian three-part names (from identity document)
- `operatorCode` — 4-digit fiscal operator code (unique per org, atomic assignment, included in JWT)
- `position` — job title
- `roleHistory[]` — `{ roleId, roleName, startDate, endDate, assignedBy, assignedAt }` for audit trail (entries from
  before FR-27 P3-5 name the legacy key, `role`)

## Seller and Sales Consultant (2026-11-03, FR-26, #493)

Spec: `docs/fr/FR-26-seller-and-sales-consultant-roles.md`. Roles `seller` („Продавач") and `sales_consultant` („Търговски консултант"): invoicing, the till, inventory read and transfers, and nothing of Orders (the Sales Consultant keeps them), bills, payments, prices, stock control, the catalog's export or the Portal.
- ⚠ **FR-27 P3-6 (#529): FR-26's areas are gone** (`AREAS`, `holdsArea`, `mergeAreas`, `DEFAULT_ROLE_AREAS`, `route-permission.ts#AREA_PREFIXES`, `PageDef.area`, the `areas` claim). What they carved out is what the two built-in roles' capabilities leave out (`config/access/template-caps.ts`), and the route rules (`config/access/routes.ts`) and page rules (`PAGE_ACCESS`) refuse it as for any role. The areas live on only in `config/access/legacy.ts`, frozen for migration 0015.
- **Server.** What no prefix can say is the controllers', by capability: an incoming document under `/invoices` is 404 by id and absent from the list, summary, exports, ledger and aging (`bills.view`, FR-27.6 partitions, below); an invoice adds or changes no order link (`orders.*`); `product-supply` names no order (`seesOrders`). A movement write takes `movements.create` or `movements.create:transfer`, and the controller holds a transfer-only caller to transfers with both warehouses (`movement.controller#transferRefusal`).
- **UI.** A session without the portal (`page-registry#holdsPortal`, `PORTAL_CAPS`) has no Portal tile and lands in its first app (`portalGuard`, `landingWithoutPortal`). The Products list's export is `exportsCatalog` (`products.export`). `isTransferOnly` gives the movement form Transfer only; `writesInventory` makes Products, Categories and Warehouses read-only.
- **Migration `0014-seller-permission-sets`** seeded both system sets in every org (released; it writes through the driver). Sets have no model since P3-6, migration 0017 (#820) archives them, and 0020 (P3-9) drops them.

## One access model: Phase 0 (FR-27, #529)

Spec and catalogue: `docs/fr/FR-27-one-access-model.md` (Appendix A is `config/src/access` as a table). A person
gets a **grant**: everything (`{ all: true }`) or a set of **capabilities** `feature.action` (`movements.create:transfer`).
- **`config/src/access`** (`config/access`, import-pure):
  - `catalogue.ts`: every feature and its actions. `CapabilityId` is typed from it.
  - `routes.ts`: what each org route needs, by exact key then the longest prefix, as `anyOf | self | member`.
  - `pages.ts`: which capabilities open each page, keyed by page-registry id.
  - `legacy.ts`: `compileLegacy(claims)`, today's token (role, permissions, areas) as a grant. `LEGACY_BRIDGE` maps permissions, `LEGACY_ROLE_CAPS` maps the role names the controllers check, `AREA_OF` maps FR-26's areas.
  - Actions: `view` opens a feature's page, `browse` opens it for another app's role, `lookup` reads its records without the page.
- **Server.** `services/biz/access/evaluate.ts`:
  - `accessRefusal(user, method, route)`, with the PIN scope first, unchanged;
  - `can(user, cap)`, which controllers move onto slice by slice (Phase 0 PRs 2–5);
  - `grantOf(user)`, memoised per claims.
- **The role decides every request** (P3-2), and since P3-6 nothing else exists to decide: the legacy route rules,
  `permissionRefusal`, `legacyCanOpenPage`, the areas, `ownRecordsOnly`/`scopedRepos`, `FISCAL_ADMIN_ROLES`, permission
  sets (model, controller, service, seed) and shadow mode (`shadow.ts`, `AccessShadowDiff`, the differential test) are
  deleted. A new route needs a rule in `config/access/routes.ts` alone.
  - ⚠ **`config/access/legacy.ts` is FROZEN** (`compileLegacy`, `legacyClaimsOf`, `LEGACY_BRIDGE`): released migration
    0015 imports it. `unit/access-legacy-frozen.test.ts` pins its checksum and that nothing outside `packages/migrations/`
    (and the access files 0015 reads it through) names it. Tests name an access by capabilities, a built-in role by
    `templateGrant(key)`, or a legacy permission's old capabilities by `tests/helpers/permission-caps.ts`.
  - `DEFAULT_ROLE_PERMISSIONS` stays in `config/constants`, frozen: legacy.ts and the templates' `legacy` claims (0015)
    read it, and test fixtures. Nothing decides by it.
  - `scripts/access-model.ts` lists who has no role and gives the people from before roles theirs (`--give-roles`,
    0015's own `up`); `--set`/`--report` are refused. `Org.settings.access.model` is read by nothing.
- **Client.** `ui-shared/access/useAccess` gives `can()` and `canOpen()` on the same grant, compiled from the tab's token as `sessionViewer` reads it.
- **#493 items 2–5 ride on it (FR-27 D-8): capabilities, not areas.** A session whose claim carries an `areas` list, the Seller and the Sales Consultant, does not get these (`legacy.ts#NOT_WITH_AN_AREAS_LIST`):
  - `sales-docs.totals` and `bills.totals`: the strip, and `GET invoices/summary`, which answers 403 `capability_required`;
  - `sales-docs.import`: the invoices list's Import button, and (Phase 2) the import itself: `doc-import`'s
    `targetRefusal` answers 403 `capability_required` for a sales invoice or a cash sale without it;
  - `org.switch`: `OrgSwitcher` shows the org read-only, and `/orgs` redirects inside an org.
  - Such a session lands on Products where it can open them (`landingWithoutPortal`).
- **Partitions (FR-27.6, Phase 2): sales documents, proforma and bills share `/invoices`** (`config/access/partition.ts`).
  `kindOfDocument`: incoming is `bills`, an outgoing `proforma` is `proforma`, the rest `sales-docs`. A role reads the
  kinds whose `view` it holds (`readsKind`) and writes those whose `create`/`edit` it holds (`writesKind`; deleting
  takes the kind's `delete`).
  - `invoice.controller`: by id, another kind is 404 (as an unknown id) and a kind it only reads is 403
    `capability_required`; the list adds `partitionFilter(grant)` (`{ direction }` or an `$or`); the summary covers
    `readableDirection`; a create of a kind it does not make is refused before anything is written. The exports,
    contact ledger and card, aging, stats, movements' bill links read `seesBills` and the import's bill target
    `bills.create`, where they read the `purchases` area.
  - ⚠ **Where another app's session reaches it, `services/biz/access/partition.ts#seesBills` / `seesOrders`**: the
    partition's capabilities (`bills.view`; `orders.view|browse|lookup`). FR-27 P3-6 removed their legacy branch
    (FR-26's area, under which a warehouse manager was told of the bill behind a receipt); no session took it since
    P3-2. `product-supply` and the invoice's order links read `seesOrders`.
  - Route rules: `invoices` reads take any kind's `view`, writes any kind's work; the controller does the rest.
  - ⚠ Legacy grants the three together from the invoicing permissions, and an `areas` list without `purchases`
    takes `bills` away, so nobody's answer changed. A grant that reads every kind and works
    on every kind costs no query.

## One access model: Phase 1, roles (FR-27, #529)

- **`Role`** (`db/models/role.model.ts`, class R): one per person per org (`User.roleId`).
  - Built-in (`isBuiltin`, `templateKey`): the ten legacy roles. Never edited, it takes its grant from its template (`config/access/templates.ts`, the role's defaults compiled), so it follows the catalogue.
  - Imported (`legacyKey`): migration 0015's. `all`: the Administrator. `legacy`: the role key, permissions and areas a release that reads no roles serves.
  - `grantOfRole` (`config/access/roles.ts`) resolves it. An id the catalogue does not know grants nothing (`unknownCaps` lists it).
- **`legacyClaimsOf(user, sets)`** (`config/access/legacy.ts`) is what `tokenize()` reads: one function, so the migration reads a person as their token does.
- **Migration `0015-roles-from-sets`** gives every person one role with exactly their token's access (`bun run migrate --dry-run` is §4's dry run).
  - Their role's defaults, or an `admin`: the built-in role. Anything else: an imported role per distinct access, named after their sets ("A + B", told apart by the role where two accesses share it) or "Role + extras".
  - ⚠ It reads live code (`legacyClaimsOf`, `compileLegacy`) on purpose: they are the oracle. It checks each person before it assigns them (`sameGrant`); a person it cannot match keeps no role.
  - Nothing reads `roleId` until an org's access model is `roles`.
- **An org on `roles`** (`scripts/access-model.ts --set roles`; refused while anyone has no role):
  - Both auth plugins call `attachAccess` (`services/biz/access/live.ts`). It reads the person's role live, membership and role each cached 60 s per process (`forgetMember`, `forgetRole` in the writing process), through the driver, not the models: the query budgets count only a request's own queries.
  - The session gets the role's grant (`user.access`, non-enumerable, never serialised), and nothing else of the legacy model (P3-5).
  - Responses carry `x-access-version: <roleId>:<version>`.
  - `decideAccess` decides by the evaluator. (Shadow mode, which counted where the legacy rules differed, is gone: P3-6.)
  - Sign-in issues `rid`/`rv`, and answers the grant (`access`, as `/auth/me`; `live.ts#accessAnswerFor`).
  - A person with no role keeps their token's claims. Back to `legacy` at any time.
- **Roles API** (`portal-api/.../role.controller.ts`; `GET/POST /roles`, `GET/PUT/DELETE /roles/:id`; a person's role through `PUT /user/:id` `roleId`).
  - Every write goes through `services/biz/access/role.service.ts`, which holds FR-27.8: managing takes `roles.edit`; not your own role, nor your own assignment; nothing beyond the actor's grant; `*` and `roles.*` an Administrator's only; the Administrator role is fixed; the last active Administrator keeps it and stays active; roles are the org's own; everything audited with caps before and after.
  - ⚠ FR-27 P3-5: only the role model is written. No projection (`legacy`), no `needsRelease`, no "Role · <name>" set,
    and nothing of the legacy model on a person or an invitation (`role`, `permissions`, `permissionSetIds`,
    `assignRole`; the schemas have no defaults for them). What a role or person from before holds stays, frozen, until P3-7.
  - On the legacy model, an assignment or a role edit ends the affected people's sessions; on `roles` it is live.
  - `scripts/restore-administrator.ts --org --user [--execute]` gives a locked-out org its Administrator back, audited.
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
- **A person's first role** (`startingRoleOf` / `giveStartingRole`): a new org's founder (`provisionNewOrg` seeds the
  ten built-ins, `seedBuiltinRoles`), an invite accepted, a member an admin creates.
  - Chosen: a role named (`assignRoleId` on the invite, `roleId` on the create), or, when neither a role nor a legacy
    role is named, the org's default (`Org.settings.access.defaultRoleId`, `PUT /roles/default`; an invite resolves it
    when it is made). Written as an assignment: `roleId` and a role history entry (id and name).
  - Read off the legacy role (the built-in of that key): recorded only when it grants exactly what the person's
    legacy fields do, and those are left alone. ⚠ So an org whose system set was edited changes nobody's access: that
    person gets no role yet, and their claims decide.
- **A user route names the role by `roleId` or `roleKey`** (FR-27.3, #529, the owner's answer 3): `POST`/`PUT /user`
  take `roleKey`, a built-in role's template key (`seller`, `manager`…), which is the same in every org where a role id
  is not, resolved to that org's built-in role (`role.service#namedRoleId`). An unknown key is 422 `unknown_role_key`,
  `roleId` with `roleKey` 422 `role_id_and_key`, either with the legacy `role` 422 `role_and_legacy`. Tests and e2e
  files send `roleKey`.
  - A legacy `role` key on `POST`/`PUT /user` was still the built-in role of that key from 2026-11-18, and every use
    was logged at warn (`legacy role field on a user route`: the route, the org and the key, never the person), so
    that release's logs would show whether anything besides our tests still sent it.
  - #866 then refused it, 422 `legacy_role_field`, as invitations refuse `assignRole`, alone or beside
    `roleId`/`roleKey`. The conversion, its warn log and `role_and_legacy` went; `legacy-not-written`,
    `roles-onboarding`, `seller-roles` and `user-role-key` assert the 422. It was held until the production logs over
    several days showed no legacy-`role` warning other than our own tests.
- **How a role is named outside the roles screens** (`config/access/roles.ts#roleDisplay`: the org menu, the org picker,
  an invitation, the SUPTO operators export): a built-in role by its template key, which the SPA translates, while it
  still carries its template's name; else the role's own name, as on the Roles screen.
  - ⚠ A built-in role the org renamed shows the org's name (#529, answer 4): the key would be translated back to the
    template's name, and the org menu and the export would disagree with the Roles screen.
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
- **Generic read-only (FR-27.7)**: a role that reads a feature and does not work on it is offered no New, Save or
  Delete. `v-cap="'contacts.delete'"` (or a list: any one) hides a control (`ui-shared/access/v-cap.ts`, registered
  by `registerPlugins`; `data-cap`, and `data-cap-hidden` while hidden; it follows the live grant). A form's action
  and a row action take `cap` (`EntityFormShell`, `RowActionsMenu`): a hidden Save takes Ctrl+S with it.
  `CreateButton` shows itself only for a form the role opens (`opensTarget`), or for a dialog its `cap`.
  - ⚠ The ratchet, `unit/access-read-only.test.ts`: a view that shows Save, Delete or an edit pencil, or sends a
    write, must consult access (`useAccess`, `v-cap`, a `cap`, a page rule), or be on `NOT_YET`, which only shrinks.
    Every capability id a view names must be in the catalogue (an unknown one hides the control).
  - Keep a record's pencil when it is the only way to READ the record (a dialog): gate the dialog's Save instead.
  - The Files app reads with `files.view` and changes documents with `files.manage` (`file.controller#writeGate`:
    upload, OCR, book, undo, reconcile, delete, pack and unpack); analyses and the snapshot diff are reads. Legacy
    grants both with `admin.settings`.
- **Role tools (FR-27.9)**, import-pure in `config/access/compare.ts`, on the roles screens: "Who can…" (`whoCan` over
  `ASKABLE_CAPABILITIES`, with the people count), "Compare" (`compareGrants`: each feature's level per role and the
  capabilities one holds the other does not) and the editor's preview (`pagesOpenedBy`: the pages the role as it
  stands opens, by app). All from the grants and page rules the server and the menus decide by; nothing is stored.
- **A role's start page (FR-27.4)**: `Role.landing`, a page id the role opens (`role.service#cleanLanding`: 422
  `landing_unknown` / `landing_not_open`; capabilities that stop opening it drop it). A change bumps the role's
  version, and `/auth/me` answers it as `access.landing`. `startPage(who)`: the landing, else the Dashboard, else
  (no portal) `landingWithoutPortal`, which prefers a landing outside the portal. The first Dashboard of a
  membership in a tab goes there (`useRoleLanding`, once, `sessionStorage` `lgr_landed`), and "Not available" offers it.
- **Screens** (`portal-ui` Settings → Roles & access, `RolesView` / `RoleEditorView`; `/settings/roles`, page rule
  `roles.edit`). The editor is a level per feature, None / View / Work / Full, plus the extras beyond it
  (`config/access/levels.ts`). A level is never stored: Save sends capabilities, and the server adds the helpers their
  forms read (`withImplied`). `summarize(grant)` gives the three lines under a role, in the editor and the Users
  dialog. Users and Invites show one Role select once the org has roles, the legacy controls until then.
  - ⚠ Permission sets stay reachable (the empty Roles page links there) while an org has no roles, and hold the roles'
    projections. Phase 3 removes them.
- **Field groups (FR-27.6, Phase 2): `products.costs`** (`config/access/fields.ts`, "Cost figures" in the editor).
  `purchasePrice`, `standardCost`, the „Доставна цена" slot (drawn as „Цена с ТО"), every slot's `percent` (a margin gives the cost back)
  and a stock level's `avgCost` are ABSENT from the JSON for a role without it: the product list (`products` and
  `items`), by id, create, quick create, update, `/pricing/options`, `/warehouse/stock-level`; `/warehouse/cost-layer`
  answers 403 `capability_required`. A write by such a role keeps the stored costs (`keepStoredCosts`: the cost slot
  goes back first, margins by name, duplicates dropped).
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
- **Price levels (FR-27.11, owner 2026-11-10; D-5 revised, D-11 to D-13)**: a role carries the prices it may see.
  `products.price:selling`, a level per `PRICE_TIERS` slot but „Доставна цена" (`products.price:wholesale`,
  `products.price:0` … `:10`, found by name, spaces ignored: `capOfTier`), and `products.price:other` (an org's own tier
  names, the legacy tag and contact prices); „Доставна цена", `percent` and every cost stay `products.costs`.
  `config/access/fields.ts` is the one rule; levels are "Prices it may see" extras on the editor's Products row.
  - ⚠ Legacy grants every level with any product read (`PRICE_LEVEL_CAPS`, `LEGACY_CANNOT_WITHHOLD`): enforced only
    on `roles`, and a role hiding one is `needsRelease`. What sells implies the selling price; what writes prices
    (price lists, bulk pricing, opening stock, `movements.create`) implies them all; `products.edit` none.
  - **Templates (D-11, D-12)**: `TEMPLATE_WITHHOLDS` (Seller, Sales Consultant: the costs, Цена на едро, Цена 0) applies
    only where a role is MADE (`templateDefaults`: a new org's `seedBuiltinRoles`, stored as edited; "New role → from
    a template"). ⚠ `templateGrant` stays the legacy role's access: unedited built-ins, migration 0015 and every
    "same access" check read it, so nobody's access changes.
  - **C.1 reads**: `redactProduct` (list, by id, the pickers, create and quick replies), `redactPriceOptions` /
    `redactResolution` (`/pricing/options`, `/pricing/resolve`: the final price stays, whoever looks; a hidden winning
    level is "Customer price", a hidden losing one is not named, D-13), `redactMovementLine` (a movement's lines by id,
    the product ledger), a count's `varianceCost`, an outgoing order's `expectedUnitPrice` (the order controller's
    `onAfterHandle`), `canSeeSupplierPrices` = `bills.view` and `products.costs`.
  - **C.6 a document's stored price trail** (`priceExplanation`): `access/price-trails#withVisibleTrails` on every
    answer of the invoice and the till controllers (their `onAfterHandle`), and on the draft the two order
    conversions answer with (`lib/reservation-convert#conversionAnswer`: `/internal-orders/:id/convert`,
    `/orders/:id/convert`). ⚠ A new route that answers an invoice from any other controller says it the same way.
  - **C.2 derived**: the contact ledger's row `purchasePrice` and its profitability, the dashboard's `stock.totalValue`
    (its tile is not drawn without it).
  - **C.3 sort**: both auth plugins refuse `?sortBy=` naming a level the role lacks (`sortAccessRefusal`, 403
    `capability_required`), on every route: `tier_<slot>`, a cost by any name or path, `priceTiers.*`. The list
    composables drop such a key from an old URL (`sortKeyFromUrl`).
  - **C.4 writes**: `keepStoredPrices` (product create and update) merges `priceTiers` by slot, a hidden slot staying
    byte-identical where it stood; the server prices an inventory count itself (`inventory-count-pricing.ts`: variance
    × the stock level's `avgCost`, on save and on complete; the body's `varianceCost` is ignored); an order's save
    keeps each line's stored `expectedUnitPrice`.
  - **C.5 history**: `audit-log.service#visibleChanges` drops a change of a hidden field in both readers
    (`queryAuditLogs` `viewer`, `queryByCorrelationId`): the record history, the correlation lookup, the dashboard's
    recent activity, the Files audit.
  - **C.7 / D views**: the Products grid offers only the levels held (`useProductColumns`), the product form edits
    only those, and an open product list re-reads its rows when `x-access-version` changes.
- **A typed line price (2026-11-12) is `sales-docs.manual-price`**: `invoicing.write` grants it, the role NAME `seller` withholds
  it (`LEGACY_ROLE_WITHHOLDS`). The forms lock the field (`PriceCombobox :typed`), and since #724 the routes hold it too
  (`services/biz/sales-lines.ts#typedPriceRefusal`: `/invoices` POST/PUT of an outgoing document, the till's sale, a
  customer order's PINNED price): without it a line price must be one the form could have given, i.e. the selling price,
  a `listPriceOptions(all)` price or the resolved one, a price the document or its related invoice already carries, one
  the client was already charged for the article, or the customer order line it converts. Else **403
  `price_not_offered`** naming the lines (translated by `receiptRefusalKey`). ⚠ Widen that list, never narrow it, when
  a form gains a new way to put a price on a line: a price the form offers and the route refuses blocks the Seller's
  sale.
- **An outgoing article line's unit is its article's** (#724, `withArticleUnits`): the routes write the article's unit
  over any other, except where the stored document already holds the article at that unit. Nothing is refused; the
  importers send the article's unit already. The form locks the field (`DocumentLineTable#unitLocked`).
- **The SPA follows the role live** (`ui-shared/access/live-grant.ts`): `/auth/me` and every sign-in answer `access`
  (`{ all, caps, role }`, null for a person with no role). `sessionViewer()` carries it as `grant`, the only grant it has
  (FR-27 P3-5: the token carries no claims, and a viewer without its grant holds nothing), so every page gate and
  `useAccess()` follow it, reactively. ⚠ A page load or a new tab learns it before the router's first decision
  (`web/src/router.ts` awaits `whenAccessSettled`, one `/auth/me`). A response whose `x-access-version` is not the one held asks `/auth/me`
  again, once (`followAccessVersion`, from `useHttpClient`). The grant belongs to one membership (`id@orgId`).
- **A page whose data needs more than its app** names it: `PAGE_ACCESS[id].alsoAnyOf`, and the same in the legacy
  oracle (`PageDef.alsoNeed`, permissions), which the differential test holds equal. `/reports/aging` and
  `/reports/export` read invoices: Reports alone opened them, and their data answered 403. `startPage` picks the
  Dashboard only for a role that opens it; the Dashboard sends anyone else to their start page once the grant is known.
- **The walks (FR-27 acceptance 3, 4)**, opt-in Playwright (`--project=field-walk`, `WALK_ORG` an org on `roles`), each
  writing `test-results/*.md` before it asserts:
  - `field-walk-roles`: every built-in role over every page it opens: no 403 while it loads, no "Not available", no
    `data-cap` control the role lacks, no unmarked New / Save / Delete / Import / Export without the feature's action,
    no page error; a sample of the pages it does not open shows "Not available" or sends it away.
  - `field-walk-blank-roles`: Seller and Sales Consultant rebuilt from a blank role in the editor equal the built-ins,
    and pass FR-26 §2.1 and #493 items 1 to 5, beside a built-in user as the control.
  - Locally: an in-memory replica set, `bun run seed`, `bun run migrate`, `scripts/access-model.ts --org acme-corp --set
    roles`, a server from `packages/api` on its own port, `BASE_URL` at it.

## Test copies of real orgs, and the PROD / DEV badge (2026-11-09)

`test-regal-pz` and `test-regal-sf` are copies of `regal-pz` and `regal-sf` (data, numbering, memberships) in orgs
marked **dev**, where nothing can print a fiscal receipt, mail a customer or touch a real shelf. Skill:
**`sync-test-orgs`**; CLI `scripts/org-clone.ts`; engine `packages/services/src/biz/org-clone/` (its header lists
the rules); daily job: CronJob `lgr-org-sync` in lgr-deploy (04:30 Europe/Sofia).

- ⚠ **`Org.settings.environment` (`prod` | `dev`, unset = no badge) is not an org admin's to set.** The `PUT /org/:orgId`
  body does not list it (asserted in `org-environment.flow.test.ts`); only `org-clone.ts mark` writes it. It is also
  the guard: a copy is written ONLY into an org marked `dev` and never from one (`assertCloneAllowed`), so a sync
  pointed at the wrong slug stops with `[target_not_dev]` instead of overwriting a company's books.
- **The badge** (`ui-shell/EnvBadge.vue`: PROD = the theme's error red darkened to pass AA, DEV = a neutral gray from
  `on-surface`, both themes) sits beside the org's name in the org menu button and list, the sidebar header and the
  org picker. Every sign-in answer carries `org.environment` (`session-answer.ts#orgBrief`), so the top bar shows it
  before `/auth/me` answers; `/auth/orgs` carries it per row.
- **A copy's `_id` is a pure function of its source's** (`ids.ts`: the last 8 bytes XORed with a mask from the target
  org; the creation time stays), so a sync needs no table and a second run changes nothing. References are rewritten
  BY VALUE (the restore's remap rule): an ObjectId or 24-hex string that is a source document's id becomes its copy's,
  anything else (identities) is left. The test asserts not one id of the real org survives in the copy.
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
  `CARRIED`, or the test fails: copied by default would be a leak by default.
- **People are access, not data.** Matched by identity (an existing membership is reused, so the documents its person
  made name it), a role by name, an enabled app by app (the app creates those rows itself the
  first time anyone opens the hub, so a copy made after a reset finds them there); a membership the copy adds is switched off (an admin's stays on for the
  first copy, `--activate-admins`). A reset keeps people, roles, invites, desktops and fiscal devices.
- **Source wins** on a document both orgs hold; a tester's edit of a copied document is overwritten at the next run,
  documents only the test org holds are never touched, a deletion in the real org is not propagated, numbering is
  `max(copy, real)`, and a unique-index clash is a counted `clash`, not a failure.

## The role editor ticks what the Administrator holds (2026-12-15, #1242)

The Administrator's page (`all: true`) showed every extra unticked: „Type a price by hand", the totals strip, Import,
Export, the price levels. The role held them all (`all` is every capability but the owner-granted ones), and the forms
and the server let an Administrator type a price: only the page was wrong, and the owner read it as a capability the
role lacked. Each extra's box read `selected.has(c)`, the role's explicit `caps`, which on an `all` role hold only the
owner-granted ones. It reads the grant now, `can(grant, c)`, as the level radios already did (`levelOf(f, grant)`). On
any other role the grant is its `caps`, so nothing changed there, and the Administrator stays locked.

## Access per report type and per report (2026-12-16, FR-34 slice D, #1324)

The owner asked for Reports access "per report type and per report, e.g. Receivables → Aging Report". Each report
type is a feature of the catalogue's `reports` group (`reports-sales`, `reports-purchase`, `reports-receivables`,
`reports-inventory`, `reports-accounting`), and each of its actions is a report id (`config/access/report-ids.ts`).
A report opens by one rule, `config/access/report-caps.ts#opensReport`: the app (`reports.view`), the report's own
capability, the capability of its data (`REPORT_NEEDS`, the registry's `entry.cap`) and, for a costs report, the
costs. The server's gate (`canAccessReport`) and the report pages (`PAGE_ACCESS`, `allOf`) both read it, so the menu
lists exactly what the hub lists. The SUPTO tables keep `supto.view`. `reports.view` is no tick of the editor any more:
every report capability and `supto.view` imply it (`withImplied`), and the editor drops it when nothing implies it.
The editor draws a report type as one tick (ticked, unticked, partial) that opens to a tick per report, with a hint
naming what a ticked report also needs. Nobody's access changed: the templates holding `reports.view` hold every report
(`REPORT_CAPS`), migration `0031-report-capabilities` gave them to every stored role holding `reports.view`, and the
frozen legacy compiler maps `reports.read` to them, so 0015 and 0016 still match a person with their built-in role
(its pin moved once, with the reason). The HR Manager lost only its Reports tile: it reads the data of no report, and
its hub was empty.

## A mailed link that proves the address ends every credential set before it (2026-12-20, #1411)

Found by the sixth fresh review of #1407 (FR-20 B40), finding 1, and present on lgrai.app until then: Mallory registered
at lena@x with a password P; the activation mail went to Lena, and her click proved the address and kept P. Mallory
signed in with it and saw every org Lena joined, and a later Google sign-in by Lena changed nothing (the address was
proven already, so `provenByProvider` had nothing to end). #1407 had closed the same path for a provider's proof only.

- **One rule for every proof of the address**: `identity.service.ts#provenByMail`, in the caller's transaction, does for
  a mailed link what `provenByProvider` does for a provider: the password becomes the one the mailbox's reader chose
  (`passwordSetBy: self`, the legacy copies too, the memberships' own provider links cleared), the address is proven and
  the person live, `tokenVersion` moves, every refresh family is revoked, every on-prem credential tombstoned, every open
  reset, activation and confirmation token ended, and a provider link nobody confirmed dropped. A link proves only the
  address it was mailed to while it is still the person's (B40 mend 4); one that proves nothing now activates nothing.
- **The activation asks for the password.** `POST /auth/activate` takes `newPassword` (12 to 256 characters) on both its
  link kinds: `activateMembership` (the membership link, its code used once by a conditional delete, the membership
  switched on, all in one transaction with the proof) and `activatePerson` (B29's person link, which still refuses a
  person proven before). The answer is the login's, with `message`: the activating browser is signed in to the
  membership it activated, else where the person lands, else as the person to choose. The page
  (`ActivateView.vue`) keeps the link in memory, clears the fragment at once, and asks for the password and its repeat
  ("Choose your password", in en, bg, de and mk); `app.store#activate(body, newPassword)` applies the session.
- **Self-registration sets the password again at the activation**, the safe one of the two choices the brief gave:
  keeping a registration's password only when the activating browser is the one that registered needs a way to tell
  them apart, and none is reliable (a cleared cookie, a link opened on a phone, a shared computer); a mistake there keeps
  the registrant's password, which is the whole attack. Typing it once more is the price.
- **A reset that is the first proof** (`account.service.ts#resetPassword`, `emailVerified` false) goes through
  `provenByMail` too, and switches on the memberships that waited, in the same transaction: an administrator's "Add
  user" left their password, sessions, on-prem credentials and links on an account whose address nobody had proven. A
  person proven before resets as they always did.
- **Finding 4**: a `joined` join holds the person shared while the cloud's copy of the membership is there, switched on
  or off (`joinsHeld`); it used to need the copy active, so a server switching the membership off handed the person's
  password back to the admin of the one org they work in here, a password the server honours once it switches the
  membership on again. An ordinary membership elsewhere counts only while active, as before.
- **The restore**: an operator's restore (the sys-admin allow-list, unbounded) inserted a missing person from the
  bundle's people section with its password hash, provider links and `emailVerified`, and `verifyBundle` checks only that
  a bundle agrees with its own manifest, which anyone can re-seal: an uploaded bundle could put a proven person with a
  known password at anyone's address. A person now comes with credentials only from a bundle whose SHA-256 this install
  recorded (`restore-bounds.ts#peopleTrusted`: a `BackupRun`, or a restore's safety bundle); from any other they come
  with none and the address unproven (`withoutCredentials`), and the inspection and the report say so. A role-holder's
  bounded restore inserted no person before and inserts none now.
- Tests: `activation-ends-credentials.flow.test.ts` (the issue's sequence, sessions ended, a self-registration, invited
  staff, the 12-character rule, a bad link, the reset at the first proof and after it); `linked-invite.flow.test.ts`
  (finding 4, and links that prove nothing); `backup-identities.flow.test.ts` (a forged upload, this server's own bundle
  uploaded again); the activations of `registration-activation`, `identity-writes` and `linked-join` choose a password.

### Mend 2: no credential the address's owner did not choose makes an account live (2026-12-20, #1411)

The fresh review of the first round found the same class through other doors, and the coordinator's ruling was to close
the class: no credential that was not chosen by whoever proved the address may make an account live, or survive the
proof, by any channel.

- **An administrator's switch-on** (finding 1, which blocked): Mallory, an admin of org E, invited lena@x, registered at
  it with her own password P, and switched the membership on; `adminActivated` made the person live, unproven, with P,
  and Mallory saw and accepted Lena's later invitations. Of the brief's two choices this round first kept the person
  waiting and refused every password sign-in at an unproven address; the coordinator ruled that out on production's
  numbers (81 of the 94 active people sign in with an `admin` or `legacy` password at an unproven address, 6 of them in
  the last 30 days, most of them store staff). So the switch-on still makes the person live, and ends a REGISTRANT's
  password first (`registration`, the new mark of `register()`, or `self` on a person who never activated, as older
  registrations marked it): the password and its legacy copies, `tokenVersion`, refresh families, on-prem credentials
  and unconfirmed links, in one transaction, then the activation link is mailed and the person chooses their password
  through it. An administrator's or a migrated password is left as it is. No sign-in is refused for an unproven address.
- **Defence in depth**: `joinOrgByInvite` refuses, and `/auth/orgs` hides, an invitation pinned to the address of an
  account whose password is its registrant's (`pinnedRefused`). Scoped by the ruling: staff an admin made change the
  admin's password to their own (rule 3) and then accept an invitation to their address, unproven, which is a live flow.
  Production held no active person with a `self` password at an unproven address on 2026-12-20 (the coordinator's
  count), so no registrant's password made live before this mend is known to be in use.
- **An untrusted restore's memberships** (finding 2): the first round kept a forged bundle's people from bringing
  credentials, but its `User` rows came as they stood: one naming a live person, with its writer's provider link, signed
  the writer in as that person by the org-slug OAuth path, and `/auth/switch` took the session into her orgs. From a
  bundle this server did not make, a membership now comes with no password or provider link, linked only to a person the
  restore added (or the one this org's live membership of that id names); activation codes, sign-in handoffs and desktop
  keys are not written; and a row of another org refuses the restore. That is the stronger of the brief's two options
  that still lets a disaster recovery restore the org and its memberships: every person then proves their address (a
  reset) to sign in. Skipping the memberships outright would have left a recovered org with nobody in it.
  `identity/person-admits.ts#personAdmits` makes the org-slug path ask what the person path asks (a link the person holds, or
  the provider vouching for the person's own address).
- **The activation link**: a membership's code is 256 bits (was `nanoid(7)`, typed by nobody), spent after five wrong
  codes, and `/auth/activate` is throttled by the sign-in throttle's mechanism; a person's link is found before the
  password is hashed and is spent after five wrong codes too; every refused code is spent; a membership link refuses a
  person proven before (it rotated their credentials); a provider's first proof clears the memberships' own links; the
  page keeps the link on a refused password, a throttle or a network error, and caps the password at 256 characters.
  The link lasts 60 minutes by default (it was 5): production's `lgr-config` pins 5 and is raised with the deploy.
- Tests: `unproven-address.flow.test.ts` (findings 1, 3, 5 to 8, the OAuth half of 2), `backup-identities.flow.test.ts`
  (a forged membership, a row of another org); `registration-activation`, `activation-ends-credentials` and the e2e
  specs `auth` and `node-invite` take the new code and the chosen password. `scripts/seed-fieldtest.ts` activates its
  synthetic admin by its own link: flipping `isActive` left the registrant's password, which the node stack's
  local-password step refuses (`own_password_required`).

### Mend 3: a one-time code is a credential, and an account at an address proves nothing of it (2026-12-20, #1411)

The second review found the class again, through the backup and through an account an administrator made. The
coordinator's ruling: a one-time code is a credential, and so is an invitation's code; no such code is stored readable
or leaves the install in a backup, and proving an address always needs something only that mailbox received.

- **The activation code in the org's own backup** (F1, which blocked; the review's probe A): `Code.token` was stored
  plain, and `Code` has an `orgId`, so every org bundle (which its Administrator creates and downloads) carried a
  waiting member's code: Mallory invited lena@x, registered there, read the code from E's bundle and proved lena@x with a
  password of her own. The code is now stored as its SHA-256 (`tokenHash`), and `Code` and `OAuthHandoff` are operational,
  in no bundle. The audit of the other one-time secrets: reset, person-activation and member-confirmation tokens, IdP
  codes, pending OAuth registrations and node enrolment codes are global (no `orgId`, never bundled) and hashed; desktop
  enrolment codes and keys are hashed (and an untrusted restore skips them); refresh tokens and on-prem verifiers are
  global and hashed. Two more were readable in a bundle: every invitation's code (now withheld from every bundle, as
  B40 withheld a member's), and the mail log, whose bodies held the activation, reset and invitation links (a mail now
  logs its body without its link, `logBody`, and a bundle strips the links of rows logged before). The invitation's
  code stays readable in the database: the administrator's list shows and copies it by design, and the relay of
  FR-20 carries it; hashing it is a change of those features, not of this class.
- **Codes in flight** were plain. They are expired, with no migration: the lookup is by hash and the route refuses any
  code that is not 43 characters, so none of them is taken (production's were 7 characters), and the TTL index deletes
  every row within an hour of its `validTo` (production's links lasted 5 minutes). Their owners ask for a new link,
  which the page now offers at once. A versioned migration would have added a hand-run step to production's deploy
  for rows that are gone within the hour anyway.
- **A third party locked a person out** (F2; probe C): five wrong codes against a membership id spent its link, and
  the throttle's `activate-acct:` key then answered the person's own right code 429. No wrong code spends a link now (a
  code is 256 bits), and the throttle counts by the address that tries (`activate-pair:<ip>|<link>`, `activate-ip:`),
  never by the link alone.
- **An old link** (F3; probe D): a 7-character code answered 422, which the page read as a bad password. It is a bad
  link now (400), and the page says so at once and offers a new one.
- **An admin-made account takes the invitations to its address** (F4; probe B and its two variants): Mallory makes an
  account at lena@x ("Add user"), signs in and changes its password (`self`), or sets it as an admin
  (`PUT /user/:id { password }`), or makes it at her own address and changes the address to lena@x; mend 2's refusal
  looked only at a registrant's password. Accepting an invitation pinned to an address nothing proved now mails B40's
  code to the address, whatever `passwordSetBy` says, and only that code with the password the reader chooses accepts
  it: reset-grade (`provenByMail`), so whoever held the account is left nothing. Nobody is refused a sign-in: the 81
  people with an unproven address and an admin's or a migrated password sign in as before, and only accepting a pinned
  invitation asks them for the code (and a new password). `/auth/orgs` lists such an invitation marked.
- **An untrusted bundle's invitations** (F5): not restored, and their `join.*` records with them; roles come as they
  are (a role reaches only its org, and the memberships are linked only as mend 2 allows).
- **The disaster-recovery limit** (F6): after a total loss of the database no bundle is trusted, since the records of
  what this server made (`BackupRun`, `RestoreRun`) went with it. The operator restores the newest bundle: the org, its
  data, roles and memberships come back; every person proves their address (a reset) to sign in, and the org invites
  people again.
- Tests: `address-confirmation.flow.test.ts` (probe B and its variants), `backup-identities.flow.test.ts` (probe A over
  a built bundle; an untrusted bundle's invitations), `unproven-address.flow.test.ts` (probes C and D, the hashed code,
  the throttle's keys). Tests read a code from the mail (`helpers/mailbox.ts`): the database holds only its hash.

### Mend 4: a proof or a change of address ends what came before it (2026-12-20, #1411)

The third review found a provider link that crossed a change of address and a proof. The coordinator's ruling: at a
person's first proof of an address, by mail or by provider, every credential ends except the one making the proof; a
change of the address is the same in reverse (every provider link and session ends, the new address is unproven); one
function does both, and every proof and every change goes through it.

- **Probes E and E2** (finding 1, which blocked): Mallory, an administrator of E, adds an account at her second address
  m2 and signs in there with her Google, a verified link. She changes the account's address to lena@x. Lena proves
  lena@x (a reset, or her own Google) and joins her employer X. The change kept every link, and each proof dropped only
  UNverified ones, so Mallory's Google signed her in to Lena's account, X included. Now `identity.service.ts#addressTurns`
  takes a `mail` proof, a `provider` proof (keeping only the provider account making it), an administrator's switch-on
  of a registrant (`registrant`, no proof) and a `change`; each drops every provider link, the person's and the
  memberships', and ends every session. Its callers: `provenByMail` (activations, the first-proof reset, the invitation's
  address code), `provenByProvider`, B40's member confirmation, `adminActivated`, the admin's address edit and the
  feed's (`afterPersonChange`, whose sessions end by the version lgrai.app sends). A change keeps the password and the
  on-prem credentials: the staff an administrator manages sign in with them, and the first proof of the new address ends
  them. A move carries `emailVerified` with the `email` of the same row, and keeps a person it holds as they are, so no
  proof crosses a change there; it needed no change.
- **A trusted restore brought back an invitation whose code was the bundle's stand-in** (finding 2, probe F). The stand-in
  is in every copy of the bundle, so whoever held the file joined by it. Every restore now gives each restored
  invitation a fresh random code (a live row keeps its own), `findByCode` refuses a `withheld-` code and the list never
  shows one. A fresh code, not a revoked row: the row keeps its record, its role and a server's join under it, which are
  read by `_id` and `proposalId`, and the administrator, the one person who sees the new code, can still send it.
- **An untrusted restore says what it lets in** (finding 3): its inspection and its report name the people it adds (a
  count in the warnings, the addresses in `admits.addresses`, shown only to a system administrator) and the roles it
  adds, by name.
- **`/auth/activate/resend`** (finding 4) is limited per address and per IP, as a reset request is.
- **Same-IP lock-out** (finding 5): the activation route reads the lock only after a code was refused, so a correct code
  always passes, even from an address that an office's other user locked by mistyping.
- **An unproven account added at once** (finding 6): "Add a person you work with" makes no new membership for an address
  nothing proved (`invite_instead`, and the dialog offers the invitation, whose acceptance mails the code). Refused
  rather than confirmed by a mailed code: the person is not there at the add to type it, and the invitation already
  does exactly that. A switched-off membership of theirs is switched on as the Users page would. `/auth/orgs` lists an
  invitation that asks the address confirmed first by its id, without its code; the picker mails it to the address
  again (`POST /auth/invitations/:inviteId/mail`).
- Tests: `address-turns.flow.test.ts` (probes E and E2, each proof alone, the switch-on, the feed's change, a
  membership with no person, the resend limit, the list without the code), `restore-invite-codes.flow.test.ts` (probe
  F, a replace, a row that holds a stand-in), `backup-identities.flow.test.ts` (what an untrusted bundle admits),
  `unproven-address.flow.test.ts` (a correct code from a locked address), `add-existing-member.flow.test.ts`.

### Mend 5: a proven address's credentials belong to its person (2026-12-20, #1411)

The fourth review blocked on one finding. The coordinator's ruling: once a person has proven their address, nobody
else chooses what signs in as them.

- **G, the admin of the org planted before the proof** (blocked): Mallory makes lena@x a member of her org E, by a
  registration through E's invitation or by "Add user", and E is that account's only org. Lena proves her address (the
  activation link, or a reset), which ends Mallory's password. E still passed `canOrgAdminManageCredentials` (Lena
  worked nowhere else), so Mallory set Lena's password (`PUT /org/E/user/:id`), signed in, made it her own and accepted
  X's invitation as Lena. Now `identity.service.ts#adminCredentialsRefusal` is the one check an admin's write of someone
  else's password or address asks: `identity_shared` as before, then `credentials_are_theirs` (409) for a proven address.
  The admin may still correct the name, and mails a reset link instead (`POST /org/:orgId/user/:id/reset-link`,
  `users.edit`, limited per address in a key of its own, so the person's own "Forgot password" keeps its allowance). The
  users list marks a proven person (`addressProven`), and the edit dialog replaces the address by "Send a reset link".
  Production's 81 people with an unproven address stay their admins' to manage. The admin paths that write another
  person's credentials were searched: only `applyAdminIdentityEdit` does ("Add user" makes a new person only; the
  `seed-user` and `import-regal-pz` scripts keep an existing person's password; on-prem credentials and provider links
  are the person's own to set; `adminActivated` only ends a registrant's password).
- **N1, the invitation mail's counter**: `POST /auth/invitations/:id/mail` counted every post under the invitation
  alone before it asked whose it was, so a stranger spent its owner's allowance. Ownership is asked first
  (`account.service.ts#ownInvitation`), the counter is keyed by the invitation and the person, and only a mail that went
  out is counted.
- **N2**: "Add now" for a person whose address nothing proved still attaches no membership, but the same click makes
  (or reuses) an invitation pinned to the address with the chosen role and mails it: "We sent them an invitation to
  confirm their email." Open question for goran: a staffer whose address is not a real mailbox can never prove it, so
  can never join a second org.
- **N3**: `/auth/orgs` named an invitation's org, slug and role to whoever held an account at an address nothing proved.
  It now lists only that an invitation waits (`inviteId`, `confirmAddress`), and the mail names the org and, newly, the
  role.
- **N4** (accepted): an admin's set of a registrant's password before the switch-on keeps it, as "Add user" would, and
  the first proof ends it.
- **N5**: `addressTurns` also spends the person's open IdP codes (a master's redemption reads the person's current
  `tokenVersion`, so a code issued before a proof signed in after it) and every OAuth hand-off, the person's or a
  membership's. A pending OAuth registration names no person, and the links and codes were already ended.
- **N6**: an untrusted restore never changes a live membership row. Such a bundle's rows with a live membership's id are
  left out (`restore-bounds.ts#liveMembershipsKept`), its `User` section is written as a merge in either mode, and the
  inspection names the live roles it holds otherwise (`admits.changedRoles`), which a replace rewrites. A trusted
  restore of this install's own bundle restores whole, as before.
- **The client address**: `X-Real-IP` is set by the nginx container on mars from `$remote_addr`, which replaces what a
  client sent; DNS points at mars with no CDN in front, and the cluster's nodes have only private addresses, so the
  NodePort is reached through that proxy alone. `client-ip.ts` needed no change.
- Tests: `credentials-are-theirs.flow.test.ts` (G both ways, the list's mark, the reset link's limits, N1, N2, N3, N5),
  `backup-identities.flow.test.ts` (N6, and the trusted replace), `add-existing-member.flow.test.ts` (N2).

## A person changes their own address by a code mailed to the new one (2026-12-20, #1426)

The fifth review of #1411 found nothing blocking, and five follow-ups. The first was a regression #1411 brought.

- **A proven person could not change their own address anywhere.** Mend 5 asked `adminCredentialsRefusal` for an
  admin's edit of their own row too, so a proven admin got 409 `credentials_are_theirs` ("send them a reset link") for
  their own address, and `PUT /auth/profile` takes only the name. That hit the 13 proven people on production and every
  new self-registered person. Now the account page changes it (`identity/address-change.service.ts`, the coordinator's
  ruling):
  - `POST /auth/email { email, currentPassword }` proves the password and mails an 8-character code to the NEW
    address. The code is stored only as an HMAC, lasts 15 minutes, takes five tries, and only the newest one is open.
    It is bound to the person, the new address and the address held when it was asked.
  - `POST /auth/email/confirm { code, newPassword }` changes the address and proves it in one transaction, through
    `addressTurns`: `change`, then `mail`. The two existing kinds compose, so no new kind was added. The password
    chosen there becomes the account's only one. Every provider link, every session, every on-prem credential and
    every open link ends. The route gives the confirming browser a fresh session and refresh token (it survives; the
    others end), and the old address gets a notice naming the new one.
  - An address that is someone else's is answered exactly as a free one, with the same work, and its mail says it is
    taken (no code). The confirmation re-checks the address and answers `email_taken` if it was taken meanwhile.
  - Limits: five requests per person (only those that proved the password) and three codes per new address. Wrong
    passwords count under the password change's own sign-in key.
  - The users form never changes the admin's own address, proven or not, nor a proven admin's own password: 409
    `change_on_account`, and the dialog points to the account page. A shared admin still gets `identity_shared`. On a
    linked master both steps answer `edit_on_lgrai`, as before.
  - Decided: the current password is asked at the request (a session alone must not change what recovers the
    account), and a new password at the confirmation (every proof of an address by mail is reset-grade since #1411).
    A person who signs in only with a provider sets a password first, by the mailed link.
- **Reset links per org** (review 5's T4): `reset-admin:<address>` let E's admin send three links and leave X's admin a
  429 for the person they share. The key is now `reset-admin:<org>|<address>` (three), under a per-address ceiling
  `reset-admin-addr:<address>` (`ADMIN_RESETS_PER_ADDRESS`, ten).
- **"Add now" is limited** (T5): every click on an unproven coworker mailed the invitation. It is limited as the
  invitation's own mail is: `add-now:<invite>|<actor>` (three) under `add-now-addr:<address>` (ten), read before
  anything is made, counted only for a mail that went out (429 `invite_mail_limit`).
- **An IdP code carries `tv`**: `authorize` stores the agreeing session's `tv` on the `IdpCode`, and `redeem` refuses a
  code whose person's `tokenVersion` moved since. A change of role (`endSessionsOf`) ends sessions but spends no code,
  and the session check caches for a minute, so such a code signed in on the person's new version. A code without
  `tv`, issued before this change, is refused; codes last 60 seconds.
- **T1 is a test**: the admin edit's re-check inside its transaction is now held by a test that lands a reset (the first
  proof) between the edit's two checks.
- `.claude/rules/access.md` passed its size with these rules, so its #1411 section moved whole into the part
  `access/address-proof.md`, beside this one.
- Tests: `own-address-change.flow.test.ts` (new: the users form's refusal, the whole change, an attacker with a session,
  a taken address, an address taken meanwhile, the limits, a provider-only person, a linked master),
  `credentials-are-theirs.flow.test.ts` (T1, T4, T5), `sign-in-with-lgr.flow.test.ts` (the code's `tv`).

### Mend 1: a stolen password does not move a proven address (2026-12-20, #1430)

The first review of #1430 blocked on two findings; the coordinator ruled on each.

- **F1, the users form changed the admin's own password** (blocked): an unproven admin's stolen session set their own
  password through `PUT /org/:orgId/user/:id` with the session alone, then signed in with it and moved the address
  (review 1's P6). The form now refuses the admin's own password as well as their own address, proven or not (409
  `change_on_account`, `identity.service.ts#applyAdminIdentityEdit`): one's own password changes only on the account
  page, which asks for the current one. The other writes of one's own credentials were searched: the account page's
  password and the till PIN (`PUT /auth/local/pin`) ask the password; an on-prem credential (`PUT /auth/onprem/…`) asks
  it whenever the person has one, and a provider-only person's signs in only at that org's server, never recovers the
  account, and ends with every turn of the address; removing a PIN or an on-prem credential grants nothing; no route
  links or unlinks a provider (a provider links only by its own sign-in at a verified address).
- **F2, the confirmation told a taken address from a free one** (blocked): a taken address's token was written spent,
  so a wrong code answered `confirmation_spent` after it and `confirmation_wrong` after a free one (P1). Its token is now
  written open under the hash of a code drawn and dropped, never mailed: a wrong code is counted and answered exactly as
  for a free address, and `email_taken` stays only for an address taken after a code was mailed.
- **F3, a pending code outlived the session that asked for it**: it survived the person's own password change and a
  reset, and a session either had ended (another pod's minute of cache still honours it) confirmed it (P2, P3). The
  token now carries the asking session's `tv`, and the confirmation needs its own session's `tv`, the token's and the
  person's `tokenVersion` to be one, the last read again inside the transaction. `setOwnPassword` (a change, a reset of
  a proven person) and every `addressTurns`, of any kind, end open `email_change` tokens. A session without `tv` asks
  and confirms nothing (`session_ended`, 401).
- **F4, a stolen password moved a proven address**: the new mailbox's code alone sufficed, so whoever knew the password
  moved the account to a mailbox of their own, and with it every reset. While the current address is proven, the
  request now also mails a code to it ("someone asked to move your account to …; if this was not you, reset your
  password"; the reset ends the request by F3), and the confirmation needs both (`oldCode`). While it is unproven (81 of
  production's 94 people), the new address's code alone still moves it. The notice after the change has no undo link.
  Known limit: a proven person who lost their old mailbox cannot move their address themselves; an LGR operator does.
- **Question 3, kept**: the confirmation still asks a new password; an admin who set an unproven person's password still
  knows it.
- **F5**: `email-change-addr` was keyed by the address alone, so a stranger's three requests held its owner's move to
  it. It is now `email-change-addr:<address>|<person>`, with a per-client ceiling `email-change-ip:<ip>`.
- **F6**: "Add now"'s per-address ceiling of ten was reachable by one org's administrators alone. It is now
  `add-now-org:<org>|<address>` (five) under `add-now-addr:<address>` (twenty), beside `add-now:<invite>|<actor>`.
- **F7**: `idp.controller.ts` read a session without `tv` as version 0, so its code passed for a person at 0. It now
  stores none, and the redemption refuses the code.
- **F8**: the confirmation route answered 401 after the change had committed when the membership was switched off on
  another pod. It reads the membership before the change, and after the commit answers only success: a session it
  cannot give this browser says `signInAgain`, and the page signs in again.
- Tests: `own-address-change.flow.test.ts` (P6, P1, P2, P3, F4 both ways, F5, F8), `credentials-are-theirs.flow.test.ts`
  (F6), `sign-in-with-lgr.flow.test.ts` (F7).

### Mend 2: only a proven address, and a password of one's own, ask to move (2026-12-21, #1430)

The second review of #1430 blocked on one rule, found twice; the coordinator ruled.

- **B1, a stolen password moved an unproven address for good** (review 2's U1): for an unproven current address the new
  mailbox's code alone sufficed, so whoever knew the password moved the account to their own mailbox, proved it, set
  the only password and ended the person's sessions; the person's "Forgot password" then mailed nobody, and their
  administrator was refused (`credentials_are_theirs`). **B2** (U2): the same for the administrator who SET that
  password, of a person shared with another org. The request is now refused before anything is mailed while the current
  address is unproven (409 `confirm_current_address`) or the password is not the person's own (403
  `own_password_required`); the confirmation reads both again, in the transaction too, and a token without the old
  address's code moves nothing. The account page says why and offers the reset link to the current address, which
  proves it and makes the password theirs; then the two codes of mend 1's F4 apply to everyone. Mend 1's
  "unproven: the new code alone" branch and its test are gone. The users form still changes an unproven address of
  someone else's.
- **F1**: the notice to the old address after a change told the person to ask their organisation's administrator, who
  may not change a proven address. It names LGR support (en, bg, de, mk).
- **Question 3, kept**: the confirmation asks a new password.
- **N1**: a pending change is bound to the person's VERSION (`tv`), not to the session that asked: another session at
  that version confirms it too (P4b). The words that said "the same session" were corrected.
- **N2**: an identity-only token (two orgs, none picked) got 401 at both steps: they are not identity routes
  (`identity-routes.ts`), and the account page shows the change only in an org (`join-view.ts#accountParts`). The
  routes' dead identity-only branch (a person's token answered after the change) was removed rather than made
  reachable.
- The on-prem credential gap review 2 named (a provider-only person sets one with a session alone) is #1444, not fixed here.
- Tests: `own-address-change.flow.test.ts` U1 (the reset then the two codes), U2 (shared and unproven, then proven with
  a password set for the person; the identity-only token's 401), and a pending change without the old code or after
  the password stopped being the person's own.

### Mend 3: a password is set only on the person as read (2026-12-21, #1430)

The third review held; its fix-soon items landed before the merge.

- **F-1, a reset link of the old address set its password on the moved account** (review 3's R4): `resetPassword`'s
  proven branch spent the link, hashed, then wrote the password by the person's id; a move confirmed during the hash,
  so the old mailbox's reader set the moved account's only password. `setOwnPassword` now takes the filter of what its
  caller read (`{ email: row.email }` for a reset, `{ password: <the hash proved> }` for a change), in one update with
  the proof, in one transaction with the refresh families, the memberships' copies and the open `email_change` tokens;
  when it matches nothing it writes nothing (no family revoked: the mover's fresh session lives) and a reset answers
  `reset_invalid`, a change `session_ended`. A reset link without its address, and one whose address moved, set
  nothing now (before: the password, without the proof); `linked-invite` and `refresh-token` were changed to match.
- **F-2, F-3**: the notice to the old address names `support@lgrai.app` and says whoever moved it could read this
  mailbox (the change needs a code mailed there), so to change that mailbox's password too; en, bg, de, mk. Its intro
  named the new address twice and filled only the first (`replace`): every mail fills with `replaceAll` now.
- **F-4**: `confirm_current_address` says "ask your organisation's administrator" only to a person of ONE active org,
  "write to support@lgrai.app" for two or more; the refusal carries `details.orgs`, the person's own count, and the
  account card reads it, or the person's org list when it is blocked on opening (`OwnAddressChange.vue`). The generic
  `identity.errors.confirm_current_address` lost the clause; `oldMailboxLost` names the address.
- **F-5**: `oldCode` is required by the confirmation's body schema (422 without it, no try spent).
- **F-6**: review 3's R1-R3 are tests: a change of `passwordSetBy`, `emailVerified` or `tokenVersion` landing during
  the confirmation's password hash is refused by the transaction's own filter.
- Tests: `own-address-change.flow.test.ts` R1-R3, R4, R5 (a password change proved against the password the move
  replaced sets nothing), F-2/F-3, F-4, F-5.

## An on-prem credential without a password takes a mailed code (2026-12-21, #1444)

#1430's second review found it, and it predates #1430 (B29): `setOnpremCredential` checked the password only when the
person had one, and `hasOwnCredential` passes a verified provider link, so a person who signs in only with Google set
an on-prem password or PIN for an org's server with a session alone. A stolen session therefore left a lasting way into
that org's server, until the person's version moved or their address turned. Built with B39 (#1108) in one change.
- ⚠ **A person with no password proves an on-prem credential with a code mailed to their PROVEN address, never with a
  session alone** (#1444, `identity/onprem-code.service.ts`): a provider-only person's stolen session otherwise set a
  lasting way into the org's server. `POST /auth/onprem/code` mails it (409 `confirm_current_address` for an unproven
  address, before anything is mailed; 409 `password_proves` for a person with a password, whose password proves it),
  and `PUT /auth/onprem/:org/:kind { secret, code }` redeems it after every other check, so a refused PIN spends no
  code. The code is B40's kind: 8 characters, an HMAC under `lgr-onprem-credential/1`, 15 minutes, five tries
  (`code_attempts`), only the newest open, three a person in 15 minutes (`code_limit`), bound to the person, the
  address and their `tokenVersion`; an `AuthToken` of purpose `onprem_credential`, in no answer and no log
  (`log: false`). A new route that sets a credential of the person's from a session asks the password, or this code.
- An "issued in the last ten minutes" rule was not used: it cannot be read from `iat`, because `/auth/switch` mints a
  fresh token from a stolen one.
- The account page's card asks for the code in place of the password when `GET /auth/onprem` says `hasPassword: false`
  (`OnpremCredentialsCard.vue`, "Email me a code"); its refusals are `join-view.ts#credentialRefusal`'s, in en, bg, de
  and mk. `POST /auth/onprem/code` is an identity route (`identity-routes.ts`), as the card's other calls are.
- Tests: `onprem-credentials.flow.test.ts`, describe "#1444": a stolen session alone refused and the code that works
  once; an unproven address that gets no code; the newest code only, five tries, three a quarter of an hour, and a move
  of the version that ends it.

### Mend 1 (2026-12-21): the mail names what the code sets

The first review found that the mail said "a local password or a till PIN for an organization's on-prem server": a
person reading it could not tell what they would allow. `POST /auth/onprem/code` now takes `{ org, kind }` (404
`not_a_member` for an org not the person's), the mail names the org and "a local password" or "a PIN for the till" in
en, bg, de and mk, and the code sets only that (`AuthToken.onpremFor`). Tests: describe "#1444", the mail's words and a
PIN's code refused for a password.

### Mend 2 (2026-12-21): a code for one org does not set another's

The second review found no test of a code mailed for one org redeemed for another org of the same person on the same
server. "Mend 2, ruling 7" in describe "#1444" refuses it (`code_spent`) and then sets the PIN for the org it was
mailed for; it fails with the org dropped from `forKey`.

## A role that could not be read is not "no role" (2026-12-25, #1628)

A clock set forward by 20 s or more answered every org route 403 `no_role` for up to 10 s, to people who have the role.
- **The cause.** Mongoose 8.24.7's `readyState` (`lib/connection.js`) says "disconnected" when `Date.now()` is two
  heartbeats (20 s) past `_lastHeartbeatAt`, which it stamps with `Date.now()` at each heartbeat of the driver.
  `liveRoleOf` answered null on that, as for a person with no role. Transactions waited too: `startSession` waits out
  Mongoose's 10 s buffer while `readyState` says so, and then failed with a 500.
- **Can the check be told apart from a database that is away?** Yes. The driver's own word is `_readyState`, set by its
  topology events; the silence check is a second opinion for a connection whose driver has not noticed yet. Counted on the
  steady clock (`db/connection.ts`, an accessor over `_lastHeartbeatAt`) a clock that is set changes nothing, and 20 s of
  real silence still counts. It is one property of one connection, and nothing else of Mongoose is changed. It also closed
  a gap: `membershipSwitchedOff` decides nothing while `readyState` is not 1.
- **The doors.** The guard and the routes' rules, `/auth/me`, every sign-in, the refresh, a password's and an address's
  change, an invitation's role, a role by id, the page's and the desktop's printer bridge, the desktop's socket and HTTP,
  a server's HTTP and uplink. `/ws/tasks` asks for no role. The refresh asks for the role before it trades the token: a
  failure after it would have signed the browser out once the old token's 60 s of grace were over.
- **An outage, before and after,** through a proxy to a real database: refused connections and a network that swallows
  everything. The answer is 503 where it was 403 `no_role`, as fast (1 to 12 ms once the driver or the silence says it is
  away), with as many log lines. A request sent in the first 10 to 15 s of a swallowing network hangs as it did: no
  deadline was added to the role's read.
- **The caches** of a role, a membership and a person counted their 60 s by the wall clock, so with the clock set back by an
  hour, access taken away by another process lasted 60 minutes. They take the greater age of the two clocks now
  (`utils/moment.ts`): the steady one for a clock set back, the wall one for a Linux machine that slept.
- **An invitation** read its role after the membership was written: a read that failed there left a member with no role,
  told to try again and then refused (`already_member`). The role is read first and written with the membership, on every
  path (accept, confirm, register, a provider), and a failure after the join signs the person in to their list of orgs
  (`enterJoined`). An org founded is the same, and a person an admin makes
  with a role named: the role came in a second write. The dead `accessRole` throw went: nothing reads it before `access`.
- **A shop's network.** `front-guard.ts#lanRefusal` answered 500 for a till whose row could not be read.
- **The page.** A 500, a 502, a 504, no answer, and the 401 of a tab whose token ran out while its refresh was told to try
  again, said "Not available for your role". A module's home picked its page
  before the role was known, so a Seller who opened `/orders` stood on `/orders/customer-orders`, refused. The asking
  ended for good when the timer fired beside another question, or when the org changed under one, and was up to 30 s
  apart. What a page let through while nothing was known is decided again once it is (`web/src/router.ts#decideOnceKnown`).
- **The words.** The translator was the shell's banner's, so a page load's first refusal and a sign-in's were in English.
  `ui-shared/composables/refusal-words.ts` is set in `main.ts`, and a refusal waits for the language to be loaded.
- Tests: `role-unread.flow.test.ts` (each door), `clock-forward.flow.test.ts` (20 s, 3 min, 1 h; a database really away),
  `unit/access-not-available.test.ts` (the page waits), `unit/refusal-words.test.ts`. `till-sells`, `issue-day-in-org-zone` and `report-org-day` stamped
  the heartbeat by hand when they moved the clock, and do not any more.

## A person's edit is saved whole or not at all (2026-12-29, #1832)

- ⚠ **`PUT /user` writes the role, the person and the membership in one transaction** (#1832). Before, a taken user name was
  refused after the address, the name, the password and the role were saved. The whole of #1832: [`platform.md`](platform.md).

## The last Administrator stays, whoever is first (2026-12-30, #1835)

**The requirement (FR-27.8):** an organisation that has an active Administrator **MUST** keep one, whichever ways people are
taken away at the same moment. Found by the review of #1834: two who demoted, switched off or deleted each other at once were
both told 200, every time, and nobody was left who could manage the organisation.

- ⚠ **Whatever takes an active Administrator away asks `role.service#assertNotLastAdministrator` inside its own transaction** (#1835):
  another role, switched off, deleted, and any new way. It writes the Administrator role's row (`adminChanges`), so two at once
  meet there. Asked before the transaction alone, each still sees the other, and the organisation is left with none.
  Which of the two is second runs again on what the first left, and is told in words (409 `last_administrator`, four languages).
  `version` is not that field: it would send every Administrator's tab for its role again. No sign-in, sale or other
  change of a role writes the row; a sign-in and a change of role take as long as before.
- **A restore that replaces the people** looks once at its end, on the same row. One that would leave none is undone from its
  safety copy (`restore_no_administrator`). An organisation that had none before is restored as it was.
- **A role is deleted in one transaction with the question whether anyone has it.**
- ⚠ **What switches a member off or on is told from the row read inside the transaction**, and a field the form sends back as it
  was read is not written (`unchangedPersonFields`, #1835): else a save under way puts back a name the person changed meanwhile. A form that stood open still does.
  A person's own rename writes the person and their memberships together.
- **The activation link** of a waiting person who is switched on goes to the address the save left them with. It went to the
  one before, where it proves nothing.
- **An organisation that moves away during a request** is said without its id, and a row of an import that clashes says the
  field and the value (`duplicate-words.ts#clashWords`), not the driver's text. Rows written before keep theirs.
- Tests: `last-administrator.flow.test.ts`.
