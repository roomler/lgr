# Code graph: the packages and what imports what

<!-- Written by docs/tools/code-graph.cjs --write. Do not edit by hand: run it again. -->

A picture taken at commit 6d54d8394 of 2026-12-21, or at the change right after it. The tree moves on and this page does not: before you change a file, ask the tool, which reads the tree as it is.

| Ask | With |
|---|---|
| who imports this file or folder | `bun docs/tools/code-graph.cjs --users <path>` |
| what this file or folder imports | `bun docs/tools/code-graph.cjs --deps <path>` |
| what each package declares and who uses it | `bun docs/tools/code-graph.cjs --packages` |
| which code an area's rule files name | `bun docs/tools/code-graph.cjs --area <area>` |
| which rule files bind a file | `bun docs/tools/docs-find.cjs --rules <path>` |

## The packages

An arrow runs from a package to one it declares in its `package.json`. What everything rests on is at the bottom.

![The workspace packages](code-graph.svg)

```mermaid
flowchart TB
  api["api<br/>185 files"]
  config["config<br/>60 files"]
  dal["dal<br/>15 files"]
  dal_mongo["dal-mongo<br/>5 files"]
  db["db<br/>128 files"]
  desktop["desktop<br/>25 files"]
  desktop_ui["desktop-ui<br/>15 files"]
  e2e["e2e<br/>225 files"]
  fiscal["fiscal<br/>28 files"]
  migrations["migrations<br/>41 files"]
  ocr_server["ocr-server<br/>8 files"]
  reporting["reporting<br/>46 files"]
  services["services<br/>455 files"]
  tests["tests<br/>912 files"]
  ui_shared["ui-shared<br/>187 files"]
  ui_shell["ui-shell<br/>27 files"]
  web["web<br/>354 files"]
  api --> config
  api --> dal_mongo
  api --> db
  api --> fiscal
  api --> migrations
  api --> reporting
  api --> services
  dal --> config
  dal --> db
  dal_mongo --> config
  dal_mongo --> dal
  dal_mongo --> db
  db --> config
  desktop_ui --> ui_shared
  fiscal --> config
  fiscal --> db
  fiscal --> services
  migrations --> config
  migrations --> db
  migrations --> services
  reporting --> config
  reporting --> db
  services --> config
  services --> dal
  services --> db
  services --> reporting
  tests --> api
  tests --> config
  tests --> dal
  tests --> dal_mongo
  tests --> db
  tests --> fiscal
  tests --> migrations
  tests --> reporting
  tests --> services
  tests --> ui_shared
  ui_shared --> config
  ui_shell --> config
  ui_shell --> ui_shared
  web --> config
  web --> ui_shared
  web --> ui_shell
```

| Package | Files | Declares | Used by (files that import it) |
|---|---:|---|---|
| `packages/api` | 185 | config, dal-mongo, db, fiscal, migrations, reporting, services | tests (625) |
| `packages/config` | 60 | — | tests (678), services (243), api (123), web (94), ui-shared (48), reporting (24), db (10), e2e (7), ui-shell (7), migrations (5), fiscal (3), dal-mongo (1) |
| `packages/dal` | 15 | config, db | services (48), tests (14), dal-mongo (6) |
| `packages/dal-mongo` | 5 | config, dal, db | tests (5), api (1) |
| `packages/db` | 128 | config | tests (783), services (426), api (104), fiscal (6), migrations (6), reporting (6), dal-mongo (3), dal (1) |
| `packages/desktop` | 25 | — | — |
| `packages/desktop-ui` | 15 | ui-shared | tests (2) |
| `packages/e2e` | 225 | — | tests (8) |
| `packages/fiscal` | 28 | config, db, services | tests (144), api (69) |
| `packages/migrations` | 41 | config, db, services | tests (81), api (1) |
| `packages/ocr-server` | 8 | — | tests (1) |
| `packages/reporting` | 46 | config, db | tests (149), api (30), services (13) |
| `packages/services` | 455 | config, dal, db, reporting | tests (1408), api (873), fiscal (16), migrations (7), e2e (1) |
| `packages/tests` | 912 | api, config, dal, dal-mongo, db, fiscal, migrations, reporting, services, ui-shared | e2e (9) |
| `packages/ui-shared` | 187 | config | web (1177), tests (211), ui-shell (52), desktop-ui (8) |
| `packages/ui-shell` | 27 | config, ui-shared | web (23), tests (4) |
| `packages/web` | 354 | config, ui-shared, ui-shell | tests (139) |

