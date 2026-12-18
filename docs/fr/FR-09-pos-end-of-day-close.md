# FR-09 — POS end-of-day close („Каса и приключване")

FR-09 (roomler/lgr#18, 2026-08-25) is the close of a till session: the Z-report first, the session closed only once
the device confirms it, the drawer counted per method, its journal entry. FR-9.1 to FR-9.10 were built from the issue
and are told in [`docs/history/fiscal.md`](../history/fiscal.md) („FR-09 — POS end-of-day close"); their traps are in
[`.claude/rules/fiscal/cash-register.md`](../../.claude/rules/fiscal/cash-register.md). This page holds the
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
   own claim (`open` → `closing_control`, with its lease) is the lock, so a session is closed once.
5. **Never under a sale, never too soon.** A device whose turn is taken, a document of the session nobody finished (the
   close's own refusal), or a Z that does not get the device's turn within 5 s: the session stays open, and the next
   pass tries again. Nor is a Z owed on a device nothing holds whose bridge dropped in the last 30 s, or in a process
   started less than two minutes ago (`SESSION_AUTO_CLOSE_BRIDGE_GRACE_MS`), while its bridges re-register: both
   are asked before the claim and again at the close itself (`session-close.ts#awayTooRecently`).
6. **The close is a person's** (`invoicing/lib/session-close.ts#closeSession`), with three differences:
   - nobody counted: `closingBreakdown` holds `expected` only, `closingBalance` and `difference` stay unset, so no
     overage or shortage is booked; every other booking (the journal entry, the batch) is the person's close's;
   - the trail's actor is the system (`session-auto-close`), and the session says `autoClosedAt`, which POS Sessions
     shows as „Closed by itself". The posting job and the event carry no person (`userId` is an ObjectId): the
     entry's actor is the system;
   - the Z: when the device is held here, it runs as a person's close runs it. When nothing holds it, or the Z
     fails, the session closes without it and **the Z is owed** on that device (FR-9.12). With the printer gate off
     and nothing holding the device (#1266) it closes as a person's close does then, `skipped`, owing nothing. A Z the
     driver clearly refused (a Tremol NAK, a command refused before it was written) is owed plainly; one that may have
     run is owed with what the device said before it, or `unknown` when it said nothing.
7. **A Z that printed is never undone.** Whatever fails after it (the record, the journal entry's job) puts the session
   back `open` with the Z's answer kept on it (`zReportNumber`, `zReport`, `fiscalClosedAt`), `fiscalStatus: 'failed'`,
   and `zInDoubtAt`, so no pass prints another; a person closes it without a fiscal report.
8. **A person's close changes in three ways, on purpose**; otherwise it is the same code with the same answers. A device
   that owes an earlier session's Z which does not print answers 409 `z_owed` (FR-9.12), never `receipt_open`; a
   close whose Z got no answer marks the session `zInDoubtAt`; and a Z that printed before its close could not be
   recorded keeps its answer on the reopened session, with `fiscalError` `Z_NOT_RECORDED`. A close the device clearly
   refused is marked `zNotRun` (its error), which is what leaves it to the automatic close. A person closing a session
   the automatic close holds or closed is told so (400 `session_closed_automatically`, in the org's language). The
   automatic close never reopens, edits or repeats a close a person made.
9. **A failed close is a person's.** An open session with `fiscalStatus: 'failed'` is skipped unless its `zNotRun.error`
   is its `fiscalError`: a failure an older release left (a timeout, a bridge that dropped, a Z that printed and was
   not recorded) says nothing of whether the Z ran. An automatic close's Z that got no answer, then a close that could
   not be recorded, is `zInDoubtAt` as well, never `open` owing nothing.
10. **The automatic close's own close that died in its Z** (its process died; `autoCloseClaimedAt` on the claim) is put
   back by the pass once its lease is past, `zInDoubtAt`, at any hour: left `closing_control` it kept a master's update
   gate shut until somebody pressed. Nobody was told, so the first person to press Close is (`closeInterruptedUntold`,
   409 `close_interrupted`), and it is theirs from then on. A person's dead close is still reopened only by a press.

## FR-9.12 — an owed Z prints once, when its device is back, before its next receipt

1. **Recorded on the session**: `fiscalStatus: 'owed'` and `zOwed` (`deviceId`, `state`, `since`, the last error).
2. **First in every turn on the device** (`fiscal/device-turn.ts#setTurnOpener`, installed by `owed-z.ts`): a sale, a
   storno, a receipt, a session's opening float, another close's Z, a report. The owed sessions' pending floats go
   first, then the Z, and its answer is kept on each session it closes (`zReport`, `zReportNumber`, `fiscalClosedAt`,
   `fiscalStatus: 'closed'`, `zOwed.state: 'printed'`). One Z closes the device's day, so it settles every session
   owing on that device.
3. **When the device is held again** (its bridge registered, its TCP connected), in a turn of its own, so a device
   that comes back while nobody sells does not stay owing. And **at each door that prints a document** (the till's
   sale, a back-office sale, a counter receipt, a counter refund, both storno doors, `stornoDoor`): a Z that does not
   print refuses it with 409 `z_owed`, its `reason` (`failed`, `unknown`, `away`) and the owing `sessions`, before
   anything of it is written or claimed. The screens say it in the org's language by the code and the reason
   (`receipt-refusal.ts#receiptRefusalKey`). A Z that turns up owed only inside the document's own turn refuses the
   same way (`owed-z-sale.ts#givesWayToOwedZ`): a sale, a storno or a payment receipt not started is removed with what
   it held (a storno's claim on its sale, a receipt's hold), never voided. A storno and a receipt that print draw
   their number (and a storno its УНП) in the turn, after the owed Z (`numberInTurn`), so they spend none; a keyless
   storno drew its number at its insert, after the door's look. An X report or another device report refused for it
   answers 409 `z_owed` too (`fiscal/device-command.ts#onDevice`), and so does a session report's reprint
   (`printSessionReport`); the pages say it by the code (`zOwedMessage`). The opening float stays owed and goes first
   with the next document.
4. **Never twice.** Before the Z goes out, what the device says is recorded with the attempt: its cash registers
   (cash + ServIn + ServOut, which a Z zeroes) and its document counter. An attempt whose answer was lost is judged at
   the next look (`judgeLostZ`): registers that held something and now hold nothing, or a counter that moved, say it
   printed, and it is recorded without its answer and not printed again. A device that cannot say leaves it
   `unknown`, and nothing prints on the device until a manager looks at it and says. A driver with no reads at all (a
   Datecs, a Tremol) can never say: an attempt a restart cut off is `unknown` at once, never asked again on every turn.
5. **By hand** from POS Sessions (`POST /trade/pos/session/:id/owed-z`: the till's rule, `till.sell`, then
   `till.manage-sessions` in the controller): print it now, or the manager's word (`printed`). On an `unknown` attempt:
   printed (closed without its answer) or not (it prints). On a plain owed Z, `printed: true`: **the Z was printed on
   the device by hand**, or the device it is owed on was deactivated or replaced and its day closed there
   (`owed-z.ts#settleOwedZByHand`): every session owing on that device is `zOwed.state: 'settled'`, `fiscalStatus:
   'closed'`, with `settledBy` and the trail's `z_owed_settled` naming the manager, and nothing prints on it after.
