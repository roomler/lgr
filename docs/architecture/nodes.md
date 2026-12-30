# Nodes — the server model after FR-20's P0

**Status:** what exists on `master` after FR-20's P0 (October 2026). Production runs one node,
`global`, and every org's home is global, so nothing below changes how lgrai.app behaves today.

The target (on-prem masters, the mirror, the tunnel, moving an org) is in
[FR-20's plan, Part A](https://github.com/gjovanov/lgr/blob/feat/fr-20-offline/docs/fr/FR-20-IMPLEMENTATION-PLAN.md#part-a--architecture),
and is not built.

Specification: [FR-20](https://github.com/gjovanov/lgr/blob/feat/fr-20-offline/docs/fr/FR-20-offline-lan-master.md)
· Tracking: [gjovanov/lgr#159](https://github.com/gjovanov/lgr/issues/159)

## The node role

`LGR_NODE_ROLE` is `global` (the default) or `master`; anything else refuses to start
(`config/src/index.ts`). Code asks `nodeRole()` from `config`, never a host name or another
variable.

## Org homes

Every org has one **home**: the node that holds the authoritative copy of its data and is the only
one that writes it.

- **The record.** It is a row in `org_homes` (`OrgHome`): `{ orgId, home: 'global' | <nodeId>,
  epoch, state, since, changedBy }`. **No row means `global`, epoch 0**, which is every org today.
  `OrgHome` is node state, not tenant data: it has no `tenantPlugin`.
- **States.** `state` is `active`, `freezing`, `frozen`, `fenced` or `hold`. Only `active` writes.
- **It fails closed.** A row that disagrees with `Org.homeEpochHighWater`, or a missing row once
  that is set, reads as `hold`.
- **`db/home/home.ts`** reads it:
  - `homeOf(orgId)` answers from a 5-second cache, which `forgetHome` clears and `{ fresh: true }`
    skips;
  - `isHomeHere(orgId)`;
  - `assertHomeIsHere(orgId)` throws `HomeElsewhereError`.

## Where a write is refused

Three layers, from the outside in.

1. **The route gate.** The auth plugins run `services/biz/home-gate.ts#homeGate` right after
   `isForeignOrg`, on every route, with no exception list.
   - Off an org's home, a route that writes answers **409** `{ code: 'org_home_elsewhere' }`.
   - What writes is decided by `services/biz/route-class.ts`. A GET reads; anything else writes,
     except the POSTs in `READ_ONLY_WRITES` (reports, list exports). A route listed there must
     write nothing.
2. **The request context.** Every API request runs in a context (`db/home/request-context.ts`)
   that names its route and org. A write inside a read-only route is recorded.
   - Off the org's home, that write is refused, unless the route is in `GET_WRITERS`. Each route
     there checks the home itself.
   - At home, an unlisted one is logged, and `reads-that-write.flow.test.ts` walks every GET route
     and fails on it.
3. **The write guard.** `tenantPlugin` installs it on every org-scoped model
   (`db/home/write-guard.ts`).
   - **What it refuses**, with `HomeElsewhereError`, when the org's home is elsewhere:
     - `save` and `insertMany`;
     - every update, delete and `findOneAnd*`;
     - `bulkWrite`;
     - an update that moves documents into an org.

     That covers services, sweeps and scripts, not only routes.
   - **Legal numbers.** `Sequence` writes, which allocate every legal number, read the home fresh,
     never from the cache.
   - ⚠ **Raw driver writes (`Model.collection.*`) bypass the guard.** Each one is listed in
     `home-write-guard.flow.test.ts#RAW_WRITE_SITES`, and is either guarded by `assertHomeIsHere`
     or exempt with a reason. A new one fails that test.

## Writes that cross orgs

`homeScope()` (`db/home/home.ts`) returns the filter that keeps a multi-org write to the orgs homed
on this node:
- `{}` on global today;
- `{ orgId: { $nin: away } }` once an org lives elsewhere;
- `{ orgId: { $in: mine } }` on a master.

`homeScope('_id')` scopes a loop over `Org` itself.

**Where it's used:**
- the identity fan-outs: a password change reaches every membership of the person;
- the boot-time fiscal device reset;
- retention;
- the migrations runner;
- the schedulers: the daily digest, backups, the desktop reaper and the orphaned-task sweep.

An unscoped multi-org write is refused whole by the write guard as soon as one org lives
elsewhere.

**Joining an org refuses one homed elsewhere** rather than filtering it. That covers an invite,
registration, OAuth sign-up and desktop enrollment.

## Scripts

A script that opens the database checks the home **before** it writes, through
`scripts/lib/home-guard.ts`:
- **`assertScriptHome(orgId)`**, for a `--org` script. Off the org's home it exits with code 2,
  having written nothing.
- **`keepHomeOrgs`**, for a script that walks every org. It skips the orgs homed elsewhere, and
  stops if a NAMED org is one of them.
- **`tenantHomeScope()`**, for a collection sweep.

`unit/scripts-home-guard.test.ts` fails a script in `scripts/` that opens the database without
one.

## Data migrations

A data change a release needs is a versioned migration in `packages/migrations`, never a script
run by hand.
- **The registry.** `src/registry.ts` lists them in order.
- **The runner** runs the pending ones under a lock, records each in `_migrations`, and takes only
  the orgs homed on this node.
- **Running them:**
  - `bun run migrate` runs them by hand, `--status` lists them, and `--dry-run` says what the pending
    ones would do, for those that can say;
  - with `MIGRATIONS_AUTO=true`, the server runs them before it listens. That is off by default,
    so global runs them by hand after a deploy.
- **Never edit a released migration.** The runner refuses to start when an applied one has
  changed. A fix is a new migration.
- **Every migration is idempotent.** `migrations.flow.test.ts` re-runs each on a seeded database
  and expects no change.
- **A contract step is named in `CONTRACT`** (#980): one that removes what an earlier release
  reads, declares or writes. A master holds those while an update is watched (see Server updates).
  Nothing outside the list may depend on a step in it.

## Node state stays out of backups

`db/home/node-state.ts#NODE_STATE_MODELS` names the models that describe this node rather than an
org's data: `OrgHome`, `BackgroundTask` (whose owner is a process), and global's registration of
masters (`NodeEnrollmentCode`, `NodeEnrollmentKey`, `NodeEnrollmentKeyUse`).
- They are left out of every backup bundle.
- A restore skips such a section, even from an older bundle that carries one.

A bundle restored on another node therefore never says who is home.

## Stored file paths

`File.storagePath` and `DocFile.currentPath` are paths relative to `UPLOAD_DIR` (`<orgId>/…`),
so that a node with a different upload root can read them
(`services/biz/files/stored-path.ts`).

- **Every reader goes through `resolveStored(stored, orgId)`.** It takes either form, and maps a
  legacy absolute path from a known root onto this node's root. The known roots are this
  server's, `/app/uploads`, and `UPLOAD_LEGACY_ROOTS`. It refuses `..`, drive letters and another
  org's tree.
- **Every writer stores the relative form.** Migration `0003-relative-file-paths` rewrites the
  rows written before. A `File` row follows its bytes when the Files app moves them.
- **0003 reads the files,** so it runs where the uploads volume is mounted. It repoints a `File`
  row that a document move left behind, and lists the rows with no bytes and no document. It
  never deletes them.
- **Rollback.** Once 0003 has run, a node rolls back only to a release whose readers take both
  forms.
- **`File.sha256`** is recorded at upload. Migration `0002-file-sha256` backfills it from the bytes
  on disk.

## Masters registered with global (FR-20.2)

Global keeps a registry of the masters that may link to it (`ServerNode`, collection `nodes`), and
nothing of it exists on a master: every route below is 404 there.
- **A node is recorded under its own id,** `master-<16 base32>`, which its supervisor made once in
  `state/node.json`. Global records it and never hands out another; `org_homes` names the same id.
- **Registering takes a code and a proof.** An org admin mints a single-use code on the Servers page
  (`POST /api/org/:orgId/nodes/enrollment-codes`, 10 minutes). The master's setup sends it to
  `POST /api/node/v1/enroll` with its id, its installation id, its Ed25519 public key, and a
  `proof`: an assertion by that key (`sub` = its id, `aud` = the enroll URL, at most 60 s, a
  `jti` never seen before).
  - The code is claimed by a conditional update, so of two masters racing for it one registers.
  - Every refusal is the same message.
- **Tokens:** `POST /api/node/v1/token` takes an assertion and returns a 15-minute HS256 token signed
  with `NODE_TOKEN_SECRET`. That secret is global's only: it is required in production there, and
  empty on a master.
- **`NodeAuth` denies by default** on `/api/node/v1/*` and re-reads the row on every request. A
  revoked node, or one registered again with a new key, is refused at once.
- **One node, several orgs.** A second org joins only through the node itself, since the proof needs
  its key. The same id with another key is refused with `node_exists`; the same key from another
  installation with `installation_mismatch`; another active node on the same installation with
  `installation_in_use`.
- **Revocation is per org.** An org's admin takes their org off a node, and the node is revoked only
  when no org is left on it, so one org can never cut another org's server off.
  - ⚠ Those routes write global's registry, not the org's data. The home gate lets them through
    (`GLOBAL_STATE_WRITES`), because revoking a lost master is exactly when the org's home is that
    master.
  - ⚠ A node acts for an org only while the org is in its `orgIds`. Whatever it later sends for an
    org (the uplink, P2-2; mirror pages, P3) must be checked against that, not only against the
    org's home: a revoked master's id can be registered again, for another org.
- **The master's side** is `lgr-server register --code XXXX-XXXX` (`--server`, `--link control|full`,
  `--name`). The command only passes the code; the running service does the rest:
  - its key is `keys/node.key` (`node_key.rs`), sealed with DPAPI at machine scope on Windows and a
    `0600` file elsewhere. It is made once, and a file that does not open is a refusal, never a new
    key;
  - it makes its installation id once, in `state/installation.json`;
  - it calls global through the machine's proxy rules and the OS trust store (`https.rs`, the API's
    egress path), then proves the registration with a token and `/self`. A CA the OS store lacks (a
    TLS-inspecting middlebox's never deployed to the machine, or a test global's) is named by the
    service's own `LGR_SERVER_EXTRA_CA`, a PEM file, which the API's own calls to global trust too,
    and so does the update helper (#965, below). One that holds no certificate is an error, never
    "no extra CA": the server runs, cannot reach global, and its log says why;
  - what global answers is kept in `state/registration.json` and shown by `lgr-server status`.
  Run it again with another org's code to add that org.
- **The field lanes** register with reusable keys, gated by `Org.settings.node.ephemeralKeysEnabled`.
  Their nodes are reaped after 24 h of silence, not the desktops' 15 minutes, so a master cut off on
  purpose survives the cell. A shop's master stays permanent even when a key adds another org to it.
  - The master's side is `lgr-server register --key <key>`, or the key in `LGR_ENROLLMENT_KEY` with no
    flag, which keeps it out of the process list (plan step T-4). The enroll body then carries
    `enrollmentKey` instead of `code`, and nothing else changes.
  - The command refuses `--code` while that variable holds a key, because the two register different
    servers. Neither secret is ever printed: both travel as `register::Secret`, whose `Debug` is
    `<redacted>`.

## The uplink, global's side (FR-20.52)

A registered master holds two sockets to global, `wss://lgrai.app/api/node/v1/uplink?ch=interactive`
and `…?ch=bulk` (`api/src/websocket/uplink.ts`, mounted on global only).
- **The URL carries no credential.** The first frame is `hello`, with a node access token, the
  URL's channel and the supervisor's per-boot `bootNonce`. It must arrive within 10 s, and nothing
  else is heard before it.
- **Global answers `welcome`:** the server time, the lowest master version it talks to, and per org
  its home, home epoch, state and link level.
- **The master pings every 30 s.** A socket silent for 75 s is dead (4408).
- **Every 30 s global re-reads the node's row.** A revoked node gets 4403, which stops the uplink
  and never the shop; a new key gets 4401, so the master authenticates again. A revocation also
  tells the node's sockets at once.
- **Presence** is one row per node and channel in `node_presence`; its unique index is the clone
  check.
  - The same supervisor reconnecting carries the same `bootNonce` and takes its own place back. Its
    older socket is closed 4409.
  - A holder silent for 75 s is dead, and any boot may take its place.
  - A knock under another `bootNonce` at a holder heard within 75 s proves nothing by itself: a
    supervisor started again inside those 75 s knocks at its own dead holder whenever the old
    connection's close never reached global (a power cut, a cut line, global's own process
    stopped). The knock opens a contest on the holder's row, keeping the first knock's time while
    knocks repeat, and is closed 4411 `presence_contested`. The master tries again by itself, and
    once the holder has been silent for 75 s its place is free.
  - Only a `hello` knocks. A connection whose tick finds its row gone takes it back as last heard
    (the row never says a master was heard when it was not), and one whose tick finds another boot
    in its place is closed 4411 without opening a contest: its master's next knock decides.
  - ⚠ A clone is two supervisors with the same id alive at the same time (FR-20.8, FR-20.51): a
    cloned disk, or a restored copy running beside the original. It is proven when the holder is
    heard more than 10 s after the knock of a contest younger than 10 minutes, and the next knock
    of the boot that opened that contest raises the alarm (another boot's contest proves nothing
    about a third). The alarm is the node's: that knock gets `clone-alarm` at once, and every other
    socket of the node, on either channel and any pod, on its next tick. All of them are suspended
    (`isTrusted` is false), and the node keeps `cloneAlarm`. The alarm stands across reconnects
    until an admin revokes the node and the real machine registers again.
- The front nginx's `location /` already carries WebSocket upgrades, with a 300 s read timeout that
  the 30 s pings keep open.
- **The supervisor's side** (`packages/server/src/uplink.rs`) is one task per channel, for as long
  as it runs:
  - Unregistered, it waits; `lgr-server register` wakes it at once.
  - To connect, it fetches a token and opens the socket on the TLS stream `https.rs` makes,
    through the machine's proxy rules and the OS trust store.
  - It pings every 30 s, and replaces a socket that hears nothing for 75 s.
  - 4403 stops the uplink until the master is registered again, and never stops the shop. Other
    failures back off with full jitter, 1 s to 5 minutes.
  - `lgr-server status` shows each channel, and `CLONE ALARM` when suspended.
- **Control (P2-3a).**
  - `health` every 60 s on the interactive socket: versions, uptime, the children's states, the
    data volume's free space, and the API's account (ok, open POS sessions, receipts in flight,
    clock trust).
  - Global keeps the latest on the node, sanitised (known fields only, bounded, at most one per
    20 s, never from bulk or a suspended socket). The Servers page shows it with each channel's
    presence and the clone alarm.
  - A master older than `NODE_MIN_MASTER_VERSION`, or naming no version, gets `master_outdated`.
    It stays connected for its update, and `isTrusted` is false.
  - `/admin/nodes` lists every master across orgs, for the `BACKUP_SYS_ADMINS` allow-list.
- **What a master sent (FR-20.54, AC 26).** Global keeps a record of each master's traffic in
  `node_traffic` (`services/biz/node/node-traffic.ts`): per UTC day, link level, channel
  (`interactive`, `bulk`, `http`) and kind of message, how many and how many bytes, and what that kind
  carries: `control`, `mail`, `documents`, `mirror`, `tunnel`, `move`, or `unknown`. It is what
  proves "Control means control": at Control, a day holds `control` rows, `mail` or `documents`
  only for a relayed service the org turned on, and `move` only for the export of a server that was
  replaced and came back (*Promoting lgrai.app's copy*, FR-20.84).
  - Counted when received, whatever global then answered: a page global refused was still sent. Only
    an authenticated master's traffic counts (frames after `hello`, requests with a node token).
  - ⚠ A kind comes from a closed list in that file, never from what the master wrote: a frame type
    or route not on it is `other`, which carries `unknown`. A new frame or `/api/node/v1` route goes
    on the list with what it carries.
  - Counted in memory and written every 30 s by the `node-traffic` scheduler on each pod (rows from
    several pods add up), and once more on a graceful stop. Kept 90 days.
  - `GET /api/admin/nodes/:id/traffic?day=YYYY-MM-DD` (or `?days=N`, 7 by default), for the
    sys-admin list.
- **The link level is re-read with the row (FR-20.54).** When a master registers again at another
  level, its bulk socket is closed 4410 `level_changed` and welcomed again, so the pump pages only
  what the new level allows; below Full its remote users' streams end, and an org's address answers
  like none (remote access through lgrai.app is Full only). On the pod that took the registration at
  once, on the others within a tick.
- **Alarms (P3-8, FR-20.101).** The health frame also says the volume's size, how far back the
  oplog reaches (once it wraps: until then nothing is lost however long a capture stops), the
  server's clock (lgrai.app keeps the skew), its newest backup, the orgs it is fenced for, and what
  waits for the internet. From that and the mirror, lgrai.app raises: the mirror over an hour behind
  while the uplink is up, a backup older than 26 hours (or none, a day into serving its orgs), disk
  under 10 % free, an oplog under seven days, a fenced server, a clock over two minutes off. A
  frame older than ten minutes raises nothing. "No backup at all" is read only from a frame in
  which the server's API answered (`api.ok`): a frame built while the API starts, stops or is busy
  carries no account of it and says nothing about backups (#710). The Servers page shows a server's alarms (a lag only
  its own org's), and the Nodes page every master's, with its link and last backup.
- **The master's own status page (P3-8b, FR-20.98).** On the server, for the org's admins, and
  offline above all: Settings → This server. The supervisor writes its status to
  `state/status.json` every 30 seconds, whether the uplink is up or not, and the page joins it to
  what the server's database holds of the org: its processes, disk and oplog reach, the update, the
  link and the mirror's pacing, the journal and how far lgrai.app's copy holds it, the last backup,
  what waits for the internet, the fiscal devices and the desktops online. It also lists the
  Прил. 32 fields (installation type, data location, database address, protocol, topology), ready to
  copy, with the reminder that the trader re-files them within seven days of a change. A status older
  than two minutes is shown as such. lgrai.app has no such page: its Servers page says what it hears.
- **The daily digest (P3-8b, FR-20.100).** An org written on its own server gets its digest from
  that server, and the digest says how far lgrai.app's copy holds the org, the last backup on the
  server, and what waits for the internet, each line red past the threshold the Servers page uses.

## The database's history: thirty days (FR-20.15)

The copy on lgrai.app, its reconcile and a move read the master's oplog (FR-20.61), and a capture
stopped longer than the oplog reaches loses its place and sends everything again. FR-20.15 asks that
the oplog reach back at least thirty days. The supervisor holds that with mongod's own minimum
retention, not with a size (`packages/server/src/oplog_retention.rs`):

- **mongod keeps every entry younger than thirty days, whatever the oplog's size.** Every start
  of mongod carries `--oplogMinRetentionHours 720`, whatever the disk says, and a routine reads what
  mongod keeps now (`serverStatus().oplogTruncation`) as soon as mongod answers, then every 15
  seconds, and sets it with `replSetResizeOplog` when the rule says otherwise. While it has never
  read the free space, each look first reads it up to three times, five seconds apart. The oplog grows past its 2 GB cap while its entries are younger, and is cut
  back to the cap once they are older. A database made before this comes under it at its next
  start, with nothing resized by hand, and nothing measures a write rate or guesses a size.
- **The disk is the bound.** That growth has no bound of its own. Below the larger of 10 GiB and a
  tenth of the data's volume free, the routine gives the thirty days up, and mongod cuts the oplog
  back to its 2 GB as it is next written. It takes them up again only once the larger of 20 GiB and a
  fifth of the volume is free, so a disk at the edge does not flap. Nothing of it is remembered on
  disk, where a restored disk could contradict it: a start begins with the minimum, and the rule
  then reads the free space of the moment, and the space between the two lines as room.
- **A free space that cannot be read** (a failed `statvfs` or `GetDiskFreeSpaceExW`) keeps the
  thirty days only while a reading this run made at most 15 minutes earlier left room above the
  floor. Past that, or with no such reading at all (a start, after three reads five seconds apart),
  the routine gives them up and says the free space is not known. A give-up cuts the history at the next write, for good, so one failed
  reading must not cause it; keeping them with no reading at all is the growth with no bound that
  the floor is there to stop. The reading is held in memory only.
- **Why every start carries the minimum.** mongod forgets a minimum set while it runs when it
  restarts, and the supervisor restarts it (after a crash, or `lgr-server restart mongod`) from the
  description it made at boot. Started without the minimum, its first writes would cut everything
  past the 2 GB before the routine's next pass, while the status still said kept. Started with it, a
  restart comes back keeping the thirty days: a give-up still due is applied again within one pass
  (at most one pass of growth), and a restart with more than the floor free takes them up again.
  What mongod says is the truth, not what was sent: every pass reads the value mongod has.
- **A restart does not leave the routine refused.** The two routines that change mongod as its
  administrator, this one and the compatibility version's, share one client, kept across mongod's
  restarts. A kept client sends back the cluster time the last mongod signed. A mongod that cannot
  verify it refuses every command from that client: one restarted moments ago and still loading its
  signing keys, or another database put in place of the old one. The client is then replaced and
  the command sent once more. mongod refuses before it runs anything, so nothing runs twice. The
  oplog window's reading keeps a client of its own, which is not replaced yet: after such a restart
  the window can be unknown for a moment.
- **It is said.** The supervisor's status carries `oplogRetention` (kept or not, and why: being
  checked while mongod starts, the disk under its floor or not yet back past the margin, its free
  space unknown, a change the database did not take, a database that did not answer), the master's
  status page shows it on the line under the database history, and the health frame carries it as a
  field of its own. The page shows it in red whenever something is wrong (not kept, a reason other
  than being checked, an error), and while the window that is measured is shorter than thirty days
  it says how far the history reaches so far, never "at least thirty days". lgrai.app stores none of
  it: its alarm still reads the window that is measured, under seven days.

**What it costs.** Thirty days of the master's writes, twice: the oplog's entries, and the
pre-images of the captured collections (switched on for the capture with no expiry), which mongod
keeps as long as their oplog entries. An update's oplog entry is its change; its pre-image is the
whole document before it, so the pre-images are often the larger part. A cut gives no disk back: the
files keep the size they reached and mongod reuses them. Giving up stops the growth; it frees
nothing.

**Why these lines.** A shop's ordinary day is in the order of ten megabytes of both (an estimate
from its documents: an invoice of twenty lines, with its stock movement, stock levels, audit and
journal rows, is about 0.1 MB), so thirty ordinary days are well under the 2 GB cap. What grows the
history past it is the large day: an org moving onto the server writes its whole data once more,
and a change to every product of a large catalogue about a hundred megabytes. The floor is what is
left for everything else once the history stops growing: the data's own growth (10 GiB holds
hundreds of a shop's days), a night's backup and an update being unpacked. The margin, another floor's worth,
is larger than thirty days of a shop's writes, so a master that takes them up again does not fall
back under the floor from its own history. A larger volume holds larger orgs, hence the shares.
How a master is sized for it: [server-install.md](../guides/server-install.md#what-the-machine-needs-fr-2013).

## Desktop updates through the master (FR-20.56)

A master keeps the desktop release for its tills, so they update with the internet down and the
GitHub token never leaves global.
- **Every 6 hours** (and at once after a registration), the supervisor asks global which release is
  current: `/api/node/v1/desktop-release`, with its node token, returns the version, its files and the
  updater signature per platform. It downloads the files it lacks through the public
  `/api/desktop/download/<version>/<file>` (`packages/server/src/desktop_releases.rs`).
- **The layout:** `<data>/desktop-releases/<version>/` holds the files and their `release.json`, and
  `current.json` names a version only once all of its files are whole. The current and the previous
  version are kept.
- **The master's API** (`release-cache.ts`, `LGR_DESKTOP_RELEASES_DIR`) answers its tills'
  `/api/desktop/v1/update`, `latest-release` and `/api/desktop/download/*` from that directory, linked
  on its LAN address.
- ⚠ **Nothing in this chain is a trust boundary.** Each till verifies the updater signature against
  a key pinned in its binary. What is checked here protects the shop's disk: versions, names, sizes
  and paths.
- **The GitHub token is optional.** The repository is public: global reads a release anonymously and
  streams its files from their public download address (`github-release.ts`); a token only raises
  GitHub's API limit.

## Server updates (FR-20.20)

How a master is to take an update with no gap that anyone selling sees, and keep its way back open
for days after the confirmation, is designed in [Updates without a gap](updates-without-a-gap.md).
This section says what is built.

A master updates itself, with roomler's rules: versioned installs, two signatures, a maintenance
window, rollback from disk. Global's side (plan step P1-8a):
- **The release** (`server-release.yml`) publishes, beside the MSI, the .deb and the tarball, an
  **update bundle** per target: the whole home under one top-level directory (`.zip` on Windows, the
  tarball on Linux). Each has a minisign `.sig` with the desktop updater's key, checked in the
  workflow against the `updater.pub` a master's package carries, and a GPG `.asc`; the signing runs
  on a tag or any dispatch, so a dispatch proves the keys before a tag needs them.
- **A tag publishes its rehearsal** (2026-10-30). The signed dispatch the field lanes test is
  published as it is: a `server-v*` tag on the same commit finds that run (`adopt`), builds
  nothing, re-checks every checksum and signature, and publishes those bytes. Only a tag with no
  such dispatch (its artifacts expire after 14 days) builds and signs anew, and says so on the run
  page. Build provenance is made by the run that built the bytes (the `sign` job), so it names the
  dispatch, not the tag.
- **The offer:** `GET /api/node/v1/server-release` (node token) names the version a human promoted
  (`SERVER_RELEASE_VERSION`; prereleases count, since the promotion is the gate) and, per target, its
  bundle with the `.sig`, the `.asc` and the sha256 inline. A target missing any of them is left out,
  and with none the answer is 204 (`node/server-release.service.ts`).
  - **A Mac** (FR-20.149) names its platform in its `User-Agent`, `lgr-server/<version> (macos-arm64)`, and is offered its own build
    alone. Every other server names none, and is answered the same bytes whether the release has a Mac's build or not. A Mac whose
    release has none is answered with the version and no target, so that its status says so and not "up to date".
  - **Promoting is a commit to lgr-deploy**, never an edit on the cluster (2026-12-03, first used for
    0.1.14). Its *Promote a server release* workflow, or `scripts/promote-server-release.sh` there by
    hand, reads the release the way this service does, then downloads each bundle and checks its
    sha256, its minisign signature against the updater key of this release AND of the oldest master
    the hub serves (`NODE_MIN_MASTER_VERSION`), and its GPG signature. Only then does it move
    `SERVER_RELEASE_VERSION` together with the pod annotation that restarts the API onto it.
  - A version below `NODE_MIN_MASTER_VERSION` is refused. Going back to an older one takes
    `--allow-lower`: a master already past it keeps what it runs (it never installs an older
    version), and the rest are offered the older one. The runbook is lgr-deploy's
    `docs/PROMOTE-SERVER-RELEASE.md`.
- **The bytes:** `GET /api/node/v1/server-release/<version>/<bundle>` streams that version's bundles
  and nothing else of any release.
- ⚠ Not a trust boundary either: the master checks every byte against keys built into its own
  package, and never takes a version older than its own.

The master's side, versioned installs (plan step P1-8b, `packages/server/src/{install,pointer,helper}.rs`):
- **One directory per version** under the install root (`C:\Program Files\LGR Server\`,
  `/opt/lgr-server/`): `versions/<v>/`, made only by `lgr-server update install-bundle`. A bundle is
  unpacked with the OS's own tar beside `versions/`, checked against its `HOME.json` (name, target,
  version, and the files and bytes it says it holds; no link leaving it), and renamed into place. A
  directory there is complete, or it is not there.
- **The packages carry the bundle, never a version.** The MSI and the .deb install a bootstrap and the
  bundle under `installer/` and run `install-bundle`, the code the helper uses. An upgrade leaves the
  previous version on disk to go back to, and Windows Installer and dpkg never delete one. The MSI's
  rollback runs `update undo` (a first install leaves nothing).
- **The pointers.** The service: `LGRServer`'s image path / `/opt/lgr-server/current`. The helper
  (`LGRServerUpdate`, LocalSystem; `lgr-server-update.service`, root): the last known good version,
  never the attempt, so a build that cannot start is not what rolls itself back. The Windows firewall
  rule follows the service's exe.
- **`update/state.json`** (SYSTEM's or root's, readable by the service): `current`,
  `lastKnownGood`, `previous`, the `attempting` switch (written before the pointer moves), and the
  versions that `failed`. Never a downgrade, never a version that failed, and two versions kept.
- **The watch.** After a switch the helper confirms the version once the supervisor and the API have
  run 5 minutes by the supervisor's own account, and goes back, from disk and offline, on 3 restarts
  in 10 minutes, on 3 minutes down, or with nothing clean by 20 minutes. It runs after every switch
  (the MSI starts it; the Linux unit pulls it in at every start) and at boot, and `reconcile` makes the
  pointers agree with the state after a crash.
- **The watch sees the API** (B44). The supervisor counts its API since its process started, and its
  status says it as `apiWatch` (`supervisor.rs#ApiWatch`; `null` with no control socket to ask).
  Every start of the process starts the counts and `underWatch` again: a switch, and also a reboot,
  a restart after a crash, an operator's restart of the service, and on Linux the night's re-exec in
  place (#370). A reload in place (setup) keeps them.
  - `exits`, each exit of the API the supervisor did not ask for and each start that failed (a
    restart or a stop it was asked for is none), and `exitSecsAgo`, how long ago the latest 32 were;
  - `served`, and `notServingSecs`: how long the API has not served (its `ok` on its control socket),
    `null` while it serves. Under watch the supervisor asks each second and counts from the exit or
    the first ask that found it not serving. Once clean it asks nothing more (each ask is about seven
    reads of the database): the time is then what the asks of others saw (the helper's watch,
    `lgr-server status`, the uplink's health, each of which asks just before it reads), from the
    first ask that found it not serving to the latest, and never "down since it went clean" for an
    API nobody asked. ⚠ Never before it first served in this process: that start runs the
    migrations of every release skipped, and only the 20 minutes may judge how long those take;
  - `underWatch`, the word the tills' turn reads (B56): the version that runs is still under watch,
    its API has not yet served `cleanSecs` (the helper's 5 clean minutes, as `update/helper.json`
    tunes them) with no exit. Then it is `false` for the rest of the process. A status without it, a
    supervisor from before B44, is unknown, never clean (`helper::under_watch`).

  The helper's watch reads both at every look and fails a version by its own numbers: 3 exits in 10
  minutes (`its API exited 3 times within 10 minutes`), or 3 minutes with no API that serves. Each
  exit counts once, an exit before the watch began counts by its age, and a new supervisor process
  counts from its own. A supervisor of another version, or one that says nothing of it, is watched as
  before. `lgr-server status` prints `api      serving, 0 exits since the start; under watch until it
  serves 300 s with no exit`.

  ⚠ The helper that watches a switch is the last known good version's (the helper's pointer,
  `pointer::point_helper`), never the version switched to. So the first switch to a B44 build is
  watched by a helper from before B44, which ignores `apiWatch`: B44 protects a switch only once a
  B44 version is the known good one, from the switch after that.
- **Only the version watched confirms itself** (#1062). The supervisor's status carries
  `homeVersion`, the version its home's `HOME.json` says it is. That is never `version`, the
  binary's: a bundle is one binary, and its home says which version it is. The watch counts the
  clean minutes only of a supervisor whose `homeVersion` is the attempt's.
  - A package on Linux moves `current` and restarts nothing, so the process that answers is the
    version before, with hours of clean uptime that say nothing of the new one. That is neither a
    confirmation nor a failure, and the 20 minutes do not run against it.
  - Once such a process has answered for 30 s, the helper ends its run and leaves the attempt as
    it is. 30 s is longer than a switch's own restart leaves the old process answering: on Linux
    the restart is `--no-block` and the unit is deactivating at once; on Windows it waits for the
    stop.
  - The 30 s are one process's. A look that sees the service down, or another PID, starts them
    again. So an operator's restart inside them is watched by that same run: the helper's start it
    asks for merges into the one running. That holds even when the new process answers before it
    has said its version.
  - The service's next start runs the new version and pulls the helper in, which watches it then
    like any switch. Until then the supervisor does not wake the helper, neither for this version
    nor for any newer offer (`installed_by_package_waiting`: an attempt the package marked, for a
    version that does not run).
    - The helper could only find the version waiting, and nothing newer installs before it was
      watched, except through a run of the helper already downloading when the package came
      (#1069, below).
    - The update status says `deferred`, reason "installed, it runs from the server's next start",
      and counts no window against the tills.
    - An attempt the helper or an operator marked is still woken for, where the automatic update
      runs (a registered master, `UPDATE_AUTO` on, an offer). With the service not running it, their
      switch stopped half-way, and the helper's run finishes it. `reconcile` moves pointers that
      were not moved.
    - A switch whose restart was lost is restarted by the helper (`restart_lost`). On Linux the
      switch's restart is one `systemctl --no-block restart`, which systemd refuses while its bus is
      away. The pointers were already moved, so `reconcile` would restart nothing, and every later
      run would find the version before still answering. When the watch says so, the helper restarts
      the service at an open gate, after a backup of its own, once a run, and watches again.
      - ⚠ The backup is taken again because the data has moved on since the switch's own one: by a
        day of sales when the gate stayed shut until the next night. No backup, no switch.
      - ⚠ After the backup the helper watches again, whatever the backup came to, and tries the
        restart once a run. The pointers name the new version already, so a start of the service
        during the backup runs it: that start ends the backup (it stops the API that takes it), and
        its start of the helper merges into this run. A run that ended on the failed backup would
        leave the new version running with nothing watching it.
      - The gate is the automatic update's: `UPDATE_AUTO` on, the window, no till open, the network
        settled. It is asked over `update-gate` (#1069), which a master that is not registered
        answers too, so an air-gapped master's `update apply` whose restart was lost is finished at
        its next open gate. Where automatic updates are off it never opens, and an operator's
        switch waits for their own restart; `update apply` reports a restart that systemd refused.
    - Nothing in the server restarts the service for a version a package installed: not the
      package, on purpose, not the helper, and not the night restart, which re-executes the version
      that runs. A start for any other reason runs it (a reboot, an operator's restart, or
      `Restart=always` after the version before exits), and the helper watches it from that start.
      Until then no automatic update installs, and the status says what waits.
  - At boot the helper starts after `network-online.target`, as the service does. Started earlier,
    its watch would count the service's wait for the network as the new version down, and three
    minutes of that would fail an attempt that never ran. A version a package installed is
    watched at a start, which is often a boot.
  - ⚠ A service seen down for 3 minutes is a failure even when only the version before answered,
    so an operator's stop inside the 30 s reads as one. A version that exits at its first start,
    between two looks, is seen the same way: a refusal (exit 7 or 8) that systemd does not restart.
    That one must be gone back from.
  - Meanwhile the status says so: `waitsForRestart` names the version the state points the service
    at when it is not the one that runs, and `lgr-server status` prints
    `update   1.0.2 is installed and waits for a restart: this is 1.0.0, …`.
  - The night restart for replaced libraries does not wait for that start (`night_restart.rs`
    `decide`). It holds only while the helper watches the version that runs, and the waiting
    version's `deferred` status is no update installing tonight. The version before restarts in
    place for its libraries as on any night, and the new one goes on waiting for the service's next
    start.
  - Windows never gets there: the MSI stops the service before its action and starts it after, and
    `update apply` restarts it, so what answers after either is the new version.
  - ⚠ A helper from before #1062 (0.1.15 and older) still confirms on uptime alone. A .deb of the
    first version with this change, installed without a restart, is watched by that older helper,
    and can still be confirmed by the process before it. So on Linux the package's install prints
    "Restart the service now …" when the last known good version is older than 0.1.16
    (`WATCHES_ONLY_ITS_VERSION`), and the install guide says the same.
    - The release number alone decides, so it holds only while every 0.1.16 a machine runs was
      built from a commit with the fix. Master has said 0.1.16 since #1073, which merged before
      it: a build of master from between the two calls itself 0.1.16 and has the old helper. No
      such build is to be released or installed.
    - Until that restart the version before still answers for the server: `lgr-server status`
      cannot say the new version waits, and its supervisor still wakes the older helper for a newer
      offer, which an automatic update can install over the waiting version.
- **One start of the helper does all of an update** (#1072). On Linux the helper is a `Type=oneshot`
  unit, and `TimeoutStartSec=10h` is sized for the longest start the code allows.
  - That start is a switch of the helper's own whose restart systemd refused and whose late restart
    then fails, every step at its own limit. It comes to just under 8 hours with the default
    tuning, which leaves room for the unpack and the checks of the bundle:
    - the download (2 hours at most) and the backup before the switch (2 hours and a minute);
    - a second backup before the late restart (`restart_lost`, #1062; 2 hours and a minute more);
    - three watches of about 20 minutes each: the switch's, the late restart's, and going back;
    - up to ten waits for the update lock (5 minutes each), four questions to the supervisor's
      gate (70 seconds each), and the first look for the offer (90 seconds).
  - The download, the backups and the watches stop at their own limits, and the unit's limit stops a
    helper stuck past them. The unpack, the hashing and `systemctl` have no limit of their own.
    They are bounded by the disk and by D-Bus.
  - Until #1072 the limit was 45 minutes, sized for the watch alone. systemd stopped any start whose
    steps together ran past it, and the supervisor woke the helper again an hour later in the
    window, to the same end.
    - A start stopped in the download or the backup had written no last attempt, and in the window
      the status said only `installing`, which also holds the night restart.
    - A start stopped in a watch had marked its attempt, and the next start resumed it.
    - Only the journal shows systemd's timeout.
  - ⚠ **A unit reaches a machine only with its package** (`apt install`). An automatic update
    unpacks a version and moves the `current` and `lkg` links, and runs no package script. A master
    that has only updated itself keeps the 45 minutes its package installed until its next package
    install. Bringing the limit to those masters is #1072's next step.
  - The limit applies to whichever helper runs, which is the last known good version's binary. A
    switch after a long backup is decided by the gate asked again after the backup (#1069), so a
    backup that ends past the window ends in no switch.
  - ⚠ A helper of 0.1.15 or older asks the gate only before its backup, and takes the lock after
    it. It runs under the new limit wherever the package that brought the limit did not become the
    last known good version: its version was refused, or gone back from. Its switch, and the
    restart with it, can then come up to about 2 hours after the last open gate it saw: past the
    window, possibly with a till open. The 45 minutes had cut such a start short, by accident. It
    needs all three: that package, an offer of a newer version, and a backup that runs past the
    window.
  - Nothing that serves waits for the helper's start. `lgr-server.service` only `Wants=` it, with no
    ordering, the path unit only triggers it, and the helper's own start
    (`pointer::start_helper`) is `--no-block`. Two things do see a long run:
    - at boot, `systemctl is-system-running` says `starting` until a helper pulled in at boot ends;
    - a package's install waits for the update lock, 10 minutes at most. The helper holds the lock
      around its decisions and an unpack, never through the download or the backup (#1069), and
      neither did a released one (0.1.15 and older). Only master builds between #1059 and #1069
      held it through the backup.
  - The Windows helper is a service of its own and has no such limit.
- **What the version gone back to meets** (#980, `migration_hold.rs`, `migrations/start.ts`). The
  supervisor reads the helper's state when it builds the API's environment, and tells the API
  (`LGR_MIGRATIONS_CONTRACT`, `LGR_MIGRATIONS_FAILED_VERSIONS`, `LGR_SERVER_VERSION`):
  - while the attempt is its own version, or the state cannot be read, `hold`: the start holds the
    contract steps (`registry.ts#CONTRACT`: the ones that remove a field, a collection or an index an
    older release reads) and runs the rest. Once the version is the last known good, the supervisor
    asks the API to run them (`POST /migrations/release` on the control socket), once for each start
    of the API, since a respawned API is given the same environment. The status says what waits
    (`api.migrations`);
  - any other start of an installed server, `try`: a contract step that fails waits for a later
    start, and the start goes on;
  - every start applies again what a version that failed its confirmation applied: the version gone
    back to wrote in the old shape meanwhile, and every step is convergent;
  - a change of meaning (0023's line totals) is not held, because the new code reads it at once. The
    version gone back to reads such data its own way until the next update applies the step again.
  - ⚠ The API never reads the helper's state. Bun opens every file without FILE_SHARE_DELETE on
    Windows, so a read that overlaps the helper's save fails its rename over the file (measured: 2,570
    of 6,794 saves refused under `readFileSync`). Rust's std shares delete
    (`migration_hold.rs#reading_the_state_never_fails_the_helpers_save`).
- **And the database's history** (FR-20.15): going back to a version from before the thirty days gives
  them up. Its supervisor starts mongod without `--oplogMinRetentionHours` and runs no routine, so
  the first writes cut the oplog back to its 2 GB, and everything older is gone (see
  [the database's history](#the-databases-history-thirty-days-fr-2015)).
- ⚠ **The service account may start the helper and nothing else** (its service DACL; the Linux unit is
  pulled in), and the helper reads nothing it acts on from the data directory, which that account may
  write (AC 59). Its view of the service's health comes over the supervisor's pipe, opened at
  identification level: the account holds SeImpersonate.
- The upgrade lane in `server-release.yml` proves it on the Windows runner (the MSI, the SCM) and
  under the Linux runner's systemd: an update confirmed, a broken one rolled back by itself and
  refused after, an uninstall that keeps the data.

Updates that come by themselves (plan step P1-8c, `updates.rs`, `helper.rs`, `signatures.rs`, `pgp.rs`):
- **The supervisor decides WHEN.** Every 5 minutes, and the offer every hour: an available version
  newer than the running home's `HOME.json` (and not one that failed) is installed only inside
  `UPDATE_WINDOW` (22:00–06:00 by default, the machine's own clock and zone), with no POS session
  open and no fiscal command in flight by the API's own account (one that cannot say is busy), and
  not within 10 minutes of a change of the LAN addresses. Then it wakes the helper: StartService
  (the service account's one right on `LGRServerUpdate`), or the file `lgr-server-update.path`
  watches (`/var/lib/lgr/run/update-wake`). `UPDATE_AUTO=off` stops all of it; `update apply` still works.
- **The helper decides WHAT.** It asks the supervisor (IPC `update-context`) for the gate, a node
  token and the supervisor's egress, and fetches the offer ITSELF through that egress (D-15: the
  supervisor owns every way out, so the machine's proxy rules apply). The bundle goes into
  `update/staging/`, capped at the offered size, then: its sha256 against the offer, the minisign
  signature against the updater key this binary carries, on Linux the release GPG key (roomler's
  subkey `5DB8221F…`, pinned), unpacked, on Windows WinVerifyTrust on the version's exe and a signer
  named exactly `G ROX LTD`, and the version read from inside the bytes, which must be the offered
  one. The gate is asked again before the switch: a till may have opened during the download. A TEST
  build also takes the update keys its field lane names (see Licences, test builds), and logs it.
- **The helper's trust** (#965): the OS store, the CA its own environment names, and the CA the
  server's SERVICE is configured with, read from the OS's configuration of it (`service_env.rs`). On
  Linux that is `lgr-server.service` as `systemctl show` reports it: `Environment=`, drop-ins
  included, then each `EnvironmentFile=`, which overrides it. On Windows it is the `LGRServer`
  service's `Environment` value. Its calls cross whatever middlebox the supervisor's cross (they go
  out through its egress), and its unit is not the service's: until #965 an administrator who named
  the middlebox's CA on the service had a master that ran and never updated.
  - ⚠ Never from the supervisor: not its environment (`/proc/<pid>/environ`), not anything it
    answers over IPC. Those are the service account's, and that account must not choose what root
    or SYSTEM trusts.
- **Air-gapped:** `lgr-server update apply <bundle> --sig <file> [--asc <file>]`, the same checks on a
  copy made in `update/staging/`, switched now and watched.
- **Seven windows kept by open sessions** raise the alarm: the status's `update.alarm` and the
  health frame's `update`, and a logged error. Nothing is ever forced.
- **The states** (`update.state` in the status and the health frame, `updates.rs#status_of`):
  `up-to-date` (nothing newer is offered), `installing` (offered, the gate is open, and no attempt
  failed for it since the helper was last woken), `deferred` (the gate is closed: `reason`,
  `blockedWindows`, `alarm`, and `inTheWay`, what kept the last of them, FR-20.146, a backup at work, one that hangs and a switch called off among them, FR-20.150; or a SUPTO version waits, `suptoWaiting`), `failing` (#952, below),
  `not-versioned`, and `image` / `manual` where nothing here installs (FR-20.12).
- **An attempt that failed says so** (#952). The helper writes its last attempt to
  `update/last-attempt.json` (whole: a temporary file, flushed, renamed; `install::LastAttempt`):
  `version` (empty when it failed before it read the offer), `at` (Unix seconds) and `error` (none
  when it switched, or did not switch now and nothing went wrong: a closed gate, or another install
  that switched first). ⚠ A record another install wrote while the attempt ran (a package refused
  during the helper's backup) is kept, and the attempt's own outcome is the next one's to say
  (#1069). A refused download, a bundle that
  does not verify (size, sha256, a signature, its SUPTO version) and no backup before the switch are
  all errors there. While the last attempt failed for the version offered, and the supervisor has not
  woken the helper again since, the state is `failing` with `error`, `failedAt`, `nextTryAt` (an hour
  after the last wake in an open window, the window's start outside it, none while tills keep it or
  updates are off: `reason` then says why) and the tills' `blockedWindows` / `alarm`. A newer version
  offered, or a later attempt that went well, ends it; a wake makes it `installing` again until the
  helper records otherwise. A transient error still retries an hour later; only the words change.
  ⚠ Only `installing` holds the night's restart for libraries (`updates::holds_night_restart`): an
  update failing every night must not keep the new libraries out too. Global keeps `error` (200
  characters), `failedAt` and `nextTryAt` (never more than a week ahead) on the node's health; a
  global from before #952 drops the whole `update` of a frame whose state it does not know.
- **A SUPTO version waits for its declaration** (FR-20.50, plan step P3-8c). A change to Прил. 29
  functionality or to the database structure is a new SUPTO version, which the producer declares to
  НАП. Each release says which version it is (`lgr-server-<v>.supto` beside the bundles, `supto` in
  the home's `HOME.json`), and lgrai.app's offer says whether it is declared. Once anything is
  declared, an undeclared new version is not installed: the supervisor does not wake the helper (the
  status says which version waits, and lgrai.app raises `supto_waiting`), the helper refuses it too,
  and once it has the bytes it checks that the bundle is the version the offer named. A build within
  the version that runs is not a new SUPTO version and updates as usual. lgrai.app's own deploys wait
  the same way (`deploy-prod.sh`).
- **An org's address on the internet** (P3-4a, FR-20.72): `<label>.lgrai.app`, where the people of an
  org written on its own server reach it from anywhere, through lgrai.app (the tunnel, P3-4c). The org's
  admin asks for it on the Servers page; a sys-admin approves it on the Nodes page. The label is the
  org's name in its address (its slug) when it is asked for, a rename does not move it, and a label is
  issued only once: a retired address shows a notice for a year and is never anyone else's. Only an org
  whose licence includes its own server can have one, and not for a reserved name or one the zone
  already serves.
- **Reaching an org through its address** (P3-4b and P3-4c, FR-20.73, FR-20.78). lgrai.app hands
  everything on the address to the org's server, over the server's own connection to lgrai.app, and
  adds nothing of its own: the server's sign-in, the server's app, the server's cookies. The server
  answers its address only for what came that way, under the same rules as the shop's own network.
  When lgrai.app runs several copies of itself, whichever copy a request reaches passes it to the one
  holding the server's connection (P3-4d). Without a sign-in, only what
  signing in needs gets through (the app's pages, "Sign in with LGR", and WebSockets that sign in
  first), and strangers are limited per minute. While the server is not connected, the address shows
  a short notice instead.
- **Where an audit entry came from** (FR-20.48). On the org's own server, every entry in the audit log
  says where it came from: a till, by its name; the org's address on lgrai.app; or the server itself.
  An auditor can tell a sale rung at the counter from a change made remotely.
- **Where an inspector reaches the server** (P3-8e, FR-20.47). A tax inspector must be able to reach
  every device without delay, servers included. On the server's status page the org's admin says
  where the server stands. In the shop, it is inspected there. Off the premises, the admin also says
  how an inspector gets in: through the org's address on lgrai.app (at the Full link), the roomler
  overlay, or the company's own VPN. The Прил. 32 panel carries it, ready to copy, and says when it is
  missing or no longer holds.
- **An org on hold on lgrai.app** (P3-8d, FR-20.3). Each minute a master tells lgrai.app which home
  record it holds for each org it writes. A newer one than lgrai.app's means lgrai.app's database
  is older than the org's last move (a disaster-recovery restore), so lgrai.app stops writing the org
  and the Nodes page shows it on hold, with the server's record. After a restore of lgrai.app the
  runbook holds every org that has a server; a server that reconnects with the same record releases
  its orgs. Anything else is settled by a sys-admin: release (lgrai.app's record stands) or adopt
  (the server's).
- ⚠ Nothing the supervisor says is trusted for WHAT is installed: a compromised service can only wake
  the helper early, or make it wait.
- **A backup first** (plan step P1-8d, FR-20.20's order: backup, migrations, health check). After the
  download is verified and the gate asked again, the helper lets the update lock go and asks the
  supervisor (IPC `backup-now`), which asks the API's control socket (`POST /backup`, the front
  secret, no idle limit): the OLD version, known to work, backs up every org homed here
  (`pre-update-backup.service.ts`: rows only, its own claim and file name so it never takes or
  overwrites a night's, mailed to nobody), written where every backup goes (the PV, the local copy,
  the off-site destinations). The switch follows under the lock again, on the same decision only
  (below, #1069), and after the gate once more. Every gate the helper asks itself (`World::gate`:
  before the backup, after it, and `restart_lost`'s) is the supervisor's alone (IPC `update-gate`):
  it fetches no node token, so a network that fails after a two-hour backup closes nothing. Only the
  first look, which fetches the offer, asks `update-context`, and a supervisor from before
  `update-gate` is asked for its whole `update-context` every time.
  ⚠ No backup, no switch: the version is tried again at a later chance, and downloaded again for it,
  because what was unpacked for a switch that was not made is removed at once (`drop_not_switched`, #1799).
  The same holds for a version not switched to because the gate closed. So that a full disk does not
  cost a download at every try, the helper asks first (IPC `update-room`, the API's `POST /backup/room`):
  is there room for the version, unpacked, and for that backup, down to half of what stays free for the
  database? The API may let old nights give way for it. `update apply` asks the same before it copies
  the bundle. An older supervisor or API does not know the question, and the helper goes on without it. A backup that ends after the window
  is one, and nothing says so: the attempt is recorded as `ok`, and where `UPDATE_WINDOW` is
  shorter than a download and a backup an update never lands while the status says only
  `installing` or `deferred`. `update apply` takes the backup too,
  unless `--no-backup` (a server that is not running), and waits for one that is at work (FR-20.150, `--no-wait`); `lgr-server backup now` is the same backup,
  by hand. A backup folder that does not answer fails it, is named, and ends the night for that version (FR-20.151).

### The database's compatibility version (plan step P1-2)

`mongod` keeps in the data the release that data is compatible with (its
featureCompatibilityVersion, "7.0"). The binaries of the next release open data of the one before
and run it as it is. Once the version is raised, nothing older opens the data again. So the raise is
the one step of an update that a rollback cannot take back. `packages/server/src/fcv.rs` is the only
code that decides it, and `mongod.rs` holds the one place that sends the command.

**The raise** is the supervisor's. Once a minute it reads what the database says and, only when the
data is behind, what the update state says at that moment:

| The data | The version that runs | What happens |
|---|---|---|
| at its binaries' release | any | nothing is asked of the database |
| behind | an update is being watched: this version's, or the next one's, already marked | nothing is written |
| behind | gone back from, not named by the state as running and known good, or the state cannot be read | nothing is written |
| behind | confirmed by the state (it runs, it is `last_known_good`, nothing is watched), and this start has not yet run cleanly for 5 minutes | nothing is written |
| behind | confirmed, and this start has run cleanly for 5 minutes | raised to the binaries' release, with `confirm` |
| behind | an install nothing watches: an image, or a home that is not versioned | never raised by itself |
| not read: the command failed, or did not answer in 10 s | any | nothing is decided and nothing written; the status says why |

- ⚠ Nothing is remembered between two passes. A crash between the helper's `last_known_good` and
  the raise is healed by the next pass, at the latest at the next start. A raise that failed, or did
  not answer within two minutes, is said in the status and asked again at every pass, a minute
  apart, for as long as it fails. A raise asked for a version the data already has changes nothing.
- The version is only ever raised to the release of the binaries that run, and only while that
  version is the one every later update would go back to. Older data put under the same binaries (a
  restored disk) reads as behind, and is raised by the same rule.
- The update state is read and never written: only the helper writes it, as root or SYSTEM.
- The 5 clean minutes are the helper's own measure, asked again of the start that would raise: the
  supervisor up that long and the API serving that long. A version the helper watched from its
  first start has them already. One kind of version is named by the state as known good before it
  has run, and for it these minutes are what stands between its first start and a raise:
  - A first install is written as known good at once, so one put over older data (a reinstall, an
    update state that was lost) has only these before its data is raised.
  - A package upgraded on Linux was the second kind until #1062. It marks the attempt and moves
    `current` without a restart, and the watch confirmed the attempt from the old version's
    process. The watch now counts only a supervisor that runs the version watched (above), so
    that version is watched from the start that runs it. A helper from before that change
    still confirms the old way, and there these minutes are the only guard again.
- The first update that carries the routine is applied and watched by a helper that does not have
  it. The new supervisor starts as the version under watch, so it reads the database and writes
  nothing, and once it is confirmed there is nothing to raise: both versions carry the same mongod.
- The operator's own database (`MONGODB_URI`) is not the supervisor's: nothing is read or raised,
  and the status says so (`database.state` is `external`).

**The refusal** is the helper's, before a version is switched to, in each of the three ways one is
applied (the automatic update, a package, `update apply`):

| The bundle's `mongod` | The data's version | What happens |
|---|---|---|
| the release that runs | not asked | switched to, as before the routine |
| another release, which opens the data's version and the release that runs | read from the running server | switched to |
| more than one release ahead of the data | read | refused |
| older than the data, or than the release that runs | read | refused |
| another release | the server does not say: it is stopped, or older than the routine | refused |
| another release | the server says it supervises no database: the operator's own | switched to: the bundle's `mongod` is never started there |

- A bundle says what it carries in its own `HOME.json`, inside the signed bytes: `mongod`, and
  `mongodOpens`, the compatibility versions that mongod opens (`runtime.lock.json`). So the helper
  of an older version judges a newer bundle without knowing how MongoDB numbers its releases.
- The bundle must open the release that runs too, not only what the data says now: the version that
  runs may raise the data to its own release until the moment it is stopped.
- ⚠ A refusal changes nothing. It is judged before a backup is asked for. The state is not saved, no
  pointer is written, and the server is neither stopped, restarted nor started. The bundle's version
  stays on disk, not switched to, until the helper next runs: with nothing to watch, it removes every
  version the state does not keep (`prune`). After an MSI that is within seconds, because the
  installer starts the helper.
  - The automatic update judges under the update lock, on the state it then acts on. Its order: the
    lock, the state, the plan, the judgement and the gate once more; then the backup, with the lock
    let go; then the lock again, and the switch only on the same decision: the same state on disk,
    the same plan, the version still whole on disk, and the gate open once more. Then the state is
    saved and the switch made. A refusal is its error.
  - ⚠ So the lock covers a decision or a switch, seconds each, and never the automatic update's
    backup, which may take two hours (#1069). A package's install waits for the lock ten minutes at
    most and fails if it gives up, which leaves dpkg half-configured. A package installed during
    that backup takes the lock at once and does what it would have done. The automatic update that
    then finds the state changed switches nothing, and the helper watches what the package left.
    `update apply` holds the lock from its install to its switch, its backup included: let go, it
    would let the helper's next run remove the version just installed. A package installed by hand
    while an operator's `update apply` runs waits for it.
    - ⚠ This holds once the helper that runs carries it, and the helper that runs is the last
      known good version's binary. A released helper (0.1.15 and older) takes its backup before it
      takes the lock at all: a package installed during that backup does not wait, and the helper
      then decides on the state the package left without asking whether it changed, so it may
      switch to the offer over the package's version. Only master builds between #1059 and #1069
      held the lock through the backup, and none was released.
    - An `update apply` during the automatic update's backup ends that backup too: its restart
      stops the API that takes it. The automatic update reads the state again under the lock
      whether or not its backup completed, and a changed state is overtaken, not a failed backup.
      Read as a failed backup only, `update apply`'s switch would run with nothing watching it:
      its own start of the helper finds the helper's run still going, and on Linux both merge into
      that one oneshot start.
    - One that still finds the lock held five minutes after its backup, by an `update apply` in a
      backup of its own, does not wait for it: it is not switched now, and nothing is recorded as
      failed. That switch starts the helper again, and that run watches it.
    - A package installed during the download marks its attempt before the automatic update
      decides anything. When its version is the offer's or newer, the automatic update switches
      nothing, and the helper's run finds the attempt marked and watches it at once
      (`marked_meanwhile`): a start of the service made in that time merged into this run, so no
      other run would watch what it started. That attempt may still wait for the service's next
      start (#1062). When the offer is newer, the automatic update decides on the state the
      package left and switches to the offer over the package's attempt, which never ran: after a
      backup and at an open gate, watched as any switch, and going back, if it fails, to the last
      version known good.
    - The restart the helper makes for a switch whose restart was lost (`restart_lost`, #1062)
      keeps the same order: the gate under the lock, its backup with the lock let go, then the lock
      again, and the restart only on the same state and at a gate still open. A state another
      install changed meanwhile is watched instead. After a backup that failed, or a gate that
      closed during it, the run watches once more, as without the lock. An install that still
      holds the lock five minutes after the backup is not waited for: the run ends, and that
      install's switch starts the helper again.
  - `update apply` exits non-zero with the reason.
  - A package (`update install-bundle`, which the MSI's action and the .deb's postinst run) prints
    the reason and does nothing more, with `--start` too, as after a refused downgrade.
    ⚠ It exits 0 on purpose: the package IS installed. A maintainer script that fails leaves dpkg
    half-configured, and a failing action rolls a whole MSI back, for a version that is merely not
    switched to.
  - Where the reason stands afterwards depends on who asked. A package's install and `update apply`
    record a refusal, and the status says it as `updateRefused` whether or not lgrai.app offers
    that version: a server with no link shows why it stayed too. The automatic update's refusal is
    its offer's failure and never a refusal on record: the update line says it (`failing`, with the
    reason) for as long as that version is offered, and nothing goes on saying it once the offer is
    gone.
- The way back is never judged. The switch back after a watch that failed, the helper's reconcile at
  its start and a package's undo ask nothing of the database: a refusal cannot stand between a
  server and the version it goes back to.
- What the supervisor answers only decides WHETHER a verified bundle is switched to. A wrong answer
  costs an attempt that goes back, or an update that waits.

**The status** carries it as `database`: in `state/status.json`, in the health frame of the uplink
(without the reason and the error) and on the server's status page. `version` is mongod's,
`compatibility` the data's, `binaries` the release it would be raised to, `state` one of `current`,
`waiting`, `manual`, `failing` and `unknown`, with `reason`, `error` and `behindSince`. On the
operator's own database `state` is `external` and every other field is null. The page shows the
database's version beside the compatibility version, and from the second day of a lag a line that
says why. `state/compatibility.json` keeps since when the data lags, across restarts; no decision
reads it. lgrai.app keeps nothing of `database` yet, and raises no alarm.

Beside it, `state/status.json` carries `updateRefused`: null, or the version, the time and the
reason of the last attempt when that was a refusal of a version newer than the one that runs. The
page shows it with its updates, the supervisor's own sentence set apart from the translated one.
It is in the status file only: `lgr-server status` and the health frame do not carry it.

**Not built.** Every package carries mongod 7.0, and the routine is proven on that release only. A
pull request that pins another fails the tripwire test in `mongod.rs` until it brings the rest:
- the real-`mongod` test on both releases: the new binaries on the old data while watched, gone
  back from, and confirmed;
- a way to raise an install nothing watches (an image has none: its way back is the previous tag);
- a package installed while the server is stopped cannot ask what the data is compatible with, and
  is refused until the server runs. On Windows that is every package: Windows Installer stops the
  service before the package's own action runs. So a version with another database release reaches
  a Windows server only through the automatic update or `update apply`, with the server running;
- a first install over data that exists is not judged. Removing the package deletes the versions
  and the update state and keeps the data. A package two database releases ahead then plans a first
  install, nothing asks whether its database opens that data, and the service is pointed at it. The
  same bundle is refused while the state is intact and the server stopped. No running server exists
  to ask at that moment, so this needs another source for what the data is compatible with;
- a stopped server on the operator's own database cannot say that it supervises none. A package
  with another database release is refused there like on any stopped server, until it runs. The
  helper would have to read `config/api.env` itself, as the supervisor does at its start;
- a refused version is downloaded again at each retry, because what a bundle carries is known only
  from its signed bytes. The offer would have to name it, checked against those bytes as the SUPTO
  version is, so that the helper refuses before the download.

Measured once, on 2026-12-06, for whoever pins the next release (a fresh small database, the
supervisor's own arguments): mongod 8.2.6 on data that says 7.0 ended by itself after about 24 s
with exit code 62. Its fatal line (id 20573, "Wrong mongod version") names the compatibility
versions it starts on: 8.2, 8.1 and 8.0. By then it had rewritten ten files of the data directory
and removed none, and in that run mongod 7.0.24 opened the data again and still said 7.0. So a
server at 7.0 reaches 8.2 only through a version that carries 8.0, which is the "more than one
release ahead" row of the table above.

### On macOS (FR-20.147)

The server runs under launchd by the same rules: the update helper, its watch and its way back are the same code, and
`packages/server/src/launchd.rs` answers for launchd what `pointer.rs` asks of systemd and of the Windows service manager.

| | Linux | macOS |
|---|---|---|
| The service, the helper | `lgr-server.service`, `lgr-server-update.service` | `ai.lgrai.server` as `_lgrserver`, `ai.lgrai.server.update` as root |
| The version each runs | the links `current` and `lkg` | the same links; the LaunchDaemons name them |
| The session | none | ⚠ one of its own (`SessionCreate`): in the system's, macOS 15 ends the PDF browser beside a person signed in |
| A release changes the definition | a drop-in the helper writes, in force from the next stop or start | the helper writes both files; in force from the Mac's next start |
| A crash is counted by | `NRestarts` | `runs` moved, and the run before ended in an error or by a signal |
| A restart | `systemctl restart` | `launchctl kill SIGTERM`; `KeepAlive` starts it again |
| A stop under way is seen by | `deactivating` | what the helper asked itself, or launchd's `SIGTERMed` |
| The helper is woken by | a path unit | `WatchPaths` on the same file |
| A version installed and not started is watched | the service's start brings the helper (`Wants=`) | the install starts the helper, which waits for the version's start |
| The helper starts again after an abnormal end | a drop-in, a minute later | `KeepAlive`'s `PathState` on `update/helper-restart`, within 10 s |
| A supervisor that is killed | systemd ends its children with it | its next start ends them first, the API before the database |
| The data's owner, at an install | the package sets the folder and `keys` | it sets the folder, `keys` and `run`; what lies below keeps its owner |
| Kept from sleeping | - | a power assertion of the service's process (`awake.rs`): no setting changes |
| The longest stop | an hour | ⚠ 60 s when launchd asks it (a shutdown, `bootout`), so the API waits for a receipt as in the image, not for a Z report |

The node key stays in `keys/node.key`, sealed as on Windows: with a secret in the System keychain that `service install` makes as root
and binds to the service's user id, so no other user is handed it, whatever program asks (`keychain.rs`). An update reads it whether
it is signed or not. A real signing identity would shut out another program of the service's own user too.

The package (FR-20.148) is a `.pkg` for Apple silicon. It carries the bootstrap and the update bundle, as the MSI and the .deb do, and
the two faces the documents print in. Its script lets the supervisor do the rest: the version, the account, the folders, the secret and
the LaunchDaemons. Every program in it is signed with the publisher's Developer ID, Bun and `mongod` with their vendors', and Apple
notarises the package.

lgrai.app offers it an update as it does the other two (FR-20.149): see *The offer* above. The release workflow tries each package on two
Macs, the oldest macOS GitHub has for Apple silicon and the newest: installed, printed with, updated, gone back from, removed.

Not there yet: the system's proxy, and what is Linux's or Windows's alone: the address check, the night's restart, a second API at a switch.

## Licences (FR-20.55)

An org runs on its own server under a licence: a JWS that global signs, naming the org, the master
and the date it is paid through. A master verifies it with the public keys built into its package
(`packages/config/src/licence-keys.json`, which the supervisor reads too). A key rotates only through a
release.
- **Test builds** (FR-20 plan F.4.4): the field lanes' throwaway global signs with keys made for one
  run, which no package knows.
  - A build made from a tree whose `packages/config/src/build-kind.json` says `"testKeys": true`
    also trusts keys named at run time:
    - `LGR_TEST_LICENCE_KEYS` for licences;
    - `LGR_TEST_IDP_KEYS` for "Sign in with LGR" assertions.

    Each is a comma-separated list of base64 Ed25519 SPKI DER. On a master they go in
    `config/api.env`, which the API and the supervisor both read.
  - **Declared SUPTO versions** (FR-20.50): nothing is declared in `packages/config/src/supto.json`
    yet, so no build made from it holds an update. A test build that runs as global takes the list from
    `LGR_TEST_SUPTO_DECLARED` instead (comma-separated) when it names any, so that a lane can see a
    master hold an undeclared version. Any other build ignores the variable
    (`services/biz/node/supto-declared.ts`).
  - **Update keys** (`version-skew`: an outdated master updates itself to a version the lane signed):
    `<root>/update/test-update-keys.json` names a minisign public key (base64 of its `.pub` file, as
    Tauri writes `updater.pub`) and the ed25519 point of a GPG signing key (64 hex digits), each
    trusted beside the key the binary carries (`signatures.rs`, `pgp.rs`).
    - ⚠ Under `update/`, SYSTEM's or root's alone, NEVER `config/api.env`: the helper installs as
      SYSTEM or root, and the data directory is the service account's to write (AC 59).
    - Only the two keys: Windows' Authenticode check names a publisher, and a test build is never
      signed, so a Windows test build does not update itself.
  - Every build embeds that file: the API's bundle (`services/biz/crypto/test-keys.ts`), the
    supervisor (`build_kind.rs`) and the image.
  - Any other build ignores all three. A test build says what it is: a warning at every start (which
    counts the update keys named), `testKeys` in `lgr-server status` and in the package manifest.
  - ⚠ The committed file says false, and a unit test keeps it so. A test build is never released:
    - `check:package` refuses its package (`--allow-test-keys` lets the lanes' own builds through);
    - the server release workflow refuses the commit in `adopt` and in `package`;
    - `deploy-prod.sh` refuses to build it.
  - **Making one for the lanes:** dispatch the server release workflow with `test_keys`, and
    `publish_release` off: `gh workflow run server-release.yml --ref <branch> -f version=<Cargo.toml's>
    -f test_keys=true`. The server-version action makes each job's checkout a test build (the
    committed file is untouched) and the run builds it as a pull request does: unsigned, installed on
    the runners, and kept as the run's `windows` and `linux` artifacts for 14 days, which a lane takes
    with `LGR_VMTEST_SERVER_ARTIFACT`. Its runs are named "a TEST build for the field lanes".
    - It is never signed, released, pushed or adopted by a tag. The action refuses `test_keys` with
      `publish_release` and on any event but a dispatch, and turns signing off. `sign` reads every
      update bundle's manifest and supervisor and refuses a test build whatever the inputs said.
    - Each building job reads back the kind it made, the API's manifest and the supervisor's
      embedded file alike (`scripts/check-build-kind.ts`), so a run cannot ship half of one.
- **Who is entitled** (`licence-issue.service.ts`): an Enterprise subscription that is active or
  trialing, paid through its period's end, or a pilot a sys-admin issued (`OrgLicence`,
  `/admin/licences`). The later date wins. A `past_due` subscription is not renewed, so its masters
  run into their grace from the last paid period.
- **Delivery:** in the uplink's `welcome` (interactive socket), then an `entitlements` frame when the
  terms change (re-checked every 10 minutes, at once on the pod where a pilot is changed) and once a
  day. The supervisor verifies each and keeps it in `<data>/state/licences/<orgId>.jws`; a licence
  issued earlier never replaces a later one. An air-gapped master takes a file:
  `lgr-server licence import <file>`, which a sys-admin downloads from the Licences page.
- **What it stops** (`licence-state.ts`, `licence-gate.ts`): nothing until the paid-through date plus
  30 days of grace. From the next local midnight after that, the master rings up no new till sale and
  starts no new invoice, proforma, cash sale or client order (402 `licence_expired`). Everything else
  goes on: reading, exports, the SUPTO export, backups, closing the day, credit and debit notes,
  payments, bills, imports, issuing a draft, a session already open.
- **A session still opens** (2026-11-01, FR-23 finding 9). A payment on an existing document prints on
  a session's device where the org prints, so refusing the session refused the payment. One opened
  under an expired licence takes that money, issues an existing draft and closes its day. A sale in it
  answers 402, and so does a receipt for a document started since, which only a debit note can be. A
  session opened before the restriction keeps selling, as it always did.
- **No licence at all** is a 30-day evaluation from the master's first start, then the same.
- ⚠ **Revoking a pilot stops renewals only.** A master verifies offline, so a licence it holds runs
  out on its own dates.
- Every app shows a banner while a master is on evaluation, in grace or restricted
  (`ui-shell/LicenceBanner.vue`, `GET /org/:orgId/licence`).

## Mail through lgrai.app (FR-20.59, FR-20.86)

A master holds none of the cloud's keys, so global sends its mail.
- **On the master**, `sendEmail` queues the mail in the `outbox` (node state) and answers `queued`;
  the EmailLog row says `queued` until global has sent it, and an emailed invoice's history is
  updated only then. The day's digest has a deterministic id per recipient
  (`digest:<orgId>:<date>:<userId>`), so a re-run queues nothing twice.
- **The worker** (`relay/outbox-worker.ts`, every 10 s) posts each due item to
  `/api/node/v1/relay/mail`, through the egress proxy, with the node token the supervisor keeps in
  `state/node-token.json` (`node_token.rs`, 15 minutes, refreshed every 10). It retries what
  cannot go yet (global down, rate limited, mail turned off) and fails what global refuses for good,
  or what is 45 days old: FR-20.60's 30-day outage, and 15 days to drain under the limits below
  (AC 27). An item last written after now was written by a clock that has since gone back, its
  retry time and its lease with it: it is taken at once rather than left waiting for that date. A
  rate-limited item still waits the hours global asked for.
- **Global** (`relay/mail-relay.service.ts`) sends it only when the org's admin turned mail on for
  that server on the Servers page (unset: on at Full, off at Control), for one of the server's own
  orgs, to one recipient, under 1 MB of body and 8 MB of attachments, within the server's limits
  (100 an hour, 500 a day), from global's own sender with the org's address as the reply-to.
- **An invitation** (FR-20.42) has a route of its own and asks the same switch and the same limits (FR-20.132, #1674). With mail
  off a new person's is recorded and not mailed: the answer is `mail: not_sent` with `mailReason: relay_disabled` and the
  link, which the server shows to whoever invites. A member's (B40), whose link nobody is shown, is refused 403
  `relay_disabled`. The first answer stands for a repeat (`Invite.mailOutcome`), and both counts are as before.
- **Once:** a receipt per `(server, outbox id)` is claimed before the send and kept 60 days, longer
  than a master keeps an item (45), so a retry whose answer was lost sends nothing, even after a
  month's outage. A failed send drops its claim, so the retry goes out. Migration 0021 lengthens the
  window of an existing `relay_receipts` (it was 7 days).
- A backup's manifest mail attaches no more than the relay carries on a master (8 MB): over it, the
  bundle is left out with a note, rather than the whole mail refused (`attachmentCeiling`).

## Documents through lgrai.app (FR-20.59, plan step P2-6b)

A master's package carries no OCR sidecar and none of the model credentials, so its document import
(Files, doc-import, bill import) asks lgrai.app to read for it.
- **The same three steps** it would ask its own sidecar: text out of a PDF (`extract`, no model),
  an AI draft of a document's text (`draft`), AI line matching (`match-lines`). The OCR client
  (`doc-import/ocr-client.ts`) relays them when the process is a master with no `OCR_SERVER_URL` of
  its own, which every call site passes its org to.
- **A job, not a call**, because a draft takes up to 300 s, longer than a request through the
  ingress stays open: `POST /api/node/v1/relay/documents` answers 202, and the master polls
  `GET …/:requestId`. The same request id is the same job (`RelayJob`, node state), so a retry never
  runs the model twice; a job lost with lgrai.app's process (its lease passed) answers `lost`, and the
  master posts it again.
- **Global** (`relay/documents-relay.service.ts`) runs it on its own sidecar only when the org's
  admin turned documents on for that server on the Servers page (unset: on at Full, off at Control:
  the PDFs leave the shop, and drafts go to the model), for one of the server's own orgs, never under
  a clone alarm, within per-server daily caps (500 extracts, 200 drafts, 300 matches: the model runs
  on the subscription lgrai.app's own imports use), a 15 MB PDF and 200 000 characters of text.
  Only the answer is kept, for two days.
- Without the org's consent, or lgrai.app, the import says so per document. An EU VAT lookup asks
  lgrai.app by its own route (*A VAT number through lgrai.app*, below); a Bulgarian EIK is looked up
  directly.
- **Extraction stays on the master when it can** (FR-20.88, plan step P2-6c, `doc-import/local-extract.ts`):
  text out of a PDF needs no model, so a master with poppler and tesseract (Bulgarian) reads it
  itself, offline, with the sidecar's own algorithm (the text layer from 40 non-space characters,
  otherwise every page at 300 dpi through `tesseract -l bul --psm 6`), and only the draft and the
  line matching go through lgrai.app. The deterministic parser reads most PlusMinus documents from
  that text alone. The .deb depends on poppler-utils, tesseract-ocr and tesseract-ocr-bul; the Windows
  package carries them in `tools/` (B33: `scripts/fetch-pdf-tools.ts`, pinned by
  `packages/server/pdf-tools.lock.json`), which the supervisor names in `LGR_PDF_TOOLS_DIR`. A master
  without them relays extraction as above.

## A VAT number through lgrai.app (FR-20.59, FR-20.86, B37)

A contact's EU VAT number is checked by an outside service (VerifyVAT) whose key only lgrai.app
holds (`VERIFYVAT_TOKEN`, FR-20 D-12), so a server asks lgrai.app to check it.
- **At the server**, the contact lookup (`contact.controller.ts`, `/lookup/:vatNumber`) asks
  lgrai.app (`relay/vat-relay.service.ts`, `lookupThroughCloud`) when the process is a master with
  no key of its own and the number has an EU country prefix other than BG (`takesEuCheck`). A
  Bulgarian EIK or BG VAT number never goes up: the server reads it from the public registry, as
  before.
- **Only over a link at Full**, which both sides check: the server before it asks, lgrai.app before
  it looks anything up. A server that is not linked asks nothing, nor one whose link level, as the
  supervisor last wrote it (`state/status.json`, `registration.linkLevel`, read through
  `tunnelReach`), is not `full` or cannot be read. Otherwise it posts the org and the number to
  `/api/node/v1/relay/vat-lookup` with the node token the supervisor keeps, and waits 15 s.
- **At lgrai.app** (`relayVatLookup`) the route refuses, in this order: a server under a clone alarm
  (409 `clone_alarm`), an org that does not live on the asking server (403 `org_not_on_node`), a
  link not at Full (403 `relay_disabled`), and a number that does not take the EU check, such as a
  BG prefix or a bare EIK (422 `not_eu_vat`). Then it runs the lookup its own clerk runs
  (`lookupCompany`) and answers `{ company }`: address, companyName, isValid, taxNumber and
  vatNumber, by name, and nothing of its configuration. A number the service does not confirm is a
  200 with `isValid: false`, which the server answers with its 404 "Company not found"; the route
  never answers 404 of its own.
- **A failed call is never "not found".** A service answer of 401 or 403 (a refused key), 429 (a
  spent quota) or any 5xx, and a call that throws, make the result `unavailable`: lgrai.app answers
  503 `lookup_unavailable`, and its own clerk gets a 503 too. Any other answer still reads as not
  found.
- **What a clerk reads.** The server still answers 503 `lookup_unavailable`, now with a `reason` and
  its sentence (`VAT_LOOKUP_UNAVAILABLE`): `not_linked` (not linked, a level it cannot read, or
  `org_not_on_node`), `link_not_full` (its own level, or `relay_disabled`), `cloud_unreachable` (no
  node token, no answer within 15 s, or an answer it does not know), `cloud_too_old` (lgrai.app
  answered 404: it does not have the route yet) and `cloud_lookup_unavailable`. The contact form
  and the contact picker's create dialog show the sentence in the clerk's language
  (`invoicing.vatLookupUnavailable.*`, in en, bg, de and mk), and the app's refusal translator
  (`refusal-words.ts`) says the 5xx in the same words, so a clerk reads them once.
- **The level** is the one the server registered with (`upsertNode`, Control when none is given).
  The `link_not_full` sentence tells an admin to register the server again at Full, with a code from
  lgrai.app's Servers page.
- `ROUTE_CARRIES` (`node/node-traffic.ts`) does not list the route, so its traffic counts as
  `unknown`, which AC 26 reads as an org's data.
- `VERIFYVAT_URL` (`config.companyLookup.verifyVatUrl`) names where lgrai.app sends the check;
  unset or empty, it is the service's own address. `.env.example` has it beside `VERIFYVAT_TOKEN`.
  A server needs neither.
- **Order of release:** lgrai.app's half is live before a server release carries the server's half.
  A server whose lgrai.app is older gets a 404, says `cloud_too_old`, and checks nothing.

## Sign in with LGR (FR-20.39)

A linked master's sign-in page offers the person's lgrai.app account first. It is an
authorization-code flow with PKCE, and lgrai.app is the identity provider:
1. The master's page keeps a PKCE verifier in the tab and sends the browser to lgrai.app's
   `/idp/authorize` with its node id, a redirect, a state and the S256 challenge.
2. lgrai.app's page uses the person's lgrai.app session from the tab, never a cookie (an org's
   address is same-site with lgrai.app, FR-20.72). It names the server and the org; on Continue it
   gets a code (`POST /api/idp/authorize`) and sends the browser back. A signed-out person signs in
   first and comes back to it.
3. The master redeems the code with its node token and the verifier
   (`POST /api/node/v1/idp/redeem`) for a 5-minute assertion signed by global's identity key
   (`IDP_SIGNING_KEY`). It verifies it with the key built into its package
   (`packages/config/src/idp-keys.json`), finds the membership it names, and issues its own session
   (`enterOrg`, method `lgr`).
- **A code is worth nothing alone.** It lives 60 seconds, is single use, and is bound to the server,
  its redirect and the challenge. Any mismatch spends it.
- **Redirects:** the desktop's `lgr://login`, a loopback address of the machine (the console, the
  desktop's own proxy), or an org's own address under lgrai.app. Always `/auth/idp/callback`.
- **A global password never reaches a master.** The assertion names the person (`iid`), the org,
  the membership, the email and the `tokenVersion`; the master's copy of the person catches up to
  that `tokenVersion`.
- Only for an org whose home is that master. A master that is not linked, or cannot reach lgrai.app,
  shows no button: its people use their local credentials (FR-20.40).
- **From the desktop:** the shell takes the flow over and runs it through `lgr://login` with its own
  PKCE pair, as it does an OAuth sign-in ([desktop.md](desktop.md#provider-sign-in-fr-1414)).

## People on a linked master (FR-20.42)

A master registered with lgrai.app (at Control or Full) is LINKED: its people are lgrai.app's.
- Their names, addresses and passwords are changed on lgrai.app and reach the master through the
  identity feed. The master refuses them with 409 `edit_on_lgrai`: an admin's edit of a person
  (`applyAdminIdentityEdit`), the person's own password or name change, and a forgotten password's request
  and reset. `/auth/me` names the lgrai.app to go to (`manageOn`), and the account page links to it.
- An admin on the master manages the MEMBERSHIP: role, permissions, operator code.
- `services/biz/node/link.ts#isLinkedMaster`: the supervisor keeps a node token for the API while
  the master is registered (`state/node-token.json`), run out or not. A master in an outage is still
  linked, and an edit waits for lgrai.app rather than splitting the person in two.
- An Air-gapped master owns its people and keeps today's behaviour (FR-20.41).

### One invitation of a membership, named on the wire (B40, #1464)

A linked server's invitation goes to lgrai.app as message 1 (`POST /api/node/v1/relay/invites`) and is withdrawn by
message 2 (`/relay/invites/revoke`). Both name it by `proposalId`. For a member the server made before B29 (B40,
`existingMember`), `proposalId` is that membership's id, and must stay so: the cloud's membership checks, route 3's
join (`userId`), route 4's taken check and the mirror's sanctioning (`apply.ts#membership`, `#linkHeld`) all read it as
the membership. So a renewed invitation (#1412) has the same `proposalId` as the one it replaces, and a revoke of the
old one that timed out on the server but reached the cloud after the renewal's proposal found the renewal and
revoked it.

**The design.** Each message 1 carries the invitation's own id, `offerId`, beside `proposalId`, and message 2 names
the invitation it withdraws by it. `proposalId` stays the membership's (or, for a newcomer, the membership-to-be's)
id. The name is not `inviteId`, because route 1 already answers the cloud row's `_id` as `inviteId` and a server
shows it to its administrator, and one word must not name two ids on one wire. The cloud's row id cannot do the job
either: a revoke must name an invitation whose answer never reached the server (an item `failed` with no answer is
renewed too, #1412), so the server mints the id itself.

- **Minted** by the server in `invite-proposal.service.ts#messageOf`, a fresh ObjectId for every message 1 (a plain
  invitation, a member's, a renewal's). **Stored** on the server in the item's `payload` (and a waiting renewal's
  `renewal.payload`), the Outbox's Mixed field, so no schema changes there; on the cloud as `Invite.offerId`. A
  replaced row keeps its `offerId` when its `proposalId` moves to `replacedProposalId`, so the cloud can tell an
  older invitation of the membership from one it never held.
- **The revoke names the item's `payload.offerId`**, the invitation being withdrawn, never the renewal's
  (`outbox-worker.ts#revokeOne`, `invite-items.service.ts#revokeRecorded`).
- **A renewal names the invitation it renews** (mend 1, F2): a member's message 1 that follows another invitation of the
  membership carries `replacesOfferId`, that one's `offerId`, beside its own. The server reads it where it renews: the
  item it renews (`renewMemberItem`), or the spent item it frees and deletes (`memberItemFree`, which hands it to
  `proposeForMember`); for an item the cloud holds nothing of, the one that item renewed in turn (`renewedOf`): one the
  cloud refused (`failed` with a code), or (#1484 mend 1, F1) one withdrawn before it was ever sent (no attempt and no
  revoke: the server could not send, its token expired). It exists for B29's race: a revoke answered
  `unknown_proposal` before its proposal arrived, which the cloud then records live (R1), while the server holds it
  withdrawn. Without it the renewal X2 was refused `already_invited` and a revoke of X2 `invite_not_current`, so R1
  stayed live and the server had nothing to withdraw. With it, the cloud replaces R1 by X2
  (`invite-relay.service.ts#strayToReplace`): only the membership's current row of the org (`proposalId` and `orgId`),
  a member's, holding the `offerId` named, and untaken (active or expired, no use, no join). R1 is revoked (its server
  withdrew it) and replaced as a spent row is (`proposalId` moves to `replacedProposalId`, its `offerId` kept), in one
  update conditional on all of that, and X2 is recorded live after route 1's other checks. A name that is any other
  row (an older offer, another membership's, one accepted, one with no `offerId`) changes nothing: the proposal is
  answered as without it. Optional, 24 hex; absent, as before. Mend 2: a late revoke of R1 can land between its
  finding and that update, which then matches nothing; route 1 reads the update's result and runs its insert round
  once more as the rows now stand (`placeInvite`): R1, revoked, is spent and replaced as such, and X2 recorded. A
  round that meets a change again (or an insert whose repeat check answers nothing) is answered 503 `proposal_busy`,
  in our words, which the server's worker sends again with its backoff; never a 500.
- **Legacy is a row, not only a message** (mend 1, F1): a row with no `offerId` was recorded by a cloud before #1464,
  which drops the field, from a server of #1464 too (the order broken, or a cloud image rolled back). Such a row is
  matched by `proposalId` alone on both routes, whatever the message names, and is never given the named `offerId`
  afterwards: it may be another invitation of the membership (a renewal the older cloud recorded), whose revoke would
  then be refused.
- **A revoke names what the withdrawn invitation renews, too** (#1484): beside `offerId` X2, message 2 carries that
  message 1's `replacesOfferId` X1 (`outbox-revoke.ts#invitationOf`, from the item's `payload`, never the waiting
  renewal's; both or neither). It closes two cases in which the cloud holds X1 live as the membership's current row
  while the server holds X2, so that a revoke naming X2 alone was refused `invite_not_current` until X1 expired (7 days
  by default, at most 30) and X1 stayed acceptable meanwhile: B29's stray X1 while X2's own message 1 never reached the
  cloud; and, after a cloud rollback, X2 answered by the older cloud as a repeat of the stray X1 (it reads
  `proposalId` alone). The cloud, when it never held X2: if the membership's current row of the org is a member's,
  holds `offerId` X1 and is untaken, it revokes it (`invite-relay.service.ts#strayNamed`, route 1's own guards, F2,
  and one update conditional on its being still that row and untaken, `strayStill`), and answers `revoked`. It is safe
  because a server names X1 so only once it withdrew X1 or X1 was spent there (`renewMemberItem`, `memberItemFree`);
  ids are never reused. A row used, another membership's, another org's, a plain invitation's or an older one is not
  that row: the revoke is answered as before. When no stray was revoked (none found, or the one found changed before its
  update), X2's own message 1 may have landed since the cloud first looked for X2, in X1's place (route 1's F2), so the
  row named X2 is tried once more, and X2 is revoked then (mend 1, F2: whether or not a stray was found); else (X1
  taken, revoked, or no stray) as before, by whether the current row found is spent now. The row stays under the id
  (revoked, so spent): the next invitation replaces it as a spent one. A revoke without `offerId` reads no
  `replacesOfferId`.
  - **One field, not two.** `replacesOfferId` is needed: in the first case X2 has no answer, so the server holds no
    cloud row id for it. The recorded answer's `inviteId` (the cloud row's `_id`) would add nothing for the second:
    the older cloud answers X2 from the membership's live row, and the server proposes X2 only once X1 is withdrawn and
    its revoke done (or X1 spent), so the only row it can answer X2 with is X1's stray, which `replacesOfferId` names
    already; an older cloud's row with no `offerId` is legacy (F1), revoked by the id alone. One name also suffices
    after a renewal that never left (mend 1, F1): X2 created while the server could not send, then withdrawn, owes no
    revoke, so nothing told the cloud of X1, and X3 made after it would name X2, which the cloud never saw. X3 names X1
    instead (`renewedOf`), through any number of such renewals. That "no attempt" means "never sent" is held by the
    worker: each send takes the item first (`outbox-worker.ts#claim`, the one way to a post, from the route and the
    rounds alike), `attempts` one more in one acknowledged update before the post, and nothing lowers it on an item; a
    crash between the two leaves an attempt that never went, which owes a revoke naming X2 and X1. And a row id on route 2
    would let a revoke name any row of the cloud by a value the server shows its administrator; X1 names only an
    invitation that server minted and withdrew. Optional, 24 hex; a cloud before #1484 drops it (inert), a server before
    #1484 sends none (as before).

What the cloud answers, route 2 (`revokeInvite`), for a revoke that names `offerId` X:

| The membership's rows under the id | The answer |
|---|---|
| The current row is X | Revoked as before (one conditional update naming X); `revoked` again once done; `already_accepted` once used. |
| An older row is X (`replacedProposalId`, kept `offerId`) | `revoked`, already done: a row is replaced only once spent, or revoked with it (F2); the current row is untouched. |
| No row is X, the current row names no `offerId` (F1) | As a revoke that names none: the current row revoked, `revoked`, or `already_accepted`. |
| The same, and that row, spent, gave the id up since it was read (#1490) | X is tried once more, as its own message 1 may be what landed: revoked, `revoked` (`already_accepted` once used). Another invitation that landed is left as it is: `unknown_proposal`, as before. |
| No row is X, the current row is a member's, untaken, and holds the revoke's `replacesOfferId` (#1484) | That row revoked (one update, conditional on its being still that row and untaken), `revoked`. Taken or changed meanwhile: as the rows below. |
| No row was X at the first look, and X's own message 1 landed since, in the stray's place (#1484 mend 1, F2) | X is tried once more after the look for the stray, whether or not one was found: revoked, `revoked` (`already_accepted` once used). |
| No row is X, the current row names another and is live | 409 `invite_not_current`, nothing revoked. The worker asks again with its backoff; it ends once that row is spent. |
| No row is X, and nothing of the membership is live | `unknown_proposal`, as before (nothing to cancel; the server's renewal goes). |

What it answers, route 1 (`repeatOf`, then the insert), for a proposal that names `offerId` X:

| The rows under the id | The answer |
|---|---|
| A row of the membership is X, current or replaced | A repeat of that row only: a late retry of an old proposal is never recorded again. |
| The current row names no `offerId` (F1) | As a proposal that names none: a repeat of it, or (a member's, spent) replaced by X. |
| The current row is a member's, spent | Replaced by X, as before (B40). |
| The current row is a member's, live, untaken, and X names it as `replacesOfferId` (F2) | It is revoked and replaced, and X recorded live. |
| The current row is a member's, live, any other | `already_invited`, one live invitation per membership. |
| The current row is a plain invitation's, another | `proposal_conflict`. |

A message that names no `offerId` is answered exactly as before #1464, on both routes.

- **Absent is legacy, and needs no migration.** A message without `offerId` is handled exactly as before #1464: the
  messages of a server on 0.1.17 or older, and the items such a server queued before it was updated (their payload
  has none, so neither has their revoke). A row recorded without one is legacy too (F1, above). The narrow limit
  stays for those invitations alone.
- **Mixed versions.** A server of #1464 talking to an older cloud should not happen by the release order: the cloud
  deploys on merge, and a server release is cut from a build whose cloud is live (the release notes owed, in
  `docs/history/nodes.md`). Should it happen (the order broken, or a cloud image rolled back), nothing is refused:
  Elysia drops a body field its schema does not declare (probed on Elysia 1.4.30, the locked version), so an older
  cloud reads the message as before and records a row with no `offerId`; once the cloud of #1464 is back, that row is
  legacy on both routes (F1), its named revoke and its named retry are answered as before, and it keeps the narrow
  limit until it is spent. What it costs is that limit, for those rows: not a refusal, and not the 45 days of a
  revoke refused until the give-up. The server half has no version gate: it sends `offerId` always, and reads every
  answer as before (`invite_not_current` is a refusal its worker retries, like any code it does not know). Mend 2's
  known limit, closed by #1484: a stray (F2) the cloud of #1464 recorded with its `offerId`, then a cloud rollback: the
  older cloud answers the renewal X2 as a repeat of the stray R1 (it reads `proposalId` alone), so the server holds X2
  recorded while the cloud holds R1 live. Once the cloud of #1464 is back, the server's revoke naming X2 also names X1
  (`replacesOfferId`), and the cloud revokes R1. With a server before #1484 it is refused `invite_not_current` until
  R1 expires, as before; should R1 be accepted, its join is refused `withdrawn` on the server.
- **Replication.** `Invite` is class `G` (the cloud's alone), so `offerId` is `G`; the server's `Outbox` is `N`, and the
  payload's `offerId` and `replacesOfferId` never leave the node.
- **No index of their own.** Every new lookup names `orgId` (the `{ orgId, status }` index) or `proposalId` (its unique
  index), and runs only on a server's route 1 or 2; the model has no rule that asks for one per lookup.
- **Unchanged, because `proposalId` stays the membership's id:** the membership checks of route 1
  (`memberIdRefusal`, `isMemberAlready`, `liveInvitationOf`, `spentToReplace`), route 3's `userId`
  (`member-join.service.ts`), route 4's taken check and acknowledgement, `identity.service.ts#joinsHeld`, the
  confirmation code's binding (`member-confirmation.service.ts`, which binds the row `_id` as well), and the mirror's
  sanctioning (`apply.ts#membership`, `#linkHeld`).
- **A limit that stays** (B29's, of every invitation, not this one's): a proposal that reaches the cloud after its own
  revoke was answered `unknown_proposal` is recorded live, and the server holds it withdrawn. The cloud cannot tell it
  from a new proposal: it never held the id. For a member's invitation the next invitation heals it (F2); a plain
  one's stays live until it expires or is accepted. A renewal whose own message 1 never reached the cloud, then
  withdrawn while such a stray is live, revokes the stray (#1484, above); the renewal's message 1, should it still
  arrive after that, is B29's own case again (recorded live, the server holding it withdrawn, healed by the next
  invitation of the membership, F2). So is a revoke that lands inside route 1, between its update that takes the id from
  the stray and its insert of the renewal: it finds nothing live, answers `unknown_proposal`, and the renewal is
  recorded after it.
  Known limit (mend 2): a stray whose member's address changed on the server meanwhile is not replaced: the renewal goes
  to the new address, a row under the id at another address is not the same proposal, and route 1 refuses it
  `proposal_conflict` before it looks for a stray, until the stray expires (spent then, the next invitation of the
  membership replaces it). Safe: the stray was mailed to the old address only, and the server holds it withdrawn, so a
  join by it is refused there.

## The identity feed (FR-20.43, FR-20.44)

What changes about a master's people on lgrai.app reaches the master.
- Every 30 seconds the master asks `GET /api/node/v1/identity-changes?after=<cursor>` with its node
  token: the members of its orgs whose `Identity` changed after the cursor (`updatedAt`, then
  `_id`), oldest first. Every Identity writer moves `updatedAt`, so nothing has to remember to
  emit an event. A full pass from the start once a day catches what a raw write could have missed.
- It carries who the person is and nothing secret: email, names, `tokenVersion`, active. Never a
  password hash, an OAuth link or a reset token; a test scans the payload for their shapes.
- The master updates the people it holds (`identity-feed.service.ts`, cursor in `node_state`). A
  higher `tokenVersion` or a deactivation drops the person's cached session state at once, so every
  session they hold there ends on its next request. A `tokenVersion` never goes back down.
- An Air-gapped master has no feed: it owns its people (FR-20.41).

## Local credentials (FR-20.40)

When a shop's internet is down, its people sign in to their master with a local password, and at a
till with their operator code and a PIN. They set both on their lgrai.app account (*Servers in your
shops*), before the org moves too.
- **Global keeps only an argon2id verifier** (`OnpremCredential`, node state: no backup carries
  one). It is set with the person's own password (a person with none proves it with a code mailed
  to their proven address, #1444), and a local password equal to the lgrai.app one is refused. A PIN needs an operator code in that org. Removing one leaves a tombstone, so the
  master hears of it.
- **The master's seal key.** The master's API makes an X25519 key once and keeps it in
  `node_state`. It puts the public half in `state/seal-pub.json`, and the supervisor signs that into
  its token assertions as a `seal` claim, with the node key. Global records the key only from such
  an assertion (`issueNodeToken`), so a proxy that sees a node token cannot substitute its own.
- **The credential feed.** On the identity feed's tick, after it, the master asks
  `GET /api/node/v1/credential-changes?after=<cursor>`. Each live credential of its orgs comes back
  sealed to its seal key (`crypto/node-seal.ts`: X25519, HKDF-SHA256, AES-256-GCM). The item's clear
  fields are bound in as associated data: the master, the person, the org, the kind, the
  `tokenVersion` and the time it was set. A dead one (removed, or set before a password change)
  travels as `sealed: null`.
  - ⚠ Unlike the backup seal, nothing about the plaintext is in the clear. That one's header has an
    unsalted SHA-256, which for a six-digit PIN's verifier would be no seal at all.
  - A value that does not open (lgrai.app sealed to a key this master no longer has) stops the pass
    without moving the cursor, until the next token signs the key in again.
  - A daily full pass removes a delivered credential that lgrai.app no longer has.
- **On the master** (`local_credentials`, `source: 'lgrai'`): its PIN sign-in takes them as it is,
  and a live local password replaces the copy of the lgrai.app password in `login()`, so the global
  one stops signing in there. Never through the tunnel (`x-lgr-source: tunnel`). One per person and
  kind: the newer wins, and the feed never removes one set on the master itself.
- **Ended** by a `tokenVersion` bump or a deactivation on lgrai.app: there at once, and on the master
  when the identity feed brings it (`dropDeadCredentials`).
- **A PIN set at the master goes up** (B39). The master asks `GET /api/node/v1/credential-seal` for lgrai.app's seal
  key, signed by lgrai.app's identity key, which it verifies with the keys built into its package, and sends each PIN
  set there (and each removal) with `POST /api/node/v1/credentials`, sealed to that key. lgrai.app keeps it as one set
  on the account page, for each org of the person whose home is that master, and the feed delivers it to every server
  of the org, a replacement one included. Only a PIN: a local password is lgrai.app's to set. A cloud without the
  routes answers 404, and the master says so and keeps the PIN. The request carries the master's clock: lgrai.app
  compares every PIN and removal by its own clock, shifted by the offset it measures, and refuses a master more than
  five minutes off. The newest act wins: a removal on lgrai.app after the PIN was set removes it on the master too, and
  a removal there removes the person's PIN for every org on every master (a master keeps one PIN per person, and a
  person may sit in orgs on several); so lgrai.app takes a removal only from the home master of the org it names,
  and only when the person has a membership of that org, ended ones included, and the account page offers one Remove per kind, for every server. Every such decision on lgrai.app reads the person's one register: their rows of
  every org a master holds or is home of, whatever the topology. A removal takes every live row of the person, an org
  on no master today included (it may come back to one), is dated no later than lgrai.app's now plus five minutes
  (clamped, never refused), and names the PIN it removes; until lgrai.app answers it the master keeps a tombstone that
  the feed, and the round's own answer, cannot write over. A PIN sent up yields (`kept_newer`) only to a newer one the
  sending master's feed delivers live, by the feed's own predicate.

## The mirror (FR-20.61–FR-20.66)

lgrai.app keeps a copy of every org homed on a master, which it shows read-only while the master is
offline (Q2). Only the master writes the org, and the copy follows it one way:
`services/biz/replication/`.
- **What replicates** is each model's own `replicate(schema, {class})` decision (P3-1a), generated
  into `db/replication/meta.generated.ts`. **R** (replicated) documents travel whole. **S** (split)
  ones only by their home's fields: `Org.slug`, `subscription` and `settings.integrations` are
  global's, `User.email`, the names and the password are the person's (global's), and
  `FiscalDevice.status` or a desktop's presence is true only where it was written. **N** and **G**
  never travel.
- **Capture** (P3-1b): one change stream on the master's database journals every write, whatever made
  it, into `repl_journal`, one row per document with its latest seq. It runs on a master linked at
  Full (the supervisor's registration says so) and stops when the link goes down, keeping the
  journal; `LGR_REPLICATION=on|off` overrides.
- **Pages** (P3-2a): the journal rows above global's watermark, each document as it is when the page
  is built, or a tombstone. BSON per document, zstd around the page, 1,000 documents or 4 MB at most.
  A hash chain ties each page to the one before it. A master continues only from a page it built
  itself, so a restored, reverted or cloned master cannot continue the chain global holds
  (FR-20.51). Global keeps where the mirror stands in `mirror_state`.
- **The apply** (P3-2a, on global): a page is refused whole, with an alarm, unless the sender is
  registered for the org (not revoked there, no clone alarm), linked at Full (FR-20.54: at Control no
  business data leaves the building, but for the export of a replaced server), is its home at the page's epoch, and
  every row is a replicated collection of that org with its file paths under it (FR-20.66). A sender
  not registered and active for the org is refused before its page waits in that org's queue and
  before the page's hash is computed, and its file chunk before it waits in that file's queue, so that
  no node can make another org's pages or files wait; the registry is read again in each queue, so a node
  taken off the org or revoked while its page or chunk waits writes nothing. A refusal
  is recorded on the org's mirror (`mirror_state`: the refused count, the last refusal, the alarm) only
  when its sender is registered and active for the org; any other sender's is counted on its own
  registry row (`nodes.pagesRefused`: the count and the last one, shown on the sys-admin Nodes page),
  so that no node can overwrite another org's went-back reason, push out its alarms or make a row for
  an org id it names (#1262). On the mirror a went-back reason (`diverged`, `instance_changed`,
  `stale_journal`) stays the last refusal until a page of the org applies, whatever refusal of another
  reason comes after it, and `org_missing` makes no row for the org it says is missing. Then one
  transaction: documents written by `{_id, orgId}` (`Org` by `_id`), split ones merged with
  global's own fields on the server, tombstones deleted, the watermark and the chain last. A
  Stripe webhook's write to `Org.subscription` survives every later page.
  - A unique key a stale document of the same org still holds is freed in the same transaction, and
    the master is asked to resend that document. A key another org holds refuses the page.
  - A membership naming a person the mirror never linked it to arrives without the link: it never
    lists the org for that person on lgrai.app (FR-20.63).
- **The transport** (P3-2b): the supervisor asks the master's API for each page over its control
  socket and sends it on the bulk socket, one page in flight per org, without reading it. Global
  answers with where the mirror stands (a refusal says it only once the sender is found registered
  for the org, #1262), and the bulk `welcome` says it on every connection
  (FR-20.67). A page from behind or ahead starts again from there; another history, an older epoch
  or a chain this master never built stops that org until a re-seed (P3-7). A newer journal epoch
  that continues the chain is taken, and lgrai.app's copy reconciled (below). Its state is in
  `lgr-server status` (`bulk.replication`).
- **End to end, with real processes:** `packages/tests/src/two-node/mirror-e2e.script.ts` runs a real
  `lgr-server` (its own mongod, the built package's API) linked at Full to a local global behind T-1's
  TLS front and chaos proxy, cuts and throttles the link while the master writes, and ends with the
  mirror equal to the master document for document (about four minutes, by hand).
- **The files** (P3-3, FR-20.69): behind the documents, on the same socket. Once an org's pages are
  caught up, the supervisor asks which files the mirror lacks (`blob-sync`). Global answers from ITS
  OWN rows of that org, never from anything the master lists, so an answer cannot say what another org
  holds (FR-20.66). Each file goes up in 1 MB chunks the master's API reads by content and hashes
  before the first byte leaves. Global appends each chunk at its own offset, so a transfer resumes
  wherever it stopped. It names the file `<UPLOAD_DIR>/<orgId>/blobs/<sha256>` only once the file
  hashes to its name.
  - On lgrai.app, a mirrored org's documents, their earlier versions and its archived documents open
    from there, read by content and never where a row says.
  - Global's own copies from before a move are taken by their hash, never sent again.
  - An org may keep its files on its server only ("Files on lgrai.app" on the Servers page, the
    metadata-only option): its records are mirrored, and its files open only on the server.
  - A file the master cannot read is reported as missing there.
- **One document never stops the org** (P3-2c): a document lgrai.app cannot write (its id or a
  unique value belongs to another org there, or the database refuses it) is set aside, and the rest
  of the page applies. lgrai.app asks the server for it again, less often each time, and the page
  that finally writes it clears it. The Servers page lists what is set aside, and a move back waits
  for it.
- **Paced on the shop's line** (FR-20.52, P3-2c): a shop's upstream sits behind a router with a deep
  buffer, where a click waits behind every byte the mirror sent before it. While the mirror has work,
  the server measures that queue every two seconds on its interactive socket and holds the mirror
  back so it stays short, sending in pieces a quarter of a second long; it lets the mirror go faster
  again as soon as the line shows room. On a 512 kbit/s line with a catch-up under way, a click went
  from seconds (often timing out) to about a quarter of a second, and the catch-up took a fifth
  longer. `LGR_BULK_PACING=off` turns it off, for a line nothing else uses.

## Read-only where the org is not written (FR-20.75)

Every page of every app carries a banner while the org is not written where it is open:
- **On lgrai.app, for an org that lives on its server:** the banner names the server and says how
  current the copy is. It turns into a warning, saying since when, while the server is offline.
  Reads, reports and exports work; a write is refused, and says why in the reader's language.
- **On a server, for an org that went back to lgrai.app:** the copy the server keeps is read-only.
- **Anywhere, while a move is under way:** nothing can be written until it ends.
- **After a promotion (FR-20.81):** on lgrai.app, until the site's last numbers are recorded, that
  legal numbering waits; on the server it replaced, that the server writes nothing more of the org.

## Moving an org back to lgrai.app (FR-20.80)

An org admin moves the org back from its server on the Servers page ("Move back to lgrai.app"). No
copy travels: lgrai.app's mirror already holds the org, and the move waits until it holds all of it.
1. **Preflight**, every check at once:
   - the server is registered, linked at Full, connected and healthy;
   - no till is open and nothing prints there;
   - the mirror is live;
   - every file is on lgrai.app or on its way. A file the server cannot send blocks the move unless
     the admin leaves it behind.
2. **The server freezes the org** and waits until its last writes are captured, then reports how far
   its journal goes.
3. **lgrai.app catches up:** its pages up to that point, every file (an org that keeps its files on
   its server sends them now), then the server's digests of the org, compared with the mirror's
   whatever the order of fields.
4. **The files go back where their rows say**, and lgrai.app becomes the org's home again, one epoch
   up.
5. **The server keeps a read-only copy.** Its desktops are handed an instruction lgrai.app signed for
   each of them, and follow the org back on their own (a desktop older than this release says the
   org moved, and is paired again by hand).

Until the switch, an abort leaves the org on its server, which unfreezes it.

## Moving to the same server again (FR-20.80)

A move back leaves the server a read-only copy of the org. A later move to the same server takes that
copy over when lgrai.app's record of the move back allows it: the move back ended done, lgrai.app kept
the digests of the copy it verified then, collection by collection, and the server ran 0.1.17 or later
when the org left it (`TAKE_OVER_MASTER_VERSION`, the first release that keeps that record). The
preflight says it in a line of its own: the take-over, or why this server cannot take the org over.
Where the old copy is the cause, the line says what lifts it: an administrator of the org removes the
copy on the server's Server page, and once lgrai.app has recorded the removal the next move to the
server is a plain one (the next two sections). A copy whose time as the org's home ended in a
promotion is the exception: it cannot be removed there, so the server cannot take the org again in
this release. A server that reports an older release today is asked to update first.

The server removes nothing until it has proven both copies, in this order:
1. Its own record of the move back agrees with lgrai.app's.
2. It freezes the org, by a conditional write on the row the move back left.
3. Its old copy still equals the digests lgrai.app kept. A copy written to since the move back is
   refused, and the refusal names the collections that changed.
4. It downloads lgrai.app's copy and its files, and proves them against what lgrai.app froze.
5. Only then does it record that it may remove the old copy, remove it, and import the new one.

Before step 5, a stop or a refusal leaves the old copy as it was and puts the row back as the move back
left it; lgrai.app aborts the move and unfreezes the org. From step 5 the import refuses an org that
still holds any document, so the server holds the old copy or the new one, never part of each. Once
imported, the server is the org's home at the next epoch, the mirror starts again from the move, and
the org's audit trail records the arrival with the move back whose copy it replaced. The people the
copy named stay: a person is shared with the other orgs they belong to.

## Removing an old copy: lgrai.app's half (FR-20.80)

A server of a later release lets the administrator of an old copy remove it, on record, once
lgrai.app confirms that the org lives elsewhere. lgrai.app's half is two routes of the server API.
Each answers only a server whose history names the org: the org is one of the server's orgs, or one
of the org's moves went from that server or to it (`historyNames`, `move/old-copy.service.ts`). Any
other server gets the 404 `not_found` that an unknown org gets, so it learns nothing of the org, not
even that it exists.

**Where the org lives.** `GET /api/node/v1/org-home?orgId=<id>` answers
`{ orgId, name, home, state, epoch, moving }`, read fresh. `home` is `global`, `this` (the asking
server) or `other`, and never names another server. `state` and `epoch` are those of the org's home,
and `moving` says that a move of the org is under way. Nothing of the org's data travels.

**A removal reported.** `POST /api/node/v1/old-copy-removed` takes the server's word:
`{ orgId, removalId, at, by, documents }`, with its own id of the removal, when and by whom it says
the copy was removed, and how many documents of each collection went. lgrai.app refuses it with:
- 404 `not_found`: the org is unknown, or the server's history does not name it;
- 409 `lives_here`: the org lives on that server;
- 409 `moving`: a move of the org is under way;
- 422: a report out of its bounds: a field missing, `orgId` or `at` longer than 64 characters or
  `by` longer than 200, a removal id or a collection name other than 1 to 64 letters, digits, `_` or
  `-`, more than 200 collections, or a count that is not a whole number from 0.

Otherwise it keeps the report on the server's registration (`oldCopyRemovals`), one entry per org,
with the time lgrai.app heard it (`heardAt`, its own clock). `at`, `by` and the counts are kept as
the server said them, and nothing decides on them. The same report again (the same `removalId`) changes
nothing and gets the first answer back; a new removal replaces the org's entry. Each new removal is
one entry in the org's audit trail: the copy on that server removed, with when, by whom and how many
documents.

**Its effect.** The check before a move (`tenureEnd`, `move/move-back.service.ts`) reads the record.
A removal heard after the latest finished move to that server and the latest finished move from it
means that the server holds no copy: the next move to it is a plain one, with nothing to take over,
until a later move to it finishes. A copy that is still there is not overwritten: the server's import
refuses an org that still holds any document.

## Removing an old copy: the server's half (FR-20.80)

An administrator of the org (the permission `servers.manage`), signed in at the server, asks there
for the old copy to be removed. Two routes of the server's API serve it, and answer 404 anywhere but
on a server (`server-status.controller.ts`):
- `GET /api/org/:orgId/server/old-copy` answers `{ oldCopy: { state, name, open, last } }`: whether
  the copy can be asked away (`removable`, or `lives_here`, `moving`, `fenced`, `nothing_here`), the org's name
  in the copy, the request under way and the newest finished one;
- `POST /api/org/:orgId/server/old-copy` with `{ name }` writes a request, numbered from 1.

**At once, and again.** A request is refused at once, with a code and its words, when the org lives
on this server (`lives_here`), when this server fenced the org for good, as it does once it learns
that lgrai.app's copy was promoted (`fenced`, below), when its home row here is otherwise not exactly `global` and `active`, as
under a move's freeze or a restore's hold (`moving`), when the server holds no data of it
(`nothing_here`), when the name typed is not the org's name in the copy (`name_differs`; trimmed,
NFC, then exact), or while another request of the org is under way (`already_requested`). The
server's round checks the same again before it asks lgrai.app, and reads the home row once more after
the answer: where lgrai.app confirms, any change of the row refuses the request `moving`
(`localRefusal`, `verdictOn`, `move/old-copy-removal.service.ts`).

**lgrai.app decides.** The round asks lgrai.app where the org lives (`org-home`, previous section).
Only a plain answer confirms: a 200 whose `home` is not `this`, whose `state` is exactly `active` and
whose `moving` is false (`judgeOrgHome`). The org on this server refuses the request
`home_not_elsewhere`, a move under way `moving`, any other state `home_not_active`, and an answer the
server cannot read (none within 15 seconds, a body that is not JSON, an earlier cloud's 404) or an
answer about another org than the one asked, even one that confirms, `cloud_unreachable`. Nothing is
removed on a refusal.

**The fence.** A confirmed request first freezes the home row here, by one conditional update that
holds only while the row is what the request was confirmed against (`global`, `active`, the same
epoch), and marks the row with the record's key. `home` stays `global`, so the org still reads as not
here, and neither a take-over nor a move can freeze the row meanwhile; any other row refuses the
request `moving`. Then the licence: the phase `removing`, written out of `confirmed` by a conditional
write, so one process goes on (`fence`). After a round that stops past the licence, a later round
goes on without asking lgrai.app again, since the copy may be partly gone; a round removes nothing
while the row does not carry the fence of the request, and the record says so (`oldCopyRound`).

**What goes**, in this order, each delete filtered by the org's id, in a round that found this
request's fence on the row when it began (`removeCopy`): the org's kept imports end; its desktop
enrollment keys and codes
go, with the record of the keys' uses; then the local credentials lgrai.app delivered for it; the
mirror's pages of the org are emptied; and last the org's documents, by the delete a take-over uses.
The removal deletes from the database only: no person, no credential without a source, no node row
and no file goes, and what a kept import kept stays in its file. The fence then comes off, and the
row ends as it began (`lift`). The org's memberships go with its documents, so the administrator who
asked is no longer admitted to the org on that server; lgrai.app's audit trail of the org holds the
removal.

**The record.** Each request is a node row, `old-copy:<orgId>:<requestId>`, outside what a removal
deletes. It holds who asked and the name typed, lgrai.app's answer and the epoch it was confirmed
against, when the licence was taken, what went by collection, the kept imports ended, the last error,
when the fence came off and how the report fares. The page shows only a projection of it
(`oldCopyView`), with what went by collection, largest first.

**The report.** Once the fence is off, each round reports the removal to lgrai.app
(`old-copy-removed`, previous section), with the same removal id every time, until lgrai.app answers
200; its `heardAt` is then on the record and nothing more is sent. A try that fails stays on the
record (`reportTry`). The report names the 200 largest collections at most and counts the rest
(`reportRemoval`, `reportOf`).

**A move meanwhile.** A move to this server waits, reporting nothing, while a removal of the org is
`requested`, `confirmed` or `removing`, and while a `removed` one still holds its fence
(`waitsForOldCopyRemoval`, `takeCopy`). After a removal that ended `removed` it finds nothing of the
org here and runs as a plain move.

**The exception.** A server whose time as the org's home ended when lgrai.app's copy was promoted
(*Promoting lgrai.app's copy*) fences itself once it learns of it, and stays fenced. Its row is
`fenced`, so a request there is refused `fenced` (before the server learns, `lives_here`): such a
copy is not removed in this release, and the line of a refused move says that it cannot be removed
on the Server page.

The server's Server page carries a card for all of this.

## What holds a move back

| While | What a person reads | Where |
|---|---|---|
| the preflight | each check that fails, in its words; among them legal numbering locked on the server, until a person records the site's last numbers there | the move-back dialog |
| the server freezes the org | that it freezes; after 30 minutes the move back is aborted: the server never froze the organisation | the Servers page |
| the server will not leave | a till is open, a fiscal command prints, a job runs, or the org is not home there | the aborted move's reason |
| lgrai.app catches up | its documents (how far the mirror is), its files (how many are held), a last comparison (the collections that differ, and the issued sales lgrai.app holds that the server does not, by their numbers) | the Servers page, with since when; the server's banner, with since when |
| the files go back in place | the move's state | the Servers page |
| six hours without catching up | the move back is aborted: the mirror never caught up, with what it waited on | the aborted move's reason |

A sale lgrai.app's copy kept after a reconcile, which the server no longer has, holds the move back at
the last comparison and is named there. A person can cancel the move back on the Servers page: the
server unfreezes the org, and it is written there again.

### A kept sale ends a move back at once (B41)

When the server's report carries the complete list of its issued sales' ids and that list shows sales
only lgrai.app's copy holds, neither side can remove that difference while the org is frozen. The move
back then ends at once instead of after six hours (`drained` in `move/move-back.service.ts`):
- the answer to the report carries the action `import_kept_sales`, and its detail names those sales by
  their numbers and ends with the action in words: "bring them into the server's books with its import
  of lgrai.app's kept sales, then move back again". It stays within the detail's 500 characters: the
  numbers that do not fit are counted;
- the move back is aborted; its reason quotes the difference and ends with the same words;
- the server's next report is answered `ok: false`, and the server unfreezes the org.

A server that sends no ids (an earlier release), a list too long to send (`over`: more than 50 000 ids
in all), and complete ids that name no sale only the copy holds keep the wait, its end at six hours and
its words.

### What lgrai.app answers a server about its kept sales (B41)

`POST /api/node/v1/reconcile/kept-sales` (`move/kept-sales.service.ts`) answers the org's server the
issued sales lgrai.app's copy holds and the server's own ids lack, so that the server can book them.
The server asks with one sale collection (`coll`: `invoices` or `postransactions`), the ids of its own
issued sales of it in ascending order above `after` (at most 50 000), and `through`, its last, when it
holds more. The answer, in canonical EJSON so that every value keeps its BSON type:
- `sales`: the copy's issued sales in that range that the ids lack, whole, ascending by id;
- `named`: the documents those sales name that the copy holds (product categories, stores, contacts,
  articles and till sessions), by collection, each once;
- `next`: the last sale answered while the range holds more; the next ask starts after it.

One answer carries at most 100 sales and about 4 MiB with what they name; a first sale larger than
that travels alone. A sale of another org, and a document of another org that a sale names, are never
answered. The refusals, by code:
- 404 `not_found`: the org is not the server's;
- 409 `clone_alarm`, `not_full` (not linked at Full) and `not_home`: the reconcile's own proof, so only
  the org's home asks;
- 409 `reconciling`: a reconcile of the copy is asked for or not done, and the copy may still hold what
  it is about to delete. A copy that never had a reconcile is answered: it keeps an issued sale on any
  page that deletes one;
- 400 `bad_request`: a collection that holds no sales;
- 422, by the route's body schema: a missing collection or list, ids that are not ids or more than
  50 000, or an `after` or `through` that is not an id.

### A server brings its kept sales in (B41)

An admin of the org (`servers.manage`) asks on the server's Server page,
`POST /api/org/:orgId/server/kept/from-cloud` (`move/kept-import.service.ts`); on lgrai.app the route
answers 404. The ask is refused with 409 while the org is not written here (the home's own code),
`not_full` below Full, and `already_running` while a run of the org is requested or running: one run,
however many ask. A done or ended run does not stop a new one, since a later reconcile may keep more.

The server's tick takes the run under a lease and, while the org is written here at Full, asks lgrai.app
for invoices page by page, with the ids of the issued ones it holds, the sales this run brought in left
out. Of each page the named documents come in first, then the sales, each sale's outcome recorded once:
- a sale of another org is skipped as `not_this_org`; a named document of another org is passed over;
- a sale this server holds, in any state, is skipped as `held_here` and stays exactly as it is, as does
  a named document it holds;
- a sale naming a document this server does not hold is skipped as `missing_reference`;
- every other sale comes in with its id, its types and its number, booked as a re-seed's kept sale is:
  its stock, its entry, its payment's entry, and its number series raised to it.
`GET /kept` lists the org's last ten runs under `cloud`, with their counts and what is left for a person.

A run cut between a sale's insert and its booking leaves the sale unbooked; lgrai.app answers it again,
since the run's own sales are left out of the ids, and the next round books it once. A 404 with no code
of the route's ends a run lgrai.app never answered (`ended`, `cloud_too_old`, nothing brought in, never
asked again): lgrai.app must be updated first. Once lgrai.app has answered a page of the run
(`answeredAt`), the same 404 leaves it waiting with its error, as a 409, a 500 or a dropped line does,
and the next round asks again.

## A server whose database went back (FR-20.51)

A server restored from a backup, rolled back to a VM snapshot, or cloned onto another machine could
issue an invoice number the shop already gave a customer. So it locks legal numbering (sales
documents, cash sales, the fiscal devices' УНП) when:
- an organization is restored from a backup on it by Replace (a Merge, which only adds what is
  missing, locks nothing);
- its journal of changes is behind a mark it keeps outside the database, which only a database that
  went back in time can be: checked before it starts serving, and every minute;
- its journal is behind what lgrai.app's copy already holds of it: the mark lgrai.app keeps. This one
  catches a VM rolled back to a snapshot, whose own mark went back with the disk;
- lgrai.app holds changes of it that this database never sent: a database restored from a backup,
  which can no longer continue the copy;
- lgrai.app reports another machine connected as it, or refuses its history as one that went back;
- another machine on the shop's network answers as it, with its keys: a copy of its disk. The server
  looks every five minutes, and only a machine holding its keys can answer, so a stale or forged
  announcement on the network locks nothing.

On a server registered with lgrai.app, a restore by Replace is refused outright: it would take the
server back in time underneath lgrai.app's copy and then send that older history to it, deleting
there what the backup lacks. To go back to a backup, move the organization to lgrai.app and restore it
there. Merge stays available.

The server remembers that its database went back, so seeing it again after a person recorded the
numbers locks nothing more, and it tells lgrai.app every minute: the Servers page there marks it
"Database went back" and "Numbering locked", with the reason.

The page says why numbering waits, and a person records the last numbers off the last printed
documents and the fiscal device's report. Numbering resumes above them, and above lgrai.app's copy
when the server can ask it.

The page also asks each fiscal device for its last document and shows it beside the last receipt
the database recorded on that device, with how many documents the device printed since. The audit
keeps that with the person's numbers. It never locks or opens numbering by itself: a device counts
its reports and text receipts too, so being ahead after a Z-report is normal. It shows the person
which documents to read.

### Re-seeding a server from lgrai.app's copy (FR-20.71)

A server whose database went back can no longer continue lgrai.app's copy of the organization: its
changes stop reaching lgrai.app. lgrai.app's copy is the newest complete one there is, deletions
included, so an org admin re-seeds the server from it on the Servers page ("Re-seed from lgrai.app's
copy", on the server's row while it is connected and says its database went back):
1. **lgrai.app checks** that the server is the organization's home, connected and healthy, with no
   till open and nothing printing, that it has a copy to give, and that the server's database really
   went back. Re-seeding a server that did not would replace newer data with older. The admin types
   the organization's address name.
2. **The server checks again**, freezes the organization, and keeps everything it holds of it in a
   file under its documents, for good. What it wrote that lgrai.app never received exists only there
   and on paper, so it also lists what of it lgrai.app's copy lacks, and the issued sales among it.
3. **It replaces** the organization with lgrai.app's copy, files included, and lgrai.app starts the
   copy's history again from the server's: nothing on lgrai.app is deleted.
4. **Legal numbering stays locked** on the server until its last numbers are recorded there: what it
   issued after the last change lgrai.app received is on paper and in the fiscal device only.

An abort puts back what the server held.

**The kept sales into the books** (P3-7g). An issued sale only in what the server kept was printed by
a till and is held by a customer, so it must not vanish. On the server's status page the org's admin
asks once to bring them into the books there. Each sale comes in exactly as the till issued it, with
its number, and is booked as it would have been: its stock, its journal entry, its payments. What it
names comes with it. A number lgrai.app's copy has since given to another document, a draft, and
anything that cannot be booked are listed for a person, each with why. Nothing lgrai.app's copy holds
is touched, and nothing a sale does not name comes back.

### Reconciling lgrai.app's copy (FR-20.70)

A server can lose the record of its changes without losing any data: its database's change history
no longer reaches back to where it stopped reading (it was down long, its database was upgraded), or
someone dropped a collection. It then starts a new journal epoch and sends every document it has
again. What it deleted meanwhile is in nothing it sends, so lgrai.app's copy is made equal to it:
1. **lgrai.app takes the new epoch** only if it continues the copy's history: the server still holds
   what lgrai.app last received, so its database did not go back (that is the re-seed's, above).
2. **The server asks lgrai.app for every document its copy holds**, a thousand at a time, and sends
   each again as it is on the server, or as gone. It keeps where it stands, so a cut goes on from
   there, and says when it asked them all.
3. **The copy is reconciled** once it has everything the server sent until then. The server wins,
   with one exception: an issued sale the server no longer has stays on lgrai.app, with an alarm,
   because nothing on a server deletes one, and a server without it lost it.
4. **What an issued invoice names stays beside it** (B41, `replication/named-by-sales.ts`), so that
   the server can book the kept sale: a contact, an article, a till session and a store that an
   issued invoice in the copy names (a store on a line or as its register's store). Each stays with an
   alarm of its own, `named_kept`, which names the sale. A product category does not stay: a kept
   article carries its category's name itself. Nothing that only a till sale names stays: a till sale
   reaches its server as a record that needs none of them. What only a draft names, or nothing, goes
   as before. A contact, an article and a till session are each one lookup that an index of the
   invoices serves; no index serves a store, so a page of changes that deletes a store reads once
   which of the stores it deletes the org's issued invoices name.

The server's numbering is not locked: it lost a record of its changes, not its data. The Servers
page says while the copy is made equal to the server again, and then when, how many documents went,
and which issued sales lgrai.app kept. A move back waits for it to end.

## Promoting lgrai.app's copy (FR-20.81)

When an org's server is lost for good, an org admin makes lgrai.app's copy the org's home on the
Servers page ("Promote lgrai.app's copy", on the home server while it is not connected). The danger is
not the changes lost: it is a server that is only cut off, still issuing invoice numbers in the shop
that lgrai.app would then issue again. So a promotion takes evidence:
1. **The server is gone:** connected on neither socket, and silent for 24 hours unless the admin
   attests the hardware is destroyed.
2. **The admin attests** that it is off or destroyed and that its tills are disconnected, and types
   the org's address name. The dialog says from when lgrai.app's copy is all there is, and that a
   server still running may issue numbers lgrai.app will issue again.
3. **The switch:** whatever files lgrai.app holds go where their rows say, and lgrai.app becomes the
   org's home, one epoch up.
4. **Legal numbering waits** (sales documents, cash sales, each fiscal device's УНП) until a person
   records the last number the site issued in each series, from its last printed documents and the
   fiscal device's daily report. Each series resumes above the higher of that and lgrai.app's own. A
   document that would take a legal number is refused before it moves anything; drafts, proformas
   and bills go on.
5. **If the old server comes back,** however late, it learns of the promotion and fences itself: it
   writes nothing more of the org and never resumes on its own. A server that was revoked cannot be
   told, so revoke one that was stolen, not one that may come back.
6. **What it did after the cutoff** is exported, unchanged, kept on the server and sent to lgrai.app
   (FR-20.84), by itself and at every link level. At Control it is every document, file and audit entry
   the server holds of the org, which the promotion's dialog says before the admin decides. The Servers
   page lists it for review: its sales and invoices by number (the last 5,000), each new to lgrai.app,
   already there, changed since, or carrying a number lgrai.app has since given to another document.
7. **A person brings it into the books.** lgrai.app keeps every new sale and document exactly as the
   server wrote it, with where it came from, and books it as it would have: its stock (below zero if
   need be, since the goods left), its journal entry, its payments, its till session at its close.
   What lgrai.app already holds, a number it has since given to another document, a deletion, and
   anything it cannot book are left for a person, each listed with why.

Replacing a dead server is a promotion followed by a move to the new machine, whose desktops are
paired again.

## Moving an org to its master (FR-20.79)

An org admin moves the org from lgrai.app to one of its servers on the Servers page ("Move here", on
a server linked at Full). lgrai.app runs the move (`services/biz/move/move.service.ts`, its record in
`org_moves`), and the server takes it (`move-worker.service.ts`, which asks every 10 seconds).
- **Preflight**, every check at once: the org is written on lgrai.app and no other move is under way;
  the server is registered for the org at Full, has no clone alarm, has given lgrai.app its seal key,
  is connected on both sockets, reported healthy in the last 3 minutes and has 1 GB free; no till
  session is open, no fiscal device printing, no job running; and every member has set a local
  password for the server, or the admin names each one who may arrive without it.
- **What never moves to a store's server** (FR-25 §3.11): a company's books (`not_books`, an org whose
  `settings.accounting.books.mode` is `books`, or a store whose books another org keeps, `branch`, that still
  holds any of them, #1718), and payroll and people's personal data in an org of any
  mode (`personal_data_stays`, #1387): a `PersonalDataKey` row, or any document of the models that seal a
  person's data (`personal-data/sealed-paths.ts`: employees, contracts, absences, payroll runs, payslips),
  sealed or not, and leave balances and timesheets too: one list, `PERSONAL_DATA_MODELS`. The server refuses
  them too, whatever lgrai.app sent: a move's first import stops on the first such document
  (`PersonalDataStaysError`, code `personal_data_stays`), what it wrote goes as any failed import's does, and
  the server reports the code with the failure, which lgrai.app keeps on the move (`errorCode`) and the
  Servers page words. A re-seed and its rollback never refuse: they put back what the server held. A restore
  on a server refuses a bundle that holds any (`personal_data_on_lgrai_only`). On a server every write of
  the payroll API is refused, before anything else (`api/src/payroll/stays-on-lgrai.ts`); its reads answer.
  - ⚠ A server holds no `PERSONAL_DATA_KEK` and never makes one: its API refuses every key row, seal
    and reveal by name (`forOrg`, 409 `personal_data_on_lgrai_only`), never with the KEK's words. If the
    owner ever lets a server hold personal data, the design of its own KEK and of the keys travelling
    sealed across a move, and the review that set it aside, are in roomler/lgr#1387's comments: the
    recovery key (its slice S2) must come first.
- **The freeze**: the org's home record on lgrai.app goes to `freezing`, so the home gate and the
  write guard refuse every write of its data. The copy waits twice the home cache's lifetime (10 s),
  so no process still acts on a cached "home is here", then revokes the org's desktop enrollment codes
  and keys, which a pod could have minted on a cached "active" in between.
- **The copy** (`move-bundle.ts`): every replicated and split collection of the org, one canonical
  EJSON line per document read with `promoteValues: false`, so a whole `Double` stays a `Double` and
  the master's first pages carry the same types as the mirror. Then the org's people and their local
  credentials, then a trailer with each section's count and sha256. With it, the org's files.
  - Never in it: password copies and OAuth links, `Org.settings.integrations`, FR-20's node state,
    the node-owned fields of split documents (`User.lastLoginAt`).
  - **The people** travel as who they are (email, names, `tokenVersion`, active), never their
    password, OAuth links or other orgs. A master signs people in against its own copy of them, and
    its identity feed only updates people it already holds, so without them nobody could sign in.
  - **The local credentials** travel sealed to the server's seal key, as the credential feed seals
    them (FR-20.40). The feed alone would not do: it skips people a master does not hold yet and
    moves past them, so they would arrive only with the next daily full pass.
- **The import** on the server: the org's home there is `frozen` at the move's new epoch; the copy is
  downloaded with the node token, checked against its sha256, and imported into an EMPTY org with
  raw writes. It refuses an org the server already holds data of, and a person whose email someone
  else holds there. A person it holds already (a member of another org there) keeps their record,
  their `tokenVersion` only raised. The credentials are opened with its seal key, the files restored,
  and both feeds run from the start on their next tick, for what changed while the copy travelled.
- **Verify and flip**: the server answers with the digests of what it now holds, and how many of the
  copy's people and credentials it has. Equal to lgrai.app's, collection by collection, the flip runs
  in one transaction: the epoch up by one, the home the server, `homeEpochHighWater` with it, and the
  mirror's chain reset. lgrai.app then closes the server's bulk socket (4410 `home_changed`, any other
  pod within 30 s), so the pump's next welcome names the org. The org's home on the server becomes
  `active`, its capture journals the org, and the first pages re-send what the copy holds, which is
  idempotent, on a chain that starts at the move. lgrai.app keeps the documents as the mirror.
- **Abort**: until the flip, an admin's abort, a copy that fails, or digests that differ unfreeze
  lgrai.app, and the server removes what it imported (of the people, only those it added that no
  other membership there points at).
- ⚠ **The audit trail is org data**: lgrai.app writes the move's entry before the freeze (so it is in
  the copy), an abort's after the unfreeze, and the server records the arrival once the org is home
  there; it reaches lgrai.app with the mirror.
- **The desktops follow** (FR-20.82): lgrai.app tells each of the org's desktops where the server
  answers on the shop's LAN and which CA to pin there, in an instruction signed for that desktop
  alone, at the flip and whenever the desktop next connects. The desktop keeps its id and its key:
  its registry row moved with the org, so nothing is enrolled again. The server's health reports say
  where its LAN ingress answers; when lgrai.app does not know, the desktop is only told that its org
  moved, and offers to pair. Nothing of a moved org's desktop is written on lgrai.app.
- The move back to the cloud, promotion, the fenced export and its import are above.
- **A number issued twice** (AC 51). A server cut off from lgrai.app, or one whose database went
  back, can issue a number lgrai.app's copy also gave to another document. Both are on paper, so both
  are in the books under that number, the second flagged with the first. The Sales invoices list says
  so. One click prepares the correction the law asks for: the later document annulled by a credit
  note and re-issued under a new number, as two drafts a person checks and issues. Neither moves
  stock, and neither document of the pair is edited or deleted.

## Not built yet

What FR-20 names and the code does not have, as of 2026-12-06:
- relayed through lgrai.app besides mail, documents and VAT numbers: invitations to an on-prem org
  (plan A.6.8), off-site backups, reference data;
- setting a local credential on the master itself, right after a Sign in with LGR, and sending it up
  for a replacement master (FR-20.40);
- moving `mongod` to another release: the routine that keeps such an update able to go back is
  built and proven on 7.0, and what a release bump still has to bring is listed with it (*The
  database's compatibility version*, under *Server updates*).

Built since this list was first written, and described above or in the code:
- the server updater and its helper (*Server updates*);
- the setup console's step for the registration code (`packages/server/src/setup.rs`);
- replication on the uplink (*The mirror*), and the tunnel (`packages/server/src/tunnel.rs`,
  FR-20.73);
- an EU VAT number checked through lgrai.app (*A VAT number through lgrai.app*);
- a number that a server and lgrai.app both issued, resolved by a credit note and a re-issue
  (*Moving an org to its master*);
- the removal of an old copy, on record, in two halves: lgrai.app answers where an org lives and
  keeps the removal a server reports; the server takes the request on its Server page, removes the
  copy and reports it (*Removing an old copy: lgrai.app's half* and *the server's half*).

[desktop.md](desktop.md) describes the desktop as it is today: a client of the cloud.
