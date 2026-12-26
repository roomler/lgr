# FR-35: Deliveries, their handover protocols and certificates; the Orders & Deliveries app

Asked by the owner on 2026-12-20. Issue: [roomler/lgr#1437](https://github.com/roomler/lgr/issues/1437).

## 1. What and why

Today a sales document carries ONE „Декларация за съответствие" (CERT-YYYY-NNNNN) and ONE „Приемо-предавателен
протокол" (PPP-YYYY-NNNNN), numbered by their first print (`invoice-export.controller#ensureCompanionNumber`,
`certificateNumber` / `ppProtocolNumber` on the invoice). Goods sold on one invoice are often handed over in several
goes, so the handover protocol belongs to a **delivery**, not to the invoice.

## 2. Rulings (owner, 2026-12-20)

- **R1. A delivery is paperwork only.** It moves no stock and touches no ledger: stock still leaves when the
  document is issued (or was dispatched by the note it was made from).
- **R2. Which documents.** Sales invoices (including the invoice a cash sale was converted to), credit notes and
  debit notes. NOT a plain till cash sale, a proforma or an offer: these keep today's one-per-document CERT/PPP print
  unchanged.
- **R3. Numbers.** A delivery is `DEL-YYYY-NNNNN` (a new sequence, display prefix `DEL`), and each delivery has
  exactly one PPP (`PPP-YYYY-NNNNN`, the existing sequence), issued with it: one to one, never one without the
  other. A certificate keeps `CERT-YYYY-NNNNN` (the existing sequence) and covers ONE OR MORE deliveries of the same
  document (one, several or all). An active delivery is in at most one active certificate.
- **R4. Partial.** A delivery holds any subset of the document's lines, each with a quantity in (0, what is still
  undelivered]. More deliveries can be added while anything is undelivered. The server refuses an over-delivery
  (422 `over_delivered`).
- **R5. Storno, never delete.** A delivery or a certificate is reversed (storno) with a reason; its numbers are
  never reused; its quantities become deliverable again. A storno of a delivery that a certificate covers storno's
  that certificate too (or is refused: the builder picks one, says which, and the UI says it before confirming).
  Voiding the document storno's its active deliveries and certificates.
- **R6. Mandatory per payment method: shown, never blocking.** An org setting
  `deliveryRequiredPaymentMethods` (payment method keys; default `['bank_transfer']`) names the methods whose
  documents must be delivered. Such a document not fully delivered is shown as such (list badge, form, a list
  filter); nothing is refused. Cash on delivery implies delivered when paid: it is not in the default.
