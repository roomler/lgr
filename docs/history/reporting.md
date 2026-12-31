# History: Reports, exports, PDFs and the digest

What was built in this area, release by release: the Reports module and catalog, list/report PDFs, printed pages, the daily digest.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/reporting.md`](../../.claude/rules/reporting.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## Reporting → Export (2026-04-21)

New `POST /api/org/:orgId/invoicing/export/kind/:kind` endpoint with `kind ∈ {outgoing, incoming, cash_register}`.
- **outgoing** = invoice + credit_note + debit_note, direction=outgoing (shared SALES_DOC numbering)
- **incoming** = bills (type=invoice, direction=incoming)
- **cash_register** = cash_sale (separate numbering)

Empty result set → 200 with header-only workbook (not 404). UI at `/invoicing/reporting/export` — 3 cards with date range + Excel/PDF + column picker (reuses `ExportDialog`).

## Reports app module — FR-06 / #14 P1 (2026-08-25)

Sixth app `reports` (`/reports/`, dev port **4101**, `mdi-file-chart`, `#8e24aa`) whose home is
a **card grid like the portal App Hub — no top menu bar** (`DefaultLayout` deliberately omits
the `#menu-bar` slot). Gated on **`invoicing.read`**, not a new `reports.read`: that is exactly
today's audience (admin/manager/accountant/member/**nra_auditor**; not warehouse_manager) and
needs no PermissionSet backfill nor a re-login for issued JWTs. Dedicated `reports.*` is
deferred to P2 with the SUPTO UI. `OrgApp` rows lazy-create on the first `GET /org/:id/apps`,
so no enablement migration exists or is needed.

**The registry is the extension point.** `services/biz/report-registry.ts` (SERVER-ONLY —
handlers touch Mongo; a UI import would bundle mongoose) holds the entries + handlers;
`report-registry.types.ts` is import-pure and holds the types **plus** the gate
(`canAccessReport`), the validator (`validateParams`) and the wire projection
(`toReportMeta`) — that split is why the registry unit test boots nothing.
`web/src/modules/reports/types/report.ts` **mirrors** the wire types deliberately rather than importing
them (no other `*-ui` depends on `services`). **Adding a report = one entry + one handler.**

- **Endpoints** `/org/:orgId/reports/`: `GET /catalog` · `POST /:id/run` · `POST /:id/export`
  (`xlsx|pdf`). Same gate on all three (`permission` exact-match + optional `roles` ON TOP —
  the P2 SUPTO case, where a manager holds every permission yet must be shut out). The catalog
  is a **view** of the gate, not the boundary. An inaccessible report answers **404, not 403**.
- ⚠ **`isSignIn` does not actually reject anonymous callers** on these controllers — verified
  against the running server. Every endpoint that answers 401 does so from an explicit
  `if (!user) return status(401)` in the handler. All three reports routes carry that check;
  it is load-bearing, not defensive.
- **P1 entries**: `export` + `aging` (`view: 'custom'` — the moved pages keep their own richer
  views) and `inventory-valuation` (`view: 'runner'`, aggregation-first `$group`, proves the
  runner end to end). FR-07/FR-08 land as pure registry entries.
- **Generic renderers**: `reporting/excel/report.excel.ts` + `reporting/pdf/report.pdf.ts`.
  Column **headers are passed in already localized** — the registry names columns by i18n key
  and only the UI catalogue resolves those, so the UI sends `labels`.
- **Row caps** (FR-6.15): 1 000 table / 50 000 xlsx / 5 000 pdf; handlers fetch `cap + 1` and
  set `meta.truncated`, and the runner shows "narrow the period" instead of truncating silently.
- **Moved out of invoicing-ui**: `ReportingExportView` + `ReportingTabGrid` → `/reports/export`
  (`reports.export`), `InvoiceAgingView` → `/reports/aging` (`reports.aging`).
  `StatusMultiselect` promoted to **ui-shared** (7 invoicing views re-pointed). Old paths keep
  their **old route names** via `MovedToReportsView.vue` stubs that `window.location.replace`
  and **forward the query string** (a router redirect cannot cross SPAs). Invoicing's
  "Reporting" nav group is gone — both children moved.
- (Then) **Cross-SPA links had to be hrefs**, via `appHref(appId, path)` (`ui-shared/nav/navigate`). Since
  FR-24.21 one SPA serves every module, so route names work too, and `appHref` returns the path.
- **Favorites**: moving a page re-keys its ★ favorite (`id === path`). `LEGACY_PAGE_IDS` in
  `page-registry.ts` remaps the two old ids on load (`usePageFavorites.syncFromStorage`), so
  stars and usage counts survive.
- **Only ONE `ReportingTabGrid` is mounted at a time** (keyed on the active tab, no `v-window`):
  three live grids would fight over the same FR-05 querystring keys. The tab itself is in the URL.
- **NOT done in P1** (recorded, deliberate): `desktop-ui` parity deferred; the dead
  `api/src/controllers/export.controller.ts` stub (FR-6.21, zero consumers, returns a
  "not yet implemented" descriptor) left mounted; `/invoicing/reports/aging` still answers
  **anonymously** (pre-existing, and byte-compat per FR-6.20 — worth its own fix).
- Touch points for the next app: see "Adding a module" under FR-24 (a manifest and its registry rows;
  ⚠ the `apps.*` **and** legacy `appHub.*` i18n blocks ×4, since a missing key renders literally).

## FR-07 / FR-08 — the first two registry reports (2026-08-25)

Both are pure registry entries: **one entry + one handler each**, no view, no route, no
endpoint. They are the proof that FR-06's extension point works. Handlers live in
`services/src/biz/reports/`.

