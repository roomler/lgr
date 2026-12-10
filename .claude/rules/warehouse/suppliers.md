---
paths:
  - "packages/services/src/biz/*supplier*"
  - "packages/api/src/warehouse/controllers/product-supplier.controller.ts"
  - "packages/db/src/models/product-supplier.model.ts"
  - "packages/web/src/modules/inventory/components/ProductSuppliersTab.vue"
  - "packages/web/src/modules/inventory/api/product-suppliers.ts"
  - "packages/config/src/{contact-aliases,movement-notes}.ts"
  - "packages/services/src/biz/doc-import/{supplier-name,matching,map-plusminus-partner,map-plusminus-stokrazp,parse-table}.ts"
  - "packages/tests/src/**/*{supplier,alias,partner}*"
  - "packages/e2e/tests/*supplier*"
  - "scripts/{receive-stock-api,receive-new-products,import-contacts-api,backfill-receipt-suppliers}.ts"
  - "scripts/lib/{supplier-partner,receipt-supplier-backfill,daily-import}.ts"
  - "packages/api/src/invoicing/controllers/contact.controller.ts"
  - "packages/db/src/models/contact.model.ts"
---

# Rules and traps: Warehouse, products, pricing and orders: Supplier facts and supplier names

Part of [`warehouse.md`](../warehouse.md), the rule of its area: supplier facts read from bills and receipts, recorded suppliers (ProductSupplier, preferred), receipts naming their supplier, supplier name matching and contact aliases („Also known as"), the daily contacts import from PlusMinus partners, the receipt-supplier backfill, minimum stock levels
Every section stands here as it stood there. Why each one exists: [`docs/history/warehouse.md`](../../../docs/history/warehouse.md).

## Supplier facts: read from the documents, never stored (FR-28, #622, slices 2 and 7)

- **Who we buy an article from is READ every time**, never kept (`services/biz/product-suppliers.service.ts`:
  `getSupplierFacts`, `findProductIdsBySuppliers`, `findProductIdsWithoutSupplier`). Evidence: a received bill
  (`direction: 'incoming'`, `type: 'invoice'`, status received / partially_paid / paid / overdue) and a completed
  receipt that no bill covers and that carries a `contactId`; a bill and the receipt it covers count once. Drafts,
  voided or cancelled bills, incoming credit and debit notes, reversed or `recordOnly` receipts and supplier orders
  never count. ⚠ A stored "last price" would go on showing a corrected bill's old price: documents are editable in
  every status and nothing re-posts.

- ⚠ **Only a caller with `bills.view` gets them** (`canSeeSupplierFacts`; `canSeeSupplierPrices` for the price): for
  anyone else the KEYS are absent from the answer and a `supplierId` / `noSupplier` filter is a 403. The Suppliers
  tab, column and filters are not drawn for such a role, so a warehouse manager who may edit products but not read
  bills sees no Suppliers tab and cannot record a supplier (a known follow-up).

- **Recorded suppliers** (`ProductSupplier`, `docs/models/warehouse/product-supplier.md`, replication class **R**,
  `services/biz/recorded-suppliers.service.ts`): what a PERSON writes on the article's Suppliers tab: `preferred`,
  `supplierSku`, `leadTimeDays`, `note`. `PUT` / `DELETE /warehouse/product/:id/suppliers/:supplierId` need
  `products.edit`; the supplier must be an ACTIVE supplier or both contact of the same org. ⚠ `preferred` is unique
  per article by a PARTIAL unique index, so setting one clears the previous one first (a moment with none, never
  with two). No bill, receipt or import writes one, and clearing one leaves a supplier the documents name listed
  with its facts. The Products list's Suppliers column lists a supplier only a person recorded (`documents: 0`), and
  the search matches `supplierSku` through its lowered mirror (never a Cyrillic `$regex` from Bun).

- **Receipts name their supplier**: `scripts/receive-stock-api.ts` and `receive-new-products.ts` resolve the PlusMinus
  `partner` by EXACT normalized name (`doc-import/supplier-name.ts`, `scripts/lib/supplier-partner.ts`: case and
  whitespace folded, the `ПАРТНЬОРИ:` prefix stripped, no homoglyph folding, an ACTIVE supplier or both contact, never
  a natural person) and post its `contactId`. They create no contact and do not use the matching ladder's fuzzy
  rungs (a miss is reported, not guessed); the run ends with the partners it could not resolve and their documents.
  ⚠ **The same words with other punctuation are the same name** (`foldName`, the second rule of
  `pickSupplierByName`, since 2026-11-11): PlusMinus prints a document's partner from its partner list („КАМ - 04
  ООД") and keeps the supplier ledger LGR was seeded from in another spelling („КАМ-04 ООД"), which alone left a
  third of the shops' named receipts without their supplier. A shorter, longer or respelled name („REYHER" for
  „F.REYHER Nchfg.GMBH", a missing ООД) is still nobody to a rule: that needs a person, who says it once on the
  contact (next bullet).
  ⚠ An importer never changes a booked receipt (a movement is editable only as a draft): add the supplier BEFORE
  the next run, or name the receipt afterwards with the backfill below.

