---
paths:
  - "packages/api/src/accounting/**"
  - "packages/web/src/modules/accounting/**"
  - "packages/api/src/payroll/**"
  - "packages/web/src/modules/payroll/**"
  - "packages/services/src/biz/payroll/**"
  - "packages/services/src/biz/personal-data/**"
  - "packages/services/src/biz/vat-files/**"
  - "packages/services/src/biz/accounting-books/**"
  - "packages/services/src/biz/postings/**"
  - "packages/services/src/biz/*journal*"
  - "packages/services/src/biz/accounting*"
  - "packages/config/src/cp1251*"
  - "scripts/*payroll*"
  - "scripts/*vat*"
  - "scripts/*books*"
  - "scripts/*product-groups*"
  - "scripts/*posting-rules*"
  - "scripts/*shadow*"
  - "scripts/*purchases*"
  - "scripts/*purchase-receipts*"
---

# Rules and traps: Accounting, payroll and sealed personal data

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/accounting.md`](../../docs/history/accounting.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Personal data is sealed (FR-25 §3.12)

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

- ⚠ **An audit entry of payroll keeps field names only** (FR-25 §3.11, #1387): `audit-log.service.ts#storedChanges`,
  where every entry is stored, writes each change's old and new values as `[REDACTED]` for `module: 'payroll'` or a
  payroll entity type, a create's looked-up values included. It keeps exactly an id (a `…Id` field holding one), a
  status word, the employee number and a reveal's reason from its closed set (`PAYROLL_REVEAL_REASONS`, which
  `REVEAL_REASON` is built from). A field that is not a person's joins `plainPayrollValue` there, never a caller's own
  diff: a caller cannot opt out.

- ⚠ **The employee number is never an ЕГН** (#1387): it is kept in clear in every payroll entry and names each
  employee entry. `payroll/employee-number.ts#employeeNumberIsNationalId` (ten digits whose checksum holds, with or
  without separators, or as a run inside the number) is refused, 422 `employee_number_is_national_id`, on the
  employee's create and update and in every import, before anything is written (the import checks each number it
  would give first). A new path that writes `employeeNumber` asks it too.

