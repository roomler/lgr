---
paths:
  - "packages/api/src/invoicing/lib/{session-close,session-auto-close,auto-close-device,owed-z,z-receipt-open,close-not-recorded}.ts"
  - "packages/api/src/invoicing/controllers/pos*"
  - "packages/api/src/controllers/fiscal-device.controller.ts"
  - "packages/services/src/biz/cash-register/owed-z-sale.ts"
  - "packages/db/src/models/pos-session*"
  - "packages/ui-shared/src/cash-register/receipt-refusal.ts"
  - "packages/web/src/modules/invoicing/pos/components/CloseSessionDialog.vue"
  - "packages/web/src/modules/invoicing/pos/views/{PosSessionsView,PosDeviceDetailView}.vue"
  - "packages/tests/src/integration/till-session-auto-close*"
---

# Rules and traps: Fiscal devices, the till and SUPTO: A session's automatic close and its owed Z

Part of [`fiscal.md`](../fiscal.md), the rule of its area: FR-9.11 / FR-9.12, a session somebody forgot closes by itself and its Z owed; a close that could not be recorded, a session that carries LGR's Z, a Z refused with a receipt open (#1349). The close itself (FR-09, the printer gate) is in [`cash-register.md`](cash-register.md).
Every section stands here as it stood there. Why each one exists: [`docs/history/fiscal.md`](../../../docs/history/fiscal.md).

## FR-9.11 / FR-9.12 — a session somebody forgot closes by itself; its Z owed (#1349, 2026-12-17)

Spec: [`docs/fr/FR-09-pos-end-of-day-close.md`](../../../docs/fr/FR-09-pos-end-of-day-close.md). Code: `invoicing/lib/session-close.ts`
(the close, moved whole out of `pos.controller.ts`), `session-auto-close.ts`, `owed-z.ts`, `z-receipt-open.ts` (what a
Z refused with a receipt open says), `close-not-recorded.ts` (what a close that could not be recorded says, and LGR's Z a
session carries). Tests:
`integration/till-session-auto-close.flow.test.ts`.

- ⚠ **The close is one function, `session-close.ts#closeSession`**, for a person's close and the automatic one
  (`auto`). The route keeps only who may close and its key's replay. A change to the close changes both: the claim and
  its lease are the automatic close's lock too, which is why two processes never both close one session.
- ⚠ **Nobody counted an automatic close**: `closingBreakdown` holds `expected` only (`uncountedBreakdown`), and
  `closingBalance` / `difference` stay unset, so the JE handler books no overage or shortage. Never fill them with
  zeros: a counted 0 is a shortage of the whole drawer.
