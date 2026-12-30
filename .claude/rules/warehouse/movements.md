---
paths:
  - "packages/api/src/warehouse/controllers/{movement,movement-email,warehouse,stock-level,cost-layer,inventory-count}.controller.ts"
  - "packages/api/src/warehouse/lib/**"
  - "packages/services/src/biz/*movement*"
  - "packages/services/src/biz/*stock*"
  - "packages/services/src/biz/warehouse.service.ts"
  - "packages/services/src/biz/external-warehouses.ts"
  - "packages/services/src/biz/costing.service.ts"
  - "packages/services/src/biz/postings/post-entries.ts"
  - "packages/config/src/{external-warehouse,movement-*,stock-receipt-price}.ts"
  - "packages/db/src/models/{stock-movement,warehouse,stock-level}.model.ts"
  - "packages/reporting/src/{pdf/,}stock-movement*"
  - "packages/web/src/modules/inventory/views/{Movement,Warehouse}*"
  - "packages/web/src/modules/inventory/components/Movement*"
  - "packages/web/src/modules/inventory/composables/{movement-*,useMovementPrint}.ts"
  - "packages/web/src/modules/inventory/api/{movements,warehouses}.ts"
  - "packages/ui-shared/src/components/{DecimalField,PriceSelectButton}.vue"
  - "packages/ui-shared/src/composables/movement-print-prices.ts"
  - "packages/tests/src/**/*{movement,warehouse,stock}*"
  - "packages/e2e/tests/*{movement,warehouse}*"
  - "packages/services/src/biz/invoicing.service.ts"
  - "packages/services/src/biz/doc-import/{persist,map-movement,commit}.ts"
  - "packages/config/src/access/levels.ts"
  - "packages/web/src/modules/inventory/composables/{useBookedEdit,useLineStock}.ts"
---

# Rules and traps: Warehouse, products, pricing and orders: Stock movements and external warehouses

Part of [`warehouse.md`](../warehouse.md), the rule of its area: a stock booking as one transaction, external warehouse rules and transfers, the stock movement print, „Цена на изписване" line price, reverting a movement, editing a booked movement, a movement keeping its articles' prices
Every section stands here as it stood there. Why each one exists: [`docs/history/warehouse.md`](../../../docs/history/warehouse.md).

## A stock booking is one transaction (FR-29 A, #794)

- **`{ session }` joins the caller's transaction** and starts none. The caller then commits or aborts
  both, and sends `stock.movement.confirmed` itself AFTER its commit (`announceMovementConfirmed`).
  ⚠ A caller that catches the booking's error must abort, never commit.

- ⚠ **Every write of the booking carries the session**: `adjustStock`, `moveLevel`, `createCostLayers`,
  `consumeCostLayers`, `restoreCostLayers` take it. A write without it commits at once, outside the
  booking. `movement-confirm-atomic.flow` reads the driver's own calls and fails on one.

