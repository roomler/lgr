# History: Invoicing documents

What was built in this area, release by release: numbering, offers, cash-sale invoices, receipts and bills, issue/print/pay, e-mail, the contact ledger.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/invoicing.md`](../../.claude/rules/invoicing.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## Draft+Issued Invoice Numbering (2026-04-28)

Drafts use per-type DRAFT_* counters (DRAFT_INV/PRF/OFR/CN/DN/BILL); cash sales skip drafts (CS direct). On `/send` or `/receive`, `issueDocument` allocates a new issued number from the canonical SALES_DOC/PROFORMA/OFFER/BILL counter (last, inside the issue's transaction: FR-29.11), sets `draftNumber = previousInvoiceNumber`, replaces `invoiceNumber`, and appends to `numberHistory[]`. Display prefix override (per-org-global) lives on the Sequence year=0 sentinel doc; future allocations only. **Documents are editable in EVERY status** — PUT applies no status or posting check. The edit-sent guard (409 when a posted JournalEntry referenced the invoice, with credit-note remediation) was **removed**; ⚠ an edit to a posted document does NOT re-post, so the JournalEntry keeps its pre-edit amounts and trial balance / P&L / balance sheet report the stale figures with nothing marking them so — repost is manual. DELETE keeps its draft-only guard. Configuration page at `/invoicing/configuration/sequences` (admin/manager only).

### A sales series without a year (2026-11-15)

An org may number its sales documents (invoices and their notes, the `SALES_DOC` series) **without a year**:
`INV-3000004107`, ten digits that go on from one year into the next. It is the form a number brought in from
another system already has (`convertDraftInvoice` issues `<prefix>-<original number>` and raises the counter past
it), so an org that imports and also issues by hand read two ways until it chose this: `INV-3000004104` imported,
`INV-2026-3000004106` issued here. Every other org, and every other series, keeps a number per year.

- **The switch** is on the sequences page (`/invoicing/configuration/sequences`, the "Numbering" column) and is
  stored as `continuous: true` on the series' year-0 Sequence row, beside its display prefix
  (`sequence.service#isContinuousSeries` / `setContinuousSeries`). `PUT /invoicing/sequences/:prefix` takes
  `{ displayPrefix?, continuous? }` and changes only what a request names; `continuous` on any other series is
  **422 `not_continuous_series`** (the registry's `mayBeContinuous` says which series may). Audit-logged. Future
  allocations only: a document keeps the number it has.
- **The documents issued with a year BEFORE the choice** keep it unless the org asks:
  `scripts/drop-year-from-sales-numbers.ts` (`services/biz/yearless-numbers.ts`; dry run by default, `--execute`
  needs `--backup`, `--restore` puts a backup back) brings `INV-2026-3000004106` to `INV-3000004106`. Only the year
  goes: the running number, the counters and every link by id stay, and `numberHistory` names the number the
  document had. It refuses an org whose series is numbered per year, and it leaves, counted by reason, a number
  another document already holds (`taken`), one that two years would share (`twice`: a series that started again
  each year cannot be brought over), BOTH documents of a number issued twice (`clash_pair`), a draft, and a
  document of another series. Text that quotes the old number (a reversal movement's note, a journal entry, the
  audit log) stays as written and is counted. ⚠ From then on every reader of the number's form takes such a
  document for an imported one: the daily importer's index, its audit's content compare, and the passes that
  act on `INV-<number>` (`scripts/lib/void-annulled.ts`, `scripts/repair-invoices-from-plusminus.ts`).
- **It counts on ONE row**, the year-0 row's `lastNumber` (`getNextContinuousNumber`): the same atomic `$inc`
  as every counter, so no number is given twice and none is skipped, whatever year a request's clock says.
  - Before counting, that row is raised to the highest of every row of the series and of every number of the series
    on a document, **with a year or without** (`currentMaxSuffix(…, { everyYear: true })`).
  - After counting, the number is written to **this year's row** as well. ⚠ That mirror is load-bearing: the legal
    mark on a master, the last numbers a person records after a promotion (`legalCounters`, which leave the
    year-0 row out) and a build that does not know the option all read the YEARLY rows. A document carries a number
    only after the mirror is written.
  - ⚠ Do not move the count back onto the yearly rows. That was the first version: two years counted on at once
    (midnight on 31 December, two servers whose clocks disagree) had to look at each other's row afterwards and give
    a number up, which leaves holes in a legal series.
- **The form's preview and the issue agree**: `peekNextInvoiceNumber` is the one reading behind
  `GET /invoice/peek-next` for an issued number, in both modes. Drafts are numbered per year as before.
- `scripts/reconcile-sequences.ts` leaves a continuous series out: every allocation of it catches up by itself.
- ⚠ **Other readers of the number's FORM.** An importer that tells a document typed here from an imported one by
  the year in its number (`scripts/lib/invoice-index.ts`: `INV-<year>-<n>` = "entered by hand") sees both
  as `INV-<n>` once the org numbers without a year. Both were skipped before and both are skipped now; only
  the label in its log changes. Its audit (`scripts/audit-coverage-api.ts`) then compares such a document with
  the other system's invoice of the same number and lists a difference as `DIFF`, and lists one with no
  counterpart there. ⚠ One series, two systems: a number issued here stands for the other system's invoice of
  that number, so the two must not both issue.
- **The highest number is counted in the database** (`currentMaxSuffix` is one `$group`, index-covered): a
  continuous series matches every sales document the org holds, and the reading runs at each issue and each
  time a form asks for the next number.
- **The legal mark's ceiling is ten digits** (`legal-mark.service#SERIES_MAX`). It was nine: a ten-digit
  counter's mark was dropped as damage at every read, so a series standing where another system's numbers
  left it had no mark on a master, and a database put back below it locked nothing.

## Offers („оферта") — a quote before the proforma (2026-11-12)

Invoice `type: 'offer'`, at `/invoicing/offer` (list, `/new`, `/:id/edit`): the proforma's form and list
(`DOCUMENT_CONFIGS.offer`, `OffersView.vue`), in a series of its own — `DRAFT_OFR`/`DRF-OFR` while a draft,
`OFFER`/`OFR` once issued (`sequence-registry.ts`; renamable on the sequences page). Not a legal series.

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
  named), both agings, the contact form's balance, `/stats/contact`, and the
  contact ledger's TOTALS (its rows list them). Until this, every issued proforma never converted counted
  as owed on the dashboard and in the aging. A new reader of outgoing `sent` documents must do the same.
- **Access** rides on the `proforma` feature (`config/access/partition.ts`): the quotes are one kind, so
  every role that works proformas works offers, and no stored role needed migrating. The role editor
  labels it „Проформи и оферти".
- ⚠ An older on-prem master (FR-20) does not know the type: an org moved to one carries offers its code
  treats as sales documents (the move copies raw). Say so in the next server release's notes.

## FR-10 — email an outgoing invoice (2026-08-25)

- **`sendEmail` no longer returns `void`.** It returned nothing and swallowed both failure
  modes (missing key → warn+return; non-2xx → warn+return), so a caller could not tell a
  delivered invoice from one that vanished. Now returns
  `{ok:true} | {ok:false, reason:'not_configured'|'provider_error', detail?}`; the two
  fire-and-forget auth callers are unaffected. Attachments map to SendGrid v3
  (`content` base64, `disposition:'attachment'`), capped at 20 MB.
- `EmailLog` gains `status`/`error`/`entityType`/`entityId`/`attachmentNames` and logs
  **failures too**. Attachment CONTENT is never stored (asserted in a test).
- `POST /invoicing/export/:id/email` — sibling of the single export, sharing
  `lib/invoice-pdf.ts#renderInvoicePdf` so the attachment is byte-identical to Print (the
  extraction is refactor-only; the 46 export tests stay green unmodified).
  Guards: `canWrite` (read-only roles incl. `nra_auditor` → 403), outgoing only (422),
  **draft blocked** (422 — a `DRF-` number in a customer inbox is worse than no email),
  60s duplicate-send guard (429), `not_configured` → **503, never a fake success**,
  provider failure → 502.
- ⚠ **Naming landmine**: `POST /invoices/:id/send` already means *issue the document*. The
  email action never uses "send" in a route. ⚠ **i18n landmine**: `invoicing.email` is an
  existing *string* key — the new keys live under `invoicing.sendEmail.*` (the seeding script
  asserts this before writing).
- `.env.example` now documents `SENDGRID_API_KEY` + `FROM_EMAIL`. **Ops: `FROM_EMAIL` must be
  a SendGrid-verified sender** or every send 502s; prod's `lgr-secret` already carries the key.

## A list's ticked documents by e-mail (2026-11-16)

