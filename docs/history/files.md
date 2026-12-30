# History: Files, document import, storage and backups

What was built in this area, release by release: stored file paths, document import (FR-12), Google Drive, object storage, the backup screen.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/files.md`](../../.claude/rules/files.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## A document that was removed can be entered again from its paper, once (2026-12-29, #1818)

**The requirement:** a stock document whose removal took its goods back **MUST** be booked again when its paper is imported again, once. Whatever else took the
earlier booking back, or replaced it, **MUST** be named to the person before anything is booked, and nothing **MUST** ever be booked twice.

- **Before.** The look for a stock document left out cancelled movements, not reversed ones: removed with "Undo bookings" and uploaded again, it was
  "already booked", the file became "replaced", its box could not be ticked, and the goods stayed out of stock. All five kinds of stock document.
- **How a paper meets its earlier booking, and what the import answers:**

| The earlier booking | Before | Now |
|---|---|---|
| reversed by the removal of its document | already booked | **booked** |
| the same, and the same goods in stock by another way, before the removal or after it: by hand, a bill, a correction, a count, or in parts | already booked | asked, all of them are named (`goodsByOther`) |
| the same, and the same goods by a paper of another number | already booked | booked, as any new paper |
| the same, and what the removal booked was taken back itself | already booked | in the way still: asked |
| reverted by hand in Movements | already booked, the file "replaced" | refused in its own words, the file stays in the list, "Allow duplicates" books it (`takenBack`) |
| reverted by hand, and entered by hand since with the number | already booked | asked whether that delivery is this one (#1763) |
| one side of a correction reverted by hand | already booked | the same, and the side that stands is named |
| stands: the document was removed without "Undo bookings", or was imported again since | already booked | the same |
| cancelled: a draft | booked | the same |
| of another supplier with the same number; entered by hand from the paper; corrected in a new version | #1700, #1763, #1602 | the same |

- **Each kind, removed and entered again** (`import-removed-and-again.flow`, by the page's requests), against the paper entered once:

| Kind | with "Undo bookings" | without |
|---|---|---|
| goods receipt, correction, stock note, issue note, day's deliveries | stock, average, balance equal; a movement number of its own | refused, all equal |
| till day | equal; a new number | refused, all equal |
| bill | booked, all equal: a void takes its goods out at their own cost (#1822) | refused, all equal |
| sales invoice | not booked: the voided one keeps its number. Said before the removal, and at the import; it was the database's own error | refused, all equal |

- **How far the look for the same goods goes.** From a week before the paper's day or its first booking, whichever is earlier, and no more than 90 days before the
  booking. A movement counts by what it brought of the paper's articles, as the paper says them now or as it was booked; parts that make up the paper to the piece are named alone. Else, others that brought at least half of its articles, in any quantity, are asked about too: a
  delivery that was short is entered by hand as it came. A count's line is the difference it found:
  after the removal any of it is enough, since the shelf was counted. What a voided document moved, and what a sale moved, is nobody's delivery.
- **A file that lost to a booking which was taken back since** can be ticked in the review. It is looked at as the review is read, so those from before are too. It
  is ticked by itself only where a removal took that booking back; where a person voided or changed it, the row says so (`replacedSince`).
- **A sales invoice whose number a voided one keeps** cannot be ticked, whether its file lost or is new, and the row says why.
- **A newer version that comes during a removal without "Undo bookings"** keeps the booking in its row, and the person reads that nothing was taken back.
- **The row of the upload** of a removed document whose file was damaged or gone leaves the place it named: the next paper of that name was opened by it. A
  damaged file goes to the trash as it is, where no other row names it.

## Three small points of the Files review (2026-12-29, #1828)

**The requirement:** a file that lost to a booking which was voided or changed since **MUST** be booked from the review only with "Allow duplicates", that
tick **MUST** be of one review only, and the look for a removed paper's goods **MUST** answer the same without reading the receipts of Files whole.

- **The review's header box ticks such a file with the rest**, and one press booked it. The page holds it back now, names it with what to tick, and sends the
  others. The ticks and the question are as they were. The server still books it on a plain request, as `import-removed-and-again.flow` says it must.
- **"Allow duplicates" stayed ticked** after an import, until the page was loaded again. Each review opens with it off.
- **`goodsByOther` read every receipt since the paper, and dropped those of Files in the code.** The query leaves them out. For 30 removed papers
  beside 10 000 receipts of 15 lines with the same article: 24.2 s and 28.1 s before, 1.7 s and 1.2 s after, on a developer's PC.

## A removal takes the document's own file, and what a stopped server left goes (2026-12-29, #1812)

**The requirement:** a removal **MUST** put the document's own file into the trash, told by the document and its checksum, whatever lies at its path by then.
What is not its own stays, and the person is told. A name of our own (`.<id>.part`) that a stopped server left **MUST NOT** be in a backup or a move, and
**MUST** go a day later where a row opens the same bytes under a real name; every other one stays.

- **Before.** A removal read the path as it began, gave back what was booked, and then moved whatever lay at that path. Another paper of that name uploaded in
  between went to the trash, and its row opened nothing: 14 of 250 forced tries. For a booked document the time between is as long as its voiding.
- **Now** (`files/doc-trash.ts`): the row is read again, its file is held and compared, and then the name in the trash, the document's row, the row of its
  upload, and only then the name it had. A server that ends in between leaves a document that opens its paper, or none. Two of one name removed in one
  millisecond by two servers are both in the trash. Getting one back is by the row of its upload (`/file/:id`), or by uploading it again.
- **A newer version that comes while the older one is taken back** stays, as a document that is not booked, and the person reads so in their language. Until now it
  went to the trash with the document. One that is on its way when the document goes is stored as a new document; it was refused with the database's error.
- **Two documents of equal bytes on one file**: a paper read into a day while the same paper was uploaded there. Removing one took the other's paper. The last
  one to write takes the next name now (`isShared`), and a name that another document has is not taken away (`leaveName`), so those from before are safe too.
- **An upload that sets a paper aside** waits a moment for the rows of a first upload that has its place already (`follow`): a server that ended just after
  left a row that opened nothing. A fifth of a second at the most, as that upload's own server can have ended.
- **The sweep** (`files/private-names.ts`), by the daily retention tick, only at the organisation's home and never while a restore, a move or an import works.
  What stays is logged once; `node_state` `private-names:<org>` holds the day of the last look and what stayed.
- **Shown.** Removals beside an upload, a reading, a newer version or another removal, one step at a time in random orders, on ext4: 2,000, and no row on wrong
  bytes. 1,112 more with a server ended at a random step: one upload's row of a removed paper named a place where it is no more; its bytes are in the trash.
  Two real processes, 700 tries on ext4 and 420 on Windows, and 193 with one of them killed: none.
- Proven by `one-name-two-papers.flow`, `private-names.flow` and `import-claims.flow`.

## A restore says what became of its files (2026-12-29, #1812)

- **The archive of a year** counted as good because it was on the disk. Damaged, or packed again without a paper, a merge did not bring the loose paper back,
  and the report counted no document as without its file. Now both look into it, once a restore (`backup-files.service.ts#papersOnce`): each paper that it
  holds whole is here, every other comes back loose, under a name of its own where another has its place. The document opens it, archived or not. An
  archive that does not read to its end counts as empty. A good archive that comes back beside a damaged one is the one asked from then on.
