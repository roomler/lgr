# FR-09 — POS end-of-day close („Каса и приключване")

FR-09 (roomler/lgr#18, 2026-08-25) is the close of a till session: the Z-report first, the session closed only once
the device confirms it, the drawer counted per method, its journal entry. FR-9.1 to FR-9.10 were built from the issue
and are told in [`docs/history/fiscal.md`](../history/fiscal.md) („FR-09 — POS end-of-day close"); their traps are in
[`.claude/rules/fiscal/cash-register.md`](../../.claude/rules/fiscal/cash-register.md), and those of FR-9.11 / FR-9.12 in
[`session-auto-close.md`](../../.claude/rules/fiscal/session-auto-close.md). This page holds the
requirements added since.

## FR-9.11 — a session somebody forgot closes by itself (roomler/lgr#1349, the owner 2026-12-17)

> i would add it as config on org level, to auto-close e.g. at certain time and if fiscal device is not online, the
> close without Z report, but allowing the Z report to get printed out when it gets back online. Also remember, most
> of the times the users will close the session themselves and generate the Z report. So auto-close would be a
> mechanism to close it in case they forgot.

1. **A setting of the org**, `settings.cashRegister.autoClose`: `enabled` (off unless the org turns it on) and `time`
   (`HH:MM`, a time of the org's own day, `settings.timezone`; 21:00 when none is chosen). An admin sets it on
   Settings → Organization → Cash register.
2. **When: a window.** The automatic close acts on the latest closing moment only while now is less than **6 hours
   after** it (`session-auto-close.ts#closeMomentInWindow`, `AUTO_CLOSE_WINDOW_MS`; the coordinator's reading of the
   owner's "at certain time", 2026-12-18). Outside it nothing is closed: an org that turns the close on at 14:00 closes
   nothing until its time that night, and a session that could not close in the window closes at the next night's.
   The six hours are real hours, on the nights the clocks change too.
3. **Which session.** One still `open` in the window, that was opened before the moment
   (`session-auto-close.ts#lastCloseMoment`). A session opened after it is somebody working, and is left for the next
   day's. A session being closed is not touched: a live close is somebody's. **A session a Z of whose close may have
   printed is a person's** (`zInDoubtAt`): one a dead close left and a person reopened (`reopenDeadClose`, which says
   `CLOSE_INTERRUPTED`), one whose person's close got no answer from its Z, and one whose Z printed and whose close
   could not be recorded. The automatic close never runs a second Z over it, and never closes it; one reopened before
   the mark existed is known by its words (`CLOSE_INTERRUPTED_ERROR`).
4. **Where.** On the org's home only (`homeScope`). Every process looks (`every-pod`, every 5 minutes,
   `SESSION_AUTO_CLOSE_INTERVAL_MS`); a device another process holds is that process's to close on, and the close's
   own claim (`open` → `closing_control`, with its lease) is the lock, so a session is closed once. ⚠ The claim carries
   every exclusion of the pass's read (`session-close.ts#autoClosable`): the read is minutes old by the time it claims,
   and a session a person's close put back `zInDoubtAt` meanwhile is not taken. The automatic close's own dead close
   (10.) is looked for in every org homed here, the setting on or off.
5. **Never under a sale, never too soon.** A device whose turn is taken, a document of the session nobody finished (the
   close's own refusal), or a Z that does not get the device's turn within 5 s: the session stays open, and the next
   pass tries again. Nor is a Z owed on a device nothing holds whose bridge dropped in the last 30 s, or in a process
   started less than two minutes ago (`SESSION_AUTO_CLOSE_BRIDGE_GRACE_MS`), while its bridges re-register: both
   are asked before the claim and again at the close itself (`session-close.ts#awayTooRecently`). Who holds the device
   is read once more, from every process's presence rows, before a close commits as owed a Z it has not yet tried
   (no attempt went out, `!zOwed.attemptedAt`; `session-close.ts#deviceHeldNow`; a read that fails is a wait too): a bridge that registered on another process since the pass looked holds the
   device, and the session waits for the next pass. This narrows the window between processes; it does not close it.
6. **The close is a person's** (`invoicing/lib/session-close.ts#closeSession`), with three differences:
   - nobody counted: `closingBreakdown` holds `expected` only, `closingBalance` and `difference` stay unset, so no
     overage or shortage is booked; every other booking (the journal entry, the batch) is the person's close's;
   - the trail's actor is the system (`session-auto-close`), and the session says `autoClosedAt`, which POS Sessions
     shows as „Closed by itself". The posting job and the event carry no person (`userId` is an ObjectId): the
     entry's actor is the system;
   - the device: **the one the session's documents printed on** (`register.fiscalDeviceNumber`, and its float's), and
     with nothing printed the warehouse's only device (`auto-close-device.ts#autoCloseDevice`). **On two devices** (the
     owner, 2026-12-25, #1646): when all that printed or may have printed on the other one is stornos of the session, it
     closes on the device its **sales** (a till sale, a payment receipt) were made on, found by its number. That one Z
     prints; POS Sessions marks the session „No Z-report: …" for the other device (`autoClosedBeside`, `otherDevices`)
     until LGR has a Z of it. Sales, a payment receipt or the opening amount on both, no sale at all on two, two devices
     and nothing printed, or a device deactivated since: left for a person (`device_ambiguous`), marked in POS Sessions
     („Left open for a person", `autoCloseLeft`) and once on the trail, with no failure, so each pass looks again. A Z
     owed on the wrong device closes another till's day. Its Z closes the device's
     day, sales of a session opened after the closing moment on the same device included, as a person's close does;
   - the Z: when the device is held here, it runs as a person's close runs it. When **the device is not online**
     (nothing holds it, it went before the Z was sent, or it gave no answer), the session closes without it and **the Z
     is owed** on that device (FR-9.12). A device that answers and **refuses** the Z (locked, not fiscalized, an
     Eltrade "not allowed now"; not "busy", no paper or printer state) leaves the session open as a person's refused
     close does (`fiscalStatus: 'failed'`), marked for a person (`autoCloseLeft`, `device_refused`; POS Sessions shows
     „Left open for a person" with the device's words, the trail `auto_close_left`); no pass tries it again, and the
     till keeps selling. So does a Z that never ran on a device that is online without the device refusing it (the
     driver cannot run it, `unsupported`; it refused the command before sending it, `bad_input`; a Tremol NAK, the
     frame not taken), under its own reason, `z_not_run`. With the printer gate off
     and nothing holding the device (#1266) it closes as a person's close does then, `skipped`, owing nothing. A Z
     refused before it was written (no socket, a bridge that would not take it) is owed plainly; one that may have run is owed with what the device said before it, or `unknown` when it said nothing. An
     Eltrade refusal with a paper or printer state (`noPaper`, `printerFailure`) may have closed the day before the
     print failed: `unknown`, for a manager (`owed-z.ts#zRefusedMidPrint`).
7. **A Z that printed is never undone.** Whatever fails after it (the record, the journal entry's job) puts the session
   back `open` with the Z's answer kept on it (`zReportNumber`, `zReport`, `fiscalClosedAt`), `fiscalStatus: 'failed'`,
   and `zInDoubtAt`, so no pass prints another; a person closes it without a fiscal report.
8. **A person's close changes in three ways, on purpose**; otherwise it is the same code with the same answers. A device
   that owes an earlier session's Z which does not print answers 409 `z_owed` (FR-9.12), never `receipt_open`; a
   close whose Z got no answer marks the session `zInDoubtAt`; and a Z that printed before its close could not be
   recorded keeps its answer on the reopened session, with `fiscalError` `Z_NOT_RECORDED`. A close the device clearly
   refused is marked `zNotRun` (its error), which is what leaves it to the automatic close. A person closing a session
   the automatic close closed is told so (400 `session_closed_automatically`), and one it holds that it is being closed
   (400 `session_closing_automatically`: it may yet give way), each in the org's language under its own title. A person
   whose page read the session while the automatic close held it, and pressed after that close put it back in doubt, is
   told `close_interrupted` (the claim reads the session as it was). An owed Z that goes first in a close's turn extends
   the close's lease by its own length (`OWED_Z_LEASE_MS`), renewed in the turn once it printed, so a long double-Z turn
   never reads as a dead close. A close whose hold lapsed while it waited for the device's turn, and which another press
   put back or took, answers 400 `close_taken_over` (nothing printed for it; look at the session, close again; after an
   owed Z of an earlier session printed first in its turn, `owedZ: true`, keep that slip for that session), in the
   org's language. The automatic close never repeats a close a person made, and reopens only its own dead close (10.).
   What a close writes on a session it no longer holds is only the answer of a Z that printed (7.), whoever holds it
   now; an automatic close's Z that got no answer marks the session `zInDoubtAt` only while that close still holds it.
9. **A failed close is a person's.** An open session with `fiscalStatus: 'failed'` is skipped unless its `zNotRun.error`
   is its `fiscalError`: a failure an older release left (a timeout, a bridge that dropped, a Z that printed and was
   not recorded) says nothing of whether the Z ran. An automatic close's Z that got no answer, then a close that could
   not be recorded, is `zInDoubtAt` as well, never `open` owing nothing. A person's close that printed no Z of LGR's (without a fiscal report, the
   printer gate off, no device) and could not be recorded is a person's too, on any session (`closeNotRecorded`,
   `fiscalStatus: 'failed'` with no `zNotRun`, `zInDoubtAt` where there is a device): its Z may be on the device by hand.
   A session that carries LGR's Z from an earlier close says so again when a later close fails to record
   (`z_not_recorded`), and each answer says how to close again; a Z that printed and could not be recorded is marked so
   from its first failure on (`closeNotRecorded.zPrinted`), and no later failure drops it. A close that would print or
   owe a Z on a session that carries LGR's Z prints nothing: it puts the session back as it was and answers
   `z_not_recorded` (a manager closes it without a fiscal report; the dialog offers no Retry), the automatic close too,
   its device held or not; any read or write between the claim and the device's first command that fails (the lease's
   renewal too, in the Z's turn, and the read of the Z the device owes in the turn's opener) puts the session back
   plainly, 503 `close_session_unread`, never a device failure. Once the opener went to the device for a Z owed for an
   earlier session, a database failure after it (that Z's record, the renewal after it) is no device failure either:
   this session's Z did not run and it is put back plainly, 503 `close_not_run_owed_z` (an owed Z may have printed:
   keep that slip for its session), never "nothing was printed", never `zInDoubtAt`, the device never `error`.
   Whatever the opener throws is never this close's device failure: the home guard's refusal (an org freezing for a
   move) puts the session back plainly and answers 409 `org_home_elsewhere`, and so does the guard's refusal of this
   close's own writes before its Z (the lease's renewal, the record's removal below); anything else is the 503 above. In a real
   freeze the guard refuses the put-back too: the 409 is answered with the session still `closing_control`, which waits
   out its lease and then goes back plainly (10.), as its Z was never sent: its record of a Z not sent and its lease stay
   equal. Nor at any other door: whatever the opener throws but the device's refusal (a `TypeError`, a plain
   `Error` of ours) is the server's, a 500 by its ref with no raw text, the device untouched (an X, the device page's Z,
   a sale's owed Z, a report's reprint); the home guard's refusal is 409 `org_home_elsewhere`. A driver's error stays the
   device's.
   With the printer gate off such a session, its Z printed on the device the close resolves, closes as without a fiscal
   report (`skipped`, LGR's Z kept), and the dialog says its day was closed by LGR's Z No. …, never "print the Z on the
   device" (a second Z by hand); LGR's Z on another device A, closing on B, closes as with the gate off before, in
   words that say LGR's Z No. … on A closed this session's day and B's day, if it has this session's sales, is closed on
   B by hand (its unrecorded answer a Retry for its cashier), and no close writes its device over the one LGR's Z
   printed on. A preview says what this person's press does: a manager must close it without a fiscal report when the
   press would be refused, LGR's Z on any device, naming the device it printed on; a manager's dialog pre-ticks it. The device page's Z names it apart, to close without a fiscal report, and asks
   (`closed_by_lgrs_z`): that Z closes the device's NEXT fiscal day. A Tremol that refuses the Z
   with a receipt open never says whose the receipt is, nor tells anyone to cancel it: a sale of LGR's cut by a dropped
   bridge or a restart may have left it. With a receipt seen left open there, or a document on that device in that org
   not proven (`pending` or `unknown`, every receipt type), it answers `device_receipt_open_in_doubt` (maybe that sale:
   settle it under Cash Register Sales, then close again; with none named, a manager finishes the receipt on the device
   if nothing there is in doubt, named or not); otherwise, and always for 36h (a non-fiscal receipt open),
   `device_receipt_open` (a manager finishes it on the device, then closes again). A document still `pending` with its
   lease live that sent nothing yet is only queued for the device's turn: named apart as waiting to print, never in
   doubt. Never "a sale is printing".
10. **The automatic close's own close that died in its Z** (its process died; `autoCloseClaimedAt` on the claim) is put
   back by the pass once its lease is past, `zInDoubtAt`, at any hour: left `closing_control` it kept a master's update
   gate shut until somebody pressed. Nobody was told, so the first person to press Close is (`closeInterruptedUntold`,
   409 `close_interrupted`), and it is theirs from then on. A person's dead close is still reopened only by a press.
   "May have printed" only when the dead close's Z was sent, or may have been: a close that may print LGR's Z claims the
   session with `closeZUnsent`, which the last write before its Z command removes (as does a close whose Z is the
   device's by hand; a close without a fiscal report never carries it). A dead close that still carries it never sent
   its Z: it goes back plainly, no `zInDoubtAt`, not failed, nobody told, and the automatic close may take it again
   (the pass reopens its own; a person's press closes a person's, and their next open finds it open, told so by the
   code `session_put_back` in the org's language, and the terminal loads it). The record is that claim's own: it holds
   the claim's lease, renewed with it, and counts only while the two are equal. A pod of an earlier release writes the
   lease alone (its claim, its renewal) and never removes the record, so a record it left behind never says "not sent":
   that close is in doubt, as every close was before. Of two presses at once on such a dead close, the one that loses
   the reopen reads the session again: told "may have printed" only when the other put it back in doubt; otherwise it
   closes the session as any press does, or is told it is already being closed (`session_closing`, in the org's
   language).

## FR-9.12 — an owed Z prints once, when its device is back, before its next receipt

1. **Recorded on the session**: `fiscalStatus: 'owed'` and `zOwed` (`deviceId`, `state`, `since`, the last error).
2. **First in every turn on the device** (`fiscal/device-turn.ts#setTurnOpener`, installed by `owed-z.ts`): a sale, a
   storno, a receipt, a session's opening float, another close's Z, a report. The owed sessions' pending floats go
   first, then the Z, and its answer is kept on each session it closes (`zReport`, `zReportNumber`, `fiscalClosedAt`,
   `fiscalStatus: 'closed'`, `zOwed.state: 'printed'`), and its number in the session's stored report
   (`report.zReportNumber`), which a reprint and the report's page read. One Z closes the device's day, so it settles every session
   owing on that device.
3. **When the device is held again** (its bridge registered, its TCP connected), in a turn of its own, so a device
   that comes back while nobody sells does not stay owing. And **at each door that prints a document** (the till's
   sale, a back-office sale, a counter receipt, a counter refund, both storno doors, `stornoDoor`): a Z that does not
   print refuses it with 409 `z_owed`, its `reason` (`failed`, `unknown`, `away`) and the owing `sessions`, before
   anything of it is written or claimed. The screens say it in the org's language by the code and the reason
   (`receipt-refusal.ts#receiptRefusalKey`). A Z that turns up owed only inside the document's own turn refuses the
   same way (`owed-z-sale.ts#givesWayToOwedZ`): a sale, a storno or a payment receipt not started is removed with what
   it held (a storno's claim on its sale, a receipt's hold), never voided. A storno and a receipt that print draw
   their number (and a storno its УНП) in the turn, after the owed Z (`numberInTurn`), so they spend none, a keyless
   storno too (`register.service.ts#printingStorno`). Only the owed Z of **the device the document prints on** refuses it
   (`owed-z.ts#printOwedZOfDevice`): another device's owed Z, refused or `unknown`, stops nothing of this one. **Only a sale can spend a CS number**: it draws it before its
   turn (its receipt needs it), so one that gives way inside its turn leaves a gap of one, as a sale giving way to a
   close always has (accepted under Н-18); **no УНП is ever spent**. A receipt at issue that meets it answers the
   issue with `receiptCode: 'z_owed'` and its `receiptRefusal`, said in the org's language. An X report or another device report refused for it
   answers 409 `z_owed` too (`fiscal/device-command.ts#onDevice`), and so does a session report's reprint
   (`printSessionReport`); the pages say it by the code (`zOwedMessage`). The opening float stays owed and goes first
   with the next document.
4. **Never twice.** Before the Z goes out, what the device says is recorded with the attempt: its cash registers
   (cash + ServIn + ServOut, which a Z zeroes) and its document counter. An attempt whose answer was lost is judged at
   the next look (`judgeLostZ`): registers that held something and now hold nothing, or a counter that moved, say it
   printed, and it is recorded without its answer and not printed again. Registers that still hold it say it did not.
   A counter that did not move proves nothing (that a device's counter moves on a Z is not proven): with registers that
   held nothing before (a card-only day, no float) the attempt is `unknown`. A device that cannot say leaves it
   `unknown`, and nothing prints on the device until a manager looks at it and says. A driver with no reads at all (a
   Datecs, a Tremol) can never say: an attempt a restart cut off is `unknown` at once, never asked again on every turn.
   ⚠ The judging reads what the keypad can change, and nothing guards it: registers refilled by hand after a Z that
   printed read "not printed" (a second, empty Z prints, and the session keeps it), and after a card-only day a receipt
   printed by hand moves the counter, so a Z that did not print reads "printed" (the day's totals land in the next Z).
   While a Z is owed nobody prints on its device by hand. A manager who sees either compares the device's last Z (its
   number, its time, the journal) with the session: two Zs need nothing more; a day with no Z of its own gets a Z from
   the device page at once, before the next sale.
5. **By hand** from POS Sessions (`POST /trade/pos/session/:id/owed-z`: the till's rule, `till.sell`, then
   `till.manage-sessions` in the controller): print it now, or the manager's word (`printed`). On an `unknown` attempt:
   printed (closed without its answer) or not (it prints). On a plain owed Z, `printed: true`: **the Z was printed on
   the device by hand**, or the device it is owed on was deactivated or replaced and its day closed there
   (`owed-z.ts#settleOwedZByHand`): every session owing on that device is `zOwed.state: 'settled'`, `fiscalStatus:
   'closed'`, with `settledBy` and the trail's `z_owed_settled` naming the manager, and nothing prints on it after.
   **The device page's Z** on a device that owes one is that Z (`fiscal-device.controller.ts`, in one turn with
   `settleOwedZInTurn`): it prints once, settles the owing sessions, and the page says so (`owedZ`); before, the owed Z
   went first and the page's own printed a second, empty one.
