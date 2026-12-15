### A till's page and its fiscal device across the hold

What a till does while the server makes it wait was read in its code. Most of it is right already. The design asks
for a few things more, in the steps below.

**A request that waits is answered, not cut.** The web app's HTTP client sets no timeout of its own
(`createHttpClient`, `packages/ui-shared/src/composables/useHttpClient.ts`), and the till's calls add none
(`packages/web/src/modules/invoicing/api/pos.ts`). A request held for the 10 seconds of the budget gets its answer. The
pay button turns while it waits, and the basket holds still until the answer is in (`completeSale` and
`basketFrozen`, `packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`).

**A 503 or a 502 reaches the person.** The client sends a request again by itself only after a refused session, and
only once. It reads no `Retry-After`. For an answer of 500 or more, or for none, it shows its words for a server error
at the bottom of the screen. A read the page makes by itself does the same, though nobody pressed anything.

**The key of a sale.** The key is made when the pay button is pressed, for the body that press sends, and kept until a
final answer (`createIdempotentAction`, `packages/ui-shared/src/composables/idempotency.ts`). It goes again with the
next press only when the outcome is unknown: no answer, a 408, 502 or 504, a 409 that says the same key is still being
worked, or a 503 that says the device's holder did not answer (`isOutcomeUnknown`). The basket then stays frozen, so the
body is the same, and the server answers with what the first did, before it draws a number or a receipt
(`packages/api/src/invoicing/controllers/pos.controller.ts`, `packages/services/src/biz/hot-path-key.ts`). Any other
answer ends the attempt. So after the hold's 503 the next press is a new key. That is safe only because a held request
never ran. Opening and closing a till session and a storno follow the same rule. The till's page makes no cash
movement of its own: the opening float travels with the opening.

**Where a sale can be booked twice.** The key and the basket live in the page's memory. The browser asks before a page
with a basket is left (`askBeforeUnload`, `PosTerminalView.vue`), and a new build is offered, never forced, while the
tab holds a sale (`packages/web/src/stale.ts`). A person who leaves anyway, while the sale's request is held or
running, loses its key. If that request is still served and the basket is rung up again, two sales are booked and two
receipts print. The design closes it twice: the ingress drops a held request whose client has gone, and the till keeps
an unanswered sale's key and basket in the tab's storage until a final answer.

**The bridge comes back by itself.** The desktop app reads every close the same, 1012 or any other code: it connects
again one second later (`run` and `next_attempt`, `packages/desktop/src-tauri/src/bridge.rs`; `backoff_secs`,
`presence.rs`). A try that fails is followed by others after 2, 4, 8, 16 and 32 seconds, then every 60, for ever. Only a
refusal no retry can change stops it: a revoked or outdated desktop, a device taken from it, a credential refused. Each
try asks for its credential first, with 20 seconds to answer, then opens the port, then upgrades with 15 seconds to
answer, then registers. A try that meets the hold waits it out, and the new API serves it.

**The sale page sees it late, or not at all.** When the desktop app holds the device, the page reads whether it is
connected every 15 seconds, and at once after a sale refused for it (`refreshConnectedElsewhere`,
`PosTerminalView.vue`). While it reads the device away, it says the printer is not connected and greys the pay button
(`saleBlocked`). So the device shows as away only if a read falls in the seconds it was away, and then until the next
read: up to 15 seconds after it is back.

**A payment while the device is away is refused, never half done.** A new sale is refused before anything is written,
so it draws no number and prints nothing (`assertPrinterConnected`,
`packages/api/src/invoicing/lib/cash-register-till.ts`). The basket stays, and the next press is a new key. A retry
with the key of a sale already made is answered from that sale, before the printer is asked. A sale is booked without
its receipt only when a print fails after the device was found. Across the handover that needs a bridge closed with a
command in flight, which the drain rules out.

**What a person at the till sees.** Usually nothing. At worst a payment waits up to 10 seconds, the till then says for
up to about 15 seconds that the printer is not connected, and then it sells again by itself. Nothing is sold or
printed twice.

**What the design asks.** The hold's 503 names itself, and the client sends such a request again by itself, with the
same key. A sale gives a device that has just left for a handover a few seconds to come back before it is refused. The
page reads the device every 2 seconds while it reads it away. An unanswered sale outlives its page.

