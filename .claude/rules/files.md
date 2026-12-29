---
paths:
  - "packages/api/src/files/**"
  - "packages/web/src/modules/files/**"
  - "packages/ocr-server/**"
  - "packages/services/src/biz/files/**"
  - "packages/services/src/biz/doc-import/**"
  - "packages/services/src/biz/backup/**"
  - "packages/services/src/biz/*storage*"
  - "packages/services/src/biz/file*"
  - "packages/api/src/controllers/file*"
  - "packages/api/src/controllers/backup*"
  - "packages/api/src/controllers/integrations*"
  - "scripts/backup*"
  - "scripts/configure-backup.ts"
---

# Rules and traps: Files, document import, storage and backups

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/files.md`](../../docs/history/files.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Stored file paths (FR-20.24, plan step P0b-8)

- **Every reader goes through `resolveStored(stored, orgId)`** (release N, #177), which takes either form,
  maps a legacy absolute path from a known root (this server's, `/app/uploads`, `UPLOAD_LEGACY_ROOTS`) onto
  this root, refuses `..`, drive letters and another org's tree, and returns the absolute path. ⚠
  `unit/stored-path.test.ts` fails on any file operation applied to a stored path directly.

- ⚠ **0003 reads the files**: run `bun run migrate` where the uploads volume is mounted (it refuses where the
  upload root is missing). It repoints a `File` row the inbox move left behind to its document, and LISTS rows
  with no bytes and no document, never deletes them.

- ⚠ **Once 0003 has run, roll back only to a release that has #177's readers.**

## Document Import (2026-08-21)

⚠ **Whether a document adds up is judged once, on the server** (`doc-import/arithmetic.ts`, #1530): each line,
the net, the VAT, the total, from what the commit would book. A mismatch keeps the document out of the
pre-selection and is named; it never stops a commit. Its allowances are what rounding alone can produce, and
`unit/doc-import-arithmetic.test.ts` holds them on 3000 correct invoices: widen one only with a case there. The
extraction has no field for a discount, a price with VAT or per hundred, transport or an advance: those come from the
document's own text (`arithmetic-text.ts`), and only a number at its PLACE explains a line (under its heading, after
its word, with its percent sign), never any number left on the row: the 10 of М10 hid misread prices. A document that
charges no VAT keeps a flag of its own (`noVat`), because its lines are stored with 20 %. The review shows a stock
document's `printedPrice`, never `unitCost`, which is our average cost. A stock document's price and value are costs:
every route that sends a review passes it through `reviewFor` (`cost-view.ts`) for who READS it: a job keeps the whole
(`jobAnswer`'s `view`), and `/ws/tasks` never carries a result. ⚠ A cost is left out, never sent as 0, and one ABSENT
in what comes back is filled in by the server (`withheld-costs.ts`: the kept analysis, else the article, else refused, goods that go out 0):
a screen that sends lines back leaves out the cost it was not sent (#1536). The movement form saves its lines itself
(`form-costs.ts`, #1562): from a role without costs a 0 is no cost either, and goods that come in at a cost nobody knows
are refused. So does Files → reconcile with `execute` (`costUnknown`, #1593); its preview answers. ⚠ Goods that come in never open an average at 0 in silence (#1571, `map-movement.ts#withArrivalCosts`):
what the document says, else the average, else the purchase price, else a warning that holds the document back from the
pre-selection. What it says is `line-cost.ts#lineCost`, never the printed „Цена" (it stands before the discount, may be with
VAT, per hundred or in leva): the value over the quantity, net, in the org's currency. A document that names no currency is in the org's, and the review says so; `exchangeRate` counts only where the currencies differ, in the ledger and the product group coverage too, and in a new document made of another (`config/document-rate`, #1587): older imports stored 1.95583 beside documents in euro. An article's price is in the org's currency, whatever its own `currency` says. A currency is believed only where the
text shows it too, and nothing dated from 2026-01-01 on is turned from leva (documents in euro print leva beside it); what is
not certain is marked, on a bill once for the whole of it. A value of 0 says „free" only beside a price. A bill's stock takes it in `resolvedUnitCost`; its lines keep the paper's price. ⚠ A bill's line the paper prints no price of is stored at 0 with `priceUnstated` (#1580), and its goods come in at the average, else the purchase price, else 0, which the review asks about (`invoicing.service#receiptCostOf`, `bill-costs.ts`): whatever writes a bill's lines carries the mark along, or the goods pull the average down. An edit of the received bill keeps the cost they came in at (`booked`): the average of today, asked again, moves with every save. The text is parsed once per document and a line reads only the rows that print its figures (1000
lines took 107 s): a new rule reads `figuresOf`, never `doc.rows`. Judging never throws: `unchecked`. A scan with no
total to compare is not pre-selected (`noTotal`): a misread line can still multiply. `DocFile.extractMethod`
says whether the text came from a scan; a document read before 2026-12-22 has none, and the review says so.
A charge explains a sum only from a row of at most two figures: a product named „Опаковка" is a row of the table. ⚠ Not
told apart, and passed: „оп. 100" beside a price that lost its decimal point reads as a real price per pack. A text row
over 1000 characters is read as empty, and `/doc-import/analyze` cuts a text at `MAX_TEXT`, as the Files app does.
The screens show `printedPrice` (the paper) and, where another is stored, that one beside it. A mapper writes its
warnings in English; `docWarningText.ts` says them in the reader's language, and `unit/doc-warning-text.test.ts`
fails for a warning without a row there.

