/**
 * #1536, #1562: the costs of a stock movement a person saves from its form, where the person is shown none.
 *
 * A role without `products.costs` cannot state a cost: a line it sends without one, or with 0 (a page opened before the
 * costs were left out sends that), says nothing of it. Each such line gets its own: of the line of the document it was
 * imported from, else of the line it was on the stored movement, else what the article costs. ⚠ Where the goods come in
 * and nobody knows a cost, the save is refused by name: booked at 0 they pull down the article's average. Goods that go
 * out, or move between our own warehouses, are never refused for it: they are saved at 0. A cost above 0 is kept as
 * sent, and what a role with costs says is never touched, its 0 among them.
 */
import type { ClientSession } from 'mongoose'
import { ruleOfTotal } from 'config/line-rounding'
import { returnLeavesWarehouse } from 'config/movement-warehouses'
import { Product } from 'db/models'
import { getRepos } from '../../context.js'
import { movementLineValue, movementTotal, orgRoundsLines } from '../line-rounding.js'
import { costsAt } from '../warehouse.service.js'
import { marginOver } from './map-movement.js'
import { analysisOf } from './withheld-costs.js'

/** A line as the form sends it: `importedFrom` names its place in a document's analysis, `storedLine` on the stored movement. */
export interface FormLine {
  productId: string
  quantity: number
  unitCost?: number
  totalCost?: number
  importedFrom?: { fileId: string; sourceText?: string; line?: number }
  storedLine?: number
}
interface KeptLine { productId?: unknown; quantity?: number; unitCost?: number; totalCost?: number; sourceText?: string; priceTiers?: any[]; free?: boolean }

/** A movement's type and its sides as they would stand, each with whether it is another site's (`external-warehouses`). */
export interface MovementSides {
  type: string
  fromWarehouseId?: unknown
  toWarehouseId?: unknown
  fromExternal?: boolean
  toExternal?: boolean
}

export interface CostUnknown { code: 'cost_unknown'; product: string; sku: string; message: string }

const known = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const same = (a: unknown, b: unknown): boolean => String(a ?? '') === String(b ?? '')
const sameQuantity = (l: FormLine, k: KeptLine): boolean => Number(k.quantity) === Number(l.quantity)

type Is = (l: FormLine, kept: KeptLine, at: number, keptAt: number) => boolean

/** The kept line each of `lines` was, every kept one taken once: by the first rule that finds one, the surest first. */
function pair(lines: FormLine[], kept: KeptLine[], rules: Is[]): Array<KeptLine | undefined> {
  const found: Array<KeptLine | undefined> = lines.map(() => undefined)
  const used = new Set<number>()
  for (const is of rules) {
    lines.forEach((l, at) => {
      if (found[at]) return
      const hit = kept.findIndex((k, i) => !used.has(i) && !!k && is(l, k, at, i))
      if (hit < 0) return
      used.add(hit)
      found[at] = kept[hit]
    })
  }
  return found
}

const ofArticle = (is: Is): Is => (l, k, at, keptAt) => same(l.productId, k.productId) && is(l, k, at, keptAt)
const ON_THE_MOVEMENT: Is[] = ([
  (l, _k, _at, keptAt) => l.storedLine === keptAt,
  (l, k, at, keptAt) => at === keptAt && sameQuantity(l, k),
  sameQuantity,
  (_l, _k, at, keptAt) => at === keptAt,
  () => true,
] as Is[]).map(ofArticle)
const inWords = (is: Is): Is => (l, k, at, keptAt) => same(l.importedFrom?.sourceText, k.sourceText) && is(l, k, at, keptAt)
const IN_THE_DOCUMENT: Is[] = ([
  (l, _k, _at, keptAt) => l.importedFrom?.line === keptAt,
  sameQuantity,
  () => true,
] as Is[]).map(inWords)

