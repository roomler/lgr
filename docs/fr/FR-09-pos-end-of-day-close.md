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
2. **Which session.** One still `open` once the org's latest closing moment has passed, that was opened before that
   moment (`session-auto-close.ts#lastCloseMoment`). A session opened after it is somebody working, and is left for
   the next day's. A session being closed is not touched: a live close is somebody's, a dead one goes back to `open`
   by the path that reopens it, and the next pass closes it.
3. **Where.** On the org's home only (`homeScope`). Every process looks (`every-pod`, every 5 minutes,
   `SESSION_AUTO_CLOSE_INTERVAL_MS`); a device another process holds is that process's to close on, and the close's
   own claim (`open` → `closing_control`, with its lease) is the lock, so a session is closed once.
4. **Never under a sale.** A device whose turn is taken, a bridge lost in the last 30 s, a document of the session
   nobody finished (the close's own refusal), or a Z that does not get the device's turn within 5 s: the session stays
   open, and the next pass tries again.
5. **The close is a person's** (`invoicing/lib/session-close.ts#closeSession`), with three differences:
   - nobody counted: `closingBreakdown` holds `expected` only, `closingBalance` and `difference` stay unset, so no
     overage or shortage is booked; every other booking (the journal entry, the batch) is the person's close's;
   - the trail's actor is the system (`session-auto-close`), and the session says `autoClosedAt`, which POS Sessions
     shows as „Closed by itself";
   - the Z: when the device is held here, it runs as a person's close runs it. When nothing holds it, or the Z
     fails, the session closes without it and **the Z is owed** on that device (FR-9.12). With the printer gate off
     and nothing holding the device (#1266) it closes as a person's close does then, `skipped`, owing nothing.
6. **A person's close is untouched**: same code, same answers. The automatic close never reopens, edits or repeats a
   close a person made.

## FR-9.12 — an owed Z prints once, when its device is back, before its next receipt

1. **Recorded on the session**: `fiscalStatus: 'owed'` and `zOwed` (`deviceId`, `state`, `since`, the last error).
2. **First in every turn on the device** (`fiscal/device-turn.ts#setTurnOpener`, installed by `owed-z.ts`): a sale, a
   storno, a receipt, a session's opening float, another close's Z, a report. The owed sessions' pending floats go
   first, then the Z, and its answer is kept on each session it closes (`zReport`, `zReportNumber`, `fiscalClosedAt`,
   `fiscalStatus: 'closed'`, `zOwed.state: 'printed'`). One Z closes the device's day, so it settles every session
   owing on that device.
3. **When the device is held again** (its bridge registered, its TCP connected), in a turn of its own, so a device
   that comes back while nobody sells does not stay owing. And **before a sale** at each door that prints (the till's
   sale, a back-office sale, a receipt, a refund): a Z that does not print refuses the sale with 409 `z_owed` and the
   reason, before anything of it is written.
4. **Never twice.** Before the Z goes out, what the device says is recorded with the attempt: its cash registers
   (cash + ServIn + ServOut, which a Z zeroes) and its document counter. An attempt whose answer was lost is judged at
   the next look (`judgeLostZ`): registers that held something and now hold nothing, or a counter that moved, say it
   printed, and it is recorded without its answer and not printed again. A device that cannot say leaves it
   `unknown`, and nothing prints on the device until a manager looks at it and says.
5. **By hand** from POS Sessions (`POST /trade/pos/session/:id/owed-z`: the till's rule, `till.sell`, then `till.manage-sessions` in the controller): print it now, or, on
   an `unknown` attempt, the manager's word: printed (closed without its answer) or not (it prints).
