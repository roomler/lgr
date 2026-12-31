---
paths:
  - "packages/services/src/biz/contact-ledger*"
  - "packages/services/src/biz/product-ledger.service.ts"
  - "packages/services/src/biz/local-day.ts"
  - "packages/services/src/biz/report-registry.types.ts"
  - "packages/services/src/biz/reports/{contact-ledger,product-ledger,warehouse-operations}.report.ts"
  - "packages/api/src/reports/controllers/report.controller.ts"
  - "packages/api/src/invoicing/controllers/contact-ledger.controller.ts"
  - "packages/ui-shared/src/composables/useContactLedger.ts"
  - "packages/ui-shared/src/components/{ContactLedgerDialog,LedgerMovementLinks}.vue"
  - "packages/web/src/modules/invoicing/views/ContactLedgerView.vue"
  - "packages/web/src/modules/invoicing/components/ContactMovementsDialog.vue"
  - "packages/services/src/biz/doc-import/map-*"
  - "packages/migrations/src/migrations/0023-imported-line-totals-gross.ts"
  - "packages/reporting/src/pdf/invoice.pdf.ts"
  - "packages/tests/src/**/*{contact-ledger,seller-roles,imported-line-totals}*"
  - "packages/e2e/tests/contact-ledger-*.spec.ts"
  - "packages/e2e/playwright.config.ts"
---

# Rules and traps: Invoicing documents: The contact ledger and line totals

Part of [`invoicing.md`](../invoicing.md), the rule of its area: contact ledger search by product and number, per-line summary shares, stock movements in the ledger (with their document or on a row of their own, valued at cost), a period's last day, reports told their caller, lineTotal gross on every document and migration 0023
Every section stands here as it stood there. Why each one exists: [`docs/history/invoicing.md`](../../../docs/history/invoicing.md).

## The contact ledger searches by product and by number (2026-11-09, #526)

`GET /invoicing/contact-ledger/:contactId` takes `productSearch` (the Products page's matching,
`buildProductSearchFilter`) and `documentNumber` (part of the number, any case). The page and the
line-picking dialog (`useContactLedger`) send them debounced. Both narrow through an `$and`, never a
key of their own, so `outgoingOnly` (FR-26.6) still decides what a session sees.

- ⚠ **With a product search the summary is per line, from the documents' own money.** Each matching
  line takes the share of its document's `subtotal` / `taxTotal` / `total` that its terms (quantity ×
  price, discount, rate) weigh among the document's lines. Never sum the stored `lineTotal`: an
  imported document's header is the paper's, and its lines' rounded VAT can sum a cent or two away
  from it. (Until #598 an imported line's `lineTotal` was also NET where a form's is gross; it is
  gross everywhere now.) A search that finds every line gives exactly the unfiltered summary, and a
  test holds that.

- Tests: `integration/contact-ledger.flow.test.ts` (the `#526` block), the Seller case in
  `seller-roles.flow.test.ts`, `e2e/tests/contact-ledger-search.spec.ts`. ⚠ A new e2e spec runs
  nowhere until a project in `playwright.config.ts` lists it by name.

## One meaning for a line's `lineTotal`: gross, imported documents too (2026-11-23, #598)

