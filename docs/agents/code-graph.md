# Code graph: the packages and what imports what

<!-- Written by docs/tools/code-graph.cjs --write. Do not edit by hand: run it again. -->

A picture taken at commit 7a1606e18 of 2026-12-29, or at the change right after it. The tree moves on and this page does not: before you change a file, ask the tool, which reads the tree as it is.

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
  api["api<br/>201 files"]
  config["config<br/>70 files"]
  dal["dal<br/>15 files"]
  dal_mongo["dal-mongo<br/>5 files"]
  db["db<br/>131 files"]
  desktop["desktop<br/>42 files"]
  desktop_ui["desktop-ui<br/>17 files"]
  e2e["e2e<br/>238 files"]
  fiscal["fiscal<br/>32 files"]
  migrations["migrations<br/>46 files"]
  ocr_server["ocr-server<br/>9 files"]
  reporting["reporting<br/>47 files"]
  services["services<br/>571 files"]
  tests["tests<br/>1127 files"]
  ui_shared["ui-shared<br/>213 files"]
  ui_shell["ui-shell<br/>28 files"]
  web["web<br/>411 files"]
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
| `packages/api` | 201 | config, dal-mongo, db, fiscal, migrations, reporting, services | tests (810) |
| `packages/config` | 70 | — | tests (793), services (297), api (130), web (125), ui-shared (52), reporting (26), db (10), e2e (7), ui-shell (6), migrations (5), fiscal (3), dal-mongo (1) |
| `packages/dal` | 15 | config, db | services (56), tests (14), dal-mongo (6) |
| `packages/dal-mongo` | 5 | config, dal, db | tests (6), api (1) |
| `packages/db` | 131 | config | tests (994), services (546), api (109), fiscal (10), migrations (6), reporting (6), dal-mongo (3), dal (1) |
| `packages/desktop` | 42 | — | — |
| `packages/desktop-ui` | 17 | ui-shared | tests (3) |
| `packages/e2e` | 238 | — | tests (9) |
| `packages/fiscal` | 32 | config, db, services | tests (248), api (95) |
| `packages/migrations` | 46 | config, db, services | tests (89), api (2) |
| `packages/ocr-server` | 9 | — | tests (1) |
| `packages/reporting` | 47 | config, db | tests (151), api (33), services (15) |
| `packages/services` | 571 | config, dal, db, reporting | tests (1984), api (1011), fiscal (26), migrations (8), e2e (1) |
| `packages/tests` | 1127 | api, config, dal, dal-mongo, db, fiscal, migrations, reporting, services, ui-shared | e2e (9) |
| `packages/ui-shared` | 213 | config | web (1304), tests (333), ui-shell (57), desktop-ui (9) |
| `packages/ui-shell` | 28 | config, ui-shared | web (24), tests (4) |
| `packages/web` | 411 | config, ui-shared, ui-shell | tests (198) |

Where the imports and the declarations differ:

- `dal` declares `config` and no file of it imports it by a path this tool reads.
- `e2e` imports `config`, `services`, `tests` without declaring it.
- `tests` imports `desktop-ui`, `e2e`, `ocr-server`, `ui-shell`, `web` without declaring it.

## Across packages: the busiest roads

Each row counts the imports from the files of one folder to the files of a folder in another package. A folder is `packages/<package>/src/<folder>`, and one level deeper under `biz` and `modules`.