- ⚠ **A payroll entry's `entityName` is never free text** (#1387): the record's number (an employee's) or a label the
  code makes (a run's `runAuditName`: its period and kind, never its `name`; an import's counts or month). A field a
  person typed (a run's name, a contract's number, a timesheet's description) never names an entry.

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

- **Import** (§5.1): `scripts/import-payroll.ts` opens the sealed files in memory and posts to
  `POST payroll/import/{employees,contracts,months}`, which need `payroll.import` and `payroll.personal`.
  `dryRun` is the default of the routes too. A month is replaced whole, and answers in counts. A line is a
  person on a contract (§11): a row goes to the contract in force on its field 9, and two rows landing on
  one contract refuse the month. ⚠ What an import prints, logs or audits is counts and month names, never a
  person.

- ⚠ The CP1251 codec is `config/cp1251` (`fiscal/cp1251` re-exports it): `services` cannot import `fiscal`,
  which depends on it.

## VAT files (2026-11-03, FR-25 R2)

LGR holds the filed Bulgarian VAT registers as data, and regenerates the NRA's files from them byte for byte: `DEKLAR`, `PRODAGBI`, `POKUPKI`, `VIES`. **LGR never files**: it produces the files, a person files them, and it records who, when and the acknowledgement (FR-25 D7). Plan and record: `docs/fr/FR-25-books-payroll-and-bg-filings.md` §7.1, §7.2, §9.

- ⚠ **Integer cents, keyed by official code** (`02-10`, `01-20`). `codec.ts` refuses what does not fit its width or Windows-1251, and never truncates. A `VatFileError` names the field and the record, never the value: these messages reach terminals and transcripts.

- ⚠ **A VAT file is not stored.** The rows are the record; a download regenerates and must equal the recorded `sha256`, or it answers 409 `vat_return_stale`. A change to a layout must keep the filed months regenerating.

- ⚠ **A return with a `kind` belongs to its flow**: the generic `PUT`/`DELETE` on `tax-return` refuse it (409), or `accounting.write` could do what `accounting.file` guards.

- ⚠ **Never `select: false` on a field a filed month needs.** The backup bundle reads every model through Mongoose (`tenantCollections()` → `.find({ orgId })`), so it would lose the field, and the VIES declarant's ЕГН with it. It is an ordinary field, left out of JSON by `withoutPersonalId`.

- ⚠ **`config/cp1251` is the one codec.** `fiscal/cp1251` re-exports it: `fiscal` depends on `services`, so `services` cannot import `fiscal`.

- The gate: `bun run scripts/compare-vat-files.ts --dir <nap/vat dir>`. The import: `bun run scripts/import-vat-files.ts --org <slug> --dir <nap/vat dir> [--execute]`, dry run by default. Both print months and counts, never an amount, a partner or a document number.

## A company's books, imported as booked (2026-11-03, FR-25 R1)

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

- ⚠ **The books bound a period in the org's zone** (`books-ledger.ts#daysOf`, #1452), as every accounting report
  does: a journal entry's `date` is not always a calendar date (a till sale's entry keeps its moment). An imported
  opening keeps 00:00 UTC of its day, after the zone's 00:00 east of UTC, so the lines after it start at 00:00 of its
  day in the zone (`accounting-books/opening.ts#openingStart`, `startsAt`, #1459), and an entry's fiscal period is the
  org's month (`ensureFiscalPeriod`). The rule in full: [`reporting.md`](reporting.md), „A report's today …".

- ⚠ **`contactId` belongs on a line whose analytic has a Contact.** The balance sheet splits 411 and
  401 by it; without it a debtor and a customer who paid in advance are netted, and the sheet still
  balances. Only an account with `balanceSide: 'both'`, or none set, is split: cash paid to a supplier
  names the supplier on 501 too, and that is still cash.

- **The commands.** Sys-admin, on global: `scripts/link-books.ts --books <slug> --create "<name>"
  --branch <slug>:<CODE>:<series> [--execute]`. Then, with an admin of the books org,
  `scripts/import-accounting-books.ts` (dry run by default; a dry rerun with `unchanged` equal to
  `entries` is the proof of a re-import) and `scripts/compare-accounting-books.ts`, which prints
  "equal" or counts, never an amount, so its output can go in a public PR.

## A product's accounting group (2026-11-19, FR-25 R3)

- ⚠ **Never change or remove a `ProductGroupMap` row the accountant owns**: `source: 'accountant'`, or any
  row with a `reviewedAt`. Learning writes only `exact` and `learned` rows, and each write names the row as
  it was read, so a row the accountant takes in the meantime is skipped and counted, never overwritten.

- ⚠ **A conflict is never mapped.** A product whose documents name two groups gets no learned row, and
  loses the one it had: it is for the review queue, which reads conflicts from the same evidence.

- `rule` and `ai` rows are suggestions: coverage and posting go by `exact`, `learned` and `accountant`
  (`POSTABLE_SOURCES` in `product-groups.ts`).

- ⚠ **A document that fits only against an automatic anchor never teaches a new row.** It is counted as
  `anchor_contradicts` and goes to the conflict path: a learned product becomes a conflict and its row is taken away,
  an exact row keeps its group with the document in its `conflictCount`. A document that fits only without the
  accountant's rows teaches nothing, and the rows stay as they are (`accountant_contradicts`).

- ⚠ **Partition's anchors are the run's own**: the accountant's rows, the exact names and what this run learns. Never
  feed it the learned rows an earlier run stored: a run would depend on the one before it, and a second run would no
  longer plan nothing.

- ⚠ **Never leave a goods line out to make the sums meet.** A goods line the books carry as a service is exactly the
  line that must not be taught: when LGR's goods total is not the books', the document teaches nothing.

## A store's sales posted into the shadow ledger (2026-11-20, FR-25 R3, slice 3)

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

- **The commands.** `scripts/seed-posting-rules.ts --org <slug> [--execute]` once per books org, then
  `scripts/post-shadow-sales.ts --org <slug> --from <day> --to <day> [--execute]`. Both are dry runs by default
  and print counts only; the dry run's self-check against the accountant's entries is what to read before any
  `--execute`.

## The review queue of a product's group (2026-11-20, FR-25 R3, slice 2)

- ⚠ **No write of the review queue reads its cache.** The evidence a pod keeps only lists; each write reads the row
  from the database and is conditioned on the row the page showed (`expected`, its `updatedAt` or null), so a stale
  listing is refused (409 `row_changed`), never written from.

- ⚠ **The queue's cache key is everything a learning run reads** (`readStamps`: the books' sales entries, the sales
  documents and the till's, the document files, the products, the goods groups, the accountant's rows, the books link,
  the day). A new input to `loadLearning` joins the stamps, or the queue shows a reading that no longer holds for up to
  30 minutes.

- ⚠ **An evidence document's `day` is its UTC midnight: `formatDate(day)`, with no `timeZone`.** The formatter reads a
  UTC midnight as that day wherever the browser is; a zone made it a moment, and east of UTC the page showed the day
  before. A decision's `reviewedAt` is the opposite, a moment: `formatDateTime`, never the date-only `day()`.

- ⚠ **A row posts only on a goods group still active** (`postsBy(after, activeGroups)`, `stateOf`). Slice 3 refuses
  a line whose group was switched off (`group_inactive`), the accountant's row too. So such a row is listed with the
  work (`unmapped`, or `conflict`), its group shown inactive, and coverage counts its sales as no group. A done state
  on a row that cannot post hid the product from the accountant while every document of it waited.

- ⚠ **The org a sign-in returns has no `settings`; `/auth/me` brings them.** Until then `isBooksOrg` is false, so the
  page waits for them (`settingsKnown`) before it says the org keeps no books or asks for the queue.

- Confirm only an `exact` or a `learned` row: slice 3 posts by `POSTABLE_SOURCES`, so a reviewed `rule` or `ai` row
  would be the accountant's and post nothing. The accountant sets those.

## Books against shadow, a month at a time (2026-11-20, FR-25 R3, slice 5)

- ⚠ **A document of a month is that month's entries under its number, each ledger's summed.** The books' invoice and
  its annulment are one document, and so are the shadow's posting, its reversal and its next revision; a void in a
  later month is that month's reversal, never a rewrite of the month of issue. A document whose entries of the month
  cancel out is not held in that month. Read across months, a void would count twice.

- ⚠ **The filed side of the register is the store's own rows only: a ten-digit number in its series, of a document
  type.** The home's register also holds the other store's rows, the tills' months and the protocols; read whole, they
  would all count as filed and not in the shadow.

- **The command.** `scripts/compare-books-shadow.ts --org <store slug> --from YYYYMM [--to YYYYMM]`: read-only, counts
  only. Before `post-shadow-sales.ts --execute` has written a month, every books document of it is the books' alone.

## Payroll into the split's home (2026-11-20, FR-25 P1)

- ⚠ **A books org's test copy leaves its payroll out, and only then may it hold a key.** Every model the payroll keeps
  is in `BOOKS_NEVER_CLONED` (people, contracts, absences, leave, runs, payslips, timesheets, elements), and
  `refusedSourceModels` stops refusing a books org that holds a `PersonalDataKey`. Any other org holding one is still
  refused, and so is a books org the day it stops keeping books. A new sealed model (`SEALED_PATHS`) joins that list,
  or `org-clone.flow.test.ts` fails.

- ⚠ **The copy leaves the books' lines of the audit trail out too (2026-11-29).** Everything an org that keeps books
  writes to its trail under the `accounting` or `payroll` module (`policy.ts#BOOKS_AUDIT_MODULES`) is the books: an
  entry corrected by hand names its amounts, a group's cost override the unit cost and the reason, a payroll reveal the
  reason typed. Taken by module, so a new kind of entry there is left out by default. `org-clone.ts leaks` counts a copy
  of one, and `org-clone.ts purge-books` takes out what an earlier sync copied (a sync never deletes): a dry run prints
  the count, an execute takes one pair and that count (`--expect`), and touches only copies, never the test org's own.

- ⚠ **A store of a split never takes payroll:** the import answers 409 `payroll_in_home`, on top of
  `payroll_engine_not_set`. A store's share would declare part of the company.

- **Who reads it is roles:** in the home, every member whose role holds `payroll-people` does, an Administrator
  included. A person who should not gets a role without it.

## The payroll lists export, and a payslip prints (2026-11-23, #830)

- ⚠ **A payroll export prints no pay of a person and nothing sealed.** Its columns are a list of their own, narrower
  than the list's answer: no base salary, no masked ЕГН, no payslip amount (sealed or not), no run line; a run's totals
  stay. The screens show salary and a generic payslip's amounts to the same role, but a file of everyone's pay is the
  owner's decision, and then a column each.

- ⚠ **A sealed payslip's PDF is a reveal.** It needs `payroll-people.reveal` (the route rule asks only the list's
  `payroll-people.view`, for the generic run's payslip) and a reason, and writes the row `/reveal` writes
  (`action: 'reveal'`, field `sealed.pdf`, the reason, never the value) before the file leaves. No row, no file.

## The shadow's cost no longer takes the books' cost of a sale in (2026-11-24, FR-25 R3, slice 3)

- ⚠ **The books' cost of a sale is what the shadow is checked against, never what it is built from.** A reading of
  the books that feeds the shadow's cost takes what came in (the opening, purchases, discounts, returns to the supplier)
  at their value, and the quantities of what went out, never the value the books put on a sale.

- ⚠ **Within a day, goods in come before goods out.** A first cut took a day's sales out at the average the day
  starts with, the unit they post at. On a group bought to order, nearly all of a day's purchase leaves the same day:
  what was left then carried the difference between the purchase's price and the old average on a few units, and a
  later return to the supplier made that average run away. After a shortfall, what is left after a purchase costs what
  came in, and a group still short keeps its last average; goods sent back to the supplier go back at the average.

## A filed month of purchases against LGR's bills (2026-11-24, FR-25 R4, slice 1)

- ⚠ **The supplier's number on a bill is `reference`, never `invoiceNumber`.** The Files pipeline and the bill form
  keep the supplier's number there; `BILL-…` is LGR's own number, a counter unless the supplier's was all digits.

- ⚠ **A bill can be in any org of the split.** The books keep every purchase in the home, but each store enters the
  bills for what it receives. Reading only the home counts a store's bills as missing.

- ⚠ **`--details` prints real document numbers and VAT numbers.** Its output is for the person running it; only the
  counts go in a PR, an issue or the spec.

- **The command.** `scripts/pair-purchases.ts --org <slug> --period YYYYMM [--details]`: read-only, no `--execute`,
  counts only.

## The accountant's override of a group's average cost (2026-11-25, FR-25 R3)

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

- **The commands.** Accounting → Group costs (or `/org/:orgId/accounting/group-costs`) in the home, then
  `scripts/post-shadow-sales.ts --org <slug> --from <the override's day> --to <day> [--execute]` for each org of the
  split; its "Cost basis" line counts the overrides applied.

## A card at the counter, on the cash account (2026-11-25, FR-25 R3, slice 3)

- ⚠ **A card at the counter is booked on `501`, as cash is.** The books code a document paid at the counter `1` and
  debit `501` what was paid, whatever the means: `sales.<kind>.card` books what LGR recorded as paid by card at the
  counter on the document's day, after the cash. It is a rule of its own, so the accountant can point it elsewhere.

- ⚠ **A real run refuses while the org lacks a rule the seed holds.** Without it every document that needs it is
  refused, and a refused document's live posting is reversed: a run at a newer seed before `seed-posting-rules.ts`
  would take the card sales out of the shadow. A dry run reads the missing rules from the seed and counts them.

- **After a rule is added to the seed**, `scripts/seed-posting-rules.ts --org <slug> [--execute]` adds only the rules
  an org lacks, then the next `post-shadow-sales.ts` over the months reposts the documents the new rule changes. Seed
  first: the run's dry run plans the same before and after, the real run refuses before.

## A filed month of purchases against the stores' goods receipts (2026-11-25, FR-25 R4, slice 2)

- ⚠ **A receipt's `reference` is the store program's number, never the supplier's.** Pair a receipt on partner, day and
  amount; a receipt has no field for the supplier's invoice number.

- ⚠ **A receipt is net, and worth its lines' unit cost.** Compare it with a row's base (`03-31` + `03-32`) and count a
  match to the gross apart. Only a receipt booked by the API import carries the supplier's prices; a PDF receipt of an
  existing article and the negative half of a разписка are at average cost.

- ⚠ **A receipt whose `invoiceId` names an outgoing document is a sale taken back**, never a purchase: leave it out.

- **The command.** `scripts/pair-purchase-receipts.ts --org <slug> --period YYYYMM [--details]`: read-only, no
  `--execute`, counts only; `--details` names rows and movements, for the person running it.

## A наложен платеж as the books book it, and a switch over a rule (2026-11-25, FR-25 R3, slice 3)

- ⚠ **A наложен платеж is booked as paid on its day, its whole total.** `sales.<kind>.cash_on_delivery` books
  `D501 K411[partner]` what the counter did not take of the total that day, so a same-day payment is never booked twice;
  the courier's money recorded on a later day is a receipt of its own.

- ⚠ **Its rule is the one switch: off, a наложен платеж posts as LGR holds it.** A rule that is off is ignored, and a
  document that then lacks a rule for an amount it has waits (a payment LGR holds, a line, the VAT). A наложен платеж
  has no such amount in LGR until the courier pays, so it posts with nothing paid instead. A switched rule is the
  accountant's, a seed never turns it back, and what is posted changes only when a run covers its day.

- **Switching a rule:** `scripts/switch-posting-rule.ts --org <slug> --code <code> --on|--off [--execute]`, then
  `post-shadow-sales.ts` over the months it touches, dry run first.

## The shadow posted each night (2026-11-27, FR-25 R3)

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

- **By hand:** `scripts/post-shadow-sales.ts --org <slug> --nightly [--execute]` is the same night, its window and its
  bound: a dry run says whether the bound would hold it, and `--execute` exits 3 when it does.

## Personal data stays off a store's server (2026-12-19, FR-25 §3.11, #1387 S1)

- ⚠ **`forOrg` never makes a fresh key row for an org that already holds sealed values.** Its row was lost or set
  aside, and a new key would orphan every value sealed under the old one: the org is locked by name
  (`PersonalDataLockedError` naming the org and the model) until the row is restored.
- ⚠ **A master holds no `PERSONAL_DATA_KEK`, and its supervisor makes none** (`config.rs#api_secrets`). The custody
  design (a KEK per node, keys sealed across a move) and the review that set it aside are in #1387's comments: if the
  owner ever lets a master hold personal data, the recovery key (S2) comes first.
- On a master `forOrg` refuses first, 409 `personal_data_on_lgrai_only` (`PersonalDataOffMasterError`), never the
  KEK's words; a move's preflight (`personal_data_stays`), the master's import and a restore on a master refuse
  personal data too (`personal-data/sealed-paths.ts`).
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

## A closed period refuses a post and a void; a books period never crosses an opening with entries before it (2026-12-21, #1459)

- ⚠ **A closed or locked fiscal period, or year, refuses a post and a void** (`accounting.service.ts#closedPeriodReason`,
  409 `period_closed`, the period or year named). Only the period and year of the entry's DAY in the org's zone are
  read, never the `fiscalPeriodId` it carries, and a draft takes its day's period when it is made (`POST`, whatever its
  body names, #1465) and when its date moves (`PUT`). A draft may still be made in a closed period: it moves nothing and
  no report reads it. The books import and the shadow sales keep their own refusals.

- ⚠ **An automatic posting into a closed period waits as a draft, never fails** (`auto-journal.service.ts#heldIfClosed`):
  the invoice, payment, movement or till close it is for stands, its entry is a draft with `heldBack` (why), and the
  journal's banner lists it (`GET /journal/postings`, `held`, `heldEntries`, by day, on the org's day, with Post), as
  does the node's `postingHealth` (`held`). Posting it by hand clears `heldBack`. A new automatic posting goes through
  `createPostingEntry`, or it posts into closed books.

