# Code graph: the packages and what imports what

<!-- Written by docs/tools/code-graph.cjs --write. Do not edit by hand: run it again. -->

A picture taken at commit e6397d8a7 of 2026-12-19, or at the change right after it. The tree moves on and this page does not: before you change a file, ask the tool, which reads the tree as it is.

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
  api["api<br/>177 files"]
  config["config<br/>60 files"]
  dal["dal<br/>15 files"]
  dal_mongo["dal-mongo<br/>5 files"]
  db["db<br/>125 files"]
  desktop["desktop<br/>25 files"]
  desktop_ui["desktop-ui<br/>15 files"]
  e2e["e2e<br/>224 files"]
  fiscal["fiscal<br/>28 files"]
  migrations["migrations<br/>40 files"]
  ocr_server["ocr-server<br/>8 files"]
  reporting["reporting<br/>46 files"]
  services["services<br/>436 files"]
  tests["tests<br/>880 files"]
  ui_shared["ui-shared<br/>184 files"]
  ui_shell["ui-shell<br/>27 files"]
  web["web<br/>348 files"]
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
| `packages/api` | 177 | config, dal-mongo, db, fiscal, migrations, reporting, services | tests (584) |
| `packages/config` | 60 | — | tests (656), services (239), api (121), web (94), ui-shared (47), reporting (19), db (10), e2e (7), ui-shell (7), migrations (5), fiscal (3), dal-mongo (1) |
| `packages/dal` | 15 | config, db | services (47), tests (14), dal-mongo (6) |
| `packages/dal-mongo` | 5 | config, dal, db | tests (5), api (1) |
| `packages/db` | 125 | config | tests (735), services (397), api (95), fiscal (6), reporting (6), migrations (5), dal-mongo (3), dal (1) |
| `packages/desktop` | 25 | — | — |
| `packages/desktop-ui` | 15 | ui-shared | tests (2) |
| `packages/e2e` | 224 | — | tests (8) |
| `packages/fiscal` | 28 | config, db, services | tests (140), api (61) |
| `packages/migrations` | 40 | config, db, services | tests (72), api (1) |
| `packages/ocr-server` | 8 | — | tests (1) |
| `packages/reporting` | 46 | config, db | tests (146), api (30), services (13) |
| `packages/services` | 436 | config, dal, db, reporting | tests (1304), api (815), fiscal (16), migrations (7), e2e (1) |
| `packages/tests` | 880 | api, config, dal, dal-mongo, db, fiscal, migrations, reporting, services, ui-shared | e2e (9) |
| `packages/ui-shared` | 184 | config | web (1155), tests (204), ui-shell (52), desktop-ui (8) |
| `packages/ui-shell` | 27 | config, ui-shared | web (23), tests (4) |
| `packages/web` | 348 | config, ui-shared, ui-shell | tests (127) |

Where the imports and the declarations differ:

- `dal` declares `config` and no file of it imports it by a path this tool reads.
- `e2e` imports `config`, `services`, `tests` without declaring it.
- `tests` imports `desktop-ui`, `e2e`, `ocr-server`, `ui-shell`, `web` without declaring it.

## Across packages: the busiest roads

Each row counts the imports from the files of one folder to the files of a folder in another package. A folder is `packages/<package>/src/<folder>`, and one level deeper under `biz` and `modules`.

| From | To | Imports |
|---|---|---:|
| `packages/tests/src/integration` | `packages/config/src` | 451 |
| `packages/tests/src/integration` | `packages/services/src/biz` | 409 |
| `packages/tests/src/integration` | `packages/db/src/models` | 408 |
| `packages/tests/src/integration` | `packages/api/src` | 253 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/composables` | 228 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/components` | 211 |
| `packages/tests/src/integration` | `packages/api/src/invoicing` | 177 |
| `packages/tests/src/integration` | `packages/db/src` | 163 |
| `packages/api/src/invoicing` | `packages/services/src/biz` | 117 |
| `packages/tests/src/unit` | `packages/config/src` | 104 |
| `packages/tests/src/integration` | `packages/fiscal/src` | 98 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/composables` | 98 |
| `packages/services/src/biz` | `packages/config/src` | 96 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/composables` | 93 |
| `packages/tests/src/unit` | `packages/ui-shared/src/composables` | 85 |
| `packages/tests/src/integration` | `packages/db/src/home` | 80 |
| `packages/services/src/biz` | `packages/db/src/models` | 75 |
| `packages/api/src/warehouse` | `packages/services/src/biz` | 73 |
| `packages/tests/src/unit` | `packages/reporting/src/pdf` | 68 |
| `packages/tests/src/integration` | `packages/services/src/biz/accounting-books` | 67 |
| `packages/web/src/modules/portal` | `packages/ui-shared/src/composables` | 64 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/components` | 62 |
| `packages/tests/src/integration` | `packages/services/src/biz/cash-register` | 56 |
| `packages/tests/src/integration` | `packages/services/src/biz/replication` | 53 |
| `packages/tests/src/unit` | `packages/web/src/modules/invoicing` | 53 |
| `packages/api/src/invoicing` | `packages/services/src/biz/cash-register` | 52 |
| `packages/tests/src/integration` | `packages/services/src/biz/move` | 50 |
| `packages/api/src/controllers` | `packages/services/src/biz` | 49 |
| `packages/tests/src/unit` | `packages/services/src/biz` | 49 |
| `packages/tests/src/unit` | `packages/ui-shared/src/locales` | 48 |
| `packages/tests/src/integration` | `packages/services/src/biz/doc-import` | 47 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/components` | 47 |
| `packages/tests/src/integration` | `packages/api/src/warehouse` | 46 |
| `packages/tests/src/unit` | `packages/config/src/access` | 46 |
| `packages/tests/src/integration` | `packages/config/src/access` | 43 |
| `packages/tests/src/integration` | `packages/migrations/src/migrations` | 43 |
| `packages/tests/src/unit` | `packages/services/src/biz/accounting-books` | 42 |
| `packages/web/src/modules/invoicing` | `packages/config/src` | 41 |
| `packages/web/src/modules/payroll` | `packages/ui-shared/src/composables` | 41 |
| `packages/web/src/modules/reports` | `packages/ui-shared/src/composables` | 40 |