Where the imports and the declarations differ:

- `dal` declares `config` and no file of it imports it by a path this tool reads.
- `e2e` imports `config`, `services`, `tests` without declaring it.
- `tests` imports `desktop-ui`, `e2e`, `ocr-server`, `ui-shell`, `web` without declaring it.

## Across packages: the busiest roads

Each row counts the imports from the files of one folder to the files of a folder in another package. A folder is `packages/<package>/src/<folder>`, and one level deeper under `biz` and `modules`.

| From | To | Imports |
|---|---|---:|
| `packages/tests/src/integration` | `packages/config/src` | 471 |
| `packages/tests/src/integration` | `packages/services/src/biz` | 438 |
| `packages/tests/src/integration` | `packages/db/src/models` | 427 |
| `packages/tests/src/integration` | `packages/api/src` | 267 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/composables` | 239 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/components` | 211 |
| `packages/tests/src/integration` | `packages/api/src/invoicing` | 192 |
| `packages/tests/src/integration` | `packages/db/src` | 174 |
| `packages/api/src/invoicing` | `packages/services/src/biz` | 132 |
| `packages/tests/src/unit` | `packages/config/src` | 104 |
| `packages/tests/src/integration` | `packages/fiscal/src` | 102 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/composables` | 100 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/composables` | 99 |
| `packages/services/src/biz` | `packages/config/src` | 96 |
| `packages/tests/src/integration` | `packages/db/src/home` | 88 |
| `packages/tests/src/unit` | `packages/ui-shared/src/composables` | 88 |
| `packages/services/src/biz` | `packages/db/src/models` | 78 |
| `packages/api/src/warehouse` | `packages/services/src/biz` | 76 |
| `packages/tests/src/unit` | `packages/reporting/src/pdf` | 69 |
| `packages/tests/src/integration` | `packages/services/src/biz/accounting-books` | 67 |
| `packages/web/src/modules/portal` | `packages/ui-shared/src/composables` | 64 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/components` | 62 |
| `packages/tests/src/integration` | `packages/services/src/biz/cash-register` | 60 |
| `packages/tests/src/unit` | `packages/web/src/modules/invoicing` | 60 |
| `packages/tests/src/integration` | `packages/services/src/biz/move` | 57 |
| `packages/api/src/controllers` | `packages/services/src/biz` | 56 |
| `packages/tests/src/integration` | `packages/services/src/biz/replication` | 55 |
| `packages/api/src/invoicing` | `packages/services/src/biz/cash-register` | 53 |
| `packages/tests/src/unit` | `packages/services/src/biz` | 50 |
| `packages/tests/src/integration` | `packages/api/src/warehouse` | 49 |
| `packages/tests/src/integration` | `packages/services/src/biz/backup` | 48 |
| `packages/tests/src/integration` | `packages/services/src/biz/doc-import` | 48 |
| `packages/tests/src/unit` | `packages/ui-shared/src/locales` | 48 |
| `packages/tests/src/integration` | `packages/services/src/biz/identity` | 47 |
| `packages/tests/src/unit` | `packages/config/src/access` | 47 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/components` | 47 |
| `packages/tests/src/integration` | `packages/migrations/src/migrations` | 44 |
| `packages/tests/src/integration` | `packages/config/src/access` | 43 |
| `packages/tests/src/unit` | `packages/services/src/biz/accounting-books` | 42 |
| `packages/web/src/modules/invoicing` | `packages/config/src` | 41 |

## The files most code rests on

A change to one of these reaches the most files. `--users <file>` lists them.

