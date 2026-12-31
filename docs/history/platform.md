# History: Platform: what the repository once planned, and resolved known issues

What was built in this area, release by release: the module catalogue, plans that were or were not built, the Known Issues entries that are resolved.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/platform.md`](../../.claude/rules/platform.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## ERP Modules

Accounting (accounts, journal entries, fiscal years/periods, fixed assets, bank accounts, reconciliation, tax returns, exchange rates) · **Sales** (quotations, sales orders with state machine, quotation templates, auto-invoice from SO, event-driven stock dispatch) · **Purchase** (supplier orders — ORDO, draft → sent → received, per-warehouse allocations, client reservations, see Orders below —, vendor bills and goods receipts, document import, and the supplier facts read from them, FR-28; ⚠ there are NO RFQs, approval workflow, blanket orders or reorder rules: no package, model or route exists for them — a minimum is `Product.minStockLevel`, and what is short is the Products list's "Below minimum" filter and the Reports `stock-levels` report) · **Project** (projects with Kanban stages, tasks with subtasks/dependencies, milestones, timesheets with auto-sync, profitability tracking) · **Helpdesk** (tickets with SLA tracking, auto-assignment round-robin/least-busy, state machine transitions, SLA breach detection, customer ratings, multi-channel intake) · **Documents** (workspaces with hierarchy, document versioning, access control private/workspace/public, sharing, archive, entity linking, e-signatures with sequential/parallel signing, audit trail, expiry) · **Subscriptions** (recurring billing with MRR tracking, auto-invoice generation, pause/resume/cancel lifecycle) · **Approvals** (configurable multi-step approval workflows, cross-module: PO, leave, expense) · **Planning** (shift scheduling with open shifts, shift templates, appointments with custom questions, auto-confirm, reminders) · **Recruitment** (job positions with publish/close lifecycle, applicant pipeline with stage transitions, hire tracking) · **Appraisals** (employee performance reviews, self/manager evaluation, goal tracking) · **Fleet** (vehicle management with odometer, fuel/service costs, insurance tracking) · **Maintenance** (equipment MTBF/MTTR, corrective/preventive requests, recurring scheduling) · **Knowledge** (articles with versioning, nested hierarchy, access control, sharing, publishing, full-text search) · **Field Service** (on-site tasks with scheduling, parts tracking, labor/parts cost computation, customer/technician signatures, GPS location) · **Advanced MRP** (work centers with capacity/cost, manufacturing routings with ordered steps) · **PLM** (Engineering Change Orders with review/approve/apply workflow) · **POS Restaurant** (floor plans with positioned tables, kitchen display orders with per-line state tracking) · **Trade** (merged warehouse + invoicing: products, warehouses, stock levels, stock movements, inventory counts, price lists, **tag-based pricing**, **bulk pricing**, contacts, invoices, cash sales, proforma, credit notes, payment/cash orders, **contact ledger**, **cross-warehouse transfers**) · Payroll (employees, payroll runs, payslips, timesheets) · HR (departments, leave types/requests/balances, business trips, employee documents) · CRM (leads, deals, pipelines, activities) · ERP (BOM, production orders, construction projects, POS)

## Planned: Future Work

### State Machine Mixin (implemented, unused)

Reusable state machine at `packages/services/src/mixins/state-machine.ts` — working but has zero instantiations (ORDO/ORDI transitions are hand-rolled in their controllers). There is no `packages/sales-api` SalesOrder module; the shipped order documents are the invoicing ORDO/ORDI pair above.

### One app, several pods (FR-24, shipped 2026-11-01)

The direction is the opposite of splitting the API by domain: `docs/fr/FR-24-one-app.md` merged the eight SPAs into one build at the same URLs (`packages/web`), and made the one API process safe to run as several pods. The domain `*-api` packages have no server of their own.

Production runs **two pods** (`replicas: 2`, lgr-deploy #47) since Phase 6: a till request for a printer another pod holds is forwarded there (see "Ready for several pods"). ⚠ An image without Phase 6 must never run with `replicas: 2`: a sale landing on the pod without the printer would be refused by the printer gate, or go through with no receipt where the gate is off.

---

## A request's body is bounded before it is read as JSON (2026-12-28, FR-29.37)

`api/src/lib/request-bodies.ts` stands around the whole of the framework: a body is held to a size, weighed over its
bytes for what it will take once parsed, and waits its turn when many large ones come at once. Before, only Bun's own
128 MB stood there, and every route parsed what it was sent before it asked for a session. The costs were measured on
Bun 1.4.4: an empty object or array 84 bytes, a value in a list 13, an object with a key of its own 271, and an object
whose key is a number a place for each number up to it below 1,000. Looked at beside the bodies and mended with them:
a form's fields, names and number of parts, a socket's messages as text and as bytes, the header of a token (read before
its signature can be), a mirror's page. Left as they are, with the reason: the control socket (the supervisor alone,
1 MB), a query's and a cookie's JSON (Bun takes 16 KB of headers), Stripe's webhook (text, parsed after its signature),
a request to an org's address (passed on unread to the org's server, which has the same gate).

## A request that says no length, and the time of one that waits (2026-12-28, FR-29.37, #1758)

The tunnel drops `content-length`, so every request through an org's address was counted as the largest there may be: one
small upload held the whole share for files until its route had answered. Now such a body takes its place a MiB at a time
as it comes (`Share#asItComes`). The tunnel was not changed for it: a length that crosses it would help only where both
ends are new, and would have to be held against what really comes. Measured: while a piece waits, Bun takes no more of
the body from its sender (0.1 to 6 MB stand between them), so what waits holds what it was counted for.