## The files most code rests on

A change to one of these reaches the most files. `--users <file>` lists them.

| File | Imported by |
|---|---:|
| `packages/db/src/models/index.ts` | 832 |
| `packages/tests/src/setup.ts` | 455 |
| `packages/tests/src/helpers/factories.ts` | 431 |
| `packages/config/src/index.ts` | 418 |
| `packages/db/src/connection.ts` | 366 |
| `packages/config/src/constants.ts` | 236 |
| `packages/config/src/access/index.ts` | 167 |
| `packages/db/src/home/home.ts` | 144 |
| `packages/services/src/biz/audit-log.service.ts` | 142 |
| `packages/services/src/logger/logger.ts` | 141 |
| `packages/services/src/context.ts` | 140 |
| `packages/ui-shared/src/composables/useHttpClient.ts` | 137 |
| `packages/api/src/spa-fallback.ts` | 135 |
| `packages/e2e/tests/helpers/login.ts` | 125 |
| `packages/api/src/api.ts` | 120 |
| `packages/ui-shared/src/composables/useSnackbar.ts` | 115 |
| `packages/services/src/biz/auth.service.ts` | 112 |
| `packages/tests/src/helpers/capture-rejection.ts` | 111 |
| `packages/db/src/replication/declare.ts` | 110 |
| `packages/ui-shared/src/format/format.ts` | 108 |
| `packages/e2e/tests/helpers/api.ts` | 83 |
| `packages/services/src/biz/access/evaluate.ts` | 82 |
| `packages/db/src/plugins/tenant.plugin.ts` | 66 |
| `packages/services/src/biz/sequence.service.ts` | 57 |
| `scripts/lib/home-guard.ts` | 55 |
| `packages/fiscal/src/fiscal-device.service.ts` | 54 |
| `packages/dal/src/index.ts` | 52 |
| `packages/ui-shared/src/nav/page-registry.ts` | 52 |
| `packages/ui-shared/src/composables/useStorageIdentity.ts` | 51 |
| `packages/ui-shared/src/components/EntityLink.vue` | 49 |
| `packages/services/src/biz/node/node.service.ts` | 46 |
| `packages/services/src/biz/search.utils.ts` | 44 |
| `packages/ui-shared/src/composables/useCurrency.ts` | 44 |
| `packages/e2e/tests/helpers/vuetify.ts` | 43 |
| `packages/api/src/invoicing/controllers/invoice.controller.ts` | 41 |
| `packages/config/src/price-precision.ts` | 41 |
| `packages/ui-shared/src/access/useAccess.ts` | 41 |
| `packages/tests/src/helpers/till-world.ts` | 40 |
| `packages/ui-shared/src/composables/useListQueryState.ts` | 40 |
| `packages/migrations/src/types.ts` | 39 |

## The areas: a rule file and the code it names

The code column is what the `paths:` of the rule file match now. `--area <area>` prints the same for the present tree, with the paths that match nothing.

