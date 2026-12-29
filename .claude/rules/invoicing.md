---
paths:
  - "packages/api/src/invoicing/**"
  - "packages/web/src/modules/invoicing/**"
  - "packages/services/src/biz/*invoice*"
  - "packages/services/src/biz/issue-document*"
  - "packages/services/src/biz/receipt-bill*"
  - "packages/services/src/biz/bill-*"
  - "packages/services/src/biz/doc-email/**"
  - "packages/services/src/biz/contact-ledger*"
  - "packages/services/src/biz/dispatch-invoice*"
  - "packages/services/src/biz/document-*"
  - "packages/services/src/biz/document/**"
  - "packages/db/src/models/invoice*"
  - "packages/db/src/plugins/invoice-number-parts*"
  - "packages/reporting/**"
---

# Rules and traps: Invoicing documents

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/invoicing.md`](../../docs/history/invoicing.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Parts

Each sub-area's rules are in a part of their own, so a session loads the sub-area it works on and not the whole area. A part loads by itself when a session reads or edits a file it names, inside the folder the session started in. **Working anywhere else (another worktree), read the part before you change its sub-area.**

| Part | What is in it | Loads with |
|---|---|---|
| [`invoicing/numbering.md`](invoicing/numbering.md) | the stored running number and its number parts, raw writers of invoices (replication, move, backup restore, org copy, POS copy), a sales series without a year, the yearly mirror row, readers of the number's form | `packages/services/src/biz/invoice-number*`, `packages/services/src/biz/yearless-numbers.ts`, `packages/services/src/biz/sequence*`, … (22 in all) |
| [`invoicing/email.md`](invoicing/email.md) | FR-10 e-mail of one outgoing invoice, a list's ticked documents by e-mail (invoices, customer orders, stock movements), who mails what, the doc-email engine and packing, refusal order, outbox settling, never "send" in a route | `packages/services/src/biz/doc-email/**`, `packages/services/src/biz/email.service.ts`, `packages/services/src/biz/relay/outbox-worker.ts`, … (23 in all) |
| [`invoicing/cash-sales.md`](invoicing/cash-sales.md) | invoice for a cash sale (claims, whole or in parts, counting the sale once), attaching an existing invoice to a cash sale, credit and debit notes refunded or paid at the counter as they are issued, the settle-cash backlog | `packages/services/src/biz/{cash-sale-invoice.service,cash-settlement.service,settlement-backlog,sale-counting,sales-lines}.ts`, `packages/services/src/biz/document/**`, `packages/services/src/biz/doc-import/persist.ts`, … (14 in all) |
| [`invoicing/stock-links.md`](invoicing/stock-links.md) | a receipt first then its bill (claims, release, link-receipts, receipt overlap, no-supplier receipts, a movement names its document's party), the goods first then their invoice (dispatch notes, dispatch overlap), what a bill's goods cost with its discounts off, movement warehouses fitting the type, fenced and kept imports of linked movements | `packages/services/src/biz/{receipt-bill*,bill-*,dispatch-invoice*,issue-document*,invoicing.service.ts}`, `packages/services/src/biz/document/**`, `packages/services/src/biz/doc-import/**`, … (20 in all) |
| [`invoicing/prints.md`](invoicing/prints.md) | a bill's stock receipt print (the receipts' own movement documents, price levels, priceLevel / priceLevels), companion documents (declaration of conformity, handover protocol) numbered by their first print, x-document-number, the sales list's related documents, deliveries with their protocols and certificates (FR-35) | `packages/services/src/biz/stock-movement-print.service.ts`, `packages/services/src/biz/{stock-movement-prices,movement-prices.service}.ts`, `packages/config/src/{stock-receipt-price,movement-prices}.ts`, … (24 in all) |
| [`invoicing/document-form.md`](invoicing/document-form.md) | save, issue, print and get paid on the document, the form's parts, pending-changes guard, latest-only, load errors and refusals, row keys, one formatter, four-decimal prices, app confirm dialogs, a list keeps its place, one issue path, notes from an invoice, the two action bars, an article starts its documents (?productId=), the order forms' base, typed API modules, PUT /fiscal/device status | `packages/web/src/modules/invoicing/components/document-form/**`, `packages/web/src/modules/invoicing/composables/document-form/**`, `packages/web/src/modules/invoicing/composables/{document-issue,useDocumentIssue,print-settings,document-row-actions,useRowPrint}.ts`, … (21 in all) |
| [`invoicing/contact-ledger.md`](invoicing/contact-ledger.md) | contact ledger search by product and number, per-line summary shares, stock movements in the ledger (with their document or on a row of their own, valued at cost), a period's last day, reports told their caller, lineTotal gross on every document and migration 0023 | `packages/services/src/biz/contact-ledger*`, `packages/services/src/biz/product-ledger.service.ts`, `packages/services/src/biz/local-day.ts`, … (17 in all) |

## Draft+Issued Invoice Numbering (2026-04-28)

Drafts use per-type DRAFT_* counters (DRAFT_INV/PRF/OFR/CN/DN/BILL); cash sales skip drafts (CS direct). On `/send` or `/receive`, `issueDocument` allocates a new issued number from the canonical SALES_DOC/PROFORMA/OFFER/BILL counter (last, inside the issue's transaction: FR-29.11), sets `draftNumber = previousInvoiceNumber`, replaces `invoiceNumber`, and appends to `numberHistory[]`. Display prefix override (per-org-global) lives on the Sequence year=0 sentinel doc; future allocations only. **Documents are editable in EVERY status** — PUT applies no status or posting check; an issued document's stock follows its edited lines (#1365, [`invoicing/stock-links.md`](invoicing/stock-links.md)). The edit-sent guard (409 when a posted JournalEntry referenced the invoice, with credit-note remediation) was **removed**; ⚠ an edit to a posted document does NOT re-post, so the JournalEntry keeps its pre-edit amounts and trial balance / P&L / balance sheet report the stale figures with nothing marking them so — repost is manual. DELETE keeps its draft-only guard. Configuration page at `/invoicing/configuration/sequences` (admin/manager only).

## Offers („оферта") — a quote before the proforma (2026-11-12)

- **Converted once** — `POST /invoices/:id/convert { target }`: an offer into a `proforma` or an `invoice`
  (default), a proforma into an `invoice` only (`config/constants#QUOTE_CONVERTS_TO`). The new document is a
  DRAFT of the target's draft series; it carries the deal over and names its source (`proformaId`,
  `offerId`; a proforma made from an offer passes `offerId` on to its invoice). The quote becomes
  `converted` with `convertedInvoiceId`; the list returns `convertedInvoiceType`, `offerNumber`.
  ⚠ Once by a compare-and-set AFTER the draft exists: two presses at once (two tabs, „→ Проформа" and
  „→ Фактура") make one document, the loser deletes its draft and answers 409. A voided quote converts
  into nothing (400 `quote_withdrawn`; the API took a voided proforma until this). The target's kind must
  be the role's to create (403 `capability_required`, `sales-docs.create` for an invoice).

- ⚠ **A quote is no money** — `QUOTE_TYPES = ['proforma', 'offer']`, `isQuoteType()` in `config/constants`.
  Issued it is `sent` with `amountDue = total`, which is exactly what a receivable reader counts. Every
  reader of money or stock leaves the quotes out: stock booking (`movesNoStock`), the journal handler,
  the fenced import, `/payments` (422 `quote_takes_no_payment`), `getInvoiceSummary` (when no type is
  named), both agings, the contact form's balance, `/stats/contact`, `checkOverdueInvoices`, and the
  contact ledger's TOTALS (its rows list them). Until this, every issued proforma never converted counted
  as owed on the dashboard and in the aging. A new reader of outgoing `sent` documents must do the same.

- ⚠ An older on-prem master (FR-20) does not know the type: an org moved to one carries offers its code
  treats as sales documents (the move copies raw). Say so in the next server release's notes.

## The document services (2026-11-18, FR-32.21, #797)

- **Where it lives.** Creating, updating and issuing a document are `services/biz/document`: `createDocument`
  (`POST /invoices`), `updateDocument` (`PUT /invoices/:id`) and `sendDocument` (`POST /invoices/:id/send`, around
  FR-29.8's `issueDocument`), with `convertQuote` and the list's `listFilter` / `listRows`. A handler of
  `invoice.controller.ts` reads its request, says who may, calls one and answers what it says;
  `unit/invoice-handler-size.test.ts` holds every handler there to 80 lines (they were up to 326).
- ⚠ **A route that calls a document service answers through `answered(status, …)`.** A service refuses by returning
  `refuse(code, body)` (`services/biz/document/refused`), never by calling the route's `status`: returned as it is, a
  `Refused` is a 200 whose body is `{ statusCode, body }`. A helper that takes a `Status` (`whoHolds`, `draftTaken`,
  `receiptPrinting`) takes `refuse` inside a service and `status` inside a route.
- ⚠ **What reaches a device stays in `api/src/invoicing`, and the route hands it in.** `services` does not depend on
  `fiscal`: a cash sale's drawer and receipt (`lib/cash-register-sale#cashSaleTill`), the receipt or refund at issue
  (`lib/counter-issue#counterAtIssue`) and finishing a dead receipt before an edit (`finishInterruptedDocuments`) are
  passed to the service by the route, which calls them by name. That call is how `unit/fiscal-route-declared` sees the
  route reach a device: a port passed as a plain object would hide it.

## The document lists open on the number, the highest first (2026-12-08)

A list of documents that names no sort answers by its number, the highest first (`config/list-sorts`), and its grid
asks for the same; a column the user sorts by wins. Under the number, in either order, the drafts come first
(owner, 2026-12-15, #1296). The default, the drafts and the grids: `web-app.md`.

- ⚠ A list of one `type` and no direction (Proforma, Offers, the register's documents in Reports) is not ordered by the
  direction's index: it is read through `{ orgId, type, issueDate }` and sorted in memory, as it was by `createdAt`.
  `integration/list-plans.flow.test.ts` holds that, beside the direction lists' index-only pages. Its drafts, first
  under the number (#1296), are read through `{ orgId, status }` and sorted in memory too.

## A credit note shows its minus wherever it is shown (2026-12-17, #1340)

- ⚠ **Storage does not change, and a figure is signed once.** A note is stored positive; the form's payload, its totals
  and the „Словом" it writes are built from the positive figures, as before (`buildPayload` is untouched). The sign is
  put on only where an amount is SHOWN (`shownAmount`). The readers that sign for a sum already (the list export's rows,
  `toExportRows`; the contact ledger's lines; the contact's open-balance rows; the reports) are never signed again: the
  single-document sheet is handed the document as stored (`signStornos: false`) and signs it itself, and
  `PrintLineSpec.document` must be the document's own lines.
- The rule is `config/money-sign` (`moneySign`, `shownAmount`; `services/biz/money-sign` re-exports it): a credit note
  shows a minus on both sides, a debit note none, like an invoice. A new screen or print of a document's amounts asks it.

## Where the org rounds its lines, each is to the cent before the sum (2026-12-22, #1537)

- **The org's switch** is `Org.settings.invoicing.roundLines` (`config/line-rounding#lineRoundingOf`, unset is NO; on
  at regal-pz, regal-sf and their test copies by migration 0037). **A document keeps the rule it was made with** in
  `Invoice.roundsLines`, which the server sets and no body does. ⚠ Read the document's flag on a stored document and the
  org's switch only as one is made; an edit never changes the flag.
- ⚠ **Every caller of `lineAmounts`, `withLineAmounts`, `invoiceTotalsOf`, `computePosTotals` or `tillLineAmounts` says
  which rule** (`rounds`, false when left out), and never as a bare callback (`lines.map(withLineAmounts)` passes the
  index as the rule). A projection that feeds `documentLineFigures` or `lineAmounts` selects `roundsLines`.
- ⚠ **Only the line's NET is rounded.** Its VAT and gross stay at full precision over that net, as below, and the
  document's VAT is rounded once. Rounding a line's gross too breaks the money per rate, the receipt and the storno.
- **A document made from another takes its rule**: a note its invoice's, a converted quote, a sale's invoice and a
  storno their source's. A link to a draft takes the draft's; one made from an order or a stock note, the org's.
- **Where the rule is to round, the total a client sends may keep the old sum** (`ruleOfTotal`): a screen open since
  before the switch keeps the total its person read. ⚠ Never the other way: where the rule is not to round, a total
  that equals the rounded one changes nothing. A stock note keeps no flag, so its stored total tells its rule.

## A line keeps its full precision; only a display rounds it (2026-12-18, #1368)

- ⚠ **A line's `taxAmount` and `lineTotal` are stored at full precision, never to the cent.** Every place LGR computes
  them passes them through `config/pos-totals#fullPrecision` (fifteen significant digits, so no binary noise), never
  `round2` or `toFixed`: the till (`tillLineAmounts`, `fromPosTransaction`), the cash sale (`cashSaleLineAmounts`), the
  forms (`document-payload.ts#savedLineAmounts`), the server's fill-in (`withLineAmounts`), a cash sale's invoice
  (`invoiceLineFrom`), a receipt's bill, an order's invoice (`reservation-convert`) and a storno part's VAT. A sum of
  lines is summed at full precision and rounded once, where it becomes a figure: a document's totals, a rate's money
  (`roundMoney`, `toCents`). An imported line keeps the figure its file gave.
- ⚠ **A page shows a line from its terms (`config/line-amounts#documentLineAmounts`, `documentLineFigures`) and rounds it
  only as it shows it.** A document stored before keeps its rounded `lineTotal`, and a page that reads that figure
  shows its cent: the till rounded the VAT first, so 1 × 20.513 at 20 % stored 24.61 under a total of 24.62 (regal-sf
  CS-2026-00140). Never `+(x).toFixed(2)` for money, which rounds 24.615 down: `roundMoney` rounds half away from
  zero, as the formatter (`ui-shared/format`, Intl on the decimal value) does.
- **A formatter takes a number to fifteen significant digits before Intl rounds it** (`number-display.ts#withDecimalPoint`,
  the PDFs' `money()`; #1373): a sum of full-precision lines can land a hair under a half cent (0.05 × 1.1 + 0.022 × 5
  is `0.16499999999999998`), which Intl alone shows 0.16 for 0.165. A new display formatter does the same. A plain-text
  amount in a print or a sheet goes through `config/price-precision#formatFixed` (`line-format#money`,
  `excel/base.excel#formatCurrency`), which does it too (#1420), never `toFixed(2)`.
- ⚠ **A document stored before #1368 is never rewritten to full precision** (owner, 2026-12-20): its cent-rounded
  `lineTotal` and `taxAmount` are what its client was given, and an audit compares the two. No migration, script or
  sweep recomputes them; only a document saved from now on takes the full precision.

## A document we issue takes no line at 0 (2026-12-21, #1485)

- ⚠ **A line with quantity 0 or unit price 0 is refused** on a sales invoice, an offer, a proforma, a cash sale and a
  credit or debit note we issue: `422 { code: 'line_zero_value', lines: [{ line, problem }], message }`, each line by
  its number from 1. One rule, `config/zero-lines#lineRefusal`, asked through `document/line-rules#lineRuleRefusal`
  by `createDocument`, `updateDocument` (when the body sends lines), `sendDocument`, `convertQuote` and
  `doc-import/persist#convertDraftInvoice` (`POST /doc-import/convert` issues any draft id) for a draft the import did
  not write (`isImportedDocument`: its first status `ocr_import`). A line below zero stays (an advance or a discount
  taken off). Not asked: an incoming document, an invoice for a cash sale (`cashSaleRef`: the sale's lines), the till,
  the importers' own writes and their drafts, an org copy. A new path that writes lines of these types asks it too.
- ⚠ **The form no longer drops a blank row** of such a document: a row with no article and no description is a fault on
  its row, as a line at 0 is (`document-form/line-checks.ts`), and nothing is sent until it is filled in or deleted.
  Only the last row while nothing is on it, the row for the next article, is left out. A bill still drops its blank
  rows. A last row with a quantity or a price typed and no name is no entry row: it is marked too.
- ⚠ **A line without an article is the org's to allow** (owner, 2026-12-21): `Org.settings.invoicing.allowTypedLines`,
  Settings → Organization, „Sales documents". **Unset reads as allowed** (`config/zero-lines#typedLinesAllowedOf`; most
  orgs never set it, so never read it as a plain boolean). `false` refuses, on the same documents and paths as the
  zero rule, every line with no `productId`, or one that is no article of the org (a made-up, another org's or a
  malformed id; a deactivated article is one): `422 { code: 'line_without_article', lines: [{ line, problem: 'no_article' }] }`,
  for every role, the Administrator too, before the price is asked; the form marks such a row `no_article`. Where it
  is allowed, a typed line's figure is still `sales-docs.manual-price`'s (`typedPriceRefusal`), and never 0. Off on
  regal-pz, regal-sf, test-regal-pz and test-regal-sf (migration `0036`). The test-org copy job does not carry
  settings over: a copy keeps its own.
- ⚠ **The invoice routes take an older `lines[].product` beside `productId`, and the model stores `productId` only.**
  `createDocument` and `updateDocument` put a `product` that is an id into an empty `productId` first
  (`line-rules#articlesAsStored`), so the line is stored with its article and moves its stock; the rule reads
  `productId` alone (`lineArticleId`). Counted as an article and then dropped, it let a typed line past the switch.
- ⚠ **One answer lists every fault of every line** (a line with two is named twice). Its code is `line_without_article`
  when any line has no article, else `line_zero_value`: read `lines[].problem`, never the code, to say what is wrong.
- ⚠ **A correction may carry its invoice's own lines as they were** (owner, 2026-12-21): a credit or debit note's
  (`relatedInvoiceId`), and those of a number clash's re-issue (`stockSource.detectedBy: 'number_clash'`, whose marker
  names the invoice; no client writes it): `correctedInvoiceOf`. A line is the invoice's own by the same article (or
  both without one) and the same description, not by its quantity or price (`isOriginalLine`). It needs no article, and
  may be at 0 only where the invoice's line was: a price or quantity set to 0 on the note is refused, as is an added line.
  Only an issued invoice lends its lines: a draft, voided or cancelled one lends none (`document-checks#isCorrectable`,
  what `validateRelatedInvoiceRef` asks too).
- ⚠ **What a stored document holds is not rewritten.** A draft made from stock notes or an order with a line the price
  engine found no price for, a quote or a document saved before the rule, keeps its line, and is refused only when it
  is saved with its lines, issued or converted. `scripts/import-cash-register-sales*.ts` post `POST /invoices`: a day
  with an aggregated row at 0 is refused whole. `scripts/import-cash-register-sales-api.ts` posts a row it matched to no
  article with no `productId`: where the switch is off, a day with one unmatched row is refused whole.

## A contact's company number is `taxNumber`, and no second field (2026-12-23, #1588)

⚠ Never read or write a contact's `taxId`: it is gone from the model, so a query by it finds nobody and a create drops it.
The ЕИК is `taxNumber` on a contact, as on an org. A print's party row, the export column `contactTaxId` and a books file's
row (`AnalyticItem.taxId`) keep the old name and hold the contact's `taxNumber`; an employee's `taxId` is payroll's own.
A number brought in from an older backup is folded by `config/contact-tax-number`.

## A bill's discounts are shown, kept, printed and booked (2026-12-29, #1784)

- ⚠ **What a document's discounts are is read in one place, `config/document-discount`**: a line's own is its `discount`, one
  of the whole document is `wholeDiscountOf(doc)`, which has no field of its own (what `discountTotal` holds beyond the
  lines', where the total takes it). The cost of the goods, the entry, the form, the print and the server's reckoning of a
  request all ask it. ⚠ Never sum the lines for a document's net or VAT where it has one: the lines are before it, and
  `total - taxTotal` and `taxTotal` are the document's (`createInvoiceJournalEntry`: from the lines it waited as a draft).
- ⚠ **A bill without a discount says no word of one**: its request has no `discount`, `discountTotal` or `taxTotal`, and its
  lines keep the expressions they always had (`discountOnLine`). While it has or had one, the form says them all, 0 too.
  By that silence the server knows a page loaded before this, whose amounts leave the discount out, and refuses it in
  words (`leavesDiscountOut`, 409 `discount_left_out`); a body with lines and no total keeps the whole bill's.
- ⚠ **A discounted bill nobody changed keeps its paper's totals** (`document-payload#keptTotals`): a supplier may charge the
  VAT before his discount. Changed, it is reckoned: the VAT falls by the VAT of what the discount takes off.
- ⚠ **A document we issue looks and prints as it did.** The row for a discount of the whole document stands on a bill always,
  on any other type only while the document has one; the print's rows „Отстъпка" and „Данъчна основа"
  (`reporting/discount-rows`) stand on a received document with a discount, and on an issued one with a discount of the whole.

## A note for a part of a discounted document takes its lines' share (2026-12-29, #1789)

- ⚠ **A credit or debit note's discount of the whole is the share its lines bear of its invoice's**, `document-form/note-discount`,
  never the invoice's whole: one piece back of a bill of 120.00 with 4.00 off is 6.23, and started at 1.68. The form keeps it at
  the share while lines are removed or lowered, until the person types an amount: theirs stays (`invoiceDiscount.own`).
- ⚠ **An invoice's notes of one type share its discount among them**: what the others took is off first, and the one that
  completes the invoice takes the rest. A void note took nothing; a draft counts only while both fit into the invoice. So
  the form reads them (`GET /invoices?relatedInvoiceId=`), and only where the invoice has a discount of the whole. Its issued
  notes of the other type give theirs back only once these are over more than the whole of it (credited, debited, credited again).
- ⚠ **Set a form's currency and rate before a share, in one go**: a share reckoned in between is taken for the person's amount.
- ⚠ **A line of text is told by the words its invoice had** (`invoiceText`, on the form alone), never by what it says now.
