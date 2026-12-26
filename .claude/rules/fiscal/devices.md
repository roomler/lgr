---
paths:
  - "packages/fiscal/**"
  - "packages/desktop/**"
  - "packages/api/src/websocket/**"
  - "packages/api/src/controllers/fiscal*"
  - "packages/api/src/invoicing/controllers/pos*"
  - "packages/services/src/biz/*fiscal*"
  - "packages/services/src/biz/movement-number.ts"
  - "packages/services/src/biz/hot-path-key.ts"
  - "packages/services/src/biz/cash-register/session-report.ts"
  - "packages/config/src/pos-*"
  - "packages/config/src/line-amounts*"
  - "packages/config/src/fiscal-clock*"
  - "packages/db/src/models/fiscal-*device*"
  - "packages/db/src/models/fiscal-presence*"
  - "packages/db/src/models/pos-session*"
  - "packages/ui-shared/src/composables/useFiscalBridge*"
  - "packages/ui-shared/src/composables/idempotency*"
  - "packages/tests/src/helpers/*simulator*"
  - "packages/tests/src/unit/fiscal-*"
  - "packages/tests/src/integration/fiscal-*"
  - "packages/tests/src/integration/pos-*"
  - "packages/tests/src/two-node/**"
  - "packages/web/src/modules/invoicing/pos/views/{PosDevice*,PosTerminalView.vue}"
  - "packages/tests/src/integration/keyed-lookup-bounded*"
  - "packages/tests/src/unit/movement-number-source*"
---

# Rules and traps: Fiscal devices, the till and SUPTO: Fiscal devices, drivers and the bridge

Part of [`fiscal.md`](../fiscal.md), the rule of its area: Datecs, Tremol and Eltrade drivers, ISL framing, capabilities, X/Z reports, the fiscal bridge WebSocket and LGR Desktop, several pods and holders, device clock sync, the two-hour rule, POS idempotency and totals, deviceFloat, movement numbers, SUPTO models and controller endpoints, a bridge that drops mid-sale
Every section stands here as it stood there. Why each one exists: [`docs/history/fiscal.md`](../../../docs/history/fiscal.md).

## Ready for several pods (FR-24 Phase 5, #402)

- ⚠ **Its unique index decides `bridge_in_use`**, not the in-memory socket map, which cannot see a
  sibling pod. The same tab (`instanceId`, FR-24.49) or desktop (`desktopId`) reconnecting takes its
  own row over at once; a dead row is anyone's; an admin takeover replaces it.

- ⚠ `replicas` stays 1 until Phase 6 (lgr-deploy says so on the field).

- Holder unreachable: 503 `fiscal_holder_unreachable`, nothing written. A hop is never forwarded
  again; one that finds the device gone: 409 `fiscal_holder_moved`.

- ⚠ `getFiscalContext` throws `fiscal_held_elsewhere` while another pod holds a warehouse's device:
  "held elsewhere" is never "offline", so nothing completes without its receipt.

- ⚠ `unit/fiscal-route-declared.test.ts` walks every function of `api` and `fiscal` to a fixpoint and
  fails on a route that reaches the driver without `fiscalDevice` (the numbering witness is exempt).

- ⚠ `replicas: 2` is lgr-deploy's, merged only after this image is live.

## Fiscal Package (`packages/fiscal/`)

- **`DatecsFiscalPrinter`** / **`WebSocketFiscalPrinter`** — Datecs over TCP / browser. ⚠ Never proven on hardware:
  its frame is wrong (LEN one short, CMD sent +20h, UTF-8 text) — the correct ISL framing is `isl-frame.ts`

- **Tremol** — own ZFP driver (`tremol.ts` / `ws-tremol-printer.ts`), field-tested on a non-fiscalized M20. Since
  #467 it reports `fiscalized` from the 7 bytes that answer 20h: byte 3 bit 5 „FM fiscalized" (ErpNet.FP's ZFP table),
  read raw (`tremolPayload`: `parseTremolResponse` decodes text, and most of 80h–BFh come out as '?'). ⚠ `false` only
  from a status read whole (checksum matches, 7 bytes, bit 7 set on each, no FM missing or in error), else unset = fiscal.
  Seen on no unit

