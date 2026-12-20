---
paths:
  - "packages/server/**"
  - "packages/desktop/**"
  - "packages/desktop-ui/**"
  - "packages/db/src/home/**"
  - "packages/db/src/replication/**"
  - "packages/services/src/biz/home/**"
  - "packages/services/src/biz/node/**"
  - "packages/services/src/biz/move/**"
  - "packages/services/src/biz/replication/**"
  - "packages/services/src/biz/relay/**"
  - "packages/services/src/biz/licence/**"
  - "packages/services/src/biz/idp/**"
  - "packages/services/src/biz/desktop/**"
  - "packages/api/src/front/**"
  - "packages/api/src/controllers/desktop*"
  - "packages/tests/src/two-node/**"
  - "packages/migrations/**"
  - "scripts/build-server.ts"
  - "scripts/check-package.ts"
  - "scripts/lib/server-package.ts"
  - "scripts/seed-fieldtest.ts"
  - "scripts/data-scan.ts"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/nodes.md`](../../docs/history/nodes.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Parts

Each sub-area's rules are in a part of their own, so a session loads the sub-area it works on and not the whole area. A part loads by itself when a session reads or edits a file it names, inside the folder the session started in. **Working anywhere else (another worktree), read the part before you change its sub-area.**

| Part | What is in it | Loads with |
|---|---|---|
| [`nodes/supervisor.md`](nodes/supervisor.md) | lgr-server supervisor: backoff, API environment, update helper, mongod, oplog retention, featureCompatibilityVersion, LAN ingress and CA, setup console, egress, address conflicts, desktop pinning and window proxy, the API behind the front | `packages/server/src/**`, `packages/server/Cargo.toml`, `packages/server/runtime.lock.json`, … (8 in all) |
| [`nodes/lan-ca.md`](nodes/lan-ca.md) | the LAN CA's rotation with a week's notice: the next CA served beside the current one, the resumable switch, `state/lan.json` | `packages/server/src/{certs,ingress}.rs`, `packages/desktop/src-tauri/src/{trust,proxy}.rs`, `packages/services/src/biz/desktop/desktop.service.ts` |
| [`nodes/packages.md`](nodes/packages.md) | server bundle build, MSI and .deb installers, preflight floors, static CRT, PDF Chrome lock and sandbox, desktop updates through the master, desktop local mode retired | `packages/server/{packaging,wix}/**`, `packages/server/{Cargo.toml,Cargo.lock,rust-toolchain.toml,pdf-browser.lock.json,runtime.lock.json}`, `packages/server/src/{preflight,msi,install,service,config,main,desktop_releases,build_kind}.rs`, … (12 in all) |
| [`nodes/master-services.md`](nodes/master-services.md) | masters registered with global, node tokens and revocation, the uplink and clone check, licences, mail and VAT relays through lgrai.app, Sign in with LGR, the identity feed, till PINs, a master's own backups | `packages/services/src/biz/node/**`, `packages/services/src/biz/licence/**`, `packages/services/src/biz/idp/**`, … (23 in all) |
| [`nodes/mirror.md`](nodes/mirror.md) | mirror capture, pages, chain hash, the apply, dead letters, bulk pacing, the mirror's files and blobs, reconciling lgrai.app's copy, kept sales | `packages/services/src/biz/replication/**`, `packages/db/src/replication/**`, `packages/db/src/models/{repl,mirror-state,mirror-blob,mirror-dead-letter,node-instance}.model.ts`, … (7 in all) |
| [`nodes/homes-moves.md`](nodes/homes-moves.md) | moving an org to its master and back, home holds (higher_epoch, home_claimed), node alarms, SUPTO version, org addresses and the tunnel, a master's status page and Прил. 32 declaration, re-pointing desktops, read-only where the org is not written | `packages/services/src/biz/move/**`, `packages/services/src/biz/home/**`, `packages/services/src/biz/home-gate.ts`, … (23 in all) |
| [`nodes/recovery.md`](nodes/recovery.md) | promoting lgrai.app's copy of a lost server, legal series frozen and locked, a master whose database went back (journal and legal marks, clone on the LAN), re-seeding from lgrai.app's copy, a fenced server's export, the audited import and number clashes | `packages/services/src/biz/home/**`, `packages/services/src/biz/move/**`, `packages/services/src/biz/sequence.service.ts`, … (15 in all) |

## A unique index a migration builds (B46, FR-20.123)

- ⚠ **A migration that builds a unique index** (`createIndex` or `createIndexes` naming `unique`, in
  `packages/migrations/src/migrations/`) builds it at the start that runs it, while a master's way back
  is still open: make it a contract step (`registry.ts#CONTRACT`, held until settled) or declare it with
  its class in `db/indexes/unique-indexes.ts#MIGRATION_UNIQUE_INDEXES`;
  `unit/migration-unique-indexes.test.ts` fails one that is neither. 0010 and 0025 are the settled
  baseline, which never grows, and a released migration is never edited. Spell the options where you
  call: a `unique` passed through a variable is not seen. `uniqueIndexId` keys on
  `partialFilterExpression`, `collation` and `sparse` too, so a baseline index whose options change
  counts as new.

## The two-node harness (FR-20 plan Part F.2, step T-1)

- ⚠ WebSocket close codes 1005/1006/1015 are only ever REPORTED: passing one to `close()` throws, and
  in the front's close handler that broke the next upgrade. `tls-front.ts#sendable` maps them.

- ⚠ Lifting a blackhole closes the connections that went silent, or a client's pooled connection
  hangs its next request: a blackholed TCP connection is dead to its client.

## The synthetic field-test org (FR-20.112/113, plan step T-2)

- ⚠ Nothing real: names from word lists, ЕИКs with a deliberately WRONG check digit, every e-mail
  under `.invalid`. A new org has no accounting defaults (`settings.accounting`), so the event
  handlers journal nothing: no entries, as for an org that only invoices.

- `scripts/data-scan.ts`: `--export` against production (native driver, so no index builds) lists
  every org but the synthetic ones (field-test, `acme-corp`, `beta-inc`); `--denylist <file>` against
  a throwaway refuses on any of their ids (as ObjectIds or inside strings) or slugs (as words).
  ⚠ The DEMO seed creates an org with the slug `regal`, a real customer's: never run it on a
  throwaway, the scan rightly flags it.
