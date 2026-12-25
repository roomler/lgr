---
paths:
  - "packages/services/src/biz/cash-register/{by-hand,own-receipt,said-reversed,record-printed,settle.service,stood-still,held,in-doubt,unsent-sale,opening-float}.ts"
  - "packages/fiscal/src/device-turn.ts"
  - "packages/services/src/biz/fiscal-presence.service.ts"
  - "packages/ui-shared/src/components/cash-register/{CashRegisterDocument,ByHandDialog}.vue"
  - "packages/tests/src/integration/{own-receipt,said-reversed,receipt-came-out,printed-by-hand,till-*}*"
---

# Rules and traps: Fiscal devices, the till and SUPTO: A receipt by hand, a second one, and a run that stood still

Part of [`fiscal.md`](../fiscal.md), the rule of its area: a receipt printed by hand, two receipts on paper, one said to be reversed, a receipt's number and moment, what a print that stood still left on the device
Every section stands here as it stood in [`payment-receipts.md`](payment-receipts.md) until #1632, which had no room left. Why each one exists: [`docs/history/fiscal.md`](../../../docs/history/fiscal.md).

## What is known of a receipt that LGR did not see end, or a person saw (#1583, #1608, #1617, #1626, #1632)

- ⚠ **A receipt a person printed on the device by hand is said, never guessed, and only of a sale that stands `failed`** (#1583,
  `by-hand.ts`, the settle door with `byHand`): the claim asks all of it again in one write, prints nothing, and moves no money
  and no stock. A reader tells it from LGR's own by `printedByHand`, never by `fiscal.state`, which is `printed` for both.
- ⚠ **A storno cites the moment of the receipt, never the sale's** (#1583, `receiptMoment`): one printed later, or by hand, is
  hours after it. A new door that cites reads it there. The slip's moment is not earlier than the sale nor in the future, ten
  minutes apart for the clocks (`momentOffSlip`).
- ⚠ **A receipt number is digits** (`hasReceiptNumber`; older documents hold the word "unknown"). A sale that stands printed with
  none is refused its storno before the claim (409 `sale_number_missing`), and takes it at the settle door (`receiptNumberMissing`).
- ⚠ **The one number of LGR's a mark by hand draws is the УНП of a sale that has none** (#1583, `withItsUnp`: its turn on the
  device never came): in the mark's own transaction, so one that loses draws none.