| Area | Rule file and its parts | Files its paths match | Where most of them are |
|---|---|---:|---|
| access | [`access.md`](../../.claude/rules/access.md) 22.8 KB | 245 | `packages/web/src/modules/portal` (64), `packages/config/src` (48), `packages/api/src/controllers` (39), `packages/ui-shell/src/components` (25) |
| accounting | [`accounting.md`](../../.claude/rules/accounting.md) 25.9 KB | 173 | `packages/services/src/biz/accounting-books` (34), `packages/web/src/modules/accounting` (33), `packages/services/src/biz/payroll` (22), `scripts` (21) |
| deployment | [`deployment.md`](../../.claude/rules/deployment.md) 6.7 KB | 44 | `infra` (23), `.github` (11), `deploy` (4), `scripts` (3) |
| files | [`files.md`](../../.claude/rules/files.md) 17.2 KB | 81 | `packages/services/src/biz/doc-import` (30), `packages/services/src/biz/backup` (11), `packages/services/src/biz/files` (9), `packages/ocr-server` (7) |
| fiscal | [`fiscal.md`](../../.claude/rules/fiscal.md) 4.8 KB<br/>[`fiscal/cash-register.md`](../../.claude/rules/fiscal/cash-register.md) 25.3 KB<br/>[`fiscal/devices.md`](../../.claude/rules/fiscal/devices.md) 27.1 KB<br/>[`fiscal/payment-receipts.md`](../../.claude/rules/fiscal/payment-receipts.md) 27.5 KB<br/>[`fiscal/till-pages.md`](../../.claude/rules/fiscal/till-pages.md) 8.8 KB | 286 | `packages/tests/src/integration` (52), `packages/desktop` (47), `packages/fiscal/src` (28), `packages/services/src/biz/cash-register` (26) |
| invoicing | [`invoicing.md`](../../.claude/rules/invoicing.md) 12.8 KB<br/>[`invoicing/cash-sales.md`](../../.claude/rules/invoicing/cash-sales.md) 10.8 KB<br/>[`invoicing/contact-ledger.md`](../../.claude/rules/invoicing/contact-ledger.md) 10.8 KB<br/>[`invoicing/document-form.md`](../../.claude/rules/invoicing/document-form.md) 25.1 KB<br/>[`invoicing/email.md`](../../.claude/rules/invoicing/email.md) 9.3 KB<br/>[`invoicing/numbering.md`](../../.claude/rules/invoicing/numbering.md) 5.2 KB<br/>[`invoicing/prints.md`](../../.claude/rules/invoicing/prints.md) 7.8 KB<br/>[`invoicing/stock-links.md`](../../.claude/rules/invoicing/stock-links.md) 14.5 KB | 498 | `packages/web/src/modules/invoicing` (153), `packages/api/src/invoicing` (45), `packages/tests/src/integration` (39), `packages/services/src/biz` (31) |
| nodes | [`nodes.md`](../../.claude/rules/nodes.md) 5.3 KB<br/>[`nodes/homes-moves.md`](../../.claude/rules/nodes/homes-moves.md) 21.6 KB<br/>[`nodes/master-services.md`](../../.claude/rules/nodes/master-services.md) 11.7 KB<br/>[`nodes/mirror.md`](../../.claude/rules/nodes/mirror.md) 13.1 KB<br/>[`nodes/packages.md`](../../.claude/rules/nodes/packages.md) 8.4 KB<br/>[`nodes/recovery.md`](../../.claude/rules/nodes/recovery.md) 21.9 KB<br/>[`nodes/supervisor.md`](../../.claude/rules/nodes/supervisor.md) 34.2 KB | 368 | `packages/server/src` (48), `packages/desktop` (47), `packages/migrations/src/migrations` (34), `packages/db/src/models` (20) |
| platform | [`platform.md`](../../.claude/rules/platform.md) 16.6 KB<br/>[`platform/agent-files.md`](../../.claude/rules/platform/agent-files.md) 3.5 KB<br/>[`platform/environment.md`](../../.claude/rules/platform/environment.md) 2.1 KB<br/>[`platform/home-writes.md`](../../.claude/rules/platform/home-writes.md) 9.1 KB<br/>[`platform/server.md`](../../.claude/rules/platform/server.md) 7.4 KB<br/>[`platform/tenancy.md`](../../.claude/rules/platform/tenancy.md) 11.7 KB<br/>[`platform/testing.md`](../../.claude/rules/platform/testing.md) 4.3 KB | 3056 | `packages/tests/src/integration` (460), `packages/tests/src/unit` (377), `packages/e2e` (228), `scripts` (170) |
| reporting | [`reporting.md`](../../.claude/rules/reporting.md) 35.1 KB | 95 | `packages/reporting/src/pdf` (21), `packages/web/src/modules/reports` (19), `packages/reporting/src/excel` (13), `packages/reporting/src` (12) |
| warehouse | [`warehouse.md`](../../.claude/rules/warehouse.md) 3.7 KB<br/>[`warehouse/movements.md`](../../.claude/rules/warehouse/movements.md) 22.1 KB<br/>[`warehouse/orders.md`](../../.claude/rules/warehouse/orders.md) 13.4 KB<br/>[`warehouse/products.md`](../../.claude/rules/warehouse/products.md) 22.9 KB<br/>[`warehouse/suppliers.md`](../../.claude/rules/warehouse/suppliers.md) 14.2 KB | 445 | `packages/tests/src/integration` (80), `packages/tests/src/unit` (66), `packages/services/src/biz` (48), `packages/web/src/modules/inventory` (47) |
| web-app | [`web-app.md`](../../.claude/rules/web-app.md) 35.9 KB | 831 | `packages/e2e` (228), `packages/web/src/modules/invoicing` (153), `packages/ui-shared/src/components` (80), `packages/ui-shared/src/composables` (76) |

17 imports named a path of this repository that no tracked file answers (a generated file, most often).
