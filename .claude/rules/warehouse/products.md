---
paths:
  - "packages/api/src/warehouse/controllers/{product,product-category,pricing,price-list,bulk-pricing}.controller.ts"
  - "packages/services/src/biz/*pric*"
  - "packages/services/src/biz/*product*"
  - "packages/services/src/biz/fastener-tags.utils.ts"
  - "packages/config/src/price-*"
  - "packages/db/src/models/{product,din-catalog,product-category,tag,price-update-run}.model.ts"
  - "packages/web/src/modules/inventory/views/{Product,Products,BulkPrice,PriceList}*"
  - "packages/web/src/modules/inventory/composables/product-*"
  - "packages/web/src/modules/inventory/api/{products,product-categories,price-lists}.ts"
  - "packages/ui-shared/src/components/{DecimalField,PriceCombobox,PriceSelectButton,PriceExplainButton,ProductPickerDialog,ListScaffold}.vue"
  - "packages/ui-shared/src/components/product-list/**"
  - "packages/ui-shared/src/composables/product-list/**"
  - "packages/ui-shared/src/components/product-form/**"
  - "packages/ui-shared/src/composables/product-form/**"
  - "packages/ui-shared/src/composables/{useContactSearch,line-scan,line-state,scan-burst,pending-scans,useAfterScans,usePriceOptions,price-lookups,price-precision,product-price-columns}.ts"
  - "packages/tests/src/**/*{pric,product,fastener,tier}*"
  - "packages/e2e/tests/*{pric,product,tier}*"
  - "scripts/{assign-din-tags,assign-price-group-tags,seed-din-catalog,set-purchase-price-from-tier2,compare-products}.ts"
  - "packages/web/src/modules/inventory/api/pricing.ts"
  - "packages/web/src/modules/inventory/views/Category*"
  - "packages/web/src/modules/inventory/components/UpdatePricesDialog.vue"
  - "packages/config/src/product-{import,export}.ts"
  - "packages/reporting/src/excel/read-sheet.excel.ts"
---

# Rules and traps: Warehouse, products, pricing and orders: Products, pricing and the product list

Part of [`warehouse.md`](../warehouse.md), the rule of its area: tag-based pricing, price tiers and „Цена с ТО" labels, the product form's Pricing tab, pinned prices, DecimalField, purchase price from „Цена 2", DIN/ISO fastener catalogue and product tags, product category, the one product search and picker, selection and orders from the Products list, the price tags filter and Update Prices, its run applied once under its Idempotency-Key
Every section stands here as it stood there. Why each one exists: [`docs/history/warehouse.md`](../../../docs/history/warehouse.md).

## Tag-Based Pricing

