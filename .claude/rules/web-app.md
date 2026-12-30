---
paths:
  - "packages/web/**"
  - "packages/ui-shared/**"
  - "packages/ui-shell/**"
  - "packages/desktop-ui/**"
  - "packages/e2e/**"
  - "packages/config/src/list-sorts*"
  - "packages/db/src/plugins/lowered-fields*"
---

# Rules and traps: The web app and its lists

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/web-app.md`](../../docs/history/web-app.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.
The session of every SPA (never read `lgr_token` / `lgr_org` yourself, go through `ui-shared/src/session/session.ts`) is Access's: [`access.md`](access.md).

## One app, step by step (FR-24, #402)

- ⚠ **Paths in routes, menus and back-to are relative to the MODULE** (`/orders`), never
  to a router base. `inModule(route, to)` adds the path of the module's shell record (`meta.module`).
  `unit/module-manifests.test.ts` resolves every one of them against its module's own routes.

- ⚠ **Every move goes through `ui-shared/nav/navigate.ts#goTo`**: a router push when the router serves
  the path, a page load otherwise. A page load drops a browser till's printer. Plain `<a href>` into
  the SPA follows the router (`installInAppLinks`, from `registerPlugins`). `unit/navigation-seam.test.ts`
  fails on any `window.location` assignment outside its list of deliberate page loads.

- `openPage` to the same view is a push plus a remount (`viewKey`), never a page load.

- **The one SPA, `packages/web`** (Phase 2; since Phase 3 the ONLY web build, FR-24.21). Its router is
  `web/src/modules/portal/routes.ts` (the portal's routes and `portalGuard`) plus every manifest (`web/src/modules.ts`)
  under ONE shell record (`OneShell` → `ModuleLayout`), so a move between modules never remounts the layout.
  One guard: portal rules for portal routes, an org session for a module's, after the till's rules
  (`web/src/modules/invoicing/pos/till-rules.ts#tillRedirect`).

- **Phase 3 deleted the seven split builds** (2026-11-01): each module's `index.html`, `vite.config.ts`,
  `main.ts`, `App.vue`, router and `DefaultLayout`; `UI_MODULES`/`moduleUiConfig`; the `dev:*-ui` /
  `build:*-ui` scripts; `devPort`; `portalBase`; `routerAppId`; `MovedToReportsView` (now named router
  redirects that keep the query); and the `?token=` dev handoff. ⚠ **Nothing reads a session token from a
  query string** (AC 7), and `unit/token-handoff.test.ts` fails on a UI source that does.

- ⚠ Redirects in a manifest go by NAME: a path names a router's base (the products redirect broke in the
  one SPA). `unit/module-manifests.test.ts` refuses a path redirect.
  ⚠ **A home that depends on the person is a view, never a `redirect`** (`ui-shell/module#homeRoute`, FR-35):
  vue-router runs a redirect before `router.beforeEach`, where a fresh load learns the grant (`whenAccessSettled`),
  so there every `canOpenPage` is false (`/orders/` sent a warehouse manager to the customer orders, "Not available").

- **The sale page alone loads a new build by itself** (FR-20.129): [`fiscal/till-pages.md`](fiscal/till-pages.md).

- **A move that fails has one rule, `stale.ts#installChunkRecovery`.** A deploy takes the files of every page
  a tab has not opened, and only a page load brings the new build, so it loads the page: for a chunk that did not
  arrive (any engine's wording, and Vite's `Unable to preload CSS`, the first failure a real deploy gives),
  once per build, with `/api/health` answering, and with no work in the tab. Never for a thrown guard, a bug
  or an API call. A lazy part of a page comes through `vite:preloadError`, which it never `preventDefault`s.
  ⚠ Asking the server takes a while, so what decides is read AFTER the wait: the newest failure is the one
  answered (a ticket per failure, never a latch, which a hung probe would hold), and a page the person reached
  or a move they started meanwhile stands. The probe has a time limit.
  ⚠ **"A new version" is the server's to say.** `/api/health` carries `x-lgr-build`, and only a build that differs
  from the page's offers the reload. A chunk that failed under the same build is a blip: the tab says the page
  did not load, and the same click may work. Calling that a new version also armed a forced load for the next
  move. ⚠ A first navigation that fails has nothing on screen: the tab says so (`deadStart`, App.vue), as
  `index.html` does once its entry's retries are spent, or at once with no storage to count them in.

