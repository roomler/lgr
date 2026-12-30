# History: Warehouse, products, pricing and orders

What was built in this area, release by release: tag-based pricing and price tiers, orders and reservations, stock bookings, the external warehouse, supplier facts.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/warehouse.md`](../../.claude/rules/warehouse.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## Tag-Based Pricing

Products support custom pricing based on contact tags. Each custom price entry can have:
- **Name** (required), **price**, optional **minQuantity**, **validFrom/validTo**
- **Contact** (specific customer) and/or **Tags** (multiselect contact tags)

**Price resolution chain** (each step overrides previous): base selling price → category price → tag price (lowest match) → **price tier (filtered slot)** → contact custom price → user override.

- **API**: `GET /api/org/:orgId/pricing/resolve?productId=...&contactId=...&quantity=...` returns `{ finalPrice, steps[] }`
- **Service**: `packages/services/src/biz/pricing.service.ts` — `resolvePrice()`
- **UI**: `PriceExplainButton` (info icon on invoice line items) opens dialog showing the full price derivation chain
- **Product form**: Unified "Custom Prices" tab with contact autocomplete + tags multiselect (TagInput)
- **Data model**: **`Product.priceTiers[]`** (canonical since 2026-04-21, 10-slot cap) — each tier `{ name, percent, finalPrice, manualOverride, contactIds?, tags?, minQuantity?, validFrom?, validTo? }`. Tiers with filters participate in resolution; filterless slots are storage-only (used as `price1..price10` columns in goods-receipt flow). **LEGACY**: `Product.tagPrices[]` + `Product.customPrices[]` — still read by `resolvePrice()` for backward compat; UI no longer writes them. Existing records continue to work; new pricing flows through `priceTiers[]`.
- **Tier-name tags convention**: seeded sales tiers carry `tags: [<tier name>]` (e.g. `"Цена 4"`) — tagging a contact with the same name selects that tier via resolution step 4 (legacy per-client price groups). The cost tier (`Доставна цена`: the STORED name, drawn as „Цена с ТО" since 2026-11-15, see below) and zero-price slots stay filterless (display-only). Wiring: `scripts/assign-price-group-tags.ts` (tags tiers + derives contact groups from imported invoices; dry-run default). PriceCombobox never overwrites a loaded line's stored historical price (`auto-apply-resolved=false` for `line.loaded`); `listPriceOptions` mirrors `resolvePrice` for its resolvedKey.
- **Product form "Pricing" tab**: 10-row compact tier table. Always-visible columns: Name / % / Final Price. Filter chips (Contact, Tags, Min Qty, Validity) reveal optional columns. Editing `purchasePrice` cascades into all non-overridden tiers; editing a tier's `finalPrice` sets `manualOverride=true` (shown with lock icon).
  - **Since 2026-11-12** the table begins with two unnumbered rows, the purchase price and the selling price: the SAME models as the fields above (never tiers, never sent as such), shown to whoever sees the field above (`seesCosts`, `seesSelling`).
  - **A price keeps four decimals and a margin three** (0.0472, 2000.555): `config/price-precision` is the one rule (in `config` since 2026-11-15 so the server and the scripts read it too; `ui-shared/composables/price-precision.ts` re-exports it. `roundTo` rounds the figure as WRITTEN, not `toFixed`'s double; `priceAtMargin`, `marginOver`), used by the form and by the goods receipt's cascade (`gr-product-update.ts`), so both give an article the same price. The form rounded a price to the cent and a margin to a tenth until then.
  - `ui-shared/components/DecimalField.vue` shows such a figure with every decimal at rest. ⚠ It emits only for what was TYPED, already rounded: a figure it was only handed is shown rounded and never written back (an import's 0.047231 stays until somebody changes that price), and a Ctrl+S with the field focused stores no fifth decimal.
  - The figures' columns have widths of their own (`th` hints, the fields' `min-width` in `ch`), and a column with no width takes the rest (`spareColumn`): in a table whose every column names a width the browser shares the slack out among them all. With every filter shown in a narrow window the table scrolls sideways before a field is cut. `e2e/tests/product-form.spec.ts` measures the room at 1366 and 1920.
- **`Product.tariffCode`** (2026-11-12): the customs tariff number, free text, trimmed, ≤ `PRODUCT_TARIFF_CODE_MAX` (50), absent or empty when not kept. On the form's Edit tab after the name (lines: SKU, Name, Tariff code / Type, Category, Unit / Barcode, Description, Tags / Active). Not searched, not a list column, not on any document yet.
- **`Product.code`** (2026-12-07): the article's code in the org's previous system (an internal number, an EAN, a customs number, 4 to 13 characters in the first shop's data), text so its leading zeros stay, trimmed, ≤ `PRODUCT_CODE_MAX` (50), **not unique**. Wired as `tariffCode` is (model, DAL entity, both route schemas, the form, the web API types). The form's Edit tab is three per line since: SKU, Name, Description / Type, Category, Unit / Tariff code, Code, Barcode / Tags (whole line) / Active.
  - **Searched like the SKU**: the mirror `codeLower` is the OPTIONAL tail of `searchLower` (`SearchFieldConfig.optional`), appended after its own separator only when the article has a code. An article without one keeps exactly the value it had, so the field needed no backfill and no migration, and the index-only search stands. The per-field search (`PRODUCT_SEARCH_FIELDS`, `PRODUCT_SEARCH_LOWERED`, the switch back and the fallback for an article without the field) names it too. No index on the code: the search reads `searchLower`.
  - A "Code" column on the Products list and the product dialog, on the cog (hidden by default), not sortable. The till's exact-code lookup (barcode, then SKU) is unchanged; its third rung, the grid's search, finds a unique code.
- **`Product.code` editable with the products a document updates** (2026-12-08): the Code column of a bill's and a
  goods receipt's line grid is an input while the document updates its products, exactly as the Tariff Code column
  has been since 2026-12-07. `applyProductUpdates` takes `code` (text, trimmed, at most `PRODUCT_CODE_MAX`; empty
  clears it) and writes `codeLower` beside it, since a bulkWrite runs no mirror hook; `ui-shared/LineCodeField.vue`
  (was `LineTariffCodeField.vue`) serves both codes in both grids.
- **`Product.tariffCode` searched** (2026-12-08, owner; it was display only since 2026-12-07): wired as the code is. Its mirror `tariffCodeLower` is the second OPTIONAL part of `searchLower`, after the code's, so the search reads it from the search index's keys (`{ orgId, searchLower, isActive, _id }`) like every other part; no index on the tariff code alone, which no query would read. Every product search finds an article by it: the Products list, the line pickers, the till and the cash-sale catalog, the stock levels, the ledgers' article filter. `applyProductUpdates` (a bill or a goods receipt „With product update") writes the mirror beside the code in its `bulkWrite`. The codes stored before had no mirror, so `scripts/backfill-product-search-field.ts` now fills the optional parts' mirrors from their sources (`OPTIONAL_SOURCES`), then the field: run once after the deploy (done on prod 2026-12-08; a dry rerun found nothing left).
  - **A row leaves `searchLower` out** (2026-12-08). FR-30.7's article row (`fields=list`: the Products list and its pickers) dropped the mirrors but kept the field they are joined into, which FR-30.11 added after it, so every row carried its text a second time, lowered. `config/list-rows.ts` names it with the mirrors now, and `integration/list-projection.flow.test.ts` stores its articles with every mirror and the field, which it could not see before.
  - **Matched from its start** (2026-12-08, owner, the same day). A customs code reads chapter → heading → subheading, and a keyword matched anywhere in it found unrelated goods: „1000" found every code with 1000 inside (82051000). A keyword now finds a tariff code only where it starts („7318" and „731815" find 73181552), or where a group of it starts when the org writes it in groups („8205 10 00", typed as written). The part is `SearchFieldConfig.fromStart`: appended after its own mark U+001E instead of the separator, so the search tells it apart (`buildProductSearchFilter` reads what is before the mark as it always did and what is after it from word starts; the per-field search does the same through `PRODUCT_SEARCH_FROM_START`). The read stays index-only: a pattern with `|` is never a "simple" regex to the planner, so the bounds stay the org's keys and the pattern is still tested on them. A field written before the mark (the code after a separator) is matched anywhere, as before, until the backfill rewrites it: run once after the deploy. The article's `code` is still matched anywhere, as the SKU is.
  - **Filled by `scripts/import-product-codes.ts`** from a PlusMinus stock snapshot (`storeAvailability_*.json`): only `СТОКИ:` entries carry a `code`; matched to the org's article by name (`scripts/lib/snapshot-match.ts`: the folded name, then `looseName`, compare-stock-api's second pass), dry run by default, `--execute` writes `code` + `codeLower` by a `bulkWrite` that names the org, the article and the code it read. A name with several articles, or an article several entries name, is never written.
- ⚠ **A route's body schema is a whitelist.** Elysia drops a field the schema does not name and answers 200. `PUT /warehouse/product/:id` never named `type`, so the form's Type select did not save on an existing article until 2026-11-12. `integration/product-form-fields.flow.test.ts` reads the form's own fields out of `ProductFormView.vue` and holds each one to the update route: a field added to the form must be added to both schemas.
- **Goods-receipt with product update**: `POST /warehouse/movement/with-update` — atomic via Mongo transaction. Updates product fields (purchasePrice, sellingPrice, priceTiers, type, category, unit) AND creates the stock movement in one session. Requires replica set. On failure, transaction aborts → full rollback, no partial state. Audit-log: one entry per product update + one for the movement, correlated by movement id.
- **Invoice lines**: `priceExplanation: IPriceStep[]` persisted for audit trail (types: `base | category | tag | contact | tier | override`)
- ⚠ **A price the person typed or picked is pinned, on every document** (`pricePinned`, `PriceCombobox#chosen`), so a resolved one does not come back over it on a quantity edit or a restored draft. `update:modelValue` cannot say so: a resolved price arrives by it too. A draft from before this has no pin, and its trail's `override` step stands in. A change of contact still re-resolves every line.
- **Backfill**: `bun run scripts/backfill-price-tiers.ts [--execute] [--org slug]` — idempotent, seeds 10 default slots with `percent=0, finalPrice=sellingPrice`, no filters
- **„Доставна цена" is a KEY; it reads „Цена с ТО" (owner, 2026-11-15).** The slot's stored name did not change:
  `priceTiers[].name`, `PRICE_TIERS`, `COST_TIER_NAMES`, the importers' column mapping and the tier-name tags find it
  by `Доставна цена`, and PlusMinus's „Доставна цена" / „Дост. цена" and a receipt's „Цена" keep filling it. What a
  person READS comes from one table, `config/price-tiers#tierLabel(name, locale, form)`: bg „Цена с ТО" in both
  forms, en "Trade-discount price" / "Price with trade discount", de, mk.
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
- **`purchasePrice` is „Цена 2" / 1.2, not the delivery price (owner, 2026-11-15).** PlusMinus keeps no buying price,
  and "Доставна цена = Покупна цена" was wrong. One function: `config/price-tiers#purchasePriceFromTier2` (four
  decimals, a half goes up, null without a „Цена 2" above 0).
  - **A product an import CREATES** takes it when its row carries a „Цена 2" (`purchasePriceForNewProduct`:
    `newProductDoc`, `receive-new-products.ts`, `seed-products.ts`, `import-regal-pz.ts`), the delivery price
    otherwise. The delivery price still fills its slot and opens avgCost; each slot's `percent` is over the purchase
    price.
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
  - D-2 (`applyLinkedBillPrices`) also replaces a purchase price that is still the approximation, but only by a
    price the bill states itself (one that differs from every receipt's cost): a bill entered in LGR is where the
    real one comes from, and one that repeats an imported receipt's cost would put the delivery price back.

---

## Orders: ORDO (external) + ORDI (internal) + RES reservations (2026-07-26; split 2026-08-15)

Three linked invoicing document families (none is an Invoice `type`):

```
ORDI (InternalOrder, client demand)          ORDO (Order, supplier supply)
  lines[{product, qty, deadline}]              supplierGroups→lines→allocations
        ▲                                            ▲
        └────────── RES (Reservation) ───────────────┘
          source: 'stock' (free WH stock) | 'order' (ORDO allocation)
                        │ orderRef.reservationId on invoice lines
          conversion sales invoice → dispatch → delivered
```

- **ORDO** (`packages/db/src/models/order.model.ts`, model name `Order`): supplier groups → lines (product, qty, expectedUnitPrice) → warehouse **allocations**. Counter keys `ORDER`/`DRAFT_ORD` **unchanged** across the ORD→ORDO rename — numbering continues, display prefixes now `ORDO`/`DRF-ORDO` (historic ORD- numbers untouched; migration copies any legacy year-0 `ORD`/`DRF-ORD` display sentinel onto the counter keys). Status: draft → sent → partially_received → received → completed/cancelled. Embedded `reservations[]` subdocs are DEPRECATED (read only by the migration; strip phase empties them).
- **ORDI** (`internal-order.model.ts`, `InternalOrder`): client order for future delivery — `contactId`, `requestedDeliveryDate` (drives priority; rank = urgent>high>normal>low, then earliest deadline, then createdAt; no-ORDI reservations rank last), optional preferred `warehouseId`, flat lines `{productId (req), quantity, expectedUnitPrice?, pricePinned?}` (`pricePinned`: the price was chosen on the line and is what `/convert` charges, see "price-select" above; absent: an indication) + derived per-line `reservedQuantity/invoicedQuantity/deliveredQuantity`. Sequences `INTERNAL_ORDER`/`ORDI` + `DRAFT_ORDI`/`DRF-ORDI`. Status: draft → confirmed (number issued) → partially_delivered → delivered (derived from dispatch) → completed (manual, releases open RES) / cancelled (draft/confirmed only, cascades RES).
- **RES** (`reservation.model.ts`, `Reservation`): numbered hold (`RESERVATION`/`RES`, direct issue) linking demand (contactId, optional internalOrderId/LineId) to supply (`source: 'stock' | 'order'` + warehouseId; order-source carries orderId/groupId/lineId/allocationId). Derived `invoicedQuantity/dispatchedQuantity/invoiceIds` from LIVE outgoing type-'invoice' docs only (converted proformas/bills never count). Status active ↔ fulfilled (auto), cancelled terminal with `cancelReason: manual|preempted|internal_order_cancelled|external_order_cancelled|released` + `preemptedBy`. Holds: stock-source = `qty − dispatched` while active (availability-validated at create); order-source = old formula `min(Σ(qty−dispatched), received−Σdispatched)` per allocation, only while the ORDO is sent/partially_received/received (draft-ORDO RES records intent, holds nothing). Reopen rule: a void only reactivates a fulfilled RES if its ORDI is still live — closed demand shrinks instead (no zombie holds).
- **Sync engine** (`services/biz/reservation.service.ts`): decomposed into `recomputeOrderReceipts` / `recomputeReservations` / `recomputeInternalOrder` / `syncReservedQuantities` (now reads the Reservation collection). Public entry points kept: `syncOrderDerivedState(orgId, orderId)` and `syncOrderForInvoice(orgId, invoice)` — the latter walks doc `orderId`/`internalOrderId` AND line `orderRef.{orderId,internalOrderId,reservationId}` (mixed-source conversion invoices may have no doc orderId). Invoice hooks: POST create (after the cash-sale rollback block), PUT, DELETE, send, receive, void, proforma-convert, bill-import convert. `applyReservationCancel`/`reservationReleasable` implement release semantics (fully-open cancel keeps quantity for audit; partially-consumed shrinks to consumed).
- **Ops layer** (`services/biz/reservation-ops.service.ts`, throws `ReservationOpsError{statusCode}`): `createReservation` (validates availability / allocation capacity / ORDI line open demand / contact match), `cancelReservation {quantity?}` (releasable = qty − max(invoiced, dispatched)), `preemptReservation` (Mongo txn, releasable re-checked on the session read → concurrent preempts serialize, loser gets 422; beneficiary RES inherits the supply source), `reserveAvailableForInternalOrder` (one-click stock cover, preferred-WH first), `getInternalOrderSuggestions` (per short line: freeStock / unreserved incoming (+`late` vs deadline) / preemptable ranked most-deferrable first with equal/higher-priority demand excluded, caps 20 + totals, supplierHint from the latest ORDO carrying the product), `completeInternalOrder`, `cancelInternalOrder`, `generateExternalOrder` (txn: new/append-to draft ORDO grouped by supplier + order-source RES per line).
- **Availability precision** (`invoicing.service.ts` + `stock-transfer.service.ts`): reservation-backed lines are exempt via a per-RES **budget per validation call** (`loadReservationBudgets`: the RES's hold — open = qty − dispatched, and for an order-source RES also capped by its allocation's received − Σdispatched, 0 while the ORDO isn't holding, one pool per allocation — shared across the doc's lines: N lines on one RES can't each claim the full hold; excess competes for free stock). ⚠ Until FR-22.5 an order-source budget ignored receipt, so an invoice dispatched a sent-but-unreceived ORDO's units: stock 404 → −10 (B-7). `checkCrossWarehouseAvailability` + `/stock-availability/check` accept per-line `reservationId` (both UI callers send it). Invoice POST/PUT guard `validateReservationLineRefs`: only outgoing sales invoices may reference reservations (bills/cash sales/notes → 422) and Σ live invoiced per RES ≤ RES.quantity (422 with remainder).
- **Controllers**: `order.controller.ts` — CRUD + `/send` `/cancel` (live-invoice check spans doc orderId + line orderRef.orderId + RES invoiceIds; cascades RES with `external_order_cancelled`, returns `affectedInternalOrders`) `/complete` (releases open RES remainders) `/release` (legacy alias → RES cancel) `/convert {contactId}` (over RES docs via shared `lib/reservation-convert.ts` builder — same `planConversion` rule as the ORDI convert) `/peek-next` `/export` (internal sheet reads `ctx.reservations` grouped by allocationId); PUT guards allocations against Σ non-cancelled RES (409). `internal-order.controller.ts` — CRUD + `/confirm` `/complete` `/cancel` `/convert` (open RES → one draft invoice, doc `internalOrderId`, per-line full orderRef incl. `orderId`; only what can be dispatched: `planConversion` caps an order-source RES at its allocation's received − dispatched − what live drafts claim, returns the rest as `waiting`, and answers 422 `awaiting_receipt` instead of an empty draft) `/reserve-available` `/suggestions` `/generate-external` `/peek-next`; PUT guards lines vs Σ RES/delivered. `reservation.controller.ts` — list (enriched names + computed late/shortage flags) + create/cancel/preempt. All mounted in `unified.ts`.
- **Invoice model**: doc `orderId`/`orderGroupId`/`internalOrderId`; per-line `orderRef {orderId?,groupId?,lineId?,allocationId?,reservationId?,internalOrderId?,internalOrderLineId?}` (all-optional) + `sourceText`; indexes on `{orgId,orderId}`, `{orgId,internalOrderId}`, `{orgId,'lines.orderRef.reservationId'}`. The form round-trips orderRef verbatim (document-payload).
- **Migration**: `scripts/migrate-order-reservations.ts` — preflight (embedded `_id` uniqueness, loud failure; display-sentinel copy) → `--execute` UPSERT (RES doc per embedded subdoc, **preserving the subdoc `_id`** so historic `orderRef.reservationId` resolve; closed orders normalise qty to max(invoiced, dispatched); qty-0 `/release` leftovers → cancelled('released'); re-runs refresh counters) → deploy → `--strip` (re-upserts, verifies per-(product,WH) hold parity, empties embedded arrays, re-materialises StockLevels). Zero hold-loss sequence: execute → deploy → strip.
- **ORDO-aware purchase import**: unchanged mechanics — `POST /bills/import/draft` accepts `orderId`; ladder alias → exact → AI-vs-order-candidates; bills carry `orderRef {groupId,lineId,allocationId}` (NEVER reservationId — 422). Skill `.claude/skills/import-purchase-invoices/` + `scripts/import-purchase-invoices.ts` are prefix-agnostic (resolve by number search). **Ops:** ORDO-received deliveries must not ALSO be booked by the daily `receive-stock` import.
- **UI** (labels renamed 2026-10-25, see the next section: Internal → **Incoming**, External → **Outgoing**): nav group "Orders" → Internal Orders (`/internal-orders`, InternalOrdersView + InternalOrderFormView with coverage chips, Reserve-from-stock, Cover-shortages dialog (free stock / incoming / preempt with confirm), Generate-external dialog with supplier hints), External Orders (`/orders` — paths/route names unchanged for e2e; OrderFormView: allocation editor + read-only RES panel + per-allocation Reserve-for-client dialog; convert dialog fed by linked RES), Reservations (`/reservations`, ReservationsView with source/late/shortage indicators + cancel). Sequences page groups: order/internal_order/reservation. i18n ×4 (en/bg/de/mk): nav keys, `invoicing.status.{confirmed,partially_delivered,delivered,active,fulfilled}`, priority/coverage/preempt blocks.
- **Tests**: `order-reservations.flow` (7-case behavioral contract over RES docs), `order-import.flow`, `order-sheet-export`, `reservation-migration.flow` (preserved ids, upsert refresh, hold parity, strip), `internal-order.flow` (budgeted exemption incl. N-lines-one-RES, delivered statuses, void-after-complete no zombie hold, cascades), `reservation-preempt.flow` (partial/concurrent preempt, suggestions ranking, generate-external rollback, cross-WH exemption).

## Orders: the customer order prints (2026-11-16)

An ORDI had no printed form: nothing to hand a client, nothing an e-mail could attach.

- **The sheet** — `reporting/pdf/customer-order.pdf.ts` + `customer-order.i18n.ts` (en/bg/de/mk), in the
  supplier sheet's family (markdown through `markdownToPdf`; `buildCustomerOrderMarkdown` is exported so
  the layout is tested without a browser). The title says where the order stands: confirmed and later
  „ПОТВЪРЖДЕНИЕ НА ПОРЪЧКА", a draft „ПОРЪЧКА (ЧЕРНОВА)", a cancelled one „ПОРЪЧКА (ОТКАЗАНА)"; a
  status it does not know is never called a confirmation. Then the number, the date and the requested
  delivery date; the supplier (the org) and the customer (the contact); the lines as № / article / SKU /
  quantity / unit, a line's own words before the catalogue's; the notes, cut at 500 characters; the
  terms; the "generated on" foot, on the org's own day.
- ⚠ **No price, no amount, no total, on purpose.** A line's `expectedUnitPrice` is an indication unless
  it is pinned, and the invoice may charge the client's own price: a figure on a confirmation is read as
  agreed. It also leaves nothing to redact, so every role gets the same page.
  `unit/customer-order-sheet.test.ts` fails when a money word or one of the order's figures reaches it.
- A draft shows **no number** (FR-22.18: its `DRF-` number goes on confirm). The file is still named
  `<orderNumber>.pdf`.
- ⚠ **Stored text is printed as text**: every name, description and note goes through the renderer's
  `mdText` (see „A printed page runs nothing and fetches nothing"). A new field goes through it.
- **One function**: `renderInternalOrderPdf(orgId, orderId, { locale })` in
  `api/src/invoicing/lib/internal-order-pdf.ts`, with `renderInvoicePdf`'s result shape
  (`{ok, buffer, filename, order}` or `{ok: false, status: 404 | 503, message, detail?}`). The route calls
  it, and so does the mail of the list's ticked orders (kind `internal-order`, „A list's ticked
  documents by e-mail"). Every read names the org (the contact and the
  articles too), a malformed id is 404, and it writes nothing.
- **Route** `GET /org/:orgId/invoicing/internal-orders/:id/export?locale=`. Its gate is `canExport`
  (`sales-docs.export`) ON TOP of the order's read rule (`orders.view`). Both route tables resolve it by
  the existing `invoicing/internal-orders` prefix: no row was added.
- **UI**: „Печат" on the form (`print-order`; an edit not saved yet is saved first, as Confirm does) and
  in every row of the list (`print-order-row`). Both show to `sales-docs.export` and download through
  `useCustomerOrderPrint` → `downloadAsSession`, in the user's language. No new i18n key.
- **Tests**: `unit/customer-order-sheet`, `integration/internal-order-print.flow`,
  `e2e/customer-order-print.spec` (in the `invoicing-inventory` project).

## Orders: client reservations where the order is (2026-10-25, #203)

- **Names.** In all four UI languages the ORDI is an **incoming order** (bg „Входяща поръчка", de
  „Eingehende Bestellung", mk „Влезна нарачка": the client's order comes IN) and the ORDO an
  **outgoing order** („Изходяща поръчка": ours goes OUT to the supplier); the API's messages say the
  same. ⚠ Only words changed: the models (`InternalOrder` / `Order`), the paths
  (`/internal-orders`, `/orders`), the route names, the i18n KEYS (`nav.internalOrders`,
  `nav.externalOrders`), the counters and the ORDI/ORDO prefixes are untouched.
- **Reservations are staged in the ORDO form and saved with the order** — the form no longer posts
  each one at once, which is why a NEW order could not take any. `POST`/`PUT /invoicing/orders`
  accept `reservationChanges: {create[], update[], cancel[]}`
  (`services/biz/order-reservations.service.ts#saveOrderWithReservations`) — ⚠ not
  `reservations`, the deprecated embedded array the controller still ignores. A create names its
  allocation by `allocationId`, or by the `clientKey` of an allocation added in the same save:
  `assignSubdocIds` gives the new subdocuments their ids before the write so the reservation can
  point at one. One transaction holds the order and every change; a refused change saves nothing.
  - `planOrderReservations` (pure) keeps an allocation at or above what its live reservations hold:
    untouched in this save → the legacy **409** message ("…cancel or preempt them before shrinking"),
    changed in this save → **422** naming the allocation.
  - The form keeps `staged {creates, updates, cancels}` and shows them in each line's own
    **client-reservations grid**, a nested, collapsible row under the line, separate from the
    allocation editor, grouped by allocation with „Резервирай за клиент" per group. Its status column
    reads "new" / "cancelled on save". A line holding live reservations opens that grid by itself.
    The open/closed state of both expanders survives the reload after a save (`wasOpen` in
    `loadOrder`), and neither counts as an edit (`_expanded` / `_resExpanded` are kept out of the
    pending-changes snapshot). The P7-who walk reads the grid as the row right under the line. ⚠ After a save
    the staged changes go **in the same tick** the reloaded reservations arrive
    (`loadOrder(id, { clearStaged: true })`): clearing them before the request left the allocation
    empty while the order reloaded, and whatever was typed in that window was lost — the e2e caught
    it. Complete / Cancel order drop them too (a closed order can never save them); Send keeps them.
- **Change, and reserve again.** `POST /invoicing/reservations/:id/update {quantity?, contactId?}`
  (`updateReservation`): never below the consumed `max(invoiced, dispatched)`, raised only within
  free stock / the allocation's free room / the ORDI line's open demand; the client changes only
  while nothing is consumed and no ORDI fixes it. `POST /:id/repeat` (`repeatReservation`) makes a
  cancelled reservation again as a NEW numbered one carrying `repeatOf`. ⚠ The unique partial
  index `{orgId, repeatOf}` is what makes that once-only: a second click answers the first copy
  with `created: false`.
- **Where a product stands**: `GET /invoicing/product-supply/:productId`
  (`services/biz/product-supply.service.ts`; read rule: invoicing OR inventory read) → per warehouse
  onHand / reserved / available / incoming / reservedIncoming / planned, the expected deliveries (sent
  or partly received ORDO lines, outstanding quantity, the clients holding it) and the product's
  reservations. A draft ORDO is `planned`, never `incoming`: nothing was ordered yet. Shown on the
  product's Stock tab (`inventory-ui ProductStockView`), linking into invoicing via `appHref`.
- **On the Products list** (FR-22.45/.46/.48): `GET /warehouse/stock-level/by-products`, the call the
  list already made for its stock badges, also returns `supply: {[productId]: {reserved, incoming,
  reservedIncoming, planned}}` from `getProductsSupplyTotals`. It runs the stock tab's own steps
  (`loadSupplyDocs → incomingAllocations → warehouseFigures`), so there is no second definition of
  "reserved" or "incoming", and three queries serve a page of any size. With `warehouseId` the badges
  AND the totals describe that warehouse only. „Резервирано" / „Поръчано" follow „Наличност", which
  now precedes „Мярка"; each non-zero figure opens the stock tab. `GET /warehouse/product?isActive=
  true|false` (`true` is `$ne: false`: a product without the flag is active); without it, both, as
  every picker expects. The list defaults to active articles (`status` in the URL, a declared
  default), and shows its „Активен" column only when deactivated ones can be listed: that width is
  what keeps the row actions inside 1366 px. Tests: `integration/products-supply-list.flow.test.ts`
  (parity with `getProductSupply`, 5 queries for 5 or 50 products), `unit/grid-column-order.test.ts`;
  the P1 walk goes 6 → 5 clicks through the figure's link.
- **Lists and the ORDI form.** ReservationsView: Source is the ORDO number (linked) or "Stock", the
  ORDI is linked, quantity edit (`ReservationQuantityDialog`) and reserve again, `source` filter in
  the URL. InternalOrderFormView: each line's reservations in a sub-row; a reservation action
  refreshes only the reservations and the derived quantities (`refreshReservations`) — the
  whole-form reload it used threw unsaved line edits away.
- `DELETE /orders/:id` (drafts only) cancels the draft's reservations (`external_order_cancelled`)
  instead of leaving them pointing at a deleted order.
- **A reservation has a screen (FR-22.37).** Made on the Reservations list
  (`ReservationCreateDialog`), opened at `/reservations/:id` (`ReservationDetailView`, fed by
  `GET /reservations/:id` → `{reservation, detail}`: order + allocation, ORDI + line, every invoice
  naming it in any status with the quantity it takes, repeat-of / repeated-as, preempted from / to,
  user names). Every RES number links there, the product's stock tab through `appHref`.
  - The dialog offers only `GET /reservations/sources?productId=&contactId=`
    (`getReservationSources`), computed by the create's own rules: free stock per active warehouse,
    room on allocations of sent / partly received ORDOs, the client's open ORDI lines.
  - ⚠ `/reservations/new` (the „+ Нов" entry) is a REDIRECT to the list with `?new=1`, which the
    list strips once the dialog is open. A route rendering the list itself would give the grid
    another route name: the key of its column preferences and of its remembered filters.
  - Refusals carry a code: `ReservationOpsError(status, message, {code, …figure})`, spread into
    the body and said through `invoicing.reservations.errors.<code>` (`reservation-errors.ts`),
    inside the dialog. The English message is unchanged. `unit/reservation-screen.test.ts` fails when
    the service sends a code the UI does not know.
  - A release is `/cancel` with an explicit quantity, so one that raced an invoice is refused rather
    than freeing something else. All of an unconsumed reservation cancels it; anything less lowers
    it. Buttons „Не" / „Освободи резервацията", the same dialog in the ORDI form (no `confirm()`).
  - `POST /:id/repeat` takes the changes D-4 routes through it (another warehouse, client or
    order): a body naming `source` replaces the supply, one naming `contactId` / `internalOrderId`
    the demand (a client alone drops the ORDI link). Never the product, and still once. A one-click
    repeat refused for a shortage opens the create dialog in repeat mode, the shortage named (§5.7).
- **The order forms (FR-22 slice 4b).**
  - **Coverage has one rule**, `config/order-coverage` (`lineCoverage` / `orderCoverage`), used by
    the ORDI list, the ORDI GET and the form: `full` when what is HELD covers the line, `ordered`
    („Поръчана") when the reservations cover it but part waits on a DRAFT ORDO, else `partial` /
    `none`. A sent ORDO's reservation counts as held. ⚠ `onUnsentOrderQuantity` (per line),
    `reservationCoverage` and `shortQuantity` are derived on READ (`onUnsentOrders` in the
    controller), never stored: sending the ORDO changes them without touching the ORDI.
  - ⚠ **What the server derives per ORDI line (reserved, on unsent orders, invoiced, delivered)
    lives in `lineFigures`, OUTSIDE `form`.** The pending-changes snapshot is the form; a reservation
    action or Convert changes those figures with no edit, and inside the form they made an untouched
    order read „Незапазени промени" (FR-22.13). Both order forms re-take the snapshot after every load
    (`snapshot()` of `usePendingChanges`); the ORDO form only while nothing is staged.
  - The ORDI form opens a blank line once the last one gets an article; lines without an article
    are never sent (`productId` is required). „Резервирай от склад" names the lines it could not
    cover from the response's `short[]`, also when nothing at all was free.
  - `POST /internal-orders/:id/generate-external {orderId?}` appends to a DRAFT ORDO of any supplier
    (a new supplier gets its own group; a target that is not a draft answers 422 `order_not_draft`). The dialog
    preselects the newest draft carrying every supplier of its rows (`order-generate.ts`), else a
    new order, and shows each row's warehouse: the ORDI's, else the default one.
  - Hand-offs land on the next document (FR-22.35): generating opens the ORDO, Convert opens the new
    draft invoice and its message still says what stays reserved. Both forms list their invoices
    from `lookup.invoices` (`OrderInvoicesCard`, FR-22.36), each opening in its own form.
  - Cancel and Complete confirm first (FR-22.41, `OrderCascadeDialog`) with what they release,
    counted by `order-cascade.ts` on the server's rule (`reservationReleasable` > 0 on a reservation
    not cancelled): an ORDO names the ORDIs it lets down, an ORDI says what sits on stock and names
    the ORDOs. Cancel always asks; Complete asks when it releases something (the ORDO: or when
    changes are staged). Both still run through `doAction`, which drops staged changes.
  - The ORDI and ORDO actions pass the service's `{code, …figure}` through like the reservation
    endpoints; the ORDO's own cancel refusal is `order_has_invoices` (`ORDER_ERROR_CODES`).
  - The Reservations list's `search` matches the RES number, and the clients, articles (name or
    SKU) and ORDO / ORDI numbers it matches first — each resolved to at most 500 ids.
- **Tests**: `integration/order-form-reservations.flow.test.ts` (12), `integration/reservation-screen.flow.test.ts`
  (10), `integration/order-screens.flow.test.ts` (6), `e2e/tests/orders-reservations.spec.ts` (3),
  `e2e/tests/reservations-page.spec.ts` (5), `e2e/tests/order-forms.spec.ts` (10). The FR-22
  walks take the shorter routes and assert them (`e2e/tests/ux-budgets/p7-*`):
  P7-chain 27 → 26 clicks (the ORDO number is a link on the ORDI) → 18 (slice 4b: an article opens
  the next line, each hand-off lands on the next document, the invoice is issued on its own form),
  P7-repeat 4 → 3 („Резервирай отново" on the row), P7-who 2 + a second page → 1 (answered on the
  ORDO), P7-new 4 (a reservation made on the list). `e2e/tests/orders-product-autocomplete.spec.ts` (in `invoicing-inventory` since
  2026-10-27) checks the product search on both order forms: server search, ↓ keeps the results
  open, Enter picks. The invoice form's copy is `invoicing-product-autocomplete.spec.ts`.

## Flat 7-tab Product Route (2026-04-21)

Routes: `/inventory/products/:id/:tab` where `tab ∈ {edit|pricing|settings|stock|ledger|movements|levels}`. `/products/:id` redirects to `/edit`, `/products/new` to `/new/edit`. Shared `ProductTabBar.vue` component at top of both ProductFormView and ProductStockView navigates between siblings via named routes (works in both inventory-ui and desktop-ui). `new` mode disables stock/ledger/movements/levels tabs with "save first" tooltip.

## A stock booking is one transaction (FR-29 A, #794)

`confirmMovement` (`services/biz/warehouse.service.ts`) stores a movement's levels, cost layers and
`completed` together or not at all. Before, a line that failed kept what the lines before it had moved,
and each retry moved them again.
- The claim (`claimedUntil`) is still taken OUTSIDE the transaction, so a second confirm is told at
  once (409 `movement_busy`). A confirm that fails releases its own claim before it answers.
- **`{ session }` joins the caller's transaction** and starts none. The caller then commits or aborts
  both, and sends `stock.movement.confirmed` itself AFTER its commit (`announceMovementConfirmed`).
  ⚠ A caller that catches the booking's error must abort, never commit.
- ⚠ **Every write of the booking carries the session**: `adjustStock`, `moveLevel`, `createCostLayers`,
  `consumeCostLayers`, `restoreCostLayers` take it. A write without it commits at once, outside the
  booking. `movement-confirm-atomic.flow` reads the driver's own calls and fails on one.
- ⚠ **Never two operations at once on a transaction's session** (`Promise.all`). Both try to start
  the transaction, and `withTransaction` runs the whole booking again.
- A duplicate key inside a transaction aborts it, so a level two bookings create at the same moment
  makes the booking run again (`services/biz/transaction.ts#inTransaction`), not `adjustStock`'s
  land-on-the-row fallback.
- A cost-layer refusal is `StockBookingRefusedError`: 422 `no_cost_layer` / `insufficient_cost_layers`,
  with the article's name and SKU and the warehouse's name, on every route (`spaErrorHandler`). It
  was a 500 naming two ids.
- The repository methods take `{ select, session }` as their last argument (FR-32.14).
- **Issuing is one service** (FR-29 B, `services/biz/issue-document.service.ts#issueDocument`), behind `/send` and
  `/receive`. Each route keeps its checks, its questions and its claim (the `issue` lease). Then one transaction:
  the stock (joined), the issued number LAST (so a failed issue draws none), the status, only while the draft is
  still this request's (`heldBy`). Events, the audit row, the order and the prices come after the commit, in the route.
  - ⚠ **A retry finishes what an earlier attempt left** (`createInvoiceStockMovement`'s `resume`): per warehouse a
    completed movement carrying the document's id stands, a draft one is removed and booked afresh. It is never
    skipped: `/send` used to skip "a movement with this id exists", issuing the invoice with its goods unmoved.
  - `scripts/count-issue-leftovers.ts` (read-only, native driver) counts what older releases left: documents issued
    with a draft movement, drafts with a booked one.

## External warehouse (2026-11-16)

The owner's ask: a warehouse can be marked **external**: another site's warehouse, named in this org
so a transfer can say where the goods went or where they came from. No stock is kept on it here. The
movement is a document for the colleagues on the other side, who keep their own stock in their own
org; booking the other org's side waits until the two catalogues agree on names.

- **`Warehouse.isExternal`** (rules in `config/src/external-warehouse.ts`: pure, shared by the form
  and the server). Never default and external together: 422 `external_default`. A warehouse does not
  BECOME external while a `StockLevel` of it has `quantity != 0` or `reservedQuantity > 0`: 422
  `warehouse_holds_stock`, with `articles` (how many). External → own is always allowed. ⚠ That
  check reads the levels alone: a draft movement or an ORDO allocation that names the warehouse does
  not stop it.
- ⚠ **`GET /warehouse/warehouse` answers only the warehouses that keep stock.** Every picker in every
  app lists through this route, and none of them may offer an external one. `?external=include`
  answers all (the Warehouses page, the movement form, the movements filter), `?external=only` the
  external ones; any other value is the default.
- **The server's "default, else first warehouse" fallbacks skip one**: doc-import (`persist.ts`,
  `map-movement.ts#resolveWarehouse`), Files (`doc-pipeline`, `compare-snapshot`, `doc-reconcile`),
  `orders-from-products`. The ops scripts that list warehouses over the API get the default above.
  ⚠ The few that read `Warehouse` from the database themselves do not skip one.
- **Only a transfer names one, with a warehouse of our own on the other side**
  (`config/src/movement-warehouses.ts#movementWarehouseRefusal`, told `fromExternal` / `toExternal`
  by `services/biz/external-warehouses.ts#movementExternalSides`). 422
  `external_warehouse_not_transfer`: a movement of any other type names one. 422
  `transfer_without_own_warehouse`: a transfer names no warehouse of our own. Doors:
  `movement.controller` POST `/`, POST `/with-update`, PUT `/:id`, POST `/:id/confirm`;
  `/doc-import/convert`; `doc-import/commit.ts`; the movement form, before it sends anything. The
  flag is read at the door and never remembered on a draft, so a draft whose warehouse became
  external since is judged at `/confirm`. Opening stock writes levels past the engine, so it refuses
  one at its own door (422 `external_warehouse`). A transfer-only session (FR-26.7) writes both
  directions: an external warehouse counts as a named side.
- ⚠ **Completed, `fromWarehouseId` / `toWarehouseId` name only warehouses whose stock the movement
  moved.** `confirmMovement` books an external side as if the movement named none (no level, no cost
  layer; goods from one arrive at the line's cost, as a receipt's do) and, in the update that
  completes it, moves that id to `externalFromWarehouseId` / `externalToWarehouseId`. Every reader
  that derives stock from movements relies on it, and none reads the pair. ⚠ It is NOT a refusal in
  `confirmMovement`, which never refuses (see its note): the engine is the last line of defence for
  what passes no door (an import, a replay, a count, the legacy POS). A draft keeps the form's choice
  in the two stock fields.
- ⚠ **Goods from an external warehouse that say no cost arrive at what the article costs here**
  (`warehouse.service#costsAt`: the average of its level in the receiving warehouse, so the arrival
  moves no average; with no level, its purchase price; with neither, zero as before). A role that does
  not see costs posts `unitCost: 0`, and averaged in at zero every delivery from the other site
  pulled the average down. The line keeps the `unitCost` it said; `resolvedUnitCost` is what was
  booked. ⚠ Only for an external From. A transfer between two of our own warehouses arrives at what
  the goods cost where they left, whatever the line says (#778: the source level's average, the layers
  consumed, or the standard cost); a source with no level falls back to the line.
- ⚠ **A sale or a bill never names one.** `invoicing.service#stockBooking` refuses a document whose
  product line names an external warehouse (`stock_line_external_warehouse`): `/send` answers 400
  before a number is drawn, `/receive` 422, and the till's sale reports it as its stock error. No
  picker offers one on a document, so this is a warehouse that became external after the line was
  written (an order's allocation, a pinned default) or an API client. Booking nothing there would be
  a document issued with its stock unmoved, which is what the function's two older refusals exist to
  stop.
- **Reading the other side**: `fromWarehouseId || externalFromWarehouseId`. `sideIsExternal`
  (`config/external-warehouse`) is the one rule behind `fromExternal` / `toExternal` on the list, on
  `GET /:id` and on the print: booked, the pair says so; a draft, the warehouse as it is now. The
  list's `warehouseId` filter and its two name sorts follow the pair. ⚠ The `stock-movements` report
  and the product ledger read the stock fields alone: the external side is blank there. The digest
  files every transfer under „transferred", whichever way it went.
- ⚠ **A transfer posts no journal entry** (`createMovementValuationEntry` books receipts, dispatches
  and returns only), with an external side as without: goods sent to another site leave the stock
  and stay on the inventory account.
- **Print**: `GET /warehouse/movement/:id/export?locale=` answers `<movementNumber>.pdf`, draft or
  booked, to whoever may read the movement. `services/biz/stock-movement-document.service.ts`
  (`renderStockMovementPdf`: one function for the route and for anything that sends the sheet on),
  `reporting/pdf/stock-movement.pdf.ts` (`buildStockMovementHtml`), `reporting/stock-movement.i18n.ts`
  ×4. The title follows the type („Стокова разписка" a receipt, „Складова разписка" a transfer, a
  general title with a type row otherwise); then number, date, From / To with „(външен)", partner,
  reference, note, the lines (№, name, unit, quantity) and two signature lines. ⚠ No price and no
  total: a line's `unitCost` is a cost not every role sees (on a sale's dispatch, the sale price),
  and the sheet leaves the org. UI: Print on the movement form and on each row of the list
  (`web/src/modules/inventory/composables/useMovementPrint.ts`), downloaded as the tab's session.
- **By e-mail**: the movements list mails its ticked movements, each as this sheet (kind `movement`
  in „A list's ticked documents by e-mail"). Transfers open the dialog on „До един адрес": the
  colleagues of the other site. A draft and a cancelled movement are not mailed.
- **Screens**: `WarehouseFormView` (the switch; Default and External exclude each other),
  `WarehousesView` and `MovementsView` (a chip; the filter lists external ones marked),
  `MovementFormView` (an external warehouse is offered on a transfer only and is cleared when the
  type changes; a note says which stock the transfer changes; from an external one the line reads
  the destination's stock and no quantity is prefilled). Keys in `warehouse.*` ×4.
- **Tests**: `unit/external-warehouse.test.ts`, `unit/stock-movement-document.test.ts`,
  `integration/external-warehouse.flow.test.ts`, `e2e/tests/external-warehouse.spec.ts`
  (`invoicing-inventory`). ⚠ The spec names its warehouses to sort LAST and scrolls the picker: a
  warehouse is never removed, and a select renders only the rows in view, so leftovers sorting first
  would push the seed's warehouses out of the other specs' pickers.

## DIN/ISO Fastener Catalog + Product Tagging (2026-08-03)

Global reference collection **`din_catalog`** (model `DinCatalog`, no tenantPlugin — like ExchangeRate; explicit collection name) holds 165 DIN↔ISO/EN rows in 12 Bulgarian categories from the „DIN ↔ ISO/EN разширен каталог крепежни елементи" DOCX; data committed at `scripts/data/din-catalog.json`. `scripts/seed-din-catalog.ts` upserts it and (with `--org`) creates the 12 `ProductCategory` docs. `scripts/assign-din-tags.ts` derives **product tags from NAMES** — `DIN 933` (+whitelisted variants 7504-K/M/N/O/P/R, 125-A/B, 7380-1/2, 976-1; junk-proof against "- K 8.8" class markers), catalog cross-tags (`DIN 933`→`ISO 4017`, `EN 14399-4`→`DIN 6914`), canonical Cyrillic dimensions (`М8Х25`/`Ф90Х529`/`6Х70`, pipe fractions `1/2Х3/8` excluded), coating/material/strength (`ZN`/`BL`/`HDG`/`YELLOW ZINC`/`A2`/`A4`/`МЕСИНГ`/`6.8|8.8|10.9|12.9`) — via `$addToSet` + Tag vocabulary upserts, and **recategorizes** catalog-DIN products (first DIN wins; only out of „Общи"/the 12 unless `--force-category`; sets category+categoryId+categoryLower explicitly since bulkWrite bypasses loweredFieldsPlugin). Extraction: `packages/services/src/biz/fastener-tags.utils.ts` (import-pure; tests `packages/tests/src/unit/fastener-tags.test.ts`). ProductsView category filter now loads from `/warehouse/product-category` (was: derived from first page of products). Ops: re-run assign-din-tags after `receive-new-products`; after `seed-products --clean` re-run BOTH scripts (clean wipes tags+categories). Skill: `.claude/skills/assign-din-tags/`. ⚠ Bun transpiles Cyrillic regex literals to `\uXXXX` — never send them to Mongo as `$regex` (PCRE2 error 51091); query tags by equality.

⚠ **A product carries its category twice**: `categoryId`, which the form edits, and the `category` name that lists, reports and imports read. Some articles carry only the NAME: on 2026-10-26, every product of the `regal` org and of the acme seed. On load, `ProductFormView` links such a name to the one category that carries it. Otherwise it shows the name as the field's placeholder and keeps it on save, and only clearing the field drops it. Until 2026-10-26, saving such an article wrote `category: ''` (regression test: `e2e/tests/product-category.spec.ts`).

## Supplier facts: read from the documents, never stored (FR-28, #622, slices 2 and 7)

- **Who we buy an article from is READ every time**, never kept (`services/biz/product-suppliers.service.ts`:
  `getSupplierFacts`, `findProductIdsBySuppliers`, `findProductIdsWithoutSupplier`). Evidence: a received bill
  (`direction: 'incoming'`, `type: 'invoice'`, status received / partially_paid / paid / overdue) and a completed
  receipt that no bill covers and that carries a `contactId`; a bill and the receipt it covers count once. Drafts,
  voided or cancelled bills, incoming credit and debit notes, reversed or `recordOnly` receipts and supplier orders
  never count. ⚠ A stored "last price" would go on showing a corrected bill's old price: documents are editable in
  every status and nothing re-posts.
- ⚠ **Only a caller with `bills.view` gets them** (`canSeeSupplierFacts`; `canSeeSupplierPrices` for the price): for
  anyone else the KEYS are absent from the answer and a `supplierId` / `noSupplier` filter is a 403. The Suppliers
  tab, column and filters are not drawn for such a role, so a warehouse manager who may edit products but not read
  bills sees no Suppliers tab and cannot record a supplier (a known follow-up).
- **The default supplier of an article is ONE function, `getDefaultSuppliers`**: the recorded preferred supplier
  (while that contact is still an active supplier), else the supplier of the most recent purchase, else the supplier
  of the newest supplier order with a line for it, else none. The order dialog's preview and
  `getInternalOrderSuggestions` (the customer-order form's `supplierHint`) both ask it.
- **Recorded suppliers** (`ProductSupplier`, `docs/models/warehouse/product-supplier.md`, replication class **R**,
  `services/biz/recorded-suppliers.service.ts`): what a PERSON writes on the article's Suppliers tab: `preferred`,
  `supplierSku`, `leadTimeDays`, `note`. `PUT` / `DELETE /warehouse/product/:id/suppliers/:supplierId` need
  `products.edit`; the supplier must be an ACTIVE supplier or both contact of the same org. ⚠ `preferred` is unique
  per article by a PARTIAL unique index, so setting one clears the previous one first (a moment with none, never
  with two). No bill, receipt or import writes one, and clearing one leaves a supplier the documents name listed
  with its facts. The Products list's Suppliers column lists a supplier only a person recorded (`documents: 0`), and
  the search matches `supplierSku` through its lowered mirror (never a Cyrillic `$regex` from Bun).
- **Receipts name their supplier**: `scripts/receive-stock-api.ts` and `receive-new-products.ts` resolve the PlusMinus
  `partner` by EXACT normalized name (`doc-import/supplier-name.ts`, `scripts/lib/supplier-partner.ts`: case and
  whitespace folded, the `ПАРТНЬОРИ:` prefix stripped, no homoglyph folding, an ACTIVE supplier or both contact, never
  a natural person) and post its `contactId`. They create no contact and do not use the matching ladder's fuzzy
  rungs (a miss is reported, not guessed); the run ends with the partners it could not resolve and their documents.
  ⚠ **The same words with other punctuation are the same name** (`foldName`, the second rule of
  `pickSupplierByName`, since 2026-11-11): PlusMinus prints a document's partner from its partner list („КАМ - 04
  ООД") and keeps the supplier ledger LGR was seeded from in another spelling („КАМ-04 ООД"), which alone left a
  third of the shops' named receipts without their supplier. A shorter, longer or respelled name („REYHER" for
  „F.REYHER Nchfg.GMBH", a missing ООД) is still nobody to a rule: that needs a person, who says it once on the
  contact (next bullet).
  ⚠ An importer never changes a booked receipt (a movement is editable only as a draft): add the supplier BEFORE
  the next run, or name the receipt afterwards with the backfill below.
- **A contact's other names: „Also known as" (`Contact.aliases`, 2026-11-11).** The names a company is written
  under on documents besides its own, typed on the contact form (chips; a name typed and not confirmed with Enter
  is kept by the save). Stored cleaned by ONE function, `config/contact-aliases#cleanContactAliases`, in the form's
  payload and again in the route: trimmed, single-spaced, each once whatever its case, never the contact's own
  name; at most 50, each up to 200 characters (422 beyond). A contact with none keeps neither `aliases` nor its
  mirror `aliasesLower` (`loweredFieldsPlugin` mirrors a list entry by entry now), so nothing changes for the
  contacts that existed before. Who reads them:
  - `pickSupplierByName` asks four questions in order, and the first that any active supplier answers decides
    (one: matched; several: ambiguous): named exactly so; named by the same words; keeps exactly this as an other
    name; keeps the same words as one. ⚠ **A supplier's own name always comes first, so an other name only fills
    a gap**: it can never take a receipt from the supplier that is named so, and no match that worked before it
    changes. ⚠ Each question is answered from the candidates given: a caller holding a PARTIAL set (a search's
    answer) asks the own names over everything it can fetch before it reads any other name. That is why
    `scripts/lib/supplier-partner.ts` and `matching.ts#matchSupplierByName` pass candidates without their other
    names first, and only then with them.
  - `matching.ts#matchContactByName` (the Files import's contact ladder, either side): after a contact NAMED
    exactly so and before the every-word guess, the one contact that keeps exactly this as an other name; two
    are refused, never picked from; the document's tax number still rules a contact out.
  - The contact search (`GET /invoicing/contact?search=`), so the list and every picker find a contact by an
    other name. ⚠ The receipt scripts' resolver finds its candidates through that search: dropping `aliases` from
    the searched fields silently turns every other name off for the daily import.
  - The backfill below (`rule: 'alias'` in its plan and manifest).
  ⚠ `describeMatch`'s two ⚠ lines („no active supplier is named …", „N active suppliers are named …") are a format
  the daily import's log checks read by their opening words: do not reword them.
- **The daily import settles the day's contacts FIRST, from PlusMinus's own partner directory
  (`scripts/import-contacts-api.ts`, family `contacts` of `daily.ts`, 2026-11-12).** The receipts and invoices
  look a supplier or customer up by name, so a partner no contact carries used to arrive as a receipt with no
  supplier, or as a customer created by name alone. `pull-api.ts --families partners` writes `partners.json` into
  the day folder (ONE `apProperties("ДОСТАВЧИЦИ:; КЛИЕНТИ:; ПАРТНЬОРИ:; КОНТРАГЕНТИ:")` call, the vendor client's own
  `loadPartners`): `КЛИЕНТИ` is a shop's customer ledger, `ПАРТНЬОРИ` every name a document ever used (suppliers
  included), each with БУЛСТАТ, ИНДДС, АДРЕС, ГРАД, МОЛ, ТЕЛ./ТЕЛЕФОН. The rules are `doc-import/map-plusminus-partner.ts`
  (pure, tested) and are deliberately narrow:
  - **Which partners**: the ones the day's documents name, a sales invoice's customer and the supplier of a receipt
    that brings stock IN (a price-only restatement, a pure outgoing correction, the КОРЕКЦИЯ placeholder and the org's
    own stores buy nothing), plus, only with `--all-clients`, every `КЛИЕНТИ` entry PlusMinus identifies. Never the
    whole `ПАРТНЬОРИ` list: thousands of names never traded in the period LGR holds.
  - **Who it is in LGR**, in order: the same ЕИК/VAT number (a branch's 13 digits find its head office's 9; a
    placeholder like 999999999 finds nobody), the same name or one of the contact's other names, the same words with
    other punctuation. A contact of that name holding a DIFFERENT ЕИК is another company: a `conflict` for a person.
    Several contacts sharing a number do not stop the run: the one that already plays the role the documents give the
    partner (a receipt's supplier is the supplier, an invoice's customer the customer), then the named one, else the
    oldest (#762: a company held twice, as a customer and as a supplier, used to be settled on the older of the two and
    widened to `both`, which left two active suppliers answering to one name and the receipt with none; the same
    preference applies to a match by name); two that merely share another name, or only the words, are `ambiguous`; only
    a deactivated contact fits: `inactive`. Each of those is an `ACT` of `daily.ts dry`, and nothing is written for it.
  - **What is written**: a contact nobody holds is created with what PlusMinus knows; a contact somebody holds is
    FILLED WHERE EMPTY (ЕИК in `taxNumber`, VAT, phone, address, МОЛ in the notes), given the documents'
    name as one of its other names when the match was made by number or by the words, and widened to `both` when the
    documents use it in a role no other contact of that number plays. **Nothing a person typed is overwritten, nothing
    is deleted or deactivated.** Twins that already exist are not merged either: that is a person's call on the contact
    form, and `scripts/backfill-receipt-suppliers.ts` then names the receipts left without a supplier.
    A SUPPLIER of a receipt that PlusMinus knows by name alone is created by name (a receipt can only name a supplier
    that exists), with a note saying so and the contacts that start with the same word listed for a person to merge;
    a customer PlusMinus says nothing about is left to the invoice import.
  - ⚠ **The civil number (`ЕГН`) is never read**; a sole trader's БУЛСТАТ can be their ЕГН and the seeded contacts
    already carry it, but this neither copies the field nor widens that.
  - `--max-create` (default 80) refuses a run that would create more; the one-off catch-up of a shop's whole
    `КЛИЕНТИ` ledger is `daily.ts book --family contacts --all-clients --execute` after reading its dry run.
  The log lines `Planned: …` and `Done: …` are a format `scripts/lib/daily-import.ts#parseContactsLog` reads.
  A price on a receipt line that is no number ("1.741.5700", "1,74") is reported with a proposed meaning and NOT
  written (`map-plusminus-stokrazp.ts#parsePrice`): the stores correct their cards, LGR follows for the flagged products.
- **A receipt booked without a supplier: `scripts/backfill-receipt-suppliers.ts --org <slug>`**
  (`scripts/lib/receipt-supplier-backfill.ts`). The partner's NAME is still in LGR: in the notes the API importers
  wrote (`deliveryNote`, read back by `config/movement-notes#deliveryNotePartner`), or in the analysis of the Files
  document that booked it, as the warning for a partner no contact matched (`supplier-name.ts#unmatchedPartnerOf`).
  ⚠ That warning's opening words are stored with every analysed document: they are built by
  `unmatchedPartnerWarning` and pinned by a unit test, so do not reword them without a reader that still takes the
  old ones. Same rule as the importers, and it writes `contactId` and nothing else, as a bill made from a receipt
  does (`claimReceipts`), with an audit entry. Dry run by default, counts only (`--names` lists the partner names
  that matched no single active supplier: an org's partners, keep that output private); `--execute --expect <n>`
  writes a manifest first; `--undo <manifest>` takes a run back unless a document claimed the receipt since. Left
  alone: a receipt that says it is no delivery (`noteSaysNoDelivery`), a rolled-back or record-only one, one a
  document holds, one whose partner is written nowhere. ⚠ An org with no supplier contacts resolves nothing: its
  suppliers come first. Idempotent: run it again after adding a supplier.
  - **A receipt that keeps no partner at all** (everything booked before 2026-09-08, when the import first recorded
    one): `--partners <file>` gives the partner PlusMinus holds per document number, and the receipt says which
    document it is in its marker (`stokrazp:<n>`). Make the file with `--collect-partners <dir> --out <file>` from a
    pull of the period (`pull-api.ts --families stokrazp --no-snapshot --dest <dir>`); it holds partner names, keep it
    out of the repo.
  - **One more rule lives only here**, because it needs every contact: a partner whose name is exactly a CUSTOMER's
    is the supplier that carries that customer's tax number, when exactly one does (the same company, kept twice).
  - ⚠ A stock note prints „Доставчик:" on the line above its items table. Until 2026-11-11 the parser read past the
    end of a blank one and stored the table's HEADER row as the partner's name (`parse-table.ts#statedSupplier`
    now stays on the line; `isItemsTableHeader` is how the backfill knows such a stored name is nobody).
- ⚠ **"Below minimum" and "To order" need minimums, and nothing imports one.** They read `Product.minStockLevel`
  and `maxStockLevel`; an org that has set none sees both empty (the stock range filter does not need them).

## One product search, and orders from the Products list (FR-28, #622, slices 3 and 4)

- **One engine** (`ui-shared/composables/product-list`: `useProductList`, `product-list-params`,
  `useProductColumns`, with `ProductFilterBar` and `ProductCell`) runs under the Products page AND
  `ProductPickerDialog`, which is the Products list in a window ("Details"): the same filters, the same columns, the
  user's saved column choice (`inventory.products`). `multiple` adds a tick column and "Add N articles", in the order
  ticked; `stockWarehouseId` scopes the figures, never the rows; `source="till"` reads the cash register's catalogue.
  A screen that picks an article takes the dialog; it does not write a search of its own.
- **The hit row** (`product-hit`, in `ProductSearch` and `ProductLineDescription`): the name, then SKU · unit · stock ·
  price, and "Show all N results"; F4 or `ProductDetailsButton` opens the dialog with what was typed. **Active
  articles only**, in the inline search as in the list, the dialog and the till. A caller who may read bills also
  finds an article by its supplier's own code.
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

- A pick leaves the cursor in its line's quantity, so the next code a scanner read was typed there: the quantity became
  3 800 123 456 789 with no word. Codes read with no pause ran together in the search. Now each gives its line on every form
  with article lines, and what it changed on the way is put back (`line-state.ts`). The till had its own rule, unchanged.
- ⚠ A scan is told by its pace AND by what it holds (`ui-shared/composables/scan-burst.ts`): the pace alone takes a fast
  person's „1200" and Enter. The pace is read from the events' own time (`e.timeStamp`), never the clock: on a long
  document the keys queue behind a redraw.
- ⚠ A plain text field on a line keeps what is scanned into it: a bill's and a receipt's code columns are filled that way.
- A form with article lines of its own calls `useLineScan` (`ui-shared/composables/line-scan.ts`) and shows `ScanMissed`.
- After its review, the same day: „1 234,50" and „12.50лв" are a person's; an action pressed while a code is looked up waits
  for it (`useAfterScans.ts`), and does not run when it gave no line; a figure typed meanwhile is not entered, and that
  is said; the parts of a code cut by a pause of up to 0.2 s are one code.
- Tests: `unit/scan-burst.test.ts`, `e2e/tests/scan-into-lines.spec.ts`, `e2e/tests/scan-beside-typing.spec.ts`.

## Orders as a tree (FR-28, #622, slices 5 and 6)

- **One component, two orders**: `web/src/modules/invoicing/components/order-tree/OrderTree.vue` draws the node models of
  `web/src/modules/invoicing/composables/order-tree/` (plain code, no Vue, unit-tested): `supplier-order-tree.ts` (a line, under it
  its warehouses, under those the clients reserved there), `customer-order-tree.ts` (a line, under it the reservations
  that cover it) and `supply-tree.ts` (the reservation page's), with ONE set of figures (`figures.ts`) and `tree-rows.ts`,
  `columns.ts`, `links.ts`. A parent carries what its children add up to, in the same columns. The save payload did not
  change: a reservation is staged and saved with the order.
- ⚠ **Free is two things, by level**: a supplier-order line's Free is ordered minus allocated, a warehouse's is
  allocated minus reserved (so a line's Free is not the sum of its warehouses'); on the customer order the column is
  "Short" (needed minus reserved). The header says so in a tooltip. On the customer order Reserved is added up from
  the rows, while Invoiced and Delivered stay the server's per-line figures (an invoice can name a line without
  naming a reservation).
- ⚠ **A geometry spec must check that every VALUE fits its field, not only that the table does not scroll.** Slice 5
  passed a spec that measured the table and shipped number fields that clipped three digits ("100" read "10", #632).
  `customer-order-tree.spec` reads a quantity of five digits and a price of 9,999.99 whole at 1366 and 1920 px, panel open and folded.
  The tree measures its room and drops a column its screen marks `optional` (Dispatched / Delivered, whose figure moves
  into Invoiced's tooltip) rather than scroll; cells carry `data-col`, and specs find a cell by it, never by position.
- The reservation page (`ReservationDetailView.vue`) shows the supply a reservation hangs on as a tree (`supply-tree.ts`),
  and the Reservations list and that page link to the exact line of the order they are under (`?line=`, `links.ts`): see
  FR-28 §11 (`docs/fr/FR-28-supplier-facts-product-search-order-tree.md`), slice 6.

## „Цена на изписване": a dispatch's or a transfer's line price, picked (2026-12-03)

- On a **dispatch** and a **transfer** the movement form's Unit Cost cell is
  `web/src/modules/inventory/components/MovementCostField.vue`: the tag icon of an invoice line
  (`ui-shared/PriceSelectButton.vue`, here with `label`, `extraOptions` and `activePrice`) before the
  DecimalField. Its menu lists the article's **average cost in the warehouse the goods leave** and its
  **purchase price** (read by the page when the menu opens, type `cost`), then `/pricing/options?all=true`:
  the selling price and every named price, filterless „Цена N" slots included. The option at the
  line's current price is the marked one. A receipt and an adjustment keep the plain field.
- ⚠ **It prices the movement, never the stock.** A dispatch leaves at the level's cost and moves no
  average; an own-warehouse transfer arrives at the source's cost (#778). The picked figure is the line's
  `unitCost`: the document's price (the warehouse-operations report's Цена/Стойност), with
  `resolvedUnitCost` what was booked. It does reach valuation where the line always did: a transfer
  from an external warehouse that names a cost, or a source with no level.
- Access: the menu reads `/pricing/options` (`pricing.read`), which `movements.create` now implies;
  the cell itself shows only to a role that sees costs (`seesCosts`).
- Tests: `integration/movement-discharge-price.flow.test.ts`, `unit/access-fields.test.ts`,
  `e2e/tests/movement-discharge-price.spec.ts` (`invoicing-inventory`). `unit/fields-and-dialogs`
  follows the Unit Cost into `MovementCostField` for its DecimalField rule.

## A shop goes live: signed adjustments, the movement's number, revert (2026-12-07, #1085, #1086)

Asked by the owner the day regal-pz started entering its documents in LGR.

- **Adjustments take a signed quantity** (#1085). The API refused every negative quantity, so a reduction was typed
  as positive quantities into an adjustment's To warehouse and doubled the stock it meant to cut. An adjustment into
  its To warehouse now takes a negative quantity (it takes stock away, as a count's adjustment always has); every other
  type, and a write-off (From), still refuses one at create, edit and confirm (`movementQuantityRefusal`, shared by the
  form and the API). Such a line reads the corrected warehouse's stock and is priced at its average, which the
  correction leaves where it is.
- **The movements list's number opens the movement** (#1085).
- **A booked movement can be reverted** (#1086): `POST /warehouse/movement/:id/revert` books its mirror image at the
  original's own costs, restores the averages, mirrors the journal entry and cancels an adjustment's count. The movement
  page has the action and links the two ends. Rules, refusals and access:
  [`docs/models/warehouse/stock-movement.md`](../models/warehouse/stock-movement.md#reverting-a-movement-2026-12-07-1086).
- Tests: `integration/movement-negative-adjustment.flow.test.ts` (#1085), `integration/movement-revert.flow.test.ts` (#1086).

## A movement keeps its articles' prices (2026-12-10)

The owner asked for one „Print Stock Movement" in place of the movement's print and the bill's „Print Stock
Receipt": one or more price columns, at the values the prices had when the movement happened, the same however often
it is reprinted, and moved along when the document that made the movement is saved.

- Each line keeps its article's `prices` (`selling` and every canonical slot with a price), and the movement says when
  (`pricesAt`) and on what (`pricesFrom`: `booking`, `edit`, `document`, `backfill`). Writers and their conditions:
  [`docs/models/warehouse/stock-movement.md`](../models/warehouse/stock-movement.md#the-prices-of-the-moment-2026-12-10).
- A booking takes them in the update that completes the movement, from the costing read it already made (one read of
  the articles, as FR-29.5 asks). An edit of a booked movement and a save of its document take them again only when a
  figure changed, so `pricesAt` keeps saying when the printed figures were the catalogue's.
- Migration `0029-movement-price-snapshot` took them for everything booked before, from the catalogue of the day it
  ran: the print says so („Цени към <date>") when that is another day than the movement's.
- Tests: `integration/movement-prices.flow.test.ts`, `integration/movement-price-snapshot.migration.test.ts`,
  `unit/movement-prices-taken.test.ts`.

## One „Print Stock Movement", with the prices of the moment it happened (2026-12-10)

Asked by the owner: one print of a stock movement, whose price columns show the prices the articles had when the
movement happened.

- **One document.** Every movement, of any type and status, prints as its stock movement document
  (`GET /warehouse/movement/:id/export`) with none, one or several price levels, in the order chosen. A supplier
  bill's stock receipt print (`GET /invoicing/export/:id?doc=stock_receipt`) is its receipts' own documents, a page
  each. The „Складова разписка" sheet it printed until then (`stock-receipt.pdf.ts`) is deleted, and so are the
  movement stock receipt's refusals (a dispatch, a write-off, a draft and goods taken back print now) and the list's
  `printsStockReceipt`. `/warehouse/movement/:id/stock-receipt` stays, as an alias, for a tab open across the release.
- **The prices of the moment.** A level prints what the movement kept when it was booked (`lines[].prices`,
  `config/movement-prices`); a draft, or a movement that keeps none, prints the catalogue's of the print day and
  says so („Цени към"). No price asked prints the sheet the movement e-mail attaches, byte for byte.
- **`booked`** is named by the goods' direction (`bookedPriceWord`: „Цена на заприходяване" in, „Цена на изписване"
  out or moved) and asks `products.costs` on a movement; on a bill it is the bill's price.
- Rules: the warehouse rule ("Print"), the reporting rule ("Stock movement prices"), the invoicing rule (a bill's
  print). Tests: `unit/stock-movement-prices.test.ts`, `unit/stock-movement-sheet-pin.test.ts`,
  `integration/movement-print.flow.test.ts`, `integration/bill-stock-receipt.flow.test.ts`.

## A new article from any document line, in the Products page's own form (2026-12-14)

The owner asked for a New Product button right next to the product search icon of every line (sales invoice, bill,
cash sale, customer and supplier order, proforma, reservation): the search's „+ Нов продукт" row was hard to find and
needed a name typed first. And the dialog it opened had a name, a unit, a VAT rate and two prices, no tiers: it was to
have the Products page's tabs (Edit, Price, Settings) with the same form and fields.

- **One form.** The Products page's form moved whole into `ui-shared`: its state, rules and price arithmetic in
  `composables/product-form/useProductForm.ts`, its three panes in `components/product-form/ProductFormTabs.vue`, the
  tab list in `tabs.ts`. `ProductFormView` keeps its frame (address, the article's other tabs, kept edits, Save) and
  went from 1 015 lines to 221 (off `LARGE_FILES`). The dead legacy `priceEntries` went with the move; an edit kept
  before carries it and the page drops it on restore.
- **The dialog** (`NewProductDialog.vue`) is that form in a window, opening on Edit with what was typed on the line as
  its name, „Общи" as its category until another is picked, the org's VAT rate; the Price tab puts the caret in the
  first price. It closes on a click outside only while nothing was changed. It replaced `QuickProductDialog.vue`.
- **The button** (`NewProductButton.vue`, `products.create`) is beside the search icon on `DocumentLineTable` (every
  invoicing document), both order forms, the reservation dialog and the till (`RegisterTerminal`, which reads the new
  article back through its catalog lookup, so the cart has the till's price). The stock receipt keeps its search row,
  which opens the new dialog.
- **`POST /warehouse/product/quick`** names every field of the form (a typed SKU, the codes, the description, the type,
  the tags, the settings, the tiers), and what it is sent stands over what an imported article is born with
  (`newProductDoc`). The never-a-second-copy guard (409 `product_exists`) and „Общи" stay; the category's name in the
  body is not read. The tag vocabulary is written by one helper for the three create and update routes.
- Tests: `integration/product-form-fields.flow.test.ts` (the form's fields against both routes),
  `integration/quick-product.flow.test.ts`, `unit/price-precision`, `unit/price-tier-slots`, `unit/row-key` (repointed),
  `e2e/tests/line-new-product.spec.ts`, `e2e/tests/ux-budgets/p2-receive.spec.ts` (one click more: the Price tab).

## Update Prices and the price tags filter on the Products page (2026-12-14, #1224)

The owner asked for three things on the Products page: "Filter by tags" renamed "Filter by product tags", a "Filter by
price tags" beside it, and an "Update Prices" button doing what the Bulk Pricing page did, on the articles of the list's
result (all its pages), in a dialog listing every price with a checkbox and a percentage of its own, and an option to
give every ticked price the same percentage.

- **The filters.** "Filter by product tags" is the old filter under its new name (`warehouse.filterByProductTags`;
  `common.filterByTags` stays the till's and the other lists'). "Filter by price tags" (`priceTags`) lists the articles
  with a slot tagged with one of the tags (`priceTiers.tags`: a sales slot carries its own name, „Цена 4") or an older
  tag price of one (`tagPrices.tag`). `resolveProductListFilter` ANDs it, so "all that match" for an order, the export
  (its filter lines name both tag filters) and Update Prices read it as the list does. The two filters have a row of
  their own: at 1366 px „Филтриране по тагове" was already cut by five pixels in a sixth of the first row.
- **Update Prices** (`POST /warehouse/bulk-pricing/update`, under Bulk Pricing's route rule; the button is behind
  `bulk-pricing.create`/`.edit`): the purchase price, the selling price, the thirteen slots and "other prices" (by
  contact, tag and category), each the role sees, ticked with a percentage above -100 and at most 1 000. The dialog
  takes every article of the list's result, or only the ticked ones when some are; Apply asks the server what would
  change (`dryRun`), the confirm step says it, then the run writes. The arithmetic and the slot's `manualOverride` and
  margin are `config/price-update#planPriceUpdate`'s; the writes are held to each article's `updatedAt`.
- **What went.** The `/adjust` route and `bulkAdjustPrices`, which took the articles of some product tags (their
  selling price, and on request their prices by contact and tag) or the tag prices of some tags, and never touched a
  slot; the Bulk Pricing page itself went in #1223. The audit is written as Bulk Pricing wrote it.
- **A whole catalogue** (25 000 articles with 13 slots, three prices, on the dev PC against the e2e `mongo:7`): the
  count (dry run) 5 s, the run 13 s, and its 25 000 audit entries 10 s more, written after the answer.
- Rules: the products part ("Update Prices and price tags"). Tests: `unit/price-update.test.ts`,
  `unit/product-price-update.test.ts`, `integration/bulk-pricing.flow.test.ts` (rewritten),
  `integration/products-price-tags.flow.test.ts`, `e2e/tests/product-update-prices.spec.ts`; the labels at 1366 px in
  `e2e/tests/product-search.spec.ts`.

## Products Import: the exported Excel back, any columns, any order (2026-12-14, #1225)

The owner asked for an Import on the Products page that takes back the Excel file the page's Export writes, with
whatever columns it carries, and updates the code, the tariff code, the category (created when it does not exist), the
type, the prices, the unit, the min. quantity and the quantity per warehouse.

- **The route** `POST /warehouse/product/import` (`products.edit`; multipart `file` + `options`) answers a preview
  (`dryRun`, nothing written) and applies the ticked fields with the same request. The contract is
  `config/product-import.ts`; the service `services/biz/product-import.service.ts` finds the heading row by the
  Export's words in the four languages (`product-import-parse.ts`), matches the rows by SKU, plans each article as the
  product form saves it and saves it through `product-save.service.ts`, the PUT's body moved out of the controller.
  `fixTierPrice` (`config/price-precision`) is the form's "a tier's price set by hand" rule, now shared with the import.
- **The stock** is booked as stock is: one partial inventory count per warehouse, completed through
  `inventory-count-complete.service.ts` (the body of `POST inventory-count/:id/complete`, moved out of the controller,
  its lease kept), whose adjustment movement changes the stock.
- **The dialog** (`ui-shared/components/product-list/ProductImportDialog.vue`, the button `products-import` before
  Export): a chosen file is previewed at once (rows, articles matched and changing, each field's changes, the
  categories it creates, the stock changes per warehouse and the Stock column's warehouse, the SKUs not found, shared
  or repeated, the problems by row); the person ticks what to change, the quantity unticked to begin with; the answer
  links each inventory count and its adjustment, and the list is read again.
- **Its first run in a browser** found the field ticks unclickable: a `v-checkbox-btn` grows from no width in a flex
  row, its name sat in the middle, and a click on it missed the box (now its label, `flex-0-0`; rule in `web-app.md`).
- **The 25,000-article timing** found exceljs's streaming reader breaking Cyrillic at the 16 KB pieces it decodes one by
  one: the unchanged Bulgarian export previewed six changes and three new categories with broken names, and an apply
  of every row wrote two broken codes. `reporting/excel/read-sheet.excel.ts` now reads a sheet whole when a streamed
  cell holds U+FFFD. With that, on 25,000 articles with 13 tiers: a preview 7 s, an apply of 1,000 rows (code, selling
  price, stock) 12 s, an apply of every row in one field 59 s, each one request.
- Rules: the products rule ("Products Import"). Tests: `integration/product-import.flow.test.ts`,
  `unit/product-import-parse.test.ts`, `unit/product-import-dialog.test.ts`, `unit/read-sheet.test.ts`,
  `e2e/tests/products-import.spec.ts` (a Bulgarian session: the Export dialog's own file, edited with exceljs, previewed
  and applied, then the articles and the count read back over the API, and the same file again changing nothing).

## Update Prices applies a run once, under its Idempotency-Key (2026-12-14, #1231)

Update Prices (#1224) carried no idempotency key, so the same request arriving twice applied its percentage twice: +10 %
became +21 %. It happens when the answer is lost (a network error, a proxy's 502 or 504, the 300 s limit) while the
server finishes and the person presses again, when a browser retries a POST on a reset connection, and when a process
dies part way through a run that is then run again.

- **The contract is the hot path's** (`services/biz/hot-path-key.ts`, #155), and the key lives on the run itself: a
  new model, `PriceUpdateRun` (`db/models/price-update-run.model.ts`, unique `{orgId, clientKey}`, a guard index,
  class R; as a posting job, the org's data in a bundle and in a role-holder's restore, and never copied into a test
  org). `services/biz/price-update-run.service.ts` takes a
  non-dry request with a key: same key and body, the run's outcome with the whole run's counts; 409
  `idempotency_in_progress` while a request holds its lease (`LEASE_MS`, renewed every 40 s as it works); another body,
  422 `idempotency_key_reused`. No key: the old path, unchanged. A dry run is never keyed.
- **A run that died is finished, not started over.** The articles go in id order, and each batch of 1 000 commits in
  ONE transaction with its prices, their audit entries, the run's `cursor` (the batch's last id) and its counts, so the
  cursor never says less than the prices did, nor more. A request that failed lets go of the run at once; one that
  died leaves its lease to lapse. The same key then reads the scope again and goes on after the cursor. Each commit
  names its `holder` and the cursor it left, so a request whose lease lapsed under it, and whose run another request
  took over, commits nothing more.
- **Rejected**: keeping the resolved ids on the run (a whole catalogue is half a megabyte, written again with every
  batch on a master's journal) and marking each article with the run that wrote it (a field on every product, and a
  second run over the same article would wipe the first one's mark).
- **The audit** of a keyed run is written in each batch's transaction, once per article it changed, and the run's own
  `bulk_price_adjust` entry with the run's completion: a replay writes none, and a run that died has the entries of
  every batch it committed. Entries that fail alone commit again without them, logged and counted (D-6).
- **A whole catalogue** (25 000 articles with 13 slots, three prices, on the dev PC against the e2e `mongo:7`, through
  the server): the keyed run 9.0 s with its 25 000 entries in the database at its answer, its replay 0.0 s; the same
  run without a key 5.2 s, its entries written after the answer.
- **The dialog** keeps one key per confirmed run (`product-price-update#createRunKeys`, the repo's key maker
  `newIdempotencyKey`, since `crypto.randomUUID` needs a secure context and a master's LAN over plain HTTP is not one),
  across closing and opening it, until a run answers; another choice of articles, prices or percentages is another
  key. A 409 says the prices are still being changed and the button becomes "Check again"; a failure that may have
  changed prices (no answer, 408, 5xx) says pressing again finishes the run without changing a price twice.
- Rules: the products rule ("Update Prices and price tags"). Tests: `integration/bulk-pricing.flow.test.ts` (#1231's
  cases: the same key twice, two at once, another body, a live lease, a run that died part way, a run that failed after
  its first batch of 1 000 and was asked again, entries that fail alone, a keyed dry run, a malformed key),
  `unit/product-price-update.test.ts` (the key's life), `e2e/tests/product-update-prices.spec.ts`.

## A stock level keeps six places (2026-12-15, #1245)

A shop's article read **7.105427357601002e-15** in the movement form where 0 was meant. The database worked a level
out in binary floating point and never rounded it, where a decimal quantity is not exact: the level of 1040.74 less a
dispatch of 1000 was stored as 40.74000000000001, the staff's adjustment of −40.74 then left 2⁻⁴⁷, and a zero
adjustment after it changed nothing. Counted on prod that day: 26 levels of the two shops (and the same in their test
copies) held such a crumb, in `quantity` and `availableQuantity`; none of the 81 032 movement lines held more than three
places or a crumb, so they came only from the running sums. The one the shop saw was set to 0 by hand.

- ⚠ **A stock level is rounded at each write** (#1245): `moveLevel` rounds the quantity it works out, and the
  available quantity, to `LEVEL_DECIMALS` (six) places in the database (`roundedLevel`: `$round`, then `$add` 0, so it
  is never -0); a level's first write and the reservations' sums (`syncReservedQuantities`) through `roundLevel`.
  Unrounded, binary floating point left crumbs: 1040.74 − 1000 is 40.74000000000001, and −40.74 more left 7.1e-15
  where the shop meant 0. A new writer of a level rounds the same way, and a screen prints a level through
  `roundLevel`.
- **`config/price-precision#LEVEL_DECIMALS` = 6**: finer than any quantity a line holds (`QTY_DECIMALS` = 3), so a sum of
  lines loses nothing, and than the finest real level on prod (2.38024 kg, an import of August); far coarser than a
  double's crumb (about 1e-10 at a million).
- **The screens that printed a level as it came** print it through `roundLevel`: the movement form's stock chip per
  line, Stock levels (its figure and the colour beside it), the product's stock table, the transfer dialog's sources.
- **Migration `0030-stock-level-crumbs`** rounds the stored `quantity`, `availableQuantity` and `reservedQuantity` the same
  way, in the node's orgs, conditional in itself, and writes 0, never -0.
- Tests: `unit/price-precision` (`roundLevel`), `integration/stock-level-crumbs.flow` (the booking's write, a first write,
  a crumb already stored, the reservations' sums), `stock-level-crumbs.migration`.

## Prices and quantities keep eight decimals (2026-12-15, #1254)

The owner, after the fastener shop's prices of a hundredth of a cent: "lets go with 8 decimal places and also price
and qty froms allow up to 8 decimal places in all the number controls (inv, bill, prf, ofr, credit/debit note, res,
ordo/ordi, sm as well as [the article's] pricing". No stored figure changes: a price or a quantity is kept as it was
written, and only what is typed from now on is rounded at eight.

- **`config/price-precision`**: `PRICE_DECIMALS` 4 → 8 with `PRICE_MIN_DECIMALS` = 4 shown at rest (D-5 of FR-31),
  `QTY_DECIMALS` 3 → 8, `LEVEL_DECIMALS` 6 → 8 (finer than a line's quantity again, as #1245 meant), and
  `FISCAL_QTY_DECIMALS` = 3 for the till's cart and the cash sale, what a fiscal device prints. `formatUpTo`,
  `formatPriceText` (four to eight) and `formatQtyText` (none to eight) are the one text form of a printed figure.
- **Every price and quantity field** of the documents (invoice, bill, proforma, offer, credit and debit note), the
  orders, the movements and the article's pricing takes eight; a price field shows four at least
  (`:min-decimals="PRICE_MIN_DECIMALS"`), so a price of four reads as before. `formatPrice` shows four to eight,
  `formatQuantity` up to eight.
- **Prints, sheets and reports**: the PDFs through `formatPriceText` / `formatQtyText`, the Excel formats
  `#,##0.0000####` (price) and `#,##0.########` (quantity), the reports' `$round` at `PRICE_DECIMALS` /
  `QTY_DECIMALS`. Fixed on the way: the companion certificate printed 2.5 kg as 3, and the cash sales' aggregate
  rounded a quantity and the average price to the cent.
- **The fiscal receipt**: a document line with more than three decimals of quantity prints as its one amount with how
  it sold in text („0.12345678 x 12.00", `receipt-lines.ts#takes`), never as a quantity the device would round.
- **Comparisons at eight**: the sales-price check's "rounded on its way" (`PRICE_TOLERANCE`, 0.6 of the eighth
  decimal), a booked movement's edit (`lineKey`: an eighth-decimal change is an edit, a cost the form rounded is not),
  Update Prices (`priceAtMargin`), and the supplier order's tree, whose sums of quantities `roundTo` eight (0.1 and 0.2
  placed of an ordered 0.3 read as over-allocated). „Цена 2" / 1.2 stays at four (`TIER2_PURCHASE_DECIMALS`, D-2).
- Tests: `unit/price-precision`, `one-formatter`, `price-update`, `product-price-columns`, `report-pdf-layout`,
  `order-sheet-*`, `receipt-lines`, `supplier-order-tree`, `print-party-identity` (the certificate's quantity);
  `integration/movement-edit.flow`, `stock-level-crumbs.flow`, `sales-line-rules.flow`, `bulk-pricing.flow`,
  `invoice-export`; `e2e/fields-and-dialogs.spec.ts` loads a line of nine decimals and saves it untouched.

## The movement form and a reservation return to their list (2026-12-15, #1264)

The owner's ask for every document form (FR-22.16 reversed: „A document is issued only with its party; the save
actions return to the list" in [`invoicing.md`](invoicing.md)) covers the stock movement („sm") and the reservation
(„res") too.

- **The movement form**: „Запази", „Запази и потвърди" and a booked movement's save go to `inventory.movements`
  (`MovementFormView#backToList`). A refused save stays; a confirm refused after its save moves onto the saved draft
  (`showSaved`) and stays, so pressing again confirms that draft. The view stays under its `code-ratchets` count
  (1 225 of 1 228).
- **A reservation made on the Reservations list stays on the list**, read again with the new one in it: it opened
  its own page until now (FR-22.37, P7-new). Its quantity saved on its page (`ReservationQuantityDialog`) returns
  to the list. Release, „Повтори" and the links are unchanged.
- Tests: `e2e/issue-party-back-to-list.spec` (a movement's „Запази и потвърди", a reservation's quantity),
  `e2e/reservations-page.spec` (made on the list, found in it, opened from its number).

## A return goes the way its warehouses say (2026-12-18, #1378)

Found by the FR-20 B45 lane: the revert of a confirmed goods receipt books a `return` naming only the warehouse the
goods leave, and the stock engine took them out, but the product ledger read every `return` as goods in. Its row said
+10 at no warehouse and the ledger's current quantity 20 where the shelf held 0.

- **A `return` naming From alone is goods out** (`config/movement-warehouses#returnLeavesWarehouse`): the revert of a
  receipt and a return to a supplier. The product ledger signs and places it by its From warehouse, SUPTO 18.8 counts
  it with the dispatches, and its valuation entry, "Inventory purchase return", credits the stock account (it
  debited it) at the cost the goods left the stock at, the level's average or the layers they consumed. A customer's return, into
  To, stays goods in everywhere. The digest and the warehouse operations report already filed a return by its side;
  the contact ledger negates a return's value whichever way it went, as a credit note's line.
- Tests: `integration/return-direction.flow.test.ts` (the ledger and SUPTO 18.8), `unit/biz/movement-valuation.test.ts`.

## A movement whose document was voided is reverted and edited again (2026-12-24, #1618)

Found by the lab of FR-20 B45: a goods receipt was billed, the bill voided, and the receipt could never be reverted.
The refusal said "undo it there, with its document", and that document was voided. The void gave the receipt back
(`invoiceId` off), but the voided bill keeps the list of what it was made from (`stockSource.movementIds`), and the
holder's search read every document whatever its status.

- **What holds a movement is one file now**, `services/biz/movement-holder.service.ts`, with the table of what each
  document's void does to the goods. A voided bill made from receipts, a voided invoice made from stock notes (an
  imported one converted from its note too) and a voided document that asked for a transfer moved nothing, and hold
  nothing. A voided document that booked its own stock holds its movement and its void's for good: the void has undone
  it (409 `movement_document_undone`). So does a till sale its storno took back whole.
- **A void that did not finish still holds**: with active deliveries (FR-35 R5), 409 `movement_void_unfinished`. One cut
  short before it gave the receipts back is finished by the revert, the edit or the change of party itself
  (`finishReleaseOf`).
- **A bill made at the same moment as a revert**: the claim of a receipt or a note asks that it was not reverted, and the
  revert and the edit that nobody claimed it since they read it.
- The DELETE of a draft movement keeps refusing under a voided document: it keeps that document's links whole.
- Tests: `integration/movement-revert-after-void.flow.test.ts`.

## A receipt by hand whose paper is booked (2026-12-28, FR-20.133, #1763)

- ⚠ **Confirming a receipt can answer 409 `delivery_booked`**: Files has booked a paper whose number stands in its reference or note.
  Nothing moved. A page confirms through `composables/confirm-delivery.ts`, which asks and sends `anotherDelivery: true` or deletes the
  draft, never through `api/movements` itself. A script that confirms receipts by hand sends the word only where it knows.
- ⚠ **The mark in the note of a movement that a file is kept with is the import's own** (`stokrazp:<number>`): such a movement refuses an
  edit and a revert until the file is let go of in Files. What tells it from an import's is `DocFile.handIds`, not the note.

## A booked movement's kept edit does not write over a colleague's (#1801, 2026-12-29)

- An edit of a completed movement, left for the Pending Changes panel and opened after a colleague had changed the movement,
  came back read-only, as if it were stored; Edit and Save then wrote it over the colleague's figures, and nobody was told.
- It comes back in editing, and its save names the revision it was made at, so the server refuses it as it refuses any edit of
  a movement changed since. The page says so at once, shows both side by side (warehouses, day, partner, notes, each line's
  quantity, and its cost for a role that sees costs), and offers two ways on: go on with mine, or show what is stored, with the
  edit waiting in the panel. The same is shown when a save is refused for a change made while the page was open.
- A person who may not edit it (any more) sees their figures with the words that they are not saved.
- „Запази контрагента" names the revision too. Cancel of an edit shows the stored figures: it left the typed ones, read-only.
- Kept before this, an entry says no revision: the movement's last edit, when it is later than the entry, tells.
- Tests: `unit/kept-movement.test.ts`, `e2e/tests/kept-side-by-side.spec.ts`.

## A movement asks for the stock of all its lines at once (#1833, FR-30.32, 2026-12-30)

- Each line of the movement form sent its own request for its „Наличност": 100 for 100 lines, 10 to 17 s until the last figure,
  70 s at 200 lines, and again for another warehouse. Several articles ticked in the product dialog went one after another.
- `GET /warehouse/stock-level/for-lines?warehouseId=&productIds=` answers the levels of up to 200 articles in one warehouse
  (quantity, available, and the average cost for a role that sees costs); a longer document asks in pieces and is filled once.
  0.3 s at 100 lines, 0.6 s at 200. The list and `/by-products` answer what they did.
- ⚠ **A line takes only the answer to the last question asked about it** (`inventory/composables/useLineStock.ts`): the form's
  warehouse and the line's article are compared again when the answer comes. A picked line whose question was overtaken by
  another warehouse is filled from that one's answer.
- The other forms were counted too: none asks for stock by line (the table: FR-30, §11).
- Tests: `unit/line-stock.test.ts`, `integration/stock-for-lines.flow.test.ts`, `e2e/tests/movement-line-stock.spec.ts`.