- ⚠ **A stock level is rounded at each write** (#1245): `moveLevel` rounds the quantity it works out, and the
  available quantity, to `LEVEL_DECIMALS` (eight; six until #1254) places in the database (`roundedLevel`:
  `$round`, then `$add` 0, so it is never -0); a level's first write and the reservations' sums
  (`syncReservedQuantities`) through `roundLevel`.
  Unrounded, binary floating point left crumbs: 1040.74 − 1000 is 40.74000000000001, and −40.74 more left 7.1e-15
  where the shop meant 0. A new writer of a level rounds the same way, and a screen prints a level through
  `roundLevel`.

- ⚠ **Never two operations at once on a transaction's session** (`Promise.all`). Both try to start
  the transaction, and `withTransaction` runs the whole booking again.

- ⚠ **A retry finishes what an earlier attempt left** (`createInvoiceStockMovement`'s `resume`): per warehouse a
  completed movement carrying the document's id stands, a draft one is removed and booked afresh. It is never
  skipped: `/send` used to skip "a movement with this id exists", issuing the invoice with its goods unmoved.

## External warehouse (2026-11-16)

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
  external since is judged at `/confirm`. `lib/opening-stock` writes levels past the engine: its route,
  which refused one at the door (422 `external_warehouse`), went with its page (FR-34.52), so a new caller
  checks `externalWarehouseIds` first. A transfer-only session (FR-26.7) writes both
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

- **Print** („Print Stock Movement", owner 2026-12-10): `GET /warehouse/movement/:id/export?locale=` answers
  `<movementNumber>.pdf`, any type and status, to whoever may read the movement, with the prices
  `priceLevel=<key>` or `priceLevels=<a>,<b>,…` ask for, in that order (`config/stock-receipt-price`).
  `/stock-receipt` is its alias, kept for a tab left open across the release: there none asked prints the default
  level, and it refuses no movement any more. `services/biz/stock-movement-print.service.ts` (each route's answer
  and refusals), `services/biz/stock-movement-document.service.ts` (`stockMovementDocumentData`,
  `renderStockMovementPdf`: one function for the routes and for anything that sends the sheet on),
  `services/biz/stock-movement-prices.ts` (which figure each price is, and its currency),
  `reporting/pdf/stock-movement.pdf.ts` (`buildStockMovementsHtml`), `reporting/stock-movement.i18n.ts` ×4. The
  title follows the type („Стокова разписка" a receipt, „Складова разписка" a transfer, a general title with a type
  row otherwise); then number, date, From / To with „(външен)", partner, the document that booked it, reference,
  the prices and „Цени към", note, the lines (№, name, unit, quantity, the prices) and two signature lines.
  - ⚠ No price and no total unless a price is asked for, and no print ever carries a total: none asked is the
    sheet the movement e-mail attaches, byte for byte (`unit/stock-movement-sheet-pin.test.ts`). A line's
    `unitCost` is a cost not every role sees (on a sale's dispatch, the sale price), and that sheet leaves the org.
    The page with prices: the reporting rule.
  - **The prices of the moment it happened**: a level prints what the movement KEPT (`lines[].prices`,
    `pricesAt`, `config/movement-prices`), whatever the catalogue says since. ⚠ A draft keeps nothing: a draft,
    or a movement that keeps none, prints the catalogue's of the day it prints, and the sheet says „Цени към
    <date>", as it does when the kept prices are of another day than the movement's.
  - **`booked`** is the line's own `unitCost`, named by the goods' direction (`bookedPriceWord`,
    `config/stock-receipt-price`): „Цена на заприходяване" when they came in (a receipt, production in, an
    adjustment that found goods), „Цена на изписване" when they went out or moved (a dispatch, a transfer, a
    write-off). It is in the currency of the document that booked the movement, or the org's when the movement
    was claimed by one (`stockReceiptCurrency`).
  - ⚠ **Who sees what**: `booked` is a cost figure (`products.costs`, S-39). Every other level asks what keeps
    the price kept at it out of the movement's own answer (`capOfStockReceiptLevel` calls `capOfMovementPrice`,
    FR-27.11), so the print never shows a level `redactMovementLine` withholds. All are checked before anything
    prints: 403 `capability_required` naming every capability missing.
    The document that booked the movement is named only to a session that reads its kind (#493), and only while
    it stands: a voided bill is named no more. „Приел" names who received the goods, only when they came into a
    warehouse of ours: the bill's creator on a bill's receipt the session sees, else the movement's.
  UI: Print on the movement form and on each row of the list
  (`web/src/modules/inventory/composables/useMovementPrint.ts`), downloaded as the tab's session.

- **Tests**: `unit/external-warehouse.test.ts`, `unit/stock-movement-document.test.ts`,
  `unit/stock-movement-prices.test.ts`, `unit/stock-movement-sheet-pin.test.ts`,
  `integration/movement-print.flow.test.ts`, `integration/external-warehouse.flow.test.ts`, `e2e/tests/external-warehouse.spec.ts`
  (`invoicing-inventory`). ⚠ The spec names its warehouses to sort LAST and scrolls the picker: a
  warehouse is never removed, and a select renders only the rows in view, so leftovers sorting first
  would push the seed's warehouses out of the other specs' pickers.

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

## Reverting a movement (2026-12-07, #1086)

- ⚠ **Only a reversal leaves at its own cost** (`moveLevel`'s `restoreAverage`, set from `movement.reversalOf`), the void of a
  bill among them (#1822, `invoicing/stock-links.md`).
- ⚠ **A receipt confirmed by hand keeps what it found** (`levelBefore`, #1827), marked `byHand`: a person stated its cost, also where that is
  the average it found, which on an imported line says the opposite (`files/doc-average#statesCost`). One booked before kept nothing.
  Every other booking takes goods out at the average and must keep doing so: a dispatch or a write-off leaving at its
  line's price would move the average of what stays.
- ⚠ **The claim is the lock.** The original's `reversedBy` is set by a conditional update on
  `{ status: 'completed', reversedBy: { $exists: false } }` inside the booking's transaction. A read-then-write lets
  two clicks book two mirrors.
- ⚠ **A mirror's journal entry is the original's, swapped** (`post-entries#postMovementReversal`), never a valuation
  of the mirror itself: a valuation prices the goods as it finds them (the mirror of a dispatch, a customer's return,
  at the level's average now), and only the swapped entry takes back exactly what the original posted. A movement
  already reverted is never posted again (`reversedBy` → null).
- ⚠ **A `return` goes the way its warehouses say** (#1378): naming From alone (goods sent back to a supplier, and the
  mirror of a receipt) it takes goods OUT; else they come in. The stock engine reads only the sides; every reader that
  signs a movement by its type asks `config/movement-warehouses#returnLeavesWarehouse`: the product ledger, SUPTO
  18.8 and the valuation entry. That entry ("Inventory purchase return") credits stock at the cost the goods left
  it at, the line's `resolvedUnitCost` (the average under WAC, the layers consumed under FIFO), never at the note's
  price, which it falls to only when none was resolved. Read as a receipt, the revert of a receipt showed +qty at no
  warehouse and the ledger's current quantity at twice the shelf. The digest and the warehouse operations report file a return by its
  side already.
- ⚠ **`movements.revert` is an extra, in no level and no built-in template** (`config/access` `EXTRAS`). In a level
  it would hand every manager-like role the power to undo booked stock.
- ⚠ **A voided document is never simply left out of the holders** (#1618, `movement-holder.service#movementHolder`, the
  one answer for a revert, an edit and a change of party). One MADE FROM the movement (`stockSource.movementIds`) or
  that only asked for it (a transfer) moved nothing: voided, it holds the movement no more. One that BOOKED it has
  undone it by its void's own movement, which carries the same `invoiceId`: neither of the two is
  ever reverted or edited (409 `movement_document_undone`, or, where the void marked them, #1822,
  `revert_already_reverted` / `revert_is_reversal`), or the goods would move twice. A void whose deliveries
  still stand (FR-35 R5) holds until they are reversed (`movement_void_unfinished`). A new field of a document that
  names a movement is added there, with what its void does to the goods. The DELETE of a draft keeps its own list,
  voided documents included: it asks who names the draft, not who holds stock.
- ⚠ **A claim and a revert exclude each other**: the claim of a receipt or a note asks `reversedBy: null`, and the
  revert's and the edit's own write ask the `invoiceId` they read. Without either, a bill stood on goods that had left.
- A mirror carries no contact and no bill or invoice is ever made from it (`receipt_is_reversal`,
  `dispatch_is_reversal`); an adjustment's inventory count is cancelled with it.

## Editing a booked movement (2026-12-08)

`PUT /:id` on a completed movement (`services/biz/movement-edit.service.ts`) changes it in place and books it again
under its own number: no mirror document, no event, and no journal entry but a receipt's correction (#1841, `accounting/stock-entries.md`). The audit row (`update`, its lines as
`SKU qty @ cost`) is the history.

- ⚠ **The undo is the inverse of what `bookLines` booked, never of what the type says**: the TRACKED sides
  (`fromWarehouseId` / `toWarehouseId` of the completed movement) swapped, `mirrorLines` costs, `reversalOf` set (so
  `restoreAverage` puts the average back). For a movement that fits its type that is the revert's mirror; a historic
  misfit (a dispatch naming To, FR-22.31b) booked by its sides, and `reversalShape` would add its stock a second time.
  Never re-derive the sides from `external*` or from the warehouses' `isExternal` as it is now: a warehouse made
  external since would be taken back from a level the movement never fed.
- ⚠ **Only the end state is judged.** Undo-then-rebook can dip a level below zero inside the transaction, and a WAC
  booking never refuses that (`adjustStock`). Each level is compared before and after: below zero AND below where it
  was → `edit_short_stock`, unless the org allows negative stock.
- ⚠ **`revision` is the lock, for edits and reverts alike.** The edit claims with `updateInOrg(…, { status:
  'completed', reversedBy: { $exists: false }, revision: <the one it read> })` and a revert claims on the same
  revision, so neither books on lines the other changed. The page sends the revision it loaded (`movement_changed`).
- ⚠ **What it refuses, and why**: held by a document (`movementHolderOf`, the revert's list), except by the document that
  booked it re-booking it to follow its own edit (`forDocument`, #1365: `invoicing/stock-links.md`); an import's marker in
  `notes` (`stokrazp:` …: the import's idempotency key, and the books pair receipts by it); a journal entry posted or
  owed (a `PostingJob` not `done`, or `done` with an entry: revert it instead, which takes the entry back), but a receipt's,
  which is corrected and whose day then stays (`edit_entry_day`, #1841); layered
  costing; a reversal, a reverted movement, `recordOnly`; no lines (revert instead); a count-linked correction's
  warehouse. Transfers and corrections never have a posting job (`VALUED_MOVEMENT_TYPES`).
- ⚠ **Its date stays in its number's year** (#1406, `invoicing/numbering.md`): the PUT refuses a date in another year
  than its `SM` number's (422 `date_leaves_number_year`) before it splits into a draft's edit and a booked one, so a
  draft is held too (its number is drawn when it is made). A count in progress is held the same way on its own PUT.
- ⚠ **A role that sees no costs sends 0s.** `keepCosts` keeps each line's cost per article (one it adds costs what it
  costs on our side: To, or From when To is another company's) and the total is recomputed from the kept lines.
  Taking the page's 0s would revalue the stock.
- **Access**: `movements.edit-booked`, an extra in no level (`EXTRAS`). `PUT warehouse/movement/:id` has an exact rule
  admitting it alone; the handler keeps drafts to the movements work (`DRAFT_WORK`). FR-26.7 still holds: a role
  without `movements.create` (a Seller) edits booked TRANSFERS only.
- ⚠ **A party alone is no booked edit** (#1391, owner 2026-12-19, `movement-party-change.ts`). A body that is a
  `contactId` (an id, or `null`, which takes the partner off) and at most the `revision` goes there, before the edit-booked check: the movements work
  (`movements.create`, `movements.edit`) or `movements.edit-booked` moves it, and none of a booked edit's refusals but
  the holder apply (an import's marker, a posted entry, a reversal move no stock). A movement a document holds is 409
  `movement_party_follows_document`, naming it: it follows its document (`invoicing/stock-links.md`); one a Files
  import or a production order holds is refused with the same code, saying its partner is fixed by that import or
  order (`holder: 'file' | 'production_order'`: they have no contact to change). It raises
  `revision`, writes on the party and revision it read, and carries to its reversal if that named the same party.
  Anything else beside it makes the body a booked edit.
- A correction's inventory count follows (`followCount`): a count made first keeps every article it counted (one no
  longer moved, at no difference); a count the correction made lists what the correction moves.

## A movement keeps its articles' prices (2026-12-10)

„Print Stock Movement" prints a line's prices as they were when the movement happened: `lines[].prices`, `pricesAt`,
`pricesFrom` (`config/movement-prices`, `services/biz/movement-prices.service.ts`, the model doc's "The prices of the
moment").

- ⚠ **Taken at a booking, an edit, a save of the movement's document, or by migration 0029. Never at a print.** A new
  path that books stock must go through `bookMovement` (or take them itself, as `lib/opening-stock` does): a booked
  movement without them prints the catalogue of the day it is printed, which is exactly what the owner asked to end.
- ⚠ **The booking reads them in its costing read** (`costingOfArticles`' `opts.prices`), never in a read of its own:
  FR-29.5 holds a booking to the same number of reads for 10 lines as for 100, and a second read breaks it.
- ⚠ **A re-take is a compare-and-set on what it read, and writes only on a change** (`revision`, `pricesAt`, still
  booked and not reverted). A save that changed no figure keeps `pricesAt`: that date is what the print says.
- ⚠ **Every answer that carries a movement's lines goes through `redactMovement` / `redactMovementLine`**: they drop
  each level the role does not see (`capOfMovementPrice`; „Доставна цена" is a cost figure). The kept prices are
  prices like any other. A create entry of a movement booked in its own request (a revert's mirror, an import) holds
  them too: `audit-visible` reads them level by level. Anything else that reads movements shapes its rows field by
  field (ledgers, reports, a bill's receipts): never spread a whole line into an answer.

## The form's saves return to the list (2026-12-15, #1264)

- **„Запази", „Запази и потвърди" and a booked movement's save go to `inventory.movements`** (`MovementFormView#backToList`),
  on the owner's word: FR-22.16 kept the form open until then. A refused save stays. A confirm refused after its save
  moves onto the saved draft (`showSaved`) and stays there, so pressing again confirms that draft rather than saving a
  second one. `code-ratchets` holds the view to its line count: a change there is paid for in the same view.

## A booked movement's partner, changed alone (owner, 2026-12-19, #1391)

- **A completed movement no document holds (no `invoiceId`) keeps its partner field open** on its page, without Edit
  (`movement-actions#movesParty`: `movements.edit-booked`, `movements.create` or `movements.edit`, the three the
  server's PUT takes for a `contactId` alone, else 403 `edit_booked_forbidden`; a transfer-only session its transfers).
  Once the field names another partner the bar offers „Запази контрагента" (`party-save`, Ctrl+S too), which sends
  `PUT /warehouse/movement/:id` with `{ contactId, revision }` ALONE: no lines, nothing booked again. A movement a
  document holds keeps the field closed and says it follows its document (`partyFollowsDocument`): the document's
  save carries its party there (`document/movement-party.ts`). What the page holds of its read is
  `composables/movement-state.ts` (`movementStateOf`), moved out of the view to pay for this.
- ⚠ **A restore from Pending Changes (`?restore=`) reads the movement first** (`fetchItem()` before `tryRestore()`,
  #1808): the restore brings back the fields alone, and the page kept `{ status: 'draft' }`, so a
  restored completed movement offered Save and Save and confirm with a full body.
- ⚠ **A kept edit's save names the revision it was made at, never the one just read** (#1801): `getRecord` keeps the status,
  the revision and whether it was being edited; `useBookedEdit#keptBack` puts them back. Read afresh, the revision let the
  edit write over a colleague's without a word, and the page showed it read-only, as if stored. Changed since, or refused with
  `movement_changed`, both are shown (`MovementKeptAlert`); only „go on with mine" takes the revision stored now.
- ⚠ **Cancel of a booked edit calls the guard's `discard()` before it reads the movement again** (#1801): a load carries over
  what was typed, so the cancelled figures stayed on the page, read-only.

## A receipt by hand whose paper is booked (2026-12-28, FR-20.133, #1763)

- ⚠ **Confirming a receipt can answer 409 `delivery_booked`**: Files has booked a paper whose number stands in its reference or note.
  Nothing moved. A page confirms through `composables/confirm-delivery.ts`, which asks and sends `anotherDelivery: true` or deletes the
  draft, never through `api/movements` itself. A script that confirms receipts by hand sends the word only where it knows.
- ⚠ **The mark in the note of a movement that a file is kept with is the import's own** (`stokrazp:<number>`): such a movement refuses an
  edit and a revert until the file is let go of in Files. What tells it from an import's is `DocFile.handIds`, not the note.

## A movement asks for the stock of all its lines at once (#1833, FR-30.32, 2026-12-30)

- ⚠ **A line takes only the answer to the last question asked about it** (`inventory/composables/useLineStock.ts`): the form's
  warehouse and the line's article are compared again when the answer comes. A picked line whose question was overtaken by
  another warehouse is filled from that one's answer.
- Never one stock request for each line: `stock-level/for-lines` takes 200 articles (`config/stock-lines`), and
  `e2e/tests/movement-line-stock.spec.ts` counts them. It reads levels alone, so an article that is gone still answers.
