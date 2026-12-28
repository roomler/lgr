---
paths:
  - "packages/services/src/biz/move/**"
  - "packages/services/src/biz/home/**"
  - "packages/services/src/biz/home-gate.ts"
  - "packages/services/src/biz/route-class.ts"
  - "packages/services/src/biz/node/**"
  - "packages/services/src/biz/address/**"
  - "packages/services/src/biz/tunnel/**"
  - "packages/services/src/biz/desktop/**"
  - "packages/services/src/biz/audit-log.service.ts"
  - "packages/db/src/home/**"
  - "packages/db/src/models/{org-home,org-move,org-address,global-audit-entry}.model.ts"
  - "packages/api/src/tunnel/**"
  - "packages/api/src/front/front-guard.ts"
  - "packages/api/src/websocket/desktop.ts"
  - "packages/api/src/controllers/{move,address,node,admin-nodes,desktop}*"
  - "packages/desktop/src-tauri/src/{repoint,main,settings,presence}.rs"
  - "packages/config/src/{supto,repoint-keys}.*"
  - "packages/server/src/{status_file,tunnel,supto}.rs"
  - "packages/web/src/modules/portal/views/settings/Server*"
  - "packages/web/src/modules/portal/views/admin/NodesView.vue"
  - "packages/ui-shared/src/composables/useNodeAlarms.ts"
  - "packages/api/src/unified.ts"
  - "packages/desktop/src-tauri/src/repoint-vector.json"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: Org homes, moves and desktops following them

Part of [`nodes.md`](../nodes.md), the rule of its area: moving an org to its master and back, home holds (higher_epoch, home_claimed), node alarms, SUPTO version, org addresses and the tunnel, a master's status page and Прил. 32 declaration, re-pointing desktops, read-only where the org is not written
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## Moving an org to its master (2026-10-25, FR-20.79, plan step P3-6a)

- ⚠ **The copy carries the org's PEOPLE** (`$people`, `PEOPLE_FIELDS`: who they are, never a password,
  OAuth link or other org) **and their local credentials sealed to the master's seal key**
  (`$credentials`, `sealedCredentialsForMove`). A master's sign-in needs its own `Identity` row, and
  BOTH feeds skip people a master does not hold and move their cursors past them: without these
  sections nobody signs in at the site, and the credentials would wait for the next daily full pass.
  After the import `forgetFeedCursors()` makes both feeds run from the start once.

- ⚠ `activate` makes the org's `repl_orgs` row BEFORE it opens the org for writes (#1681, `nodes/mirror.md`).

