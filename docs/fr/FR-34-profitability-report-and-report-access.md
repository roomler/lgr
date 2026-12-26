# FR-34 — A profitability report, access per report, and one look for the inventory reports

| | |
|---|---|
| **Status** | Specified 2026-12-16. Built 2026-12-17: A in #1330, B in #1329 and #1334, C in #1326 and #1331, D in #1333 (migration 0031), E in #1335, and #1337. Live on lgrai.app since `v20261217-c6ce6a329269`; checked there (§9). |
| **Builds on** | FR-06 (the report registry and its runner), FR-07 (warehouse operations: the sales side, its effective date and cost basis), FR-27 (one access model: the catalogue, the role editor, the templates), FR-28 (the Products list's filters and the order tree), FR-23 (an invoice issued for a cash sale, `cashSaleRef`) |
| **Touches** | `services/biz/reports` (a new handler, the sales-side pipeline shared with warehouse operations), `services/biz/report-registry*`, `config/access` (catalogue, levels, pages, templates, legacy), `packages/migrations`, `web/src/modules/reports`, `web/src/modules/portal/views/settings/RoleEditorView.vue`, `web/src/modules/inventory` (three pages go), `ui-shared` (nav registry, locales) |
| **Tracking** | [roomler/lgr#1324](https://github.com/roomler/lgr/issues/1324) |
| **Code anchors** | origin/master `9bb9f768` (2026-12-16). Anchors, not gospel. |

## 0. The request (owner, 2026-12-16)

> We need profitability report based on invoices, crs, bills similar to /reports/warehouse-operations, for a given
> Interval (from/to) with the ability to group by one or more of these: Product, Product Tag, Client vs sold without
> Client (CRS without invoice), Client Tag, Supplier, Supplier Tag. Similar to the hierarchical grouping (Article /
> Warehouse / Client) of a reservation, the grouping should be displayed hierarchically (nested/collapsible grids with
> aggregation on each level). Product and Contact selection should allow multi selection. The granularity of filters
> should be as the product filters at /inventory/products and the contact filters at /invoicing/contacts. The result
> grid should be paginated, sortable and filterable. The report should be available in the Reports app next to the
> other Inventory reports, also configurable via Role and Access: access granularity for Reports should be per report
> type and per report, e.g. Receivables → Aging Report. The grid (pagination, filters, look and feel) of the other
> Inventory reports (inventory valuation, warehouse operations, product ledger, stock levels, stock movements) should
> be made consistent with the grid, filters and look and feel of /inventory/products. Remove /inventory/inventory-valuation,
> /inventory/stock-levels, /inventory/opening-stock: these are obsolete and exist as other pages or reports.

| Part of the request | Section | Requirements | Slice |
|---|---|---|---|
| The profitability figures, from invoices, cash sales and bills | §1 | FR-34.1 to .6 | A |
| Group by one or more of six dimensions | §1.3 | FR-34.4, .5 | A |
| Multi-selection, filters as the Products and Contacts lists | §3 | FR-34.20 to .23 | B |
| Hierarchical, collapsible, aggregated on each level; paginated, sortable, filterable | §2 | FR-34.10 to .16 | C |
| In Reports next to the Inventory reports | §1.1 | FR-34.1 | A |
| Access per report type and per report | §4 | FR-34.30 to .37 | D |
| The five inventory reports look and filter like Products | §5 | FR-34.40 to .44 | B |
| Three obsolete inventory pages go | §6 | FR-34.50 to .52 | E |

## 1. The report: what it counts

**FR-34.1** A registry report `profitability`, category `inventory`, label „Рентабилност" / "Profitability", icon
`mdi-finance`, its own view (`view: 'custom'`, route `/profitability`) driven by the registry's run and export endpoints
(the gate, the parameter validation, the field groups and the export come with them). Outputs: table, xlsx, pdf.

**FR-34.2 What a sale is.** The sales side of FR-07, read by the same pipeline, so the two reports reconcile: the live
(`confirmed`, `completed`), not record-only dispatches and the returns on the sales side (negative); a document's
effective date (`EFFECTIVE_DATE`); a stock note an issued invoice claims, sold at that invoice's price
(`CLAIMED_SALE_UNIT_PRICE`). Invoices, debit notes and cash sales add; credit notes and returns subtract. The pipeline
that warehouse operations builds is taken out into one builder both reports call; warehouse operations' answers do not
change (its tests stay green unchanged).

**FR-34.3 The figures.** Per sale line: quantity, revenue (the line's document value, net of VAT, in the org's
currency, as warehouse operations' `value`), cost (warehouse operations' cost basis: layer allocations, else the
resolved unit cost, else the article's average cost; `meta.costBasis` says when the last was used), profit = revenue −
cost. A row shows quantity, revenue, cost, profit and margin % (profit / revenue; empty when revenue is 0). The report is cost figures through and through: `fieldGroup: 'costs'`, so a role without
`products.costs` is not offered it (FR-27.11.C.1).

### 1.3 The dimensions

**FR-34.4** `groupBy` is an ORDERED list of one to six dimensions, default `['product']`:

| Dimension | A sale line belongs to |
|---|---|
| `product` | its article |
| `productTag` | each tag of its article; an article with none: „(без етикет)" / "(no tag)" |
| `client` | the document's customer. A cash sale an invoice was later issued for (FR-23, `cashSaleRef.cashSaleId`) belongs to that invoice's customer. A sale with no customer is the group „Без клиент (касова продажба)" / "No client (cash register)" |
| `clientTag` | each tag of that customer; no customer: the no-client group; a customer with no tag: "(no tag)" |
| `supplier` | the supplier of the article's last completed delivery (a bill or a goods receipt, its party) on or before the sale's effective date; none before it: the article's preferred supplier (FR-28.9); none: „(без доставчик)" / "(no supplier)" |
| `supplierTag` | each tag of that supplier; no supplier: the no-supplier group; a supplier with no tag: "(no tag)" |

**FR-34.5 A line under several tags counts once in every node.** A line counts in each of its tags' groups, so the
groups of one tag level may add up to more than their parent. Every node's figures are therefore computed over the
DISTINCT sale lines under it, never by adding up its children, and the grand total is the distinct lines' total.

**FR-34.6 The supplier dimensions and filter are incoming-document data** (FR-28.6): a caller without `bills.view`
is not offered them, and a run that asks for one is refused (403 `capability_required`, as the Products list's
supplier filter: `SUPPLIER_FILTER_REFUSAL`).

### 1.4 The wire

**FR-34.7** The `table` run answers with BASE groups, never the tree: one row per distinct `(productId, clientId|null,
supplierId|null)` with `quantity`, `revenue`, `cost`, and `meta.dict` = `{ products: {id: {name, sku, unit, tags}}, contacts: {id: {name, tags}} }` (the
suppliers are contacts too). The tree is built by ONE import-pure function, `config/src/profitability-tree.ts`
(`buildProfitTree(rows, dict, groupBy, labels)`), unit-tested, used by the view and by the server for the file.
The base rows are capped at the xlsx cap (50 000), not the table's 1 000; over it, `meta.truncated` as today.

**FR-34.8 The file.** xlsx and pdf print the tree with every node open: a Level column, the node's label indented by
level, the figures, the grand total last. The parameters are printed in the heading as the other reports do.

## 2. The grid

**FR-34.10** One table, as the order tree draws it (FR-28.38, `order-tree/OrderTree.vue`): the first column is the
node's label, indented by depth, with a toggle; the figure columns follow; a parent row is bold and carries its
aggregates. The dimension's name is the first column's heading („Артикул / Клиент / …" in the chosen order).

**FR-34.11** Paginated: the top level is paged with the Products list's page sizes and footer (`page-sizes.ts`).
Children are never paged away from their parent.

**FR-34.12** Sortable: a click on a heading sorts the siblings of every level by that column (the label column sorts
by name); default: profit, descending.

**FR-34.13** Filterable: a search box over the grid keeps a node whose label matches and its ancestors (and opens the
path to it); the report's own parameters (§3) narrow what is counted, the search narrows only what is shown.

**FR-34.14** Expand all / collapse all; a node's open state survives a sort, a page change and a re-run with the same
`groupBy`.

**FR-34.15** A product's label links to the article, a client's or a supplier's to the contact (`report-links.ts`).

**FR-34.16** Totals: a totals row (the distinct lines' total, FR-34.5) above the grid's body, as the other reports
show theirs; the column cog picks and orders the figure columns as the Products list's does.

## 3. The filters

> **Since #1341 (owner, 2026-12-17)** the profitability page draws fewer filters: articles, article tags, price tags,
> counterparties, counterparty tags (each several, typed or in a search dialog) and „Sales without a client", plus the
> cost (`costBasis`: the stock's or the purchase price). They are keys of the same two parameters below; the report
> runner keeps the lists' whole filters. See §10.

**FR-34.20 The products** are chosen with the Products list's own filters (`ProductFilterBar`: search, category, type,
tags, price tags, supplier, no supplier, status, warehouse, stock bounds), sent as the list's query
(`productListParams`) in a `productFilter` parameter and resolved on the server by the list's own builder
(`resolveProductListFilter`), plus a multi-selection of articles (`ids`), ANDed. An empty filter is all articles.

**FR-34.21 The contacts** (clients) are chosen with the Contacts list's filters (search, type, tags) in a
`contactFilter` parameter, resolved by the list's own builder (taken out of the contact controller if it is inline),
plus a multi-selection of contacts (`ids`). "No client" is a tick of its own in the same field (include / only /
exclude cash sales with no customer).

**FR-34.22** `productFilter` and `contactFilter` are new `ParamType`s of the registry, validated by `validateParams`
(an object of known keys only; unknown keys dropped; ids that are no ObjectId dropped) and drawn by the runner and by
the profitability view with the same field components, so any report can take them.

**FR-34.23** The other parameters: `period` (presets and from/to, default `this_month`), `warehouseId`, `docTypes`
(invoice, cash_sale, credit_note, debit_note, dispatch_note), `groupBy` (§1.3, an ordered multiselect).

## 4. Access per report type and per report

**FR-34.30 One capability per report.** The catalogue (`config/access/catalogue.ts`) gets one feature per report type
in the `reports` group: `reports-sales`, `reports-purchase`, `reports-receivables`, `reports-inventory`,
`reports-accounting`; each feature's actions are the ids of its reports (`reports-receivables.aging`,
`reports-inventory.profitability`). The fiscal tables keep their `supto` feature. The report ids per type are an
import-pure list in `config/access`; a unit test holds it and the registry equal both ways (a registry report with no
capability, or a capability with no report, fails).

**FR-34.31 What opens a report.** A report is listed, opened, run and exported only when the role holds its own
capability, AND its data capability (`entry.cap`, as today), AND its field group (as today). Export still needs
`reports.export` on top. The catalog, run and export routes and the page access (`PAGE_ACCESS['/reports/<id>']`) read
the same rule; the hub and the menu list only what opens.

**FR-34.32** `reports.view` (the Reports app) is implied by any per-report capability (the catalogue's implied caps),
so a role that is given one report opens the app, and a role given none does not see it.

**FR-34.33 The role editor** shows, in the Reports panel, one row per report type with a tick for the whole type
(ticked, unticked or partial) that opens to one tick per report, by its name. A report whose data capability the
role does not hold is shown with a hint naming what it also needs, never silently useless.

**FR-34.34 Nobody's access changes on deploy.** A versioned migration gives every stored role that holds
`reports.view` every per-report capability (idempotent; an Administrator's `all` needs none); every template that holds
`reports.view` gets them; the legacy compiler maps `reports.read` to them. `access-differential.flow.test.ts` stays
green unchanged.

**FR-34.35** An older on-prem master (FR-20) that receives a role with capabilities it does not know must not fail:
check how `grantOfRole` treats an unknown capability and say so in the PR.

**FR-34.36** A new report added later without its capability fails the unit test of FR-34.30, and its id is in the
template of every role that holds `reports.view` (the migration's rule repeats for a later report: a later migration).

**FR-34.37** Tests: a role with only `reports-receivables.aging` (and `sales-docs.view`) sees exactly the Aging report
in the catalog and the menu, opens it, and gets 404 on the run of any other report.

## 5. The inventory reports: one look with the Products list

**FR-34.40** The report runner looks like a list: the Products list's scaffold (`ListScaffold`): the title with its
actions on the right (Export, columns), the filter card, the results card with the count and the column cog, the same
table density, hover and footer, and the Products list's page sizes. It applies to the runner, so every runner report
gets the look.

**FR-34.41** Every column sorts (as today, `config/report-sort`), the grid's pages are the footer's, and a search box
over the results filters what is shown.

**FR-34.42** The product parameters of the five inventory reports (inventory valuation, warehouse operations, product
ledger, stock levels, stock movements) become `productFilter` (FR-34.20): the Products list's filters and a
multi-selection of articles. A report that needs exactly one article (the product ledger) keeps a single choice.
The contact parameter of warehouse operations becomes `contactFilter`.

**FR-34.43** A URL with the old single `productId` / `categoryId` / `contactId` still opens the report with that
filter applied (links from other pages and saved favourites).

**FR-34.44** The table cap: measure the five reports at regal's volume and raise `TABLE_ROW_CAP` where paging makes the
"narrow the period" alert avoidable; the alert stays for what is over the cap.

## 6. Three pages go

**FR-34.50** `/inventory/inventory-valuation`, `/inventory/stock-levels` and `/inventory/opening-stock` are removed:
the views, the Inventory menu's entries, the page-registry rows and their `PAGE_ACCESS` rows.

**FR-34.51** Their URLs redirect: the first two to `/reports/inventory-valuation` and `/reports/stock-levels`, the
third to `/inventory/movements`. A saved favourite to one of them follows the redirect or is dropped, never a 404.

**FR-34.52** The API they called stays where another caller (a page, a script, an importer, a test) uses it; what only
these pages used goes with its route rule. The catalogue's features stay (stored roles hold them; `valuation.view`
gates the inventory valuation report).

## 7. Slices

| Slice | What | Requirements |
|---|---|---|
| A | The profitability handler: the shared sales pipeline, the dimensions, the base groups, the file, integration tests that reconcile it with warehouse operations | FR-34.1 to .8 |
| B | `productFilter` / `contactFilter` (server and fields), the runner's look, the five inventory reports' filters | FR-34.20 to .23, .40 to .44 |
| C | The profitability view: the tree builder and the grid | FR-34.10 to .16 |
| D | Access per report type and per report | FR-34.30 to .37 |
| E | The three pages go | FR-34.50 to .52 |

## 8. Verification

- Unit: the tree builder (FR-34.5 tag double-membership, sort, filter, paging), the parameter validation, the
  catalogue ↔ registry test, the editor's levels for the report features.
- Integration: the handler on seeded documents: every dimension, a cash sale with no customer, a cash sale invoiced to a
  customer, a credit note, a claimed stock note, the supplier of the last delivery before the sale, a reconciliation
  with warehouse operations' sales totals for the same filters; the per-report gate on catalog, run and export; the
  migration (idempotent, nobody's access changes).
- e2e: the profitability page grouped by two dimensions, opened, sorted, filtered and paged; a role editor tick that
  leaves one report and the hub that shows only it; the three old URLs redirect.
- Production, after the deploy: the report on the test copy of a shop (`test-regal-pz`) for this quarter, grouped by
  product, against warehouse operations' sales for the same period (revenue, cost and profit equal).

## 9. Checked on production (2026-12-17)

- Migration `0031-report-capabilities` ran by hand before the roll: 626 of 626 roles holding `reports.view` given every
  report's capability, nothing pending after it.
- Every role of regal-pz, regal-sf, test-regal-pz and test-regal-sf (46) opens the same reports as before (the old rule:
  `reports.view`, the data capability, the costs), 0 changed; a role that opens warehouse operations and sees costs
  also opens profitability.
- 2026-10-01 to 2026-12-31, grouped by product, against warehouse operations' sales by product (the same rows): equal to
  the rounding of each report's rows (regal-pz revenue 360 400.17 against 360 400.28, cost 488 447.56 against
  488 447.53); 1.5 to 2.5 s a run; grouped by product tag, client and supplier: 6 377 base rows, the same totals.
- ⚠ What the figures say about the data, not the report: regal-pz's profit for the quarter reads −128 047, regal-sf's
  −29 297, in both reports. 1 418 of regal-pz's 8 249 sales lines carry a resolved average cost above their sale price
  (391 233 of cost against 250 839 of revenue). Many articles' stored average cost (`StockLevel.avgCost`, which the sale
  lines take as `resolvedUnitCost`) is far above their purchase price: ГАЙКА М8 DIN 934 0.0241 bought, 12.96 average; БОЛТ
  М20Х60 0.3475 bought, 1.0481 on its sale lines. Correcting those averages is a data decision of its own.

## 10. Simpler filters, the purchase price, the export's search (2026-12-17, #1341)

**FR-34.60** The profitability page's filters are six fields, each picking several: articles (`productFilter.ids`),
article tags (`productFilter.tags`), price tags (`productFilter.priceTags`), counterparties (`contactFilter.ids`, the
customers), counterparty tags (`contactFilter.tags`) and „Sales without a client" (`contactFilter.noClient`). An
article or a counterparty is typed into an autocomplete or ticked in the search dialog a document opens; a tag is
picked in an autocomplete or ticked in a dialog that lists every tag of its kind with how many carry it. The page reads
and writes only these keys of the address.

**FR-34.61** `costBasis`: `stock` (the default, FR-34.3) or `purchase`, the article's purchase price on its card times
the quantity, for every line. `meta.noPurchasePriceLines` counts the lines whose article has none (costed at 0); the
page says so. The file prints the cost chosen among its parameters.

**FR-34.62** The export keeps what the results search keeps: the tree's matches, their subtrees and their ancestors
(FR-34.13), the grand total the run's. The runner's export does the same for its rows (`config/report-row-search`).

**FR-34.63** An old link's `?productId=` / `?contactId=` is applied and the address is rewritten in the new form at
once. The page's short e2e test is in the pull request smoke.

