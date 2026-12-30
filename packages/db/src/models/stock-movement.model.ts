import { Schema, model, type Document, type Types } from 'mongoose'
import { tenantPlugin } from '../plugins/tenant.plugin.js'
import { DRAFT_STATUS, DRAFTS_INDEX } from 'config/list-sorts'
import { replicate } from '../replication/declare.js'
import { MOVEMENT_PRICES_FROM, type MovementLinePrice, type MovementPricesFrom } from 'config/movement-prices'

export interface ICostAllocation {
  costLayerId: Types.ObjectId
  quantity: number
  unitCost: number
  totalCost: number
}

export interface IStockMovementLine {
  productId: Types.ObjectId
  quantity: number
  unitCost: number
  totalCost: number
  batchNumber?: string
  expiryDate?: Date
  serialNumbers?: string[]
  costAllocations?: ICostAllocation[]
  resolvedUnitCost?: number
  costingMethod?: string
  /** #1602: it was booked at the cost its imported document states, so a new version of the document takes it back at that. */
  documentCost?: boolean
  /**
   * #1602: what the level held as an import brought this line in. A removal gives the average back where nothing of the
   * goods is left to work it out from (`files/doc-average`). `byHand`: a receipt by hand, whose cost a person stated (#1827). ⚠ A cost, and no answer needs it: `redactMovementLine` drops it for everybody.
   */
  levelBefore?: { quantity: number; avgCost: number; byHand?: boolean }
  /**
   * The article's price at each level when the movement's prices were taken (`pricesAt`): what „Print Stock Movement"
   * prints, at any levels, however often (`config/movement-prices`). Absent until they are taken.
   */
  prices?: MovementLinePrice[]
}