Bodies that each hold a part and wait for more would wait for one another, so one at a time may grow past the end of the
share: it holds at most one body more than its total. A body broken off while its route reads the form itself is answered
in the bounds' own words: such a route says "no file was sent" of any failure.

The longer time for a request that waits was never given: Elysia calls what stands around it with the request alone. The
server is asked of the app now. lgrai.app's own server cut a request to an org's address after 30 s too, whatever the
org's server allowed it: it has 255 s there (300 were asked for, and Bun keeps no more than 255), and the tunnel's own
limit for silence went from 120 to 150 s, so that a refusal after 120 s of waiting still arrives with its words.

## Request bodies: what the review left (2026-12-29, FR-29.37, #1765)

- A session that had run out was told 413 "too large" for more than 256 KB through an org's address: such a request says no
  length, so its end was looked for with a stranger's limit. It is told 401 as one with a length was, and the page does the
  rest: seen with an invoice of 350 KB in a browser, straight and with its length dropped, the form is under Pending
  changes, and after signing in the person is back at the document.
- The tunnel ended every request after 150 s of silence, a products import that is allowed 255 s too. It knows such a route
  by its path (`lib/long-request.ts#LONG_ROUTES`) and waits 250 s for its answer to begin; then 150 s as for any other.
- "Waits its turn" is said on the upload page alone. A product's save never waits, and is told only that it takes long.

## A refused change saves nothing, and a duplicate says no org's id (2026-12-29, #1832)

**The requirement:** a change that is refused **MUST** save nothing of what it was sent with, also where two save at once, and an answer **MUST NOT**
show an organisation's id or the driver's text of a duplicate key.

The review of #1805 found what was saved, or shown, when a name is taken. All of it was older than #1805.

- **`PUT /user`** wrote the role, then the person (address, name, password), then the membership. A user name another
  member holds refused the last one, so the person already signed in with an address nobody was told of. A refused address
  left the new role behind. All are one transaction now: `role.service#roleChange` / `writeRoleChange` / `roleChanged` and
  `identity.service#planAdminIdentityEdit` hand their writes to it, and what follows (sessions forgotten, the trail) waits for the commit.
- **A duplicate key of a model outside `TAKEN_LISTS`** is still a 500, now with `code: 'duplicate_record'` and its fields, in
  one sentence for the driver's error and the repository's (`services/biz/duplicate-words.ts`). The repository's message
  named the org (`FiscalYear with orgId=…`), and it does not any more. Jobs and lists of results (Files, the imports) quote an error through `errorWords`.
