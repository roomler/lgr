---
paths:
  - "packages/services/src/biz/accounting-books/{link-books,books-out}.service.ts"
  - "packages/services/src/biz/accounting-books/{books-proof,books-held,group-cost.service}.ts"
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

- ⚠ **Never restore the store's bundle to undo it**: that takes the shop's own documents back too. The way back is the
  old link and the same imports again (`docs/guides/books-split-rollout.md` §8).

- **The commands.** `scripts/link-books.ts --split --home-no-store --home <new> --at-home <store>:<CODE> … --from <old
  home> [--home-only]`, then `scripts/books-out.ts bundle` and `out`: dry runs by default, counts and months only.
