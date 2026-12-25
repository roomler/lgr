---
paths:
  - "packages/db/src/**"
  - "packages/services/src/**"
  - "packages/api/src/**"
  - "packages/dal-mongo/**"
  - "packages/migrations/**"
  - "scripts/**"
  - "packages/tests/src/integration/{backup-node-state,home-write-guard,reads-that-write,migrations}*"
  - "packages/tests/src/unit/{scripts-home-guard,migration-fingerprints}*"
---

# Rules and traps: Platform: Only the home writes, and data migrations

Part of [`platform.md`](../platform.md), the rule of its area: org homes, node state left out of bundles, the home gate, the write guard, raw driver writes, homeScope, a master homing the orgs it creates, reads that write, scripts and the home, versioned migrations, their fingerprints and lock
Every section stands here as it stood in `CLAUDE.md` until #1197, which keeps one line of each rule there and points here.

## Org homes: only the home writes (FR-20.3/FR-20.4, plan step P0b-2)

Every org has one **home** that writes its data: `global` or an on-prem master. `org_homes` (`OrgHome`,
node state — no `tenantPlugin`, excluded from backup bundles) holds the row; **no row = `global`, epoch 0**,
which is every org today. `db/home/home.ts`: `homeOf` (5 s cache, `forgetHome`) and `isHomeHere`.
- **Bundles carry no node state** (FR-20.3, P0b-10): `db/home/node-state.ts#NODE_STATE_MODELS` (`OrgHome`,
  `BackgroundTask`, whose `owner` names a process) is left out of every bundle, and a restore SKIPS such a
  section with a warning even when an older bundle has it. ⚠ A new model with an `orgId` fails
  `backup-node-state.flow.test.ts` until it is classified as org data, operational or node state.
- ⚠ It **fails closed**: a row that disagrees with `Org.homeEpochHighWater`, or no row once that is set,
  is `hold`; only `active` writes.
- The auth plugins run `services/biz/home-gate.ts#homeGate` right after `isForeignOrg` (both plugins, no
  exception list): off its home, an org's **writing** routes answer **409 `org_home_elsewhere`**. What
  writes is `services/biz/route-class.ts`: a GET reads, anything else writes, except the POSTs listed in
  `READ_ONLY_WRITES` (reports, list exports). ⚠ A route added there must write NOTHING.
- **Below the routes, `tenantPlugin` installs a write guard** (`db/home/write-guard.ts`): save, insertMany,
  every update/delete/findOneAnd*, `bulkWrite`, and an update that moves documents INTO an org are refused
  (`HomeElsewhereError`) when that org's home is elsewhere — services, sweeps and scripts included. A write
  that does not name its org is resolved from the data only when some org is away from home (never on
  global today). `Sequence` writes (every legal number) read the home **fresh**, never the cache.
- ⚠ **Raw driver writes (`Model.collection.*`) bypass it.** Each is listed in
  `home-write-guard.flow.test.ts#RAW_WRITE_SITES`, guarded by `assertHomeIsHere(orgId)` or exempt with a
  reason; a new one fails that test.