| From | To | Imports |
|---|---|---:|
| `packages/tests/src/integration` | `packages/config/src` | 562 |
| `packages/tests/src/integration` | `packages/services/src/biz` | 545 |
| `packages/tests/src/integration` | `packages/db/src/models` | 538 |
| `packages/tests/src/integration` | `packages/api/src` | 337 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/composables` | 236 |
| `packages/tests/src/integration` | `packages/api/src/invoicing` | 219 |
| `packages/tests/src/integration` | `packages/db/src` | 216 |
| `packages/tests/src/integration` | `packages/fiscal/src` | 165 |
| `packages/web/src/modules/invoicing` | `packages/ui-shared/src/components` | 165 |
| `packages/api/src/invoicing` | `packages/services/src/biz` | 143 |
| `packages/tests/src/unit` | `packages/ui-shared/src/composables` | 122 |
| `packages/services/src/biz` | `packages/config/src` | 116 |
| `packages/tests/src/unit` | `packages/config/src` | 116 |
| `packages/tests/src/integration` | `packages/services/src/biz/backup` | 112 |
| `packages/tests/src/integration` | `packages/db/src/home` | 111 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/composables` | 102 |
| `packages/web/src/modules/accounting` | `packages/ui-shared/src/composables` | 100 |
| `packages/tests/src/integration` | `packages/services/src/biz/cash-register` | 98 |
| `packages/tests/src/integration` | `packages/services/src/biz/desktop` | 90 |
| `packages/tests/src/integration` | `packages/services/src/biz/doc-import` | 85 |
| `packages/services/src/biz` | `packages/db/src/models` | 83 |
| `packages/tests/src/unit` | `packages/web/src/modules/invoicing` | 82 |
| `packages/tests/src/integration` | `packages/services/src/biz/accounting-books` | 80 |
| `packages/web/src/modules/portal` | `packages/ui-shared/src/composables` | 80 |
| `packages/api/src/warehouse` | `packages/services/src/biz` | 78 |
| `packages/tests/src/unit` | `packages/ui-shared/src/locales` | 78 |
| `packages/tests/src/integration` | `packages/services/src/biz/move` | 76 |
| `packages/api/src/invoicing` | `packages/services/src/biz/cash-register` | 72 |
| `packages/tests/src/unit` | `packages/fiscal/src` | 70 |
| `packages/tests/src/unit` | `packages/reporting/src/pdf` | 69 |
| `packages/tests/src/integration` | `packages/services/src/biz/files` | 68 |
| `packages/tests/src/integration` | `packages/services/src/biz/replication` | 68 |
| `packages/web/src/modules/inventory` | `packages/ui-shared/src/components` | 63 |
| `packages/web/src/modules/invoicing` | `packages/config/src` | 62 |
| `packages/web/src/modules/orders` | `packages/ui-shared/src/components` | 60 |
| `packages/api/src/controllers` | `packages/services/src/biz` | 59 |
| `packages/tests/src/unit` | `packages/services/src/biz` | 59 |
| `packages/tests/src/integration` | `packages/services/src/biz/identity` | 58 |
| `packages/tests/src/integration` | `packages/api/src/warehouse` | 55 |
| `packages/tests/src/integration` | `packages/config/src/access` | 53 |

## The files most code rests on

A change to one of these reaches the most files. `--users <file>` lists them.

| File | Imported by |
|---|---:|
| `packages/db/src/models/index.ts` | 1081 |
| `packages/tests/src/setup.ts` | 595 |
| `packages/tests/src/helpers/factories.ts` | 548 |
| `packages/config/src/index.ts` | 526 |
| `packages/db/src/connection.ts` | 473 |
| `packages/config/src/constants.ts` | 255 |
| `packages/services/src/logger/logger.ts` | 203 |
| `packages/db/src/home/home.ts` | 189 |
| `packages/api/src/api.ts` | 185 |
| `packages/config/src/access/index.ts` | 183 |
| `packages/services/src/context.ts` | 172 |
| `packages/services/src/biz/audit-log.service.ts` | 159 |
| `packages/ui-shared/src/composables/useHttpClient.ts` | 158 |
| `packages/api/src/spa-fallback.ts` | 157 |
| `packages/tests/src/helpers/capture-rejection.ts` | 156 |
| `packages/services/src/biz/auth.service.ts` | 146 |
| `packages/ui-shared/src/format/format.ts` | 137 |
| `packages/e2e/tests/helpers/login.ts` | 137 |
| `packages/ui-shared/src/composables/useSnackbar.ts` | 132 |
| `packages/db/src/replication/declare.ts` | 115 |
| `packages/services/src/biz/access/evaluate.ts` | 91 |
| `packages/e2e/tests/helpers/api.ts` | 91 |
| `packages/fiscal/src/fiscal-device.service.ts` | 86 |
| `packages/tests/src/helpers/till-world.ts` | 78 |
| `packages/db/src/plugins/tenant.plugin.ts` | 69 |
| `packages/services/src/biz/sequence.service.ts` | 67 |
| `packages/services/src/biz/local-day.ts` | 66 |
| `packages/ui-shared/src/nav/page-registry.ts` | 59 |
| `scripts/lib/home-guard.ts` | 56 |
| `packages/ui-shared/src/composables/useStorageIdentity.ts` | 56 |
| `packages/services/src/biz/hot-path-key.ts` | 55 |
| `packages/fiscal/src/device-turn.ts` | 54 |
| `packages/dal/src/index.ts` | 53 |
| `packages/services/src/biz/node/node.service.ts` | 51 |
| `packages/config/src/pos-totals.ts` | 51 |
| `packages/ui-shared/src/components/EntityLink.vue` | 51 |
| `packages/services/src/biz/cash-register/register.service.ts` | 49 |
| `packages/fiscal/src/eltrade.ts` | 49 |
| `packages/tests/src/helpers/receipt-world.ts` | 49 |
| `packages/config/src/price-precision.ts` | 48 |

