# CLAUDE.md

<!-- Maintainer's note (#1197): an index, at most 100 lines (unit/claude-md.test.ts). Each rule is one line here and
its full text is in the file the line names; a new rule or trap goes in its area's rule file
(.claude/rules/platform/agent-files.md says where). This comment is stripped before a session reads the file. -->

**LGR (Ledger)** is a multi-tenant ERP in a Bun monorepo: ONE Elysia.js API (`packages/api`, one process on port 4001,
MongoDB through Mongoose) and ONE Vue 3 + Vuetify 3 + Pinia web app (`packages/web`), each domain (accounting,
invoicing, warehouse, payroll, reports, files) a folder in both. An org's data is written only by its home: global
(lgrai.app) or an on-prem master (FR-20). The layout: [`docs/agents/architecture.md`](docs/agents/architecture.md).

## What does not load by itself

The rule files under `.claude/rules/` load only when a session reads or edits a file they name, inside the folder the
session started in. A search loads no rule, and neither does a file outside that folder. LGR sessions start in the
main checkout and work in a worktree beside it, so there no rule loads by itself: **open the file the table below
names before you make that kind of change.**

## Rules that bind every change

- **Assign the issue before you write code** for it, after reading it and its comments; if it is someone else's, or an owner holds it, stop and ask. Two agents otherwise work one issue. [`docs/agents/issue-workflow.md`](docs/agents/issue-workflow.md)
- **`tenantPlugin` does not filter queries**: a query passes `{ orgId }` itself, and a document id from the URL is loaded and written with `findByIdInOrg` / `updateInOrg` / `deleteInOrg`, never `findById`. The guard checks only the URL's `:orgId`. [`platform/tenancy.md`](.claude/rules/platform/tenancy.md)
- **Every route under `/api/org/:orgId`, a GET too, needs its rule in `packages/config/src/access/routes.ts`**: a new one fails `route-permission` / `read-permission` tests until it has one. [`platform/tenancy.md`](.claude/rules/platform/tenancy.md)
- **To tell a person something, throw an `Error` written for them**, and never answer `status(500, { message: e.message })` yourself, rethrow: a 500 passes only our own words. [`platform/tenancy.md`](.claude/rules/platform/tenancy.md)
- **No answer carries a secret** (a user leaves through `publicUser`), and a **body never sets a field the server owns** (`server-owned.ts`, 422). [`platform/tenancy.md`](.claude/rules/platform/tenancy.md)
- **Every model declares what replicates** (`replicate(schema, { class })`, then `bun run gen:replication-meta` and commit the generated file): the build fails without it. [`platform/tenancy.md`](.claude/rules/platform/tenancy.md)
- **Only an org's home writes its data**, and a write off it is refused: a write that spans orgs merges `homeScope()`, a raw `Model.collection.*` write is listed and guarded, and a script checks the home before it writes. [`platform/home-writes.md`](.claude/rules/platform/home-writes.md)
- **A data change a release needs is a versioned migration** in `packages/migrations`, never a hand-run script (a master has no operator): idempotent, expand-then-contract across a release, never edited once released. [`platform/home-writes.md`](.claude/rules/platform/home-writes.md)
- **Every call to another server has a deadline** (`fetchWithTimeout`, or its own `signal`): `fetch` has none. [`platform/server.md`](.claude/rules/platform/server.md)
- **Feature code asks `nodeRole()`**, never a host name or another variable. An example secret added to `.env.example`, `docker-compose.yml` or the OCR secret example fails `unit/published-secrets.test.ts` until its hash is listed. [`platform/server.md`](.claude/rules/platform/server.md)
- **The session cookie is `__Host-auth`**, never a plain name (a subdomain can plant one), and what a person may do is read live from their role, never from the token. [`platform/server.md`](.claude/rules/platform/server.md)
- **Never `.rejects` / `.resolves` in `packages/tests`**: on Windows one deadlocks and every later file fails. Use `helpers/capture-rejection.ts`. [`platform.md`](.claude/rules/platform.md), Known Issues
- **A `TODO`/`FIXME` names its issue or spec item**: `unit/payroll-says-what-it-computes.test.ts` fails otherwise. [`platform.md`](.claude/rules/platform.md), Known Issues
- **After every feature or fix, run the most specific command first**: `bun run test` for the backend (models, services, controllers), `bun run build` for the frontend (views, stores, composables), `bun run test:e2e` for a full flow (auth, routes, UI+API); if a backend change also affects the frontend, run both. [`platform/testing.md`](.claude/rules/platform/testing.md)
- **A script against production runs in `deploy/lgr-ops`**, never in `deploy/lgr`: the server's image has no sources. [`deployment.md`](.claude/rules/deployment.md)
- **Bun is pinned** (`.bun-version`): a bump changes its four places together. [`platform/environment.md`](.claude/rules/platform/environment.md)
- **A trap of one area goes in its rule file**, its story in its history; only a rule every change needs gets a line here. [`platform/agent-files.md`](.claude/rules/platform/agent-files.md)