**FR-07 `warehouse-operations`** („Складови операции", #16) — purchases/sales per article
from **StockMovements** (not invoices: at regal most purchases exist only as imported
receipt movements with no bill). Two traps it is written around, both regression-tested:
- **The date lies.** `createInvoiceStockMovement` stamps `date: new Date()` — booking time.
  Effective date = the linked invoice's `issueDate`, else the movement's `date`, so the
  period filter runs **after** the `$lookup`. A ±45-day pre-filter on `movement.date` keeps
  the scan sane; it is an optimisation, never the real filter.
- **`lines[].unitCost` is the SALE price on dispatches** (same function assigns
  `unitCost = unitPrice`). Perfect for the Цена/Стойност columns, fatal as a cost basis —
  cost falls back `costAllocations[].totalCost` → `resolvedUnitCost × qty` → `product.avgCost
  × qty` (approximation, flagged in `meta.costBasis`).
- Families: purchases = `receipt` + `return` with `fromWarehouseId`; sales = `dispatch` +
  `return` with `toWarehouseId`. Returns are **negative**. `transfer`/`adjustment`/
  `production_*` are excluded by design. Category filter includes descendants
  (`ProductCategory.parentId`, depth-guarded against cycles). `groupBy: 'document'` gives the
  per-operation drill-down; no-invoice rows get pseudo doc-types `receipt_note`/`dispatch_note`.

**FR-08 `sales-history`** („История на продажбите", #17) — the **union** of `Invoice`
documents and `POSTransaction` rows (nothing links them; `POSTransaction.invoiceId` is
declared but never written), plus a per-currency reconciliation summary.
- ⚠ **The payment-method precedence lives here because the existing code is wrong and frozen.**
  `buildPaymentMethodFilter` ORs `payments.method` against header `paymentMethod` (so one doc
  matches BOTH cash and card — a naive split double-counts), and the export controller infers
  `cash` for any cash-sale with `amountPaid > 0` **even when the header says `card`** — which
  is exactly how regal records its card days. `effectiveMethods()` implements: `payments[]` →
  header `paymentMethod` → infer cash for a paid cash-sale. Money is attributed **per method**,
  not per document, so split tender feeds two buckets. The export controller was NOT changed.
- Windows asymmetrically and says so in `meta.windowing`: documents on `issueDate` (business
  day), POS rows on `createdAt` (real time). Imported CSR day-aggregates carry **no time** —
  blanked, counted in `meta.rowsWithoutTime`, footnoted in the UI.

**Runner upgrades that came with them** (`reports-ui`): new `ReportParamField.vue` renders
every entity param as a **debounced server-searched autocomplete** (contact/product/category/
warehouse/user — they previously fell through to a plain text box, unusable against 23k
products); new `multiselect` ParamType (URL codec `csv`); `contactSideFrom` flips the contact
picker between customers and suppliers when Purchases/Sales toggles; any handler whose `meta`
carries a `summary` array gets the reconciliation card for free.

## One house style for every list/report PDF (2026-08-25)

`packages/reporting/src/pdf/house-style.ts` is the single source of the printed look:
`HOUSE_CSS`, `HOUSE_MARGIN`, `buildTopBar()` (letterhead + centred title/org + the floating
meta block), `buildMetaRows()`, `periodText()`, `footerTemplate()`.

`invoicing-list.pdf.ts` and `cash-agg.pdf.ts` had grown **byte-identical copies** of that CSS,
of `footerTemplate` and of `periodText`, and the FR-06 report renderer arrived with a third,
different look (grey grid, 8pt, no meta block). All three import from here now; each appends
only its own extras (the list's totals box and per-document bands, cash-agg's currency row).
`invoicing-list.pdf.ts` re-exports `footerTemplate` because tests import it from there.

- **Rendering is unchanged** for the existing exports — the CSS moved verbatim. Proven by the
  export suites passing unmodified.
- `report.pdf.ts` exports `buildReportHtml()`, matching the `buildListHtml` / `buildCashAggHtml`
  contract: assert the layout without launching Chromium.
- ⚠ **The meta block is `position:absolute`, so it adds nothing to its container's height.**
  With the usual three rows that is invisible (the title block is taller); a report adding
  filter lines overflowed and printed *over* the table header. `buildTopBar` now sets an
  explicit `min-height` once the meta block has more than 3 rows — documents with 3 or fewer
  are byte-identical to before.
- Reports print their active filters in the header block (`extraMeta`), and the meta labels
  are passed in from the UI (`labels_meta`) for the same reason column headers are: the
  message catalogue lives in the UI, not the renderer. Entity-id params are deliberately
  omitted — "Warehouse: 6a8d…bbcd" helps nobody.
- NOT covered: the per-document forms (invoice, companion docs) — fixed-layout facsimiles of
  printed paperwork with their own CSS, deliberately.
- **Shared by EVERY PDF, forms included (2026-11-08, #578):** the side margins,
  `PAGE_SIDE_MARGIN` = 18 mm in `pdf/page-margins.ts` (1.5 × the old 12 mm; build a page's
  margin with `pageMargin(top, bottom)`, top/bottom stay per document). The forms' line grid is
  `pdf/line-grid.ts`: the grid's box runs margin to margin and its first and last columns' text
  sits `GRID_EDGE_PADDING_PX` (5px, never less) inside it — flush, as #578 first printed it, put
  the line numbers and amounts against the ends of the heading band; the invoice's amount in
  words follows the line numbers. Every column but the free text fitted to its widest entry
  (`fit`), one 10px gutter (8px let „1000" + „9999.99" read as one figure), free text
  `overflow-wrap: anywhere` (an unbroken name made Chrome shrink the whole page). The parties
  band above the grid (invoice + companions, 2026-11-10) takes the same rules per half: titles
  and keys one inset in (in line with the line numbers), a 10px gutter before the value, values
  ending one inset short; the invoice's keys take 13% like the companions' (at 11% ДОСТАВУВАЧ
  plus its padding unbalanced the two halves by 20px). ⚠ The band row sets only `padding-top`/
  `-bottom`: its old `padding: 3px 0` shorthand outranked the keys' inset, which is why the
  titles printed flush. ⚠ A Puppeteer footer template spans the whole sheet: it insets itself by the same
  margin and must keep `width:100%` (Chrome lays it out in a flex row, where it shrinks to its
  text). `unit/pdf-page-layout.test.ts` measures the grid and the band as Chrome prints them.

## FR-06 P2 — the rest of the report catalog (2026-08-26)

P1 shipped the module; P2 fills it. The registry now holds **22 entries** and the claim
"adding a report = one entry + one handler" is paid for: eight new reports needed no route,
no view and no endpoint.

- **New handlers** in `services/src/biz/reports/`: `documents.report.ts` (ONE factory, THREE
  entries — `sales-documents` / `purchase-documents` / `cash-register`, the same three
  populations as `POST /invoicing/export/kind/:kind`, which stays frozen and byte-compatible),
  `contact-ledger` + `product-ledger` (thin adapters over the *existing* services behind
  `/invoicing/contacts/:id/ledger` and `/inventory/products/:id/ledger` — two implementations
  of "what did we sell this customer" would drift inside a release), `stock-levels` (per
  warehouse, `belowMin` reorder filter, roll-up mode; a deactivated product's levels are in no row and no total, #1576,
  unless the product filter asks for the inactive ones; `inventory-valuation` the same, #1578: `stockedProductCondition`), `stock-movements` (the raw journal —
  unlike FR-07 it hides nothing: transfers, adjustments and production are the point),
  `order-sheet` (ORDO lines with ordered/received/outstanding — NOT the per-order supplier
  sheet at `/orders/:id/export`, which is a document and untouched).
- ⚠ **`STATUS_OPTIONS` mirrors the Invoice enum exactly.** Offering `completed` (which some
  list views still show) is a filter that can only ever return nothing — the model's enum is
  `draft|sent|received|partially_paid|paid|overdue|voided|cancelled|converted`.
- **SUPTO 18.1–18.9 are the one deliberate exception to "everything is a handler."** Their
  XLSX layout is prescribed by Приложение 29 and already implemented in
  `reporting/excel/supto.excel.ts`; rendering them through the generic renderer would produce
  a prettier, *non-compliant* workbook. So the nine entries are `view: 'custom'` + a single
  `SuptoTableView.vue` driving the unchanged `/supto/export/:tableId`. There is no table
  preview on purpose — an approximation of a document a tax inspector is about to receive is
  worse than none. `roles: ['admin','nra_auditor']` on top of `permission: 'admin.audit'` is
  what keeps a *manager* (who holds every module permission) out; 18.9 takes no period.
- **FR-6.2 permissions landed**: `reports.read` / `reports.export` are real, and the App Hub
  tile is gated on `reports.read` instead of the P1 stand-in `invoicing.read`. Export is a
  separate right — a read-only `member` can run a report and read it on screen but gets 403
  on download (`canExportReport`, layered ON TOP of `canAccessReport` so it can never reveal a
  report whose module permission the caller lacks). ⚠ **OPS ORDER: deploy → run
  `scripts/backfill-reports-permissions.ts --execute` → tell people to re-login.** A JWT
  carries the permission list it was issued with; admins are exempt because `tokenize()`
  expands an `isAdmin` set to every PERMISSION. Symptom of skipping it: the Reports tile
  silently disappears from the App Hub.
- **FR-6.21 resolved**: the dead `api/src/controllers/export.controller.ts` stub is
  deleted and unmounted — the generic runner is what it was a placeholder for.
- **FR-6.5**: `PAGE_REGISTRY` has a row per report (all 22), so each is ★-favouritable.
- **Desktop parity done** (migration note 3): `desktop-ui` mounts the same reports-ui views at
  `/reports/*`. Doing so surfaced that **desktop-ui had not built since FR-01 (#8)** — its
  router still imported the deleted `CreditNotesView.vue`; now a named redirect, matching the
  web app. `desktop-ui` is NOT part of `bun run build`, which is why nobody noticed.
  - ⚠ **Superseded 2026-09-29 (FR-14.34):** `desktop-ui` IS in `bun run build` now, precisely so
    that cannot happen again — see "Desktop: local mode retired" below. The sentence above is kept
    as the record of why it was added.
- **Runner**: a required entity param (the two ledgers) suppresses the auto-run and disables
  Run with a "choose X" hint, instead of auto-running into a 422. New `contactSide` on
  `ParamDef` fixes a picker to customers or suppliers (`contactSideFrom` still wins when both
  are present).
- **Tests**: `integration/reports-p2.flow.test.ts` (31) — one per handler plus both new gates.
  The 68 export tests AC 4 names pass **unmodified**.

## FR-11 — daily digest email (2026-08-26)

One mail per configured recipient every morning, covering the previous day, in the org's
locale and on the org's clock. `services/src/biz/digest/`: `daily-digest.types.ts` (import-pure
shape) · `daily-digest.service.ts` (server-only builder) · `daily-digest.render.ts` (HTML +
`DIGEST_I18N` ×4) · `digest-time.ts` (import-pure calendar math) · `digest-runner.service.ts`
(claim → send → record).

- **The unique `{orgId, date}` index on `DigestRun` IS the lock.** There is no cron, no queue
  and no lease primitive in this codebase, and FR-11 deliberately did not add one: the
  scheduler claims a day by INSERTING the run document, first writer wins, everyone else takes
  E11000 and walks away. Correct across restarts and across pods. `BackgroundTask` was rejected
  (requires a `userId`; 7-day TTL). Semantics: **catch-up within the day** (`localHour >= hour`,
  not `===`), **never resend**, **no multi-day backfill**, stale claim (no `completedAt`, older
  than 30 min) taken over.
- ⚠ **Two dates are in play and conflating them is the easy bug**: a run is CLAIMED under the
  day it is sent and REPORTS on the day before. `runDigestForOrg(orgId, sendDate)`.
- **`Org.settings.timezone` was read by NOTHING before this.** FR-11 is its first consumer, so
  `digest-time.ts` is defensive (missing/invalid zone → UTC, never throws) and table-tested
  against DST, midnight and year/month boundaries. ⚠ **regal-pz had it unset** — set to
  `Europe/Sofia` on 2026-08-26; other orgs may still be unset and would run on UTC.
- **Scheduler is `unified.ts`, time-sync template**: `config.digest.checkIntervalMs`, **0
  disables it entirely** (`.env.test` sets 0 so no test ever mails). ⚠ It runs an **immediate
  first tick on startup** — starting a dev server after the configured hour sends for real.
- **Content**: KPIs (reusing FR-08's exported `effectiveMethods`/`bucketFor` — no second
  precedence rule) · document register + **sequence continuity per family** (prefixes via
  `sequence-registry`, never hardcoded; absent numbers inside the day's range flagged, voided
  listed not gap-flagged, drafts outside the sequence) · materials sold/transferred/loaded
  (ONE aggregation, not three calls into the FR-07 handler — that report windows via `$lookup`
  and excludes transfers by design; FR-07's effective-date rule is kept, which is what makes
  the numbers reconcile) · stock ≤ 0 · corrections with the sign rule (`fromWarehouseId ⇒
  −|qty|`) · sales with no linked movement · duplicate suspects · edited-after-issue · ops.
- Every section is independently `.catch()`-degraded (dashboard fan-out pattern); an empty day
  still sends.
- **Security rider (FR-11.3)**: `GET /org/:orgId/user` had no projection and `password` has no
  `select: false` — it was returning **bcrypt hashes to any signed-in caller**. Fixed with an
  additive `select` option on `paginateQuery`; regression test asserts both directions.
- New indexes: `StockMovement {orgId, invoiceId}` (also speeds the pre-existing reverse reads),
  `EmailLog {orgId, status, createdAt}`.
- Endpoints (portal-api `digest.controller.ts`, admin-only via the raw role guard):
  `POST /digest/test` (**sends to the caller only**, never the recipient list; 503 when
  unconfigured), `GET /digest/preview`, `GET /digest/last-run`.
- Ops scripts: `scripts/configure-daily-digest.ts` (resolves recipient EMAILS → userIds, can
  set the timezone, dry-run by default) and `scripts/preview-daily-digest.ts` (renders a day to
  an HTML file — no send, no claim).
- Reconciliation verified on regal-pz 2026-07-30: digest sales+cash `1465.19` = sales-history
  report `1465.19`; materials product counts = warehouse-operations (114 sold / 36 loaded).

## A printed page runs nothing and fetches nothing (2026-11-16)

Every printed form is built from text people typed (a name, an article, a note), and Chrome obeys
markup wherever it finds it. Two locks, both in `packages/reporting/src/pdf/`:

- **The builders print typed text as text.** HTML-built forms use `escHtml`. Markdown-built ones
  (the order sheets, the payslip, the statements) use **`mdText`**, which also keeps the text from
  being read as markdown (`![…](…)` is an image to the parser) and turns its own line breaks into
  `<br>`.
  - ⚠ A new builder never interpolates a stored value bare.
  - ⚠ A stored value never goes into an attribute. The letterhead is the one that does, and
    `resolveLogo` lets through only an inline PNG, JPEG or WebP (`data:image/…;base64,`); anything
    else (an address, a path, other data) prints the bundled logo. `Org.logo` is free text an
    admin can set, so the pattern is what keeps it inside its attribute.
- **`lockPage` (`base.pdf.ts`) stands behind them**, for the place a builder forgets:
  - no script runs, neither a script element nor an `on…` attribute;
  - every request the page makes is cancelled unless it is a `data:` URL. Cancelled as `aborted`:
    any other reason puts Chrome's error page in place of a document that tried to send itself
    elsewhere;
  - Chrome is started with a proxy that is not there (`NO_NETWORK_ARGS`), because a
    `<link rel="prefetch">` is fetched by the browser itself and never passes the page's
    interception.
  So a form carries everything inline: a remote image, font or stylesheet never loads.
- ⚠ **A locked page fires no timer** (`setTimeout`, `requestAnimationFrame`): an expression given
  to `evaluateRenderedPage` that waits on one never settles. Wait on an animation's `finished`.
- The previous renderer and its `PDF_RENDERER=md-to-pdf` switch are gone (it printed pages
  unlocked). `md-to-pdf` remains only as the parity test's reference page.
- Proven in the production image and with the masters' `chrome-headless-shell`, not only here:
  the same hostile page, nothing run, nothing requested, render time unchanged.
- Tests: `unit/pdf-page-lock.test.ts` (one page that tries every way against a listener that
  counts; the sheets through the markdown parser; the letterhead). ⚠ A stalled render can no
  longer be made with a server that never answers, so `pdf-render-deadline.test.ts` awaits a
  promise the page never settles.

## The letterhead prints at twice its size (2026-12-06)

Every printed document that carries the logo prints it at twice its width and twice its height,
four times the area: the box in `pdf/logo.ts` (`LOGO_BOX_MM`, the `max-*` of `LOGO_CSS`) went from
45 x 17 mm to 90 x 34 mm. One rule serves every form (the invoicing documents, the companion
documents, the stock movement and receipt sheets, the list and report exports), so one change moved
them all.

- Exact for both logos in use: the bundled one (480 x 197 px) and the one uploaded logo
  (296 x 200 px) are both bounded by the height, and went from 41.4 x 17 mm and 25.2 x 17 mm to
  82.9 x 34 mm and 50.3 x 34 mm, measured in the PDFs. A logo smaller than the box still prints at
  its own size: a `max-*` box never enlarges an image.
- They print from the same pixels, so at about 150 dpi where they had 300: a little soft up close,
  clean on paper. Uploading a larger original brings the full resolution back, because the resize
  target doubled with the box (below).
- The content starts 17 mm lower on each copy: an invoice with every statutory block now fits one
  page up to 12 lines, where it held 15.
- ⚠ **The letterhead box, the upload resize target and the upload byte cap move together.**
  `LOGO_BOX_MM` is what prints. `LOGO_MAX_WIDTH` x `LOGO_MAX_HEIGHT`
  (`ui-shared/src/composables/useImageResize.ts`, 1200 x 400) covers it at 300 dpi or more.
  `MAX_LOGO_BYTES` (`services/src/biz/org-logo.service.ts`, 2 MB) is above the largest PNG that
  resize can produce, so a resized upload is never refused for its size. Change one, change the
  others: `unit/org-logo.test.ts` holds the three together, and `unit/pdf-logo-size.test.ts`
  measures the logo on every form as Chrome prints it.
- `LOGO_CSS` is part of the invoice and companion forms whose hashes `unit/print-party-identity.test.ts`
  pins (FR-25a's byte-for-byte guard), so changing it changes those eight hashes. Re-take them in
  the same commit, but first put the old rule back and check that every old hash returns: that
  proves the rule was the only change. The first CI run of this change failed on those 16 checks
  (the local run had not included that file), and that check passed 27/27.
- The Settings hint names the resize box from those constants (`settings.logoHint` takes `{size}`),
  so it cannot fall behind them again. It had said 600x200.

## ...then at 75% of that, and the REGAL shops' new logo (2026-12-06)

The same day, the doubled letterhead was set to 75% of its size, its proportions kept:
`LOGO_BOX_MM` went from 90 x 34 mm to 67.5 x 25.5 mm, one and a half times the 45 x 17 mm it had
been. A logo fills the box in its tighter direction, so it scales with the box: the bundled one
prints at 62.1 x 25.5 mm (82.9 x 34 mm doubled, 41.4 x 17 mm before).

- The resize target (1200 x 400) and the byte cap (2 MB) were left as they were. At the smaller box
  1200 x 400 is about 400 dpi, which only prints sharper.
- The page gets 8.5 mm back on each copy. On a fuller fixture than the one above (notes, bank
  details, every statutory block), one copy fits one page up to 12 lines, against 10 with the
  doubled box and 13 with the original.
- The eight hashes were re-taken the same way: with 90 x 34 mm put back, every form hashed to its
  value from the doubling again.
- Both REGAL shops (and their test copies, by the sync) got a new logo the same day, taken from the
  logo embedded in the owner's Word file: one JPEG in the `.doc`, cropped to its ink (a 2-px grey
  frame around it dropped), 1374 x 854 px. It prints at 41.0 x 25.5 mm, about 850 dpi. A two-copy
  invoice PDF went from 161 KB with the logo it replaced to 240 KB (Chrome embeds it once).
- Its white had to become transparent first. Chrome tags an image sRGB, and the conversion prints
  its pure white at 254 on a 255 page: a faint grey box around the logo on a printer that halftones
  that step. Both logos it replaced were transparent, so it had never come up. Only the white that
  is background went: the white R and E stand on the orange block and stay opaque, so the logo still
  reads right on a dark Settings preview.

## An invoice, a credit note and a debit note print as the ОРИГИНАЛ and a copy, in the PDF and the Excel (2026-12-15, #1251)

The owner, 2026-12-15: "the print in pdf/excel needs to be consistent with other invoices with Original and Copy pages.
This is missing. Also for debit note." Only an outgoing sales invoice printed twice, as the ОРИГИНАЛ and then an
unmarked copy on a new page (the PDF's `isSalesInvoice`). A credit or debit note printed one ОРИГИНАЛ, and no Excel
carried the mark or a copy.

- **One rule for both formats**, `printsOriginalAndCopy` (`reporting/src/invoice-doc.i18n.ts`): an outgoing invoice,
  credit note or debit note.
- **PDF** (`pdf/invoice.pdf.ts`): those three print the ОРИГИНАЛ and the unmarked copy, as the sales invoice did. The
  e-mail attachment is the same bytes.
- **Excel** (`excel/invoicing-single.excel.ts`): the same two pages. ОРИГИНАЛ sits under the first title, and the rule
  closes the two; the copy follows after a page break, with an empty mark row, so both pages lay out alike.
- **Unchanged:** a draft prints once (ЧЕРНОВА in the PDF), and so do a received document and every other type
  (proforma, offer, cash sale, …). A caller that names one `copyMark` still gets that single copy.
- Tests: `unit/invoice-copies.test.ts` (new: the rule; the Excel of each of the three, read from the sheet's XML, holds
  two titles, ОРИГИНАЛ under the first and one page break; a draft, a received note and a proforma print once, with no
  mark and no break), `unit/invoice-pdf-form.test.ts` (both notes print twice, a received note once). The credit
  note's golden form in `unit/print-party-identity` was re-taken, and `unit/print-line-separators` reads the line
  table of both copies.
- The code: PR #1252.

## The print note, the terms and a note's reason print whenever they hold text (2026-12-15, #1253)

The owner, 2026-12-15: "'Print note' and 'Terms' and 'Reason' are not being printed in pdf/excel … they should get
printed if they have a text in it. on all doc types that have export to pdf/excel."

- **A note's reason was never stored.** A credit or debit note's form binds its Reason box to `reason`
  (`notesFieldModel: 'reason'`, both directions). Neither the bodies of `POST /invoices` and `PUT /invoices/:id` nor
  the Invoice model named it, so every save dropped what was typed there, and „Словом", which an outgoing note's form
  writes into the same field, with it. The model and both bodies hold it now.
- **The PDF** (`pdf/invoice.pdf.ts`) never read `terms` or a note's `reason`. **The Excel** of one document
  (`excel/invoicing-single.excel.ts`) printed none of the print note, the terms, the reason or the notes, and its route
  ignored the print dialog's note. The supplier order's internal sheet printed no terms, in either format.
- **One reading for both files**, `reporting/src/document-texts.ts` (`documentTexts`, `orderTexts`; `splitNotes` and
  `HEADER_NOTE_MAX` moved there from the PDF). Each text is trimmed, and one of whitespace only prints nothing, not
  even its label. „Словом" comes from the notes, or from a note's reason, without its tax-base tail.
- **Where each prints**, on both copies (#1251):
  - the print note: under the PDF's number block, the print's own or else the stored one; under the sheet's title, the
    request's own or else the stored one. The PDF's route stores a new one; the sheet only prints it;
  - a credit or debit note's reason: „Основание: …" in the PDF's number block, after „Към фактура"; „Основание" after
    the sheet's fields;
  - „Словом": beside the PDF's totals, as before; under the sheet's totals;
  - the notes: under the PDF's totals, unlabelled, as before; under „Словом" on the sheet, unlabelled;
  - the terms: „Условия" under the notes, in both.

  Free text keeps its line breaks. A document with none of them prints byte for byte as before: the PDF adds their CSS
  only when one prints.
- **The sheet prints the notes again.** LGR-03 (2026-08-20) had taken the raw notes block off the single sheet,
  because it restated the tax base the totals state. They now print as the PDF prints them, without that tail.
- **Order sheets**: the internal sheet prints the terms too, as the supplier's does (`orderTexts`, PDF and Excel). The
  customer order's PDF already printed its notes and terms. No other document has these fields: the print note is on
  the invoicing documents only, the terms on invoices, proformas, offers and orders.
- Tests: `unit/document-texts.test.ts` (new: the reading; each field in the PDF and the Excel, their order, both
  copies, escaping; blank text gives the identical HTML, CSS and sheet; the order sheets on both variants),
  `integration/note-related-invoice.flow.test.ts` (a credit and a debit note keep their reason through create, edit
  and GET, and print it), `integration/invoice-export.test.ts` (the sheet's notes, without the tail and without a
  label). The eight internal order-sheet fingerprints of `unit/order-sheet-codes` were re-taken: the old sheet is the
  new one less its terms line.
- The code: PR #1255.

## The forms' page foot prints in the bottom margin, below the last line of every page (2026-12-15, #1256)

The owner's `PRF-2026-00002.pdf`, a proforma of 43 lines: on page 1, line 33 printed through the page foot's rule and
„Software product LGR https://lgrai.app". Page 2, where the document ends, was clean.

- **Why.** The invoicing documents, the companion documents and the stock movements painted their foot (the issuer
  line, the software credit, a rule over both) as a `position: fixed` box at the bottom of the page area. Chrome
  repeats such a box on every page, but lays the lines out as if it were not there. Their CSS kept a 14 mm bottom
  padding on the body for it, but a body's padding is laid out once, at the end of the document: every page but the
  last ran its lines under the foot. The lists, the reports and the markdown documents were never affected: their
  foot is Chrome's footer template, which prints in the bottom margin.
- **The fix**: `reporting/src/pdf/page-foot.ts` (`formFootTemplate(text, locale)`) builds the forms' foot as a footer
  template. Each builder returns it as `foot`, and each `generate*PDF` passes it as `footerHtml`. The `.page-foot`
  box, its CSS and the body's bottom padding are gone, and so is the renderer's `defaultFooter` opt-out, which only
  these forms used.
- **Where Chrome draws the template**, measured on `chrome-headless-shell` 151.0.7922.77 (production's browser) under
  8, 14 and 30 mm margins: its box is as tall as the bottom margin, but ends 19.5 px (5.2 mm) above the sheet's edge,
  so its top reaches into the page area. A first try lifted the foot to the top of its box
  (`align-self: flex-start`), and it printed over the lines again. At the foot of its box, where it stays, a form's
  rule is at 1088 px of the 1122 px sheet: below the page area, which the forms' 14 mm margin ends at 1070.3 px, and
  9 mm above the sheet's edge, where the lists' foot has always printed (theirs, in 7 pt, at 1089 px). Measured on the
  PDF, on prod too: the owner's PRF-2026-00002 of regal-sf, 47 lines by then, prints clear on both its pages.
- **On paper**: on every page the forms' foot prints about 9 mm lower than before, in the margin, as on the lists.
  The page area is unchanged, so every page holds the lines it held.
- Tests: `unit/pdf-page-foot.test.ts` (new) measures the PDF itself, page by page, with `helpers/pdf-page-geometry.ts`,
  which reads Chrome's drawing commands: the body is clipped to the page area, so a foot that starts below the clip
  meets no line. It covers a 45-line proforma, a 45-line sales invoice (its original and its copy), a 70-line
  certificate, a 90-line stock movement, a 150-row list export and a 150-row markdown document. It asks the laid-out
  page for fixed boxes, and only a draft's watermark may be one: with the old `invoice.pdf.ts` put back, that check
  fails. One more test pins Chrome's box: a foot lifted to the top of its box overlaps on every page, and if Chrome
  moves the box, that test fails and the warning in `page-foot.ts` needs another look. `invoice-pdf-form`,
  `pdf-product-credit`, `stock-movement-document` and `stock-movement-prices` read the foot from the builder's `foot`.
- **The golden prints were re-taken**: the eight forms and the cash sale without a discount
  (`unit/print-party-identity`), and the movement sheet the movement e-mail attaches, in every language
  (`unit/stock-movement-sheet-pin`, which says that sheet must not change by one byte). Every string those hashes read
  was written out on master and on the branch and diffed whole, 73 documents: each lost exactly its `.page-foot` div,
  that CSS and the body's 14 mm bottom padding, and nothing else. The issuer line and the credit still print, in the
  foot Chrome adds to every page. The companions' worksheets keep their hashes.
- The code: PR #1258.

## Profitability: simpler filters, the purchase price as the cost, the export follows the search (2026-12-17, #1341)

The owner's ask after FR-34 went live: fewer, plainer filters on the profitability page, the purchase price offered as
the cost (the stores' stored averages sit far above what they paid, FR-34 §9), and the small things FR-34 left.

- **The filters.** The Products list's whole bar and the Contacts list's filters give way to six fields, each picking
  several: articles and counterparties (an autocomplete, and the search dialog a document's line or party opens, now
  with ticks: `MultiProductField`, `MultiContactField`, `ContactPickerDialog`'s `multiple`), article tags, price tags
  and counterparty tags (an autocomplete, and a dialog listing every tag with how many carry it, a tick each and one
  for all those shown: `TagPickerField`), and „Sales without a client". They are keys of the same `productFilter` /
  `contactFilter` (`ids`, `tags`, `priceTags`; `ids`, `tags`, `noClient`), so the server is unchanged; the page reads
  and writes only those keys (`filterAddressDefs(…, only)`). The report runner keeps the lists' whole filters.
- ⚠ **An article's tags never enter the tag vocabulary** (`Tag`): only a contact's do, on save (`upsertTags`). A picker
  that lists the vocabulary misses them: `GET /tags?type=product&counts=true` lists the tags the articles carry, joined
  with the vocabulary (`services/biz/tag-list.service.ts#usedTagsOf`). The price tags have no vocabulary at all:
  `type=price` reads them from the articles' price slots and tag prices (`priceTagsOf`).
- **The cost** (`costBasis`): `stock`, as before (layers, else the resolved cost, else the warehouse's average), or
  `purchase`, the article's purchase price on its card times the quantity, the cost the contact ledger reads
  (`buildOperationLinesPipeline`'s `costBasis`). `meta.noPurchasePriceLines` counts the lines whose article has none
  (costed at 0), and the page says so.
- **The export follows the results search.** The profitability file keeps the nodes the screen keeps
  (`filterProfitTree`, the request's `search`); the runner's file keeps the rows the screen keeps, read by one rule,
  `config/report-row-search` (a cell's words: its text, a status's word, a link's label, a number's digits as stored
  and as rounded, a date in every language's form), with the totals summed over them as the screen sums them.
- ⚠ **The runner's screen search reads a row as it is formatted AND by `reportRowSearchText`**, the export's rule, so
  whatever the file keeps, the screen keeps too. A new column type needs its words in `reportCellWords`, or a search
  for what the screen prints finds it on screen and not in the file.
- **An old link is rewritten at once**: `?productId=` / `?contactId=` was read into the filter, but the address kept it
  until a filter changed. A `QueryParamDef` with `rewrite` is read and never written, and an address that holds one is
  written in the new form when the list opens (`useListQueryState`).
- **The smoke**: the profitability page's short test (a run, the grid paged, the cost choice) is the smoke's sixth
  (owner; FR-32 D-2 said five).
- Tests: `unit/report-row-search` (new), `unit/profitability-view`, `unit/e2e-smoke`;
  `integration/profitability-access.flow` (the cost, the file's search, the price and article tags),
  `integration/report-links-sort.flow` (the runner's file follows the search); `e2e/profitability.spec` (the tag
  dialog, the cost choice, an old link rewritten).

## A list's Export chooses its columns as a document's Print does, with the contact's fields (2026-12-17, #1348)

Owner: the Export of the invoices, proformas, offers and bills lists should offer the columns of a document's Print
dialog („Document fields", „Line items"), and the contact's Name, EIK and VAT number, which that dialog does not have.

- **The dialog** (`ExportDialog`'s `listExport`): the columns in groups, the document's fields, the contact's
  (`ExportColumn.contact`: name, `contactTaxId` headed EIK, the new `contactVatNumber`), and in detailed mode the line
  grid's own choice for the list's document type (`useListExportLines`, the same choice the form's grid and its Print
  dialog edit: a column ticked or moved in one is ticked or moved in the others). A bill list's grid leaves out the
  product columns (`gr:`). A column only a list offers names its modes in `listModes`: the Print dialog does not offer
  the EIK or the VAT number.
- **The route** `POST /invoicing/export/list` takes `lineColumns` (the grid's keys, `config/print-line-columns`), read
  in detailed mode only: the sheet's line columns and the PDF's line table are then `printLineColumns`'s, as on a
  document's print, after the document's and the contact's fields, with the document's money columns closing each
  line on the sheet. An unknown key is 422 `unknown_line_column`; without it the lines print as before. The lines'
  articles and warehouses are read once for the whole list (`lib/print-line-columns#listLineSpec`), and a `gr:` column
  prints only when every document is incoming, trimmed to the role (FR-27), as on one document.
- A list's rows are `lib/export-rows.ts#toExportRows` (moved out of the controller, which had reached the 1 000-line
  ratchet; the controller re-exports it). It reads the contacts within their documents' orgs (S-35), and the VAT
  number with the name and the EIK.
- The PDF's line table weighs its columns from `printLineColumns` (the description the most, a code or a name capped, a
  figure its own width) and turns landscape above eight line columns.
- The file's headings: en „EIK" for the tax id (it said „Tax ID"), de „Steuernummer" (it said „USt-IdNr.", now the
  VAT number's), and a „VAT number" heading in every language.
- Tests: `integration/print-line-columns.flow` (a list's export: the sheet's columns and cells, a bill list's `gr:`,
  the 422, compact mode, the legacy lines, the PDF), `unit/export-columns` (the list's columns),
  `e2e/invoicing-export.spec` (the four lists' groups, the request, and the column ticked there shown in a new
  invoice's grid).

## The cash sales and the notes export so too; a Subtotal column on every document list; Bank counts the bank invoices (2026-12-18, #1357)

Owner, after #1348: the cash sales („CRS") and the credit and debit notes take the same Export columns; every document
list offers the net amount as a column, hidden by default; and the list export's summary read „Bank 0.00 EUR" over
regal-sf's sales, though most of its invoices are paid by bank.

- **Cash sales**: the journal's Export (`CashSalesView`) groups its columns as the other lists do once the per-product
  pivot is off, its line items the cash sale grid's.
- **The notes** are rows of the Sales list (and the Bills list): asked, the owner chose that the Export's line items
  follow the type filter. Filtered to credit notes only (debit notes only), they are that note type's grid choice, a
  bill list's the purchase notes'; a list of several types takes the invoice's (the bill's)
  (`list-export-lines.ts#listExportDocType`).
- **Subtotal** (`subtotal`, a sort key already) on the cog of the sales, bills, proformas and offers lists, hidden by
  default, signed as the row's other amounts. The cash sales journal had one.
- **Bank**: the summary's Cash / Card / Bank lines summed the recorded payments, and a bank invoice stays unpaid until
  the transfer arrives (only a cash invoice is settled on issue), so Bank read 0, the same mistake #127 made in the
  sales register. A sales document's whole total is now split as that register splits it (`splitTotal`, exported for
  it): its payments, then what is open by its own method, anything else Bank, so the lines add up to the Total. Bills
  and cash sales keep the paid split, and the frozen `export/kind` route is unchanged.
- Tests: `integration/invoice-export-aggregates` (the split, a credit note against it, a voided one out, bills and cash
  sales paid-only, the route without the option), `unit/document-form-actions` (the five lists), and
  `e2e/invoicing-export.spec` (cash sales' groups, the credit note filter's grid, the Subtotal on four lists' cogs).

## A list's detailed Export offers every compact column; „Original / ZIP" of each document's print (2026-12-20, #1431)

Owner: the detailed Export missed columns the compact one has (Payment Method among them); and a new checkbox,
„Original / ZIP" (the default), downloads every document as its Print makes it, in one ZIP, on the sales invoices,
bills, proformas, offers and cash sales. Unticked, the export is the list's one file, as before.

- **Columns**: Due Date, Subtotal, Tax, Amount Paid, Amount Due, Reference and Payment Method are the detailed list's
  too (`listModes`), unticked there; the sheet takes them as columns (`invoicing-list.excel.ts` modes), the PDF in each
  document's heading band (it already printed any compact field it was sent).
- **ZIP**: `POST /invoicing/export/documents` (rule `self('canExport')`) answers the documents of the list export of
  the same body, in its order, with what the page needs to print each (`type`, `direction`, `currency`,
  `stockSource.marker`); then the page prints each through `GET /export/:id` (`useInvoicingExport#printedFile`), the
  user's last print settings and the type's line grid, the Export dialog's format, three at a time, a bar showing the
  count, and stores them in a ZIP of its own making (no library: a PDF and an .xlsx are compressed already). A refused
  print stops the ZIP and names the document. Names: the print's file name, `/` and Windows' refused characters as
  `_`, a second document of one number „(2)".
- Tests: `unit/list-export-zip` (the archive read back), `unit/export-columns`, `integration/list-export-zip.flow`,
  `integration/invoice-export-columns`, `e2e/invoicing-export.spec` (the ZIP of three real prints, the list tests
  untick it).

## „Original / ZIP" chooses its columns as the Print dialog does, prints the ORIGINAL alone; every Export remembers its columns (2026-12-21, #1438)

Owner, after #1431: the ZIP should offer the document's and the line items' columns as the Print dialog does, download
the ORIGINAL page only (not the unmarked copy), and the column choice should be remembered per user.

- **The dialog**: ticked, „Original / ZIP" makes the Export the Print dialog (`ExportDialog`'s `listView` false): its
  modes, the document's fields, the line grid's columns, no contact group. It opens on the user's last print
  (`zipInitial`, `print-settings.ts`) and a ZIP is remembered as a print, so the Print dialog and a row's „Печат" take
  the same choice. Each document prints with that mode and those columns, and its own type's line grid.
- **The original alone**: `GET /invoicing/export/:id?copy=original` (any other value 400) prints the ОРИГИНАЛ page and
  no copy after it: the PDF through `renderInvoicePdf`'s `copyMark`, the sheet through `generateInvoicingSingleXLSX`'s
  `copyMark`. A document printed in one copy (a proforma, an offer, a cash sale, a draft) is unchanged.
- **Remembered**: a list's own export opens on the user's last mode and its columns per mode
  (`composables/list-export-memory.ts`, `lgr:list-export:<list>:<user>:<org>`, the pivot's as `aggregated`); Reset
  goes back to the defaults.
- Tests: `integration/list-export-zip.flow` (`copy=original`: PDF pages 2 → 1, the sheet's copy, a proforma, the 400),
  `e2e/invoicing-export.spec` (the ZIP's columns and `copy=original` in every print, both remembered).

## A report's today, this month and this year are the org's days, bounded in its zone (2026-12-21, #1452)

Found by #1449 (the suite at a faked 2026-12-31 23:30 UTC): `resolvePeriod` worked the presets out on the server's
calendar, UTC in production, so from 00:00 Sofia time (22:00 UTC, 21:00 in summer) to 00:00 UTC a Sofia org's
„today" showed yesterday, „this month" on the 1st the month before, „this year" on 1 January the year before.

- **The presets**: `resolvePeriod(value, timeZone, now)` takes the org's zone and counts today from its clock
  (`localDayOf`); `validateParams(entry, raw, { timeZone, now })` passes it; the run and export routes read the org's
  zone once (`orgTimeZone`) and pass it to both, and to the handler as `ctx.timeZone`. A zone the runtime does not know,
  or none given, reads as Bulgarian time, as `orgTimeZone` reads an org that names none.
- **The days a handler bounds**: every handler bounded `from`/`to` on the server's clock (`` new Date(`${d}T00:00`) ``), so
  the period's org days met the server's day: a till's sale rung at 00:20 on 1 January in Sofia (22:20 UTC on the 31st)
  was outside „today". `reports/report-zone.ts`: `reportZone(ctx)` (the route's zone, else the org's), `periodBounds` /
  `periodRange` (00:00 of `from` to the last millisecond of `to`, in that zone) and `dayIn`. The sales, purchase and
  cash-register registers, the order sheet, stock movements, sales history (its date and time columns too),
  warehouse operations and profitability (its day of a sale, `$dateToString` in the zone) bound and name their days so;
  the contact and article ledgers bound a calendar date in the org's zone (`timeZone` option, else `orgTimeZone`), the
  contact ledger's was always Sofia's and the article ledger's the UTC day.
- **The books** (mend 1, the review of #1454): they kept the UTC day on the belief that a journal entry's `date` is a
  calendar date. It is not always one: an invoice's entry takes its `issueDate`, a till sale's the moment it was rung
  (`auto-journal.service.ts:193`), a payment's its time (`:255`), a session's close `new Date()` (`:606`). So the
  trial balance, the analytic one, the main book, the chronology and the document journal bound the org's days in its
  zone (`books-ledger.ts#daysOf`), as the profit and loss, the balance sheet and the journal analysis (its month too,
  `$dateToString` in the zone) do; the chronology and the document journal name the org's day of an entry. An imported
  opening keeps 00:00 UTC of its day, after 00:00 of it in Sofia, so the opening column looks it up at that instant
  (`JournalLineTotalsQuery.openingAt`): looked up at the zone's start, a year's opening went missing from it. And
  `ensureFiscalPeriod` takes the org's day of the entry (noon of it on the server's clock), never the server's: an entry
  of 00:20 on 1 January in Sofia went into December's period.
- **What an export prints** (mend 1): warehouse operations, the contact ledger and the product ledger sent a row's raw
  moment, which the PDF and the sheet format on the server's clock: the 00:20 sale printed 31.12. They send the org's
  day, `YYYY-MM-DD`, as the other handlers do; the screen shows it as the same day.
- **The digest**: its reported day was already the org's (`orgLocalParts`), but its windows were the server's day, the
  „≤3 h skew" it recorded; now the org's day in its zone (`dayStart(date, zone)`).
- **The other defaults**: the dashboard's year to date, and the accounting profit and loss's, journal analysis's and
  balance sheet's defaults, were `new Date(new Date().getFullYear(), 0, 1)` to now: now the org's year so far
  (`utils/report-day.ts#yearSoFar`); an explicit date there is the org's day in its zone (`reportDayStart`/`End`
  take it). A report's file is named by the org's today; a SUPTO file by its Bulgarian days (its name printed the UTC
  date of 00:00 Sofia time, the day before).
- ⚠ **A report's period is the org's days, and a handler bounds them in the org's zone (`reports/report-zone.ts`),
  never on the server's clock** (`` new Date(`${day}T00:00:00.000`) ``, `getFullYear()`, `toISOString().slice(0, 10)`):
  the server runs in UTC. That window holds both ways a document keeps its date: a moment (a till's sale, a movement's
  booking, `createdAt`) on the day the shop's clock showed, a calendar date (00:00 UTC of its day) on its own day in a
  zone at or east of UTC, every org's here. The accountant's books too (`accounting-books/books-ledger.ts#daysOf`), one
  rule for every accounting report: a journal entry's `date` is not always a calendar date (an invoice's entry takes
  its `issueDate`, a till sale's the moment it was rung, a payment's its time, a session's close `new Date()`:
  `auto-journal.service.ts`), and an entry's fiscal period is the org's month (`ensureFiscalPeriod`).
- ⚠ **A row's day goes out as the org's day, `YYYY-MM-DD` (`dayIn`, `$dateToString` with `timezone`), never as a
  raw moment**: the PDF (`base.pdf.ts#fmtDate`) and the sheet (`toExcelDate`) print a calendar day and name a moment's
  UTC day, so a till's sale of 00:20 on 1 January in Sofia printed 31.12. The screen shows a `YYYY-MM-DD` as that day.
- **Known limit, west of UTC** (#1457): 00:00 UTC of a day is the evening before there, so a calendar-dated document
  or imported entry falls on the day before. The registers, stock movements and order sheet do not (`periodRange`, #1919);
  the ledgers, sales history, profitability, warehouse operations, the books and the digest still do.
- Not changed: the SUPTO page resolves its preset in the browser (`web/.../types/report.ts#resolvePeriod`), the one
  report page that does; a browser outside the org's zone picks other days.
- Tests: `unit/report-registry` (the presets at 23:30 UTC on 31 December in Sofia, Berlin and New York, at 00:30
  on 1 June in Sofia, an unknown zone), `integration/report-org-day.flow` (a Sofia org at 23:30 UTC and a Tokyo org at
  15:30 UTC through the handlers: today, this month, this year, last month, the till's sale and the movement of the
  new year's first minutes; and the routes at the real clock, which under the clock preload are the turn). Mend 1 adds,
  in that file and with the process in UTC: the sales history (window, day, time), warehouse operations, the product
  and contact ledgers, the order sheet, the digest's windows and profitability's supplier of the sale's day at the
  fixed moments; the year so far of the dashboard, the profit and loss, the journal analysis and the balance sheet and
  the report's and the SUPTO file's names on a fixed clock (`setSystemTime`); the books' entry of 00:20 Sofia time
  (its fiscal period, the profit and loss, trial balance, main book, chronology, a 1 January opening); and the day
  the three exports print, in the sheet and the PDF. Nineteen mutations, each back to the server's clock, each fail it.
  `integration/fiscal-period-auto-create` takes a moment late on 31 October as the org's day: 23:59 Sofia time is
  October's, 00:00 on 1 November there (22:00 UTC) November's.

## A printed date is the organisation's day (2026-12-31, #1919)

- **Found** by the search of #1910: `fmtDate` printed a moment on the server's clock (UTC), so a cash sale rung at 00:30 in
  Sofia printed the day before, and the invoice made for it printed that day as its tax event and as its sale's, beside
  an e-mail that said the right day.
- **Two kinds of value.** A stored day (00:00 UTC of it: an invoice's, a note's, a bill's, a delivery's and an order's
  date, a due date, a payroll period, a filter's ends) prints as itself, west of UTC too. A moment (a till's sale, its
  storno, a payment's receipt, what a document booked, when prices were taken, now) prints as the org's day.
- **Known limit**: an invoice's `issueDate` and a movement's `date` hold either, and nothing stored says which, so
  `documentDay` reads exactly 00:00:00.000 UTC as a stored day. At and east of UTC both readings give one day; west of
  it a sale rung in that one millisecond prints the next day. The numbers and the checks read it the same way (#1402).
- **Where**: `printableDocument`, `buildCompanionData`, `toExportRows` (the list's PDF and sheet, and one document's
  sheet), `stockMovementDocumentData`, `buildOrderSheetCtx`, `customerOrderCtx`, and „generated" of the lists, the
  reports, the payroll lists and the articles.
- ⚠ **A printer prints calendar days and knows no zone** (`packages/reporting`: `fmtDate`, `toExcelDate`): whoever builds
  what it prints finds the org's day first (`documentDay`, or `localDayOf` for what is always a moment) and hands over
  `YYYY-MM-DD`. A document's own dates, the sale and the invoice it names, a movement's date and its prices', a list's
  rows and „generated" all go so; „generated" is a required option of the four list and report PDFs. A new printer that
  reads the server's clock (`getDate()`) fails `unit/printed-days.test.ts`.
- Nothing stored changes. Tests: `integration/shop-day-prints.flow.test.ts` (each print through its route, in Sofia in
  winter and summer, in New York and with no zone), `unit/printed-days.test.ts`.
