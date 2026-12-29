# StockMovement

## Entity Interface

```typescript
export interface IStockMovementLine {
  id?: string
  productId: string
  quantity: number
  unitCost: number
  totalCost: number
  batchNumber?: string
  expiryDate?: Date
  serialNumbers?: string[]
  /** The article's price at each level when the movement's prices were taken (`config/movement-prices`). */
  prices?: Array<{ level: string; price: number }>
}

export interface IStockMovement extends TenantEntity {
  /** The mirror that took its stock back: when its document was removed, or by a revert (`POST /:id/revert`). It stays `completed`. */
  reversedBy?: string
  reversedAt?: Date
  /** On a revert's mirror: the movement it took back. */
  reversalOf?: string
  /** Raised by each edit of the booked movement (`movement-edit.service`); absent until the first. */
  revision?: number
  editedAt?: Date
  editedBy?: string
  /** When the lines' `prices` were taken, and on what (`config/movement-prices`); absent until they are. */
  pricesAt?: Date
  pricesFrom?: 'booking' | 'edit' | 'document' | 'backfill'
  movementNumber: string
  type: string
  status: string
  date: Date
  fromWarehouseId?: string
  toWarehouseId?: string
  /** The external warehouse a completed movement named on a side: no stock moved there. */
  externalFromWarehouseId?: string
  externalToWarehouseId?: string
  contactId?: string
  invoiceId?: string
  productionOrderId?: string
  lines: IStockMovementLine[]
  totalAmount: number
  notes?: string
  journalEntryId?: string
  createdBy: string
}
```

## Field Reference

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| id | string | Yes | auto | Primary key |
| orgId | string | Yes | - | Tenant identifier |
| movementNumber | string | Yes | auto-generated | Sequential number (format: `SM-YYYY-NNNNN`) |
| type | string | Yes | - | One of: `receipt`, `dispatch`, `transfer`, `adjustment`, `return`, `production_in`, `production_out` |
| status | string | Yes | `'draft'` | One of: `draft`, `confirmed`, `completed`, `cancelled` |
| date | Date | Yes | now | Movement date |
| fromWarehouseId | string | No | - | Ref to Warehouse (source). On a completed movement: a warehouse whose stock it took out |
| toWarehouseId | string | No | - | Ref to Warehouse (destination). On a completed movement: a warehouse whose stock it added to |
| externalFromWarehouseId | string | No | - | Ref to an external Warehouse the goods came from. Set when the movement is completed; a draft keeps the form's choice in `fromWarehouseId` |
| externalToWarehouseId | string | No | - | Ref to an external Warehouse the goods went to. Set when the movement is completed; a draft keeps the form's choice in `toWarehouseId` |
| contactId | string | No | - | Ref to Contact (supplier/customer). A movement of a document (`invoiceId`) names the document's party, and follows it when the document moves to another contact (since 2026-12-08, `services/biz/document/movement-party.ts`; migration `0026` put the older ones right). A correction the document was made from that names nobody stays nobody's |
| invoiceId | string | No | - | Ref to Invoice (linked invoice) |
| productionOrderId | string | No | - | Ref to ProductionOrder (ERP cross-module) |
| lines | IStockMovementLine[] | Yes | - | Movement line items (child table in SQLite) |
| totalAmount | number | Yes | `0` | Sum total of all line costs |
| notes | string | No | - | Free-text notes |
| journalEntryId | string | No | - | Ref to JournalEntry (accounting cross-module) |
| reversedBy | string | No | - | The movement that took this one's stock back (a revert, the Files rollback's mirror, or the void of the bill that booked it, #1822). The original stays `completed` |
| reversedAt | Date | No | - | When it was taken back |
| reversalOf | string | No | - | On a revert's or a bill's void's mirror: the movement it took back |
| revision | number | No | - | How many times the booked movement was edited. An edit and a revert each claim the revision they read |
| editedAt | Date | No | - | When it was last edited after booking |
| editedBy | string | No | - | Ref to the User who last edited it after booking |
| pricesAt | Date | No | - | When the lines' `prices` were taken from the catalogue (see "The prices of the moment"). Absent on a draft and on a movement no writer has reached yet |
| pricesFrom | string | No | - | What took them: `booking`, `edit`, `document` (a save of the document that holds it) or `backfill` (migration 0029) |
| createdBy | string | Yes | - | Ref to User who created the movement |
| createdAt | Date | Yes | auto | Timestamp |
| updatedAt | Date | Yes | auto | Timestamp |

