---
paths:
  - "packages/services/src/biz/postings/**"
  - "packages/services/src/biz/{movement-edit,movement-revert,auto-journal}.service.ts"
  - "packages/services/src/biz/average-history.ts"
  - "packages/services/src/biz/document/document-stock.ts"
---

# Rules and traps: Accounting: the stock entry of received goods

Part of [`accounting.md`](../accounting.md), the rule of its area: an entry for the difference when the goods are corrected.
Why each rule exists: [`docs/history/accounting.md`](../../../docs/history/accounting.md).

## Received goods corrected after their stock entry was made (2026-12-30, #1841)

- ⚠ **A correction of a receipt books the difference, in its own transaction; the entry stays**
  (`postings/movement-correction.ts`, from `editBookedMovement`), one rule for a bill and a receipt by hand. The amount is what the
  SHELF moved by, never the new amount less the entry's: goods sold since keep the cost they were sold at, and what stood apart
  before stays apart by as much. Goods that came onto a level below zero add what they lost there (`lostBelowZero`).
  ⚠ Asked once an article, of its FIRST line: a later line of it finds a level below zero that never was, and its loss was booked.
- ⚠ **The entry is read in the correction's transaction AND written to in it** (`bookCorrection`, its `updatedAt`): voided, deleted or
  posted by hand meanwhile, one of the two runs again. Only read, 21 of 25 voids beside an edit left the correction alone in the books.
- ⚠ **No entry, no difference**: goods that came in at 0 get an entry of their own once priced, and so do goods whose DRAFT was deleted
  by hand, as a draft again, for all they are worth to the books now (`receiptBooksOf`). The difference alone stood at -270 for good.
  ⚠ ONCE (#1885): held as `made_again`, so the journal's banner lists it, closed books or not, and says what a second delete does.
  That delete takes the movement's link to it and leaves it on the posting job, made where there is none (`deleteDraftEntry`): named
  by its job ALONE, the goods are in no book (`out`) at any later price, 0 and back too, and a correction keeps only `correctedBeyond`.
- ⚠ **Goods in no book, taken back** (their draft deleted, or none ever made): only what the shelf lost or kept beyond what they had
  brought it is booked, one entry (`post-entries#postTakenBeyond`). Their sale is in the books, so nothing at all left 0 beside 50.
- ⚠ **Every entry made here has its line in the audit log** (#1885): the owed one a correction makes first, and each correction's
  reversal. A posting run again skips what is made, and says nothing twice.
- ⚠ **Its key `corrected:<entry id>:<revision>` is a link**: a void or a delete of the entry takes its corrections, and their
  reversals, with it (`accounting.service#correctionsFor`). A void of the goods undoes each by a reversal of its own, the entry's last:
  its key says all is done (`postMovementReversal`). ⚠ It is no reversal
  (`reversedIdOf`), held with its entry or not: it is voided alone, but posted only after its entry (`postJournalEntry`, `original_held`).
- ⚠ **`StockMovement.correctedBeyond` is what the shelf did not take** (sold by then): without it a void later takes too much out of
  the books. `select: false`: it is a cost.
- **Its day** is the entry's; those books closed, today; both closed, 409 `edit_entry_closed` BEFORE the bill is written
  (`document-stock#editEntryRefusal`). An entry that waits as a draft keeps its correction waiting with it. A filed VAT return is in
  no one's way: a stock entry carries no VAT. By hand the receipt's date stays while it has an entry, or one is owed (`edit_entry_day`,
  a date asked alone and in closed books too); without one it may move.
- ⚠ **Goods returned by hand are booked at what their line resolved to, for the shelf took them in at that** (#1881,
  `costOfSoldGoods`, `cameBack`). Equal to the line's own figure it read as a sale price, and the entry took the average after the
  goods, or nothing. Sent back to a supplier from an average of 0 they are worth 0, not the note's price; between two of our
  warehouses a return books nothing. One that booked nothing has no entry to refuse its edit for (409 `edit_posted`): the edit owes
  its posting again (`movement-edit#owesEntryNow`). What a return by hand does to the average is not this rule's: it goes in at what is typed.
- **Not touched**: goods the books never took (no stock accounts, none when they came, the entry voided by hand), a dispatch and a
  return (a quantity edited on an issued invoice leaves its entry as posted), and the bill's own entry (payable, expense, VAT).
