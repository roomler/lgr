import type { IStockMovement } from 'dal/entities'
import { StockMovement } from 'db/models'
import type { ClientSession } from 'mongoose'
import { bookedAt, levelsOf, setAverage, type Level } from './files/doc-average.js'
import { saysItsReturn } from './goods-back-cost.js'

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

type Line = IStockMovement['lines'][number]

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
function replay(from: Level, steps: Array<Pick<Step, 'into' | 'lines'>>): Level {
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

/** What one line of a movement brought into its warehouse (below zero: took out), and what a unit of it is worth. */
function broughtIn(m: Pick<IStockMovement, 'toWarehouseId'>, l: Line): { quantity: number; cost?: number } {
  // ⚠ A line below zero of a receipt took goods out at the average it found, whatever its price.
  if (m.toWarehouseId) return { quantity: l.quantity, cost: (l.quantity < 0 ? l.levelBefore?.avgCost : undefined) ?? l.resolvedUnitCost ?? l.unitCost }
  // One of a sale booked before #1826 does not say what its goods came back at.
  return { quantity: -l.quantity, cost: l.quantity < 0 && !saysItsReturn(l) ? undefined : l.resolvedUnitCost ?? undefined }
}

/**
 * How much more the goods of `original` took with them when they were taken back than they had brought in, by the lines of
 * its reversal: 0 but where they left at the average (#1827). The entry that undoes the original's says it too.
 */
export function worthMoreThan(original: Pick<IStockMovement, 'toWarehouseId' | 'lines'>, reversal: Pick<IStockMovement, 'lines'>): number {
  // A removal in Files leaves an article in layers out of its mirror.
  if (reversal.lines.length !== original.lines.length) return 0
  let was = 0, is = 0
  for (const [i, l] of original.lines.entries()) {
    const { quantity, cost } = broughtIn(original, l), back = reversal.lines[i]?.resolvedUnitCost
    if (cost == null || back == null) continue
    was += quantity * cost
    is += quantity * back
  }
  return Math.abs(is) - Math.abs(was)
}

/** What a receipt's lines are worth together, as its valuation entry says it. */
export const linesWorth = (m: Pick<IStockMovement, 'lines'>): number =>
  m.lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.resolvedUnitCost ?? l.unitCost) || 0), 0)

/**
 * #1841: what a receipt's goods lost where they came onto a level below zero: what came in sets the average alone there, so
 * the level is worth less, or more, than what it was and what came. 0 from a level at 0 or above.
 *
 * ⚠ Asked once an article, of what its FIRST line found, over all its lines: a later line found the level midway through the
 * same story, so asked too it counts the same goods twice. In an edit it found worse: the goods are taken out first, and with
 * some of them sold it meets a level below zero that never was (2 at 3.00 and 18 at 5.00, 15 sold: 44 too much).
 */
export function lostBelowZero(m: Pick<IStockMovement, 'toWarehouseId' | 'lines'>): number {
  if (!m.toWarehouseId) return 0
  let lost = 0
  const asked = new Set<string>()
  for (const first of m.lines) {
    const id = idOf(first.productId), found = first.levelBefore
    if (asked.has(id)) continue
    asked.add(id)
    if (!found || !(found.quantity < -EPS)) continue
    const its = m.lines.filter(l => idOf(l.productId) === id)
    const lines = its.map(l => ({ quantity: Number(l.quantity) || 0, cost: Number(l.resolvedUnitCost ?? l.unitCost) || 0 }))
    const end = replay({ quantity: found.quantity, avgCost: found.avgCost }, [{ into: true, lines }])
    lost += found.quantity * found.avgCost + linesWorth({ lines: its }) - end.quantity * end.avgCost
  }
  return lost
}

export interface TakenBack {
  /** What a unit of this line of the original leaves at, where that is the average and not what it came in at. */
  averageFor: (line: Line) => number | undefined
  /** Once the goods are taken back: puts the averages right, with nothing in their place, or the lines its edit booked. */
  settle: (now: Pick<IStockMovement, 'lines'> | null) => Promise<void>
}

/**
 * Asked before the goods of `original` are taken back: at what they leave, and what puts the averages right once they have,
 * with nothing in their place (a void, a revert), or with its lines as its edit booked them (`now`, the movement as it is
 * saved). `averaged`: the articles costed by their average. Both run in the booking's transaction.
 *
 * ⚠ #1827: where goods left since and what they came in at is worth no less than all that is there, or nothing would be left
 * of the article, they leave at the average. Taken at their own cost, the books lost a value the shelf had not (100 at 2.00,
 * 10 at 30.00, 50 sold, taken back: 254.54 apart for good), and of two lines the first alone moved the average.
 *
 * ⚠ What was booked since is read only where it can matter (#1827): the article stood at 0 or below before the goods, or will
 * after them, or a movement booked before them was undone or edited since, whose goods what they found may have held.
 */
