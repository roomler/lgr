# Code graph: the packages and what imports what

<!-- Written by docs/tools/code-graph.cjs --write. Do not edit by hand: run it again. -->

A picture taken at commit e8372150a of 2026-12-10, or at the change right after it. The tree moves on and this page does not: before you change a file, ask the tool, which reads the tree as it is.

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
  api["api<br/>167 files"]
  config["config<br/>49 files"]
  dal["dal<br/>15 files"]
  dal_mongo["dal-mongo<br/>5 files"]
  db["db<br/>124 files"]
  desktop["desktop<br/>25 files"]
  desktop_ui["desktop-ui<br/>15 files"]
  e2e["e2e<br/>216 files"]
  fiscal["fiscal<br/>27 files"]
  migrations["migrations<br/>37 files"]
  ocr_server["ocr-server<br/>8 files"]
  reporting["reporting<br/>42 files"]
  services["services<br/>414 files"]
  tests["tests<br/>820 files"]
  ui_shared["ui-shared<br/>169 files"]
  ui_shell["ui-shell<br/>27 files"]
  web["web<br/>351 files"]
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
| `packages/api` | 167 | config, dal-mongo, db, fiscal, migrations, reporting, services | tests (538) |
| `packages/config` | 49 | — | tests (603), services (192), api (106), web (65), ui-shared (37), reporting (9), e2e (6), migrations (5), db (4), fiscal (3), ui-shell (3), dal-mongo (1) |
| `packages/dal` | 15 | config, db | services (40), tests (14), dal-mongo (6) |
| `packages/dal-mongo` | 5 | config, dal, db | tests (5), api (1) |
| `packages/db` | 124 | config | tests (683), services (379), api (85), fiscal (6), reporting (6), migrations (5), dal-mongo (3), dal (1) |
| `packages/desktop` | 25 | — | — |
| `packages/desktop-ui` | 15 | ui-shared | tests (2) |
| `packages/e2e` | 216 | — | tests (6) |
| `packages/fiscal` | 27 | config, db, services | tests (125), api (40) |
| `packages/migrations` | 37 | config, db, services | tests (67), api (1) |
| `packages/ocr-server` | 8 | — | tests (1) |
| `packages/reporting` | 42 | config, db | tests (105), api (29), services (10) |
| `packages/services` | 414 | config, dal, db, reporting | tests (1229), api (774), fiscal (15), migrations (6), e2e (1) |
| `packages/tests` | 820 | api, config, dal, dal-mongo, db, fiscal, migrations, reporting, services, ui-shared | e2e (9) |
| `packages/ui-shared` | 169 | config | web (1162), tests (183), ui-shell (56), desktop-ui (8) |
| `packages/ui-shell` | 27 | config, ui-shared | web (23), tests (4) |
| `packages/web` | 351 | config, ui-shared, ui-shell | tests (110) |

Where the imports and the declarations differ:

- `dal` declares `config` and no file of it imports it by a path this tool reads.
- `e2e` imports `config`, `services`, `tests` without declaring it.
- `tests` imports `desktop-ui`, `e2e`, `ocr-server`, `ui-shell`, `web` without declaring it.

## Across packages: the busiest roads

Each row counts the imports from the files of one folder to the files of a folder in another package. A folder is `packages/<package>/src/<folder>`, and one level deeper under `biz` and `modules`.

| From | To | Imports |
|---|---|---:|
| `packages/tests/src/integration` | `packages/config/src` | 422 |
| `packages/tests/src/integration` | `packages/db/src/models` | 384 |
| `packages/tests/src/integration` | `packages/services/src/biz` | 384 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/composables` | 236 |
| `packages/tests/src/integration` | `packages/api/src` | 231 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/components` | 213 |
| `packages/tests/src/integration` | `packages/api/src/invoicing` | 168 |
| `packages/tests/src/integration` | `packages/db/src` | 147 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/composables` | 119 |
| `packages/api/src/invoicing` | `packages/services/src/biz` | 108 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/composables` | 93 |
| `packages/tests/src/unit` | `packages/config/src` | 91 |
| `packages/tests/src/integration` | `packages/fiscal/src` | 85 |
| `packages/tests/src/unit` | `packages/ui-shared/src/composables` | 84 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/components` | 74 |
| `packages/api/src/warehouse` | `packages/services/src/biz` | 70 |
| `packages/tests/src/integration` | `packages/db/src/home` | 70 |
| `packages/services/src/biz` | `packages/db/src/models` | 69 |
| `packages/services/src/biz` | `packages/config/src` | 68 |
| `packages/tests/src/integration` | `packages/services/src/biz/accounting-books` | 67 |
| `packages/web/src/modules/portal` | `packages/ui-shared/src/composables` | 64 |
| `packages/tests/src/integration` | `packages/services/src/biz/cash-register` | 54 |
| `packages/tests/src/integration` | `packages/services/src/biz/move` | 49 |
| `packages/tests/src/unit` | `packages/reporting/src/pdf` | 48 |
| `packages/api/src/controllers` | `packages/services/src/biz` | 47 |
| `packages/tests/src/integration` | `packages/services/src/biz/replication` | 47 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/components` | 47 |
| `packages/tests/src/unit` | `packages/web/src/modules/invoicing` | 45 |
| `packages/api/src/invoicing` | `packages/services/src/biz/cash-register` | 44 |
| `packages/tests/src/integration` | `packages/api/src/warehouse` | 43 |
| `packages/tests/src/integration` | `packages/services/src/biz/doc-import` | 42 |
| `packages/tests/src/unit` | `packages/config/src/access` | 42 |
| `packages/tests/src/unit` | `packages/services/src/biz` | 42 |
| `packages/tests/src/unit` | `packages/services/src/biz/accounting-books` | 42 |
| `packages/tests/src/unit` | `packages/ui-shared/src/locales` | 40 |
| `packages/web/src/modules/payroll` | `packages/ui-shared/src/composables` | 40 |
| `packages/tests/src/integration` | `packages/migrations/src/migrations` | 38 |
| `packages/tests/src/integration` | `packages/config/src/access` | 37 |
| `packages/tests/src/integration` | `packages/services/src/biz/backup` | 37 |
| `packages/tests/src/integration` | `packages/services/src/biz/node` | 36 |

