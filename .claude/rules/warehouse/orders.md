---
paths:
  - "packages/api/src/invoicing/controllers/*order*"
  - "packages/api/src/invoicing/controllers/*reservation*"
  - "packages/api/src/invoicing/controllers/product-supply.controller.ts"
  - "packages/api/src/invoicing/lib/internal-order-pdf.ts"
  - "packages/services/src/biz/*order*"
  - "packages/services/src/biz/*reservation*"
  - "packages/services/src/biz/product-supply.service.ts"
  - "packages/config/src/order-*"
  - "packages/db/src/models/{order,internal-order,reservation}.model.ts"
  - "packages/reporting/src/{pdf/,}customer-order*"
  - "packages/web/src/modules/invoicing/views/**/*{Order,Reservation}*"
  - "packages/web/src/modules/invoicing/composables/{order-*,reservation-*,useCustomerOrderPrint.ts}"
  - "packages/web/src/modules/invoicing/composables/{order-form,order-tree}/**"
  - "packages/web/src/modules/invoicing/components/{Order,Reservation}*"
  - "packages/web/src/modules/invoicing/components/{order-form,order-tree}/**"
  - "packages/web/src/modules/inventory/views/ProductStockView.vue"
  - "packages/tests/src/**/*{order,reservation}*"
  - "packages/e2e/tests/*{order,reservation}*"
  - "packages/services/src/biz/invoicing.service.ts"
  - "packages/services/src/biz/stock-transfer.service.ts"
---

# Rules and traps: Warehouse, products, pricing and orders: Orders and reservations

Part of [`warehouse.md`](../warehouse.md), the rule of its area: ORDO outgoing and ORDI incoming orders, RES reservations and their holds and budgets, reservations staged in the order form, change and repeat a reservation, product supply, order coverage, the customer order print, cancel/complete cascade, orders as a tree (Free, Short)
Every section stands here as it stood there. Why each one exists: [`docs/history/warehouse.md`](../../../docs/history/warehouse.md).

## Orders: ORDO (external) + ORDI (internal) + RES reservations (2026-07-26; split 2026-08-15)

- **RES** (`reservation.model.ts`, `Reservation`): numbered hold (`RESERVATION`/`RES`, direct issue) linking demand (contactId, optional internalOrderId/LineId) to supply (`source: 'stock' | 'order'` + warehouseId; order-source carries orderId/groupId/lineId/allocationId). Derived `invoicedQuantity/dispatchedQuantity/invoiceIds` from LIVE outgoing type-'invoice' docs only (converted proformas/bills never count). Status active ↔ fulfilled (auto), cancelled terminal with `cancelReason: manual|preempted|internal_order_cancelled|external_order_cancelled|released` + `preemptedBy`. Holds: stock-source = `qty − dispatched` while active (availability-validated at create); order-source = old formula `min(Σ(qty−dispatched), received−Σdispatched)` per allocation, only while the ORDO is sent/partially_received/received (draft-ORDO RES records intent, holds nothing). Reopen rule: a void only reactivates a fulfilled RES if its ORDI is still live — closed demand shrinks instead (no zombie holds).

