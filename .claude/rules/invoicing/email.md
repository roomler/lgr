---
paths:
  - "packages/services/src/biz/doc-email/**"
  - "packages/services/src/biz/email.service.ts"
  - "packages/services/src/biz/relay/outbox-worker.ts"
  - "packages/services/src/biz/route-class.ts"
  - "packages/services/src/biz/route-permission.ts"
  - "packages/config/src/access/routes.ts"
  - "packages/config/src/doc-email.ts"
  - "packages/db/src/models/email-log.model.ts"
  - "packages/api/src/invoicing/lib/{doc-email,email-guards,invoice-pdf}.ts"
  - "packages/api/src/invoicing/controllers/{doc-email,invoice-export}.controller.ts"
  - "packages/api/src/warehouse/controllers/movement-email.controller.ts"
  - "packages/api/src/warehouse/lib/movement-email*"
  - "packages/reporting/src/stock-movement.i18n.ts"
  - "packages/ui-shared/src/components/{BatchEmailBar,SendEmailDialog}.vue"
  - "packages/ui-shared/src/styles/list-fit.css"
  - "packages/web/src/modules/invoicing/components/DocEmailBar.vue"
  - "packages/web/src/modules/invoicing/composables/{doc-email-access,useRowEmail}.ts"
  - "packages/web/src/modules/invoicing/api/document-email.ts"
  - "packages/web/src/modules/invoicing/views/InternalOrdersView.vue"
  - "packages/web/src/modules/inventory/views/MovementsView.vue"
  - "packages/web/src/modules/inventory/composables/movement-email-access.ts"
  - "packages/tests/src/**/*email*"
  - "packages/e2e/tests/{batch-email,movement-email}.spec.ts"
---

# Rules and traps: Invoicing documents: E-mail of documents

Part of [`invoicing.md`](../invoicing.md), the rule of its area: FR-10 e-mail of one outgoing invoice, a list's ticked documents by e-mail (invoices, customer orders, stock movements), who mails what, the doc-email engine and packing, refusal order, outbox settling, never "send" in a route
Every section stands here as it stood there. Why each one exists: [`docs/history/invoicing.md`](../../../docs/history/invoicing.md).

## FR-10 — email an outgoing invoice (2026-08-25)

- `EmailLog` gains `status`/`error`/`entityType`/`entityId`/`attachmentNames` and logs
  **failures too**. Attachment CONTENT is never stored (asserted in a test).

- `POST /invoicing/export/:id/email` — sibling of the single export, sharing
  `lib/invoice-pdf.ts#renderInvoicePdf` so the attachment is byte-identical to Print (the
  extraction is refactor-only; the 46 export tests stay green unmodified).
  Guards: `canWrite` (read-only roles incl. `nra_auditor` → 403), outgoing only (422),
  **draft blocked** (422 — a `DRF-` number in a customer inbox is worse than no email),
  60s duplicate-send guard (429), `not_configured` → **503, never a fake success**,
  provider failure → 502.

- ⚠ **Naming landmine**: `POST /invoices/:id/send` already means *issue the document*. The
  email action never uses "send" in a route. ⚠ **i18n landmine**: `invoicing.email` is an
  existing *string* key — the new keys live under `invoicing.sendEmail.*` (the seeding script
  asserts this before writing).

## A list's ticked documents by e-mail (2026-11-16)

- ⚠ **A refused DOCUMENT is a row of a 200, never the request's status**: a draft among ten is
  `skipped` and the other nine are `sent`. The request is refused only for what is true of all of
  it, in this order: 403 (the session mails no document of the kind) → 400 (no valid address, no
  items, an unknown column) → 422 `selection_too_large` → **503 `not_configured`, before a single
  PDF is printed**.

- **Who mails what** is `lib/email-guards.ts` (`invoiceEmailSkip`, `orderEmailSkip`,
  `internalOrderEmailSkip`), and the SAME
  function decides the preview and the mail, so the two cannot disagree. A document of the invoice
  collection goes when the session WORKS on its kind (`writesKind(grant, kind, 'edit')`, FR-27.6);
  one of a kind it does not read is `not_found`, exactly like an id that names nothing. Only a
  `draft` is held back by status. ⚠ Wider than FR-10 on purpose: an INCOMING document goes (a bill
  forwarded to the accountant). An order's sheet takes the orders' read, `sales-docs.export` and
  `orders.create|edit`. `just_sent` (the 60 s double-click window) is per document AND address.

