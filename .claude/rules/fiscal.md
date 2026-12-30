---
paths:
  - "packages/fiscal/**"
  - "packages/desktop/**"
  - "packages/api/src/invoicing/controllers/pos*"
  - "packages/api/src/invoicing/controllers/cash-*"
  - "packages/api/src/invoicing/controllers/invoice.controller.ts"
  - "packages/services/src/biz/document/**"
  - "packages/api/src/invoicing/lib/cash-register-*"
  - "packages/api/src/invoicing/lib/counter-*"
  - "packages/web/src/modules/invoicing/pos/**"
  - "packages/web/src/modules/invoicing/views/CashSale*"
  - "packages/services/src/biz/cash-register/**"
  - "packages/services/src/biz/*fiscal*"
  - "packages/services/src/biz/*cash*"
  - "packages/services/src/biz/sequence.service.ts"
  - "packages/services/src/biz/supto-export.service.ts"
  - "packages/api/src/websocket/**"
  - "packages/api/src/controllers/fiscal*"
  - "packages/config/src/pos-*"
  - "packages/config/src/line-amounts*"
  - "packages/tests/src/helpers/*simulator*"
  - "scripts/cash-register-*"
---

# Rules and traps: Fiscal devices, the till and SUPTO

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/fiscal.md`](../../docs/history/fiscal.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Parts

Each sub-area's rules are in a part of their own, so a session loads the sub-area it works on and not the whole area. A part loads by itself when a session reads or edits a file it names, inside the folder the session started in. **Working anywhere else (another worktree), read the part before you change its sub-area.**

| Part | What is in it | Loads with |
|---|---|---|
| [`fiscal/devices.md`](fiscal/devices.md) | Datecs, Tremol and Eltrade drivers, ISL framing, capabilities, X/Z reports, the fiscal bridge WebSocket and LGR Desktop, several pods and holders, device clock sync, the two-hour rule, POS idempotency and totals, deviceFloat, movement numbers, SUPTO models and controller endpoints, a bridge that drops mid-sale | `packages/fiscal/**`, `packages/desktop/**`, `packages/api/src/websocket/**`, … (25 in all) |
| [`fiscal/till-pages.md`](fiscal/till-pages.md) | /pos/* and /invoicing/pos/* redirects, canOpenPage, isTillOnly, tillRedirect, PIN guard, the till's cart leave guard and lost answers, Web Serial port per tab, CashSaleFormView draft page, negative stock at the till, moved pages' stored state | `packages/web/src/modules/invoicing/pos/**`, `packages/web/src/modules/invoicing/views/CashSale*`, `packages/web/src/modules/invoicing/manifest.ts`, … (16 in all) |
| [`fiscal/cash-register.md`](fiscal/cash-register.md) | POS end-of-day close and Z, one cash register (FR-21): counting rule, loadPosRows, freeze, cash_storno, immutability, own session, back-office sale joining a session, register steps and failure rule, till storno and partial storno (R3), credit-note refunds and the refund budget (FR-23 R2), return cost | `packages/services/src/biz/cash-register/**`, `packages/services/src/biz/*cash*`, `packages/services/src/biz/sale-counting.ts`, … (22 in all) |
| [`fiscal/session-auto-close.md`](fiscal/session-auto-close.md) | FR-9.11 / FR-9.12 (#1349): a session somebody forgot closes by itself, its Z owed and printed once; a close that could not be recorded; a session that carries LGR's Z (no second Z by a press, by hand or from the device page); a Z refused with a receipt open | `packages/api/src/invoicing/lib/{session-close,session-auto-close,owed-z,z-receipt-open,close-not-recorded}.ts`, `packages/api/src/invoicing/controllers/pos*`, `packages/api/src/controllers/fiscal-device.controller.ts`, … (9 in all) |
| [`fiscal/payment-receipts.md`](fiscal/payment-receipts.md) | payment_receipt documents (FR-23 R1), the printer gate switch, imported documents never print, device turn, print verdicts, unknown and in-doubt receipts, the settle door, session close over unfinished receipts, voiding and draft claims, issue claim, cash on delivery receipt, receipt lines and article names, text receipts on unfiscalized devices | `packages/services/src/biz/cash-register/**`, `packages/services/src/biz/document/**`, `packages/services/src/biz/*cash*`, … (17 in all) |
| [`fiscal/second-receipt.md`](fiscal/second-receipt.md) | A receipt printed on the device by hand, two receipts on paper, LGR's own that came out after it, one said to be reversed, a typed number and its correction, what only the counter says, a run that stood still and what it left on the device | `packages/services/src/biz/cash-register/{by-hand,own-receipt,said-reversed,record-printed,settle.service,stood-still,…}.ts`, `packages/fiscal/src/device-turn.ts`, `packages/services/src/biz/fiscal-presence.service.ts`, … (5 in all) |

## SequenceService (`packages/services/src/biz/sequence.service.ts`)

- `generateUNP(orgId, fiscalDeviceNumber, operatorCode)` → `"XXXXXXXX-ZZZZ-0000001"` (Appendix 29 format).
  ⚠ **One counter per fiscal device** (`UNP-<device>`, т. 9), shared by every operator — until #156 it
  was per device AND operator, so two operators issued the same numbers. Migration `0001-unp-per-device`
  seeds it above every number issued; until it has run, a device with old counters REFUSES to allocate
  rather than restart at 1. For one release the old per-operator counters and the new one `$max` each
  other on every allocation, so a binary rollback (and the re-upgrade after it) never repeats a number.

## The SUPTO tables of deliveries and stock, 18.6 to 18.8 (#1775)

- ⚠ **A draft movement stands in none of the three**, and 18.8 counts only a booked one (`BOOKED_MOVEMENT_STATUSES`: „confirmed"
  is the older word for „completed") that is not `recordOnly`. A new query of movements in `supto-export.service.ts` names the status.
- ⚠ **A cancelled one still stands in 18.6 and 18.7**, and so does a receipt that was booked and undone: the ordinance says nothing of
  either, and it is the owner's to rule. Never change it in passing. `docs/supto/FUNCTIONAL-DESCRIPTION.md`, section 8, says what each table
  holds, in Bulgarian: it changes with the query.

## The turn's refusal (B56, #1287, row 67)

- ⚠ **From the hub's yes at a till's second question until it says `started`, or the turn comes back, nothing prints
  on its devices**: refused at the device's turn (`device-turn.ts`, `DeviceUpdatingError`, a `DeviceBusyError` by
  kind, so a document written before its turn is marked failed with the reason), and sooner at the doors, before
  anything is written: a sale, a counter receipt and a counter refund in `assertPrinterConnected`, a storno in
  `stornoDoor` (`api/lib/till-turn.ts#assertTillNotUpdating`, by the device and by the till's token, `via: lan:`).
  A new door that prints goes through one of the two.
- ⚠ **A document its door let through waits for a question to end, and never prints over one** (#1845, `device-turn.ts#updateRefuses`): the
  hub's note that it asks (`deviceRefusal`: `{ asking }`) comes before the answer, and refused such a sale its receipt, paid. Its mark makes the
  answer a no; it prints once the record and the process's part refuse nothing. What no door marked is refused at once, as by a yes that was said.
- ⚠ **A command the till's shell refused for its update goes out again, inside that same 20 s** (#1845, `device-turn.ts#throughTill`): LGR
  Desktop 0.1.18 carries none until it HEARS that its question is over, later than the record says so. Only `TILL_SHUT_WORDS`, word for word: it is
  said before the port. After any other failure the device may have the command. A new bridge driver sends through it; the printer is not marked
  in error for it (`refusedByShell`).
- ⚠ **The hub sells on no till whose printer it has reason to believe shut** (#1540): the hub's refusal outlasts the
  shell's. A sealed yes refuses the till's DEVICES past its 2 minutes, until the till is heard (`turnRefuses`,
  `till-turn-shut.ts#keepShut`, `takenBack`); the shell opens its printer BEFORE it says so. A new way to end a turn at a
  sealed yes without the till's word keeps the refusal; a new way for the shell to refuse ends without the hub.
- ⚠ **A till gone on without while refused stays refused** (B56 mend 2, row 41): *Go on without it* passes the turn
  on and keeps that till in the record's `silentRefused`, which the device's turn and the doors read as they read a
  turn, until the till speaks again. A new refusal query reads `turn`, `yeses` and `silentRefused` together.
- ⚠ **The device's part of the yes is synchronous with its look** (`giveYesPart`): no receipt open and no turn taken
  in the process that holds it, and from that step its turns refuse (`YES_PART_MS`) until the record keeps the yes,
  which every process reads in the turn, before the opener. Never put an `await` between the look and the part.

## The hub's own status read after a registration (B57, #1288, FR-20.128)

- ⚠ **An Eltrade only, until #1651** (`till-printer-ask.ts#askAfterRegistration`): its answers carry the number of their question. A
  Tremol, a Datecs and a Daisy are asked nothing after a registration: a late answer of theirs was read as the next command's, and a Z
  the printer refused was booked as printed. #1664 drops such an answer, on no real device yet. Of the hub's own they get only what they got before: the clocks, and #1526's ask after an update.
- ⚠ **It goes through `readForHub`** (`fiscal/hub-read.ts`), from `till-printer-ask.ts` only: the counted printer, the device's
  turn. A read sent another way is missing from the drain's count.
- ⚠ **Every command the hub sends by itself carries `probe: true`, and none that a person's press sends does.** A till goes back to
  the version before only for unanswered commands without it. What a timer or a scheduler begins on a device runs in
  `byTheHubItself` (the clocks, the memory's number); the owed Z that goes first in a person's turn is the person's.
- ⚠ **A document of the hub's own runs in `documentOfTheHub`** (the automatic close, an owed Z once its device is back): its commands
  carry `prints: true` beside `probe: true`. Without it a till does not count them as its use, and may install within a Z.
- ⚠ **Never beside a document**: it begins only with the turn free, no document on its way, no command out, no handover's pause
  and no stop, and nothing is awaited between that look and the turn. The Eltrade's five commands take four turns, and the read
  gives way between two. No command is cut short.
- ⚠ **Nor under a yes**: not an update's (`yesPartHolds`, and the record's, `deviceRefusedBy`), not a page's reload's (`pageYesHolds`), and
  a yes given between two of its turns ends it. A read refused with the page's words gave way, and is no silence.
- ⚠ **Its answer is handed to nobody else.** A sale that waited behind it asks for itself: handed on, an answer was hours old, and a
  silence failed a sale on a printer that was on again.

## Whose answer it is: Tremol, Datecs, Daisy (#1664)

- ⚠ **What an answer names** (`fiscal/late-answers.ts`): a Tremol's data frame its NBL and CMD, its ACK frame its NBL, a Datecs's and a Daisy's
  their SEQ and CMD, each with a checksum that matches. An Eltrade's driver has its own check, and nothing of it changed.
- ⚠ **That number counts only once THIS device has given two commands their own back, no wrong one between**, on this connection, its ACK frames and
  its frames with data each for themselves. No real device has shown it, and a till must not stand still over it: until then an answer is
  taken as it always was, behind a silence too. One right number is not enough: a device that always says one is right once by chance.
- ⚠ **Once it counts, a frame that names another command is dropped, but only while a command given up is remembered (2 minutes), or where it says the
  last answer again**; the wait goes on inside the same budget. Else nobody else's answer can be on its way: it is taken, and the proof begins anew.
  Without this a device wrong on its CLOSE alone waited out the budget on every sale, and each printed receipt was in doubt.
- ⚠ **Behind a command that was given up** what names nobody (a lone ACK, a NAK, a broken frame) is dropped too, and the document is in doubt
  (`LateAnswerError`, read as a timeout).
- ⚠ **Two are dropped before the proof**: a frame that names a command given up in the last 2 minutes, and a frame with data that names the command
  answered just before (its ACK frame came first). Neither from a device that has said a wrong number.
- ⚠ **Two commands in a row that heard only what was dropped end the proof**: whatever is wrong, a till comes back by itself.
- ⚠ **What is remembered, and where**: the server by device, in its process (a restart and the other pod know nothing); the page and the shell until they
  end. The proof ends with the connection or the opened port, since another printer may stand there; the commands given up do not.
- ⚠ **What was dropped is in the server's log** (`noteDropped`: number and command, never what it said); the page and the shell say it as `dropped` beside
  the command's answer or error. A device's numbers are judged from that log: a new place that drops says it too.
- ⚠ **The rule stands three times and changes three times**: the server's drivers, the page (`fiscalWhoseAnswer.ts`) and the shell
  (`framing.rs#DeviceNumbers`), one table in `unit/fiscal-late-answers.test.ts` and `framing.rs`. An old shell hands the late answer over: the driver
  then empties its port with a status question through the `isl` reader, or every answer after it is one behind.
- ⚠ **The shell empties the port only behind a command that was given up, and never before the same frame again**: an Eltrade's driver
  repeats a frame, and the first one's late answer is its answer.
- ⚠ **A test's double answers with the number and the command of its request** (`frame[2]`, `frame[3]`), never with a fixed one.
