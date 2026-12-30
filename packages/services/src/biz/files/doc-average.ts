import { StockLevel, StockMovement } from 'db/models'
import type { ClientSession } from 'mongoose'
import type { Part } from './doc-versions.js'

/**
 * #1602: the average cost of an article a document of Files brought in, where the level itself cannot say it any more. Goods
 * that go back take their value out of what is there (`warehouse.service#moveLevel`). With nothing there, or less, there is no
 * value to take them out of, and the average stayed at what the document had made it: 0 at 0.40, 10 at a misread 20 and
 * removed, and the next goods without a cost came in at 20. So the booking keeps what it found (`levelBefore`).
 */
export interface Level { quantity: number; avgCost: number }

const EPS = 1e-6
const key = (id: unknown) => String(id ?? '')

/** What a level's average becomes as these goods come in one after the other: `moveLevel`'s rule. */
export function averageAfter(found: Level, lines: Part[]): number {
  let { quantity, avgCost } = found
  for (const l of lines) {
    avgCost = quantity > 0 ? (quantity * avgCost + l.quantity * l.cost) / (quantity + l.quantity) : l.cost
    quantity += l.quantity
  }
  return avgCost
}

/** When a movement was booked. An edit or a save of its document takes its prices again, later (`movement-prices.service`). */
export const bookedAt = (m: any): number => new Date((m.pricesFrom === 'booking' && m.pricesAt) || m.createdAt).getTime()

/** Goods came into this warehouse from outside with it. */
export const cameInto = (m: any, warehouseId: unknown): boolean => key(m?.toWarehouseId) === key(warehouseId) && !m.fromWarehouseId

/**
 * What the level of an article held as a document's first goods came into this warehouse, and when. `level` is missing where
 * they were booked before it was kept. Null: the document brought none in.
 */
export function foundBy(movements: any[], productId: string, warehouseId: unknown): { level?: Level; at: number } | null {
  const first = movements.filter(m => m.status === 'completed' && cameInto(m, warehouseId) && m.lines.some((l: any) => key(l.productId) === productId)).sort((a, b) => bookedAt(a) - bookedAt(b))[0]
  if (!first) return null
  const { levelBefore: was } = first.lines.find((l: any) => key(l.productId) === productId)
  return { at: bookedAt(first), ...(was ? { level: { quantity: Number(was.quantity) || 0, avgCost: Number(was.avgCost) || 0 } } : {}) }
}

/** `any`: something may have moved the average since. `receipt`: another receipt with a cost came in, whose average stands. */
export interface Since { any: boolean; receipt: boolean }

/** What came into a warehouse after a document's first goods of an article (`from`), the document's own (`own`) left out. */
export async function cameSince(orgId: string, warehouseId: unknown, from: Map<string, number>, own: unknown[], session?: ClientSession): Promise<Map<string, Since>> {
  const out = new Map([...from.keys()].map(id => [id, { any: false, receipt: false }]))
  if (!from.size) return out
  const first = new Date(Math.min(...from.values()))
  const found: any[] = await StockMovement.find({
    orgId, status: 'completed', _id: { $nin: own }, 'lines.productId': { $in: [...from.keys()] },
    $and: [
      { $or: [{ toWarehouseId: warehouseId }, { fromWarehouseId: warehouseId, reversalOf: { $ne: null } }] },
      { $or: [{ pricesAt: { $gte: first } }, { createdAt: { $gte: first } }] },
    ],
  }, { type: 1, invoiceId: 1, toWarehouseId: 1, reversalOf: 1, reversedBy: 1, pricesAt: 1, pricesFrom: 1, createdAt: 1, 'lines.productId': 1, 'lines.unitCost': 1, 'lines.resolvedUnitCost': 1, 'lines.documentCost': 1, 'lines.levelBefore': 1 }, session ? { session } : {}).lean()
  for (const m of found) for (const l of m.lines) {
    const id = key(l.productId), since = out.get(id)
    if (!since || bookedAt(m) < from.get(id)!) continue
    since.any = true
    if (statesCost(m, l)) since.receipt = true
  }
  return out
}

