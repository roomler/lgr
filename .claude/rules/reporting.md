---
paths:
  - "packages/reporting/**"
  - "packages/api/src/reports/**"
  - "packages/web/src/modules/reports/**"
  - "packages/services/src/biz/reports/**"
  - "packages/services/src/biz/report-registry*"
  - "packages/services/src/biz/digest/**"
  - "packages/api/src/**/*export*"
---

# Rules and traps: Reports, exports, PDFs and the digest

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/reporting.md`](../../docs/history/reporting.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Reports app module — FR-06 / #14 P1 (2026-08-25)

- ⚠ **`isSignIn` does not actually reject anonymous callers** on these controllers — verified
  against the running server. Every endpoint that answers 401 does so from an explicit
  `if (!user) return status(401)` in the handler. All three reports routes carry that check;
  it is load-bearing, not defensive.

- Touch points for the next app: see "Adding a module" under FR-24 (a manifest and its registry rows;
  ⚠ the `apps.*` **and** legacy `appHub.*` i18n blocks ×4, since a missing key renders literally).

## FR-07 / FR-08 — the first two registry reports (2026-08-25)

- **The date lies.** `createInvoiceStockMovement` stamps `date: new Date()` — booking time.
  Effective date = the linked invoice's `issueDate`, else the movement's `date`, so the
  period filter runs **after** the `$lookup`. A ±45-day pre-filter on `movement.date` keeps
  the scan sane; it is an optimisation, never the real filter.

**FR-08 `sales-history`** („История на продажбите", #17) — the **union** of `Invoice`
documents and `POSTransaction` rows (nothing links them; `POSTransaction.invoiceId` is
declared but never written), plus a per-currency reconciliation summary.

- ⚠ **The payment-method precedence lives here because the existing code is wrong and frozen.**
  `buildPaymentMethodFilter` ORs `payments.method` against header `paymentMethod` (so one doc
  matches BOTH cash and card — a naive split double-counts), and the export controller infers
  `cash` for any cash-sale with `amountPaid > 0` **even when the header says `card`** — which
  is exactly how regal records its card days. `effectiveMethods()` implements: `payments[]` →
  header `paymentMethod` → infer cash for a paid cash-sale. Money is attributed **per method**,
  not per document, so split tender feeds two buckets. The export controller was NOT changed.

## One house style for every list/report PDF (2026-08-25)

- ⚠ **The meta block is `position:absolute`, so it adds nothing to its container's height.**
  With the usual three rows that is invisible (the title block is taller); a report adding
  filter lines overflowed and printed *over* the table header. `buildTopBar` now sets an
  explicit `min-height` once the meta block has more than 3 rows — documents with 3 or fewer
  are byte-identical to before.

- **Shared by EVERY PDF, forms included (2026-11-08, #578):** the side margins,
  `PAGE_SIDE_MARGIN` = 18 mm in `pdf/page-margins.ts` (1.5 × the old 12 mm; build a page's
  margin with `pageMargin(top, bottom)`, top/bottom stay per document). The forms' line grid is
  `pdf/line-grid.ts`: the grid's box runs margin to margin and its first and last columns' text
  sits `GRID_EDGE_PADDING_PX` (5px, never less) inside it — flush, as #578 first printed it, put
  the line numbers and amounts against the ends of the heading band; the invoice's amount in
  words follows the line numbers. Every column but the free text fitted to its widest entry
  (`fit`), one 10px gutter (8px let „1000" + „9999.99" read as one figure), free text
  `overflow-wrap: anywhere` (an unbroken name made Chrome shrink the whole page). The parties
  band above the grid (invoice + companions, 2026-11-10) takes the same rules per half: titles
  and keys one inset in (in line with the line numbers), a 10px gutter before the value, values
  ending one inset short; the invoice's keys take 13% like the companions' (at 11% ДОСТАВУВАЧ
  plus its padding unbalanced the two halves by 20px). ⚠ The band row sets only `padding-top`/
  `-bottom`: its old `padding: 3px 0` shorthand outranked the keys' inset, which is why the
  titles printed flush. ⚠ A Puppeteer footer template spans the whole sheet: it insets itself by the same
  margin and must keep `width:100%` (Chrome lays it out in a flex row, where it shrinks to its
  text). `unit/pdf-page-layout.test.ts` measures the grid and the band as Chrome prints them.

- ⚠ **A form's page foot is a footer template, in the bottom margin, never a box in its body** (#1256,
  `pdf/page-foot.ts`). The invoicing documents, the companion documents and the stock movements build it with
  `formFootTemplate` (the issuer line, the credit, a rule over both), return it as `foot` and pass it as `footerHtml`.
  They had painted it as a `position: fixed` box at the foot of the page area: Chrome repeats such a box on every page
  but lays the lines out as if it were not there (a body's padding is laid out once, at the end), so every page but
  the last ran its lines under it. The renderer's `defaultFooter` opt-out is gone. ⚠ Chrome's box for a footer
  template is as tall as the bottom margin but ends 19.5 px (5.2 mm) above the sheet's edge, so its top reaches into
  the page area: a foot lifted to the top of its box (`align-self: flex-start`) prints over the lines again. Keep it
  at the foot of its box, and a page's bottom margin over 9 mm. `unit/pdf-page-foot.test.ts` measures every kind of
  PDF on the file itself (`helpers/pdf-page-geometry.ts`), and fails on any fixed box but a draft's watermark.

## FR-06 P2 — the rest of the report catalog (2026-08-26)

- ⚠ **`STATUS_OPTIONS` mirrors the Invoice enum exactly.** Offering `completed` (which some
  list views still show) is a filter that can only ever return nothing — the model's enum is
  `draft|sent|received|partially_paid|paid|overdue|voided|cancelled|converted`.

- **FR-6.2 permissions landed**: `reports.read` / `reports.export` are real, and the App Hub
  tile is gated on `reports.read` instead of the P1 stand-in `invoicing.read`. Export is a
  separate right — a read-only `member` can run a report and read it on screen but gets 403
  on download (`canExportReport`, layered ON TOP of `canAccessReport` so it can never reveal a
  report whose module permission the caller lacks). ⚠ **OPS ORDER: deploy → run
  `scripts/backfill-reports-permissions.ts --execute` → tell people to re-login.** A JWT
  carries the permission list it was issued with; admins are exempt because `tokenize()`
  expands an `isAdmin` set to every PERMISSION. Symptom of skipping it: the Reports tile
  silently disappears from the App Hub.

- ⚠ **Superseded 2026-09-29 (FR-14.34):** `desktop-ui` IS in `bun run build` now, precisely so
  that cannot happen again — see "Desktop: local mode retired" below. The sentence above is kept
  as the record of why it was added.

## FR-11 — daily digest email (2026-08-26)

- **The unique `{orgId, date}` index on `DigestRun` IS the lock.** There is no cron, no queue
  and no lease primitive in this codebase, and FR-11 deliberately did not add one: the
  scheduler claims a day by INSERTING the run document, first writer wins, everyone else takes
  E11000 and walks away. Correct across restarts and across pods. `BackgroundTask` was rejected
  (requires a `userId`; 7-day TTL). Semantics: **catch-up within the day** (`localHour >= hour`,
  not `===`), **never resend**, **no multi-day backfill**, stale claim (no `completedAt`, older
  than 30 min) taken over.

- ⚠ **Two dates are in play and conflating them is the easy bug**: a run is CLAIMED under the
  day it is sent and REPORTS on the day before. `runDigestForOrg(orgId, sendDate)`.

- **`Org.settings.timezone` was read by NOTHING before this.** FR-11 is its first consumer, so
  `digest-time.ts` is defensive (missing/invalid zone → UTC, never throws) and table-tested
  against DST, midnight and year/month boundaries. ⚠ **regal-pz had it unset** — set to
  `Europe/Sofia` on 2026-08-26; other orgs may still be unset and would run on UTC.

- **Scheduler is `unified.ts`, time-sync template**: `config.digest.checkIntervalMs`, **0
  disables it entirely** (`.env.test` sets 0 so no test ever mails). ⚠ It runs an **immediate
  first tick on startup** — starting a dev server after the configured hour sends for real.

- **Content**: KPIs (reusing FR-08's exported `effectiveMethods`/`bucketFor` — no second
  precedence rule) · document register + **sequence continuity per family** (prefixes via
  `sequence-registry`, never hardcoded; absent numbers inside the day's range flagged, voided
  listed not gap-flagged, drafts outside the sequence) · materials sold/transferred/loaded
  (ONE aggregation, not three calls into the FR-07 handler — that report windows via `$lookup`
  and excludes transfers by design; FR-07's effective-date rule is kept, which is what makes
  the numbers reconcile) · stock ≤ 0 · corrections with the sign rule (`fromWarehouseId ⇒
  −|qty|`) · sales with no linked movement · duplicate suspects · edited-after-issue · ops.

- Endpoints (`api/src/controllers/digest.controller.ts`, admin-only via the raw role guard):
  `POST /digest/test` (**sends to the caller only**, never the recipient list; 503 when
  unconfigured), `GET /digest/preview`, `GET /digest/last-run`.

## A printed page runs nothing and fetches nothing (2026-11-16)

- ⚠ A new builder never interpolates a stored value bare.

- ⚠ A stored value never goes into an attribute. The letterhead is the one that does, and
  `resolveLogo` lets through only an inline PNG, JPEG or WebP (`data:image/…;base64,`); anything
  else (an address, a path, other data) prints the bundled logo. `Org.logo` is free text an
  admin can set, so the pattern is what keeps it inside its attribute.

- Chrome is started with a proxy that is not there (`NO_NETWORK_ARGS`), because a
  `<link rel="prefetch">` is fetched by the browser itself and never passes the page's
  interception.
So a form carries everything inline: a remote image, font or stylesheet never loads.

- ⚠ **A locked page fires no timer** (`setTimeout`, `requestAnimationFrame`): an expression given
  to `evaluateRenderedPage` that waits on one never settles. Wait on an animation's `finished`.

- Tests: `unit/pdf-page-lock.test.ts` (one page that tries every way against a listener that
  counts; the sheets through the markdown parser; the letterhead). ⚠ A stalled render can no
  longer be made with a server that never answers, so `pdf-render-deadline.test.ts` awaits a
  promise the page never settles.

## The letterhead box: 67.5 x 25.5 mm (2026-12-06)

`LOGO_BOX_MM` in `pdf/logo.ts`, one rule for every printed form. It was 45 x 17 mm until 2026-12-06,
doubled that day, then set to 75% of that. Since 2026-12-12 it is the most a logo prints at: its size is
the title's (the next section but one).

- ⚠ **The letterhead box, the upload resize target and the upload byte cap move together.**
  `LOGO_BOX_MM` is what prints. `LOGO_MAX_WIDTH` x `LOGO_MAX_HEIGHT`
  (`ui-shared/src/composables/useImageResize.ts`, 1200 x 400) covers it at 300 dpi or more.
  `MAX_LOGO_BYTES` (`services/src/biz/org-logo.service.ts`, 2 MB) is above the largest PNG that
  resize can produce, so a resized upload is never refused for its size. Change one, change the
  others: `unit/org-logo.test.ts` holds the three together, and `unit/pdf-logo-size.test.ts`
  measures the logo on every form as Chrome prints it.

- `LOGO_CSS` is part of the invoice and companion forms whose hashes `unit/print-party-identity.test.ts`
  pins (FR-25a's byte-for-byte guard), so changing it changes those eight hashes. Re-take them in
  the same commit, but first put the old rule back and check that every old hash returns: that
  proves the rule was the only change.

- A logo with an opaque white background prints a faint box on some printers: Chrome tags the
  image sRGB, and its pure white comes out one step (254) below the paper's 255. Give a letterhead
  a transparent background.

## The letterhead on the title's line (2026-12-09)

Owner: the logo prints on the SAME line as the title, on every document that carries one (the
invoice form and its kinds, the companions, the stock movement and receipt sheets, and the house
style's lists, reports and cash aggregates). Until then it had a line of its own above the title.

- One helper, `logoTitleRow` (`pdf/logo.ts`): a three-column grid, logo | title | number/date
  block, all three from the top of the line. The title is centred on the PAGE, not in the room the
  other two leave: the outer columns are equal `1fr`, and the title's column is capped at the page
  less twice the logo's printed width (`--logo-w`: `logoPrintWidthMm` from the image header at
  build time, then the width the fit below sizes it to) and a gap, so it never takes the logo's
  room. A longer title wraps between its words.
- ⚠ **Nothing on this line may be wider than the page.** Chrome prints a page whose content is
  wider than the page shrunk, ALL of it. So the number block's values may wrap (between the parts
  of a till reference, `refParts` in `invoice.pdf.ts`, never inside a number), and when the line
  cannot hold all three, a logo wider than 27% of the line gives way (its column's floor is the
  smaller of its width and 27%), never the page. Sized to the title (2026-12-12) the bundled logo
  prints about 40 mm wide beside an invoice's title and one shaped like the shops' about 31 mm,
  both under 27%; a logo twelve times as wide as tall gives way beside a German compound such as
  „KONFORMITÄTSERKLÄRUNG".
- ⚠ **27% is not a floor the logo keeps** (owner, 2026-12-12). In a font wider than the one the
  line was tried in, the word, the block's widest value and a logo at 27% need more than the line
  (Linux Chrome's DejaVu Sans: 1.1 mm past the edge, where Windows' Arial fits). So the fit
  measures what reaches past the line's right edge and narrows the logo by that much, its
  proportions kept, its column following it (`letterhead-fit.ts`, step 5). Test that it is at most
  the floor, fills its column and nothing passes the edge, never a measured width: it moves with
  the fonts (a case forces Verdana on the line to be wider on every OS).
- Beside a number block wider than its half, the title moves off the centre, towards the logo
  (a Macedonian storno with a till reference, beside the shops' logo: 8 to 10 mm).
- `logoTitleRow` returns `null` without a logo, and each form then prints its title line as it
  always did. In practice there is always one: `resolveLogo` falls back to the bundled asset.
- Tests: `unit/pdf-logo-size.test.ts` measures the line in Chrome on all seven document kinds
  (title within 0.5 mm of the logo's top, clear of it, centred within 0.5 mm, block at the right
  edge), with the bundled logo and with one shaped like the shops' (1374 x 854 px).

## The letterhead is as tall as the title beside it (2026-12-12)

Owner, 2026-12-12: on every document with a letterhead the logo's lowest visible pixel is level with
the lowest ink of the title block's last line (an invoice: the bottom of „ОРИГИНАЛ" under „ФАКТУРА"),
its top at the top of the line as before, its proportions kept, never larger than `LOGO_BOX_MM`. A
transparent or white margin in the file does not count: the visible part is what aligns.

- Decided in the Chrome that prints, where the text is laid out: `pdf/letterhead-fit.ts`, run by
  `base.pdf.ts` before every print and inside `evaluateRenderedPage` (through the debugger: the page
  still runs no script). It scans the image on a canvas for its visible box, reads the last line's
  baseline off a zero-size inline-block and its glyphs' descent with `measureText`, then scales and
  crops the logo (`div.org-logo-crop`) and sets `--logo-w`, repeating until the size holds.
- ⚠ **It measures at the width the page prints at** (`printedBodyWidthPx`: A4 less the margins):
  Chrome lays a print out again at the paper's width. A measurement passes that width in its own
  stylesheet, as the layout tests do. `renderedPageDom` (the md-to-pdf parity) is the page before it.
- The builders' markup and `LOGO_CSS` did not change, so no print-identity hash did: the fit is the
  print's, not the builder's. Where it cannot measure (no logo, nothing visible, no title text) the
  line prints as `LOGO_CSS` has it.
- A small logo grows to the title (within the box); a blank last line (the unmarked copy's „&nbsp;")
  counts to its baseline, so both copies print the same logo.
- Tests: `unit/pdf-logo-size.test.ts` photographs the line at 300 dpi and compares the lowest ink
  rows (within 3 px: a screen photograph snaps the logo's edge). The PDFs rasterized by poppler at
  300 dpi were within 1 px on every kind, 2026-12-12.

## Stock movement prices: none, one or several (2026-12-10)

Owner: „Print Stock Movement" prints the prices the person picks, in the order they put them, on the ONE stock
movement document (`pdf/stock-movement.pdf.ts`), which also took over the bill's „Складова разписка" sheet (deleted
with `stock-receipt.pdf.ts`). The routes and who may print what: the warehouse rule ("Print"); a bill's: the
invoicing rule.

- **None prints the movement's sheet, byte for byte**: the one the movement e-mail attaches.
  `unit/stock-movement-sheet-pin.test.ts` pins hashes taken from the builder before the change (eight movements,
  every type, six locales). Every price row, column and CSS rule is appended only when a price prints: never let
  the zero-price sheet go through the price path.
- **One level**: „Цена" (four decimals at least, up to eight) and „Стойност" (quantity × price, two), the level named in the info table
  with its currency („Цена: Цена на едро (€)"), and no total.
- **Several levels print a price list**: one column per level, in the order asked, headed by the
  level's name, a dash where an article has no price at that level, and NO value column. A value per
  price would double the line, and ⚠ Chrome prints a page whose content is wider than the page
  shrunk, ALL of it. The levels are named once („Цени: a, b (€)"), with the currency mark per level
  only when their currencies differ.
- **„Цени към <date>"** follows the prices when the selling and slot prices are not of the movement's own day:
  read from the catalogue at print time (a draft, or a movement that keeps none), or kept on another day (an edit,
  the document saved later, a backfill). Never for `booked` alone: that is the movement's own figure.
- **The page turns before the line overflows** (`PRICE_LIST_STEPS`, `priceListPage`): 2–5 levels
  upright in 9 pt, 6–9 landscape in 9 pt, 10–12 landscape in 7 pt, 13–15 landscape in 6 pt. 15 is
  every level there is, so a role that sees them all can always print what it picked. A column is as
  wide as its widest figure or the longest word of its heading; the name takes the rest.
- **Several movements, one file** (a bill that booked several receipts, `buildStockMovementsHtml`): each its own
  document on its own page (`.section-break`, added only then), the page foot painted once.
- `unit/stock-movement-prices.test.ts` reads the sheet's HTML (columns, names, dashes, „Цени към", sections, four
  languages). `unit/pdf-page-layout.test.ts` holds 5 levels upright and 9, 12 and 15 landscape inside the page in
  four languages, on a transfer carrying every row the sheet can add, the name keeping at least 15 mm. ⚠ On
  Windows Chrome draws the sheet in Arial, narrower than DejaVu Sans (what the server and CI print in), so a local
  pass is the easy case: the real check is CI's Linux Chrome. It bit once: „Ausbuchungspreis", one 16-letter word,
  fitted on Windows and ran five German prices off the page on CI. A long compound in a heading carries a soft
  hyphen (U+00AD) where it may break (`stock-movement.i18n.ts`). To measure in DejaVu on Windows, put
  `DejaVuSans.ttf` and `DejaVuSans-Bold.ttf` (WSL: `/usr/share/fonts/truetype/dejavu/`) into the page's CSS as
  `@font-face` data URLs and await `document.fonts.ready` before measuring.

## A document prints its line grid's columns: `lineColumns` (2026-12-10)

Owner: the print takes the columns the document's line grid shows, in the grid's order, on every invoicing
document (the PDF and the Excel sheet), on the order sheets, and on every mail that attaches one.

- ⚠ **Two parameters, two vocabularies.** `columns` is the legacy export dialog's catalog (`quantity`, `lineNo`,
  and a `lineTotal` that prints the NET value). `lineColumns` is the grid's keys (`config/print-line-columns.ts`):
  `qty`, `lineSubtotal` = NET, `lineTotal` = GROSS, each the figure the page shows (the next section). With
  `lineColumns` it ALONE decides the line table; without it the form prints byte for byte as before
  (`unit/print-party-identity.test.ts`, and for the order sheets `unit/order-sheet-codes.test.ts`). Never fold the
  two into one parameter: a saved print setting still sends `columns` with the old meaning.
- An unknown `lineColumns` key is 422 `unknown_line_column` (the batch mail names the item); `columns` keeps its 400.
- `gr:` columns (a bill's article fields and price levels) print on incoming documents and the DOWNLOAD only, trimmed
  to what the caller's role sees (`visibleLineColumns`, FR-27). ⚠ Every mail route drops `gr:` keys, request-level
  and per item: a mail never carries what the goods cost. The order sheets take `code` and `tariffCode` only, right
  after the article; the customer order sheet still prints no price.
- ⚠ **Never past the page, and never by counting columns.** The grid's columns run from 2 to 31, and a fitted column
  cannot give up width. `pdf/print-line-fit.ts` measures the table in the Chrome that prints it, step by step:
  upright 8.5pt, landscape 8.5pt, 7pt, 6pt; the first where every table fits AND the description keeps 30 mm wins.
  None does: landscape 6pt with the columns in bands, one stacked table each (line number and description repeated),
  every band measured again. Text columns (codes, warehouse, category) cap at 10em and wrap, headings at 8em between
  words, so a smaller type narrows them too. The widths are the fonts': the server prints in DejaVu Sans, Chrome on
  Windows in Arial. Measured with DejaVu Sans: every line key with a 60-character unbroken code and 7-digit amounts
  → landscape 8.5pt (the description 35–52 mm); a bill with all 31 columns → landscape 6pt in 3 bands.
- Compare two PDFs by their content streams, never their whole bytes: the creation time and Chrome's node ids
  change between two renders of the same page.
- **A list's export takes `lineColumns` too** (#1348, `POST /invoicing/export/list`, detailed mode only): the line grid's
  keys of the list's document type, sent by the Export of the invoices, proformas, offers and bills lists
  (`useListExportLines`), checked and trimmed as a document's print does; the lines' articles are read once for the
  whole list (`listLineSpec`). Its dialog (`ExportDialog`'s `listExport`) groups the document's fields, the contact's
  (name, EIK, VAT number) and the grid's line columns; a column only a list offers names its modes in `listModes`.
  Since #1357 the cash sales too (not the per-product pivot), and ⚠ on the Sales and Bills lists the line items follow
  the type filter: filtered to one note type, that type's grid (`credit_note`, `purchase_debit_note`, …), else the
  invoice's (the bill's) (`listExportDocType`). Each type's choice is made in the view's setup, never in a `computed`:
  it watches its storage key, and a watch made there would outlive the view.
- ⚠ **The list export's summary splits a SALES document's whole total by method** (#1357, `toExportRows`'s
  `salesSplit`, the `/list` route only): `documents.report.ts#splitTotal`, the sales register's rule, so Bank is the
  catch-all of everything not cash, card or cash on delivery, an unpaid bank invoice included, and the method lines
  add up to the Total. Bills and cash sales keep the split of what was PAID. `POST /invoicing/export/kind/:kind` passes
  no option and stays byte-compatible (FR-06).