export async function averagesAround(
  orgId: string, original: IStockMovement, averaged: (productId: string) => boolean, session?: ClientSession,
): Promise<TakenBack> {
  const to = idOf(original.toWarehouseId), warehouseId = to || idOf(original.fromWarehouseId)
  // A sale brings goods in by its lines below zero alone.
  const ids = [...new Set(original.lines.filter(l => to || l.quantity < 0).map(l => idOf(l.productId)))].filter(averaged)
  if (!warehouseId || !ids.length) return { averageFor: () => undefined, settle: async () => {} }
  const before = await levelsOf(orgId, ids, warehouseId, session)

  let since = Number.POSITIVE_INFINITY
  let rows: any[] = []
  const ofThese = (from: number) => ({
    orgId, status: 'completed', recordOnly: { $ne: true }, _id: { $ne: original.id }, 'lines.productId': { $in: ids },
    // Everything booked, edited or undone from then on was written from then on.
    $or: [{ toWarehouseId: warehouseId }, { fromWarehouseId: warehouseId }], updatedAt: { $gte: new Date(from) },
  })
  const read = async (from: number) => {
    since = from
    rows = await StockMovement.find(ofThese(from), FIELDS, { session }).lean().exec()
  }

  interface Story { was: Step; first: Step; told: Step[]; left: boolean }
  const stories = new Map<string, Story>()
  const storyOf = async (productId: string): Promise<Story> => {
    const known = stories.get(productId)
    if (known) return known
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
    const left = told.some(s => inOrder(s, was) > 0 && s.lines.some(l => (s.into ? l.quantity : -l.quantity) < 0))
    const story = { was, first, told, left }
    stories.set(productId, story)
    return story
  }

  let touched: boolean | undefined
  /** Something booked before these goods, which what they found held, was undone or edited since. */
  const touchedSince = async (): Promise<boolean> => {
    const at = new Date(stepOf(original, ids[0]!, warehouseId)!.at)
    return touched ??= !!await StockMovement.exists({ ...ofThese(at.getTime()), createdAt: { $lte: at }, $and: [{ $or: [{ reversedAt: { $gte: at } }, { editedAt: { $gte: at } }] }] }).session(session ?? null).exec()
  }

  const atAverage = new Set<string>(), kept: string[] = []
  for (const id of ids) {
    const its = original.lines.filter(l => idOf(l.productId) === id), held = before.get(id)!
    const parts = its.map(l => broughtIn(original, l))
    const quantity = parts.reduce((s, p) => s + p.quantity, 0), worth = parts.reduce((s, p) => s + p.quantity * (p.cost ?? held.avgCost), 0)
    const left = held.quantity - quantity
    const low = left <= EPS || held.quantity * held.avgCost - worth <= EPS
    const found = original.fromWarehouseId ? undefined : its.find(l => l.levelBefore)?.levelBefore
    if (found) {
      kept.push(id)
      if (low || found.quantity <= EPS || its.some(l => l.quantity < 0) || await touchedSince()) await storyOf(id)
    }
    if (low && quantity > EPS && parts.some(p => Math.abs((p.cost ?? held.avgCost) - held.avgCost) > EPS) && (await storyOf(id)).left) atAverage.add(id)
  }

  return {
    averageFor: (l) => {
      const id = idOf(l.productId)
      if (atAverage.has(id) || (ids.includes(id) && broughtIn(original, l).cost === undefined && !to && l.quantity < 0)) return before.get(id)!.avgCost
      return undefined
    },
    settle: async (now) => {
      const told = kept.filter(id => stories.has(id) || now?.lines.some(l => idOf(l.productId) === id && l.quantity < 0))
      if (!told.length) return
      const after = await levelsOf(orgId, told, warehouseId, session)
      for (const productId of told) {
        const { was, first, told: stands, left } = await storyOf(productId)
        if (left || !first.found) continue
        const held = before.get(productId)!, holds = after.get(productId)!
        const as = replay(first.found, [...stands, was].sort(inOrder))
        if (!near(as.quantity, held.quantity) || !near(as.avgCost, held.avgCost)) continue
        const its = now && stepOf({ ...original, lines: now.lines }, productId, warehouseId)
        const right = replay(first.found, [...stands, ...(its ? [its] : [])].sort(inOrder))
        if (near(right.quantity, holds.quantity) && !near(right.avgCost, holds.avgCost)) await setAverage(orgId, productId, warehouseId, right.avgCost, session)
      }
    },
  }
}

/** The lines an edit booked again, each article keeping what its goods found when they first came in: the story starts there. */
export function keepFound<L extends { productId?: unknown; levelBefore?: Level }>(lines: L[], original: Pick<IStockMovement, 'lines'>): L[] {
  const seen = new Set<string>()
  return lines.map((l) => {
    const id = idOf(l.productId)
    if (seen.has(id)) return l
    seen.add(id)
    const first = original.lines.find(o => idOf(o.productId) === id), found = first?.levelBefore
    if (found) return { ...l, levelBefore: found }
    // A receipt by hand booked before it kept this: what its edit found is what its own goods had made of the average.
    return first && (l.levelBefore as { byHand?: boolean } | undefined)?.byHand ? { ...l, levelBefore: undefined } : l
  })
}