### Corrections

| What | What the till sees | Why nothing is booked twice |
|---|---|---|
| A request that arrives during the hold | One slower answer, by the seconds of the hold. The page waits for it: the web app's HTTP client sets no timeout of its own (`packages/ui-shared/src/composables/useHttpClient.ts`). A sale that reaches the new API before the till's device is back on it is refused: the printer is not connected. | It was never sent to the API that stops. It runs once, on the new one. A sale refused for its printer is refused before anything is written, so it draws no number and prints nothing (`assertPrinterConnected`, `packages/api/src/invoicing/lib/cash-register-till.ts`). |
| A request still held when the hold's budget ends | 503 with `Retry-After`. The page does not ask again: its client sends nothing again by itself but a refused session, and reads no `Retry-After` (`useHttpClient.ts`). It shows its words for a server error, and the sale's basket stays, to be paid again. | It never ran. The till takes a 503 as a final answer, so the person's next press carries a new `Idempotency-Key` (`isOutcomeUnknown`, `packages/ui-shared/src/composables/idempotency.ts`). That is safe only because the held one never ran. The same key goes again only when the outcome is unknown: no answer, a 408, 502 or 504, a 409 that says the key is still being worked, or a 503 that says the device's holder did not answer. Then the key lives on the document the request made, unique in its org, and the same key with the same body is answered with what the first one did, before anything is drawn (`packages/services/src/biz/hot-path-key.ts`, `packages/api/src/invoicing/controllers/pos.controller.ts`, `packages/db/src/indexes/guard-indexes.ts`). |
| A fiscal bridge, the WebSocket of a till's device | Usually nothing. The desktop app connects again one second after the close, whatever its code (`packages/desktop/src-tauri/src/bridge.rs`). The sale page reads the device every 15 seconds: if a read falls in the seconds it is away, the page says the printer is not connected and greys the pay button until its next read, up to 15 seconds after the device is back. | The API that stops closes it with 1012 only once nothing fiscal is in flight, and frees the device's presence row first (`packages/api/src/websocket/fiscal-bridge.ts#closeAllBridges`). The till connects again through the ingress. Its first step is a request for its credential, which the hold holds like any other, so it lands on the new API. A sale that meets the device away is refused before anything is written. |
| A person who leaves or reloads the till's page while a sale waits | The browser asks first, since the basket is not empty (`askBeforeUnload`, `packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`). One who leaves anyway loses the basket and the sale's key: both live in the page's memory (`packages/ui-shared/src/composables/idempotency.ts`). | Not yet. If the held request is still forwarded and the basket is rung up again, it is booked twice, with two receipts. The design asks the ingress to drop a held request whose client has gone, and the till to keep an unanswered sale's key and basket in the tab's storage until a final answer. |
| A read the till's page makes by itself, such as the device's presence every 15 seconds | One slower answer. Held past the budget, the words for a server error, though nobody pressed anything (`useHttpClient.ts`). | It reads only. |

### Rows for "What can go wrong"

| What goes wrong | Where it is caught | What the shop sees | How it goes back |
|---|---|---|---|
| A sale is still held when the budget ends. | The till takes the 503 as a final answer: the basket stays and the key is dropped. | After about 10 seconds, the words for a server error, and the basket still there. | The person presses pay again: one sale, since the held one never ran. With the design's step the client asks again by itself first. |
| A held sale reaches the new API before the till's device does. | The printer check refuses it before anything is written. | After the wait, "the printer is not connected", and a grey pay button until the page's next read, up to 15 seconds. | By itself: the device registers TBD (lane: seconds from the 1012 close to the bridge registered on the new API) after the close, and the page's next read lets the person pay. With the design's step the sale waits for the device instead. |
| A person leaves or reloads the till's page while a sale waits. | Only the browser's question before leaving. | Possibly one basket sold twice, with two receipts. | A storno of the second sale. The design's two steps close it. |
| The bridge's first try after the close is answered 503 at the end of the budget. | The desktop app tries again after 2 seconds, then 4, then 8. | The printer away a few seconds longer. | By itself. |
| The new version needs a newer desktop app than a till runs. | The till's credential is refused as outdated, and its bridge stops for good. | The printer away, and no sale at that till, until the desktop app updates. | The desktop app's update, or the way back. The design asks the gate to hold such an update while a till runs below the minimum. |
| The new API refuses a bridge credential issued by the one that stops. | The desktop app takes "unauthenticated" as final and stops the bridge. | The printer away until the desktop app restarts. | A restart of the desktop app. The lane proves that a credential issued before the handover registers after it. |
| The device's presence row is still held for the API that stops. | The desktop app tries again with its backoff while the registration is refused as in use. | The printer away until the row is free. | When the row is freed. The API that stops frees it before it closes the bridge. |
| A read the till's page makes by itself is held past the budget. | The client's error handler. | The words for a server error, though nobody pressed anything. | The next read. With the design's step the client asks again by itself. |
| The API dies under a sale: a restart under a running supervisor, not a handover. | The till takes the 502, or no answer, as an unknown outcome: the basket stays frozen and the next press sends the same key. The server finds the sale by its key. | "The sale may have been made." A press in the first two minutes can be told the sale is still being worked, while the dead API's lease runs out (120 seconds). | The press after the lease ends is answered with the sale, its cut steps finished once. |

