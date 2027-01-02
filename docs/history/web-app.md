# History: The web app and its lists

What was built in this area, release by release: FR-24 one SPA, list sorting, column pickers, Cyrillic search, document lists.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/web-app.md`](../../.claude/rules/web-app.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## One app, step by step (FR-24, #402)

`docs/fr/FR-24-one-app.md`. Phase 0 put POS inside invoicing, and the owner's decision then made the till
part of that module ("The till lives in Invoicing" below); Phase 1 made every module the same pieces:
- **One app store** (`ui-shared/stores/app.store.ts`, the portal's superset). Each package's
  `store/app.store.ts` only re-exports it. `logout` / `fetchProfile` keep each side's behaviour
  (`onPortal()`): a domain page goes to the portal's sign-in, the portal's router handles its own.
- **A module is a manifest** (`<pkg>/src/manifest.ts`, type `ui-shell/module`): id, base, menu (i18n
  keys, data), routes, `outside` routes, pendingChanges. A menu entry may carry `when(who)` and a group
  a `divider`; `visibleMenu` applies them, and drops a group or a divider left with nothing to do.
  The one router composes them (`web/src/routes.ts`); every module renders in `ui-shell` `<ModuleLayout>`.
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
  - Its files are under `/ui/`. Every page gets its `index.html` (`spa-fallback.ts`). `/__ui/one` and
    `/__ui/split`, the Phase 2 switch, now only redirect home and clear the old `lgr_ui` cookie.
  - **Phase 3 deleted the seven split builds** (2026-11-01): each module's `index.html`, `vite.config.ts`,
    `main.ts`, `App.vue`, router and `DefaultLayout`; `UI_MODULES`/`moduleUiConfig`; the `dev:*-ui` /
    `build:*-ui` scripts; `devPort`; `portalBase`; `routerAppId`; `MovedToReportsView` (now named router
    redirects that keep the query); and the `?token=` dev handoff. ⚠ **Nothing reads a session token from a
    query string** (AC 7), and `unit/token-handoff.test.ts` fails on a UI source that does.
  - `appHref`, `portalHref` and `appHomeHref` still exist, and return the path: one origin, one SPA.
  - Adding a module: its package with views and a `src/manifest.ts`, one line in `web/src/modules.ts`, its
    `APP_REGISTRY` / `APP_NAV_META` rows (and `APP_IDS`, `PLAN_APP_LIMITS`), its prefix in
    `spa-fallback.ts#MODULE_PREFIXES`, the `apps.*` / `appHub.*` i18n ×4, and `e2e/tests/app-hub.spec.ts`'s
    `APP_COUNT`. No Vite config, no Dockerfile line, no server mount.
  - ⚠ Redirects in a manifest go by NAME: a path names a router's base (the products redirect broke in the
    one SPA). `unit/module-manifests.test.ts` refuses a path redirect.
  - Stale code (FR-24.14): `<meta name="lgr-build">` vs the server's `x-lgr-build`; the next move loads the
    page only when the tab holds no work (a dirty form, a sale in flight, a printer), else the shell offers it
    (`web/src/stale.ts`).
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
    undo, never cleared with `null` (`setRefusalTranslator`).
  - Budget (FR-24.15, FR-30.25): `bun run check:web` (CI and the Dockerfile): first-load JS ≤ 360 KB gzipped, styles
    ≤ 60 KB gzipped, fonts ≤ 40 KB, 450 KB in all; no view in the entry, the fiscal bridge in one chunk. Read the
    bridge's status from `fiscalBridgeStatus`, never by importing `useFiscalBridge` into the shell's first load.
  - ⚠ **No catalogue is in the first load** (FR-30.22): the session's language loads on demand, English too
    (`plugins/i18n#loadLocale`), and every SPA mounts after `whenI18nReady()`. Change a language with `loadLocale`,
    never by setting `locale.value`.
  - ⚠ **The icon font is a subset** (FR-30.21): `ui-shared/src/styles/icons/`, written by
    `bun scripts/build-icon-subset.ts` from the `mdi-…` names the sources use. A new icon name fails
    `unit/icon-subset.test.ts` until that script has run and its three files are committed.
  - A column picker (the drag library) is an async component mounted when it opens (FR-30.23). Hashed files are served
    `immutable` for a year, and their `.br`/`.gz` copies (written by the web build) to a browser that takes them
    (FR-30.24/.26, `spa-fallback.ts#uiStaticPlugin`).

## Last Health Check

Date: 2026-04-29
Result: PASSED
Summary: All 6 UIs build green. Phases shipped 2026-04-29: single-line `StatusMultiselect` shared component renders one summary chip ("All statuses" or "{N} selected") across all 6 invoicing list views; `useProductUnits` composable extracted to ui-shared (UOM_CODES + uomOptions) and consumed by ProductFormView + invoice line items; all 6 invoice forms get Unit v-autocomplete (DDL) column when active in column-picker, default `[emptyLine()]` on create, auto-add empty row when product picked on the last line, and a `filledLines` computed that filters productId-less rows out of subtotal/taxTotal/total + payload; ExportDialog accepts optional `title` + `icon` props; per-form view buttons render as **Print** / `mdi-printer` while list-view export stays as Export / `mdi-download`; Org schema gains `addresses[]` + `bankDetails[]` + `taxNumber/vatNumber/email/phone/website`, exposed via `/auth/me`, editable in Settings → Organization (3 new cards: Company Identity / Addresses / Bank Details); `OrgPartyBlock.vue` + `BankInfoRow.vue` rendered on all 6 invoice forms; credit/debit notes get `dueDate` (default + 30d) + `paymentMethod`; purchase invoice gets `paymentMethod`. Strict 4-col responsive grid restructure of forms deferred to a follow-up. Earlier 2026-04-28 phases shipped: Cyrillic-safe search via lowered mirror fields, DAL pagination "All" support, invoicing menu reorg, ProductPickerDialog wide modal, ContactFormView compact density, leave-confirm dialog, right-panel auto-collapse, Draft+Issued sequences with per-type DRAFT_* counters and posted-JE edit guard.