/** The analysis's line each imported line came from. Another person's analysis is never read (`analysisOf`). */
async function documentLines(orgId: string, userId: string, lines: FormLine[]): Promise<Map<FormLine, KeptLine>> {
  const out = new Map<FormLine, KeptLine>()
  for (const fileId of new Set(lines.map(l => l.importedFrom?.fileId).filter(Boolean))) {
    const of = lines.filter(l => l.importedFrom?.fileId === fileId)
    const analysis = await analysisOf(orgId, userId, fileId)
    pair(of, analysis?.mapped?.lines ?? [], IN_THE_DOCUMENT).forEach((k, i) => { if (k) out.set(of[i], k) })
  }
  return out
}

/** Goods that enter our stock from outside: what they are said to cost moves the article's average. */
export function comesIn(m: MovementSides, l: { quantity?: number }): boolean {
  if (m.type === 'dispatch' || m.type === 'production_out' || returnLeavesWarehouse(m)) return false
  if (m.type === 'transfer') return !!m.fromExternal && !m.toExternal
  // Without a To warehouse nothing comes in; a correction's goods do where it adds to it.
  return !!m.toWarehouseId && (m.type !== 'adjustment' || Number(l.quantity) >= 0)
}

/** Our warehouses in the order an article's cost is read: a transfer's goods are worth what they are where they leave. */
function costedAt(m: MovementSides): string[] {
  const from = m.fromWarehouseId && !m.fromExternal ? [String(m.fromWarehouseId)] : []
  const to = m.toWarehouseId && !m.toExternal ? [String(m.toWarehouseId)] : []
  return m.type === 'transfer' ? [...from, ...to] : [...to, ...from]
}

export type StoredMovement = MovementSides & { lines?: KeptLine[]; totalAmount?: number }

/** A stored line of an article that stood on the movement at one single cost: what one more line of it costs (a line split in two). */
function atOneCost(stored: StoredMovement | null | undefined, l: FormLine): KeptLine | undefined {
  const of = (stored?.lines ?? []).filter(k => same(k.productId, l.productId))
  return of.every(k => k.unitCost === of[0].unitCost) ? of[0] : undefined
}

/** What each of these lines costs (the head of this file), or the first of them that comes in with a cost nobody knows. */
export async function costsOfLines(
  orgId: string, userId: string, lines: FormLine[], sides: MovementSides, stored?: StoredMovement | null, session?: ClientSession,
): Promise<{ costs: number[]; document: Map<FormLine, KeptLine> } | { unknown: FormLine }> {
  const document = await documentLines(orgId, userId, lines)
  const was = pair(lines, stored?.lines ?? [], ON_THE_MOVEMENT)
  const article = await costsAt(orgId, costedAt(sides), lines.map(l => l.productId), getRepos(), session)
  const costs: number[] = []
  for (const [at, l] of lines.entries()) {
    const enters = comesIn(sides, l)
    const doc = document.get(l)
    // The line of an article the analysis found is that one's figures; of one it found none for, the document's price.
    const stated = doc && (!doc.productId || same(doc.productId, l.productId)) ? doc.unitCost : undefined
    const kept = was[at] ?? atOneCost(stored, l)
    const cost = known(stated) && (stated > 0 || !enters) ? stated
      // A 0 on the stored line is somebody's word for goods that came in. Of goods that did not, it says only that nobody knew.
      : kept && known(kept.unitCost) && (kept.unitCost > 0 || !enters || comesIn(stored!, kept)) ? kept.unitCost
        // A line its document prints a value of 0 for is not saved at what the article costs in silence (#1571).
        : doc?.free && enters ? undefined : article.get(String(l.productId))
    if (cost === undefined && enters) return { unknown: l }
    costs.push(cost ?? 0)
  }
  return { costs, document }
}

/** The refusal of a line whose cost nobody knows, by its article's name. */
export async function costUnknown(orgId: string, l: FormLine): Promise<CostUnknown> {
  const p = await Product.findOne({ _id: l.productId, orgId }, { name: 1, sku: 1 }).lean().exec()
  const product = String(p?.name ?? ''), sku = String(p?.sku ?? '')
  return {
    code: 'cost_unknown', product, sku,
    message: `The cost of „${product}“ (${sku}) is not known, so nothing was saved. Somebody whose role sees costs has to enter its purchase price, or this movement.`,
  }
}

/**
 * The margins of the prices an imported document delivers, which a role without costs is not sent and so leaves out: the
 * analysis's, else over the purchase price. A price that does not change keeps the margin it has.
 */
