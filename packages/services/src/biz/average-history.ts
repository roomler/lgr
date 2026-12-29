import type { IStockMovement } from 'dal/entities'
import { StockMovement } from 'db/models'
import type { ClientSession } from 'mongoose'
import { bookedAt, levelsOf, setAverage, type Level } from './files/doc-average.js'

/**
 * #1822: the average cost a level would have, had a document's goods never come in, or come in as its edit says.
 *
 * Goods taken back leave at what they came in at (`warehouse.service#moveLevel`), and that is all there is to it while the
 * level holds something: a value less a value. ⚠ At 0 or below a level holds no value. What comes in then sets the average
 * alone, so what stood before is lost: 0 at 2.00, a bill of 10 at a misread 30.00, voided, and the article costs 30.00 from
 * then on. So a document's booking keeps what it found (`levelBefore`), and the average is worked out again from there, over
 * what was booked since.
 *
 * ⚠ Only where that says something for certain, else the level stays as the booking left it, which is the rule of a reverted
 * receipt:
 * - nothing left the warehouse since (what was sold, left at the average of its time);
 * - and what was booked since explains the level as it stood, to the last digit. A movement booked before a booking kept what
 *   it found, an average set by a script or an article an edit took off its bill may each be missing from the story.
 */

const EPS = 1e-6
const idOf = (v: unknown): string => String(v ?? '')
const near = (a: number, b: number): boolean => Math.abs(a - b) <= EPS * Math.max(1, Math.abs(a), Math.abs(b))

const FIELDS = {
  type: 1, fromWarehouseId: 1, toWarehouseId: 1, invoiceId: 1, reversalOf: 1, reversedBy: 1, reversedAt: 1, editedAt: 1, createdAt: 1, pricesAt: 1, pricesFrom: 1,
  'lines.productId': 1, 'lines.quantity': 1, 'lines.unitCost': 1, 'lines.resolvedUnitCost': 1, 'lines.levelBefore': 1,
} as const

/** One movement as it touched one article in one warehouse. */
interface Step {
  id: string
  at: number
  into: boolean
  lines: Array<{ quantity: number; cost: number }>
  found?: Level
  /** Undone or edited then: until that moment what others found held its goods as they were. */
  touchedAt: number
  reverts?: string
  reverted: boolean
  document?: string
}

const time = (v: unknown): number => (v ? new Date(v as string).getTime() : 0)

function stepOf(m: any, productId: string, warehouseId: string): Step | null {
  const its = (m.lines ?? []).filter((l: any) => idOf(l.productId) === productId)
  if (!its.length) return null
  const found = its[0].levelBefore
  return {
    id: idOf(m._id ?? m.id),
    // A document's movement is written as it is booked; one made by hand may have waited as a draft.
    at: m.invoiceId ? time(m.createdAt) : bookedAt(m),
    into: idOf(m.toWarehouseId) === warehouseId,
    lines: its.map((l: any) => ({ quantity: Number(l.quantity) || 0, cost: Number(l.resolvedUnitCost ?? l.unitCost) || 0 })),
    ...(found ? { found: { quantity: Number(found.quantity) || 0, avgCost: Number(found.avgCost) || 0 } } : {}),
    touchedAt: Math.max(time(m.reversedAt), time(m.editedAt)),
    ...(m.reversalOf ? { reverts: idOf(m.reversalOf) } : {}),
    reverted: !!m.reversedBy,
    ...(m.invoiceId ? { document: idOf(m.invoiceId) } : {}),
  }
}

const inOrder = (a: Step, b: Step): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const moves = (s: Step): number => s.lines.reduce((sum, l) => sum + (s.into ? l.quantity : -l.quantity), 0)

/** `moveLevel`'s rule, over what stands. */
function replay(from: Level, steps: Step[]): Level {
  let { quantity, avgCost } = from
  for (const s of steps) for (const l of s.lines) {
    if (s.into && l.quantity > 0) avgCost = quantity > 0 ? (quantity * avgCost + l.quantity * l.cost) / (quantity + l.quantity) : l.cost
    quantity += s.into ? l.quantity : -l.quantity
  }
  return { quantity, avgCost }
}

