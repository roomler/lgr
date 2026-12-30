---
paths:
  - "packages/services/src/biz/cash-register/**"
  - "packages/services/src/biz/*cash*"
  - "packages/services/src/biz/sale-counting.ts"
  - "packages/api/src/invoicing/controllers/pos*"
  - "packages/api/src/invoicing/controllers/cash-*"
  - "packages/api/src/invoicing/controllers/invoice.controller.ts"
  - "packages/api/src/invoicing/lib/cash-register-*"
  - "packages/api/src/invoicing/lib/counter-*"
  - "packages/api/src/invoicing/lib/{session-close,session-auto-close,owed-z,z-receipt-open,close-not-recorded,other-devices}.ts"
  - "packages/services/src/biz/document/**"
  - "packages/config/src/pos-*"
  - "packages/db/src/models/pos-*"
  - "packages/db/src/plugins/frozen.plugin.ts"
  - "packages/migrations/src/migrations/000{6,7,8,9}-*"
  - "packages/web/src/modules/invoicing/pos/**"
  - "packages/ui-shared/src/cash-register/**"
  - "packages/ui-shared/src/components/cash-register/**"
  - "scripts/cash-register-*"
  - "packages/tests/src/helpers/{till-world,migrate-till,till-row}.ts"
  - "packages/tests/src/integration/{cash-register,till,pos,cash-invoice}-*"
  - "packages/tests/src/unit/{storno-lines,cash-register}*"
  - "packages/web/src/modules/invoicing/composables/document-form/document-payload.ts"
  - "packages/e2e/tests/till-partial-storno*"
  - "packages/e2e/tests/till-discount*"
---

# Rules and traps: Fiscal devices, the till and SUPTO: Cash register, sessions and stornos

Part of [`fiscal.md`](../fiscal.md), the rule of its area: POS end-of-day close and Z, one cash register (FR-21): counting rule, loadPosRows, freeze, cash_storno, immutability, own session, back-office sale joining a session, register steps and failure rule, till storno and partial storno (R3), credit-note refunds and the refund budget (FR-23 R2), return cost
Every section stands here as it stood there. Why each one exists: [`docs/history/fiscal.md`](../../../docs/history/fiscal.md).

## FR-09 — POS end-of-day close (2026-08-25)