- **A list's Export: every compact column in detailed mode, and „Original / ZIP"** (#1431). The document fields the
  compact list offers are the detailed list's too (`listModes: ['detailed']`, unticked; the Print dialog unchanged).
  „Original / ZIP" (`ExportDialog`'s `zipOption`, ticked on open, excludes the cash pivot) zips each document's PRINT,
  made in the page (`web/.../list-export-zip.ts`): `POST /invoicing/export/documents` names the list export's
  documents (same filter and sort; more than 1000 is 422 `too_many_documents`, never cut), then one
  `GET /export/:id` each, 3 at a time, as the row's „Печат" (last print settings, the type's line grid), stored by
  `ui-shared/composables/zip.ts`. ⚠ Never one server request for the whole ZIP: Elysia cuts it at 30 s. ⚠ The e2e
  helper `openExportDialog` unticks the ZIP; a test of the list's own file must too.
  Since #1438 the ticked ZIP IS the Print dialog (its modes, document fields, line grid; `listView` false), starts from
  and writes the last print (`print-settings.ts`), and asks `copy=original`: the ОРИГИНАЛ page alone, never the copy
  (PDF `copyMark`, the sheet's 7th argument). A list's own columns are remembered per user, list and mode
  (`list-export-memory.ts`, `lgr:list-export:<list>:…`); Reset goes to the defaults.
- Tests: `unit/print-line-columns`, `unit/print-line-table`, `unit/print-line-layout` (Chrome),
  `unit/order-sheet-codes`, `integration/print-line-columns.flow`.

## A line prints the figures its page shows (2026-12-12)

Owner, 2026-12-12: every figure a print shows for a line is the one the document's page shows for it. 1 × 1.2143 at
20 % printed 1.22 (the stored gross 1.46 less the stored VAT 0.24, each rounded on its own); its page showed 1.21.

- A line's NET and GROSS are `config/line-amounts#documentLineFigures`: the line's own terms (`lineAmounts`), each to
  the cent, half away from zero. Whether its discount comes off is its form's rule, `lineHasDiscount` (a purchase
  invoice and a cash sale take none), which the forms' `configs.ts` read too, and the page's line cells
  (`document-form/parts/totals.ts`) call `lineFigures`: the page and the print cannot part. A kind no form computes (a
  till's storno, a payment's receipt) prints what it stores, as its page shows it.
