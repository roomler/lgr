---
paths:
  - "packages/services/src/biz/stock-movement-print.service.ts"
  - "packages/services/src/biz/{stock-movement-prices,movement-prices.service}.ts"
  - "packages/config/src/{stock-receipt-price,movement-prices}.ts"
  - "packages/reporting/src/pdf/{stock-movement,invoice}.pdf.ts"
  - "packages/reporting/src/companion-doc.i18n.ts"
  - "packages/api/src/invoicing/controllers/invoice-export.controller.ts"
  - "packages/api/src/invoicing/lib/invoice-pdf.ts"
  - "packages/ui-shared/src/components/{MovementPrintDialog,ExportDialog}.vue"
  - "packages/ui-shared/src/composables/{movement-print-prices,useInvoicingExport}.ts"
  - "packages/web/src/modules/invoicing/composables/{useRowPrint,print-settings}.ts"
  - "packages/web/src/modules/invoicing/components/RelatedDocsCell.vue"
  - "packages/web/src/modules/invoicing/views/SalesInvoicesView.vue"
  - "packages/web/src/modules/invoicing/composables/document-form/parts/{print,state,load}.ts"
  - "packages/web/src/modules/invoicing/composables/document-form/useDocumentForm.ts"
  - "packages/web/src/modules/inventory/composables/useMovementPrint.ts"
  - "packages/tests/src/**/*{companion,stock-receipt-price,movement-print}*"
  - "packages/e2e/tests/{companion-documents,document-form-actions}.spec.ts"
  - "packages/api/src/invoicing/controllers/delivery.controller.ts"
  - "packages/api/src/invoicing/lib/companion-data.ts"
  - "packages/services/src/biz/deliveries/**"
  - "packages/config/src/deliveries.ts"
  - "packages/db/src/models/{delivery,delivery-certificate}.model.ts"
  - "packages/migrations/src/migrations/0034-deliveries-from-companion-numbers.ts"
  - "packages/tests/src/**/*deliver*"
---

# Rules and traps: Invoicing documents: Prints of documents

Part of [`invoicing.md`](../invoicing.md), the rule of its area: a bill's stock receipt print (the receipts' own movement documents, price levels, priceLevel / priceLevels), companion documents (declaration of conformity, handover protocol) numbered by their first print, x-document-number, the sales list's related documents, deliveries with their protocols and certificates (FR-35)
Every section stands here as it stood there. Why each one exists: [`docs/history/invoicing.md`](../../../docs/history/invoicing.md).

## A bill's „Складова разписка" asks which price to print (2026-11-15, FR-22.33a)

