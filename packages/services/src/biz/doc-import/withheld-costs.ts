/**
 * #1536: the costs an import's answer left out, filled in again as the document is booked.
 *
 * A role without `products.costs` is sent a mapping without them (`cost-view.ts`), and the dialog sends that mapping
 * back. An ABSENT cost is therefore a figure the person was not shown, never a cost of 0. It is taken from the analysis
 * the job kept, so the same document books the same whoever imports it, else from the article itself (`costsAt`).
 * ⚠ With neither the document is refused where the goods come in: a receipt booked at 0 pulls down the article's average
 * cost. Goods that go out, or move between our own warehouses, are booked at 0, as the movement form saves them (#1556).
 * The movement form, which saves its lines itself: `form-costs.ts`.
 */
import { BackgroundTask } from 'db/models'
import { taskStore } from '../../background/task.store.js'
import { getRepos } from '../../context.js'
import { costsAt } from '../warehouse.service.js'
import { movementExternalSides } from '../external-warehouses.js'
import { comesIn } from './form-costs.js'
import type { DocumentRefusal } from './target-access.js'

export const ANALYZE_JOB = 'doc-import-analyze'

const absent = (v: unknown): boolean => v === undefined || v === null
const known = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** What this person's last analysis of the file found, whole. Never another person's: the id is the body's. */
export async function analysisOf(orgId: string, userId: string, fileId: unknown): Promise<any | null> {
  if (typeof fileId !== 'string' || !fileId) return null
  const found = (job: any) => job?.result?.results?.find?.((r: any) => String(r?.fileId) === fileId) ?? null
  const live = taskStore.getByOrg(orgId)
    .filter(j => j.type === ANALYZE_JOB && String(j.userId) === String(userId) && found(j))
    .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))[0]
  if (live) return found(live)
  return found(await BackgroundTask.findOne({ orgId, userId, type: ANALYZE_JOB, status: 'completed', 'result.results.fileId': fileId })
    .sort({ createdAt: -1 }).lean())
}

/** The analysis's line a sent one came from, each taken once: by its words and quantity, and by its place among equals. */
function lineFinder(stored: any[]) {
  const used = new Set<number>()
  return (line: any, at: number): any | null => {
    const same = (s: any) => !!s && s.sourceText === line.sourceText && Number(s.quantity) === Number(line.quantity)
    const hit = !used.has(at) && same(stored[at]) ? at : stored.findIndex((s, i) => !used.has(i) && same(s))
    if (hit < 0) return null
    used.add(hit)
    const s = stored[hit]
    // Another article than the analysis found: the figures are not this one's. One it found none for is the document's price.
    return !s.productId || String(s.productId) === String(line.productId ?? '') ? s : null
  }
}

/** The answer of a document that would book goods at a cost nobody knows, to a person whose role sees no costs. */
export function costUnknown(number: unknown): DocumentRefusal {
  const reference = typeof number === 'string' ? number : ''
  return {
    code: 'cost_unknown', refused: 'no_cost', ...(reference ? { reference } : {}),
    error: `${reference || 'The document'} cannot be booked: the cost of one of its lines is not known. Somebody whose role sees costs has to import it, or enter the article's purchase price; then analyze it again.`,
  }
}

/**
 * A stock document's item with every cost it was sent without, or why it cannot be booked. One that lacks none comes back
 * as it is. `seesCosts`: whether the person was shown the costs. ⚠ From one who was not, a 0 on goods that come in is no
 * cost either (#1571): Files books the stored analysis, 0 and all.
 */
export async function withWithheldCosts<T extends { fileId?: string; mapped?: any; extraMovements?: any[] }>(
  orgId: string, userId: string, item: T, seesCosts = true,
): Promise<{ item: T } | { refused: DocumentRefusal }> {
  const asSent = [item.mapped, ...(item.extraMovements ?? [])]
  const sides = await Promise.all(asSent.map(async m => ({ ...m, ...await movementExternalSides(orgId, m ?? {}) })))
  const sent = seesCosts ? asSent : asSent.map((m, i) => (Array.isArray(m?.lines)
    ? { ...m, lines: m.lines.map((l: any) => (l?.unitCost === 0 && comesIn(sides[i], l) ? { ...l, unitCost: undefined } : l)) } : m))
  const lacks = (m: any) => m?.lines?.some?.((l: any) => l && absent(l.unitCost)) || m?.newProducts?.some?.((p: any) => p && absent(p.cost))
  if (!sent.some(lacks)) return { item }

  const analysis = await analysisOf(orgId, userId, item.fileId)
  const stored = [analysis?.mapped, ...(analysis?.extraMovements ?? [])]
  const filled: any[] = []
  /** Does an article the document creates come in with it? It is described on the first movement, its lines may be on the second. */
  const arrives = (name: unknown) => sent.some((m, i) => m?.lines?.some?.((l: any) => l && !l.productId && (l.sourceText === name || l.productName === name) && comesIn(sides[i], l)))
  for (const [i, m] of sent.entries()) {
    if (!lacks(m)) { filled.push(m); continue }
    const find = lineFinder(stored[i]?.lines ?? [])
    const lines = (m.lines ?? []).map((l: any, at: number) => {
      const s = l && find(l, at)
      if (!l || !absent(l.unitCost) || !known(s?.unitCost)) return l
      // A 0 of the analysis says that nobody stated a price (#1571), not that what comes in costs nothing.
      const stated = s.unitCost > 0 || !comesIn(sides[i], l)
      return { ...l, ...(stated ? { unitCost: s.unitCost } : {}), ...(s.free ? { free: true } : {}), ...(s.productUpdate ? { productUpdate: s.productUpdate } : {}), ...(s.priceTiers ? { priceTiers: s.priceTiers } : {}) }
    })
    const newProducts = (m.newProducts ?? []).map((p: any) => {
      const s = p && absent(p.cost) ? stored[i]?.newProducts?.find((n: any) => n?.name === p.name) : null
      return s ? { ...p, cost: s.cost, ...(s.selling !== undefined ? { selling: s.selling } : {}), tiers: s.tiers } : p
    })
    const open = lines.filter((l: any) => l && absent(l.unitCost))
    const warehouseId = m.toWarehouseId || m.fromWarehouseId
    const costs = open.some((l: any) => l.productId) && warehouseId
      ? await costsAt(orgId, String(warehouseId), open.map((l: any) => l.productId).filter(Boolean), getRepos()) : new Map<string, number>()
    // A line the document says is free is not booked at what the article costs, in silence: a person who sees costs decides.
    for (const l of open) if (l.documentCost) delete l.documentCost
    for (const l of open) l.unitCost = (l.free ? undefined : costs.get(String(l.productId))) ?? (comesIn(sides[i], l) ? undefined : 0)
    for (const p of newProducts) if (p && absent(p.cost) && !arrives(p.name)) p.cost = 0
    if (lacks({ lines, newProducts })) return { refused: costUnknown(item.mapped?.reference) }
    filled.push({ ...m, lines, newProducts })
  }
  return { item: { ...item, mapped: filled[0], ...(item.extraMovements ? { extraMovements: filled.slice(1) } : {}) } }
}