- ⚠ **An entry is undone by a reversal, never by a void, once its period is closed**
  (`auto-journal.service.ts#createReversalEntry`). The reversal of a HELD entry is held too (`original_held`, naming
  it): a plain draft would be lost, listed nowhere, and the original, once posted, undone by nothing. It posts only after
  its original (409 `original_held`) and on or after its day (409 `reversal_before_original`, #1465), and goes the way
  its original goes: deleted with its deleted draft, voided with it voided (#1465, below), never deleted alone (#1467). The cash settlement's retire voids a payment's entry in an open period and, in a
  closed one, posts a reversal dated today, once per entry (`postingKey` `retired:<id>`), held if today's period is
  closed.

- ⚠ **A books period that crosses an imported opening with anything posted before it is refused**
  (`books-ledger.ts#readingOf`, `PeriodCrossesOpeningError`, 422 `period_crosses_opening`: "The period crosses the
  opening of 2026: read 2025 and 2026 apart."), in every book that adds up: the trial balances, the main book and the
  chronology, through the reports and `/accounting/books/*`. The document journal adds nothing up and has no opening
  column: it reads such a period (#1465). A trial balance is drawn inside one financial year,
  and the opening restates the year before: read from its first day such a period counts December twice, read from the
  opening it drops December unsaid. With nothing posted before the opening (the first year of books) the period starts
  at it: the opening is its opening column, the turnover what moved from its day on. Never the opening as a movement:
  it is no turnover. The reports page shows the refusal as a message (`reports.runner.periodCrossesOpening`).

- ⚠ **The trial balance of a fiscal period or year reads the periods' days in the org's zone, never an entry's
  `fiscalPeriodId`** (`accounting.service.ts#trialBalanceLines`): an entry made before #1452 carries the UTC month's
  period, and every other report counts it in the org's month.

## #1461's follow-ups: a withdrawn payment's reversal, a held reversal that follows its original (2026-12-21, #1465)

- ⚠ **A withdrawn payment's entry and its `retired:` reversal are the payment's, never the invoice's own posting**
  (`cash-sale-invoice.service.ts#ownEntriesOf`, `cash-settlement.service.ts#RETIRED`): an entry keyed `retired:*` and
  the entry its key names are left out, whatever state the reversal is in. Taken for the invoice's own, they refused its
  attach to a cash sale for ever (the original cannot be voided in its closed period), and the attach voided a held
  reversal as an own draft, leaving the payment undone by nothing. They are left out even when the reversal is voided:
  a reversal is voided only with its original (#1467, below), so then both are.

- ⚠ **A draft entry is voided or deleted through `voidDraftEntry` / `deleteDraftEntry` (`accounting.service.ts`),
  never a bare update or delete**: a reversal held for it goes with it, in one transaction. `voidJournalEntry` does the
  same for a posted entry. Left behind, the reversal was refused for ever and listed on the banner for ever. Inside a
  caller's transaction (#1467), the same is `voidDraftIn` / `voidPostedIn`.

## An entry undone once, and its undo in its document's write (2026-12-21, #1467)

- ⚠ **A document write and the undo of the journal entries it takes back are ONE transaction**
  (`cash-settlement.service.ts#withEntryUndo`, `retireAutomaticPayments(payments, session)`): an edit of an issued
  document with the cash settlement it asks for (`update-document.service.ts`, `settleWithin`: the edit's own write is
  in it), an issue's or an import's settlement, an invoice attached to a cash sale. A failed undo answers 409
  `entry_undo_failed` in our words (`EntryUndoError`, `spa-fallback.ts`), a refusal of ours quoted whole, and says what
  stands: an edit "was left as it was"; an issue or import "is saved, and its payments were left as they were"; an attach
  "is not attached yet" (claimed, its lease let go, its goods back already). The settlement's audit entry and event run
  after the commit (`Settled.after`). Before mend 1 the edit was saved first, and kept beside a 409 saying it was not.
  The attach voids its own issue draft in that transaction or refuses (`voidDraftOrRefuse`): one posted meanwhile,
  skipped, left the sale in the books twice.

- ⚠ **A reversal never stands without its original** (`accounting.service.ts`; any link: `reverses`,
  `heldBack.originalId`, a `retired:<id>` key, `reversedIdOf` / `reversalsOf`):
  - an original's void takes every reversal of it, in one transaction (`voidPostedIn`, `voidDraftIn`,
    `reversalsGoWithIn`): a draft voided, a posted one voided with its balances, the whole refused (409 `period_closed`,
    naming both) while either's books are closed;
  - a reversal is not voided alone while its original is posted, nor deleted alone while it stands (409
    `reversal_follows_original`), not posted before it nor dated before its day (409 `original_held`,
    `reversal_before_original`), and its lines are not edited (`PUT /journal/:id`, 409 `reversal_lines`; its date is);
  - a draft original is not deleted under a posted reversal (409 `reversal_stands`).
  #1467's first cut refused the original's void until its posted reversal was voided by hand: between the two steps,
  or stopped after the first, the original stood undone by nothing (cash back to 12). JE number gaps from an aborted
  transaction are accepted (FR-22:312).

- ⚠ **A reverted movement's reversal made before #1467 named nothing** (a held one lost `heldBack` when posted): migration
  `0035-movement-reversal-names-its-original` links it from the movements (the reversal movement's `journalEntryId`;
  its `reversalOf` movement's `journalEntryId` or `stock.movement.confirmed:<id>` entry), never from a description. A
  withdrawn payment's is linked by its key. So every reversal LGR made is linked.

## A posted entry balances, and a document's discount reaches its lines (2026-12-22, #1535)

- ⚠ **No entry whose debits and credits differ is posted, in its currency or the base one, on any path.** One rule,
  `services/biz/journal-balance` (`balanceProblem`, `settleRounding`): an automatic posting that does not balance waits as
  a draft (`heldBack.code: 'unbalanced'`, with the two sums; on the journal's banner), its document stands; by hand it is
  refused (400), read from the LINES, never from the totals a body states; a books opening past a cent is refused whole
  (422 `opening_unbalanced`). A new writer of a posted entry asks it: `unit/journal-balance.test.ts` lists them.
- ⚠ **Only a difference rounding explains is settled, onto the revenue or expense line**, never the counterparty (it owes
  the total) or the VAT (`settlingLineOf`), and it is logged. The bound of an invoice is `documentBound`: a cent a line and
  one more, or, where the document says its lines carry no rounding (`roundsLines`, or a line past two decimals), half a cent
  a sum; half a cent a figure on a till's close; half a cent a line rounded into the base currency. A wider bound hides a
  wrong figure.
- ⚠ **A draft from before #1535 balances in the base currency alone** (`settleDraft`): in a foreign one its own amounts can be
  off by more than a cent, by units at a small rate. A base that balances is what lets it post.
- ⚠ **A save of the journal form replaces every line**: a field a line has and the form or the `PUT` schema does not name is
  lost (`journal-entry-lines.ts`: currency, rate, partner). A test of it runs the app compiled: `aot: false` drops nothing.
- A hold is shown in the person's language from its `code` and figures, never from `reason` (English, for the log).
- ⚠ **A hold goes only when a person posts the entry**: corrected, it is `ready` and still on the banner, for nothing else
  lists a draft. A new code goes in the enum, the `dal` type, `heldEntries` (its count adds each code) and `OwedPostings.vue`.
- **Post on the journal form saves unsaved edits first** and posts nothing when the save is refused; edits kept and put back
  (`?restore=`) count as unsaved, which `isDirty` does not say.
- An entry's `totalDebit` and `totalCredit` are in the base currency, on every path: the journal's list shows them so.
- ⚠ **A discount is spread over an imported document's lines only where the document gives it**
  (`doc-import/document-discount.ts`): stated, or a whole percent the figures show, and only when its own net, VAT and total
  agree. Any other gap stays: it is as likely a line read wrong, and spread away nothing would show it. The whole percent is
  a guess (`guessedDiscount`): its warning says VERIFY, which keeps the document out of the pre-selection.