## Line Items Column Picker + Status Translatability (2026-04-28; defaults reworked 2026-07-26)

`ui-shared/composables/useInvoiceLineColumns(docType, { userId, orgId })` exposes 9-column catalog (description anchor, qty, unit, unitPrice, discount, taxRate, warehouse, **lineSubtotal** = qty×unitPrice net, lineTotal); per-doc-type localStorage key `lgr:line-grid-cols:<userId>:<orgId>:<docType>` → `{v:2, order, hidden, shown}` since 2026-12-07 (a default-on column is shown unless `hidden` names it, a default-off one only when `shown` does); its first load starts from the two old dialogs' keys, `lgr:invoice-line-cols:<userId>:<orgId>:<docType>` and the bill's `lgr:gr-columns:<userId>:<orgId>` (each with its legacy `anon` fallback), and stores the result at once, so a reset sticks. The old keys are read, never written: a rollback finds them as they were; Discount `defaultOn:false`; `discount` only on `invoice` + `proforma`. **Since 2026-07-26**: `lineSubtotal` defaultOn, `taxRate`/`warehouse`/`lineTotal` default OFF — the form shows doc-level single-value controls instead (TaxRateCombobox + WH autocomplete above the table, apply-to-all + seed for new lines; WH pin button persists a per-user default at `lgr:default-wh:<userId>:<orgId>`, init priority: loaded uniform → user default → org isDefault). Totals card shows "Tax Total (X%)" (`invoicing.taxTotalWithRate`) when all filled lines share one rate. Contact pickers in all 6 forms search server-side (debounced `search` + `size:20`; `contact.controller` `type` filter is `$in [type,'both']` so both-typed contacts appear as customer AND supplier). `LineColumnPickerDialog.vue` is the line grid's ONE column dialog (2026-12-07): every column of the mode the grid is in, a checkbox each, reorderable by drag or by its up/down buttons, with Select all / Clear / Reset Defaults (each reaching only the columns listed). On a supplier bill with „With product update" on, the product-update columns are in it (`PRODUCT_UPDATE_COLUMNS`, keyed `gr:<key>`, drawn by `GRProductUpdateCell`) and in the grid in the order chosen; with the mode off they are not listed and keep their place and their tick. The bill's second dialog („Configure columns", `GRColumnPickerDialog`) is gone; the inventory movement form keeps its own `GRColumnPicker` and `lgr:gr-columns`. Cog button next to "+ Add line" on all 6 invoice form views drives `activeColumns` for thead/tbody. ⚠ A line's cells are rendered in that order too (`DocumentLineTable#lineCells`, 2026-11-15): they used to keep a fixed order of their own (subtotal before tax rate and warehouse), so with one of those two on a heading stood over another column's cells, and an order dragged in the picker moved only the headings. `usePaymentMethods()` in ui-shared returns translated `[{ value, text }]` from `pos.cash/card/bankTransfer/check`; v-selects use `item-title="text" item-value="value" persistent-placeholder` so labels render and placeholder stays visible. `StatusChip.vue` translates via `invoicing.status.<status>` with `te()` fallback to raw string. Status filter dropdowns (Sales/Purchase/Proforma/CreditNotes/DebitNotes/PaymentOrders) and kanban column titles migrated from raw string arrays / `statusDraft`-style flat keys to nested `invoicing.status.draft|sent|received|partially_paid|paid|overdue|voided|cancelled|completed|converted|issued|applied|approved|executed|accepted|expired` (16 keys × 4 locales).

**A row's underlines are one line (owner, 2026-11-15)**, in every state of the row: `ui-shared/src/styles/line-grid.css`, imported once in `plugins/vuetify.ts`.
- A table of line controls carries **`line-grid`** (`DocumentLineTable`, `OrderTree`): its cells start at the top with the 32 px control line, so what hangs under a field (the linked article's chip, a message) makes the row taller and moves no other field. Centred cells put that one field half of it higher. A cell's content that is not a field sits on the control line with `line-grid__line`.
- ⚠ A single-value select / combobox that draws its value through a **`#selection` slot** carries **`one-line-value`**, and `one-line-value--typing` while its `update:search` is non-empty (`PriceCombobox`, `TaxRateCombobox`, `LineUnitSelect`: the unit of a line, on every such table). Without it Vuetify puts the search input BESIDE the value and gives it 64 px on focus: in a narrow cell it wraps, the field grows from 32 to 60 px and the row jumps.
- Held by `e2e/tests/line-item-baseline.spec.ts` (underline positions read from the rendered boxes, before and after each focus). The stock movement form is not a line grid: its rows hold nothing under a field.

## Lists sort as they declare (FR-30 slice A, #795, 2026-11-16)

- **A list sorts only on a key of its table**, `config/list-sorts.ts` (products, invoices, stock levels, movements):
  `chooseListSort(list, sortBy, sortOrder)` on the route, `sortableHeaders(list, headers)` on the grid. Any other
  `sortBy` (a name the server looks up after the page, a field of the lines) is the list's default sort.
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
- **No text indexes** (FR-30.4): nothing ran `$text`, and migration `0016` drops them. Search is a pattern over the
  fields or their lowered mirrors (below).
- **A list answer carries at most 1 000 rows** (FR-30.8, `config/list-rows.ts#LIST_CEILING`): `findAll`,
  `paginateQuery` and the sorted-page helpers read "All" (`size <= 0`) and any larger size as the ceiling, and a cut
  answer says `truncated: true` with the real `total`. ⚠ Server code that needs every row uses `findMany`, or passes
  `unbounded: true` in the page request (the chart of accounts, the count form's `fields=count`): a `findAll` with
  `size: 0` or `size: 10000` is cut at 1 000 like any list.
- **Rows, not documents** (FR-30.7): `fields=list` on the invoice, product, contact, stock-level and movement lists
  leaves out what `LIST_ROW_EXCLUDES` names (an invoice's lines, a slot's filters, the mirrors). The grids and pickers
  ask (`usePaginatedTable({ listFields: true })`); an answer without it is whole, so scripts and skills are untouched.

- **Kept a while** (FR-30.15/.16, `services/utils/ttl-cache.ts`, per process): the partner picker's ranking five minutes
  per org and side, the dashboard's stock value a minute. The stock-levels report sorts and cuts before it joins.
- **One Chrome per process for PDFs** (FR-30.19/.20, `reporting/pdf/base.pdf.ts`): started by the first render, closed
  after `PDF_BROWSER_IDLE_MS` idle, a browser context per render, at most `PDF_RENDER_CONCURRENCY` (2) renders at once.
  A stalled render still kills it (`closePdfBrowser`), and the retry starts another.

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

`packages/db/src/plugins/lowered-fields.plugin.ts` maintains `*Lower` mirror fields via Mongoose pre-save / pre-insertMany / pre-(findOneAndUpdate|updateOne|updateMany) hooks (locale='bg'). `buildSearchFilter(search, fields, { lowered: { name: 'nameLower', ... } })` lowercases the keyword and queries the mirrors without `$options:'i'`. Backfill: `bun run scripts/backfill-search-lowercase.ts --execute`. Models with mirrors: Product (name/sku/barcode/description/category), Contact (companyName/firstName/lastName/email/vatNumber), Warehouse (name/code), ProductCategory (name/description).

## Generic grid column picker + price-select + Словом + perf (2026-07-26)

- **Per-user grid columns** (visibility + reorder) on EVERY `ListScaffold` grid: `ui-shared/composables/useGridColumns.ts` (localStorage `lgr:grid-cols:<userId>:<orgId>:<gridId>`, gridId = route name) + `GridColumnPickerDialog.vue`; a cog in the results header opens it. userId read from the JWT in localStorage (no app-store coupling). Grids NOT on ListScaffold (e.g. `StockLevelsView`) don't get it yet. ⚠ A saved order exists only after a MOVE and then wins, so a new default order reaches only users who never reordered; a column the saved order has never seen goes right after its catalog predecessor (`orderColumnKeys`, FR-22.46).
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
  its load resolves, never on a timer (FR-31.2), so a browser test may edit as soon as the order shows. ⚠ There it is `density="comfortable"` (20 px,
  the till's and the invoice's is 32 px) inside `.order-tree__num-group`, and the price column is 108 px to hold it:
  the tree's number columns are budgeted to the pixel, and `customer-order-tree.spec` measures the field, the button
  and the sideways scroll at 1366 px and 1920 px.
- **Amount-in-words (Словом)**: `ui-shared/composables/useAmountInWords.ts` (`amountInWords` / `upsertAmountInWords`) — deterministic en/bg/de/mk converter, client-side, written into notes on save of every OUTGOING doc (gated `config.direction === 'outgoing'` in `useDocumentForm.buildPayload`) + orders, in the user's UI language, de-duped on re-save. Legacy format: `Словом : … евро и NN цента, Данъчна основа X.XX €`. Unit-tested (`amount-in-words.test.ts`).
- **Bottom Save/Print bar** on all doc forms (`DocumentForm.vue`) + order form. Since 2026-11-15 a document form's is
  the bar under its title drawn again, from one list: „One list of actions for a document's two bars" below.
- **billingAddress fully optional** (model `addressSchema` + all POST/PUT body schemas) — saving without postal code no longer 500s.
- **Perf**: dashboard `/summary` stock uses `getStockValuationTotals` ($group aggregation, ~25ms) not the 23k-doc materialisation (~1.6s). **CoreDNS upstream** was switched from the cluster dnsmasq forwarder (~6s first external lookup → slow OAuth/Google) to public resolvers (8.8.8.8/1.1.1.1) — cluster-infra change, lives in kube-system configmap `coredns` (backup on master-node `/tmp/coredns-backup-*.yaml`); belongs in k8s-cluster-multi long-term.
- Invoice POST/PUT accept `orderId`/`orderGroupId` (API clients can link bills to orders).

## Invoicing Sidebar (2026-04-21)

Top menu reorganized into 5 workflow-based groups:
- **Outgoing Documents** (file-export icon): Sales Invoices, Proforma, Credit Notes, Debit Notes (all share SALES_DOC numbering)
- **Incoming Documents** (file-import icon): Bills
- **Cash Register** (cash-register icon): Cash Sales (separate numbering)
- **Payments**: Payment Orders, Cash Orders
- **Contacts**: Contacts, Invoice Aging

Debit Notes moved from Vendors group (outgoing-direction) to Outgoing Documents. i18n keys `nav.outgoingDocs`, `nav.incomingDocs`, `nav.cashRegister` added across en/bg/de/mk.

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
- **Partner picker** (FR-22.25): `GET /invoicing/contact?prefer=customer|supplier` (without
  `sortBy`) answers the side's partners of the last 365 days' documents, most recent first, then the
  rest of that side, then everyone else (`services/biz/contact-picker.service.ts`). Recency is the
  org's, not the user's. Since 2026-12-08 (owner) a typed `search` skips the recent ones: the side
  by name, then everyone else by name. Recent use ranks only the list the box opens on.
- **Remembered per user and document type** (FR-22.26): the payment method
  (`lgr:pay-method:<docType>:<user>:<org>`), written when a NEW document is saved — editing an old
  one changes nothing; a cash sale's method is fixed and never remembered. „Последна цена за
  клиента" (`lgr:last-price:<docType>`) on the invoice and, now, the proforma.
- **Place of deal** (FR-22.27, D-7): every outgoing document but the cash sale. A new one starts at
  its warehouse's `address.city`, else the org's default address city, and follows the warehouse
  until the user types one. `/convert` carries it from the proforma.
- **Create says what it creates** (FR-22.50): `ui-shared/CreateButton` (`create-button`, ▾
  `create-more` for the others). The sales and bills lists offer the notes beside the invoice, and a
  list filtered to one kind creates that kind. The cash-sales list keeps „Създай" (FR-21's screen).
- Tests: `integration/contact-picker.flow` (5), `document-row-actions.flow` (8);
  `unit/grid-columns-default-hidden` (5), `unit/document-payload` (+3, `copyOfDocument`); e2e
  `document-lists.spec` (5). Walks P5-invoice and P6 assert the remembered method, the place of
  deal and the 1366 fit; P7-chain issues through ⋮ → „Издай", one click more than the old row icon,
  until the client order links its invoice (FR-22.35).

## A hovered grid row is orange (owner, 2026-12-15, #1265)

The owner: "increase the contrast of hover over grid rows with orange color (or other with more contrast for particular
case)". Vuetify marked a hovered row with black at 4 % (white at 4 % on the dark theme): on a list it was hardly seen,
and the line grids did not hover at all.

- One rule for every grid, `ui-shared/styles/row-hover.css` (loaded by `plugins/vuetify.ts`): a hovered row of a
  `hover` table takes the theme's `row-hover` (orange) at `row-hover-opacity` over its cells, and a 3 px strip of it at
  its start. Every data table hovers (the defaults); a line grid turns it on with `hover` (a document's lines, a
  movement's lines, the order trees). A new grid of rows does the same, never a hover style of its own.
- The colours: `#ef6c00` at 22 % on the light theme (the row reads about 13:1 with its ink), `#ffa726` at 28 % on the
  dark one (about 7:1).
- A row that is already amber or orange carries `row-warm` and hovers in the primary colour (an order tree's flagged or
  found line, the count's found line): orange over amber does not stand out.
- ⚠ **The selectors repeat `.v-table--hover`.** Vuetify's own rule has the same selector, and its CSS comes with each
  view's chunk, after the shell's: without the extra class its 4 % grey wins wherever a view loads later.
- Checked with Vuetify's whole stylesheet loaded after the rule (the worst order), on both themes: the plain row's
  tint and strip are orange, a `row-warm` row's are the primary colour.

## A form takes no input until it holds its record (#1260, 2026-12-15)

`docs/fr/FR-31-forms-and-lists-that-do-not-lose-or-mislead.md` §2.2, FR-31.2 and its build log. The owner: a figure
typed into a form before its record had loaded ended as a different figure. `usePendingChanges#markLoaded` applies the
loaded values, waits a tick and writes back what the person changed; meanwhile `DecimalField` padded the text of the
focused field („0.12" → „0.1200"), and the keys still to come were taken as more decimals, so `0.12345678` was stored
as 0.12003457. The settled design is not "typing wins": the record's fields take no input until its load ends, and a
focused field is never padded.
- `usePendingChanges#recordLoadPending`, provided under `RECORD_LOAD_PENDING` (`ui-shared/composables/record-load.ts`):
  true from setup on an edit form, and again when the view moves from one stored record onto another, only where the
  view sets `reloadsOnIdChange`: JournalEntryFormView and MovementFormView, which load the record a link names in
  place (a Save in that window wrote the record shown into the other id). No `<router-view>` is keyed, so every other
  view stays across such a move and never loads the other record: the first cut re-armed on any view, and the review
  of #1273 caught a restore from the Pending Changes panel moving an article's form onto another article and leaving
  it locked for good. Never on a move from no record, or a new one's, to an id (a create's own save). It ends with
  `markLoaded`, `markClean`, the returned `snapshot`, `markSaved` and a restore, only when they succeed.
- `EntityFormShell` reads it: a 2 px progress line, the paper's slots in a `disabled` and `inert` fieldset that draws
  nothing, the actions disabled in their places; a load error shows instead. `EmployeeFormView`, which has no shell,
  does it by hand and gained the load error card (Back, Retry). Account, BankAccount and JournalEntry no longer wait
  for the chart before reading the record (`Promise.allSettled`).
- ⚠ **An edit form takes no input until it holds its record** (#1260): a figure typed while the record loaded ended as
  another. A view's load must end in `markLoaded`, `markClean`, `snapshot`, `markSaved`, a restore or `loadFailed`,
  and nothing it awaits before may throw, or the form stays locked for good; so does a view that sets
  `reloadsOnIdChange` and does not load a new id in place. Bind a presence attribute as `:inert="x || undefined"`
  (`inert="false"` is still inert). `inert` is needed beside `disabled`: a select opens its menu on a press on the
  field around its input, which a disabled fieldset does not stop (the e2e took `inert` away and the menu opened). A
  browser test types once the field is enabled: `fill` and `click` wait for it, `focus()`, `press` and
  `pressSequentially` do not.
- Tests: `unit/pending-changes-guard.test.ts` (+9), `unit/decimal-field-text.test.ts` (4), e2e
  `typing-during-load.spec.ts` (3: a bill, an article's pricing, a movement opened from the one it reverts). With the
  record in, an invoice, an article's Edit and its Pricing page shot at 1366 px are pixel for pixel the same with the
  fieldset as with it taken out of the page.

## An edit view moved onto another record shows that record (#1274, 2026-12-15)

Reproduced on production (the demo org, read-only): on article A's form, the app's own router moved to article B's
address; the address read B, and the inputs still read A's SKU and name 4 s later, so a Save there would have written
A into B. A change of `:id` alone kept the view, and every edit view but the documents (`useDocumentRouteKey`), the
journal entries and the movements (`reloadsOnIdChange`) reads its record once, on mount: Product, Contact, the client
and internal orders, Account, BankAccount, ExchangeRate, FixedAsset, Category, InventoryCount, Warehouse,
PosDeviceDetail, Employee, PayrollRun, Timesheet. The move people make is a restore from the Pending Changes panel
(`ModuleLayout#handleRestore`): on article A's form, restoring a kept edit of article B showed A, and B's kept edit was
never applied (`tryRestore` runs on mount).
- `ui-shared/nav/record-view-key`: `nextRecordView` (pure) and `useRecordViewKey`, the key of the `<router-view>` in
  `ModuleLayout` (beside `viewKey`, FR-24.6) and in the portal's `DefaultLayout`. The issue named `App.vue` and
  `DefaultLayout`; the module views render under `ModuleLayout`'s, through each module's `ModuleOutlet`.
- `usePendingChanges` runs its leave guard on such a move too (`updateGuards`): vue-router runs a record's leave guards
  only when the move leaves the record, and A's unsaved edits went with the remounted form without a word. A change of
  tab or query, and a create moving onto its own route, ask nothing.
- ⚠ **A view moved from one stored record onto another is mounted afresh** (#1274): the `<router-view>` of `ModuleLayout`
  and of the portal's `DefaultLayout` is keyed by `ui-shared/nav/record-view-key#useRecordViewKey`, which changes only
  when the same route record moves its `:id` from one stored id to another (`new` and no id are not stored). Unkeyed,
  Vue Router kept the view, and a form that reads its record on mount went on showing article A under B's address (a
  restore from the Pending Changes panel moved it so); its Save wrote A into B. So a new edit view reads its record on
  mount and needs no watcher on `route.params.id`. The key stays for a create moving onto its own edit route (FR-22.16:
  `useDocumentRouteKey#adopt`, `MovementFormView#showSaved`, a document's issue), for a change of tab or query
  (`?restore=`, `?line=`), and for a move onto another route record. Two records that show the same component with a
  stored id on each are NOT remounted between them, and a move from a stored record onto `new` is the view's own
  (`useDocumentRouteKey`, `openPage`'s `viewKey`): give an edit view one record. `usePendingChanges` puts its leave
  guard on the record's `updateGuards` too, so such a move asks about unsaved edits, or keeps them, as a leave does.
- `useDocumentRouteKey` and the in-place reloads of JournalEntryFormView and MovementFormView stay, for the moves the
  key leaves to them (onto a new document; a view the same instance keeps).
- Tests: `unit/record-view-key.test.ts` (15), `unit/pending-changes-guard.test.ts` (+4; the load of another record now
  answers the question first), e2e `in-place-record-move.spec.ts` (3: an in-place move shows B and a Save writes B; the
  panel's restore of B on A's form; an unsaved edit of A is asked about, and kept). On master's build each of the
  three failed at its first check of the move.

## The Orders & Deliveries app (FR-35, #1437, owner 2026-12-20)

- A seventh app, `orders` at `/orders` (`web/src/modules/orders/manifest.ts`, `APP_IDS` / `APP_REGISTRY` /
  `APP_NAV_META`, „Поръчки и доставки"). Invoicing's Orders menu moved into it whole, with its six views (the
  lists and forms of customer orders, supplier orders and reservations); their components, composables and API
  modules stay in `modules/invoicing` and are imported from there.
- New addresses and names: `/orders/customer-orders` (`orders.customer`, `.new`, `.edit`), `/orders/supplier-orders`
  (`orders.supplier`, `.new`, `.edit`), `/orders/reservations` (`orders.reservations`, `.new`, `.detail`), and
  `/orders/deliveries` (`orders.deliveries`), a placeholder with no menu entry until the Deliveries list is built.
- Every old `/invoicing/...` address and route name of those pages is a named redirect, which keeps the params, the
  query and the hash; a ★ and a role's landing on an old page id move through `LEGACY_PAGE_IDS`. The three grids keep
  their old ids (`grid-id="invoicing.orders"`…), the key of a person's stored columns. A pending change takes `appId:
  'orders'`; one recorded before reopens by its old route name.
- Who opens it: `PAGE_ACCESS`'s rows moved with the pages (`orders.view`, the supplier orders `orders.browse` too), so a
  role that opened the orders before opens the app now, and a role with none of them (the Seller) has no tile. Its
  home (`ordersLanding`) is the first list the person opens. No org needs a row: the App Hub activates a missing app
  at the org's home.
- The server's report links send the order sheet's orders to `/orders/supplier-orders/<id>/edit`.

## A kept document comes back as what it was (#1793, 2026-12-29)

- A credit note started, left, and opened again from the Pending Changes panel came back as a new **invoice**: 3 pieces
  back, -21.60, as "New Invoice" +21.60, and Save stored it as a draft invoice, without its link. On the purchases' side,
  as a new purchase invoice. The panel went to the page by its name and dropped what the address said.
- From the Apps page the panel kept the address, and there the invoice was copied over the restored lines (3 pieces
  became 10).
- With a form of the same kind open (a page loaded again, a second tab), the panel put nothing back; with an article open,
  a kept new article showed the open article's fields under "New Product".
- Now one function opens an entry for both shells (`open-page#openKept`): at the address it was left at. The shell mounts
  the form afresh for it. The invoice behind a note is not copied over its lines. The edits of the form that was open are
  asked about, and kept beside the entry. A restored entry changed and left again takes its own place in the panel.
- Kept before the deploy: the entry names the form it was made in, so its type is known though its address does not say
  it. A note that had come back as an invoice and was kept again as one says neither credit nor debit: the form tells the
  person, with a link to the invoice it corrected.
- As before: a page loaded again, a second tab and the browser's back open the document afresh from its address, and what
  was typed waits in the panel.
- Tests: `unit/kept-document.test.ts`, `unit/pending-changes-guard.test.ts`, `unit/record-view-key.test.ts`,
  `unit/module-manifests.test.ts`, `e2e/tests/kept-document.spec.ts`.

## Unsaved work is not lost in silence (#1801, FR-31.25, 2026-12-29)

- A second new invoice left for the Pending Changes panel took the place of the first, whose lines were gone; so did a second
  edit of one record. Now each stands beside the others, named by its number, its party, its first article and its time, with
  its kind in the person's language. One opened and left again takes its own place.
- „+ New" and the document's type buttons dropped a new document that was typed into. They ask as every leave does, and never
  over a form nobody typed into: what an invoice, a copy, an article, the next number or the warehouse filled in is its start,
  also when it is left while it still fills itself in. What was typed before that filling ended counts as typed.
- The panel holds fifty (it held twenty, and the oldest went unsaid). It says how many it holds. When it is full, or the
  browser stores no more, the person is asked, also one who chose not to be asked again: the dialog names what goes, and Cancel
  drops nothing. A tab that closes cannot ask in our words, so it goes one over; where nothing is stored, the browser asks.
- The panel's entry for the document that is on the page already leaves the page as it is: opened over itself it stood in the
  panel twice, and could be saved twice. An entry is a copy: the form's edits are not in it until it is kept again.
- A document's print note and its companions' note are kept with it. A stored document's kept edit is saved before it is issued,
  printed or sent: the stored figures were used under the ones on the screen.
- The booked movement's edit: `docs/history/warehouse.md`.
- Entries kept before this open as they did.
- Tests: `unit/pending-changes-guard.test.ts`, `unit/form-composables.test.ts`, `unit/kept-preview.test.ts`,
  `unit/kept-document.test.ts`, `e2e/tests/kept-side-by-side.spec.ts`.

## What is on the screen is what a button acts on (#1808, FR-31.25, 2026-12-29)

- An order opened again from Pending Changes with 3 on the screen over a stored 5 was confirmed, printed or sent at 5, and the
  3 stayed in the panel. A reopened order did not read its status either: a confirmed one offered Confirm and Delete. Now the
  stored record is read first and the kept edit goes over it, and every action on it saves the screen first: an invoice's
  e-mail, payment, notes, deliveries and attachment to a cash sale, an order's Confirm, Send, Convert, Complete, Print,
  reservations and sheets, a movement's print, bill, invoice and Revert, a count's Complete, an entry's Post, a payroll run's
  Calculate. A refused save stops the action. Pressed twice, it happens once.
- Not offered until saved: a stored cash sale's Print and Invoice while its partner is changed, and a payroll run's Approve,
  whose amounts were calculated for the stored period. An order's Cancel says that the unsaved changes go, and they go from the
  panel too.
- A kept edit whose record was changed or issued since opened without a word, and Save wrote the older figures into an issued
  invoice, stock included. All seventeen forms of a stored record now show both, and write nothing before the person goes on
  with their own. A change made while the edit is open is found as it is saved. Nothing changed: no word of it.
- What is typed while a new form fills itself in (a copy, a note from its invoice, an article's receipt) is asked about on
  leaving. The form is not locked for it: a request that never ends would have kept it shut.
- Two tabs closed in the same instant keep both entries. The words in bg, de and mk no longer speak of a bell.
- Tests: `unit/kept-record.test.ts`, `e2e/tests/kept-is-what-acts.spec.ts`.

## A kept edit sees every field somebody changed (#1815, FR-31.25, 2026-12-29)

- A field the form names differently than the record was compared with nothing: a colleague's discount of the whole document,
  an asset's useful life, and a journal entry's whole header (document, VAT, payment, links). Each form names them now.
- "Changed since" where nobody edited: after a payment, and after the person's own save while the computer's clock was behind
  the server's. The form takes the time from its save's answer. An edit kept before #1808 knows nothing of its record: both
  are shown, once, and the words say that it is not known.
- A record that did not load as its kept edit was opened: Retry brings the edit back, and so does pressing it in the panel.
- A draft movement confirmed while its kept edit was open goes by the booked movement's rule: no bill is offered over it.
- "Take the payment again" saves the screen first.
- Tests: `unit/kept-record-names.test.ts`, `unit/kept-record.test.ts`, `e2e/tests/kept-is-what-acts.spec.ts`.

## Every number field reads a typed figure (#1882, FR-31.16, 2026-12-31)

- The third part of #1882. In 65 plain number fields „3,,50" was shown and taken as 3.50, a payment and the till's cash among them.
  They are `DecimalField`s now, and each save asks `figuresRead()` first. No raw number input is left (`unit/fields-and-dialogs.test.ts`).
- `DecimalField` learned what those fields needed: `blank` (emptied, it holds `''`, as `v-model.number` gave it, not 0), no `decimals`
  (a plain figure: eight kept, shown as it is), and `rules` asked of the figure, never of its text.
- Payments, the till's cash, a bank statement's balance and a salary keep two decimals and show them. An entry's debit and credit,
  an asset's values, deductions and benefits keep what is typed, as before, and show two at least.
- A figure with its currency („12.50лв") is no figure here either: it stays, marked.
- The third review found what the first form of it broke. A field at rest on 0.00, clicked and typed into, took 150 as 0.0015, or as 0
  (the till's opening cash): `DecimalField#overZero`. A code scanned over a figure became 1: `roundTo` gave NaN from 1e13 at eight places.
  A removed deduction left its wrong text to its neighbour: rows are keyed by `rowKey`.
- A text that holds a save back is shown: `way-to-field.ts` opens the tab or the folded card. A text is not folded away, nor switched
  off, with its field: „3,,50" in an order's allocation, folded, was saved as 3 (`OrderTree#show`, `useFigures#staysOver`).
- `unit/fields-and-dialogs.test.ts` reads each save of a form, not each file.
- Tests: `unit/decimal-field.test.ts` (each kind of field), `e2e/typed-figures-dialogs.spec.ts` (the payment dialog and the till's
  opening and closing cash, by keyboard alone; a zero clicked into; what is on another tab, folded or switched off; a report's number).

## A code over a typed figure, a marked price put right, a late answer under it (#1882, #1892, 2026-12-30)

- The two changes below went out as one, after a review of the first. A code scanned while „1 234,5" stood in a field stored 0 with
  „Saved successfully": the code's keys were taken back, and the field, a number field again by then, was handed the text.
- A marked price or rate typed as it was before stayed marked, and the document could not be saved: the list tells of a change only.
- Together: the price's list read a figure by a name the other change had taken away, so leaving it failed; and a late answer
  cleared the mark, so the wrong text went with no word. The answer goes under the text now.
- At the till a code scanned behind „2,5" made it 2.538 and added no article; behind „3" the code had one digit too many.
- Tests: `e2e/scan-beside-typing.spec.ts` (every form), `typed-figures.spec.ts`, `typed-price-late-answer.spec.ts`; the reviewer's two
  mutations that nothing caught are caught there.

## A document is stored or kept, never both, and never before it is filled (#1898, FR-31.29, 2026-12-31)

- Save pressed, the page left, and the price came while the question about unsaved changes stood: the document was stored, and OK kept it under
  Pending changes too, as a new one. Left with "do not show again" ticked, nothing said that the Save had not run.
- A credit or a debit note saved before its picked invoice was read was stored with no lines and a total of 0. So was a copy.
- A bill saved before its article was read gave the article its new purchase price and left the prices that follow it at the old ones. The review
  had said that the purchase price itself was lost: its second bill had the price the first had just given the article, so there was nothing to change.
- After a server error Save said once more that no price had come though a new quantity had brought the right one, and again after a click into the price.
- The review of this change found two ways in which Save then stopped for good, mended before the merge: the next page did not load and the form
  counted as left; a second question about leaving replaced the first, which nobody could answer any more.
- It also found a refusal for an invoice picked again after another, and a kept note with no invoice and no lines: it is read again when opened.
- The second review found that note with every line twice, 165.60 for an invoice of 82.80: its invoice picked, another by mistake, the first again, and
  left before that was read. Beside it: two invoices' lines on one note, a copy that could not be saved for an empty row, typed notes replaced.
- The third found that a line changed on the wrong invoice stayed on the note of the right one: 29.40 issued where 16.20 was right. It goes with its invoice.
- Tests: `e2e/save-waits-for-price.spec.ts` (38 more), `unit/kept-document.test.ts` (13 more), `unit/latest-only.test.ts`, `unit/pending-changes-guard.test.ts` (10 more).

## An article scanned before the form is filled, and an invoice that was not read (#1914, #1915, FR-31.29, 2026-12-31)

- "Sell" or "Receive" on an article, and another one scanned before the first was read: the scanned one was lost with no word, and the price typed for
  it was on the first. The first line is kept for the article now, and the scanned one stands under it at once. It was made to wait for the first at
  first: left meanwhile, the kept document had lost it. A copy and a note kept both already; a stored draft lost a code scanned while its lists loaded.
- A credit or debit note filled from one invoice, then another picked that could not be read: the second press of Save stored the first one's lines under
  the second one's number (without the right to read it, the first press). The field is empty now, the form says which invoice it was, and Save asks.
- The server cannot tell such a note: a line says its article and not its invoice, and a debit note may charge articles its invoice has not.
- Tests: `e2e/save-waits-for-price.spec.ts` (18 more), `unit/kept-document.test.ts` (7 more), `unit/scan-burst.test.ts`.

## Save waits for the price that was asked for (#1895, FR-31.27, 2026-12-30)

- With a slow server, Save pressed right after another customer, a quantity or "last price" stored the price from before, though the page
  showed the new one a moment later. In the back-office cash sale the article scanned just before was missing from the sale.
- When no price comes the page says so before anything else: its message waited behind the server's error, and was read after the second press.
- Tests: `e2e/save-waits-for-price.spec.ts` (7 of 8 red before; the cash sale's quantity waited already), `unit/latest-only.test.ts`.

## A typed price stays, whichever late answer comes after it (#1892, FR-31.26, 2026-12-30)

- On a new line of a cash sale a price typed before the server answered for the article or its quantity was replaced by the answer. The same on
  the invoice, the proforma, the offer and the notes, by the document-wide price and by the customer's last price.
- Worse with a slow server: the answer moved the cursor from the price to the quantity, so „9.5" became 9 and the „.5" went into the quantity.
- A price typed that was the one shown already said nothing to the form, and was replaced too.
- A movement's cost gave way to the average cost; a selling price or a price level typed beside a bill's or a receipt's line to the article's own.
- At the till, a line removed while the price for all loaded put one article's price on another.
- On a credit note, what was typed while its invoice loaded was lost with the lines the invoice replaced. It is kept under them.
- Tests: `unit/typed-price-late-answer.test.ts`, `unit/line-stock.test.ts`, `e2e/typed-price-late-answer.spec.ts`, `e2e/movement-line-stock.spec.ts`.

## Saving a document of some hundred lines no longer freezes the page (#1802, FR-30.31, 2026-12-29)

- Between the click on Save and the request, Vuetify's form asked its fields one by one, and its watcher read all of them
  after each: 7.7 s for a sales invoice of 300 lines, 41 s for a purchase bill of 300. `checkForm` asks them all at once: 0.1 s
  and 0.4 s. Nothing of the library is replaced: each field runs its own rules, and the form's state follows by its own watcher.
- Used by every form with lines: the invoicing documents and the cash sale (`document-form/parts/saving.ts`), both orders, the
  movement, the count, the journal entry and its dialog. A form of one record keeps `validate()`: its fields are few.
- Tests: `unit/check-form.test.ts` counts the reads, and compares the two checks' answers on the library as installed.

## Tab off a line grid's last field makes a new line, its list open or not (#1833, 2026-12-30)

- The price's list opens as its field takes the cursor, and an open list kept the Tab: off the last line's price the cursor
  went to the notes, 8 times of 8. It makes a new line now, as Enter does, in the invoicing documents and the movement.
- Off a last line with nothing in it, Tab leaves the grid. It did so only with a list open: else the cursor stayed.
- Tests: `unit/form-composables.test.ts`, `e2e/line-grid-tab.spec.ts`.

## A typed figure is read, or it stays and is said (#1882, FR-31.16, 2026-12-30)

- A price of the list typed „1 234,50", „1.234,50", „3,,50" or „12.50лв" was dropped and the old one kept; in a number field
  „1.234,50" was 1.2345, and a pasted „1 234,50" 123450 where the browser drops a comma. Nothing said so.
- One reader, `config/price-precision#readFigure` (`plainFigure` its text). A browser's number field drops a space and a
  second sign before the page hears of them, so `DecimalField` shows such a text itself, as `type="text"`, until it is a
  figure and left; every other number field gets the figure („1.234," turns into „1234." under the cursor:
  `ui-shared/composables/typed-insert.ts`).
- What is no figure stays, marked, and the model keeps what it held; `typed-figures.ts#figuresRead` stops the action and
  names the line and the field. A delete or a cancel runs. Ctrl+S with the cursor in the price's list saved the old price:
  the typed one is taken first.
- Not marked: the number fields that are no `DecimalField` (a payment's amount, an order tree's quantities, the count of the
  till's cash, accounting, payroll). They show what they hold, and the browser takes no second sign there. A letter typed
  goes into no number field, as before.
- The till's cart takes a quantity and a discount at the field's `change`. A browser sends none when a Backspace brings back
  the text a script put in, and `DecimalField` puts one in for a second sign: „3,5," and a Backspace showed 3.5 and sold 1.
  The field sends the `change` that did not come. The same for a bill's price and the article's buying price beside it.
- The Print dialog's new delivery was made with the old quantity over a marked one: Print asks `figuresRead()` too.
- Tests: `unit/price-precision.test.ts`, `e2e/typed-figures.spec.ts`, and `e2e/typed-figures-agree.spec.ts`: random texts typed
  key by key, with corrections, in the till and every document; what is shown, held and stored must be one figure
  (`FIGURES=300` for a long run). All run in both number formats of Chromium.
