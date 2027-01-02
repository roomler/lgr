---
paths:
  - "packages/web/src/modules/invoicing/components/document-form/**"
  - "packages/web/src/modules/invoicing/composables/document-form/**"
  - "packages/web/src/modules/invoicing/composables/{document-issue,useDocumentIssue,print-settings,document-row-actions,useRowPrint}.ts"
  - "packages/web/src/modules/invoicing/views/*FormView.vue"
  - "packages/web/src/modules/invoicing/composables/order-form/**"
  - "packages/web/src/modules/invoicing/components/order-form/**"
  - "packages/web/src/modules/invoicing/api/**"
  - "packages/web/src/modules/inventory/composables/{product-doc-actions,useProductDocActions}.ts"
  - "packages/web/src/modules/inventory/components/ProductDocActions.vue"
  - "packages/ui-shared/src/components/{EntityFormShell,FormActionBar,ListScaffold,ListLoadError,RowActionsMenu,GRProductUpdateCell}.vue"
  - "packages/ui-shared/src/components/form-action-collapse.ts"
  - "packages/ui-shared/src/components/{ContactAutocompleteWithCreate,ContactDialog,ContactEditButton}.vue"
  - "packages/ui-shared/src/composables/{usePendingChanges,latest-only,row-key,confirm,useFormFeedback,load-failure,usePaginatedTable,useListQueryState}.ts"
  - "packages/ui-shared/src/format/**"
  - "packages/config/src/price-precision.ts"
  - "packages/reporting/src/pdf/{invoice,stock-movement}.pdf.ts"
  - "packages/reporting/src/pdf/line-format.ts"
  - "packages/reporting/src/excel/**"
  - "packages/api/src/controllers/fiscal-device.controller.ts"
  - "packages/tests/src/unit/{document-form-parts,document-form-actions,invoice-handler-size,order-form-size,one-formatter,fields-and-dialogs,list-place,product-doc-actions}.test.ts"
  - "packages/tests/src/integration/document-form-flow.flow.test.ts"
  - "packages/e2e/tests/{document-form-actions,fields-and-dialogs,list-place}.spec.ts"
---

# Rules and traps: Invoicing documents: The document form and its UI

Part of [`invoicing.md`](../invoicing.md), the rule of its area: save, issue, print and get paid on the document, the form's parts, pending-changes guard, latest-only, load errors and refusals, row keys, one formatter, four-decimal prices, app confirm dialogs, a list keeps its place, one issue path, notes from an invoice, the two action bars, an article starts its documents (?productId=), the order forms' base, typed API modules, PUT /fiscal/device status
Every section stands here as it stood there. Why each one exists: [`docs/history/invoicing.md`](../../../docs/history/invoicing.md).

## Issue, print and get paid on the document (2026-10-26, FR-22 slice 2a: FR-22.16–.22)