/** What stands of `steps`: not what was undone, nor what undid it, by its mark, or by one document's movements that come to nothing. */
function standing(steps: Step[]): Step[] {
  const undone = new Set(steps.filter(s => s.reverted).map(s => s.id))
  const net = new Map<string, number>()
  for (const s of steps) if (s.document) net.set(s.document, (net.get(s.document) ?? 0) + moves(s))
  return steps.filter(s => !s.reverted && !(s.reverts && undone.has(s.reverts)) && !(s.document && Math.abs(net.get(s.document)!) < EPS))
}

/**
 * Asked before the goods of `original` are taken back, answers what puts the averages right once they are: with nothing in
 * their place (a void, a revert), or with its lines as its edit booked them (`now`, the movement as it is saved).
 * `averaged`: the articles costed by their average. Both run in the booking's transaction.
 */
export async function averagesAround(
  orgId: string, original: IStockMovement, averaged: (productId: string) => boolean, session: ClientSession,
): Promise<(now: Pick<IStockMovement, 'lines'> | null) => Promise<void>> {
  const warehouseId = idOf(original.toWarehouseId)
  const kept = original.fromWarehouseId || !warehouseId ? [] : original.lines.filter(l => l.levelBefore).map(l => idOf(l.productId))
  const ids = [...new Set(kept)].filter(averaged)
  if (!ids.length) return async () => {}
  const before = await levelsOf(orgId, ids, warehouseId, session)

  return async (now) => {
    const after = await levelsOf(orgId, ids, warehouseId, session)
    let since = Number.POSITIVE_INFINITY
    let rows: any[] = []
    const read = async (from: number) => {
      since = from
      // Everything booked, edited or undone from then on was written from then on.
      rows = await StockMovement.find({
        orgId, status: 'completed', recordOnly: { $ne: true }, _id: { $ne: original.id }, 'lines.productId': { $in: ids },
        $or: [{ toWarehouseId: warehouseId }, { fromWarehouseId: warehouseId }], updatedAt: { $gte: new Date(from) },
      }, FIELDS, { session }).lean().exec()
    }

    for (const productId of ids) {
      const was = stepOf(original, productId, warehouseId)!
      if (since > was.at) await read(was.at)
      let first = was, others: Step[] = []
      for (;;) {
        others = rows.map(m => stepOf(m, productId, warehouseId)).filter((s): s is Step => !!s && s.reverts !== was.id)
        // ⚠ What `first` found held the goods of one that was undone or edited since: the story begins with that one.
        const earlier = others.filter(s => s.found && inOrder(s, first) < 0 && s.touchedAt >= first.at).sort(inOrder)[0]
        if (!earlier) break
        first = earlier
        if (since > first.at) await read(first.at)
      }
      const told = standing(others.filter(s => inOrder(s, first) >= 0))
      if (told.some(s => inOrder(s, was) > 0 && s.lines.some(l => (s.into ? l.quantity : -l.quantity) < 0))) continue

      const held = before.get(productId)!, holds = after.get(productId)!
      const as = replay(first.found!, [...told, was].sort(inOrder))
      if (!near(as.quantity, held.quantity) || !near(as.avgCost, held.avgCost)) continue
      const its = now && stepOf({ ...original, lines: now.lines }, productId, warehouseId)
      const right = replay(first.found!, [...told, ...(its ? [its] : [])].sort(inOrder))
      if (near(right.quantity, holds.quantity) && !near(right.avgCost, holds.avgCost)) await setAverage(orgId, productId, warehouseId, right.avgCost, session)
    }
  }
}

/** The lines an edit booked again, each article keeping what its goods found when they first came in: the story starts there. */
export function keepFound<L extends { productId?: unknown; levelBefore?: Level }>(lines: L[], original: Pick<IStockMovement, 'lines'>): L[] {
  const seen = new Set<string>()
  return lines.map((l) => {
    const id = idOf(l.productId)
    if (seen.has(id)) return l
    seen.add(id)
    const found = original.lines.find(o => idOf(o.productId) === id)?.levelBefore
    return found ? { ...l, levelBefore: found } : l
  })
}