async function withMargins(orgId: string, updates: any[], lines: FormLine[], document: Map<FormLine, KeptLine>): Promise<any[]> {
  /** The prices each imported article's analysis found, none where it is gone. */
  const imported = new Map<string, any[]>()
  for (const l of lines.filter(line => line.importedFrom)) {
    const k = document.get(l)
    imported.set(String(l.productId), [...(imported.get(String(l.productId)) ?? []), ...(k && same(k.productId, l.productId) ? k.priceTiers ?? [] : [])])
  }
  const lacks = (u: any) => imported.has(String(u?.productId)) && Array.isArray(u.priceTiers) && u.priceTiers.some((t: any) => t && t.percent === undefined)
  if (!updates.some(lacks)) return updates
  const products: any[] = await Product.find({ orgId, _id: { $in: updates.filter(lacks).map(u => u.productId) } }, { purchasePrice: 1, priceTiers: 1 }).lean().exec()
  return updates.map((u) => {
    const product = lacks(u) && products.find(p => same(p._id, u.productId))
    if (!product) return u
    const at = (tiers: any[] | undefined, t: any) => tiers?.find(x => x?.name === t.name && Number(x.finalPrice) === Number(t.finalPrice))
    return {
      ...u,
      priceTiers: u.priceTiers.map((t: any) => {
        if (!t || t.percent !== undefined) return t
        const stated = at(imported.get(String(u.productId)), t)?.percent
        if (stated !== undefined) return { ...t, percent: stated }
        return at(product.priceTiers, t) ? t : { ...t, percent: marginOver(Number(t.finalPrice), Number(product.purchasePrice) || 0) }
      }),
    }
  })
}

type Costed<B> = B & { lines?: Array<FormLine & { unitCost: number; totalCost: number }> }

/** The form's body with the costs its lines were sent without, or why it cannot be saved. `stored`: the draft it edits. */
export async function withFormCosts<B extends { lines?: FormLine[]; totalAmount?: number; productUpdates?: any[] }>(
  orgId: string, userId: string, body: B, m: { seesCosts: boolean; sides: MovementSides; stored?: StoredMovement | null },
): Promise<{ body: Costed<B> } | { refused: CostUnknown }> {
  const says = (l: FormLine) => known(l.unitCost) && (l.unitCost > 0 || m.seesCosts)
  const open = (body.lines ?? []).filter(l => !says(l))
  if (!body.lines || (!open.length && !body.lines.some(l => l.importedFrom || l.storedLine !== undefined))) return { body: body as Costed<B> }

  const found = await costsOfLines(orgId, userId, open, m.sides, m.stored)
  if ('unknown' in found) return { refused: await costUnknown(orgId, found.unknown) }

  // A stored movement keeps no mark of whether it rounds its lines: its total tells it, as the form reads it (#1537).
  const orgRounds = open.length > 0 && await orgRoundsLines(orgId)
  const storedTotal = (rounds: boolean) => movementTotal((m.stored?.lines ?? []).map(l => ({ totalCost: movementLineValue(Number(l.quantity) || 0, Number(l.unitCost) || 0, rounds) })), rounds)
  const rounds = m.stored ? ruleOfTotal(orgRounds, m.stored.totalAmount, storedTotal, false) : orgRounds
  const costs = new Map(open.map((l, i) => [l, found.costs[i]]))
  const lines = body.lines.map((l) => {
    const { importedFrom: _from, storedLine: _at, ...line } = l
    const unitCost = costs.get(l)
    return unitCost === undefined ? line : { ...line, unitCost, totalCost: movementLineValue(l.quantity, unitCost, rounds) }
  }) as Array<FormLine & { unitCost: number; totalCost: number }>
  return {
    body: {
      ...body, lines,
      // The page summed what it was shown: the total is of the lines as they are saved.
      ...(open.length ? { totalAmount: movementTotal(lines, rounds) } : {}),
      ...(body.productUpdates && !m.seesCosts ? { productUpdates: await withMargins(orgId, body.productUpdates, open, found.document) } : {}),
    } as Costed<B>,
  }
}