- **A save that finishes returns to the list** (#1264, owner 2026-12-15; until then FR-22.16 kept the form open), on
  every invoicing document form but the cash sale, which FR-21 owns. „Запази", „Издай", „Запази и издай", „Издай и
  печатай" and a bill's „Запази и получи" go to `config.listRouteName` through `parts/saving.ts#leaveToList`, never
  `router.back()`: `markSaved()` has taken the clean state, so the leave does not ask, and the list recalls its place
  (`list-query-memory`). „Издай и печатай" leaves only once its print came (`onExportSingle` answers whether it
  printed). The form stays while the person is still needed: a validation error, a refusal, the transfer dialog, the
  payment-method question, an overlap question (the dispatch's „issue anyway" and the receipt's „receive anyway"
  leave once answered, „link" stays), a fiscal receipt that failed or is in doubt, a delivery receipt still due
  (`useDocumentForm#waitsOnForm`). A save made on the way to something else (`saveIfNeeded`: print, attach, a
  conversion, an issue that is then refused) moves a new document onto its own edit route, as before. The views key
  `DocumentForm` on `document-form/useDocumentRouteKey`: a different document remounts the form (Vue Router reuses the
  view when only the id or query changes, so A's form used to stay up under B's address), and the form's own create
  keeps it (`onCreated` → `adopt`) — it goes on issuing or printing what it made.
  ⚠ `usePendingChanges`' leave guard now FOLLOWS the route record: `onBeforeRouteLeave` binds to
  the record of the moment, and after new → edit in the same form it never ran again.

- **A document is issued or received only with its party** (#1263, owner 2026-12-15). `config/document-party`
  holds the rule (`missingParty`: a cash sale and an invoice made for one are exempt) and the code
  `contact_required`. The form asks before anything happens (`parts/saving.ts#partyChosen`, first in
  `onIssueAndPrint`, `issueFromForm` and `onSaveAndReceive`: no Print dialog, no save), says why on the refusal
  line (FR-31.8), marks and focuses the picker (`ContactAutocompleteWithCreate#markRequired`), and drops what it
  said once a party is chosen; `useDocumentIssue#issue` asks too, for a list row's issue. The server refuses on
  every path, `/send` (`document-checks#partyRefusal`) and a bill's `/receive`, `422 { code: 'contact_required',
  party }`, and the shell's refusal translator says it by its code. ⚠ The server asks it AFTER the overlap questions
  and before the counter, the claim and the number: a question issues nothing, and its link writes the party the
  document lacks (FR-22.31a, FR-22.61), so a bill's Receive on the list still asks who; „anyway" is what is refused.
  A draft may still lack one: only issuing and receiving need it.

- ⚠ **Saving never switches the guard off** (FR-31.1, 2026-11-16). `markSaved()` takes the clean state again and
  keeps guarding: it used to raise a flag nothing lowered, and on the eight forms that stayed open after a save
  (movement, count, price list, warehouse, category, POS device, timesheet, payroll run) an edit made afterwards
  was dropped on leaving without a word. The movement form returns to its list since #1264, and stays only when
  its confirm was refused.

- **`useDocumentForm` is built from parts** (FR-32.22): `document-form/parts/` (state, totals, lines, product-update,
  pricing, products, party, load, status, print, saving, issue), each at most 500 lines, a part reading only the
  parts before it; the composable keeps the bars' actions, what starts a print, the „Складова разписка" print and
  `issueFromForm`, and returns what it always did. ⚠ The parts are called in the order their hooks register, and
  the form's `onMounted` (`load.ts#mountForm`) is called last: `usePendingChanges` (state) registers its own
  `onMounted` first, and the clean state is taken when the load resolves (FR-31 A1). `unit/document-form-parts.test`
  holds the order and the sizes; `unit/document-form-actions.test` reads the actions and the print in
  `useDocumentForm.ts` itself, so those stay there.
- ⚠ **A document being edited takes no input until its load has resolved** (#1260): `usePendingChanges#recordLoadPending`
  is true until `markLoaded` (`load.ts#loadDocument`) succeeds, and `EntityFormShell` then shows a progress line,
  disables and makes inert the fieldset around the banner and the lines, and shows the actions disabled. Everything
  `onMounted` awaits before the load (`Promise.all` of the contacts, the warehouses, the related invoices, the GR
  categories) and everything `apply` awaits (the contact, a bill's seeded lines) keeps the form locked: a fetch there
  that throws instead of catching leaves it locked for good. A browser test types once the field is enabled: `fill` and
  `click` wait for that, `focus()`, `press` and `pressSequentially` do not.

- **The latest question wins** (FR-31.4): a search, a list page or a price lookup goes through
  `ui-shared/composables/latest-only.ts#latestOnly`, one wrapper per consumer. Only the latest call's answer is
  delivered; an earlier one's answer and error are dropped and its request aborted (`signal`), and `useHttpClient`
  says nothing of an abort. ⚠ A late answer to an earlier word once put the wrong article on a line on Enter.

- **A failure is said, and stays** (FR-31.6 to .9). `EntityFormShell` takes `load-error` (`loadFailureOf`:
  `not_found` / `forbidden` / `failed`) and shows that with Back and Retry (`@retry`), and no field and no action;
  `refusal` is an alert at the top of the form until `@dismiss-refusal` or the next success. A form gets both from
  `useFormFeedback()`; `refused()` says it on the message line too (where it was said before), and `succeeded()`
  withdraws it from both, so a success never waits behind a refusal that is no longer true. ⚠ A load that swallows its error (the document form's did) looks like an empty draft.

- **A line grid keys its rows by the line** (FR-31.12): `:key="rowKey(line)"` (`ui-shared/composables/row-key.ts`, a
  `WeakMap` on the line object, never a field on it), never by position: removing a row gave the rows below it to
  other lines, with their open menus, typed text and focus, and made them load again.

- **One formatter** (FR-31.13): money, numbers and dates go through `ui-shared/format` (`formatMoney`,
  `formatNumber`, `formatDate` / `formatDateTime`, `formatPrice`, `intlLocale()`), in the app's language
  (`declareLanguage` sets it). ⚠ No UI file names a formatting locale (`'bg-BG'`) or calls `toLocale*`, `Intl.*Format`
  or `numberFormat(` outside `ui-shared/src/format/`: `unit/one-formatter.test.ts` fails, with an empty allow-list.
  Dates are `dd.MM.yyyy` (bg, de, mk) and `dd/MM/yyyy` (en); a list shows `formatDate(x)`, never `x.split('T')[0]`.

- **A price keeps eight decimals and shows four at least; a quantity keeps eight and shows what it holds; an amount
  two** (owner, 2026-12-07: "All prices should always be displayed at 4 decimals on every screen"; 2026-12-15, #1254:
  "lets go with 8 decimal places and also price and qty froms allow up to 8 decimal places in all the number
  controls"). A price is a per-unit figure: a line's unit price, an article's buying or selling price, a tier's, an
  order line's expected price, a price offered in a picker or the explain dialog. It keeps `PRICE_DECIMALS` (8) and
  shows `PRICE_MIN_DECIMALS` (4) at least: `formatPrice` and every price field (`DecimalField
  :decimals="PRICE_DECIMALS" :min-decimals="PRICE_MIN_DECIMALS"`) show `12.5000` and `0.00012345`; the document PDFs
  print it so (`formatPriceText`: `invoice.pdf.ts`, `stock-movement.pdf.ts`, the list and cash-register exports) and an
  Excel price cell carries `NUM_FMT.price` (`#,##0.0000####`) with the figure unchanged. A line's quantity keeps
  `QTY_DECIMALS` (8) and shows what it holds (`formatQuantity`, `formatQtyText`, `NUM_FMT.quantity`); the till's cart
  and the cash sale keep `FISCAL_QTY_DECIMALS` (3), what a fiscal device prints. Line totals, VAT, totals, payments
  and balances keep two. What goes to a fiscal device is the device's (`fiscalUnitPrice`, the drivers; a line finer
  than it prints as one amount: `fiscal/payment-receipts.md`). The rule reaches past the documents: the catalog
  (`formatUnitPrice` is `formatPrice`), a unit or average cost (a movement line, the product ledger, stock and
  valuation), the receipt's product columns (the shared `GRProductUpdateCell`) and the Reports module, where a per-unit
  column is typed `price` (`report-registry.types#ColumnType`: runner, sheet and PDF print it to four at least and
  eight at most, and a report's pipeline `$round`s it to `PRICE_DECIMALS`, a quantity to `QTY_DECIMALS`) and an amount
  stays `money`.
  ⚠ A `DecimalField` without `minDecimals` shows every one of its `decimals` at rest: a price field without it reads
  `12.50000000`, a quantity field without `:min-decimals="0"` reads `2.00000000`.
  ⚠ A price FIELD in a fixed-width column is cut, never widened: `9999.9999` is 76 px of the field's 16 px digits, and
  the form's 8 px field gutters (`EntityFormShell`) take 16 px of the column. The receipt's line table drops those
  gutters for its number fields and keeps a product-update column at 88 px or more; measure a new price column at
  1341 and 1366 px, the right panel open and closed, before shipping it.

- **The app asks, never the browser** (FR-31.17): `await askConfirm({ text, confirm: t('common.delete'), danger: true })`
  (`ui-shared/composables/confirm.ts`). ⚠ `unit/fields-and-dialogs.test.ts` fails on `confirm(`, `alert(` or
  `prompt(` of the browser, and on a new raw `type="number"` input: a figure is a `DecimalField`, which takes a comma.
  ⚠ Without `blank` an emptied one tells its form 0: an optional figure, or one the form asks for, needs it (#1882).
- ⚠ **A typed text that is no figure is never replaced in silence** (#1882; the reader, `config/price-precision#readFigure`:
  null for nothing, NaN for „3,,50"). `DecimalField`, `PriceCombobox` and `TaxRateCombobox` keep it, marked. `EntityFormShell`
  and `useAfterScans` do not run an action over one; a dialog (the Print dialog's new delivery too) or a page with its own button asks
  `if (!figuresRead()) return` first (`ui-shared/composables/typed-figures.ts#useFigures`).
  ⚠ A `v-if` that a person can turn off takes the field and its text away, and the 3 of „3,,50" is saved: the fold or the switch asks
  first (`staysOver`, or `figuresRead` of the fields that go: `OrderTree#show`). ⚠ What hides a field without taking it away opens for
  it (`way-to-field.ts`): a new folding card calls `providesWay`, a `v-tabs-window` needs its page to follow `update:model-value`.
- ⚠ **What puts a text back into a figure's field by script asks `readFigure` for it** (#1882): a number field handed „1 234,5" is empty, and 0 was
  stored (`line-scan.ts#takeBack`). ⚠ A changed `modelValue` does not clear a marked price (#1892: it may be a late answer): `given` or another article does.

- **A list keeps its place** (FR-31.18): every list on `usePaginatedTable` passes `urlSync: true`, and each filter a
  control on the page sets is a `useListQueryState` key, declared before the table. ⚠ `unit/list-place.test.ts` fails
  on a new table without it (a picker dialog and a record's own rows are its two listed exceptions) and on a settable
  filter left out of the address. Movements, Stock levels and Inventory counts are on `ListScaffold` (FR-31.19): the
  column picker, columns kept by route name, addresses as before.

- A list on `usePaginatedTable` / `useProductList` never throws a failed request any more: it puts it in
  `pagination.loadError`, and `ListScaffold` (or `ListLoadError` in a table of its own) says it with Retry, never "no
  data". An error on the message line (`useSnackbar`) stays until closed, and messages queue.

- **One issue path** (FR-22.17): `web/src/modules/invoicing/composables/document-issue.ts` holds the requests (the
  document, `/stock-availability/check`, `create-transfers`, `/send`) with no Vue in it — the
  integration test drives the same functions — and `useDocumentIssue` adds the transfer dialog, the
  idempotent `/send` and the messages. The sales list's „Изпрати", the form's „Издай" / „Запази и
  издай" / „Издай и печатай" and the cash-sale form's pre-create check (`useStockTransfer`) use it.
  A proforma is never stock-checked, nor is a credit note: its return brings the goods in. Refused, or the transfer dialog closed: nothing prints, and the
  draft says why (`issueError`).
- ⚠ **Two switches let stock go below zero, and neither reads the other** (#1240). The org's „Allow Negative Stock"
  (`settings.inventory.allowNegativeStock`, default false) is read by the server in `createInvoiceStockMovement` and
  `reverseInvoiceStockMovement` (`orgAllowsNegativeStock`), and the stock check answers it as `negativeAllowed`: the
  issue is then held only where a transfer is on offer (`holdsIssue`), and the dialog's „Издай без прехвърляне" goes on
  without one. The till's is `settings.cashRegister.allowNegativeStock` (unset = allowed, FR-21.16); the cash-sale
  forms show the dialog without `negativeAllowed`. The imports pass `allowNegative` themselves.

- **„Печат" prints in one click** with the user's last settings (`lgr:doc-print:<user>:<org>`:
  format, mode, columns — never the companion documents); „Печат с настройки…" beside it opens the
  dialog on them (`ExportDialog` `initialColumns`), its columns folded. An edited document is saved first. A printed
  draft says ЧЕРНОВА, as one copy, without its DRF- number (`invoice.pdf.ts`).

- **A note from its invoice** (FR-22.21): „Кредитно известие" / „Дебитно известие" on an issued
  invoice or bill open `…/new?type=credit_note|debit_note&relatedInvoiceId=`, which starts as the
  invoice (`noteFromInvoice`: customer, the invoice, currency and rate, payment method, lines as
  sold). ⚠ The customer is set without `onContactChange`: its price re-resolution would replace the
  prices the invoice charged.
- ⚠ **A note whose invoice is picked in the form** („+ Нов", then the invoice: `relatedInvoiceAutofill`,
  `parts/party.ts`) takes its lines AND its payment method (#1247). Without the method it kept the form's default,
  cash, on an invoice paid by bank, and its issue was refused for a cash refund nobody had taken. A field copied
  from the invoice is copied on both paths, this one and `noteFromInvoice`. Since #1339 both are `noteFromInvoice`,
  customer, currency and rate included.
- ⚠ **A note's line copied from its invoice keeps the price the invoice charged** (#1339): `chargedPrice` on the line
  (`linesFromRelatedInvoice`, a copied note's lines, a saved note's lines). `reResolveLinePrices` (a pick of the
  customer) skips it and „Automatic" for all lines puts it back on that price; only another article on the line
  (`onProductSelected` drops it) or a price the user chooses replaces it. The invoice picked first and the customer
  after re-priced every copied line at today's selling price (demo: sold at 1.00, the note said 20.00). A new bulk
  re-pricing of the lines must skip `chargedPrice` too. Never sent: `buildPayloadLines` names its fields.
- ⚠ **A credit or debit note's Reason box is `reason`** (`notesFieldModel: 'reason'`, both directions), and an outgoing
  note's form writes „Словом" there. Until #1253 neither the model nor the bodies of `POST /invoices` and
  `PUT /invoices/:id` named it, so every save dropped it and answered 200 (a body schema is a whitelist:
  `warehouse/products.md`). A field the form binds needs its place in the model and in both bodies. It prints in the
  PDF and the Excel as „Основание" (`reporting.md`).

## One list of actions for a document's two bars; „Издай и печатай" asks how to print (2026-11-15)

- **One list, drawn twice.** `DocumentForm` hands `barActions` to `EntityFormShell`, which draws it
  under the title and, with `bottom-actions`, again at the foot (`ui-shared/FormActionBar.vue`). The
  list is `useDocumentForm#formActions` (the document's own steps) with e-mail, Print and a bill's
  „Складова разписка" put in before Import (`document-form/form-actions.ts#withOutputActions`). There
  is no second place that decides what a bar offers: ⚠ never add a button to the form's body or to one
  bar. `FormAction` grew what those buttons needed: `key`, `testId`, `title`, `disabledHint` (shown
  while disabled: e-mail on a draft), `more` (the split button's second half: Print's options),
  `note` (the last-sent chip), `collapse`.

- **Save is offered in every status**, in both bars (the cash-sale terminal apart): the foot always
  had it, the API takes an edit in every status, and `editSaveGate: 'draft-only'` (the sales invoice)
  now only keeps Import off an issued one. So Ctrl+S saves an issued invoice too.

- **The status line names a status on no step as itself** (#1270, `configs.ts#statusLine`): voided, cancelled, and
  converted where the type has no such step, with the list's word (`invoicing.status.<status>`), and no step current.
  It fell to the first step until 2026-12-15, so a voided invoice read „Чернова" on its own form. A status added to
  the model needs that word in the four languages: `unit/document-status-steps.test.ts` walks every status on every
  form.

- **One line where it fits** (`form-action-collapse.ts`, `COLLAPSE` in `form-actions.ts`): an action
  with a `collapse` rank gives up its label for its icon when the row would wrap, the rarest first
  (import → attach / a draft quote's converts → debit note → credit note → stock receipt → e-mail →
  print); Save, issue, receive and a payment never do. The label stays as `aria-label` and tooltip, so
  ⚠ find a bar's button by role and name, never by its text. A row that is two lines even as icons
  (a phone) shows every label and wraps.

## An article starts its documents: „Заприходи", „Продай", „Резервирай" (2026-10-26, FR-22.47)

- **Rules**: `web/src/modules/inventory/composables/product-doc-actions.ts` (pure, `unit/product-doc-actions.test`).
  Each action IS the „+ Нов" form's PAGE_REGISTRY row, so it is offered exactly to whom that form's
  Save is (§5.8: Заприходи `inventory.write`; Продай and Резервирай `invoicing.write`). A service
  (`trackInventory: false`) is never received or reserved; a deactivated article's Продай and
  Резервирай are listed disabled, the reason in a tooltip; Заприходи stays. Into another app the
  action is an `href` from `appHref`, in this one a route (`useProductDocActions`); `RowActionsMenu`
  takes `href`, `disabled` and `hint` for that.

- ⚠ **The `?productId=` contract**: a NEW document opened with it starts with that article on its
  first line, filled by the very handler a pick on the line calls — never a hand-built line, which
  would skip the pricing chain, the stock shown or the staged product update. It runs after the
  form's own defaults, so the line sits in the right warehouse, and stays in the URL (as `copyOf`
  does): a reload starts the same document again.

## One base for the two order forms (2026-11-18, FR-32.23, #797)

- **Where it lives.** The supplier order (`OrderFormView.vue`, ORDO) and the customer order
  (`InternalOrderFormView.vue`, ORDI) stand on `composables/order-form/useOrderFormBase.ts`: the number and status on
  the screen, the reservations and invoices the GET returns, the contact pools and the warehouses, Delete, the number
  a new order gets, and the order-wide actions with Cancel and Complete asking first. `components/order-form/` holds
  the foot both share (`OrderFormFooter`: notes, terms, tags, the totals and Save) and each form's own cards and
  dialogs; `composables/order-form/` holds each form's body, its load and its tree's cells. `unit/order-form-size`
  holds each form to 900 lines (they were 1 544 and 1 564).
- **Save, Send and Confirm return to the order's list** (#1264, owner 2026-12-15) through `useOrderFormBase#backToList`.
  „Изпрати поръчката" and „Потвърди" save what was typed first (ORDO `save(true)`, ORDI `saveIfNeeded`): a send that
  left unsaved edits behind would be asked about on the way out. A refused save or action stays on the order.
  Complete, Cancel, Generate and Convert keep their own way.
- ⚠ **A form's `usePendingChanges` stays in the view, after `useOrderFormBase` and before its `onMounted`.** The clean
  state is taken when the load resolves (FR-31.2, `snapshotPending()` at the end of `loadOrder`): a base that
  registered the guard or the mount itself would change the order the hooks run in.
- ⚠ **Code moved from a `.vue` into a `.ts` file is linted for floating promises.** oxlint reads the `.ts` files, not
  the script blocks of `.vue` files: a `router.push(…)`, a `nextTick(…)` or an action left unawaited there is written
  `void …`, as `useOrderFormBase#deleteOrder` does.

## Typed API modules (2026-11-18, FR-32.24, #797)

- **Every request of the invoicing module is a function of its `api/`** (the rule is `web-app.md`'s). The order forms' base
  is handed its order's routes by its form (`OrderFormSpec#routes`: `api/orders#supplierOrderRoutes` or
  `api/internal-orders#customerOrderRoutes`), not a path to build.
- ⚠ **A document's one read (`GET /invoices/:id`) names its contact, or gives its id.** `contactId` is `{ _id,
  companyName… }` when the contact exists and the stored id when it is gone: read it by `typeof`, as
  `document-payload#contactIdOf` and `load#loadDocument` do. The model has no `supplierInvoiceNumber` (a bill's number
  is `reference`) and no `date` (a document's day is `issueDate`).
- **`PUT /fiscal/device/:id` names `status`** (fixed 2026-11-18: it did not, and the device pages' status
  writes, `api/fiscal-devices#recordFiscalDeviceStatus`, were dropped with a 200). ⚠ The till writes none (#1598): the
  server records its printer by itself, and a cashier is refused the PUT. It takes the model's enum,
  `online | offline | error`; anything else is a 422. ⚠ **A written `error` stops sales**: a device in `error` that no
  bridge holds makes every sale on it a 503 until a connect or an `online`/`offline` write clears it. The create takes
  the form's `isActive` (default true). A device's warehouse is the model's required field: both schemas refuse `null`,
  and the form cannot clear it.

## The party edited from the document (owner, 2026-12-13)

- **„Edit contact" (`mdi-account-edit`) stands beside every document's party**: the document forms, right of „Create New
  Contact" (the picker's `openEditDialog`); the stock movement, the orders' supplier and customer, and a reservation's
  client (`ui-shared/components/ContactEditButton.vue`). It shows for a chosen contact to a person with `contacts.edit`
  (`v-cap`), on an issued or booked document too: it edits the contact, not the document. The server's check decides.
- **One dialog creates and edits** (`ui-shared/components/ContactDialog.vue`). An edit reads the contact by id and saves
  `PUT /invoicing/contact/:id` with `buildContactPayload(contactDialogForm(…), 'update')`, which names only the fields the
  dialog shows: the notes, the МОЛ, the other names, the tags and the payment terms stay as stored.
- ⚠ **After the save the form takes the new data without `onContactChange`** (`parts/party.ts#onContactUpdated`): the
  picker shows it and the document keeps its `contactId`; a new document or a draft re-takes the billing address, an
  issued one keeps the party data it was issued with; no line is repriced (`onContactChange` re-resolves the prices, and
  a fixed name must not change one). `unit/document-party-contact-edit.test.ts` and `e2e/contact-inline-create.spec.ts`
  hold it.
- ⚠ **Another party on an ISSUED document keeps its lines and its total** (#1391, owner 2026-12-19). `onContactChange`
  re-prices (R6, the document price, the last price) only a new document or a draft
  (`document-form/contact-change#repricesOnContactChange`); in any other status, with or without a receipt, only the
  party moves, and the billing address and the related-invoice candidates still follow it. A printed receipt freezes
  the total: a party change that re-priced was refused `409 fiscally_paid` (prod INV-3000102352). A new path that
  re-prices on a change of party asks the same helper. A saved cash sale counts as issued whatever its status: its
  terminal keeps the party field open (a storno or a payment receipt does not), and its Save sends `{ contactId }`
  ALONE (`parts/saving.ts#onSaveParty`): a till's sale refuses any other field `409 register_document_immutable`.
  ⚠ A restore from Pending Changes (`?restore=`) brings back the fields alone: on a stored document `load.ts#mountForm`
  reads it first (`loadDocument`), and the kept edit goes over it; without it the status stayed 'draft' and a restored
  issued document re-priced on a party change.
- ⚠ **A restored note keeps its own lines and amounts** (#1793): `load.ts` calls `party.ts#takeKept` right after the
  restore, before the watcher on `relatedInvoiceId` runs, or the invoice is copied over them. The type of a restored new
  document is its entry's (`kept-type#keptDocumentType`), then the address's. A new invoice restored with a
  `relatedInvoiceId` was a note the panel had brought back as an invoice: the form says so (`keptFromNote`).
- ⚠ **Pending Changes replaces no entry but the form's own** (#1801, FR-31.25): `capture`'s `from`, the entry the form was
  restored from or last kept as. By kind or by record a second new invoice took the first one's place. `capture` returns
  null when there is no room (50 entries, or the browser's storage) and drops nothing; `askOrKeep` asks and names what goes.
  A closing tab writes its entry under a key of its own (#1808), and the next tab puts it in the list: a tab sees another's
  write some milliseconds late, so two closed at once wrote each the whole list and lost one, reading it first or not.
- ⚠ **Leaving wins over what is not sent yet** (#1898, `ui-shared/composables/leave-first.ts`): a document was stored and kept as new. What waits
  before it sends registers with `waitsToBeSent` and awaits `leaveAnswered()`; `saving.ts#persist` asks `stillHere()` last, after every check that
  asks the server. A new step before a request goes above that line, never under it.
- ⚠ **A leave that did not come about must be taken back** (`usePendingChanges.ts#letGo`): "left" stayed true after a page whose file did not load
  (every tab open over a release), and every Save was refused for good. The move's own end takes it back, `afterEach` or `onError`; never the end of
  another move. A question replaced by a second one is answered `replaced`, and `leaveAnswered` ends with the question on the screen.
- What fills a form goes through `party.ts#readSource`: a save waits for it, only the last one asked for may refuse, and a form kept before it came
  says `sourceUnread`, so opening it reads the source again. Set that flag false in the same turn as the lines, or they come twice.
- ⚠ **Lines from another document go on a form through `party.ts#linesWithOwn`** (#1898), never beside what is there: a note held its invoice's lines
  twice. Each says where it came from and what it said then (`sourceLine`, kept with the entry, never sent): it goes with its document,
  a changed one too, and comes back changed only with that same document: left on another, it was issued with a line too many. A line typed by hand
  stays. A choice for all lines at once is no change of a line: a new one belongs out of `says`.
- ⚠ **A note never names an invoice whose lines it could not read** (#1915): it was stored with the lines of the one before. `party.ts#invoiceNotRead`
  empties the field and says which it was; `unreadInvoice` holds it, and `getFormData` still gives its id, so the kept entry reads it again. The field's
  own search text is emptied too (`relatedInvoiceText`): it went on showing the number with no value behind it.
- ⚠ **What fills a form later never writes over a line by its place** (#1914): `form.lines[0]` had the scanned article on it by then, which was lost, and
  its price went to the other. It takes the first free line; `awaitsArticle` keeps the first one free from the scanner (`lineForScan`'s `firstKept`).
- ⚠ **What tells one new document from another is `useDocumentRouteKey#newDocumentKey`** (type, related invoice, copy,
  article): a move that changes it is a leave and asks (`opensAnother`). So the type buttons move the address first and the
  form follows (`pickType`): setting the type first unmounted the form before its guard was asked. A new thing a document
  starts from goes in that key.
- ⚠ **A field typed outside `form` goes in the guard's `getFormData`** (#1801: the two print notes), or it is neither asked
  about nor kept, and out of `setFormData`'s spread into `form`, whose fields go out with a save.
- ⚠ **What is on the screen is what a button acts on** (#1808): an action on the stored document runs through
  `saving.ts#onStored` (e-mail, payment, a note for it, deliveries, attach, the bill's stock sheet), an order's through the
  guard's `saveFirst`, a movement's through `stored-first.ts`. Ask the guard's `unsaved`, never `isDirty()`: that is the
  leave question, and a kept edit opened again answers it false. New actions go in the list of `unit/kept-record.test.ts`.
  Payroll's Approve is off while the run is unsaved: its amounts were calculated for the stored period.
- ⚠ **A kept edit says when its record was changed since** (#1808, every form of a stored record): `KeptRecordAlert`, drawn
  by `EntityFormShell`, and `mayWrite` reads the record again before the save. The server compares nothing: an old page, an
  importer and the till name no revision. Without `mayWrite` the notice shows and the save writes over all the same (the
  journal entry did). Two reads are compared by the keys the form fills (`kept-record#stampOf`): a field that changes by
  itself (a name looked up, a balance) stays out of `getFormData`, or every kept edit is called changed.
- ⚠ **A form's field the record keeps under another name is said in `record.heldAs`** (#1815; `null`: the page's own). Compared
  under the form's name alone, a colleague's discount of the whole document, an asset's useful life and an entry's whole header
  were compared with nothing: no word of the change, and Save undid it. `unit/kept-record-names.test.ts` reads every form.
- ⚠ **No clock of the computer decides whether a record was changed** (#1815): the server's `updatedAt` and the stamp do. A form
  that stays open after its save hands the answer to `noteRead` before `markSaved()`; without it the next kept edit knows
  nothing of its record, and says so (`unknown`). A status that moves by itself (a payment) goes through `statusOf`.
- ⚠ **A kept entry is named by `getPreviewFields`**: number, party, first article (`kept-preview`), never
  a type, a currency or a count, which two of a kind share. A new form's `entityType` needs its word under
  `pendingChanges.kinds` in the four languages (`unit/kept-preview.test.ts`).

## The price's list opens as its field takes the cursor (2026-12-30, #1833)

- ⚠ **An open list keeps its keys** (`useGridNavigation` returns on `aria-expanded="true"`), and Vuetify opens the price's
  list on focus once its prices are there: a key of the grid that has to work from the price field is let through by name,
  as Tab off the last field is. A test that presses it at once meets a list still closed: wait for `aria-expanded`.

## Past 60 lines a row out of view is text (2026-12-30, FR-30.33, #1833)

`DocumentLineTable` keeps a `<tr>` for every line, but past 60 lines only the rows near the screen hold fields
(`ui-shared/composables/rows-in-view.ts`); the rest are `DocumentLineText`.

- ⚠ **A field that asks for something asks only while it is drawn.** A line whose price is not answered yet stays drawn
  (`unfinished`); a new cell that loads or works out a value of the line names its wait there, or a line out of view never
  gets it and the total is wrong until somebody scrolls. Better: work it out in the form's parts, not in a cell.
- ⚠ **A new column gets its words in `line-text.ts`**, and what hangs under a field its place in `DocumentLineText`: a row
  must keep its height when its fields come.
- ⚠ **Code that puts the cursor in another row draws it first** (`drawRow`; `useGridNavigation` and the scanner's `focusQuantity`
  do). A browser test scrolls to the row (`scrollIntoViewIfNeeded`) before it looks for its field.
- ⚠ **What a field holds and its line does not goes with the row.** A text that is no figure keeps its row drawn
  (`typed-figures.ts#textStandsIn`), and the row a person leaves stays until its fields have told what they hold: without them
  „3,,50" was saved as 3, and a price typed and not entered was lost. A new field that keeps something to itself says so there.
- ⚠ **A price that got no answer is not `answered`**: its row stays drawn, and Save says so (#1895). Drawn again, a price field asks
  nothing, and opened then it only shows its list: the line keeps its price.

## What a line asks goes with the other lines' questions (2026-12-30, FR-30.34, #1833)

- ⚠ **`resolvePrice` and `fetchPriceOptions` gather what is asked in one moment** (`ui-shared/composables/asked-together.ts`). A loop
  that awaits each line's price before it asks for the next undoes it: put the articles on their lines first, then ask with `Promise.all`.
- ⚠ **The two `/for-lines` routes read the org's articles themselves** and answer null for another's; their answers pass the same
  redaction as the ones for one line. A change to `redactResolution` or `redactPriceOptions` goes to both.
- ⚠ **Each line keeps its own rules** (`products.ts#afterPick`): its own wait for a save, its own typed price, its own article by then. Only the
  requests are shared, never one wait or one check for all lines: that would put a price over a typed one.