⚠ **`store_operations` is the one docType that does not determine its own target** (2026-10-02).
„Складови операции" is a GENERIC report and its `Операция:` filter decides the meaning — and both
variants are live: `Доставки` (Тип на док. СТ) is a delivery, stock IN, a movement; **`Продажби`
(СР) is a day of till takings, stock OUT, a CASH SALE** — the same business document as a
`salesAnalysis` export in a different layout (`Име/Мярка/Количество/Цена/Стойност` vs
`Артикул/Количество/Стойност`). regal-pz sent three `Доставки` files in July; regal-sf exports its
register this way daily. So `targetForDocType` is refined by `targetForItem(declared, item)` AFTER
the sheet is parsed (`StoreOperationsResult.books`), the analyzed target is persisted and preferred
over the docType on read-back, and `typeOrder` sorts the export with the receipts or the sales
documents accordingly. `mapCashSaleExport` serves **both** layouts (its parameter asks for
`{rows}`, not a whole result) and the reference stays **`salesAnalysis:<date>`** whichever file
produced it — the key names the DAY, so a day arriving in both formats collides instead of double
booking, and the guard on every already-booked cash sale keeps working. An operation that is
neither is refused, not guessed: read as receipts a sales day invents stock, read as sales a
delivery dispatches stock that just arrived.

⚠ **Over the API, PlusMinus records which invoices moved no stock** (2026-11-02,
`map-plusminus-invoice.ts#plusminusStockSource`). A line on its `БЕЗСКЛАД` store moved nothing; its
`fromDocument` names what did: `pos:<day>-<n>` (comment `КБ <dd.mm.yyyy>/<UNP>`) is a till receipt,
and `СР:<n>` is a till ticket at regal-sf but a складова разписка at regal-pz. The importer issues
such an invoice with no dispatch and attaches a till sale's to its till day. The containment test
below is for what a PDF leaves us, and over the API it only warns.