- **A Replace wrote a damaged file of the backup over a good one**, and the safety copy did not have the good one, as the backup's own checksum said that they
  are equal. A damaged one is only written where nothing stands. Those that stayed are counted and named (`filesDamaged`), in a merge too.
- **A Replace whose files stopped half way said "completed"**: 32 of 40 documents opened today's paper under last night's row. The run is `incomplete` now, with
  `filesStopped` (after how many of how many), and so is one whose files bundle was cut or did not read, and a merge. The rows stay: the page names the
  two ways on, the same backup again or the safety copy. `filesReplaced` counts those that were replaced, not those that would have been. The digest says it.
- **The page offers the safety copies** that are there (`GET /backup/safety-copies`), to who may restore. Choosing one is choosing a source: the inspection, the
  warnings, the typed name of a Replace and its refusals are the same. The copy that a failed restore was made from stays until a later one ended.
- **A re-seed asks for the room of the files it keeps** before it replaces a row; a move, before its files. Both name the first 50 in their record and in
  the organisation's audit log, where the count and the folder stood.
- Proven by `restore-adds-only.flow`, `reseed.flow` and e2e `backup.spec`.

## A merge only adds files, and a Replace keeps those it writes over (2026-12-29, #1804)

**The requirement** is FR-13.33's "A merge only adds files" in [`FR-13`](../fr/FR-13-backup-archive.md).

- **Before.** A merge left today's rows and wrote every file of the backup over today's. A document corrected since the backup opened last night's paper,
  and the corrected one was gone. A removed document that came back could name another's file. No restore has ever run on lgrai.app.
- **A merge** (`merge-places.ts`) asks for each file which rows are of its bytes. They have it: nothing is done, also when the document has moved to the
  folder of its day since, or its year is archived. It is missing: it is put where the row says today. Its place is taken, or what lies there is
  damaged: it gets the next free name, and its rows follow. No row is of these bytes: it comes back only to a place where nothing is and nothing else should be. A document
  whose newer file is gone does not get the older one; it is counted among those without a file.
- **Again after a cut** it does the same: a file under a name of its own that no row names yet is found by its bytes, and no second one is made.
- **A Replace** never kept the files it wrote over: the safety copy had rows only, and the way back left last night's papers under today's rows. They go
  into a files bundle beside the safety copy now, before the first is replaced. A failure puts them back, and so does a restore of the safety copy with its files.
- **A re-seed** from lgrai.app keeps the files that differ, as a move does, says how many in the organisation's trail, and gives them back when it is aborted.
- The count of documents without a file no longer counts those in a year's archive.
- **Not covered:** a document removed after its year was archived, whose year was unpacked and archived again since: the backup's archive has the paper, the one
  that stands has not. The row comes back and says so when it is opened.
- Proven by `restore-adds-only.flow` (through the page's requests, by a shop's administrator) and `reseed.flow`.

## Two papers with one name: each row opens its own (2026-12-29, #1797)

**The requirement:** two papers may have one name (`scan.pdf`, as a scanner calls them). Whatever is done with them, read, corrected, archived,
removed, one after the other or at the same moment, each row opens its own paper, and no paper is gone from the disk. One whose name is free is
stored as it always was: same folder, same name.

- **Before.** Two scans of one day, read as different types: the second one's file was renamed over the first one's, and both rows opened it. None of
  the 3,209 files of the live shops was so (read on 2026-12-29). A second upload at the same moment was refused with the database's own error.
- **The move into the folder of a day** (`moveToDateFolder`). The file gets a second name there, its own or the next that is free (`scan-2.pdf`), then the rows,
  and only then its first name goes. A server that ends in between leaves a row that opens its paper, and the next reading finds the
  second name by the file's number on the disk. One that an older release moved and never named is found by its bytes, where no other row names it.
- **At the same moment.** Two first uploads of one name: the second is the next version of the first, as it is a moment later. For all the rest there is one rule
  (`files/settle-file.ts`): who writes a path into a row, or takes a name from a file, holds the file by a name of their own meanwhile, and at the end
  looks whether the rows open it, until nothing is left to mend.
- **Why one rule** (2026-12-29, after the merge, before it was live). A test of two at one moment failed once in CI. An upload had put a paper aside, and wrote
  the rows that named its path a moment later; a reading had just written that path into a row again, so the document followed the first of two
  names and its upload's row the second. With a third paper of that name the document opened the *other* paper, every time in a test. The rows were moved by the
  path alone, and each look at the end was one more case. A row now follows only its own bytes (by the checksum), and the last one to write looks last,
  which holds in every order and between two processes.
- **A name is taken away under a name of our own** (`takeName`): between the look at a path and its removal another process could store its paper there, and lost
  the only name of it. Its file is looked at after the rename, and gets its name back.
- **The other places** use the same (`files/place-file.ts`): the archive of a year finds a paper by its checksum and document, never by day and name, and one that
  comes back does not go over a paper that took its name meanwhile; attachments under the time and their name (two of one millisecond were one file); the
  trash; the import of a replaced server's files.