### Steps for the blocks

**(a) The page.**

1. **The hold's 503 names itself, and the client asks again by itself.** The ingress's 503 carries a body with the
   code `server_updating` and a sentence, beside `Retry-After`. The web app's HTTP client sends a request answered so
   again after its `Retry-After`, at most 5 seconds, at most twice, with the same headers, so a write keeps its key.
   Only the last answer reaches the page. The shell has words for the code. A 503 without it is never sent again.
   Size 0.5. Test: a unit test of the client on a stub adapter: a 503 with the code and then a 200 give the 200, from
   two sends with one `Idempotency-Key`; three such 503 give the 503 and its words; a 503 without the code is sent
   once. The lane: a sale held past the budget is booked once, with one receipt.
2. **A held request whose client has gone is dropped.** The ingress forwards no held request whose connection the
   client has closed. Size 0.25, in the block that builds the hold. Test: the lane: pay pressed in a hold, the page
   closed, the hold ended: no sale.
3. **An unanswered sale outlives its page.** From the press until a final answer, the till keeps the sale's attempt in
   the tab's storage: its key, its body, its session, its basket and its method. A page that loads with one shows the
   frozen basket and the warning that the sale may have been made, and the next press sends the same key. Size 1.
   Test: unit tests of the kept attempt: kept at the press and on an unknown outcome, dropped on a final answer and
   for another session; an end to end test: a sale whose answer is held, the page reloaded, pay pressed again: one
   sale, one receipt.
4. Nothing for the client's timeout: it has none, and a held request is waited out. Nothing for the opening, the close
   and the storno beyond step 1: each keeps its key on an unknown outcome, and the close says its outcome is unknown
   rather than that the session is open.

**(b) The bridge.**

5. **A sale gives a device that left for a handover a few seconds.** The API that stops writes on the device's
   presence row that it left for a handover, and when. A sale whose device left so less than 15 seconds ago waits up
   to 5 seconds for it to register on this API before the printer check refuses it. Size 0.5. Test: an integration
   test: a bridge closed with 1012, a sale sent, the bridge registered 2 seconds later: one sale with its receipt;
   registered after 6 seconds: refused, nothing written. The real time is TBD (lane: seconds from the 1012 close to
   the bridge registered on the new API), and it must stay under the wait.
6. **The page reads the device sooner while it is away.** After a read that finds the device away, or a sale refused
   for it, the page reads it every 2 seconds for at most a minute, then every 15 again. Size 0.25. Test: a component
   test on a fake clock: the device away and then back: the pay button usable within 2 seconds.
7. **The gate checks the desktops' minimum.** An update whose desktop minimum is above the build a till runs waits
   until that till has updated. Size 0.25, in the gate's block, unless the tills' design asks it already. Test: a unit
   test of the gate with a till below the minimum.
8. Nothing for the bridge's reconnect: it is back one second after any close, and it never gives up on a 503 or a
   timeout. The lane checks that a credential issued before the handover registers after it.

In all, about 2.75: steps 1, 2 and 3 for the page, 5, 6 and 7 for the bridge.