- ⚠ Never the stored gross less the stored VAT, never `toFixed` (`money()` is `formatFixed`), and never `roundTo` of a
  computed product: 1 × 1.8375 × 1.2 is 2.2049999999999996 as a double, which `roundTo` reads as written (2.20).
  `roundCents` gives 2.21, as the cash-sale page (`computePosTotals`) shows it.
- Where: the legacy columns (`pdf/invoice.pdf.ts`), the grid's (`print-line-columns.ts`, PDF and sheet, the document
  passed in as `spec.document`), the legacy sheet and the list exports (`toExportRows` puts the gross in a row's line).
  The totals box, „Словом" and SUPTO's workbooks print what is stored (a credit note's totals, and its line
  figures, with its minus since #1340: `config/money-sign#shownAmount`).
- Tests: `unit/line-amounts` (the rule, every form, the cash-sale page over 20 000 lines),
  `integration/print-line-figures.flow` (three such lines through the routes), `unit/print-party-identity` (re-taken).

## No document prints a МОЛ (2026-12-12)

Owner, 2026-12-12: „МОЛ" is never printed on any document (INV, BILL, CRS, ORDO / ORDI, PRF, OFR, credit and debit
notes). It withdraws FR-25a's print, the МОЛ row that closed each party's block. The data stays: `Contact.representative`,
`Org.representative`, the imports that fill them, the search, and the forms' party blocks on screen.