- **The engine** is `services/biz/doc-email/` and knows no kind. `emailDocuments({ orgId, userId,
  to, replyTo?, documents: [{ entityType, entityId, number, render }], subject, html })` renders
  two at a time, packs the files into mails that fit this node (`pack.ts`: ten attachments, and
  `config.relay.maxAttachmentBytes` on a master, the provider's cap anywhere else), sends each and
  answers per document. A render that fails drops that document only; a file no mail can carry is
  `too_large`. On a master the answer is `queued`, never `sent` (FR-20.86).

- **Who mails what** is `internalOrderEmailSkip`, for the preview and the mail alike. The
  request takes what the sheet's export takes (`orders.view`, `sales-docs.export`) AND the work
  on orders (`orders.create|edit`): a role that only reads prints a sheet and mails none. ⚠ Its
  own access function, never the supplier order's: a customer order is read by `orders.view`
  alone. Per order: an id that names none in this org is `not_found`; a `draft` is held back
  (its sheet shows no number). ⚠ **A cancelled order GOES**, as every status but `draft`
  does: its sheet's title says it is cancelled, and telling the client so is a use. The
  `cancelled` reason stays a stock movement's.

- UI: `web/src/modules/invoicing/views/InternalOrdersView.vue` is a `fit`, `selectable` `ListScaffold` with
  `<DocEmailBar kind="internal-order">`; the button shows to
  `useDocEmailAccess().internalOrders()`, which `unit/doc-email-access` holds to the server's
  rule. ⚠ The list has nine columns beside its tick: the client's name is clipped at 9em (whole
  in its `title`) and a row's icons sit in one unwrapped row, which is what keeps a draft's row
  (four icons) one line at 1366 px.

- `POST /org/:orgId/warehouse/movement/email/preview { kind: 'movement', ids }` and
  `POST /org/:orgId/warehouse/movement/email { kind: 'movement', to, items: [{ id }], subject?,
  message?, locale? }`: the answers, the caps and the refusal order of the invoicing pair. A
  row's `docType` is the movement's type, its `partner` the movement's contact. ⚠ A transfer
  names no contact, so ticked transfers open the dialog on „До един адрес": that is how a
  transfer to or from an external warehouse reaches the people of the other site.

- The file is `renderStockMovementPdf`'s (`<movementNumber>.pdf`, no price on it), the mail
  names each movement by its type word (`reporting/stock-movement.i18n.ts`), `entityType:
  'stock_movement'`, audit module `warehouse`. ⚠ A movement keeps no `emailedTo` history, so the
  outbox worker needed NO branch: a master's queued mail settles its `EmailLog` rows by
  `outboxId` like any other.

- UI: `web/src/modules/inventory/views/MovementsView.vue` places its own table, so it carries the tick
  column (`show-select`, the ids) and `<BatchEmailBar kind="movement" …>` itself.
  `composables/movement-email-access.ts` names the server's capabilities again (the UI cannot
  import the warehouse API) and `unit/movement-email-access` holds the two together. ⚠ With the
  tick column the list is `list-fit` (`ui-shared/styles/list-fit.css`, the rules
  `ListScaffold`'s `fit` uses): its two warehouses and its contact are clipped at 9em and 10em,
  a row's icons are the size of a row menu, and the title row wraps, which is what keeps a
  390 px page from scrolling sideways.

- **Another kind** (the movement kind is the model) brings: two routes speaking
  `config/doc-email`'s types; its own loading and rules, handing `emailDocuments` an
  `EmailableDocument` with a `render` per document; the right rule for each route in BOTH route
  tables (`config/access/routes.ts`, `services/biz/route-permission.ts`), by a row of its own
  or by a prefix row that already reaches it, shown over the real route table (a role that only
  reads posts `{}` and gets 403, never 422); and on its list
  `<BatchEmailBar v-model:selected kind org-url preview-path email-path :may-email>`. A reason the
  catalogue does not know needs a `docEmail.reason.<code>` key ×4, or it reads as its code.

- ⚠ The outbox worker settles the send history of `invoice` entities only. A kind with a history
  of its own adds its branch there, or a mail queued on a master never marks its document.

- ⚠ The preview is a POST that reads, and is deliberately NOT in `route-class.ts#READ_ONLY_WRITES`:
  an org that is read-only here could mail nothing (the mail writes `EmailLog` and audit rows), so
  its dialog is told at once (409 `org_home_elsewhere`) instead of after the form is filled in.

- ⚠ `lib/doc-email.ts#docEmailRenderers` is the seam a test swaps to mail without a browser: a
  render is a fresh Chrome, and the suites ask who gets which file, not what the file looks like.
  The movement kind's is `lib/movement-email.ts#movementEmailRenderers`.

- ⚠ The note's date is the org's day: `buildEmailHtml` and `docEmailHtml` take the org's `timeZone` (#1910). A cash sale and
  a movement an invoice booked keep a moment.

- ⚠ Never "send" in a route or a handler name here either: `POST /invoices/:id/send` ISSUES.

- ⚠ No mail leaves the e2e (`batch-email.spec.ts`): the mail request is answered by `page.route`,
  and the one case that needs the server's own 503 first asks, with a draft that is never mailed,
  whether the server can mail, and is skipped where it can.
