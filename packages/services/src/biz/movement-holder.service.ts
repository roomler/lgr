/**
 * What holds a booked stock movement, so that it is not reverted, edited or given another party on its own
 * (`movement-revert.service`, `movement-edit.service`, `movement-party-change`).
 *
 * A live document holds every movement it names. Once it is VOIDED (#1618), it depends on who moved the goods:
 *
 * | The movement | What the void did to the goods | After the void |
 * |---|---|---|
 * | one the document was made from (`stockSource.movementIds`: a bill from receipts, an invoice from stock notes, an imported invoice converted from its note) | nothing: the document moved none | free |
 * | a transfer it asked for (`pendingTransferIds`, `register.transfersToConfirm`) | nothing: the transfer stands | free |
 * | one it booked itself, and the one its void booked (`invoiceId`, not in its `stockSource`; `register.movementId`) | undid it, by a movement of its own | held for good: `undone` |
 *
 * ⚠ So a voided document is never simply left out: reverting a movement it booked would undo it twice.
 * ⚠ A void whose storno of the deliveries failed (FR-35 R5, `stornoAfterVoid`) still holds what it gave back, until it
 * is finished (`void_unfinished`). One still at work has not written `voided` yet: a live document.
 * A till sale whose storno took all of it back is `undone` too: its goods came back by the storno's movement.
 * An invoice for a cash sale lists the sale's dispatch, whose `invoiceId` is the sale: the sale holds it.
 */
import type { IStockMovement } from 'dal/entities'
import { mongoose } from 'db/connection'
import { DocFile, Invoice, POSTransaction, StockMovement } from 'db/models'
import { hasActiveDeliveries } from './deliveries/delivery.service.js'
import { releaseDispatchLinks } from './dispatch-invoice.service.js'
import { releaseReceiptLinks } from './receipt-bill.service.js'

/** What holds a movement: a document (an invoice, a bill, a register document), a Files import, a till sale or a production order. */
export type MovementHolderKind = 'document' | 'file' | 'till_sale' | 'production_order'

export interface MovementHolder {
  kind: MovementHolderKind
  /** The document's number, or the file's name. */
  name: string
  /** A document that no longer stands, and holds the movement all the same: see the table above. */
  ended?: 'undone' | 'void_unfinished'
}

const ENDED = ['voided', 'cancelled']
const HOLDER_FIELDS = {
  invoiceNumber: 1, status: 1, 'stockSource.marker': 1, 'stockSource.movementIds': 1, 'register.movementId': 1, 'register.stornoState': 1,
} as const

interface HolderDoc {
  _id: unknown
  invoiceNumber?: string
  status?: string
  stockSource?: { marker?: string; movementIds?: unknown[] }
  register?: { movementId?: unknown; stornoState?: string }
}

/** Did `doc` book movement `m` itself? Not one it was made from, which it names in `stockSource`. */
function bookedByIt(doc: HolderDoc, m: IStockMovement): boolean {
  const id = String(m.id)
  if (doc.stockSource?.marker && doc.stockSource.movementIds?.some(x => String(x) === id)) return false
  return String(m.invoiceId ?? '') === String(doc._id) || String(doc.register?.movementId ?? '') === id
}

/** How `doc`, which names `m`, holds it, or null when it holds it no more. */
async function holdOf(orgId: string, doc: HolderDoc, m: IStockMovement): Promise<MovementHolder | null> {
  const holder: MovementHolder = { kind: 'document', name: doc.invoiceNumber || 'a document' }
  const booked = bookedByIt(doc, m)
  if (!ENDED.includes(String(doc.status))) {
    return booked && doc.register?.stornoState === 'full' ? { ...holder, ended: 'undone' } : holder
  }
  if (booked) return { ...holder, ended: 'undone' }
  return await hasActiveDeliveries(orgId, doc._id) ? { ...holder, ended: 'void_unfinished' } : null
}

/** What holds `m`, or null when nothing does. A document that stands is named before one that was voided. */
export async function movementHolder(orgId: string, m: IStockMovement): Promise<MovementHolder | null> {
  const id = String(m.id)
  if (m.invoiceId) {
    const its = await Invoice.findOne({ _id: m.invoiceId, orgId }, HOLDER_FIELDS).lean<HolderDoc>().exec()
    const hold = its ? await holdOf(orgId, its, m) : { kind: 'document' as const, name: 'a document' }
    if (hold) return hold
  }
  if (m.productionOrderId) return { kind: 'production_order', name: 'a production order' }
  const [docs, file, sale] = await Promise.all([
    Invoice.find({
      orgId,
      $or: [
        { pendingTransferIds: id },
        { 'register.transfersToConfirm': id },
        { 'register.movementId': id },
        { 'stockSource.movementIds': id },
      ],
    }, HOLDER_FIELDS).lean<HolderDoc[]>().exec(),
    DocFile.findOne({ orgId, committedIds: id }, { originalName: 1 }).lean().exec(),
    POSTransaction.findOne({ orgId, movementId: id }, { transactionNumber: 1 }).lean().exec(),
  ])
  let ended: MovementHolder | null = null
  for (const doc of docs) {
    const hold = await holdOf(orgId, doc, m)
    if (hold && !hold.ended) return hold
    ended ??= hold
  }
  if (ended) return ended
  if (file) return { kind: 'file', name: file.originalName || 'a file in Files' }
  if (sale) return { kind: 'till_sale', name: sale.transactionNumber || 'a till sale' }
  return null
}

export interface EndedHolderRefusal {
  code: 'movement_document_undone' | 'movement_void_unfinished'
  message: string
  params: { movementNumber: string; document: string }
}

/** Why a movement stays as it is under a document that was voided: the same words for a revert and for an edit. */
export function endedHolderRefusal(movementNumber: string, holder: MovementHolder): EndedHolderRefusal | null {
  const params = { movementNumber, document: holder.name }
  if (holder.ended === 'undone') {
    return {
      code: 'movement_document_undone', params,
      message: `${movementNumber} belongs to ${holder.name}, which is already voided or fully returned: that also undid what it moved in the stock, so its movements are neither reverted nor changed. If the stock is not right, correct it with an adjustment.`,
    }
  }
  if (holder.ended === 'void_unfinished') {
    return {
      code: 'movement_void_unfinished', params,
      message: `${holder.name} is voided, but its deliveries are not reversed yet: reverse them, and then ${movementNumber} can be reverted or changed.`,
    }
  }
  return null
}

/**
 * For the filter of a revert's or an edit's own write: `m` is claimed by the document it was read with, or by none.
 * One made from it since stands on these goods.
 */
export const claimedAsRead = (m: IStockMovement): Record<string, unknown> => ({ invoiceId: m.invoiceId ?? null })

/**
 * A void writes its document first and gives its receipts and stock notes back after, so one cut short between the two
 * leaves them claimed, and naming a party it gave them. The next touch finishes it (`receipt-bill.service`'s rule): a
 * revert, an edit and a change of party call this before they read the movement.
 */
export async function finishReleaseOf(orgId: string, movementId: string, userId: string): Promise<void> {
  if (!mongoose.isValidObjectId(movementId)) return
  const m = await StockMovement.findOne({ _id: movementId, orgId, invoiceId: { $ne: null } }, { invoiceId: 1 }).lean().exec()
  if (!m) return
  const doc = await Invoice.findOne({ _id: m.invoiceId, orgId, status: { $in: ENDED }, 'stockSource.movementIds': m._id }).lean().exec()
  if (!doc) return
  await releaseReceiptLinks(orgId, doc, userId)
  await releaseDispatchLinks(orgId, doc, userId)
}