/**
 * Goods that came in at a cost somebody stated. Not a sale taken back or a correction, which come in at the average; nor an
 * imported line that kept it; nor what was undone, or undoes. ⚠ A bill's says what it charges, and a receipt's by hand what a
 * person typed, its average's figure or not.
 */
function statesCost(m: any, l: any): boolean {
  const cost = Number(l.resolvedUnitCost ?? l.unitCost)
  if (!m.toWarehouseId || m.reversalOf || m.reversedBy || !(cost > 0) || !['receipt', 'transfer', 'production_in'].includes(m.type)) return false
  return !(l.levelBefore && !l.levelBefore.byHand && !l.documentCost && !m.invoiceId && Math.abs(cost - Number(l.levelBefore.avgCost)) < EPS)
}

/** The levels of these articles in a warehouse; 0 at 0 where there is none. */
export async function levelsOf(orgId: string, productIds: Iterable<string>, warehouseId: unknown, session?: ClientSession): Promise<Map<string, Level>> {
  const out = new Map([...productIds].map(id => [id, { quantity: 0, avgCost: 0 }]))
  for (const l of await StockLevel.find({ orgId, warehouseId, productId: { $in: [...out.keys()] } }, { productId: 1, quantity: 1, avgCost: 1 }, session ? { session } : {}).lean()) {
    out.set(key(l.productId), { quantity: Number(l.quantity) || 0, avgCost: Number(l.avgCost) || 0 })
  }
  return out
}

export const setAverage = (orgId: string, productId: string, warehouseId: unknown, avgCost: number, session?: ClientSession) =>
  StockLevel.updateOne({ orgId, productId, warehouseId }, { $set: { avgCost } }, { session })

/**
 * Before a removal takes back `movements`, all that a document booked: answers what puts the averages back once it has. Where
 * nothing of an article is left then, its average is the one the document's first goods found, unless another receipt with a
 * cost came in since: then the one that made stands. That answers the articles whose average could not be put back, for a
 * person to look at: booked before a booking kept it, or sold at the document's cost until what remains has no value left.
 */
export async function averagesOf(orgId: string, movements: any[], averaged: (productId: string) => boolean, session: ClientSession): Promise<() => Promise<string[]>> {
  const places = new Map<string, Set<string>>()
  for (const m of movements) if (m.status === 'completed' && m.toWarehouseId && !m.fromWarehouseId) for (const l of m.lines) {
    const id = key(l.productId), at = key(m.toWarehouseId)
    if (averaged(id)) places.set(at, (places.get(at) ?? new Set()).add(id))
  }
  const before = new Map<string, Map<string, Level>>()
  for (const [at, ids] of places) before.set(at, await levelsOf(orgId, ids, at, session))

  return async () => {
    const unknown = new Set<string>()
    for (const [at, ids] of places) {
      const found = new Map([...ids].map(id => [id, foundBy(movements, id, at)!]))
      const since = await cameSince(orgId, at, new Map([...found].map(([id, f]) => [id, f.at])), movements.map(m => m._id), session)
      const after = await levelsOf(orgId, ids, at, session)
      for (const [id, first] of found) {
        const was = before.get(at)!.get(id)!, now = after.get(id)!
        if (now.quantity > EPS) {
          const worth = movements.reduce((s, m) => s + signIn(m, at) * m.lines.filter((l: any) => key(l.productId) === id).reduce((t: number, l: any) => t + Number(l.quantity) * (Number(l.resolvedUnitCost ?? l.unitCost) || 0), 0), 0)
          if (worth > EPS && was.quantity * was.avgCost - worth <= EPS) unknown.add(id)
          continue
        }
        const average = since.get(id)!.receipt ? was.avgCost : first.level?.avgCost
        if (average === undefined) unknown.add(id)
        else if (average !== now.avgCost) await setAverage(orgId, id, at, average, session)
      }
    }
    return [...unknown]
  }
}

const signIn = (m: any, warehouseId: string): number => (m.status !== 'completed' ? 0 : key(m.toWarehouseId) === warehouseId ? 1 : key(m.fromWarehouseId) === warehouseId ? -1 : 0)
