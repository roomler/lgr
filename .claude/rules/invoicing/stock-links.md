---
paths:
  - "packages/services/src/biz/{receipt-bill*,bill-*,dispatch-invoice*,issue-document*,invoicing.service.ts,average-history.ts}"
  - "packages/services/src/biz/document/**"
  - "packages/services/src/biz/doc-import/**"
  - "packages/services/src/biz/files/doc-delete.service.ts"
  - "packages/services/src/biz/move/{fenced-import,kept-import}.service.ts"
  - "packages/services/src/biz/reports/warehouse-operations.report.ts"
  - "packages/services/src/biz/digest/daily-digest.service.ts"
  - "packages/config/src/{movement-warehouses,movement-notes}.ts"
  - "packages/api/src/invoicing/controllers/{invoice,receipt-bill,dispatch-invoice,doc-import,bill-import}.controller.ts"
  - "packages/api/src/invoicing/lib/bill-import.ts"
  - "packages/api/src/warehouse/controllers/movement.controller.ts"
  - "packages/web/src/modules/inventory/views/MovementFormView.vue"
  - "packages/web/src/modules/invoicing/components/{ReceiptOverlapDialog,DispatchOverlapDialog}.vue"
  - "packages/web/src/modules/invoicing/composables/{receipt-overlap,document-issue,useDocumentIssue}.ts"
  - "packages/web/src/modules/invoicing/composables/document-form/{useBillReceipts,useInvoiceDispatches,bill-update-offer}.ts"
  - "packages/web/src/modules/invoicing/api/{bills,issue,movements}.ts"
  - "packages/ui-shared/src/composables/stock-refusals.ts"
  - "scripts/lib/invoice-customer.ts"
  - "packages/tests/src/**/*{receipt-bill,bill-stock-receipt,dispatch-invoice}*"
  - "packages/e2e/tests/bill-stock-receipt.spec.ts"
---

# Rules and traps: Invoicing documents: Bills and invoices made from stock movements