Seven lists tick rows and mail them: sales documents, proformas, offers and bills (kind `invoice`:
any document of the invoice collection), supplier orders (kind `order`: one sheet per supplier
group), customer orders (kind `internal-order`: the order's one sheet, see its bullet below) and
stock movements (kind `movement`: each as its printed sheet, by the warehouse API's own two
routes, see its bullet below). The dialog, the composable and the engine take a kind as a name and
two routes. FR-10's single route above (`SendEmailDialog`, `useRowEmail`) is untouched.

- **Two routes**: `api/src/invoicing/controllers/doc-email.controller.ts`, everything they decide in
  `lib/doc-email.ts`. The wire types and the dialog's planning are **`config/doc-email`**
  (import-pure, read by the server and the UI alike).
  - `POST /org/:orgId/invoicing/export/email/preview { kind, ids }` → `{ documents: [{ id,
    groupId?, number, docType, date?, status?, partner?: { id, name, email? }, blocked? }] }`.
    Writes nothing. At most 100 ids (`MAX_SELECTION`).
  - `POST /org/:orgId/invoicing/export/email { kind, to, items: [{ id, groupId? }], subject?,
    message?, locale?, columns? }` → `{ to, mails, queued, results: [{ id, groupId?, number,
    status: sent | queued | skipped | failed, reason?, message? }] }`. **One recipient and at most
    ten documents a request** (`MAX_DOCS_PER_MAIL`); the dialog asks once per recipient, in turn.
- ⚠ **A refused DOCUMENT is a row of a 200, never the request's status**: a draft among ten is
  `skipped` and the other nine are `sent`. The request is refused only for what is true of all of
  it, in this order: 403 (the session mails no document of the kind) → 400 (no valid address, no
  items, an unknown column) → 422 `selection_too_large` → **503 `not_configured`, before a single
  PDF is printed**.
- **Who mails what** is `lib/email-guards.ts` (`invoiceEmailSkip`, `orderEmailSkip`,
  `internalOrderEmailSkip`), and the SAME
  function decides the preview and the mail, so the two cannot disagree. A document of the invoice
  collection goes when the session WORKS on its kind (`writesKind(grant, kind, 'edit')`, FR-27.6);
  one of a kind it does not read is `not_found`, exactly like an id that names nothing. Only a
  `draft` is held back by status. ⚠ Wider than FR-10 on purpose: an INCOMING document goes (a bill
  forwarded to the accountant). An order's sheet takes the orders' read, `sales-docs.export` and
  `orders.create|edit`. `just_sent` (the 60 s double-click window) is per document AND address.
- **The engine** is `services/biz/doc-email/` and knows no kind. `emailDocuments({ orgId, userId,
  to, replyTo?, documents: [{ entityType, entityId, number, render }], subject, html })` renders
  two at a time, packs the files into mails that fit this node (`pack.ts`: ten attachments, and
  `config.relay.maxAttachmentBytes` on a master, the provider's cap anywhere else), sends each and
  answers per document. A render that fails drops that document only; a file no mail can carry is
  `too_large`. On a master the answer is `queued`, never `sent` (FR-20.86).
- **`sendEmail` takes `entities`** (`[{ entityType, entityId, attachmentName }]`): one `EmailLog`
  row per document a mail carries, each naming its own file. That is what lets the resend guard
  and a document's history read ONE document, whatever travelled with it. On a master the outbox
  payload carries the list. Absent, nothing changes.
- Every document that went or was queued gets an audit entry (`action: 'email'`). An invoice's
  `emailedTo` / `lastEmailedAt` change only when the mail has LEFT: at once when sent, from
  `relay/outbox-worker.ts` when a master's queued mail has gone.
- An invoice is attached as its Print prints it: the dialog passes the person's saved print
  columns (`readPrintSettings().columns`). An order's sheet is the SUPPLIER variant, and a role
  that does not see costs gets it without expected prices, as from the export route.
- **UI**: `ui-shared/components/BatchEmailBar.vue` (the bar in `ListScaffold`'s `#bulk-bar`, and
  the dialog's owner), `BatchEmailDialog.vue`, `composables/useBatchEmail.ts` (the state and the
  requests, without words; unit-tested with an injected `post`). Invoicing wraps them once:
  `web/src/modules/invoicing/components/DocEmailBar.vue` + `composables/doc-email-access.ts`, which asks the
  same `writesKind` the server does. A role that only reads ticks and clears, and sees no button.
  - **„До клиента / доставчика"** (the default when a document has a partner): a line per partner
    with the address on its card, each editable. A line left empty is not sent and its documents
    stay ticked. **„До един адрес"**: one field, prefilled with the address this person last
    mailed this kind to in this org (`lgr:doc-email-to-<kind>:<user>:<org>`, written only after a
    mail to it went).
  - One request per recipient per ten documents, one after the other. **503 `not_configured`,
    401, 403 and 409 stop the rest** (`stopsTheBatch`); any other failure is that recipient's.
  - Everything asked went → the dialog closes with a snackbar; otherwise it stays on the results.
    Either way only what went leaves the selection (an order, when every sheet of it went).
- **Customer orders** (kind `internal-order`, the customer orders list): each ticked order as the
  sheet its Print button downloads (`renderInternalOrderPdf`, no price on it), on the invoicing
  pair of routes. An item is the order's id; a `groupId` beside it is not read. In
  `lib/doc-email.ts` a kind is an entry of `PREVIEW_ROWS` and of `MAIL_ROWS`: one without both
  does not compile.
  - **Who mails what** is `internalOrderEmailSkip`, for the preview and the mail alike. The
    request takes what the sheet's export takes (`orders.view`, `sales-docs.export`) AND the work
    on orders (`orders.create|edit`): a role that only reads prints a sheet and mails none. ⚠ Its
    own access function, never the supplier order's: a customer order is read by `orders.view`
    alone. Per order: an id that names none in this org is `not_found`; a `draft` is held back
    (its sheet shows no number). ⚠ **A cancelled order GOES**, as every status but `draft`
    does: its sheet's title says it is cancelled, and telling the client so is a use. The
    `cancelled` reason stays a stock movement's.
  - A row's `docType` is `internal_order` and its `partner` the order's contact, so the dialog
    opens on „До клиента / доставчика" with a line per client. The mail names an order as its
    sheet is titled, in sentence case (`customerOrderDocName`: „Потвърждение на поръчка",
    „Поръчка (отказана)"), and states no total. `entityType: 'internal_order'`, audit module
    `invoicing`. An order keeps no send history, so the outbox worker needed no branch.
  - UI: `web/src/modules/invoicing/views/InternalOrdersView.vue` is a `fit`, `selectable` `ListScaffold` with
    `<DocEmailBar kind="internal-order">`; the button shows to
    `useDocEmailAccess().internalOrders()`, which `unit/doc-email-access` holds to the server's
    rule. ⚠ The list has nine columns beside its tick: the client's name is clipped at 9em (whole
    in its `title`) and a row's icons sit in one unwrapped row, which is what keeps a draft's row
    (four icons) one line at 1366 px.
- **Stock movements** (kind `movement`, the movements list): each ticked movement as its printed
  sheet. `api/src/warehouse/controllers/movement-email.controller.ts`, everything the two routes
  decide in `lib/movement-email.ts`.
  - `POST /org/:orgId/warehouse/movement/email/preview { kind: 'movement', ids }` and
    `POST /org/:orgId/warehouse/movement/email { kind: 'movement', to, items: [{ id }], subject?,
    message?, locale? }`: the answers, the caps and the refusal order of the invoicing pair. A
    row's `docType` is the movement's type, its `partner` the movement's contact. ⚠ A transfer
    names no contact, so ticked transfers open the dialog on „До един адрес": that is how a
    transfer to or from an external warehouse reaches the people of the other site.
  - **Who mails what** is `lib/movement-email-guards.ts#movementEmailSkip`, for the preview and
    the mail alike. The request: a session that works on movements (`movements.create|edit|delete`)
    or writes a Seller's transfers (`movements.create:transfer`, FR-26.7). That is the rule both
    route tables already reach every `warehouse/movement` write by, so NO row was added to
    either. Per movement, in this order: one the session does not read is `not_found`; a
    transfer-only session mails transfers, and any other type is `forbidden`
    (`lib/movement-access.ts#writesTransfersOnly`, the one rule the movement controller writes
    by); a `draft` is `draft`; a cancelled one is **`cancelled`**, a block reason this kind
    added (it moved nothing, so its sheet says nothing true); `confirmed` and `completed` go.
  - The file is `renderStockMovementPdf`'s (`<movementNumber>.pdf`, no price on it), the mail
    names each movement by its type word (`reporting/stock-movement.i18n.ts`), `entityType:
    'stock_movement'`, audit module `warehouse`. ⚠ A movement keeps no `emailedTo` history, so the
    outbox worker needed NO branch: a master's queued mail settles its `EmailLog` rows by
    `outboxId` like any other.
  - UI: `web/src/modules/inventory/views/MovementsView.vue` places its own table, so it carries the tick
    column (`show-select`, the ids) and `<BatchEmailBar kind="movement" …>` itself.
    `composables/movement-email-access.ts` names the server's capabilities again (the UI cannot
    import the warehouse API) and `unit/movement-email-access` holds the two together. ⚠ With the
    tick column the list is `list-fit` (`ui-shared/styles/list-fit.css`, the rules
    `ListScaffold`'s `fit` uses): its two warehouses and its contact are clipped at 9em and 10em,
    a row's icons are the size of a row menu, and the title row wraps, which is what keeps a
    390 px page from scrolling sideways.
- **What every kind's two routes share** is `services/biz/doc-email/request.ts`: the three
  whole-request refusals, `distinctItems`, `partnersOf`, `recentlyMailed` (the 60 s window,
  `RESEND_WINDOW_MS` in `config/doc-email`), `docEmailResults`, `auditMailed`.
- **Another kind** (the movement kind is the model) brings: two routes speaking
  `config/doc-email`'s types; its own loading and rules, handing `emailDocuments` an
  `EmailableDocument` with a `render` per document; the right rule for each route in BOTH route
  tables (`config/access/routes.ts`, `services/biz/route-permission.ts`), by a row of its own
  or by a prefix row that already reaches it, shown over the real route table (a role that only
  reads posts `{}` and gets 403, never 422); and on its list
  `<BatchEmailBar v-model:selected kind org-url preview-path email-path :may-email>`. A reason the
  catalogue does not know needs a `docEmail.reason.<code>` key ×4, or it reads as its code.
- ⚠ The outbox worker settles the send history of `invoice` entities only. A kind with a history
  of its own adds its branch there, or a mail queued on a master never marks its document.
- ⚠ The preview is a POST that reads, and is deliberately NOT in `route-class.ts#READ_ONLY_WRITES`:
  an org that is read-only here could mail nothing (the mail writes `EmailLog` and audit rows), so
  its dialog is told at once (409 `org_home_elsewhere`) instead of after the form is filled in.
- ⚠ `lib/doc-email.ts#docEmailRenderers` is the seam a test swaps to mail without a browser: a
  render is a fresh Chrome, and the suites ask who gets which file, not what the file looks like.
  The movement kind's is `lib/movement-email.ts#movementEmailRenderers`.
- ⚠ Never "send" in a route or a handler name here either: `POST /invoices/:id/send` ISSUES.
- ⚠ No mail leaves the e2e (`batch-email.spec.ts`): the mail request is answered by `page.route`,
  and the one case that needs the server's own 503 first asks, with a draft that is never mailed,
  whether the server can mail, and is skipped where it can.
- Tests: `unit/doc-email`, `unit/doc-email-guards`, `unit/batch-email`,
  `integration/doc-email-engine`, `integration/doc-email.flow`, `e2e/tests/batch-email.spec.ts`.
  The movement kind: `unit/movement-email-guards`, `unit/movement-email-access`,
  `integration/movement-email.flow`, `e2e/tests/movement-email.spec.ts` (the Bulgarian UI; its
  mail request is answered by `page.route` too, and it holds the list's fit at 1366 and 390 px).
  The customer-order kind: `unit/doc-email-guards` and `unit/doc-email-access` (its rule, on the
  server and in the UI), `integration/customer-order-email.flow`,
  `e2e/tests/customer-order-email.spec.ts` (the same walk on the customer orders list).

## Invoice for a cash sale (2026-10-25, #171 / #203, FR-21 D-14 / §3.9)

„Издай фактура" on a paid cash sale issues the customer's invoice for it:
`GET`/`POST /org/:orgId/invoices/:id/to-invoice`, `services/biz/cash-sale-invoice.service.ts`, the dialog
`web/src/modules/invoicing/components/CashSaleInvoiceDialog.vue`.

- The cash sale moved the goods and took the money; the invoice is the tax document of that sale.
  So it **moves no stock** (`stockSource` = `cash_sale:<number>`), is **born paid** (payment rows
  with `origin: 'cash_register'`, no `payment.recorded`) and **posts no journal entry** (`/send`
  emits no `invoice.posted` for it; the handler and `syncCashSettlement` skip it too).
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
- ⚠ **Every reader counts the sale once** (`services/biz/sale-counting.ts`): totals count the cash
  sale and skip invoices with `cashSaleRef`; per customer the invoice counts for its customer and
  the cash sale stops counting for its own contact. Applied in sales history, the digest (KPIs,
  FR-11.10, FR-11.11), the product and contact ledgers and the dashboard's paid-30d. The sales
  register keeps the invoice (new `cashSale` column, `meta.forCashSales`). **A new reader of
  sales must use the helper**, or it counts an invoiced cash sale twice.
- Credit and debit notes against such an invoice are **ordinary** (owner, 2026-10-25): a credit note
  returns the goods and counts negative. `cashSaleRef` is only ever on type `invoice`.
- Guards: an issued one keeps the sale's lines and dates (customer and text may change); a draft may
  invoice less; `/void` accepts `paid` and releases the quantities; a cash sale's lines cannot
  change while an invoice points at them (409 `cash_sale_invoiced`); the Files rollback of such a
  sale is blocked; `POST`/`PUT /invoices` strip the link from any other document.
- The PDF prints „Към касова продажба № … / дата" and `taxEventDate` (the sale's date) as
  „Дата на данъчното събитие". „Словом" is written server-side (`config/amount-in-words`).
- Also fixed on the way: every document form took its "clean" snapshot on a 500 ms timer, so a slow
  load counted as an edit and leaving an untouched document asked about unsaved changes —
  `loadDocument` now re-snapshots when it finishes.
- **Attaching an invoice that already exists** (2026-10-28, FR-21 §11): „Към касова продажба…" on
  an issued sales invoice written before the day's till export arrived — the till sold the goods,
  the invoice dispatched them again. `GET /invoices/:id/cash-sale-candidates` (the cash sales of
  its day it fits), `POST /invoices/:id/attach-to-cash-sale {cashSaleId}`, the dialog
  `web/src/modules/invoicing/components/AttachToCashSaleDialog.vue`. Attached, it becomes what R0 issues:
  its dispatch comes back ONCE (a reversal at cost, noted „Attached to cash sale …"), then it
  carries `cashSaleRef` and the `stockSource` marker, is paid by the till (`cash_register`
  payments replace `cash_on_issue`/`card_on_issue`, whose entries are retired), and its
  `taxEventDate` is the sale's date. Its number and amounts never change.
  - It fits a sale of the SAME day (UTC date) that sold every one of its lines, within what that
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
- Tests: `integration/cash-sale-invoice.flow` (16), `cash-sale-invoice-readers.flow` (6),
  `unit/cash-sale-invoice` (12), `e2e/tests/cash-sale-invoice.spec.ts` (3); the attach:
  `integration/cash-sale-attach.flow` (10), `unit/cash-sale-attach` (9).

## A receipt first, then its bill (2026-10-26, FR-22 slice 3: FR-22.28–.33, #168)

Goods arrive before the supplier's invoice: a receipt books them, the bill comes days later. A bill
receives its own goods, so a bill typed in for them booked the stock twice (FR-22 B-4).
`services/biz/receipt-bill.service.ts`, routes `/org/:orgId/invoicing/bills/{from-receipt,
billable-receipts,:id/link-receipts}`.

- „Входяща фактура" on a completed receipt makes a DRAFT bill from it (one bill may
  cover several receipts of ONE supplier, D-2). The bill carries `stockSource { marker:
  'movement:<ids>', detectedBy: 'manual' }`, so receive, issue, void and the Files rollback move no
  stock (`movesNoStock`). The receipt's `invoiceId` is the CLAIM, a compare-and-set: a receipt is
  billed once (409), and the product ledger names the bill next to it.
- ⚠ Void, DELETE and a Files rollback of such a bill give the receipts back (`releaseReceiptLinks`,
  only the claims that bill still holds). A Files rollback of a receipt a live document stands on is blocked — for
  ANY `stockSource` link (§5.4). ⚠ DELETE releases BEFORE it deletes: the bill is the only record of
  the supplier it wrote. A void writes first, so a crash leaves a voided bill listing a receipt it still
  holds: the next touch of that receipt finishes the release (`finishReleases`: its page, a bill or a
  link naming it), which is why a GET can write here.
- ⚠ PUT keeps the bill to what was received (D-2: billed once and whole): every stock-tracked
  quantity must equal the receipts' (422 `receipt_quantity_mismatch`), the supplier cannot change.
  Prices, text and lines that hold no stock (a fee, a service) stay free.
  **Superseded 2026-12-08 (owner):** the supplier may change, and the receipts take it with the bill
  (`services/biz/document/movement-party.ts`); a new supplier must be one a receipt may name (422
  `supplier_not_found`). The invoice made from stock notes likewise (`customer_not_found`).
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
- „+ Нов продукт „…"" on a receipt or bill line: `POST /warehouse/product/quick`
  (`quick-product.service.ts`), built by doc-import's own `newProductDoc` (next SKU, tier template)
  at the org's currency and VAT, in „Общи" (made when the org has none). A name the catalog has, or
  has but for separators, is 409 with that article. The search offers creation only once it has
  answered for what is typed — offered earlier, a quick click created an existing article.
- Receipt form: „Към склад" from the user's pinned document warehouse (`lgr:default-wh:…`) else the
  org default; the product-update switch remembered (`lgr:gr-with-update:<user>:<org>`, both via
  `ui-shared/composables/useUserDefaults`); „Запази и потвърди" first; „Наличност" reads the
  destination on a receipt. `useGridNavigation` lives in ui-shared now.
- Tests: `integration/receipt-bill.flow`, `movement-warehouses.flow`, `quick-product.flow` (2);
  `e2e/receipt-to-bill.spec`; walks P2 (17 clicks · 12 typed · 0 hops) and P3 (3 · 1 · 1, stock
  unchanged).

## The goods first, then their invoice (2026-11-13, FR-22.61–.62, #725)

The sales twin of the section above. Goods leave on a dispatch that names the customer (a stock
note); an invoice typed for them later dispatched them a second time. `services/biz/dispatch-invoice.service.ts`
is the one place that knows the rules; `invoicing-api/…/dispatch-invoice.controller.ts` its routes
(`/invoicing/sales/{from-dispatch, invoiceable-dispatches, :id/link-dispatches, :id/dispatch-overlap}`).

- An invoice made from notes carries `stockSource { marker: 'dispatch:<ids>', movementIds, detectedBy:
  'manual' }` and claims each note by a compare-and-set on its `invoiceId`. ⚠ The marker is NOT
  `movement:`: `isReceiptLinked` must stay false for an invoice, or the bill's paths run on it (its
  form is sent the receipts' costs, its edit is refused in a bill's words). The paths that read
  `stockSource.movementIds` (the ledgers, the org move, `movesNoStock`, a rollback's guard) serve both.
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
- Tests: `integration/dispatch-invoice.flow` (34, with 23 mutations caught), `e2e/stock-note-to-invoice.spec` (9).

## Issue, print and get paid on the document (2026-10-26, FR-22 slice 2a: FR-22.16–.22)

A sales document is finished on its own form: „Издай и печатай" saves it, issues it, settles a card
or cash sale and prints it (P5-invoice 20 → 14 clicks, 2 dialogs → 0 at the time). Since 2026-11-15 it
asks HOW to print first, in the Print dialog, and that dialog's confirmation is what saves, issues and
prints: „One list of actions for a document's two bars" below.

- **Save stays on the document** (every invoicing document form but the cash sale, which FR-21
  owns): a new one moves onto its own edit route. The views key `DocumentForm` on
  `document-form/useDocumentRouteKey`: a different document remounts the form (Vue Router reuses the
  view when only the id or query changes, so A's form used to stay up under B's address), and the
  form's own create keeps it (`onCreated` → `adopt`) — it goes on issuing or printing what it made.
  ⚠ `usePendingChanges`' leave guard now FOLLOWS the route record: `onBeforeRouteLeave` binds to
  the record of the moment, and after new → edit in the same form it never ran again.
  Reversed on 2026-12-15 (#1264): a save that finishes returns to the list, „A document is issued only with its
  party; the save actions return to the list" at the end of this page.
  - ⚠ **Saving never switches the guard off** (FR-31.1, 2026-11-16). `markSaved()` takes the clean state again and
    keeps guarding: it used to raise a flag nothing lowered, and on the eight forms that stay open after a save
    (movement, count, price list, warehouse, category, POS device, timesheet, payroll run) an edit made afterwards
    was dropped on leaving without a word.
  - **The clean state is taken when the load resolves** (FR-31.2): `markLoaded(apply)`, with the assignment of the
    stored values as `apply`, on the first load and a reload. A new record is clean once it has mounted. No timer: the
    500 ms one counted a slower load as an edit and an edit in the first half second as loaded. An edit made while the
    load runs is put back over the loaded field and stays an edit (`editsSince`), unless the load is of another record.
  - A value the form only reads (a line's stock, a device's status) is left out of `getFormData`: its late arrival
    would read as an edit. Tested in `unit/pending-changes-guard.test.ts` (no DOM: a no-op renderer) and
    `e2e/tests/unsaved-after-save.spec.ts`.
  - **The latest question wins** (FR-31.4): a search, a list page or a price lookup goes through
    `ui-shared/composables/latest-only.ts#latestOnly`, one wrapper per consumer. Only the latest call's answer is
    delivered; an earlier one's answer and error are dropped and its request aborted (`signal`), and `useHttpClient`
    says nothing of an abort. ⚠ A late answer to an earlier word once put the wrong article on a line on Enter.
  - The line's price lookup waits 250 ms after the quantity's last change (FR-31.5); leaving the quantity field and
    `useDocumentForm.validate` (every save, issue, print) run a waiting one at once (`price-lookups.ts`).
  - **A failure is said, and stays** (FR-31.6 to .9). `EntityFormShell` takes `load-error` (`loadFailureOf`:
    `not_found` / `forbidden` / `failed`) and shows that with Back and Retry (`@retry`), and no field and no action;
    `refusal` is an alert at the top of the form until `@dismiss-refusal` or the next success. A form gets both from
    `useFormFeedback()`; `refused()` says it on the message line too (where it was said before), and `succeeded()`
    withdraws it from both, so a success never waits behind a refusal that is no longer true. ⚠ A load that swallows its error (the document form's did) looks like an empty draft.
  - A refused issue also marks the LINES it is about (`useDocumentForm#lineRefusalOf`, `data-testid="line-refusal"`):
    the stock check's shortfalls by article and warehouse, a cost-layer refusal by the article's name (a refusal carries
    no id). The mark goes with the alert, and from a line whose article, warehouse or quantity changed since.
  - **A line grid keys its rows by the line** (FR-31.12): `:key="rowKey(line)"` (`ui-shared/composables/row-key.ts`, a
    `WeakMap` on the line object, never a field on it), never by position: removing a row gave the rows below it to
    other lines, with their open menus, typed text and focus, and made them load again.
  - **One formatter** (FR-31.13): money, numbers and dates go through `ui-shared/format` (`formatMoney`,
    `formatNumber`, `formatDate` / `formatDateTime`, `formatPrice`, `intlLocale()`), in the app's language
    (`declareLanguage` sets it). ⚠ No UI file names a formatting locale (`'bg-BG'`) or calls `toLocale*`, `Intl.*Format`
    or `numberFormat(` outside `ui-shared/src/format/`: `unit/one-formatter.test.ts` fails, with an empty allow-list.
    Dates are `dd.MM.yyyy` (bg, de, mk) and `dd/MM/yyyy` (en); a list shows `formatDate(x)`, never `x.split('T')[0]`.
  - **No English labels** (FR-31.15): a Pending Changes label is the field's own key (`t('common.name')`);
    `unit/pending-labels.test.ts` fails on a literal, and `e2e/bg-walk.spec.ts` reads ten daily screens in Bulgarian.
  - **The app asks, never the browser** (FR-31.17): `await askConfirm({ text, confirm: t('common.delete'), danger: true })`
    (`ui-shared/composables/confirm.ts`). ⚠ `unit/fields-and-dialogs.test.ts` fails on `confirm(`, `alert(` or
    `prompt(` of the browser, and on a new raw `type="number"` input: a figure is a `DecimalField`, which takes a comma.
  - A list on `usePaginatedTable` / `useProductList` never throws a failed request any more: it puts it in
    `pagination.loadError`, and `ListScaffold` (or `ListLoadError` in a table of its own) says it with Retry, never "no
    data". An error on the message line (`useSnackbar`) stays until closed, and messages queue.
  - The shell's translator (`HomeBanner`, `setRefusalTranslator`) is asked for EVERY coded answer, not a 409's only,
    and for `UNEXPECTED_ERROR_CODE`, the last fallback: the server's English is shown only for a code it does not know.
- **One issue path** (FR-22.17): `web/src/modules/invoicing/composables/document-issue.ts` holds the requests (the
  document, `/stock-availability/check`, `create-transfers`, `/send`) with no Vue in it — the
  integration test drives the same functions — and `useDocumentIssue` adds the transfer dialog, the
  idempotent `/send` and the messages. The sales list's „Изпрати", the form's „Издай" / „Запази и
  издай" / „Издай и печатай" and the cash-sale form's pre-create check (`useStockTransfer`) use it.
  A proforma is never stock-checked, nor is a credit note: its return brings the goods in. Refused, or the transfer dialog closed: nothing prints, and the
  draft says why (`issueError`).
- **„Печат" prints in one click** with the user's last settings (`lgr:doc-print:<user>:<org>`:
  format, mode, columns — never the companion documents); „Печат с настройки…" beside it opens the
  dialog on them (`ExportDialog` `initialColumns`), its columns folded. An edited document is saved first. A printed
  draft says ЧЕРНОВА, as one copy, without its DRF- number (`invoice.pdf.ts`).
- **Card is paid on issue like cash** (D-3): `syncCashSettlement` records `card_on_issue`; cash ↔
  card moves the automatic payment; hand-recorded payments are untouched; bank transfer and cash on
  delivery stay open. Card invoices issued earlier are settled by `scripts/settle-cash-invoices.ts`. It takes every
  method settled on issue, or one via `--method`, and is a dry-run by default; run it after this deploys. On 2026-10-26 that is
  regal-pz 173 and regal-sf 195, €23.8k shown as owed.
- **A proforma is issued** from the PROFORMA series and moves no stock on any path (`movesNoStock`),
  announces no `invoice.posted`; `/convert` carries the payment method, place of deal and tags, and
  Convert (form and list) lands on the new invoice's form.
- **A note from its invoice** (FR-22.21): „Кредитно известие" / „Дебитно известие" on an issued
  invoice or bill open `…/new?type=credit_note|debit_note&relatedInvoiceId=`, which starts as the
  invoice (`noteFromInvoice`: customer, the invoice, currency and rate, payment method, lines as
  sold). ⚠ The customer is set without `onContactChange`: its price re-resolution would replace the
  prices the invoice charged.
- Tests: `integration/cash-settlement.flow` (+7 card), `proforma-issue.flow` (6),
  `document-form-flow.flow` (6), `unit/invoice-pdf-form` (+4); walks P5-invoice 14 · 6 · 0 dialogs,
  P5-credit 5 · 1, P6 12 · 5 · 0 (since 2026-11-15, with the payment-method question of 11-12 and the
  Print dialog: P5-invoice 16 · 6 · 2, P6 15 · 5 · 3).

### One list of actions for a document's two bars; „Издай и печатай" asks how to print (2026-11-15)

The owner's two asks: an issued sales invoice had its Save only at the foot of the form, and „Изпрати по
имейл" / „Печат" sat in a third row inside the document; and „Издай и печатай" should open the Print
dialog first, its columns folded.

- **One list, drawn twice.** `DocumentForm` hands `barActions` to `EntityFormShell`, which draws it
  under the title and, with `bottom-actions`, again at the foot (`ui-shared/FormActionBar.vue`). The
  list is `useDocumentForm#formActions` (the document's own steps) with e-mail, Print and a bill's
  „Складова разписка" put in before Import (`document-form/form-actions.ts#withOutputActions`). There
  is no second place that decides what a bar offers: ⚠ never add a button to the form's body or to one
  bar. `FormAction` grew what those buttons needed: `key`, `testId`, `title`, `disabledHint` (shown
  while disabled: e-mail on a draft), `more` (the split button's second half: Print's options),
  `note` (the last-sent chip), `collapse`.
- **Test ids**: the bar under the title has `print-now`, `print-options`, `print-stock-receipt` (as the
  row in the body had) and `issue-and-print`; the foot's are the same with `-bottom`. Every action carries `data-action="<key>"`
  in both. `.form-actions-bar` is the title's bar ONLY (specs scope to it); the foot is
  `[data-testid="form-bottom-actions"]`. A label looked up with no scope now matches twice on every
  document form: `.first()`, or scope it.
- **Save is offered in every status**, in both bars (the cash-sale terminal apart): the foot always
  had it, the API takes an edit in every status, and `editSaveGate: 'draft-only'` (the sales invoice)
  now only keeps Import off an issued one. So Ctrl+S saves an issued invoice too.
- **One line where it fits** (`form-action-collapse.ts`, `COLLAPSE` in `form-actions.ts`): an action
  with a `collapse` rank gives up its label for its icon when the row would wrap, the rarest first
  (import → attach / a draft quote's converts → debit note → credit note → stock receipt → e-mail →
  print); Save, issue, receive and a payment never do. The label stays as `aria-label` and tooltip, so
  ⚠ find a bar's button by role and name, never by its text. A row that is two lines even as icons
  (a phone) shows every label and wraps.
- **„Издай и печатай"** (`onIssueAndPrint` → `onPrintDialogConfirm` → `issueFromForm(print)`): a new
  or edited form is validated, then the Print dialog opens and NOTHING has happened: closing it saves
  nothing, issues nothing, prints nothing. Its confirmation (the button says „Издай и печатай") closes it, then
  saves, issues (the payment-method question and the transfer dialog are asked over the form, as
  before) and prints with what it chose, companions included; refused, nothing prints. The settings
  are remembered only by a print that happened. „Издай" and plain „Печат" are unchanged.
- **`ExportDialog`**: `collapsibleColumns` (every document's Print dialog, the cash-sale terminal's
  too; list exports are as they were) folds the columns on every open under a header that counts
  them (`export-columns-toggle`, `-count`, `export-columns`); `confirmLabel`; `export-confirm` /
  `export-cancel`. It is `scrollable`: opened, the columns no longer push its buttons off a laptop
  screen.
- Tests: `unit/document-form-actions.test.ts` (28: the list's order, the collapse order, and guards
  that the form's template holds no button of its own), `e2e/tests/document-form-actions.spec.ts`
  (9, project `invoicing-inventory`), walks P5-invoice and P6.

### A bill's „Складова разписка" asks which price to print (2026-11-15, FR-22.33a)

The owner's ask: the sheet goes to the people in the warehouse, who price the goods from it. So the
bill's action (in Bulgarian „Стокова разписка" until then) was renamed, asks for a price level before
it prints, and the sheet lost its „Общо без ДДС" box.

- ⚠ **Only this document was renamed, and only in Bulgarian.** „Стокова разписка" stays the name of
  the receipt MOVEMENT („+ Нов", `goodsReceipt`), of the report type `receipt_note`, and of the
  imported document kinds, where „стокова" (`stokrazp`) and „складова" (`sklrazp`) разписка are two
  different PlusMinus documents. en/de/mk keep their wording (en „Stock receipt" / „GOODS RECEIPT").
- **One list of levels**, `config/stock-receipt-price` (import-pure), read by the dialog AND by the
  route: `selling`, every `PRICE_TIERS` slot by its STORED name (drawn through `tierLabel`: „Доставна
  цена" reads „Цена с ТО"), and `booked` last: the receipt's own unit prices, which is what the sheet
  printed before it asked. An org's own-named tier is no level here.
- **The dialog** (`invoicing-ui/StockReceiptPrintDialog.vue`: `stock-receipt-dialog`, `-price`,
  `-confirm`, `-cancel`) opens on „Цена на едро", or on the first level the role sees. The level
  PRINTED last is kept per user and org (`lgr:stock-receipt-price:<user>:<org>`,
  `composables/stock-receipt-price.ts`); one the role no longer sees gives way to the default.
  Cancel prints nothing and remembers nothing.
- **The route**: `GET /invoicing/export/:id?doc=stock_receipt&priceLevel=<key>`. ⚠ The server decides
  (FR-27.11, `stockReceiptLevelFor`): a level the role does not see is 403 `capability_required`, a
  name that is no level is 422 `unknown_price_level` (never the default in its place), and no
  parameter prints what the dialog would open on. `booked` asks nothing beyond the print itself. The
  route declares no query schema, so there is nothing to add the parameter to and nothing drops it.
- **The sheet** (`reporting/pdf/stock-receipt.pdf.ts`): „Цена" is the article's price at that level AS
  THE CATALOGUE HOLDS IT ON THE DAY IT IS PRINTED (`sellingPrice`, or the slot's `finalPrice`), in the
  org's currency; „Стойност" is quantity × that. An article with no price there (no slot, a zero, no
  article any more) prints a dash in both cells, never another level's figure. The level is named
  under the bill („Цена: Цена на едро (€)"): the currency mark stands there because only the removed
  total showed it.
- Tests: `unit/stock-receipt-price` (15), `unit/stock-receipt-dialog-levels` (9),
  `unit/stock-receipt-export` (17), `integration/bill-stock-receipt.flow` (18),
  `e2e/tests/bill-stock-receipt.spec.ts` (2).

## An article starts its documents: „Заприходи", „Продай", „Резервирай" (2026-10-26, FR-22.47)

- **Where**: the Products list's row menu (one ⋮ now — Edit, Stock, the three, Delete apart) and the
  article's page header on every tab (`inventory-ui/ProductDocActions`, in `EntityFormShell`'s
  `#header-actions` slot and in the stock view's header). The page reads the article AS STORED: its
  „Активен" switch means nothing until it is saved.
- **Rules**: `web/src/modules/inventory/composables/product-doc-actions.ts` (pure, `unit/product-doc-actions.test`).
  Each action IS the „+ Нов" form's PAGE_REGISTRY row, so it is offered exactly to whom that form's
  Save is (§5.8: Заприходи `inventory.write`; Продай and Резервирай `invoicing.write`). A service
  (`trackInventory: false`) is never received or reserved; a deactivated article's Продай and
  Резервирай are listed disabled, the reason in a tooltip; Заприходи stays. Into another app the
  action is an `href` from `appHref`, in this one a route (`useProductDocActions`); `RowActionsMenu`
  takes `href`, `disabled` and `hint` for that.
- ⚠ **The `?productId=` contract**: a NEW document opened with it starts with that article on its
  first line, filled by the very handler a pick on the line calls — never a hand-built line, which
  would skip the pricing chain, the stock shown or the staged product update. It runs after the
  form's own defaults, so the line sits in the right warehouse, and stays in the URL (as `copyOf`
  does): a reload starts the same document again.
  - `/inventory/movements/new?productId=` (receipt): `onLineProductSelected` — the purchase price as
    the cost, what the DESTINATION holds, the product update when that switch is on, the next blank
    line, the cursor in the quantity. A movement line has no unit.
  - `/invoicing/<document>/new?productId=` (every `useDocumentForm` form): `onProductSelected` —
    unit, VAT, the price the chain resolves (a purchase document's is the purchase price, B-10), the
    document-wide or last-customer price when on, the next blank line. `copyOf` and
    `relatedInvoiceId` win over it; it is part of a new document's `useDocumentRouteKey`.
  - `/invoicing/reservations/new?productId=` (slice 4a): the list with its create dialog open on
    the article; the list then takes both parameters out of the URL.
- Tests: `unit/product-doc-actions` (7), e2e `product-actions.spec` (10: both places × three
  landings, deactivated, service, two roles, the list at 1366 px); walk P1-act: the row menu →
  „Продай", 2 clicks · 0 typed · 1 page load (the invoice is another app).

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
- The cost behind profitability keeps a Type filter. Its `type: { $nin: … }` used to REPLACE the
  filter's, so under Type = Invoice it cost every type sold.
- Rows sort with the line's place in its document as the last key: a page boundary inside a
  document is the same on every request. The page is cut before the lookups.
- Tests: `integration/contact-ledger.flow.test.ts` (the `#526` block), the Seller case in
  `seller-roles.flow.test.ts`, `e2e/tests/contact-ledger-search.spec.ts`. ⚠ A new e2e spec runs
  nowhere until a project in `playwright.config.ts` lists it by name.

## One meaning for a line's `lineTotal`: gross, imported documents too (2026-11-23, #598)

The document import (`doc-import/map-invoice.ts`, which the PlusMinus API import goes through too)
stored the paper's NET line value in `lineTotal`, where everything LGR makes stores net after discount
plus VAT. On production 12,259 outgoing invoice lines and 20 note lines of the two importing orgs were
net, beside 282 gross lines of the one that also issues in LGR, so one customer's documents carried
both. The contact ledger's Total column and the Reports `contact-ledger` read one row's net beside
another's gross, the product ledger's invoice sales were net where its cash sales are gross, and the
journal would have posted an imported invoice's net less its VAT as revenue (none was posted).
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
- **The print** (`invoice.pdf.ts`): „Стойност" prints `lineTotal − taxAmount`, the net the totals box
  adds up to the tax base, on every invoice. An imported invoice prints what its paper shows, as
  before; an LGR-made one used to print its gross under that heading and now prints its net.
- `scripts/fix-imported-invoice-lines.ts` reprices from the net (`lineTotal − taxAmount`), or it
  would price every line at its gross.
- Readers that needed nothing but the data: the contact ledger and its report, the product ledger's
  sales, `auto-journal.service.ts` (`lineTotal − taxAmount` is the revenue), the list exports' „Line
  total". The Files review (`DocImportLines.vue`) shows the mapped `lineTotal` under „Line Total", gross
  now as in the form.
- Tests: `integration/imported-line-totals.migration.test.ts` (0023), `integration/imported-line-totals.flow.test.ts`
  (the mapper from a PDF, a note and the PlusMinus API; the contact ledger, the product ledger and the
  journal with an imported and an LGR-made invoice), the print in `unit/invoice-pdf-form.test.ts`.

## The contact ledger shows the stock movements (2026-11-12)

The owner's ask: the Contact Ledger — its page and the dialog the invoice, bill and proforma forms open
from their contact field — shows the stock movements: in the row of the document that carries one, and
a movement with no document as a row of its own, with "Stock Movement Document" in the Type filter.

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
  document form, the cash-sale terminal, the contact form) and `invoicing-ui` `ContactLedgerView.vue`.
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

## One base for the two order forms (2026-11-18, FR-32.23, #797)

- **Where it lives.** The supplier order (`OrderFormView.vue`, ORDO) and the customer order
  (`InternalOrderFormView.vue`, ORDI) stand on `composables/order-form/useOrderFormBase.ts`: the number and status on
  the screen, the reservations and invoices the GET returns, the contact pools and the warehouses, Delete, the number
  a new order gets, and the order-wide actions with Cancel and Complete asking first. `components/order-form/` holds
  the foot both share (`OrderFormFooter`: notes, terms, tags, the totals and Save) and each form's own cards and
  dialogs; `composables/order-form/` holds each form's body, its load and its tree's cells. `unit/order-form-size`
  holds each form to 900 lines (they were 1 544 and 1 564).
- ⚠ **A form's `usePendingChanges` stays in the view, after `useOrderFormBase` and before its `onMounted`.** The clean
  state is taken when the load resolves (FR-31.2, `snapshotPending()` at the end of `loadOrder`): a base that
  registered the guard or the mount itself would change the order the hooks run in.
- ⚠ **Code moved from a `.vue` into a `.ts` file is linted for floating promises.** oxlint reads the `.ts` files, not
  the script blocks of `.vue` files: a `router.push(…)`, a `nextTick(…)` or an action left unawaited there is written
  `void …`, as `useOrderFormBase#deleteOrder` does.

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
- **Why.** Where nothing prints, such a note stayed `sent` with its whole total due, as cash invoices did before
  2026-10. The customer had their money back at the counter, yet aging took the note off what they owe and the
  contact's open balance added it as a positive (a reader FR-23 R2 named and left alone), and the books' `501` showed
  a refund LGR never recorded. The comparison of the books against the shadow ledger (FR-25 R3) found 5 such notes in
  one org, all issued before this change, 3 of them in the months it compares. The owner chose this over settling the
  5 by hand, which would have left every later one open in the same way.
- **How its money reads.** The refund row is stored positive, as the note is, so `amountPaid` is what went back.
  Its journal entry is money out, Dr receivable and Cr cash (`createPaymentJournalEntry`, FR-23 §2.5). The shadow
  ledger books it on `501` as the books do (`sales.credit_note.cash` and `.card`, the note's operations negative),
  because the shadow takes the rule's rows as paid at the counter (`PAID_AT_ISSUE_ORIGINS`).
- **Where LGR prints, nothing changes for a note a person issues.** Its storno is the refund (FR-23 R2). The rule
  settles a note there only where it settles an invoice (`ruleSettles`): an imported one, whose storno another system
  printed, and a number issued twice.
- **A number issued twice now counts its money once** (FR-20.51). The correction's re-issue is settled as it is
  issued, and the credit note annulling the later document carries that document's method, so it now gives the same
  money back as it is issued. Until now it stayed due, and the sale's money was recorded twice (on the annulled
  document and on its re-issue) while the customer read a credit they were never owed.
- ⚠ **A note refunded as it was issued takes no second refund** (400: it is `paid`, like an invoice paid at the
  counter). To give the money back another way, change the note's method first: the rule withdraws its own row, and
  the refund can then be recorded. Voiding it is the same: `/void` refuses a `paid` document, as it does a cash
  invoice paid on issue, so its method changes first. Until 2026-11-27 such a note stayed `sent` and was voided as it
  stood.
- ⚠ **The backlog is `scripts/settle-cash-invoices.ts`, credit notes included** (`--type invoice|debit_note|credit_note`,
  all three by default). A credit note with a storno tried is never selected, as an invoice with a receipt tried never
  is: its refund is that storno's (`settlement-backlog.ts`).
- Tests: `integration/cash-settlement.flow` (issue, edit, import, backlog), `integration/cash-invoice-refunds.flow`
  (nothing prints: refunded at issue, its entry money out, the digest; an imported note where LGR prints).

## A debit note charged at the counter is paid as it is issued (2026-11-27, FR-25 R3, #471)

- **What.** `SETTLED_TYPES` (`services/biz/cash-settlement.service.ts`) takes the debit note with the invoice and the
  credit note. An issued outgoing debit note whose method is cash or card is settled as an invoice is: what it charges
  becomes one payment by that method, marked `cash_on_issue` / `card_on_issue` and dated its issue date, and the note
  is `paid` with nothing due. The same paths call the rule, an edit follows as for an invoice, a payment a person
  recorded is never touched, and bank transfer and cash on delivery stay due.
- **Why.** The owner's decision of 2026-11-27, with the credit note's: a debit note charges the client more, and at the
  counter that money changed hands as it was written. Until then it stayed `sent` with its whole total due. None was
  due on production that day, in any org, so the backlog run had nothing to settle.
- **How its money reads.** Its payment is money in, as an invoice's (`createPaymentJournalEntry`). The shadow ledger
  books it on `501` (`sales.debit_note.cash` and `.card`). Where LGR prints, nothing changes: its payment goes through
  the payment action, which prints a receipt naming the note (FR-23 §2.2).
- ⚠ **A debit note paid as it was issued takes no second payment** (400: it is `paid`), and `/void` refuses it, as for
  an invoice paid at the counter: to take the money another way, or to void it, change its method first.
- Tests: `integration/cash-settlement.flow` (in cash and by card, bank and cash on delivery, a draft, an edit, a second
  payment, the import conversion, the backlog), `integration/cash-invoice-receipts.flow` (nothing prints: paid at
  issue, its money in the digest).

## The next number is read from a stored running number (2026-11-27, #929)

- **What.** Every invoice stores its running number: `numberHead` (what stands before the number's last dash) and
  `numberSeq` (the digits after it), from ONE parse, `db/plugins/invoice-number-parts#numberPartsOf`.
  `currentMaxSuffix` reads the highest `numberSeq` per head through `{orgId, numberHead, numberSeq: -1}`
  (`invoice_number_seq`): a key per head, and a distinct scan of the org's heads for a continuous series. Which heads
  belong to a series is decided when the number is asked for, from the org's prefixes, as the scan's pattern did, so a
  renamed prefix, the legacy aliases and a series that became continuous read as before.
- **Why.** The scan read every number of the org at each allocation and each form's "next number": in the #785 soak a
  sale examined as many keys as the org had invoices, and an issued sales document was re-planned every time, about
  18 µs per invoice of the org.
- **Before the backfill.** While an org has a document without `numberHead` (written before, or raw by something that
  did not derive it), the old scan runs too, as it was (covered by the number's index); one indexed read says whether
  the org has any. Migration `0024-invoice-number-parts` fills them, recomputes stale ones, and builds the index.
- ⚠ **The parts are the server's alone.** Every Mongoose write derives them from `invoiceNumber` (save, insertMany, the
  update and replace queries, which also drop any value an update names for them). Every RAW writer of an invoice calls
  `withNumberParts` / `withDerivedFields` itself: replication's apply, the fenced and kept imports, a move's import, a
  backup restore, an org copy, the till's POS copy. A new raw writer of invoices must too: without them its documents
  fall back to the scan, and a raw write that changes the number of a document that has parts leaves them stale.
- ⚠ **They never travel between servers.** A move's bundle leaves them out (`moveProjection`, `DERIVED_FIELDS`), the
  move-back digests skip them (`homeLine`), and global derives them where it applies a page, never trusting what a
  master sent: a master older than #929 sends none.
- Tests: `unit/invoice-number-parts` (the formats, the head reading against the scan's pattern),
  `integration/invoice-number-parts.flow` (every write path, mixed widths, an org not yet backfilled and the migration,
  the cost at 200 and 4 000 invoices, a move), `integration/invoice-number-parts-mirror.flow` (an older master's page),
  `integration/fenced-import.flow`.

## A nightly check that the stored running numbers match the numbers (2026-11-30, #994)

- **What.** `services/biz/invoice-number-check.service.ts`, the scheduler `invoice-number-check` (`where: 'one'`, no
  pass at start): once a night, in the hour `INVOICE_NUMBER_CHECK_HOUR` (default 2, Sofia) on global and on every
  master, for every org homed there. Per org and head it holds the highest stored `numberSeq` (read as the allocation
  reads it, the top of each head in `invoice_number_seq`) against the highest running number `numberPartsOf` reads
  from the `invoiceNumber`s, the check run once on production after 0024. It also counts the invoices whose stored
  `numberHead` / `numberSeq` differ from `numberPartsOf(invoiceNumber)` (drifted), and those whose number has a running
  number but that carry no fields (missing).
- **Why.** Since #973 the allocation trusts the stored parts. A part that drifts from its number hands out a wrong next
  number, and nothing else would notice. `scripts/reconcile-sequences.ts` is a hand-run script that skips the
  continuous series, and a master has no operator.
- **It repairs nothing**: no invoice, no `Sequence`. A mismatch is logged at error level (heads, counts, up to five
  document ids), leaves an audit row in the org (`action: 'mismatch'`, system actor `invoice-number-check`, so a
  master's reaches lgrai.app too), is kept as `invoiceNumbers` in `GET /api/admin/nodes/health` and in a master's
  control socket `/status` (the process that ran it), and fails the tick (the scheduler's `failures`, `lastError`). A
  clean org leaves nothing but the night's one summary line. The repair is 0024's walk again, run by a person.
- **Cost.** Per org one streamed pass over three fields of its invoices, a batch at a time, and one aggregate over
  `invoice_number_seq` (a key per head). Nothing of it runs at an allocation. `INVOICE_NUMBER_CHECK_INTERVAL_MS`
  (default 10 minutes) is the tick; 0 turns it off, as `.env.test` does.
- Tests: `integration/invoice-number-check.flow` (a clean org, a drifted `numberSeq` and `numberHead`, a missing
  field, two orgs of which one does not match with nothing written, the hour and the failed tick, a master).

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

## Search: every word must match one article, and every document grid searches by product (2026-12-07, #1085, #1087)

- **Short words start a word** (#1085). A typed product search was already an AND of its words, but each word matched
  anywhere in the article's joined text, SKU included; with every SKU starting with the org's code, the "L" of
  "L БОЛТ М12" was in every article and the search read as an OR. A word of one or two characters now matches only
  where a word starts (at the start, after a non-alphanumeric, or where letters and digits meet). One rule in
  `config/search-text`, read by every product search and the count screen's matcher (`unit/search-text`).
- **Search by product in every document grid** (#1087): sales documents, bills, proformas, offers, cash sales, external
  and internal orders list the documents with a line whose article that search finds (`productSearch`, kept in the
  URL as `product`; `productId` picks ids). One resolver, `product-list-filter#productIdsForList`; the list's Export is
  unchanged (it never took the text search either). Tests: `integration/document-product-search.flow.test.ts`.

## The document lists open on the number, the highest first (2026-12-08)

The owner asked for every search of documents and stock movements to be sorted by number by default. A list that
names no sort, or one outside its keys, now answers in number order, highest first; it was the moment a document was
made (`createdAt`), or a movement's day (`date`) on the API and the moment it was made in the grid.

- **The server's default** (`config/list-sorts`): `invoices` → `invoiceNumber` desc, served by `{ orgId, direction,
  invoiceNumber }` read backwards; `movements` → `number` (`movementNumber`) desc, by `{ orgId, movementNumber }`. The
  list exports (`/invoicing/export/list`, `/kind/:kind`) take the same default. ORDO, ORDI and RES fall back to their
  number too, and so do the payment and cash orders, whose rows now carry `number`: their grids' № column read it, the
  rows had only `orderNumber`, so the column stood empty and sorting by it moved nothing.
- **The grids ask for it**: Sales, Bills, Proforma, Offers, the three orders lists, payment and cash orders, the Reports
  export tab and Movements pass `defaultSortBy: 'number'` to `usePaginatedTable`; every other list keeps `createdAt`.
  A column the user sorts by wins, and is kept in the URL as before. The pickers that name no sort (a note's related
  invoice, a payment order's unpaid invoices, the import's order) get the server's default.
- ⚠ A list of one `type` and no direction (Proforma, Offers, the register's documents in Reports) is not ordered by the
  direction's index: it is read through `{ orgId, type, issueDate }` and sorted in memory, as it was by `createdAt`.
  `integration/list-plans.flow.test.ts` holds that, beside the direction lists' index-only pages.
- The number is text. A draft's `DRF-…` and a series' older prefixes (the notes' `CRN-`/`DBN-` from before they joined
  the `INV` series, the till's `TXN-`) sort where their letters fall: on Bills the drafts lead (`DRF-BILL` sorts after
  `BILL`), on the other lists they follow the issued numbers. A continuous ten-digit series beside a yearly one sorts by
  its digits. Accepted. Superseded for the drafts on 2026-12-15: they come first on every list (#1296, below).
- **Unchanged, on purpose**: the cash-register journal (`journal.service`, by date) and the ledgers (contact, product)
  are chronological by definition. The POS transactions and inventory counts were not part of the ask.
- Tests: `unit/list-sorts`, `integration/list-plans.flow`, `invoice-list-sort.flow`, `order-list-sort.flow`.

## Allow Negative Stock lets an invoice be issued below zero (2026-12-15, #1240)

The org's „Allow Negative Stock" (`settings.inventory.allowNegativeStock`, on the Organization page) was stored and
shown, and no code read it: a shop that had ticked it still could not issue an invoice for more than its warehouse
held. The web's check before the issue held it at the transfer dialog, whose Confirm stays off until every shortfall is
covered, and the server's `/send` refused it („Insufficient stock"). regal-sf's staff met it on their first morning on
LGR, with articles already below zero from the stock they brought over.

- **The server reads it**: `orgAllowsNegativeStock` (`invoicing.service`), in `createInvoiceStockMovement` (an issue's
  dispatch) and `reverseInvoiceStockMovement` (a received bill's void, which takes its goods back out). The imports'
  `allowNegative` is as it was.
- **The stock check answers it** as `negativeAllowed` (`checkCrossWarehouseAvailability`). `prepareIssue` holds the issue
  only where a transfer is on offer (`holdsIssue`: another warehouse holds some); with nothing to transfer it goes
  straight on. The transfer dialog then says what goes below zero, offers „Издай без прехвърляне" beside the transfers,
  and its Confirm takes any transfer, not only a full cover (`StockTransferDialog` `negativeAllowed`, wired in the form
  and the sales list). The cash-sale forms show the dialog as before.
- **The till's switch is its own** (`settings.cashRegister.allowNegativeStock`, unset = allowed, FR-21.16): neither reads
  the other.
- Tests: `integration/document-form-flow.flow.test.ts` („an org that allows negative stock issues past it", four cases:
  nothing to transfer, a transfer offered and declined, the switch off, a received bill's void).
- On prod (2026-12-15): a demo-org invoice for 3 of an article at 0 was issued through the web's own issue modules and
  voided; the first shop issue below zero followed a minute after the deploy.

## A credit note takes its invoice's payment method, and a refused refund names its case (2026-12-15, #1247)

A regal-pz credit note on the imported INV-3000102125 (by bank transfer, nothing paid yet) would not issue. The draft
was started with „+ Нов" and its invoice picked after, a path that copied the lines only, so the note kept the form's
default method, cash. Its issue then tried to give back in cash money nobody had taken at the counter. The refusal
named every cause at once, „внесена от друга система" among them, and read as "an imported invoice takes no credit
note". The import was never the cause; the money was.

- **The note takes its invoice's payment method** when its invoice is picked (`parts/party.ts`,
  `relatedInvoiceAutofill`), as one opened from the invoice does (`noteFromInvoice`).
- **The refusal says which case it is** (`services/biz/cash-register/no-citation.ts`). With no receipt in LGR,
  `whyNoCitation` reads what the invoice says of its money. The 409 `no_receipt_to_storno` carries a `reason` and
  `invoice: { id, number }`:
  - `unpaid`: nothing paid on the invoice, so the note lowers what is owed;
  - `bank`: paid, never in cash or by card;
  - `imported`: paid at the counter in the system it came from;
  - `none`: paid at the counter before FR-23;
  - `no_invoice`: no invoice in LGR.

  Each reason has its own words in the four languages (`receipt-refusal.ts`, `NO_RECEIPT_KEYS`).
- **One press issues it by bank transfer.** On such a refusal the form's „Не е издаден" alert offers „Издай по банков
  път" (`issue-by-bank`), which sets the method, saves and issues.
- What prints and what is refused did not change. A cash refund on an imported invoice paid in cash is #1248: a storno
  citing the receipt PlusMinus printed.
- Tests: `integration/cash-invoice-refunds.flow.test.ts` covers the production case, an imported invoice paid by bank,
  and a note with no invoice in LGR; the bank, pre-FR and imported cases assert their reason. `unit/receipt-lines.test.ts`
  checks the keys in all four languages.
- On prod (2026-12-15, `v20261215-0aadd47117bd`): the door, asked read-only in `deploy/lgr-ops` of the staff's draft
  DRF-INV-2026-01969, answers `unpaid` and names INV-3000102125; of the newest imported cash invoice, `imported`. The
  bundle carries `issue-by-bank` and the four languages' words.

## A voided document's form names it „Анулирана", not „Чернова" (2026-12-15, #1270)

Found on prod while proving #1265: the demo org's INV-2026-00098 is `voided` (the list says „Анулирана"), and its form
said „Чернова", in the banner beside its number and on the status line. `parts/status.ts#statusDef` fell back to the
first step for a status on no step, as `overdue` did until 2026-12-10.

- `configs.ts#statusLine` (pure, beside the pipelines): the step whose `match` holds the status, or else the status
  named as itself (`invoicing.status.<status>`, the list's word) with no step current. `parts/status.ts` reads it.
  The shell already marks no step when `current` is on none (`indexOf` is -1).
- Voided, cancelled, and converted where the type has no such step, on every document form. The order forms
  (`order-form/shared.ts#orderStatusDef`) already named their status as itself.
- Save stays offered on a voided document, as on every status (`update-document.service.ts`: deliberate).
- Tests: `unit/document-status-steps.test.ts` walks every status of the model on every form (only a draft reads
  as the draft, and what the line names has a word in all four languages).

## A document is issued only with its party; the save actions return to the list (2026-12-15, #1263, #1264)

The owner, the same day. A draft that carried no customer or supplier (made through the API, an import, a
conversion) was issued from its form: an untouched draft skips the form's checks (`saveIfNeeded`), and the server
issued it. „Издай и печатай" opened its Print dialog before anything was asked. And after „Запази", „Издай",
„Издай и печатай" or a bill's „Запази и получи" the person went back to the list by hand: FR-22.16 had kept the form
open since 2026-10-26. FR-22.16 is reversed on his word.

- **The party first** (#1263). `config/document-party` holds the rule (`missingParty`: a cash sale and an invoice made
  for one are exempt) and the code `contact_required`. The form asks before anything happens
  (`parts/saving.ts#partyChosen`, first in `onIssueAndPrint`, `issueFromForm` and `onSaveAndReceive`): no Print
  dialog, no save, no request. It says why on the refusal line (FR-31.8), marks and focuses the picker
  (`ContactAutocompleteWithCreate#markRequired`), drops what it said once a party is chosen, and titles the three
  buttons „Изберете клиент" / „Изберете доставчик" while none is. `useDocumentIssue#issue` asks too, for a list
  row's issue.
- **The server refuses it wherever a person issues or receives**: `/send` (`document-checks#partyRefusal`) and a
  bill's `/receive`, with `422 { code: 'contact_required', party }`, before the counter, the claim and the number,
  so a refused draft is the draft it was. It asks after the overlap questions: they issue nothing, and their link
  writes the party a document lacks (FR-22.31a, FR-22.61), so the list's Receive of a bill with no supplier still
  asks who; „receive anyway" or „issue anyway" is what is refused. The first cut asked before them and broke that
  question. The shell's refusal translator says it by its code in the four languages; the two lookups that already
  answered that code (`/invoiceable-dispatches`, `/billable-receipts`) name their party too, so it says the right
  one. A draft is still saved without one, through the API; the form's own Save has always asked for the party
  (`partyRequired`). An import's conversion is not asked (`convertDraftInvoice`: the bill import's and the
  document import's convert, and the import's commit): it records a document issued elsewhere, under its own
  number. Whether it should be is open for the owner (#1272).
- **A save that finishes returns to the document's list** (#1264): `parts/saving.ts#leaveToList`, to
  `config.listRouteName`, never `router.back()`. `persist(…, { leave: true })` for Save; the issue's `then` for
  „Издай" and „Запази и издай"; „Издай и печатай" once its print came (`onExportSingle` now answers whether it
  printed); „Запази и получи" after the receipt, and the receipt overlap's „receive anyway". The form stays while the
  person is still needed (`useDocumentForm#waitsOnForm`): a refusal, the transfer dialog, the payment-method
  question, a question still open, the link of an overlap, a fiscal receipt that failed or is in doubt, a delivery
  receipt still due. Print, the conversions, credit and debit notes, payment, attach and import are unchanged.
- **The order forms** (`useOrderFormBase#backToList`): Save, „Изпрати поръчката" and „Потвърди" return to their
  list. Send now saves what was typed first, as Confirm did: leaving with the edits unsaved would have asked.
- Tests: `integration/issue-needs-party.flow` (13: `/send` refused for the eight type and direction pairs, `/receive`
  for the three bills, a draft saved without one, the issue with one), `integration/receipt-bill.flow` and
  `integration/dispatch-invoice.flow` (one each: the question first, „anyway" refused),
  `integration/cash-invoice-receipts.flow` (the imported draft a person issues names its customer now),
  `unit/document-party` (7),
  `unit/document-form-actions` (the print before the leave), `e2e/issue-party-back-to-list.spec` (7), and the
  specs that expected the form to stay: `document-form-actions`, `order-forms`, `order-tree`, `orders-reservations`,
  `reservations-page`, `invoicing`, `invoicing-crud`, `invoicing-product-autocomplete`, `seller-manual-price`,
  `offer`, `stock-note-to-invoice`, `receipt-to-bill`, `line-product-codes`, `receipt-product-update`,
  `movement-discharge-price`, `external-warehouse`, `translated-page`, `unsaved-after-save` (the smoke's „edit,
  save, edit again, leave" is the warehouse form's now: `unit/e2e-smoke`). The walks: P6 15 → 16 clicks and
  P7-chain 19 → 23 (the order or the proforma opened again from its list), P7-new ends on the list. P7-chain is
  one over FR-22's 22: the client orders list puts the highest number first (owner, 2026-12-08), so a new draft
  (DRF-ORDI-…) stands after every numbered order, and the walk finds it by its customer's name.

## Drafts first on every list under the number (2026-12-15, #1296)

The owner, the same day: "yes, drafts first on every list". Since #1264 „Запази" returns to the document's list, and a
new draft (`DRF-…`) sorted there after every issued number (the 12-08 note above, "Accepted"), often on a later page:
the P7 walk found its client order by the customer's name. Under the number, the grid's default or the № column, in
either order, a list now puts its drafts first, then the rest, each part by the number in the order asked. A sort on
another column places no draft.

- **The lists** (`config/list-sorts#DRAFTS_FIRST`, `putsDraftsFirst`): `GET /invoices` (Sales, Bills, Proforma, Offers,
  the register's documents in Reports) and its list exports (`/invoicing/export/list`, `/kind/:kind`: the file follows
  the list), the stock movements, ORDO, ORDI and the payment orders. Reservations (`active`, `fulfilled`, `cancelled`)
  and cash orders (no status) have no draft: unchanged.
- **A page in two parts** (`services/biz/drafts-first`): the drafts `{ …filter, status: 'draft' }` and the rest
  `{ …filter, status: { $ne: 'draft' } }`. A status filter is split where the draft is; one without it reads one part,
  as before. The drafts' count places the page's window (`draftsFirstWindow`: before, across or after the last draft),
  the total stays the filter's own count, and the reads run side by side. `dal#findRange` reads a part's rows from a
  skip with no count.
- **Each part off its own index**: the drafts off a partial index, `drafts_by_number` on each collection (`{ orgId,
  [direction,] status, <number> }`, `partialFilterExpression: { status: 'draft' }`: an equality, since a partial index
  takes no `$ne`), the rest off the number's index as before. `status` is in its key so that the index check and the
  plans tell it from the number's. A list of one type (Proforma, Offers, the register) reads its drafts through
  `{ orgId, status }`, sorted in memory like its rest. No migration: autoIndex builds the indexes at the start, as it
  built FR-30's; until it has, the drafts part is read off another index, the same rows.
- **Why two parts.** A computed key (`$addFields` and a `$sort` in a pipeline) sorts every row of the filter in memory,
  which FR-30 took out. A stored key (a `draftRank` field and its index) is written on every change of status, needs a
  migration, and two indexes: the drafts first under the number descending is the mixed order `{ draftRank: 1,
  number: -1 }`. Two reads of at most a page each keep the index-only pages, in either order.
- **The walks** (FR-22): P7-chain 23 → 22 clicks, 9 → 8 typed: the saved client order is the first row of its list,
  no search by its customer, FR-22's target of 22 again. P6 stays at 16. What a walk issued, confirmed or sent now
  stands after the drafts the night's earlier specs left, so P5-credit, P6 and P7-chain keep five drafts on the lists
  they go back to (`helpers/ux-budget#fewDraftsAhead`, uncounted), and open a number by its whole text: a draft's
  `DRF-ORDI-2026-00003` holds `ORDI-2026-00003`, and stands first.
- Tests: `unit/list-sorts`, `unit/drafts-first`, `integration/list-plans.flow` (each part's plan, the pages around the
  last draft), `invoice-list-sort.flow`, `order-list-sort.flow`; e2e `issue-party-back-to-list.spec.ts` (a new draft
  invoice's and client order's „Save" returns to a list whose first row is that draft).

## The months before an org came to LGR, brought without touching the present (2026-12-16, #1321)

The owner wanted profitability for any period of 2026, and the stores' documents were in LGR only from their first
day here. A history import brings the months before: sales invoices and credit notes (their own numbers), the till
days (a history series, `CSRH-`/`CSH-<year>-n`, so January never takes a number after December's sales), and the
purchases, each PlusMinus goods receipt as a received bill `BILLH-<receipt number>`. Nothing moves stock, a live
counter or a price. A sales line keeps PlusMinus's average cost on the day as `unitCost`, which the contact ledger's
profit reads before today's purchase price; it is a cost figure, written only with `history` by a role that sees
costs and never read back. Scripts: `import-sales-invoices-api.ts` and `import-cash-register-sales-api.ts` with
`--history --before <day>`, and the new `import-receipt-bills-api.ts`.

## A note keeps the price its invoice charged, whichever way the invoice is picked (2026-12-17, #1339)

The owner: a credit or debit note referencing an invoice or bill "loads the line items and their default prices, not
the one that was set during issue". Reproduced on prod's demo org (nothing saved): INV-2026-00017 sold an article at
1.00 whose selling price is now 20.00. Opened from the invoice („Кредитно известие"), and on „+ Нов" with the customer
picked before the invoice, the note said 1.00. With the invoice picked FIRST and the customer after, it said 20.00:
the pick of the invoice copied its lines but not its customer, and the pick of the customer (`onContactChange`,
`reResolveOnChange: true` on all four note forms) re-priced every line through the pricing chain. The notes on prod
were all imported or opened from the invoice, so none was saved wrong (checked 2026-12-17, the 40 newest).

- **The invoice picked in the form fills the note as the button does** (`parts/party.ts`, `noteFromInvoice`): its
  customer, currency and rate, payment method and lines, the customer set without `onContactChange`.
- ⚠ **A note's line copied from its invoice keeps the price the invoice charged** (#1339): `chargedPrice` on the line
  (`linesFromRelatedInvoice`, a copied note's lines, a saved note's lines). `reResolveLinePrices` (a pick of the
  customer) skips it and „Automatic" for all lines puts it back on that price; only another article on the line
  (`onProductSelected` drops it) or a price the user chooses replaces it. The invoice picked first and the customer
  after re-priced every copied line at today's selling price (demo: sold at 1.00, the note said 20.00). A new bulk
  re-pricing of the lines must skip `chargedPrice` too. Never sent: `buildPayloadLines` names its fields.
- Tests: `unit/note-keeps-charged-price.test.ts` runs `parts/pricing.ts` and `parts/party.ts` on a fake adapter
  (invoice first then customer, „Automatic", the payload without the field); it fails on the code before the fix.

## A credit note shows its minus wherever it is shown (2026-12-17, #1340)

Owner: "financially looking, credit note on an inv is cash outflow, so it should have a sign minus. Similarly debit note
on an inv should have plus sign. Credit note on a bill should also be with minus and debit note with plus sign." Asked
where: everywhere a note is shown, the printed PDF and the Excel exports included.

- **One rule, `config/money-sign`** (`NEGATIVE_MONEY_TYPES`, `moneySign`, `shownAmount`, `signedAmount`): it moved from
  `services/biz/money-sign.ts` (#447), which re-exports it, so the web app and the prints read the same table every sum
  reads. A debit note is shown as an invoice is, with no sign: a „+" on it alone, beside invoices that carry none, would
  have made the one column read two ways.
- **Where the minus is put on**: the Sales and Purchases lists (Tax and Total, and the kanban cards), the Reports tab's
  documents (it signed only a till storno), an order's documents card, the note's form (its line amounts and every
  figure of its totals card, the paid and the due too), its PDF (the legacy „Стойност" column, the grid's NET and
  GROSS columns, the totals box) and its sheet (the fields, the line amounts, the totals). The quantity and the unit
  price stay as typed: the form takes positive figures, and the print shows what the page shows.
- ⚠ **Storage does not change, and a figure is signed once.** A note is stored positive; the form's payload, its totals
  and the „Словом" it writes are built from the positive figures, as before (`buildPayload` is untouched). The sign is
  put on only where an amount is SHOWN (`shownAmount`). The readers that sign for a sum already (the list export's rows,
  `toExportRows`; the contact ledger's lines; the contact's open-balance rows; the reports) are never signed again: the
  single-document sheet is handed the document as stored (`signStornos: false`) and signs it itself, and
  `PrintLineSpec.document` must be the document's own lines.
- **„Словом" is unchanged**: the words the form wrote, the amount under the note's own title. They are stored text
  (the note's reason), written by `upsertAmountInWords` from the positive total; a „минус" there would differ between
  notes saved before and after, and the title already says what the amount is.
- A till storno prints through the same PDF and sheet, and `moneySign` has always counted it negative: its print now
  shows the minus too. Its own screens (the cash sales list, the till) are untouched.
- Tests: `unit/note-signs` (the rule; the PDF, the grid's columns and the sheet of a credit and a debit note, both
  directions; the payload; the screens), and `unit/print-party-identity`'s credit note, re-taken: its ten figures carry
  the minus, and with it taken out it hashes as before.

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

## An issued document's stock follows an edit of its lines (2026-12-18, #1365)

regal-pz's INV-3000102361 was issued with 100 × „ОЧИЛА - PW 20 - СВЕТЛИ" and its line edited to 1 two minutes later: the
invoice said 1, its dispatch SM-2026-03535 kept taking 100. A document is editable in every status, and the edit never
reached its stock; a void then gave back the document's lines (1), not what had left (100). Since the two stores went
live on LGR, 12 documents had it (10 in regal-pz, 2 in regal-sf: a quantity typed wrong and corrected, an article
swapped, a line added). The owner: the invoice is right, so their movements were booked again to what the documents say
(`scripts/follow-document-stock.ts`). The PlusMinus import's older mismatches stay: that stock was trued up to
PlusMinus each day.

- ⚠ **An edit of an issued document's lines re-books the movements it booked itself** (`document/document-stock.ts`,
  from `updateDocument`), in place under their own numbers: `editBookedMovement` with `forDocument`, which lifts the
  holder refusal and the posted one (its valuation entry stays as posted, as the document's own entry does after an
  edit). A warehouse the document names no more gets its movement reverted (`revertMovement`, `forDocument`), one it
  names for the first time gets a movement booked. A dispatch or a return is compared by its quantities per article, a
  receipt by its costs too: a price changed on an invoice books nothing again.
- ⚠ **Only a document whose own movements are its booking and nothing else** follows: every movement with its id of
  the type its issue books (`stockKindOf`), booked, no reversal, no import's marker, one per warehouse. A draft, a voided
  document, one that moves no stock (`movesNoStock`: a quote, an invoice made from notes or for a till sale), the
  PlusMinus import's documents and one that booked nothing are edited alone, as before.
- ⚠ **What could refuse is refused before the document is written** (`documentStockRefusal`, 422): lines the booking
  would refuse, and, where the org allows no negative stock, goods a warehouse does not hold (`edit_short_stock`). A
  failure after the write is logged (`document-stock:`), and the next save of the lines puts it right. A document
  edited before this is followed by `scripts/follow-document-stock.ts` (dry run first).
- Tests: `integration/document-edit-stock.flow.test.ts`.

## A line keeps its full precision; only a display rounds it (2026-12-18, #1368)

Owner, on regal-sf's CS-2026-00140: "on line item level total=€24.61 and on aggregated sum of all line items shows:
Total: €24.62 .. correct is €24.62 and on line item level it should keep the full precision, and do the rounding on the
display level. this rule is for line items and their sum on all documents". The sale's one line is 1 × 20.513 at 20 %,
worth 24.6156. The till stored its VAT to the cent (4.10) and its gross as the net plus that, rounded again: 24.61. The
cash register's page printed the stored figure under the sale's total, 24.62.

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
- **What moves.** A till sale's stored VAT is its device's out of the gross per rate (#554), and the gross per rate is
  now its lines summed at full precision: lines rounded one by one could move a cent between two rates (4.2233 at 20 %
  and 5.5555 at 9 %: 5.06 + 6.07, VAT 1.34), and now share as each rate's own rounding does (5.07 + 6.06, VAT 1.35). A
  receipt prints the same lines; where a line's own figure is wanted (`lineShares`), it is its full value to the cent.
  The cash-sale line's 1622.02 against 1622.03 (`fiscal/cash-register.md`) no longer arises: both are 1622.025.
- **Header rounding** (`computeTotals`, `invoiceTotalsOf`, the cash-sale invoice) is `roundMoney`, where it was
  `+(x).toFixed(2)`: the same figures except on a binary half (24.615 now 24.62).
- **Nothing stored is rewritten.** A document's page and every print read a line from its terms already (owner,
  2026-12-12); the cash register's page now does too (`journal.service#getJournalDocument`), so CS-2026-00140 shows
  24.62 on its line. A sum of stored `lineTotal` across documents still reads an old line's cent.
- Tests: `unit/line-amounts` (the sale, the noise, `roundMoney`), `unit/receipt-lines` (the share rule on a sale stored
  either way, three thousand random carts each), `unit/pos-totals`, `unit/document-payload`, `unit/document-amounts`,
  `unit/cash-sale-invoice`.

## A document's contact changes after its receipt printed, and what it made follows (2026-12-19, #1391, server)

regal-pz's INV-3000102352 could not move to another contact: its form re-priced every line for the new one, the total
moved, and the printed receipt froze it (409 `fiscally_paid`). The owner: the contact changes on every document in
every status, a printed receipt or storno included, a till sale and a booked hand-made movement too, and everything the
document made follows. The slip names no contact, so nothing printed, no total and no SUPTO figure moves. This is the
server half; the forms (an issued document keeps its lines on a contact change) and the orders are their own changes.

- **`changeDocumentParty`** (`document/party-change.ts`): the document's `contactId` by a compare-and-set on the old
  one, then, breadth first and each document once, everything made from it in every status: a quote's proforma or
  invoice (`convertedInvoiceId`, `offerId`, `proformaId`), an invoice's or note's credit and debit notes and a sale's
  till stornos (`relatedInvoiceId`), a cash sale's invoices (`cashSaleRef.cashSaleId`; `cashSaleRef.contactId` kept in
  step), each with its movements and register receipts (`carryDocumentParty`). Never upward. A document already naming
  the party is not written and is still walked, so a half-done carry is finished. Each write is audited, correlated by
  the document that started it; what it made takes the root's billing address with the party. `updateDocument` calls
  it after its own save when the party moved (instead of `carryDocumentParty` alone).
- **Till sales**: a register-immutable sale (a till sale, a joined back-office sale, a stornoed one) takes
  `PUT /invoices/:id` with `{ contactId }` (and `billingAddress` beside it) and nothing else; any other field is still
  409 `register_document_immutable`, and a `cash_storno`, a payment receipt or a payment storno never moves by itself.
- **Booked hand-made movements**: `PUT /warehouse/movement/:id` with `{ contactId }` (an id or `null`, and `revision`) on a completed
  movement moves its party with the movements work, past a booked edit's refusals, since it books nothing
  (`movement-party-change.ts`); one a document holds is 409 `movement_party_follows_document`, naming it.
- **The review's round** (PR #1395): a cash sale's invoice follows the sale only if it named the sale's OLD customer
  (owner's ruling: one made out to another buyer keeps it, only `cashSaleRef.contactId` moves); a document whose
  compare-and-set lost is no longer walked with the root's party (`follow` says whether it now names it);
  `updateDocument` passes `rootSaved` and `previousContactId`, so a concurrent PUT that moved the root on is never
  reverted; a till sale's `billingAddress: {}` is no address, and a new one with the same contact is written on the
  sale alone; an invoice's number-clash re-issue is walked too; a movement a Files import or a production order holds
  is refused in words that say its partner is fixed by it. The walk's links got their indexes (`{ orgId,
  relatedInvoiceId }`, `offerId`, `proformaId`, partial), built by autoIndex at the start, no migration. The words
  that a later save repairs a half-done walk were wrong (a save with the same contact walks nothing): corrected.
- Tests: `integration/document-party-change.flow.test.ts` (13), `integration/receipt-party.flow.test.ts` (a credit note
  now follows its invoice).

## Which year a number carries, and the org's day (2026-12-19, #1402)

CI failed `proforma-convert-numbering.flow.test.ts` at 22:05 UTC (00:05 in Sofia): the test read Sofia's day, and the
factory's org kept Berlin time, whose day had not turned. The product's convert was right (`orgToday`). Looking at
every issue path found the year of every yearly series taken from the server's clock (UTC: from 00:00 to 02:00 Sofia
time on 1 January it named the year before) and the forms' default date taken from the UTC day. A first version took
the series' year from now in the org's zone; the review (RV1) asked for the year of the document's own date, the
journal counter collision (F5), the CastError (F7) and tests seen red (F8). The second review (RV2) found the
migration skipping the orgs it was for (any settings save counted as setting the zone), a till receipt retried the next
morning dated the night before, an issued document's date editable into another year, the previews asking without the
form's date, and `/auth/me`, the digest and the backups reading a zone other than the numbers'. Production had 59 documents made in the app
from 00:00 to 02:00 local time and dated the day before (2 orgs, 6 nights, none on a month's first day): each date was
shown on the form and accepted, and an issued document is not re-dated, so none was changed.

- ⚠ **Which year a number carries: the year of its document's issue date, in the org's zone**
  (`org-day.ts#numberYear(orgId, day)`), never `new Date().getFullYear()`. A calendar date (00:00 UTC, `YYYY-MM-DD`)
  is its own year with no Org read; a moment is its day's in the org's zone. Only where no issue date exists when the
  number is drawn (a reservation, a draft order made from a stock list, the till session's registry number, the
  sequences page, a promotion's legal series) does it fall back to now in the org's zone (`orgYear`). So a form opened
  at 23:50 on 31 December and issued at 00:10 with its date left at the 31st takes a 2026 number, and a back-dated
  document takes its own date's year. Every drawer passes the date: the documents and their drafts and preview
  (`invoice-numbering.service.ts`, `peek-next?issueDate=`), an import's draft and convert (`doc-import/persist.ts`),
  the companion documents (the invoice's date), orders, internal orders and their previews, cash and payment orders
  (their `date`), stock movements (`movement-number.ts`, the movement's `date`), counts (`count-number.ts`), journal
  entries (`journal-number.ts`, the entry's `date`), a move's `continueSeries`. A continuous series is one series
  across the years: only its mirror row takes the issue date's year. A new form's number preview asks with the date it
  holds (`peekNextDocumentNumber`, `peekNextOrderNumber`, `peekNextInternalOrderNumber` send `issueDate`), and asks
  again when that date moves to another year.
- ⚠ **A numbered document's date stays in its number's year** (`number-year-lock.ts#dateLeavesNumberYear`). An edit
  that moves an issued document's issue date (`update-document.service.ts`), or a cash or payment order's date (their
  PUT), into another year is refused: 422 `date_leaves_number_year`, "This document's number belongs to 2026: its date
  must stay in 2026. Issue a new document for 2027." A change within the year is taken, and a draft (no number of its
  series yet) moves to any year. Only a number that names its year (`<prefix>-<YYYY>-<n>`, fewer than ten digits) is
  held: a continuous number (ten digits, behind any prefix) names none and moves freely. Only an edit that MOVES the
  date's year is refused: a save that keeps the year the date holds passes (the form sends the date on every save),
  also for a document whose date and number disagreed before the rule. A proforma, an offer and an incoming document
  are not held (no tax document of ours; an incoming one's date is its supplier's). Every other numbered series is
  held by the same helper, code and sentence (#1406): a sent supplier order and a confirmed customer order (their full
  PUT; a draft order holds a draft number only, and its `ORDO`/`ORDI` number is drawn for the date it holds when it
  is issued), a journal entry made by hand (the journal PUT: a draft holds its `JE` number from the moment it is made,
  so it is held; a posted entry is not edited at all), a stock movement, draft or booked (its PUT, before the booked
  edit: a movement holds its `SM` number from the moment it is made), and an inventory count in progress (its PUT; a
  completed count is not edited). ⚠ A new path that edits a numbered document's date calls it too. On production on
  2026-12-20 no document of these series had a number year other than its date's in Sofia (0 of 9 supplier orders, 8
  customer orders, 55 409 journal entries, 13 946 movements, 123 counts), so the lock traps none.
- ⚠ **The till: a receipt is dated as it prints, in its number's year.** A sale is numbered for its own `issueDate`
  (the moment it was rung). A payment's receipt or storno that is to print is numbered for the moment its number is
  drawn (`numberPending`, kept as the number's `allocatedAt`), and `datedAsItPrints` stamps the print's moment, unless
  that moment's year in the org's zone is not the number's: then the number's moment (`printDateOf`). A receipt keyed
  last night and retried this morning is dated this morning; one numbered at 23:59:59 on 31 December and printed at
  00:00:03, or retried on 1 January, keeps 31 December, as its 2026 number does. One whose turn never came (it never
  prints) is numbered for the moment it was written, which it keeps (`numberUnprinted`). The device's own time
  (`fiscal.printedAt`) is untouched.
- ⚠ **A journal entry's number comes from the `JE` counter, by hand too** (`nextJournalEntryNumber`): the journal
  controller's own `max + 1` scan of the year's entries is gone. The two collided (RV1 F5): a posting drew the
  counter and a hand entry the scan, and the unique index refused one. The first draw of a year raises the counter
  above the highest entry already there (`ensureSequenceAtLeast`).
- ⚠ **The browser knows the org's zone.** The sign-in answer's org (`session-answer.ts#orgBrief`) carries
  `settings.timezone` (no secret; the server owns it), `/auth/me` the same value (`local-day.ts#zoneOrBulgarian`: a
  zone this runtime knows, else Bulgarian time, never the raw stored one), and `ui-shared/composables/useOrgDay.ts`
  reads it, falling back to Bulgarian time as the server does (`orgTimeZone`). The settings route refuses a zone this
  runtime does not know (422 `unknown_time_zone`). The digest and the backups (their routes and runners) and the
  settings page fall back to Bulgarian time too, never UTC (`zoneOrBulgarian`, `ui-shared` `orgZone`). A form's default date is
  `useOrgDay().today()`, never `new Date().toISOString()` (the UTC day): the document form (issue date, due date,
  validity), the order forms, the payment and cash sale dialogs, and the accounting and inventory forms (journal
  entries, exchange rates, statements, reconciliation, group costs, counts, movements). A stored org with no zone
  (one saved before this release) is asked of `/auth/me` before the app mounts (`orgZoneKnown`, 4 s at most).
- ⚠ **An org with no zone of its own keeps Bulgarian time.** The model's default and a new org's settings are
  `Europe/Sofia` (they were `Europe/Berlin`). Migration `0033-bulgarian-orgs-keep-sofia-time` moves a Berlin org that is
  Bulgarian (country BG, or none and a Bulgarian EIK, a `BG` VAT number or a Bulgarian address) to Sofia, unless a
  person set its zone (an audit row of a person whose changes name `timezone` or `settings.timezone`; a save of the
  settings page is none: the page never sends the zone, `org-save-payload.ts`, and its row names no field), and records
  each move in the audit log so it can be undone. On production it moves none (no Berlin org names a country, a VAT or an EIK).
- An id that is not an ObjectId reads Bulgarian time (`orgTimeZone`), never a CastError (RV1 F7). The Org read per
  number is one indexed `_id` read with a projection, and none for a calendar issue date: no cache.
- Tests: `integration/issue-day-in-org-zone.flow.test.ts` (a fake clock around midnight in Sofia, the server in UTC:
  the forms' days, 23:50 to 00:10, a back-dated document, a continuous series, every series for a Sofia and a Berlin
  org, the journal counter, the till's receipt dates and a turn that never came, the edit refused across a year, the
  default zone), `integration/number-year-lock-every-series.flow.test.ts` (#1406: each other series refused across a
  year, taken within it and on an untouched save of a mismatched one; a draft order moves), `unit/org-day-forms.test.ts` (the sign-in answer's zone, the real `useOrgDay` and form defaults at
  00:30 on 1 January, a stale stored org, the previews' `issueDate`), `integration/org-zone-answers.flow.test.ts`
  (`/auth/me`'s zone, the settings route's 422, no UTC fallback),
  `integration/proforma-convert-numbering.flow.test.ts`, `integration/bulgarian-orgs-keep-sofia-time.migration.test.ts`.

## Deliveries in the web app: the list, the badge, the form and the Print dialog (2026-12-21, FR-35, #1437)

The owner asked on 2026-12-20 for the paperwork of a sales document handed over in several goes: a delivery (DEL) with
its handover protocol (PPP) each time, and certificates (CERT) over one or more of them. The server's contract is
`docs/fr/FR-35-deliveries.md` §4 and its traps `.claude/rules/invoicing/prints.md` („Deliveries"); this is what the
screens make of it.

- **Orders & Deliveries → Deliveries** (`orders/views/DeliveriesView.vue`, `DeliveryDetailView.vue`): the list
  (document, customer, status, dates, search; DEL, PPP, document, customer, date, CERT, status), newest first; a
  delivery's page (its lines, its document, its PPP and CERT, print, storno) with its document's whole panel under it;
  a new delivery in a dialog on the list (a document picked first; `/orders/deliveries/new?for=<id>` opens it). The page
  is read on `sales-docs.view` (`config/access/pages.ts`), so a Seller, who reads no order, has the app for its
  Deliveries (the owner: fine). `GET /invoicing/deliveries` counts its pages from 1: the shared grid says so with
  `usePaginatedTable({ firstPage: 1 })`.
- **One panel for a document's deliveries** (`invoicing/components/deliveries/DocumentDeliveriesPanel.vue`): its
  deliveries (DEL, PPP, date, received by, CERT, status) and certificates, each printed by its own route and named by
  `x-document-number` (`api/deliveries.ts#printDelivery`, `#printCertificate`), a storno of each (the confirm names the
  certificate a delivery's storno reverses with it, R5 as built), a new delivery while anything remains (all that
  remains by default, `DeliveryCreateDialog`), and a certificate over chosen active deliveries no certificate covers.
  The sales list's badge, the form's Deliveries button and a delivery's page all show it.
- **The sales list** (invoices, credit and debit notes: one grid): in „Свързани документи" a badge counts an in-scope
  row's active deliveries and certificates and opens the panel; warning-coloured, with its reason in the title, while
  the payment method requires delivery (R6, the org's methods from the tab's org) and it is not fully delivered. A
  filter „Доставка": a status, or „required and not fully delivered" (`deliveryRequired=open`). The row's own CERT/PPP
  links stay for a document out of scope only.
- **The document form**: „Доставки (n)" beside Print on an issued invoice or note (`DocumentForm#deliveriesAction`,
  collapse rank `deliveries`). Its Print dialog draws, in place of the two boxes (`ExportDialog`'s `#companions` slot,
  `PrintDeliveryOption.vue`), a new delivery with its PPP and optionally a CERT over it, printed after the document in
  the dialog's format, and the existing PPPs and CERTs to print again. On a document this print issues the lines are
  saved again first (their ids change), so its delivery takes all that remains when it is made; on an issued one its
  lines and quantities may be changed. A proforma, an offer and a cash sale keep their boxes.
- **Settings → Organization**: the payment methods requiring delivery (multi-select over
  `config/deliveries#PAYMENT_METHOD_KEYS`, sent whole; empty is none). The tab's org takes the saved list at once.
- The sequences page names the `delivery` group.
- **The server's review round** (merged the same day): a save refused 409 `document_changed` (a delivery changed the
  document while it was edited) says so in the server's words and offers „Презареди документа" (`documentChanged`,
  `DocumentForm`); a void answered 409 `deliveries_not_reversed` keeps its dialog open with the server's words and
  „Анулирай отново" (the void went through, voiding again finishes the reversal); a new delivery's date is bounded as
  the server bounds it, 1 January of last year to the org's today. `GET /invoices/:id/deliveries` of a document out of
  scope is 404 since: every caller asks it of an in-scope document only. A save of Settings → Organization writes the
  methods only once the org holds a list or the person left the default (#816).
- Tests: `e2e/tests/deliveries.spec.ts` (§6: a partial delivery from the Print dialog, the rest and a CERT over both
  from the form's button, the list's badge and dialog, a storno that takes the CERT); `companion-documents.spec.ts`
  (a proforma's boxes as before; an invoice's old print 409 `companion_by_delivery`, the list's badge);
  `unit/org-save-payload`, `access-apps`, `seller-roles`, `module-manifests`, `document-form-actions`.

## A void whose deliveries still stand is finished from the list and the page (2026-12-24, #1620)

- A void whose storno of the deliveries failed ends 409 `deliveries_not_reversed`, and a second void finishes it. Only
  the list's dialog offered that second void: once closed, the row was a voided one, which has no Void, and the
  deliveries stood until somebody reversed them one by one.
- **The list** says it under the status („Доставките са в сила") with „Сторнирай" beside it, and **the document's page** in
  a warning with „Сторнирай доставките". One press, no question: the void itself was confirmed. The press is
  `POST /invoices/:id/void`, so it needs the void's own right, and a role that only reads sees the words alone.
- What tells such a document is on the row already (`status`, `deliveryCount`, `certificateCount`):
  `config/deliveries#voidUnfinished`. A finished one offers nothing, and what was reversed before keeps its reason.
- Tests: `integration/deliveries.flow.test.ts`, `e2e/tests/deliveries.spec.ts`.

## A document we issue takes no line at 0 (2026-12-21, #1485)

Owner, 2026-12-21: a line with quantity 0 or unit price 0 is refused on sales invoices, offers, proformas, cash sales,
credit and debit notes; a completely blank row is an error too, said on its row, and blocks the save until it is fixed
or deleted; a supplier's documents keep working as before.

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
- **The form** (`parts/line-checks.ts`): the rows are marked from the first save, issue or conversion asked for, and
  then as the person edits; the top of the form names the rows and goes with the last one. A row's words are
  `invoicing.lineRefusal.{empty,emptyArticle,noArticle,zeroQuantity,zeroPrice}` in the four catalogs; the cash sale's
  terminal says them under its cart line. A delivery (FR-35) carries no price, and already refused a quantity of 0
  (`invalid_quantity`). The top message is said again only when the rows it names change: said at every edit, it put
  the message line back up at every keystroke after the person closed it. A note's form reads the invoice it corrects
  only when a row would be marked without it. A refusal the server gives of its own (an article that is not the org's,
  the switch turned off since the page was opened) is marked on the rows it names (`refusedByServer`), on a save, an
  issue and a conversion, until the row changes; the server counts the lines it was sent, so blank rows are passed over.
  An issue that went through the transfer dialog or the stock-note question is shown the same way
  (`parts/issue.ts#dialogAnswers`): the draft is read again and its rows marked, and the transfer dialog closes, since no
  transfer answers it. A stored quantity of 0 is loaded as 0 (`load.ts#mapLoadedLine`); it was shown as 1.
- **A related invoice that is no id** (`relatedInvoiceId: 'x'`) answers `422 Related invoice not found`; it was a 500. A
  save asks after the related invoice before the lines, so a note of an invoice voided since is told that.
- **The correction exemption** (owner, 2026-12-21: "A credit or debit note for an issued invoice may carry that
  invoice's own lines as they were (a typed line, a 0-price line), so a legally needed correction is never blocked.
  Lines added to the note that the invoice did not have still follow both rules."). The number clash's two drafts
  (`number-clash.service#prepareClashCorrection`) copy an issued invoice's lines, so its credit note passes as any note
  and its re-issue by the same rule.
- **The typed-line switch** (owner, 2026-12-21: "Line item without article should be a per org config, and for pz and
  sf off (not allowed any more). For orgs where it is allowed, they should have a role with manual-price permission."):
  no default in the model, the route's body takes `settings.invoicing.allowTypedLines`, the page sends it once stored or
  turned off (`org-save-payload.ts`, #816). Migration `0036-regal-sales-lines-need-an-article` writes `false` by its
  dotted path on the four orgs where it is unset, on this node's orgs only, with an audit row each. The product field
  of a line is the article search itself, so it is not hidden: what is typed and not picked is refused on its row.
- Tests: `integration/zero-lines.flow` (each type, a bill, a line below zero, a save, an issue, a conversion, a
  delivery, an invoice for a cash sale with a line at 0 drafted, saved and issued, the transfers of a refused cash
  sale cancelled, a proforma's conversion, `/doc-import/convert` of a hand-made and of an imported draft, the switch
  off on create, save, issue, conversion and the import's issue, made-up articles, one answer for both faults, a credit
  and a debit note with the invoice's own lines, a number clash's two drafts issued, the older `product`,
  a voided invoice, another customer's, a `stockSource` a client sends), `unit/document-form-refused-lines` (the whole form:
  a refusal marked straight and through each dialog), `integration/sales-line-rules.flow` (the switch
  unset, on and off, per role), `integration/regal-sales-lines-need-an-article.migration`, `unit/zero-lines` (the rule
  and the form's rows), `unit/org-save-payload`, `unit/document-form-parts`.

## A company is looked up in eik.bg or the Commercial Register (2026-12-22, #1497)

- eik.bg changed its page, and a loose fallback of the address pattern matched its menu: `//eik.bg/aop" >Обществени
  поръчки` became a client's street and city. The seat is now read only from its own row
  (`company-lookup-bg.ts#parseEikBgPage`); a layout it does not know gives no address, and a page that is not the
  number's (a limit, a sign-in) is "could not answer", never a company.
- **The second source**: `https://portal.registryagency.bg/CR/api/Deeds/<EIK>`, the JSON the register's own page
  reads. Field `CR_F_3_L` is the legal form (added to the name as its short form), `CR_F_5_L` the seat. ⚠ It answers a
  number it does not hold with a 200 and an empty body, and refuses with a 429 after about five calls in a row. It holds
  traders only: a school or a municipality is not in it.
- **The choice** (`config/company-lookup-sources`, `CompanyLookupSourceSelect`) stands beside the tax and VAT numbers on
  the contact page and in the contact dialog; the last choice is kept per person and org. The register is the default (owner,
  2026-12-22), on the form and for a client that sends no `?source=`; a number it does not have is a 404 with the
  reason `not_in_registry`, which sends the person to eik.bg. A source that could not answer is a 503 with the
  reason `eik_bg_unavailable` or `registry_unavailable`, and the form names the other one. An EU number ignores it.
- The tests answer for both sources (`integration/company-lookup.flow`): before, every run called eik.bg live.

## One company is one contact (2026-12-22, #1502)

- Owner: a new contact whose EIK or VAT number is already on file is prevented, and a dialog says which contact holds it.
  `POST /invoicing/contact` answers 409 `contact_exists` with that contact; no screen or script gets past it.
- **The same number** (`biz/contact-duplicate.service.ts#companyNumbers`): any spelling, with or without BG, in either
  field (three until #1588). Not the same: a placeholder (999999999), a branch (13 digits) and its company, a foreign number whose
  digits equal an EIK. A deactivated contact counts, and the dialog says it is deactivated.
- **The dialog** (`ContactExistsDialog`) opens the contact in a new tab; from a document it can be taken at once.
- **A document import** has no dialog: where it would create one, it takes the contact on file, and a supplier that now
  buys becomes "both", with an audit entry (`doc-import/matching.ts#matchContact`).
- **An edit** (#1508) is refused the same way when it gives the contact a number it did not have and another contact holds.
  A save that changes no number is never asked, so the pairs already on file stay, and stay editable (55 numbers in regal-pz, 3 in regal-sf that day).

## Each line to the cent before the sum, per org (2026-12-22, #1537)

- Owner: "rounding per line item needs to be config per org, default=on for pz and sf": quantity × price to two decimals,
  the net the sum of the rounded lines, the VAT computed on it and rounded. Three lines of 1 × 1.2143 at 20 % were 4.37
  and are 4.36 (3.63 and 0.73).
- **The switch** is in Settings → Organization („Закръглявай всеки ред до два знака"). Migration 0037 turns it on for
  regal-pz, regal-sf and their test copies; every other org starts with it off.
- **It covers** (owner's choice) invoices, offers, proformas and notes; cash sales and the till; bills and their notes;
  stock notes. Not an order's estimate. An imported document keeps its paper's figures.
- **No stored document moved**: each carries its own rule (`Invoice.roundsLines`), so an older draft edited later still
  adds up as before, and a full credit of an older invoice equals it.
- The arithmetic is one function (`config/pos-totals#lineNet`), which the forms, the till, the server and the prints read.

## A contact's company number is one field, Tax Number (2026-12-23, #1588)

- A contact had two: `taxId` ("Tax ID") and `taxNumber` ("Tax Number (EIK)"). The importers filled both, the form's look-up
  only the second, and the invoice print, the exports, the VAT sales register, the books pairing and the search read only
  the first. So a client made with the look-up showed its EIK in the form and none on its documents.
- Owner: one field, Tax Number. Every reader and writer uses `taxNumber`, and the Tax ID box is gone from the contact page
  and the contact dialog. The list and the pickers find a contact by it.
- **The data**: migration 0038 fills `taxNumber` from `taxId` where it is empty and settles the few that differ (the
  digits of one number written two ways; of two numbers, the one the VAT number names), with an audit entry each. `taxId`
  stays in the data, read by nothing, so that the release before still prints the EIK after a rollback; a contract step of
  a later release removes it, with `taxIdLower` and the index (#1591).
- **A restore** of an older backup brings the number back as `taxNumber` (`config/contact-tax-number`): the model's cast
  would have dropped it.
- Kept under their old names, as they are not a contact's field: an employee's `taxId` (payroll), a books file's partner
  row (`AnalyticItem.taxId`, which importers post), a print's party row, and the export column key `contactTaxId`, which
  people's saved column choices name.

## An imported invoice converted from a stock note gives the note back (2026-12-24, #1621)

- An import that finds the stock note a PlusMinus invoice was converted from writes the note's marker on the invoice
  (`stockSource.marker: 'sklrazp:<n>'`) and the invoice's id on the note's movements (`invoiceId`). The void called
  `releaseDispatchLinks`, which knew only the marker of an invoice made in LGR (`dispatch:`), so the id stayed: the note
  read as booked by a voided invoice for ever, and the same invoice imported again sent its goods out a second time.
- Now both kinds are given back by that one function, at a void, at the delete of a draft and at a Files rollback. No
  goods move at the void, nor with the note's next invoice, imported or made from it.
- ⚠ **Two kinds of invoice claim a stock note** (#1621): one made from it here (`dispatch:`) and an imported one
  PlusMinus converted from it (`sklrazp:`, `sklisk:`, `doc-import/conversion.ts#linkStockSource`). What gives a claim
  back or asks whether it still stands reads `claimedNoteIds` / `claimLeftByVoid`, never `isDispatchLinked`, which says
  only how the invoice's form and edit behave. ⚠ A note that was reverted converts into no invoice: the import's search
  leaves it out, or the goods would never leave.
- A note left behind by an earlier void is free wherever it is asked for, and its next touch takes the claim off.
- The importer books such a note as a `transfer` out of the warehouse, and an invoice made from a movement's page takes a
  `dispatch` alone: from an imported note the next invoice is the imported one.
- Tests: `integration/doc-conversion.flow.test.ts`.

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
- Until this a bill's goods came in at the price before its discount: 10 % off 6.00 came in at 6.00, and the average, the
  value of the stock and the profit followed. No bill of either live shop had a discount, so nothing stored was changed.
- **A cent of rounding** between the lines and the net the bill charges goes onto the discounted lines, so the valuation
  entry is the payable's net to the cent. Without a discount every figure is what it was, to the last digit.
- **Free goods** (100 % off) come in at 0 in the books too: the entry read a cost of 0 as none and took the price.
- The bill, its print and the movement's `unitCost` and `totalCost` keep the price before the discount, and what reads
  those columns (the product ledger, the purchases report) shows it.
- A discount typed as a line below zero is not told from an advance, and touches no cost.
- Tests: `integration/bill-discount-cost.flow.test.ts`, `unit/bill-net-price.test.ts`, and an imported bill's in
  `integration/import-bill-no-price.flow.test.ts`.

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
- The supplier's notes take the same: a discount of the whole that they hold is shown and kept. An invoice's copy and its note
  carry it; a note for a part takes its share (#1789).
- A line below zero (an advance) bears no discount of the whole bill, and lines whose prices the total was made with as they
  stand are net already, whatever percent they name (`netPriceOf`, the review of #1782).
- A booked bill whose exchange rate or currency alone changed books its goods again at the new rate (`document-stock#rateMoved`).
- Tests: `integration/bill-discount-form.flow.test.ts`, `integration/bill-discount-print.flow.test.ts`,
  `unit/bill-discount-payload.test.ts`, `unit/bill-net-price.test.ts`, `e2e/tests/bill-discount.spec.ts`.

## A note for a part of a discounted document takes its lines' share (2026-12-29, #1789)

- ⚠ **A credit or debit note's discount of the whole is the share its lines bear of its invoice's**, `document-form/note-discount`,
  never the invoice's whole: one piece back of a bill of 120.00 with 4.00 off is 6.23, and started at 1.68. The form keeps it at
  the share while lines are removed or lowered, until the person types an amount: theirs stays (`invoiceDiscount.own`).
- ⚠ **An invoice's notes of one type share its discount among them**: what the others took is off first, and the one that
  completes the invoice takes the rest. A void note took nothing; a draft counts only while both fit into the invoice. So
  the form reads them (`GET /invoices?relatedInvoiceId=`), and only where the invoice has a discount of the whole.
- A line the invoice does not have, and one below zero, bears none; a note never takes more than its own lines come to. A
  stored note whose amount is its lines' share follows them on when it is opened again, and a copy of a note starts at its own.
  In another currency than its invoice's the share is turned by the two documents' rates.
- The goods of such a note leave at the warehouse's average, which a bill's goods made at the net price; a customer's come back
  at what they left at. Neither reads the note's price, so the wrong amount never reached the stock, except on a supplier's
  debit note, whose goods come in at what it charges.
- **A bill's goods whose re-booking failed after a discount or a rate changed are booked by its next save** (`Invoice.recostDue`):
  only the log said so. The edit writes the mark with itself, the finished re-booking takes it off; nothing older has one.
  It books only those whose cost is another: with more of the article sold since than was there beside them, goods booked
  again at the cost they had moved its average (6.11 to 5.40).
- An invoice in another currency picked by hand on a blank note set the lines first and its currency after its customer: the
  share came to another number in between and was taken for the person's amount. A line of text whose words the person changes
  keeps its share (`invoiceText`, not stored: a stored note whose words were changed keeps its amount, and does not follow its
  lines when it is opened again). Credited whole, debited whole and credited whole again, each takes the discount.
- **The contact's ledger shows a line with its part of the document's discount off**, so a document's rows are its total.
- Beside a line's own discount a last rest of a few cents cannot be told from its rounding (`readDiscounts`), and is not written.
- Tests: `unit/note-discount.test.ts`, `integration/note-discount.flow.test.ts`, `e2e/tests/bill-discount.spec.ts`.

## A voided bill leaves the average as if it had never been (2026-12-29, #1822)

- Until this the goods of a voided bill left at the average, which the bill itself had made: 100 at 2.00 and a bill of 10 at a
  misread 30.00, voided, left the 100 at 4.55. A receipt that is reverted was right since #1086, a removed document's since #1602.
  Documents voided before keep what they left behind: nothing is worked out again.

| What takes a document's goods back | Cost and mark until #1822 | Since |
|---|---|---|
| Void of a bill, an order's bill, a debit note (the page, a Files removal) | the average; none | what they came in at; both marked |
| Void of a customer's credit note | the average; none | what they came back at; both marked |
| A warehouse taken off a booked bill | what they came in at; both marked | the same, and an empty shelf gets its average back |
| Edit of a booked bill, its discounts and its rate | what they came in at; the movement is booked again in place | the same, and an empty shelf gets its average back |
| Void of a sale, of a till day, of a supplier's credit note | what they left at; none | the same |
| A till's return, and its goods taken out again | what they left at; the second marks both | the same |
| Removal of a stock document in Files, a new version of it | what they came in at (#1602) | the same |
| Void of a document made from receipts or notes, or of a quote | moves nothing | the same |

- **Who reads the mark**: the void's entry is the bill's own, swapped, so the two come to nothing also after an edit, whose
  entry stays as posted (it was valued at the average). The supplier's ledger and prices left a voided bill out already. The
  pairing of receipts with filed purchases, the question about a delivery entered by hand and the averages of a Files removal
  now pass over goods that a void took out. The page of either movement links the other, and offers no revert.
- Tests: `integration/voided-bill-average.flow.test.ts` (random orders against a plain model; `AVERAGE_RUNS=160` runs more).

## Goods that come back on a sale, and what is taken back after its value was sold (2026-12-29, #1826, #1827)

- **A sales line below zero brought its goods back at 0**: 100 at 2.00 and an invoice with a line of -20 left 120 at 1.67, and no entry said so.
  88 till sales of the two shops have such lines. Now they come back at what they cost, the entry with them, and a void takes them out
  at the same. A sale booked before that has one beside others is voided at what the others left at: its price was weighed in as a
  cost, and could bring the rest back at less than nothing.
- **A bill voided, or a receipt reverted, after most of its goods were sold.** Quantities are of the article; the average, then stock less books:

| 100 at 2.00, then | sold | until now | since |
|---|---|---|---|
| a bill of 10 at 30.00 | 50 | 4.55, 254.54 apart | 4.55, equal |
| a bill of 90 at 0.10 and 10 at 30.00 | 85 | 11.35 | 2.55, equal |
| the same, the other way round | 85 | 17.22 | 2.55, equal |
| a bill of 10 at 30.00 (value is left) | 10 | 1.72 | the same |
| a receipt by hand of 10 at 30.00 on an empty shelf at 2.00, reverted | 0 | 30.00 | 2.00 |

- **A voided bill counted as turnover** in Warehouse operations, Profitability and the daily digest: its goods went out by a dispatch, and
  every dispatch was a sale. It now comes off the purchases, bills voided earlier among them.
- **Editing or voiding a booked bill** with 20,000 movements of its article since: 245 and 288 ms before, 40 and 42 since (median, one PC).
- Nothing is worked out again for documents taken back before. Tests: `integration/goods-back-at-cost.flow.test.ts` (random orders against
  a plain model; `RANDOM_ORDERS=70 RANDOM_FROM=100` runs others).

## Goods at a price below zero are asked about before they come in (2026-12-30, #1841)

A shop entered 3,200 pieces at a price below zero, a slip of a sign, and sold 1,000 at a cost below zero before anybody saw it.

- **The question** (`services/biz/price-below-zero.ts`): "3,200 pcs at -0.95: the stock would then be worth less than nothing. Is that
  right?", with the article. 409 `price_below_zero`; the same request with `takeBelowZero: true` goes on. Nothing is refused for good.
- **Where**: a bill received or issued, a received bill corrected, a movement confirmed or edited, an import from a paper (the dialog,
  its drafts, the bills' drafts, Files), and the API without a page. An import asks before it makes anything, for all its documents at once.
- **Not asked**: a line without stock, a line below zero by its quantity, goods sold, a bill made from receipts, and an edit of a bill
  whose line stood so. A goods receipt typed by hand never took such a price, and a new version of a paper in Files reads none.
- **Page**: `ui-shared/composables/price-below-zero`, `PriceBelowZeroQuestion.vue`, once in `App.vue`. A role that sees no costs is asked
  about the goods without the price.
- Tests: `integration/price-below-zero.flow.test.ts` (each door), `unit/price-below-zero.test.ts`, `e2e/price-below-zero.spec.ts`.

## The shop's day on an invoice from a till sale, in an e-mail and in a file's name (2026-12-31, #1910)

- **Found** while #1899 was mended, with the clock moved: a sale rung at 00:30 on 31 December took an invoice dated
  30 December, since the check compared UTC days. West of UTC the same check refused a right date.
- **The check** (`createInvoiceForCashSale`) compares the org's days (`local-day.ts#documentDay`) and names the sale's
  day by them. The number was right already: it takes the year of the invoice's own date (#1402).
- **An e-mail's date** and **an export file's name** (documents, the till's articles, the register, articles, the
  chart of analytics, payroll lists, the list of files left out, a list's ZIP) are the org's day.
- **The same cut in the forms**: a journal entry, a stock movement and a count that keep a moment were loaded by their
  UTC day, and a save moved them to it. They load through `useOrgDay().dayOf`.
- Nothing stored changes. Tests: `integration/shop-day.flow.test.ts`, `unit/org-day-forms.test.ts`,
  `unit/local-day.test.ts`, `unit/kept-movement.test.ts`.

## A draft invoice's date, and the attach to a sale, by the shop's day (2026-12-31, #1919)

- **An edit of a draft made from a till sale** could move it before the sale: only the making checked the date. The edit
  asks the same (`checkInvoiceForCashSaleEdit`) and refuses in the same words, before anything is saved. A draft that
  already stood before its sale is refused too when the page sends its date again, until the date is put right.
- **The attach to a sale** (`cashSaleCandidates`, `attachInvoiceToCashSale`) took the day in Bulgarian time for every
  org: it takes the org's zone. A sale that keeps a stored day is of that day in every zone (`documentDayWindow`).
- **A stored document's due date** had no test of its own: a form that loaded it from the issue date passed them all.
- Nothing stored changes. Tests: `integration/shop-day.flow.test.ts`, `unit/open-document-dates.test.ts`. The prints:
  [reporting](reporting.md).

## A period takes the shop's days on a list, its export, its tiles and its report (2026-12-31, #1919)

- **Found** by the search of #1910: the documents list (but for a till document's own list), its tiles and its exports, the
  accounting journal and the stock movements bounded a period by UTC days, their reports by the org's (#1452). What was
  rung or booked from 00:00 to 02:00 in Sofia (03:00 in summer) on the 1st was in the report's month and in the list's
  month before, so their totals differed.
- **One window**, `documentDayWindow`: the documents whose `documentDay` lies in the period, a stored day by itself and a
  moment by the org's clock. At and east of UTC it is a plain range; west of UTC (#1457) it opens at the first stored
  day and leaves out what of the range is of another day (`$not`, `$ne`; the repositories' translator passes `$not` on). It
  stays one range on the date, so the same index serves it and no document outside the period is read.
- **The same rule** in: the journal's "another month"; the books' side of a bank reconciliation, to the end of the org's
  day; a goods group's average, by the day of the org that booked each entry; the plan of a file's delete; the digest's
  last restore test; the articles' export, whose last purchase is a movement's moment where no bill names the supplier.
- `checkOverdueInvoices` had no caller and marked a document overdue on its due day itself: removed.
- Nothing stored changes. Tests: `integration/shop-day-filters.flow.test.ts` (23:50, 00:10, 01:59 and a stored day at both
  ends of a month and of a year, in Sofia, Berlin and New York, and the plans of the reads), `unit/local-day.test.ts`.
  `SERVER_TZ=Europe/Sofia` runs the `shop-day*` files as a shop's own server does, in the PC's zone.

## A document past 60 lines draws the fields of the rows in view (2026-12-30, #1833, FR-30.33)

- **700 lines**: 2.4 s to the first key instead of 14, 55 MB instead of 725, a key 70 ms instead of 0.8 s. Up to 60 lines as before.
- **Every line keeps its row**: out of view it is text of the same height, so the page's find, printing and the line numbers
  hold. The row a person is in, and a line still waiting for its price, keep their fields wherever they are.
- **A picked article brings its name**: its line no longer reads the article again to show it.
- Tests: `unit/rows-in-view.test.ts`, `e2e/long-document.spec.ts` (300 lines by the keyboard; each of the eight documents saves).

## The prices of all picked lines in one request (2026-12-30, #1833, FR-30.34)

- **25 articles ticked on a sale** asked for 50 answers, one after another; now 2 requests. Another customer the same. A bill, or a
  receipt, with the product update on reads all its articles in one request.
- **The questions are gathered where they are asked** (`asked-together.ts`): the line's code and the price field still ask about one line.
- **The stock movement's „stock"** showed a dash after a refused confirm until the warehouse changed: its lines are asked about again.
- **Carried onto the sales forms of 5 January** (#1906, #1917, #1922), where the two disagreed without a conflict: a text that is no
  figure went with its row and „3,,50" was saved as 3; a price typed and not entered was lost by a click on a far line; a scanned
  code's line out of view did not get the cursor; a line drawn again took today's price when its list was opened; the price request
  for many lines read articles in a way master had dropped (#1872), a 500 each time. Tests: `e2e/long-document-forms.spec.ts`,
  `unit/typed-price-late-answer.test.ts`, `unit/rows-in-view.test.ts`.
- Tests: `e2e/long-document-checks.spec.ts` (a scanner, copying, a refused line, a kept sale, another customer), `e2e/movement-line-stock.spec.ts`.
