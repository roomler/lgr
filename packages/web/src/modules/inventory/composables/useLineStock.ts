import { toRaw } from 'vue'
import { STOCK_IDS_PER_REQUEST } from 'config/stock-lines'
import { roundLevel } from 'ui-shared/composables/price-precision'
import { stockForLines, type LineStockLevel } from '../api/stock-levels'
import { chunks } from './count-lines'

/** What of a form's line this reads and writes. */
export interface StockedLine {
  productId?: string | null
  quantity: number
  unitCost: number
  /** What the warehouse has available of the article: 0 with no level, null when it is not known. */
  stockQty: number | null
}

export interface LineStockOptions {
  /** The warehouse whose stock the lines show. */
  warehouseId: () => string | null | undefined
  /** The goods arrive from outside: a pick starts no quantity from what is on hand. */
  arriving: () => boolean
  /** An adjustment of the warehouse: a pick takes the level's cost, never its quantity. */
  adjustsInto: () => boolean
  /** The stock request; `GET /warehouse/stock-level/for-lines` unless a test hands its own. */
  read?: (productIds: string[], warehouseId: string) => Promise<LineStockLevel[]>
}

/**
 * What the warehouse currently holds for the movement form's lines — CONTEXT, shown as the „stock" chip. One request for
 * all the lines asked about (#1833), in pieces past `STOCK_IDS_PER_REQUEST` articles: each line used to send its own, and
 * a hundred lines were a hundred requests and as many redraws of the table, 14 s.
 *
 * It must not touch `quantity` or `unitCost`: those are the DOCUMENT's own values. This ran on every load (the
 * warehouse's watcher fires as soon as a movement is fetched) and rewrote every line to the current on-hand figure —
 * SM-2026-01005 dispatched 100 of „Винт 5.5/6.3х145" and the page showed 251, the stock level, priced at today's avgCost.
 *
 * `prefill` is the one deliberate exception: picking a product onto an EMPTY line of a movement that takes goods OUT
 * fills in what is on hand as a starting point. It never overwrites a quantity that is already there, and never where the
 * goods arrive: what arrives is not what is on hand.
 *
 * ⚠ A late answer never writes over a newer one. A line takes only the answer to the last question asked about it, and
 * only while it names the article, and the form the warehouse, that was asked about. A pick overtaken by another
 * warehouse is filled in from that one's answer.
 */
export function useLineStock(opts: LineStockOptions) {
  const read = opts.read ?? stockForLines
  /** The last question asked about each line. */
  const asked = new WeakMap<object, number>()
  let questions = 0
  /** Picked lines whose level has not answered yet. */
  const toFill = new WeakSet<object>()
  /** Lines a person gave their cost since the pick (#1892): the level's cost does not come over it. */
  const given = new WeakSet<object>()

  async function readStock(lines: readonly StockedLine[], { prefill = false } = {}) {
    const warehouseId = opts.warehouseId()
    const question = ++questions
    const waiting: { line: StockedLine; productId: string }[] = []
    for (const line of lines) {
      asked.set(toRaw(line), question)
      line.stockQty = null
      if (!line.productId || !warehouseId) { toFill.delete(toRaw(line)); continue }
      if (prefill) { toFill.add(toRaw(line)); given.delete(toRaw(line)) }
      waiting.push({ line, productId: String(line.productId) })
    }
    if (!warehouseId || !waiting.length) return

    // `null`: not known, its piece failed.
    const levels = new Map<string, LineStockLevel | null>()
    await Promise.all(chunks([...new Set(waiting.map(w => w.productId))], STOCK_IDS_PER_REQUEST).map(async (ids) => {
      try {
        for (const level of await read(ids, warehouseId)) levels.set(String(level.productId), level)
      } catch {
        // Context only: these lines show no figure, and the HTTP client says a network failure or a 5xx.
        for (const id of ids) levels.set(id, null)
      }
    }))

    // All the lines at once, so the table is drawn once.
    if (opts.warehouseId() !== warehouseId) return
    for (const { line, productId } of waiting) {
      if (asked.get(toRaw(line)) !== question || String(line.productId) !== productId) continue
      fill(line, levels.get(productId), toFill.delete(toRaw(line)))
    }
  }

  /** The person typed or picked this line's cost. */
  const costGiven = (line: object) => { given.add(toRaw(line)) }

  function fill(line: StockedLine, level: LineStockLevel | null | undefined, prefill: boolean) {
    if (level === null) return
    if (!level) { line.stockQty = 0; return }
    line.stockQty = roundLevel(level.availableQuantity ?? level.quantity ?? 0)
    if (!prefill) return
    // ⚠ An adjustment's quantity is the CHANGE, never what is on hand: started from the stock, a correction would add
    // the whole stock again. Only its price is taken from the level.
    if (opts.adjustsInto()) {
      if (Number(level.avgCost) > 0 && !given.has(toRaw(line))) line.unitCost = level.avgCost!
    } else if (!opts.arriving() && !Number(line.quantity)) {
      line.quantity = line.stockQty
      if (!given.has(toRaw(line))) line.unitCost = level.avgCost || line.unitCost
    }
  }

  return { readStock, costGiven }
}
