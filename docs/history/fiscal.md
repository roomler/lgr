# History: Fiscal devices, the till and SUPTO

What was built in this area, release by release: SUPTO, fiscal drivers and the bridge, the till in Invoicing, FR-21 cash register, FR-23 receipts and stornos, pods and printers.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/fiscal.md`](../../.claude/rules/fiscal.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## Ready for several pods (FR-24 Phase 5, #402)

- **Who holds a fiscal device is a row**, `fiscal_presence` (`FiscalPresence`, node state, class `N`):
  one per `(orgId, deviceNumber)`, claimed by a bridge's registration (`kind` user/desktop) or by the
  server opening a TCP device (`server`), heartbeated every 5 s by the holding pod, dead after 20 s.
  `services/biz/fiscal-presence.service.ts`.
  - ⚠ **Its unique index decides `bridge_in_use`**, not the in-memory socket map, which cannot see a
    sibling pod. The same tab (`instanceId`, FR-24.49) or desktop (`desktopId`) reconnecting takes its
    own row over at once; a dead row is anyone's; an admin takeover replaces it.
  - A close releases the row only while `connId` is its own. A takeover or a revocation decided on
    another pod is acted on by the holder's next heartbeat (`presenceTick`, `evict`).
  - **`heartbeatAt` goes by the database's clock alone** (#1630): written with `$currentDate`, read against `$$NOW` (`beatWithin`).
    The row's TTL index deletes it 300 s after that date by the database's clock, and each process wrote its own: one 5 minutes behind
    had its row deleted at every sweep, its next heartbeat claimed it back as another claim, and a print in progress was cut. Now a dead
    process's row frees its device after 20 s whatever the clocks say. The index is as it was, so there is no migration. During a
    rollout the processes before write their own clock still, as before. Not closed: a database clock set forward by more than 5 minutes
    between a heartbeat and a sweep.
  - **A claim answered ok stands in memory too** (#1630, `stands`): a claim that landed and whose answer was lost left the device
    "lost" for every print until its page connected again. Asked again on the same connection, or at the next heartbeat, the row that
    is its own is now read, and memory goes by it. A print that began before that claim stays lost. Without a row there is no ok.
    An answer slower than one heartbeat cut the print that had begun meanwhile on what that heartbeat put in memory: what is put there
    while a claim waits for its answer now stays, and a row that went again is still lost at the next heartbeat.
  - **What a till's bridges hold** (`till-bridges.service.ts`: the yes to its update, and the Desktops page) goes by the same clock: by
    a process's own, 30 s ahead, a till whose heartbeats were late counted as one that holds nothing.
  - Tests: `integration/fiscal-presence-clocks.flow.test.ts` (the clocks 6 minutes and 1 hour apart, the database sweeping every
    second), and the rows "before its till connected" of `integration/till-short-stall.flow.test.ts`.
  - **A till that connects again while its first connection waits for the database** (#1637, found by reading, never seen): the
    first one's answer, when it came last, was routed over the new connection. The next heartbeat heard that the row was the new one's
    and let the old one go, and the new one stayed open, told that it is registered, with no printer behind it: no sale printed until
    it connected again. The old one is now refused (`bridge_in_use`) and nothing of the new one is touched. And a socket that closed
    before its answer came was routed all the same, and its row was kept alive by each heartbeat for as long as the process ran: a
    device "connected" by nobody. It is let go at once. One that closed before it claimed claims nothing: its claim took the row from
    under a receipt that the new connection was printing, and the sale was booked `failed` (late-RV11). Tests: the rows of #1637 in `integration/till-turn-bridges.flow.test.ts` (real
    registrations, a simulated device) and in `integration/fiscal-presence-clocks.flow.test.ts`.
  - **What an old connection of a till left its new one** (#1641, from the review of #1638, walked and never seen in a shop): a claim
    on its way when its socket closed still took the row, and the receipt of the new connection was booked `failed`; and a tick that fell
    between the two told a till's own live connection `evicted`, after which its shell does not come back until LGR Desktop starts
    again. Now the connection opened later has the device, here by the order of their opening, between two processes by `takenAt` (a new
    field of the row, by the database's clock; a row without it is taken as before, so there is no migration). The server says `evicted`
    only for another page or till, or a revocation, so the shells already installed come back by themselves, with no update of theirs.
    A row that goes while a claim asks whose it is is claimed again, where the bridge was told `registration_failed`.
    Between two processes the later connection may be refused once, when the earlier one's claim lands between its opening and its
    own claim: it tries again after a second or two, a page's first connect too since #1649.
    Tests: `integration/fiscal-bridge-orders.flow.test.ts` walks the orders of the claims, their answers, the closes and the tick,
    all of them in the short scenarios and 2 000 in each long one.
  - **What the review of #1641 left** (#1649, none of it seen in a shop). A slow answer of the database could still hide that a row
    was taken since the connection opened: the moment is now counted on both ways of the question, and an answer that says nothing is
    asked for again, for 2 s at most. A page's first connect that only its own connection from just before stands in the way of tries again
    after 1, 2 and 4 s, on the port that is open, and then says so; on another's it stops at once, as before.
    **Two PCs with one till's identity** (a copied disk) took the device from each other for ever, 57 of 59 prints cut in a minute on
    one process. Now the one that has it is asked whether it is there (`till-twin.ts`) and keeps it if it answers: the other is refused
    `bridge_in_use` and asks again, at last once a minute. It is said once in the log, and on the Desktops page while it lasts (`twinAt`
    of the presence row). The price: a till that comes back before the server knows that its old connection is dead waits 1 s for its
    printer, 3 s where a command was out. Weighed and not taken: a limit on swaps in a minute, which also stops a till on a bad line
    that reconnects as often, and still lets the two swap; `evicted` to the one that loses, which keeps the shop's own till out until
    LGR Desktop starts again. Not closed: a command longer than 3 s (a Z) is not waited for, and a PC that does not answer in that
    second loses the device to the other. Tests: `integration/till-twin.flow.test.ts`, `unit/fiscal-bridge-own-connection.test.ts`.
  - `connected` / `bridgedBy` (device list, close preview, terminal) = held by this process OR a live
    row anywhere.
- **No reset at boot** (FR-24.46): the `fiscal-presence` scheduler marks offline only `online` devices
  no live row holds (`markUnheldDevicesOffline`, `homeScope`).
- **`GET /api/ready`** (FR-24.42): 503 while stopping or when Mongo does not answer a ping in 2 s. The
  readiness probe; `/api/health` is unchanged (desktops read it). Public, LAN-exempt.
- **A stop closes the bridges with 1012** (FR-24.44, `closeAllBridges` from `graceful-stop`), after the
  fiscal wait, releasing their rows: tills reconnect at once to a pod that takes connections.
- **The browser bridge comes back by itself** (`useFiscalBridge`): a dropped socket with the port open
  reconnects (1 s → 30 s, 1012 at once, `bridge_in_use` retried, an eviction not); after a page load it
  reopens a granted port when exactly one matches the remembered USB ids (`resume`, FR-24.41).
- ⚠ `replicas` stays 1 until Phase 6 (lgr-deploy says so on the field).
- **Phase 6: the request goes to the printer** (FR-24.50–24.54). A route that reaches a fiscal device
  declares it: `.use(FiscalRoute)` (after its auth plugin) and `{ fiscalDevice: <resolver> }`
  (`fiscal/fiscal-route.ts`: `deviceFromParams`, `deviceFromSession`, `deviceFromBodyWarehouse`,
  `deviceFromJournalDocument`, `deviceFromAuthorSession`, FR-23's `deviceFromCounter` and
  `deviceFromDeadReceipt`). Before the handler, a device held by ANOTHER
  pod's live row sends the whole request there with `forwardHttp` as a fiscal hop (`FISCAL_HOP`, its own
  HMAC label), raw body and all; the answer is the answer.
  - Holder unreachable: 503 `fiscal_holder_unreachable`, nothing written. A hop is never forwarded
    again; one that finds the device gone: 409 `fiscal_holder_moved`.
  - ⚠ `getFiscalContext` throws `fiscal_held_elsewhere` while another pod holds a warehouse's device:
    "held elsewhere" is never "offline", so nothing completes without its receipt.
  - ⚠ `unit/fiscal-route-declared.test.ts` walks every function of `api` and `fiscal` to a fixpoint and
    fails on a route that reaches the driver without `fiscalDevice` (the numbering witness is exempt).
  - `POD_ID` is `<hostname>#<pid>`: two processes on one machine share a hostname.
  - `two-node/two-pods.test.ts` (`LGR_TWO_NODE=1`, `startTwoPods`): one database, two processes, the
    simulated Eltrade bridged to pod A, every request sent to pod B.
  - ⚠ `replicas: 2` is lgr-deploy's, merged only after this image is live.

## SUPTO / Bulgarian Fiscal Compliance

LGR implements СУПТО (Софтуер за Управление на Продажбите в Търговски Обект) per **Ordinance Н-18, Appendix 29**. Target deployment: `regal` org (BGN, `bg` locale, `Europe/Sofia`, 20% VAT).

### Fiscal Package (`packages/fiscal/`)

- **`IFiscalPrinter`** interface — abstract over Datecs/Daisy/Tremol/Eltrade/Incotex manufacturers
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
  - **Cash on delivery** = `FiscalPaymentType` `cash_on_delivery` → reserve slot **`R`**, named „НАЛОЖЕН
    ПЛАТЕЖ" from the device page (55h, admin only). Every other driver refuses it via `paymentCode()` — the
    drivers' old `table[type] || 'P'` printed any unmapped payment as cash.
- **The till's tender** (`api/src/invoicing/lib/cash-register-till.ts`, 2026-10-31) is checked BEFORE anything is
  written, so a refused sale draws no number and no УНП, at every door that prints: the till's sale, both storno
  routes, and the back-office sale joined to a session (D-13).
  - ⚠ `toFiscalPaymentType` has **no default** (`FiscalPaymentMethodError`). Everything unknown used to print as
    cash, so a bank transfer on a joined sale was recorded by the device as cash taken. `mobile` stays card;
    `check` is gone (no document can hold it, and at the till it would have burned a CS number at the insert).
    A method no receipt can carry is 422 `payment_method_not_fiscal`. The tender's `method` is a plain string in
    the till's schemas on purpose: a schema union would answer that with its own generic 422.
  - **Cash on delivery at the till** tenders exactly the total and nothing beside it (422
    `cod_amount_mismatch`): a short tender would be booked as cash taken (`keptByMethod` calls the rest of a total
    cash), and an over-tender would give change out of a drawer that took nothing. A device without
    `capabilities.cashOnDelivery` refuses it (422 `cod_not_supported`), on a text receipt too; a joined sale that
    asks for no receipt prints nothing, so nothing refuses it.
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
- **`errors.ts`** — `fiscalFailure(e)`: a driver error as an HTTP answer (input 400, unsupported 400, device
  refused / receipt open 409, unreadable answer 502, not connected 503, timeout 504). The device endpoints used
  to answer 500 to everything.
- **`device-command.ts`** — `onDevice` and `printDeviceReport`: one command on a device, and the X, fiscal-memory,
  КЛЕН and operator reports, as an API answers them. In `fiscal` because two controllers print them and
  `api/src/invoicing` does not import the portal's controllers. ⚠ It has no Z: on the device page that is its own route, and from
  POS Sessions it does not exist (a Z outside the close makes the next close print zeros).
- **`fiscal-device.service.ts`** — in-memory connection manager (`connect`, `disconnect`, `getPrinter`, `registerPrinter`, `unregisterPrinter`)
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
  - Revoking or rotating a desktop's key calls **`stopDesktopBridges`**, which drops the socket from
    the SERVER side and runs `handleClose` explicitly — a bridge re-reads nothing until it
    reconnects, so revocation must not depend on the till cooperating.
  - The Rust side is `packages/desktop/src-tauri/src/{bridge,framing}.rs`. ⚠ **The transport is
    Rust, never Bun**: Bun + `serialport` on Windows opens the port and writes but never delivers
    received bytes, which made the Eltrade A3 look dead for two days in September. The drivers stay
    on the hub and УНП allocation stays there too — the shell only moves bytes.
