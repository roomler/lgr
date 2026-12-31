---
paths:
  - "packages/services/src/biz/{cash-sale-invoice.service,cash-settlement.service,settlement-backlog,sale-counting,sales-lines}.ts"
  - "packages/services/src/biz/document/**"
  - "packages/services/src/biz/doc-import/persist.ts"
  - "packages/services/src/biz/cash-register/{journal,payment-receipt}.service.ts"
  - "packages/services/src/biz/digest/daily-digest.service.ts"
  - "packages/services/src/biz/{product-ledger,contact-ledger}.service.ts"
  - "packages/services/src/biz/reports/sales-history.report.ts"
  - "packages/api/src/invoicing/controllers/invoice.controller.ts"
  - "packages/api/src/invoicing/lib/{cash-register-sale,counter-*}.ts"
  - "packages/web/src/modules/invoicing/components/{AttachToCashSaleDialog,CashSaleInvoiceDialog}.vue"
  - "packages/web/src/modules/invoicing/views/CashSale*"
  - "scripts/{settle-cash-invoices,attach-repaired-overlaps}.ts"
  - "packages/tests/src/**/*{cash-sale,cash-settlement,settle}*"
  - "packages/e2e/tests/cash-sale-invoice.spec.ts"
---

# Rules and traps: Invoicing documents: Cash sales and counter settlement

Part of [`invoicing.md`](../invoicing.md), the rule of its area: invoice for a cash sale (claims, whole or in parts, counting the sale once), attaching an existing invoice to a cash sale, credit and debit notes refunded or paid at the counter as they are issued, the settle-cash backlog
Every section stands here as it stood there. Why each one exists: [`docs/history/invoicing.md`](../../../docs/history/invoicing.md).

## Invoice for a cash sale (2026-10-25, #171 / #203, FR-21 D-14 / §3.9)