## Find it, do not read it whole

The rule files, the history pages and the specs are long. Ask for the section, then read the range it prints.

| To find | Run |
|---|---|
| the section that answers a question | `bun docs/tools/docs-find.cjs <words of the question>` |
| the rule files that bind a file | `bun docs/tools/docs-find.cjs --rules <path>` |
| an FR's row and the outline of its spec | `bun docs/tools/docs-find.cjs --fr <N>` |
| a page's headings with their line ranges | `bun docs/tools/docs-find.cjs --outline <doc>` |
| who imports a file or folder, or what it imports | `bun docs/tools/code-graph.cjs --users <path>`, `--deps <path>` |
| the code an area's rule files name | `bun docs/tools/code-graph.cjs --area <area>` |

Both read the tree the shell stands in (`--root <worktree>` for another). The packages and the areas in one picture: [`docs/agents/code-graph.md`](docs/agents/code-graph.md).

## Daily commands

```bash
docker compose up -d                 # MongoDB (port 27018, a single-node replica set)
bun run dev                          # the API (4001) and the web app's Vite server (4200)
bun run test                         # integration tests; one file: bun test packages/tests/src/integration/<file>
bun run typecheck && bun run lint    # each against its baseline: a new error fails, so does a fixed one
bun run build                        # the web app and desktop-ui
```

Every command and what it does: [`docs/agents/commands.md`](docs/agents/commands.md). Which one checks which change: [`platform/testing.md`](.claude/rules/platform/testing.md).

## Before you change … read

| Before you | Read |
|---|---|
| write code for an issue, or open a pull request | [`docs/agents/issue-workflow.md`](docs/agents/issue-workflow.md) |
| add or change a route, a controller, a model, a query, a body schema or a store's list call | [`platform/tenancy.md`](.claude/rules/platform/tenancy.md) |
| add a model, write to the database from a route, a service, a sweep, a scheduler or a script, or add a migration | [`platform/home-writes.md`](.claude/rules/platform/home-writes.md) |
| touch sign-in, cookies, secrets, `.env.example`, an outbound `fetch`, startup, a scheduler or an event | [`platform/server.md`](.claude/rules/platform/server.md) |
| write, run or trust a test in `packages/tests` or `packages/e2e` | [`platform/testing.md`](.claude/rules/platform/testing.md), and Known Issues in [`platform.md`](.claude/rules/platform.md) |
| bump Bun or a dependency, or change an env file, docker compose, the local MongoDB or a workflow under `.github/` | [`platform/environment.md`](.claude/rules/platform/environment.md), and Known Issues in [`platform.md`](.claude/rules/platform.md) |
| deploy, build an image, change a workflow under `.github/` or the self-hosted CI runners (`infra/ci-runner/`), or run anything against production | [`deployment.md`](.claude/rules/deployment.md) and the `deploy-prod` skill |
| add a package, a domain or a web module, or look for where something lives | [`docs/agents/architecture.md`](docs/agents/architecture.md) |
| edit `CLAUDE.md`, a rule file or a history page | [`platform/agent-files.md`](.claude/rules/platform/agent-files.md) |
| change code of Access: people, orgs, sessions, roles (FR-27) | [rule](.claude/rules/access.md), [built](docs/history/access.md) |
| change code of Accounting, payroll, sealed personal data | [rule](.claude/rules/accounting.md), [built](docs/history/accounting.md) |
| change Deployment and the cluster | [rule](.claude/rules/deployment.md), [built](docs/history/deployment.md) |
| change code of Files, document import, storage, backups, the OCR sidecar (`packages/ocr-server`) | [rule](.claude/rules/files.md), [built](docs/history/files.md) |
| change code of Fiscal devices, the till, SUPTO | [rule](.claude/rules/fiscal.md), [built](docs/history/fiscal.md) |
| change code of Invoicing documents | [rule](.claude/rules/invoicing.md), [built](docs/history/invoicing.md) |
| change code of Nodes: masters, supervisor, mirror, desktops (FR-20) | [rule](.claude/rules/nodes.md), [built](docs/history/nodes.md) |
| change code anywhere under `packages/` or `scripts/` (Platform: module catalogue, plans, known issues) | [rule](.claude/rules/platform.md), [built](docs/history/platform.md) |
| change code of Reports, exports, PDFs, the digest | [rule](.claude/rules/reporting.md), [built](docs/history/reporting.md) |
| change code of Warehouse, products, pricing, orders | [rule](.claude/rules/warehouse.md), [built](docs/history/warehouse.md) |
| change code of The web app and its lists (FR-24) | [rule](.claude/rules/web-app.md), [built](docs/history/web-app.md) |

In the table, **rule** is an area's traps and **built** is what was built there, release by release. An area's rule
file with a table of parts names the part of each sub-area: read the part you change. The specs are
`docs/fr/FR-*.md`, the architecture pages `docs/architecture/`. A code comment that says "see CLAUDE.md" may mean a
section that now lives in a rule file or in `docs/agents/`: search them for its words.
