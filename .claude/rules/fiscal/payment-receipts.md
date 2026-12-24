---
paths:
  - "packages/services/src/biz/cash-register/**"
  - "packages/services/src/biz/document/**"
  - "packages/services/src/biz/*cash*"
  - "packages/services/src/biz/sale-counting.ts"
  - "packages/services/src/biz/invoice-payment.ts"
  - "packages/api/src/invoicing/lib/counter-*"
  - "packages/api/src/invoicing/controllers/invoice.controller.ts"
  - "packages/api/src/invoicing/controllers/cash-*"
  - "packages/fiscal/src/device-turn.ts"
  - "packages/fiscal/src/capabilities.ts"
  - "packages/fiscal/src/eltrade*"
  - "packages/fiscal/src/tremol.ts"
  - "packages/migrations/src/migrations/0012-*"
  - "scripts/printer-gate-off.ts"
  - "packages/tests/src/unit/print-verdict*"
  - "packages/tests/src/integration/{settle-door,storno-in-doubt,cash-settlement,new-org-printer-gate,fiscal-device-turn}*"
  - "packages/tests/src/two-node/**"
---

# Rules and traps: Fiscal devices, the till and SUPTO: A fiscal receipt for every invoice payment

Part of [`fiscal.md`](../fiscal.md), the rule of its area: payment_receipt documents (FR-23 R1), the printer gate switch, imported documents never print, device turn, print verdicts, unknown and in-doubt receipts, the settle door, session close over unfinished receipts, voiding and draft claims, issue claim, cash on delivery receipt, receipt lines and article names, text receipts on unfiscalized devices
Every section stands here as it stood there. Why each one exists: [`docs/history/fiscal.md`](../../../docs/history/fiscal.md).

## A fiscal receipt for every payment on an invoice (2026-10-31, FR-23 R1)

**The invoice is the sale** (Q-1): it moves the stock and posts the revenue, as it always did. A
`payment_receipt` is the money: an `Invoice` row of its own type, in the register's `CS`/`CSR` series,
on the open session of whoever issues or pays (D-13), printed on that session's device. It moves no
stock and posts no revenue. It prints for an invoice or a debit note issued in cash or by card, a cash
or card payment on one (whole or in parts), and an invoice on cash on delivery (at issue, slot R, the
invoice still due until the courier pays).

- ⚠ **There is one switch, the printer gate's** (`settings.cashRegister.requireConnectedDevice`, #390).
  Off, LGR prints nothing and cash invoices behave as they always did. On, a cash invoice with no open
  session or no connected device is refused before anything is written: 409
  `fiscal_device_not_connected` (`noSession: true` for the first), no number, no УНП, no claim on the
  draft. Each refusal names the switch and where it lives (Settings → Organization → Cash register).

