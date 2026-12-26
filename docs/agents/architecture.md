# The layout of the code

Moved whole from `CLAUDE.md` (#1197). Open it before you add a package, a domain, a controller or a web module, or when you need to know where something lives.

## Who imports what

The packages, the busiest roads between them, the files most code rests on and the code each area's rule files name are drawn in [`code-graph.md`](code-graph.md), and the pages and their links in [`docs-graph.md`](docs-graph.md). Both are pictures of one commit, written by `bun docs/tools/code-graph.cjs --write`. For the tree as it is now, ask the tool: `--users <path>`, `--deps <path>`, `--packages`, `--area <area>`.

## Project Overview

**LGR (Ledger)** is a full-stack multi-tenant ERP system built as a Bun monorepo. Stack: Elysia.js + MongoDB/Mongoose + Vue 3/Vuetify 3 + Pinia.

The system follows a **multi-app architecture** (Google Workspace model): a Portal app handles auth, tenant management, and an App Hub that links to 6 domain apps. Since FR-24 it is one app in the tree too: ONE API package (`packages/api`, a single process on one port) and ONE web app (`packages/web`), each domain a folder in both.

## Architecture (Current — Implemented)

```
packages/
  # ── Shared foundation ──
  config/              → Shared config (env vars) + constants (roles, permissions, modules, enums, APP_REGISTRY)
  db/                  → Mongoose models + tenant plugin + connection management
  services/            → Business logic (biz/), the four DAOs left (dao/: org, user, invite, code), background tasks, events, mixins, logger
  reporting/           → Excel (ExcelJS) + PDF (HTML or markdown, printed by Chrome) export generators
  fiscal/              → Fiscal printer abstraction (IFiscalPrinter, Datecs protocol, device manager, NTP sync, VAT groups)

  # ── DAL (Data Abstraction Layer) ──
  dal/                 → DAL interface definitions (backend-agnostic)
  dal-mongo/           → MongoDB DAL implementation (cloud)

  # ── The API: ONE package, one process on port 4001 (FR-24.31) ──
  api/                 → Elysia. src/ is the portal: unified.ts (the entry point) mounts ALL controllers
                         (api.ts), and the portal's own: auth, oauth, org, user, invite, stripe, file,
                         notification, app-hub, export, tag, fiscal-device, workstation, supto-export
                         (src/controllers/), plus auth/, front/, lib/, tunnel/, websocket/
    src/accounting/    → accounting controllers
    src/invoicing/     → invoicing controllers (invoices, orders, reservations, POS, document import, …)
    src/warehouse/     → warehouse controllers (includes pricing, the Products page's Update Prices, ledgers)
    src/payroll/       → payroll controllers
    src/reports/       → 1 reports controller (catalog + generic runner + generic export)
    src/files/         → 1 files controller (document ingest, FR-12)
                         Each domain: controllers/, auth/, and lib/ where it has one. Until FR-24.31 these were
                         the packages portal-api and <domain>-api; the files kept their names.

  # ── Other packages ──
  migrations/          → Versioned data migrations, `bun run migrate` (FR-20.19)
  ocr-server/          → OCR + AI drafting sidecar (its own Deployment, `Dockerfile.ocr`)

  # ── The web app: ONE Vue 3 + Vuetify 3 SPA (FR-24.21) ──
  web/                 → index.html, main.ts, the router composing every module (routes.ts, router.ts, modules.ts),
                         the one shell (OneShell.vue → ui-shell ModuleLayout), stale-build handling (stale.ts)
  # ── Its modules, in web/src/modules/<id> (FR-24.31; the <id>-ui packages until then, files unchanged):
  #    views, stores and a manifest each (manifest.ts) ──
    modules/portal/    → Login, register, oauth-callback, app-hub, settings, admin, billing, audit log (routes.ts)
    modules/inventory/ → Products, stock, movements, valuations (/inventory/*)
    modules/invoicing/ → Contacts, invoices, bills, cash sales, payments, and the till (sources in pos/):
                         terminal, sessions, fiscal devices, PIN pad (/invoicing/*)
    modules/accounting/ → accounting views + store
    modules/payroll/   → payroll views + store
    modules/files/     → Document ingest: upload, analyze, commit, reconcile (/files/*)
    modules/reports/   → Report card hub + generic runner + the two moved invoicing report pages (/reports/*)

  # ── Shared UI library ──
  ui-shell/            → AppShell, AppSwitcher, OrgSwitcher (top-bar org menu), NewOrgDialog, OrgSelector, UserMenu, NotificationBell, sidebar
  ui-shared/           → Shared composables (useHttpClient, useSnackbar, …), i18n, vuetify plugin, shared components (PriceExplainButton, TagInput, etc.);
                         a file nothing imports fails `unit/unimported-shared-files.test.ts` (FR-32.10)

  # -- Desktop (a server-mode client, FR-14) --
  desktop-ui/          -> The shell's own pages: Overview, Settings, Onboarding, Logs, Diagnostics
  desktop/             -> Tauri 2 shell (Rust). Opens the cloud app in an lgr-web window.

  # ── Testing ──
  tests/               → Bun integration tests with mongodb-memory-server
  e2e/                 → Playwright E2E tests
```

### Unified API (single process)

All controllers (the portal's and every domain's) are mounted in a single Elysia server at `packages/api/src/unified.ts`:
- **Port 4001** — single process, single MongoDB connection
- All routes under `/api` (e.g., `/api/org/:orgId/accounting/accounts`)
- Serves the built web app (`packages/web/dist`, or a server package's `ui/web`): its files under `/ui/`
- SPA fallback answers every non-API, non-asset path with its `index.html`: a module's path gets the
  variant without lgrai.app's analytics tag (FR-24.18), `/pos/*` a 302 to the till's pages in Invoicing
- Swagger docs at `/swagger` (`api/src/api-docs.ts`, S-11): on global outside production; under
  `NODE_ENV=production` only with `SWAGGER_ENABLED=true`; never on a master (FR-20 AC 66)
- WebSocket server for real-time updates

Each domain's folder (`api/src/accounting/`, `api/src/invoicing/`, …) exports controllers that `api.ts` imports by relative path.

### Package dependency flow
`config` ← `db` ← `services` ← `fiscal` ← `api` (its domains' controllers are folders of it)
Each module in `web/src/modules/` imports `ui-shell` + `ui-shared`; `web` composes the modules' manifests and routes and
talks HTTP/WS to the unified API on its own origin