- ⚠ **`lineTotal` is gross on every document; the net is `lineTotal − taxAmount`.** The mapper
  stores the line value plus its VAT (VAT and header unchanged; with no net total on the document, as
  from the PlusMinus API, the subtotal is the lines' nets). Migration `0023-imported-line-totals-gross`
  converts the lines imported before.
- ⚠ **0023 decides per LINE, by the line's own terms, never per document.** It takes invoices,
  credit and debit notes tagged `ocr-import` or whose first status says `ocr_import`, both directions
  (a cash sale is 0007/0011's). A line is net when its `lineTotal` is nearer `quantity × unitPrice ×
  (1 − discount%)` than that plus its `taxAmount`, within half the VAT (at least a cent); gross the
  other way round; without VAT when the VAT rounds to 0.00; neither when far from both (left alone,
  counted, and named by `--dry-run`). A copy ("Копирай" carries the tag) and an imported draft saved
  through the form are gross already, and stay. Only `lineTotal` is written, each write guarded by the
  values it read; a second run changes nothing. It logs per org: documents and lines converted, lines
  already gross, without VAT, matching neither.
- **The print** reads neither since 2026-12-12 (owner): a line's „Стойност" and „Общо" are the figures its
  page shows, from the line's own terms (`config/line-amounts#documentLineFigures`; the reporting rule).

## A line of the past is costed by its own cost (2026-12-16, #1321)

The profit reads a sales line's `unitCost` before the product's purchase price: a document a history import brought
carries what its goods cost on the day, and today's purchase price says nothing of January. A line without one
(every document LGR issued itself) is costed as before.

## The contact ledger shows the stock movements (2026-11-12)

A movement is in the ledger one of two ways, never both (`services/biz/contact-ledger.service.ts`):
- **With its document.** Each document line's row carries `movements[]` (`{ id, number, type,
  reference? }`): the movements the document booked (`invoiceId`) and the ones it stands for
  (`stockSource.movementIds`: the receipts a bill was made from, the stock note or the till sale an
  invoice was issued for), those that carry the line's article, and of those the ones of the line's
  own warehouse when any is (a document selling from two warehouses books a movement for each). Read
  for the page's rows alone, after the page is cut.
- **On a row of its own** (`documentType: 'stock_movement'`, `movementType`, `documentNumber: ''`,
  `documentId` = the movement's): a movement that names the contact and no document (`invoiceId`
  unset), booked (`confirmed` / `completed`), not `recordOnly`, not `reversedBy`. One row per line, at
  the movement's `date`, joined to the documents' lines by `$unionWith` before the sort and the page.
  ⚠ A receipt a bill still in DRAFT holds is such a row too: a draft is no row of the ledger, and the
  delivery it will pay for happened (`heldByDrafts`). Without that, making a bill from a receipt took
  the receipt off the supplier's ledger until the bill was received.
- ⚠ **A movement's own row is valued at COST** (`unitPrice` = the line's `unitCost`, `lineTotal` = its
  `totalCost`; a `return` negative, as a credit note's line). Both are absent for a role without
  `products.costs`: `withoutLedgerCosts`, one definition for the route and the report. It has no
  `taxRate`.
- **The summary counts documents**, with the movements listed or not: a movement owes nobody anything.
- **Type** (`documentTypes`): `stock_movement` beside the document types. None chosen: everything.
- **FR-26.6**: without the purchases side there is no bill, and of the movements' own rows no goods
  receipt and no return to the supplier (`type: 'return'` out of a warehouse).
- **Invoice #** (`documentNumber`) also finds a movement by its number or by the document it was
  booked from (`reference`, „sklrazp_0000615713"), and brings the document that carries it. Looked for
  among the contact's own movements and the ones its documents stand for, in two indexed reads.
- ⚠ **A period's last day is whole.** A calendar date bounds a day in the shop's time
  (`local-day.ts`); `new Date('2026-11-12')` as the END of a period is that day's first instant, which
  dropped every till document and every movement made during it. The documents' filter had this from
  the start; both go through `periodOf` now.
- **UI**: `ui-shared` `useContactLedger` (headers, `typeLabel` / `typeColor`, `isMovementRow`),
  `LedgerMovementLinks.vue` (the numbers, links for a role that opens Stock Movement Documents; a
  movement's own row prints its `reference` under the number), `ContactLedgerDialog.vue` (every
  document form, the cash-sale terminal, the contact form) and the invoicing module's `ContactLedgerView.vue`.
- ⚠ **In the dialog a movement's row has no checkbox.** A document made from its lines would move its
  goods a second time: nothing links a hand-made invoice to the stock note it is for (only the
  import's `findStockNoteConversion` does), and a bill has „Свържи с доставка" for exactly this.
- **Reports** `contact-ledger`: a `movementNumbers` column, the `stock_movement` type option, and a
  movement's row drills down to `/inventory/movements/:id`.
- ⚠ **A report that reads a ledger is told its caller** (`ReportHandlerContext.sees: { bills, costs }`,
  filled by the reports controller, #704). The contact-ledger and product-ledger reports ran their
  services with no caller, so they listed incoming documents and carried cost figures the ledgers' own
  routes withhold; the product ledger (route and report) and the warehouse operations report now name
  no bill to a session without the purchases side, as the movement routes do (#493). A handler run with
  no caller reads everything.
- Tests: `integration/contact-ledger-movements.flow.test.ts` (the fixture's table is its header),
  `seller-roles.flow`, `access-price-levels.flow`, `reports-p2.flow`,
  `e2e/tests/contact-ledger-movements.spec.ts` (the page, and the dialog of a new invoice, bill and
  proforma).

## A list's last day is whole, and a document's issue date is a day (2026-12-18, #1355)

Owner: in regal-sf the sales list filtered 15.12–15.12 did not show INV-2000130766, issued 15.12; 15.12–16.12 did.
It was converted from a proforma, and `convertQuote` stamped `issueDate` with the moment (13:47 UTC), past the bound
the list read `to` as: `new Date('2026-12-15')`, the day's first instant. "To date should always have 23:59:59.999."

- ⚠ **A period over a document's date is `local-day.ts#documentDayWindow(from, to, zone)`**, the org's days, both whole
  (#1919): the documents list, its tiles and exports, the till's journal, the accounting journal, the stock movements and,
  through `periodRange`, their reports, so a list's total and the report's agree. In a pipeline the day of a row is
  `documentDayExpr`. Never `$lte: new Date(endDate)`, nor UTC days, in a new filter: a sale rung at 00:10 fell in the
  month before. `endOfDate` is for a date that is always a stored day (a delivery's).
- ⚠ **A document the server makes keeps its `issueDate` as a day** (`org-day.ts#orgToday`: the org's calendar day as
  00:00 UTC, as the forms send it), never `new Date()`: a quote's conversion, an invoice from a reservation, a number
  clash's drafts, a supplier order from products or from an internal order. Migration `0032-issue-date-is-a-day`
  brought the stamped ones to their day in the org's zone (3 in regal-pz and regal-sf, their test copies, acme-corp's
  seeded ones at Sofia midnight); the till's documents (`cash_sale`, `cash_storno`, `payment_receipt`,
  `payment_storno`) keep the moment of sale.
- Tests: `unit/local-day.test.ts`, `integration/proforma-convert-numbering.flow.test.ts`,
  `integration/issue-date-is-a-day.migration.test.ts`.
