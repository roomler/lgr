---
paths:
  - "packages/services/src/biz/invoice-number*"
  - "packages/services/src/biz/yearless-numbers.ts"
  - "packages/services/src/biz/sequence*"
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

## A document of the small hours keeps the org's day and year (2026-12-19, #1402)

CI failed `proforma-convert-numbering.flow.test.ts` at 22:05 UTC (00:05 in Sofia): the test read Sofia's day, and the
factory's org keeps Berlin time (`createTestOrg`), whose day had not turned. The product's convert was right
(`orgToday`); the test now reads the org's zone. Looking at every issue path found two places that took the UTC day.

- ⚠ **A yearly number series draws from the org's year: `org-day.ts#orgYear`**, never `new Date().getFullYear()`.
  The server's clock is UTC, so from 00:00 to 02:00 Sofia time on 1 January it named the year before, and a document
  dated the 1st took the next number of last year's series. Every invoicing series reads it: the documents
  (`invoice-numbering.service.ts`, the draft series and the preview), the companion documents, the registry's series,
  the orders and their previews, reservations, cash and payment orders, an import's issue, and a series drawn with no
  year named (`sequence.service.ts`). Still on the clock's year, for their own areas: stock movements
  (`movement-number.ts`), counts (`count-number.ts`), the journal controller's entry number.
- ⚠ **A form's default date is the org's day: `web/…/invoicing/composables/useOrgDay.ts`**, never
  `new Date().toISOString()`, the UTC day. The document form (issue date, due date, validity), the order and internal
  order forms, the payment dialog and the cash sale's invoice dialog read it. Production had 59 documents made in the
  app from 00:00 to 02:00 local time and dated the day before (2 orgs, 6 nights, none on a month's first day); none
  was changed.
- Tests: `integration/issue-day-in-org-zone.flow.test.ts` (a fake clock at 00:30 Sofia time on 1 February and
  1 January, the server in UTC), `integration/proforma-convert-numbering.flow.test.ts`.
