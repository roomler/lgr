# History: Accounting, payroll and sealed personal data

What was built in this area, release by release: sealed personal data, Bulgarian payroll, VAT files, books imported as booked.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/accounting.md`](../../.claude/rules/accounting.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## Personal data is sealed (FR-25 §3.12)

An employee's ЕГН, tax id, birth date, address, bank details and health-related data live in one sealed
JSON, `Employee.personal` (`pd1.<keyId>.<nonce>.<ciphertext>`). The keys are per org (`PersonalDataKey`),
wrapped by `PERSONAL_DATA_KEK`, which is in no database and no backup. Runbook:
`docs/guides/personal-data-key.md`.

- ⚠ **Nothing decrypts by itself.** A repository returns ciphertext. A value comes out through
  `forOrg(orgId).open(model, docId, path, sealed)` in server code, or `POST …/employee/:id/reveal` for a
  person, which needs `payroll.personal` and writes its audit row before answering.
- ⚠ **A value opens only on the document and field it was sealed for.** That is what stops someone with
  database write access copying their own sealed IBAN onto a colleague's row. It also means a remapped
  restore must re-seal: a new sealed model joins `SEALED_PATHS` in `personal-data/sealed-paths.ts` (which
  `restore.ts` re-exports), and so becomes what a store's server refuses (#1387).
- ⚠ **Routes send `employeeView`, an allow-list.** A new `Employee` field stays out of every response until
  someone adds it. Forms keep sealed values apart from their own state, which `usePendingChanges` writes to
  browser storage (`useEmployeePersonal`).
- A missing or wrong key is `PersonalDataLockedError`, a 503 named `personal_data_locked`: never a blank,
  and never a value stored in clear. Everything else keeps working.
- `payroll.read` is a run's totals. Anything about one person needs `payroll.personal`.
- Fixtures use an ЕГН that passes the checksum with month 13, so it can be nobody's: `7513020014`.

## Bulgarian payroll (FR-25 P1, P2)

`settings.payroll.engine: 'bg'` turns it on. Unset, a run behaves as it always did. All of it is in
`services/biz/payroll/bg/`, and every file there except the `.service` ones and the sealing helpers is
import-pure.

- ⚠ **One calculation.** `engine.ts#calculatePerson` is what `/calculate`, and the proof, call. Anything it
  does not implement is `UnsupportedPayrollCaseError`, a 422: a type other than `01` is never calculated as
  `01` (D11).
- ⚠ **Whole cents, half up, on the magnitude** (`money.ts`). Never `Math.round(x * 100) / 100`: on doubles it
  rounds some .xx5 values down, and the filed files go to the cent. Each share is rounded once, per
  person, on the percentage the form carries (ДОО as one percentage, not its three funds).
- ⚠ **A parameter is looked up by date, never by year**: 2026 alone has two periods, split at 08-01.
  `parameters.data.ts` is the law as data, and a row in `PayrollParameter` wins over it. A month with no
  calendar row is refused, rather than using last year's.
- ⚠ **The class supplement is an input** (`classSupplement` in `earnings`), like any amount that is not
  derived. РКС № 17/2026 struck parts of КТ чл. 355 and what applies after it needs the accountant, so
  nothing calculates from `classPercent` or `experienceAtStart`, and стаж is never counted in hours.
- ⚠ **One person's month is one sealed JSON** in `PayrollRun.sealedItems`, bound to the run, the person and
  the contract (`runItemPath`), so swapping two people's lines does not open. It holds no id: a restore
  rewrites ids and must not have to look inside. Totals stay in clear, as `ЗАП` carries them anyway.
  `items` stays empty on such a run.