| File | Imported by |
|---|---:|
| `packages/db/src/models/index.ts` | 869 |
| `packages/tests/src/setup.ts` | 476 |
| `packages/tests/src/helpers/factories.ts` | 450 |
| `packages/config/src/index.ts` | 439 |
| `packages/db/src/connection.ts` | 390 |
| `packages/config/src/constants.ts` | 241 |
| `packages/config/src/access/index.ts` | 169 |
| `packages/db/src/home/home.ts` | 157 |
| `packages/services/src/logger/logger.ts` | 152 |
| `packages/services/src/biz/audit-log.service.ts` | 148 |
| `packages/services/src/context.ts` | 144 |
| `packages/api/src/spa-fallback.ts` | 140 |
| `packages/ui-shared/src/composables/useHttpClient.ts` | 138 |
| `packages/api/src/api.ts` | 129 |
| `packages/e2e/tests/helpers/login.ts` | 126 |
| `packages/services/src/biz/auth.service.ts` | 119 |
| `packages/tests/src/helpers/capture-rejection.ts` | 119 |
| `packages/ui-shared/src/composables/useSnackbar.ts` | 115 |
| `packages/db/src/replication/declare.ts` | 112 |
| `packages/ui-shared/src/format/format.ts` | 109 |
| `packages/services/src/biz/access/evaluate.ts` | 84 |
| `packages/e2e/tests/helpers/api.ts` | 83 |
| `packages/db/src/plugins/tenant.plugin.ts` | 67 |
| `packages/fiscal/src/fiscal-device.service.ts` | 59 |
| `packages/services/src/biz/sequence.service.ts` | 59 |
| `scripts/lib/home-guard.ts` | 55 |
| `packages/ui-shared/src/nav/page-registry.ts` | 53 |
| `packages/dal/src/index.ts` | 52 |
| `packages/ui-shared/src/composables/useStorageIdentity.ts` | 52 |
| `packages/ui-shared/src/components/EntityLink.vue` | 49 |
| `packages/services/src/biz/node/node.service.ts` | 46 |
| `packages/services/src/biz/search.utils.ts` | 44 |
| `packages/ui-shared/src/composables/useCurrency.ts` | 44 |
| `packages/api/src/invoicing/controllers/invoice.controller.ts` | 43 |
| `packages/config/src/price-precision.ts` | 43 |
| `packages/e2e/tests/helpers/vuetify.ts` | 43 |
| `packages/ui-shared/src/access/useAccess.ts` | 42 |
| `packages/services/src/biz/local-day.ts` | 41 |
| `packages/migrations/src/types.ts` | 41 |
| `packages/tests/src/helpers/till-world.ts` | 41 |

## The areas: a rule file and the code it names

The code column is what the `paths:` of the rule file match now. `--area <area>` prints the same for the present tree, with the paths that match nothing.

