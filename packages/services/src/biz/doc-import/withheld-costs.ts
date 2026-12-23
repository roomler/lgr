/**
 * #1536: the costs an import's answer left out, filled in again as the document is booked.
 *
 * A role without `products.costs` is sent a mapping without them (`cost-view.ts`), and the dialog sends that mapping
 * back. An ABSENT cost is therefore a figure the person was not shown, never a cost of 0. It is taken from the analysis
 * the job kept, so the same document books the same whoever imports it, else from the article itself (`costsAt`).
 * ⚠ With neither the document is refused: a receipt booked at 0 pulls down the article's average cost.
 */
import { BackgroundTask } from 'db/models'
import { taskStore } from '../../background/task.store.js'
import { getRepos } from '../../context.js'
import { costsAt } from '../warehouse.service.js'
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

/** A stock document's item with every cost it was sent without, or why it cannot be booked. One that lacks none comes back as it is. */
export async function withWithheldCosts<T extends { fileId?: string; mapped?: any; extraMovements?: any[] }>(
  orgId: string, userId: string, item: T,
): Promise<{ item: T } | { refused: DocumentRefusal }> {
  const sent = [item.mapped, ...(item.extraMovements ?? [])]
  const lacks = (m: any) => m?.lines?.some?.((l: any) => l && absent(l.unitCost)) || m?.newProducts?.some?.((p: any) => p && absent(p.cost))
  if (!sent.some(lacks)) return { item }

  const analysis = await analysisOf(orgId, userId, item.fileId)
  const stored = [analysis?.mapped, ...(analysis?.extraMovements ?? [])]
  const filled: any[] = []
  for (const [i, m] of sent.entries()) {
    if (!lacks(m)) { filled.push(m); continue }
    const find = lineFinder(stored[i]?.lines ?? [])
    const lines = (m.lines ?? []).map((l: any, at: number) => {
      const s = l && find(l, at)
      if (!l || !absent(l.unitCost) || !known(s?.unitCost)) return l
      return { ...l, unitCost: s.unitCost, ...(s.productUpdate ? { productUpdate: s.productUpdate } : {}), ...(s.priceTiers ? { priceTiers: s.priceTiers } : {}) }
    })
    const newProducts = (m.newProducts ?? []).map((p: any) => {
      const s = p && absent(p.cost) ? stored[i]?.newProducts?.find((n: any) => n?.name === p.name) : null
      return s ? { ...p, cost: s.cost, ...(s.selling !== undefined ? { selling: s.selling } : {}), tiers: s.tiers } : p
    })
    const open = lines.filter((l: any) => l && absent(l.unitCost))
    const warehouseId = m.toWarehouseId || m.fromWarehouseId
    const costs = open.some((l: any) => l.productId) && warehouseId
      ? await costsAt(orgId, String(warehouseId), open.map((l: any) => l.productId).filter(Boolean), getRepos()) : new Map<string, number>()
    for (const l of open) l.unitCost = costs.get(String(l.productId))
    if (lacks({ lines, newProducts })) {
      const reference = typeof item.mapped?.reference === 'string' ? item.mapped.reference : ''
      return {
        refused: {
          code: 'cost_unknown', refused: 'no_cost', ...(reference ? { reference } : {}),
          error: `${reference || 'The document'} cannot be booked: the cost of one of its lines is not known. Analyze it again.`,
        },
      }
    }
    filled.push({ ...m, lines, newProducts })
  }
  return { item: { ...item, mapped: filled[0], ...(item.extraMovements ? { extraMovements: filled.slice(1) } : {}) } }
}

type SentLine = { productId: string; quantity: number; unitCost?: number; totalCost: number; importedFrom?: { fileId: string; sourceText?: string } }
type Costed<B> = B & { lines?: Array<SentLine & { unitCost: number }> }

/**
 * The same for the movement form, which takes one document's lines and saves them itself: a line sent without a cost
 * gets it from the draft it stands on (`stored`), from the analysis it was imported from, else from the article. An
 * article with a cost nowhere is worth 0, as the form says of it to everybody.
 */
export async function withFormCosts<B extends { lines?: SentLine[]; totalAmount?: number; fromWarehouseId?: string | null; toWarehouseId?: string | null }>(
  orgId: string, userId: string, body: B, stored: any = null,
): Promise<Costed<B>> {
  const open = (body.lines ?? []).filter(l => absent(l.unitCost))
  if (!body.lines || (!open.length && !body.lines.some(l => l.importedFrom))) return body as Costed<B>
  const warehouseId = body.toWarehouseId || body.fromWarehouseId || stored?.toWarehouseId || stored?.fromWarehouseId
  const costs = open.length && warehouseId ? await costsAt(orgId, String(warehouseId), open.map(l => l.productId), getRepos()) : new Map<string, number>()
  const analyses = new Map<string, any>()
  for (const l of open) {
    const id = l.importedFrom?.fileId
    if (id && !analyses.has(id)) analyses.set(id, await analysisOf(orgId, userId, id))
  }
  const costOf = (l: SentLine): number => {
    const own = stored?.lines?.find((s: any) => String(s.productId) === String(l.productId))
    if (known(own?.unitCost)) return own.unitCost
    const from = l.importedFrom && analyses.get(l.importedFrom.fileId)
    const line = from && [from.mapped, ...(from.extraMovements ?? [])].flatMap((m: any) => m?.lines ?? [])
      .find((s: any) => s?.sourceText === l.importedFrom!.sourceText && (!s.productId || String(s.productId) === String(l.productId)))
    return known(line?.unitCost) ? line.unitCost : costs.get(String(l.productId)) ?? 0
  }
  const lines = body.lines.map(({ importedFrom: _from, ...l }) => {
    if (!absent(l.unitCost)) return l
    const unitCost = costOf({ ...l, importedFrom: _from })
    return { ...l, unitCost, totalCost: +(l.quantity * unitCost).toFixed(2) }
  })
  // The page summed what it was shown: the server's total is of the lines as they are saved.
  return { ...body, lines, ...(open.length ? { totalAmount: +lines.reduce((s, l) => s + l.totalCost, 0).toFixed(2) } : {}) } as unknown as Costed<B>
}