- **A contact's other names: „Also known as" (`Contact.aliases`, 2026-11-11).** The names a company is written
  under on documents besides its own, typed on the contact form (chips; a name typed and not confirmed with Enter
  is kept by the save). Stored cleaned by ONE function, `config/contact-aliases#cleanContactAliases`, in the form's
  payload and again in the route: trimmed, single-spaced, each once whatever its case, never the contact's own
  name; at most 50, each up to 200 characters (422 beyond). A contact with none keeps neither `aliases` nor its
  mirror `aliasesLower` (`loweredFieldsPlugin` mirrors a list entry by entry now), so nothing changes for the
  contacts that existed before. Who reads them:
  - `pickSupplierByName` asks four questions in order, and the first that any active supplier answers decides
    (one: matched; several: ambiguous): named exactly so; named by the same words; keeps exactly this as an other
    name; keeps the same words as one. ⚠ **A supplier's own name always comes first, so an other name only fills
    a gap**: it can never take a receipt from the supplier that is named so, and no match that worked before it
    changes. ⚠ Each question is answered from the candidates given: a caller holding a PARTIAL set (a search's
    answer) asks the own names over everything it can fetch before it reads any other name. That is why
    `scripts/lib/supplier-partner.ts` and `matching.ts#matchSupplierByName` pass candidates without their other
    names first, and only then with them.
  - `matching.ts#matchContactByName` (the Files import's contact ladder, either side): after a contact NAMED
    exactly so and before the every-word guess, the one contact that keeps exactly this as an other name; two
    are refused, never picked from; the document's tax number still rules a contact out.
  - The contact search (`GET /invoicing/contact?search=`), so the list and every picker find a contact by an
    other name. ⚠ The receipt scripts' resolver finds its candidates through that search: dropping `aliases` from
    the searched fields silently turns every other name off for the daily import.
  - The backfill below (`rule: 'alias'` in its plan and manifest).
  ⚠ `describeMatch`'s two ⚠ lines („no active supplier is named …", „N active suppliers are named …") are a format
  the daily import's log checks read by their opening words: do not reword them.
- **The daily import settles the day's contacts FIRST, from PlusMinus's own partner directory
  (`scripts/import-contacts-api.ts`, family `contacts` of `daily.ts`, 2026-11-12).** The receipts and invoices
  look a supplier or customer up by name, so a partner no contact carries used to arrive as a receipt with no
  supplier, or as a customer created by name alone. `pull-api.ts --families partners` writes `partners.json` into
  the day folder (ONE `apProperties("ДОСТАВЧИЦИ:; КЛИЕНТИ:; ПАРТНЬОРИ:; КОНТРАГЕНТИ:")` call, the vendor client's own
  `loadPartners`): `КЛИЕНТИ` is a shop's customer ledger, `ПАРТНЬОРИ` every name a document ever used (suppliers
  included), each with БУЛСТАТ, ИНДДС, АДРЕС, ГРАД, МОЛ, ТЕЛ./ТЕЛЕФОН. The rules are `doc-import/map-plusminus-partner.ts`
  (pure, tested) and are deliberately narrow:
  - **Which partners**: the ones the day's documents name, a sales invoice's customer and the supplier of a receipt
    that brings stock IN (a price-only restatement, a pure outgoing correction, the КОРЕКЦИЯ placeholder and the org's
    own stores buy nothing), plus, only with `--all-clients`, every `КЛИЕНТИ` entry PlusMinus identifies. Never the
    whole `ПАРТНЬОРИ` list: thousands of names never traded in the period LGR holds.
  - **Who it is in LGR**, in order: the same ЕИК/VAT number (a branch's 13 digits find its head office's 9; a
    placeholder like 999999999 finds nobody), the same name or one of the contact's other names, the same words with
    other punctuation. A contact of that name holding a DIFFERENT ЕИК is another company: a `conflict` for a person.
    Several contacts sharing a number do not stop the run: the one that already plays the role the documents give the
    partner (a receipt's supplier is the supplier, an invoice's customer the customer), then the named one, else the
    oldest (#762: a company held twice, as a customer and as a supplier, used to be settled on the older of the two and
    widened to `both`, which left two active suppliers answering to one name and the receipt with none; the same
    preference applies to a match by name); two that merely share another name, or only the words, are `ambiguous`; only
    a deactivated contact fits: `inactive`. Each of those is an `ACT` of `daily.ts dry`, and nothing is written for it.
  - **What is written**: a contact nobody holds is created with what PlusMinus knows; a contact somebody holds is
    FILLED WHERE EMPTY (ЕИК in `taxId` and `taxNumber`, VAT, phone, address, МОЛ in the notes), given the documents'
    name as one of its other names when the match was made by number or by the words, and widened to `both` when the
    documents use it in a role no other contact of that number plays. **Nothing a person typed is overwritten, nothing
    is deleted or deactivated.** Twins that already exist are not merged either: that is a person's call on the contact
    form, and `scripts/backfill-receipt-suppliers.ts` then names the receipts left without a supplier.
    A SUPPLIER of a receipt that PlusMinus knows by name alone is created by name (a receipt can only name a supplier
    that exists), with a note saying so and the contacts that start with the same word listed for a person to merge;
    a customer PlusMinus says nothing about is left to the invoice import.
  - ⚠ **The civil number (`ЕГН`) is never read**; a sole trader's БУЛСТАТ can be their ЕГН and the seeded contacts
    already carry it, but this neither copies the field nor widens that.
  - `--max-create` (default 80) refuses a run that would create more; the one-off catch-up of a shop's whole
    `КЛИЕНТИ` ledger is `daily.ts book --family contacts --all-clients --execute` after reading its dry run.
  The log lines `Planned: …` and `Done: …` are a format `scripts/lib/daily-import.ts#parseContactsLog` reads.
  A price on a receipt line that is no number ("1.741.5700", "1,74") is reported with a proposed meaning and NOT
  written (`map-plusminus-stokrazp.ts#parsePrice`): the stores correct their cards, LGR follows for the flagged products.