- ⚠ **Since 2026-12-10 (owner, „Print Stock Movement") the bill prints its receipts' own documents**: the stock
  movement document of each receipt it booked (`.claude/rules/warehouse.md`, "Print"), a page each, the file the
  receipt prints itself: titled by the movement's type („Стокова разписка" for a receipt), the bill named on it
  („Входяща фактура: № … от …"), „Приел" the bill's creator. Named `<movement number>.pdf` for one receipt,
  `<bill number>-SM.pdf` for several. The „Складова разписка" sheet (`stock-receipt.pdf.ts`) is deleted, and with
  it every line of a receipt prints, a zero quantity's included. `services/biz/stock-movement-print.service.ts`
  (`billMovementsPrint`): 422 `not_a_bill` and `bill_voided`, 404 `no_goods_booked`.

- ⚠ **Only this document was renamed, and only in Bulgarian.** „Стокова разписка" stays the name of
  the receipt MOVEMENT („+ Нов", `goodsReceipt`), of the report type `receipt_note`, and of the
  imported document kinds, where „стокова" (`stokrazp`) and „складова" (`sklrazp`) разписка are two
  different PlusMinus documents. en/de/mk keep their wording (en „Stock receipt" / „GOODS RECEIPT").
  Since 2026-12-10 the printed page itself carries its movement's title (above).

- **The route**: `GET /invoicing/export/:id?doc=stock_receipt&priceLevel=<key>`. ⚠ The server decides
  (FR-27.11, `stockReceiptLevelsFor`, source `bill`): a level the role does not see is 403 `capability_required`,
  a name that is no level is 422 `unknown_price_level` (never the default in its place), no parameter prints what
  the dialog would open on, and `priceLevels=` sent EMPTY prints no price. `booked` asks nothing beyond the print
  itself: it is the bill's price, which a role that reads bills reads anyway. The route declares no query schema,
  so there is nothing to add the parameter to and nothing drops it.

- **The prices** (`reporting/pdf/stock-movement.pdf.ts`): since 2026-12-10 a level is the article's price AS THE
  RECEIPT KEPT IT WHEN IT WAS BOOKED (`config/movement-prices`), in the org's currency, no longer the
  catalogue's of the print day: a receipt that keeps none (booked before they were kept) still prints the
  catalogue's (`sellingPrice`, or the slot's `finalPrice`), and the sheet then says „Цени към <date>". „Стойност"
  is quantity × the price. An article with no price there (none kept, no slot, a zero, no article any more) prints
  a dash in both cells, never another level's figure. `booked` is the receipt's line price: the bill's, in the
  bill's currency, or, for a bill made from receipts, what they booked, in the org's (`stockReceiptCurrency`).
  The level is named above the lines („Цена: Цена на едро (€)"), and no total.

- **Several prices (owner, 2026-12-10)**: the bill's route, and the movement's (`/export` and its alias
  `/stock-receipt`), also take **`priceLevels=<a>,<b>,…`**, the levels in the order they print
  (`stockReceiptLevelsFor`). A name twice, a name that is no level, more levels
  than exist, or `priceLevel` and `priceLevels` together (`conflicting_price_levels`) are 422. Every
  level is checked: one the role does not see refuses the WHOLE print with 403, naming every missing
  capability. It is never dropped, because the sheet would then print other columns than the ones asked for.
  The dialog (`StockReceiptPrintDialog.vue`) is a list of price rows (up, down, remove, „+" offering
  only the levels not chosen yet). It opens on the last printed list (`lgr:stock-receipt-prices:…`,
  filtered to what the role sees now; the old single level is read, never written, so a rollback finds it).
  ⚠ The UI sends `priceLevel` for ONE level, `priceLevels` only for several, and `priceLevels=` empty for none
  (`stockReceiptLevelsQuery`): a one-price print stays today's request, which a tab left open across
  a rollback still prints right.

## Companion documents keep their number: the Print dialog and the list say it (2026-12-03)

- ⚠ **Since FR-35 (2026-12-21) this holds for a proforma, an offer and a cash sale only.** A sales invoice, credit note
  or debit note has its protocols and certificates by its deliveries (next section): this print reprints a number such
  a document already has, and issues it none (409 `companion_by_delivery`).
- „Декларация за съответствие" (CERT-YYYY-NNNNN) and „Приемо-предавателен протокол" (PPP-YYYY-NNNNN)
  are numbered by their FIRST print (`invoice-export.controller#ensureCompanionNumber`: a conditional
  claim on `certificateNumber` / `ppProtocolNumber`, so two first prints at once settle on one number),
  and every later print is the same document under that number. Nothing else sets one: the POST/PUT
  bodies do not declare the fields (a copy or a stale form cannot carry one in), and a conversion
  starts the new document without.
- The print answers the number in **`x-document-number`** (URI-encoded: a display prefix may be
  Cyrillic). `useInvoicingExport#exportOne` names the companion's file by it (`CERT-2026-00005.pdf`,
  the same name on every reprint) and returns it, and the form keeps it (`state#companionNumbers`, read
  on load) for the Print dialog, which says under each box the number or that the first print gives
  one (`CompanionDocOption.number`).
- **The sales list** shows both numbers in its column „Свързани документи"
  (`components/RelatedDocsCell.vue`), under the document the row was made from or corrects when it has
  one, each downloading that PDF through the session (`useRowPrint#printCompanion`). Only numbers that
  exist are linked, so the list numbers nothing.
  ⚠ Not a column of their own: its header alone took 127 px, and a page holding an invoice for a cash
  sale (#171's chip in the number cell) ran 70 px past 1366 (FR-22.23). In the shared cell, more than
  one document stands in 12 px type on an 11 px line each, so three fit the 36 px row.
- Tests: `integration/companion-documents.flow.test.ts`, `e2e/tests/companion-documents.spec.ts`,
  and `document-form-actions.spec` (the issue-and-print file names).

## Deliveries, their protocols and certificates (FR-35, 2026-12-21)

- **Which documents** (R2): `config/deliveries#inDeliveryScope`: outgoing `invoice` (a cash sale's invoice too),
  `credit_note`, `debit_note`. Issued only: a draft is 422 `not_issued`, a voided one `document_voided`, any other
  `not_in_scope`. ⚠ A delivery is paperwork (R1): nothing in `services/biz/deliveries/` touches stock or a ledger.
- **One transaction per write, and it writes the document** (`refreshDeliveryState`: `deliveryStatus`,
  `deliveryCount`, `certificateCount`, with `timestamps: false`). That write is what makes two writes on one document
  conflict, so two deliveries at once never hand over more than the document holds, and a certificate never takes a
  delivery another took a moment ago. ⚠ A new write path on deliveries goes through `inTransaction` and ends with
  `refreshDeliveryState(…, session)`, or that guarantee is gone. Numbers (DEL, PPP, CERT) are drawn inside the same
  session: a refused delivery draws none.
- **A delivery names document lines by id** (`lineKeyOf`: `_id`, or the index). A PUT of lines makes new ids (the
  body declares no line `_id`), so `update-document.service` (`delivery.service#linesForEdit`) keeps each stored id
  on the edited line of the SAME article, the same place first, else the first of that article not taken
  (`keepDeliveredLineIds`), and refuses (422 `delivered_line_removed`, `below_delivered`) an edit that removes a
  delivered line or brings it below what was delivered (`deliveredLinesRefusal`). ⚠ For EVERY issued in-scope
  document, delivered or not: an edit that read no delivery as a first one committed would orphan it. ⚠ The stored ids
  are read from the model (`Invoice.findOne(…).lean()`), never from `r.invoices.findOne`: the repository's
  `convertIds` drops every nested `_id`, and position-only matching orphaned a delivery on a price edit and on a line
  inserted above. The write holds on the `deliveryCount` read before the deliveries (else 409 `document_changed`), and
  the status is taken again after the save in a transaction (`refreshDeliveryStateNow`).
- **R5 as built**: a storno of a delivery that an active certificate covers storno's that certificate too (same
  reason, prefixed with the delivery's number), answered as `certificate`; its other deliveries stay active and free
  for a new one. A void of the document (`POST /invoices/:id/void`, and `doc-delete.service#voidInvoice`) storno's
  every active delivery and certificate (`stornoDeliveriesOfDocument`). Numbers are never reused. ⚠ The void has no
  transaction, so that storno runs after it in one of its own; when it fails the route answers 409
  `deliveries_not_reversed`, and a void of a voided document with an active delivery finishes it
  (`hasActiveDeliveries`). The screens tell such a document by `config/deliveries#voidUnfinished` (voided, with a
  count above 0) and offer that second void (#1620). `GET /invoices/:id/deliveries` of an out-of-scope document is 404: it read any document of
  the org, a supplier bill to a sales-only role among them.
- **The three fields on the invoice are the server's**: the POST/PUT bodies do not declare them, so Elysia drops them
  (as `certificateNumber`). Not in `server-owned.ts`: that table is for the controllers that store a raw body, and
  `unit/server-owned.test.ts` holds it to them. Unset reads as `none` / 0, and the list filter
  `deliveryStatus=none` takes unset too.
- **R6** is shown, never refused: `settings.invoicing.deliveryRequiredPaymentMethods` (⚠ `default: undefined` in the
  schema: an array path defaults to `[]`, which would read as "none required"); unset is `['bank_transfer']`
  (`deliveryRequiredMethodsOf`). A document's method is its `paymentMethod`, else its payments' (`paymentMethodsOf`).
  The list's `deliveryRequired=open` and `GET /invoices/:id/deliveries`'s `required` read the same rule.
- **R7**: `adoptLegacyCompanions` turns a document's `ppProtocolNumber` / `certificateNumber` into one full migrated
  delivery and certificate. Migration `0034-deliveries-from-companion-numbers` runs it over every printed document,
  and the first delivery or certificate write on a document runs it first, so a document printed before the
  migration ran is never delivered twice. A document with any delivery is left alone; index `one_migrated_delivery`
  allows one. A voided document's are made storno'd; a draft's are not taken over (`not_issued`). The two invoice
  fields stay (contract in a later release). The old `?doc=ppprotocol|certificate` reprint of a number a delivery or
  certificate keeps prints THAT one (`delivery-read.service#legacyCompanionSource`), never the document's lines now.
  A delivery or certificate `date` is a real day from 1 January of last year to the org's today (`dayOf`).
- **Prints** (`GET …/deliveries/:id/print`, `…/delivery-certificates/:id/print`, `format=pdf|xlsx`) reuse
  `lib/companion-data#buildCompanionData` with `over`: the delivery's date, lines, note and `receivedBy` (printed
  after „Приел"); a certificate prints the union of its deliveries' lines in the document's order and names each
  protocol (`sourceDoc.ppprotocol`). Both answer `x-document-number` and are named by it.
- **The web** (`web/src/modules/invoicing/{api/deliveries.ts,components/deliveries/,composables/deliveries.ts}`, the
  Orders & Deliveries app's `DeliveriesView`/`DeliveryDetailView`): one panel for a document's deliveries
  (`DocumentDeliveriesPanel`) behind the sales list's badge and the form's „Доставки (n)"; the Print dialog draws its
  delivery through `ExportDialog`'s `#companions` slot. A refusal is shown in the server's words (`deliveryRefusal`),
  never a list of codes. ⚠ A delivery made by „Издай и печатай" (or any print of a draft) takes all that remains when
  it is made, never quantities chosen before: the save before the issue gives the lines new ids. ⚠ `GET
  /invoicing/deliveries` counts pages from 1, every other list from 0: its grid passes `firstPage: 1`; „All"
  (`size=0`) answers up to 500 rows and `truncated` past that.
- ⚠ **The Print dialog makes the delivery BEFORE anything prints** (`document-form/parts/print.ts`): it re-reads the
  remaining lines, refuses an over-remaining or all-zero choice (`delivery-lines#planPrintDelivery`), creates the
  delivery, and only then prints the document, the PPP and the CERT, so a refusal never follows a download. One print
  at a time (`printing`); it is offered only where it can succeed (`printDeliverable`: the issue path, or a stored
  status not draft/voided/cancelled) and to a role holding `sales-docs.create`/`edit`.
- A test app that prints an in-scope document's companions mounts `deliveryController` and
  `invoiceDeliveriesController`: the old `?doc=` print of an invoice with no number answers 409 `companion_by_delivery`.
- Tests: `integration/deliveries.flow.test.ts`; `companion-documents.flow.test.ts` numbers a proforma since;
  `e2e/tests/deliveries.spec.ts` (§6) and `companion-documents.spec.ts`.