- **Any fiscal failure reverts the session to `open`**, records `fiscalStatus:'failed'` +
  `fiscalError`, flips the device to `error`, and returns **503 `{code:'fiscal_error'}`** with
  a message distinguishing a connection failure from a device error. The day is never closed
  on a fiscal error. The one exception is a Z the driver refused because a sale is printing on
  it: nothing failed, so 409 `receipt_open`, the device untouched, and no failure on the session.
  ⚠ "A sale is printing" only while LGR's own turn is in flight (`device_busy`, an Eltrade's own receipt). A Tremol
  that refuses the Z with a receipt open (34h, 36h, 37h) answers a Z that holds the device's turn, which proves only
  that this process has no command out now: a sale of LGR's cut by a dropped bridge, a pod restart or a holder that
  moved pods leaves its receipt open (Tremol has no `cancelFiscalReceipt`), its sale `unknown` with its money counted.
  ⚠ **So the close never says the receipt is not LGR's, and never tells anyone to cancel it**: a cancelled sale of LGR's
  is a Z without a sale the session has (#1349, ninth review). When this process saw a receipt left open there
  (`receiptLeftOpen`) or a document printed on that device in that org is not proven (any session, every receipt type:
  `pending` whatever its lease, or `unknown`; a text receipt is none), it answers 409 `device_receipt_open_in_doubt` (it
  may be a sale of LGR's still in doubt, named: settle it under Cash Register Sales, then close again; with none named,
  also: if Cash Register Sales shows nothing in doubt, a manager finishes the receipt on the device; named or not, the
  words end so, eleventh review); otherwise 409 `device_receipt_open` (a manager finishes the receipt on the device, then
  closes again). ⚠ 36h ("Opened non-fiscal receipt") is never a sale: always `device_receipt_open` (tenth review).
  ⚠ A document still `pending` with its lease live and nothing sent yet (no `fiscal.attemptedAt`: only queued for the
  device's turn, which the Z holds) cannot be the open receipt: it is named apart as waiting to print (`waiting`, under
  either code), never "in doubt": nothing under Cash Register Sales settles it (eleventh review). LGR never cancels a Tremol receipt by itself:
  nothing on a physical one proves what that does. The automatic close leaves such a session as any wait (no print, the
  next pass looks again).

- `fiscalStatus: 'skipped'` when the warehouse has **no** active device (regal may run without
  one). A device that exists but fails is never silently skipped — only `closeWithoutFiscal`
  bypasses it, and only for admin/manager.

- **The close reads the printer gate too** (#1266). With it off and nothing holding the warehouse's
  device (`cash-register-till.ts#zIsTheDevices`), the close runs no Z: that Z is printed on the device
  by hand (regal-sf). The session closes as `skipped`, for its cashier too. Nothing is sent to the
  device, and the report is kept, not printed. The preview and the answer say `zOnDevice`, and the
  dialog tells the person to print the Z on the device. A device that is held still runs its Z, and
  with the gate on a device nobody holds is still the loud 503 above.
  ⚠ **Never on a session that carries LGR's Z** (an earlier close's, which printed and could not be recorded; #1349,
  eleventh review): its fiscal day was closed by that Z, and "print the Z on the device" was a second Z by hand. It
  closes as a close without a fiscal report does (`skipped`, keeping `zReportNumber`, `zReport`, `fiscalClosedAt`; no
  report printed), its cashier too, and the preview and the answer say `lgrsZ` (the dialog: "the fiscal day was closed by
  LGR's Z-report No. …"), never `zOnDevice`.

- Model: `closingBreakdown[{method,expected,counted?,difference?}]`, `fiscalStatus`,
  `fiscalError`, `zReportNumber`, `fiscalClosedAt`, `fiscalDeviceId`, and **`totalOther`**
  (mobile/voucher were accepted per transaction but never summed, so the close screen had no
  expected value for them). `closingBalance`/`expectedBalance`/`difference` keep their
  cash-only meaning — the JE overage/shortage handler reads them.

- The automatic close of a session somebody forgot, and its owed Z (FR-9.11 / FR-9.12, #1349), are in the part
  [`session-auto-close.md`](session-auto-close.md).

## FR-21 — one cash register (#171; R1–R5 on production 2026-10-27)

⚠ **R2 (#272–#274) is on master since 2026-10-26 and NOT deployed: the next deploy of master ships
it, whoever runs it.** That deploy needs four more steps (handover §5):
- the field check's baseline BEFORE it (`scripts/cash-register-field-check.ts`);
- `bun run migrate` on the build host after it (`0008-cash-register-copy`; `MIGRATIONS_AUTO` is
  off);
- the field check again;
- a device test in `acme-corp`.

- ⚠ **One counting rule, `services/biz/cash-register/counting.ts`**: a sale counts whether or not it
  was stornoed, a storno counts negative, nothing voided counts. A POS sale is `cancelled` only by
  its storno, so skipping `cancelled` rows AND subtracting the storno took the sale out twice — the
  session JE and the sales history both did. `keptByMethod` is what a row left in the drawer: card
  and other as paid, cash the rest of the total (change goes back in cash). Every new reader that
  sums cash-register rows uses both.

- ⚠ **No `POS-OUT` batch movement any more.** It was written `completed` without
  `confirmMovement`, moved nothing, and made SUPTO 18.8, FR-07 and FR-11.7c count every POS sale
  twice. Migration `0006` marks the old ones `recordOnly: true` and those readers skip the flag.
  A movement reader that sums quantities must skip `recordOnly` too.

- ⚠ **A cash sale's `lineTotal` is GROSS**, as everywhere the UI writes it. The till imports wrote
  the net; migration `0007` converts them, deciding per DOCUMENT (net lines sum to `subtotal`).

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
  Back-office cash sales behave as before. The one field that moves is the party (`contactId`): the slip
  prints no contact and SUPTO reads none from it; each change is audit-logged. A till sale, a joined
  back-office sale and a stornoed sale take one through `PUT /invoices/:id` whose body is `{ contactId }`
  (and `billingAddress` beside it, nothing else: `party-change.ts#isPartyOnlyBody`), which goes through
  `changeDocumentParty` and carries it to the sale's movement, its `cash_storno`s and its invoices (#1391,
  owner 2026-12-19); any other field is still 409. An invoice of the sale follows only if it named the sale's old
  customer: one made out to another buyer keeps it (only `cashSaleRef.contactId` moves). `billingAddress: {}` is no
  address; a new one with the same contact is written on the sale alone. A `cash_storno`, a payment receipt and a payment storno
  never move by themselves, a party-only body included: each follows its document's party
  (`immutability.ts#partyMovesAlone`; owner, 2026-12-08, `document/movement-party.ts`).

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
  ⚠ Only a press ends it, so "Complete sale" stays open for such a sale with no printer connected (`answerLost`).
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
- ⚠ **A sale whose request died is finished before anything reads its session's figures or reverses it**
  (`saleProgress`, `finishDeadSale`), printing nothing: the rows count it and its session does not. Dead means no
  `completedAt`, never "`pending`": a sale can stop after its print. The close runs it before `expected`, the
  preview adds what that would book, and the storno door runs it before `stornoRefusal`. What is left, live or
  whose finish threw, holds the close. A joined sale's transfers are on the document (`register.transfersToConfirm`).
- ⚠ **A sale with a УНП whose turn did not come tells its till why, on the code it keeps its basket on** (#1617, `unsent-sale.ts#keepDrawn`):
  `idempotency_in_progress` with `receipt_not_sent`, and the owed Z or `session_closing`, its lease let go. On `z_owed` or `session_closing`
  as the code, the till drops its key, and the next press sells the basket twice.

## A storno for every refund on a credit note (2026-11-01, FR-23 R2)

- ⚠ **The budget lives in one place, `cash-register/refund-budget.ts`, on the cited document**
  (`register.refundClaims`: storno, rate, cents), taken in one conditional update with the check that it
  fits. Not `_id` order: a claim that writes then reads cannot know what is written after its read, so
  two pods could both pass (§7). R3's partial storno feeds it with `takeBudget`.
- ⚠ **The newest receipt goes first by its moment, then by its id (`newestFirst`, #1852), never by the id alone**: an id knows the second, and its
  counter begins again from zero. The money (`drawOn`), the device asked (`devicesThatCite`) and what a refusal names (`onOtherDevice`, `whyNoCitation`) read the one order.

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

- ⚠ **With nothing to cite, the 409 `no_receipt_to_storno` says which case it is** (`no-citation.ts`, #1247).
  `whyNoCitation` returns the receipt's kind (`no_number`, `other_kind`) or, with no receipt in LGR, what the invoice
  says of its money: `unpaid`, `bank`, `imported`, `sale_no_receipt` (its till sale printed
  none, #1566), `none` (paid before FR-23) or `no_invoice`. The body names the
  invoice (`invoice: { id, number }`). A new `reason` needs its key in `NO_RECEIPT_KEYS` (`receipt-refusal.ts`) and in
  the four locales: without them the screens show the general words. On any of these the document form offers
  „Издай по банков път" (`refundGoesByBank`, `issue-by-bank`), which sets the method, saves and issues.

- ⚠ **A note on an imported invoice refunds at the counter by a storno of the receipt the other system printed**
  (#1248, `foreign-receipt.ts`; the owner, 2026-12-15). Only on an outgoing invoice that is imported
  (`isImportedDocument`), paid in full in cash or by card at the counter and not voided. On `no_receipt_to_storno` /
  `imported` the form and the refund dialog offer „Въведи бона" (`bringsForeignReceipt`, `BringReceiptDialog.vue`) to
  whoever holds `cash-sales.storno`: the cashier copies the УНП, number, date and time off the slip, and
  `POST /invoices/:id/foreign-receipt` (under that permission) stores them as `register.foreignReceipt`. `refundBacking`
  then counts the invoice itself as that receipt (`broughtReceipt`): the budget is the invoice's money per rate,
  claimed in the invoice's own `register.refundClaims`, and the storno cites the brought УНП, number and moment, on the
  device the УНП names. A partial counter payment printed nothing that splits by rate: it stays `imported`, by bank.
  `isImportedDocument` lives in `imported-document.ts` (`payment-receipt.service.ts` re-exports it), and
  `foreign-receipt.ts` reads it there: `payment-receipt.service.ts` imports `foreign-receipt.ts`.

- ⚠ **The door refuses before it writes**: 422 `foreign_receipt_refused` with `reason` `not_imported` (any invoice but
  an imported outgoing one not issued for a till sale), `not_at_counter`, `unp` (not in the fiscal form,
  `ED338085-1111-0082884`), `number` (not digits), `date` (not a moment in Bulgarian time, or in the future) or `device`
  (the УНП's device is not one of the org's); 409 `taken` when another invoice cites the same УНП, or the same device's
  number within 31 days. A new `reason` needs its key in `FOREIGN_RECEIPT_KEYS` (`receipt-refusal.ts`) and in the four
  locales.

- ⚠ **A brought receipt is corrected until a storno cites it, and never after**: the write's own filter asks for no
  claim on the invoice (409 `foreign_receipt_cited`), and `takeFromCited` reads the citation again after its claim
  (`citationMoved`): one corrected in between gives the claim back, and nothing prints (409 `foreign_receipt_changed`).
  Once cited, the invoice is frozen as one whose receipt printed (`freezeRefusal` → `foreignFreeze`: `fiscally_paid`,
  `foreign: true`): its total stays, and it is neither voided nor rolled back.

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

## A line discount at the till (owner, 2026-12-13)

- The till (`PosTerminalView`, `/cash-sales/new`) takes a line discount as an invoice does: the cart's cog opens the
  cash sale's line columns (`useInvoiceLineColumns('cash_sale')`, one choice per person and org, the cash-sale form's
  and its print's too); their Discount, off by default, puts a field on each line (`RegisterTerminal` `discountField`,
  emitting `discount`), and „Discount Total" shows while it is on or a line has one. No right of its own: whoever
  sells at the till gives one (owner: "like in invoices").
- ⚠ **What the till posts is `pos/till-sale.ts#tillSaleBody`**: each line's discount and `tillLineAmounts`, totals
  from `tillTotals`. The server needed nothing new; it prints the line with the device's own percent (`Б30.00*4,-10.00`),
  and a storno, whole or part, carries the discount (`integration/cash-sale-discount.flow`, e2e `till-discount.spec.ts`).
- ⚠ The field is taken as the quantity is: on leaving it, 0–100, Enter back to the search. A scanned code typed
  into it (8+ digits) goes to the search: left in place it would have been 100 % off the line.
