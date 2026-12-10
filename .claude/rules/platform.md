---
paths:
  - "packages/**"
  - "scripts/**"
  - "package.json"
---

# Rules and traps: Platform: its parts, the open Known Issues, and what the repository once planned

The table of the parts of this area, the open Known Issues, and every ⚠ and every never/always rule of this area's
history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/platform.md`](../../docs/history/platform.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Parts

Each sub-area's rules are in a part of their own, so a session loads the sub-area it works on and not the whole area. A part loads by itself when a session reads or edits a file it names, inside the folder the session started in. **Working anywhere else (another worktree), read the part before you change its sub-area.** The parts below hold what `CLAUDE.md` held at length until #1197; `CLAUDE.md` keeps one line of each rule.

| Part | What is in it | Loads with |
|---|---|---|
| [`platform/tenancy.md`](platform/tenancy.md) | multi-tenancy, the org guard, capabilities of a route, what a 500 says, secrets in answers, references of another org, by-id routes, the controller pattern, a body never choosing a server field, the model pattern and replication classes, soft delete | `packages/api/src/**`, `packages/services/src/**`, `packages/db/src/**`, … (10 in all) |
| [`platform/home-writes.md`](platform/home-writes.md) | org homes, node state left out of bundles, the home gate, the write guard, raw driver writes, homeScope, a master homing the orgs it creates, reads that write, scripts and the home, versioned migrations, their fingerprints and lock | `packages/db/src/**`, `packages/services/src/**`, `packages/api/src/**`, `packages/dal-mongo/**`, … (8 in all) |
| [`platform/server.md`](platform/server.md) | secrets and node role, outbound deadlines, the auth plugins and the session cookie, startup, schedulers, background task owners, shutdown, the event bus | `packages/api/src/**`, `packages/services/src/**`, `packages/config/src/**`, … (10 in all) |
| [`platform/testing.md`](platform/testing.md) | integration test setup, clearCollections, E2E setup and the numbered E2E gotchas, which command checks which change | `packages/tests/**`, `packages/e2e/**` |
| [`platform/environment.md`](platform/environment.md) | the pinned Bun, the env files, MongoDB as a single-node replica set, SUPTO variables | `.bun-version`, `package.json`, `bun.lock`, … (11 in all) |
| [`platform/agent-files.md`](platform/agent-files.md) | what CLAUDE.md holds, the rule files and their parts, the size limits, where a new trap goes | `CLAUDE.md`, `.claude/rules/**`, `docs/history/**`, … (7 in all) |
| [`platform/modules.md`](platform/modules.md) | the ERP modules and what each holds; there are no RFQs, approval workflow, blanket orders or reorder rules | `package.json`, `packages/*/package.json`, `packages/api/src/api.ts`, … (8 in all) |
| [`platform/resolved-issues.md`](platform/resolved-issues.md) | each resolved Known Issue whole: .rejects/.resolves deadlocks on Windows, voiding a draft reverses only a booking it carries, the per-test time limit, lean DAO reads and the org read with its defaults, a deleted file's bytes, TODO/FIXME comments | `packages/tests/**`, `packages/services/src/dao/**`, `packages/db/src/models/org.model.ts`, … (9 in all) |

## One app, several pods (FR-24, shipped 2026-11-01)

Production runs **two pods** (`replicas: 2`, lgr-deploy #47) since Phase 6: a till request for a printer another pod holds is forwarded there (see "Ready for several pods"). ⚠ An image without Phase 6 must never run with `replicas: 2`: a sale landing on the pod without the printer would be refused by the printer gate, or go through with no receipt where the gate is off.

## The audit trail (FR-29 E, #794)

`services/biz/audit-log.service.ts`. No row that exists is rewritten.
- `changes` is `AuditChanges`: the stored array `{ field, oldValue, newValue }[]`, or a map
  `{ field: { from, to } }`, stored as the array (`changesOf`). Any other shape does not type-check. Before, Mongoose
  cast a map to one element with no fields.
- **The system is an actor**: `actor: systemActor('<event or job>')` and no `userId` (`AuditLog.actor { kind:
  'system', name }`). ⚠ Never `userId: 'system'`: it used to throw in the cast and write nothing (it is still read as
  the system). The audit page, the notes panel and the dashboard show "System" (`admin.systemActor`); the API
  answers `system: true, systemName`.
- **A failed write is loud** (D-6): logged at error level (module, action, entity type and id, never values) and
  counted (`auditHealth()`, in `GET /api/admin/nodes/health` and a master's `/status`). The action still succeeds.
- The entity search (`ENTITY_SEARCH`, `SEARCHABLE_ENTITY_TYPES`) offers only the types it searches, through
  `buildSearchFilter`; `/audit-logs/filters` answers `searchableEntityTypes`.

## Known Issues

- [MEDIUM] [2026-07-19] Cluster pod external DNS is INTERMITTENT: CoreDNS forwards to the dnsmasq of the hypervisor host (which answers fine locally) and periodically times out (CoreDNS logs an `i/o timeout` on the forward; the host shows no explicit return route to the pod network) → ArgoCD sync intermittently fails with ComparisonError "server misbehaving" on github.com, then succeeds on retry minutes later (observed 2026-07-19: first sync Error, queued retry completed → Synced). Workaround when stuck: `kubectl apply -k k8s/overlays/prod` from the mars `~/lgr-deploy` checkout (live state converges with git). Root-cause hunt belongs in k8s-cluster-multi (the hypervisor's WG/libvirt routing; the addresses are in the maintainer's private notes, #1195). Also: argocd CLI token on mars is expired — trigger syncs via `kubectl -n argocd patch application lgr --type merge --patch '{"operation":{"sync":{}}}'` or re-login. — Status: OPEN
- [LOW] [2026-03-10, re-checked 2026-11-27] `bun audit` reports 1 transitive advisory, not reachable (S-16 in `docs/security/2026-09-21-security-review.md`): `zod` 3.25.76 through `chromium-bidi` (puppeteer loads it only for WebDriver BiDi; the PDF renderer drives Chrome over CDP) and `@scalar/types` (Swagger: never on a master, on global in production only with `SWAGGER_ENABLED=true`; nothing hands zod a request). LGR imports zod nowhere. puppeteer ≥25.14 moves chromium-bidi to zod 4, which is for the next puppeteer bump, since that changes the pinned Chrome (`pdf-browser.lock.json`). `@elysiajs/swagger` 1.3.1 is its last release and stays on zod 3. ⚠ The root `overrides` pins `uuid` to `^11.1.1` for `exceljs` (which asks for `^8.3.0` and calls only `require('uuid').v4`); drop it once exceljs takes 11. The March four (minimatch, immutable) had left the tree; on 2026-11-10 `vue-i18n` went 9.14.5 → 11.4.18 (9.x is end of life; its two advisories need `escapeParameter`, never enabled) and `follow-redirects` 1.16.1 → 1.16.2. ⚠ vue-i18n 11 interprets messages (JIT) on the web too, as the desktop shell already did: every message of the catalogs renders the same text as on 9 (74,236 renderings compared). — Status: OPEN
- [MEDIUM] [2026-03-10, re-checked 2026-12-10] VerifyVAT's live API has a quota of 50 requests a month, so the suite that asserts a live hit is skipped (`describe.skip` in `integration/company-lookup.flow.test.ts`) — Status: OPEN

Standing rules from resolved entries (each entry, whole: `docs/history/platform.md`, "Known Issues, resolved"):
- ⚠ **Never `.rejects` / `.resolves` in `packages/tests`.** On Windows one deadlocks after MongoDB I/O, the shared
  mongod is reaped, and every later file fails with ECONNREFUSED. Use `helpers/capture-rejection.ts`
  (`captureRejection`, `expectRejection`) and plain `await`. When sweeping, scan recursively (`dal/repos/`, `unit/biz/`).
- ⚠ `bunfig.toml`'s `[test] timeout` is not read by Bun: `setup.ts` calls `setDefaultTimeout(120_000)`, so a bare
  `bun test <file>` gets the same limit as `bun run test`.
- ⚠ A `TODO`/`FIXME` names its issue or spec item: `unit/payroll-says-what-it-computes.test.ts` fails otherwise.
- ⚠ Deleting a file deletes its bytes since FR-32.11. Files whose row was deleted before that still have their
  bytes on disk; removing those is the owner's decision (FR-32 §4).
- An entry stays here only while it is open. Once resolved it moves, whole, to that history.