- **POS Sessions prints a device's reports**: `POST /trade/pos/session/:id/device-report` (`kind`: `x`, `fm_date`,
  `fm_number`, `ej`, `operator`), and `GET` of the same path for what the menu offers. A closed session prints on
  its `fiscalDeviceId`; an open one on its warehouse's device, found as the close finds it (`resolveFiscalDeviceForClose`).
  An X is for an open session only (409 `session_not_open`: it reads the device's day as it stands). Roles are the
  device page's, so `sales` gets 403, and the route has its own `self` rule in `route-permission` because
  `warehouse_manager` runs devices with no `pos.write`. Capability first (400 `unsupported`, nothing sent), then
  input, then 409 `fiscal_device_not_connected`; driver errors through `fiscalFailure`. Audited on the session.
- **`bridge.ts`** — standalone serial-to-TCP bridge script for non-browser setups (`bun run packages/fiscal/src/bridge.ts`)
- **Service cash (#473, SUPTO version 6)** — a session's opening amount reaches the device as „служебно въведени"
  (Н-18 чл. 33 ал. 1), through `services/biz/cash-register/opening-float.ts`: at the open, or first in the next turn
  on the device, a document's or the close's. Driver: `readServiceCash` / `moveServiceCash` (Eltrade 46h, capability
  `serviceCash`; Tremol and Datecs have no method yet, so they owe nothing).
  - ⚠ **`POSSession.deviceFloat` is exactly-once on a command with no key.** The device's own `ServIn`, read and
    written down BEFORE the amount goes out, is what proves later whether an attempt with no answer got there. Never
    "retry on failure": a lost answer is not a command that did not run. An attempt the device refused keeps no such
    record, and another session's slip landing meanwhile is added to it: either would read as this one's.
  - The close sends a float still owed in the Z's own turn, just before the Z, and looks twice: a first attempt
    that lost its answer is settled by the second look's read, before the Z clears `ServIn`.
  - ⚠ **Its slip is numbered like any document**, so it comes after what judges an interrupted print and before the
    counter read (`printOnce`). The other way round the slip reads as that print, or as this document's.
  - ⚠ **A float stops nothing.** It never throws and never marks a device in error, which would 503 every sale. An
    unregistered one is a line on the session's report (`drawer.onDevice`).
  - ⚠ `46h` with an EMPTY field is no read on a real A3: it answers nothing and raises S1.0. The read is `0`. A refusal
    is `F,…` on a CLEAN status, so it must be read off the first field (2026-11-03, frames on #473).
  - Open: what a close takes out, a cash in and out at the till, and what one session's Z does to another's float are
    the accountant's (#473); a Z clearing the registers is the protocol's word only.
- **`time-sync.service.ts`** — fiscal device clock sync (periodic, default 6h). Device clocks
  are Bulgarian time: format through `zoned-time.ts`, never `getHours()` (the pod is UTC).
  ⚠ **No unverified clock reaches a device** (FR-20.22, AC 58, P1-10). `clock.ts` checks the server
  against HTTPS sources: Cloudflare's trace (ms) and Google's `Date` (1 s), read at the round
  trip's midpoint.
  - A check that reaches none is **unknown, never drift 0**.
  - The sync sets a device only when the clock was verified within 24 h of MONOTONIC time, was off
    by ≤ 2 min, and has not jumped since; and only when the device's own clock (`readDateTime`) would
    move by ≤ 2 min. Anything else is held, with the reason.
  - A person confirms with `POST /fiscal/device/:id/sync-time`. It answers 409
    `clock_unconfirmed` with both times, and sets the clock on `{ confirm: true }` (audit-logged).
  - **A clock the sync holds is noted on the device** (#450): `FiscalDevice.clockHeld` (node-owned: the
    holding node read it), cleared by the next set. The device page shows it ("Set the clock" there opens
    the confirm), as do the device list and POS Sessions. An hour off reads as the summer-time change the
    device missed (`config/fiscal-clock`). ⚠ No rule of LGR's own on a fiscalized unit: the device
    refuses a time before its last fiscal record by itself, and that refusal is what the person sees.
  - Until 2026-10-25 the check asked worldtimeapi.org over plain HTTP, and reported 0 on failure.
    That host now resets every connection, so every check "passed", and the sync set every device
    regardless.
- **`vat-groups.ts`** — Н-18 чл. 27(1): **А = 0 %/exempt, Б = 20 %, В = liquid fuels, Г = 9 %** (until 2026-09-24
  this mapped 20 % → А, i.e. booked taxable sales as exempt; unnoticed because the POS printed non-fiscal text)
- POS prices are NET; fiscal devices take VAT-inclusive prices — `fiscalUnitPrice()` in `pos.controller.ts`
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
- **The key's lookup reads the index** (#785, 2026-11-24). The FR-20 soak found a sale's time creeping up with the
  number of sales. ⚠ **A key is looked up with `clientKeyIs(key)`** (`services/biz/hot-path-key.ts`, #785), never `{ orgId, clientKey: key }`.
  Every keyed lookup had walked the org's invoices by its `orgId` index: the partial unique index cannot be proved
  from an equality alone. Measured on 20,000 invoices: a new key's lookup took 27 ms that way and under 2 ms through
  the index, flat. The FR-20 soak's CPU step itself was not explained by it (#785 keeps that open).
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
- A device's own reports (X, Z, fiscal memory) count only fiscal receipts. A unit not yet fiscalized prints every
  till sale as a text receipt, so its reports print 0.00 against a session that sold, correctly. POS Sessions →
  Device reports says how many text receipts they leave out (`GET …/device-report` → `notOnDevice`).
- Web Serial gives a COM port to ONE tab. A second tab's CONNECT fails with Chrome's NetworkError "Failed to
  open serial port". `useFiscalBridge` maps that to `errorCode: 'port_in_use'`, never status `error`: an
  `error` status marks the device record `error`, and the server then 503s every sale once no bridge holds
  the device. Since 2026-12-23 (#1598) the till writes no status at all: it wrote it on the organisation's
  first `browser` device, whichever it had, a manager's browser with no Web Serial marked it `error`, and a cashier was refused
  the PUT (403) at every load. The server records it: `online` as a bridge registers, `offline` as it goes, `error`
  when a print fails. `GET /fiscal/device` returns a live `connected` flag, and the terminal shows "connected in
  another tab" (sales print through the tab that holds it). A POS tab left open reconnects by itself when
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
  - A count's own number (`IC-<year>-NNNNN`) is the org's `IC` counter (`services/biz/count-number.ts`, #713),
    pulled past the highest number a count already holds before each `$inc`. It was latest + 1 with no unique
    index beside it: counts made at the same moment were saved under one number, silently.
- **The two-hour rule (Прил. 29 т. 8, FR-20.49, `fiscal/device-reach.ts`):** in SUPTO production mode a NEW fiscal
  sale answers 409 `fiscal_device_unreached` when none of the warehouse's active devices was reached within 2 h
  AND none answers a status read now. A keyed retry is a sale that already opened and is never refused. The same
  holds at the counter receipt and, since #467, for a back-office cash sale that joins its author's session and prints.
  - `lastCommunicationAt` is kept by every command a device answers (`getPrinter`'s counted view →
    `noteAnswered`, at most one write a minute per device). ⚠ It used to be written only when a bridge
    registered, so a till printing all day read "not reached since 07:00" by 09:00, and the rule would have
    stopped a working shop.
  - ⚠ **`SUPTO_MODE=production` enforced NOTHING before this:** it only logged a banner saying fiscal receipts
    are required. A fiscal sale on a warehouse whose device is not connected still completes without a receipt
    (`getFiscalContext` → null). That is the §2.8 SUPTO-compliance work, not done here. Prod runs `development`.
- TCP transport implemented; serial/USB via bridge script; **browser transport** via Web Serial API (Chrome/Edge 89+)

### SequenceService (`packages/services/src/biz/sequence.service.ts`)

Atomic counter using MongoDB `findOneAndUpdate` with `$inc`. Race-condition safe. Uses Mongoose directly (not DAL).

- `getNextNumber(orgId, prefix, padLength?, year?)` → `"INV-2026-00001"`, `"POS-2026-000001"`
- `generateUNP(orgId, fiscalDeviceNumber, operatorCode)` → `"XXXXXXXX-ZZZZ-0000001"` (Appendix 29 format).
  ⚠ **One counter per fiscal device** (`UNP-<device>`, т. 9), shared by every operator — until #156 it
  was per device AND operator, so two operators issued the same numbers. Migration `0001-unp-per-device`
  seeds it above every number issued; until it has run, a device with old counters REFUSES to allocate
  rather than restart at 1. For one release the old per-operator counters and the new one `$max` each
  other on every allocation, so a binary rollback (and the re-upgrade after it) never repeats a number.
- `getDisplayPrefix(orgId, prefix)` → admin override (year=0 sentinel) or canonical prefix
- `setDisplayPrefix(orgId, prefix, displayPrefix|null)` → org-global prefix override (future allocations only)
- `listSequencesForOrg(orgId)` → all counter rows + overrides, used by the configuration UI

### SUPTO Models

- **FiscalDevice** — `deviceNumber` (8-char), `manufacturer`, `connectionType`/`connectionParams`, `warehouseId`, `status` (online/offline/error), `isActive`/`deactivatedAt`
  - `connectionType` is `serial | tcp | usb | browser | desktop`. **`desktop`** (FR-14.27) means a
    registered LGR Desktop holds the port; `connectionParams` then carries `port`, `baudRate` and an
    optional **`bridgeDesktopId`** that PINS the device to one desktop (unset = any desktop the
    device is assigned to may bridge it). ⚠ Rollback per device is `connectionType` back to
    `browser`.
- **Workstation** — `code`, `name`, `warehouseId`, `fiscalDeviceId`, `isActive`/`deactivatedAt`
- **Sequence** — `orgId` + `prefix` + `year` → `lastNumber` (atomic counter)

### SUPTO Controller Endpoints

- **Fiscal devices**: `GET/POST/PUT/DELETE /api/org/:orgId/fiscal/device` + `/connect`, `/disconnect`, `/status`, `/z-report`, `/sync-time` — restricted to admin/manager/warehouse_manager. Connection types: `tcp`, `serial`, `usb`, `browser`, `desktop`
  - ⚠ **`/z-report` asks first with a session open on the device's warehouse** (#461 D5): 409 `sessions_open` naming them, and
    it prints when asked again with `confirmed: true`. It closes the device's day under them, and their close then reads
    0.00 from the device. A session's close is not this route.
  - The device page's commands — `/x-report`, `/fm-report`, `/operator-report`, `/ej-report`, `/program-operator`,
    `/read-operator`, `GET|POST /payment-names` (POST admin only) — go through `onDevice()`: a feature the driver
    lacks is 400 `unsupported` with the reason and nothing sent, then input checks (400 `bad_input`), then 503 when
    nothing holds the device; a driver failure maps through `fiscal/errors`. Tested in
    `integration/fiscal-device-reports.flow.test.ts` (HTTP answer AND what reached the simulator).
  - ⚠ **`/connect` REFUSES `browser` and `desktop` with 422**, before attempting anything. Those
    transports are opened by a tab or by a till, never by the server — and the catch path marks the
    device `status: 'error'`, which makes the server 503 every sale once no bridge holds it. An admin
    idly pressing Connect used to take the till out of service.
  - `GET /fiscal/device` returns a live `connected` flag **and `bridgedBy`** (`{kind, label,
    desktopId?}`), read from the live socket map — which is what the POS renders as
    "connected via Till 2".
- **Fiscal bridge WebSocket**: `ws[s]://host/ws/fiscal-bridge` — a browser tab (Web Serial) or a
  registered LGR Desktop (Rust `serialport`) relays commands from the LGR server to a USB fiscal
  printer. Protocol: `fiscal:bridge:register` → `fiscal:command` / `fiscal:response`, with
  `fiscal:bridge:evicted` and `fiscal:bridge:error` codes (`bridge_in_use`, `device_not_assigned`,
  `bridged_by_desktop`, `desktop_revoked`, `key_rotated`, `org_moved`). ⚠ An unauthenticated socket is closed
  after 10 s.
- **Workstations**: `GET/POST/PUT/DELETE /api/org/:orgId/fiscal/workstation`
- **SUPTO export**: `GET /api/org/:orgId/supto/export/tables` (list), `GET /supto/export/:tableId?dateFrom=&dateTo=` (XLSX download) — tables 18.1–18.9, restricted to admin/nra_auditor

### NRA Documentation

`docs/supto/` contains: functional description (Bulgarian), database schema (Bulgarian), 42-point compliance checklist, NRA submission guide.

---

## FR-09 — POS end-of-day close (2026-08-25)

`POST /trade/pos/session/:id/close` was bookkeeping only: one `closingBalance` number, session
set `closed` unconditionally, **zero fiscal-device interaction** — a day could read as closed
in LGR while the device still had it open.

- **Order is the point**: claim the session (conditional `findOneAndUpdate {status:'open'} →
  'closing_control'`, replacing a read-then-write race where two tills each fired a Z-report)
  → resolve the device → **run the Z-report** → only on success persist `closed`.
- **Any fiscal failure reverts the session to `open`**, records `fiscalStatus:'failed'` +
  `fiscalError`, flips the device to `error`, and returns **503 `{code:'fiscal_error'}`** with
  a message distinguishing a connection failure from a device error. The day is never closed
  on a fiscal error. The one exception is a Z the driver refused because a sale is printing on
  it: nothing failed, so 409 `receipt_open`, the device untouched, and no failure on the session.
- `fiscalStatus: 'skipped'` when the warehouse has **no** active device (regal may run without
  one). A device that exists but fails is never silently skipped — only `closeWithoutFiscal`
  bypasses it, and only for admin/manager.
- Model: `closingBreakdown[{method,expected,counted?,difference?}]`, `fiscalStatus`,
  `fiscalError`, `zReportNumber`, `fiscalClosedAt`, `fiscalDeviceId`, and **`totalOther`**
  (mobile/voucher were accepted per transaction but never summed, so the close screen had no
  expected value for them). `closingBalance`/`expectedBalance`/`difference` keep their
  cash-only meaning — the JE overage/shortage handler reads them.
- **Legacy `{ closingBalance }` body still works** (maps to `counted.cash`).
- `resolveFiscalDeviceForClose` prefers a *connected* device (a warehouse may have two);
  unlike `getFiscalContext` it returns the configured device even when offline, because an
  unreachable device must produce a loud error rather than a silent skip.
- Tremol returns `reportNumber: 'unknown'` — stored as nothing, so the UI says "the fiscal day
  is closed" without printing a bogus number.
- `GET /session/:id/close-preview` feeds the dialog: expected per method, the device and its
  connection state, and how many other sessions are open on the warehouse (a Z-report zeroes
  the **device's** day, not one session).
- UI: `web/src/modules/invoicing/pos/components/CloseSessionDialog.vue` — per-method expected/counted/difference
  rows modeled on the legacy screen, three visually distinct outcomes.
- `erp.service.closePOSSession` was the old duplicate, `@deprecated` with only its own tests as
  callers. It and the other `erp.service` POS functions were deleted in FR-21 R3, once
  `postransactions` was frozen.

## The till lives in Invoicing (2026-10-31)

There is no POS app any more. `pos` left `APP_IDS`, `APP_REGISTRY`, `APP_NAV_META` and the App Hub, and
`pos.*` opens the Invoicing tile (`alsoOpenedBy`). `pos` stays a module, and `pos.*` stay
permissions. This overrides FR-24's "URLs and the App Hub do not change" for the till. The sources
stay in `web/src/modules/invoicing/pos/`, the routes are in `web/src/modules/invoicing/manifest.ts`, the moves go through
`goTo`, and the rules are `pos/till-rules.ts`.

| Menu | Path | Route name |
|---|---|---|
| Outgoing Documents → CS Terminal | `/invoicing/cash-sales/new` | `invoicing.cash-sales.new` (`PosTerminalView`) |
| Outgoing Documents → CR Sales | `/invoicing/cash-sales`, `/:id/view` | `invoicing.cash-sales`, `.view` |
| (a draft from Pending changes) | `/invoicing/cash-sales/draft` | `invoicing.cash-sales.draft` (`CashSaleFormView`) |
| Outgoing Documents → CR Sessions | `/invoicing/cash-register/sessions` | `pos.sessions` |
| Configuration → Devices | `/invoicing/configuration/devices[/new\|/:id]` | `pos.devices`, `.new`, `.detail` |
| (outside the shell) | `/invoicing/pin` | `pos.pin` |

- ⚠ **`/pos/*` still answers, and must.** Tills store `Desktop.startPath: /pos/`, and the shell opens
  it on the server. `api/src/lib/pos-redirect.ts` is the map, called from `spaErrorHandler`'s
  NOT_FOUND branch just before the shell is chosen, so `spa-fallback.flow.test.ts` drives it through
  the real plugins in both static modes. An on-prem master runs the same file.
  - **302, never 301**, with `no-store`: a browser keeps a permanent redirect, and a rollback has to
    bring the old app back.
  - **A relative `Location`**: the desktop's loopback proxy and an org's own address both need it.
  - **`/pos` or `/pos/…`, never a prefix**: `/posters` is not the POS. A file (`/pos/assets/*`) is a 404.
  - `/pos/pin` drops `to`: it was relative to the old app.
- ⚠ **`/invoicing/pos/*` answers too**, in the router: Phase 0 served the till there, so a bookmark, a
  desktop's start path or a sign-in's return may name it. Named redirects in the manifest, which keep
  the query, and `pos.terminal`, `pos.orders` and `pos.orders.detail` alive as names.
  `module-manifests.test.ts` drives them on the real route table and holds them to the server's map.
- **`meta.till` on a route, `till: true` on its `PageDef`.** That pair is what a PIN session reaches
  (`canOpenPage`), and the till's pages name the server's permissions (`need`), not the app's: the
  terminal needs `pos.write`, sessions and devices `pos.read | pos.write`, the journal either side.
- ⚠ **`canOpenPage` is the one rule for who may open what.** ★, „+ Нов", the menu, `tillRedirect`, the
  PIN's landing and the org switch's all ask it. `module-manifests.test.ts` is the table: each kind of
  person, every page, on the real router. It mirrors the server: a page opens for the capabilities
  `config/access/pages.ts#PAGE_ACCESS` names (FR-27.2; the legacy `PageDef.need`/`roles`/`area` are gone
  since P3-6), Devices for `devices.*` as well. Writes stay the server's.
- **The Invoicing tile follows the journal**, which the whole app reads: `page-registry.test.ts` holds
  `APP_REGISTRY.invoicing.alsoOpenedBy` to it. A page opened by another right earns no tile, because
  the app's home would refuse them.
- **`isTillOnly`** (`ui-shared/nav/page-registry.ts`): a PIN session, or `pos.*` with no right that
  opens another page of the app (`invoicing.*`, `inventory.*`). No default role is one today.
  ⚠ **`readsDocuments` is another question**: whether a session reads `/invoices`. `CashSalesView`
  drops export, import, print, email and the document page without it. `pos.*` + `inventory.*` is not
  till-only and still reads no documents.
- **`tillRedirect` holds the links the menu does not offer.** A till-only session on any other page of
  the module, and anyone on a till page `canOpenPage` refuses (an accountant's old bookmark of
  `/cash-sales/new`), go to `tillLanding`: the terminal, or the journal for someone who may only read
  it (`pos.read`, a PIN of someone without `pos.write`). So does someone with the till on the app's
  home who cannot read it, which is where the tile leads. Never to a page they cannot use. Someone who
  may read neither stays: the server answers them. ⚠ The router matches without regard to case, and the
  registry's paths are lower case: the guard lowers the path before it asks.
- **The menu's rules are `when`s.** `withTillRules` puts `canOpenPage` on every entry of the invoicing
  manifest. So an accountant keeps CR Sales and is offered no terminal. „Switch operator" adds its own
  `when` (`pinShown`).
- ⚠ **A till sale's row opens on `/view` (`CashRegisterDocument`), for every role** (`journalRoute`): its
  tender, its stock and its storno chain are there, and the back-office form shows none of them. A
  back-office sale or an import keeps its document page, `/edit`.
- ⚠ **The PIN guard is for `meta.till` routes only.** Every other invoicing page keeps the portal's
  sign-in. `tillRedirect` asks `pinOffered()` first, so a session-less till page costs a request, and
  three seconds at most: the router waits for it, and no answer is a no. The pad's password link carries `?to=` on as `?next=`, so that way in returns to the page too.
- ⚠ **A filled cart is asked about, and a sale on its way cannot be left.** The menu, ★, „+ Нов" and Back
  are a click from the terminal, and the cart lives in the view, so `PosTerminalView` has a leave guard
  (`leave-cart-dialog`), on update too: `openPage` remounts this page under another address, and no leave
  guard runs for that. It also counts as work (`registerUnsavedCheck`), so a new build never reloads it away.
  - **While a sale is on its way** (`selling`) a move is refused: no Leave button, a message that it is
    printing, and it closes by itself. The person sees how it ended.
  - ⚠ **A lost answer** (`answerLost`, `isOutcomeUnknown`): the sale may exist. The question says so and
    sends them to CR Sales first. It never says "not sold yet". The idempotency key died with the view (until FR-20.135), so
    someone who leaves and rings the same basket again books a second sale (reproduced): that is what the
    question is for.
  - ⚠ **The basket holds still from the moment it is sent until a real answer.** A retry is the same sale
    only with the same body, and any other body is a new key: that is what keeps „Complete Sale will not ring
    it up twice" true. So the lines, the method and the receipt type freeze, and with the answer lost the
    catalog goes and Close Session is off (the key is good for that session only).
  - **F5, a closed tab, an address typed, the shell's Reload** get the browser's own question while the cart
    holds lines, those two states included. ⚠ The app's own page loads do not stop at it: a failed move and an
    org switch both refuse a filled cart first. A line added while a switch is on its way gets past them, and
    by then the tab's session has left the org the cart was rung in, so nothing is asked (`askBeforeUnload`).
    A sign-out and a dead session go the same way, unasked.
- ⚠ **Only the till's views ask for a port, and a page load reopens one anywhere.** Web Serial gives a
  port to ONE tab. `requestPort`, the browser's picker, is a gesture on the terminal or the device page.
  The state is a module singleton, so a bridge opened there stays open while the tab moves around, and
  the shell's chip reads its status (FR-24.17). But the module also reopens a remembered port by itself
  500 ms after a page load (FR-24.41, `resume`, with no gesture), and `ModuleLayout` imports it, so this
  runs on any module's page, in every tab of that org: the one that loses gets `port_in_use`, never status
  `error`. `e2e/tests/till-printer-walk.spec.ts` walks the menu with one up, on a stand-in port
  (`helpers/fake-serial.ts`), and fails on a page load.
- **`CashSaleFormView` serves `/cash-sales/:id/edit`, and `/cash-sales/draft` for a draft left on it.**
  It stood at `/cash-sales/new` until the terminal took that address, and a Pending-changes entry
  names that route: `tillRedirect` brings `?restore=` to `draft`, ahead of the till's permissions, since
  the person who wrote it may hold no `pos.*`. Nothing links to it otherwise. ⚠ It is keyed with
  `useDocumentRouteKey`, as the other document views are: both addresses are one view, and left mounted
  it showed an open sale's lines under a New title, and Save issued them a second time. The back office's
  `POST /invoices` for a cash sale stays: the import skills and the tests use it.
- ⚠ **The till sells past stock by default** (FR-21.16: `allowNegative` comes from an org setting,
  default allowed), and CS Terminal is the only way to ring up a new cash sale now. The old form's
  availability check and transfer offer stay with its draft page.
- ⚠ **A new cash sale has no customer, so customer-aware prices no longer apply by themselves.** The
  terminal has no contact, so a contact tagged „Цена 4" gets the plain selling price unless the cashier
  picks the tier. It follows from `/cash-sales/new` being the terminal (the owner, 2026-10-31): nobody without
  `pos.write` starts a new cash sale in the UI either.
- Moved pages keep their stored state: `LEGACY_PAGE_IDS` remaps ★ and usage counts from `/pos/*` and
  from Phase 0's `/invoicing/pos/*` (one hop, so each names the final page). A pending change captured
  under `appId: 'pos'` still restores: `handleRestore` reopens it by route name, and an entry whose name
  is gone takes the server's 302 by its URL. `/pos` stays a return root (`return-path.ts`). An org's old
  `OrgApp` row for `pos` is simply never read, whichever way it was set: `pos.*` alone decides who sees
  the till now.

## FR-21 — one cash register (#171; R1–R5 on production 2026-10-27)

⚠ **R2 (#272–#274) is on master since 2026-10-26 and NOT deployed: the next deploy of master ships
it, whoever runs it.** That deploy needs four more steps (handover §5):
- the field check's baseline BEFORE it (`scripts/cash-register-field-check.ts`);
- `bun run migrate` on the build host after it (`0008-cash-register-copy`; `MIGRATIONS_AUTO` is
  off);
- the field check again;
- a device test in `acme-corp`.

FR-21 is @lazarovski's since 2026-10-26: `docs/fr/FR-21-HANDOVER.md` §0.

POS transactions and cash sales (`/invoicing/cash-sales`) are becoming one
cash-register document. The spec is `docs/fr/FR-21-cash-register-pos-and-cash-sales.md`; #171
tracks the steps. R1a (the correctness fixes the merge's parity checks depend on) has landed:

- ⚠ **One counting rule, `services/biz/cash-register/counting.ts`**: a sale counts whether or not it
  was stornoed, a storno counts negative, nothing voided counts. A POS sale is `cancelled` only by
  its storno, so skipping `cancelled` rows AND subtracting the storno took the sale out twice — the
  session JE and the sales history both did. `keptByMethod` is what a row left in the drawer: card
  and other as paid, cash the rest of the total (change goes back in cash). Every new reader that
  sums cash-register rows uses both.
- **The session JE** (`createPOSSessionJournalEntry`) balances by construction: revenue
  `total − taxTotal`, VAT `taxTotal`, money from `keptByMethod`. Over/short posts only against
  `settings.accounting.cashOverShortAccountId` (no UI sets it yet, like the other accounting
  defaults), as a balanced pair.
- **VAT has its own account** (#362): `settings.accounting.defaultOutputVatAccountId` takes the
  VAT of a sales document and of the session close, `defaultInputVatAccountId` a bill's. Unset, the
  tax line goes to the revenue / expense account, as it did before (no UI sets them yet either).
- ⚠ **No `POS-OUT` batch movement any more.** It was written `completed` without
  `confirmMovement`, moved nothing, and made SUPTO 18.8, FR-07 and FR-11.7c count every POS sale
  twice. Migration `0006` marks the old ones `recordOnly: true` and those readers skip the flag.
  A movement reader that sums quantities must skip `recordOnly` too.
- ⚠ **A cash sale's `lineTotal` is GROSS**, as everywhere the UI writes it. The till imports wrote
  the net; migration `0007` converts them, deciding per DOCUMENT (net lines sum to `subtotal`).
- **SUPTO periods are Bulgarian days** (`suptoPeriod`, `services/biz/local-day.ts`): `dateTo` used
  to parse as 00:00 UTC, the start of its day, so the POS tables lost the whole last day.

R1 — R1a, R1b (the read side: every reader counts a till sale once, whichever store holds it) and
R1c (one journal page in both apps) — is on production since 2026-10-26 (`v20261026-ee6cc3b78103`,
migrations `0006`/`0007` applied). What remains is in `docs/fr/FR-21-HANDOVER.md`.

- ⚠ **Till sales are read through `loadPosRows`** (`cash-register/pos-union.ts`), never from
  `postransactions` (R4, FR-21.27): the till's documents (`register.origin: 'pos'`) read back as
  the POS rows they stand for. Only migrations and the restore read `postransactions`, through the
  driver. A reader that ALSO reads cash-sale documents must exclude `register.origin: 'pos'` there,
  or it counts a till sale twice.
- ⚠ **The cash register refuses until it may read that way** (FR-21.28,
  `cash-register/freeze-check.ts`): the till's routes, the journal and SUPTO 18.1–18.5 answer 503
  `cash_register_not_migrated` while `postransactions` holds a row and `0009-cash-register-freeze`
  is not recorded. An empty `postransactions` (a new database or master) needs no migration. Checked
  at startup, then every 15 s until ready. A test seeding legacy POS rows runs
  `helpers/migrate-till.ts#migrateTill` (the copy + the 0009 record) before it reads.
- ⚠ **`cash_storno` is a document type, stored POSITIVE.** Every invoice-side reader of cash sales
  (digest, documents report, export, product/contact ledgers, invoice summary, sales history) takes
  it with sign −1. Nothing writes one before R2; a new reader must learn it anyway.
- ⚠ **Till documents and stornos are immutable** (D-8, `cash-register/immutability.ts`): `PUT`,
  `DELETE`, `/void` answer 409 `register_document_immutable`, and the Files rollback skips them.
  Back-office cash sales behave as before.
- **Keyed retries find their sale on its document**: a key an older release put on a POS row
  travelled with it into its copy (0008/0009), so `lib/cash-register-till.ts#findKeyedTillDocument`
  and `POST /invoices` look in `invoices` only (R4); a different request with that key is 422.
- **The journal**: `GET /org/:orgId/cash-register/documents` and `/:id`
  (`cash-register/journal.service.ts`), gated on `pos.read || invoicing.read` and readable by a
  PIN till. One component, `ui-shared/components/cash-register/CashRegisterJournal.vue`, is
  `/invoicing/cash-sales`; a till sale's row opens at `invoicing.cash-sales.view`
  (`till-rules.ts#journalRoute`). Its column choices live under ONE grid id
  (`ListScaffold`'s `gridId` prop), and headers may be `defaultHidden` (`useGridColumns`).
  It also carries #249's invoices for a cash sale: the `invoiced=yes|no` filter (sales only),
  `invoices` and `invoicingState` on document sale rows (`invoicingByCashSale`), the Invoice column and
  invoicing's „Издай фактура" action in its row slot.
- ⚠ **`exchangeRate` is the base-currency value of ONE unit of the document's currency**
  (`totalBase = total × exchangeRate`): a BGN till session in an EUR org maps to 1/1.95583, not
  1.95583 (`cash-register/mapping.ts#exchangeRateFor`).
- ⚠ **The POS terminal rings into the user's OWN open session** (owner, 2026-10-27, FR-21 R5):
  `PosTerminalView.vue#fetchSessions` asks `GET /trade/pos/session?cashierId=<me>`, and a sale into
  another cashier's session is 403 `session_not_yours` (a keyed retry of a sale already made is
  answered first). Until R5 it took the first open session in the org.
- **A back-office cash sale joins its author's open session** (FR-21.31, D-13): `POST /invoices`
  writes it with `register.origin: 'pos'`, `joinedFrom: 'backoffice'` and the session, so it counts
  in the drawer's totals, the close JE and SUPTO, is immutable and is reversed by a storno through a
  till. Its lines keep their warehouses. ⚠ Where LGR prints it prints on the session's device whether or not the
  request says `receipt` (#461 D6: with none it went past the gate, paid, in the drawer, printing nothing), and where
  LGR prints nothing only when it says so. Either value only asks: the device says which it prints. An imported day
  never joins, so the import skills are not this path, `--no-stock` or not. Test fixtures: `till-world`'s
  `backOfficeSale` posts as a clerk with no session, `cashierBackOfficeSale` as the till's cashier.
  ⚠ **Where LGR prints, a back-office cash sale with no open session is refused** (#492, owner 2026-11-08):
  409 `fiscal_device_not_connected` with `noSession: true`, as a cash invoice at the counter is (or
  `session_closing` while the author's session closes), before anything is written. Where LGR prints nothing,
  it still goes through sessionless, printing nothing; an imported till day is never refused. So a test that
  posts `backOfficeSale` with the gate on expects the refusal; one that needs a sessionless sale turns the gate
  off (`allowSalesWithoutPrinter`).
- **One selling surface** (FR-21.29): `ui-shared/components/cash-register/RegisterTerminal.vue` is
  the catalog, the cart and the totals of the till (`/invoicing/cash-sales/new`) AND of the form a
  saved sale opens on (`/invoicing/cash-sales/:id/edit`), which a restored draft opens on too
  (`/invoicing/cash-sales/draft`); each hands in its own parts through slots (the till: session,
  bridge, last sale, payment; the form: header, `PriceCombobox`, notes, receipt, Save). It takes
  `totals`/`lineGross` as props, from the door that holds the lines.
- ⚠ **One totals function** (FR-21.30): a cash sale is totalled with `config/pos-totals#computePosTotals`
  everywhere — the till, the form (`document-payload.ts#computeTotals` branches on `cash_sale`), and
  `POST /invoices`, which refuses a back-office cash sale off by more than 0.02 (422
  `cash_sale_total_mismatch`) and stores its own figures. Other document types keep their
  components-first rounding. An imported till day keeps its file's totals.
- ⚠ **Since R2 the till writes cash-register documents, never `POSTransaction`.** The steps live
  in `services/biz/cash-register/register.service.ts` (insert → number → УНП → print once →
  session totals → stock → complete → audit), on the `Invoice` row's `register` block. `services`
  must not import `fiscal/*` (which imports it), so the till hands the service a
  `RegisterPrinter` port built in `api/src/invoicing/lib/cash-register-till.ts`. A new till
  sale IS the copy of the POS row it would have been (`tillSaleDocument` maps a virtual row
  through `fromPosTransaction`): one mapping, so the R1 readers and an R1 rollback read both alike.
  - ⚠ **One failure rule**: a failure removes the document only until the sale reached the device
    (receipt `pending`/`printed`/`unknown`) or the drawer (`sessionTotalsApplied`); after that
    it is recorded (`register.stockError`/`receiptError`).
  - **Numbers**: till sales AND stornos are `CASH_SALE` (`sequenceGroupFor('cash_storno')` fell
    through to SALES_DOC before R2); `TXN` is a `closed` registry row (allocates nothing, not on
    the sequences page); session numbers are the registry's `POS` row
    (`nextRegistryNumber(orgId, 'pos_session')`).
  - **Stock goes through `createInvoiceStockMovement`** (the movement carries `invoiceId`), whose
    numbering now retries a taken `SM-` number like the till's did (`createNumberedMovement`).
  - ⚠ **The till's stock check is `settings.cashRegister.allowNegativeStock`** (unset = allowed),
    run before the receipt. NOT `settings.inventory.allowNegativeStock`: it defaults to false and
    nothing read it, so wiring the till to it would have refused sales in every org.
  - **Storno** (D-2): a `cash_storno` document, positive; the sale stays `paid` with
    `register.stornoState: 'full'` + `stornoedBy` (claimed atomically). One door for the till route
    and the journal's `POST /cash-register/documents/:id/storno` (session-less for a back-office
    sale). Refused: an imported day, an INVOICED sale (its credit note corrects it), a storno. A
    POS-row sale is stornoed as its copy (0008/0009; R2's on-the-spot `copyPosRow` went in R4); the
    frozen row is never written.
  - ⚠ **A till sale's storno prints on the device that printed the sale, by its number, and on no other** (#1640, `storno-device.ts#stornoDeviceOf`,
    `cash-register-till.ts#ownDeviceContext`): not here, it is refused before the claim, 409 `storno_device_away` with `why` and the device. LGR's
    Datecs and Tremol drivers never look whose receipt it is. Nothing asks for "the first device connected" once a document names one: its retry
    goes by number (`saleRetryContext`, `documentContext`), and its ROUTE too (`fiscal-route.ts#deviceFromTillStorno`, `deviceFromTillSale`,
    `deviceOfRefund`), or it runs in the process that holds the shop's other device. A slip, and a sale with no number on record, go to the first.
  - ⚠ **A till drops its key on every refusal that `isOutcomeUnknown` does not name, and its next press sells the basket again** (#1646). So the retry of
    a sale that is made hears `idempotency_in_progress` of a device that cannot be asked now: one that may have printed waits while some process holds
    its device (`unsent-sale.ts#waitsForItsDevice`, asked before its lease), and the route says it for `fiscal_holder_moved` too (`started`).
    ⚠ It must end: the till neither sells nor closes meanwhile. Held by nobody, five minutes after it was sent, or at its session's close, it
    is booked `unknown` with nothing printed, for a person. In error and held by nobody is as away: nothing says that it comes back.
    Only a press ends it, so "Complete sale" stays open for such a sale with no printer connected (`answerLost`). And the retry goes on with the
    sale as it was read last (storno-RV17): with the one its press had found, a sale printed meanwhile was refused 503, and its key was lost.
  - ⚠ **A refund that prints nothing asks for no device** (#1646, `fiscal-route.ts#deviceFromCounter`): by bank, or with the printer gate off, it
    runs where it is. What a dead request left on the document still goes to its own device first.
  - ⚠ **A close prints the Z of its own device alone, and names every other one its session printed on** (#1646, `invoicing/lib/other-devices.ts`,
    `otherDevices` with `owesZ` in the preview, the close's answer, its retry's and the session's report): a storno on its sale's own device leaves a
    slip there, and another cashier may be selling on it, so no second Z prints by itself. `owesZ` is what LGR has on record since that slip (a
    session's `fiscalClosedAt`, or the page's Z on the trail, found by the ObjectId, never by its text): a Z from the keypad is not on it.
  - ⚠ **What those words lead to is never a second Z** (`other-devices.ts`, `ui-shared/cash-register/other-devices.ts`): with another session open on
    that device (`sessionOpen`: its newest document but a storno is there, or with none its opening amount) its own close prints the Z and nobody
    prints one now; with none, a manager prints it from the device's page, after a look that none was printed since, on the device too. One that is
    inactive in LGR, or has no row, is `gone`: LGR prints none there, and its day is closed on the device itself.
  - ⚠ **A slip a person said printed counts from `attemptedAt`**, never from `fiscal.printedAt`, which is then the moment they said it: after that
    device's Z it read as a Z owed. One by hand, or whose moment was typed off the slip, keeps the slip's.
  - ⚠ **A print that failed may have a receipt on paper all the same** (`alsoPrinted`, `mayHavePrinted`, a doubt, a reversed or proved number):
    `other-devices.ts#MAY_HAVE_PRINTED` counts it, never `fiscal.state` alone, and whoever asks what a session printed uses that one filter.
  - ⚠ **Until a session is closed, no other device is named while nobody holds the one it would close on** (`otherDevicesSeen`): that one is then the
    warehouse's first row, a guess, and a session's one device, away, was named as the other. An open session's report runs where its device is
    (`deviceFromOpenSession`), as the preview.
  - ⚠ **The storno's return restocks at the cost the goods LEFT at** (the dispatch line's
    `resolvedUnitCost`), through `confirmMovement`. Not `reverseInvoiceStockMovement`: on a void
    it restores the consumed layers AND confirms a receipt that layers them again, at the sale
    price — layer-costed (FIFO/LIFO) goods counted twice, and WAC's `avgCost` pulled toward the selling
    price. That void path is still open (#276).
- ⚠ **`postransactions` is frozen (R3, FR-21.26)**: the `POSTransaction` model carries
  `db/plugins/frozen.plugin.ts`, so every write through it (save, insertMany, query writes,
  bulkWrite) throws `FrozenCollectionError`. Migration `0009-cash-register-freeze` copied the last
  rows and proved parity. A test that needs a legacy row inserts it raw: `createTestPOSTransaction`
  builds it with the model and writes `POSTransaction.collection.insertOne`. R4 removed what still
  read it at runtime: `GET /trade/pos/transactions*` (the journal replaces it), the DAL's
  `posTransactions` repository, the journal's POS side and R2's on-the-spot copy (FR-21.27).
- ⚠ **A body field the route's schema does not declare never reaches the handler**: Elysia's
  normalize drops it without a word. `POST /invoices` read `pendingTransferIds` without declaring
  it, so the cash-sale form's transfer-then-sell answered 400 for want of stock and left its draft
  transfer behind (FR-21.24, `cash-register-sale.flow`). The ids are the client's:
  `confirmTransferMovements(orgId, ids)` confirms only draft TRANSFERS of that org, and
  `checkPendingTransfers` refuses the whole list (422 `pending_transfer_invalid`) before a sale
  draws its number.

## A fiscal receipt for every payment on an invoice (2026-10-31, FR-23 R1)

Spec: `docs/fr/FR-23-cash-invoice-receipts.md`; §6 lists what the build decided, §7 what R2's did, §8 what R3's did,
and §9 what the prod sweep changed (#461).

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
  any other.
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
- **The session counts it, its close JE does not.** Its increments are a sale's (`saleIncrements`), so
  `totalSales` is what the device rang and agrees with the Z-report. `counts.payments` on the report is
  absent when zero, so an older report keeps its shape.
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
  not here: 409 `receipt_device_away`. Only a driver with no `isReceiptOpen` leaves it to the person. No row or
  `isActive: false`: the word stands, and that is the way out, by deactivating it on its page. A typed number is
  read against the device's last (`receipt_number_off_device`, ⚠ no lower bound: nobody has held a slip against
  71h), checked taken by device for 31 days either side, and corrected at this door until a storno or an invoice
  cites it (`receipt_number_cited`). ⚠ The first two are questions for the same reason: `confirmNumber`, audited as
  `confirmedOver`, goes through. Digits and a citation never do.
- **`printed` keeps the error** (`receiptError`): a driver that finishes a part-paid receipt tenders the rest
  in cash, so the device's payment types may differ from the document's.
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
- **`setRegister` and `recordPayment` refuse a voided receipt**, so a live print coming back to a receipt
  given up writes nothing and books nothing.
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
- **A receipt is dated as it prints**, in its turn (`datedAsItPrints`), whatever the form said and however
  long it waited: the device, the session and the row say one day. A bank transfer keeps its date.
- **A cash or card header on an unpaid invoice or debit note is no money, where LGR prints**
  (`headerIsNoMoney`, `sale-counting.ts`, read by `effectiveMethods` and `splitTotal`). ⚠ Only there: an
  org with the switch off behaves as it always did, a debit note issued in cash included, because such
  a document stays unpaid there. Sales history keeps the row's total, because it is issued revenue, and
  `meta.summary` gains `unpaid`, so total = cash + card + other + unpaid and the card foots. The digest
  skips the header. The sales register puts its open part in „По банка", never В брой or Карта (the
  operator's rule: the columns partition Общо, and „По банка" takes anything unpaid), and cash on
  delivery keeps its own column.
- **A refused `/send` cancels the draft transfers made for it** (`discardPendingTransfers`), since the
  dialog draws them up before it issues.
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
- **A number-clash re-issue prints nothing** (`stockSource.detectedBy`): its money was taken under the
  number it replaces.
- ⚠ **The doors declare their device** (FR-24.50): `/send`, `/payments` and `/receipt` the open session
  of whoever issues or pays, `PUT` and `/void` a dead receipt's, the only way they reach a device.
- **The freeze** (§2.7): a live receipt (printing, printed, unknown) makes `PUT` answer 409
  `fiscally_paid` to a changed total, a move between VAT rates, or a changed currency, and refuses
  `/void` and `attach-to-cash-sale`. Everything else stays editable. The receipt itself is immutable.
- ⚠ **`bookingOf` (fenced import) answers `none` for a receipt.** As `register`, the import would dispatch
  its lines.
- **SUPTO:** 18.1–18.3 list it under its own type, 18.5 a failed one. The invoice is in none of them.
  This is SUPTO version 2 (`config/supto.json`), and `declared` is the owner's to fill.
- ⚠ 36h ran on a fiscalized A3 on 2026-12-06, in the first receipts the till printed by #1025: three texts and
  one name's second line, each answered on a clean status, read from the frame log and not from the paper.
  The proof above has not run on a device: `isReceiptOpen`, the verdicts and `deviceTurn` were driven on the
  simulator and on the Tremol driver over a fake transport.
- ⚠ **`resetEventHandlers` removed nothing until FR-23** (Node reads the argument count, and the bus
  passed an explicit `undefined`), so a test file's listeners piled up between tests.

## A storno for every refund on a credit note (2026-11-01, FR-23 R2)

Spec: `docs/fr/FR-23-cash-invoice-receipts.md` §2.5 and §7. A credit note refunded in cash or by card,
at issue (`/send`) or later (`/payments`), prints a `payment_storno`: the same document as a
`payment_receipt`, through the same steps (`runReceiptSteps`), the other way. The credit note is the
return: it took the goods back, once, and posted it. The storno is the money going back. It links
`register.refundOf` (the credit note) and `register.storno.original*` (the receipt it cites: for an
invoice issued for a till sale, that sale's own). The door is `api/src/invoicing/lib/counter-refund.ts`.

- ⚠ **The budget lives in one place, `cash-register/refund-budget.ts`, on the cited document**
  (`register.refundClaims`: storno, rate, cents), taken in one conditional update with the check that it
  fits. Not `_id` order: a claim that writes then reads cannot know what is written after its read, so
  two pods could both pass (§7). R3's partial storno feeds it with `takeBudget`.
- ⚠ **`unknown` on a storno is held (`holdInDoubt`), never voided, never printed again.** It keeps its
  claim and hold, books nothing, holds the close (`HOLDS_THE_CLOSE`), counts nowhere (`stornoUnproved`,
  `NOT_UNPROVED_STORNO`), and a person settles it at R1's door. While one is in doubt no other refund by
  cash or card goes through on that note, even a part that fits: a device must never end up with two.
- ⚠ **What backs a refund is only what is finished and known to have printed** (`refundBacking`). A receipt
  held for a person answers 409 `receipt_in_doubt`, a sale in doubt 409 `sale_receipt_in_doubt`, and settled
  as printed each holds from then on. A till sale nobody finished comes first: one whose request died is booked
  (`finishDeadSale`), and one still running answers 409 `payment_in_progress`. The door takes the number off
  the slip for a fiscal receipt too, optionally: with none it stands as printed and its refund goes by bank. One it
  brought is held to all a sale's is, and corrected at the door until a refund's storno cites it: a storno's
  claim is in the correction's filter (`stornoCites`), and what a storno cites is read after its claim
  (`takeFromCited`). ⚠ What a leftover's close did says nothing about this document, at the driver
  (`cancelFiscalReceipt`) and, for one with no cancel, at `opening` (`verdictOfFailedPrint`).
- ⚠ **A refund at issue is for what the issue decided** (`issue.tender`, `tenderMoved`). Its claim stands until
  the storno does, as a receipt's, and moved, nothing prints (`receiptCode: 'issue_tender_moved'`). Between two
  stornos nothing holds the note, and on a retry nothing holds it at all, so `refund` asks `refundMoved` before each
  part after the first: what printed stands, and the rest does not print.
- ⚠ **A storno prints on the device that printed its receipt:** the driver names its own fiscal memory.
  With two connected in a warehouse the door asks for the receipt's by number (`connectedInWarehouse`); refused
  otherwise (`receipt_on_other_device`). One storno per receipt a refund draws on, keys `<key>#2`, `#3`, so a
  retry goes on from what printed, and both doors say how much went back (`refunded`, `stornos`).
- ⚠ **A refund that prints is capped at what the customer paid** (`refundCap`, 422 `refund_exceeds_paid`): what this
  invoice took, less what notes on it gave back by any method; for an invoice for a till sale, the invoice's own
  amount, never the sale's. A guard, not a lock: it reads before the claim, and the budget stays what is atomic. A
  bank refund takes no cap.
- ⚠ **A held storno holds its note's cash and card refunds whatever the switch says** (above the gate), and `/void`
  on a till sale's invoice answers for its notes' stornos (`freezeUnderNotes`).
- ⚠ **`bookedOnItsSession` names `payment_storno`:** the steps and the close's preview read it, and a type it does
  not name books no totals, silently. A session not `open` takes no refund: 409 `session_closing` at the door, and
  once written the storno looks again and gives way, as a sale does.
- Refusals, before anything is written: 409 `no_receipt_to_storno` (with `reason`, says refund by bank), 422
  `refund_exceeds_receipts` (with `left`, what goes through if typed: `fittingAmount`), 403
  `refund_requires_manager` (H4: `STORNO_ROLES`, this is a storno door), and all of R1's.
- ⚠ **A credit note's goods come back at what they left at, never the selling price** (#461 D4, `returnCostOf`): the
  dispatch of the invoice it corrects or of that invoice's till sale, then today's average in that warehouse, then the
  purchase price. It is `resolvedUnitCost` on the line, which stock, the layers and the valuation entry read. ⚠ `unitCost`
  stays the document's price, as on every invoice-born line, because FR-07 and the digest read their value columns off it.
  A till storno's return does the same since #467 (`returnedUnitCost`, shared): it wrote its cost into `unitCost`, so
  FR-07 showed a returned line's cost as its value, and the valuation entry read the line as saying nothing. ⚠ A
  dispatched line that consumed says its cost even at its own price (`costingMethod`; WAC keeps no allocations). And the
  digest files a customer's return under sold, as FR-07 does: by its side alone it was loaded, at its sale value.
- ⚠ **A credit note's payment is money OUT:** `createPaymentJournalEntry` posts Dr receivable / Cr cash
  on one, for a bank refund too. Before R2 it posted every outgoing document's as money in. This, the digest's and
  summary's signs and the "Refund" label are the one deliberate change where nothing prints (§2.3).
- Readers: `NOT_PAYMENT_RECEIPT` names both types, `TILL_DOCUMENT_TYPES` and `MONEY_DOCUMENT_TYPES` carry
  it, `refundGaveMoney` says when a session counts it negative. 18.2, 18.4 and 18.5 list it. SUPTO version 3.
- A Files rollback skips one (`isImmutableRegisterDocument`), and asks `freezeRefusal` of every document it would
  void: a receipt or a storno on it, printed or held, skips it too, and `force` does not get past that. No commit
  books one: nothing imported prints a refund (`printsRefund`) or has a number to cite. A fenced import books
  nothing for it (`bookingOf`).
- Mutation-tested: `integration/cash-invoice-refunds.flow.test.ts`; e2e `cash-invoice-refunds.spec.ts`.
- **R3, the till's partial storno (#363, FR-23 §8).** `POST …/storno` takes `lines: [{ lineId, quantity }]`; none is all
  that is left, so a whole storno is the request it was. `register.stornoState` gains `partial`, and a sale all of whose
  quantity has gone back ends `full`. ⚠ **One claim, one update** (`claimForStorno`): `register.stornoClaims` per line
  and R2's `refundClaims` per rate, with the checks inside it, each line as the plan read it (`asPlanRead`) and each rate
  within `fitsBudget`. A part's money is its line's running total less what the parts standing on it took (`config/pos-totals#partOfLine`,
  `storno-lines.ts`), so any number of parts, and any given back, comes to the receipt to the cent. ⚠ While one may have printed no other
  storno of that sale goes through, even of another line. ⚠ Each claim has its own age (`stornoClaims[].at`).
  `to-invoice` invoices only what is left. A refund and a part draw on one budget, either way round. A device prints
  one payment type per storno, so with no method named a part goes by one method when one still holds it
  (`refundOfPart`). A line on a storno carries its discount, whole or in part. SUPTO version 5. Tests:
  `integration/till-partial-storno.flow.test.ts`, `unit/storno-lines.test.ts`; e2e `till-partial-storno.spec.ts`.

## A sale waits for a bridge that has just dropped (#869, 2026-11-19)

- **The owner's ruling (#869, #811's point 4):** a request that reaches a fiscal device whose bridge dropped a
  moment ago waits for it, up to 5 s, then prints on the bridge that came back. Before it, a sale in that gap was
  refused (`fiscal_device_not_connected`), or, holding the printer already, failed at its first command and was
  saved without its receipt. Since desktop-v0.1.14 a bridge tries again 1 to 2 s after a drop, so a restart of LGR
  Desktop or of the server, or a network blip, leaves a gap of a few seconds.
- **`fiscal/bridge-hold.ts`**: `BRIDGE_HOLD_MS` 5 s, `BRIDGE_LOST_RECENT_MS` 60 s ("just" lost). Two halves:
  - the routing layer (`fiscal-route.ts`, before `decideFiscal`): every declared route but a GET waits while the
    device is held nowhere and was lost within the minute, until it is held HERE (a registration wakes it at once,
    `printerRegistered`) or ELSEWHERE (a live presence row, looked for every 250 ms), then routes as FR-24.50 says:
    a bridge that came back on another pod gets the request forwarded there. `deviceForWarehouse` offers a
    just-lost device when the warehouse has none held;
  - the print (`tillPrinter.operation`): an OUTERMOST operation picks its printer at its start, in its turn and
    before its first command (`printerForOperation`): the registered one when the bridge dropped and came back while
    the document waited for its turn, a wait of up to 5 s when it has just dropped HERE, else the one it holds.
- **The stamp, twice.** `handleClose` unregisters the socket's printer synchronously with `{ lost: true }`
  (`lostHereAt`, this process), and writes `FiscalDevice.bridgeLostAt` with `status: 'offline'` when no live row
  remains (any pod; node-local, `replicate` lists it under `node`). A registration clears the process's stamp.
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
  Found on 4 of a live shop's 259 till sales, each a morning's first, each `Eltrade "read status" (4Ah): Break received`:
  the driver did ask three times, but every time through the reader that had failed. LGR Desktop never had it: its Rust
  transport reads through `serialport`, which on Windows sets `fAbortOnError` off and raises no break. The till's red chip also
  opens the port again while its own tab still holds it, which used to fail with "already open".
- ⚠ **A close of ours is recorded by the socket's own close event, which Bun fires INSIDE `ws.close()`** (#1520):
  whoever needs the record written awaits `handleClose`, which gives a second caller the first one's promise. The stop
  marks each device lost, then frees its presence row, then closes. A stand-in socket fires no such event: a test of a
  close uses a real listener (`bridge-lost-at-stop.flow.test.ts`) or a stand-in that calls back inside `close()`.
  Until #1520 the stop's awaited `handleClose` found the socket already taken off the maps by the event's call and
  returned at once, and the database closed under the event's call ("Client must be connected before running
  operations"): a stop left `bridgeLostAt` unwritten unless something else kept the process a few milliseconds more.
  The same code stops a pod of lgrai.app and a shop's server. A sale that reached
  the next API, or the other pod, before its till's bridge was refused at once, or booked with no fiscal receipt where
  `requireConnectedDevice` is off. Found by the field lane of FR-20 B49 (`app-stays`).
- Not covered: a document already in print whose bridge comes back on ANOTHER pod cannot follow it, and fails as
  before (a request cannot move once it has written). FR-24.50 forwards everything that has not started.
- `fiscal-bridge.ts` was at its FR-32.26 line ceiling: FR-24.45's server-held TCP devices moved, unchanged, to
  `websocket/fiscal-server-holds.ts` (1 100 → 1 083 lines).
- Tests: `integration/bridge-hold.flow.test.ts` (14): the routing layer through the device controller (back here,
  back on another pod, never back: the route's own answer after 5 s, lost long ago, a GET), the hub's stamp and a
  revocation's none, a command in flight never sent through the next bridge, and three till sales on the Eltrade
  simulator (one arriving in the gap, one that waited for its turn across a drop and a return, one dropped mid-print).

## A credit note on an imported invoice refunds in cash or by card, by a storno of the other system's receipt (2026-12-15, #1248)

regal-pz's invoices imported from PlusMinus are paid at the counter, and PlusMinus printed their receipts on the
shop's Eltrade device. A credit note on one could be refunded only by bank: LGR had no receipt of its own to storno,
and the refund was refused (`no_receipt_to_storno`, reason `imported` since #1247, in `docs/history/invoicing.md`). The
owner, 2026-12-15: "yes, build that". FR-23 §2.5 now says so.

- **The cashier brings the receipt off the slip.** On that refusal the credit note's form and the refund dialog offer
  „Въведи бона" (`bringsForeignReceipt`, `BringReceiptDialog.vue`) to whoever holds `cash-sales.storno`. Its dialog
  asks for the УНП, the receipt number, the date and the time, and opens on a receipt brought before, to correct it,
  or else on a УНП found in the invoice's notes (`unpInNotes`) and the invoice's date. Its button saves, then issues
  the note or records the refund again.
- **`POST /org/:orgId/invoices/:id/foreign-receipt`** (`foreign-receipt.controller.ts`, under `cash-sales.storno`, the
  permission a refund at the counter already needs) checks them and stores them on the invoice as
  `register.foreignReceipt` (`unp`, `receiptNumber`, `printedAt`, `deviceId`, `broughtBy`, `broughtAt`). The trail
  records `foreign_receipt`. It reaches no device: the refund itself goes through `/send` or `/payments` on the note,
  as every refund does.
- **The storno** (`services/biz/cash-register/foreign-receipt.ts`): `refundBacking` counts the invoice itself as the
  receipt brought (`broughtReceipt`), so the machinery is a receipt's, unchanged. Its budget is the invoice's money
  per VAT rate, claimed in the invoice's `register.refundClaims`, so a second note sees what the first took. The storno
  cites the brought УНП, number and moment, and prints only on the device the УНП names (else
  `receipt_on_other_device`).
- **Which invoices**: an outgoing invoice imported from another system (`statusHistory[0].reason === 'ocr_import'`, read
  by `isImportedDocument`, now in `imported-document.ts`), paid in full in cash or by card at the counter, and not
  voided. Otherwise 422 `foreign_receipt_refused` with reason `not_imported` (its refund cites LGR's own receipt) or
  `not_at_counter` (refund it by bank). A partial counter payment is still refunded by bank: nothing proves what its
  receipt printed rate by rate.
- **What is cited**: a УНП in the fiscal form (`ED338085-1111-0082884`, upper-cased), the number's digits, and a date
  and time read in Bulgarian time that are a real moment and not in the future (else `unp`, `number`, `date`). The
  УНП's first part must be one of the org's fiscal devices (else `device`, which names the number to add). regal-pz's
  PlusMinus receipts carry `ED338085`, the shop's online Eltrade device.
- **Refunded once**: a receipt belongs to one invoice. The same УНП, or the same device's number within 31 days, is 409
  `taken`, which names the invoice that cites it.
- **Corrections** until a storno cites it, then 409 `foreign_receipt_cited`. One that lands between a storno's claim
  and its print is refused, 409 `foreign_receipt_changed`: the claim is given back, nothing prints, and the next press
  cites the receipt as it stands.
- **Frozen once cited**: the invoice stands as a fiscally paid one (`freezeRefusal`: `fiscally_paid`, `foreign: true`).
  Its total no longer changes, and it is neither voided nor rolled back.
- The refusals have their words in the four languages (`FOREIGN_RECEIPT_KEYS` and `foreignReceiptRefusalKey` in
  `receipt-refusal.ts`; `cashRegister.receipt.foreignReceiptChanged`).
- On prod, read for the pull request on 2026-12-15: only 7 of regal-pz's 916 imported counter invoices carry „УНП:"
  in their notes, so the cashier will mostly type it off the slip.
- Tests: `integration/cash-invoice-foreign-receipt.flow.test.ts` (new: every refusal, the input ones too; the storno on
  the named device, in cash at issue and by card later; the budget per rate across two notes; `taken`; a correction;
  the freeze; the claim given back on a moved citation), `unit/receipt-lines.test.ts` (the refusal helpers,
  `unpInNotes`, the keys in all four languages).
- The code: PR #1259.

## A shop that prints its Z on the device closes its session without one (2026-12-15, #1266)

regal-sf's cashiers could not close their till session: „Няма връзка с фискалното устройство. Денят НЕ е приключен.
(Fiscal device … is not connected)". The org's printer gate is off. Its warehouse keeps one active device row, a
non-fiscalized Tremol T20 that a till held for about 15 minutes on 12-13 and never since. The shop prints its Z on
the device itself, which is not connected to LGR (owner, 2026-12-15: "they print z-report directly from the fiscal
device, which is not connected with LGR. no need for z-report"). The close took the warehouse's device whatever its
state (`resolveFiscalDeviceForClose`, FR-09 above) and ran the Z on it. The gate was read only by the sale path, so
only a manager's „Приключване без фискален отчет" got a session closed (POS-2026-000003).

- **The close reads the gate** (`cash-register-till.ts#zIsTheDevices`, beside `tillSettings`). Gate off and nothing
  holding the device: no Z, the session closes as `skipped` for its cashier too, nothing is sent to the device, and
  the session report is kept for a reprint, not printed. A device another pod holds has the close forwarded there
  (FR-24.50), so in the handler "not held here" means held by nobody.
- **The dialog says so first.** The close preview carries `zOnDevice`, and `CloseSessionDialog.vue` shows „Фискалното
  устройство не е свързано с LGR: касата се приключва без Z-отчет от LGR. Отпечатайте Z-отчета на самото
  устройство." It hides the manager's bypass and the note that text receipts are not on the Z. The answer carries
  `zOnDevice` too, and the result says to print the Z on the device. Both keys are in all four languages.
- **Nothing else moves.** A held device still runs its Z with the gate off. With the gate on (unset reads on), a device
  nobody holds is still 503 `fiscal_error`, `away`.
- `pos.controller.ts` keeps its length (1136, `LARGE_FILES`): the rule lives in the till's library.
- Proved on prod with the code that runs (`v20261215-ac8472e5c4a4`): regal-sf's device closes without a Z, and
  regal-pz's two Eltrade A3 keep theirs (gate on).
- Tests: `integration/pos-close.flow.test.ts` gets three new cases (the cashier's close with the gate off and the
  device away, the same close with the gate on, a held device with the gate off). The code: PR #1267.

## A till's bridge through its organisation's move to the cloud and back (#1222, 2026-12-15)

- **Seen** on the lab's linked shop at Full (`move-roundtrip`, with the paired till): after the organisation moved
  from its master to the cloud and back, the till's bridge printed through the master's hub but was never told
  `fiscal:bridge:registered`. Its link stayed `opening`, its last line the move's failed credential.
- **Three mends, merged together once a lab run passed:**
  1. **The hub routes a bridge only where its organisation is written, and answers every bridge it routes.** The
     bridge had registered while the organisation was freezing for its move out: the hub routed its printer and
     claimed its presence row, the home guard then refused the device's status write, nothing caught it, and the
     bridge was never answered. A registration now asks `offHome` (`websocket/fiscal-bridge-device.ts`) before the
     device lookup, the presence row and the routing, and is refused with `org_home_elsewhere`, which a bridge tries
     again. Once routed, `markOnline` answers it whatever the status write does: a home that left in between takes
     the routing back (`withdraw`), any other failure is logged. A device row is written in its org (`writeDevice`).
  2. **A desktop's heartbeat while its organisation moves is answered from a read** (`websocket/desktop.ts`,
     `heartbeatRow`). The first heartbeat after the freeze wrote the desktop's row by its id, the home guard refused
     it, and the socket handler let the rejection go: the API process ended at every move out, every socket with
     it. The handler now catches what fails, and the desktop row's writes name its org.
  3. **The hub lets go when an organisation leaves** (the owner's ruling, "Hub lets go"). With the first two nothing
     crashed, but the bridge held the master's hub through the organisation's whole stay on the cloud. Each presence
     tick (5 s) first runs `letGoOffHome`: every held bridge of an org not written here, frozen for a move or living
     on another server, is refused with `org_home_elsewhere` and closed, its presence row released, and is refused
     on each try until the org is home again; then it registers and is told so. Never cut: a bridge with a command
     out, or whose device's turn is taken (`fiscal/device-turn.ts#deviceTurnTaken`, a document between two of its
     commands), leaves the routing at once and goes on the first tick after it ends. In time: the freeze forgets
     the cached home, and the org leaves no sooner than `DRAIN_AFTER_MS` (20 s) after it, so nothing new reaches a
     bridge of the org once it lives elsewhere.
- **Proved on the lab:** a test build 0.1.17 of the three mends, the moves group with the till (run `n4ddry`): every
  check as in the run before the third mend, and `move-roundtrip` PASS: "its printer registered with its master's
  hub again (… 5 registrations and 13 losses of the hub, 4 and 7 before the move), and it printed a sale without
  being paired again". The master's API log, one process at a time and no crash: frozen 19:22:27, the bridge let go
  19:22:32, refused at each try, the org on the cloud 19:22:57, home again 19:23:47, registered 19:24:07; the second
  round trip the same (frozen 19:25:07, let go 19:25:12).
- **Before the merge, no refused write cuts a command, and each rule is pinned by a test:**
  - **A registration follows the tick's rule.** A registration wakes the prints waiting for its device (#869), and
    one could send its first command before the status write was refused; the refusal then closed the bridge at
    once, under the command, which could leave a receipt open on the device or printed with no record. Now the
    registration lets the bridge go by `letGo`, the tick's own rule: out of the routing at once, told nothing while
    its command is out (a till closes its socket on any `fiscal:bridge:error`), let go on the first tick after. The
    order stays route, then write: a status written first would leave a socket that closed during the write routed.
  - **A bridge out of the routing whose org is home again first is routed again** with its printer
    (`unregisterPrinter` returns the printer it took out), instead of staying out until the till registered again.
  - **The tick survives:** what fails in the letting go (a home that cannot be read) is logged, and the heartbeat of
    every bridge still runs; one failed read skipped them all.
  - **No socket is left authenticated and unanswered:** whatever fails in a registration is answered
    `registration_failed`, which a bridge tries again, and the socket closed (`registrationFailed`).
  - **A desktop row a move's import has not put back yet is no revocation.** A take-over replaces the org's copy on
    the master, its desktops' rows with it (`replaceOldCopy`: `discardOrg`, then `importCopy`), and a till's retry
    in between was told `desktop_revoked`, final for its bridge. While the org is not written here and the row is
    missing, the bridge is told `org_home_elsewhere` (`goneWhileAway`); a row that says revoked is still revoked.
  - **A till that authenticates while its org is freezing is answered from the row just read**, not closed.
  - **Every socket handler catches:** the uplink's message and close and the tasks socket's message voided their
    promise, and the tasks socket rethrows what is not a session check; `unit/socket-handlers-catch.test.ts`.
  - **Proved on the lab again:** a test build 0.1.17 with all of it, the moves group with the till (run `n6a`):
    every check as in `n4ddry`, and `move-roundtrip` PASS with the same line. The master's API log: one process at
    a time, each ended by its own stop and none by a crash; frozen 21:01:23, the bridge let go 21:01:28, refused at
    each try, the org on the cloud 21:01:53, registered 21:03:03; the second round trip the same (frozen 21:03:53,
    let go 21:03:58, registered 21:05:00).
- **A move back never revokes a till, and the bridge's last races are closed** (a second reading of the mends):
  - **The desktop socket follows `goneWhileAway` too.** In the gap of a move back's import (`discardOrg`, then
    `importCopy`, the org frozen on the master) a till's heartbeat found no desktop row and was answered
    `desktop:revoked`: the shell stops its bridge and deletes its key, and an admin must enrol the till again, with a
    new code. The gap is as long as the import and the heartbeat comes every 30 s, so for a real shop it is likely.
    While the org is not written here and the row is missing, the heartbeat is now acknowledged: nothing is written,
    the link stays up, and the next heartbeat asks again; `desktop:error` would have shown "Signed out" and waited a
    minute, as the shell takes every `desktop:error` as a refused credential. The sign in, which has no row to answer
    from, is told `org_home_elsewhere`, which the shell tries again with its key kept, never `desktop_revoked`. A row
    that says revoked revokes, and a row missing where the org is written is gone, as before.
  - **A bridge never told it is registered is never routed again.** A tick during the registration's status write
    took the bridge as told and kept its printer; the registration's own let go returned early, and an org home
    again before the woken print ended routed a bridge that never heard `fiscal:bridge:registered`, #1222's own
    symptom. The registration's let go now clears what the tick kept (`letGo`, one line): the printer kept for
    `routeAgain` stays the one record of a bridge told, with no second record to keep in step.
  - **Still open, roomler/lgr#1308: a document already queued for the device's turn prints through the bridge
    leaving.** The hub takes a busy bridge out of the routing as no loss, its socket still open, and
    `printerForOperation` hands the queued document the printer it held. A sale is stopped by its own first write,
    which the guard refuses; a document with no write before its print still goes out. Failing the operation before
    anything is sent (`FiscalNotConnectedError` when the registry holds none) was tried and taken back: that error
    comes before the operation's own function, outside its failure handling, and a takeover mid-queue on two pods
    answered 500 instead of 503 (`two-node/two-pods-roll.test.ts`). A printer that fails its first command as
    `not_connected` would keep it inside.
  - **The socket-handler test reads each handler whole**, over every line it spans, and fails a `void` or a call of
    a function that returns a promise without `.catch` (`unit/socket-handlers-catch.test.ts`); it read one line at a
    time and looked only for `void`.
  - The desktop socket's sign in and close write its row in its org, now pinned by a test.
  - **Proved on the lab again:** a test build 0.1.17 of this round, built before the print's half was taken back,
    the moves group with the till (run `n7a`): every check as in `n6a`, and `move-roundtrip` PASS: "its printer
    registered with its master's hub again (… 4 registrations and 12 losses of the hub, 3 and 6 before the move),
    and it printed a sale without being paired again". The master's API log: six processes one at a time, each
    ended by its own stop, none by a crash; frozen 22:46:51, the bridge let go 22:46:56, the org on the cloud
    22:47:21, registered 22:48:31; the second round trip frozen 22:49:31, let go 22:49:36, registered 22:51:38. No
    revocation in the shell's, the master's or the cloud's log. No heartbeat fell in an import's gap there: a lab
    org imports in moments, so the tests are what pin the gap.
- **No race with the import revokes a till** (a third reading of the mends):
  - **`goneWhileAway` reads the row once, after the home, and a row active now is tried again**, here or not. The
    import could put the row back between the caller's read and the check: a heartbeat that had found no row, its
    org frozen, then found the row and was answered `desktop:revoked`; the bridge was told `desktop_revoked`, final
    for it; an org home again by then did the same. Only a row that says revoked, or a row missing where the org is
    written, revokes. Pinned by a first read stubbed to find nothing, for the heartbeat and the bridge.
  - **The socket-handler test counts only a catch that logs**: an arrow whose whole body is one `logger.error` or
    `logger.warn`. Any `.catch(` passed, a rethrowing one too, which lets the rejection go again; one rule binds
    every socket endpoint, a new one with it, where driving each handler would pin only those written today.
  - Pinned too: `letGo` never takes the printer of the bridge that replaced its socket (`hub.holds`), and the row's
    check reads the row in the token's org only.
- `fiscal-bridge.ts` stays under its FR-32.26 ceiling (1 063 of 1 083 lines): the registration is a function of its
  own, and what the mends add lives in `fiscal-bridge-device.ts`, the device probe with it.
- Tests: `integration/fiscal-bridge-home.flow.test.ts` (21: a registration refused while freezing and answered once
  home again, a status write that fails after the routing, a home that left before it; let go within one tick of a
  freeze and once on the cloud, a bridge with a command out and one printing a document let go only after it; a
  print the registration woke goes on whole through a refused write; a frozen org whose device row is missing, and
  one whose desktop row is, and a desktop row missing where the org is written; a registration that fails; a device
  row written only in its org; a desktop row found again by the check, frozen and home, tried again; a let go of a
  replaced socket that keeps the new bridge's printer; a bridge never told it is registered, with and without a tick
  during its status write, not routed again; routed again once home, through two ticks away, and out of the routing at the next move;
  the tick through a failed read), `integration/desktop-ws-home.flow.test.ts`
  (15: the heartbeat while the org moves, a revoked desktop, the heartbeat once home again, an authentication while
  freezing, the heartbeat's row in its org, the sign in's and the close's writes in its org, the message handler's
  catch; a row missing while frozen at the heartbeat and the sign in, one missing where the org is written, a
  revoked row at the sign in; a row found again by the check, frozen and home, acknowledged; a token whose org is not
  its row's revoked), `unit/socket-handlers-catch.test.ts` (3: a catch that does not log is found).

## A till session somebody forgot closes by itself, and a Z its device missed prints when it is back (2026-12-17, #1349)

The owner answered FR-20's question 8 (a shop closes at night, its sessions every evening) and then ruled the
automatic close: an org setting, the close at a time of the org's day, and where the fiscal device is not online the
close without its Z, which prints when the device is back. People still close their own sessions; this is the
fallback for one they forgot. It matters beyond the till: a session `open` or `closing_control` keeps an on-prem
master's nightly update gate shut (`packages/server/src/updates.rs#gate`). Spec: FR-9.11 and FR-9.12 in
[`docs/fr/FR-09-pos-end-of-day-close.md`](../fr/FR-09-pos-end-of-day-close.md).

- `settings.cashRegister.autoClose` (`enabled`, `time`), on Settings → Organization → Cash register. The scheduler
  `session-auto-close` (`every-pod`, 5 min) closes on the org's home the sessions opened before the org's latest
  closing moment, through the person's close, moved whole out of `pos.controller.ts` into `invoicing/lib/session-close.ts#closeSession`. Nothing is counted, the system is
  the actor (`auto_close`, `z_owed`), and POS Sessions marks the session „Closed by itself" and „Z-report owed".
- An owed Z (`fiscalStatus: 'owed'`, `zOwed`) prints first in the device's next turn, on its reconnect, before the
  next sale at any door that prints, or by a manager's press; its answer lands on the session as a close's does.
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
  device report answer 409 `z_owed`. Every door that prints asks first (`printOwedZOfWarehouse`: `assertSaleMayOpen` at
  the sale, the back-office sale, the counter receipt and refund; `stornoDoor` for both storno routes), so a document is
  refused before it is written or claimed. A storno and a receipt that print draw their number, and a storno its УНП,
  in the turn after the owed Z (`numberInTurn`): one that gives way spends none.
- ⚠ **An owed Z is never printed twice**: what the device said before it (registers, counter) is on the attempt, and a
  lost answer is judged by `judgeLostZ`. A device that cannot say leaves it `unknown`, and only a manager's word in POS
  Sessions settles it. A dropped bridge mid-Z is NOT `not_connected` for this (`zMayHavePrinted`): it may have run.

A fresh review of the pull request (2026-12-18) found what could still print a Z twice, and it was mended before the
merge: an automatic close passed `'system'` as the posting job's `userId`, an ObjectId, so in an org that posts the
session's entry the close's transaction threw after the Z, the session went back to `open`, and each pass printed
another Z; a session reopened after an interrupted close was closed by the next pass. The coordinator ruled the
closing time a window of six hours. A manager now records an owed Z printed on the device by hand, or owed on a device
since deactivated (`settled`); a driver with no reads (Datecs, Tremol) leaves a cut-off attempt `unknown` at once; a
Tremol NAK is a Z that did not run; and the refusal reaches the cashier in four languages by its code.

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
  process's first two minutes (`awayTooRecently`, asked again inside `closeSession`).
- ⚠ **A refusal of an owed Z is `z_owed` with a `reason` and `sessions`** (`ZOwedError.refusal`); the screens map it
  (`receiptRefusalKey`), never its English. Inside a turn it is still `device_busy`; the sale, the storno and the payment
  receipt refuse it (`printInTurn` `refuseOwedZ`, `printReceiptStep`), removing the document nobody started, and a
  device report or a session report's reprint says `z_owed` (`fiscal/device-command.ts#onDevice`,
  `printSessionReport`'s `zOwed`), never "busy with another document"; its page says it by the code (`zOwedMessage`).

A second fresh review (2026-12-18) found more before the merge: a storno refused for an owed Z inside its turn was voided
with its number and УНП spent and answered in English, and no storno door looked first; an automatic close whose Z lost
its answer and whose record then failed went back `open` owing nothing, for the next pass to Z again; a failed close an
older release left was closed by the pass; and the automatic close's own dead close stayed `closing_control` until
somebody pressed, keeping a master's update gate shut.

- ⚠ **An automatic close's Z that got no answer is a Z that may have printed** (`zOwed.attemptedAt`): when its close
  cannot be recorded, the session is `zInDoubtAt` and a person's, never put back plainly with `release()`.
- ⚠ **A failed close is a person's unless this release marked its Z as never run**: the pass skips an open session with
  `fiscalStatus: 'failed'` unless `zNotRun.error` is its `fiscalError` (a clear refusal of a person's close). What an
  older release left says nothing, and a plain `release()` after a Z that printed left no trace at all: that history
  cannot be told apart, the same risk as a person pressing Close on it.
- ⚠ **The automatic close's own dead close goes back by itself** (`autoCloseClaimedAt` on its claim): past the lease the
  pass reopens it `zInDoubtAt`, and the first person to press Close is told (`closeInterruptedUntold`). A person's dead
  close is still reopened only by a press: put back silently, their next press ran a Z unwarned.


A third fresh review (2026-12-18) found the last ways to a second Z: the pass claimed a session on `status: 'open'` alone,
from a list read minutes before, so one a person's close had put back in doubt meanwhile was closed with another Z; the Z
was owed on the warehouse's first device, not the one the session printed on; the device page's Z on a device that owed
one printed the owed Z, then an empty second; a long turn with an owed Z first lapsed the close's lease; an Eltrade Z
refused for no paper was read as never run; and a counter that did not move was read as "not printed".

- **The claim carries the read's filter** (`autoClosable`): the pass's list is stale by its claim.
- **The session's device, or a person's** (`autoCloseDevice`, `device_ambiguous`; since #1646 the device of its sales, when the other holds only stornos).
- **Only a sale can spend a CS number** (it draws it before its turn); a keyless storno now waits under a placeholder
  and draws in its turn. No УНП is ever spent.
- **A paper or printer state in a Z's refusal, or a counter that did not move, is `unknown`**, for a manager.

The fourth fresh review (2026-12-18) held at the merge (#1360, `f42468193`), the automatic close off in every org; its
follow-ups landed before any org turned it on: an owed Z on D1 refused the sales, refunds and stornos of the till on D2;
a device that answered and refused the Z (locked, not fiscalized) owed it, where the owner's ruling covered only a
device not online; the presence read before the claim was not read again before owing; the owed session's stored report
had no Z number; a close whose lease another press took answered "already being closed" over an open session; and the
write after an automatic close's Z got no answer could land on a session a person held.

- ⚠ **Only the owed Z of the device the document prints on refuses it** (its
  `printer.deviceId`): asked of every device of the warehouse, a Z owed (or `unknown`) on D1 stopped the till on D2.
- ⚠ **A Z is owed only on a device that is not online** (the owner's ruling, fourth review): nothing holds it, or it went
  before the Z was sent (`not_connected`), or it gave no answer (may have printed). A device that answers and refuses the
  Z (locked, not fiscalized, a Tremol NAK; not busy, not `zRefusedMidPrint`) leaves the session open as a person's close
  does: `fiscalStatus: 'failed'` with no `zNotRun` (no pass tries it again), `autoCloseLeft` (`device_refused`) for POS
  Sessions, `auto_close_left` on the trail, and the till keeps selling.
- ⚠ **The device's presence is read again before a close owes a Z it has not yet tried** (`!zOwed.attemptedAt`;
  `deviceHeldNow`, every pod's rows): a bridge that registered on another pod since the pass looked holds the device, and
  the session waits for the next pass; a read that fails is a wait too (`presence_unread`, fifth review). This narrows
  the window between pods; it does not close it: a bridge registering between that read and the commit is still owed a
  Z, which then prints first in its next turn.
- ⚠ **A close that lost its hold says so** (`close_taken_over`, en/bg/de/mk): its lease lapsed while it waited for the
  device, and another press put the session back or took it. Never "already being closed" over an open session. What a
  close writes after it lost its hold is only a Z's answer that printed (`Z_NOT_RECORDED`), whoever holds it now; an
  automatic close's Z that got no answer marks the session only while that close still holds it (`holdsIt`, with its
  `autoCloseClaimedAt`).
- ⚠ **`judgeLostZ` reads what a person on the keypad can change** (fourth review, no guard): registers refilled by hand
  (a service-in) after a Z that printed read "not printed", and the owed Z prints a second, empty Z, which the session
  keeps as its own; after a card-only day (registers at 0) a receipt printed by hand on the keypad moves the counter, and
  a Z that did not print reads "printed", so the day's totals land in the next Z. While a session's Z is owed nobody
  prints on its device by hand. A manager who sees either compares the device's last Z (its number and time, the
  journal) with the session: two Zs need nothing more; a day with no Z of its own gets one printed now from the device
  page, before the next sale.

The fifth fresh review (2026-12-18, #1377) found nothing that blocks, and these were mended before any org turned the
close on: a close that only waited (the presence re-read, a busy device, a bridge just lost, an owed Z) released the
session without the `zNotRun` its claim found, so a session a person's refused close had left to the pass was skipped
by every later pass, with no chip; an owed Z that printed between the close's commit and its report's write left the
report without its number; a device id that is no ObjectId threw a cast error at a door (a 500); a failed presence
re-read left the session `closing_control`, to be reopened in doubt with no Z sent; and `bad_input`, `unsupported`
and a Tremol NAK were said as "the device refused" (now `z_not_run`, still a person's).

- ⚠ **A close that only waits puts the session back as its claim found it** (`release()` with no failure): `zNotRun`
  and the failure it names stay.

## A read that reaches a fiscal device writes nothing of its own (2026-12-21, #1481)

Found while mending #1478: two GETs that reach a device wrote inside the read. `GET …/fiscal/device/:id/payment-names`
(and any read through the counted printer) logged "[home] a read-only route wrote … → FiscalDevice.updateOne":
`noteAnswered`'s `lastCommunicationAt`. `GET …/fiscal/device/:id/status` wrote `status` and `lastCommunicationAt`
through its own `updateInOrg`, awaited, so off the org's home the read itself failed (a 500), and neither route was in
`GET_WRITERS`.

- **Both are the device's reach, not the reader's write**, so both run in `outsideRequest`
  (`db/home/request-context.ts`, added identically to #1478's): `noteAnswered`'s write (not awaited, its own `.catch`)
  and the status read's, now `device-reach.ts#noteDeviceState` (awaited, so the row is current when the page reads it
  again, never thrown). `GET_WRITERS` was the other way; the rule file prefers fewer of them, and the reader writes
  nothing it owns.
- **Each write names its org**: `noteAnswered` knew only the device's id and wrote `{ _id }`, which the home guard
  resolved from the data once some org was away. It now reads the device's org once (cached, its own time limit) and
  writes `{ _id, orgId }`.
- **Off the org's home** the write guard refuses it, and that is said at debug: the read answers.
- Tests: `integration/reads-that-write-device.flow.test.ts` (each GET records no write and keeps the reach at home, both
  answer off home and write nothing, the reach write names its org, `noteAnswered` writes outside the request).

## A sale written and never sent to the printer (2026-12-23, #1553)

Found by the review of #1549, on the simulator: the API's process ends between writing a till sale and its first command.
Nobody saw it in production. The retry with the same key took the sale's lease before it looked for a printer, so one that
came back sooner than the bridge ended the sale for good: 200, `unknown`, and no later retry printed. Under a till's
update it became `failed` the same way. The close wrote `unknown` ("check whether the receipt printed") over a sale that
nothing was ever sent of, and its storno waited for a person to look at a device that had never heard of it.

- ⚠ **A sale nothing was sent of is proved not printed** (#1553, `unsent-sale.ts#neverSent`: `pending` with no
  `fiscal.attemptedAt`). The retry asks the door a new sale asks (`assertPrinterConnected`, the update's mark with it),
  then takes the lease; refused, 409 and the sale is as it was. A turn that does not come after that gives the lease back.
- ⚠ That 409 is `idempotency_in_progress` (`reason: receipt_not_sent`): a till drops its key on any other
  code, a page served before this change too. The till says it in its own words (`cashRegister.receipt.notSentYet`).
- A lease given back could be overwritten by `keepLease`'s own first renewal, still on its way: what stops it now answers
  once that has landed.
- An org that sells with no printer is not held: there the retry ends the sale `failed`, its money booked, and the till
  goes on.
- A payment's receipt and a storno need none of it: with nothing sent they are voided and what they held goes back, so
  the next press makes a new one.
- Tests: `integration/unsent-sale.flow.test.ts`.

### Part B: its receipt printed later, and who is told (2026-12-23, #1553)

- **Printed later** (`services/biz/cash-register/print-later.ts`, the door in `api/src/invoicing/lib/print-later.ts`): the
  cashier for a sale of their own open session, anybody else with `cash-sales.settle`. Ruled: only while the sale's own
  session is open. Four sales of regal-pz (9, 15 and 21 December, `failed`, no `attemptedAt`, sessions closed) get no button.
- A `pending` one resumes as its keyed retry does, with `kept`: an owed Z, a session that began to close or a number that
  cannot be drawn leaves it `pending`, where a retry with a basket removes it. A finished `failed` one is claimed inside the
  device's turn (`pending`, a lease), so two presses print one receipt; what stops it before its first command puts it back.
- It prints on the sale's own device only, never "without a printer" whatever the org's switch, and the УНП and the receipt
  name who sold. The audit entry `print_receipt` names who pressed.
- ⚠ **One run prints a document: the one whose write of `attemptedAt` lands** (#1553, `unsent-sale.ts#beginPrint`): only while
  it is `pending` with the attempt that run read; null means send nothing. A new path that prints begins with it. A run that
  lost its lease writes neither `failed` nor a УНП over `printed` (`setRegister`, `notOverPrinted`).
- ⚠ **A later print holds a lease on a finished sale** (`hot-path-key.ts#holdLease`): while it lives no second print claims the
  sale, and a storno is refused (409 `sale_receipt_printing`). Lapsed with no `attemptedAt`, the close, the storno and
  the refund door end the sale `failed` (`endUnsentPrints`); with `attemptedAt` it is a person's, and nothing ends it.
- ⚠ **A storno claims its sale only in the print state it was decided from** (`asItWasRead`), and one that lost to a print stops
  (`assertNotPrintedSince`): going round again with the old decision, a part was refunded with nothing on the device (#281).
- What a refused press says is by its `why`: the printer (away, busy, its till updating), the sale still finishing, another print
  of it at work, a number that could not be drawn, a seller with no operator code. The trail says `print_receipt` only of a
  receipt that printed, and `print_receipt_attempt` of any other.
- **Cash Register Sales** says "no receipt, nothing was sent", not "in doubt" (`fiscal.notSent`, `fiscal.printableBy`), and
  no `~pending:` as a number. **The close** offers the print and looks again. **The till** gets such sales with its list of
  sessions (`?unsent=true`), so a page load asks nothing more; only while one may still be running does it look again,
  every 10 s. **The digest** has a section `receipts`: sales without a receipt, and apart from them those in doubt; it is
  absent on a day with neither, and has no switch.
- From the review of part A: the settle door refuses "printed" for a sale nothing was sent of (409 `sale_never_sent`), and the
  question on leaving the till says that the sale is recorded and where its receipt still prints.
- Tests: `integration/print-later.flow.test.ts`, `print-later-claims.flow.test.ts`, `daily-digest.flow.test.ts`, `e2e/tests/print-later.spec.ts`.

### What #1553 left over (2026-12-23, #1566)

Found by the review of #1557, on the simulator. Nobody saw it in production.

- ⚠ **A document still `pending` after its print step is another run's** (#1566, `unsent-sale.ts#assertDecided`): it answers 409
  `idempotency_in_progress` and books, voids and gives back nothing; that run does, and the same press gets it. Before, the
  run that lost `beginPrint` went on and booked the document while the other printed it.
- A run whose turn on the device never came, or whose device did not say how it prints, ended the document as `failed` though
  another run had begun it: a storno was voided and its sale given back, a payment's money let go. Those writes now carry
  `sameAttempt`, and an attempt that appears between a run's read and the device's answer is not judged by it (`takenSince`, since #1608 `assertOurs`).
  A slip's storno begins with `beginPrint` too.
- The refund door ends a later print that died before its first command (`endUnsentPrintOf`), and waits for one at work (409
  `payment_in_progress`). An invoice's till sale with no receipt (`failed`, `none`) is refused with `sale_no_receipt`, not
  `none`, which spoke of sales from before LGR printed. A slip that may have printed answers `other_kind`.
- Of a sale whose receipt is `unknown` the screens no longer say "not printed": `saleReceiptMessage` says that it is not known,
  to look at the paper and to settle it on its page (a slip has no settle door, so only the paper is named). One that printed
  with a warning says that it printed.
- A sale's retry under a till's update keeps `waits`, and so does its receipt printed later: the screens then name who can
  release the printer (`notSentTillWaits`, `printTillWaits`).
- A second storno of a sale whose first is not finished answers 409 `storno_in_progress`, not 400 "already cancelled": the first
  may still fail and give the sale back. A storno from before `completedAt` has no lease either, and still answers the 400.
- The till says "recorded, without a receipt" only on `reason: receipt_not_sent`. A sale answered 503 `fiscal_holder_unreachable`
  may be recorded, and is said so. Any other `idempotency_in_progress` has words of its own (`stillAtWork`): the same press is safe.
- `cash-register-till.ts` was at its 1000 lines: the slip's text is in `cash-register-slip.ts`.
- Tests: `integration/print-taken-by-another.flow.test.ts`, with one test for each of five rules of #1553 that could be taken
  out with every test green.

### A receipt a person printed on the device by hand (2026-12-23, #1583)

LGR could not print a sale's receipt, and the shop printed one on the device itself. Nothing on the page could say so: the
settle door takes a receipt nothing can prove, and this one is proved not printed by LGR. The sale read "no receipt" for ever.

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
- The page offers it beside "Print the receipt", and on a sale whose print was tried and failed, to whoever may settle
  (`cash-sales.settle`). It asks for the number, the date and the time on the slip, and asks once more before it writes. The
  number may wait: the page says that the sale cannot be stornoed without it. The device is asked only to check a number, and
  one that is silent behind its bridge is as one that is not here: the number waits. The dialog names the device whose slip it
  must be, and its last button takes no press for half a second after it appears or comes to say something else.
- A credit note waiting on the sale's invoice does not stand in the way: the note's refund prints a storno that cites the slip.
- What was known before is on the trail under a name of its own, `receipt_by_hand`, with why LGR's print failed. The page, the
  list and the daily report say "printed by hand" and never "printed" alone.
- A sale LGR printed whose device gave no number takes one at the same door. Until now only a payment's receipt did.
- Two people, a print later and a storno at the same moment: one goes through, the others read why (`receipt_not_by_hand`).
- Tests: `integration/printed-by-hand.flow.test.ts`, `e2e/tests/printed-by-hand.spec.ts`.

### A run that wakes late judges its own attempt only (2026-12-23, #1592)

What #1566 left: four writes that ended a document without asking whose attempt it holds. Found by review, on the simulator.

- ⚠ **What ends a document as `failed`, `unknown` or held carries the attempt that run made or read** (#1592, `endFailed`,
  `holdInDoubt`): a print that threw judges the document `beginPrint` gave it, never the one it read before. Without it a run that
  woke late ended another run's print as `failed`, which a person may then print again. A write of the whole `fiscal` block
  asks for the state too, because `notOverPrinted` sees only its fields.
- Tests: `integration/print-taken-by-another.flow.test.ts`, one for each of the writes, two attempts on one document.

### A run that stands still before its own attempt (2026-12-24, #1608)

What #1592 left: a run that stopped before `beginPrint` (its process stood still past its lease) read the document again when it
woke, with another run's attempt on it, and took that one for its own. Proved with two processes on one database and one
simulated device: 38 of the 87 cases of the first list were wrong before.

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
- Whoever loses answers 409 `idempotency_in_progress`, also where the other run is done: the same press then gets the document.
- The number of a sale (УНП) and the way it prints are written only over the attempt the run read.
- A document held for a person is only ever one that nobody decided: `holdInDoubt` asks for `pending` or `unknown`.
- A number corrected while the device is silent, or not here, answers `receipt_number_unchecked`, as its first entry does.
- A storno settled after its session closed is on its own record and in no session's total: a closed session is never changed.
- An older version's storno settled as not printed had brought its goods back: its return is reversed (`storno-goods.ts`). Sold since,
  they cannot be, and the storno says so (`register.stockError`).
- Left as it was then, until #1617 (below): when nobody touched a document while its run stood still, it took the counter's word, another
  till's too. A turn is one process's.
- Tests: `integration/till-woken-run.flow.test.ts` (what a run may say when it wakes) and `integration/till-two-processes.flow.test.ts` (`helpers/second-till.ts` starts the second process and stops it at a named
  place), and two of #1592's guards that had none, in `integration/print-taken-by-another.flow.test.ts`.

### What gives way, and what a person says did not print (2026-12-24, #1617)

What #1608's reviews left. A person's "not printed" could void a document its first run had found printed a moment before; a till
storno gave its sale back before it was ended; and one that gave way was removed with a number another run had drawn for it.

- ⚠ **"Not printed" stands only while nothing proves that it did** (#1617, `give-up.ts#givingUp`): what gives a document up marks it
  first (`register.cancelledAt`), only of one that still stands `failed`, and gives back and voids after that. One its first run
  found printed meanwhile, booked or not, is left to that run, and whoever said it reads 409 `receipt_printed_after_all`.
- ⚠ **What gives way ends its document first, a till storno too** (#1617, `give-up.ts#giveWay`, `payment-hold.ts#letGo`): ended, then its
  sale, its hold and its claim given back, then removed. Given back first, a sale was free for a second storno while another run printed this one.
- ⚠ **No number drawn leaves with its document** (#1617, SUPTO): a storno, a payment's receipt or a refund's storno that gives way
  under a number stays, voided, with its УНП, and one removed while its number was being drawn is put back under it
  (`putBackVoided`). `noFurther` asks for the number too. A sale with a УНП is never removed: its retry or its close finishes it.
- ⚠ **Whether LGR's own receipt came out is a person's to say, and moves no money** (#1617, `own-receipt.ts`, the settle door with
  `ownReceipt`): there is none, or its number. The answer and its entry on the trail (`own_receipt_checked`) are one write;
  pressed twice it is one answer, and the opposite is refused (409 `own_receipt_answered`).
  ⚠ A typed number never replaces one that the device gave LGR meanwhile: the write names what stood beside as it was read.
- ⚠ **What became of LGR's own beside the one by hand is said as of any receipt that came out** (#1617, `settleCameOut` with `ownReceipt`,
  `settled.alsoPrinted.said`): there is none, or it was reversed. "Reversed" is LGR's own: where the one by hand was, its number is
  corrected to LGR's first. Answered, its number is corrected no more, and one said to be reversed is never the document's own (`said-reversed.ts`): a storno would cite it.
- ⚠ **A receipt said to be reversed stays so** (#1632, `said-reversed.ts`), whatever the device proves or prints after it: `recordPrinted` neither
  makes it the document's own nor asks about it again. One more that comes out takes its place beside, and its number goes to `register.reversedReceipts` (the last 50).
  Whatever writes over an `alsoPrinted` spreads `movesReversed` and asks `asSaid`; every write that makes a number the document's own, or puts it beside, asks `notReversed`.
- ⚠ **A sale's receipt by hand is a slip of its own device** (#1636): its storno belongs on the device its УНП names. So numbers are compared with no device
  beside them, and `receipt_number_reversed` names it (`deviceNumbers`) and the way out, only of a sale with no receipt known by a number (`needsReceiptByHand`). Its storno goes there (#1640).
- ⚠ **A number typed wrong for LGR's own receipt, and said to be reversed, is taken back** (#1632, `takeBackNumber`, the settle door with `takeBack`):
  only one a person typed and the device never confirmed, and only until something cites the sale's number. The page asks again; `own_number_taken_back` is on the trail.
  The device's word for a receipt beside is on the document (`register.provedReceipts`), written with it (`movesReversed(its, proved)`, `itsWord`), and `takeBackNumber`
  asks `notProved`: of the two at once the second sees the first. ⚠ Never by the trail alone, which is written after the document.
  Its page says before "reversed" whether it can be undone (`mayTakeBack`), and offers it in a box only while the sale has no number; else by a quiet button beside the receipt.
  ⚠ In Bulgarian and Macedonian a number is „премахнат“ / „отстранет“, never „върнат“: at a till that word is a refund.
- ⚠ **Of a sale settled "not printed" that receipt is the sale's** (#1617): printed, with its number and the moment off its slip, so its
  storno prints and cites them. Claimed as `by-hand.ts#failedAndFree` asks, never as `recordPrinted` does: with a storno or a refund's claim on the sale, or one
  by hand, it stands beside (`alsoPrinted`), for a person to reverse. A closed session's kept report still counts it as not printed.
- ⚠ **A sale with a УНП whose turn did not come tells its till why, on the code it keeps its basket on** (#1617, `unsent-sale.ts#keepDrawn`):
  `idempotency_in_progress` with `receipt_not_sent`, and the owed Z or `session_closing`, its lease let go. On `z_owed` or `session_closing`
  as the code, the till drops its key, and the next press sells the basket twice.
- A till storno ended hard once it is ended keeps its sale for a lease: the sale's next storno, its session's close or its own retry
  then finds it, voids it, and the sale can be reversed. Ended hard once its sale is free, the sale is reversed at once, and the
  close or the retry finds what is left.
- A sale still draws its number before its turn, and one that gives way there leaves a gap of one in CS (accepted, #1349).
- The number typed for LGR's own receipt is held to all a sale's is. The number of the receipt by hand is that slip, typed first or as a
  correction (`corrects`): there is one, so "there is none", and the trail keeps what was typed (`sameAsByHand`). "There is none" is not taken while the device holds a receipt open; a device that is away leaves it to the person.
- Typed wrong, the number, the date and the time of the sale's own are corrected where every typed number is, until a storno or an invoice
  cites it (`in-doubt.ts#momentTyped`). One that stands beside is corrected at its own door, by naming the number it replaces (`corrects`):
  only a number a person typed, or one with no number, never what the device told LGR. An invoice made before the answer stays as it is,
  and cites nothing, so the page offers the correction all the same (`numberCited`, by the door's own answer).
- A number that stands only beside another document (`alsoPrinted`) is taken too, and is asked about once more, unless a person said that there is no such receipt.
- The same answer again finishes a sale whose first press stopped before `finishSale`.
- What a receipt said to be reversed could still do (#1632, the closing review of #1624): the run that printed it woke with its number, and
  the page asked again, or the sale of which a part was reversed took it as its own; one more receipt took its place, and its number was free; and
  "reversed", said while another person typed that number for a receipt in doubt, was not seen by that write. Each ended in a storno that cites a
  receipt that stands no more. And the number of the slip printed by hand, typed by mistake for LGR's own and said to be reversed, was
  refused for the sale for good, so no storno of it could print.
- The slip of another device can carry the number of the one that was reversed (#1636, late-RV8's probe E): a print that failed on one device, a
  receipt by hand on the other, and the first one's came out after all and was reversed. The refusal said only that the number was reversed, so the
  person had a slip in hand, a sale no storno could cite, and no word of what to do. Whether a receipt by hand may be another device's was
  settled by the storno: it belongs where the УНП names, and would cite there a receipt that device never gave. The advice was first given of
  every sale (device-RV12): of one that has its receipt, typed for LGR's own beside it, it asked for a second fiscal receipt.
  The same review found that the till's storno went to the first device connected (#1640). With two in a shop, an Eltrade refused it by its
  УНП, and the advice was to give the device another number. LGR's Datecs and Tremol drivers sent it whole to a device that never gave the
  receipt, and the sale was reversed in LGR on a 200 (`unit/storno-wrong-device.test.ts`). The retry of a sale had the same fault: one that may
  have printed was judged by the other device's counter. Tests: `integration/storno-own-device.flow.test.ts`.
- What the review of #1640 left (#1646). A sale that may have printed, retried while its device was held by another process or just changing, was
  booked at once as `unknown`; before #1640 it got a 503, on which the till dropped its key and sold the basket again. It waits now, five minutes at
  most. A credit note by bank was refused while the process with the receipt's device did not answer. A sale whose device has no row in LGR was told
  to turn it on on its page (`why: 'missing'` now). Tests: `integration/sale-device-busy.flow.test.ts`, with one for each condition by which a
  document's own device is found.
  A session that reverses a sale of another device closed with a Z on its own device and said nothing of the other, whose day stayed open. The
  close still prints that one Z, and names the other device now. Tests: `integration/session-other-device.flow.test.ts`. Its review found it said
  "no Z" of a device that had one, named a session's own device as the other when that was away or on the other API pod, and led to a second Z where
  another session was open there. A session's Z of a device is found by an index of its own (`{ orgId, fiscalDeviceId, fiscalClosedAt }`), a plain one
  that the API builds as it starts; a standby finds it missing and does not serve, so a master comes to that version by a restart. The automatic
  close left such a session to a person (`device_ambiguous`), and no screen told anybody. By the owner's ruling of 2026-12-25 it closes it on the
  device of its sales when the other one holds only stornos of it, and POS Sessions marks that the other owes a Z; a session with sales on both is
  a person's, and is marked too (`auto-close-device.ts`). Tests: `integration/session-auto-close-two-devices.flow.test.ts`.
- That the device proved it is on the document and on the trail all the same, and then its number is no typing mistake: it is not taken back,
  not even by a person who presses as the device answers (late-RV8's probe: the trail alone was read before, and written after). One that came out with
  no number, of a sale settled "not printed" with a receipt said to be reversed, may be that one: it stands beside, and a person says.
- "There is none" is another matter: the device's word that there is one is news, and is asked about, as before.
- A voided storno of an older version whose goods were taken back shows so in the list and on its page (`stock: takenBack`), and
  not as moved. Goods that could not be taken back stay an error until somebody takes them back.
- Tests: `integration/storno-gives-way.flow.test.ts` (two processes), `integration/own-receipt.flow.test.ts`, `integration/receipt-came-out.flow.test.ts`, `integration/said-reversed.flow.test.ts`, `e2e/tests/printed-by-hand.spec.ts`.

### A run that stands still after its own attempt (2026-12-24, #1617)

What #1608 left: a run that stopped after `beginPrint` woke and went on printing. One that had sent nothing yet printed a second
receipt of a document another run had printed since; one between two lines put its goods on the receipt another till had open,
and both sales got one number; the opening amount went out twice. 32 of the 36 cases of the first list were wrong before.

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
- What a clock that jumps does: a PC that slept reads as late, by the wall clock everywhere and by the steady one on Windows too. A wall
  clock set forward reads as late, is asked about, and the receipt prints. Set back, it hides nothing, for the steady clock goes on.
  Not seen: a virtual machine paused with both its clocks, until its clock is set right.
- A clock set back after the till had connected (the second review of #1625): the claim of the device then read as younger than every
  print, and none printed on it until the clock had passed that moment again or the till reconnected. So a run keeps the claim itself.
  And a process that stood still while it went on without an answer, or in the wait for one, woke with its timer run out and went on.
- Why late asks (the first review of #1625): a database away for more than a minute under a long receipt, or a PC's clock set forward,
  cut an ordinary receipt although nobody else had the device. Why both are asked: The document may still be this run's while another till
  has printed on the device, and the device this process's all along while a person gave the document up. Still cut: a print whose database
  is away when its lease is 100 s old, and is not back within the 30 s its driver waits.
- A shorter stall (#1626): lgrai.app runs two API processes, and one may take a device 20 s after the other's last heartbeat
  (`DEAD_MS`), long before a lease lapses. A yes is a heartbeat too, so nobody takes the device right after it. Never late by this: a
  device with no row here (in production every printer has one: a page's, a Desktop's, the server's own over TCP), and one whose page
  has come back on another connection, for that print's commands go nowhere. One held by the other process prints there.
- What no look closes: the instant between the look and the write, and a frame already handed to a till's page or its Desktop. The
  next command is refused, so such an open or line is left on the device and no second receipt is finished.
- A sale that stood still stands with its money and no receipt, as one whose print failed. A storno and a payment are given back.
- A run that stood still in its turn before its own attempt asks the device nothing either.
- `datedAsItPrints` dates only its own attempt: a woken run dated a receipt another had printed.
- SUPTO version 10: `register.fiscal.alsoPrinted`. Version 11: `alsoPrinted.said`, there and in `register.settled`. Version 12 (#1632): `register.reversedReceipts` and `register.provedReceipts`.
- Tests: `unit/print-look.test.ts` (each driver, the clocks, the verdicts) and `integration/till-late-command.flow.test.ts` (two processes; the
  one that stood still wakes with its steady clock 130 s on), and `integration/till-short-stall.flow.test.ts` (25 to 130 s, with another
  till on the device meanwhile and with none, and a database that is away).

## An Eltrade's receipt keeps the number of its fiscal memory (2026-12-26, #1650)

A storno names the fiscal memory of the receipt it reverses (Н-18 чл. 31 ал. 2). LGR kept the device's number only, and a memory
that is replaced takes its number with it: nobody could say afterwards which one a receipt was in.

- **An Eltrade only.** It says the number in 5Ah, which its driver read already for the model. The first build asked a Tremol (60h)
  and a Datecs or Daisy (5Ah) too, as they connected, and its review stopped it: a Tremol that ignores 60h held a sale for 30 s, and
  an answer that came later was read as the next command's, so a sale the device refused was recorded as printed. Their drivers
  send what they sent before. Theirs comes with #1651, on real devices.
- **The read took the last field of 8 digits.** With the memory missing that could be `<Sw>`, the switches ("00001000"). It is now
  the field after the serial, and never zeros.
- **How soon a replaced memory is known.** At once when the device connects again or LGR starts; at the next status read after an
  exchange that failed. Where the connection outlived the swap and nothing was asked while the device was off: at the next read of
  its document count when that went back, else from the device's page or the clocks' cycle, within 6 hours.
- **An Eltrade that ignores 5Ah** cost every sale 15 s before this (5Ah three times at the status, and three at the open), and 7.5 s
  behind it with the first build. The driver now remembers it until another command fails too (never of a device that said 5Ah once on the connection: one lost
  answer left every receipt after it without a number): 7.5 s once, measured over TCP with the
  simulator. A storno still asks, for it cannot go without the number. The page waits 5 s for it at most.
- **A receipt with none**: every make but Eltrade; an Eltrade that does not say it; a slip in text; one a person printed by hand;
  everything before this release.
- **Old receipts are left as they are.** Those of a device whose memory never changed could be filled later from what it says now, where
  its receipts' numbers run on without going back and the service's papers show no replacement. Not built.
- SUPTO version 13: `register.fiscal.memoryNumber`.
- Tests: `unit/fiscal-memory-number.test.ts` (the driver, and who asks when) and `integration/fiscal-memory-number.flow.test.ts` (the
  receipts, and the commands the other makes are sent, which are master's).

## An Eltrade is asked for its status after its bridge registers, counted (2026-12-26, B57, #1288, FR-20.128)

The check after a till's update asks whether its printer answers, and the shell reads that from a command the hub sent. The hub
asked an Eltrade already, around the counted printer, so a handover's drain did not see the read.

- **The read** is `till-printer-ask.ts#askAfterRegistration`: a page's device once; a till's again while it is silent, inside the
  shell's 3 minutes, after 3, 6, 12 s and so on, and after no less than the read held the device. What the page shows
  of it stays (`tellBridgeDevice`). The ask after an update (#1526) stays beside it, for every make as before, and sends the same read.
- **A Tremol, a Datecs and a Daisy are asked nothing by it.** The first build asked them too, once they had answered a status, and
  handed its answer to a sale that had waited behind it. Its review measured, on a Tremol: a Z the printer refused was booked as printed, for the
  answer of the read came after the 30 s its till gives it and was taken for the Z's; a sale that had waited 2 s behind a read silent for
  30 failed though the printer was on again; and a status asked later was answered from the read. So the read is for the one make whose
  answers carry the number of their question, until #1651, and its answer is handed to nobody. For a till with one of the others the check after an update waits for a command
  that its printer answers: #1526's, or a person's first one.
- **Never under a yes**: not an update's, given here or kept by the rollout's record, and not a page's reload's (FR-20.129).
- **What it costs a document**, on the driver's double with the shell's budgets, pressed at the worst moment of the read, in seconds over
  what the document takes alone:

  | The device | Pressed | Before: sale, storno, Z | Now: sale, storno, Z |
  |---|---|---|---|
  | silent | in the first read | 7.5, 7.5, 7.5 | 7.5, 7.5, 7.5 |
  | silent | in a later read of a till (3 minutes, five reads at most) | no such read | 7.5, 7.5, 7.5 |
  | slow (1 s a command) | in the read | 6, 6, 2 | 3, 3, 2 |

  A document on a silent device fails either way, after 15 s and not 7.5. Handing the read's answer on saved a sale, a storno and a Z nothing (the
  read gives way to them after one part), and a person's status check 3 s on a slow device: it was taken out.
- **The mark is on whatever the hub begins by itself**, for the shell counts towards a till's way back only what a person asked:
  the reads above, the clocks' cycle with the memory's number, the automatic close with its Z, an owed Z printed as its device
  comes back, and the empty frame that asks whether a till's other computer is there. The commands of a document among them (the
  automatic close, the owed Z) say `prints: true` beside it, and are the till's use: no install begins within them. Not on the page's
  status check, a sale, a storno, a report or a clock that a person sets.
- Tests: `integration/status-after-registration.flow.test.ts`, `integration/hub-asks-marked.flow.test.ts`.

## The sale page takes the build served by itself, between sales (2026-12-26, FR-20.129, B62 step 1, #1293)

A till can stay on the sale page for days, so the rule that loads a new build at the next move to another page never came to it: its
page stayed one release behind, then two. Now that page loads the build served, a newer one or, after a way back, an older one.

- **When**: right after a sale that left no warning, or after 2 minutes with an empty cart and no touch. Not with a sale in hand, its
  answer lost, a dialog or a menu open, a form with edits, a request under way, or a command on its way to the page's printer.
- **Which**: the other build has answered alone for 2 minutes, the server names it three times in a row, and the page it serves
  carries it. The page asks `/api/health` every 30 seconds, since an idle till asks for nothing else. One load from one build to
  another in 12 hours, in a tab; after that the app offers it, as before. The first form counted the build alone, and for ever, so
  a tab that had taken X and then Y stayed on Y after a way back to X. 30 minutes for each build was weighed and not taken: a
  rollout that hangs, or two pods with two builds, can last for hours, and each till would load up to four times an hour, and a
  cache that hands out the old page would bring a load each half hour for days. Now both make one load each way in 12 hours.
- **After a load the printer comes back without a press.** `resume` tried once, at every load and long before this: one socket refused, a
  registration without an answer, or a port the browser had not let go yet left the till without its printer until somebody pressed, and
  this page now loads by itself. It is tried again by the pauses of a page that stays (1 s doubling to 30 s), on the port that is open. A
  refusal with a reason (another till or page has the device, no right, the device gone) ends it, as #1649 left it.
  The port itself is waited for only by the tab whose page before had it, and only until another tab connects; the status stays
  `disconnected` meanwhile, so the button to connect is there. A port that another program holds is waited for too.
  Not covered: a tab whose page before is a build without this (its first load), or that crashed, tries the port once, as before.
- **The last sale stays on screen** across the load.
- **A page that holds a printer's port asks the hub** (`page-reload.controller.ts`, `till.sell`): yes only from the process that holds the
  device, to the tab whose bridge holds it, with no receipt open, none waiting and no document on its way. From the yes the doors and the
  device's turn refuse with `till_updating`, until a bridge registers the device, the page gives the yes back, or 2 minutes pass.
  The page answers a command that comes after the yes with `page_reloading`.
- **An API from before this** answers 404, which is a no: the page keeps its port and sells, and the app offers the load. A page that
  holds no port asks nothing, so it takes the older build by itself.
- A tab does not load within 30 seconds of another tab of the same browser: the one without the port could take it from the one that
  prints.
- Tests: `unit/take-build`, `unit/fiscal-bridge-reload`, `unit/fiscal-bridge-after-load`, `unit/page-yes`, `two-node/page-reload` (two real processes) and
  `e2e/till-takes-build`. The lanes of step 2 are lgr-deploy's `skew-ubuntu`.
- **What is scanned while the page loads** (2026-12-27, the closing review of B62). The page that goes takes nothing more into its cart,
  and it cleared the search all the same: a scanner beeped, the articles were in no cart, and nothing said so. It is a moment on a quick
  network and 20 seconds at most, right after a sale, when the next customer's first article is scanned. The cashier is now told on the
  page that comes (`pos/missed-scans.ts`). Both pages notice it, the one that comes from its first line (`web/index.html`), since a
  scan can also fall between that page's first line and its till. The articles are not put into the new cart: a scan whose answer had
  not come when the page went cannot be, and a cart that holds some of what was scanned is worse than one that holds none of it.

## A printer's late answer is not the next command's (2026-12-27, #1664)

A till gives a command up after its budget (30 s for a Tremol). A printer that answered later said it while the next command waited, and the Tremol,
Datecs and Daisy drivers took it as that one's: on the double a Z that the printer had refused was recorded as printed. #1662's review found it;
it needs an answer later than the budget with a document right behind it, and no shop has reported one.

- **Whose answer it is** is read from the answer: a Tremol's data frame names its number and command, its ACK frame its number, a Datecs's and a
  Daisy's frame both. Another's is dropped, and the wait goes on inside the same budget. An Eltrade's driver always asked this.
- **The number has to be proven first.** Built at first to trust it from the first command; the review's double of a Tremol that gives no number back then
  waited out its budget on every command, the printed slip recorded as failed. Nothing shows that a real one gives it back: the protocol says so of
  the ACK frame alone. So it counts once the device gave two commands their own number, no wrong one between, on this connection, its ACK frames and
  its frames with data apart. Until then an answer is taken as before, behind a silence too. Two, since a device that always says one number is right
  once by chance.
- **Before the proof** two frames are dropped all the same: one that names a command given up in the last 2 minutes (a late answer is itself the number
  given back), and one with data that names the command answered just before, whose ACK frame came first. The price, on a device that says one number
  for ever and whose very first command is silent under that number: one command in doubt (two through a page or a new shell, where the server judges too).
- **A wrong number on one command.** The review's double was right on all but its CLOSE: a right answer between two wrong ones began the count of misses
  again, so every sale waited out its budget and its printed receipt was in doubt. So a number that counts is another command's only while one given up is
  remembered, or where it says the last answer again; else the answer is taken, and the number has to be proven anew. On a device that is right this changes
  nothing, by the review's 12000 commands. One that says the LAST command's number to a command stays in doubt there.
- **What was dropped is in the server's log**, by number and command: the page and the shell drop an answer before the server sees it, and a check of a
  device's numbers from the log found nothing wrong with a device that was.
- **What names nobody** is read as before, but not within 2 minutes behind a command that was given up on a device whose numbers count: then the
  document is in doubt. Two commands in a row that heard only what was dropped end the proof, so a till comes back by itself.
- **The port is emptied** behind a command that was given up: by the shell before the next frame, by the page as before (it opens the port anew), and on
  the server's own connection what comes between two commands is dropped.
- **An old shell with the new server** hands the late answer over and keeps the command's own in its port, so each answer after it would be one
  behind. The driver leaves that command in doubt, then asks the status through the shell's other reader, which reads the port empty (4 s, once).
  A new shell or page with an older server drops the late answer itself.
- **A new connection goes on from the number that was given up**, for 2 minutes: an ACK names no command, and the numbers start at 1 on each
  connection. In every other case the bytes on the wire, their numbers and the budgets are what they were.
- **The page** also handed over what it had heard when its stream ended under a command. A Tremol's driver reads an empty answer as accepted, so that is
  now an error.
- **Not covered**: a late answer to a server that started again, or to the other pod, right behind a given-up command: it knows neither the command
  nor the proof, and takes the answer as before. A new shell and the page still know the command and drop it first, unless
  the new connection has come to the same number, which an ACK frame cannot tell apart; behind an old shell and on the server's own connection
  a cashier meets what was there before: the late answer is read as the next command's. No real Tremol has been read against this (the check for regal-sf is a person's).
- Tests: `unit/fiscal-late-answers.test.ts` (the table, an old shell, the server's connection, the page), `fiscal-dropped-answers.flow.test.ts` (the log), and
  `framing.rs`, `bridge.rs`.

## A sale made while the printer is away is owed its receipt (2026-12-28, #1712)

An org may sell without its printer (`requireConnectedDevice` off). One that has a printer and sold while it was away for more than 5 seconds got a
sale booked as one that prints nothing (`none`): a green card, "no fiscal device is connected to this till", on no list, and 409 to whoever asked for
its receipt. Found in the review of #1711.

- **It is owed its receipt now** (`services/biz/cash-register/printer-away.ts`): written `pending` on the warehouse's active device and ended `failed` in
  its own request, with nothing sent and no УНП. What #1553 and #1583 built takes it from there with no word changed: the till's list, the close, the journal, the
  digest, one print while its session is open (on the trail as `print_receipt`), or a person's word that they printed it by hand.
- **Only where LGR has printed before** (ruled 2026-12-28, after the review of #1732): with no fiscal receipt of LGR's on any device of the warehouse, ever, the sale is booked
  as before (`none`). One shop's device was connected once and prints by hand ever since: its cashiers would have read "no receipt" of every sale that has one. Read from the documents by the
  sessions' index, so a replaced or moved device counts. No УНП counter in the org answers it in 1.5 ms; a closed session is read once per process.
- **Said to be printed by hand of the wrong sale**, that is taken back at the settle door (`by-hand-back.ts`, `by_hand_taken_back` on the trail). The storno of a sale so marked still needs its
  device: it reverses a fiscal receipt (Н-18, #281).
- **A device replaced or put out of use** no longer holds such a sale: the one that stands there now prints it (`waitsFor`), and the automatic close is not left to a person for it. Cash on delivery is
  refused where the device that is away takes none.
- **Nothing prints it by itself**, and before it prints a person is asked whether the device printed one by hand: a fiscal device works without LGR,
  and one shop did print there by hand (#1266). The question is asked only of a sale made with the printer away, at every press, by the sale's own field (`register.printerAway`); the server refuses a print without the answer and keeps it on the trail. A retry by key finishes the sale and prints nothing.
- **Several devices in the warehouse:** the sale names none, for nobody knows which one comes back, and it takes the number of the one that prints it. Said to be
  printed by hand before that, it takes the number of the device the person names (#1742, below).
- **The card** says it in the page's language by `receiptCode: 'printer_away'`; the list above the catalogue shows the last three of these sales and the rest by a press. Any other sale without a receipt always stands there.
- **A back-office sale that joins a drawer** is owed one only if it asked for its receipt: there the person chooses.
- **The first fiscal device** registered in an org with the setting off asks whether sales without it stay allowed (`PrinterGateQuestion.vue`).
  Whoever may not change the org's settings reads who can. Nothing changes until somebody answers.
- **Not touched:** an org with the setting on (its sale is refused with nothing written), one with no active device in the session's warehouse (still `none`), and
  the sales booked before this change.
- Tests: `integration/sale-printer-away.flow.test.ts`, `e2e/till-printer-away.spec.ts`.

### What its second review left (2026-12-28, #1742)

All of an org with the setting off, in a warehouse where LGR has printed. An org with the setting on, and one where LGR never printed, behave as before.

- **A bank transfer from the office** that asked for its receipt is owed none (`away-receipt.ts`): no device prints one of it, so it stood on the till's list until the close, and
  each press failed, the first after drawing a УНП. With the printer connected it is refused before it is written, as before.
- **Cash on delivery from the office** on a device that takes none is a 422 in words, and the transfers it asked for are cancelled with it. It was a 500: the refusal was thrown outside the
  `try` that answers one.
- **Printed by hand on which device** (`by-hand-device.ts`): a replaced device, or two in one warehouse. The sale took the УНП of the device it named, or none at all, and its storno was refused, or
  printed on whichever was connected. The dialog asks where there is more than one (`fiscal.slipDevices`: the sale's own and those active in its warehouse), and the server refuses the mark without
  the answer (422 `by_hand_which_device`). The number off the slip is held against that device's last one, and the trail says old to new.
- **`readWithNone`** remembers no closed session with a fiscal document LGR began to print: one settled "printed" after the close was not seen by the process until it restarted.
- **A mark on a second device leaves the session's automatic close to a person** (`device_ambiguous`): that device owes a Z too. Before, the session closed on the first one.
- **Left as it is:** a sale marked before its device was replaced, whose mark is taken back after, keeps the old device's УНП and prints nowhere else.
- Tests: `integration/sale-printer-away-leftovers.flow.test.ts`, `e2e/printed-by-hand.spec.ts` (the question, and the mark taken back).

### The device that printed it by hand has left since (2026-12-28, #1751)

- **The fault.** Two devices at the sale, one of them printed it by hand and was put out of use, or moved to another warehouse, before anybody said so. The dialog named
  the other one alone, the server refused the true one, and whoever pressed on gave the sale the wrong УНП for good.
- **Now** the list holds every device that may have printed it (`by-hand-device.ts#slipDevicesOf`): the sale's own, those in use in its warehouse, those put out of use there or moved
  away since the sale, and, for a sale that names none, one put out of use before it too. The ones in use stand first. Of each other one it says since when it is not active,
  or in which warehouse it is, in the list, under it once chosen, and in the last question.
- **A wrong one is hard to choose:** the dialog says that the slip shows the device's number, and to choose none when that number is not in the list. For a sale that names no device one
  alone is not taken for the answer, by the page or by the server. Where fewer than two can have stood there at the sale, one has left with nothing on record: the
  organization's other devices are offered too.
- **What is on record:** the device page's *Active* switch writes `deactivatedAt` now (only the removal did) and takes it off again, and a move to another warehouse keeps where the device
  stood and until when (`FiscalDevice.stoodIn`, the last 20). A move made before this has no such record.
- **The sale whose mark was taken back after its device was replaced** still keeps that device's УНП. Its page says so now: which device, where it is, that an administrator can put it back in
  use, or, if it is gone and there is no paper, that a storno prints nothing and the sale is made again. Whether such a sale may take the new device's УНП is not decided.
- Tests: `integration/by-hand-device-left.flow.test.ts`, `e2e/printed-by-hand.spec.ts`.

## A draft is no delivery in the SUPTO tables (2026-12-29, #1775)

Tables 18.6 (deliveries), 18.7 (their lines) and 18.8 (movements of stock) read every movement of the period, whatever its status. A receipt somebody was
still writing stood there as goods delivered, and 18.8's turnover did not agree with the stock beside it. Found by reading: on that day every
movement of both live shops was completed.

- **Now** a draft is in none of the three, and 18.8 counts only what was booked: no draft, no cancelled one, and no record-only one, as before (FR-21.4).
- **What Annex 29 says** (Н-18, the text in force since 1 January 2026): the columns of each table, and nothing of a delivery that was not finished or was undone. Point 12, which
  keeps a cancelled sale, speaks of sales alone. So a cancelled receipt still stands in 18.6, with its status, and in 18.7, until the owner rules.
- **For an org whose movements are all completed nothing changed**: compared with the program before, over two shops of 3,700 movements each, every part of the three workbooks was equal.
- **Not done:** 18.8 shows the stock as it is when the table is made. Annex 29 asks for the quantity and value at the start and at the end of the period.
- Tests: `integration/supto-booked-movements.flow.test.ts`.

## The newest receipt goes back first, whatever the ids say (2026-12-30, #1852)

An invoice paid in parts, 14 and then 10, is refunded newest first: 10, then 14. On CI it went 14 first, once. The order was that of the documents'
ids. An id holds the second and a counter, and the counter began again from zero between the two payments of one second (`…ffffa3`, then `…00000a`).
It happens once in 16 million ids of a process, and with two API processes two payments of one second had no order at all. The sums were right
either way; which receipt was reversed first was not the one FR-23 names.

- **Now** the order is the moment a receipt was made, and its id within one millisecond (`refund-budget.ts#newestFirst`), for the money and for the device.
  Since #1845 what a refusal names follows it too: the devices of "printed on device ED2, ED1", the one to connect first at the head, and the receipt
  whose number is missing. Both went by the ids.
- Tests: `unit/refund-newest-first.test.ts`, and `cash-invoice-refunds.flow` with the counter set to begin again between the two payments. The test
  of a payment another run prints (`print-taken-by-another.flow`) waits until its run's own renewal of the lease has landed (`two-runs.ts#renewals`).

## The till sells half a metre (2026-12-30, #1892)

The page let 0.5 be typed and the server took nothing below 1, with an English 422. It sells from 0.001 now, to the three decimals a fiscal device
takes; the receipt, the stock and a return of part of it follow. 0, less than 0 and a fourth decimal are refused by `sale_quantity_invalid`, in the
four languages, naming the line. On the page 0 still takes the line off the cart; less than 0 was sold as 1, and now leaves the quantity as it was
and says so. Tests: `integration/till-fraction-quantity.flow.test.ts`, `e2e/typed-price-late-answer.spec.ts`.

## The till sells what was scanned (2026-12-31, #1897, FR-31.28)

"Complete sale" pressed before the server had answered for a code sold the cart without that article, and before a price of "price for all" at the
ordinary price. An article whose answer came while a sale was recorded was dropped, and nothing was said; scanned right after the press, its code went
into the button and nowhere. Two codes read as a sale ended lost the second: the sale's end emptied the search. The press waits now, ten seconds at
most, and leaves the cursor in the search; what comes while a sale is recorded is named beside its result. An error of the server for the prices of
an article was kept as "it has no such price" until the page was loaded again. Tests: `e2e/till-waits-for-scan.spec.ts` (all red before).

The review of it found what the wait itself brought: "The sale was not recorded" stood over the recorded sale while an error of the server waited behind
it; the notice of a lost answer lay below the edge of a laptop's screen from eight lines on; the notice of the articles missed stayed after they were
scanned again, and kept a till on its old version overnight. `pos-printer-gate` and `till-cart-leave` failed beside others because their tests shared
one user's session: each has its own cashier now, and the two of the one user of two orgs run one at a time.