## The files most code rests on

A change to one of these reaches the most files. `--users <file>` lists them.

| File | Imported by |
|---|---:|
| `packages/db/src/models/index.ts` | 785 |
| `packages/tests/src/setup.ts` | 426 |
| `packages/tests/src/helpers/factories.ts` | 402 |
| `packages/config/src/index.ts` | 395 |
| `packages/db/src/connection.ts` | 343 |
| `packages/config/src/constants.ts` | 225 |
| `packages/config/src/access/index.ts` | 150 |
| `packages/ui-shared/src/composables/useHttpClient.ts` | 138 |
| `packages/services/src/biz/audit-log.service.ts` | 133 |
| `packages/services/src/logger/logger.ts` | 133 |
| `packages/services/src/context.ts` | 130 |
| `packages/db/src/home/home.ts` | 129 |
| `packages/api/src/spa-fallback.ts` | 124 |
| `packages/ui-shared/src/composables/useSnackbar.ts` | 119 |
| `packages/e2e/tests/helpers/login.ts` | 119 |
| `packages/db/src/replication/declare.ts` | 109 |
| `packages/api/src/api.ts` | 108 |
| `packages/ui-shared/src/format/format.ts` | 106 |
| `packages/services/src/biz/auth.service.ts` | 105 |
| `packages/tests/src/helpers/capture-rejection.ts` | 104 |
| `packages/e2e/tests/helpers/api.ts` | 76 |
| `packages/services/src/biz/access/evaluate.ts` | 74 |
| `packages/db/src/plugins/tenant.plugin.ts` | 65 |
| `packages/services/src/biz/sequence.service.ts` | 56 |
| `scripts/lib/home-guard.ts` | 53 |
| `packages/ui-shared/src/nav/page-registry.ts` | 50 |
| `packages/ui-shared/src/composables/useStorageIdentity.ts` | 50 |
| `packages/ui-shared/src/components/EntityLink.vue` | 50 |
| `packages/ui-shared/src/composables/useCurrency.ts` | 48 |
| `packages/fiscal/src/fiscal-device.service.ts` | 47 |
| `packages/dal/src/index.ts` | 46 |
| `packages/services/src/biz/search.utils.ts` | 44 |
| `packages/e2e/tests/helpers/vuetify.ts` | 44 |
| `packages/services/src/biz/node/node.service.ts` | 43 |
| `packages/ui-shared/src/composables/useListQueryState.ts` | 42 |
| `packages/api/src/invoicing/controllers/invoice.controller.ts` | 40 |
| `packages/ui-shared/src/access/useAccess.ts` | 40 |
| `packages/ui-shared/src/composables/usePaginatedTable.ts` | 40 |
| `packages/web/src/modules/invoicing/store/app.store.ts` | 38 |
| `packages/api/src/auth/auth.service.ts` | 36 |

## The areas: a rule file and the code it names

The code column is what the `paths:` of the rule file match now. `--area <area>` prints the same for the present tree, with the paths that match nothing.