### IStockMovementLine

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| id | string | No | Auto-generated |
| productId | string | Yes | Ref to Product |
| quantity | number | Yes | Quantity moved |
| unitCost | number | Yes | Cost per unit |
| totalCost | number | Yes | Line total (quantity x unitCost) |
| batchNumber | string | No | Batch/lot number for traceability |
| expiryDate | Date | No | Expiry date (for perishable goods) |
| serialNumbers | string[] | No | Serial numbers for serialized items |
| prices | `{level, price}[]` | No | The article's price at each level when the movement's prices were taken (`pricesAt`): `selling`, then each canonical slot by its name (`Доставна цена`, `Цена на едро`, `Цена 0`..`Цена 10`), only the levels with a price above zero. Absent until taken; `[]` means "no price at any level" |

## Relationships

- **Warehouse** (fromWarehouseId) -- source warehouse (for dispatch, transfer)
- **Warehouse** (toWarehouseId) -- destination warehouse (for receipt, transfer)
- **Warehouse** (externalFromWarehouseId, externalToWarehouseId) -- the external warehouse on a transfer's other side
- **Product** (lines[].productId) -- products being moved
- **Contact** (contactId) -- supplier or customer associated with the movement
- **Invoice** (invoiceId) -- linked invoice (e.g., purchase receipt from invoice)
- **ProductionOrder** (productionOrderId) -- linked production order (cross-module with ERP)
- **JournalEntry** (journalEntryId) -- linked accounting entry (cross-module with Accounting)
- **User** (createdBy) -- user who created the movement
- **InventoryCount** -- adjustment movements are auto-created when completing inventory counts with variances

## Costs between two of the org's own warehouses