- **The session close reads the same switch** (#1266): off, and nothing holding the warehouse's device,
  the close runs no Z and closes for the cashier (FR-09 in [`cash-register.md`](cash-register.md)).

- ⚠ **Off unless the org opts in, and unset still reads as ON** (owner, 2026-11-01). Every path that
  creates an org writes `false` explicitly (`defaultOrgSettings`; `new-org-printer-gate.flow.test.ts`
  walks them, and a new `Org.create` fails it until it is named). Never change the reading: `regal`'s real
  till depends on unset being on. This narrows #390's "every org", the till's gate with the invoices'.

- **Existing orgs are `0012-printer-gate-off`**: off on every org with no active fiscal device whose
  switch is unset, node by node, `bun run migrate --dry-run` to read it first. ⚠ `MIGRATIONS_AUTO` is off
  on lgrai.app, so it runs by hand BEFORE the new image serves; a master runs it before it listens.
  `scripts/printer-gate-off.ts` is the one thing no data can say, `regal-pz`, which has a device and whose
  till is still PlusMinus. ⚠ It refuses `regal`.

- ⚠ **An imported document NEVER prints.** `syncCashSettlement` is called by `/send`, `PUT` and
  `convertDraftInvoice`, so printing lives in the doors (`api/src/invoicing/lib/counter-receipt.ts`,
  `prepareReceipt`), never in that function. The conversion settles as it always did, with the switch
  on too. `printsAtCounter` also refuses a document a person issues or pays by hand that an import
  wrote. ⚠ `isImportedDocument` is `ocr_import` on its FIRST status entry and nothing else, because a
  copy does not carry that and no route writes it. The `ocr-import` tag is copied by „Копирай" and a
  user can type it; `importedFrom` is LGR moving its own document between nodes, which prints like
  any other. Since #1248 a credit note on an imported invoice may print a storno, citing the receipt a person brought
  for the invoice (`fiscal/cash-register.md`); the invoice itself still prints nothing.

- ⚠ **Where LGR prints, `PUT` never settles**: `syncCashSettlement` takes one input, `settles`, and with
  `settles: false` it never adds or shrinks a payment and only says what is owed, so a raised total is
  payable where a stale `paid` would refuse the payment. It still withdraws its own row under a method
  the invoice no longer says, with its journal entry (no general route can remove a row), and adds none
  in its place, a move between two settled methods included. An imported invoice keeps the rule:
  nothing else would settle it.

- ⚠ **R1's rollback is clean only while no receipt exists** (FR-23 §3). The previous image has none of the
  filters below, so it counts every receipt again beside its invoice, and it rewrites `payments` without
  `receiptId`. Prefer fixing forward.

- ⚠ **A new `Invoice` type reaches every reader that has no `type` in its filter.** Those are
  `GET /invoices`, `getInvoiceSummary` (paid in 30 days), the digest's KPIs, `byMethod` and
  `paymentsTotal`, the contact ledger with its cost, `/stats/*`, the contact's summary. Each spreads
  `NOT_PAYMENT_RECEIPT` (`sale-counting.ts`). A reader that names its types needs nothing. The digest's
  CS sequence line still takes the receipts' numbers, or every one reads as a gap.

- ⚠ **`REGISTER_TYPES` stays the two sales.** `loadPosRows` leaves receipts out unless asked
  (`withReceipts`): the session journal entry and sales history read through it, and the invoice posted
  that money. The session's report and SUPTO ask. `TILL_DOCUMENT_TYPES` is what the journal and the device
  witness read.

- **The steps** (`payment-receipt.service.ts`, `runReceiptSteps`): hold → number → in its turn, how it
  prints and its УНП → print once → session totals → payment → complete. ⚠ The hold (`Invoice.receiptHolds`) is taken before the number, in
  one atomic update with the check that the amount fits, so a loser burns no number; `fitsDue` counts it
  in every payment, so a bank payment recorded during the print cannot take the same money.

- ⚠ **One turn per device** (`fiscal/device-turn.ts`): from the counter read to the close, for a sale, a
  storno, a receipt and every report. `deviceTurn` is a queue in the process holding the device; a nested
  call runs inside the turn it is in, and a wait past `TURN_WAIT_MS` (longer than the slowest report)
  answers 409 `device_busy`, which a sale reads as nothing printed. It exists because `clearOpenReceipt`
  of one request voided another's open receipt, and FR-23 sent back-office payments to the till's device.

- ⚠ **The turn lives in the process holding the device, and prod runs two pods**, so the holder moves
  under it. `tests/two-node/two-pods-roll.test.ts` is a release gate with `two-pods.test.ts`
  (`LGR_TWO_NODE=1`). A graceful stop finishes the queue before it closes the bridges. A device taken
  over mid-queue costs the waiting request its print: a request keeps the printer it started with, and
  ⚠ a send into a closed Bun socket throws nothing, so `createSendCommand` answers for a gone socket at
  once, or each command waits out its timeout with the turn held. ⚠ Elysia cuts a request at 30 s
  (`idleTimeout`), hops included, so a print waiting behind a slow report loses its connection and keeps
  its place; the `Idempotency-Key` finds what it did. After a crash the lease (120 s) outlives the
  presence row (20 s): the document reads as printing until it lapses, then is proved or held.

- ⚠ **What proves a print: all of it lives in `print-verdict.ts`, table-tested.** In the document's turn the
  counter is evidence, because nothing else printed since it was read. **Out of a turn nothing that
  moved proves anything, for any document**, because the device is shared: a resumed sale or storno goes
  `unknown` and a receipt is held, a counter moved by exactly one included. ⚠ Never bring back "+1 on a
  resume is ours": it recorded a sale under a payment's receipt number, and a storno refunded money with
  no storno on the device. An answer genuinely lost now means a look at the device.

- **A print that throws in its turn** (`verdictOfFailedPrint`). First what the driver saw:
  `cancelFiscalReceipt` says `voided`, `finished` or nothing (`AbandonOutcome`). Voided is `failed` at every
  stage, whatever the counter reads, so whether a real 71h numbers a voided receipt does not matter
  there. Finished is its fallback closing the receipt: `printed` past the money on +1, otherwise `unknown`,
  never `failed`. ⚠ **It may say voided only if it SAW a receipt open before it cancelled**: after a close
  whose answer was lost nothing is open, 3Ch does nothing and the status reads not open, and read as voided
  that books a real receipt as failed and prints it again. So it reads the open flag first, and not open
  or unreadable says neither. ⚠ And only of a receipt THIS document opened (`this.receipt`, which only speaks for this
  turn): a leftover its 90h was refused over, finished by its fallback, booked a payment the device never saw. With no word: before the money it is `failed`, whatever the counter says;
  past it +1 is `printed`, and unmoved and idle is `failed`: the receipt is voided with its number (18.5
  lists it), no payment, and the document stays as it was; `/payments` answers 503 `fiscal_error`, `/send`
  200 with `receiptError`, because issued is issued. ⚠ Anything else is `unknown`: never printed again,
  because a real receipt voided and printed again is two fiscal receipts for one payment. What an earlier
  document left open is cleared BEFORE the counter is read (`clearLeftovers`), in the same turn. A driver
  with no `cancelFiscalReceipt` closes the receipt on failure, and a close that goes through says finished.
  A driver says how far it got (`stagedPrint`), a storno too; `refused` means it sent nothing, so the device
  is not marked and nothing is read.

- ⚠ **`unknown` means a person must look at the device: nothing reads it as `failed` and nothing reads it
  as `printed`.** A sale's money stands (D-4). A receipt's and a storno's never do, in their own turn or not: each is
  held (`holdInDoubt`), the invoice unpaid and the session untouched, and a person settles it. ⚠ A receipt's used to
  stand when its print was in its own turn: a dropped socket then left a paid invoice, a receipt the next X voided,
  nothing on the device and no door out (#461 D3). At issue the invoice stands issued and unpaid, with the notice.

- ⚠ **A storno that may have printed is held, never voided** (`runStornoSteps`). Only `failed` voids it and
  gives the sale back. An `unknown` one keeps its claim, books no refund, no stock and no session totals, and
  answers 409 `storno_in_doubt`, as does every press after it: voided, the next press printed a second
  fiscal storno. ⚠ The claim (`stornoState: 'full'`, `claimForStorno`) has no lease of its own; the lease on the
  storno document says who is working on that document. Only a claim whose storno was never written lapses, by
  its age, id by id (`releaseOrphanClaims`), and a request that stalled past that wakes with no claim and never was
  (`lostItsClaim`). A dead storno is found by its lapsed lease, by the sale's next
  storno and by the close, and a storno in doubt holds the close. It counts nowhere until settled, and neither
  does a `failed` one not yet voided: `UNPROVED_STORNO_STATES`, `posRowSign` and `NOT_UNPROVED_STORNO`, which ⚠ a
  new reader that sums a storno of either kind must spread, and SUPTO's 18.2, 18.4, 18.5.

- ⚠ **A fiscal sale in doubt cannot be stornoed** (409 `sale_receipt_in_doubt`, before the claim): read as not
  printed it refunds with no storno on the device (#281). A sale still running cannot either, fiscal or text
  (409 `sale_in_progress`): nothing of it is booked yet.

- ⚠ **A sale nothing was sent of is proved not printed** (#1553, `unsent-sale.ts#neverSent`: `pending` with no
  `fiscal.attemptedAt`, which is stored before a document's first command). Its keyed retry asks the printer's door first
  and takes its lease after: with no printer, or one held, it answers 409 and the sale stays `pending`, for the next retry
  to print. ⚠ That 409 is `idempotency_in_progress` (`reason: receipt_not_sent`): a till drops its key on any other
  code, and its next press sells the basket twice. What ends it without printing (the close, a storno) writes `failed`,
  never `unknown`. One with `attemptedAt` is `printOnce`'s, and none of this prints it.
- ⚠ **A person prints such a receipt later only while the sale's own session is open** (#1553, ruled 2026-12-23:
  `print-later.ts`, `POST cash-register/documents/:id/print-receipt`): after the close it would stand in another day's Z, so
  no screen offers it. `withoutReceipt` is the one test of which sale, `WITHOUT_RECEIPT` the same as a filter: change both.
  A `pending` one takes its retry's path with `kept` (nothing that refuses it removes it: there is no basket); a finished
  `failed` one is claimed in the device's turn and only its receipt runs. The УНП names who sold, the trail who pressed.
- ⚠ **One run prints a document: the one whose write of `attemptedAt` lands** (#1553, `unsent-sale.ts#beginPrint`): only while
  it is `pending` with the attempt that run read; null means send nothing. A new path that prints begins with it. A run that
  lost its lease writes neither `failed` nor a УНП over `printed` (`setRegister`, `notOverPrinted`).
- ⚠ **A document still `pending` after its print step is another run's** (#1566, `unsent-sale.ts#assertDecided`): it answers 409
  `idempotency_in_progress` and books, voids and gives back nothing; that run does, and the same press gets it. A write that
  ends one as `failed` because nothing was sent carries `sameAttempt`.
- ⚠ **A run asks whose the document is each time it reads it again** (#1608, `unsent-sale.ts#assertOurs`, against what it read
  before it waited): after its number, in its turn, after the device said how it prints, and after every write that answers the
  document. Its first read is held against its own lease (`assertLeaseOurs`, the document the lease's write answered, handed
  down as `leased`). Another run's attempt taken for its own interrupted one was judged, held for a person, or printed again. A
  new step that reads the document again asks it, and a caller of the steps hands down the lease it took.
- ⚠ **What removes, ends or holds money for a document asks that it is no further than this run read it** (#1608, `noFurther` in
  `endFailed` and `rollBack`; `assertStillPending` in `holdAmount` and `takeFromCited`): a storno that prints nothing has no attempt to tell two runs apart.
- ⚠ **What a receipt or a refund holds is its document's, never one run's** (#1608, `payment-hold.ts`): a run that wakes takes the
  hold or the claim away only when the other gave the document up or removed it, and the hold once its payment is recorded. Held
  for a person, or printed and not booked yet, both stay: taken away, the bank paid the same money and it was booked twice. One
  that gives way ends its document first (`letGo`), then gives back, then removes it, and only while no run is further.
- ⚠ **What gives way ends its document first, a till storno too** (#1617, `give-up.ts#giveWay`, `payment-hold.ts#letGo`): ended, then its
  sale, its hold and its claim given back, then removed. Given back first, a sale was free for a second storno while another run printed this one.
- ⚠ **No number drawn leaves with its document** (#1617, SUPTO): a storno, a payment's receipt or a refund's storno that gives way
  under a number stays, voided, with its УНП, and one removed while its number was being drawn is put back under it
  (`putBackVoided`). `noFurther` asks for the number too. A sale with a УНП is never removed: its retry or its close finishes it.
- ⚠ **"Not printed" stands only while nothing proves that it did** (#1617, `give-up.ts#givingUp`): what gives a document up marks it
  first (`register.cancelledAt`), only of one that still stands `failed`, and gives back and voids after that. One its first run
  found printed meanwhile, booked or not, is left to that run, and whoever said it reads 409 `receipt_printed_after_all`.
- ⚠ **What ends a document as `failed`, `unknown` or held carries the attempt that run made or read** (#1592, `endFailed`,
  `holdInDoubt`): a print that threw judges the document `beginPrint` gave it, never the one it read before. Without it a run that
  woke late ended another run's print as `failed`, which a person may then print again. A write of the whole `fiscal` block
  asks for the state too, because `notOverPrinted` sees only its fields.
- ⚠ **A later print holds a lease on a finished sale** (`hot-path-key.ts#holdLease`): while it lives no second print claims the
  sale, and a storno is refused (409 `sale_receipt_printing`). Lapsed with no `attemptedAt`, the close, the storno and
  the refund door end the sale `failed` (`endUnsentPrints`); with `attemptedAt` it is a person's, and nothing ends it.
- ⚠ **A storno claims its sale only in the print state it was decided from** (`asItWasRead`), and one that lost to a print stops
  (`assertNotPrintedSince`): going round again with the old decision, a part was refunded with nothing on the device (#281).

- ⚠ **A sale whose request died is finished before anything reads its session's figures or reverses it**
  (`saleProgress`, `finishDeadSale`), printing nothing: the rows count it and its session does not. Dead means no
  `completedAt`, never "`pending`": a sale can stop after its print. The close runs it before `expected`, the
  preview adds what that would book, and the storno door runs it before `stornoRefusal`. What is left, live or
  whose finish threw, holds the close. A joined sale's transfers are on the document (`register.transfersToConfirm`).

- **The settle door** (`settle.service.ts`, `POST /cash-register/documents/:id/settle`, `STORNO_ROLES`) takes a
  receipt, a storno and a sale, by the table `FINISHES`; R2's `payment_storno` is one more row. A sale's
  "printed" needs `receiptNumber` off the slip, because its storno cites it and the drivers refuse one with
  no digits. An `unknown` sale is claimed only with its lease free (`sale_in_progress`). A sale's money stands either way. ⚠ **A person's word is taken only for what only a person can
  know.** For a fiscal document both answers get past the device it printed on, by `fiscalDeviceNumber`
  (`settleDevice`), never `documentContext` or `getFiscalContext`. Here: asked in its turn, and refused while a
  receipt is open on it (409 `receipt_open_on_device`, an X report clears it), because the next document voids it,
  or finishes it in cash if it took money, which prints it. Busy: 409 `device_busy`. A read that failed, or a device
  not here: 409 `receipt_device_away` (of a number alone, `receipt_number_unchecked`). Only a driver with no `isReceiptOpen` leaves it to the person. No row or
  `isActive: false`: the word stands, and that is the way out, by deactivating it on its page. A typed number is
  read against the device's last (`receipt_number_off_device`, ⚠ no lower bound: nobody has held a slip against
  71h), checked taken by device for 31 days either side, and corrected at this door until a storno or an invoice
  cites it (`receipt_number_cited`). ⚠ The first two are questions for the same reason: `confirmNumber`, audited as
  `confirmedOver`, goes through. Digits and a citation never do.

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
  A number beside the sale's, corrected to the one of the receipt by hand, is one slip: taken as "there is none".
- ⚠ **Of a sale settled "not printed" that receipt is the sale's** (#1617): printed, with its number and the moment off its slip, so its
  storno prints and cites them. Claimed as `by-hand.ts#failedAndFree` asks, never as `recordPrinted` does: with a storno or a refund's claim on the sale, or one
  by hand, it stands beside (`alsoPrinted`), for a person to reverse. A closed session's kept report still counts it as not printed.
- ⚠ **A sale with a УНП whose turn did not come tells its till why, on the code it keeps its basket on** (#1617, `unsent-sale.ts#keepDrawn`):
  `idempotency_in_progress` with `receipt_not_sent`, and the owed Z or `session_closing`, its lease let go. On `z_owed` or `session_closing`
  as the code, the till drops its key, and the next press sells the basket twice.
- ⚠ **A run that stood still, and may have lost what it holds, sends the printer nothing more** (#1617, #1626, `device-turn.ts#assertNotStoodStill`,
  `hot-path-key.ts#leaseClock`): looked at by both clocks of the process where a frame leaves a driver, repeats and reads included. Its lease
  is late after 100 s of 120, its device 15 s after the last heartbeat that landed (`fiscal-presence.service.ts#watchDevice`, kept in
  memory). Late is not lost: the database is asked once, and only then, whether both are its own still: the document by its attempt and a
  lease this run wrote, the device by its row (`cash-register/held.ts`, `heldAllAlong`). Yes: it goes on. No: it stays late, and its device is not marked in error.
  ⚠ No answer about the lease is a no. No answer about the device alone is none, within 3 s: a database away for a minute cuts no receipt.
  A new driver takes the look (`unit/print-look.test.ts`), awaited, with nothing awaited after it; a new way to print on a lease runs
  `asOneRun` and hands its `held` to `printer.operation`. ⚠ `heldAllAlong` asks for this process, never `isOurs`, which is true of every row on a master.
- ⚠ **What it left on the device is closed only where nobody else has had the device** (#1617, `stood-still.ts#judgeLeft`,
  `heldAllAlong`: the presence row names this process and is older than the attempt). Eltrade then voids it. Otherwise it only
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

- ⚠ **A request that died** (`finishInterruptedReceipt`, `finishInterruptedStorno`, which NEVER print). A lease lapsed is not a
  dead request by itself: `keepLease` renews it for as long as a print waits or runs. A dead receipt is
  given up only if it never reached the device, or the device confirms the counter unmoved AND nothing
  open. A moved counter proves nothing, and no device is no proof: such a receipt goes `unknown` +
  `register.fiscal.inDoubt`. **In doubt books nothing and prints nothing**, keeps its hold, so the document
  answers 409 `receipt_in_doubt` to payment, edit of the total and void, and a person settles it
  (`POST /cash-register/documents/:id/settle {printed}`, the storno's roles, audited as `settle_receipt`,
  `register.settled`), from the journal. What finishes it reaches no device. A keyed retry of the same request may print
  only when the proof holds on the device it started on (`documentContext`). ⚠ A settle is durable from its
  claim, which leaves a lease, so one that stops halfway is finished by the next touch or the close, and
  whatever finishes it writes the audit row if it is missing. The doors and the context follow
  `register.fiscalDeviceNumber`, never the warehouse: it can hold two.

- **A session cannot close over an unfinished receipt or storno.** The close finishes what it can prove,
  refuses the rest with 409 `receipts_unfinished` naming them, re-checks once it holds the claim (each checks
  the session in its turn, so one of them sees the other), and takes `expected` from the claimed session. It
  applies to `closeWithoutFiscal` too. `applySessionTotals` never increments a closed session. ⚠ The preview adds what
  the close will book by the function the steps book with (`bookedOnItsSession`), and `interruptedDocuments` is the
  close's own query. ⚠ A close that
  dies in its Z has a lease (`closeLeaseUntil`, `TURN_WAIT_MS + REPORT_MAX_MS`): lapsed, the next close puts it back
  to `open` and answers 409 `close_interrupted`, because the Z may have printed and only the device can say. Its
  writes from the claim on are conditional on what it holds.

- ⚠ **A session takes nothing new unless it is `open`** (409 `session_closing` at the door, a keyed retry above that; the
  invoice doors say so too, `noOpenSession`, and never send a cashier in a close to open a session first, #461 D7).
  ⚠ The door's read holds nothing: a document looks at its session once it is WRITTEN, and the close looks at the
  session's documents once it has CLAIMED it, so one of the two sees the other. A sale gives way by being removed, ⚠
  never voided: `posRowSign` counts any sale, because a storno alone flips one to `cancelled`. The close reads
  `expected` after its second look, not from the claim. A dead sale is finished whatever the session says.

- ⚠ **`payment.recorded` never writes the `payments` array back.** The array it read is stale by then:
  that lost a receipt's row while `amountPaid` kept the money. Its handler stamps in place, on `receiptId`
  or `paymentId` (the row's own id, which the route and the settlement rule choose before writing).
  ⚠ `payments[].receiptId` stays the link: other paths still rewrite the array through the repository.

- ⚠ **The freeze and a void are claims, not checks.** `voidingUntil` is the one claim on a document's money,
  taken by `/void` and by attach, lapsing, and honoured in `fitsDue` (`notBeingVoided`), so a payment of any
  method gives way. `/send` and `/void` respect each other's claim. A money-moving `PUT` is a conditional
  write on no hold, the `amountPaid` it read and no claim, and so is the settlement write after it, which
  reads again once and otherwise leaves the document alone, retiring a journal entry only once it has landed. Attach re-reads what got in before its claim,
  because its last step replaces `payments`, and pays from the document as claimed.

- ⚠ **A draft has the same mechanism** (`unclaimedDraft`, `invoice-payment.ts`): its `PUT`, its `DELETE` and a link
  to goods receipts are conditional on still being a draft with no issue under way and no claim. `/send` goes on from what it
  read, so its claim is a compare-and-set on `updatedAt`: changed since, 409 `document_changed`, nothing
  moved and no number drawn. Left out, an edit inside `/send` rang one amount and booked another, and bank
  to cash settled with no receipt. `/receive` honours it too. ⚠ A `DELETE` takes the claim first, releases a
  bill's receipts, then deletes: the bill is the only record of the supplier it wrote on them, so they go
  first, and a delete that lost must not have released them.

- ⚠ **The issue holds its claim until the receipt does.** When `/send` will print, its write keeps `issue.leaseUntil`
  and records `issue.tender`; `printAtIssue` lets go in a `finally`, and a crash lets it lapse. A money-moving `PUT`
  honours it (409 `issue_in_progress`). A lapsed lease or a retry holds no claim, so the last check before the device
  compares the document with `issue.tender`: moved, nothing prints (`receiptCode: 'issue_tender_moved'`). `/send`
  discards the transfers it was asked for on every refusal that means it will not issue, ⚠ never on
  `issue_in_progress`, whose holder may confirm those same ids.

- **Whether a COD invoice owes a receipt is a fact** (`deliveryReceiptOwed`, in the issue's own write, or by an edit
  moving an issued invoice with no live receipt onto COD, never on a note, never by a client), because an issue can
  leave no receipt document at all. `/receipt` waits for an issue under way.

- **What it prints** (`receipt-lines.ts`, pure): a whole payment at issue, the document's lines and
  `printFiscalText` „Фактура № …"; anything else, one line per VAT rate, „Плащане по фактура № …", pro
  rata of what is left of each rate, so the last takes the remainder and the receipts add up exactly.
  ⚠ A whole payment prints per rate too when its device has no text line (`capabilities.ts`, `fiscalText`), or
  when no line can carry the money (a line below zero); the line is then named „Фактура № …". Where the device
  would total the lines differently (a price rounded to the cent × a thousand) it prints the invoice's lines all
  the same, each at what it is worth (`lineShares`, the article rule below). Lines are checked before printing,
  never after.

- ⚠ **A till sale and its storno, whole or in part, come to their document to the cent** (#461 D2): both go through
  `linesOnDevice` (`printsExactly`, the rule above). Prices that reproduce the gross per rate print as lines; anything
  else prints each line at an amount of its own, the lines of a rate coming to its gross exactly (the next rule).
  1000 × 0.0533 net at 20 % was 63.96 in LGR and 60.00 on the device, with 3.96 printed as change. The document keeps
  its articles and its stock, and the text slip prints the document's own figures, as it always did.

- ⚠ **Every line prints under its article's name** (#1025, 2026-12-06). Until then whatever did not print exactly was
  ONE line per rate named after the sale, „Продажба № …": with prices in fractions of a cent that was most of a
  fastener shop's receipts, and none said what was sold. `lineShares` gives each line its worth in cents: its own
  gross `lineTotal`, the cents its rate is off by moved one each onto or off the lines that rounded furthest
  (`broughtTo`; never onto a gift at 100 % off), proportionally only when a rate is off by more than a cent a line.
  A line the device makes exactly that of prints as it is. Any other prints under its name as ONE amount, quantity
  1, with how it sold („1000 x 0.06396", VAT-inclusive, „-10%" for a discount) as fiscal text under it
  (`DeviceLine.note`, 36h); a driver with no text line carries the quantity in front of the name („1000x Болт"). A
  line worth nothing is left off.
  ⚠ A device prints a quantity to three decimals (`FISCAL_QTY_DECIMALS`) and a document line keeps eight (#1254): a
  line with more than three never goes as a quantity the device would round (`takes`, `deviceHolds`), but as its
  ONE amount with how it sold in text („0.12345678 x 12.00"). The till and the cash sale keep three, so theirs print
  as before.
  ⚠ The line per rate named after the document („Продажба № …", „Връщане по продажба № …") is the last resort only:
  a line below zero, or nothing to weigh. Never make it the rule again to keep the arithmetic simple.
  ⚠ A storno line is worth what its sale's receipt PRINTED for it. `register.printsArticles` marks a sale printed by
  this rule, and `saleLines` then reads `lineShares(sale)`; a sale without the mark keeps the proportional worth
  (`apportion`) its claims were worked out by. Drop the mark's check and an older sale's parts stop adding up to
  its receipt. SUPTO version 7.
  ⚠ The Eltrade driver never loses a receipt over a text (`refusedText`): a note the device answers with syntax /
  invalid command / not allowed is logged and skipped, and a name's second line refused that way is retried once
  with the first line alone. Out of paper, a printer fault, an overflow and a lost answer still stop the receipt:
  the device may have registered the line, and a retry would sell it twice.

- **COD:** the receipt pays nothing. A later payment on it prints nothing, by any method: `prepareReceipt`
  stops at a live delivery receipt, which took all that was owed. ⚠ A second receipt would book the sale
  on the device twice.
  ⚠ A print that fails at issue is NOT retried by Pay: the money is the courier's, and Pay would record
  it as received and print nothing. `POST /invoices/:id/receipt` prints it alone (`owesDeliveryReceipt`,
  `receiptToPrint` on the document), for what is still owed, and the invoice stays due. Until it has,
  `/payments` refuses the courier's money (409 `delivery_receipt_owed`) so the sale cannot end with no
  receipt or part of one; a bank or card payment may go first, and the receipt prints what is left. The
  PDF lists a COD receipt only once the invoice is paid: it paid nothing before.

- **A cash or card header on an unpaid invoice or debit note is no money, where LGR prints**
  (`headerIsNoMoney`, `sale-counting.ts`, read by `effectiveMethods` and `splitTotal`). ⚠ Only there: an
  org with the switch off behaves as it always did, a debit note issued in cash included, because such
  a document stays unpaid there. Sales history keeps the row's total, because it is issued revenue, and
  `meta.summary` gains `unpaid`, so total = cash + card + other + unpaid and the card foots. The digest
  skips the header. The sales register puts its open part in „По банка", never В брой or Карта (the
  operator's rule: the columns partition Общо, and „По банка" takes anything unpaid), and cash on
  delivery keeps its own column.

- ⚠ **A device that is not fiscalized prints text, and the device decides, never a switch** (owner,
  2026-11-01, §6). `receiptMode` (`receipt-mode.ts`, R2 uses it too) reads `fiscalized === false` from the
  device's own status, fresh, in the turn, with no cache; `undefined` or `true` is fiscal, so a Datecs
  never gets text (a Tremol does since #467, from its own 20h status) and a fiscalized device can never print it. ⚠ A status read that fails is never "not
  fiscalized": it is the path of a device that went away. No request field, org setting or screen
  selects it. A till sale follows the same rule since #461 (`decideSaleMode`). The УНП is drawn in the turn, by
  `decideMode`, so a text receipt has none. It stays out of what a text sale stays out of: no УНП, nothing fiscal on its
  18.1–18.3 rows, on no witness, no Z, no receipt range, and the invoice PDF does not call it a fiscal
  receipt. It freezes its document all the same. A text print that fails is `failed`, with no verdict:
  the device holds no money on one. One that started fiscally stays fiscal.

- ⚠ **A Tremol truncates a line's name at 34 and keeps no free text**, so `receipt-lines.ts` picks the
  wording that fits `lineNameMax` and keeps the number. "unknown" is never stored as a receipt number.

- ⚠ **The doors declare their device** (FR-24.50): `/send`, `/payments` and `/receipt` the open session
  of whoever issues or pays, `PUT` and `/void` a dead receipt's, the only way they reach a device.

- ⚠ **`bookingOf` (fenced import) answers `none` for a receipt.** As `register`, the import would dispatch
  its lines.

- ⚠ 36h ran on a fiscalized A3 on 2026-12-06, in the first receipts the till printed by #1025: three texts and
  one name's second line, each answered on a clean status, read from the frame log and not from the paper.
  The proof above has not run on a device: `isReceiptOpen`, the verdicts and `deviceTurn` were driven on the
  simulator and on the Tremol driver over a fake transport.

- ⚠ **`resetEventHandlers` removed nothing until FR-23** (Node reads the argument count, and the bus
  passed an explicit `undefined`), so a test file's listeners piled up between tests.