## The areas: a rule file and the code it names

The code column is what the `paths:` of the rule file match now. `--area <area>` prints the same for the present tree, with the paths that match nothing.

| Area | Rule file and its parts | Files its paths match | Where most of them are |
|---|---|---:|---|
| access | [`access.md`](../../.claude/rules/access.md) 27.4 KB<br/>[`access/address-proof.md`](../../.claude/rules/access/address-proof.md) 18.4 KB<br/>[`access/linked-member-invitations.md`](../../.claude/rules/access/linked-member-invitations.md) 18.5 KB | 337 | `packages/web/src/modules/portal` (78), `packages/config/src` (58), `packages/api/src/controllers` (41), `packages/services/src/biz/backup` (33) |
| accounting | [`accounting.md`](../../.claude/rules/accounting.md) 39.7 KB<br/>[`accounting/books-home.md`](../../.claude/rules/accounting/books-home.md) 6.5 KB | 192 | `packages/services/src/biz/accounting-books` (40), `packages/web/src/modules/accounting` (34), `packages/services/src/biz/payroll` (23), `scripts` (22) |
| deployment | [`deployment.md`](../../.claude/rules/deployment.md) 6.7 KB | 45 | `infra` (23), `.github` (12), `deploy` (4), `scripts` (3) |
| files | [`files.md`](../../.claude/rules/files.md) 34.7 KB<br/>[`files/backups.md`](../../.claude/rules/files/backups.md) 19.1 KB | 176 | `packages/services/src/biz/doc-import` (45), `packages/services/src/biz/backup` (33), `packages/tests/src/integration` (23), `packages/services/src/biz/files` (19) |
| fiscal | [`fiscal.md`](../../.claude/rules/fiscal.md) 13.0 KB<br/>[`fiscal/cash-register.md`](../../.claude/rules/fiscal/cash-register.md) 31.1 KB<br/>[`fiscal/devices.md`](../../.claude/rules/fiscal/devices.md) 39.4 KB<br/>[`fiscal/payment-receipts.md`](../../.claude/rules/fiscal/payment-receipts.md) 34.6 KB<br/>[`fiscal/second-receipt.md`](../../.claude/rules/fiscal/second-receipt.md) 10.1 KB<br/>[`fiscal/session-auto-close.md`](../../.claude/rules/fiscal/session-auto-close.md) 29.3 KB<br/>[`fiscal/till-pages.md`](../../.claude/rules/fiscal/till-pages.md) 16.6 KB | 388 | `packages/tests/src/integration` (78), `packages/desktop` (64), `packages/services/src/biz/cash-register` (44), `packages/fiscal/src` (32) |
| invoicing | [`invoicing.md`](../../.claude/rules/invoicing.md) 23.4 KB<br/>[`invoicing/cash-sales.md`](../../.claude/rules/invoicing/cash-sales.md) 10.8 KB<br/>[`invoicing/contact-ledger.md`](../../.claude/rules/invoicing/contact-ledger.md) 10.8 KB<br/>[`invoicing/document-form.md`](../../.claude/rules/invoicing/document-form.md) 30.3 KB<br/>[`invoicing/email.md`](../../.claude/rules/invoicing/email.md) 9.3 KB<br/>[`invoicing/numbering.md`](../../.claude/rules/invoicing/numbering.md) 13.1 KB<br/>[`invoicing/prints.md`](../../.claude/rules/invoicing/prints.md) 15.6 KB<br/>[`invoicing/stock-links.md`](../../.claude/rules/invoicing/stock-links.md) 21.0 KB | 576 | `packages/web/src/modules/invoicing` (179), `packages/api/src/invoicing` (55), `packages/services/src/biz/doc-import` (45), `packages/tests/src/integration` (41) |
| nodes | [`nodes.md`](../../.claude/rules/nodes.md) 26.1 KB<br/>[`nodes/closing-shell.md`](../../.claude/rules/nodes/closing-shell.md) 6.0 KB<br/>[`nodes/homes-moves.md`](../../.claude/rules/nodes/homes-moves.md) 23.4 KB<br/>[`nodes/lan-ca.md`](../../.claude/rules/nodes/lan-ca.md) 2.6 KB<br/>[`nodes/macos.md`](../../.claude/rules/nodes/macos.md) 1.9 KB<br/>[`nodes/master-services.md`](../../.claude/rules/nodes/master-services.md) 36.6 KB<br/>[`nodes/mirror.md`](../../.claude/rules/nodes/mirror.md) 17.3 KB<br/>[`nodes/packages.md`](../../.claude/rules/nodes/packages.md) 12.4 KB<br/>[`nodes/recovery.md`](../../.claude/rules/nodes/recovery.md) 35.8 KB<br/>[`nodes/standby.md`](../../.claude/rules/nodes/standby.md) 21.7 KB<br/>[`nodes/start-install.md`](../../.claude/rules/nodes/start-install.md) 5.4 KB<br/>[`nodes/supervisor.md`](../../.claude/rules/nodes/supervisor.md) 39.7 KB<br/>[`nodes/the-turn.md`](../../.claude/rules/nodes/the-turn.md) 39.6 KB<br/>[`nodes/way-back-asked.md`](../../.claude/rules/nodes/way-back-asked.md) 4.6 KB<br/>[`nodes/way-back-shell.md`](../../.claude/rules/nodes/way-back-shell.md) 6.1 KB | 496 | `packages/desktop` (64), `packages/server/src` (57), `packages/migrations/src/migrations` (40), `packages/services/src/biz/backup` (33) |
| platform | [`platform.md`](../../.claude/rules/platform.md) 17.0 KB<br/>[`platform/agent-files.md`](../../.claude/rules/platform/agent-files.md) 3.5 KB<br/>[`platform/environment.md`](../../.claude/rules/platform/environment.md) 3.4 KB<br/>[`platform/home-writes.md`](../../.claude/rules/platform/home-writes.md) 10.3 KB<br/>[`platform/server.md`](../../.claude/rules/platform/server.md) 11.8 KB<br/>[`platform/tenancy.md`](../../.claude/rules/platform/tenancy.md) 13.3 KB<br/>[`platform/testing.md`](../../.claude/rules/platform/testing.md) 6.4 KB | 3662 | `packages/tests/src/integration` (603), `packages/tests/src/unit` (453), `packages/e2e` (242), `packages/web/src/modules/invoicing` (179) |
| reporting | [`reporting.md`](../../.claude/rules/reporting.md) 38.0 KB | 99 | `packages/reporting/src/pdf` (21), `packages/web/src/modules/reports` (19), `packages/reporting/src` (13), `packages/reporting/src/excel` (13) |
| warehouse | [`warehouse.md`](../../.claude/rules/warehouse.md) 3.7 KB<br/>[`warehouse/movements.md`](../../.claude/rules/warehouse/movements.md) 27.3 KB<br/>[`warehouse/orders.md`](../../.claude/rules/warehouse/orders.md) 15.8 KB<br/>[`warehouse/products.md`](../../.claude/rules/warehouse/products.md) 22.8 KB<br/>[`warehouse/suppliers.md`](../../.claude/rules/warehouse/suppliers.md) 14.1 KB | 467 | `packages/tests/src/integration` (91), `packages/tests/src/unit` (70), `packages/web/src/modules/inventory` (54), `packages/services/src/biz` (53) |
| web-app | [`web-app.md`](../../.claude/rules/web-app.md) 39.4 KB | 940 | `packages/e2e` (242), `packages/web/src/modules/invoicing` (179), `packages/ui-shared/src/components` (92), `packages/ui-shared/src/composables` (88) |

15 imports named a path of this repository that no tracked file answers (a generated file, most often).