- ⚠ **A run that wakes never writes its number over what a person settled** (#1583, `notOverSettled`, in `recordPrinted`).
- ⚠ **The paper takes the doubt off** (#1608, `record-printed.ts#recordPrinted`): a run that wakes and finds that it printed
  books its document, held for a person or not, and one that knows nothing printed ends it (`endFailed`). One that stands `printed` and `inDoubt` was left by an older version: the settle
  door books it with one press (`bookPrinted`), asks no device, and refuses "not printed" (409 `receipt_is_printed`).
- ⚠ **What only the counter says is never proof** (#1608, `recordUnproved`, the one place for a sale, a storno and a payment): a
  print that threw is `printed` by a counter that moved by one only on its own attempt, still `pending`. A run that stood still
  is in no turn, and another till's receipt moved it. It takes no doubt off, gives no number to what a person holds, and says of
  a sale settled meanwhile only that LGR's own may have come out (`register.settled.mayHavePrinted`). An older document printed
  that way and in doubt (it has `fiscal.error`, `in-doubt.ts#moneyMissing`) is settled as any, "not printed" too.
- ⚠ **Two receipts on paper, LGR's and one by hand, are said and never settled by LGR** (#1608, `register.settled.alsoPrinted`,
  `receipt_printed_twice` on the trail): a person reverses one on the device. The same number is the same slip.
- ⚠ **Whether LGR's own receipt came out is a person's to say, and moves no money** (#1617, `own-receipt.ts`, the settle door with
  `ownReceipt`): there is none, or its number. The answer and its entry on the trail (`own_receipt_checked`) are one write;
  pressed twice it is one answer, and the opposite is refused (409 `own_receipt_answered`).
  The number of the receipt by hand, typed for LGR's own first or as its correction, is one slip: taken as "there is none".
  ⚠ A typed number never replaces one that the device gave LGR meanwhile: the write names what stood beside as it was read.
- ⚠ **What became of LGR's own beside the one by hand is said as of any receipt that came out** (#1617, `settleCameOut` with `ownReceipt`,
  `settled.alsoPrinted.said`): there is none, or it was reversed. "Reversed" is LGR's own: where the one by hand was, its number is
  corrected to LGR's first. Answered, its number is corrected no more, and one said to be reversed is never the document's own (`said-reversed.ts`): a storno would cite it.
- ⚠ **A receipt said to be reversed stays so** (#1632, `said-reversed.ts`), whatever the device proves or prints after it: `recordPrinted` neither
  makes it the document's own nor asks about it again. One more that comes out takes its place beside, and its number goes to `register.reversedReceipts` (the last 50).
  Whatever writes over an `alsoPrinted` spreads `movesReversed` and asks `asSaid`; every write that makes a number the document's own, or puts it beside, asks `notReversed`.
- ⚠ **A sale's receipt by hand is a slip of its own device** (#1636): its storno belongs on the device its УНП names. So numbers are compared with no device
  beside them, and `receipt_number_reversed` names it (`deviceNumbers`) and the way out, only of a sale with no receipt known by a number (`needsReceiptByHand`). ⚠ #1640: the till's storno still takes the first device connected.
- ⚠ **A number typed wrong for LGR's own receipt, and said to be reversed, is taken back** (#1632, `takeBackNumber`, the settle door with `takeBack`):
  only one a person typed and the device never confirmed, and only until something cites the sale's number. The page asks again; `own_number_taken_back` is on the trail.
  The device's word for a receipt beside is on the document (`register.provedReceipts`), written with it (`movesReversed(its, proved)`, `itsWord`), and `takeBackNumber`
  asks `notProved`: of the two at once the second sees the first. ⚠ Never by the trail alone, which is written after the document.
  Its page says before "reversed" whether it can be undone (`mayTakeBack`), and offers it in a box only while the sale has no number; else by a quiet button beside the receipt.
  ⚠ In Bulgarian and Macedonian a number is „премахнат“ / „отстранет“, never „върнат“: at a till that word is a refund.
- ⚠ **Of a sale settled "not printed" that receipt is the sale's** (#1617): printed, with its number and the moment off its slip, so its
  storno prints and cites them. Claimed as `by-hand.ts#failedAndFree` asks, never as `recordPrinted` does: with a storno or a refund's claim on the sale, or one
  by hand, it stands beside (`alsoPrinted`), for a person to reverse. A closed session's kept report still counts it as not printed.
- ⚠ **A run that stood still, and may have lost what it holds, sends the printer nothing more** (#1617, #1626, `device-turn.ts#assertNotStoodStill`,
  `hot-path-key.ts#leaseClock`): looked at by both clocks of the process where a frame leaves a driver, repeats and reads included. Its lease
  is late after 100 s of 120, its device 15 s after the last heartbeat that landed (`fiscal-presence.service.ts#watchDevice`, kept in
  memory). Late is not lost: the database is asked once, and only then, whether both are its own still: the document by its attempt and a
  lease this run wrote, the device by the claim that stood when the run's turn came (`cash-register/held.ts`, `heldAllAlong`). Yes: it goes on. No: it stays late, and its device is not marked in error.
  ⚠ **Whose it is, is asked by equality, never by which of two moments is older**: the claim's connection and its `connectedAt` as written, the
  lease, the attempt. How long ago something was, is read by both clocks (`since`), a wait and its end too, never by a timer.
  ⚠ No answer about the lease is a no. No answer about the device alone is none, within 3 s: a database away for a minute cuts no receipt.
  A new driver takes the look (`unit/print-look.test.ts`), awaited, with nothing awaited after it; a new way to print on a lease runs
  `asOneRun` and hands its `held` to `printer.operation`. ⚠ `heldAllAlong` asks for this process, never `isOurs`, which is true of every row on a master.
- ⚠ **What it left on the device is closed only where nobody else has had the device** (#1617, `stood-still.ts#judgeLeft`,
  `held.ts#deviceOfRun`: the claim that stood when the turn came stands still). Eltrade then voids it. Otherwise it only
  reads: what had no payment sent is `failed`, what had is `unknown` unless the counter stands and nothing is open. Datecs and Tremol cannot void,
  and what they close is a real receipt, so there a person looks, always.
- ⚠ **A number is never written over another run's** (#1617, `record-printed.ts#besideIt`, `register.fiscal.alsoPrinted`, `receipt_came_out` on
  the trail): nor over a document given up, nor over what a person typed. It stands beside, the page says so, and a person decides.
- ⚠ **What became of it is a person's to say** (#1617, `own-receipt.ts#settleCameOut`, the settle door with `cameOut`): there is no second
  receipt, or it was reversed on the device. No money moves and no number changes: `alsoPrinted.said` and its entry on the trail
  (`came_out_checked`) are one write, the page says it in the past and asks nothing, and the opposite is refused (409 `came_out_answered`).
  One more receipt that comes out after it is asked about again.
- ⚠ **A receipt that ended and whose number was not read says so** (#1617, `stood-still.ts#numberLeft`, `in-doubt.ts#numberUnread`): read
  after a stall only where the device was its own all along and the counter moved by one. Otherwise a person looks at the slip.
- ⚠ **The opening float goes out within 15 s of the read that proves it** (#1617, `opening-float.ts#SEND_WITHIN_MS`), or its attempt and its
  device are asked about as above, and with no yes it stays owed. Its own limit: it holds no lease, and its open waits for no device.
