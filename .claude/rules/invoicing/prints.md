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
---

# Rules and traps: Invoicing documents: Prints of documents

Part of [`invoicing.md`](../invoicing.md), the rule of its area: a bill's stock receipt print (the receipts' own movement documents, price levels, priceLevel / priceLevels), companion documents (declaration of conformity, handover protocol) numbered by their first print, x-document-number, the sales list's related documents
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