| Area | Rule file and its parts | Files its paths match | Where most of them are |
|---|---|---:|---|
| access | [`access.md`](../../.claude/rules/access.md) 39.6 KB | 249 | `packages/web/src/modules/portal` (64), `packages/config/src` (48), `packages/api/src/controllers` (40), `packages/ui-shell/src/components` (25) |
| accounting | [`accounting.md`](../../.claude/rules/accounting.md) 29.9 KB | 177 | `packages/services/src/biz/accounting-books` (34), `packages/web/src/modules/accounting` (33), `packages/services/src/biz/payroll` (23), `scripts` (21) |
| deployment | [`deployment.md`](../../.claude/rules/deployment.md) 6.7 KB | 44 | `infra` (23), `.github` (11), `deploy` (4), `scripts` (3) |
| files | [`files.md`](../../.claude/rules/files.md) 19.2 KB | 82 | `packages/services/src/biz/doc-import` (30), `packages/services/src/biz/backup` (12), `packages/services/src/biz/files` (9), `packages/ocr-server` (7) |
| fiscal | [`fiscal.md`](../../.claude/rules/fiscal.md) 6.2 KB<br/>[`fiscal/cash-register.md`](../../.claude/rules/fiscal/cash-register.md) 26.4 KB<br/>[`fiscal/devices.md`](../../.claude/rules/fiscal/devices.md) 27.9 KB<br/>[`fiscal/payment-receipts.md`](../../.claude/rules/fiscal/payment-receipts.md) 27.5 KB<br/>[`fiscal/session-auto-close.md`](../../.claude/rules/fiscal/session-auto-close.md) 27.8 KB<br/>[`fiscal/till-pages.md`](../../.claude/rules/fiscal/till-pages.md) 8.8 KB | 291 | `packages/tests/src/integration` (54), `packages/desktop` (47), `packages/fiscal/src` (28), `packages/services/src/biz/cash-register` (27) |
| invoicing | [`invoicing.md`](../../.claude/rules/invoicing.md) 13.7 KB<br/>[`invoicing/cash-sales.md`](../../.claude/rules/invoicing/cash-sales.md) 10.8 KB<br/>[`invoicing/contact-ledger.md`](../../.claude/rules/invoicing/contact-ledger.md) 10.8 KB<br/>[`invoicing/document-form.md`](../../.claude/rules/invoicing/document-form.md) 26.4 KB<br/>[`invoicing/email.md`](../../.claude/rules/invoicing/email.md) 9.3 KB<br/>[`invoicing/numbering.md`](../../.claude/rules/invoicing/numbering.md) 13.1 KB<br/>[`invoicing/prints.md`](../../.claude/rules/invoicing/prints.md) 7.8 KB<br/>[`invoicing/stock-links.md`](../../.claude/rules/invoicing/stock-links.md) 16.9 KB | 512 | `packages/web/src/modules/invoicing` (158), `packages/api/src/invoicing` (48), `packages/tests/src/integration` (39), `packages/services/src/biz` (34) |
| nodes | [`nodes.md`](../../.claude/rules/nodes.md) 24.0 KB<br/>[`nodes/homes-moves.md`](../../.claude/rules/nodes/homes-moves.md) 22.7 KB<br/>[`nodes/lan-ca.md`](../../.claude/rules/nodes/lan-ca.md) 2.6 KB<br/>[`nodes/master-services.md`](../../.claude/rules/nodes/master-services.md) 14.4 KB<br/>[`nodes/mirror.md`](../../.claude/rules/nodes/mirror.md) 13.1 KB<br/>[`nodes/packages.md`](../../.claude/rules/nodes/packages.md) 9.0 KB<br/>[`nodes/recovery.md`](../../.claude/rules/nodes/recovery.md) 21.9 KB<br/>[`nodes/standby.md`](../../.claude/rules/nodes/standby.md) 7.1 KB<br/>[`nodes/supervisor.md`](../../.claude/rules/nodes/supervisor.md) 38.8 KB<br/>[`nodes/the-turn.md`](../../.claude/rules/nodes/the-turn.md) 15.5 KB | 394 | `packages/server/src` (48), `packages/desktop` (47), `packages/migrations/src/migrations` (35), `packages/db/src/models` (22) |
| platform | [`platform.md`](../../.claude/rules/platform.md) 16.6 KB<br/>[`platform/agent-files.md`](../../.claude/rules/platform/agent-files.md) 3.5 KB<br/>[`platform/environment.md`](../../.claude/rules/platform/environment.md) 2.1 KB<br/>[`platform/home-writes.md`](../../.claude/rules/platform/home-writes.md) 9.4 KB<br/>[`platform/server.md`](../../.claude/rules/platform/server.md) 7.4 KB<br/>[`platform/tenancy.md`](../../.claude/rules/platform/tenancy.md) 11.8 KB<br/>[`platform/testing.md`](../../.claude/rules/platform/testing.md) 4.3 KB | 3134 | `packages/tests/src/integration` (482), `packages/tests/src/unit` (386), `packages/e2e` (229), `scripts` (170) |
| reporting | [`reporting.md`](../../.claude/rules/reporting.md) 36.4 KB | 95 | `packages/reporting/src/pdf` (21), `packages/web/src/modules/reports` (19), `packages/reporting/src/excel` (13), `packages/reporting/src` (12) |
| warehouse | [`warehouse.md`](../../.claude/rules/warehouse.md) 3.7 KB<br/>[`warehouse/movements.md`](../../.claude/rules/warehouse/movements.md) 24.7 KB<br/>[`warehouse/orders.md`](../../.claude/rules/warehouse/orders.md) 15.8 KB<br/>[`warehouse/products.md`](../../.claude/rules/warehouse/products.md) 22.9 KB<br/>[`warehouse/suppliers.md`](../../.claude/rules/warehouse/suppliers.md) 14.2 KB | 451 | `packages/tests/src/integration` (81), `packages/tests/src/unit` (67), `packages/services/src/biz` (50), `packages/web/src/modules/inventory` (48) |
| web-app | [`web-app.md`](../../.claude/rules/web-app.md) 35.9 KB | 841 | `packages/e2e` (229), `packages/web/src/modules/invoicing` (158), `packages/ui-shared/src/components` (80), `packages/ui-shared/src/composables` (78) |

15 imports named a path of this repository that no tracked file answers (a generated file, most often).