- ⚠ **Two shells trade places in one document** in the one SPA: the portal's layout and `ModuleLayout`. The new
  one renders before the old one's unmount runs, so a shell-wide slot is set by a setter that returns its own
  undo, never cleared with `null`. What must be there before any shell is set in `main.ts`: the words of a refusal
  (`refusal-words.ts`, #1628), as a page load's first request may be refused.

- Budget (FR-24.15, FR-30.25): `bun run check:web` (CI and the Dockerfile): first-load JS ≤ 360 KB gzipped, styles
  ≤ 60 KB gzipped, fonts ≤ 40 KB, 450 KB in all; no view in the entry, the fiscal bridge in one chunk. Read the
  bridge's status from `fiscalBridgeStatus`, never by importing `useFiscalBridge` into the shell's first load.

- ⚠ **No catalogue is in the first load** (FR-30.22): the session's language loads on demand, English too
  (`plugins/i18n#loadLocale`), and every SPA mounts after `whenI18nReady()`. Change a language with `loadLocale`,
  never by setting `locale.value`.

- ⚠ **The icon font is a subset** (FR-30.21): `ui-shared/src/styles/icons/`, written by
  `bun scripts/build-icon-subset.ts` from the `mdi-…` names the sources use. A new icon name fails
  `unit/icon-subset.test.ts` until that script has run and its three files are committed.

## Line Items Column Picker + Status Translatability (2026-04-28; defaults reworked 2026-07-26)

`ui-shared/composables/useInvoiceLineColumns(docType, { userId, orgId })` exposes an 11-column catalog (description anchor, code, tariffCode, qty, unit, unitPrice, discount, taxRate, warehouse, **lineSubtotal** = qty×unitPrice net, lineTotal); per-doc-type localStorage key `lgr:line-grid-cols:<userId>:<orgId>:<docType>` → `{v:2, order, hidden, shown}` since 2026-12-07 (a default-on column is shown unless `hidden` names it, a default-off one only when `shown` does); its first load starts from the two old dialogs' keys, `lgr:invoice-line-cols:<userId>:<orgId>:<docType>` and the bill's `lgr:gr-columns:<userId>:<orgId>` (each with its legacy `anon` fallback), and stores the result at once, so a reset sticks. The old keys are read, never written: a rollback finds them as they were; Discount `defaultOn:false`; `discount` only on `invoice` + `proforma`. **Since 2026-07-26**: `lineSubtotal` defaultOn, `taxRate`/`warehouse`/`lineTotal` default OFF — the form shows doc-level single-value controls instead (TaxRateCombobox + WH autocomplete above the table, apply-to-all + seed for new lines; WH pin button persists a per-user default at `lgr:default-wh:<userId>:<orgId>`, init priority: loaded uniform → user default → org isDefault). Totals card shows "Tax Total (X%)" (`invoicing.taxTotalWithRate`) when all filled lines share one rate. Contact pickers in all 6 forms search server-side (debounced `search` + `size:20`; `contact.controller` `type` filter is `$in [type,'both']` so both-typed contacts appear as customer AND supplier). `LineColumnPickerDialog.vue` is the line grid's ONE column dialog (2026-12-07): every column of the mode the grid is in, a checkbox each, reorderable by drag or by its up/down buttons, with Select all / Clear / Reset Defaults (each reaching only the columns listed). On a supplier bill with „With product update" on, the product-update columns are in it (`PRODUCT_UPDATE_COLUMNS`, keyed `gr:<key>`, drawn by `GRProductUpdateCell`) and in the grid in the order chosen; with the mode off they are not listed and keep their place and their tick. The bill's second dialog („Configure columns", `GRColumnPickerDialog`) is gone, and so is the movement form's `GRColumnPicker` (2026-12-07): the inventory movement form has ONE column choice too, in every mode (`ui-shared/composables/useMovementLineColumns`, `lgr:line-grid-cols:<userId>:<orgId>:movement`), which starts once from `lgr:gr-columns` — nothing writes that key any more. Every line grid (the invoicing documents, the movement form, the ORDO/ORDI trees: `…:order` / `…:internal_order`, the article and the two codes) offers **Code** and **Tariff Code** (`PRODUCT_CODE_COLUMNS`, after the article, off by default, read only): the article's CURRENT values via `ui-shared/composables/line-product-codes.ts`, one batched `?ids=` read, and only while a code column is shown; except that while a bill or a receipt updates its products („With product update" on) the **Tariff Code** cell is a text field writing the article's code through the product update (owner, 2026-12-07: `tariffCode` is a staged field of `gr-product-update.ts`, seeded from the article, sent only when changed, an emptied one CLEARS the article's — the one field where blank is not "no change"; the server takes text only, trimmed, ≤ `PRODUCT_TARIFF_CODE_MAX`). A tariff code is never searchable (owner's rule: no search mirror, no index); the Code stays read only; an old `{order, hidden}` turns on only the columns its dialog knew (`LEGACY_LINE_KEYS`), so the codes start off. Cog button next to "+ Add line" on all 6 invoice form views drives `activeColumns` for thead/tbody. ⚠ A line's cells are rendered in that order too (`DocumentLineTable#lineCells`, 2026-11-15): they used to keep a fixed order of their own (subtotal before tax rate and warehouse), so with one of those two on a heading stood over another column's cells, and an order dragged in the picker moved only the headings. `usePaymentMethods()` in ui-shared returns translated `[{ value, text }]` from `pos.cash/card/bankTransfer/check`; v-selects use `item-title="text" item-value="value" persistent-placeholder` so labels render and placeholder stays visible. `StatusChip.vue` translates via `invoicing.status.<status>` with `te()` fallback to raw string. Status filter dropdowns (Sales/Purchase/Proforma/CreditNotes/DebitNotes/PaymentOrders) and kanban column titles migrated from raw string arrays / `statusDraft`-style flat keys to nested `invoicing.status.draft|sent|received|partially_paid|paid|overdue|voided|cancelled|completed|converted|issued|applied|approved|executed|accepted|expired` (16 keys × 4 locales).

- ⚠ A single-value select / combobox that draws its value through a **`#selection` slot** carries **`one-line-value`**, and `one-line-value--typing` while its `update:search` is non-empty (`PriceCombobox`, `TaxRateCombobox`, `LineUnitSelect`: the unit of a line, on every such table). Without it Vuetify puts the search input BESIDE the value and gives it 64 px on focus: in a narrow cell it wraps, the field grows from 32 to 60 px and the row jumps.

- ⚠ **A value drawn through a `#selection` slot cannot be selected with the mouse unless it takes its own mouse-down**
  (owner, 2026-12-12: a line's unit price could not be selected and copied). Vuetify cancels the default action of
  every mouse-down off the field's `<input>` (`VTextField#onControlMousedown`), and that action is what starts a
  selection; `.one-line-value` also lays the combobox's empty search input over the value, and a drag that crossed
  into it lost the selection. `PriceCombobox` draws its figure in a span that fills the value area above the input,
  stops its mouse-down, and opens the prices on a click that selected nothing (a drag or a double-click leaves the
  figure selected for Ctrl+C); the empty input takes no mouse until something is typed. A test clicks the figure
  (`price-value`), never the input under it: Playwright's click on that input fails, as covered.

## Lists sort as they declare (FR-30 slice A, #795, 2026-11-16)

- Each key says how it is served: `index` (by name; `integration/list-plans.flow.test.ts` asserts from the profiler
  that the page reads at most five pages with no in-memory sort), `scan` (reads the filtered rows, with a reason) or
  `aggregate`. ⚠ A new `scan` key fails that test until it is added to its list there: it is a decision.

- ⚠ **`_id` is a key of every list** (2026-11-17), and no grid offers it. The import and audit tooling reads a
  whole list in pages with `sortBy=_id&sortOrder=asc` (`fetchAll` in `scripts/compare-stock-api.ts`,
  `.claude/skills/daily-import/predict.ts` and seven more), because pages need an order with no ties: rows whose
  sort keys are equal can come in another order for another skip, so a page repeats a row and leaves another out,
  and the reader's loop just ends. The first version of the table answered the id with the list's default sort (a
  name, a batch's insert moment, a movement's day: all with ties). `unit/list-sorts.test.ts` holds every `sortBy`
  the scripts and skills send to the table, so a key taken out of it, or a script asking for a new one, fails there.
  It holds their page sizes too: none above the ceiling below, none `size <= 0`. A script reads one answer and never
  looks at `truncated`, so "everything" in one request would be the first 1 000 rows, silently.

- ⚠ A list's default sort is an index's: `Product { orgId, createdAt }` / `{ orgId, name }`, `Invoice { orgId,
  direction, createdAt }` / `{ orgId, direction, invoiceNumber }`, `StockLevel { orgId, createdAt }`,
  `StockMovement { orgId, date }` / `{ orgId, createdAt }`. What is left in a list's time is its `countDocuments`.

- ⚠ **The documents and the stock movements open on their number, the highest first** (owner, 2026-12-08), in
  place of the `createdAt` and `date` defaults above: `{ orgId, direction, invoiceNumber }` and
  `{ orgId, movementNumber }` read backwards; ORDO, ORDI, RES and the payment and cash orders on their unique number
  index. Their grids ask for it (`usePaginatedTable({ defaultSortBy: 'number' })`), and a column the user sorts by
  wins. A list of one `type` and no direction (Proforma, Offers, the register's documents) is read through
  `{ orgId, type, issueDate }` and sorted in memory, as before. The number is text: a series' other prefixes sort
  where their letters fall, but not a draft (below). The cash-register journal and the ledgers stay in time order.

- ⚠ **Under the number, in either order, a list puts its drafts first** (owner, 2026-12-15, #1296): the documents and
  their list exports, ORDO, ORDI, the payment orders and the stock movements (`config/list-sorts#DRAFTS_FIRST`;
  reservations and cash orders have no draft). A page is read in two parts (`services/biz/drafts-first`): the drafts
  off the partial index `drafts_by_number` (`partialFilterExpression: { status: 'draft' }`, an equality: a partial
  index takes no `$ne`), the rest (`status: { $ne: 'draft' }`) off the number's index. The drafts' count places the
  page's window; the total is the filter's own count. A sort on another column places no draft. A new list with a
  draft status and a number joins `DRAFTS_FIRST` and declares the index: `unit/list-sorts` and
  `integration/list-plans.flow` hold both.

- ⚠ **Products, stock levels and contacts open by name, A to Z** (owner, 2026-12-08), when the request or the grid
  names no sort: `{ orgId, name }` and `{ orgId, companyName }`, and a column the user sorts by wins. A stock level
  carries no name: `services/biz/stock-level-order.ts` reads the articles by name off `{ orgId, name }`, then their
  levels off `{ orgId, productId, warehouseId }`, a page at a time. Never order it by a `$lookup` (`findPageSortedBy`):
  that reads every level for every page, 1.1 s at shop size. The document party picker (`prefer=`) keeps recent use
  first only for the list the empty box opens on; a typed search lists the document's side by name.

- ⚠ **Every column of a document list sorts across its pages** (owner, 2026-12-12: the Export page's three tabs, and
  the Sales and Purchases lists through `sortableHeaders`). The contact sorts by its name as the row prints it
  (`contactName`, an `aggregate` key of `invoices`: `document-list#findListPage` orders it with `findPageSortedBy`), and
  a key no index serves breaks its ties by the id (`config/list-sorts#tieBreakOf`): sorted in memory, rows with equal
  keys (every document in EUR) could come in another order for another skip, so a page repeated a row and left another
  out. The list exports read the same table (`invoice-export.controller#exportedInvoices`): a grid sorted by the
  contact, the currency or the tax answered 400 „Invalid sortBy" there. The Export page's file opens on the grid's
  columns, in their order (`ExportDialog :initial-columns`).

- **A list answer carries at most 1 000 rows** (FR-30.8, `config/list-rows.ts#LIST_CEILING`): `findAll`,
  `paginateQuery` and the sorted-page helpers read "All" (`size <= 0`) and any larger size as the ceiling, and a cut
  answer says `truncated: true` with the real `total`. ⚠ Server code that needs every row uses `findMany`, or passes
  `unbounded: true` in the page request (the chart of accounts, the count form's `fields=count`): a `findAll` with
  `size: 0` or `size: 10000` is cut at 1 000 like any list.

## Cyrillic-Safe Search (2026-04-28)

⚠ **The product search reads one field, `Product.searchLower`** (FR-30.11): the name, SKU, barcode and description
mirrors joined by U+001F, kept by the plugin's `joined` option (`db/plugins/search-field.ts`) on save, `insertMany`, the
update queries and `bulkWrite`, with an index `{ orgId, searchLower, isActive, _id }` (`findAll`'s `hint`). A raw driver
write leaves it unset: the search still reads such an article by its mirrors, slower, until migration 0018 (0028 since
the category left) or `scripts/backfill-product-search-field.ts` fills it. `PRODUCT_SEARCH_FIELD=off` is the switch back
to the per-field search.

⚠ **Typed text never matches the CATEGORY** (owner, 2026-12-08). The category is chosen in the screen's category
filter (`category` on the product lists, the pickers and the terminals' grid; `productCategory` on the movements list)
and never by a word of the search box: „болт" used to bring every article of a category „Болтове" whatever its name.
`categoryLower` is out of `searchLower`'s parts and of `PRODUCT_SEARCH_FIELDS`; the mirror itself stays (the plugin
still writes it). Migration 0028 rebuilt the field without it. ⚠ Migration 0018's frozen config still names it: run
again, it puts the category back on every article (and cuts the code and tariff code off) until 0028, the backfill or
the article's next write.

⚠ **The article's `code` and `tariffCode` are OPTIONAL parts of `searchLower`** (`joined.optional: ['codeLower']`,
2026-12-07; `joined.fromStart: ['tariffCodeLower']`, 2026-12-08): each appended only when the article has one, so an
article without them keeps its value. The tariff code comes last, after its own mark U+001E instead of the separator,
and is matched only FROM ITS START (owner: „1000" must not find 82051000), or from a group's start when it is written in
groups: `buildProductSearchFilter` reads the part before the mark as it reads every part, and the part after it from
word starts; the per-field search does the same (`PRODUCT_SEARCH_FROM_START`), and `unit/search-text.test.ts` holds the
two equal. A field written before the mark (the code after a separator) is matched anywhere, as before, until its next
write or the backfill moves it. A `bulkWrite` sets the mirror itself (the mirrors' plugin runs no hook
there: `applyProductUpdates` writes `codeLower` and `tariffCodeLower` beside the codes); the model's `bulkWrite` then refreshes
`searchLower`. ⚠ A part added after its source already held values starts with no mirror, and the field, computed from
the mirrors, does not look stale: `scripts/backfill-product-search-field.ts` fills the parts' mirrors from their sources
(`OPTIONAL_SOURCES`) before the field. The tariff codes stored while it was display only needed exactly that.
Migration 0018's frozen config names neither: run again, it cuts both off the field (found by everything else;
their next write or the backfill, whose config declares the parts, puts them back).

## Generic grid column picker + price-select + Словом + perf (2026-07-26)

- **Per-user grid columns** (visibility + reorder) on EVERY `ListScaffold` grid: `ui-shared/composables/useGridColumns.ts` (localStorage `lgr:grid-cols:<userId>:<orgId>:<gridId>`, gridId = route name) + `GridColumnPickerDialog.vue`; a cog in the results header opens it. userId read from the JWT in localStorage (no app-store coupling). Grids NOT on ListScaffold don't get it yet. ⚠ A saved order exists only after a MOVE and then wins, so a new default order reaches only users who never reordered; a column the saved order has never seen goes right after its catalog predecessor (`orderColumnKeys`, FR-22.46).

- **Price-select icon** (`ui-shared/PriceSelectButton.vue`) left of every invoice-line Unit Price: lists selling + all named tiers via `GET /pricing/options?...&all=true` (new `all` mode in `listPriceOptions` offers filterless Цена slots too); `onLinePriceSelected` sets price + base→chosen explanation.
  The same icon stands before every line's price on the **customer order** (`InternalOrderFormView`, new and saved;
  none on a closed order), for the order's client and the line's quantity: a pick is the line's `expectedUnitPrice`.
  **A price chosen on the line is the order's own** (`config/order-line-price`, one rule for the form, the route and
  the conversion): a pick or a typed figure sets `pricePinned` on the line, the button turns into a ticked tag
  (`data-pinned`), and **`/convert` charges that price**, from the customer order and from a supplier order that
  covers the line alike (`lib/reservation-convert.ts#pinnedOrderPrices`). The invoice line's trail keeps what the
  client resolves to and names the order after it as an `override` step (which the invoice form reads as "do not
  resolve again"). ⚠ A line nobody chose a price on is priced as before, by `resolvePrice` for the client on the day
  of the invoice, with `expectedUnitPrice` only its fallback when the article is gone: that is every line written
  before 2026-11-12, every order made from the Products list, and every line whose price is the default the form
  filled in (the article's selling price, NOT the client's price). ⚠ A pin needs a price above zero (an emptied
  field unpins); another article on a pinned line drops the pin and the price; the menu's first entry on a pinned
  line gives the choice back and shows the client's price of today. ⚠ A save that does not say `pricePinned` at all
  (a tab older than the field, a script) keeps the stored pin while the line's article and price are unchanged, and
  pins nothing new: the form therefore always sends `true` or `false`. ⚠ **Confirm and Convert save an unsaved edit
  first** (`InternalOrderFormView#saveIfNeeded`, quietly, as a document's Issue does): they used to act on the
  stored order and the reload after them dropped the edit, so "pick a price, press Convert" invoiced the client's
  price. The picker stands only while the order can still be saved, and by this person (draft or confirmed, the Save
  button's capability; else both buttons act on the stored order as before). The form's clean state is taken when
  its load resolves, never on a timer (FR-31.2), and it takes input from then on (#1260), so a browser test may edit
  as soon as the order shows and the field is enabled. ⚠ There it is `density="comfortable"` (20 px,
  the till's and the invoice's is 32 px) inside `.order-tree__num-group`, and the price column is 108 px to hold it:
  the tree's number columns are budgeted to the pixel, and `customer-order-tree.spec` measures the field, the button
  and the sideways scroll at 1366 px and 1920 px.

## Document lists: one row menu, fit 1366 px, a Create that says what (2026-10-26, FR-22 slice 2b: FR-22.23–.27, .50)

- **One menu per row** (FR-22.23/.24): `ui-shared/RowActionsMenu` (⋮, `row-action-<key>`). The
  rules are `web/src/modules/invoicing/composables/document-row-actions.ts` — pure, and
  `integration/document-row-actions.flow` holds each one against the real routes. ⚠ Void is offered
  on an ISSUED document (`sent`/`received`; an invoice for a cash sale when `paid`) and asks first;
  Delete on a DRAFT only. The lists had it the other way round („Анулирай" on drafts only, Delete on
  every row). A row also offers Печат (one click, the last print settings —
  `composables/print-settings.ts`, shared with the form), Копирай (`?copyOf=` → `copyOfDocument`:
  partner, terms, lines; dated today, numbered on save) and, on an issued invoice, the credit and
  debit note. A paid cash sale offers no Void any more (the till's storno is FR-21's).

- **Fits 1366 px** (`ListScaffold` `fit`): one line per row, 8 px gutters, a long name `cell-clip`ped
  (12em, or `--cell-clip`; the whole text in `title`). ⚠ On the sales list „Свързана фактура" and
  „Проформа #" are ONE column, „Свързан документ"; Currency is `defaultHidden` on all three lists
  (every amount is printed with its currency) and so is a bill's „Свързана фактура".
  `useGridColumns` knows `defaultHidden` (the cog shows it again; `shown` in the saved pref). With
  the widest rows (a 60-character name, a partly paid note, a converted proforma) the bg tables need
  1135 / 1143 of 1300 px; de shortened two labels to fit. Measure before adding a column.
  The rules are `ui-shared/styles/list-fit.css` (class `list-fit`, loaded by the Vuetify plugin):
  `ListScaffold` puts the class on its card, and a list with a table of its own (the stock
  movements, 2026-11-16) carries it itself.

- **Remembered per user and document type** (FR-22.26): the payment method
  (`lgr:pay-method:<docType>:<user>:<org>`), written when a NEW document is saved — editing an old
  one changes nothing; a cash sale's method is fixed and never remembered. „Последна цена за
  клиента" (`lgr:last-price:<docType>`) on the invoice and, now, the proforma.

## Typed API modules (FR-32.24, #797)

- **A screen of the inventory or invoicing module makes no HTTP call itself.** It calls a function
  of `web/src/modules/<module>/api/<resource>.ts`, which takes the body its route's schema declares and returns
  the answer its handler returns; the screen reads that answer as typed, never `data.x || data` or
  `_id || id`. A new call is a new function there, written from its controller. A composable is a
  screen here too (the document form's parts, the order forms' base). `unit/ui-api-modules.test.ts`
  fails on a file of either module outside its `api/` that imports or calls the HTTP client or
  reads an id both ways.
- **A route that reaches a fiscal device keeps its `Idempotency-Key`.** Its module function takes
  the attempt's `headers` (`createIdempotentAction#run`/`headers`) and sends them as the screen did:
  a document's create, a payment, a delivery receipt, a cash sale's invoice, a till session's open
  and close, a till sale.
- ⚠ **A write through an API module is a write for `unit/access-read-only` (FR-27.7).** A view
  writes when it sends `httpClient.post|put|patch|delete`, shows a Save, Delete or pencil, or calls a
  function it imports from a `src/api/` module whose body sends one of those. The write functions are
  read from the modules, so a new module needs no list; but a write function must send its request in
  its own body (a module function that only calls another helper that writes is not seen). Such a view
  must consult access (`v-cap`, a form action's `cap`, …) like any other: a `v-cap` on the control that
  writes passes it. ⚠ `web/src/modules/invoicing/api/issue.ts` hands the
  client to `composables/document-issue.ts` (whose functions the integration tests drive with
  theirs): its functions are not seen as writes. A view issues through `useDocumentIssue`, never by
  importing them.

## The top bar's document search (FR-31.22; owner, 2026-12-13)

- The field (`ui-shell/components/DocumentJump.vue`) asks as the person types: from 2 characters, 250 ms after the
  last key, an answer to an older question dropped. A single match found while typing is only listed; Enter opens the
  chosen row or the one match (`document-route.ts#enterStep`, held by `unit/document-jump`).
- ⚠ **A field inside a `v-menu` with `close-on-content-click="false"` stops its own Enter** (`.stop`): Vuetify's
  `VMenu` takes Enter in its content as Tab, focusing the next control, and with none after the field closes the
  panel, before the answer can show.
- ⚠ The lookup's part-of-a-number query (`document-lookup.service.ts`) names only the number index's fields (org, an
  invoice's side, the number), so the pattern is matched on the index keys and a document is read only to be returned.
  A condition on another field (an invoice's `type`, for a role of some of them) fetches every document whose number
  matches to check it. The explain test of `integration/document-lookup.flow` counts the documents read.

## The org menu's warehouse badge, and the user menu (owner, 2026-12-13)

- Two orgs of one company carry one name; the org menu tells them apart by the org's own warehouse: its `isDefault`
  warehouse that is active and not external, of several the oldest (`session.service#orgWarehouses`, ONE `$in` query
  for all the person's orgs; none: no key). `/auth/orgs`, every sign-in or switch answer's `org` and `/auth/me`'s carry
  `warehouse: { name, color? }`; a membership kept on its server (B29) never does. The rows show the badge where they
  showed `slug · role`; the role is the user menu's third line (`access.role.display`, `live-grant#liveRoleDisplay`).
- `Warehouse.color` is a key of `config/warehouse-colors` (never a hex; `''` in a body clears it, anything else 422). A
  badge is filled with the key's dark shade (`warehouseFill`), so its white text reads in both themes.
- ⚠ **A row of a `v-menu` that must leave it open stops its own click** (`@click.stop`, the user menu's „Dark mode"):
  the menu closes on any click that reaches its content (`close-on-content-click`). The switch in the row is display
  only (`pointer-events: none`): a click on it is the row's, so the theme flips once.

## A hovered grid row is orange (owner, 2026-12-15, #1265)

- One rule for every grid, `ui-shared/styles/row-hover.css` (loaded by `plugins/vuetify.ts`): a hovered row of a
  `hover` table takes the theme's `row-hover` (orange) at `row-hover-opacity` over its cells, and a 3 px strip of it at
  its start. Every data table hovers (the defaults); a line grid turns it on with `hover` (a document's lines, a
  movement's lines, the order trees). A new grid of rows does the same, never a hover style of its own.
- A row that is already amber or orange carries `row-warm` and hovers in the primary colour (an order tree's flagged or
  found line, the count's found line).
- ⚠ **The selectors repeat `.v-table--hover`.** Vuetify's own rule has the same selector, and its CSS comes with each
  view's chunk, after the shell's: without the extra class its 4 % grey wins wherever a view loads later.

## Frontend Conventions

- **Plugin order is critical**: i18n → vuetify → pinia → router (vuetify locale adapter requires i18n)
- **Vuetify i18n**: `$vuetify.*` keys merged into i18n messages from `vuetify/lib/locale/`
- **Views** make direct `httpClient` calls or use Pinia store actions — URLs must match controller prefixes exactly
- **Organization interface** uses `id` (not `_id`): `appStore.currentOrg?.id`
- ⚠ **The HTTP client never sends an address that names a missing value** (#1474): a path segment `undefined`,
  `null`, `NaN` or `[object Object]` (`ui-shared/composables/missing-id.ts`, the request interceptor of
  `useHttpClient`) is answered at once as a 404 `record_id_missing`, which a form shows as „not found" with Back
  (`loadFailureOf`). A link built as a string from a missing id (`` `/invoicing/invoices/${row.id}/edit` ``) opens an
  edit form whose `:id` is the text "undefined"; a link by name cannot, since vue-router refuses a missing param.
  So build a link by name, or give none when its id is missing. `unit/missing-record-id.test.ts` holds the way.
- ⚠ **The HTTP client sends a request again by itself for one answer only** (FR-20.134): a 503 whose code is `server_updating`, which
  the ingress of a shop's server gives a request it never sent (`server/src/ingress.rs#HOLD_CODE`). After its `Retry-After`, 5 seconds
  at most, twice at most, with the same key, and only as the same person in the same org. ⚠ Never by the status or `Retry-After`
  alone: an org's address answers 503 with one after a sale that may have run (`address_offline`). ⚠ Nothing but the ingress may say
  the code, or a sale is booked twice (`unit/server-updating.test.ts`). ⚠ It goes only to a client whose `Accept` names JSON and no
  page: LGR Desktop reads any code it does not know as "refused", and tries once a minute.
- ⚠ **Once a try of a key had no answer, only an answer about the key ends it** (FR-20.134, `idempotency.ts`): the header `idempotency-key-read`, which
  `api.ts` puts on whatever a route that called `readIdempotencyKey` returns (not what it throws). `server_updating`, a 401, a rate limit say that THIS
  try did not run. So `settle` says whether the outcome is unknown: never judge it by the status. A new route with a key looks for what
  the key made before it refuses.
- ⚠ **A request belongs to the person and org it was asked for**: a sign-in while its token is renewed ends it (`session_changed`), never sent.
- Each module (`web/src/modules/<id>`) imports `ui-shell` for the shared app shell (top bar, app switcher, org selector, user menu)
- Each module imports `ui-shared` for composables, Vuetify/i18n plugins
- Each module declares its routes in its manifest; `web` composes them into the one router
- Each module has its own Pinia stores
- **No menu, select or autocomplete opens on hover** (owner, 2026-12-13; FR-05's hover-open withdrawn): a `v-menu`
  keeps Vuetify's click-only default, never `open-on-hover`, and nothing opens on `mouseenter`. A person resting the
  pointer on a menu means to click it, and the click closed what the hover had opened. Tooltips stay on hover.
- ⚠ **A `v-checkbox-btn` in a `d-flex` row grows from no width** (`.v-selection-control { flex: 1 0 }`): its box takes
  half the row, the text beside it lands in the middle, and a click on the row misses the box; with `flex-grow-0`
  alone its label breaks at every letter. Give it `class="flex-0-0"` and its words as `label`, so a click on them
  ticks too (the Products import's fields, #1225, found by its e2e).
- ⚠ **A form with lines is checked by `ui-shared/composables/check-form#checkForm`, never by its own `validate()`**,
  which reads every field again after each one (#1802, `unit/check-form.test.ts`).
- ⚠ **A form of a stored record names it to its guard** (#1808): `record: { load, read }`, `noteRead` in its load, the load
  before `tryRestore()`, `if (!(await mayWrite())) return` before its PUT (`unit/kept-record.test.ts`; the rest:
  `invoicing/document-form.md`).
- ⚠ **An edit form takes no input until it holds its record** (#1260): a figure typed while the record loaded ended as
  another (`0.12345678` stored as 0.12003457). `usePendingChanges#recordLoadPending` is true from setup on an edit
  form, and again when the view moves from one stored record onto another, but only on a view that sets
  `reloadsOnIdChange` (JournalEntryFormView and MovementFormView), which load the new id in place where the same view
  stays across the move. Under a shell such a move mounts the view afresh (#1274, the next bullet), and it waits from
  setup. Set it on a view that does not load a new id in place, and a move that keeps that view on another record
  locks the form for good. It ends with `markLoaded`,
  `markClean`, the returned `snapshot`, `markSaved` or a restore, and only when they succeed. `EntityFormShell` reads
  it (`RECORD_LOAD_PENDING`): a progress line, the paper's fieldset `disabled` and `inert`, the actions disabled. So:
  a view's load must end in one of those or in `loadFailed` (the error card), and nothing it awaits before may throw
  (`Promise.allSettled` for reference data), or the form stays locked for good. A form without the shell builds it by
  hand (`EmployeeFormView`). A presence attribute is bound as `:inert="x || undefined"`: `inert="false"` is still
  inert. `inert` is needed beside `disabled`: a select or autocomplete opens its menu on a press on the field around
  its input, which a disabled fieldset does not stop. A browser test types once the field is enabled: `fill` and
  `click` wait for that, `focus()`, `press` and `pressSequentially` do not (`typing-during-load.spec`).
- ⚠ **A view moved from one stored record onto another is mounted afresh** (#1274): the `<router-view>` of `ModuleLayout`
  and of the portal's `DefaultLayout` is keyed by `ui-shared/nav/record-view-key#useRecordViewKey`, which changes
  when the same route record moves its `:id` from one stored id to another (`new` and no id are not stored), and when a
  `?restore=` arrives (#1793, the next bullet). Unkeyed,
  Vue Router kept the view, and a form that reads its record on mount went on showing article A under B's address (a
  restore from the Pending Changes panel moved it so); its Save wrote A into B. So a new edit view reads its record on
  mount and needs no watcher on `route.params.id`. The key stays for a create moving onto its own edit route (FR-22.16:
  `useDocumentRouteKey#adopt`, `MovementFormView#showSaved`, a document's issue), for a change of tab or query
  (`?line=`), and for a move onto another route record. Two records that show the same component with a
  stored id on each are NOT remounted between them, and a move from a stored record onto `new` is the view's own
  (`useDocumentRouteKey`, `openPage`'s `viewKey`): give an edit view one record. `usePendingChanges` puts its leave
  guard on the record's `updateGuards` too, so such a move asks about unsaved edits, or keeps them, as a leave does.
- ⚠ **A kept entry reopens at the address it was left at** (#1793): `ui-shared/nav/open-page#openKept`, the one way both
  shells take, keeps a new document's query (`?type=`, `?relatedInvoiceId=`, `?copyOf=`, `?productId=`) and adds
  `?restore=`. By its route name alone a credit note came back as an invoice. So a form that takes something from its
  address needs nothing for the panel, and must not take it again over what was restored. A form reads `?restore=` once,
  on mount: the shell mounts it afresh when one arrives, also on the form that is already open, whose own edits are asked
  about and kept beside the entry, never in its place (`capture`'s `beside`).

### App Hub (Portal UI)

The Portal's main authenticated view is the **App Hub** — a grid of available apps (like Google's app launcher). Clicking a tile navigates to the domain app's URL path (e.g., `/accounting/`).

**App availability** is determined by:
1. User permissions (user with `accounting.read` sees Accounting app tile; `pos.read` opens the Invoicing tile too, where the till lives)
2. Org-level app activation (admin enables/disables apps in settings)

The subscription plan limits no app: `PLAN_APP_LIMITS` (`packages/config/src/constants.ts`) holds the same
number for every plan, and nothing reads it.

**`APP_REGISTRY`** in `config/` defines metadata for all apps (name, icon, color, path, requiredPermission).

**`OrgApp`** model tracks which apps an org has enabled: `{ orgId, appId, enabled, activatedAt }`.
