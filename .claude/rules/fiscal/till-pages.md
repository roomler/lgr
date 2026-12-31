---
paths:
  - "packages/web/src/modules/invoicing/pos/**"
  - "packages/web/src/modules/invoicing/views/CashSale*"
  - "packages/web/src/modules/invoicing/manifest.ts"
  - "packages/api/src/lib/pos-redirect.ts"
  - "packages/api/src/spa-fallback.ts"
  - "packages/ui-shared/src/nav/**"
  - "packages/ui-shared/src/composables/useFiscalBridge*"
  - "packages/ui-shared/src/components/cash-register/**"
  - "packages/tests/src/unit/module-manifests*"
  - "packages/tests/src/unit/page-registry*"
  - "packages/tests/src/unit/pos-redirect*"
  - "packages/tests/src/unit/return-path*"
  - "packages/e2e/tests/till-*"
  - "packages/e2e/tests/pos-redirects*"
  - "packages/e2e/tests/helpers/fake-serial*"
  - "packages/tests/src/integration/spa-fallback*"
---

# Rules and traps: Fiscal devices, the till and SUPTO: The till's pages in Invoicing

Part of [`fiscal.md`](../fiscal.md), the rule of its area: /pos/* and /invoicing/pos/* redirects, canOpenPage, isTillOnly, tillRedirect, PIN guard, the till's cart leave guard and lost answers, Web Serial port per tab, CashSaleFormView draft page, negative stock at the till, moved pages' stored state
Every section stands here as it stood there. Why each one exists: [`docs/history/fiscal.md`](../../../docs/history/fiscal.md).

## The till lives in Invoicing (2026-10-31)

- ⚠ **`/pos/*` still answers, and must.** Tills store `Desktop.startPath: /pos/`, and the shell opens
  it on the server. `api/src/lib/pos-redirect.ts` is the map, called from `spaErrorHandler`'s
  NOT_FOUND branch just before the shell is chosen, so `spa-fallback.flow.test.ts` drives it through
  the real plugins in both static modes. An on-prem master runs the same file.

- **302, never 301**, with `no-store`: a browser keeps a permanent redirect, and a rollback has to
  bring the old app back.

- **`/pos` or `/pos/…`, never a prefix**: `/posters` is not the POS. A file (`/pos/assets/*`) is a 404.

- ⚠ **`/invoicing/pos/*` answers too**, in the router: Phase 0 served the till there, so a bookmark, a
  desktop's start path or a sign-in's return may name it. Named redirects in the manifest, which keep
  the query, and `pos.terminal`, `pos.orders` and `pos.orders.detail` alive as names.
  `module-manifests.test.ts` drives them on the real route table and holds them to the server's map.

- ⚠ **`canOpenPage` is the one rule for who may open what.** ★, „+ Нов", the menu, `tillRedirect`, the
  PIN's landing and the org switch's all ask it. `module-manifests.test.ts` is the table: each kind of
  person, every page, on the real router. It mirrors the server: a page opens for the capabilities
  `config/access/pages.ts#PAGE_ACCESS` names (FR-27.2; the legacy `PageDef.need`/`roles`/`area` are gone
  since P3-6), Devices for `devices.*` as well. Writes stay the server's.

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

- **The till sells from 0.001, to three decimals** (#1892): the server refuses the rest by its code (`sale_quantity_invalid`), never by a schema
  minimum, whose 422 is English. The page: 0 takes the line off, below 0 (or 0 once rounded) keeps the old quantity and says so.
- ⚠ **The pay button is `pressSale`, never `completeSale` itself** (#1897): a new sale waits for a code still looked up and a price asked for
  (`useAfterScans`); a retry of a lost answer never does. A button's `loading` stops the mouse only: a scanner's Enter presses it, so the
  function asks too. What is true at the press may not be after the wait: ask it again there.
- ⚠ **Nothing scanned is dropped in silence**: what comes while the basket is frozen goes to `articleMissed`, which names it. A sale's end does
  not empty the search over a code being read or looked up (`RegisterTerminal#reset`). An article leaves the notice once it is in the cart.
- ⚠ **What says that a sale did not go is said by `sayNotMade`** (`showFirst` for what a press waited for), and `takeBackNotMade` takes it off the
  screen as the sale is sent again: "The sale was not recorded" stood over a recorded one for seconds, and an error until somebody closed it.
- ⚠ **`fetchPriceOptions` never throws**: no answer is `failed` with an empty list, which kept as the article's prices says "no such price" all day.
- ⚠ **A lost answer** (`answerLost`, `isOutcomeUnknown`): the sale may exist. The question says so and
  sends them to CR Sales first. It never says "not sold yet". ⚠ The key outlives the view (the next
  section), but a basket rung up again by hand is a new key and a second sale (reproduced): that is what the question is for. ⚠ The screen says it, never a toast (`saysLost` on the sale's and the close's call, #1496): an
  error toast stays until closed, so it covered the menu, said "Try again" and outlived the sale it doubted.

- ⚠ **`server_unreachable` is LGR Desktop's word, never a server's** (`proxy.rs#unanswered`, `SHOP_SERVER_SILENT`): the shop's server the
  till is paired with did not answer. Only then does the page say to restart the server's computer (#1701), in the notice of a lost
  answer too. A browser without the shell gets no such word: its page may have come through the tunnel, and the network that failed is then
  the reader's own. The code is every shell's already out there: a new one would leave them without the words.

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

- ⚠ **After a load the printer comes back without a press** (FR-20.129, `resume`): a server not reached, or that does not answer, is tried
  again on the open port for as long as that lasts, and says `reconnecting`, never `error`. A refusal with a reason ends it, as #1649
  left it; a new code of the hub that only means "again" goes into `TRY_AGAIN_CODES`.
- ⚠ **Only the tab whose page before had the port waits for it** (`lgr_bridge_left`, written at `pagehide`, read once), and only until
  another tab has connected (each connect writes a new `lgr_bridge_last`): any other tab that waited would take the port at the next
  load of the one that prints. Whoever opens or closes the port awaits `opening` first: a port opens once.
- ⚠ **A browser test waits for the chip's `[title="connected"]`**: it shows the device's number while still connecting, and a clock moved
  on then ends the registration.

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

## A sale whose answer has not come outlives its page (FR-20.135, #1281)

`web/.../pos/kept-sales.ts` is where it lies and whose it is, `use-kept-sale.ts` the page's half, `desktop/src-tauri/src/kept_sale.rs` the shell's.

- ⚠ **Kept before it is sent, dropped only when `settle` says that the outcome is known.** Never for its age, a sign-out, another
  person or another build: a sale lost here is rung up a second time.
- ⚠ **And one that ended is never offered again**: refused for good and pressed once more, it is a second sale beside the one rung up
  instead. A removal can fail (an antivirus holds the file), so the end is written beside the sale (`<key>.ended` on the shell's disk,
  `lgr_ended_sale:` in the page's storage) and every read goes by it. Where neither works the page says so.
- ⚠ **"Nothing is kept" is said only by a shell that answered.** One that is silent, or a sale that cannot be read, holds the pay button of a
  NEW sale until a person says that they looked (`unsure`). A bad file is put aside (`<key>.unreadable`), never deleted, and hides no other.
- ⚠ **"The customer left: cancel this sale" lets go only on the server's word** (`services/biz/cash-register/cancel-sale.ts`): made, and it is
  shown; or not, and its key is refused for good (`POSSession.refusedSales`, 409 `sale_cancelled`). Each side writes first and looks
  after: the cancel writes the key, then looks for the sale; a sale is inserted, then looks for its key (`unsent-sale.ts#giveWayToACancel`,
  in `runSaleSteps`, before its number). A new way to insert a keyed till sale needs that look, and a new step before it must be undone by it.
  Every later run of a sale not started asks again (a retry, a print, the close: `later`), for the request that wrote it may have died before its
  look (#1721); then only `refusedSales.done` takes it away, for a cancel that found it told its till that it stands.
  `integration/cancel-sale` plays every interleaving. An older server does not say `cancelsSales`, and the button is not there.
- **A sale the shell refused is not asked to be removed** (`onItsDisk`): nothing of it is there, and a removal that cannot be confirmed is an alarm.
  One whose answer did not come in time may be there, and is.
- ⚠ **It goes again as it was sent** (`keptHere.body`), never summed anew from the basket: a changed rounding is another body, a new key.
- ⚠ **The shell's disk only where the shell says that it keeps** (its GET answered `{ kept }`): an older one sends the question on to the
  server. Then the page's storage, which is per address. Both are read at the start.
- Only the same cashier in the same open session gets the basket back, held. Their sale of another session is a notice with a button, another
  cashier's a notice without one, and another organisation's is not told. A new thing in `KeptSale` is on the till's disk until the
  answer: no name, no customer.

## When the sale page reads its printer (FR-20.134, #1281)

`web/.../pos/device-reads.ts` decides when, `readPrinter` in `PosTerminalView` is the one read.

- ⚠ **The minute of 2 second reads runs from the moment the printer went, never from the last read that found it away**: a printer off
  all day would be asked for every 2 seconds all day. A sale refused for it begins the minute again.
- ⚠ **Never two reads at once** (`look` waits for the one under way and then reads anew): in the ingress's hold a read takes tens of
  seconds, and an older answer that lands last greys the pay button. Ask through `printerReads`, never `readPrinter` itself.
- ⚠ **A read is given up on after 45 seconds** (`READ_DEADLINE_MS`, above the 40 of a request sent again in the hold): a server that lost its power
  leaves it open for ever, and no other is asked beside it. Hand its signal on to the request.
- A repeat of a failed read in that minute is quiet (`quietly`), or a server that is away is an error toast every 2 seconds.

## The sale page takes the build served by itself (FR-20.129, #1293)

`web/.../pos/take-build.ts` decides when, `use-take-build.ts` is its page; every other page keeps `stale.ts`'s built rule.

- ⚠ **Something new the sale page holds goes into `inHand`** (`useTakeBuild` in `PosTerminalView`): what is not there is lost to a
  reload nobody pressed. An open overlay and `hasUnsavedWork()` count already, a snackbar does not (the offer of the build is one).
- ⚠ **What only waits to be read holds a build back for a time, never for good** (#1897): the notice of the articles missed for ten minutes, or until
  the next sale is done; then the page is loaded and the one that comes names them (`leaving`, `bringLastSaleBack`). A till left with it overnight
  kept the old version until the next day's first sale.
- ⚠ **Nothing is awaited between the last look and the reload**, and from it the page is covered (`takingBuild`): a line rung up
  into a page that goes is lost.
- ⚠ **One load from one build to another in 12 hours, counted in the tab** (`mayLoad`, `lgr_builds_taken`), and only for a build that
  alone has answered for 2 minutes: during a deploy both pods answer. Not by the build alone: a tab open for days then refuses the way
  back to one it took. Never clear the list on arrival: two builds would then swap for ever.
- ⚠ **What is scanned while it loads is in no cart, and the cashier is told** (`missed-scans.ts`, `scans-missed`): the page that goes and
  the page that comes each listen for a scanner's keys, the second from the script in `web/index.html`, before the app runs. The rule
  stands in both (`unit/missed-scans.test.ts`). The notice goes when it is closed or the next sale is done, never with the next article; closing
  it puts the cursor back in the search, or the next scan is lost again.
- ⚠ **A page that holds a port loads only on the hub's yes** (`POST …/fiscal/device/:id/page-reload`), and only when `resume` would open
  the port again (`bridgeForReload.holds`): else the cashier stands at the picker after a load nobody asked for. A 404 is a no.
- ⚠ **After a yes that is not used: `openAgain`, then the word**, said until it is acknowledged. The other way round a print the hub lets
  through finds the page still shut. From the yes the page makes no new link: a registration ends the hub's refusal.
- ⚠ **The hub's yes lives in the process that holds the device** (`device-turn.ts#givePageYes`), and `registerBridge` ends it
  (`endPageYes`). A new way to hold a device ends it too. A question's name that is over is never answered yes again.