- **Tier-name tags convention**: seeded sales tiers carry `tags: [<tier name>]` (e.g. `"Цена 4"`) — tagging a contact with the same name selects that tier via resolution step 4 (legacy per-client price groups). The cost tier (`Доставна цена`: the STORED name, drawn as „Цена с ТО" since 2026-11-15, see below) and zero-price slots stay filterless (display-only). Wiring: `scripts/assign-price-group-tags.ts` (tags tiers + derives contact groups from imported invoices; dry-run default). PriceCombobox never overwrites a loaded line's stored historical price (`auto-apply-resolved=false` for `line.loaded`); `listPriceOptions` mirrors `resolvePrice` for its resolvedKey.

- **Product form "Pricing" tab**: 10-row compact tier table. Always-visible columns: Name / % / Final Price. Filter chips (Contact, Tags, Min Qty, Validity) reveal optional columns. Editing `purchasePrice` cascades into all non-overridden tiers; editing a tier's `finalPrice` sets `manualOverride=true` (shown with lock icon).

- **Since 2026-11-12** the table begins with two unnumbered rows, the purchase price and the selling price: the SAME models as the fields above (never tiers, never sent as such), shown to whoever sees the field above (`seesCosts`, `seesSelling`).

- `ui-shared/components/DecimalField.vue` shows such a figure with every decimal at rest. ⚠ It emits only for what was TYPED, already rounded: a figure it was only handed is shown rounded and never written back (an import's 0.0472312345 stays until somebody changes that price), and a Ctrl+S with the field focused stores no ninth decimal (#1254; fifth until then). ⚠ It never pads a field that has the focus (#1260): a figure handed in then (a load that ends under the cursor) is shown plain, `2.5`, and padded once the field is left. Padded under the cursor, „0.12" became „0.1200" and the keys still to come were taken as more decimals (`0.12003457`). The text is `decimal-field-text.ts#decimalFieldText`, held by `unit/decimal-field-text.test.ts`. ⚠ It is `type="text"` while it shows what a number field cannot, „1 234,50" or „3,,50" (#1882): code finds its input by `.decimal-field input`, never by `input[type="number"]`. ⚠ A script puts that text in, and a browser sends no `change` for a text the last key brought back to it („3,5," and a Backspace: the till showed 3.5 and sold 1): the field sends it itself, once, when it is left or `figuresRead()` asks. A parent takes the figure from `update:modelValue` or `change`, never from another event.

- ⚠ **A route's body schema is a whitelist.** Elysia drops a field the schema does not name and answers 200. `PUT /warehouse/product/:id` never named `type`, so the form's Type select did not save on an existing article until 2026-11-12. `integration/product-form-fields.flow.test.ts` reads the form's own fields out of `useProductForm.ts` and holds each one to the update route and to `POST /warehouse/product/quick`: a field added to the form must be added to all three schemas.

- **ONE product form, two doors (2026-12-14).** The Products page (`ProductFormView`) and the New Product dialog of a document line (`NewProductDialog`, from the button beside the line's search icon and the search's „+ Нов продукт" row) draw the same form: its state and rules in `ui-shared/composables/product-form/useProductForm.ts`, its Edit, Price and Settings panes in `ui-shared/components/product-form/ProductFormTabs.vue`, the tab list in `tabs.ts`. A field, a rule or a pane changed there changes both: never fork a copy into a dialog again. The page adds its frame (address, the article's other tabs, kept edits, Save); the dialog posts to `/quick`, which keeps the never-a-second-copy guard and the default „Общи".

- ⚠ **A price the person typed or picked is pinned, on every document** (`pricePinned`, `PriceCombobox#chosen`), so a resolved one does not come back over it on a quantity edit or a restored draft. `update:modelValue` cannot say so: a resolved price arrives by it too. A draft from before this has no pin, and its trail's `override` step stands in. A change of contact still re-resolves every line.

- ⚠ **An answer that sets a price asks first whether it still may** (#1892, `document-form/price-asks.ts`): `since(line)` is taken when the FIRST
  question of a pick or a customer change goes out and handed to every later one, then asked after each `await`. A price typed meanwhile, a
  removed line and another article all say no. After an `await` a line is its object, never its index. `onLinePriceGiven` is how a field says "typed".

- ⚠ **A question whose answer sets a line's price runs inside `priceAsked(run, wanted)`** (#1895, `ui-shared/composables/price-lookups.ts`), and
  several asked in turn inside one more around them all: Save, Confirm and Print wait for it (`useAfterScans`), else they store the price from before.
  `run` throws when no answer came; `wanted` is false once a person gave the price. A 403 is an answer, or that role would press Save twice each time.
  `stands` (#1898): the price came another way, so its failure is no refusal. What a form fills itself from (a picked invoice, a copy's source, a
  bill's article) is asked the same way with `notRun: SOURCE_NOT_READ`: a note saved before its invoice was read was stored empty.

- ⚠ In Bulgarian the name is „Цена с ТО" everywhere (owner, 2026-11-16). For a day the long form (the product
  form's row, the price trail) spelled it out as „Цена с търговска отстъпка (Цена с ТО)": that text is a RETIRED
  label (`RETIRED_TIER_LABELS`), never drawn and still read back to the slot when typed. The form's hint
  (`warehouse.deliveryTierHint`) is where the term is spelled out.

- ⚠ The label is put on at RENDER, in the UI only. `listPriceOptions`, `resolvePrice`'s steps and a line's stored
  `priceExplanation` keep the stored name: the access rules class a price by it (`capOfTier`, `capOfPriceSource`),
  and a relabelled cost slot would read as `products.price:other` and reach a role without costs.

- Render sites: the Products list (`productColumnHeaders`, `opts.locale`), receipt and bill lines
  (`grColumnLabel`), the price menus (`priceOptionLabel`), the price trail (`priceStepLabel`), the till, and the
  product form, where a labelled slot's name is text and not a field (`data-testid="tier-label"`; `data-tier` stays
  the stored name). A name a person types is taken back to the stored one (`tierNameOfLabel`): a label is never
  stored. ⚠ A new place that draws a tier's name goes through `tierLabel`.

- ⚠ The bg receipt column for the product's `purchasePrice` was headed „Доставна цена" as well: it reads „Покупна
  цена" now (`warehouse.grCol.purchasePrice`).

- **An import never re-derives it for a product that exists** (`PROTECTED_TIERS` and `persistMovement`'s strip
  stand). Those are corrected once per org by `scripts/set-purchase-price-from-tier2.ts --org <slug>` (a dry run;
  `--execute --backup <file>` writes; `--restore <file>` puts it back), core in
  `services/biz/purchase-price-from-tier2.ts`. A product without „Цена 2" is left as it is. ⚠ ONCE: the run cannot
  tell a stale figure from one a bill or a person set since, and a later run would put the approximation back over it.

- ⚠ That run moves NO price: `finalPrice`, `sellingPrice`, `manualOverride` and avgCost stay (a written product's
  `updatedAt` moves, as with any save). It rewrites `percent`
  where a slot is fixed by hand or followed the purchase price (`marginsAfterPurchaseChange`), which is what the
  form's cascade shows for such a slot; a backfilled slot (the selling price at 0 %) stays as stored.

- ⚠ Nothing compares `purchasePrice` with PlusMinus's „Дост. цена" any more: the snapshot compare
  (`compare-snapshot.service.ts`, `scripts/compare-products.ts`) holds that column to the SLOT. The daily import's
  `prices.ts diff` still reports a changed `purchase` as PROTECTED, so the one-time run stays out of a run's
  snapshot pair.

## DIN/ISO Fastener Catalog + Product Tagging (2026-08-03)

Global reference collection **`din_catalog`** (model `DinCatalog`, no tenantPlugin — like ExchangeRate; explicit collection name) holds 165 DIN↔ISO/EN rows in 12 Bulgarian categories from the „DIN ↔ ISO/EN разширен каталог крепежни елементи" DOCX; data committed at `scripts/data/din-catalog.json`. `scripts/seed-din-catalog.ts` upserts it and (with `--org`) creates the 12 `ProductCategory` docs. `scripts/assign-din-tags.ts` derives **product tags from NAMES** — `DIN 933` (+whitelisted variants 7504-K/M/N/O/P/R, 125-A/B, 7380-1/2, 976-1; junk-proof against "- K 8.8" class markers), catalog cross-tags (`DIN 933`→`ISO 4017`, `EN 14399-4`→`DIN 6914`), canonical Cyrillic dimensions (`М8Х25`/`Ф90Х529`/`6Х70`, pipe fractions `1/2Х3/8` excluded), coating/material/strength (`ZN`/`BL`/`HDG`/`YELLOW ZINC`/`A2`/`A4`/`МЕСИНГ`/`6.8|8.8|10.9|12.9`) — via `$addToSet` + Tag vocabulary upserts, and **recategorizes** catalog-DIN products (first DIN wins; only out of „Общи"/the 12 unless `--force-category`; sets category+categoryId+categoryLower explicitly since bulkWrite bypasses loweredFieldsPlugin). Extraction: `packages/services/src/biz/fastener-tags.utils.ts` (import-pure; tests `packages/tests/src/unit/fastener-tags.test.ts`). ProductsView category filter now loads from `/warehouse/product-category` (was: derived from first page of products). Ops: re-run assign-din-tags after `receive-new-products`; after `seed-products --clean` re-run BOTH scripts (clean wipes tags+categories). Skill: `.claude/skills/assign-din-tags/`. ⚠ Bun transpiles Cyrillic regex literals to `\uXXXX` — never send them to Mongo as `$regex` (PCRE2 error 51091); query tags by equality.

⚠ **A product carries its category twice**: `categoryId`, which the form edits, and the `category` name that lists, reports and imports read. Some articles carry only the NAME: on 2026-10-26, every product of the `regal` org and of the acme seed. On load, the product form (`useProductForm#linkCategoryByName`) links such a name to the one category that carries it. Otherwise it shows the name as the field's placeholder and keeps it on save, and only clearing the field drops it. Until 2026-10-26, saving such an article wrote `category: ''` (regression test: `e2e/tests/product-category.spec.ts`).

## One product search, and orders from the Products list (FR-28, #622, slices 3 and 4)

- **One engine** (`ui-shared/composables/product-list`: `useProductList`, `product-list-params`,
  `useProductColumns`, with `ProductFilterBar` and `ProductCell`) runs under the Products page AND
  `ProductPickerDialog`, which is the Products list in a window ("Details"): the same filters, the same columns, the
  user's saved column choice (`inventory.products`). `multiple` adds a tick column and "Add N articles", in the order
  ticked; `stockWarehouseId` scopes the figures, never the rows; `source="till"` reads the cash register's catalogue.
  A screen that picks an article takes the dialog; it does not write a search of its own.

- ⚠ A Vuetify server table asks for its page when it mounts, so the engine keeps ONE request in flight per set of
  parameters and a closed dialog does not fetch (`active`); a spec counts the requests (FR-28.29).

- ⚠ **A picker searched on the server REPLACES its list with each answer** (`ui-shared/composables/useContactSearch`:
  what the server found, plus the chosen ones so their chips keep a name). The Supplier filter once merged every
  answer into one growing list under `no-filter`, a field that filters nothing itself, so typing changed nothing on
  screen (2026-11-11). Do not write another search for a contact picker: use that composable. The filter also has
  `hide-selected`, so its menu is only what the typing matches.

- **The list reads on one line** (owner, 2026-11-11): a code never wraps (`.sku-cell`, cut only past 220 px), and
  the name column is never narrower than `NAME_MIN_WIDTH` (360 px: a 36-character name in capitals). ⚠ The price is
  FR-22.23's old fit: at 1366 px the list scrolls sideways even with the price tiers hidden, the name and the row menu
  pinned; `product-actions.spec` holds the pinning there, the fit at 1920 px, and the one line. Each supplier in the
  Suppliers column is a badge (`v-chip`, as each warehouse is in Stock), cut inside itself, never across the cell.

- **Selection and orders** (FR-28.13 to .21): `ListScaffold` `selectable` + `v-model:selected` hold ids across pages;
  "all that match" travels as the FILTER, never as ids, and the server resolves it with the list's own builder
  (`services/biz/product-list-query.ts#resolveProductListFilter`, one function for the list and the preview). The cap
  is **500** (422 `selection_too_large`). `services/biz/orders-from-products.service.ts`:
  `POST invoicing/orders/from-products/preview`, `POST invoicing/orders/from-products` (ONE draft supplier order: a
  group per supplier, a line per article, one allocation of the whole quantity, by the builder `generateExternalOrder`
  also uses) and `POST invoicing/internal-orders/from-products` (ONE draft customer order). They need what creating an
  order by hand needs. ⚠ **Idempotent on `requestId`**, made once per dialog opening: `createdFrom { source,
  requestId }` under a PARTIAL unique index (a `sparse` one indexes every document under a null id and refuses the
  second); an append goes to a DRAFT only, is one conditional update, and a replay answers `replayed: true`.

### A scanned code is never a line's quantity (#1833, FR-33.21, 2026-12-30)

- ⚠ A scan is told by its pace AND by what it holds (`ui-shared/composables/scan-burst.ts`): the pace alone takes a fast
  person's „1200" and Enter. The pace is read from the events' own time (`e.timeStamp`), never the clock: on a long
  document the keys queue behind a redraw.
- ⚠ A plain text field on a line keeps what is scanned into it: a bill's and a receipt's code columns are filled that way.
- A form with article lines of its own calls `useLineScan` (`ui-shared/composables/line-scan.ts`) and shows `ScanMissed`.
- ⚠ What stores or books such a form is an action of `EntityFormShell`, or runs through `useAfterScans`: saved while a code
  waits for its answer, the document goes without the article.

## Update Prices and price tags (2026-12-14, #1224)

- **Two tag filters.** "Filter by product tags" is the article's own `tags`; "Filter by price tags" (`priceTags`, a CSV
  in the query and the address) is the tags its PRICES carry: a slot's `priceTiers.tags` (a sales slot carries its own
  name, „Цена 4") or an older tag price's `tagPrices.tag`, either one. Never the article's tags. It is ANDed in
  `resolveProductListFilter`, so the list, "all that match", the export and Update Prices read it alike. ⚠ The orders'
  preview names each key of the list's filter (`order.controller.ts#listFilterBody`): a new filter key goes there too,
  or Elysia drops it and "all that match" orders more articles than the list showed. The export's filter lines name it
  in `product-export-dialog.ts#filterMeta`.

- **Update Prices** (`POST /warehouse/bulk-pricing/update`, `services/biz/bulk-pricing.service.ts`) replaced the Bulk
  Pricing page and its `/adjust`; the route keeps Bulk Pricing's rule (`writes('bulk-pricing')`). Its scope is the
  export's (`product-export-rows#selectionFilter`): the ids ticked and the list's filter resolved by the list's builder,
  the UNION. The dialog sends the FILTER for "every article of the list", never its ids. A price the role does not see
  is refused, 422 `price_not_visible` with its `keys` (FR-27.11); also 422 `no_articles`, `duplicate_price`.

- ⚠ **Only the ticked prices move** (`config/price-update#planPriceUpdate`): new = `priceAtMargin(old, pct)`, four
  decimals; a price that comes out the same (0 stays 0) is no change and is not counted. A slot that moves is
  `manualOverride: true` with `percent = marginOver(new purchase, new price)`, as the product form leaves a typed price.
  When the purchase price moves, an unticked slot keeps its PRICE and only its margin follows
  (`marginsAfterPurchaseChange`): the form's cascade would move the price, which a run must not. "Other prices" scales
  every `customPrices`, `tagPrices` and `categoryPrices` entry alike.

- ⚠ **A write is held to the article's `updatedAt`.** Batches of 1 000, read with the price fields only, one
  `bulkWrite` of dotted `$set`s each, `timestamps: false` with one stamp for the batch. An article saved between the
  read and the write is read and planned again once, then left and counted as `skipped`. Writing a whole subdocument
  array instead would undo what a person saved meanwhile.

- **The audit is Bulk Pricing's:** one `bulk_price_adjust` entry for the run (its prices, ids, filter and counts) and
  one `update` per changed article with each price before and after, under one correlation id (`priceRunEntry`,
  `priceArticleEntry`). A keyed run (below) writes them in each batch's transaction. Without a key the article entries
  are written AFTER the answer, like every `createAuditEntry` (`recordAuditEntries`, insertMany in thousands): a whole
  catalogue (25 000 articles, three prices) took 13 s for the prices and 10 s more for the entries on the dev PC. Bun
  cuts a request at Elysia's 30 s (`idleTimeout`, measured on production 2026-12-14), so the route gives its own 255 s
  (`lib/long-request.ts#allowLongRequest`, platform/server.md).

- **A confirmed run is applied once** (#1231, `services/biz/price-update-run.service.ts`, the run is `PriceUpdateRun`).
  The dialog sends one `Idempotency-Key` per confirmed run (`product-price-update#createRunKeys`), the same on every
  retry of it, even after the dialog was closed; a new one once the run answered or the choice changed. Same key and
  body: the run's outcome, the whole run's counts; 409 `idempotency_in_progress` while a request holds its lease (the
  dialog says it is still running and offers "Check again"); once that request died (its lease lapsed, or it failed
  and let go), the request goes on with it. Another body: 422 `idempotency_key_reused`. No key: as before. A dry run is
  never keyed.
  - ⚠ **Each batch commits in ONE transaction**: its prices, their audit entries, the run's `cursor` (the batch's last
    id) and counts. A batch's prices written outside it would be prices the cursor does not know, and the run that goes
    on would apply them twice. The commit names its `holder` and the cursor it left: a request whose lease lapsed
    under it commits nothing more.
  - ⚠ The articles go in id order (`priceUpdateScope` sorts them), and a run that goes on reads the scope again and
    takes only the ids after the cursor: never from the start, never from a list kept elsewhere.
  - Entries that fail alone never fail the prices (D-6): the batch commits again without them, logged and counted.

## Products Import (2026-12-14, #1225)

The Products page's Import takes back the Excel file its Export writes, any of its columns in any order:
`POST /warehouse/product/import` (multipart `file` + `options` JSON, `products.edit`), contract `config/product-import.ts`,
service `services/biz/product-import.service.ts`, parsing `product-import-parse.ts`, the dialog
`ui-shared/components/product-list/ProductImportDialog.vue` with its pure half `product-import-dialog.ts`. A preview
(`dryRun`) writes nothing; the apply saves the ticked fields.

- **Matched by SKU only**: exactly, trimmed, in the org, inactive articles too. An SKU no article has is reported and
  never created; one two articles share is skipped (`ambiguous`); one the file repeats applies its first row only.
- **A restated or empty cell changes nothing.** A field changes only when it is ticked and the value differs, so a
  re-run of the same file changes nothing and a person may delete the columns they do not mean to change.
- **Each article is saved the way the form saves it**, through `product-save.service.ts` (the PUT's own body, its audit
  and its tags). A tier's price from the file is a price set by hand: `config/price-precision#fixTierPrice`, the
  form's own rule (fixed, its margin over the purchase price); a purchase price that moves carries the tiers that
  follow it, as the form's cascade does (`tiersFollowPurchase` in the answer). A category the file names that does not
  exist is created once, for every row that names it, and only with `categories.create`.
- **Stock only as a completed inventory count**, one per warehouse with its adjustment movement, through the count
  page's own completion (`inventory-count-complete.service.ts`, the lease kept). The quantity is never ticked by
  itself. The `stock` column needs its warehouse: the one the file's header block names as its filter, else the org's
  only one, else the person picks it (the select's "none" makes the column change nothing); `stockByWarehouse` names
  its warehouses by name. Only the warehouses the file names change.
- **The headings are found in any of the four languages**: the dialog sends the Export's own heading words
  (`exportHeadings` / `fileHeadings`) of all four catalogues, and the service finds the heading row by them. ⚠ A heading
  renamed in a catalogue stops the import from reading a file exported before under the old word: keep the old word
  beside the new one (`headingsIn` takes a list, as the unit's two words show).
- ⚠ **exceljs's streaming reader breaks Cyrillic**: 4.4.0 decodes each 16 KB piece of a part's XML on its own, and a
  letter cut there comes out as two U+FFFD. An unchanged Bulgarian export of 25,000 articles previewed six changes and
  three new categories with broken names. `reporting/excel/read-sheet.excel.ts` reads a sheet whole when a streamed
  cell holds U+FFFD (`damaged`): for a large Bulgarian file, always in practice (~450 MB at its peak for 25,000 rows
  and 24 columns). A file exceljs's non-streaming writer wrote is read whole anyway, so a test of the reader writes
  its file with the streaming writer, as `unit/read-sheet.test.ts` does. Never trust the streaming reader alone with
  text that is not ASCII.
- **No transaction across the import.** The categories are made first, the articles saved eight at a time, each on its
  own, the counts last; a failure half way leaves what was written, and the same file run again applies only what
  still differs.
- **One request, no background job.** Measured on 25,000 articles with 13 tiers (in-memory Mongo, 2026-12-14): a
  preview 7 s, an apply of 1,000 rows changed 12 s, an apply of every row changed in one field 59 s. ⚠ Past Elysia's
  30 s: Bun cuts the connection with the handler still running (measured in production's scripts pod, 2026-12-14: a
  40 s handler cut at 32 s), so the route calls `lib/long-request.ts#allowLongRequest` first, 255 s, the most Bun
  takes (platform/server.md). An import that outruns even that reads as failed while the server
  finishes it; the same file run again applies only what still differs.