- **Two registrations at once** (one invitation and user name, or one organisation address) showed the driver's text to a
  stranger. The second is told what one who comes later is told, and no unexpected error's text is answered there.
- **A tag** renamed to one that is there is a 409. A tag named twice on one record, or made by two saves at once, answered
  500 after the record was saved. A customer order with a new tag was saved and answered 422, since its tag type was in no enum.
- **Active again**: a warehouse, a workstation, a contact and an article lose the day they were switched off, in the
  repository's `updateInOrg`, as categories did since #1805.
- **The Products import** still puts articles into a deleted category of the name in the file, and leaves it deleted. The preview names those categories.
- Tests: `refused-saves-nothing.flow.test.ts`, `taken-names.flow.test.ts`, `unit/server-error.test.ts`, `unit/refusal-words.test.ts`.

## A name that a deleted row still holds is said in words (2026-12-29, #1805)

**The requirement:** a create or a rename that meets a name, a code or a number another row of the list holds, a deleted one too, **MUST** be refused in
words which name the value and the list, and **MUST NOT** rename or bring back the row that holds it.

- **Before.** Every such create and rename was a 500. A row is only made inactive by Delete, and keeps its place in the unique index.
- **Now** a 409, `name_taken` or `name_taken_by_deleted`, in four languages. Sixteen lists (`TAKEN_LISTS`): categories, warehouses, products, devices,
  employees, accounts, bank accounts, users, price lists, operation types, lots, payment terms, fiscal positions, journals, payment methods, workstations.
- **All of them tell, none gives the name over**: documents, reports and an older restore name the deleted row. No index changed, no migration.
- **The way back.** Seven of the lists have a page that makes the row active again, and the words say so. A category had none: its form shows
  "Active" for a deleted one now. The Users page does not show who was deactivated, so there the words say only to choose another.
- Not changed: the Products import puts an article in a deleted category of the name it reads; a merging restore counts the refused row as a conflict.
- `unsaved-after-save.spec` saved a category under one fixed name, and so failed on its second run against a database.

## Three tests that failed by chance (2026-12-29, #1787)

Each was the test, not the product; each was made to fail on purpose first.

- `audit-create-values.flow`: `/8\.75/` over a JSON text found the seconds of `changedAt` (`…:58.752Z`), about once in a thousand
  runs. It looks for the figure outside a time now, and so does the 41.5 beside it. `import-withheld-costs.flow` excluded
  every figure after a `:`, which also hid `"price":4.64` from it: it excludes a time only.
- `restore-alive.flow`: of two restores of one server, the second is refused its place in the line (`restore_in_line`); the first
  restores, or is refused with `restore_running` while it still reads the second one's row. The test asked for the second
  outcome only. Both start together by a barrier now, and the check two servers share has a test of its own.
- `till-session-auto-close.flow`: the other pod's presence was only begun when the close went on to read it. Read first, the
  close owes the Z, which is right. The row is written before the close goes on now, as the test beside it did.

## Tests that took the UTC date for the shop's day, and a process for another by its id (2026-12-31, #1899, #1904)

Each was the test, not the product.

- `price-corrected-after-entry.flow` and `goods-back-at-cost.flow` failed in every run from the shop's midnight (23:00Z, in
  summer 22:00Z) to 00:00Z: `receipt-world.ts#TODAY` was the UTC date. It is the day in the organisation's zone now, `dayOf`
  reads a stored date by the same zone, and 14 files that made a UTC date of their own for a shop's day take that day too.
- `packages/server`: after a handover that was called off, the API started again was told from the one before by its process
  id being another one, and Windows gives the id of a process that ended to the next. The tests count the starts now. With
  a double that says the first one's id again, four of the old tests fail and none of the new.

## Known Issues, resolved

The entries of `CLAUDE.md`'s Known Issues that are resolved, moved here whole by FR-32.13. The open ones stay in `CLAUDE.md`.