- **A read of what this node's tills do** (a gate that waits for them) uses `hubScope()`, which keeps an org `freezing`
  here for a move; `homeScope()` leaves it out, since nothing of it may be written (#1287). Both states in one query: in two, an org that starts to freeze between them is in neither. Never `hubScope()` for a write.
- **Writes that fan out across orgs use `homeScope()`** (FR-20.5, `db/home/home.ts`): `{}` on global
  today, `{orgId: {$nin: away}}` once an org moves, `{orgId: {$in: mine}}` on a master. ⚠ Merge it into
  any `updateMany`/sweep that is not scoped to one org (`{ ...filter, ...(await homeScope()) }`): unscoped,
  the write guard refuses the whole write as soon as one org lives elsewhere — after earlier steps of
  the same flow already ran. Used by the identity fan-outs, the fiscal-presence sweep
  (`services/biz/fiscal-presence.service.ts`), retention and the migrations runner (`orgFilter`). Joining an
  org (invite, registration, OAuth) and desktop enrollment REFUSE an org homed elsewhere instead.
  **Schedulers too** (FR-20.85, P0b-5): the digest, backup, desktop-reaper and orphaned-task loops take
  only the orgs homed here. A loop over `Org` itself scopes `_id`: `homeScope('_id')`.
- **A master is home of the orgs it creates** (FR-20.18). `homeNewOrg()` (`db/home/home.ts`) gives an org
  created on a master an `OrgHome` row (this node, epoch 1, active), right after `Org.create`. It runs
  in all three creators: register, `POST /auth/orgs` and the OAuth sign-up, all console-only on a master.
  ⚠ Without it the org is global's, and its own first user is refused.
  - ⚠ A master's identity is `LGR_NODE_ID`: `master-<16 base32>`, made once by the supervisor in
    `state/node.json`.
  - It NEVER changes, because every `OrgHome` row on the master names it.
  - With no id, `isHomeHere()` is false for every org, and creating one is refused. Until 2026-10-25 a
    master had none: it could write nothing.
- **Reads that write** (FR-20.6, P0b-4): every API request runs in a context (`db/home/request-context.ts`,
  entered by a SYNCHRONOUS `onTransform` in `createApiApp()` and reset `onAfterResponse`) naming its route
  and org. A write inside a read-only route is recorded in `readOnlyWrites`; off the org's home it is
  REFUSED unless the route is in `route-class.ts#GET_WRITERS`, each of which checks the home itself (the
  companion-number print answers 409 on a mirror; the App Hub inserts no `OrgApp` rows there). At home an
  unlisted one is only warned about, and `reads-that-write.flow.test.ts` walks every GET route and fails
  on it. ⚠ Prefer making a new writer a POST over adding it to `GET_WRITERS`. Work a request only sets going and does
  not own (a listener told of something that happened inside it) runs in `outsideRequest(fn)`, so its writes are no
  route's (#1476 mend 1: the printer's proof a device's answer sets); the home guard below still holds for it.
- **Scripts** (FR-20.4, P0b-6): a script that opens the database checks the home BEFORE it writes, through
  `scripts/lib/home-guard.ts`: `assertScriptHome(org._id)` for a `--org` script (exit 2, nothing written),
  `keepHomeOrgs(orgs, { named })` for one that walks every org (skips the away ones; a NAMED one stops),
  `tenantHomeScope()` for a collection sweep, `assertAllOrgsHome()` for the identity migration. A script run
  from a pod path checks `db/home/home` directly. `unit/scripts-home-guard.test.ts` fails any `scripts/*.ts`
  that opens the database without one (read-only ones are listed there with a reason).
- ⚠ **A socket's handler catches what it awaits** (#1222). On a master an org freezing or frozen for a move is
  still served, read-only (`movedFor`), and every write to it is refused. A socket then answers from a read
  (`websocket/desktop.ts`: a heartbeat's `heartbeatRow`, and an authentication's status write), or refuses before it
  routes anything (`websocket/fiscal-bridge-device.ts`, `offHome`, code `org_home_elsewhere`). A rejection a socket
  handler lets go (`void handler()`) ends the API process, every socket with it: the desktop heartbeat's refused
  write did, at each move out, until #1222. So every `open`, `message` and `close` of the four socket endpoints
  (desktop, fiscal bridge, uplink, tasks) catches what it calls, and `unit/socket-handlers-catch.test.ts`, which reads
  each handler whole over every line it spans, fails one that voids a promise or calls a function returning one
  without `.catch`.

## Data migrations (FR-20.19, plan step P0b-7)

A data change a release needs is a **versioned migration** in `packages/migrations`, not a hand-run
`scripts/migrate-*.ts`: a master has no operator. `src/registry.ts` lists them in order (`NNNN-kebab-name`,
append only); `runner.ts` runs the pending ones under a lock in `_migrations` and records `appliedAt`,
`durationMs`, `appVersion`, `checksum`. The server runs it before `listen` when `MIGRATIONS_AUTO=true` (off by
default, the kill switch); `bun run migrate` runs it by hand.
- ⚠ **Never edit a released migration.** The runner refuses to start when an applied one's FILE changed;
  a fix is a new migration (`--accept-changed <id>` only for a harmless edit).
- ⚠ **The checksum is the file's fingerprint, never `up.toString()`** (`src/fingerprints.json`, P0b-9). A
  bundle prints `up` differently: a bundled runner read 5 of 6 released migrations as changed and would
  not start. A NEW migration adds its line with `bun run packages/migrations/src/fingerprint.ts --write`;
  `unit/migration-fingerprints.test.ts` fails until it does. A record made under the old checksum is
  re-recorded by the first SOURCE run (`Re-recorded … under its file fingerprint`); a bundle cannot
  recompute the old one, so a database meets a source runner of this version before a bundled one.
- ⚠ **B51: a new step goes on ONE of the three lists of `registry.ts`** (`CONTRACT`, `BESIDE`, `AT_A_RESTART`) when
  it is written; `unit/migration-kinds.test.ts` fails one on none. What each means, and what a step marked `BESIDE`
  must do: [`nodes/standby.md`](../nodes/standby.md), "An API that stands by".
- **Idempotent** (AC 8: every registered migration is re-run on a seeded DB in
  `migrations.flow.test.ts` and must change nothing), **expand-then-contract** across a release, and scoped
  by `ctx.orgFilter` (every org today; P0b-3 narrows it to the orgs whose home is this node).
- ⚠ **A step that makes NEW rows with a number leaves the test copies out** (`environment: 'dev'` orgs that the
  nightly sync fills): it would make the copy's own rows under the shop's numbers, and the shop's then never sync
  (#1517: 293 deliveries and certificates of `0034`). The sync brings the migrated rows.
- The backup FR-20.19 asks for comes from whoever runs it (the master supervisor, the nightly backup on
  global), not from server start.
- **The lock** (`__lock__`, owner `host:pid:uuid`) lapses after 10 min. A start waits for it for up to 15 min.
  - ⚠ A run whose holder is a process on THIS machine that no longer exists takes the lock over at
    once (`holderIsGone`).
  - The first 0.1.4 rollback lane showed why: the update helper stopped a version one second into its
    boot-time migrations, and the version it went back to waited ten minutes, alive and not serving.
  - Another host's holder (global's pods) still lapses on its own. A pid that exists (a reused one, or
    this process's own) is waited for: never a second run beside a live one.