⚠ **A till sale can ALSO be invoiced, and then the invoice must not dispatch** (2026-10-02). A
counter shop rings the sale on the till and prints a фактура when asked, so the day's till export
already carries it — booking the invoice's dispatch too takes the same goods out twice. regal-sf's
first day had 3 of 46 invoices like this (17 lines, two products driven negative); regal-pz had
0 of 44. **PlusMinus is the arbiter, not the documents**: `snapshot − LGR == invoice quantity` on
every affected line means it deducted once, so the till is the stock-mover. Repair = reverse via
`reverseInvoiceStockMovement` (restores the WAC layers, unlike a hand-rolled compensating entry)
then set `stockSource.marker`, which is what `movesNoStock` reads to stop a re-dispatch. Since
2026-10-28 that repair is a button: „Към касова продажба…" on the invoice attaches it to the day's
cash sale (FR-21 §11, see "Invoice for a cash sale").
`doc-import/till-overlap.ts` detects the containment at analyze time and **only warns** — the
message carries "VERIFY before committing", which is the `BLOCKING` pattern the Files review uses.
It must never suppress: containment is not proof (the till may simply have sold as much of every
article independently), the only reliable arbiter arrives with the next snapshot, and the errors
are asymmetric — a missed overlap shows up in tomorrow's reconciliation, a false hit silently
leaves stock in LGR that is no longer on the shelf and nothing catches it. It runs as a second pass
over the batch, because a day is uploaded whole and the till export's own mapping does not exist
until every document in the batch has been analyzed.
**Costing rule (#1602, 2026-12-23):** goods a разписка brings in come in at what it says they cost, and the average
follows by weight. A cost over 2 times the average or under half of it (`config/cost-jump`) is said in the review and
again in the import's answer (`CommitResult.warnings`); the document stays selected. ⚠ The average stays for a free
line, one without a cost, a КОРЕКЦИЯ, a deliveries export, and a cost that is not certain (VAT, currency, price ×
quantity ≠ value): that one waits as `statedCost` until a person takes it (`takeStatedCosts`). ⚠ Such a line is
`atAverage`, and `persistMovement` reads the average again: a document before it in the batch may have moved it.
⚠ A document taken back or replaced takes its goods out at the cost they came in at, never at the average:
`doc-delete` books a reversal (`reversalOf`), `doc-reconcile` a `return` with `atOwnCost`, in before out.
**New versions and removals (#1602):** `files/doc-versions.ts` compares a delivery's versions line by line of an article, by
the cost each line came in at, never one figure an article. ⚠ Goods booked at the average (`documentCost` not set: free, not
certain, every import before #1602) are compared by quantity; a cost the new version states for them waits for the same tick.
⚠ An article in layers or at a standard cost is compared by quantity alone. ⚠ Where a level is at 0 or below, before or after,
it has no value to work the average out of: an import keeps what it found on its line (`levelBefore`), and
`files/doc-average.ts` puts the average back, or works it out anew from there. It is a cost, and no answer carries it
(`redactMovementLine`). ⚠ Versions are compared in the store the goods were booked in; one that names another is not booked.
⚠ What a document booked is `committedIds` and
its reconciles' movements (`files/doc-booked.ts`); a removal takes back all of it or none, in one transaction. ⚠ A commit, a
reconcile and a removal run in `withDocClaim` (`files/doc-claim.ts`) on the row it hands them: a new writer of a document's
bookings takes the same claim, and calls `claim.hold(session)` in the transaction that books: a claim lapses after ten minutes.
**Pricing rule (2026-08-29, corrected 2026-08-31):** a разписка's `Цена` is the DELIVERY price and
`Прод. цена` is what we sell for. `Прод. цена` → `sellingPrice`, and a line without one leaves it
alone: filling it from `Цена` sets the price to what we paid (`scripts/receive-new-products.ts` still
did until 2026-11-02);
`Цена N` → the tier named `Цена N`, and only the N the document carries. `purchasePrice` and the
cost tiers (`Доставна цена`, `Цена на едро`, `Цена 0` — `PROTECTED_TIERS`) are **never written**
by an import; the cost tiers belong to the storeAvailability re-baseline, and `purchasePrice` to no
import at all (2026-11-15: it is „Цена 2" / 1.2, see Tag-Based Pricing). A NEW product is the
exception — nothing to protect: `Цена` opens its „Доставна цена" slot and its avgCost, and its
`purchasePrice` is „Цена 2" / 1.2 when the document carries a „Цена 2", `Цена` only when it does
not (`purchasePriceForNewProduct`). Two traps this closed:
the staged `priceTiers` array REPLACED the product's on commit and was built from a blank slate
(wiping every slot the document didn't carry — it now merges by name from the product's current
tiers), and `persistMovement` strips `purchasePrice` from any staged payload so a pre-rule
analysis can't reintroduce the old write.
**Idempotency** lives in `notes` (`stokrazp:` / `corr:` / `sklrazp:` / `sklisk:` /
`storeOperations:`) — the markers `check-doc-sequences` verifies. `StockMovement.reference`
carries the same document as a real field (`sklrazp_0000615698`), shown in the product ledger
after Invoice and searchable in the movements list; backfill via
`scripts/backfill-movement-reference.ts` (marker → DocFile → `INV-<10 digits>`, 772/813 on
regal-pz; the rest are genuinely document-less). Unmatched lines can't be booked, so the review step offers
inline product creation (SKU sequence continued, `buildTiers`/`repriceTiers` with tier-name
tags; new products land in „Общи" → re-run `assign-din-tags`).

**OCR sidecar** — `POST /draft` gained `profile` (`invoice` | `goods_receipt` | `stock_note`),
auto-detected from the header when omitted and echoed back in the response. Two new skills:
`draft-goods-receipt` (Кол / Цена / Цена 1..N columns + the КОРЕКЦИЯ signed variant) and
`draft-stock-note`. `validateExtraction(ext, profile)` is kind-aware — stock notes get
number/date/quantity checks instead of the VAT/totals ones. ⚠ The sidecar image must be
rebuilt for the new skills: `./scripts/deploy-prod.sh --ocr`. ⚠ The same for a change of the reader
(`extract.ts`, `scan-rules.ts`): a master has it with its next release, the cloud only with that image (#1529).

⚠ **A scan's ruled lines go before tesseract reads it, a figure's ink never** (`scan-rules.ts`, #1529). A 1 taken for
the side of a box made 1240.50 into 240.50: a wrong amount that looks right. Prove a change there on ink
(`unit/scan-rules.test.ts` draws text and rules as two layers), not on what tesseract reads of a few pages. What
it leaves as it is, on purpose: an underline and any line that belongs to no table, a line through figures
(a price struck out must not read as a price) with the table it is joined to, a table in which the tops of a row's figures touch
the rule above them or hang into it (a 7 without its bar is a 1: 7.00 x 10.00 = 70.00 read as 1.00 x 10.00 = 10.00; how deep they hang
cannot be told), a table in which a stroke may be a letter or a side (its row as tight as
its figures), a line one pixel thick on a soft scan. Known limits: a rule that is broken or
fades out along its way goes only where it is dark enough, so such a table may stay half ruled and read worse than before (of 220
such pages 7 lost more than three amounts, one of them 35; together they read better); figures that stand IN the rule below them lose their feet; one old-style 6 or 8 among many low
figures (Georgia, Corbel, Candara, Constantia) may lose its top. A scan can still hold a wrong figure: the person checks the draft.

⚠ **An imported line's `lineTotal` is GROSS** (2026-11-23, #598): `map-invoice.ts` stores the paper's net
line value plus its VAT, as every document LGR makes stores it; the net is `lineTotal − taxAmount`.
Migration `0023` converted the lines imported net before. The story is `docs/history/invoicing.md`.

**Prefixes are never hardcoded.** `services/biz/sequence-registry.ts` is the single table
behind `/invoicing/configuration/sequences` AND every allocation path
(`invoice-numbering.service`, order / internal-order / reservation / companion numbering).
`resolveDocPrefix(orgId, type, direction, variant)` returns the org's configured prefix;
`dedupe.ts` builds its "already imported?" patterns from it rather than from a literal `INV`.

⚠ **E2E gotchas** (both cost real time to find):
1. Playwright spawns its workers with `process.execPath`. Under `bunx` on a machine with no
   **Node** on PATH, every worker dies with `code=143` before the browser launches — for
   every spec in the package, not just the new one. Install Node, or run E2E on CI/mars.
2. A **spec** file cannot `import type` from `@playwright/test` under this setup (the build
   fails with an opaque `BuildMessage {}`); a **helper** module can. That is why no spec in
   this repo type-imports, and why the doc-import helpers live in `tests/helpers/doc-import.ts`.
3. **Vuetify `v-switch` has role `checkbox`, not `switch`** — it renders a plain
   `<input type="checkbox">` carrying an `aria-label`. `getByRole('switch')` matches nothing;
   use `getByLabel(/…/i)`. Same family as the v-select/combobox gotcha above.
4. **Ad-hoc Playwright scripts must run under `node`, not `bun`** — `chromium.launch()` under
   Bun hangs until the 180s launch timeout. The `bunx playwright test` runner is fine (it
   spawns its workers with `process.execPath` → Node); only direct driver use in a Bun script
   breaks.
5. The default `workers: 4` can overwhelm a dev laptop: a whole spec file failed with blank
   pages that all passed at `--workers=1`. Re-run serially before believing a mass failure.
6. **A v-select cannot be opened by clicking the combobox you found it with.**
   `getByRole('combobox', {name}).click()` resolves the real `<input>`, which is painted under
   its own `.v-field__input` wrapper — the click times out with "intercepts pointer events",
   naming the interceptor rather than the cause, so it reads like a flake. Find by role, click
   the wrapper: `tests/helpers/vuetify.ts#openSelect`. Its options live in a detached overlay
   at the end of `<body>` (never inside the card you scoped to) and a `multiple` select stays
   open after a choice — `chooseOption` handles both. And assert a select's value with
   `toHaveValue`, never `toHaveText`: an `<input>`'s text content is always `""`, so a
   `toHaveText` assertion passes against every value.
7. **`locator.isVisible({ timeout })` does not wait.** Playwright ignores the option and answers
   at once, so a guard on it skips its test, or drops its step, whenever the page is still
   rendering, and the run stays green. Use `tests/helpers/vuetify.ts#appears`. A green run says
   what it skipped and what only passed on a retry in its job summary
   (`e2e/scripts/night-summary.ts`): read it. #408 tracks the 94 conditional sites left.
8. **"Passed on its second try" is not "flaky" until it is counted.** A retry starts a fresh
   worker, which is slower, so a test that one runner loses every time still passes there. On
   2026-11-13 the night's one retried test failed 20 of 20 on the faster runner and passed 20 of
   20 on the other, at the same commit (`--repeat-each=20 --retries=0` on a runner of each host).
   A scheduled night with a retried test therefore opens the issue "Nightly e2e needed a retry"
   and names the test, and a red night's issue names its tests too (`e2e-nightly.yml`'s `report`
   job, fed by `e2e/scripts/night-findings.ts`).

⚠ **A history import changes nothing of the present** (#1321, `doc-import/history.ts`). `options.history` on
`/doc-import/commit`: no stock, no live counter (a sales document keeps its number, a till day is `<prefix>H-<year>-n`,
a bill `<prefix>H-<receipt number>`), no reprice. Every `H` head is outside the series' head pattern, so never
"tidy" one into the live series. A line's `unitCost` (the cost on the day) is kept only with `history` from a role
that sees costs (`withLineCostsOf`), and the schema never reads it back (`select: false`): a reader that needs it
asks for `+lines.unitCost` or aggregates. The scripts take `--history --before <first LGR day>`.
⚠ **An import is held to the right of each document, not of its page** (#1551, `doc-import/target-access.ts`). The page
is `targetRefusal`; what is saved is the document's `type` and `direction`, both from the body, and Files keeps a
supplier's bill under `sales_invoice`. So `commitDocuments` asks `itemRefusal` per item for both doors, and
`/doc-import/convert` asks `documentRefusal` of the draft. A route passes `user`, never `user.id`: a bare id is asked
nothing. Whatever else an item comes to name (an order and a stock note today) is asked in `itemRefusal`.
⚠ `mapped` is whatever the body says and Mongoose casts `{ _id: 'incoming' }` to `'incoming'` as it saves, so
`unreadableField` comes before the kind is read: a field a rule compares as a string is added there. A foreign id in a
`ref:` field is refused by the reference guard; a query by an id of the body (`linkFile`) filters by the org itself.
**What an import tells follows what the role reads**: the number of another document leaves only by way of
`mayRead` / `mayReadMovements`, and a role that may not read it is told that there is one, never "nothing found" (#1556:
`duplicate-view.ts` for an answer, `files/doc-audit-view.ts` for the list and the trail of Files). A route that answers a job by its id goes through
`background/job-answer.ts` (its own door's job types, and only who started it or an Administrator, else 404): ⚠ a new
job type is added to its door's list, or its screen polls a 404. A duplicate leaves through `duplicateFor` /
`duplicateResultFor`, without id or number for a role that does not read its kind.

⚠ **PlusMinus's own cost is NOT the cost** (2026-12-16): a store's `averagePrice` and its goods receipts value goods
its own way, 0.65–4× the accountant's cost of goods invoice by invoice, and a store's months read as losses where the
books read 40–52 %. So after a history import run `scripts/cost-history-from-books.ts --org <slug> --before <day>`
in the scripts pod (`doc-import/history-books-cost.ts`): an invoice takes its own books entry's cost (`-ФЕ <number>`,
Cr 304), a till day or an invoice the books lack its net × the month's books ratio; the imported cost only weighs the
lines. For the same reason the receipts are NOT imported as bills: the books' supplier invoices are the purchases.

## An import that is cut (FR-20.133, #1563)

- ⚠ **A document of an import is booked in one transaction**: a stock document's movements and their confirm
  (`persist-movement.ts#bookMovements`), an invoice's draft, stock source, file and conversion
  (`commit.ts#commitInvoice`, `persist.ts#convertDraftIn`). A write of its booking put before or after that
  transaction is a new gap: `import-cut.flow.test.ts` cuts every kind at each of its writes and compares the state after
  the second run with a run that was not cut. A new kind goes in its table.
- ⚠ **One import at a time has a document in hand** (`import-claim.ts`): a lease under the document's own key among the
  scheduler leases, renewed while it works, and held again in the transaction that books (`hold`). Whoever holds it is
  the only import there is, so a half it finds is nobody's. It lapses after two minutes, or at a master's next start.
- ⚠ **A till day is made in three steps** (`persist.ts`): the sale with its goods in one transaction, its number, its end.
  `leaseUntil` on the sale says that it is being made; the next import finishes it (`finishCashSale`). ⚠ Never write the
  sale before that transaction holds the claim, and never take it back after: an import that woke up late left the day
  twice, and one whose commit was answered by nobody moved its goods twice. A copy of the old register has no
  `completedAt` either and is whole: never read that field alone.
- ⚠ **Its CS number is drawn in the transaction that writes it on the sale** (`completeSale`), a short one of its own: the
  tills draw from the same counter. Drawn before it, a cut between the two is a gap in a legal series.
- ⚠ **What is half made is finished only where nobody can have meant it** (`standing.ts`): made more than two minutes ago,
  not saved since, nothing in the trail. Everything else is named with what is missing and where (`unfinished`), never
  "already booked"; a draft invoice is always named, since its issue draws a legal number. ⚠ And never the other way: where
  the goods have moved every way they go, or the invoice is issued, a draft beside it is no half, and the document is whole. An `unfinished` document does
  not mark its file `superseded`, except a draft that another file made.

## Two suppliers, one number (FR-20.133, #1700)

- ⚠ **A document received is looked for by its number and its supplier** (`doc-import/dedupe.ts#senders`), never by the number alone:
  bill, credit and debit note, delivery (`stokrazp:`). Notes of our own and what we issue go by the number. A new kind with a sender is
  added there. ⚠ Neither guess is safe, so what cannot be told is asked (`asksWhose`): refused, named, and never `superseded`. ⚠ Two
  company numbers are not two suppliers: a misread ЕИК makes a contact of its own. Names alike, or the same document, are asked.
- ⚠ **A person corrects a booked document's supplier or number, and its paper comes again**: one number and one total (a delivery: day
  and goods) are asked about, however sound both ЕИК are, and so is a number the document had before (`numberedBefore`, the trail).
- ⚠ **The advice names „Allow duplicates" only under `SUPPLIER_UNSURE`** (the paper names somebody else, nothing else is alike), never
  under `PAPER_UNSURE`: a second copy would be booked. What differs is said after it; a new word needs its row in `DIFFERS` (`docWarningText`).
- ⚠ **A stock marker no longer names one document, and its number begins longer ones**: read movements by it only through
  `movementsMarked` (whole, no limit) and leave out another supplier's, as a new version in Files does (`ownMovements`).
- ⚠ **A row of Files is compared with what it booked itself** (`committedIds`, `dedupe.ts#ownMovements`, #1713), never with everything that
  carries its number: another delivery's goods left the stock (10, another 7, then 12: -5 for +2). One nobody can tell from it is in the
  plan's `others`, not counted, and nothing is booked before a person says of each whose it is (`mine`, `theirs`).
- ⚠ **A person moved the booking of a row to another supplier, and a corrected scan comes** (#1714): asked (`OWN_UNSURE`), whatever its goods
  and total. That it was moved is what makes it a question (`movedSince`: `committedContactId`, and the trail). Never ask it of
  every other supplier in the row: Files keeps one row for a number, and two suppliers share numbers every day.
- ⚠ **A delivery entered by hand carries no mark of an import** (#1763): its number is read out of its reference or its note, as a person
  writes it (`written-number.ts`), and whichever comes second is asked about: the paper (`HAND_UNSURE`), or the receipt as it is confirmed
  (`hand-delivery.ts#bookedFromPaper`). ⚠ Never widen the reading without a case in `unit/written-number.test.ts` for what only looks
  alike, and count again (`import-everyday-questions`). A number of up to three digits needs the day or the goods beside it; whose it is,
  is judged by `senders` alone, so a paper whose supplier is not on file asks.
- ⚠ **A row of Files can name a movement it did not make** (`DocFile.handIds`, a part of `committedIds`): the file is kept with it. Whatever takes
  back what a row booked leaves those (`doc-delete`), and „let go" takes only the mark out of the note (`doc-keep.ts`), never the goods.
  Only a row of Files can be kept so: the import dialog has none, and leads to Files.
- ⚠ **A paper may have come in parts** (#1770): `handIds` is a list, and `sameBooking` compares the parts together, an article's lines summed. A person who
  answered of one part only is asked of the others by the plan of the difference (`doc-keep.ts#partsByHand`), and nothing is booked before that. What they said
  is no part stays with the row (`handApart`), so it is asked once. ⚠ Only a row that is kept with a receipt by hand asks so.
- ⚠ **Zeros before a sender's number are nothing** (`bareNumber`: 1001 is 0000001001); in a number of ours they are part of it, and it
  is never compared so. A received document's `invoiceNumber` may be of our own series: its sender's number is `reference`, and the
  other one says something only with the paper's total.
- ⚠ **Whatever issues a received draft asks again** (`persist.ts#convertDraftIn`, unless `looked`): its paper may be booked from
  another copy, and a taken number says only that somebody has it.

## Google Drive: one owned root folder (2026-09-09; split 2026-09-15)

⚠ The SECTION sits above the org. Backups and archives rotate on completely
different rules — 14 kept generations against a ten-year legal retention (ЗСч
чл. 12; payroll fifty) — and the split is what stops a prune, or a human tidying
the Drive, treating a fiscal year's only cold copy as an old backup.

The scope is `drive.file`: per-file access to what this app created. It cannot
read anything else in the account, and files a human drops into `LGR/` are
invisible to it. ⚠ That also means the document-import side of
`CloudStorageAdapter` can only ever list what the backup job itself uploaded.

The consent script takes the OAuth client from `.secrets/google-oauth-client.json`
(gitignored) unless `BACKUP_GOOGLE_DRIVE_CLIENT_ID`/`_SECRET` are already set, and
`--append-env` writes that pair next to the refresh token. ⚠ A refresh token is
bound to the client that issued it: sealing the token without its client leaves the
app refreshing with `GOOGLE_CLIENT_ID` and failing `invalid_client` on the first
nightly run. Requires the Drive API enabled on the client's project.

## Object storage: the tier Drive cannot be (2026-09-15, FR-13.58)

- `BACKUP_S3_OBJECT_LOCK_MODE=COMPLIANCE|GOVERNANCE` sends the retention headers.
  ⚠ Object Lock must be enabled **when the bucket is created**; most providers
  cannot add it afterwards, and COMPLIANCE retention cannot be shortened by anyone.

- Archives are never pruned from this tier, whatever `keep` says, and retention is
  skipped entirely under a lock (the delete would be refused anyway).

## One mail for one backup (2026-12-27, #1684)

- ⚠ **A run is tried again after a cut, so its mail has an id** (`backup-runner.service.ts#backupMailId`:
  `backup:<org>:<date>:<kind>:<claimKey>[:<forcedKey>]`), given to `sendEmail` as `outboxId`. Nothing that may differ on
  the second try belongs in it (the recipient, the bundle's checksum). `BackupRun.forcedKey` is new with each `force` and
  stays through a takeover: a forced run has a mail of its own, and one that is cut keeps it.
- ⚠ **Any scheduled job that mails gives an `outboxId` and an `orgId`.** On a master the outbox keeps one item per id; on
  lgrai.app `email.service.ts#sendOnce` keeps a `RelayReceipt` of the node `global`, written before the send. An item
  that failed for good is queued again under its id; a receipt goes when the provider refused the mail or was never
  reached. ⚠ A send cut or unanswered may have gone: it is not sent again (`uncertain`; the run says
  `emailed: false`, `mail_may_have_gone`).

## What no read shows is in a backup all the same (2026-12-29)

A bundle reads its rows with `bundledRows`, which names each `select: false` path of the model. ⚠ Never a plain
`find().lean()` for a bundle or for what is compared with one: it leaves those fields out in silence, and a Replace then
takes them from the live rows. A new `select: false` field fails `backup-hidden-fields.flow.test.ts` until it is listed
there; a secret's model stays out of a bundle (`bundleExclusion`). A bundle made before that day has none of them.

## The backup screen: the org's admin backs up, an operator restores (2026-11-15)

- ⚠ **A bundle holds no one-time code or token** (#1411 mend 3): an org's administrator downloads it, and an activation
  code in it let them prove a waiting member's address with a password of their own. `Code` (activation) and
  `OAuthHandoff` are operational (`backup-bundle.service.ts#OPERATIONAL_COLLECTIONS`, never bundled or restored);
  every invitation's code is withheld (`withoutInviteCodes`: a restored invitation admits nobody, the org invites
  again); the mail log's bodies lose their one-time links (`withoutMailedLinks`; a mail sent since logs none,
  `email.service.ts#withoutLink`). A new model holding a one-time secret is hashed and operational, or global;
  `backup-identities.flow.test.ts` (probe A) tries every 43-character string of a built bundle as a code. Both
  stand-ins are deterministic (`bundledRow`), because an org drop proves the bundle holds the live rows by comparing
  each live row as the bundle holds it (`org-drop.service.ts#planOrgDrop`): a random stand-in reads as a changed row.
- ⚠ **A bundle this server did not make restores no invitation** (#1411 mend 3, `restore-bounds.ts#UNTRUSTED_RESTORE_SKIPS`),
  nor its join records. After a total loss of the database every bundle is such a bundle (`BackupRun` and `RestoreRun`
  went with it): people prove their address by a reset, and the org invites again (`access.md`, #1411). Its inspection
  and report name the people it adds (count; addresses in `admits.addresses`, shown only to a system administrator)
  and the roles it adds (#1411 mend 4, `restore-bounds.ts#untrustedAdmits`).
- ⚠ **A restored invitation never takes the bundle's stand-in as its code** (#1411 mend 4, probe F): any restore,
  trusted or not, writes each with a fresh random code (`restore-bounds.ts#restoredInvites`; a live row keeps its own),
  `inviteDao.findByCode` refuses a `withheld-` code, and the administrator's list never shows one. A fresh code rather
  than a revoked row: the row's history, role and a server's join under it stay, read by `_id` and `proposalId`.

- **A role-holder restores too** (owner, 2026-12-13, FR-13.26 P2): `backup.restore`, owner-granted (`access.md`),
  admits to every §5.7 route beside the allow-list (`backup.controller#requireRestorer`), and `/runs` to pick a run.
  ⚠ Its restore is BOUNDED (`restore-bounds.ts`, `bounded: true`): an uploaded bundle re-seals, so its checksums say
  nothing of whose rows it holds; a role-holder's is refused for another org's bundle (remap or not), a row of another
  org, a section that is not an org's data, and writes no person. An operator's stays unbounded.
  Inside the org it writes business data only (2026-12-13): memberships, roles, invites, apps, every credential and the
  audit log stay as they are live (`BOUNDED_RESTORE_KEEPS`), skipped and named in one warning. ⚠ A new model with an
  `orgId` takes a side there or in `BOUNDED_RESTORE_DATA`, or `unit/restore-bounds-classes.test.ts` fails; when in
  doubt it is kept, and unclassified it is kept.
  On lgrai.app a file of their own is not theirs to restore: an uploaded backup is the platform administrator's, on
  request (`backup.controller#uploadsAreTheOperators`). ⚠ A route that names a bundle asks `isOwnBundle`, which judges
  the file (where it lies, and that this server recorded its bytes), never the `type` the request gives it.

- ⚠ Anyone can found an org and be its admin, so an org admin's create is bounded where an
  operator's is not: the `data` variant only (`full` answers 403), `offsite: false` and
  `mail: false` on the run, one at a time (409 `backup_running`) and `BACKUP_MANUAL_PER_DAY` (3)
  per org in 24 hours (429 `backup_daily_limit`). The count is over `claimKey` starting
  `manual-`, so a master's `pre-update-…` bundles and the nights are not in it.

- ⚠ **Why not off-site:** every destination counts its generations in ONE folder, so each press
  would push a night out of Drive. The row's empty `destinations` is what the screen shows as
  "no off-site copy".

- `pruneBundles` keeps the bundles a person asked for in a class of their own
  (`BACKUP_KEEP_MANUAL_PER_ORG`, 5). ⚠ `isManualBundle` reads the END of the filename
  (`…-<date>-manual-<variant>-<HHMMSS>.ndjson.zst`): the slug comes first and is the org's own
  text, so looking for `-manual-` anywhere would misfile an org named `acme-manual-co`.

- ⚠ **A restored row is the row that was backed up, what is empty in it too** (#1730): Mongoose's `castObject` leaves out every
  `null` and every empty nested object, and `restore-cast.ts#keepEmpty` puts them back (`unit/restore-keeps-empty.test.ts`).

- ⚠ **A restore reads its bundle in a process of its own, in pieces** (#1729, `bundle-rows.ts#openBundle` starts `bundle-reader.ts`), with
  a limit of memory (768 MiB, `ulimit -d`; on Windows and macOS a thread that looks) and of time (`restore-queue.ts#timeFor`). Past either it
  is ended, and the restore hears a `ReaderEndedError`. **Read, cast and rewrite a bundle's rows through `batches`, `whole`, `hashes`, `cast`
  and `remap` only**, which keep to both limits.
  - ⚠ `ulimit -d` counts what is reserved, not what is used. Unless `BUN_JSC_jitMemoryReservationSize` is small the engine has no room
    for its compiler and reads fifty times slower, in silence. **Measure a restore again when Bun is raised.**
  - ⚠ It gets no secret (`readerEnv`): a file it imports may read no config that production demands, and its stdout carries the frames.
  - ⚠ Long lists are cast in pieces (`castInPieces`), and long rows one at a time with a full collection after each: a cast's memory must
    not grow with the row. The safety copy's long rows are cast once before the first write (`rehearse`).
  - A server package has it as `app/bundle-reader.js` (`scripts/lib/server-package.ts`).
  - `whole` is for the people, the roles and the numbering, and refuses more than an organisation has.
  - ⚠ What a `RestoreRun` keeps goes through `restore-report.ts#asKept`, and a page reads runs by `shownRuns`: each text has a length.
- An inspection counts the invoices with a cost of their lines live and none in the bundle (`costsLacking`, #1773): said before a Replace.
- **One inspection or restore at a time in a server** (`restore-queue.ts`): the next waits, and its row says how many are `ahead`. One place
  for an organisation and one for a person; ten in all.
- ⚠ **The way back is opened before the first write** (`takeSafetyBundle`'s `copy`), so it needs no more room. The bundle's own rows take at
  most half of the free disk. An organisation keeps its newest five safety copies (`pruneSafety`), and
  five more that a restore which failed or stopped still needs.
- **An organisation keeps its newest three uploads for three days** (`backup-uploads.ts`), pruned by the next upload and by the nightly
  backup, with what a dead server left. An upload leaves the disk its
  reserve.
- ⚠ **An inspection or a restore outlives its connection** (255 s at lgrai.app, 30 s through an org's address): the page follows
  its `RestoreRun` to the end (`restore-follow.ts`), told from older ones by the ids it read before it asked, never by a clock.
- ⚠ **A way back that failed is `failed` with a `rollbackDetail`**, which nothing else leaves: the page and the history then name the
  safety copy (`restore-follow.ts#adviceFor`, `restore_way_back_failed`).
- ⚠ **A lost connection is not "nothing refused"** (`restore-insert.ts`): the driver throws the same `MongoBulkWriteError` for both, with
  no `writeErrors` for the first. Only a unique index's refusal is counted; anything else ends the restore (`putBack` is the way back).
- ⚠ **A `running` RestoreRun may be dead** (`restore-alive.ts`): the run writes `aliveAt` every 5 s, and one silent for 90 s is told as
  `stopped` (`asTold`), never written so: a server that was only cut off from the database finishes it, and the old one of a rollout
  still works. A second restore of an org is refused while one is alive (`assertOnlyRestore`).
