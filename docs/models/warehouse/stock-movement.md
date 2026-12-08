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
| reversedBy | string | No | - | The movement that took this one's stock back (a revert, or the Files rollback's mirror). The original stays `completed` |
| reversedAt | Date | No | - | When it was taken back |
| reversalOf | string | No | - | On a revert's mirror: the movement it took back |
| revision | number | No | - | How many times the booked movement was edited. An edit and a revert each claim the revision they read |
| editedAt | Date | No | - | When it was last edited after booking |
| editedBy | string | No | - | Ref to the User who last edited it after booking |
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
- **The cost.** Each line goes back at the cost it moved at (`resolvedUnitCost`), and what the reversal takes out of a level takes that value with it (`moveLevel`'s `restoreAverage`, reversals only: `avg = (Q·A − |q|·c) / (Q − |q|)`), so an average pulled down by goods booked at 0 goes back up. Goods sold in between keep what they were sold at: the shelf ends with the value it would have had. Every other booking still takes goods out at the average.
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

## API Endpoints (prefix: `/api/org/:orgId/warehouse/movement`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/` | Yes | List movements (filters: `type`, `status`, `warehouseId`, `productId`, `dateFrom`, `dateTo`; pagination: `page`, `size`, `sortBy`, `sortOrder`). Response enriches records with `fromWarehouseName`, `toWarehouseName`, `contactName`, and with `fromExternal` / `toExternal` (whether that side is an external warehouse). `warehouseId` and the two name sorts also read the external pair. |
| POST | `/` | Yes | Create movement (status defaults to `draft`; `movementNumber` auto-generated if not provided). A `dispatch` naming To, a `receipt` naming From, a `transfer` naming To with no From or an `adjustment` naming both answers 422 (FR-22.31b). So does an external warehouse on anything but a transfer, and a transfer with no warehouse of the org's own |
| GET | `/:id` | Yes | Get movement by ID (lines enriched with `productName`, `productSku`; `fromExternal` / `toExternal` say which side is an external warehouse; `reversedByNumber` / `reversalOfNumber` name the two ends of a revert) |
| GET | `/:id/export` | Yes | The movement as a printed document: a PDF named `<movementNumber>.pdf` (query: `locale`). It carries no price and no total. 404 when the org has no such movement, 503 when the renderer fails |
| GET | `/:id/stock-receipt` | Yes | „Складова разписка" (owner, 2026-12-07; query: `priceLevel`, `locale`; `services/biz/stock-receipt-document.service`). A receipt a supplier bill booked prints that bill's stock receipt, `<bill number>-stock-receipt.pdf`, with the bill route's gates (`sales-docs.export`, the bill's levels); for a session that sees no bills (#493), its own. Any other completed movement that brought goods into one of our warehouses prints its own, `<movementNumber>-stock-receipt.pdf`: the lines that received a quantity, at the level asked for, where `booked` is the line's cost and needs `products.costs` (S-39). „Приел": the bill's creator, else the movement's. 422 `not_a_stock_receipt` (a draft, a dispatch, a write-off, a record, goods to an external warehouse), `stock_receipt_voided` (reverted, cancelled, or its bill voided), `no_goods_received`; 403/422 for a level as the bill route. The list's rows say `printsStockReceipt` |
| PUT | `/:id` | Yes | Update a draft (the movements work), or a completed movement (`movements.edit-booked`: booked again in place, see "Editing a booked movement"; the body may carry the `revision` the page loaded; answers `{ stockMovement, countId? }`). `fromWarehouseId` / `toWarehouseId` / `contactId` take `null` to clear; left out, they stay. Judged as the movement would stand after the edit |
| POST | `/:id/confirm` | Yes | Confirm a draft movement -- triggers stock level updates via the warehouse business service. Refuses a draft whose warehouses do not fit its type (422), reading the external flag as it is now |
| POST | `/:id/revert` | `movements.revert` | Take a completed movement back by its mirror image (see "Reverting a movement"). Answers `{ stockMovement, reverted, cancelledCountId? }`; 404 when the org has no such movement, 409/422 with a `revert_*` code when refused |