- **A receipt booked without a supplier: `scripts/backfill-receipt-suppliers.ts --org <slug>`**
  (`scripts/lib/receipt-supplier-backfill.ts`). The partner's NAME is still in LGR: in the notes the API importers
  wrote (`deliveryNote`, read back by `config/movement-notes#deliveryNotePartner`), or in the analysis of the Files
  document that booked it, as the warning for a partner no contact matched (`supplier-name.ts#unmatchedPartnerOf`).
  ⚠ That warning's opening words are stored with every analysed document: they are built by
  `unmatchedPartnerWarning` and pinned by a unit test, so do not reword them without a reader that still takes the
  old ones. Same rule as the importers, and it writes `contactId` and nothing else, as a bill made from a receipt
  does (`claimReceipts`), with an audit entry. Dry run by default, counts only (`--names` lists the partner names
  that matched no single active supplier: an org's partners, keep that output private); `--execute --expect <n>`
  writes a manifest first; `--undo <manifest>` takes a run back unless a document claimed the receipt since. Left
  alone: a receipt that says it is no delivery (`noteSaysNoDelivery`), a rolled-back or record-only one, one a
  document holds, one whose partner is written nowhere. ⚠ An org with no supplier contacts resolves nothing: its
  suppliers come first. Idempotent: run it again after adding a supplier.
  - **A receipt that keeps no partner at all** (everything booked before 2026-09-08, when the import first recorded
    one): `--partners <file>` gives the partner PlusMinus holds per document number, and the receipt says which
    document it is in its marker (`stokrazp:<n>`). Make the file with `--collect-partners <dir> --out <file>` from a
    pull of the period (`pull-api.ts --families stokrazp --no-snapshot --dest <dir>`); it holds partner names, keep it
    out of the repo.
  - **One more rule lives only here**, because it needs every contact: a partner whose name is exactly a CUSTOMER's
    is the supplier that carries that customer's tax number, when exactly one does (the same company, kept twice).
  - ⚠ A stock note prints „Доставчик:" on the line above its items table. Until 2026-11-11 the parser read past the
    end of a blank one and stored the table's HEADER row as the partner's name (`parse-table.ts#statedSupplier`
    now stays on the line; `isItemsTableHeader` is how the backfill knows such a stored name is nobody).
- ⚠ **"Below minimum" and "To order" need minimums, and nothing imports one.** They read `Product.minStockLevel`
  and `maxStockLevel`; an org that has set none sees both empty (the stock range filter does not need them).