export interface IStockMovement extends Document {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  movementNumber: string
  type: string
  status: string
  /** A draft's confirm or delete under way holds it until then (#448): one of them, never both. */
  claimedUntil?: Date
  date: Date
  fromWarehouseId?: Types.ObjectId
  toWarehouseId?: Types.ObjectId
  /**
   * The external warehouse a COMPLETED movement named as its From or To (`Warehouse.isExternal`). No stock moved on
   * that side, so `confirmMovement` takes its id out of `fromWarehouseId` / `toWarehouseId` and keeps it here: on a
   * completed movement those two name only warehouses whose stock it moved, which is what every reader that derives
   * stock from movements relies on. A draft keeps what the form chose in the two stock fields.
   */
  externalFromWarehouseId?: Types.ObjectId
  externalToWarehouseId?: Types.ObjectId
  contactId?: Types.ObjectId
  invoiceId?: Types.ObjectId
  productionOrderId?: Types.ObjectId
  lines: IStockMovementLine[]
  totalAmount: number
  /**
   * The source document this movement was booked from, as its file stem —
   * `stokrazp_3000619317`, `sklrazp_0000615698`. It used to live only inside `notes`,
   * where nothing could filter, join or display it.
   */
  reference?: string
  notes?: string
  journalEntryId?: Types.ObjectId
  /** FR-04: bidirectional link to the InventoryCount this adjustment belongs to. */
  inventoryCountId?: Types.ObjectId
  /**
   * FR-21.4: a record of goods some other movement already moved, kept for the history only. The
   * `POS-OUT` session batch dispatches were these: written `completed` without `confirmMovement`,
   * so they never changed stock, while every POS sale had already moved its goods with its own
   * dispatch. Readers that sum movements (SUPTO 18.8, FR-07, FR-11.7c) skip a record-only one.
   */
  recordOnly?: boolean
  /**
   * The mirror that took this movement's stock back when its document was removed (Files rollback,
   * `reverseMovement`). The movement itself stays `completed`: it did happen. But a receipt rolled
   * back holds no goods any more, so no bill pays for it (#168).
   */
  reversedBy?: Types.ObjectId
  reversedAt?: Date
  /**
   * The movement this one reverts (owner, 2026-12-07, `movement-revert.service`): its mirror image, booked at the
   * original's own costs so the stock and its average go back. Set on the reversal only; the original carries
   * `reversedBy`. No bill or invoice is made from a reversal, and a reversal is not reverted again.
   */
  reversalOf?: Types.ObjectId
  /**
   * How many times this BOOKED movement was edited (owner, 2026-12-08, `movement-edit.service`); absent until the first.
   * An edit and a revert each name the revision they read, so neither acts on lines the other changed meanwhile.
   */
  revision?: number
  /**
   * #1841: what the shelf did not take of the corrections of these received goods, sold by then: their entries say it, and the
   * entry that takes the goods back must (`services/biz/postings/movement-correction`). In no answer: it is a cost.
   */
  correctedBeyond?: number
  editedAt?: Date
  editedBy?: Types.ObjectId
  /**
   * When the lines' `prices` were taken from the catalogue, and on what (`config/movement-prices`): its booking, an
   * edit of it, a save of the document that booked it, or the backfill of a movement booked before (migration 0029).
   * Absent on a draft and on a movement whose prices were never taken: the print then reads the catalogue as it is.
   */
  pricesAt?: Date
  pricesFrom?: MovementPricesFrom
  /**
   * FR-29.13: the `Idempotency-Key` of the request that created this movement (the movement form sends one), so a
   * second request with it is answered with this movement instead of making another. Absent on every other movement.
   */
  requestId?: string
  createdBy: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const stockMovementSchema = new Schema<IStockMovement>(
  {
    movementNumber: { type: String, required: true },
    type: {
      type: String,
      required: true,
      enum: ['receipt', 'dispatch', 'transfer', 'adjustment', 'return', 'production_in', 'production_out'],
    },
    status: { type: String, required: true, default: 'draft', enum: ['draft', 'confirmed', 'completed', 'cancelled'] },
    claimedUntil: Date,
    date: { type: Date, default: Date.now },
    fromWarehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
    toWarehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
    externalFromWarehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
    externalToWarehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
    contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
    productionOrderId: { type: Schema.Types.ObjectId, ref: 'ProductionOrder' },
    lines: [
      {
        productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
        quantity: { type: Number, required: true },
        unitCost: { type: Number, required: true },
        totalCost: { type: Number, required: true },
        batchNumber: String,
        expiryDate: Date,
        serialNumbers: [String],
        costAllocations: [
          {
            costLayerId: { type: Schema.Types.ObjectId, ref: 'CostLayer' },
            quantity: Number,
            unitCost: Number,
            totalCost: Number,
          },
        ],
        resolvedUnitCost: Number,
        costingMethod: { type: String, enum: ['wac', 'fifo', 'lifo', 'fefo', 'standard'] },
        documentCost: Boolean,
        levelBefore: { type: new Schema({ quantity: Number, avgCost: Number, byHand: Boolean }, { _id: false }), default: undefined },
        // What a goods receipt DELIVERED for this product (Цена + the Цена1..Цена5 tiers off
        // the стокова разписка). Applied to the product master AND kept here, so reopening the
        // movement shows "With product update" with the prices it actually carried.
        productUpdate: { type: Schema.Types.Mixed },
        priceTiers: [{ type: Schema.Types.Mixed }],
        // The article's prices when the movement's were taken (`pricesAt`, `config/movement-prices`).
        prices: {
          type: [{ _id: false, level: { type: String, required: true }, price: { type: Number, required: true } }],
          default: undefined,
        },
      },
    ],
    totalAmount: { type: Number, default: 0 },
    reference: { type: String, trim: true },
    notes: String,
    journalEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    // FR-04: set on adjustments born from an inventory count AND on counts auto-created
    // from a manual adjustment — the pair is always linked both ways.
    inventoryCountId: { type: Schema.Types.ObjectId, ref: 'InventoryCount' },
    recordOnly: Boolean,
    reversedBy: { type: Schema.Types.ObjectId, ref: 'StockMovement' },
    reversedAt: Date,
    reversalOf: { type: Schema.Types.ObjectId, ref: 'StockMovement' },
    revision: Number,
    correctedBeyond: { type: Number, select: false },
    editedAt: Date,
    editedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    pricesAt: Date,
    pricesFrom: { type: String, enum: [...MOVEMENT_PRICES_FROM] },
    requestId: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
)

stockMovementSchema.plugin(tenantPlugin)
stockMovementSchema.index({ orgId: 1, movementNumber: 1 }, { unique: true })
// #1296: the drafts by their number, the first part of a page under the number (`config/list-sorts#DRAFTS_FIRST`; the
// rest is read off the unique index above). Partial, the drafts only.
stockMovementSchema.index({ orgId: 1, status: 1, movementNumber: 1 }, { name: DRAFTS_INDEX, partialFilterExpression: { status: DRAFT_STATUS } })
stockMovementSchema.index({ orgId: 1, type: 1, date: -1 })
// FR-28.2: the receipts a supplier delivered (`product-suppliers.service.ts`). The reverse question, which
// suppliers delivered an article, is served by the index below.
stockMovementSchema.index({ orgId: 1, type: 1, contactId: 1 })
stockMovementSchema.index({ orgId: 1, 'lines.productId': 1, date: -1 })
/**
 * FR-11.10 (#21): "sales without a stock document" `$lookup`s movements BY invoiceId.
 * Also speeds the pre-existing reverse reads in `invoicing.service.ts`, which were doing
 * this unindexed.
 */
stockMovementSchema.index({ orgId: 1, invoiceId: 1 })
stockMovementSchema.index({ orgId: 1, reference: 1 })
// #1700: an import finds a stock document by the marker in its notes (`doc-import/dedupe#movementsMarked`), which no index
// can look up: it is read off the org's own keys here, whole, and only what carries it is fetched.
stockMovementSchema.index({ orgId: 1, notes: 1 })
// FR-30.4: no text index. Nothing ran a `$text` query, and every write kept one up; migration 0016 drops it.
// FR-30.1: the Movements list's sorts (`config/list-sorts`): by date (the API's default) and the newest made first
// (the grid's default), each a page read off the index.
stockMovementSchema.index({ orgId: 1, date: -1 })
stockMovementSchema.index({ orgId: 1, createdAt: -1 })
// FR-29.13: one movement per request. PARTIAL, not sparse: `orgId` is on every movement, so a sparse compound index
// would hold each one without an id under a null `requestId` and refuse the second.
stockMovementSchema.index(
  { orgId: 1, requestId: 1 },
  { unique: true, partialFilterExpression: { requestId: { $type: 'string' } } },
)

replicate(stockMovementSchema, { class: 'R' })

export const StockMovement = model<IStockMovement>('StockMovement', stockMovementSchema)
