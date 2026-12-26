# Code graph: the packages and what imports what

<!-- Written by docs/tools/code-graph.cjs --write. Do not edit by hand: run it again. -->

A picture taken at commit 24bde9fa4 of 2026-12-21, or at the change right after it. The tree moves on and this page does not: before you change a file, ask the tool, which reads the tree as it is.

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
  api["api<br/>187 files"]
  config["config<br/>61 files"]
  dal["dal<br/>15 files"]
  dal_mongo["dal-mongo<br/>5 files"]
  db["db<br/>130 files"]
  desktop["desktop<br/>25 files"]
  desktop_ui["desktop-ui<br/>15 files"]
  e2e["e2e<br/>226 files"]
  fiscal["fiscal<br/>28 files"]
  migrations["migrations<br/>43 files"]
  ocr_server["ocr-server<br/>8 files"]
  reporting["reporting<br/>46 files"]
  services["services<br/>465 files"]
  tests["tests<br/>928 files"]
  ui_shared["ui-shared<br/>189 files"]
  ui_shell["ui-shell<br/>28 files"]
  web["web<br/>370 files"]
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
| `packages/api` | 187 | config, dal-mongo, db, fiscal, migrations, reporting, services | tests (644) |
| `packages/config` | 61 | — | tests (690), services (250), api (125), web (101), ui-shared (48), reporting (24), db (10), e2e (7), ui-shell (7), migrations (5), fiscal (3), dal-mongo (1) |
| `packages/dal` | 15 | config, db | services (49), tests (14), dal-mongo (6) |
| `packages/dal-mongo` | 5 | config, dal, db | tests (5), api (1) |
| `packages/db` | 130 | config | tests (806), services (443), api (105), fiscal (9), migrations (6), reporting (6), dal-mongo (3), dal (1) |
| `packages/desktop` | 25 | — | — |
| `packages/desktop-ui` | 15 | ui-shared | tests (2) |
| `packages/e2e` | 226 | — | tests (8) |
| `packages/fiscal` | 28 | config, db, services | tests (148), api (71) |
| `packages/migrations` | 43 | config, db, services | tests (83), api (1) |
| `packages/ocr-server` | 8 | — | tests (1) |
| `packages/reporting` | 46 | config, db | tests (150), api (33), services (14) |
| `packages/services` | 465 | config, dal, db, reporting | tests (1455), api (891), fiscal (16), migrations (8), e2e (1) |
| `packages/tests` | 928 | api, config, dal, dal-mongo, db, fiscal, migrations, reporting, services, ui-shared | e2e (9) |
| `packages/ui-shared` | 189 | config | web (1216), tests (222), ui-shell (55), desktop-ui (8) |
| `packages/ui-shell` | 28 | config, ui-shared | web (24), tests (4) |
| `packages/web` | 370 | config, ui-shared, ui-shell | tests (146) |

Where the imports and the declarations differ:

- `dal` declares `config` and no file of it imports it by a path this tool reads.
- `e2e` imports `config`, `services`, `tests` without declaring it.
- `tests` imports `desktop-ui`, `e2e`, `ocr-server`, `ui-shell`, `web` without declaring it.

## Across packages: the busiest roads

Each row counts the imports from the files of one folder to the files of a folder in another package. A folder is `packages/<package>/src/<folder>`, and one level deeper under `biz` and `modules`.