- [MEDIUM] [2026-08-25] `integration/pos-transaction.flow.test.ts` — 9 of 21 tests fail on Windows (test 13 hangs ~150s, then 14–20 each time out at exactly 60s). It is the `.rejects` deadlock below, not a regression: **verified by stashing the only change on that path and reproducing the identical failure on unmodified code**. The file has 6 `.rejects`/`.resolves` usages; test 13 is the first one. Convert them to try/catch capture, or run the file on Linux/mars. — **Status: RESOLVED 2026-09-15** — all 6 converted with the sweep below; the file passes in the full run.
- [MEDIUM] [2026-07-19] Bun 1.3.12 on Windows: `expect(p).rejects` deadlocks when the rejection follows MongoDB driver I/O — the pending op hangs ~45s, mongod gets reaped ("killed N dangling processes") → cascading ECONNREFUSED + segfault. Workaround: try/catch capture (see `bill-with-update.flow.test.ts` `captureRejection`); ~60 `.rejects` usages across 23 test files can hang on Windows — run those files on Linux/mars, or convert as touched. **2026-07-26**: `.resolves` is affected too (proven by minimal probe: same promise via plain await = instant, via `.resolves` matcher = deadlock + hook-timeout cascade that poisons every later test in the process); which files trip it is module-graph/timing sensitive. `invoice-stock-validation.flow.test.ts` converted (all `.rejects`→captureRejection, `.resolves`→plain await) → 15/15 in 4s. Convert BOTH matcher kinds as touched. — **Status: RESOLVED 2026-09-15.** "As touched" was the mistake: the matchers were hit one at a time for two months while `bun run test` was, on Windows, not slow but COMPLETELY BLOCKED. `accounting.flow.test.ts` is the first file the runner reaches and line 124 used `.rejects`, so the shared mongod was reaped before any other file ran and all ~125 that followed cascaded into ECONNREFUSED — the suite never reported at all. All 58 remaining call sites across 19 files are now converted to the shared `helpers/capture-rejection.ts` (`captureRejection` + `expectRejection`), which replaces the three private copies that had grown in different files. `bun run test` completes: **1505 tests / 126 files in ~5m, 1493 pass / 7 skip / 5 fail** (the 5 are real pre-existing failures in `app-hub.flow`, `compare-snapshot` and `org-logo` that the hang had been hiding). ⚠ **Never reintroduce `.rejects`/`.resolves` in this suite** — one is enough to block everything again. ⚠ When sweeping, scan RECURSIVELY: `dal/repos/` (named `dal/parity/` until 2026-09-29) and `unit/biz/` are two levels down and a `unit/*.test.ts` glob silently misses 23 sites.
- [HIGH] [2026-10-26] **Voiding a DRAFT outgoing invoice books a receipt for goods that never left.** `POST /invoices/:id/void` accepts `draft`, and `reverseInvoiceStockMovement` reverses the lines whether or not a dispatch ever happened: a 4-piece draft voided took stock 10 → 14 (one `receipt` movement). The sales list offered „Анулирай" on drafts ONLY. Found during FR-22 slice 2; the row menu of slice 2b offers Delete on drafts instead, but the route itself needs its own decision (reverse only what the document's movements dispatched, or refuse a draft void). — **Status: RESOLVED 2026-10-26**: `reverseInvoiceStockMovement` reverses nothing for a draft that carries no completed movement. That covers the void route and the Files rollback alike, and leaves issued documents exactly as they were. On prod, one draft void had done it: `regal` DRF-INV-2026-00002, +1,257 units, not corrected. regal-pz and regal-sf had none. Regression test in `invoice-stock-validation.flow`. **Widened 2026-10-27 (#322):** a document of ANY status reverses only a booking it carries (a completed movement with its `invoiceId`). A cash sale imported with `skipStockMovement` keeps no trace of the flag, and 41 invoices of the July 2026 migration never moved stock: on prod 44 issued documents would have put back goods that never left (or, for a bill, taken out goods that never came in).
- [MEDIUM] [2026-11-03] **A test file run on its own got Bun's 5 s per-test limit** (#490): `bun run test` passes `--timeout 120000`, a bare `bun test <file>` did not. `cash-invoice-receipts.flow` waits out the 30 s idempotency window (`WAIT_MS`) in one test; cut off mid-request, its `afterEach` hung on the request still holding the device, mongodb-memory-server reaped the mongod ("killed 2 dangling processes"), and every later test read as a broken database. — **Status: RESOLVED 2026-11-03**: `setup.ts` calls `setDefaultTimeout(120_000)` (⚠ `bunfig.toml`'s `[test] timeout` is not read by Bun), and that test opens its device gate in a `finally`.
- [LOW] [2026-03-10, re-checked 2026-11-11] The 12 controllers that store the body as the document (bank-account, exchange-rate, fiscal-period, fiscal-year, fixed-asset, reconciliation, cash-order, payment-order, payslip, timesheet, inventory-count, price-list) no longer take any FIELD: a body cannot move a document (S-25), point it at another org's record (S-35, the reference guard under Multi-Tenancy) or choose a field the server sets (S-36, `services/biz/server-owned.ts`, under Controller Pattern). What is left is the VALUES, inside the caller's own module: a PUT is cast, not validated (Mongoose runs no validators on an update, so an enum field takes any word), and a POST's schema rejection answers 500, not 422. Four screens on these routes cannot save what they show (fixed assets, exchange rates, timesheets, reconciliation: #675). 72 of the 272 write routes declare no body schema; most of the others are actions that read no body. — **Status: RESOLVED 2026-11-17 (FR-32.18–.20)**: a value the model refuses answers 422 naming the fields; every write route that reads a body declares one, and `unit/write-route-bodies.test.ts` keeps it so (a route with none is on its list with the reason); the four screens were fixed by #685 and #686.
- [HIGH] [2026-03-10] BaseDao read methods missing .lean() (Mongoose document overhead on all DAO reads) — **Status: RESOLVED 2026-11-17 (FR-32.9)**: the 24 DAO classes only tests imported are gone; the base class's reads are lean for the four left (org, user, invite, sign-in code), which move onto repositories as their controllers are touched. ⚠ **The org's `findById` is not lean** (2026-11-19): an org's document holds only the settings somebody saved, and a lean read answers `undefined` for a key the model defaults, which a page reads as "none" (a default VAT rate of 0). `orgDao.findById` answers a plain object WITH the model's defaults, which is what `GET /auth/me` and `GET /org/:orgId` send; a reader that holds the org lean names the default itself (`defaultVatRateOf`). Held by `org-read-defaults.flow.test.ts`.
- [RESOLVED] [2026-03-10] "N+1 in findBelowMinStock()" — the entry was stale on two counts, verified 2026-08-26 while implementing FR-11: there is no `findBelowMinStock`, the method is `findLowStock` in `services/src/dao/warehouse/product.dao.ts`, and it has been a single batched `$in` query (not a per-product loop) since before this entry was written. Nothing to fix.
- [RESOLVED] [2026-03-10] N+1 in approvePayroll() — payslips go in one `createMany` since FR-25 R0, and a failed write puts the run back as it was
- [MEDIUM] [2026-03-10] file.controller.ts TODO: file deletion from storage not implemented — **Status: RESOLVED 2026-11-17 (FR-32.11)**: `DELETE /org/:orgId/file/:id` removes the stored bytes after the row (`services/biz/files/file-removal.service.ts`); bytes another `File` row or a `DocFile` still names stay; a removal that fails leaves a `NodeState` marker (`file-removal:<hash>`) the retention tick retries. ⚠ Files whose row was deleted BEFORE this still have their bytes on disk; counting and removing those is the owner's decision (FR-32 §4).
- [MEDIUM] [2026-03-10] payroll.service.ts overtime hardcoded to 0 (not calculated from timesheets) — **Status: RESOLVED 2026-11-17 (FR-32.12, D-5)**: the generic run states its gross as the base salary, and its form and payslips say overtime, bonuses and allowances are not computed (`payroll.legacyNotComputed`). Computing them is a payroll decision of its own (FR-25).
- [LOW] [2026-03-10] 17 TODO/FIXME comments across codebase (mostly payroll export stubs) — **Status: RESOLVED 2026-11-17 (FR-32.12)**: the payroll lists' Export and the payslip PDF, which did nothing, are gone and filed as #830; the overtime TODO is closed by D-5; the three left are FR-25 §7.5's. ⚠ `unit/payroll-says-what-it-computes.test.ts` fails on a TODO/FIXME that names no issue or spec item.
- [RESOLVED] [2026-03-10] Live API token (sk_live_...) in .env.test — replaced with placeholder
- [RESOLVED] [2026-03-10] N+1 in postJournalEntry() and voidJournalEntry() — batch-loaded accounts
- [RESOLVED] [2026-03-10] N+1 in validateStockAvailability() — batch-loaded stock levels
- [RESOLVED] [2026-03-10] Dockerfile used oven/bun:canary-slim — pinned to oven/bun:1.3.10-slim
- [RESOLVED] [2026-03-15] Purchase invoices "Supplier Invoice #" column empty — mapped to `reference` field
- [RESOLVED] [2026-03-15] Proforma "Valid Until" column empty — mapped to `dueDate` field
- [RESOLVED] [2026-03-15] Credit notes missing Send/Issue button — added for draft status
- [RESOLVED] [2026-03-15] Credit note `relatedInvoiceId` not saved — added to POST/PUT body schemas
- [RESOLVED] [2026-03-15] Stock movement list slow with size=0 — capped at 1000, stripped lines from response
- [HIGH] [2026-12-21] **A malformed id in an org address answered a cast error as a 500** (#1474). Seen on production ~14:14Z, a live shop (regal-sf) right after a rollout: `GET /api/org/<org>/invoices/undefined` → `CastError: Cast to ObjectId failed for value "undefined"` at level 50, from the route's `findOne({ id, orgId })`. Over the route table, 114 id-style routes answered `undefined` or `not-an-id` with a 500, 186 with a 404 of their own, 104 with a 422 and 16 with a 200. The web had sent it: a link built as a string from a missing id reads `/invoicing/invoices/undefined/edit`, and the edit form read the document named "undefined" (a link by name cannot, vue-router refuses the missing param). — **Status: RESOLVED 2026-12-21**: the server answers every `:id` / `:xxxId` of an org route that is not 24 hex digits with 404 `no_such_record` from one place, `services/biz/route-ids.ts`, asked in the session plugins' transform hook after the access checks (`KEYED_PARAMS`: the app, report, SUPTO table and server-node keys), held by `integration/malformed-route-id.flow.test.ts`; the web's HTTP client sends no address with a written-out missing value and answers it as a 404 `record_id_missing`, which the form says as „not found" (`ui-shared/composables/missing-id.ts`, `unit/missing-record-id.test.ts`). The link that the shop followed is not known: the log line names only the request. Rules: `.claude/rules/platform/tenancy.md` (by-id routes) and `.claude/rules/web-app.md` (Frontend Conventions).
- [MEDIUM] [2026-12-21] **`POST /api/org/:orgId/apps/:appId/activate` activated any string as an app** (#1477), found by #1475's route-table test: `not-an-id` stored an `OrgApp` row and logged "App activated"; `deactivate` switched off a stored row of an app that is gone (`pos`, an app from 2026-04 to 2026-11). — **Status: RESOLVED 2026-12-21**: both routes refuse an id that is not in `APP_IDS` (`config/constants.ts#isAppId`) with 404 `{ code: 'unknown_app', message, param: 'appId' }`, from the service before it reads or writes (`app-hub.service.ts#UnknownAppError`), held over every `apps/:appId` route of the table by `integration/app-hub.flow.test.ts`. Rows already stored for an id the catalogue no longer has stay, read by nobody, so no migration: registration and the hub have stored a row for every app of the catalogue since 2026-02-21, so an org that opened the hub while `pos` was an app has one, and an older org may hold `trade`, `warehouse`, `hr`, `crm` ….