- **Eltrade** (`eltrade.ts`, 2026-09-24) — A1/A3/A6/B1/B3 KL ECRs + FP printers. ISL framing (`isl-frame.ts`),
  CP1251 (`cp1251.ts`). Opens fiscal receipts with **90h `<name>,<УНП>`**; card = payment code `L`; a storno
  carries the **original** УНП with positive lines. Fails only on per-command bits (syntax / invalid / not
  allowed / overflow, + no paper for printing commands) — "general error" and the NRA-link bit stay raised on
  healthy devices (ErpNet.FP #166). Serializes commands, primes a random SEQ (a same-SEQ frame is replayed,
  not executed), voids a receipt an interrupted sale left open. Built against
  `tests/helpers/eltrade-simulator.ts` (from the protocol PDF); field-verified 2026-09-26 on a NON-fiscalized A3
  (status, diagnostics, clock, a non-fiscal sale through prod). ⚠ On 2026-11-08 that unit, with no ЕИК, TOOK
  a fiscal receipt sent by hand with the driver's own payloads (90h to 38h, counted on its X). The protocol's
  "90h fails with no ЕИК" does not hold there. A fiscal receipt through LGR itself is still unproven on hardware.
  Field guide: **`docs/guides/eltrade-fiscal-device.md`**

- ⚠ **A fiscal receipt of an Eltrade keeps the number of the fiscal memory it is in** (#1650, `register.fiscal.memoryNumber`):
  what the device on the line said in 5Ah (`eltrade-diagnostics.ts`, `fiscalMemoryNumber` on the driver), written with the
  attempt and again with its outcome, or none. Never of the device's row, of another attempt or of one printed by hand. A
  print judged or settled later keeps what stood. The driver reads it with its first status and forgets it when an exchange
  fails or the document count goes back; `askMemoryNumber` asks anew, in a turn of its own, as the server connects the
  device, with the clocks' cycle (start, then 6 h) and from the device's page. One that ignores 5Ah costs one sale 7.5 s, not each;
  one that said it once on the connection is asked again by the next document.
  ⚠ **A Tremol, a Datecs and a Daisy are asked nothing new, on no path** (until #1651, on real devices): their receipts have
  no number, and the page says LGR does not read it yet (`capabilities.ts`, `fiscalMemoryNumber`). A Tremol that ignored 60h
  held a sale for 30 s, and its late answer was read as the next command's: that driver checks neither NBL nor CMD, and the
  till's shell never empties its port. A 5Ah through the Datecs `buildFrame` (+20h) goes out as 7Ah, which opens a service receipt.

- ⚠ **A report never touches a receipt the driver is still printing** (2026-10-31): X, Z and the fiscal-memory
  reports read the status, deal with an open receipt and print in ONE turn of the command queue. A receipt THIS
  driver is printing (`receipt` / `textReceipt`) refuses the report (`busy` → HTTP 409 `receipt_open`): they used
  to clear it like a new sale does, and the POS and the device page share the driver, so an X pressed mid-sale
  voided the sale, or cash-completed it once part-paid. One it is NOT printing (server stopped, bridge dropped
  mid-sale; a reconnect is a new driver) is cleared as a sale clears it (`clearOpenReceipt`) and the report
  prints: refusing it stranded the till, whose close runs this Z. ⚠ Only the driver's own state tells the two
  apart (`fiscalOperation()` counts, it does not lock): a receipt is counted BEFORE its 90h/26h is sent, and let
  go once closed, voided, or (text) a line fails. A POS close whose Z is refused this way answers 409
  `receipt_open`, leaves the device's status alone and puts the session back to `open` with no failure on it:
  closing again once the sale has finished works. Every other Z failure stays 503 `fiscal_error` + device `error`.

- v1.1.7 has NO command to read an operator back (66h only sets one), no operator report and no КЛЕН print —
  never add a method that pretends. Operators 1–16; payment slots P N C D I J K L M Q R (35h/55h).

- ⚠ `toFiscalPaymentType` has **no default** (`FiscalPaymentMethodError`). Everything unknown used to print as
  cash, so a bank transfer on a joined sale was recorded by the device as cash taken. `mobile` stays card;
  `check` is gone (no document can hold it, and at the till it would have burned a CS number at the insert).
  A method no receipt can carry is 422 `payment_method_not_fiscal`. The tender's `method` is a plain string in
  the till's schemas on purpose: a schema union would answer that with its own generic 422.

- ⚠ The courier holds that money, so it is **never in the drawer**: `POSSession.totalCashOnDelivery`, its own
  bucket, out of expected cash. The close's `cash_on_delivery` line carries `expected` only (no `counted`, no
  `difference`), and only when there is something to expect. The session report has its own line
  (`cashOnDeliveryOf`). The session JE leaves it in "POS Other" on the receivable account, unchanged. The back
  office's cash-sale form still does not offer it (`usePaymentMethods({ cashOnDelivery: false })`).

- **`capabilities.ts`** — what each DRIVER can do (which reports, operator read/program, text receipts,
  payment-name programming, COD, max operators), resolved from manufacturer × connection type exactly as
  `createPrinter` / `createBridgePrinter` choose the class. Served on `GET /fiscal/device[/:id]`; the device page
  disables what is off with its reason (`protocol` / `driver` / `no_driver`). ⚠ `unit/fiscal-capabilities.test.ts`
  holds the table to the classes: a feature is on ⇔ the class has its methods — add the method, then the flag.

- **`device-command.ts`** — `onDevice` and `printDeviceReport`: one command on a device, and the X, fiscal-memory,
  КЛЕН and operator reports, as an API answers them. In `fiscal` because two controllers print them and
  `api/src/invoicing` does not import the portal's controllers. ⚠ It has no Z: on the device page that is its own route, and from
  POS Sessions it does not exist (a Z outside the close makes the next close print zeros).

- **`fiscal-bridge.ts`** (api/src/websocket/) — WebSocket endpoint `/ws/fiscal-bridge`, with **two
  kinds of bridge**: a browser tab over Web Serial, and (since FR-14.26) a registered **LGR Desktop**
  relaying its till's own serial port in Rust. ⚠ Elysia wraps each ws event in a NEW `ElysiaWS` —
  per-connection maps are keyed by `ws.raw` (keyed by the wrapper, the close handler never ran).
  Commands may carry `protocol: 'isl'` + `timeoutMs`, which the Web Serial relay (`useFiscalBridge`)
  and the Rust transport both use to frame answers (SEQ-matched, SYN-aware)

- ⚠ **Registration routes on the SIGNATURE, never on a claim.** The two credentials are signed
  with different secrets (`DESKTOP_TOKEN_SECRET` vs `JWT_SECRET`), so `verifyDesktopToken` is tried
  first and the user path is the fall-through. Reading `aud` out of an unverified payload to decide
  "this is a desktop" would let the caller pick which verifier runs.

- ⚠ **`BRIDGEABLE_CONNECTION_TYPES` is DISJOINT per kind, and the device LOOKUP filters on it**:
  `user → ['browser']`, `desktop → ['desktop']`. A browser asking for a desktop-bridged device
  never finds the row, so there is no window in which both could hold the port. It is told
  `bridged_by_desktop` rather than "not found".

- ⚠ **A desktop can never evict.** `BridgePrincipal` is a discriminated union so that is a thing
  the compiler agrees with, not an accident of an empty `permissions` array. Only an admin with
  `admin.settings` and an explicit `takeover: true` evicts, and it is audit-logged.

- The Rust side is `packages/desktop/src-tauri/src/{bridge,framing}.rs`. ⚠ **The transport is
  Rust, never Bun**: Bun + `serialport` on Windows opens the port and writes but never delivers
  received bytes, which made the Eltrade A3 look dead for two days in September. The drivers stay
  on the hub and УНП allocation stays there too — the shell only moves bytes.

- ⚠ **`POSSession.deviceFloat` is exactly-once on a command with no key.** The device's own `ServIn`, read and
  written down BEFORE the amount goes out, is what proves later whether an attempt with no answer got there. Never
  "retry on failure": a lost answer is not a command that did not run. An attempt the device refused keeps no such
  record, and another session's slip landing meanwhile is added to it: either would read as this one's.

- ⚠ **Its slip is numbered like any document**, so it comes after what judges an interrupted print and before the
  counter read (`printOnce`). The other way round the slip reads as that print, or as this document's.

- ⚠ **A float stops nothing.** It never throws and never marks a device in error, which would 503 every sale. An
  unregistered one is a line on the session's report (`drawer.onDevice`).

- ⚠ `46h` with an EMPTY field is no read on a real A3: it answers nothing and raises S1.0. The read is `0`. A refusal
  is `F,…` on a CLEAN status, so it must be read off the first field (2026-11-03, frames on #473).

- **`time-sync.service.ts`** — fiscal device clock sync (periodic, default 6h). Device clocks
  are Bulgarian time: format through `zoned-time.ts`, never `getHours()` (the pod is UTC).
  ⚠ **No unverified clock reaches a device** (FR-20.22, AC 58, P1-10). `clock.ts` checks the server
  against HTTPS sources: Cloudflare's trace (ms) and Google's `Date` (1 s), read at the round
  trip's midpoint.

- A check that reaches none is **unknown, never drift 0**.

- **A clock the sync holds is noted on the device** (#450): `FiscalDevice.clockHeld` (node-owned: the
  holding node read it), cleared by the next set. The device page shows it ("Set the clock" there opens
  the confirm), as do the device list and POS Sessions. An hour off reads as the summer-time change the
  device missed (`config/fiscal-clock`). ⚠ No rule of LGR's own on a fiscalized unit: the device
  refuses a time before its last fiscal record by itself, and that refusal is what the person sees.

- ⚠ **The device decides what a till sale prints, never a switch** (#461 D1, `decideSaleMode`): text on a service
  receipt only when its own status says `fiscalized === false`, read fresh in the sale's turn; anything else is a fiscal
  receipt. The till's „Нефискален" switch is gone, and in a fresh browser it had made a fiscal device print a slip the Z
  never saw. An old tab still sends `nonFiscal`: the route takes it and reads nothing of it. A print failure returns
  `receiptError` (the sale is still saved) instead of a silent success. The text receipt prints amounts in the
  **session's** currency (the org's `baseCurrency` printed BGN on a EUR till)

- **A text sale's storno prints a slip** (#467, `printStornoSlip`): on the device that printed the sale, its articles and
  „Сторно на бон № <sale>", no УНП, in its turn. ⚠ Only while that device still says it is not fiscalized: one
  fiscalized since, one that cannot say, or one away prints nothing and the storno goes through as before (`none`). A slip
  that fails gives the sale back (503 `fiscal_error`). One interrupted mid-print is held for a person when the next touch
  finds it (`decideInterrupted`: a slip has no counter to prove it), and a keyed retry prints it again, as R2's text storno.

- **POS requests are idempotent** (#155, FR-20.37): session open/close, sale and storno take an
  `Idempotency-Key` header (`ui-shared/composables/idempotency` makes one per attempt and keeps it only
  while the outcome is unknown). The key is stored ON the document (`clientKey` + `requestHash`, unique
  per org): same key + same body → the first outcome, different body → 422, no key → the old behaviour.
  A sale/storno is resumable steps recorded on the transaction (УНП, receipt `fiscal.state`, session
  totals in one Mongo transaction, stock found again by its note), held by a 2-minute lease; duplicates
  wait for the holder. ⚠ **A receipt is never printed twice**: before printing, the device's last document
  number goes on the record (`IFiscalPrinter.getLastReceiptNumber`, Eltrade only); a resumed print
  compares it — same → print, +1 → that was ours, otherwise (or Tremol, which cannot say) `unknown`,
  never reprinted. The УНП is drawn after the row exists, so racing duplicates never draw one.
  The invoicing half takes the same header: `POST /invoices` (a keyed **cash sale** is inserted under
  a `~pending:<key>` number and only the winner draws its CS number — no gaps), `/:id/send` (an atomic
  `issue` claim on the draft — with or without a key two Issue clicks no longer both dispatch and
  number it; a failure releases it) and `/:id/payments` (ONE aggregation-pipeline update appends the
  payment and derives `amountPaid`/`amountDue`/`status`/`paidAt`/history in the database; the key rides
  on `payments[].clientKey`. Read-modify-write lost a payment when two were recorded at once).

- ⚠ **A key is looked up with `clientKeyIs(key)`** (`services/biz/hot-path-key.ts`, #785), never `{ orgId, clientKey: key }`.
  The `{orgId, clientKey}` indexes are partial on `$type: 'string'`, and on an equality alone the planner cannot use
  them: every keyed till sale read every invoice of the org (8,600 a sale at the end of the FR-20 soak).
  `keyed-lookup-bounded.flow.test.ts` fails on a lookup that names the key bare.

- POS totals come from ONE function, `config/pos-totals` → `computePosTotals`. Both the terminal and the
  server's `validateTotals` use it. Gross is rounded once per VAT rate, VAT is taken back out per rate the
  way a fiscal device does it, and the net is what remains, so the printed figures always add up. The
  terminal used to round VAT per line: it asked for 21.48 while the receipt said 21.47 with 0.01 change.
  `changeDue` is never negative, and `session.totalCash` is the cash KEPT (tendered − change).
  ⚠ A stored line's own net and VAT are rounded one by one and can miss the document by a cent (a valve at
  17.8952 net: line 17.90 + 3.58 = 21.48, receipt 21.47). Never sum lines for a per-rate figure: the session
  report did, and printed a rate's „Сума" a cent off its „ОБЩО" (2026-11-06). Per rate it now takes the gross
  the device was given, `grossByRate` (the one rule `linesOnDevice` prints and `printedByRate` charges stornos
  against; NOT `computePosTotals` per rate, which a two-rate sale's device never sees), and the document's VAT
  shared out over it (`session-report.ts#rowByRate`). Reports kept by a close before that are records and keep
  the cent.
  ⚠ The VAT a sale STORES is its device's (#554, `config/pos-totals#deviceTotals`): each rate's VAT out of the
  gross `grossByRate` gives the device, at the till's and the back office's doors and on a payment receipt that
  prints the invoice's lines. In a two-rate sale whose lines do not print exactly that is a cent from
  `computePosTotals`' own VAT, so the screens show the stored figures too: the till through `tillTotals` (and
  sends `tillLineAmounts`), the cash-sale form through `computeTotals`, whose net is the „Словом" note's tax base.
  The total never moves. Sales stored before keep their cent.
  ⚠ So a cash sale's line amounts are the SERVER's (#573), whatever the request carries: the till stores
  `tillLineAmounts`, the back office (POST and PUT) the cash-sale form's rule, `config/line-amounts#cashSaleLineAmounts`
  (the forms re-export its `lineAmounts`). They were stored as sent, so an old tab, an API client or a test helper
  moved the per-rate split, on the receipt and in the books. An imported day keeps its file's.
  Since #1368 (2026-12-18) those line amounts are stored at full precision (`invoicing.md`, "A line keeps its full
  precision"), so a new sale's lines no longer miss its rate's money by a cent each rounded on its own.

- Web Serial gives a COM port to ONE tab. A second tab's CONNECT fails with Chrome's NetworkError "Failed to
  open serial port". `useFiscalBridge` maps that to `errorCode: 'port_in_use'`, never status `error`: on
  a device's page an `error` status marks the device record `error`, and the server then 503s every sale once no
  bridge holds the device. ⚠ The till writes no status (#1598): the server does, `online` as a bridge registers,
  `offline` as it goes, `error` when a print fails. `GET /fiscal/device` returns a live `connected` flag, and the
  terminal shows "connected in another tab" (sales print through the tab that holds it). A POS tab left open reconnects by itself when
  the device is switched on, so a forgotten tab can be the one holding the port

- POS sale / storno stock movements are numbered **latest `SM-<year>-NNNNN` + 1** (retried on a duplicate), like
  every other movement path — never from a `getNextNumber('SM')` counter, which nothing else advances. Until
  2026-09-26 that counter pointed at taken numbers in any org with prior movements: the unique index refused
  every POS movement, the error was only logged, and sales never left stock. A failure now returns `stockError`

- ⚠ "Latest + 1" is read and then written, so every creator writes through **`services/biz/movement-number.ts`**
  (`withMovementNumber`, `createNumberedMovement`), which tries again under the next number when another
  movement took it at the same moment. Until 2026-11-12 only a sale's dispatch did: the movement form, a goods
  receipt, an import, a transfer and a count each read the latest themselves, and two made at once answered
  one of them a 500. `unit/movement-number-source.test.ts` fails when another source builds the number.
  What runs inside the write runs again, so it is the insert alone or one transaction around it.
  The numbers are TEXT in the index (`…-99999` sorts after `…-100000`), so the latest is read per width, the
  widest last (#714): read as one list it stopped at 99999 and nothing more was booked that year.

- ⚠ That collision was also all that kept two completions of ONE inventory count at the same moment from both
  booking its adjustment. `POST /warehouse/inventory-count/:id/complete` now holds its count while it books
  (`leaseUntil`, the lease of `services/biz/hot-path-key`, renewed while a large count runs); a second request
  answers 409 `count_busy`, and so do an edit and a delete of a held count, in the write's own filter. The
  list's Complete button takes one click (`integration/count-completion.flow`).

- **The two-hour rule (Прил. 29 т. 8, FR-20.49, `fiscal/device-reach.ts`):** in SUPTO production mode a NEW fiscal
  sale answers 409 `fiscal_device_unreached` when none of the warehouse's active devices was reached within 2 h
  AND none answers a status read now. A keyed retry is a sale that already opened and is never refused. The same
  holds at the counter receipt and, since #467, for a back-office cash sale that joins its author's session and prints.
  - ⚠ **The device's reach is no request's write** (#1481). An answer arrives in the async context of the request that
    sent the command, a read as often as not (`GET …/payment-names`, the status read): `noteAnswered` writes
    `lastCommunicationAt`, and the status read its `status` (`device-reach.ts#noteDeviceState`), in `outsideRequest`,
    so no read-only route records the write (`readOnlyWrites`) or is warned of it. Each write names the device's org
    (`{ _id, orgId }`), so the home guard below the request still checks that org; off its home it is refused and
    skipped quietly (debug, never thrown), and the read answers all the same. Not `GET_WRITERS`: the reader writes
    nothing of its own. A new write of the device's state from a command's answer goes the same way.

- `lastCommunicationAt` is kept by every command a device answers (`getPrinter`'s counted view →
  `noteAnswered`, at most one write a minute per device). ⚠ It used to be written only when a bridge
  registered, so a till printing all day read "not reached since 07:00" by 09:00, and the rule would have
  stopped a working shop.

- ⚠ **A till's bridge names its till on its printer** (#1476, `fiscal-device.service.ts#registerPrinter`'s `holder`,
  kept by the printer object, so a bridge routed again keeps it): a desktop's bridge only
  (`fiscal-bridge.ts#printerHolderOf`, at its registration and at `rebindBridgePrinter`), never a browser's or a device
  this process opened over TCP. The counted view (`getPrinter`) tells `onDesktopDeviceAnswered` of every command such a
  printer's device answered, beside `noteAnswered`; the listener (`desktop-v1.controller.ts#installPrinterProof`) keeps
  the healthy ones (`healthyAnswer`: a status read `connected` with no `errors`, or any other command carried out),
  proves off the answer's path (never awaited by it, at most once every `PROOF_EVERY_MS` per till and device) and tells
  the tills that waited `printer_unproven`. A new way to register a till's printer passes its holder, or what its device
  answers proves nothing.
  - ⚠ **Every command reaches the device through `getPrinter`**, the Devices page's status read too
    (`getDeviceStatus`, #1476 mend 1): it used to read the printer itself, so an admin's status press proved no printer
    for a till's turn. A command sent around the counted view is not counted in flight, is not the device reached
    (`noteAnswered`), and is no printer's proof.
  - ⚠ **The proof is no request's** (#1476 mend 1): the answer arrives in the async context of the request that sent the
    command, so the listener runs the proof in `outsideRequest` (`db/home/request-context.ts`). Inside it, a read-only
    route (`GET …/payment-names`, the status read) recorded a `DesktopRollout` write in `readOnlyWrites` and warned "a
    read-only route wrote". Work a request only sets going, from a listener, runs there, with its own `.catch`. There
    no request's time limit reaches it either: its queries pass `maxTimeMS(QUERY_TIME_LIMIT_MS)` themselves (mend 2).

- ⚠ **`SUPTO_MODE=production` enforced NOTHING before this:** it only logged a banner saying fiscal receipts
  are required. A fiscal sale on a warehouse whose device is not connected still completes without a receipt
  (`getFiscalContext` → null). That is the §2.8 SUPTO-compliance work, not done here. Prod runs `development`.

## SUPTO Models

- `connectionType` is `serial | tcp | usb | browser | desktop`. **`desktop`** (FR-14.27) means a
  registered LGR Desktop holds the port; `connectionParams` then carries `port`, `baudRate` and an
  optional **`bridgeDesktopId`** that PINS the device to one desktop (unset = any desktop the
  device is assigned to may bridge it). ⚠ Rollback per device is `connectionType` back to
  `browser`.

## SUPTO Controller Endpoints

- ⚠ **`/z-report` asks first with a session open on the device's warehouse** (#461 D5): 409 `sessions_open` naming them, and
  it prints when asked again with `confirmed: true`. It closes the device's day under them, and their close then reads
  0.00 from the device. A session's close is not this route.

- ⚠ **`/connect` REFUSES `browser` and `desktop` with 422**, before attempting anything. Those
  transports are opened by a tab or by a till, never by the server — and the catch path marks the
  device `status: 'error'`, which makes the server 503 every sale once no bridge holds it. An admin
  idly pressing Connect used to take the till out of service.

- ⚠ **A device the server holds over TCP carries `serverHeldAt`** (B51, row 94), a field of the node: a Connect that
  opens it over TCP writes it; a Disconnect, a Connect that fails (but one refused because another SERVER holds the
  device, the API before, #1448 mend 1), another holder's takeover
  (`heartbeatServerHolds`), a deactivation by its route or an edit, an edit off TCP and an edit to another
  manufacturer while it is open remove it. The stop keeps it, and on a master the next API opens the device again from
  it (`websocket/fiscal-server-holds.ts#reopenServerHeld`). A new path that ends the server's hold removes the mark
  too (`forgetServerHeld`), or the next start opens a printer nobody asked for. Rules and story:
  [`nodes/standby.md`](../nodes/standby.md), "An API that stands by", and `docs/history/nodes.md`, "An API told to serve".
  #1448: what opens or closes the server's connection to a device (Connect, Disconnect, a deactivation, the reopen) runs
  in the device's turn with `printsNothing` (`device-turn.ts`): queued with the prints, refused by no till's update, no
  opener run. ⚠ So a person's Connect, Disconnect or deactivation waits behind a running print up to 30 s
  (`fiscal-device.controller.ts#inOpenCloseTurn`), then answers 409 `device_busy` with nothing changed. An Eltrade Z or
  fiscal-memory report holds the device's turn up to `REPORT_MAX_MS` (`eltrade.ts`, ≈ 990 s: its status read and
  itself, each with three attempts), so the person may get 409 again and again for that long. The 409's words for the
  person say that a document is printing and to try again once it has finished (`BUSY`); a new path that waits in the
  turn says the same.

- **Fiscal bridge WebSocket**: `ws[s]://host/ws/fiscal-bridge` — a browser tab (Web Serial) or a
  registered LGR Desktop (Rust `serialport`) relays commands from the LGR server to a USB fiscal
  printer. Protocol: `fiscal:bridge:register` → `fiscal:command` / `fiscal:response`, with
  `fiscal:bridge:evicted` and `fiscal:bridge:error` codes (`bridge_in_use`, `device_taken_off`, `device_not_assigned`,
  `bridged_by_desktop`, `desktop_revoked`, `key_rotated`, `org_moved`, `org_home_elsewhere`,
  `registration_failed`). ⚠ An unauthenticated socket is closed after 10 s. ⚠ A till closes its socket on any
  `fiscal:bridge:error`, so a bridge with a command out is told nothing until the command has ended.
- ⚠ **A bridge is routed only where its organisation is written, and every bridge routed is answered** (#1222).
  The register handler asks `offHome` (`websocket/fiscal-bridge-device.ts`) before the device lookup, the presence
  row and the routing: while a master's org is freezing, frozen or homed elsewhere it refuses with
  `org_home_elsewhere`, which a bridge tries again; so is a desktop whose row a move's import has not put back yet,
  or put back by the check (`goneWhileAway` reads the row once, after the home: a row active now is tried again,
  here or not), never `desktop_revoked`, final for a till: it deletes its key. The desktop socket asks the same
  (`websocket/desktop.ts`): its sign in is told `org_home_elsewhere`, its heartbeat acknowledged, never
  `desktop:revoked`; a row that says revoked revokes. Once the printer is routed nothing may escape before
  `fiscal:bridge:registered`: a write the home guard refuses lets the bridge go by the tick's rule (`letGo`), any
  other failure is logged (`markOnline`). Whatever else fails in a registration is answered `registration_failed`,
  which a bridge tries again, and its socket closed: none is left authenticated and unanswered. A device row is
  written in its org (`writeDevice`, `updateInOrg`). Until #1222 the refused status write escaped to the socket's
  catch-all: the till's bridge held a routed socket its hub never answered, its sales printing, its link `opening`.
- ⚠ **The hub lets go when an organisation leaves** (#1222, the owner's ruling). Each presence tick (5 s) first runs
  `letGoNotOurs` (`websocket/fiscal-bridge-device.ts`): every held bridge of an org not written here now, frozen for
  a move or living on another server, goes by `letGo`, refused with `org_home_elsewhere` and closed, its presence
  row released. It tries again, and is refused until the org is home again. **Never cut, on the tick and on a
  registration alike:** one with a command out, or whose device's turn is taken (`deviceTurnTaken`), leaves the
  routing at once and goes on the first tick after it ends. A registration wakes the prints waiting for its device
  (#869), and one may send before its status write is refused. One whose org is home again first is routed again
  with its printer, but never one that was not told `fiscal:bridge:registered`: the registration's own let go clears
  what a tick during its status write kept. What fails in the letting go is logged, and the heartbeat of every bridge
  still runs. Until #1222 a till's bridge held its master's hub through the org's whole stay on the cloud.
  ⚠ Open, roomler/lgr#1308: a document already queued for the device's turn prints through a bridge leaving
  (`printerForOperation` hands it the printer it held); a sale is stopped by its own first write, which the guard
  refuses.
- ⚠ **A device taken off a till is let go by its bridge, in that device's turn** (#1287). The same tick reads the tills' rows
  (`unassigned`), in every process, never a message; the admin's `PUT /desktops/:id` only makes it come at once
  (`letGoUnassigned`) and waits for no print: `leavingDeviceIds` says what is still held. By `letGo`, with
  `device_taken_off`, and not even out of the routing while a document a door let through is on its
  way (`anyOnItsWay`), or a sale already written finds no printer. ⚠ Never `device_not_assigned` for it, at the let go or at a
  registration (`refusalFor`): every shell ends the device's thread on a code of `bridge.rs#is_fatal` until LGR Desktop is
  started again, and a device given back stayed without its printer. That code is left for a device bound to another till
  (`bridgeDesktopId`). The till asks again once a minute, so the log says it once (`sayTakenOff`). A sale while the bridge is out
  of the routing is refused with `fiscal_device_changing` (`getFiscalContext`), never "another server process". ⚠ A registration reads the assignment again AFTER its
  claim and before it routes (`carriesNow`): else a till holds a device that no yes of its turn names. Never let such a
  bridge go by an eviction of its presence row: that cuts the receipt, and stops the heartbeat that keeps the next till off.

## Who holds a device: its presence row (#1630)

- ⚠ **`fiscal_presence.heartbeatAt` is the database's clock, never this process's**: write it with `$currentDate` and read it against
  `$$NOW` (`fiscal-presence.service.ts#beatWithin`), in every query of it: read by a clock 30 s ahead, a till that prints looked free to
  its update (`till-bridges.service.ts`). Its TTL index deletes a row 300 s after that date by the database's clock, so one written by a
  clock 5 minutes behind went at every sweep, under a print. ⚠ A test makes a row old with `helpers/wall-clock.ts#beatenAgo`.
- ⚠ **A claim is answered ok only when it stands in memory** (`stands`): its answer may have been lost, and `watchDevice` then refuses
  every print. A row of this very connection is read and taken as its own, by the claim it names, at the next claim or heartbeat.
- ⚠ **An answer to a claim never replaces what came into memory while it was on its way** (`claimed`): the next heartbeat may have met
  the row first, and a print begun on that. Only the line from before the claim goes, whatever moment it names.
- ⚠ **Of two claims of one process the ROW says which came last, never the order of their answers** (#1637, `passedBy`): a till that
  connected again was answered before its old connection, whose late answer then took the printer to a dead socket. A bridge is
  routed only after it asked, with nothing awaited in between, that its socket is open (`goneSockets`) and that no newer
  connection has the device (`heldByAnother`), and a socket that has closed does not claim; and it lets go whoever is routed THEN, not whoever was before its claim.
- ⚠ **Of two connections of the same page or till the one OPENED later has the device** (#1641, `claimPresence`), whatever order their
  claims land in: an earlier one's claim, on its way while its socket closed, cut the receipt of the later one. In one process their
  ids say it (`nextConnId`, given at the opening, `handleOpen`: never `randomUUID` for a bridge); of a row another process wrote, its
  `takenAt`, by the database's clock. A new way to take a row asks `isLater` first. ⚠ How long ago a connection opened is counted
  both before the question and after its answer (#1649): counted before it alone, a slow question hid a later claim, and its print was cut.
- ⚠ **Before a till's connection takes the device from another of the same till, that one is asked whether anybody is there** (#1649,
  `till-twin.ts`, in its own process or over a fiscal hop): one that answers is a second PC with a copied identity, and keeps its
  printer. The question is a `fiscal:command` with an empty frame, which every shell answers before it touches the port: never let
  `bridge.rs#relay` drop that answer, and never ask a page so (it opens its next connection while the one before is up). A stand-in
  socket of a test that does not answer costs its till's next connection `IDLE_MS`; one whose `send` throws, nothing.
- ⚠ **A refusal says `own: true` only where the page's own other connection has the device** (#1649): its first connect then tries
  again by itself, three times. One without it is another's, and the page never fights for the device.
- ⚠ **`fiscal:bridge:evicted` only when ANOTHER page or till has the device, or it was revoked** (`samePrincipal`, `takeBack`): a
  shell does not come back from it until LGR Desktop starts again. Its own other connection is closed `replaced`, with no word. And a
  bridge takes a row back only while it is still the routed one, asked before the claim and after it.
- ⚠ **A test's clock is `helpers/wall-clock.ts#setClock`**: Mongoose knows a date by its class's name, `Date`, and stored one of a
  class without a name as a number, so that no query found it.

## A sale waits for a bridge that has just dropped (#869, 2026-11-19)

- ⚠ **A fiscal operation's printer is chosen only at its OUTERMOST start, never inside one.** A command already
  handed to a socket that then dropped may have reached the device, and is never sent again: a second fiscal
  receipt is the one failure this must not cause. A receipt whose bridge drops mid-print fails as it always did,
  through the dead printer; the next sale, on the new bridge, voids what it left open.
- ⚠ **A deliberate close is no loss** (`deliberateCloses`, marked BEFORE the close): a revocation, a takeover, a row
  that is no longer this pod's, a socket replaced by its own principal. Nothing may wait for a till that is not
  coming back.
- ⚠ **A read never waits** (GET, HEAD): a status poll says what is true now.
- ⚠ **`handleClose` unregisters the printer before its first await**, when its socket is the registered one. Before
  #869 that came after a database read, and a sale in between was handed a driver whose socket had closed. The later
  unregister asks again after its read, so a bridge that registered meanwhile keeps its printer.
- ⚠ **A break on the serial line is not the end of the port, and a line that failed is never answered by sending again
  what may have printed** (#1523). A printer switched on after the page opened its port puts a break on the line. The
  browser then errors the stream it gave out and `port.readable` is a new one, and Chrome says so only to a read that
  waits, so the day's first command met a dead reader and its sale was saved with no receipt. `fiscalSerialLine.ts`
  keeps a read waiting between commands and takes the new stream when the break comes; nothing else takes a reader of the
  port. Under a command the page fails it with `Serial line error: …` and the driver asks again only `STATE_READS`
  (`eltrade-transport.ts`: 4Ah, 5Ah, 61h, 3Eh, 71h). Never add a command that prints, sells, moves cash or sets: after
  a power cycle the device may not know the SEQ, so a repeat can be a second receipt.
- ⚠ **A close of ours is recorded by the socket's own close event, which Bun fires INSIDE `ws.close()`** (#1520):
  whoever needs the record written awaits `handleClose`, which gives a second caller the first one's promise. The stop
  marks each device lost, then frees its presence row, then closes. A stand-in socket fires no such event: a test of a
  close uses a real listener (`bridge-lost-at-stop.flow.test.ts`) or a stand-in that calls back inside `close()`.
