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

## The turn's refusal (B56, #1287, row 67)

- ⚠ **From the hub's yes at a till's second question until it says `started`, or the turn comes back, nothing prints
  on its devices**: refused at the device's turn (`device-turn.ts`, `DeviceUpdatingError`, a `DeviceBusyError` by
  kind, so a document written before its turn is marked failed with the reason), and sooner at the doors, before
  anything is written: a sale, a counter receipt and a counter refund in `assertPrinterConnected`, a storno in
  `stornoDoor` (`api/lib/till-turn.ts#assertTillNotUpdating`, by the device and by the till's token, `via: lan:`).
  A new door that prints goes through one of the two.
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

- ⚠ **It goes through `readForHub`** (`fiscal/hub-read.ts`), from `till-printer-ask.ts` only: the counted printer, the device's
  turn. A read sent another way is missing from the drain's count.
- ⚠ **Every command the hub sends by itself carries `probe: true`, and none that a person's press sends does.** A till goes back to
  the version before only for unanswered commands without it. What a timer or a scheduler begins on a device runs in
  `byTheHubItself` (the clocks, the memory's number); the owed Z that goes first in a person's turn is the person's.
- ⚠ **A document of the hub's own runs in `documentOfTheHub`** (the automatic close, an owed Z once its device is back): its commands
  carry `prints: true` beside `probe: true`. Without it a till does not count them as its use, and may install within a Z.
- ⚠ **Never beside a document**: it begins only with the turn free, no document on its way, no command out, no handover's pause
  and no stop, and nothing is awaited between that look and the turn. An Eltrade's five commands take a turn each, and the read
  gives way between two. No command is cut short: a shell reads a late answer as the next command's (#1651).
- ⚠ **A Datecs, a Daisy or a Tremol is asked only once it has answered a status** (`FiscalDevice.statusAnsweredAt`,
  `answersStatus`): one that ignores the question holds its line for 30 s, and a Z or a storno that it does print would wait
  behind it. Another manufacturer removes the field. An Eltrade is asked always; one not known to answer, once.
- ⚠ **A sale that waited behind the read takes its answer** (`statusOrWaitedFor`): once, only if it waited, within 2 s, before any
  other command, and a silence only of 15 s or more. It is no proof of the printer and no reach (`isHandedOn`). A Z and a storno
  read nothing first, so behind such a read of a known device they wait for it: up to 30 s if it went silent.
  A sale handed a silence stands, `failed` and never sent, as one whose own status goes unanswered.
  ⚠ Its receipt is printed from the sale (*print the receipt*, #1553), never by ringing it up again.