- No print reads the field: `unit/print-party-identity` fails on a `representative` anywhere under
  `packages/reporting/src`, and pins that a document whose parties name one prints byte for byte as one whose parties
  name none. `integration/print-no-representative.flow` prints every kind through the routes (both directions, a
  draft, the companions, the list export, both order sheets) and reads the PDF text and the sheet cells.

## The unit and quantity headings are short in every export (2026-12-10)

Owner: every PDF and Excel export heads its unit column and its quantity column with the short word, in every
language: bg „Мяр." / „Кол.", en „UoM" / „Qty", de „ME" / „Mge.", mk „Мер." / „Кол.". It reverses #127, which had
spelled them out. The screens keep their own words.

- ⚠ **The file's word is not the screen's.** The server's dictionaries hold the short words (`i18n.ts` and
  `invoice-doc.i18n.ts` headers, a bill's `article.unit`, the companion, ORDI, ORDO and stock movement sheets). An
  export whose headings the SPA sends takes them from the catalogue's `export.heading.*`: the report runner maps a
  column's `labelKey` through `web/src/modules/reports/export-headings.ts`, the Products export through
  `fileHeadings`, the analytics sheet names `export.heading.unit`. Never head a screen with `export.heading.*`, nor a
  file's unit or quantity column with a screen key.
