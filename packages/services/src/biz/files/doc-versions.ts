/**
 * #1602: what a new version of a goods receipt does to the goods an earlier one booked, for one article costed at its
 * average. Pure.
 *
 * What each version says is compared line by line, not as one figure an article: a free line beside a misread one made one
 * cost of both, and the correction then booked nothing.
 *   - Goods at a cost the document stated are told apart by that cost. What this version no longer states goes back at what
 *     it came in at; what it states and is not booked comes in at it.
 *   - Goods booked at the average (free, not certain, no cost, and every import before #1602) are compared by quantity. A
 *     cost this version states for them is not taken unasked (`notTaken`), only where a person ticks it (`take`).
 * What stays is then worth what this version alone would have made it, and a second run finds nothing to do.
 */
export interface VersionLine {
  /** Below 0: goods a reconcile took back. */
  quantity: number
  cost: number
  /** It came in, or is to come in, at the cost the document states. */
  documentCost?: boolean
  /** Of a new version: a cost that is not certain, beside the average the line keeps. */
  statedCost?: number
}
export interface Part { quantity: number; cost: number }
export interface VersionChange {
  /** Each at the cost it was booked at. */
  back: Array<Part & { documentCost: boolean }>
  /** At the cost this version states. */
  comes: Part[]
  /** At the average: how many. */
  comesKept: number
  /** Booked at the average, `was`; this version states `cost`. */
  notTaken: Array<Part & { was: number }>
}

const EPS = 1e-6
const round6 = (n: number) => +n.toFixed(6)

/** Quantities by their cost. */
class Costs {
  private readonly at = new Map<string, Part>()
  add(cost: number, quantity: number) {
    const key = cost.toFixed(6), had = this.at.get(key)
    this.at.set(key, { cost, quantity: round6((had?.quantity ?? 0) + quantity) })
  }
  /** Take up to `quantity` of a cost; how much it was. */
  take(cost: number, quantity: number): number {
    const had = this.at.get(cost.toFixed(6)), taken = Math.max(0, Math.min(had?.quantity ?? 0, quantity))
    if (had) had.quantity = round6(had.quantity - taken)
    return taken
  }
  get all(): Part[] { return [...this.at.values()].filter(p => Math.abs(p.quantity) > EPS) }
}

/**
 * Null where the bookings do not say it: more went back than came in at one of the costs. `keepsAverage`: whether the level
 * has an average without the document's own goods; where it has none, goods whose cost this version no longer states stay.
 */
export function compareVersions(booked: VersionLine[], next: VersionLine[], opts: { take?: boolean; keepsAverage?: boolean } = {}): VersionChange | null {
  const was = new Costs(), is = new Costs(), unsure = new Costs()
  let kept = 0, worth = 0, keeps = 0
  for (const l of booked) {
    if (l.documentCost) was.add(l.cost, l.quantity)
    else { kept += l.quantity; worth += l.quantity * l.cost }
  }
  for (const l of next) {
    const stated = Number(l.statedCost)
    if (l.documentCost) is.add(l.cost, l.quantity)
    else if (opts.take && stated > 0) is.add(stated, l.quantity)
    else { keeps += l.quantity; if (stated > 0) unsure.add(stated, l.quantity) }
  }
  if (kept < -EPS || was.all.some(p => p.quantity < 0)) return null
  const keptAt = kept > EPS ? round6(worth / kept) : 0

  for (const p of was.all) {
    p.quantity = round6(p.quantity - is.take(p.cost, p.quantity))
    // Taken by a person when it was booked: this version states the same, and still not for certain.
    const same = unsure.take(p.cost, p.quantity)
    p.quantity = round6(p.quantity - same); keeps -= same
  }
  if (!opts.keepsAverage) for (const p of was.all) { const same = Math.min(p.quantity, keeps); p.quantity = round6(p.quantity - same); keeps -= same }
  const same = Math.min(kept, keeps)
  kept = round6(kept - same); keeps = round6(keeps - same)
  // What this version states first takes the place of goods booked at another cost it no longer states.
  let instead = was.all.reduce((s, p) => s + p.quantity, 0)
  const notTaken: VersionChange['notTaken'] = []
  for (const p of is.all) {
    const near = Math.abs(p.cost - keptAt) < 1e-5
    if (opts.take && !near) continue
    const replaces = Math.min(instead, p.quantity)
    instead -= replaces
    const quantity = Math.min(kept, p.quantity - replaces)
    if (!(quantity > EPS)) continue
    kept = round6(kept - quantity); p.quantity = round6(p.quantity - quantity)
    if (!near) notTaken.push({ quantity, cost: p.cost, was: keptAt })
  }
  return {
    back: [...was.all.map(p => ({ ...p, documentCost: true })), ...(kept > EPS ? [{ quantity: kept, cost: keptAt, documentCost: false }] : [])],
    comes: is.all.map(p => ({ ...p })),
    comesKept: keeps > EPS ? keeps : 0,
    notTaken,
  }
}

export const changes = (c: VersionChange): boolean => c.back.length > 0 || c.comes.length > 0 || c.comesKept > 0

/** Several parts as one: how many, and at what cost by weight. */
export function together(parts: Part[]): Part {
  const quantity = round6(parts.reduce((s, p) => s + p.quantity, 0))
  return { quantity, cost: quantity ? round6(parts.reduce((s, p) => s + p.quantity * p.cost, 0) / quantity) : 0 }
}