| From | To | Imports |
|---|---|---:|
| `packages/tests/src/integration` | `packages/config/src` | 482 |
| `packages/tests/src/integration` | `packages/services/src/biz` | 460 |
| `packages/tests/src/integration` | `packages/db/src/models` | 435 |
| `packages/tests/src/integration` | `packages/api/src` | 281 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/composables` | 219 |
| `packages/tests/src/integration` | `packages/api/src/invoicing` | 194 |
| `packages/tests/src/integration` | `packages/db/src` | 184 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/components` | 161 |
| `packages/api/src/invoicing` | `packages/services/src/biz` | 134 |
| `packages/tests/src/integration` | `packages/fiscal/src` | 106 |
| `packages/tests/src/unit` | `packages/config/src` | 104 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/composables` | 100 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/composables` | 99 |
| `packages/services/src/biz` | `packages/config/src` | 96 |
| `packages/tests/src/integration` | `packages/db/src/home` | 92 |
| `packages/tests/src/unit` | `packages/ui-shared/src/composables` | 91 |
| `packages/services/src/biz` | `packages/db/src/models` | 79 |
| `packages/api/src/warehouse` | `packages/services/src/biz` | 76 |
| `packages/tests/src/integration` | `packages/services/src/biz/accounting-books` | 69 |
| `packages/tests/src/unit` | `packages/reporting/src/pdf` | 69 |
| `packages/web/src/modules/portal` | `packages/ui-shared/src/composables` | 66 |
| `packages/tests/src/unit` | `packages/web/src/modules/invoicing` | 62 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/components` | 62 |
| `packages/tests/src/integration` | `packages/services/src/biz/cash-register` | 60 |
| `packages/web/src/modules/orders` | `packages/ui-shared/src/components` | 60 |
| `packages/api/src/controllers` | `packages/services/src/biz` | 58 |
| `packages/tests/src/integration` | `packages/services/src/biz/move` | 57 |
| `packages/tests/src/integration` | `packages/services/src/biz/replication` | 55 |
| `packages/tests/src/integration` | `packages/services/src/biz/identity` | 54 |
| `packages/api/src/invoicing` | `packages/services/src/biz/cash-register` | 53 |
| `packages/tests/src/unit` | `packages/ui-shared/src/locales` | 52 |
| `packages/tests/src/unit` | `packages/services/src/biz` | 50 |
| `packages/tests/src/integration` | `packages/api/src/warehouse` | 49 |
| `packages/tests/src/integration` | `packages/services/src/biz/backup` | 48 |
| `packages/tests/src/integration` | `packages/services/src/biz/doc-import` | 48 |
| `packages/tests/src/unit` | `packages/config/src/access` | 47 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/components` | 47 |
| `packages/tests/src/integration` | `packages/migrations/src/migrations` | 46 |
| `packages/tests/src/integration` | `packages/config/src/access` | 44 |
| `packages/web/src/modules/invoicing` | `packages/config/src` | 43 |

## The files most code rests on

A change to one of these reaches the most files. `--users <file>` lists them.

| File | Imported by |
|---|---:|
| `packages/db/src/models/index.ts` | 886 |
| `packages/tests/src/setup.ts` | 486 |
| `packages/tests/src/helpers/factories.ts` | 460 |
| `packages/config/src/index.ts` | 450 |
| `packages/db/src/connection.ts` | 407 |
| `packages/config/src/constants.ts` | 242 |
| `packages/config/src/access/index.ts` | 170 |
| `packages/db/src/home/home.ts` | 163 |
| `packages/services/src/logger/logger.ts` | 160 |
| `packages/services/src/biz/audit-log.service.ts` | 149 |
| `packages/services/src/context.ts` | 146 |
| `packages/api/src/spa-fallback.ts` | 145 |
| `packages/ui-shared/src/composables/useHttpClient.ts` | 141 |
| `packages/api/src/api.ts` | 138 |
| `packages/e2e/tests/helpers/login.ts` | 126 |
| `packages/tests/src/helpers/capture-rejection.ts` | 124 |
| `packages/services/src/biz/auth.service.ts` | 123 |
| `packages/ui-shared/src/composables/useSnackbar.ts` | 119 |
| `packages/db/src/replication/declare.ts` | 114 |
| `packages/ui-shared/src/format/format.ts` | 114 |
| `packages/services/src/biz/access/evaluate.ts` | 84 |
| `packages/e2e/tests/helpers/api.ts` | 84 |
| `packages/db/src/plugins/tenant.plugin.ts` | 69 |
| `packages/fiscal/src/fiscal-device.service.ts` | 60 |
| `packages/services/src/biz/sequence.service.ts` | 60 |
| `packages/services/src/biz/local-day.ts` | 57 |
| `packages/ui-shared/src/nav/page-registry.ts` | 55 |
| `scripts/lib/home-guard.ts` | 55 |
| `packages/dal/src/index.ts` | 53 |
| `packages/ui-shared/src/composables/useStorageIdentity.ts` | 52 |
| `packages/ui-shared/src/components/EntityLink.vue` | 51 |
| `packages/services/src/biz/node/node.service.ts` | 47 |
| `packages/config/src/price-precision.ts` | 46 |
| `packages/services/src/biz/search.utils.ts` | 45 |
| `packages/api/src/invoicing/controllers/invoice.controller.ts` | 45 |
| `packages/ui-shared/src/composables/useCurrency.ts` | 44 |
| `packages/e2e/tests/helpers/vuetify.ts` | 43 |
| `packages/migrations/src/types.ts` | 43 |
| `packages/ui-shared/src/access/useAccess.ts` | 43 |
| `packages/tests/src/helpers/till-world.ts` | 41 |

