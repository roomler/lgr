import type { IStockMovement } from 'dal/entities'
import { Invoice, Product, StockMovement } from 'db/models'
import type { ClientSession } from 'mongoose'
import { levelsOf } from './files/doc-average.js'

/**
 * #1826: a line below zero on a sale brings goods back onto the shelf, at what they cost. At 0, as until then, 20 pieces
 * that came back to 100 at 2.00 left 120 at 1.67. The first of these that says a cost above 0:
 *
 * 1. what the line itself says: a booking made again (`movement-edit.service`) or one another server made;
 * 2. the average that stands, where the same movement sells the article too, or where the shelf holds nothing. What the
 *    document sold left at that average; and an empty shelf has no value of its own, so its average stays as it is;
 * 3. what the same document sold the article out of another warehouse at;
 * 4. what the article was last sold at (cost, never price), out of this warehouse, else out of any. As if those had never
 *    left: a bill since then moved the average, not what these cost;
 * 5. the average that stands, then what the article is bought at.
 */

const EPS = 1e-6
/** How many of the last sales are looked at: a voided bill's goods leave by a dispatch too. */
const LAST = 10
const idOf = (v: unknown): string => String(v ?? '')

type Line = IStockMovement['lines'][number]

/** A line below zero of a sale that says what its goods came back at. Booked before #1826 it holds its price, and came in at 0. */
export const saysItsReturn = (l: Pick<Line, 'costingMethod' | 'resolvedUnitCost'>): boolean => !!l.costingMethod && l.resolvedUnitCost != null

/** What one unit of the article left at on these movements, over the lines that sold it and say so. */
function leftAt(movements: any[], productId: string): number | undefined {
  let quantity = 0, cost = 0
  for (const m of movements) for (const l of m.lines ?? []) {
    if (idOf(l.productId) !== productId || !(l.quantity > 0) || !l.costingMethod || !(Number(l.resolvedUnitCost) > 0)) continue
    quantity += l.quantity
    cost += l.quantity * l.resolvedUnitCost
  }
  return quantity > 0 ? cost / quantity : undefined
}

async function lastSoldAt(movement: IStockMovement, productId: string, session?: ClientSession): Promise<number | undefined> {
  for (const place of [{ fromWarehouseId: movement.fromWarehouseId }, {}]) {
    const last: any[] = await StockMovement.find({
      orgId: movement.orgId, 'lines.productId': productId, type: 'dispatch', status: 'completed', _id: { $ne: movement.id },
      reversalOf: null, reversedBy: null, recordOnly: { $ne: true }, ...place,
    }, { invoiceId: 1, lines: 1 }, { session }).sort({ date: -1, _id: -1 }).limit(LAST).lean()
    const documents = last.map(m => m.invoiceId).filter(Boolean)
    const noSale = documents.length
      ? new Set((await Invoice.find({ _id: { $in: documents }, orgId: movement.orgId, $or: [{ direction: 'incoming' }, { status: 'voided' }] }, { _id: 1 }, { session }).lean()).map(d => idOf(d._id)))
      : new Set<string>()
    for (const m of last) {
      const cost = noSale.has(idOf(m.invoiceId)) ? undefined : leftAt([m], productId)
      if (cost !== undefined) return cost
    }
  }
  return undefined
}

/** What the goods of each article with a line below zero come back at, per unit; asked before the movement is booked. */
export async function costsOfGoodsBack(movement: IStockMovement, session?: ClientSession): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const back = [...new Set(movement.lines.filter(l => l.quantity < 0).map(l => idOf(l.productId)))]
  if (!back.length) return out
  const levels = await levelsOf(movement.orgId, back, movement.fromWarehouseId, session)
  // One after the other: they share the booking's transaction.
  const own: any[] = movement.invoiceId
    ? await StockMovement.find({ orgId: movement.orgId, invoiceId: movement.invoiceId, type: 'dispatch', status: 'completed', reversedBy: null, reversalOf: null, _id: { $ne: movement.id } }, { lines: 1 }, { session }).lean()
    : []
  for (const id of back) {
    const its = movement.lines.filter(l => idOf(l.productId) === id), level = levels.get(id)!
    const said = its.find(l => l.quantity < 0 && saysItsReturn(l) && Number(l.resolvedUnitCost) > 0)?.resolvedUnitCost
    const stands = level.avgCost > 0 ? level.avgCost : undefined
    const cost = said
      ?? (level.quantity <= EPS || its.some(l => l.quantity > 0) ? stands : undefined)
      ?? leftAt(own, id)
      ?? await lastSoldAt(movement, id, session)
      ?? stands
      ?? (Number((await Product.findOne({ _id: id, orgId: movement.orgId }, { purchasePrice: 1 }, { session }).lean())?.purchasePrice) || 0)
    out.set(id, cost)
  }
  return out
}