| Area | Rule file and its parts | Files its paths match | Where most of them are |
|---|---|---:|---|
| access | [`access.md`](../../.claude/rules/access.md) 19.8 KB | 232 | `packages/web/src/modules/portal` (63), `packages/config/src` (39), `packages/api/src/controllers` (38), `packages/ui-shell/src/components` (25) |
| accounting | [`accounting.md`](../../.claude/rules/accounting.md) 25.9 KB | 172 | `packages/services/src/biz/accounting-books` (34), `packages/web/src/modules/accounting` (33), `packages/services/src/biz/payroll` (22), `packages/api/src/accounting` (20) |
| deployment | [`deployment.md`](../../.claude/rules/deployment.md) 6.7 KB | 44 | `infra` (23), `.github` (11), `deploy` (4), `scripts` (3) |
| files | [`files.md`](../../.claude/rules/files.md) 14.9 KB | 78 | `packages/services/src/biz/doc-import` (28), `packages/services/src/biz/backup` (10), `packages/services/src/biz/files` (9), `packages/ocr-server` (7) |
| fiscal | [`fiscal.md`](../../.claude/rules/fiscal.md) 4.3 KB<br/>[`fiscal/cash-register.md`](../../.claude/rules/fiscal/cash-register.md) 18.1 KB<br/>[`fiscal/devices.md`](../../.claude/rules/fiscal/devices.md) 23.9 KB<br/>[`fiscal/payment-receipts.md`](../../.claude/rules/fiscal/payment-receipts.md) 26.7 KB<br/>[`fiscal/till-pages.md`](../../.claude/rules/fiscal/till-pages.md) 8.8 KB | 265 | `packages/tests/src/integration` (48), `packages/desktop` (47), `packages/fiscal/src` (27), `packages/services/src/biz/cash-register` (21) |
| invoicing | [`invoicing.md`](../../.claude/rules/invoicing.md) 10.2 KB<br/>[`invoicing/cash-sales.md`](../../.claude/rules/invoicing/cash-sales.md) 9.1 KB<br/>[`invoicing/contact-ledger.md`](../../.claude/rules/invoicing/contact-ledger.md) 8.7 KB<br/>[`invoicing/document-form.md`](../../.claude/rules/invoicing/document-form.md) 16.5 KB<br/>[`invoicing/email.md`](../../.claude/rules/invoicing/email.md) 9.3 KB<br/>[`invoicing/numbering.md`](../../.claude/rules/invoicing/numbering.md) 5.2 KB<br/>[`invoicing/prints.md`](../../.claude/rules/invoicing/prints.md) 7.8 KB<br/>[`invoicing/stock-links.md`](../../.claude/rules/invoicing/stock-links.md) 12.9 KB | 481 | `packages/web/src/modules/invoicing` (154), `packages/api/src/invoicing` (38), `packages/tests/src/integration` (38), `packages/services/src/biz` (31) |
| nodes | [`nodes.md`](../../.claude/rules/nodes.md) 5.3 KB<br/>[`nodes/homes-moves.md`](../../.claude/rules/nodes/homes-moves.md) 21.2 KB<br/>[`nodes/master-services.md`](../../.claude/rules/nodes/master-services.md) 11.7 KB<br/>[`nodes/mirror.md`](../../.claude/rules/nodes/mirror.md) 11.9 KB<br/>[`nodes/packages.md`](../../.claude/rules/nodes/packages.md) 8.4 KB<br/>[`nodes/recovery.md`](../../.claude/rules/nodes/recovery.md) 21.9 KB<br/>[`nodes/supervisor.md`](../../.claude/rules/nodes/supervisor.md) 26.4 KB | 361 | `packages/desktop` (47), `packages/server/src` (47), `packages/migrations/src/migrations` (31), `packages/db/src/models` (20) |
| platform | [`platform.md`](../../.claude/rules/platform.md) 16.6 KB<br/>[`platform/agent-files.md`](../../.claude/rules/platform/agent-files.md) 3.5 KB<br/>[`platform/environment.md`](../../.claude/rules/platform/environment.md) 2.1 KB<br/>[`platform/home-writes.md`](../../.claude/rules/platform/home-writes.md) 8.2 KB<br/>[`platform/server.md`](../../.claude/rules/platform/server.md) 6.5 KB<br/>[`platform/tenancy.md`](../../.claude/rules/platform/tenancy.md) 11.7 KB<br/>[`platform/testing.md`](../../.claude/rules/platform/testing.md) 3.3 KB | 2915 | `packages/tests/src/integration` (431), `packages/tests/src/unit` (347), `packages/e2e` (220), `scripts` (166) |
| reporting | [`reporting.md`](../../.claude/rules/reporting.md) 20.9 KB | 82 | `packages/reporting/src/pdf` (19), `packages/web/src/modules/reports` (13), `packages/reporting/src/excel` (12), `packages/reporting/src` (11) |
| warehouse | [`warehouse.md`](../../.claude/rules/warehouse.md) 3.6 KB<br/>[`warehouse/movements.md`](../../.claude/rules/warehouse/movements.md) 19.9 KB<br/>[`warehouse/orders.md`](../../.claude/rules/warehouse/orders.md) 13.0 KB<br/>[`warehouse/products.md`](../../.claude/rules/warehouse/products.md) 12.6 KB<br/>[`warehouse/suppliers.md`](../../.claude/rules/warehouse/suppliers.md) 14.2 KB | 427 | `packages/tests/src/integration` (74), `packages/tests/src/unit` (61), `packages/web/src/modules/inventory` (56), `packages/web/src/modules/invoicing` (47) |
| web-app | [`web-app.md`](../../.claude/rules/web-app.md) 26.4 KB | 810 | `packages/e2e` (220), `packages/web/src/modules/invoicing` (154), `packages/ui-shared/src/composables` (74), `packages/ui-shared/src/components` (70) |

16 imports named a path of this repository that no tracked file answers (a generated file, most often).