- **R7. Migration.** A versioned migration turns each in-scope document that has a `ppProtocolNumber` and/or a
  `certificateNumber` into one FULL delivery (every line, its whole quantity, dated the document's issue date) that
  keeps the PPP number, and a certificate over it that keeps the CERT number. A document with a CERT but no PPP gets
  its delivery a newly issued PPP; one with a PPP but no CERT gets no certificate. Each migrated delivery gets a new
  DEL number. Idempotent, home-only (`platform/home-writes.md`). The two invoice fields stay readable (expand, then
  contract in a later release).

## 3. Data

- `Delivery`: `orgId`, `number` (DEL), `pppNumber` (PPP), `invoiceId` (the document), `contactId`, `date`,
  `lines: [{ lineId (the document line's id, or its index if lines carry none), productId?, name, unit, quantity }]`,
  `receivedBy?` (free text), `note?` (prints in the PPP's „Допълнителна информация"), `status: 'active' | 'storno'`,
  `stornoAt/By/Reason`, `createdBy`, timestamps.
- `DeliveryCertificate`: `orgId`, `number` (CERT), `invoiceId`, `deliveryIds[]` (≥1, all active, all of that
  document), `status`, storno fields, `createdBy`, timestamps.
- On the document, server-owned: `deliveryStatus: 'none' | 'partial' | 'full'` (kept by every delivery write and
  storno, so lists filter on it) and `deliveryCount` / `certificateCount` of active ones (the list badge).
- Org setting `deliveryRequiredPaymentMethods: string[]`.

## 4. API, as built

Under `/api/org/:orgId`. Each route has its rule in `config/src/access/routes.ts`: reads take `sales-docs.view`,
writes `sales-docs.create` or `sales-docs.edit` (the work the companion's first print needed). Writes are refused
off the org's home (409 `org_home_elsewhere`). A refusal answers `{ code, message, …details }`. Code:
`api/src/invoicing/controllers/delivery.controller.ts`, `services/biz/deliveries/`, `config/deliveries.ts`.

| Route | Body / query | Answer |
|---|---|---|
| `GET /invoicing/deliveries` | `invoiceId`, `contactId`, `status` (`active`/`storno`), `startDate`, `endDate` (on `date`), `q` (DEL, PPP, document number, `receivedBy`, customer name), `page` (1-based), `size` (default 50, max 500) | `{ deliveries: [Delivery + contactName + certificateNumber], total, page, pageSize }`, newest first |
| `GET /invoicing/deliveries/:id` | | `{ delivery: Delivery + contactName, invoice: { _id, invoiceNumber, type, status, issueDate, contactId }, certificate: Certificate \| null }` (its ACTIVE certificate) |
| `POST /invoicing/deliveries` | `{ invoiceId, date?: 'YYYY-MM-DD' (default the org's today), lines: [{ lineId, quantity }], receivedBy? (≤200), note? (≤1000), withCertificate?: boolean }` | `{ delivery, certificate: Certificate \| null, state: { deliveryStatus, deliveryCount, certificateCount } }` |
| `POST /invoicing/deliveries/:id/storno` | `{ reason }` (1..500) | `{ delivery, certificate: the certificate storno'd with it \| null, state }` |
| `GET /invoicing/deliveries/:id/print` | `format=pdf\|xlsx` (pdf), `locale` (bg) | the PPP file, named `<PPP number>.<ext>`, `x-document-number` = the PPP number (URI-encoded) |
| `GET /invoicing/delivery-certificates` | `invoiceId`, `status` | `{ certificates: [Certificate + deliveries: [{ _id, number, pppNumber }]] }`, newest first, at most 500 |
| `POST /invoicing/delivery-certificates` | `{ invoiceId, deliveryIds: string[] (1..500), date? }` | `{ certificate, state }` |
| `POST /invoicing/delivery-certificates/:id/storno` | `{ reason }` | `{ certificate, state }` |
| `GET /invoicing/delivery-certificates/:id/print` | `format`, `locale` | the CERT over the union of its deliveries' lines (one row per document line, in its order; it names the document and each PPP), `x-document-number` = the CERT number |
| `GET /invoices/:id/deliveries` | | 404 `not_found` for a document out of scope (R2: a supplier bill, a proforma, an offer, a cash sale), as for one of another org; else `{ invoice: { _id, invoiceNumber, type, status, issueDate, paymentMethod }, inScope, deliveries: [Delivery + certificateNumber] (all, storno'd too, oldest first), certificates (all), lines: [{ lineId, index, productId?, name, unit, quantity, delivered, remaining }], deliveryStatus, deliveryCount, certificateCount, required (R6), legacy: { ppProtocolNumber, certificateNumber } }` |

**Documents.** `Delivery`: `_id, orgId, number (DEL), pppNumber, invoiceId, invoiceNumber, invoiceType, contactId?, date,
lines: [{ lineId, productId?, name, unit, quantity }], receivedBy?, note?, status ('active'|'storno'), certificateId?
(its ACTIVE certificate), stornoAt?, stornoBy?, stornoReason?, migrated? (R7), createdBy, createdAt, updatedAt`.
`DeliveryCertificate`: `_id, orgId, number (CERT), invoiceId, invoiceNumber, invoiceType, contactId?, date, deliveryIds[],
status, stornoAt?, stornoBy?, stornoReason?, migrated?, createdBy, createdAt, updatedAt`. A line's `lineId` is the
document line's `_id` as a string (its index when lines carry none).

**On the document** (server-owned, not in any body): `deliveryStatus` (`none`|`partial`|`full`; unset = `none`),
`deliveryCount`, `certificateCount` (active ones). `GET /invoices` filters `deliveryStatus=none,partial,full`
(`none` takes unset) and `deliveryRequired=open` (required by R6 and not `full`).

**An edit of the document's lines** (`PUT /invoices/:id` with `lines`, an issued in-scope document, delivered or not):
each stored line's id stays on the edited line of the SAME article (a line without an article: the same text), the
one at the same place first, else the first of that article not taken; a line of an article the document had not gets
a new id (`config/deliveries#keepDeliveredLineIds`; the PUT body declares no line `_id`, so the form sends none). So a
price or quantity edit, a line inserted or moved, leaves every delivery pointing at its line. The edit is refused,
until the deliveries concerned are storno'd, when it would
- remove a line with active deliveries: 422 `delivered_line_removed` `{ lineId, delivered }`;
- bring a line below what its active deliveries handed over: 422 `below_delivered` `{ lineId, delivered, quantity }`.
Each with a `message` naming the line. A delivery made or reversed while the edit was on its way: 409
`document_changed` (open it again). After the save the document's `deliveryStatus` and counts are measured again, in a
transaction. Two lines of one article are told apart by place only: removing the first of them reads as the second
leaving and the first taking its quantity, refused when that is below what was delivered.

**Org setting** `settings.invoicing.deliveryRequiredPaymentMethods`: `PUT /org/:orgId` with
`{ settings: { invoicing: { deliveryRequiredPaymentMethods: [...] } } }`, keys of `config/deliveries#PAYMENT_METHOD_KEYS`
(`cash, bank_transfer, card, cash_on_delivery, other, mobile, voucher`; another is 422). Unset reads `['bank_transfer']`;
`[]` requires none. The web reads the rule from `config/deliveries` (`deliveryRequired`, `deliveryRequiredMethodsOf`).

**Refusals.** 404 `not_found` (a document, delivery or certificate not of this org, or no id); 422 `not_in_scope`,
`not_issued` (a draft), `document_voided`, `no_lines`, `unknown_line` `{ lineId }`, `duplicate_line` `{ lineId }`,
`invalid_quantity` `{ lineId }`, `over_delivered` `{ lineId, remaining, asked }`, `invalid_date` (not a real day;
or after the org's today, or before 1 January of last year: then `{ earliest, latest }`, both `YYYY-MM-DD`; a date
before the document's issue date is allowed, goods are handed over before their invoice), `reason_required`,
`no_deliveries`, `unknown_delivery` `{ deliveryIds }`, `delivery_of_another_document` `{ deliveryId }`,
`delivery_storno` `{ deliveryId }`; 409 `delivery_certified` `{ deliveryId, certificateNumber }`, `already_storno`.
A body that breaks its schema is Elysia's 422.

**R5, as built: a storno of a delivery that an active certificate covers storno's that certificate too** (its reason
is the delivery's number and the reason), and the answer carries it as `certificate`: the UI says so before it
confirms. The certificate's other deliveries stay active, free for a new certificate. Voiding the document storno's
every active delivery and certificate of it, with the reason „The document was voided", in a transaction of its own
after the void (the void itself has none). If that storno fails, the void stands and answers 409
`deliveries_not_reversed` (a message saying to void it again); `POST /invoices/:id/void` of a voided document that
still has an active delivery or certificate finishes the storno and answers `{ invoice }` (200). Nothing is delivered
of a voided document meanwhile (`document_voided`).

**The old print.** `GET /invoicing/export/:id?doc=certificate|ppprotocol` of an in-scope document reprints the number
it already has and issues none (409 `companion_by_delivery` when it has none). When a delivery keeps that PPP (a
certificate that CERT: after R7), the reprint IS that delivery's PPP (that certificate's CERT): its own lines and
quantities, as its own print route prints them, never the document's lines as they are now. The PPP print shows no
storno mark, here or on its own route. A proforma, an offer and a cash sale print as before.

**R7, as built**: migration `0034-deliveries-from-companion-numbers` (on `AT_A_RESTART`). Each in-scope document with
a `ppProtocolNumber` and/or `certificateNumber` and no delivery becomes one full delivery (every line of a quantity
above zero) dated its issue date, with a new DEL, its PPP (a new one when it had a CERT only), and a certificate
keeping its CERT when it had one; a voided document's are made storno'd; a draft is left alone (its numbers are
taken over by its first delivery write once it is issued). The same conversion runs before the first
delivery or certificate write on a document, so one printed before the migration ran is never delivered twice.

**Audit**: `create` and `storno` entries of entity types `delivery` and `delivery_certificate` (module `invoicing`).
**Sequences**: `DELIVERY` (group `delivery`, display `DEL`) joins the sequences page; PPP and CERT keep theirs.

## 5. Web

- **New app „Orders & Deliveries"** (module + `APP_REGISTRY` row): the Orders menu moves there whole (customer
  orders / ORDI, supplier orders / ORDO, reservations), plus **Deliveries** (list, detail, create, storno). Old
  `/invoicing/...` addresses and route names redirect, so bookmarks, ★ and `router.push({ name })` still land.
- **Sales list** (`/invoicing/invoices`, and the credit/debit notes' lists): a counter badge on each row (active
  deliveries + certificates) opening a dialog with all of them (DEL + its PPP, CERT), each printable; the
  „Свързани документи" cell no longer shows the invoice-level CERT/PPP for in-scope documents. A required document
  (R6) not fully delivered shows it. A filter by delivery status.
- **Document form** (`/invoicing/invoices/:id/edit`): next to Print, a Deliveries button: list, view, create,
  storno. The Print dialog's CERT/PPP boxes become: create a delivery (lines and quantities, all by default:
  what remains), optionally with a certificate over it or over chosen deliveries, and print its PPP/CERT with the
  invoice; or reprint existing ones. Offered as long as anything is undelivered.
- **Org settings**: the payment methods that require deliveries (multi-select, default bank transfer).

## 6. Done when

Backend tests (create, partial, over-delivery refused, storno frees quantities, certificate over several,
tenancy, home writes, migration idempotent), the web build, and an e2e of: print an invoice creating a partial
delivery with PPP, add a second delivery for the rest with a CERT over both, see the badge dialog, storno one.