Goods a bill brings in arrive at what the bill charges for them, its discounts off (`resolvedUnitCost`, #1782); the line's `unitCost` and `totalCost` keep the price before the discount.

A movement that books both sides (a transfer between two warehouses that keep stock) moves goods that are already valued (#778). On confirm the goods arrive at what they cost where they left: the source level's average for a weighted-average article, the cost of the layers consumed for FIFO/LIFO/FEFO, the standard cost for a standard one. The line's `unitCost` is only what the form showed; `resolvedUnitCost` records what was booked. The org's stock value is the same before and after. Only a source with no level to consume from (the goods went below zero there) falls back to the line's cost.

## External warehouses

A warehouse marked `isExternal` (see [Warehouse](warehouse.md)) is another site's: it keeps no stock in this org.

- Only a `transfer` names one, with a warehouse of the org's own on the other side. Any other type naming one answers 422 `{ code: 'external_warehouse_not_transfer' }`; a transfer with no warehouse of the org's own answers 422 `{ code: 'transfer_without_own_warehouse' }`. The rule is `movementWarehouseRefusal` in `packages/config/src/movement-warehouses.ts`.
- Confirming books the org's own side only: a transfer to an external warehouse takes the goods out of the From warehouse, a transfer from one brings them into the To warehouse at the line's cost. No level and no cost layer is written for the external one.
- **On a completed movement `fromWarehouseId` / `toWarehouseId` name only warehouses whose stock it moved.** The id of the external warehouse moves to `externalFromWarehouseId` / `externalToWarehouseId` when the movement is completed. A reader that wants the other side of a transfer reads `fromWarehouseId || externalFromWarehouseId` (and the same for To).
- The flag is read when the movement is written and again when it is confirmed. A draft does not remember it.

## Reverting a movement (2026-12-07, #1086)

`POST /:id/revert` (`services/biz/movement-revert.service.ts`) takes a completed movement back by booking its mirror image as a new, completed movement, in one transaction with the original's `reversedBy` and, for an adjustment, the cancellation of its inventory count.

- **The mirror** (`reversalShape`): a transfer goes back the way it came; a receipt goes out as a `return` from its warehouse, a dispatch comes back as a `return` into its warehouse, a `return` is undone by a receipt or a dispatch; `production_in` and `production_out` swap; an adjustment INTO a warehouse is mirrored by the same lines with their quantities negated, a write-off (From) puts the quantities back in.
- **The cost.** Each line goes back at the cost it moved at (`resolvedUnitCost`), and what the reversal takes out of a level takes that value with it (`moveLevel`'s `restoreAverage`, reversals only, the void of a bill or of a customer's credit note among them since #1822: `avg = (Q·A − |q|·c) / (Q − |q|)`), so an average pulled down by goods booked at 0 goes back up. Goods sold in between keep what they were sold at: the shelf ends with the value it would have had. Every other booking still takes goods out at the average.
- **The books**: the mirror's journal entry is the original's with debit and credit swapped (`createMovementReversalEntry`, from `post-entries#postMovementReversal`). A movement reverted before its entry was made gets none, nor does its mirror.
- No bill or sales invoice is made from a mirror (`receipt_is_reversal` / `dispatch_is_reversal`), and it carries no contact, as the Files rollback's mirror does not.
- **Refused** (409/422, a `code` the page words in four languages, `warehouse.refusals.revert_*`): not completed; itself a reversal; already reverted (claimed conditionally on `reversedBy` absent, so two reverts at once give one mirror); a record of another movement's goods (`recordOnly`); nothing booked; held by a document (an invoice, a bill, a till sale, a Files import, a production order: undone there, with its document); an article not on weighted average; and a mirror that would take away more than a warehouse holds, unless the org allows negative stock.
- **Access**: `movements.revert`, an extra in no level. The Administrator holds it; any other role only when it is ticked on its role page.

## Editing a booked movement (2026-12-08)

`PUT /:id` on a completed movement (`services/biz/movement-edit.service.ts`) changes its date, warehouses, partner, reference, notes and lines in place and books it again under its own number, in one transaction: the old lines go back as a revert would take them (at the costs they moved at, from the warehouses whose stock they moved), the new ones are booked as a confirm books them, and `revision` goes up. No mirror document is made; the audit log keeps what it said before. A change of date, partner, reference or notes alone books nothing again.

- **Refused** (409/422, a `code` the page words in four languages, `warehouse.refusals.edit_*`): not completed; a reversal; reverted; `recordOnly`; held by a document (as a revert is); booked from an imported document (its `notes` marker); its journal entry posted or owed (revert it instead); layered costing; a correction's warehouse when it came with an inventory count; a level taken below zero, or further below, unless the org allows negative stock; no lines; `movement_changed` when the body's `revision` is not the movement's, or another edit or a revert claimed it first.
- **Costs**: a role that sees no costs keeps each line's cost; the total is recomputed from the lines it kept.
- **Inventory count**: a correction's count is changed to say what the correction says now.
- **Access**: `movements.edit-booked`, an extra in no level: the Administrator holds it, any other role when it is ticked on its role page. A role without `movements.create` (a Seller) edits booked transfers only (FR-26.7).

## The prices of the moment (2026-12-10)

„Print Stock Movement" prints one or more price levels of each article, and a reprint a month later prints the same figures: the prices as they were when the movement happened (owner, 2026-12-10). So each line keeps its article's `prices`, and the movement says when (`pricesAt`) and on what (`pricesFrom`) they were taken. `services/biz/movement-prices.service.ts` holds the rules; these are the only writers:

| `pricesFrom` | Written by | When |
|---|---|---|
| `booking` | `warehouse.service#bookMovement`, in the update that completes the movement; `lib/opening-stock` (which books without a booking) | Every booking. The prices are read by the booking's own costing read, in its transaction (FR-29.5: still one read of the articles, whatever the number of lines). A refused booking keeps none. A movement replayed from another site (`importedFrom`) that already carries a snapshot keeps the site's |
| `edit` | `movement-edit.service`, in the edit's own compare-and-set | An edit of a booked movement, only when a line's figures changed (an article repriced since, or a line added) or the movement had none: an edit of the notes alone keeps its `pricesAt` |
| `document` | `retakeDocumentPrices`, after `updateDocument` saved the document, and after a receipt-linked bill's issue or receive carried its prices to the articles | A save of the document that holds the movement (`invoiceId`: the movement it booked, and the receipts or notes it was made from). Only the movements whose figures changed, or that had none; each in a compare-and-set on what was read (`revision`, `pricesAt`, still booked and not reverted), with one audit entry (`pricesAt` / `pricesFrom` before and after, and how many lines were repriced; never the figures), correlated by the document |
| `backfill` | migration `0029-movement-price-snapshot` | Once, for each movement booked before the release: the catalogue as it stood when it ran |

- **Never on a print.** The print reads what the movement kept, and the catalogue only where it kept nothing (a draft, or a movement no writer has reached yet).
- **Kept as they were**: a reverted movement and its reversal, and every movement of a voided or cancelled document (a void books its reversal under the document's `invoiceId`; it marks the two, `reversedBy` / `reversalOf`, where it takes out goods the document brought in, #1822), whatever the document's later saves.
- **An article the catalogue no longer holds** keeps what its line held: a figure is never dropped for a price that cannot be read.
- **What a role reads**: every answer that carries lines (the page, a create and its replay, a draft's edit, a confirm, an edit of the booked movement, a revert's mirror) gives each level only to a role that sees it (`redactMovement` / `redactMovementLine`, `capOfMovementPrice`): `selling` with `products.price:selling`, `Доставна цена` with `products.costs`, a slot with its own. The audit trail does the same with a create entry's lines (`audit-visible`). The list, the product and contact ledgers, the reports and a bill's list of its receipts never carry a line whole.

## API Endpoints (prefix: `/api/org/:orgId/warehouse/movement`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/` | Yes | List movements (filters: `type`, `status`, `warehouseId`, `productId`, `dateFrom`, `dateTo`; pagination: `page`, `size`, `sortBy`, `sortOrder`). Response enriches records with `fromWarehouseName`, `toWarehouseName`, `contactName`, and with `fromExternal` / `toExternal` (whether that side is an external warehouse). `warehouseId` and the two name sorts also read the external pair. |
| POST | `/` | Yes | Create movement (status defaults to `draft`; `movementNumber` auto-generated if not provided). A `dispatch` naming To, a `receipt` naming From, a `transfer` naming To with no From or an `adjustment` naming both answers 422 (FR-22.31b). So does an external warehouse on anything but a transfer, and a transfer with no warehouse of the org's own |
| GET | `/:id` | Yes | Get movement by ID (lines enriched with `productName`, `productSku`; `fromExternal` / `toExternal` say which side is an external warehouse; `reversedByNumber` / `reversalOfNumber` name the two ends of a revert) |
| GET | `/:id/export` | Yes | „Print Stock Movement" (owner, 2026-12-10; `services/biz/stock-movement-print.service`): the movement as its printed document, any type and status, a PDF named `<movementNumber>.pdf`. Query: `locale`, and `priceLevel` or `priceLevels` (comma-separated, in the order they print; `config/stock-receipt-price`). None asked, or `priceLevels=` sent empty, prints no price: the sheet the movement e-mail attaches. A level is the price the movement kept when it happened (`lines[].prices`, `pricesAt`); a draft, or a movement that keeps none, prints the catalogue's of the day it prints, under „Цени към". `booked` is the line's own price and needs `products.costs` (S-39); every other level is the role's to see (FR-27.11): 403 `capability_required` naming every capability missing; 422 for a name that is no level, one asked twice, too many, or both parameters. The document that booked the movement is named on it for a session that reads its kind, while it stands (#493); „Приел" is the bill's creator on a bill's receipt, else the movement's. 404 when the org has no such movement, 503 when the renderer fails |
| GET | `/:id/stock-receipt` | Yes | `/export` under the name it had until 2026-12-10, kept for a tab of the SPA left open across the release: the same file, but none asked prints the default level („Цена на едро", or the first level the role sees). It refuses no movement any more (until then a dispatch, a write-off, a draft and goods taken back answered 422) |
| PUT | `/:id` | Yes | Update a draft (the movements work), or a completed movement (`movements.edit-booked`: booked again in place, see "Editing a booked movement"; the body may carry the `revision` the page loaded; answers `{ stockMovement, countId? }`). `fromWarehouseId` / `toWarehouseId` / `contactId` take `null` to clear; left out, they stay. Judged as the movement would stand after the edit |
| POST | `/:id/confirm` | Yes | Confirm a draft movement -- triggers stock level updates via the warehouse business service. Refuses a draft whose warehouses do not fit its type (422), reading the external flag as it is now |
| POST | `/:id/revert` | `movements.revert` | Take a completed movement back by its mirror image (see "Reverting a movement"). Answers `{ stockMovement, reverted, cancelledCountId? }`; 404 when the org has no such movement, 409/422 with a `revert_*` code when refused |
