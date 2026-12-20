/**
 * Reverting a booked stock movement (owner, 2026-12-07): its mirror image, booked as a new movement at the original's
 * own costs, so that the stock and its average cost return to what they would have been without it.
 *
 * - **The mirror.** A transfer goes back the way it came; a receipt goes back out as a return, a dispatch comes back in
 *   as one (and a return the other way round); an adjustment into a warehouse takes the same quantities back out of it
 *   (signed, `config/movement-warehouses#movementQuantityRefusal`), and a write-off puts them back in. Every report
 *   that sums movements then sees the original and its reversal in the same family, and they net to nothing.
 * - **The cost.** Each line goes back at what it moved at (`resolvedUnitCost`, which the booking wrote). What leaves a
 *   level on a reversal takes that value with it (`warehouse.service#moveLevel`, `restoreAverage`), so a correction
 *   booked at 0, which pulled an average down, pulls it back up. Leaving at the average instead, as every other
 *   booking does, would keep the damage.
 * - **The books.** The reversal's entry is the original's with debit and credit swapped
 *   (`auto-journal.service#createMovementReversalEntry`).
 * - **No customer or supplier.** As the Files rollback's mirror: the original drops out of the contact's ledger and of
 *   the supplier pairing (`reversedBy`), and the reversal never enters them.
 * - **What it refuses.** A draft (deleted, not reverted), a reversal (not reverted again), one already reverted, a
 *   record of goods another movement moved, a movement another document holds (an invoice, a bill, a till sale, a
 *   Files import, a production order: undone there, with its document), an article costed in layers, and a
 *   reversal that would take away more than a warehouse holds, unless the organization allows negative stock.
 * - **All or nothing.** The reversal, its booking, the original's `reversedBy` and the cancelled count of an adjustment
 *   are one transaction. Two reverts of one movement at once: the second finds it reverted.
 */
import { formatQtyText } from 'config/price-precision'
import type { RepositoryRegistry } from 'dal'
import type { IStockMovement, IStockMovementLine } from 'dal/entities'
import type { ClientSession } from 'mongoose'
import { DocFile, Invoice, Org, POSTransaction, Product, StockLevel, Warehouse } from 'db/models'
import { getRepos } from '../context.js'
import { createAuditEntry } from './audit-log.service.js'
import { costingOfArticles } from './costing.service.js'
import { externalWarehouseIds } from './external-warehouses.js'
import { createNumberedMovement } from './movement-number.js'
import { inTransaction } from './transaction.js'
import { announceMovementConfirmed, confirmMovement } from './warehouse.service.js'

export type MovementRevertRefusalCode =
  | 'revert_not_completed'
  | 'revert_is_reversal'
  | 'revert_already_reverted'
  | 'revert_record_only'
  | 'revert_nothing_booked'
  | 'revert_referenced'
  | 'revert_layered_costing'
  | 'revert_short_stock'
  | 'movement_changed'

/** Why a movement is not reverted, as the API answers it: a code the screens word, and what it names. */
export class MovementRevertError extends Error {
  constructor(readonly status: 409 | 422, readonly code: MovementRevertRefusalCode, message: string, readonly params: Record<string, string> = {}) {
    super(message)
  }

  get body(): Record<string, string> {
    return { ...this.params, code: this.code, message: this.message }
  }
}

/** The sides as the original booked them: an external one is kept apart on a completed movement. */
interface BookedSides {
  type: string
  fromWarehouseId?: unknown
  toWarehouseId?: unknown
  externalFromWarehouseId?: unknown
  externalToWarehouseId?: unknown
}

export interface ReversalShape {
  type: string
  fromWarehouseId?: string
  toWarehouseId?: string
  /** The lines carry the original's quantities negated: an adjustment into a warehouse takes them back out of it. */
  negate: boolean
}

const idOf = (v: unknown): string | undefined => (v ? String(v) : undefined)