- **A very long name** (some 114 to 125 Cyrillic letters, #1766): the time behind an earlier version's name made it longer than a Linux disk takes, and the
  correction was refused. The name is cut for it (`versionBase`), and the list of earlier versions looks for the same.
- Proven by `one-name-two-papers.flow`: each order that went wrong is a test, and the races ran some thousand times on ext4 and on Windows, two processes too.

## Stored file paths (FR-20.24, plan step P0b-8)

`File.storagePath` and `DocFile.currentPath` hold a path RELATIVE to `UPLOAD_DIR`: `<orgId>/…`, `/`
separators (`services/biz/files/stored-path.ts`). Rows written before release N+1 hold the absolute path the
process wrote (`/app/uploads/<orgId>/…`, or `uploads/<orgId>/…` relative to the cwd in dev), which points
nowhere on a server with another root; migration `0003-relative-file-paths` rewrites them.
- **Every reader goes through `resolveStored(stored, orgId)`** (release N, #177), which takes either form,
  maps a legacy absolute path from a known root (this server's, `/app/uploads`, `UPLOAD_LEGACY_ROOTS`) onto
  this root, refuses `..`, drive letters and another org's tree, and returns the absolute path. ⚠
  `unit/stored-path.test.ts` fails on any file operation applied to a stored path directly.
- **Every writer stores `toStored(absolutePath)`** (release N+1). `POST /org/:orgId/file` normalises a local
  path and refuses one outside the caller's org; a restore writes both fields in the relative form.
- **A `File` row follows its bytes** (#180): the OCR move out of `inbox/`, a re-upload's `versions/`, a
  deletion's `_deleted/`. A move that fails is logged, and both rows keep naming the bytes.
- ⚠ **0003 reads the files**: run `bun run migrate` where the uploads volume is mounted (it refuses where the
  upload root is missing). It repoints a `File` row the inbox move left behind to its document, and LISTS rows
  with no bytes and no document, never deletes them.
- ⚠ **Once 0003 has run, roll back only to a release that has #177's readers.**
- `File.sha256` is recorded at upload; migration `0002-file-sha256` backfills it from the bytes on disk
  (a file whose bytes are missing is left without one).

## Document Import (2026-08-21)

The standalone `/invoicing/bills/import` wizard is **gone** (route now redirects to `/bills`;
nav entry + `PAGE_REGISTRY` row + `bills.batchImport.*` i18n removed). Importing lives on the
list and detail pages of every surface that accepts documents:

- **List page → batch.** Import button next to Export on `SalesInvoicesView`,
  `PurchaseInvoicesView`, `CashSalesView` (all `ListScaffold #actions`) and `MovementsView`
  (hand-placed — that view predates `ListScaffold`).
- **Detail page → single.** An Import `FormAction` + bottom-bar button on `DocumentForm`
  (all six invoicing types) and `MovementFormView`. Visibility mirrors Save exactly. **No
  `DRF-` draft is created** — the user reviews a field-by-field diff and the accepted subset
  is merged into the open form, which they then save.

**Engine** — `packages/services/src/biz/doc-import/`:
`types` · `detect` (doc kind + direction) · `matching` (alias → exact → whitespace-tolerant →
AI-vs-candidates; batched `$in` queries, one regex per leftover) · `parse-text` (deterministic
raw-text fields) · `xlsx` (salesAnalysis / storeOperations parsers + sniffer) ·
`map-invoice` / `map-cash-sale` / `map-movement` (**mapping only, no writes**) ·
`dedupe` · `analyze` · `commit` · `persist` / `persist-movement` · `ocr-client`.
`api/src/invoicing/lib/bill-import.ts` is now a re-export shim.

**API** — `/org/:orgId/doc-import/`: `POST /extract` (multipart, PDF→sidecar or XLSX→parser,
`forceOcr`, 4-way concurrency, per-file timeouts) · `POST /analyze` → job (**persists
nothing**, contacts included since #484: a counterparty no contact matches rides on `mapped.newContact`
when `createMissingContact` asks for it, and a matched contact's empty ЕИК/address on `mapped.contactFill`.
`commitDocuments` writes both (`settleMappedContact`), matching the new one again first so a batch
makes one contact per customer. Only the legacy `/bills/import/draft` path still writes at mapping time,
`persistContacts`' default) · `GET /task/:taskId` (falls back to the `BackgroundTask` row when the in-memory
`taskStore` is gone) · `POST /commit` → job · `POST /convert`. Permission-gated
(`invoicing.write` / `inventory.write`). **`/bills/import/{extract,draft,convert}` stays
mounted and byte-compatible** — the five migration CLI skills drive it against the deployed API.

**Movements** — kind → type/side/sign: stokrazp `receipt`/to/+ · `2000 КОРЕКЦИЯ` splits into
`receipt`(+) + `adjustment`(−) so the sign rides on the type · sklrazp `transfer`/from/−
(destination untracked) · sklisk `adjustment`/from/− · storeOperations XLSX **`Операция: Доставки`
only** → `receipt`/to/+.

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
**Costing rule:** existing product → `unitCost = current avgCost` (confirm-time WAC recompute
is a no-op); new product → разписка `Цена` opens its avgCost.

**Since 2026-12-23 (#1602, the owner's decision) an import moves the average.** Goods a разписка brings in come in at
what it says they cost (`line-cost.ts#lineCost`), as on a receipt entered by hand. Until then the average of an article
that had one never followed the supplier's prices. What was built with it:
- A cost over 2 times the average or under half of it (`config/cost-jump`) is said with both figures before the booking
  and again in the import's answer; the document stays selected. A role without costs is told without a figure.
- ⚠ The average stays for a free
  line, one without a cost, a КОРЕКЦИЯ, a deliveries export, and a cost that is not
  certain: that one waits as `statedCost` until a person takes it (`takeStatedCosts`, a tick on the document).
- A line that keeps the average is `atAverage`, and the booking reads the average again: a document before it in the
  batch may have moved it, and the analysis's figure would pull it back.
- Files' removal booked an `adjustment` out at the average and posted no entry. With the average moved by the import
  that left the document's weight in it, and the receipt's entry in the ledger. It books a reversal now.
- A new version of a document compared quantities alone. A delivery's versions are compared line by line of an article now
  (`files/doc-versions.ts`): goods at a cost the new version no longer states go back at it, what it states comes in at it, in
  before out. One free line beside a misread one had made one cost of both, and the correction booked nothing.
  Goods booked at the average (free, not certain, and all before this release) are compared by quantity; a cost the version
  states for them is said, and taken by a person's tick (`POST /:id/reconcile?takeStatedCosts=true`).
- An article in layers or at a standard cost is compared by quantity alone, as before; another price is said and not booked.
  Its removal goes by an `adjustment`, as before, which posts no journal entry: the receipt's entry stands.
- A removal took back the first commit alone, or nothing where a newer version had been reconciled. It takes back all that
  the document booked (`files/doc-booked.ts`), in one transaction, and cancels a draft instead of mirroring it. The
  provenance guard holds for a version nobody reconciled.
- A reconcile books its movements and stamps the document in one transaction. A draft that one from before this left behind
  is cancelled by the next run and no longer counted as booked.
- Two people at one document at once booked it twice. A commit, a reconcile and a removal take one claim on it
  (`files/doc-claim.ts`, `DocFile.claimedUntil`, ten minutes); the other person is told until when, on the shop's
  clock. A reconcile and a removal check the claim in the transaction that books: one that lapsed books nothing. A server that
  stops gives its claims back at once (`graceful-stop.ts`). The import dialogs of the lists have no `DocFile` and no claim.
- An article at 0 or below has no value to take the document's out of: 0 at 0.40, 10 at a misread 20 and removed stayed at 20,
  and the next goods without a cost came in at it. The booking keeps what it found (`StockMovement.lines.levelBefore`), and
  a removal gives it back, unless another receipt with a cost came in since: then the average that one made stands. A new
  version is worked out anew from it (`files/doc-average.ts`). Booked before the field, or sold until no value is left of what
  remains: as it was, and the removal says that the average should be looked at.
- A new version that names another store booked its difference there, and the goods of the first left a store they never came
  into. It is not booked now, and says the way: remove the document, import it again. A name that matches no store (renamed
  since) is the store of the booking.
- A removal of 300 lines while the till sold one of their articles every 50 ms gave up after two minutes with the database's
  own words. `inTransaction` says it in ours (`TransactionContendedError`): nothing was booked.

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
rebuilt for the new skills: `./scripts/deploy-prod.sh --ocr`.

⚠ **An imported line's `lineTotal` is GROSS** (2026-11-23, #598): `map-invoice.ts` stores the paper's net
line value plus its VAT, as every document LGR makes stores it; the net is `lineTotal − taxAmount`.
Migration `0023` converted the lines imported net before. The story is `docs/history/invoicing.md`.

**Prefixes are never hardcoded.** `services/biz/sequence-registry.ts` is the single table
behind `/invoicing/configuration/sequences` AND every allocation path
(`invoice-numbering.service`, order / internal-order / reservation / companion numbering).
`resolveDocPrefix(orgId, type, direction, variant)` returns the org's configured prefix;
`dedupe.ts` builds its "already imported?" patterns from it rather than from a literal `INV`.

**Fixed along the way:** the bill form's required "Supplier Invoice #" bound to
`supplierInvoiceNumber`, which the model and controller schema don't have — it now also
emits `reference` (where it actually persists, and what the Bills list renders) · movement
type `shipment` → `dispatch` (the backend enum) and `completed` added to the status filter ·
`priceTiers` truncated to 10 in the GR paths while the model allows 13 (`MAX_PRICE_TIERS`).

**Tests:** `packages/tests/src/integration/doc-import.flow.test.ts` (23),
`unit/doc-import-xlsx.test.ts` (8), `e2e/tests/doc-import.spec.ts` +
`e2e/scripts/ocr-stub.ts` (a `Bun.serve` stand-in so E2E needs no Claude token).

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

## An import that is cut (2026-12-27, FR-20.133, #1563)

An import books its documents one after the other, and each took several writes. A stop between two of them left a draft
whose goods never moved, an invoice issued with its goods on the shelf, or a till day marked paid with neither goods nor
number; started again, the import refused it as "already booked".

**The requirement (FR-20.133):** an import that is cut anywhere and started again leaves each document whole and once: its goods
moved once, one number, one journal entry where one is owed. Two imports of a document at one moment book it once. What a person did
with it since stands. A half of an earlier version is finished, or named with what is missing and where it is.

- A file of Files whose document was booked and that was not stamped before the stop is stamped by the next commit
  (`doc-pipeline.service.ts#ownBooking`): the file names the document in the transaction that books it.
- A conversion that throws leaves the document as it was, a draft or nothing. Before, it stood as issued with no goods moved.
- The lab found the worst of them (B47): an invoice stood as `sent` with its goods on the shelf, and no later import healed it. One
  that an earlier version left so is known by three things: it was imported, its trail is empty (the import wrote its entry last),
  and no movement of it stands for a warehouse it should. It is named and not healed: a person may have moved the goods by hand since.
- The first version wrote a till day's sale before anything held the claim, and took it back where its goods failed. An import that
  stood still for two minutes at that write then left the day twice, and one whose commit was stored and never answered took back a
  sale whose goods had left. Both are gone with the sale in the transaction of its goods: nothing is taken back any more.
- A cut between the draw of a till day's number and its write lost the number, before this change too: a gap in CS, which the
  daily digest shows only between two numbers of one day. The number is now drawn in the write.
- Named, not mended: a till day whose goods a person moved by hand after the cut is finished, and its goods leave again (nothing
  on the sale can tell; the review says that the import finishes it). An invoice voided and imported again still meets its own number.
- Opening stock is not in it (#1302).
- Two of the review's three wrong answers were mended with #1700 (N1, N3): a movement a person booked by hand covers the
  import's draft only with the same goods, and a side cancelled in an earlier try says nothing of the side a later one booked.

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

## Google Drive: one owned root folder (2026-09-09; split 2026-09-15)

> Operator guide — which env vars, where they live on prod, and what happens each night:
> **`docs/guides/google-drive-backup.md`**.

The off-site backup destination (FR-13.48–13.59) writes to exactly one folder in
the connected Drive and nothing beside it:

    LGR/Backups/<org slug>/<kind>/lgr-<slug>-<kind>-<date>.ndjson.zst.sealed
    LGR/Archive/<org slug>/<fiscal year>/lgr-archive-<year>-<its id>.ndjson.zst.sealed

⚠ The SECTION sits above the org. Backups and archives rotate on completely
different rules — 14 kept generations against a ten-year legal retention (ЗСч
чл. 12; payroll fifty) — and the split is what stops a prune, or a human tidying
the Drive, treating a fiscal year's only cold copy as an old backup.

`BACKUP_GOOGLE_DRIVE_FOLDER` renames the root; it must be a **single folder
name**. Empty, `/`, or a value containing `/` used to resolve to My Drive root —
`driveRootFolder()` (backup-destinations.service.ts) and `ensureFolder()`
(cloud-storage.service.ts) both refuse it now, so a misconfiguration fails the
destination instead of scattering sealed bundles across the account.

The scope is `drive.file`: per-file access to what this app created. It cannot
read anything else in the account, and files a human drops into `LGR/` are
invisible to it. ⚠ That also means the document-import side of
`CloudStorageAdapter` can only ever list what the backup job itself uploaded.

Connecting it (run where there is a browser, as a **dedicated** Google account):

```bash
bun --env-file=.env scripts/google-drive-consent.ts --append-env .env   # token + client pair
bun --env-file=.env scripts/backup-drive-smoke.ts                       # prove the real Drive
```

The consent script takes the OAuth client from `.secrets/google-oauth-client.json`
(gitignored) unless `BACKUP_GOOGLE_DRIVE_CLIENT_ID`/`_SECRET` are already set, and
`--append-env` writes that pair next to the refresh token. ⚠ A refresh token is
bound to the client that issued it: sealing the token without its client leaves the
app refreshing with `GOOGLE_CLIENT_ID` and failing `invalid_client` on the first
nightly run. Requires the Drive API enabled on the client's project.

## Object storage: the tier Drive cannot be (2026-09-15, FR-13.58)

Drive has **no object-lock** — the credential that writes can also delete — and the
artifact that has to survive a leaked token is the ten-year archive, not last
night's bundle. `backup/s3-client.ts` is a hand-rolled SigV4 client over `fetch`
(no SDK, four operations) against any S3-compatible endpoint (B2, R2, Hetzner,
MinIO, AWS), and `pushBundleToS3` seals with the same key the Drive push uses.

- `BACKUP_S3_SCOPE` defaults to **`archive`**: the yearly cold tier only. `all`
  also ships every nightly bundle — into a bucket whose objects are retained and
  cannot be deleted until their lock expires, which is a bill, not a policy.
- `BACKUP_S3_OBJECT_LOCK_MODE=COMPLIANCE|GOVERNANCE` sends the retention headers.
  ⚠ Object Lock must be enabled **when the bucket is created**; most providers
  cannot add it afterwards, and COMPLIANCE retention cannot be shortened by anyone.
- Archives are never pruned from this tier, whatever `keep` says, and retention is
  skipped entirely under a lock (the delete would be refused anyway).
- Nothing uploads without `BACKUP_ENCRYPTION_PUBLIC_KEY`, same rule as Drive.
- Prove a real bucket with `bun --env-file=.env scripts/backup-s3-smoke.ts`
  (`--prove-lock` writes one undeletable object and watches the delete be refused).
  The unit tests stub `fetch` and cannot prove a signature a real S3 accepts.

## The backup screen: the org's admin backs up, an operator restores (2026-11-15)

`/admin/backup` is in every org admin's navigation, and "Create backup now" (`POST /create`) is
theirs, like `/run`, the list, verify and download (`backup.controller.ts#guard`). Restoring,
uploading a bundle and the restore history stay on `BACKUP_SYS_ADMINS` (`requireSysAdmin`).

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
- `GET /task/:taskId` answers about a `backup-create` task of the org and no other job.
- `/access` says `{ sysAdmin, configured, create, createPerDay? }`; the screen and the nav are
  presentation, and the refusals carry a `code` the screen translates (`backup.errors.*`).

## One mail for one backup (2026-12-27, #1684)

A backup makes its bundle, sends its mail and only then notes that the day is done. A server stopped between the last two
made the backup again after its hour, as it should, and sent the mail again, on a master under a new random outbox id.
Found by the review of the lab lane `jobs-cut-ubuntu` (#1278).

- The mail has the id of its backup (`backupMailId`: organisation, day, kind, claim, and for a forced run its
  `BackupRun.forcedKey`), so a second try queues nothing. One lgrai.app refused for good is queued again under that id.
- lgrai.app sends its own mail directly and had no memory of it at all: neither the backup's nor the daily digest's,
  whose id only a master read. `email.service.ts#sendOnce` now keeps the relay's receipt for them too (`RelayReceipt`,
  node `global`). SendGrid cannot be asked whether it took a mail, so a send that was cut or never answered is not
  repeated: the bundle is there, and the run says `mail_may_have_gone`.
- The other mails of scheduled jobs were read: the licence's grace mail (each address recorded in its claim before the
  send), a relayed mail (outbox id and receipt) and an invitation (its row, by the proposal's id) do not go twice when
  their job is cut. There are no others.

## Two suppliers, one number (2026-12-27, FR-20.133, #1700)

The import looked for a document by its number and never asked whose it was. Supplier A's bill 1001 in the system, B's bill 1001
was answered "already issued" with A's number, and B's file in Files was marked as replaced and left the list: B's bill was neither
booked nor seen again. A delivery received had the same fault by its marker.

**The requirement (FR-20.133):** a document received is never answered with another supplier's; where the two suppliers cannot be told
apart a person is asked, and the file stays in the list until its document is booked.

- The same supplier: one contact, or one ЕИК or VAT number on both, so a contact entered twice is one. Another: names that
  differ, where a contact or a number says who sent the paper. Asked: no supplier read, a name alone, a
  contact found by a part of its name, the same name under another number (a misread digit) or none, and a paper of the same total.
- A delivery mostly names no supplier on file (in both shops' bookings, most of them), and would be asked about at every re-export. The
  same goods of the same day under the same number are therefore the same paper.
- The first bill of a number is `BILL-<its number>`. The second met the unique key and could not be issued; it takes the next number
  of our bills, as one keyed by hand does, and its supplier's number stands in `reference`. So does a bill imported again after a void.
- A marker was found inside a longer one: number 100 in 1001. It is compared whole.
- **After its review:**
  - Two contacts with a company number each were two suppliers, always. A misread ЕИК makes a contact of its own, so the same paper read
    right was booked again. Two names alike are asked about now, and so is the same document under two names, unless both are contacts
    whose ЕИК is sound by its last digit.
  - A draft received took our next number whenever its own was taken, by whomever, so a second copy of a booked paper was issued. It is looked
    for before it is issued, also against a bill keyed by hand; only another supplier's document, or a number of our own series, lets it pass.
  - A delivery uploaded again with other quantities, its supplier not on file, was asked about, and the advice would have booked it twice. The
    row in Files says what it booked, and that is its own. Not where the new version names another supplier.
  - The search read the first 200 movements that begin with the number: delivery 30 was behind 3000619… and was booked twice. It has no
    limit and goes by an index (`{ orgId, notes }`; bills by `{ orgId, reference }`). A new version's comparison took them all as its own.
  - 1001 and 0000001001 of one supplier are one number, asked about where the supplier is not known. A letter or a suffix makes
    another. Numbers of our own (what we issue, the stock notes) are compared as they are written, as before. In a continuous series our own bill
    number looks like a supplier's: it no longer answers for a bill that keeps its supplier's number.
  - The question says what differs, and names „Allow duplicates" only where the paper names somebody else and nothing else is alike.
- **After its second review:** a person corrected the supplier or the number of a booked document, and the same paper, imported again, was
  booked a second time with nobody told. Both are asked about now, also as a new scan in its own row of Files:
  - Its supplier: two contacts were two suppliers wherever both ЕИК were sound, also with the same total (a delivery: the same day and
    goods). The price, accepted: two real suppliers with one number and one total are asked about too.
  - Its number: found by the number we gave it (`BILL-1001`) and by the trail of a person's edits, which has the number it had before; each only
    with the paper's total. A copy of an org has no trail, so there only the number we gave says it. A delivery's number cannot be changed.
- Production had lost none (read 2026-12-27): neither shop had imported a bill yet, they key them by hand.
- Named, not mended: Files keeps one row for a type and number, taken from the file's name, so a second supplier's file of the same
  name is stored as a new version of the first one's. Its document is booked; the row then names that one.

- ⚠ **A document received is looked for by its number and its supplier** (`doc-import/dedupe.ts#senders`), never by the number alone:
  bill, credit and debit note, delivery (`stokrazp:`). Notes of our own and what we issue go by the number. A new kind with a sender is
  added there. ⚠ Neither guess is safe, so what cannot be told is asked (`asksWhose`): refused, named, and never `superseded`.
- ⚠ **A stock marker no longer names one document, and its number begins longer ones**: read movements by it only through
  `movementsMarked` and leave out another supplier's, as a new version in Files does (`ownMovements`).

## A row of Files and its own booking (2026-12-28, FR-20.133, #1713, #1714)

Both shops take their deliveries from Files, and two faults put wrong goods in stock; both were found in the second review of #1702.

**The requirement (FR-20.133):** a changed document in Files is compared with what its own row booked and with nothing else; what cannot be told
apart is named, and a person decides before anything is booked. A booking that a person moved to another supplier is asked about before
its paper is booked again.

- **#1713.** The plan of a changed delivery read every movement of its number that was not certainly another supplier's. Most deliveries
  name no supplier, so with 10 booked and another 7 of the number, a new version of 12 planned -5: carried out, the other delivery's
  goods left the stock. The plan is +2 now, and names the other movement with its date, supplier and quantity. Said to be this
  document's, it counts, joins the row's `committedIds` and is not asked about again.
- Not asked about, since there is nothing to tell: another supplier's for certain, what another row of Files booked, a draft, goods taken
  back. What earlier reconciles of the row booked is its own, as before.
- A row that says nothing of what it booked (no `committedIds`, but a marker): the one movement of its number is its own, as it always was; of
  several, the plan says that the file does not say which, and a person chooses.
- **#1714.** Booked from supplier A, moved to B by a person, then a corrected scan of the same paper from A, with other goods or another
  total: it read as another supplier's, and was booked on top. The row keeps the supplier its booking named (`DocFile.committedContactId`);
  for a row stamped before that, the trail says it. The question names the booking that stands in the row, also where another document of
  A's has the number. A bill whose number and total were both corrected is found by its row too.
- Counted on made-up deliveries before and after (`import-everyday-questions.flow.test.ts`): a first delivery, the same paper twice, a
  corrected scan of an unmoved booking, a delivery in two papers, a number two suppliers on file share: 0 questions before, 0 after.
- An org's copy has no rows of Files, so nothing of this asks there.

- ⚠ **A row of Files is compared with what it booked itself** (`committedIds`, `dedupe.ts#ownMovements`, #1713), never with everything that
  carries its number: another delivery's goods left the stock (10, another 7, then 12: -5 for +2). One nobody can tell from it is in the
  plan's `others`, not counted, and nothing is booked before a person says of each whose it is (`mine`, `theirs`).
- ⚠ **A person moved the booking of a row to another supplier, and a corrected scan comes** (#1714): asked (`OWN_UNSURE`), whatever its goods
  and total. That it was moved is what makes it a question (`movedSince`: `committedContactId`, and the trail). Never ask it of
  every other supplier in the row: Files keeps one row for a number, and two suppliers share numbers every day.

## What a restore wrote of an empty field (2026-12-28, #1730)

- A restored row was written without what was empty in it: each `null` (any field of any model), and each object of the schema with nothing
  in it, in eleven models (a desktop's `os` and its presence, an employee's `salary`, a contract's `experienceAtStart` and `termination`, an
  invoice's `importedFrom`, `recurringConfig` and `issue.tender`, a till sale's `fiscal`, a payroll run's and a payslip's `period` and totals,
  a product's `dimensions`, a tax return's `period`, `rowCounts`, `ack` and `declarant.vies`, a warehouse's `address`, a VAT register row's
  `source`). Nothing a person reads was lost, but the row was no longer the one it came from: the books' proof said `not_the_same`, and no
  import mends that. Now it is written as it was (`restore-cast.ts#keepEmpty`); the proof is unchanged and still sees a source that is gone.
- A row restored before this keeps what it lost: only a new restore of the same backup brings it back.

## A backup written in pieces (2026-12-29, FR-13.13, #1744)

- **How it is made.** The rows go to a file beside the bundle first, lightly compressed, since the bundle's header says each section's count and
  checksum; then the header and the rows are packed at the level they always were. The files go in one after the other, one over 8 MiB in
  pieces: it is read twice, for its checksum and for its content, and a file that changes in between fails the backup in words. The nightly
  backup, one a person asks for and the safety copy of a restore are all made so.
- **What it unpacks to is what it was**, to the byte, so a server of 0.1.17 reads it, and a backup made before is read as before.
- **It has its name once it is whole** (`whole-file.ts`): until then it is `.<id>.part`. A run that is cut leaves no file that looks whole. One
  whose server ended is told as failed an hour after its start (`toldRuns`), and what it left goes with a later backup.
- Measured in a container of 2 GiB with one processor, `/api/health` asked ten times a second all the while. The memory is the server's own,
  without what the kernel keeps of files:

  | made-up shop | before | now |
  |---|---|---|
  | 324 MiB, 243,973 rows | 274 s, 1243 MiB | 306 s, 326 MiB |
  | the same, beside a restore | 358 s, 1621 MiB | 374 s, 495 MiB |
  | 2000 files, 196 MiB | 154 s, 310 MiB | 155 s, 284 MiB |
  | 2001 files, 596 MiB, one of 400 MiB | ended by the limit of 2 GiB | 601 s, 312 MiB |

  The slowest answer meanwhile took 265 ms (before: 487 ms).

## A large bundle uploaded, and a restore on a cut connection (2026-12-29, FR-13.30, #1729)

- **The upload** is written to the disk as it comes (`form-file.ts`), at most 127 MiB, what any form may be. Without a session or the
  right nothing of it is read. A file over the limit is refused by the page before it is sent, and by the server in words. One that did
  not come whole leaves nothing. An organisation sends one at a time, and keeps its newest three for three days.
- **What stands before it:** lgrai.app's front nginx takes 50 MB (`client_max_body_size`, roomler/lgr-deploy `scripts/setup-nginx.sh`, both
  servers); its 413 is said in words. A master's own front, the tunnel and the desktop pass a body on as it comes, with no limit of their
  own.
- **A restore reads its backup in a process of its own, in pieces, with a limit of memory (768 MiB) and time.** Past either it says so in
  words, and goes back. A bundle over 4 GiB or 3 million records unpacked, and a record larger than the database stores, are refused. Long
  lists are cast 500 at a time (`restore-cast.ts#castInPieces`).
- Measured in a container of 2 GiB with one processor (Bun 1.4.4), `/api/health` asked ten times a second all the while, both processes together:

  | made-up shop | inspected | replaced | at most |
  |---|---|---|---|
  | 312 MiB, 196,148 rows | 36 to 50 s | 132 to 135 s | 717 MiB |
  | 222 MiB, 143,012 rows | 27 to 43 s | 77 to 102 s | 758 MiB |

  The slowest answer meanwhile took 173 ms.
- One inspection or restore works at a time in a server, and the page says how many are before it. The safety copy is opened, read and
  tried before the first write, and compressed at level 3, since a person waits for it; the newest five are kept.
- The upload, the inspection and the restore may take 255 s (`allowLongRequest`, the most Bun takes). Where the connection is cut all the
  same, the page says that the server works on, follows the run and shows how it ended.
- A run says every 5 s that it is alive. Silent for 90 s it is told as `stopped`, and the page says that it stopped half way, names the
  safety copy and says to restore again (or, where nothing was written yet, that nothing was changed).
- A restore says "completed" where each row was written or refused by a unique index; else it goes back. The way back waits up to five
  minutes for the database. Where it fails as well, the page says so and names the safety copy, and so does the history until a later
  restore completes (`restore_way_back_failed`).
- A second restore of an organisation is refused in words while the first is alive.
- Before a Replace the page says how many invoices have a cost of their lines here and none in the backup (`costsLacking`, #1773): a backup
  made before 2026-12-29 holds none, and a Replace takes it from the live rows.

## The logo, the files beside a backup, and who waits (2026-12-29, FR-13.30, #1744)

- **The logo** came back from a restore as the text of its bytes, so no picture showed. A bundle's line holds bytes as base64, and the cast
  took that text as it stood. `restore-cast.ts#withBytes` reads it back into bytes first. The backups were right all along: one made before
  restores the logo too. `OrgLogo.data` is the only field of bytes a bundle carries, and `unit/restore-keeps-bytes.test.ts` lists them.
  An organisation whose logo a restore brought back before this restores it again, or uploads it anew.
- **A files bundle uploaded beside its backup** is found (`backup-uploads.ts#filesBundlesOf`): an upload's name begins with the time it
  came, so the two never had one name. They are matched by the name without it, whichever came first; of two the newest is read. The page
  says that a backup with its files is two files, keeps the chosen backup when the second comes, and ticks the files.
- Such a file is a person's own: it must be of the backup's organisation, none of its files may pass 128 MiB as a line, and it may take half
  of the free disk. Without the right to act for the whole server it adds the files that are missing and changes none.
- **Before a restore starts** the page says that nobody may work in the organisation until it has ended: what is sold or entered meanwhile
  is lost in a Replace, and in a restore that goes back. The organisation is not closed for that time.

## The files come back in pieces, and a night counts once (2026-12-29, FR-13.14, FR-13.30, #1744)

- **A restore of the files** held each one whole, so a backup with a file of 400 MB, which can be made since the day before, ended the server
  that restored it. Now the content goes to the disk as it is unpacked, into a file with no name of its own, which gets its name once it is
  whole. A restore that is cut leaves each file as it was or as it is to be, and the next one ends it. The limit of 96 MiB for a file of an
  uploaded bundle is gone with its reason. The moves to a server read their files the same way.
- Measured in production's image, 2 GiB and one processor, while another organisation sold at its till. The memory is the server's own:

  | a file of | before | now | the slowest sale |
  |---|---|---|---|
  | 400 MB | ended by the limit of 2 GiB | 19 s, 342 MiB | 0.3 s |
  | 1 GB | ended by the limit of 2 GiB | 41 to 57 s, 345 MiB | 1.1 to 1.7 s, once 4.3 s |

  No sale was refused. A server ended with 401 MB of the 1 GB written left no file of that name; the next restore brought all of them back.
  To flush the large file every 32 MiB, and not at its end alone, made the slowest sale no faster (four runs of each), so it is not done.
- **Room on the disk** is asked before the rows are written: what the files grow by and the largest once more, with 1 GiB left for the database
  (of a small disk half of what is free). Where there is none, nothing is changed.
- **Retention** counted files: a night with its files was two of the 14, so a shop's own server, which always packs them, kept 7 nights.
  Now it counts nights, 14 of 14, and a backup's two files stay and go together. ⚠ A shop's own server needs twice the room for its backups
  that it took. A backup before an update took a night's place and takes none now. On lgrai.app the nights have no files, and as many stay
  as before.
- **A files bundle that was cut** was told as "named a path outside this org", or not at all where the cut fell between two files. It is told as
  cut, in the page's language, with how many files came back.
- **Both files of a backup** can be downloaded, the one with the files by an Administrator who may restore.
- **The digest** went on saying "still running" of a backup whose server had ended; it says so now, as the page does. What such a run left on
  the disk goes before the next one begins, once it is an hour old, so a disk with little room does not fail every night after it.

## On a small disk the update goes through too, and no night goes for nothing (2026-12-29, FR-13.14, FR-20.20, #1799)

On a disk that had settled at the 2 GiB that stay free the nights went on and the update did not: the new version was unpacked first, its 0.6 GB came
out of those 2 GiB, and the backup before the switch, of 3 MB, was refused. Each try downloaded the version again.

- **The room is asked for before the download**: the version unpacked and its backup. While a server is updated 1 GiB stays free instead of
  2, since what was counted for a month of days is not needed for an hour; so an update of 250 MB fits on a settled disk and costs no
  night. Where it does not, old nights give way, and where they cannot give it nothing is downloaded or removed.
- **What was unpacked for an update that was not made goes at once**, and so does half a download. The versions kept for the way back stay.
- **No night goes for nothing.** Within a few MB of the floor a small organisation lost eleven nights of 0.1 MB for 4 MB of looking ahead, and the
  backup failed all the same; on a disk with snapshots, where removed room does not come free, fourteen became three in one run. Now none goes
  where all of them cannot give what is needed, and after one that gave nothing no other.
- **The words say how much to free**, on the page, This server, in the mail and where a restore or an upload is refused. "1.5 GB are free, and 2 GB of
  that stay for the database" was no sentence.
- The second drive makes room as the first does, and a copy that failed leaves no half file there. A quota that is reached is told as no room.
- Left: the supervisor's own alarm on a small disk (`disk_low`, under 10 GiB). Its floor bounds the oplog's growth, which the thirty days of history depend on.

## A backup leaves the database its room (2026-12-29, FR-13.14, #1790)

On a shop's own server the backups fill the disk the database writes to. Fourteen nights with their files, on a disk with room for twelve: the
thirteenth failed, and so did every one after it, with a few MB left for the database, which stops when it finds none.

- **2 GiB stay free** (a tenth of a disk under 20 GiB, the least a server is installed on). The database needs 0.3 GiB for the journal files it
  makes ahead, up to 0.5 GiB between two checkpoints, and refuses to build an index with less than 0.5 GiB free; the rest is about a
  month of a shop's days (some 20 MB each with their history), in which a person who reads the digest can act.
- **The oldest nights give way** to the next one, never the newest three with their files. Nothing goes before it is known that the new
  one fits, and then one at a time, as the disk needs the room. The rows are made and read back before the first file is packed, so what
  is wrong with a backup shows, mostly, before it has cost another.
- **Said before the disk is full**: the backup page, Settings → This server and the daily mail name for how many nights there is room, how many
  are set, and what a night takes. A failed backup says why on the page. A server's update that found no room for its backup says so in words.
- Shown on small disks with the real database beside a till that sold all the while, thirty nights each: with room for twelve nights and for
  five every night was good, that many stayed, the least that was free was the floor, and of 81 000 sales none was refused. The release
  before failed every night from the ninth on the smaller one, with nothing left free as it wrote. A disk filled to its last MB while old nights
  could go was whole again after one night; filled so that nothing helped, no backup went, each night said so, and the first after room came
  was good.
- **On lgrai.app nothing changes in what is kept**: random folders and sixty nights replayed under the old rule and the new one left the same files.
- A backup by hand, a restore's safety copy, a restore's files and an upload keep to the same floor, and are refused with the numbers. A half
  file of a restore that was ended goes with the next restore, and a folder that stands where a file belongs no longer ends a restore.

## A delivery entered by hand, and its paper (2026-12-28, FR-20.133, #1763, #1764)

A shop enters about one receipt in six by hand (57 of 283 and 40 of 331 since 1 November). Its paper, scanned later, was ticked for booking
and came into stock a second time, with no question: an import knew a delivery only by the mark it leaves in a note itself. No such pair
stood in either shop, so this is a guard, and it has to stay out of the way.

**The requirement (FR-20.133):** a delivery entered by hand and its paper in Files are never both booked in silence. Whichever comes second is
asked about before anything moves, and the question names the other one, with its date, supplier, quantity and warehouse. A person says that
it is the same delivery (the file is kept with it and nothing is booked) or another one (it is booked), and can take „the same" back. A
number that only looks alike asks nothing.

- **What is a number.** In the reference or in words in the note, with zeros before it, with a prefix, one of a list. Not: a part of a longer
  number, a date, an amount, a quantity, a phone, an order's or a contract's number. In a note, up to three digits, or a year, are one only
  after a word that says „document"; and a number of up to three digits asks only where the day or the goods agree too.
- **Whose it is** is judged as #1700 judges it: of two known suppliers with two names nothing is asked, and a paper whose supplier is not on
  file is asked about. Not asked about: one more than 90 days away, cancelled, taken back, or booked by the row itself.
- **„The same".** The movement gets the mark an import would have left, so a second copy of the paper is here already; the row names it in
  `committedIds` and in `handIds`. What the paper says otherwise is not booked in silence: the plan of a changed delivery opens, and books
  the difference if the person wants. A bill made from the movement stays as it is. One that is not confirmed is not kept with.
- **Taken back** („Separate" in Documents): both are as they were. Once a difference was booked, the document is removed instead: the
  difference goes back, and the delivery entered by hand stays.
- **The other way round**: a receipt whose number Files has booked asks as it is confirmed, from the list and from the form. „The same"
  deletes the draft, since its goods are in stock.
- **The import dialog** of Movements shows the question and leads to Files, in a new tab: it has no row to compare or to let go of. A role
  without Files is told whom to ask. „Another one" is answered there, by ticking it.
- A role that does not read movements is told that there is one, and not which.
- **Counted on made-up data** (`import-everyday-questions.flow.test.ts`), questions before and after: the everyday shapes of #1762, 0 and 0 (8 of 12
  for two papers that print one number, as before); 24 receipts entered by hand that are another delivery's, 0 and 0, each way round; 12
  that are the paper's own, 0 and 12, each way round, once each.
- **#1764.** A booking that named no supplier and was given one since (a bill made from it) counts as moved: the trail says it, a row without
  a supplier does not. Analyze on the Upload page says the question and offers „Reconcile" where the row booked it, or leads to
  Documents, where „Allow duplicates" is. A new version with the same goods beside another movement of its number has its button: the
  answer settles it. The marks of a changed line are words in all four languages.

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

## A delivery entered by hand in parts, and its paper (2026-12-28, FR-20.133, #1770)

A paper of 10 that was entered by hand as 6 and 4 was answered "the same" for one of the two. The plan then offered the missing 4 as a difference,
and whoever booked it had 14 in stock.

**The requirement (FR-20.133):** a person can say in one press that several receipts entered by hand are together the delivery of one paper. Where they say
it of one receipt only, no difference is booked before the others of that number are answered too. The stock ends at what came in, whichever part is answered
first, and letting go gives every part back as it was. A real shortage keeps its difference. With one receipt only, nothing new is asked.

- **One press.** The question about the paper names every receipt by hand with its number, and says under them "Together they are this delivery: quantity 10".
  That is one step for the person. Asking only in the plan of the difference would have been three: the answer, the plan, the answer again.
- **The plan asks too**, for whoever answered of one part, and for a page of before this change: each other receipt of the number stands in it, to be counted
  or left out, and it books nothing until each is answered. A part that is not confirmed yet is named, and counted nowhere.
- **All or none.** The parts are marked in one transaction: one that was changed meanwhile keeps the others unmarked too.
- **What is no part** is remembered with the row (`handApart`), so a later version of the paper does not ask it again. Letting go forgets it.
- **A receipt confirmed after the difference was booked** is asked about with everything the paper brought, the difference included.
- **A page from before the question** had the refusal of a confirm in English. The server says it in the language of the browser and, where that is another
  one, in the organisation's as well, and asks to load the page again.
- **Left:** a draft answered "the same" is still deleted and not cancelled. The export for the tax authority (SUPTO, 18.6 to 18.8) reads movements whatever
  their status, so a cancelled duplicate would stand in it as goods delivered; a deleted one leaves nothing there. That export has to be settled first.
  Since #1775 a draft stands in none of the three and 18.8 counts booked movements only; a cancelled receipt still stands in 18.6 and 18.7, the owner's to rule.

Proven by `import-entered-by-hand.flow`, `import-by-hand-routes.flow` and `unit/hand-deliveries.test.ts`.

## Whose uploaded backup (2026-12-28)

On lgrai.app a backup that a person uploads is taken, inspected and restored for the platform's administrator only; every other
restorer is told so, and the upload is answered before its body is read. What the server made itself (a night's, one made by hand, a
safety copy) is restored as before by who may. On an on-prem master nothing changed.

## The day of an uploaded batch (2026-12-28, #1759)

The upload page fills in the day from the picked files' names (`web/src/modules/files/batch-day.ts`). Its pattern had lost
its backslashes, so it never matched. A number that is no day is not taken for one, and a day filled in goes with its
batch: kept, it would have put the next batch under the day of the one before.

## A backup without two fields (2026-12-29)

`Invoice.lines[].unitCost` (what a line of an imported sale cost on its day) and `DocFile.committedContactId` are
`select: false`, and a bundle read its rows through Mongoose: no backup held them. A restore in "Replace" took them from
the live rows and said "completed"; the contact ledger then reckons the profit of those sales from today's purchase price.
The bundle now names every such path (`bundledHiddenPaths`). The move to a server, the mirror and the test copies read
through the driver and always carried them. A bundle made before this day still lacks them.