- ⚠ Canonical EJSON per document read with `promoteValues: false` (the mirror's type rule), and the
  digests are a function of the DATABASE (`collectionDigests`), computed by both sides over the same
  projection; the flip waits for them and for the people/credential counts.

- ⚠ **The audit trail is org data**, refused like any other write once the org is frozen or gone: the
  start's entry is AWAITED before the freeze (`recordAuditEntry`, so it is in the copy), an abort's
  after the unfreeze, and the master writes the arrival once the org is home there.

- ⚠ **What global itself does about an org whose home is elsewhere never goes into the org's trail**
  (FR-29.21, 2026-11-23): a sign-in on lgrai.app, a change on the Servers page, a settled hold. On
  global that trail is the server's, as the mirror holds it, and a move back compares it by count and
  hash (`homeDigests`): one entry of global's own in it would fail every move back of the org. The
  write guard refuses it there, and `createAuditEntry` then keeps it in `GlobalAuditEntry`
  (`global_audit_entries`: node state, class `N`, never in a bundle, never compared), which the audit
  page on global reads beside the trail, merged by time. ⚠ `recordAuditEntry` keeps one only with
  `{ keepOnGlobal: true }`: its `true` means the TRAIL has the entry, and a caller that needs that (a
  payroll reveal) stays refused. A master keeps the old rule (a counted write failure);
  `auditHealth().keptOnGlobal` counts what global kept.

- ⚠ **Global's own org-scoped records are refused by the write guard during the freeze too**
  (`DesktopEnrollmentCode/Key` carry `tenantPlugin`): those revocations, `homeEpochHighWater` and
  `mirror_state` are raw writes, listed in `home-write-guard.flow`'s `RAW_WRITE_SITES`.

- ⚠ `collectionDigests` hashes canonical EJSON in STORED field order, and the mirror's apply
  reorders a split document (`$mergeObjects: [home, kept]` puts global's fields last). So the move
  back compares with `homeDigests` instead, which is order-insensitive.

## Desktops follow their org's home (2026-10-26, FR-20.82, plan step P3-6b)

- **Alarms (FR-20.101, P3-8a; `services/biz/node/node-alarms.ts`).** The health frame also carries
  `disk.totalBytes`, `oplogWindowSecs` (the supervisor reads `local.oplog.rs` as the
  administrator, `mongod::OplogWindow`: the API's user cannot; ⚠ ONLY once the oplog is 90 % of its
  max size: until it wraps its first entry is just the server's first day, and a new install would
  read as a short window for a week), `clock` (global keeps `clockSkewSecs`, master minus global at
  receipt) and the API's `lastBackupAt` / `fenced` / `outboxQueued`
  (`services/biz/node/master-health.ts`, through the control socket's status). `nodeAlarms`: the
  mirror over an hour behind while bulk is up (the master's reported head past the watermark AND
  no page for an hour; caught up is never lag), a backup over 26 h (none at all only a day after
  enrolment, and only for a server that writes an org), disk under 10 %, oplog under 7 days, fenced,
  clock over ±2 min. ⚠ A health frame older than ten minutes raises nothing: away is the
  connection's to say. `alarmsOfNodes` batches presence, homes and mirrors; the org's Servers
  list carries `alarms` (a lag only that org's) and `/admin/nodes` everyone's, with link and last
  backup (`useNodeAlarms` formats both, durations through `Intl`, ×4), and `supto_waiting` (P3-8c, below).
  - `oplogRetention` (FR-20.15, the `mongod` entry above) rides beside `oplogWindowSecs`: in the
    status (`status.json`, the control socket) and in the health frame, whether the oplog keeps
    thirty days and why not (`kept`, `reason`, `hours`, `freeBytes`, `floorBytes`). lgrai.app keeps
    none of it and raises nothing from it. ⚠ Under the minimum the oplog passes 90 % of its size
    without cutting anything, so a master that writes that much in its first week (a large org
    moving onto it) reads its age as its window and raises `oplog_short` until it is a week old.

- **A SUPTO version travels only once declared (FR-20.50, P3-8c).** `packages/config/src/supto.json`
  holds this source's SUPTO version and the versions declared to НАП (a JSON file so the build host
  reads it with `jq` and the supervisor with `include_str!`; `config/supto` is its reading for the
  code). ⚠ Bump `version` by hand in the commit that changes Прил. 29 functionality or the database
  structure (чл. 52в(3), (3а)); add to `declared` in the commit that records the declaration.

- **`higher_epoch`**: a master registered for the org reports, in its minute org-state report
  (now with `epoch` + `state` per org), a newer home record than global's — global's database is
  older than the org's last move. ⚠ Only an `active` row is a claim: during a move the master
  writes its row at the NEW epoch as `frozen` before global flips (move-worker), and holding then
  would break the move's own flip precondition. Not from a revoked server, nor for an org it is not
  registered for.

- **`home_claimed`**: such a master reports the org `active` at the very epoch global knows, and
  global's record does not give the org to it: no row (deleted, or absent from a restored database,
  while `homeEpochHighWater` remembers the move), a row of `global` at any epoch, or a row naming
  that master at an older epoch. Global's record then says that global writes the org, or that
  nobody does, while the master writes it, so global holds it with the master's claim. A missing row
  is written as `global` at the epoch global knows, never 0 (a later release must not lower the
  high-water mark). A `dr_restore` hold gives way to it and keeps its `from`; a `higher_epoch` hold
  stands, and a standing `home_claimed` is not written again, whichever server reports. ⚠ A row
  naming ANOTHER server at that epoch is not this report's to weigh: nothing is written. Before
  this hold such a report did nothing, every minute: a release recorded global as home at the epoch
  the master goes on writing at, and adopting had nothing to take. Adopting takes the claim exactly
  as it takes a `higher_epoch` one; a release keeps global's record, and the master's next report
  holds the org again while it still writes it.

- Settled on the sys-admin Nodes page ("Organizations on hold", `/admin/nodes/held`): **release**
  (global's record stands; the high-water mark is made to agree) or **adopt** (the server's claimed
  record becomes global's, only from a server still registered). ⚠ The routes take `:id`, never
  `:orgId`: the tenant guard and the home gate key on that name and would refuse a sys-admin
  settling an org on hold. The settle is audited by its route (`release` / `adopt`, `entityType:
  'org_home'`, no operator code: a sys-admin's is their own org's), into the trail when the org is
  home on global after it, otherwise kept on global (`GlobalAuditEntry`, FR-29.21). The row keeps
  `released`, and the log line says who. The Nodes page raises `home_hold` per server.

- **An org's address on the internet (FR-20.72, P3-4a; `services/biz/address/org-address.service.ts`).**
  `OrgAddress {label, orgId, state: requested | active | refused | retired}`, global's record about the
  org: node state, never in a bundle, no `tenantPlugin` (so the write guard does not see it).

- **The flow.** The org admin asks on the Servers page (`POST /org/:orgId/address`). That route is
  in `GLOBAL_STATE_WRITES`, because the org is usually homed on its server. A sys-admin then
  approves, refuses or retires it on the Nodes page (`/admin/addresses/:id/…`, `:id` never
  `:orgId`). A refusal needs a reason and frees the label.

- ⚠ **A label is issued once.** The unique index covers requested, active and retired. A retired
  address answers with a notice for 12 months and is never issued again.

- **The edge** (mars' Docker nginx, `gjovanov/nginx`; P3-4e, lgr-deploy#27, live since 2026-10-27)
  holds a ZeroSSL certificate for `*.lgrai.app`, and the zone a wildcard A record beside the
  server block `org-addresses.lgrai.app.conf`. ⚠ A name with its own record (`qa`) wins over
  the wildcard. `harvex` was retired the same day: its record and vhost are gone, so the name now
  reaches LGR and answers the unknown-label 404.

- **The tunnel, lgrai.app's side (FR-20.72–20.74, FR-20.78, P3-4b; `api/src/tunnel/`).** A
  global-only `onRequest`, registered FIRST in `unified.ts`, handles every `Host` of the form
  `<label>.<ORG_ADDRESS_APEX>` whose label is not reserved. Such a request belongs to the org's
  server, never to lgrai.app: once a hook returns a `Response`, none of lgrai.app's later hooks,
  headers or cookies run (measured).

- a server that is not connected gets a 503 static notice, never a sign-in page (FR-20.75).

- Each stream gets a 256 KB credit window in each direction, used whole and never exceeded.

- ⚠ **Elysia's WebSocket wrapper turns anything but a Buffer into text.** Binary goes out through
  `raw.sendBinary`.

- ⚠ **The browser's WebSocket is upgraded inside `onRequest`**, with `server.upgrade(req, {data:
  handlers})` (Elysia dispatches to `ws.data.*`), and the hook returns a 101.

- A hop has passed the edge already and keeps the browser's address. ⚠ It is NEVER forwarded
  again: a socket gone from both pods answers offline instead of bouncing.

- The other pod unreachable: offline. Only an `offline` failure forwards, since nothing of the
  request was sent; a link lost mid-request never does.

- ⚠ **The API answers `<label>.<ORG_ADDRESS_APEX>` ONLY for the `tunnel` source**
  (`front-guard.ts#isOrgAddressHost`). The same name from the LAN is 403 `host_not_allowed`. The
  tunnel source is never held to the LAN's desktop-credential rule, and creating an org stays the
  console's.

- ⚠ The session loop drains the socket's outbound channel, so nothing in it may wait on that
  channel. An immediate answer goes out through a spawned send.

- **A master's own status page (FR-20.98, FR-20.50, P3-8b; `/settings/server`).** The supervisor
  writes its status every 30 s to `state/status.json` (`status_file.rs`: atomic, with the volume and
  the oplog's reach beside it; nothing secret is in a supervisor status), beside the node token, so
  the API finds it at `dirname(LGR_NODE_TOKEN_FILE)`. `services/biz/node/server-status.ts` joins it to
  what this database holds of the org (home, journal head, last backup, outbox, fiscal devices,
  desktops online) and to lgrai.app's last `/self` (`lastSelfAnswer`, kept by the link-alarm tick:
  the mirror's watermark), and adds the Прил. 32 fields ready to copy (т. 5, 7, 10–13: re-filed
  within 7 days of a change, чл. 52з(1)). `GET /org/:orgId/server/status`: admin or
  `admin.settings`, **404 on lgrai.app**; `GET …/server/here` answers any member whether to show
  the nav entry, 200 either way. ⚠ One server may hold several orgs: the licence is projected to
  THIS org's (plan, paid through, grace, error), never the supervisor's whole list. A file older than
  two minutes says the supervisor is not writing.

- **The declaration**, per org (`NodeState` `inspection:<orgId>`, node state, never mirrored or
  bundled): the server stands in the shop (inspected there, no path asked), or off the premises.
  Off the premises it needs a path:
  - `tunnel`, the org's address, refused (409) without the Full link (`link_not_full`) or without
    an issued address (`no_address`);
  - `overlay`, the roomler overlay, with the address an inspector uses;
  - `vpn`, the company's VPN, with the address an inspector uses.
- `PUT /org/:orgId/server/inspection`: admin or `admin.settings`, on the server only (404 on
  lgrai.app, and the home gate's 409 before that for an org written on a server). The change is
  audited (`entityType: 'server'`).
- **lgrai.app's `/self` now names each org's address** (`orgs[].address`), which is how the server
  knows the tunnel's.
- **The status page's Прил. 32 panel** shows the path, and a hint while it is undeclared, missing,
  or broken (e.g. the link went down to Control). An admin declares it there.
- `docs/supto/FUNCTIONAL-DESCRIPTION.md` §13 is the on-prem variant the spec asks for.

- **The digest's on-prem lines (FR-20.100, P3-8b; `buildServerSection`).** An org's digest is built
  on its home (FR-20.85), so on a master it gains a `server` section: lgrai.app's copy (behind by how
  much, the last page's age, from `lastSelfAnswer`), the last backup there, and what waits in the
  outbox, each red past FR-20.101's threshold (`ALARM_AT`): `unheard` (no `/self` for an hour, or
  never by an API up that long; ⚠ never just after a start, when the first tick has not run),
  `mirror_lag`, `backup_stale` / `backup_none` (only once the org's home is 26 h old),
  `queued_old`. Any alarm keeps the day off "all clear". `settings.dailyDigest.sections.server`
  (default on); never built on lgrai.app.

- **A re-point** (`desktop:repoint {instruction, node, name}` on `/ws/desktop`): an EdDSA JWS, typ
  `lgr-repoint+jws`, for ONE desktop (`sub`), its org, the master and the move's epoch, the
  master's LAN URL and CA pin; 30 days. Signed with `REPOINT_SIGNING_KEY` (sealed in lgr-secret),
  verified by the desktop against `config/src/repoint-keys.json` built into it. ⚠ The signature is
  the point: a till reaches lgrai.app through the machine's trust store, so a TLS-inspecting middlebox
  it trusts could otherwise send it to a server of its own, pinned from then on.

- **When**: at the flip (`repointOrgDesktops`, after `copied`), at every later authentication, and
  on the heartbeat (a flip on another process), each followed by `desktop:error {code: 'org_moved'}`
  and a close: a shell older than P3-6b takes that as any refusal. ⚠ Nothing of a moved org's desktop
  is written on global (`lastSeenAt` would be refused: the rows are the mirror's now).

- **The shell** (`packages/desktop/src-tauri/src/repoint.rs`, `main.rs#follow_repoint`): believes
  an instruction only under a key built into it (`include_str!` of `repoint-keys.json`), for its
  own desktop id and org (`registration.json`), above `settings.homeEpoch` (a replay cannot send
  it back), with a LAN origin `trust::may_pin` allows and the dates within a day of its CORRECTED
  clock; then `trust::confirm`s the master's CA against the pin, saves server + pin + epoch, and
  RESTARTS (`prepare_exit` + `app.restart()` from a thread: Tauri then runs `RunEvent::Exit`, where
  the single-instance plugin releases its mutex before the relaunch). Not followed: `status.orgMoved`
  and the Overview's `org-moved` banner; the next connection brings the instruction again.
  ⚠ `save_settings` keeps the on-disk `homeEpoch`, as it keeps `master`.
  ⚠ The version that starts is the same, so `reopen::after_update` opens no window: the till stands on its Overview until "Open LGR"
  is pressed, unless `openLgrOnLaunch` is on. `servers.move.desktopsNote` and `servers.moveBack.desktopsNote` say so (#1738): change
  what a till does here and change them, in four languages. A move back is told by the master, so it has to stay on until they followed.

- ⚠ **A desktop's row here is no till here** (#1738): the rows move with the org. Count the tills a master has by `lastSeenAt`, a
  node's own field no move carries (`node/setup-facts.ts`).

- ⚠ The shell and global verify ONE vector (`desktop/src-tauri/src/repoint-vector.json`, signed by
  global's own signer with a throwaway key): change either verifier and the other's test says so.

- Tests: `desktop-repoint.flow` (9), Rust `repoint::tests` + `presence::tests`, `uplink::tests`
  (the lan in health). ⚠ Not yet walked with a real shell: this PC holds a real enrolled desktop
  (a second shell hands off to it), so the walk is owed to the VM lane before the next desktop release.

## Moving an org back to lgrai.app (2026-10-27, FR-20.80, plan step P3-6c)

The org admin starts it on lgrai.app's Servers page ("Move back to lgrai.app" on the org's home
server; `POST /api/org/:orgId/moves/preflight` and `POST /moves/` with `{ to: 'global' }`). The
org's data never travels as a copy: global's mirror already holds it, and the move waits until the
mirror holds ALL of it. Global: `services/biz/move/move-back.service.ts`; the master:
`move-worker.service.ts#moveBack`. `org_moves` with `kind: 'to_global'`, `from` the master.

- **Asked** (`freezing`): global records the move and re-welcomes the master, so a records-only
  org's files travel now (`movingBack`). The master's worker (every 10 s) refuses while a till is
  open, a fiscal command prints or a job runs (`failed`). Otherwise it writes the move into the
  org's audit trail (here, the org's home) and freezes the org: `OrgHome.state: 'freezing'` at the
  same epoch. ⚠ The capture never disables an org, so a frozen org's last pages and files still go.

- ⚠ A mismatch WAITS (a page may still be on its way); only the timeouts abort: 30 min to freeze,
  6 h to drain.

- **The master** hears `done` (from `drained` or its moves) and sets its home record to
  `{home: 'global', epoch}`. It keeps a read-only copy (its home gate refuses writes). ⚠ A later move
  to that master takes the copy over when lgrai.app's record of the move back allows it (B31,
  `take-over.service.ts`), and is refused otherwise; no administrator's removal of the copy exists yet.
  ⚠ The take-over replaces the copy while the org is frozen there (`replaceOldCopy`: `discardOrg`, then
  `importCopy`): for as long as the import, its desktops' rows are missing. A desktop socket or a fiscal bridge
  that finds no row while the org is not written here, or finds it active again by the check, is never told it is
  revoked (`goneWhileAway`, #1222): a till deletes its key on that, and an admin must enrol it again.

- ⚠ B42, lgrai.app's half (`move/old-copy.service.ts`): a server's report that it removed its old
  copy of an org is dated by lgrai.app's OWN clock when it heard it (`heardAt`), never by the
  server's `at`, which is kept as said and decides nothing. A server's clock that runs ahead would
  date a removal after a later move back, and the copy that move back left would read as removed.

- ⚠ `tenureEnd` (`move/move-back.service.ts`) is the ONE place a move reads that record
  (`oldCopyRemovedAt`): the preflight and `startMove` both decide through it, so the check before a
  move and the start of the move agree. A second reader deciding on its own can start a plain move
  that the preflight offered as a take-over, or the reverse.

- ⚠ `/org-home` and `/old-copy-removed` answer only a server whose history names the org
  (`historyNames`). Any other server gets the 404 an unknown org gets, and `home` says `other`, never
  the other server's id: a refusal of its own would tell a server that the org exists, and an id
  where it went.

- the shell (`repoint.rs`) believes a pinless one ONLY for the cloud built into it (`CLOUD`, `https://lgrai.app` unless
  `LGR_CLOUD_URL` at build time): anything else is `not_our_cloud`, and a cloud one carrying a pin
  is `bad_claims`. Followed, it drops the master's pin, saves the cloud and the epoch, and restarts.
  ⚠ Without that rule a pinless instruction would send the till wherever its signer said, trusted
  through the OS store.

- ⚠ Both verifiers test the cloud cases against the one vector (`repoint-vector.json`, regenerated
  with a new throwaway key: `jwsParts`, `cloudJwsParts`, `cloudOtherJwsParts`,
  `cloudPinnedJwsParts`).

- `homeDigests` (`move/home-digest.ts`): per collection, over `homePart` (what pages carry, never
  global's or a node's own parts), canonical EJSON with keys sorted at every level (arrays keep their
  order), type-exact (`promoteValues: false`).

## Read-only where the org is not written (2026-10-27, FR-20.75, plan step P3-5, first half)

- The org's own address (P3-4) shows a static notice while its server is offline, never a sign-in
  (`api/src/tunnel/notice.ts`).

## A store's server refuses personal data at the move's borders (2026-12-19, FR-20.79, FR-25 §3.11, #1387 S1)

- ⚠ **A move's first import into the server refuses a copy that carries personal data, whatever lgrai.app's
  preflight said** (`move-bundle.ts#PersonalDataStaysError`, code `personal_data_stays`; the list is
  `personal-data/sealed-paths.ts#PERSONAL_DATA_MODELS`). It stops on the first such document, so what it wrote before
  goes as any failed import's does (`removeHalfImport`). The server reports the code with the failure
  (`failureCode`), and lgrai.app keeps it on the move (`OrgMove.errorCode`, only the codes of `MOVE_FAILURE_CODES`),
  which the Servers page words in four languages (`servers.move.failure.<code>`).
- ⚠ **A re-seed and its rollback never refuse**: only `importCopy` asks for the refusal
  (`ImportOptions.refusePersonalData`, off by default). A re-seed puts back what the server held; refused, it would
  have left the org frozen, half replaced.
- The preflight's detail names what the org holds in words (`PERSONAL_DATA_WORDS`), never a model's name.
