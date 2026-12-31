---
paths:
  - "packages/services/src/biz/invoice-number*"
  - "packages/services/src/biz/yearless-numbers.ts"
  - "packages/services/src/biz/sequence*"
  - "packages/services/src/biz/{org-day,journal-number,number-year-lock}.ts"
  - "packages/ui-shared/src/{composables/useOrgDay,format/org-day}.ts"
  - "packages/services/src/biz/number-clash*"
  - "packages/db/src/plugins/invoice-number-parts*"
  - "packages/db/src/models/invoice*"
  - "packages/migrations/src/migrations/*invoice-number*"
  - "packages/services/src/biz/replication/apply.ts"
  - "packages/services/src/biz/move/**"
  - "packages/services/src/biz/backup/backup-restore*"
  - "packages/services/src/biz/org-clone/**"
  - "packages/services/src/biz/cash-register/copy-org.ts"
  - "packages/services/src/biz/home/legal-mark*"
  - "packages/api/src/invoicing/controllers/{sequence-config,number-clash}.controller.ts"
  - "packages/web/src/modules/invoicing/views/SequencesConfigView.vue"
  - "packages/web/src/modules/invoicing/api/{sequences,number-clashes}.ts"
  - "scripts/drop-year-from-sales-numbers.ts"
  - "scripts/migrate-invoice-numbering.ts"
  - "scripts/lib/{invoice-index,void-annulled}.ts"
  - "scripts/audit-coverage-api.ts"
  - "scripts/repair-invoices-from-plusminus.ts"
  - "packages/tests/src/**/*{invoice-number,numbering,yearless,number-clash}*"
---

# Rules and traps: Invoicing documents: Document numbers

Part of [`invoicing.md`](../invoicing.md), the rule of its area: the stored running number and its number parts, raw writers of invoices (replication, move, backup restore, org copy, POS copy), a sales series without a year, the yearly mirror row, readers of the number's form
Every section stands here as it stood there. Why each one exists: [`docs/history/invoicing.md`](../../../docs/history/invoicing.md).

## The next number is read from a stored running number (2026-11-27, #929)

- ⚠ **The parts are the server's alone.** Every Mongoose write derives them from `invoiceNumber` (save, insertMany, the
  update and replace queries, which also drop any value an update names for them). Every RAW writer of an invoice calls
  `withNumberParts` / `withDerivedFields` itself: replication's apply, the fenced and kept imports, a move's import, a
  backup restore, an org copy, the till's POS copy. A new raw writer of invoices must too: without them its documents
  fall back to the scan, and a raw write that changes the number of a document that has parts leaves them stale.

- ⚠ **They never travel between servers.** A move's bundle leaves them out (`moveProjection`, `DERIVED_FIELDS`), the
  move-back digests skip them (`homeLine`), and global derives them where it applies a page, never trusting what a
  master sent: a master older than #929 sends none.

## A sales series without a year (2026-11-15)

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

- After counting, the number is written to **this year's row** as well. ⚠ That mirror is load-bearing: the legal
  mark on a master, the last numbers a person records after a promotion (`legalCounters`, which leave the
  year-0 row out) and a build that does not know the option all read the YEARLY rows. A document carries a number
  only after the mirror is written.

- ⚠ Do not move the count back onto the yearly rows. That was the first version: two years counted on at once
  (midnight on 31 December, two servers whose clocks disagree) had to look at each other's row afterwards and give
  a number up, which leaves holes in a legal series.

- ⚠ **Other readers of the number's FORM.** An importer that tells a document typed here from an imported one by
  the year in its number (`scripts/lib/invoice-index.ts`: `INV-<year>-<n>` = "entered by hand") sees both
  as `INV-<n>` once the org numbers without a year. Both were skipped before and both are skipped now; only
  the label in its log changes. Its audit (`scripts/audit-coverage-api.ts`) then compares such a document with
  the other system's invoice of the same number and lists a difference as `DIFF`, and lists one with no
  counterpart there. ⚠ One series, two systems: a number issued here stands for the other system's invoice of
  that number, so the two must not both issue.

## Which year a number carries, and the org's day (2026-12-19, #1402)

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
- ⚠ **A stored date is read as a day through `documentDay` (`local-day.ts`), and in the browser through
  `useOrgDay().dayOf`** (#1910), never `toISOString().slice(0, 10)` or `split('T')[0]`: a till's sale, a movement an
  invoice booked, a count and an automatic journal entry keep a moment, whose UTC day is the day before from 00:00 to
  02:00 (03:00 in summer) Sofia time, and a form that loads it so saves the document onto that day. A calendar date
  (00:00 UTC) stays its own day in every zone. An export file is named by `orgDayName` (`org-day.ts`). A page that cuts
  a date at its `T` fails `unit/org-day-forms.test.ts` until it is listed there as always a calendar date.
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