- A heading that spells either word out beside another takes the short word too („Res. Mge.", „Мин. кол.",
  „Mge. Soll"); a German compound („Anfangsmenge", „Mindestbestand") and a „Unit price" keep theirs. SUPTO's
  workbooks, the digest and the import parsers are not touched by this.
- Tests: `unit/export-unit-qty-headings` (every dictionary in every language; no column heading that spells a word
  out; every report column whose screen label spells one out is mapped), and the hashes of
  `unit/print-party-identity`, `unit/stock-movement-sheet-pin` and `unit/order-sheet-codes`, re-taken that day with
  the proof that the old words give the old hashes.

## A report's columns: one line, a link per page, one sort, the file as on screen (2026-12-12)

Owner, 2026-12-12: a date and a document number sit on one line, every column with a details page links to it, every
column sorts the whole run, and the export has the columns on screen in their order and the rows in its sort.

- A column says `nowrap` (a `date` is, by default) and the runner keeps heading and cells on one line; the PDF too.
  A name that may wrap says `maxWidth` (the sales history's contact, 200 px).
- ⚠ **The entry's `links` names a page per column**, and the run route resolves them into `row._links` (`rowLinks`),
  one href or a labelled list (a cash sale's invoices). The runner links every visible column that has one; an
  entry with only `drilldown` still links its first column. Build a path with `reports/report-links.ts`: each is a
  route of its app (`/invoicing/orders/<id>` is none: the order opens on `…/edit`). A row carries the ids its links
  need; the export prints only the columns it is asked for, so no id or link reaches a file.
- ⚠ **One comparator, `config/report-sort`**: the grid's header `sortRaw` and the export's `sortReportRows` (the UI
  sends `sortBy`). A date orders by the whole moment (its column's `sortWith`: the time, then the number), text
  naturally („INV-999" before „INV-1000"), a status by its word (the UI's `valueLabels`), blanks last both ways,
  ties as the server listed them. Vuetify hands a descending `sortRaw` its pair swapped: the runner swaps it back.
  A run cut at its cap is never re-sorted on the server: the alert says to narrow it.
- ⚠ **A handler that lays out its own file** (profitability's tree, FR-34.8) reads the request's `sortBy` and words
  from `ctx.file` and answers `meta.ordered: true`, or `exportTable` sorts its rows flat and the tree falls apart. A
  column it always prints says `always` (the tree's Level), its English heading `heading`. A new body field of the
  export route is declared in its `t.Object`, or Elysia drops it before the handler sees it.
- Tests: `unit/report-sort`, `integration/report-links-sort.flow` (every runner report's links, the xlsx and PDF
  columns and row order).

## The sales register's „Cash sale" names the till receipts that paid a document (2026-12-12)

Owner, 2026-12-12: a shop's invoices are paid at the till by a FR-23 payment receipt (CSR-…), not issued for a cash
sale (`cashSaleRef`), so the column read only the latter and stood empty.

- The cell is the cash sale the document was issued for, then the receipts its form lists (`paidBy`: those that took
  money; a credit note's stornos that gave it back), joined by ", "; each opens its page (the cash sale `…/edit`, a
  receipt `…/view`, as the form links it). The file prints the same text.
- ⚠ **One read per run**, `cash-register/receipts-of-run.ts`: its `$or` carries the org and the status in each branch,
  which lets the partial `{ orgId, 'register.paidInvoiceId' }` index serve it. With the org outside the `$or` (the
  one-document `liveReceipts`) the planner scans every receipt of the org on `{ orgId, type, issueDate }`.
- ⚠ `meta.forCashSales` (the money the cash register report counts already) reads the hidden `cashSaleNumber`, never
  the cell: a receipt-paid invoice is not issued for a cash sale.

## An invoice, a credit note and a debit note print as the ОРИГИНАЛ and a copy, in the PDF and the Excel (2026-12-15, #1251)

- ⚠ **One rule says which documents print twice, `printsOriginalAndCopy`** (`invoice-doc.i18n.ts`): an outgoing
  invoice, credit note or debit note prints the ОРИГИНАЛ, then an unmarked copy on a page of its own, in the PDF
  (`pdf/invoice.pdf.ts`) and in the Excel (`excel/invoicing-single.excel.ts`: the mark under the first title, a page
  break, then the copy with an empty mark row, so both pages lay out alike). A draft prints once (ЧЕРНОВА on the PDF),
  and so do a received document and every other type; a caller that names one `copyMark` gets that copy alone. Both
  formats ask this one function: a type that should print twice goes in its `IN_TWO_COPIES`, never in one format.
- ⚠ ExcelJS drops a sheet's page breaks when it loads a file: a test reads them from the sheet's XML
  (`unit/invoice-copies.test.ts`).

## The print note, the terms and a note's reason print whenever they hold text (2026-12-15, #1253)

- ⚠ **A document's texts are read once, in `document-texts.ts`**, for its PDF and its sheet: `documentTexts` (the print
  note, a credit or debit note's reason, „Словом", the notes, the terms) and `orderTexts` (an order's notes and terms,
  on both its sheets). Each prints whenever it holds text, on every copy. One of whitespace only prints nothing, not
  even its label, and a document with none of them prints byte for byte as before (the PDF adds their CSS only when
  one prints). A new text a document prints is read there, never in one format alone.
- ⚠ **„Словом" prints without its tax-base tail** (`splitNotes`), from the notes, where an invoice's form writes it, or
  from a note's `reason`, where a note's form writes it: the reason then prints without it.
- **The sheet of one document prints the notes** (#1253), unlabelled and without that tail, as the PDF does. LGR-03
  (2026-08-20) had taken its notes block off, because the block restated the tax base the totals state: #1253
  replaced that rule.
- The print note is the print dialog's, else the stored `printNote`, cut at `HEADER_NOTE_MAX` (300). The PDF's route
  stores a new one; the sheet only prints it.

## Profitability: simpler filters, the purchase price as the cost, the export follows the search (2026-12-17, #1341)

- ⚠ **An article's tags never enter the tag vocabulary** (`Tag`): only a contact's do, on save (`upsertTags`). A picker
  that lists the vocabulary misses them: `GET /tags?type=product&counts=true` lists the tags the articles carry, joined
  with the vocabulary (`services/biz/tag-list.service.ts#usedTagsOf`). The price tags have no vocabulary at all:
  `type=price` reads them from the articles' price slots and tag prices (`priceTagsOf`).
- ⚠ **The runner's screen search reads a row as it is formatted AND by `reportRowSearchText`**, the export's rule, so
  whatever the file keeps, the screen keeps too. A new column type needs its words in `reportCellWords`, or a search
  for what the screen prints finds it on screen and not in the file.

## A report's today, this month and this year are the org's days, bounded in its zone (2026-12-21, #1452)

- ⚠ **A report's period is the org's days, and a handler bounds them in the org's zone (`reports/report-zone.ts`),
  never on the server's clock** (`` new Date(`${day}T00:00:00.000`) ``, `getFullYear()`, `toISOString().slice(0, 10)`):
  the server runs in UTC. That window holds both ways a document keeps its date: a moment (a till's sale, a movement's
  booking, `createdAt`) on the day the shop's clock showed, a calendar date (00:00 UTC of its day) on its own day in a
  zone at or east of UTC, every org's here. The accountant's books too (`accounting-books/books-ledger.ts#daysOf`), one
  rule for every accounting report: a journal entry's `date` is not always a calendar date (an invoice's entry takes
  its `issueDate`, a till sale's the moment it was rung, a payment's its time, a session's close `new Date()`:
  `auto-journal.service.ts`), and an entry's fiscal period is the org's month (`ensureFiscalPeriod`).
- ⚠ **A row's day goes out as the org's day, `YYYY-MM-DD` (`dayIn`, `$dateToString` with `timezone`), never as a
  raw moment**: the PDF (`base.pdf.ts#fmtDate`) and the sheet (`toExcelDate`) print a calendar day and name a moment's
  UTC day, so a till's sale of 00:20 on 1 January in Sofia printed 31.12. The screen shows a `YYYY-MM-DD` as that day.
- **Known limit, west of UTC** (#1457): 00:00 UTC of a day is the evening before there, so a calendar-dated document
  or imported entry falls on the day before. The registers, stock movements and order sheet do not (`periodRange`, #1919);
  the ledgers, sales history, profitability, warehouse operations, the books and the digest still do.

## A printed date is the organisation's day (2026-12-31, #1919)

- ⚠ **A printer prints calendar days and knows no zone** (`packages/reporting`: `fmtDate`, `toExcelDate`): whoever builds
  what it prints finds the org's day first (`documentDay`, or `localDayOf` for what is always a moment) and hands over
  `YYYY-MM-DD`. A document's own dates, the sale and the invoice it names, a movement's date and its prices', a list's
  rows and „generated" all go so; „generated" is a required option of the four list and report PDFs. A new printer that
  reads the server's clock (`getDate()`) fails `unit/printed-days.test.ts`.