- **Availability precision** (`invoicing.service.ts` + `stock-transfer.service.ts`): reservation-backed lines are exempt via a per-RES **budget per validation call** (`loadReservationBudgets`: the RES's hold — open = qty − dispatched, and for an order-source RES also capped by its allocation's received − Σdispatched, 0 while the ORDO isn't holding, one pool per allocation — shared across the doc's lines: N lines on one RES can't each claim the full hold; excess competes for free stock). ⚠ Until FR-22.5 an order-source budget ignored receipt, so an invoice dispatched a sent-but-unreceived ORDO's units: stock 404 → −10 (B-7). `checkCrossWarehouseAvailability` + `/stock-availability/check` accept per-line `reservationId` (both UI callers send it). Invoice POST/PUT guard `validateReservationLineRefs`: only outgoing sales invoices may reference reservations (bills/cash sales/notes → 422) and Σ live invoiced per RES ≤ RES.quantity (422 with remainder).

- **ORDO-aware purchase import**: unchanged mechanics — `POST /bills/import/draft` accepts `orderId`; ladder alias → exact → AI-vs-order-candidates; bills carry `orderRef {groupId,lineId,allocationId}` (NEVER reservationId — 422). Skill `.claude/skills/import-purchase-invoices/` + `scripts/import-purchase-invoices.ts` are prefix-agnostic (resolve by number search). **Ops:** ORDO-received deliveries must not ALSO be booked by the daily `receive-stock` import.

- ⚠ **An order's party changes in EVERY status, and what it made follows, never upward** (#1391, owner 2026-12-19,
  `services/biz/order-party-change.ts`). A closed order still refuses the full PUT (a line, a date); the party alone
  goes through `PUT /internal-orders/:id/contact { contactId }` and `PUT /orders/:id/groups/:groupId/supplier
  { supplierId }`, and the open statuses' full PUT carries the same way when the client or a group's supplier moves.
  A sent ORDO's and a confirmed ORDI's full PUT keeps the issue date in its number's year (#1406, 422
  `date_leaves_number_year`, `invoicing/numbering.md`); a draft order moves to any year.
  An ORDI's reservations (`internalOrderId`, every status) take the new client, so the "a reservation names its ORDI's
  client" rule holds; its sales documents (`internalOrderId`, a line's `orderRef.internalOrderId` or a reservation of
  it) and an ORDO group's bills (`orderGroupId` / a line's `orderRef.groupId`; an ungrouped bill of the order by the
  supplier it names, only when no OTHER group of the order, as stored, names that supplier) each go through
  `changeDocumentParty` (`correlationId` = the order), which carries their movements, receipts and notes. ⚠ **A
  document follows ONLY if it named the order's OLD party** (or already names the new one: a repeat call finishes its
  movements and receipts); one made out to a third party since, or naming nobody, keeps its party (coordinator's
  ruling, #1397), and the same holds below it. Two groups of one order never take one supplier by a change (422
  `supplier_in_another_group`, the route and the full PUT; a swap in one PUT passes). The sales invoices an ORDO's
  reservations made are the clients', never the supplier's. A document the person's role may not edit, among those
  that move, refuses the whole change first (403); one the walk could not move comes back in `changed.kept`. Only
  the party moves: no line, price, quantity or total. ⚠ **A later save does NOT repair a walk left half done**: a
  document the walk left still names the old party, which the order no longer names, so a second change passes it
  by; change that document itself. A document made from two orders (a line of each) moves whole with whichever
  order's change reaches it first. The web form of a partly delivered ORDI locks its own fields (the full PUT is
  refused past `confirmed`) and keeps its reservations open.

## Orders: the customer order prints (2026-11-16)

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

- ⚠ **Stored text is printed as text**: every name, description and note goes through the renderer's
  `mdText` (see „A printed page runs nothing and fetches nothing"). A new field goes through it.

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

- The form keeps `staged {creates, updates, cancels}` and shows them in each line's own
  **client-reservations grid**, a nested, collapsible row under the line, separate from the
  allocation editor, grouped by allocation with „Резервирай за клиент" per group. Its status column
  reads "new" / "cancelled on save". A line holding live reservations opens that grid by itself.
  The open/closed state of both expanders survives the reload after a save (`wasOpen` in
  `loadOrder`; since #1264 only the save „Изпрати поръчката" makes first reloads, a plain Save returns to the
  list), and neither counts as an edit (`_expanded` / `_resExpanded` are kept out of the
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
  On the screen (#1264, owner 2026-12-15): a reservation made on the Reservations list stays on the list, read again
  (`ReservationsView#onCreated`; it opened its page until then), and a quantity saved on its page returns to the list
  (`ReservationDetailView#backToList`).

- **Where a product stands**: `GET /invoicing/product-supply/:productId`
  (`services/biz/product-supply.service.ts`; read rule: invoicing OR inventory read) → per warehouse
  onHand / reserved / available / incoming / reservedIncoming / planned, the expected deliveries (sent
  or partly received ORDO lines, outstanding quantity, the clients holding it) and the product's
  reservations. A draft ORDO is `planned`, never `incoming`: nothing was ordered yet. Shown on the
  product's Stock tab (the inventory module's `ProductStockView`), linking into invoicing via `appHref`.

- ⚠ `/reservations/new` (the „+ Нов" entry) is a REDIRECT to the list with `?new=1`, which the
  list strips once the dialog is open. A route rendering the list itself would give the grid
  another route name: the key of its column preferences and of its remembered filters.

- `POST /:id/repeat` takes the changes D-4 routes through it (another warehouse, client or
  order): a body naming `source` replaces the supply, one naming `contactId` / `internalOrderId`
  the demand (a client alone drops the ORDI link). Never the product, and still once. A one-click
  repeat refused for a shortage opens the create dialog in repeat mode, the shortage named (§5.7).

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

- Cancel and Complete confirm first (FR-22.41, `OrderCascadeDialog`) with what they release,
  counted by `order-cascade.ts` on the server's rule (`reservationReleasable` > 0 on a reservation
  not cancelled): an ORDO names the ORDIs it lets down, an ORDI says what sits on stock and names
  the ORDOs. Cancel always asks; Complete asks when it releases something (the ORDO: or when
  changes are staged). Both still run through `doAction`, which drops staged changes.

## Orders as a tree (FR-28, #622, slices 5 and 6)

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