/** The reversal's type and sides, or null when the original names no warehouse (it moved nothing). */
export function reversalShape(m: BookedSides): ReversalShape | null {
  const from = idOf(m.fromWarehouseId ?? m.externalFromWarehouseId)
  const to = idOf(m.toWarehouseId ?? m.externalToWarehouseId)
  if (!from && !to) return null
  switch (m.type) {
    case 'receipt': return { type: 'return', fromWarehouseId: to ?? from, negate: false }
    case 'dispatch': return { type: 'return', toWarehouseId: from ?? to, negate: false }
    case 'production_in': return { type: 'production_out', fromWarehouseId: to ?? from, negate: false }
    case 'production_out': return { type: 'production_in', toWarehouseId: from ?? to, negate: false }
    case 'adjustment':
      // Into a warehouse: the same quantities, negated, into it again. A write-off: the quantities back into it.
      return to ? { type: 'adjustment', toWarehouseId: to, negate: true } : { type: 'adjustment', toWarehouseId: from, negate: false }
    case 'return':
      // Goods sent back to a supplier (From) come back in; a customer's (To) go back out.
      if (from && !to) return { type: 'receipt', toWarehouseId: from, negate: false }
      if (to && !from) return { type: 'dispatch', fromWarehouseId: to, negate: false }
      return { type: 'return', fromWarehouseId: to, toWarehouseId: from, negate: false }
    default:
      // A transfer, and anything else that names its sides: back the way it came.
      return { type: m.type, ...(to ? { fromWarehouseId: to } : {}), ...(from ? { toWarehouseId: from } : {}), negate: false }
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100
const fmtQty = (n: number) => formatQtyText(n)

/**
 * The document that holds this movement, by its number or name, or null. It is undone there, with its document, and
 * changed there too: an edit of a booked movement refuses it as well (`movement-edit.service`).
 */
export async function movementHolderOf(orgId: string, m: IStockMovement): Promise<string | null> {
  return (await movementHolder(orgId, m))?.name ?? null
}

/** What holds a movement: a document (an invoice, a bill, a register document), a Files import, a till sale or a production order. */
export type MovementHolderKind = 'document' | 'file' | 'till_sale' | 'production_order'

/** The holder of `m` with its kind (`movementHolderOf` gives its name alone), or null. */
export async function movementHolder(orgId: string, m: IStockMovement): Promise<{ kind: MovementHolderKind; name: string } | null> {
  const id = String(m.id)
  if (m.invoiceId) {
    const inv = await Invoice.findOne({ _id: m.invoiceId, orgId }, { invoiceNumber: 1 }).lean().exec()
    return { kind: 'document', name: inv?.invoiceNumber || 'a document' }
  }
  if (m.productionOrderId) return { kind: 'production_order', name: 'a production order' }
  const [doc, file, sale] = await Promise.all([
    Invoice.findOne({
      orgId,
      $or: [
        { pendingTransferIds: id },
        { 'register.transfersToConfirm': id },
        { 'register.movementId': id },
        { 'stockSource.movementIds': id },
      ],
    }, { invoiceNumber: 1 }).lean().exec(),
    DocFile.findOne({ orgId, committedIds: id }, { originalName: 1 }).lean().exec(),
    POSTransaction.findOne({ orgId, movementId: id }, { transactionNumber: 1 }).lean().exec(),
  ])
  if (doc) return { kind: 'document', name: doc.invoiceNumber || 'a document' }
  if (file) return { kind: 'file', name: file.originalName || 'a file in Files' }
  if (sale) return { kind: 'till_sale', name: sale.transactionNumber || 'a till sale' }
  return null
}

async function nameOfArticle(orgId: string, productId: string): Promise<{ product: string; sku: string }> {
  const p = await Product.findOne({ _id: productId, orgId }, { name: 1, sku: 1 }).lean().exec()
  return { product: String(p?.name ?? ''), sku: String(p?.sku ?? '') }
}

/**
 * The lines that take `original`'s goods back on `shape`'s sides, each at what it moved at. A line booked before the
 * booking wrote its cost: what it says, but never a dispatch's, whose `unitCost` is the sale price; there the level's
 * average today, which a return then leaves alone. A revert books them as a new movement; an edit of a booked movement
 * books them in place, in its own transaction (`movement-edit.service`).
 */
export async function mirrorLines(orgId: string, original: IStockMovement, shape: ReversalShape, session?: ClientSession) {
  const back = shape.toWarehouseId ?? shape.fromWarehouseId
  const uncosted = original.type === 'dispatch' ? original.lines.filter(l => l.resolvedUnitCost == null).map(l => String(l.productId)) : []
  const today = new Map<string, number>()
  if (uncosted.length) {
    const levels = await StockLevel.find({ orgId, warehouseId: back, productId: { $in: uncosted } }, { productId: 1, avgCost: 1 }, session ? { session } : {}).lean().exec()
    for (const l of levels) today.set(String(l.productId), Number(l.avgCost) || 0)
  }
  const costOf = (l: IStockMovementLine): number => {
    if (l.resolvedUnitCost != null) return Number(l.resolvedUnitCost) || 0
    return original.type === 'dispatch' ? today.get(String(l.productId)) ?? 0 : Number(l.unitCost) || 0
  }
  return original.lines.map(l => {
    const cost = costOf(l)
    const quantity = shape.negate ? -Number(l.quantity) : Number(l.quantity)
    return {
      productId: l.productId,
      quantity,
      unitCost: cost,
      resolvedUnitCost: cost,
      totalCost: round2(quantity * cost),
      ...(l.batchNumber ? { batchNumber: l.batchNumber } : {}),
      ...(l.expiryDate ? { expiryDate: l.expiryDate } : {}),
      ...(l.serialNumbers?.length ? { serialNumbers: l.serialNumbers } : {}),
    }
  })
}

export interface MovementRevertResult {
  reversal: IStockMovement
  original: { id: string; movementNumber: string }
  /** The count the original adjustment came with, cancelled with it. */
  cancelledCountId?: string
}

/**
 * Revert a booked movement. Null when there is no such movement in the organization; a `MovementRevertError` when
 * it may not be reverted; a `StockBookingRefusedError` when the booking refuses (named, as a confirm's is).
 */
export async function revertMovement(
  orgId: string, movementId: string, userId: string, repos?: RepositoryRegistry,
  /** #1365: the id of the document that booked it, whose edit no longer names its warehouse: its holding is no refusal. */
  opts: { forDocument?: string } = {},
): Promise<MovementRevertResult | null> {
  const r = repos ?? getRepos()
  const original = await r.stockMovements.findOne({ id: movementId, orgId })
  if (!original) return null
  const movementNumber = original.movementNumber
  const numberOf = async (id: unknown) => (id ? (await r.stockMovements.findById(String(id), { select: ['movementNumber'] }))?.movementNumber ?? '' : '')

  if (original.reversalOf) {
    const originalNumber = await numberOf(original.reversalOf)
    throw new MovementRevertError(409, 'revert_is_reversal', `${movementNumber} reverts ${originalNumber}: a reversal is not reverted again`, { movementNumber, originalNumber })
  }
  if (original.reversedBy) {
    const reversalNumber = await numberOf(original.reversedBy)
    throw new MovementRevertError(409, 'revert_already_reverted', `${movementNumber} was reverted by ${reversalNumber}`, { movementNumber, reversalNumber })
  }
  if (original.status !== 'completed') {
    throw new MovementRevertError(409, 'revert_not_completed', `${movementNumber} is not booked: a draft is deleted, not reverted`, { movementNumber })
  }
  if (original.recordOnly) {
    throw new MovementRevertError(409, 'revert_record_only', `${movementNumber} records goods another movement moved: it moved no stock to put back`, { movementNumber })
  }
  const shape = reversalShape(original)
  if (!shape) {
    throw new MovementRevertError(409, 'revert_nothing_booked', `${movementNumber} names no warehouse: it moved no stock to put back`, { movementNumber })
  }
  const itsDocument = !!opts.forDocument && !!original.invoiceId && String(original.invoiceId) === opts.forDocument
  const holder = itsDocument ? null : await movementHolderOf(orgId, original)
  if (holder) {
    throw new MovementRevertError(409, 'revert_referenced', `${movementNumber} belongs to ${holder}: undo it there, with its document`, { movementNumber, document: holder })
  }

  // Layers would have to be put back one by one, at their own costs: only the average is (all organizations are WAC).
  const productIds = [...new Set(original.lines.map(l => String(l.productId)))]
  const costing = await costingOfArticles(orgId, productIds, r)
  const layered = productIds.find(id => (costing.get(id)?.method ?? 'wac') !== 'wac')
  if (layered) {
    const method = String(costing.get(layered)?.method ?? '')
    const named = await nameOfArticle(orgId, layered)
    throw new MovementRevertError(422, 'revert_layered_costing', `„${named.product}“ (${named.sku}) is costed ${method}: only an average cost is put back by a reversal`, { ...named, method })
  }

  const lines = await mirrorLines(orgId, original, shape)

  // What the reversal takes away, and from where: its From side, and the lines its To side takes back out.
  const external = await externalWarehouseIds(orgId, [shape.fromWarehouseId, shape.toWarehouseId])
  const takes = new Map<string, { warehouseId: string; productId: string; quantity: number }>()
  const take = (warehouseId: string | undefined, productId: string, quantity: number) => {
    if (!warehouseId || external.has(warehouseId) || !(quantity > 0)) return
    const key = `${warehouseId}|${productId}`
    takes.set(key, { warehouseId, productId, quantity: (takes.get(key)?.quantity ?? 0) + quantity })
  }
  for (const l of lines) {
    take(shape.fromWarehouseId, String(l.productId), l.quantity)
    take(shape.toWarehouseId, String(l.productId), -l.quantity)
  }
  const org = await Org.findById(orgId, { 'settings.inventory.allowNegativeStock': 1 }).lean().exec()
  const mayGoNegative = org?.settings?.inventory?.allowNegativeStock === true

  const reversal = await inTransaction(async (session) => {
    if (!mayGoNegative && takes.size) {
      const wanted = [...takes.values()]
      const levels = await StockLevel.find({
        orgId,
        warehouseId: { $in: [...new Set(wanted.map(t => t.warehouseId))] },
        productId: { $in: [...new Set(wanted.map(t => t.productId))] },
      }, { warehouseId: 1, productId: 1, quantity: 1 }).session(session).lean().exec()
      const held = new Map(levels.map(l => [`${String(l.warehouseId)}|${String(l.productId)}`, Number(l.quantity) || 0]))
      const short = wanted.find(t => (held.get(`${t.warehouseId}|${t.productId}`) ?? 0) + 1e-9 < t.quantity)
      if (short) {
        const named = await nameOfArticle(orgId, short.productId)
        const wh = await Warehouse.findOne({ _id: short.warehouseId, orgId }, { name: 1 }).lean().exec()
        const warehouse = String(wh?.name ?? '')
        const available = fmtQty(held.get(`${short.warehouseId}|${short.productId}`) ?? 0)
        const needed = fmtQty(short.quantity)
        throw new MovementRevertError(422, 'revert_short_stock', `„${named.product}“ (${named.sku}): ${warehouse || 'the warehouse'} holds ${available}, and the reversal takes ${needed} away. Nothing was booked.`, { ...named, warehouse, available, needed })
      }
    }

    const draft = await createNumberedMovement(r, orgId, {
      type: shape.type,
      status: 'draft',
      date: new Date(),
      ...(shape.fromWarehouseId ? { fromWarehouseId: shape.fromWarehouseId } : {}),
      ...(shape.toWarehouseId ? { toWarehouseId: shape.toWarehouseId } : {}),
      lines,
      totalAmount: round2(lines.reduce((s, l) => s + l.totalCost, 0)),
      // Found by the original's number in the list's search, and shown in a product's ledger.
      reference: movementNumber,
      reversalOf: String(original.id),
      createdBy: userId,
    }, { session })

    // ⚠ The claim: one reversal per movement. A second revert under way meets the first one's mark here. And the
    // version it mirrored: an edit that committed since this read the lines (`movement-edit.service`) changed them.
    const claimed = await r.stockMovements.findOneAndUpdate(
      { id: String(original.id), orgId, status: 'completed', reversedBy: { $exists: false }, revision: original.revision ?? { $exists: false } },
      { reversedBy: String(draft.id), reversedAt: new Date() },
      { session },
    )
    if (!claimed) {
      throw new MovementRevertError(409, 'revert_already_reverted', `${movementNumber} was reverted a moment ago`, { movementNumber, reversalNumber: '' })
    }

    const booked = await confirmMovement(String(draft.id), r, { session })
    // An adjustment's count says the warehouse was counted at what the adjustment set: taken back with it.
    if (original.inventoryCountId) {
      await r.inventoryCounts.findOneAndUpdate({ id: original.inventoryCountId, orgId, status: 'completed' }, { status: 'cancelled' }, { session })
    }
    return booked
  }).catch(async (e: unknown) => {
    // Lost to a revert at the same moment: named by the one that won, which has committed by now.
    if (e instanceof MovementRevertError && e.code === 'revert_already_reverted' && !e.params.reversalNumber) {
      const now = await r.stockMovements.findById(String(original.id), { select: ['reversedBy'] })
      if (!now?.reversedBy) {
        throw new MovementRevertError(409, 'movement_changed', `${movementNumber} was changed a moment ago: open it again`, { movementNumber })
      }
      const reversalNumber = await numberOf(now?.reversedBy)
      throw new MovementRevertError(409, 'revert_already_reverted', `${movementNumber} was reverted by ${reversalNumber}`, { movementNumber, reversalNumber })
    }
    throw e
  })

  // After the commit (FR-29.7): the reversal's own event, as a confirm sends it.
  announceMovementConfirmed(reversal)
  createAuditEntry({ orgId, userId, action: 'create', module: 'warehouse', entityType: 'stock_movement', entityId: String(reversal.id), entityName: reversal.movementNumber, correlationId: String(original.id) })
  createAuditEntry({ orgId, userId, action: 'revert', module: 'warehouse', entityType: 'stock_movement', entityId: String(original.id), entityName: movementNumber, correlationId: String(reversal.id) })
  if (original.inventoryCountId) {
    createAuditEntry({ orgId, userId, action: 'cancel', module: 'warehouse', entityType: 'inventory_count', entityId: String(original.inventoryCountId), correlationId: String(reversal.id) })
  }
  return {
    reversal,
    original: { id: String(original.id), movementNumber },
    ...(original.inventoryCountId ? { cancelledCountId: String(original.inventoryCountId) } : {}),
  }
}