- ⚠ **An owed Z goes first in every turn on its device** (`fiscal/device-turn.ts#setTurnOpener`, installed on import by
  `invoicing/lib/owed-z.ts`). A turn whose owed Z does not print throws `ZOwedError`, which is a `device_busy` (nothing
  of the turn's own document was sent): a sale, a storno or a payment receipt nobody started is removed with what it
  held and refused 409 `z_owed` (`owed-z-sale.ts#givesWayToOwedZ`, never voided), a float stays owed, a close and a
  device report answer 409 `z_owed`. Every door that prints asks first (`printOwedZOfDevice`: `assertSaleMayOpen` at
  the sale, the back-office sale, the counter receipt and refund; `stornoDoor` for both storno routes), so a document is
  refused before it is written or claimed. ⚠ **Only the owed Z of the device the document prints on refuses it** (its
  `printer.deviceId`): asked of every device of the warehouse, a Z owed (or `unknown`) on D1 stopped the till on D2. A storno (keyed or keyless, `printingStorno`) and a receipt that print draw
  their number, and a storno its УНП, in the turn after the owed Z (`numberInTurn`): one that gives way spends none, and one whose
  number an earlier run drew stays under it, voided (#1617, `give-up.ts`). A sale with a УНП stays too, to print later (`keepDrawn`).
  ⚠ **Only a sale can spend a CS number** (the till's sale, and a back-office sale joined to a session): it draws its
  number before its turn (its receipt needs it), so one that gives way to an owed Z met inside its turn (the device came
  back between the door and the turn) leaves a gap of one in CS, as a sale giving way to a close always has. Accepted
  under Н-18 (#1349, third review). **No УНП is ever spent**: every document draws it inside its turn, after the owed Z.
- ⚠ **An owed Z is never printed twice**: what the device said before it (registers, counter) is on the attempt, and a
  lost answer is judged by `judgeLostZ`. A device that cannot say leaves it `unknown`, and only a manager's word in POS
  Sessions settles it. A dropped bridge mid-Z is NOT `not_connected` for this (`zMayHavePrinted`): it may have run. ⚠ The
  counter proves only a Z that printed: one that did not move (a card-only day, registers at 0) is `unknown`, never
  "not printed". ⚠ An Eltrade refusal with `noPaper` / `printerFailure` in its answer is NOT a Z that never ran
  (`zRefusedMidPrint`): it may have closed the day, so it is `unknown` for a manager, its attempt kept. A Tremol's
  "Out of paper, printer failure" (31h), "Overheated printer thermal head" (3Ch) and "Interrupted power supply in fiscal
  receipt" (3Dh) (`tremol.ts#TREMOL_MID_PRINT`) are the same (sixth review). ⚠ **3Dh is a Z that may have printed,
  never a receipt still pending to wait out and retry** (eighth review, reversing the seventh's ruling): ErpNet.FP's
  table (`ErpNet.FP.Core/Drivers/BgZfpFiscalPrinter.Commands.Status.cs`) reads it "3d Interrupt power supply in fiscal
  receipt(one time until status is read)", a latch reported ONCE, on whatever command comes next, so a Z answered with
  it may have run, and a retry could print a second Z. A sale, a float or a device report refused with it is
  `device_refused`, as any refusal. ⚠ The Tremol status table comes from ErpNet.FP's
  source and was never read against a physical Tremol: what a real one answers on a Z that stops mid-print is unproven.
  ⚠ **`judgeLostZ` reads what a person on the keypad can change** (fourth review, no guard): registers refilled by hand
  (a service-in) after a Z that printed read "not printed", and the owed Z prints a second, empty Z, which the session
  keeps as its own; after a card-only day (registers at 0) a receipt printed by hand on the keypad moves the counter, and
  a Z that did not print reads "printed", so the day's totals land in the next Z. While a session's Z is owed nobody
  prints on its device by hand. A manager who sees either compares the device's last Z (its number and time, the
  journal) with the session: two Zs need nothing more; a day with no Z of its own gets one printed now from the device
  page, before the next sale.
- ⚠ **An owed Z goes out only with its try on record, and only while one is owed** (`owed-z.ts`, FR-20.127): settled between the
  look and the record (a manager's word, another process's Z), nothing prints and the answer is `z: null`, a success with
  `found`, never an error. A lost attempt is judged by the second read too, just before the next try's record. ⚠ That read goes
  without the counter when a float of ours printed between the two: the float moved it.
- ⚠ **The automatic close claims with the filter its pass read with** (`autoClosable`, in both): a claim on
  `status: 'open'` alone took a session a person's close had put back `zInDoubtAt` since the read, and printed a second
  Z. It closes on the device the session's documents printed on (`auto-close-device.ts#autoCloseDevice`). ⚠ Its Z closes the device's fiscal day, so the sales of a session
  opened after the closing moment on the same device (somebody working) land in that Z, not in their own session's: a
  person's close does the same today, and it is not changed. An owed Z first in a close's turn extends its lease
  (`OWED_Z_LEASE_MS`), renewed in the turn after it. The device page's Z on a device that owes one IS that Z
  (`fiscal-device.controller.ts`, `settleOwedZInTurn` in one turn), never a second, empty one. ⚠ Its list of the
  sessions it closes the day under (`sessionsUnderZ`) names a session that carries LGR's Z of that device apart
  (`closedByLgrsZ`, with the Z's number: close it without a fiscal report), never as one this Z closes: listed with the
  others, a manager who confirmed printed another Z over it (eleventh review). ⚠ It still asks (twelfth review): with
  only such sessions open, 409 `closed_by_lgrs_z`, in words that say their day was closed by LGR's Z No. … and this Z
  closes the device's NEXT fiscal day (empty, or the sales rung after it). Whether that day takes a Z is unchanged.
- ⚠ **A session on two devices closes by itself only when the other one holds nothing but stornos of it** (#1646, the owner's
  ruling of 2026-12-25), on the device of its sales, by its number, never "the first one connected". What printed and what
  MAY have decides (`MAY_HAVE_PRINTED`: a doubt, a receipt that came out after all), a payment receipt and the opening
  amount among it, read again once the close holds the session. Anything else is a person's (`device_ambiguous`): marked
  `autoCloseLeft` with no `fiscalStatus: 'failed'`, or no later pass would look again.
- ⚠ **The mark of the other device sends nobody to print a Z while a session is open on it** (#1646, `withOwedBeside`,
  `pos.sessions.otherDeviceZTitle`): that session's own close prints it. It is read as the list is, and goes with LGR's next Z
  of that device; a person's close is not marked, for its dialog said it.
- ⚠ **LGR's Z closes a session's day only on the device it printed on** (`lgrsZOn`: the session's `fiscalDeviceId`, or
  none named; twelfth review). The gate-off close (`closedByLgrsZ`), its preview's `lgrsZ` and the device page's list
  all ask it. Two devices, LGR's Z on A and its record failed, the gate off: the close resolved B (the warehouse's
  first, nothing held), said B's day was closed, and wrote B over A. Now it is a close as before (`zOnDevice`), and
  **no close writes its device over a session that carries LGR's Z** (a conditional write in the close's transaction;
  only a close whose own Z printed names its device outright). The guard that refuses a fiscal report over LGR's Z
  still asks of any device. ⚠ **Its words name both devices** (thirteenth review): `lgrsZ` with `printedOn` (A) and
  `byHandOn` (B), in the preview and the answer: LGR's Z No. … on A closed this session's day, print none on A, and B's
  day, if it has this session's sales, is closed on B by hand. Never an unqualified "LGR printed no Z: print it on the
  device", after which a cashier printed a second Z on A by hand. Its unrecorded answer is a Retry for its cashier
  (`gateOff`, `elsewhere`: `pos.close.zNotRecordedGateOffElsewhere`).
- ⚠ **The preview says what this person's press does** (twelfth review): on a session whose day LGR's Z closed, with the
  gate on or the device held, a cashier's press is refused (`z_not_recorded`), so their preview says a manager must
  close it without a fiscal report (`lgrsZ.askManager`). On LGR's Z of ANOTHER device too (thirteenth review): the guard
  refuses that press, so the preview says so, naming the device (`lgrsZ.printedOn`), and a manager's dialog pre-ticks
  "Close without a fiscal report" (`lgrsZ` without `zOnDevice`). A gate-off `closedByLgrsZ` close that cannot be recorded
  answers `z_not_recorded` with `gateOff` (`pos.close.zNotRecordedGateOff`): its cashier closes it again, a Retry,
  never "only a manager can".
- ⚠ **The automatic close never runs a Z over one that may have printed**: `reopenDeadClose`, a person's close whose Z got
  no answer, and a close whose record failed after its Z set `zInDoubtAt` (never cleared), and the pass skips it (and
  the words `CLOSE_INTERRUPTED_ERROR` of one reopened before the mark). A Z that printed is never undone: what throws
  after it keeps the Z's answer on the reopened session. Nothing after the Z may throw before the record: compute
  before it.
- ⚠ **No `'system'` into an ObjectId**: an automatic close passes no `userId` to `enqueuePosting` or the
  `pos.session.closed` event (`PostingJob.userId` is an ObjectId; the posting falls back to the system). It threw a
  CastError in the close's transaction after the Z printed, the session went back to `open`, and every pass printed
  another Z.
- ⚠ **The closing time is a window of 6 hours** (`closeMomentInWindow`): an org turning the close on mid-day closes
  nothing until that night. A device nothing holds is not owed a Z in the 30 s after its bridge dropped nor in a
  process's first two minutes of serving (`awayTooRecently`, from the word for a standby, asked again inside `closeSession`).
- ⚠ **A refusal of an owed Z is `z_owed` with a `reason` and `sessions`** (`ZOwedError.refusal`); the screens map it
  (`receiptRefusalKey`), never its English. Inside a turn it is still `device_busy`; the sale, the storno and the payment
  receipt refuse it (`printInTurn` `refuseOwedZ`, `printReceiptStep`), removing the document nobody started, and a
  device report or a session report's reprint says `z_owed` (`fiscal/device-command.ts#onDevice`,
  `printSessionReport`'s `zOwed`), never "busy with another document"; its page says it by the code (`zOwedMessage`).
- ⚠ **An automatic close's Z that got no answer is a Z that may have printed** (`zOwed.attemptedAt`): when its close
  cannot be recorded, the session is `zInDoubtAt` and a person's, never put back plainly with `release()`.
- ⚠ **A failed close is a person's unless this release marked its Z as never run**: the pass skips an open session with
  `fiscalStatus: 'failed'` unless `zNotRun.error` is its `fiscalError` (a clear refusal of a person's close). What an
  older release left says nothing, and a plain `release()` after a Z that printed left no trace at all: that history
  cannot be told apart, the same risk as a person pressing Close on it.
- ⚠ **A Z is owed only on a device that is not online** (the owner's ruling, fourth review): nothing holds it, or it went
  before the Z was sent (`not_connected`), or it gave no answer (may have printed). A device that answers and refuses the
  Z (locked, not fiscalized; code `device_refused`, not busy, not `zRefusedMidPrint`) leaves the session open as a
  person's close does: `fiscalStatus: 'failed'` with no `zNotRun` (no pass tries it again), `autoCloseLeft`
  (`device_refused`) for POS Sessions, `auto_close_left` on the trail, and the till keeps selling. A Z that never ran on
  an online device the device did not refuse (`bad_input`, `unsupported`, a Tremol NAK) is left the same way under its
  own reason, `z_not_run` (fifth review): never "the device refused" for what the driver said.
- ⚠ **A close that only waits puts the session back as its claim found it** (`release()` with no failure): `zNotRun`
  and the failure it names stay (fifth review). Unset there, a session a person's refused close had left to the
  automatic close was skipped by every later pass (`autoClosable`), with no chip. Only a close that records a failure
  of its own replaces the mark, and it clears `autoCloseLeft` too (the chip spoke of the automatic close's failure,
  not this one). ⚠ **A person's close that could not be recorded is a failure of its own, never a wait, on ANY
  session** (sixth and seventh reviews): without a fiscal report, with the gate off or with no device, LGR printed no Z
  and the Z may be on the device by hand. It leaves a mark the pass skips: `fiscalStatus: 'failed'` with
  `CLOSE_NOT_RECORDED_ERROR` (or `…_WITHOUT_FISCAL_ERROR`, `…_Z_ON_DEVICE_ERROR`) and no `zNotRun`, `closeNotRecorded` (in `autoClosable`;
  POS Sessions shows it, "Close not recorded"), and `zInDoubtAt` where there is a device (none without one: nothing
  can print). Put back with no mark, a session with no earlier failure was the pass's, and it ran a Z over the one by
  hand. Only the automatic close's own failure to record with nothing printed keeps `zNotRun` (`release()`: the next
  pass tries again, and owes the Z).
- ⚠ **A close that could not be recorded says what happened on the device** (500; seventh and eighth reviews):
  `z_not_recorded` ("The fiscal day was closed on the device"; stored `Z_NOT_RECORDED`, `closeNotRecorded.zPrinted`)
  when LGR printed the Z, in this close or an earlier one the session still carries (`zReportNumber`, `zReport`,
  `fiscalClosedAt`): a later close that fails to record never hides it. `z_in_doubt_not_recorded` when an automatic
  close's Z got no answer; `close_not_recorded_without_fiscal` (close again without a fiscal report) after a close
  without one or with the Z on the device by hand (`zOnDevice: true`, and no "(a manager can)": with the printer gate
  off its cashier closes it again, #1266); `close_not_recorded` (close again the same way) otherwise. Each says HOW to
  close again. The screens say each by its code, in en, bg, de, mk (`receiptRefusalKey`), never its English.
- ⚠ **A session that carries LGR's Z keeps saying so** (ninth review): a Z that printed and could not be recorded marks
  `closeNotRecorded.zPrinted` on the FIRST failure too (POS Sessions: "LGR printed this session's Z-report"), and while
  the session carries it (`zReportNumber`, `zReport`, `fiscalClosedAt`) no later failure (a close with a fiscal report
  the device refuses) drops that mark or puts other words in `fiscalError` (`release`, read afresh). A press on a session
  put back after an interrupted close that carries LGR's Z is told `z_not_recorded`, never `close_interrupted` ("if it
  did not print, close again", which runs a second Z): `interruptedAnswer`, at the close and at the session's open.
  `reopenDeadClose` on such a session keeps `Z_NOT_RECORDED` and `closeNotRecorded.zPrinted`, never
  `CLOSE_INTERRUPTED_ERROR` (tenth review).
- ⚠ **No second Z by a press** (tenth review): a close that would run or owe a Z (a fiscal report asked, not the Z on
  the device by hand) reads the session afresh once it has claimed it, and on one that carries LGR's Z prints nothing,
  fails nothing: it is put back plainly (`release()`) and answers 409 `z_not_recorded`, the automatic close too. Before
  it, the automatic close's Z printed, its record failed, and the next morning's Retry in the close dialog (the same
  body) ran a second Z. The dialog offers no Retry on `z_not_recorded`: a manager gets one action, the close without a
  fiscal report, and a cashier is told a manager must close it so (`pos.close.zNotRecorded`; the gate-off words keep
  no manager). The automatic close is refused the same way whether its device is held or not: the guard comes before
  the branch that owes the Z (eleventh review). ⚠ **Every read or write between the claim and the device's first command
  is in one catch** (`unread`; twelfth review: the drawer, the device, the gate, the fresh read, `deviceOwesZ`;
  thirteenth: the lease's renewal for an owed Z, and its renewal in the Z's turn, `CloseUnreadError`): one that throws
  puts the session back plainly (`release()`) and answers 503 `close_session_unread` in our words; uncaught it left the
  session `closing_control`, reopened later as a close whose Z may have printed, with none sent. ⚠ **A database's
  failure is never the device's**: the renewal in the turn reached the Z's catch, `fiscalFailure` read it as
  `device_error` ("may have printed"), the device went `status: 'error'` and the raw database text reached the session
  and the screen. A `release()` that throws too is logged and the answer is the same 503: the session then waits out its
  lease, and goes back plainly (`closeZUnsent`, below). The home guard's refusal there (an org freezing for a move: the
  renewal, the record's removal before the Z or by hand) is `unread` too, and rethrown: 409 `org_home_elsewhere`, as
  the opener's (nineteenth review), never 503 "could not be read". ⚠ In a real freeze the guard refuses the put-back
  too (`release()`, the same home; twentieth review): the error is rethrown with the session still `closing_control`,
  and it goes back plainly once its lease lapses, because its record (`closeZUnsent`) and its lease stay equal. ⚠ **The turn's opener too** (fourteenth review): `owed-z.ts#openTurn`
  turns a throw of `settleOwedZInTurn` into `OwedZOpenerError` (`onDevice`: after its first command to the device). Before it,
  `close_session_unread`; after it (an owed Z of an earlier session printed, or may have, and its record failed; or the
  renewal in the turn threw after the opener printed one, `CloseUnreadError.afterOwedZ`: only an answer with a `z`, never
  `{ z: null }`, an earlier attempt found printed with nothing sent now), 503 `close_not_run_owed_z`:
  this session's Z did not run, an owed Z may have printed (keep that slip for its session), never "nothing was
  printed". Either way put back plainly: never `zInDoubtAt`, never owed, the device never `error`. The owed Z whose
  record failed stays owed with its attempt on record, and the next look judges it (`judgeLostZ`). It carries the error
  as its `cause`, so a 500 of a driver's error says only `Internal server error (ref …)` (`isInternalError` looks through
  `cause`, fifteenth review); its `errorLabels` (for a check that reads them off the error it is handed, as
  `replication/apply.ts` does), and its `code` and `codeName` (a query past its limit stays 503 `query_timeout`). ⚠ It
  wraps everything but the device's refusal (`ZOwedError`) and the home guard's (`HomeElsewhereError`, which passes as it
  is for `spa-fallback.ts`, `at.device` kept beside it, `openerThrew`; eighteenth review): `settleOwedZInTurn` turns every
  failure of the device into `ZOwedError`, so anything else it throws is the server's, a `TypeError` or a plain `Error`
  of ours too, and a 500 of `OwedZOpenerError` says only `Internal server error (ref …)` whatever it wraps
  (`server-error.ts`, by its name). Wrapping only the database's, a `TypeError` or "This master has no node identity"
  reached a door as the device's (`z_owed` `failed`, `device_error`, with its raw text). A door that runs it as its own
  work runs it as an opener too (`settleAsOpener`: `printOwedZ`, the device page's Z).
  ⚠ **In a close, anything the opener threw, whatever its class, is not this close's device failure**
  (seventeenth review: a `HomeElsewhereError` from a guarded `updateMany` of an org freezing for a move, or a plain
  `Error`, took the device-failure branch: "may have printed", `zInDoubtAt`, the device `error`, `z_report_failed`; the
  automatic close owed it `unknown`). The Z's catch asks `openerThrew` before `fiscalFailure`: a `HomeElsewhereError`
  puts the session back plainly (best effort, logged) and is rethrown (409 `org_home_elsewhere`; the automatic close's
  pass logs it; all of it in `unread` since the nineteenth review); anything else is `unread` (`close_not_run_owed_z` when the opener reached the device). Never
  `zInDoubtAt`, never owed, never the device `error`. ⚠ **Every other door rethrows what is not the device's**
  (`owed-z.ts#notTheDevices`, installed into `fiscal/errors.ts`), **by name and cause only** (seventeenth review):
  `OwedZOpenerError` (anything the opener threw), `HomeElsewhereError`, and the database's (`Mongo…`, `BSON…`,
  Mongoose's), on the error or its cause chain. Never `isInternalError`: its message path pattern, `errno` and system codes call a driver's error the
  server's (the bridge's `new Error(<its text>)` with a path in it, Eltrade's or Tremol's `unexpected answer "…"`, a
  driver's `TypeError` while it parsed a Z's answer), and a device page's Z that may have printed answered a bare 500.
  Everything else at a device door stays the device's. A device's command (`onDevice`: X, operator, fiscal-memory, EJ
  reports, the device page's Z), the owed Z at a sale's door (`printOwedZ`) answer a 500 by its ref, never
  `device_error`, `device_timeout` or `z_owed` `failed` with a database's host in it; a session's report stores and
  answers `REPORT_UNREADABLE` with the ref of its log line (`reportUnreadable`: "… (ref …)"; `reason` /
  `reportErrorCode` `unreadable`, and the ref beside it, `ref` / `reportErrorRef` / `errorRef`, four languages), the raw
  text in the log under that ref. A reprint (`reprint`) that meets the home guard answers 409 `org_home_elsewhere`, never
  `unreadable`, and one whose opener threw what is not the database's (a `TypeError`) a 500 by its ref (eighteenth
  review); the close's own report never throws past the close, and stores `REPORT_UNREADABLE` for it. A close that could not be recorded keeps LGR's Z this close read (`lgrsZ`) when the read
  after it fails too (`zEarlier`).
- ⚠ **No raw database text on the session or the screen** (eighth review, the 500 rule of `platform/tenancy.md`):
  `closeNotRecorded.error` and `fiscalError` of a close that could not be recorded are fixed sentences; what the
  database threw goes to the log only.
- ⚠ **The device's presence is read again before a close owes a Z it has not yet tried** (`!zOwed.attemptedAt`;
  `deviceHeldNow`, every pod's rows): a bridge that registered on another pod since the pass looked holds the device,
  and the session waits for the next pass; a read that fails is a wait too (`presence_unread`), never a throw that
  leaves the session `closing_control` to be reopened in doubt. This narrows the window between pods; it does not close
  it: a bridge registering between that read and the commit is still owed a Z, which then prints first in its next turn.
- ⚠ **A close that lost its hold says so** (`close_taken_over`, en/bg/de/mk): its lease lapsed while it waited for the
  device, and another press put the session back or took it. Never "already being closed" over an open session. After
  the turn's opener printed an owed Z (`owedZ: true`, fifteenth review) it says to keep that slip for the earlier
  session. What a
  close writes after it lost its hold is only a Z's answer that printed (`Z_NOT_RECORDED`), whoever holds it now; an
  automatic close's Z that got no answer marks the session only while that close still holds it (`holdsIt`, with its
  `autoCloseClaimedAt`).
- ⚠ **The automatic close's own dead close goes back by itself** (`autoCloseClaimedAt` on its claim): past the lease the
  pass reopens it `zInDoubtAt`, and the first person to press Close is told (`closeInterruptedUntold`). A person's dead
  close is still reopened only by a press: put back silently, their next press ran a Z unwarned. Only in an org homed
  here (`homeScope`). ⚠ **"May have printed" only when this close's Z was sent, or may have been** (eighteenth review):
  a close that may print LGR's Z claims with `closeZUnsent`, removed by the last write before the Z command
  (`zReportOwingFloat`'s `beforeZ`, conditional on `holdsIt`; one that throws or finds the hold gone sends nothing) and
  by a close whose Z is the device's by hand (the gate off); a close without a fiscal report never carries it. A dead
  close that still carries it never sent its Z, and `reopenDeadClose` puts it back plainly (`not_sent`): no `zInDoubtAt`,
  not failed, its `zNotRun` kept, nobody told, and the automatic close may take it again; a person's press then closes
  it, and the cashier's open (#454) finds it open (400 `session_put_back`, in the org's language; the terminal loads that
  session). In a real freeze the guard refuses the opener's write and the put-back alike: before this, the session
  waited out its lease to be reopened "may have printed", a person's for good; now the error is rethrown with the
  session still `closing_control`, and once its lease lapses it goes back plainly, its record and its lease being
  equal. Without the mark (sent, by hand, without a fiscal
  report, or an older pod's close) it is in doubt as before.
  ⚠ **The record is the claim's own** (nineteenth review): `closeZUnsent` holds the claim's lease (the value of
  `closeLeaseUntil`, written by the claim and by `renewLease` alike), and `reopenDeadClose` puts back plainly only when
  the two are equal (`$expr`) and it is a date. A pod of a release before it (master `68679d2b9`) never knew the field:
  a version mix left a record behind (this release's claim died before its Z; an older pod reopened it "may have
  printed", leaving the field; a person closed it there, its Z printed, the process died before the commit), and a
  record trusted as it stood put that close back plainly: a press then printed a SECOND Z. An older pod's claim,
  renewal or reopen writes the lease alone, so the two differ, and that close is in doubt. A record that is no date
  (`true`) proves nothing. ⚠ **Two presses at once on such a dead close**: the one that loses the reopen
  (`reopenDeadClose` false) reads the session again and answers by it (`afterLostReopen`): "may have printed" only when
  the winner put it back in doubt; open again, it closes as any press does (one claim wins); being closed by the winner,
  400 `session_closing` (twentieth review: by its code, as the open route, never English words with no code). The
  cashier's open answers the same way: 409 `close_interrupted`, 400 `session_put_back`, or 409 `session_closing`; closed
  by the winner meanwhile, a new session opens. ⚠ **A rolled-back removal of the record** (the `beforeZ` unset lost to a
  failover, the record then saying "not sent" over a Z that was sent) cannot happen on production's MongoDB, a
  single-member replica set with the implicit `w: majority`, nor on a master's, which its supervisor starts as the
  single-member replica set `rs0` on 127.0.0.1 (`packages/server/src/mongod.rs`, `replSetInitiate` with one member).
- The owed Z's answer reaches the session's stored report too (`report.zReportNumber`, `owed-z.ts#reportHasZ`): its
  close stored the report before the Z printed.
