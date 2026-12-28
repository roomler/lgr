---
paths:
  - "packages/services/src/biz/accounting-books/{link-books,books-out}.service.ts"
  - "packages/services/src/biz/accounting-books/{books-proof,books-held,live-rows,group-cost.service}.ts"
  - "packages/services/src/biz/org-clone/**"
  - "packages/services/src/biz/payroll/bg/import.service.ts"
  - "packages/api/src/payroll/controllers/import.controller.ts"
  - "scripts/{link-books,books-out}.ts"
---

# Rules and traps: Accounting: a home of the books that is no store

Part of [`accounting.md`](../accounting.md), the rule of its area: a store's share kept by the home, `books-out`, the switch.
Why each rule exists: [`docs/history/accounting.md`](../../../docs/history/accounting.md).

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

## A split whose home is no store (2026-12-27, #1718, FR-20 before the first shop)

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

- ⚠ **The payroll's key goes only once no row of the payroll is left**, asked of the database right before it: a person who
  stays, written or added meanwhile, would open for nobody, and the way back would stop at `personal_data_locked`.

- ⚠ **Once a row has gone, never a new bundle**: it is of a store half empty, and the proof then differs everywhere. The row
  that stayed is taken out by its id, the same command goes on, and only after its end is that row written into the home. A
  new refusal of a run that has begun says so (`wayOn`).

- ⚠ **What a live shop writes by itself is a closed list** (`live-rows.ts#LIVE_ROWS`), counted and said, no finding: a hold
  of a device, a heartbeat's own fields, a row the database lets go once its time has come. A new model of an org with an
  expiry index joins it, or `books-out-live-rows.test.ts` fails. A document of the shop never does.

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
  home> [--home-only]`, then `scripts/books-out.ts bundle`, `out --list` and `out --execute --copied-bundle … --copied-list …`:
  dry runs by default, counts, months and names of fields only.
