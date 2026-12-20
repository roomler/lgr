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

## 4. API (under `/api/org/:orgId`, each with its rule in `config/src/access/routes.ts`)

| Route | What |
|---|---|
| `GET /deliveries` | list: filters `invoiceId`, `contactId`, `status`, date range, `q` (numbers, customer); paged |
| `GET /deliveries/:id` | one, with its document's number/type and its certificate |
| `POST /deliveries` | `{ invoiceId, date?, lines: [{ lineId, quantity }], receivedBy?, note?, withCertificate?: boolean }`: issues DEL + PPP (and a CERT over this delivery when `withCertificate`) in one go |
| `POST /deliveries/:id/storno` | `{ reason }` |
| `GET /deliveries/:id/print?format=pdf\|xlsx` | its PPP: the delivery's lines and quantities, not the document's |
| `GET /delivery-certificates?invoiceId=` | a document's certificates |
| `POST /delivery-certificates` | `{ invoiceId, deliveryIds }` |
| `POST /delivery-certificates/:id/storno` | `{ reason }` |
| `GET /delivery-certificates/:id/print?format=pdf\|xlsx` | the CERT over the union of its deliveries' lines |
| `GET /invoices/:id/deliveries` | the document's deliveries, certificates, per-line remaining quantities, `deliveryStatus`, and `required` (R6) |

Reads take the invoice read capability, writes the invoice write capability (unless the access model asks for a
capability of their own: say so in the PR). Prints answer `x-document-number` as today's companion prints do.
The old `?doc=certificate|ppprotocol` print of an IN-SCOPE document keeps working for a number it already has
(after R7 these are the migrated delivery's and certificate's), and no longer issues a new one there.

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
