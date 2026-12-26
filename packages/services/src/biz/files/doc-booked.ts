import { reconcileMarker } from 'config/movement-notes'
import { DocFile, StockMovement } from 'db/models'

/**
 * The movements the reconciles of a document booked, those taken back excepted, drafts of one that did not finish included.
 * Found by their marker, which carries the number alone: where another document has the same number (a разписка of goods
 * that come in and one of goods that leave), by the file they name.
 */
export async function reconcileMovementsOf(orgId: string, doc: { _id: unknown; docNumber?: string; originalName?: string }): Promise<any[]> {
  if (!doc.docNumber) return []
  const marker = reconcileMarker(doc.docNumber, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const found: any[] = await StockMovement.find({ orgId, status: { $ne: 'cancelled' }, reversedBy: null, notes: { $regex: `\\(${marker}\\d+\\)$` } }).sort({ _id: 1 }).lean()
  if (!found.length) return []
  const others = await DocFile.find({ orgId, docNumber: doc.docNumber, _id: { $ne: doc._id } }).select('originalName committedIds').lean()
  return found.filter(m => !others.some(o => (o.committedIds ?? []).some(id => String(id) === String(m._id)) || String(m.notes).includes(` ${o.originalName} v`)))
}