- A new sealed place joins `SEALED_PATHS` (in `personal-data/sealed-paths.ts` since #1387) and `views.ts`, which is an allow-list:
  no route sends a model as it is. A person's amounts come out through `POST …/reveal`, which writes its
  audit row first.
- **Import** (§5.1): `scripts/import-payroll.ts` opens the sealed files in memory and posts to
  `POST payroll/import/{employees,contracts,months}`, which need `payroll.import` and `payroll.personal`.
  `dryRun` is the default of the routes too. A month is replaced whole, and answers in counts. A line is a
  person on a contract (§11): a row goes to the contract in force on its field 9, and two rows landing on
  one contract refuse the month. ⚠ What an import prints, logs or audits is counts and month names, never a
  person.
- **Proof, printing counts only:** `scripts/compare-payroll-files.ts` (re-emit equals the filed bytes) and
  `scripts/prove-payroll-engine.ts` (each filed person-month through the engine). Results: FR-25 §9.
- Обр. 1 and 6 name their software: `PAYROLL_DEVELOPER_EIK`, no default, and no value in this repo.
- ⚠ The CP1251 codec is `config/cp1251` (`fiscal/cp1251` re-exports it): `services` cannot import `fiscal`,
  which depends on it.

## VAT files (2026-11-03, FR-25 R2)

LGR holds the filed Bulgarian VAT registers as data, and regenerates the NRA's files from them byte for byte: `DEKLAR`, `PRODAGBI`, `POKUPKI`, `VIES`. **LGR never files**: it produces the files, a person files them, and it records who, when and the acknowledgement (FR-25 D7). Plan and record: `docs/fr/FR-25-books-payroll-and-bg-filings.md` §7.1, §7.2, §9.
- `services/biz/vat-files/`: `layouts.ts`, `codec.ts`, `rules.ts`, `month.ts` are import-pure. `vat-return.service.ts` is the only one that touches the database. `generateMonthFiles` (`month.ts`) is the ONE path to the files: the gate, the import, `generate` and the download all run it, so what the gate proves is what the app produces.
- ⚠ **Integer cents, keyed by official code** (`02-10`, `01-20`). `codec.ts` refuses what does not fit its width or Windows-1251, and never truncates. A `VatFileError` names the field and the record, never the value: these messages reach terminals and transcripts.
- ⚠ **A VAT file is not stored.** The rows are the record; a download regenerates and must equal the recorded `sha256`, or it answers 409 `vat_return_stale`. A change to a layout must keep the filed months regenerating.
- ⚠ **A return with a `kind` belongs to its flow**: the generic `PUT`/`DELETE` on `tax-return` refuse it (409), or `accounting.write` could do what `accounting.file` guards.
- ⚠ **Never `select: false` on a field a filed month needs.** A backup bundle made before 2026-12-29 left such a field out (`backup-hidden-fields.flow.test.ts`), so it would lose the field, and the VIES declarant's ЕГН with it. It is an ordinary field, left out of JSON by `withoutPersonalId`.
- ⚠ **`config/cp1251` is the one codec.** `fiscal/cp1251` re-exports it: `fiscal` depends on `services`, so `services` cannot import `fiscal`.
- The gate: `bun run scripts/compare-vat-files.ts --dir <nap/vat dir>`. The import: `bun run scripts/import-vat-files.ts --org <slug> --dir <nap/vat dir> [--execute]`, dry run by default. Both print months and counts, never an amount, a partner or a document number.
- The golden files in `packages/tests/src/fixtures/vat-files/` are made up, and `binary` in `.gitattributes`: CRLF is part of the format. So a diff does not show them, and a public scan has to read them itself.

## A company's books, imported as booked (2026-11-03, FR-25 R1)

Plan: `docs/fr/FR-25-books-payroll-and-bg-filings.md`, §5 and "R1 — as built". The books of one legal
entity live in a **books org** (`settings.accounting.books.mode: 'books'`), and its stores are
branches. `services/biz/accounting-books/`: `registry` (document types, analytic roots, an account's
shape; nothing else spells them) · `plusminus-exports` (the parsers, import-pure) · `journal-plan`
(what a month becomes) · `import.service` · `books-ledger` (the reports' one reading) · `compare` ·
`link-books.service`.

- ⚠ **Import as booked.** A correction is a negative amount on the same side, an amount keeps every
  decimal the file has, and cost of sales stays a debit on 702. Only the base amount rounds.
- ⚠ **The exports refuse rather than guess.** A journal filtered to one account looks like a whole
  one, and a re-import replaces months: anything in the title block that is not known is a filter.
  The file's own counts and totals must hold, and its ЕИК must be the org's.
- ⚠ **A held day is sent around, never left out of its month** (2026-11-19). An archive record that
  cannot be read holds its whole day (`plusminus-archive.ts`, `hold`), and the import sends that month
  as a request per run of the days around it, each covering only its run (`journalRequests`). The month
  sent whole without that day, or a document dropped alone, deletes what LGR holds of it as `gone`. So
  the journal names its held days as a filter line too: an importer from before held days refuses it.
- ⚠ **Every reading of the books leaves out the shadow ledger.** `sumPostedLines` is the one for
  balances; anything else spreads `POSTED_BOOKS` from `db/models`. Unset `ledger` is books, so it is
  a `$ne`, never an equality.
- ⚠ **An imported opening restates the year before.** Adding lines across two imported years counts
  it twice, so a balance starts at the last one (`sumPostedLines`, `before`, `turnoverOnly`).
- ⚠ **`contactId` belongs on a line whose analytic has a Contact.** The balance sheet splits 411 and
  401 by it; without it a debtor and a customer who paid in advance are netted, and the sheet still
  balances. Only an account with `balanceSide: 'both'`, or none set, is split: cash paid to a supplier
  names the supplier on 501 too, and that is still cash.
- **The commands.** Sys-admin, on global: `scripts/link-books.ts --books <slug> --create "<name>"
  --branch <slug>:<CODE>:<series> [--execute]`. Then, with an admin of the books org,
  `scripts/import-accounting-books.ts` (dry run by default; a dry rerun with `unchanged` equal to
  `entries` is the proof of a re-import) and `scripts/compare-accounting-books.ts`, which prints
  "equal" or counts, never an amount, so its output can go in a public PR.
- **Tests:** `unit/accounting-books.test.ts`, `integration/accounting-books-import.flow.test.ts` (every
  row of §1.4 as a made-up fixture), `dal/repos/journal-entry.repo.test.ts`. Held days:
  `unit/books-held-days.test.ts`, `integration/accounting-books-held-day.flow.test.ts`.

## A product's accounting group (2026-11-19, FR-25 R3, slice 1)

`ProductGroupMap` names the goods group (an analytic under `СТОКИ:`) a product's sales book to, in the org that holds
both the product and its share of the books (R7). `services/biz/accounting-books/product-groups.ts` holds the rules
(import-pure), `product-groups.service.ts` the reads and the writes, and `scripts/learn-product-groups.ts --org <slug>
[--from <day>] [--to <day>] [--execute]` runs them, a dry run by default that prints counts only. Plan and rules:
FR-25 §3.6, §6.1 and §9, "R3 after R7: the plan".
- ⚠ **Never change or remove a `ProductGroupMap` row the accountant owns**: `source: 'accountant'`, or any
  row with a `reviewedAt`. Learning writes only `exact` and `learned` rows, and each write names the row as
  it was read, so a row the accountant takes in the meantime is skipped and counted, never overwritten.
- ⚠ **A conflict is never mapped.** A product whose documents name two groups gets no learned row, and
  loses the one it had: it is for the review queue, which reads conflicts from the same evidence.
- `rule` and `ai` rows are suggestions: coverage and posting go by `exact`, `learned` and `accountant`.
- **Tests:** `unit/product-groups.test.ts`, `integration/product-groups.flow.test.ts`.

## A product's group from the books' quantities per group (2026-11-20, FR-25 R3, slice 1b)

Slice 1's two rules teach nothing from a document the accountant booked one operation per group rather than per line,
which is most of them. `services/biz/accounting-books/product-group-partition.ts` (import-pure) reads those documents:
it finds every split of LGR's goods lines between the entry's groups whose quantities sum to the books' per group, and
teaches a product a group only when every split gives it that group, in passes until the anchors settle.
`learnProductGroups` runs it after slice 1, `LearnReport.partition` counts what it did, and the script prints those
counts. Rules, caps and the anchor rule: FR-25 §9, "Partition, as built".
- ⚠ **A document that fits only against an automatic anchor never teaches a new row.** It is counted as
  `anchor_contradicts` and goes to the conflict path: a learned product becomes a conflict and its row is taken away,
  an exact row keeps its group with the document in its `conflictCount`. A document that fits only without the
  accountant's rows teaches nothing, and the rows stay as they are (`accountant_contradicts`).
- ⚠ **Partition's anchors are the run's own**: the accountant's rows, the exact names and what this run learns. Never
  feed it the learned rows an earlier run stored: a run would depend on the one before it, and a second run would no
  longer plan nothing.
- ⚠ **Never leave a goods line out to make the sums meet.** A goods line the books carry as a service is exactly the
  line that must not be taught: when LGR's goods total is not the books', the document teaches nothing.
- **Tests:** `unit/product-group-partition.test.ts` (the search against trying every assignment, each guard, the
  passes and restarts, shuffled input, a second run), `integration/product-groups-partition.flow.test.ts`.

## A store's sales posted into the shadow ledger (2026-11-20, FR-25 R3, slice 3)

LGR books an org's own sales invoices, debit and credit notices the way the accountant does (§1.4), into
`ledger: 'shadow'`, beside the books it imports, so that the two can be compared before LGR takes the books over
(R6). `PostingRule` (§3.7) holds the patterns as data, seeded per books org by
`accounting-books/posting-rule-seed.ts` (four rules a kind of document: the goods at the group's cost and their
net, the services' net, the VAT and its register row, the cash paid at issue). `shadow-sales.ts` turns one
document into an entry and its register row, or into the first reason it cannot post (import-pure);
`group-cost.ts` + `group-cost.service.ts` give the books' own cost of a group as of a day; `shadow-compare.ts`
says where a posting differs from the accountant's entry of the same number; `shadow-sales.service.ts` runs a
period. Scripts: `scripts/seed-posting-rules.ts` and `scripts/post-shadow-sales.ts`, dry runs by default, counts
only. Plan, decisions and the dry run's counters: FR-25 §9, "R3, slice 3, as built".
- ⚠ **A shadow posting carries its document's `sourceId`, `docType` and `docNumber`.** A lookup by any of
  them (an invoice's own entries, the entry a link or a register row names) leaves the shadow ledger out
  (`BOOKS_LEDGER`, `POSTED_BOOKS`, or `ledger !== 'shadow'` in a picker), or it finds two entries where it
  wants one. The journal list shows shadow only when asked (`ledger=shadow`).
- ⚠ **Shadow is written directly, as posted, and never through `postJournalEntry` or a path that moves
  `Account.balance`.** Nothing reads it but the comparison, so nothing may be built from it.
- ⚠ **A shadow posting is never written over.** It is idempotent on `postingKey`
  `shadow:invoice:<document>:<revision>` and its `postingHash`: a document that books otherwise reverses the
  live revision on its own day (the same lines, negative, on the same sides) and posts the next; a void reverses
  it on the void's business day.
- ⚠ **A credit notice and a reversal post negative amounts on the same sides** as the invoice, quantities too,
  as the books do. The sign is the document's, never a rule's.
- ⚠ **The shadow cost of sales is the group's moving average at the START of the sale's business day**
  (`costBasis: 'books'`), replayed from the company's 304 lines per group path, summed in Mongo across every org of
  the split, from the last imported opening. The sale's day never counts; no quantity on hand keeps the last average;
  a group the books never held is refused (`no_cost`), not guessed. Since 2026-11-24 the average is replayed from
  what came in, never from the books' own cost of a sale (below).
- ⚠ **The shadow register row goes in the HOME**, which holds the VAT files under R7, with `ledger: 'shadow'` and
  `source: { orgId, kind: 'invoice', id }` naming the store's document. One row per document and ledger
  (`vat_row_source_unique`); a frozen row is never touched.
- **Tests:** `unit/shadow-sales.test.ts`, `unit/shadow-cost-compare.test.ts`, `integration/shadow-sales.flow.test.ts`
  (a home and a store end to end, and every reading of their books the same after a run).

## The review queue of a product's group (2026-11-20, FR-25 R3, slice 2)

The accountant's page for the product → group map, `/accounting/product-groups`: the goods a store sold in a period
by net sales value, each with its state (`conflict`, `unmapped`, `learned`, `exact`, `accountant`, `reviewed`) and
the documents behind it, the conflicts and the unmapped by default. There the accountant sets a group, accepts a
proposal, confirms a learned or exact row, or withdraws a decision. `services/biz/accounting-books/product-group-review.ts`
holds the rules (import-pure), `product-group-review.service.ts` the cache, the queue and the writes, and
`accounting-api` `product-group.controller.ts` the API. Design, the cache and the writes: FR-25 §9, "R3, slice 2, as
built".
- ⚠ **No write of the review queue reads its cache.** The evidence a pod keeps only lists; each write reads the row
  from the database and is conditioned on the row the page showed (`expected`, its `updatedAt` or null), so a stale
  listing is refused (409 `row_changed`), never written from.
- ⚠ **The queue's cache key is everything a learning run reads** (`readStamps`: the books' sales entries, the sales
  documents and the till's, the document files, the products, the goods groups, the accountant's rows, the books link,
  the day). A new input to `loadLearning` joins the stamps, or the queue shows a reading that no longer holds for up to
  30 minutes.
- ⚠ **An evidence document's `day` is its UTC midnight: `formatDate(day)`, with no `timeZone`.** The formatter reads a
  UTC midnight as that day wherever the browser is; a zone made it a moment, and east of UTC the page showed the day
  before. A decision's `reviewedAt` is the opposite, a moment: `formatDateTime` (fixed 2026-11-20; as a day alone, a
  browser west of Sofia showed a decision made just after midnight there on the day before).
- ⚠ **A row posts only on a goods group still active** (`postsBy(after, activeGroups)`, `stateOf`; fixed 2026-11-20).
  Slice 3 refuses a line whose group was switched off (`group_inactive`), the accountant's row too, while the queue
  listed such a row as done and its coverage counted it. Now it is the work again (`unmapped`, or `conflict`), its
  group shown inactive, and its sales count as no group.
- ⚠ **The org a sign-in returns has no `settings`; `/auth/me` brings them.** Until then `isBooksOrg` is false, so the
  page waits for them (`settingsKnown`) before it says the org keeps no books or asks for the queue.
- **Tests:** `unit/product-group-review.test.ts`, `unit/product-groups-page.test.ts`,
  `integration/product-group-review.flow.test.ts` (the queue, the writes, the stale listing, who may write, other orgs).

## Books against shadow, a month at a time (2026-11-20, FR-25 R3, slice 5)

The comparison §6.3 asks for, as a script first: for one store and one month, the store's own sales documents each
ledger holds, the ones both hold (equal, or where they differ, by the dry run's own check), each goods group's quantity
and cost over those, the month's cost of sales, the documents one ledger holds alone, and the home's sales register,
the shadow's rows against the filed ones of the store's series. `services/biz/accounting-books/books-shadow-compare.ts`
compares (import-pure), `books-shadow-compare.service.ts` reads, `scripts/compare-books-shadow.ts --org <store>
--from YYYYMM [--to YYYYMM]` prints counts only. The page and the digest section come next. Design: FR-25 §9, "R3,
slice 5, as built".
- ⚠ **A document of a month is that month's entries under its number, each ledger's summed.** The books' invoice and
  its annulment are one document, and so are the shadow's posting, its reversal and its next revision; a void in a
  later month is that month's reversal, never a rewrite of the month of issue. A document whose entries of the month
  cancel out is not held in that month. Read across months, a void would count twice.
- ⚠ **The filed side of the register is the store's own rows only: a ten-digit number in its series, of a document
  type.** The home's register also holds the other store's rows, the tills' months and the protocols; read whole, they
  would all count as filed and not in the shadow.
- **Tests:** `unit/books-shadow-compare.test.ts`, `integration/shadow-sales.flow.test.ts` (before a run, after it, a
  void in a later month, the refusals, the script's output).

## Payroll into the split's home (2026-11-20, FR-25 P1)

The owner's word: payroll lives in the split's orgs too, and the books org that held it is dropped once everything
is moved. It goes to the home, beside the `ЗАП` postings already there: one employer files one обр. 1 and one обр. 6 a
month, and the contracts do not say who works where. Built before any person reaches the home, because a sync never
deletes what a copy already holds. Design: FR-25 §9, "P1 into the home".
- ⚠ **A books org's test copy leaves its payroll out, and only then may it hold a key.** Every model the payroll keeps
  is in `BOOKS_NEVER_CLONED` (people, contracts, absences, leave, runs, payslips, timesheets, elements), and
  `refusedSourceModels` stops refusing a books org that holds a `PersonalDataKey`. Any other org holding one is still
  refused, and so is a books org the day it stops keeping books. A new sealed model (`SEALED_PATHS`) joins that list,
  or `org-clone.flow.test.ts` fails.
- ⚠ **A store of a split never takes payroll:** the import answers 409 `payroll_in_home`, on top of
  `payroll_engine_not_set`. A store's share would declare part of the company.
- **Who reads it is roles:** in the home, every member whose role holds `payroll-people` does, an Administrator
  included. A person who should not gets a role without it.
- **Tests:** `integration/org-clone.flow.test.ts` (a books org holding a key and payroll, copied without either; one
  that stops keeping books, refused again; the sealed models all left out), `integration/payroll-bg.flow.test.ts` (a
  store of a split refused, the home taken).

## The payroll lists export, and a payslip prints (2026-11-23, #830)

FR-32.12 took away the Export menus of Employees, Payroll runs, Payslips and Timesheets and the payslip's PDF button,
which did nothing. They are back, and they work. Each list's `GET …/export?format=xlsx|pdf` takes the list's own query
(one filter per list in `services/biz/payroll/list-export.ts`, which the list's GET uses too) and the screen's words
(`labels`), and prints through the house-style generators the analytics grid and the reports use; a file the cap cut
answers `x-truncated`. A payslip's PDF is `POST payroll/payslip/:id/pdf` (`reporting/pdf/payslip.pdf.ts`).
- ⚠ **A payroll export prints no pay of a person and nothing sealed.** Its columns are a list of their own, narrower
  than the list's answer: no base salary, no masked ЕГН, no payslip amount (sealed or not), no run line; a run's totals
  stay. The screens show salary and a generic payslip's amounts to the same role, but a file of everyone's pay is the
  owner's decision, and then a column each.
- ⚠ **A sealed payslip's PDF is a reveal.** It needs `payroll-people.reveal` (the route rule asks only the list's
  `payroll-people.view`, for the generic run's payslip) and a reason, and writes the row `/reveal` writes
  (`action: 'reveal'`, field `sealed.pdf`, the reason, never the value) before the file leaves. No row, no file.
- The searches now find what they say: a payslip's and a timesheet's search look for the employee (they looked in
  `employeeName` and `notes`, which neither model has), and the timesheets' employee and days filter the list.
- **Tests:** `integration/payroll-list-export.flow.test.ts`, `unit/payroll-list-export.test.ts`, and the Employees
  export in `e2e/tests/payroll.spec.ts`.

## The shadow's cost no longer takes the books' cost of a sale in (2026-11-24, FR-25 R3, slice 3)

Slice 3 read a group's average off the books' balance: value over quantity on hand on 304, every line summed. That
keeps every cost the books booked for a sale in the value left on hand, so one cost booked wrong lowers the average
of what is left, for every later sale of the group. From March 2026 the books cost most groups higher than the
average they used in January and February (FR-25 §9, "Read from the books themselves"), and the balance carried that
into the shadow's cost. `group-cost.ts` now replays the average instead, §3.5's own rule, each day's goods in before
its goods out: what comes in on 304 comes in at the books' value, and what goes out with a quantity leaves at the
average after the day's goods in. The day's sales still post at the average the day starts with.
`group-cost.service.ts` sums a day's lines without a quantity apart (`debitValueOnly`, `creditValueOnly`): they move
the value of what is on hand, never goods.
- ⚠ **The books' cost of a sale is what the shadow is checked against, never what it is built from.** A reading of
  the books that feeds the shadow's cost takes what came in (the opening, purchases, discounts, returns to the supplier)
  at their value, and the quantities of what went out, never the value the books put on a sale.
- ⚠ **Within a day, goods in come before goods out.** A first cut took a day's sales out at the average the day
  starts with, the unit they post at. On a group bought to order, nearly all of a day's purchase leaves the same day:
  what was left then carried the difference between the purchase's price and the old average on a few units, and a
  later return to the supplier made that average run away. Two more rules came from the same check against the books:
  - after a shortfall (sold before the purchase was booked), what is left after the purchase costs what came in, as
    in the books' own euro average; a group still short after a purchase keeps its last average, which measured
    closer than taking that purchase's unit;
  - goods sent back to the supplier go back at the average, not at their purchase price.
- **Checked against the books' 2026 journal** (outside the repo): the replay meets the books' own cost to 0.5% on
  more than nine sales in ten entered before 8 March, and every month's cost of sales comes within 3% of the books'
  euro moving average.
- **Tests:** `unit/shadow-cost-compare.test.ts` (a sale booked at a wrong cost, a purchase after it, a day with both,
  a group bought to order, a shortfall and a purchase after it, a group still short, goods sent back to the supplier,
  a return, a value corrected, a discount and a cost added with nothing on hand),
  `integration/shadow-sales.flow.test.ts` (the cost read from a split's books, with a value-only credit notice; a
  credit notice's cost no longer takes the books' cost of an earlier sale in).

## A filed month of purchases against LGR's bills (2026-11-24, FR-25 R4, slice 1)

R4's first slice counts before it writes: one filed month's purchase register (`POKUPKI`, R2's `VatRegisterEntry` rows
with `side: 'purchase'`, in the home) against LGR's bills (incoming invoices, debit and credit notes, in every org of the
split), and how many rows pair with a bill. `services/biz/accounting-books/purchases/pairing.ts` pairs (import-pure),
`pairing.service.ts` reads, `scripts/pair-purchases.ts --org <slug> --period YYYYMM [--details]` prints counts only and
has no `--execute`. Design: FR-25 §9, "R4, slice 1: the pairing count, as built".
- ⚠ **The supplier's number on a bill is `reference`, never `invoiceNumber`.** The Files pipeline and the bill form
  keep the supplier's number there; `BILL-…` is LGR's own number, a counter unless the supplier's was all digits.
- ⚠ **A bill can be in any org of the split.** The books keep every purchase in the home, but each store enters the
  bills for what it receives. Reading only the home counts a store's bills as missing.
- ⚠ **`--details` prints real document numbers and VAT numbers.** Its output is for the person running it; only the
  counts go in a PR, an issue or the spec.
- **Tests:** `unit/purchase-pairing.test.ts` (the keys, the periods, the amounts and signs, each pass and each outcome),
  `integration/purchase-pairing.flow.test.ts` (a split's home and store, every outcome, nothing written, the script's
  output with and without `--details`).

## The accountant's override of a group's average cost (2026-11-25, FR-25 R3)

The accountant answered slice 3's first question: the cost is the daily average price, as until March, with an option to
override it, because write-offs and other losses do not show in the average. The shadow keeps the group's moving
average at the start of the sale's day, and `GroupCostOverride` (in the home) restates a group's average from a day
on: `group-cost.ts` applies it at the start of its day, after an opening of the same day, and the replay goes on from
there. Accounting → Group costs lists, adds, changes and removes them, with the replayed average beside the unit asked
for (`GET /accounting/group-costs/average`). FR-25 §9, "R3: the accountant's override of a group's average".
- ⚠ **An override restates the average; it moves no value.** It is the accountant's statement of what a unit of the
  group costs from the start of its day: what is on hand is restated to it, what comes in after averages in with it,
  and the write-off or revaluation it stands for stays in the books. Nothing writes it into the books, and the books'
  cost of a sale still never feeds the average.

- ⚠ **Overrides are the HOME's, matched by path.** One company has one average a group: every org of a split reads
  the home's overrides by the group's path, as the replay reads the books (ids differ between orgs, R7). A store of a
  split answers 409 `not_books_home`, so the list cannot fork.

- ⚠ **An override changes nothing until a shadow run covers its day.** The posting hash carries the cost, so the next
  `post-shadow-sales.ts` over its day reverses and reposts what it changes, on their own days. A run over later days
  only never reaches the sales before them: after an override dated in the past, run the window from its day. Since
  2026-11-27 the nightly run covers every day of the shadow, so the next night reaches it.
- **Tests:** `unit/shadow-cost-compare.test.ts` (the restatement: the day's sales at it, a purchase after it, nothing
  on hand, a group the books never held, an opening of its day and one before the first opening, two overrides, a
  unit that is no amount), `integration/group-cost-override.flow.test.ts` (a store's sales post at the home's override
  from its day; a change and a removal repost only what they change; the routes, the audit trail, a stale page, the
  store and an org without books refused), `unit/group-costs-page.test.ts`.

## A card at the counter, on the cash account (2026-11-25, FR-25 R3, slice 3)

The comparison's first run over every month the shadow holds found 360 documents whose cash differed from the books.
Read one by one, 328 were sales paid by card at the counter, which the books book exactly as cash (`ПЛАЩАНЕ` `1`,
`D501 K411` what was paid) and the shadow did not book at all: its only paid rule took cash. The seed now holds a card
rule per kind of document, fifteen rules, not twelve. The other 32 are cash on delivery (the books book it as paid on
the invoice's day; question 5 of slice 3), the books' own cents, and LGR documents that record no counter payment.
FR-25 §9, "R3: the cash place, explained".
- ⚠ **A card at the counter is booked on `501`, as cash is.** The books code a document paid at the counter `1` and
  debit `501` what was paid, whatever the means: `sales.<kind>.card` books what LGR recorded as paid by card at the
  counter on the document's day, after the cash. It is a rule of its own, so the accountant can point it elsewhere.
- ⚠ **A real run refuses while the org lacks a rule the seed holds.** Without it every document that needs it is
  refused, and a refused document's live posting is reversed: a run at a newer seed before `seed-posting-rules.ts`
  would take the card sales out of the shadow. A dry run reads the missing rules from the seed and counts them.
- **Tests:** `unit/shadow-sales.test.ts` (a card alone, a split tender, another account, the rule switched off, a
  refund on a credit note, the seed's fifteen), `integration/shadow-sales.flow.test.ts` (the seed's counts; a rule
  the org lacks: the dry run reads it, the real run refuses and reverses nothing, the seed then adds it).

## A filed month of purchases against the stores' goods receipts (2026-11-25, FR-25 R4, slice 2)

Slice 1 paired none of 202610's 310 rows: LGR holds almost no incoming bills, and the goods are in the stores' receipts.
The owner chose option (c): the same month against the goods receipts of the home and every store of the split, paired
on partner, day and amount. `services/biz/accounting-books/purchases/receipt-pairing.ts` pairs (import-pure),
`receipt-pairing.service.ts` reads, `scripts/pair-purchase-receipts.ts --org <slug> --period YYYYMM [--details]` prints
counts only and has no `--execute`. Design: FR-25 §9, "R4, slice 2: the rows paired with goods receipts, as built".
- ⚠ **A receipt's `reference` is the store program's number, never the supplier's.** Pair a receipt on partner, day and
  amount; a receipt has no field for the supplier's invoice number.
- ⚠ **A receipt is net, and worth its lines' unit cost.** Compare it with a row's base (`03-31` + `03-32`) and count a
  match to the gross apart. Only a receipt booked by the API import carries the supplier's prices; a PDF receipt of an
  existing article and the negative half of a разписка are at average cost.
- ⚠ **A receipt whose `invoiceId` names an outgoing document is a sale taken back**, never a purchase: leave it out.
- **Tests:** `unit/purchase-receipt-pairing.test.ts` (the exclusions, the tiers, net against gross, a return to a credit
  note, the cross-store count, a later register, a row dated early, the rows left by partner),
  `integration/purchase-receipt-pairing.flow.test.ts` (a split's home and store, every outcome, nothing written, the
  script's output with and without `--details`).

## A наложен платеж as the books book it, and a switch over a rule (2026-11-25, FR-25 R3, slice 3)

Question 5 of slice 3, answered by the owner the same day: the shadow books a наложен платеж as the books do, by a rule of
its own that is on by default and can be switched off. The books code 13 of the 14 compared `1` and debit `501` the
total on the invoice's day, while LGR records no payment until the courier pays. The seed holds a third paid rule per
kind of document, eighteen rules, not fifteen, and `scripts/switch-posting-rule.ts` turns a rule on or off. FR-25 §9,
"R3: the cash place, explained".
- ⚠ **A наложен платеж is booked as paid on its day, its whole total.** `sales.<kind>.cash_on_delivery` books
  `D501 K411[partner]` what the counter did not take of the total that day, so a same-day payment is never booked twice;
  the courier's money recorded on a later day is a receipt of its own.
- ⚠ **Its rule is the one switch: off, a наложен платеж posts as LGR holds it.** A rule that is off is ignored, and a
  document that then lacks a rule for an amount it has waits (a payment LGR holds, a line, the VAT). A наложен платеж
  has no such amount in LGR until the courier pays, so it posts with nothing paid instead. A switched rule is the
  accountant's, a seed never turns it back, and what is posted changes only when a run covers its day.
- **Tests:** `unit/shadow-sales.test.ts` (the total on its day, a later receipt, part taken at the counter, a credit
  note, the rule off, two rules), `integration/shadow-sales.flow.test.ts` (the seed's eighteen; posted, switched off
  and reposted without it, the seed leaves it off, an unknown code; the switch script's dry run).

## The shadow posted each night (2026-11-27, FR-25 R3)

The owner's decision of 2026-11-27: the shadow is posted on its own each night after the import, no longer only by a
person running `post-shadow-sales.ts`. Until then it stood still between hand runs: on 11-27 it was posted through
11-24, so the comparison said nothing of the days after, and an override took effect only at the next hand run over its
day. `services/biz/accounting-books/shadow-nightly.service.ts` is the run; the scheduler `shadow-sales` in
`api/src/unified.ts` starts it at 04:00 in Sofia (`SHADOW_SALES_HOUR`; `SHADOW_SALES_CHECK_INTERVAL_MS` 0 turns it
off); `scripts/post-shadow-sales.ts --org <slug> --nightly [--execute]` is the same night by hand, and with
`--execute` exits 3 when the bound holds it. FR-25 §9, "R3: the nightly run, as built".
- ⚠ **The nightly run never starts an org's shadow.** It runs every org homed here that holds a shadow posting. An
  org's first posting is a person's, after its rules are seeded, its products mapped and a dry run read.
- ⚠ **A night covers the whole shadow**, from the first month the org's shadow holds to yesterday (Sofia), so it
  reaches an edit, a void, a cost the books changed or an override anywhere in it, and a missed night is caught up by
  the next. A hand run over part of it is still safe: the posting is idempotent.
- ⚠ **A night above the bound writes nothing at all** (`NIGHTLY_BOUND`: more than 50 reversals and more than a fifth
  of the live postings). It is a rules change, a books import gone wrong or a fault: read the dry run, then post it by
  hand with `--from`/`--to`, which has no bound.
- ⚠ **A rule added to the seed refuses every night** (`no_rules`) until `seed-posting-rules.ts` adds it, as a hand run
  does. Each such night is in the org's audit trail.
- **Where it is told:** the org's audit trail, under the system's name `shadow-sales` (`actor`): `create` for a
  night that wrote, `hold`, `refused`; a night with nothing to write leaves none. The logs (`Nightly shadow posting`)
  and the scheduler's `failures` count a held, refused or failed night.
- **Tests:** `integration/shadow-sales.flow.test.ts` (its hour and once a day, no shadow started by it, what changed
  anywhere in the window, the audit rows, a held night and the bound, a refusal while another org runs, the script's
  `--nightly`).

## Personal data stays off a store's server, at every border (2026-12-19, FR-25 §3.11, #1387 S1)

The owner's ruling of 2026-11-20 stands: payroll and employees' personal data are kept on lgrai.app, never on a
store's on-prem master. Until now only a move's `not_books` check held it, and a master that met personal data failed
on a missing key (`personal_data_locked`, with the KEK's words). Now each border refuses it by name.

- **On a master** (`nodeRole()`), `forOrg` refuses first (`PersonalDataOffMasterError`, 409
  `personal_data_on_lgrai_only`, answered by `spaErrorHandler`, the shell's words in en/bg/de/mk under
  `home.personalDataOnLgraiOnly`): no key row, seal or reveal. The org settings route refuses `settings.payroll.engine`,
  and the payroll import refuses (since the second round below, by the guard on every payroll write).
- **A move's preflight** refuses an org of any mode holding a key row or any document of the sealed models
  (`personal_data_stays`, `personal-data/sealed-paths.ts#personalDataHeldIn`), and **the master's import** refuses a
  copy carrying one (`move-bundle.ts#PersonalDataStaysError`). **A restore on a master** refuses a bundle with one
  (`restore.ts#planPersonalDataRestore`), before anything is written.
- ⚠ **`forOrg` never makes a fresh key row for an org that already holds sealed values.** Its row was lost or set
  aside, and a new key would orphan every value sealed under the old one: the org is locked by name
  (`PersonalDataLockedError` naming the org and the model) until the row is restored.
- ⚠ **A master holds no `PERSONAL_DATA_KEK`, and its supervisor makes none** (`config.rs#api_secrets`). The custody
  design (a KEK per node, keys sealed across a move) and the review that set it aside are in #1387's comments: if the
  owner ever lets a master hold personal data, the recovery key (S2) comes first.
- **The second round (the fresh review).** The vault's refusal was not enough: an employee with no personal field
  stored its salary in clear on a master, and a generic run's calculate wrote gross and net into its items. So:
  - ⚠ **On a master every write route of the payroll API is refused before anything else** (`api/src/payroll/stays-on-lgrai.ts`,
    a transform hook each payroll controller uses after `AppAuthService`; 409 `personal_data_on_lgrai_only`). The vault's
    refusal is not enough: an employee with no personal field stores its salary in clear, and a generic run's calculate
    writes gross and net. A new payroll controller uses it too, or the route-table walk of
    `personal-data-on-master.flow.test.ts` fails. Reads stay allowed.
  - ⚠ **The border is ONE list, `PERSONAL_DATA_MODELS`** (`personal-data/sealed-paths.ts`): the key row, §3.11's models,
    `LeaveBalance` and `Timesheet`. A model of personal data joins it, and so the preflight, a move's first import and a
    restore on a master refuse it. Its words for a person are `PERSONAL_DATA_WORDS`: a detail never names a model.
  - ⚠ **A person never reads a `PersonalDataLockedError`'s reason**: it may name the org, a model, the KEK or the
    runbook. `lockedAnswer` and `spaErrorHandler` answer `personalDataLockedBody` (words, a `ref`), and log the reason
    under that ref.
  - ⚠ **A read never makes a key row.** A search by ЕГН asks `existingVault`, null with no row; only a write goes through
    `forOrg`, which makes the first one. And `forOrg` reads the row again before it calls an org with sealed values and
    no row locked: another process may have just made it.
- Not yet: the web app on a master still offers the payroll pages; a person meets the refusal's words there.
- Tests: `integration/personal-data-on-master.flow.test.ts` (15), each seen red against the refusal taken out.
- **The third round (the second fresh review).** Payroll's audit entries carried values in clear: a payslip's update
  its gross and net, an employee's its old and new name and email, a contract's create its position. Production held
  none such (its reveal entries carry field names and fixed words only, and no payroll `update` entry existed), so no
  migration.
  - ⚠ **An audit entry of payroll keeps field names only** (FR-25 §3.11, #1387): `audit-log.service.ts#storedChanges`,
    where every entry is stored, writes each change's old and new values as `[REDACTED]` for `module: 'payroll'` or a
    payroll entity type, a create's looked-up values included. It keeps only an id (a `…Id` field holding one), a status
    word, the employee number and a reveal's reason (`PAYROLL_REVEAL_REASONS`, which `REVEAL_REASON` is built from). A
    field that is provably not a person's joins `plainPayrollValue` there, never a caller's own diff: a caller cannot
    opt out.
  - A take-over refused for personal data says `personal_data_stays` in its first report and each later one; a passing
    `personal_data_stays` check carries no text; a foreign org's URL on a master's payroll route still gets the tenant
    guard's 403, and no session a 401, before the 409. Each has its test, seen red.
- **The fourth round (the third review).** The employee number is kept in clear in every payroll entry and names each
  employee entry, but it was free text; a run's entries were named by its `name`, which a person types. Production held
  no employee number of ten digits and no payroll entry but a reveal with changes, so no migration.
  - **The employee number is never an ЕГН**: `payroll/employee-number.ts#employeeNumberIsNationalId` is refused, 422
    `employee_number_is_national_id` (the shell's words in en/bg/de/mk, `payroll.employeeNumberNationalId`), on a
    create, an update (which now takes `employeeNumber`: the form sent it and the server dropped it) and every import,
    whose numbers are checked before anything is written. `plainPayrollValue` withholds one from before the rule.
  - **A payroll entry's `entityName` is never free text**: a run's is `runAuditName` (its period and kind).
  - The 401/403-before-409 test walks a write of each of the eight guarded controllers; the flow test reads every entry
    of payroll by module and by its eight entity types, changes a timesheet and an absence, and writes one payroll
    entry under another module. Each seen red: the check off on each path, a run named by its name, the rule matching
    the module only, the guard ahead of the auth plugin in the payslip controller.

## A closed period refuses a post and a void; a books period never crosses an opening with entries before it (2026-12-21, #1459)

The follow-ups of #1454's second review. Production held 30 moment-dated entries of 55 409, all in the demo org, so the
entries made before #1452 are not re-periodised: the trial balance of a period reads its days instead.

- **Tests that fail when wrong** for four bounds of #1454 that could go back to UTC unseen: the document journal's
  window and row day, the analytic trial balance's reading and the year `closingOfYear` asks about
  (`integration/report-org-day.flow`, the entry of 00:20 on 1 January in Sofia).
- **The trial balance of a fiscal period or year** (`getTrialBalance` with `fiscalPeriodId` / `fiscalYearId`,
  `GET /accounting/report/trial-balance`) read the entries by the `fiscalPeriodId` they carry, so an entry of 00:20 on
  1 January in Sofia made before #1452 was December's there and January's everywhere else. It reads the periods' days
  in the org's zone now (`trialBalanceLines`; a period's stored date is read as its day by `fiscal-range.ts#fiscalDayOf`).
  - ⚠ **The trial balance of a fiscal period or year reads the periods' days in the org's zone, never an entry's
    `fiscalPeriodId`** (`accounting.service.ts#trialBalanceLines`): an entry made before #1452 carries the UTC month's
    period, and every other report counts it in the org's month.
- **A closed period refuses a post.** `ensureFiscalPeriod` returns a period whatever its status, and only the books
  import and the shadow sales checked it: a post by hand and every automatic posting went into closed books.
  - ⚠ **A closed or locked fiscal period, or year, refuses a post and a void** (`accounting.service.ts#closedPeriodReason`,
    409 `period_closed`, the period or year named). Only the period and year of the entry's DAY are read, and a draft
    whose date moves goes to its new day's period (`PUT`, mend 1 below). A draft may still be made in a closed period: it
    moves nothing and no report reads it. The books import and the shadow sales keep their own refusals.
  - ⚠ **An automatic posting into a closed period waits as a draft, never fails** (`auto-journal.service.ts#heldIfClosed`):
    the invoice, payment, movement or till close it is for stands, its entry is a draft with `heldBack` (why), and the
    journal's banner lists it (`GET /journal/postings`, `held`, `heldEntries`). Posting it by hand clears `heldBack`. A new
    automatic posting goes through `createPostingEntry`, or it posts into closed books.
  - Why a draft and not a refusal: a refused posting is thrown, so its job retried eight times and then showed as
    failed, with a driver-like reason, and the entry the document owes was nowhere. A draft holds it, with its number,
    for the accountant to post once the period is open, or to date into an open one.
- **Openings across a period.** A period that held an imported opening left it out: its opening column was what stood
  at the period's first day, and the opening, being no turnover, was nowhere (an empty column for a period across
  December - January, a full year whose books start in July without its opening, a period across 31 December -
  1 January without the new year's). And an entry of the opening's own day dated before its instant (00:20 on 1 January
  in Sofia) was in January's turnover but not in February's opening column, nor in the balance sheet.
  - A period that holds an imported opening, with nothing booked before it, starts at it: the opening is the opening
    column, the turnover what moved from its day on. Never the opening as a movement: it is no turnover. With anything
    booked before it, the period is refused since mend 1 (below).
  - The lines after an opening start at 00:00 of its day in the org's zone (`accounting-books/opening.ts#openingStart`,
    the repository's `startsAt`, which replaces `openingAt`), in the books, the balance sheet and the trial balance as
    of a day.
  - Calendar-dated books (every live shop's) move only in a period that spans an opening: review 2's probe of #1454,
    run on master and here, differs in those periods alone (mend 1 below: those are refused now).
- Tests: `integration/report-org-day.flow` (the four bounds, and the trial balance of a period and a year),
  `integration/books-opening-across-periods.flow` (4), `integration/period-closed-posting.flow` (5: by hand, a locked
  year, a draft whose date moved, an issued invoice through its posting job, a payment, a valuation, a reversal and a
  till's close). Eighteen mutations, each turning one of them red: the four bounds back to UTC, the period's trial
  balance by `fiscalPeriodIds` or on UTC days, the post unchecked, the year ignored, only the period carried, the
  automatic posting not held, the 409 dropped, `heldBack` kept, the banner empty, the reading from the period's first
  day, the opening looked up at that day, the lines after an opening from its instant, the balance sheet without
  `startsAt`, the main book's counters from the period's first day.
- **Review 1 of #1461 (mend 1).** Four of the first cut's rules were wrong or short:
  - **A books period across an opening dropped what was booked before it.** The first cut started such a period at the
    opening, so a December - January period showed January alone, December gone unsaid. A trial balance is drawn
    inside one financial year: such a period is refused now (422 `period_crosses_opening`, "The period crosses the
    opening of 2026: read 2025 and 2026 apart."), in every book and route, and the reports page says so as a message.
    Only a period with nothing booked before the opening (the first year of books) still starts at it.
    - ⚠ **A books period that crosses an imported opening with anything posted before it is refused**
      (`books-ledger.ts#readingOf`, `PeriodCrossesOpeningError`).
  - **A held original's reversal was a plain draft**, listed nowhere: the original posted once its period reopened,
    and nothing undid it. Now it is held too (`original_held`, naming it), listed after it, and posted only after it.
    - ⚠ **An entry is undone by a reversal, never by a void, once its period is closed**
      (`auto-journal.service.ts#createReversalEntry`).
  - **A draft's date change kept its period**, and the post read both periods, so a draft made in a closed November
    and moved to 5 December was refused. Now `PUT` moves it to the new day's period, and only the day's period and year
    are read.
  - **A void went into a closed period**, by hand and by the cash settlement's retire. A void by hand is refused
    (409 `period_closed`); the retire posts a reversal dated today instead, once per entry, held if today's period is
    closed.
  - Also: the banner shows the org's day and posts a held entry; `postingHealth` counts held drafts (`held`); the
    journal entry's server-owned fields are listed (`server-owned.ts#DECLARED_SERVER_OWNED`, its controller declares
    its bodies, so no guard is needed and a body schema that names one fails `unit/server-owned`).
  - The test of an opening in the middle of a year is dropped: the books import writes one opening a year, dated
    1 January, so production cannot hold one.
  - Review 2's master-vs-head probe again: of 432 readings 405 equal master, 18 are now refused (Dec - Jan and
    31 Dec - 1 Jan, in both of its orgs), and 9 differ, all in its synthetic org whose first opening is 1 July with
    nothing before it (the full year and 30 Jun - 1 Jul read that opening as their opening column, the rule above).
  - Tests: `integration/books-opening-across-periods.flow` (4: refused across December - January in every book and
    route, the first year of books read from December, refused across 31 December - 1 January, the Sofia moment of the
    opening's day), `integration/period-closed-posting.flow` (10: P1, a period named in the body, a closed year typed
    by hand, a void by hand, the retire's reversal, the held original and its reversal). Sixteen mutations, each turning
    one of them red: the refusal dropped, the document journal unguarded, the books routes answering 500, a refusal
    with nothing before the opening, the reversal of a held entry left plain, posted before its original, the banner
    newest first or on the UTC day, `PUT` keeping the period, the carried period read too, no year of a day without
    periods, the void unchecked, its 409 dropped, the retire throwing or reversing twice, `postingHealth` without `held`.

## #1461's follow-ups: a withdrawn payment's reversal, a held reversal that follows its original, the document journal across an opening (2026-12-21, #1465)

Review 2 of #1461 reasoned five holes from the code; each has a test now, written first where the review gave a
sequence.

- **A payment taken back in a closed period refused its invoice's attach for ever.** The cash settlement's retire keeps
  such a payment's entry posted and undoes it by a reversal dated today, naming the invoice (`postingKey`
  `retired:<id>`). `ownEntriesOf` took both for the invoice's own posting: the attach to a cash sale was refused ("void
  its journal entry first") while the void was 409 `period_closed`. And an attach whose own retire found today closed
  voided the held reversal as an own draft, leaving the payment in the books undone by nothing.
  - ⚠ **A withdrawn payment's entry and its `retired:` reversal are the payment's, never the invoice's own posting**
    (`cash-sale-invoice.service.ts#ownEntriesOf`, `cash-settlement.service.ts#RETIRED`): an entry keyed `retired:*` and
    the entry its key names are left out, whatever state the reversal is in.
- **A reversal held for its original (`original_held`) was stuck when the original went.** Its original deleted, or
  voided (a draft by the retire or the attach, a posted entry by hand), posting it was refused for ever and the banner
  listed it for ever. It goes the way its original goes now, in the same transaction: deleted with a deleted draft,
  voided with a voided entry (a voided original stays as a trail, and so does its reversal, with its number).
  - ⚠ **A draft entry is voided or deleted through `voidDraftEntry` / `deleteDraftEntry` (`accounting.service.ts`),
    never a bare update or delete**: a reversal held for it goes with it, in one transaction. `voidJournalEntry` does the
    same for a posted entry.
- **A held reversal posted before its re-dated original.** The order guard read only that the original was posted. An
  original dated again after its reversal is refused now, in our words: 409 `reversal_before_original`, "This entry
  reverses JE-…, dated 2026-12-10, after this entry's 2026-12-05: date this entry 2026-12-10 or later, then post it."
  Days in the org's zone; the same day posts.
- **The document journal reads a span across an imported opening.** It has no opening column and adds nothing up, so
  the refusal of #1459 guarded nothing there; the trial balances, the main book and the chronology keep it.
- **`POST /journal` stored a body-named `fiscalPeriodId`** while the close check read the day and the list filtered by
  the stored one. It takes the period of the entry's day now, as `PUT` does since #1461; the body schema no longer names
  it, and `server-owned.ts#DECLARED_SERVER_OWNED` lists it, so a schema that names it again fails `unit/server-owned`.
- **An undo that throws inside `retireAll` is only logged** (pre-existing, not changed): see the PR of #1465. The
  payment's row is already gone from the document when its entry's undo runs, so a throw there leaves the entry in the
  books with nothing listing it; in the attach the throw is not caught, and the attach answers 500 after the invoice is
  attached. A held draft that records it needs a code of its own, and the write that records it can fail as the undo did.
  #1467 moved the undo into the write's transaction instead (below).
- Tests: `integration/cash-sale-attach.flow` (the review's sequence: October closed, the payment taken back, the
  invoice offered and attached; today closed too, the held reversal stays held), `integration/period-closed-posting.flow`
  (16: a draft by hand takes its day's period whatever its body names, and the list of that period holds it; the held
  reversal deleted with its draft, voided with it by the retire, voided with it posted and voided by hand, left held by
  another entry's delete; refused before its re-dated original, posted once dated on its day),
  `integration/books-opening-across-periods.flow` (the document journal and its report read December - January).
  Fifteen mutations, each turning one of them red: `retired:` entries not left out, the original they name counted, the
  reversal counted, the held reversal voided as an own draft; the reversal left behind by a delete, a draft's void and
  a posted entry's void, any original's reversal matched, the delete route and the retire back to a bare write; the
  order unchecked, its 409 dropped; the document journal refused; `POST` honouring a body's period, a body schema
  naming it.

## An entry undone once, and its undo in its document's write (2026-12-21, #1467)

The builder of #1465 left one hole open for a ruling (an undo that throws inside `retireAll`), and the fresh review of
#1466 found three more in the same code: a reversal could undo its original a second time, a held reversal could be
deleted by hand, and two checks had no test that would notice them broken.

- **The undo moved into the document write's transaction.** In the cash settlement the payment's row left the document
  first and its entry's undo ran after; a throw there was only logged, and the entry stood in the books with nothing
  listing it. In the attach to a cash sale the throw was not caught: a bare 500, the invoice already attached, its own
  drafts not voided, no audit entry. Both now run the write and the undo (a void, a reversal, a held reversal) in one
  transaction (`cash-settlement.service.ts#writeWithUndo`), and the reversal is made in it (`PostingOptions.session`:
  the key's entry is looked for first, as a duplicate key inside a transaction aborts it).
  - The first cut's rule: **a withdrawn payment's entry is undone inside the transaction of the write that withdraws it, never after it nor
    before it** (`cash-settlement.service.ts#writeWithUndo`; `retireAutomaticPayments(payments, session)`): the cash
    settlement of an edit, an issue or an import, and an invoice attached to a cash sale. The undo (a void, a reversal, a
    held reversal) commits with the document write or neither does. A failed undo answers 409 `entry_undo_failed` in our
    words (`EntryUndoError`, `spa-fallback.ts`); a refusal of ours is quoted whole. An attach that fails so stays claimed,
    its lease let go, and the next attach resumes it. Before, the settlement only logged the throw (the row gone, the entry
    standing, nothing listing it), and the attach answered a bare 500 with the invoice attached.
  - The edit that asked for the settlement is saved before it, as before: a method changed to a transfer stands, and its
    cash row stays until an undo succeeds (the next edit or issue runs the settlement again).
  - A posted entry is voided with its balances in the same transaction now (`voidPostedIn`), by hand too.
- **A reversal undid its original twice.** The review's probes: a held movement reversal posted after its original,
  then the original voided by hand, took the inventory from 0 to −10; a withdrawn payment's `retired:` reversal posted,
  the payment's period reopened and its entry voided, took the cash to −12. And a `retired:` reversal held
  `period_closed` was not voided with its original.
  - The first cut's rule, replaced by mend 1 (below): **an entry is never undone twice** (`accounting.service.ts#voidPostedIn`, `reversalsOf`): its void is refused
    while a reversal of it stands posted (409 `reversal_posted`, "JE-… is undone by its reversal JE-…, which is posted:
    void JE-… first, then JE-…"), and a reversal held for it of either kind (`original_held`, a withdrawn payment's
    `retired:` one held `period_closed`) is voided with it, in one transaction. Every reversal `createReversalEntry` makes
    names its original in `reverses`. One held before #1467 is linked by `heldBack.originalId` alone, and `postJournalEntry`
    copies that to `reverses` as it posts it; a withdrawn payment's is linked by its key too. A posted `original_held`
    reversal made before #1467 carries no link (its post cleared `heldBack`): its original's void is not refused.
  - `reverses` is on every reversal, a reverted movement's too: an original reverted in an open period refuses its void
    the same way.
- **A held reversal could be deleted by hand** (`DELETE /journal/:id`), leaving its original, once posted, undone by
  nothing.
  - The first cut's rule: **a held reversal is not deleted while its original stands** (`deleteDraftEntry`, 409 `reversal_follows_original`):
    it is posted after its original, or goes with it. Deleted alone, the original, once posted, stood undone by nothing.
- **Two checks had no test that would notice them broken**: the order of a held reversal and its original near midnight
  in the org's zone (read as UTC days, it still passed), and the org in the filter of the held reversals (without it,
  another org's entry naming the same id would go too).
- Read, not changed: the other code that voids or deletes a journal entry by id. The books import deletes an imported
  entry its month no longer holds (`accounting-books/import.service.ts`, `deleteOne` in its `bulkWrite`); imported
  entries are reversed by nothing. `PUT /journal/:id` edits a held reversal's lines and date (the order check holds its date).
- Tests: `integration/period-closed-posting.flow` (23: the held reversal posted after its original refuses its void in
  our words and inventory stays 0, voided first it voids; one linked by `heldBack.originalId` alone keeps the link once
  posted; a `retired:` reversal posted refuses the payment's void and cash stays 0, linked by its key alone too, held it is
  voided with it; a reverted movement's reversal posted beside its original in an open period refuses it the same way; a held
  reversal of either kind refused a delete, deleted with its original; another org's entry naming one by every link left
  alone; the order near midnight in Sofia, one day in Sofia and two in UTC posting, one UTC day and two in Sofia refused),
  `integration/cash-sale-attach.flow` (the undo refused: 409 in our words, the invoice as it was, claimed with its lease
  let go; the undo failing in the machinery's words: 409 in ours; mended, the attach resumes),
  `integration/cash-settlement.flow` (the undo refused: the edit's settlement not made, the payment and its entry as they
  were; the reversal voided first, the next edit withdraws both), `integration/cash-invoice-receipts.flow` (its test of
  the old rule, "the row is gone, and it is logged", now: 409 in our words, the row and its entry kept, the next edit
  withdraws both). Fifteen mutations, each turning one of them red: the
  undo after the commit (settlement, attach), the machinery's or a refusal's own words passed on, its 409 mapping
  dropped, the lease kept on a failure; the posted reversal not refused, its 409 dropped, a reversal naming nothing, a
  post dropping the held link, the `retired:` key not a link, a posted void leaving a held reversal; a held reversal
  deletable, its 409 dropped; the order by UTC day, the held reversals' filter without the org.

**Mend 1 (the fresh review blocked; the coordinator's rulings, one rule: a reversal never stands without its original).**
- **The edit and its undo commit together.** The edit of an issued document was saved, then its settlement's undo
  failed: the answer said the invoice "was left as it was" while its new method stood (the probe: `bank_transfer`,
  `paid`, the cash row still there). The edit's write and the settlement are one transaction now
  (`update-document.service.ts#writeIssued`, `cash-settlement.service.ts#withEntryUndo`, `settleWithin`); the
  settlement's audit entry and event run after the commit (`Settled.after`). An issue's or an import's settlement, whose
  document committed before it, says so ("is saved, and its payments were left as they were"), and an attach "is not
  attached yet".
- **A reversal never stands alone.** The two-step 409 `reversal_posted` went: voiding an original voids its posted
  reversals with it, balances and all, when both periods are open, and is refused (`period_closed`, naming both) when
  either is closed; voiding a reversal alone while its original is posted is refused (`reversal_follows_original`). The
  review's probe T1 (a closed-period retire, its `retired:` reversal voided alone: cash back to 12) is a test.
- **No reversal before its original, by any link.** A plain draft reversal (auto-post off) could be posted before its
  original, and the draft original then deleted (probe T2: inventory −10). Posting any linked reversal waits for its
  original; a draft reversal is not deleted alone while its original stands; a draft original is not deleted under a
  posted reversal (`reversal_stands`).
- **A reversal's lines are not edited** (`PUT /journal/:id`, 409 `reversal_lines`; probe T5); its date still is.
- **An aborted undo moves no balance** (probe T6, a retire of two entries whose second is refused): a test now, red
  with `{ session }` dropped from the void's balance write.
- **The attach refuses inside its transaction** when its own issue draft is no draft any more
  (`accounting.service.ts#voidDraftOrRefuse`; its own entries read in the session), instead of skipping it.
- **Migration `0035-movement-reversal-names-its-original`**: a reverted movement's reversal made before #1467 names its
  original, read from the movements (`journalEntryId`, `reversalOf`, the valuation's posting key), with totals checked;
  a dry run prints the count. Also closes the first cut's open question (a posted `original_held` reversal made before
  #1467 named nothing).
- JE number gaps from an aborted transaction: accepted (FR-22:312), unchanged.
- Tests: `period-closed-posting.flow` (26), `cash-settlement.flow`, `cash-sale-attach.flow` (16, the item-6 race among
  them), `movement-reversal-names-its-original.migration` (2), `cash-invoice-receipts.flow` (294: four tests of the
  second review's finding 5 forced a payment or a hold into the gap between the edit's commit and the settlement's;
  that gap is gone, so what arrives there now waits for the one commit and lands after it, `alongside`).

## A posted entry balances, and a document's discount reaches its lines (2026-12-22, #1535)

- ⚠ **No entry whose debits and credits differ is posted, in its currency or the base one, on any path.** One rule,
  `services/biz/journal-balance` (`balanceProblem`, `settleRounding`): an automatic posting that does not balance waits as
  a draft (`heldBack.code: 'unbalanced'`, on the journal's banner), its document stands; by hand it is refused (400), read
  from the LINES, never from a body's totals; a books opening past a cent is refused whole (422 `opening_unbalanced`). A new
  writer of a posted entry asks it: `unit/journal-balance.test.ts` lists them.
- ⚠ **Only a difference rounding explains is settled, onto the revenue or expense line**, never the counterparty (it owes
  the total) or the VAT (`settlingLineOf`), and it is logged. The bound of an invoice is `documentBound`: a cent a line and
  one more, or half a cent a sum where its lines carry no rounding (`roundsLines`, or a line past two decimals). A wider bound hides
  a wrong figure.
- ⚠ **A draft from before #1535 balances in the base currency alone** (`settleDraft`): its own amounts can be off by units at
  a small rate. A base that balances is what lets it post.
- ⚠ **A save of the journal form replaces every line**: a field a line has and the form or the `PUT` schema does not name is
  lost (`journal-entry-lines.ts`). A test of it runs the app compiled: `aot: false` drops nothing.
- ⚠ **A hold goes only when a person posts the entry**: corrected, it is `ready`, still on the banner. The banner speaks from
  `code`, never `reason` (English). A new code: the enum, the `dal` type, `heldEntries` (counts each), `OwedPostings.vue`.
- Post on the journal form saves unsaved edits first, kept ones put back too (`isDirty` misses those).
- An entry's `totalDebit` and `totalCredit` are in the base currency: the journal's list shows them so.
- ⚠ **A discount is spread over an imported document's lines only where the document gives it**
  (`doc-import/document-discount.ts`): stated, or a whole percent the figures show, and only when its own net, VAT and total
  agree. Any other gap stays, for a person to see. The whole percent is a guess (`guessedDiscount`): its warning says VERIFY,
  which keeps the document out of the pre-selection.

## A split whose home is no store (2026-12-27, #1718, FR-20 before the first shop)

A move refuses an org that keeps a company's books or its payroll (FR-25 §3.11), and since R7 every store kept a share: no
store of a split could move to its own server. The rulings stand and the place changes: the split gets a home that is no
store, which keeps one store's share and all of the payroll, rebuilt there by the same imports. The store's own copy then
goes, by a script that deletes only what it proved the new home holds, in the same run. The whole evening is one test on
made-up data, `books-home-no-store.flow.test.ts`: filled beside the stores, the proofs, a run cut in the middle, the
switch, the night after it, the preflight, and the way back.

**Reviewed the same day, and mended before any use.** The script stopped at its first proof (it never started the services),
could not write its bundle in the pod it runs in, and would have refused over three entries whose unit the accountant had
since changed. The whole evening was then run by the guide's own commands on made-up data of the stores' size (31,005 entries,
79,838 register rows, 46 payroll months, 212,000 documents) under the pod's limits, the way back and a run cut with its
folder lost among them.

**Reviewed again, and mended before the deletion (2026-12-28).** Tried by the reviewer: a person of the payroll changed or
added while the rows went stayed, and the key that opens him was deleted all the same, after which the way back stopped at
`personal_data_locked`. The run now stops before the key while one row of the payroll is left. The advice after a row that
stayed, and after a refusal of a run that had begun, was a new bundle, which could never pass: it is now the row by its id,
and the same command. The till's hold of its printer, written every 5 s, would have read as a loss of the shop: what a live
shop writes by itself is a closed list, counted and said. The home's backup is its file, read again, and not its record.

- ⚠ **A store whose share the home keeps holds no books at all** (`branches[].shareAtHome` in the home and the other
  stores; the store itself is `mode: 'branch'`). A reading of the company's ledger over a split skips it
  (`booksOrgsOf`), or what it still holds counts twice; a reading of the stores' DOCUMENTS (the sales register, the
  purchase comparisons) goes over every branch, that one too. A new reader over `branches` says which it is.

- ⚠ **`books-out` first, the link after.** `link-books` refuses such a store while `companyBooksHeldIn` answers, and so
  does a move's preflight (`not_books`). A new model only the books write joins `books-held.ts` and
  `BOOKS_NEVER_CLONED`; `books-out` takes its models from the second.

- ⚠ **What `books-out` proves is content, a field at a time** (`books-proof.ts`): a field is compared unless `IGNORED`
  names it, and an id is compared by what it stands for. A new reference from a books row to another one is named in
  `namesOf`, or the same books read as different in every org.

- ⚠ **`WORDING` is a closed list, `lines.unit` alone**: an entry that differs in nothing else is counted, said and stops
  nothing, since the import takes a line's unit from the analytic of the day and never writes an unchanged document again.
  Any other field stops. A field joins it only when it comes from outside the document's own content and no amount or
  quantity hangs on it.

- ⚠ **A row goes only as the bundle holds it.** Both orgs are read once more right before the first row goes, each row again
  as it goes, and the home after the last. A new model `books-out` takes is compared by a part of `PARTS`, or the run
  refuses it (`unproven_rows`), or `NEVER_PROVEN` says why not.

- ⚠ **`books-out` runs in the ops pod: 2 GiB, and the uploads read-only.** All it writes is in the folder of the bundle,
  tried first; the store is never whole in memory (`buildBundle`'s `workDir`, `verifyBundleInParts`). The pod's folder goes
  with the pod, so the bundle and the list of ids are copied off, and `--execute` takes the checksums of the COPIES. ⚠ A
  test of it starts the SCRIPT from the first proof on: in a test's own process the services are ready, and hid that the
  script never started them.

- ⚠ **Every run of `import-payroll.ts` sends every person and contract, whatever `--months` says**: the last run writes them.
  Months without `--books` first, the `--books` run last, or every contract and every month that names one differ.

- ⚠ **The payroll goes back into an org only 5 minutes after `books-out` took its key**: the server keeps a vault that long
  (`VAULT_TTL_MS`), the script runs in another process, and a person sealed with the deleted key opens for nobody.

- ⚠ **Never restore the store's bundle to undo it**: that takes the shop's own documents back too. The way back is the
  old link and the same imports again (`docs/guides/books-split-rollout.md` §8).

- **The commands.** `scripts/link-books.ts --split --home-no-store --home <new> --at-home <store>:<CODE> … --from <old
  home> [--home-only]`, then `scripts/books-out.ts bundle` and `out`: dry runs by default, counts and months only.

## A payroll run's amounts are of the period they were calculated for (2026-12-29, #1814)

A run calculated for November could be given December's dates, saved and approved: November's amounts on December's
payslips. Under the Bulgarian engine, calculating it again still took November, from the run's `periodCode`. The
server's rule since at least February 2026; no organisation in production had a calculated run of its own.

- ⚠ **A run's amounts belong to the period and the currency they were calculated for** (`PayrollRun.calculatedFor`, #1814).
  `editPayrollRun` is the one way to change a run: another period or currency takes the amounts off and makes it a
  draft. `approvePayroll` refuses a run whose `calculatedFor` is missing or another (400 `amounts_not_of_period`). A new
  field a calculation reads from the run joins `basisOf`, or a run keeps amounts it no longer explains.

- ⚠ **A calculation never reads the run's `periodCode`**: that is what the last calculation left. The month is that of
  `period.from`. Only what reads a run that has its amounts asks `periodCodeOf`.

- **What changes after a calculation without a word** (#1814, known): the people and their salary, deductions,
  contracts, absences and reliefs, the organisation's rates and engine, a parameter's row. Calculate again takes them
  in. ⚠ Approval does not compare them on purpose: a run of November is approved in December, and a leaver or a raise of
  December would refuse it, and calculated again it would lose the leaver.

## Received goods corrected after their stock entry was made (2026-12-30, #1841)

A bill of 3,200 pieces entered at 0.9509 and corrected to 0.0951 left its stock entry at 3,042.88, with 304.32 on the shelf. A receipt by
hand refused the edit instead.

- **Now** both take the correction, and an entry for the difference goes with it (`services/biz/postings/movement-correction.ts`).
  An organization without stock accounts gets none, and nothing on its documents is different.

| 10 at 30.00 beside 100 at 2.00, corrected to 3.00 (else as said) | bill before: account, shelf | by hand before | now, both |
|---|---|---|---|
| nothing sold; the entry posted, or a draft | 500, 230 | refused | 230, 230 |
| the entry still owed | 230, 230 | refused | 230, 230 |
| 100 at 3.00, 40 sold, corrected to 1.00 | 180, 60 | refused | 60, 60 |
| 100 at 3.00, all sold, corrected to 1.00 | 0, 0 | refused | 0, 0, no entry |
| the same, then voided | -300, -100 | refused | -100, -100 |
| came in at nothing, priced at 3.00 | 200, 230 | 200, 230 | 230, 230 |
| its draft entry deleted by hand | 200, 230 | refused | 230, 230, a draft again |
| 2 at 3.00 and 18 at 5.00 of one article alone, 15 sold, the first to 1.00 | 24, 25 | refused | 25, 25 |
| 5 sold before 10 came at 30.00, corrected to 3.00 | 290, 15 | refused | 20, 15, as if it had come at 3.00 |
| the books of the day and of today closed | 500, 230 | refused | refused, said before the edit |

- A sale booked at the old cost is not costed again, and the bill's own entry (payable, expense, VAT) stays as posted.
- Tests: `integration/price-corrected-after-entry.flow.test.ts`, with random orders of receipts, corrections, sales and voids.
- The review found what the first version booked wrong: one article on two lines (its second line's level counted too), a draft
  entry deleted by hand (the difference alone), and an entry voided while the edit ran (the correction left alone, 21 of 25).

## Returns by hand, and a stock entry's draft deleted by hand (2026-12-31, #1881, #1885)

Where the stock account and the shelf still moved apart. Only an organization with stock accounts is touched, and nothing stored
was changed.

| 10 at 2.00 on the shelf, then (else as said) | before: account, shelf | now |
|---|---|---|
| 5 returned by hand at 2.00 | 20, 30 | 30, 30 |
| 5 returned by hand at 3.00 | 31.67, 35 | 35, 35 |
| 5 returned by hand at 0 | 26.67, 20 | 20, 20 |
| 10 at 0 on the shelf, 5 sent back to the supplier, 3.00 typed | -15, 0 | 0, 0 |
| 100 at 3.00, 40 sold, 60 at 2.00, the first draft deleted, voided | 0, 50 | 50, 50 |

- **The cause of the first four**: the shelf took the goods in at the cost on the line, and the entry read that figure as a sale
  price and looked for another: the average after the goods, or what the article is bought at.
- **A draft deleted by hand** came back at every later correction, and nothing said so. It comes back once, on the journal's banner
  (`made_again`), which says that a second delete keeps it out, and the goods with it.
- **Goods owed an entry, corrected, then reverted** made four entries, two of them in the audit log; now all four are. They stay
  four: each says what happened on its day.
- **Also right by the shelf now**: a customer's credit note is booked at what the shelf took (it read the average after the goods, the
  purchase price, or nothing); a supplier's credit note for goods that lie at 0 books nothing; free goods part sold, then taken back.
- **A return that booked nothing can be edited**, and what it is worth then is booked with the edit.
- **Not solved** (older): goods corrected in price while they were back at the supplier, then taken back; the sale of goods at cost 0.
- **Not changed**: a return by hand goes onto the shelf at the cost a person typed, and so moves the average; a credit note's goods
  come back at what they left at.
- Tests: `integration/stock-entry-by-hand.flow.test.ts`, with random orders of all of it (`STOCK_RUNS`, `STOCK_SEED`).