- ⚠ **Only the invoice stores the link** (`cashSaleRef`, `lines[].cashSaleLineId`). Nothing of it is
  written to the cash sale (FR-20.51): its invoices are a query on `{orgId, 'cashSaleRef.cashSaleId'}`.
  The one exception is the ORDER claims are judged in, `register.invoiceClaims` (#446), kept on the sale
  as a storno's claims are (`register.stornoClaims`).
  ⚠ The DAL's entity mapper drops nested `_id`s, so cash-sale line ids come from Mongoose, never
  from `getRepos()` documents (`invoicingByCashSale` takes ids for that reason).

- Quantities: a cash sale that **names a customer is invoiced whole, once**; one without (an imported
  till day, a walk-in) **in parts**, never beyond what was sold. Each line is a budget across live
  invoices, drafts included. Claims are inserted under a `~pending:` number and checked in the order
  each then takes atomically on the sale (`takeTurn`, #446; `_id` order let a later id that read first
  and an earlier one written after it both pass) — the earlier claim wins, a later one that does not
  fit deletes itself — so nothing locks
  the sale and a refused request burns no SALES_DOC number.

- ⚠ **The invoice is not dated before the sale's day in the org's zone** (#1910), at its making and by an edit of its
  draft (#1919): the check reads both dates through `local-day.ts#documentDay`, never the UTC day (a sale rung at 00:30
  took an invoice of the day before).

- ⚠ **Every reader counts the sale once** (`services/biz/sale-counting.ts`): totals count the cash
  sale and skip invoices with `cashSaleRef`; per customer the invoice counts for its customer and
  the cash sale stops counting for its own contact. Applied in sales history, the digest (KPIs,
  FR-11.10, FR-11.11), the product and contact ledgers and the dashboard's paid-30d. The sales
  register keeps the invoice (new `cashSale` column, `meta.forCashSales`). **A new reader of
  sales must use the helper**, or it counts an invoiced cash sale twice.

- **Attaching an invoice that already exists** (2026-10-28, FR-21 §11): „Към касова продажба…" on
  an issued sales invoice written before the day's till export arrived — the till sold the goods,
  the invoice dispatched them again. `GET /invoices/:id/cash-sale-candidates` (the cash sales of
  its day it fits), `POST /invoices/:id/attach-to-cash-sale {cashSaleId}`, the dialog
  `web/src/modules/invoicing/components/AttachToCashSaleDialog.vue`. Attached, it becomes what R0 issues:
  its dispatch comes back ONCE (a reversal at cost, noted „Attached to cash sale …"), then it
  carries `cashSaleRef` and the `stockSource` marker, is paid by the till (`cash_register`
  payments replace `cash_on_issue`/`card_on_issue`, whose entries are retired), and its
  `taxEventDate` is the sale's date. Its number and amounts never change.

- It fits a sale of the SAME day (the org's days, `documentDay`) that sold every one of its lines, within what that
  sale has not invoiced yet. Against a single sale (till or back office) a line must match the
  article, price (½ cent), discount and VAT. ⚠ **An imported till day matches on article and VAT
  only**: it carries one line per article at the day's AVERAGE price (1,899 of 3,418 regal lines
  are priced beyond the cent), so 9 of the 82 snapshot-verified overlaps (2026-10-28) differed in
  price from their own invoice. With that rule all 82 fit.

- ⚠ **Its claim comes LAST** (`fitsAsLast`), not in `_id` order: the invoice existed before the
  claim, so its older `_id` would let it in over a newer conversion (`overClaimed` checks a
  claim only against older ones).

- ⚠ **Overlaps repaired by hand before this button attach too**: dispatch reversed, then
  `stockSource.marker` set to the till day's `reference` (`salesAnalysis:<date>`). They need it,
  because without `cashSaleRef` every total counts those sales twice (83 such invoices on
  2026-10-28: 82 in regal-sf, 1 in regal-pz). Such an invoice attaches to that day only and nothing is reversed again. If its
  dispatch is not all back, it is refused (`attach_needs_attention`): with a marker set,
  `reverseInvoiceStockMovement` does not even run (`movesNoStock`). The old marker and its
  arbitration note go into the audit entry.

- Refused, never guessed: a draft (issue from the sale instead), a payment entered by hand, an
  invoice that serves an order or moves no stock for any other reason, and one whose OWN journal
  entry is posted (`invoice_in_ledger`: void it first). ⚠ A payment's entry carries the invoice as its
  `sourceId` too, so `ownEntriesOf` leaves out the entries the invoice's payments name; an own
  entry still in draft is voided on attach.

- Claim (with `leaseUntil` on the invoice) → storno re-read → fit → reverse → finish. A retry of
  the same pair resumes once the lease lapses; a dispatch that is partly back already refuses
  (`attach_needs_attention`) rather than reversing twice. ⚠ There is no detach. A void frees the
  sale's quantities but moves nothing (the dispatch came back on attach), so an invoice attached
  by mistake — a separate sale after all — needs a new invoice that dispatches its goods.

## A discount on a back-office cash sale (owner, 2026-12-13)

- `lineHasDiscount('cash_sale')` is true: the form (`CashSaleTerminal.vue`), the page's line gross and every print take
  a line's discount. Its column is the invoice's (`useInvoiceLineColumns`, off by default), toggled in the same picker
  (the cart's cog, the one choice the Print dialog edits too); „Discount Total" shows in the cart's totals while the
  column is on or a line has one (`RegisterTerminal` `showDiscount`, the invoice's test).
- ⚠ **A cash sale's line amounts are `cashSaleLineAmounts`, on the form and the server alike**
  (`document-payload.ts#savedLineAmounts`): the discount-aware sum only where a line HAS a discount. The discount-aware
  sum rounds a half cent the other way on about 1 undiscounted line in 1,300 (27 × 50.0625 at 20 %: 1622.03, not
  1622.02), so a line without one keeps the amounts every earlier sale stored.
- Since #1368 (2026-12-18) those amounts are at full precision (`fullPrecision`), never to the cent, so both sums are
  1622.025 and the half cent no longer splits them: a display rounds it (`invoicing.md`, "A line keeps its full precision").
- The server needs nothing new: it already stored a line's discount, totalled with `computePosTotals` and printed the
  line with the device's own percent (`receipt-lines.ts`, `sentDiscount`), as the till does. A new sale is rung up on
  the till (`PosTerminalView`, `/cash-sales/new`), which takes the same discount through the same column choice
  (`fiscal/cash-register.md`, "A line discount at the till"); the form serves a restored draft and a saved sale.
  `integration/cash-sale-discount.flow` holds the form's sale, its receipt and its invoice, and the till's sale and storno.

## A credit note refunded at the counter is refunded as it is issued (2026-11-27, FR-25 R3, #471)

- **What.** `syncCashSettlement` (`services/biz/cash-settlement.service.ts`) settles an issued outgoing credit note
  whose method is cash or card the way it settles an invoice paid at the counter: what it still has to give back
  becomes one refund by that method, marked `cash_on_issue` / `card_on_issue` and dated the note's issue date, and
  the note is `paid` with nothing due. The same three paths call it: `/send`, `PUT /invoices/:id` and the import
  conversion. An edit follows as for an invoice: a lower total shrinks the automatic refund, another method withdraws
  it (and voids its journal entry), and a refund a person recorded is never touched. Bank transfer and cash on
  delivery stay due, a supplier's credit note is not this rule's, and a draft is left alone. A debit note takes the
  invoice's rule since the same day (below). `settlesOnIssue` says which documents the rule takes; the edit path asks
  it too.
- ⚠ **A note refunded as it was issued takes no second refund** (400: it is `paid`, like an invoice paid at the
  counter). To give the money back another way, change the note's method first: the rule withdraws its own row, and
  the refund can then be recorded. Voiding it is the same: `/void` refuses a `paid` document, as it does a cash
  invoice paid on issue, so its method changes first. Until 2026-11-27 such a note stayed `sent` and was voided as it
  stood.
- ⚠ **The backlog is `scripts/settle-cash-invoices.ts`, credit notes included** (`--type invoice|debit_note|credit_note`,
  all three by default). A credit note with a storno tried is never selected, as an invoice with a receipt tried never
  is: its refund is that storno's (`settlement-backlog.ts`).

## A debit note charged at the counter is paid as it is issued (2026-11-27, FR-25 R3, #471)

- **What.** `SETTLED_TYPES` (`services/biz/cash-settlement.service.ts`) takes the debit note with the invoice and the
  credit note. An issued outgoing debit note whose method is cash or card is settled as an invoice is: what it charges
  becomes one payment by that method, marked `cash_on_issue` / `card_on_issue` and dated its issue date, and the note
  is `paid` with nothing due. The same paths call the rule, an edit follows as for an invoice, a payment a person
  recorded is never touched, and bank transfer and cash on delivery stay due.
- ⚠ **A debit note paid as it was issued takes no second payment** (400: it is `paid`), and `/void` refuses it, as for
  an invoice paid at the counter: to take the money another way, or to void it, change its method first.