Part of [`invoicing.md`](../invoicing.md), the rule of its area: a receipt first then its bill (claims, release, link-receipts, receipt overlap, no-supplier receipts, a movement names its document's party), the goods first then their invoice (dispatch notes, dispatch overlap), movement warehouses fitting the type, fenced and kept imports of linked movements
Every section stands here as it stood there. Why each one exists: [`docs/history/invoicing.md`](../../../docs/history/invoicing.md).

## A receipt first, then its bill (2026-10-26, FR-22 slice 3: FR-22.28–.33, #168)

- ⚠ Void, DELETE and a Files rollback of such a bill give the receipts back (`releaseReceiptLinks`,
  only the claims that bill still holds). A Files rollback of a receipt a live document stands on is blocked — for
  ANY `stockSource` link (§5.4). ⚠ DELETE releases BEFORE it deletes: the bill is the only record of
  the supplier it wrote. A void writes first, so a crash leaves a voided bill listing a receipt it still
  holds: the next touch of that receipt finishes the release (`finishReleases`: its page, a bill or a
  link naming it), which is why a GET can write here.

- ⚠ PUT keeps the bill to what was received (D-2: billed once and whole): every stock-tracked
  quantity must equal the receipts' (422 `receipt_quantity_mismatch`). Prices, text and lines that
  hold no stock (a fee, a service) stay free. The supplier MAY change since 2026-12-08 (owner): it must
  be one a receipt may name (422 `supplier_not_found`), and the receipts take it with the bill. The
  invoice made from stock notes likewise (`customer_not_found`).

- ⚠ **A movement, and a register receipt, names its document's party** (owner, 2026-12-08,
  `document/movement-party.ts`). Every save of a document (`updateDocument`) and
  `scripts/lib/invoice-customer.ts` carry the document's `contactId` onto each movement whose `invoiceId`
  is that document, its own and the receipts or notes it was made from, and onto each register receipt
  of it: the payment receipt (CSR) of an invoice or debit note (`register.paidInvoiceId`) and the storno
  of a credit note's refund (`register.refundOf`), voided ones too. Each write is conditional and
  audit-logged. A receipt follows because the slip handed over names nobody: whom it was for lives only
  in our record. The one exception: a made-from movement that names nobody stays nobody's (an older
  import linked a reconcile correction that way). Any NEW path that changes a document's party must
  call `carryDocumentParty` too: a completed movement and a printed receipt cannot be edited, so a
  missed carry leaves their pages and every report naming a contact the document no longer names, and
  keeps that contact from being deleted for good (a regal-pz dispatch and receipt named a deleted
  contact, 2026-12-08). ⚠ **A change of party carries DOWN to what the document made** (#1391, owner
  2026-12-19, `document/party-change.ts#changeDocumentParty`, called by `updateDocument` when `contactId` moves): a
  quote's proforma or invoice (`convertedInvoiceId`, `offerId`, `proformaId`), an invoice's or note's notes and a
  sale's till stornos (`relatedInvoiceId`), a cash sale's invoices (`cashSaleRef.cashSaleId`, `cashSaleRef.contactId`
  kept in step), an invoice's number-clash re-issue (`numberClash.correction.reissueId`), each with its movements and
  receipts, every status, voided too, each write conditional and audited (`correlationId` the document that started
  it). Never UP: the source stays. ⚠ **A document made from another follows ONLY if it named that one's OLD party**
  (the owner's ruling for a cash sale's invoice on #1395, made general on #1397): a quote's invoice re-pointed to a
  third party since, a cash sale's invoice made out to another buyer, or one naming nobody where its parent named
  someone, keeps its party (a cash sale's invoice still takes `cashSaleRef.contactId`); a sale that named nobody is
  followed by its till storno, which named nobody too. Notes always name their invoice's party. ⚠ A document whose compare-and-set lost (another write moved it) keeps its
  party and is not walked further: what it holds and made are not carried. `updateDocument` passes `rootSaved`: the
  root is never written by the walk, and one moved since stops it. ⚠ **A later save does NOT repair a walk left half
  done**: a save with the same contact runs only `carryDocumentParty` (the document's own movements and receipts); a
  document the walk left (logged `party-change:`) keeps its old party until it is changed itself (another
  change of the root passes it by: it no longer names the root's old party), except a till storno, which never moves
  alone and so always follows its sale (`partyMovesAlone`). A note alone still may not leave its invoice's contact (`validateRelatedInvoiceRef`). What it made
  takes the root's `billingAddress` too; lines, totals and fiscal fields never move. The orders builder calls the same
  function for what an order made. A completed
  hand-made movement takes a party alone through `PUT warehouse/movement/:id` (`movement-party-change.ts`); one a
  document holds is refused there (`movement_party_follows_document`) and follows its document. ⚠ A release
  (void, delete) takes off only a party the claim GAVE (`supplierGivenTo` / `customerGivenTo`): a
  receipt that named its own supplier keeps the one the bill carried last. To put another back, make
  a bill from it and change that bill's supplier.

- Receiving it moves `purchasePrice` to the billed price for future receipts — only where it still
  equals the receipts' cost (a newer price stays), or the „Цена 2" / 1.2 approximation when the bill
  states a price of its own, one that differs from every receipt's cost (2026-11-15: a bill that only
  repeats an imported receipt would put the delivery price back); avgCost and cost layers are never
  re-costed, and
  posting is unchanged (FR-22's D-2 note).

- `POST`/`PUT /invoices` strip `stockSource` (Elysia's schema already drops it; this is defence in
  depth). `link-receipts` takes an EMPTY draft, or a draft with lines given `replaceLines: true`
  (FR-22.32a): lines left on a bill would silently never be received once it is linked. A bill on a
  supplier order keeps its lines (`bill_on_order`): they book the delivery onto the order. ⚠ A bill
  in another currency is not linked (`bill_foreign_currency`): the delivery's lines carry costs in the
  org's. ⚠ The undo after a lost claim holds on the draft still carrying the marker it just wrote: it
  restores lines read several awaits earlier. ⚠ The audit entry keeps the typed lines and old totals,
  because the bill no longer does. ⚠ The save before a link sends no `productUpdates`, from lines about
  to be replaced; „Запази и получи" that ends in the question is the person's own save and does.

- A receipt with no supplier is billable (FR-22.31a): `from-receipt` takes `contactId`, required
  then. ⚠ The supplier is written in the claim's own compare-and-set, guarded on the receipt still
  naming none, never in a second write. ⚠ Releasing the claim takes it off again
  (`stockSource.supplierGivenTo`): a completed receipt cannot be edited, so a supplier that stayed
  would refuse every other one for ever. ⚠ Link with the `contactId` the form shows: a saved bill may
  name someone else, and the receipt would silently take the wrong supplier.

- ⚠ **No supplier does not mean a delivery**, and linking a real bill to a receipt that is none means
  the real delivery is never booked. `billingStateOf` keeps out what names nobody: the mirror of a
  removed document (`(docdelete:`, `reverseMovement`); a no-supplier receipt whose notes mark a
  correction, a reconcile delta, a day's aggregate or the back half of a transfer or write-off note
  (`receipt_not_a_delivery`, `config/movement-notes`: ⚠ every writer of those notes imports it, so
  they cannot drift from the reader); and one whose `invoiceId` names nothing (a claim always writes
  a supplier, so that was never a claim: it is what a rolled-back till sale leaves). A receipt rolled
  back with its document stays `completed`, so `reverseMovement` stamps it (`reversedBy`,
  `receipt_rolled_back`). Own-store and „склад" разписки carry no mark: the dialogs show their notes
  on the row. ⚠ Neither dialog ever ticks a receipt that names nobody (`preselectedReceipts`).

- ⚠ **`/receive` leaves draft once**: it takes `/send`'s issue lease with a compare-and-set on `status: 'draft'`,
  and the loser answers 409 `bill_not_draft` with nothing booked. Since FR-29 B a bill whose booking fails stays the
  draft it was, with its draft number (`issueDocument`). ⚠ What booking refuses is checked before
  the number is drawn (`stockBookingRefusal`, shared with `createInvoiceStockMovement`).

- ⚠ **`/receive` and `/send` ask before a bill books goods a receipt may have booked** (FR-22.31c,
  `receiptsOverlapping`): 409 `receipt_overlap`, answered by `{ acknowledgeOverlap: true }` or by
  linking. ⚠ It runs BEFORE the issued number is drawn. An API client or script that receives a bill
  now has to expect this answer; the imports do not get it (`persist.ts`, `bills/import`), so an
  imported bill can still book goods a receipt booked.

- ⚠ **A movement's warehouses must fit its type** (FR-22.31b, `config/movement-warehouses`): a
  `dispatch` never names To, a `receipt` never names From, a `transfer` naming To names From too, and
  an `adjustment` names one side, because `confirmMovement` ignores `type` and each of those ADDS
  stock or books it out and straight back. A to-only adjustment stays legal: a count and a true-up write
  one. ⚠ The rule stands at the doors a user comes through (`POST`, `/with-update`, `PUT`, `/confirm`,
  `/doc-import/convert`, `/doc-import/commit`), NOT inside `confirmMovement`, which replays what a site
  already booked (`importMovement`). A new door that confirms a user's draft calls
  `movementWarehouseRefusal` itself.

- ⚠ `PUT /warehouse/movement/:id` takes `null` to clear a warehouse or the partner. Left out, it stays:
  sending `undefined` for an emptied field silently kept the old one.

- ⚠ The form clears the unused warehouse in the type field's own `update:model-value`, never in a
  `watch` on `form.type`: loading a movement changes that too, and a booked document would lose a
  warehouse on screen. A field the type does not use still shows when the movement names one.
  ⚠ A new movement's To is the form's guess for a receipt (`form.toGuessed`), and goes when the type
  changes: left there, a write-off typed in the form added stock. A To the person picked stays.

- ⚠ A fenced or kept import reads a movement with an `invoiceId` as made by its sale, whose import
  books it again, EXCEPT one that document lists in `stockSource.movementIds`: that document moved
  nothing, so the goods would vanish. ⚠ Match the pair (`isListedByItsDocument`), never the movement
  alone: an invoice for a cash sale lists the sale's dispatch, whose `invoiceId` names the sale.

- ⚠ The warehouse report and the digest date a billed receipt by its OWN date
  (`warehouse-operations.report.ts#EFFECTIVE_DATE`): the bill's issueDate would move the delivery to
  the day its invoice came, and the digest would count it twice.

## The goods first, then their invoice (2026-11-13, FR-22.61–.62, #725)

- An invoice made from notes carries `stockSource { marker: 'dispatch:<ids>', movementIds, detectedBy:
  'manual' }` and claims each note by a compare-and-set on its `invoiceId`. ⚠ The marker is NOT
  `movement:`: `isReceiptLinked` must stay false for an invoice, or the bill's paths run on it (its
  form is sent the receipts' costs, its edit is refused in a bill's words). The paths that read
  `stockSource.movementIds` (the ledgers, the org move, `movesNoStock`, a rollback's guard) serve both.

- ⚠ **Two kinds of invoice claim a stock note** (#1621): one made from it here (`dispatch:`) and an imported one
  PlusMinus converted from it (`sklrazp:`, `sklisk:`, `doc-import/conversion.ts#linkStockSource`). What gives a claim
  back or asks whether it still stands reads `claimedNoteIds` / `claimLeftByVoid`, never `isDispatchLinked`, which says
  only how the invoice's form and edit behave. ⚠ A note that was reverted converts into no invoice: the import's search
  leaves it out, or the goods would never leave.

- ⚠ **A note carries costs, an invoice charges prices.** Lines take `resolvePrice` for that customer,
  with the trail; a note's `unitCost` never reaches an invoice, and the picker sends no amount at all.

- ⚠ **A typed invoice keeps its lines when it is linked**, where its stock-held quantities already
  equal the notes' (the bill side always replaces). Only a difference is replaced, and only with
  `replaceLines`, after 422 `invoice_lines_differ` named it. The link is a compare-and-set on
  `updatedAt`: the lines were judged from that read.

- The question (FR-22.61b) is asked by `/send`, 409 `dispatch_overlap`, answered by a link or
  `acknowledgeOverlap`. ⚠ The UI asks FIRST (`prepareIssue`, `GET …/dispatch-overlap`), before the
  payment method and the stock check: an invoice about to be linked takes no stock, and a stock check
  run first offered a transfer to cover goods that had already left. `checksStockOnIssue` is false
  for any document with a `stockSource`.

- ⚠ The notes are found by `invoiceId: null` IN THE QUERY (`freeOf`), never by reading the newest
  few hundred dispatches and filtering: nearly every dispatch of a customer is one an invoice booked
  for itself.

- ⚠ A dispatch held by a purchase document (a voided bill's mirror) is a reversal, and the bill is
  not named: a session that makes sales invoices need not read the purchases.

- ⚠ FR-07 and the digest read MOVEMENTS, and a hand-booked note carries what the goods cost. A note an
  ISSUED invoice claims is valued at that invoice's price per article (`CLAIMED_SALE_UNIT_PRICE`,
  weighted over the invoice's lines of it), on the note's own day; read at its own figures, a sale
  through a note had no sale value and no profit. A note nobody has invoiced, or one a draft holds,
  keeps its own figures. FR-08 reads documents and needed nothing.

## An issued document's stock follows an edit of its lines (2026-12-18, #1365)

- ⚠ **An edit of an issued document's lines re-books the movements it booked itself** (`document/document-stock.ts`,
  from `updateDocument`), in place under their own numbers: `editBookedMovement` with `forDocument`, which lifts the
  holder refusal and the posted one (a dispatch's or a return's valuation entry stays as posted, as the document's own entry
  does after an edit; a bill's follows, #1841, `accounting/stock-entries.md`). A warehouse the document names no more gets its movement reverted (`revertMovement`, `forDocument`), one it
  names for the first time gets a movement booked. A dispatch or a return is compared by its quantities per article, a
  receipt by its costs too: a price changed on an invoice books nothing again, a rate or a currency changed on a bill books its
  goods at the new one (#1784).
- ⚠ **Only a document whose own movements are its booking and nothing else** follows: every movement with its id of
  the type its issue books (`stockKindOf`), booked, no reversal, no import's marker, one per warehouse. A draft, a voided
  document, one that moves no stock (`movesNoStock`: a quote, an invoice made from notes or for a till sale), the
  PlusMinus import's documents and one that booked nothing are edited alone, as before.
- ⚠ **A received bill is the exception: with no movement standing, its goods are booked by its next save** (#1510,
  `awaitsItsFirstGoods`): received with a line of text, its article put on the line later, it had no stock and no
  „Print Stock Movement". Without a warehouse that edit is refused (`stock_line_without_warehouse`). Not booked: goods an
  unclaimed receipt already brought in (`receiptsOverlapping`), and a migrated bill, which LGR never received (no `issue.completedAt`).
- ⚠ **What could refuse is refused before the document is written** (`documentStockRefusal`, 422): lines the booking
  would refuse, and, where the org allows no negative stock, goods a warehouse does not hold (`edit_short_stock`). A
  failure after the write is logged (`document-stock:`), and the next save of the lines puts it right. A document
  edited before this is followed by `scripts/follow-document-stock.ts` (dry run first).

## The goods of a bill come in at what it charges, its discounts off (2026-12-29, #1782)

- ⚠ **What bought goods cost is `bill-net-price#netPriceOf(bill)(line)`, never a bill line's `unitPrice`**: the line's own
  discount, and one of the whole bill (`config/document-discount`, #1784),
  spread over its lines above zero by their worth. Lines whose prices the total was made with as they stand are net already. Its readers: `receiptCostOf`, `applyLinkedBillPrices`, the supplier facts. It
  answers undefined where no discount touches the line, and then the price stands to its last digit. ⚠ Ask it with the
  whole bill, never a part of its lines (`createInvoiceStockMovement`'s `whole`).
- ⚠ **Never take a discount off an imported line**: the import worked it into the price (`discount: 0`, no `discountTotal`).
- ⚠ **An edit that only gives or takes back a discount books the goods again** (`discountMoved`, `editBookedMovement`'s
  `recost`: the movement's own columns read the same). It is told from the bill as it was, not from the movement, so a save
  that changes nothing moves no average. A bill made from receipts re-costs nothing (D-2).
- ⚠ **Such an edit, and one of the rate, writes `Invoice.recostDue` with itself** (`recostMark`, #1789), and only the re-booking
  that finished takes it off, by its key: a save that finds one books the goods whatever it changed. In no answer (`select: false`).
  ⚠ Only those whose cost is not the bill's: goods booked again at the cost they have move the average, once more of the
  article was sold since than was there beside them.
  Never set it on a document that no edit touched: goods booked before a discount counted would be costed again.

## What a document brought in leaves at its own cost when it is voided (2026-12-29, #1822)

- ⚠ **A void takes out what came in, each movement by its mirror** (`invoicing.service#takeBackOut`: a bill, a supplier's debit
  note, a customer's credit note): at the movement's `resolvedUnitCost`, never at the average, and never read off the
  document's lines again. The two name each other (`reversalOf`, `reversedBy`), so the entry is the first one's, swapped, and
  whoever passes over a reverted movement passes over both. All of it is one transaction. ⚠ Not marked: one with an article in
  layers or at a standard cost, which leaves at another cost than the entry says.
- **A voided sale and a supplier's voided credit note are not marked**: their goods come back at what they left at, as ever.
- ⚠ **At 0 or below a level holds no value to take a cost out of.** So a document's goods keep what they found
  (`levelBefore`), and `average-history.ts` works the average out again over what was booked since: after a void, an edit
  and a warehouse taken off. ⚠ It writes nothing where goods left since (the rule of a reverted receipt), nor where that story does not
  give the level as it stood. An edit keeps the first `levelBefore`, never the one its own re-booking finds. A new writer
  that takes back a document's goods calls `averagesAround` before, books each line at its `averageFor` where it answers one, and
  calls its `settle` after, in its transaction.
- ⚠ **Where goods left since and no value would remain, they leave at the average** (#1827, `averagesAround#averageFor`): a void, a
  revert, an edit. Both movements are marked as ever, and the entry that undoes the first says the difference
  (`average-history#worthMoreThan`, `createReversalEntry`'s `more`), so stock and books fall by the same. ⚠ A reader that passes
  over a marked pair passes over that difference too. A removal in Files still takes its goods at their own cost.
- ⚠ **What was booked since is read only where a level is or was at 0 or below**, or where something booked before was undone or edited since:
  a new way for a level to dip under 0 between a document and its void has to be told there.

## A line below zero on a sale brings its goods back at what they cost (2026-12-29, #1826)

- ⚠ **Never at 0, never at its price** (`goods-back-cost.ts`, asked by `bookLines` for every dispatch: invoice, edit, till day, import).
  The average that stands, where the document sells the article too or the shelf is empty; else what it was last sold at (cost);
  else the average, else the purchase price. The page and the server still take such a line; the till refuses it.
- ⚠ **Its `costingMethod` is what says it has a cost** (`saysItsReturn`). One booked before holds its price in `resolvedUnitCost` and came
  in at 0: never read that as a cost. Taken back, it leaves at the average.

## Goods at a price below zero are asked about before they come in (2026-12-30, #1841)

- ⚠ **Every door that takes goods in with a price asks `price-below-zero.ts`, and never refuses**: 409 `price_below_zero` with
  `belowZero` (the articles, quantity, price), passed by `takeBelowZero: true` in the same request; an import answers it per document,
  before it makes anything. `/receive`, `/send`, the document's PUT, a movement's confirm and booked edit, `/doc-import/commit` and
  `/convert`, `/bills/import/convert`, Files. A new door asks it too. Not asked: a line without stock, one below zero by its quantity,
  a bill made from receipts, goods that stood so before an edit.
- ⚠ **A role that sees no costs is told the goods, never the price**: `showsPrices`, and `cost-view#bookedFor` for a job's answer.
- A page wraps its request in `askingBelowZero` (`askedBelowZero` for an import), which asks once for the whole app.
- A goods receipt typed by hand takes no such price at all (`movementQuantityRefusal`, owner 2026-12-07; the schema's floor).