## The areas: a rule file and the code it names

The code column is what the `paths:` of the rule file match now. `--area <area>` prints the same for the present tree, with the paths that match nothing.

| Area | Rule file and its parts | Files its paths match | Where most of them are |
|---|---|---:|---|
| access | [`access.md`](../../.claude/rules/access.md) 25.1 KB<br/>[`access/address-proof.md`](../../.claude/rules/access/address-proof.md) 18.4 KB | 279 | `packages/web/src/modules/portal` (66), `packages/config/src` (49), `packages/api/src/controllers` (40), `packages/ui-shell/src/components` (26) |
| accounting | [`accounting.md`](../../.claude/rules/accounting.md) 37.6 KB | 178 | `packages/services/src/biz/accounting-books` (35), `packages/web/src/modules/accounting` (33), `packages/services/src/biz/payroll` (23), `scripts` (21) |
| deployment | [`deployment.md`](../../.claude/rules/deployment.md) 6.7 KB | 44 | `infra` (23), `.github` (11), `deploy` (4), `scripts` (3) |
| files | [`files.md`](../../.claude/rules/files.md) 19.2 KB | 82 | `packages/services/src/biz/doc-import` (30), `packages/services/src/biz/backup` (12), `packages/services/src/biz/files` (9), `packages/ocr-server` (7) |
| fiscal | [`fiscal.md`](../../.claude/rules/fiscal.md) 6.2 KB<br/>[`fiscal/cash-register.md`](../../.claude/rules/fiscal/cash-register.md) 26.4 KB<br/>[`fiscal/devices.md`](../../.claude/rules/fiscal/devices.md) 29.6 KB<br/>[`fiscal/payment-receipts.md`](../../.claude/rules/fiscal/payment-receipts.md) 27.5 KB<br/>[`fiscal/session-auto-close.md`](../../.claude/rules/fiscal/session-auto-close.md) 27.8 KB<br/>[`fiscal/till-pages.md`](../../.claude/rules/fiscal/till-pages.md) 8.8 KB | 291 | `packages/tests/src/integration` (54), `packages/desktop` (47), `packages/fiscal/src` (28), `packages/services/src/biz/cash-register` (27) |
| invoicing | [`invoicing.md`](../../.claude/rules/invoicing.md) 13.7 KB<br/>[`invoicing/cash-sales.md`](../../.claude/rules/invoicing/cash-sales.md) 10.8 KB<br/>[`invoicing/contact-ledger.md`](../../.claude/rules/invoicing/contact-ledger.md) 10.8 KB<br/>[`invoicing/document-form.md`](../../.claude/rules/invoicing/document-form.md) 26.4 KB<br/>[`invoicing/email.md`](../../.claude/rules/invoicing/email.md) 9.3 KB<br/>[`invoicing/numbering.md`](../../.claude/rules/invoicing/numbering.md) 13.1 KB<br/>[`invoicing/prints.md`](../../.claude/rules/invoicing/prints.md) 15.4 KB<br/>[`invoicing/stock-links.md`](../../.claude/rules/invoicing/stock-links.md) 16.9 KB | 528 | `packages/web/src/modules/invoicing` (163), `packages/api/src/invoicing` (50), `packages/tests/src/integration` (41), `packages/services/src/biz` (34) |
| nodes | [`nodes.md`](../../.claude/rules/nodes.md) 24.0 KB<br/>[`nodes/homes-moves.md`](../../.claude/rules/nodes/homes-moves.md) 22.7 KB<br/>[`nodes/lan-ca.md`](../../.claude/rules/nodes/lan-ca.md) 2.6 KB<br/>[`nodes/master-services.md`](../../.claude/rules/nodes/master-services.md) 35.8 KB<br/>[`nodes/mirror.md`](../../.claude/rules/nodes/mirror.md) 13.1 KB<br/>[`nodes/packages.md`](../../.claude/rules/nodes/packages.md) 10.7 KB<br/>[`nodes/recovery.md`](../../.claude/rules/nodes/recovery.md) 21.9 KB<br/>[`nodes/standby.md`](../../.claude/rules/nodes/standby.md) 11.6 KB<br/>[`nodes/supervisor.md`](../../.claude/rules/nodes/supervisor.md) 38.8 KB<br/>[`nodes/the-turn.md`](../../.claude/rules/nodes/the-turn.md) 28.2 KB | 399 | `packages/server/src` (48), `packages/desktop` (47), `packages/migrations/src/migrations` (37), `packages/db/src/models` (22) |
| platform | [`platform.md`](../../.claude/rules/platform.md) 16.6 KB<br/>[`platform/agent-files.md`](../../.claude/rules/platform/agent-files.md) 3.5 KB<br/>[`platform/environment.md`](../../.claude/rules/platform/environment.md) 2.1 KB<br/>[`platform/home-writes.md`](../../.claude/rules/platform/home-writes.md) 9.4 KB<br/>[`platform/server.md`](../../.claude/rules/platform/server.md) 7.4 KB<br/>[`platform/tenancy.md`](../../.claude/rules/platform/tenancy.md) 13.1 KB<br/>[`platform/testing.md`](../../.claude/rules/platform/testing.md) 5.5 KB | 3188 | `packages/tests/src/integration` (493), `packages/tests/src/unit` (390), `packages/e2e` (230), `scripts` (170) |
| reporting | [`reporting.md`](../../.claude/rules/reporting.md) 38.0 KB | 96 | `packages/reporting/src/pdf` (21), `packages/web/src/modules/reports` (19), `packages/reporting/src/excel` (13), `packages/services/src/biz/reports` (13) |
| warehouse | [`warehouse.md`](../../.claude/rules/warehouse.md) 3.7 KB<br/>[`warehouse/movements.md`](../../.claude/rules/warehouse/movements.md) 24.7 KB<br/>[`warehouse/orders.md`](../../.claude/rules/warehouse/orders.md) 15.8 KB<br/>[`warehouse/products.md`](../../.claude/rules/warehouse/products.md) 22.9 KB<br/>[`warehouse/suppliers.md`](../../.claude/rules/warehouse/suppliers.md) 14.2 KB | 447 | `packages/tests/src/integration` (83), `packages/tests/src/unit` (67), `packages/services/src/biz` (50), `packages/web/src/modules/inventory` (48) |
| web-app | [`web-app.md`](../../.claude/rules/web-app.md) 36.9 KB | 861 | `packages/e2e` (230), `packages/web/src/modules/invoicing` (163), `packages/ui-shared/src/components` (80), `packages/ui-shared/src/composables` (79) |

15 imports named a path of this repository that no tracked file answers (a generated file, most often).
