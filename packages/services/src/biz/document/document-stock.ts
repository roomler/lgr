import type { IInvoice, IStockMovement } from 'dal/entities'
import { randomUUID } from 'node:crypto'
import { Invoice, StockMovement } from 'db/models'
import { getRepos } from '../../context.js'
import { costRateOf, documentStockLines, orgAllowsNegativeStock, returnCostOf, stockKindOf, validateStockAvailability, createInvoiceStockMovement, receiptCostOf } from '../invoicing.service.js'
import { IMPORT_MARKER, editBookedMovement, type EditedLine } from '../movement-edit.service.js'
import { revertMovement } from '../movement-revert.service.js'
import { discountMoved } from '../bill-net-price.js'
import { isSupplierBill } from '../bill-stock-receipt.service.js'
import { receiptsOverlapping } from '../receipt-bill.service.js'
import { billBelowZero, type BelowZeroQuestion } from '../price-below-zero.js'
import { receiptBooksOf, type StockEntryRefusal } from '../postings/movement-correction.js'
import { logger } from '../../logger/logger.js'

/**
 * #1365: an issued document's stock follows an edit of its lines.
 *
 * A document is editable in every status (`invoicing.md`), and until this an edit of an issued one changed the document
 * and never the stock it had booked: regal-pz's INV-3000102361 was issued with 100 × an article, edited to 1, and its
 * dispatch kept taking 100. Now the movements the document booked itself are booked again, in place under their own
 * numbers (`movement-edit.service`, `forDocument`): a warehouse it still names gets its new lines, one it names no more
 * gets its movement reverted, and one it names for the first time gets a movement of its own.
 *
 * - **Only what the document booked itself, as its booking left it.** Every movement that carries its id is of the type
 *   its issue books (`stockKindOf`), booked, no reversal, no import's marker, one per warehouse. Anything else (a void's
 *   reversal, an invoice for a till sale, a document of the PlusMinus import, one that booked nothing) is a story this
 *   does not retell: such a document's edit changes the document alone, as before.
 * - **A received bill that has booked no goods books them** (#1510, `awaitsItsFirstGoods`): received with a
 *   line of text, its article was put on the line afterwards, and neither the stock nor its print ever came.
 * - **Refused before the document is written** (`documentStockRefusal`): lines the booking would refuse (a product line
 *   without a warehouse, an external warehouse, an imported line without an article) and, where the org does not allow
 *   negative stock, goods the warehouse does not hold.
 * - **What is compared.** A dispatch's or return's quantities by article; a receipt's quantities and costs, which are its
 *   prices, its discounts (#1782) and the rate they are turned into the org's currency by (#1784). A price changed on an invoice moves no goods and books nothing again.
 *   ⚠ A discount and a rate are compared with the document as it was, not with its movement: goods booked before either counted
 *   keep their cost on a save that changes nothing. So an edit that moves one leaves a mark (`recostDue`, #1789) until its
 *   goods are booked again, and a save that finds one books those whose cost is another, whatever it changed itself.
 */

/** Statuses whose stock is not the document's any more, or never was. */
const FOLLOWS_NOT = new Set(['draft', 'voided', 'cancelled', 'converted'])

type Lines = IInvoice['lines']
interface Plan {
  kind: ReturnType<typeof stockKindOf>
  /** What the document books now, per warehouse. */
  target: Map<string, Lines>
  /** The movement it booked, per warehouse. */
  booked: Map<string, IStockMovement>
}

const r4 = (n: unknown) => Math.round((Number(n) || 0) * 1e4) / 1e4

/** Whether the document's prices are worth another amount in the org's currency than they were (#1784). */
const rateMoved = async (before: IInvoice, after: IInvoice) => await costRateOf(before) !== await costRateOf(after)

/**
 * #1789: the mark an edit writes with itself where it moves what received goods cost by a discount or a rate, which no later
 * save could tell from their movement. Undefined on every other edit. A key of its own, so that a re-booking takes off the
 * mark of its own edit and never that of one made meanwhile.
 */
export async function recostMark(before: IInvoice, after: IInvoice): Promise<string | undefined> {
  if (FOLLOWS_NOT.has(String(before.status)) || stockKindOf(before).type !== 'receipt') return undefined
  const warehouses = new Set([...(before.lines ?? []), ...(after.lines ?? [])].map(l => String(l.warehouseId ?? '')))
  return [...warehouses].some(w => discountMoved(before, after, w)) || await rateMoved(before, after) ? randomUUID() : undefined
}

/** The mark an earlier edit left: its goods were never booked again. */
export async function recostDueOf(orgId: string, doc: IInvoice): Promise<string | undefined> {
  if (stockKindOf(doc).type !== 'receipt') return undefined
  const held = await Invoice.findOne({ _id: doc.id, orgId }, { recostDue: 1 }).lean<{ recostDue?: string }>().exec()
  return held?.recostDue || undefined
}

/** The warehouse whose stock a movement of this kind moves. */
const sideOf = (m: IStockMovement, side: 'from' | 'to') => String((side === 'from' ? m.fromWarehouseId : m.toWarehouseId) ?? '')

/** The movements this document booked itself, by warehouse, or null when its stock is not one this follows. */
async function bookedBy(orgId: string, doc: IInvoice, kind: Plan['kind']): Promise<Map<string, IStockMovement> | null> {
  const own = await StockMovement.find({ orgId, invoiceId: doc.id }).lean<IStockMovement[]>().exec()
  if (!own.length) return null
  const booked = new Map<string, IStockMovement>()
  for (const m of own) {
    // Reverted by an earlier follow (its warehouse left the document): its reversal carries no document id.
    if (m.reversedBy) continue
    const its = m.type === kind.type && m.status === 'completed' && !m.reversalOf && !m.recordOnly && !IMPORT_MARKER.test(String(m.notes ?? ''))
    const warehouseId = sideOf(m, kind.side)
    if (!its || !warehouseId || booked.has(warehouseId)) {
      logger.info({ orgId, documentId: doc.id, movement: m.movementNumber }, 'document-stock: a movement this does not retell, the stock stays as it is')
      return null
    }
    booked.set(warehouseId, { ...m, id: String((m as { _id?: unknown })._id ?? m.id) })
  }
  return booked.size ? booked : null
}

/**
 * #1510: a bill LGR received (`issue.completedAt`) with no movement standing: its lines held nothing to book then (text, a
 * service, no warehouse), or an edit reverted its receipts. The goods on it now are booked by its next save, also when
 * they were put on it by a save that booked nothing. Not a migrated bill, which LGR never received, nor goods an
 * unclaimed receipt already brought in (`receiptsOverlapping`, what Receive asks about): they would be in stock twice.
 */
async function awaitsItsFirstGoods(orgId: string, before: IInvoice, after: IInvoice): Promise<boolean> {
  if (!isSupplierBill(after) || !(before as { issue?: { completedAt?: Date | null } }).issue?.completedAt) return false
  if (await StockMovement.exists({ orgId, invoiceId: before.id, reversedBy: null }).exec()) return false
  const overlap = await receiptsOverlapping(orgId, { ...after, status: 'draft' })
  if (overlap) logger.warn({ orgId, documentId: after.id, receipts: overlap.receipts.length }, 'document-stock: a receipt already brought these goods in, the bill books none')
  return !overlap
}

/** What re-booking the edited document would do, why it is refused, or null when its stock does not follow. */
async function planOf(orgId: string, before: IInvoice, after: IInvoice): Promise<{ refusal: { code: string; message: string } } | { plan: Plan } | null> {
  if (FOLLOWS_NOT.has(String(before.status)) || FOLLOWS_NOT.has(String(after.status))) return null
  const kind = stockKindOf(after)
  const booked = await bookedBy(orgId, before, kind) ?? (await awaitsItsFirstGoods(orgId, before, after) ? new Map<string, IStockMovement>() : null)
  if (!booked) return null
  const now = await documentStockLines(after)
  if (!now) return null
  if (now.refusal) return { refusal: now.refusal }
  return { plan: { kind, target: now.byWarehouse, booked } }
}

/** A line set as it is compared: by article, summed, in a stable order. Costs only where they are what moves (a receipt). */
function keyOf(lines: { productId?: unknown; quantity: number; unitCost?: number; unitPrice?: number }[], withCost: boolean): string {
  const by = new Map<string, { qty: number; value: number }>()
  for (const l of lines) {
    const id = String(l.productId)
    const was = by.get(id) ?? { qty: 0, value: 0 }
    const cost = Number(l.unitCost ?? l.unitPrice) || 0
    by.set(id, { qty: was.qty + (Number(l.quantity) || 0), value: was.value + (Number(l.quantity) || 0) * cost })
  }
  return JSON.stringify([...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, v]) => [id, r4(v.qty), withCost ? r4(v.value) : 0]))
}

/** Lines by what their goods are worth where they arrive, for `keyOf`. */
const worthOf = (lines: { productId?: unknown; quantity: number; unitCost?: number; resolvedUnitCost?: number }[]) =>
  lines.map(l => ({ ...l, unitCost: l.resolvedUnitCost ?? l.unitCost }))

/** How much more each article the edit takes out of each warehouse, as availability lines. */
function takenMore(plan: Plan): { productId: string; warehouseId: string; quantity: number; description?: string }[] {
  const sign = plan.kind.side === 'from' ? -1 : 1
  const delta = new Map<string, { productId: string; warehouseId: string; quantity: number; description?: string }>()
  const add = (warehouseId: string, productId: string, quantity: number, description?: string) => {
    const key = `${warehouseId}|${productId}`
    const was = delta.get(key) ?? { productId, warehouseId, quantity: 0, description }
    delta.set(key, { ...was, quantity: was.quantity + quantity })
  }
  for (const [warehouseId, lines] of plan.target) for (const l of lines) add(warehouseId, String(l.productId), sign * Number(l.quantity), l.description)
  for (const [warehouseId, m] of plan.booked) for (const l of m.lines) add(warehouseId, String(l.productId), -sign * Number(l.quantity))
  return [...delta.values()].filter(d => d.quantity < -1e-9).map(d => ({ ...d, quantity: -d.quantity }))
}

/**
 * Why an edit to an issued document's lines is refused, for its stock: its new lines would not book, or, where the org
 * does not allow negative stock, they take out goods a warehouse does not hold. Null when the edit may be written.
 */
export async function documentStockRefusal(orgId: string, before: IInvoice, after: IInvoice): Promise<{ code: string; message: string } | null> {
  const planned = await planOf(orgId, before, after)
  if (!planned) return null
  if ('refusal' in planned) return planned.refusal
  const more = takenMore(planned.plan)
  if (!more.length || await orgAllowsNegativeStock(orgId)) return null
  try {
    await validateStockAvailability(orgId, more)
    return null
  } catch (e) {
    return { code: 'edit_short_stock', message: `${after.invoiceNumber}: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.` }
  }
}

/** #1841: the question an edit raises that books goods again at a price below zero they did not have; null where its stock does not follow. */
export async function editBelowZero(orgId: string, before: IInvoice, after: IInvoice): Promise<BelowZeroQuestion | null> {
  const below = await billBelowZero(orgId, after, before)
  const planned = below && await planOf(orgId, before, after)
  return planned && 'plan' in planned ? below : null
}

/**
 * #1841: why an edit that books received goods again is refused for their stock entry: its difference could not be booked
 * (the books of the entry's day and of today are closed). Asked before the document is written; null where nothing is in the way.
 */
export async function editEntryRefusal(orgId: string, before: IInvoice, after: IInvoice): Promise<StockEntryRefusal | null> {
  if (stockKindOf(after).type !== 'receipt') return null
  const steps = await stockFollowSteps(orgId, before, after)
  if (!steps || 'refusal' in steps) return null
  for (const step of steps) {
    if (step.action !== 'edit') continue
    const m = await getRepos().stockMovements.findOne({ orgId, movementNumber: step.movementNumber! })
    const books = m && await receiptBooksOf(orgId, m)
    if (books && 'refusal' in books) return books.refusal
  }
  return null
}

/** One warehouse's change, as `followDocumentStock` would make it: quantities by article id, before and after. */
export interface StockFollowStep {
  warehouseId: string
  /** The movement it edits or reverts; none for one it books. */
  movementNumber?: string
  action: 'edit' | 'revert' | 'book'
  was: Record<string, number>
  now: Record<string, number>
}

const quantitiesOf = (lines: { productId?: unknown; quantity: number }[]) => {
  const out: Record<string, number> = {}
  for (const l of lines) out[String(l.productId)] = r4((out[String(l.productId)] ?? 0) + Number(l.quantity))
  return out
}

/**
 * What following the document's lines would change, writing nothing (a script's dry run): null when its stock does not
 * follow, a refusal when its lines would not book, otherwise each warehouse whose movement would change.
 */
export async function stockFollowSteps(orgId: string, before: IInvoice, after: IInvoice): Promise<StockFollowStep[] | { refusal: { code: string; message: string } } | null> {
  const planned = await planOf(orgId, before, after)
  if (!planned || 'refusal' in planned) return planned
  const { kind, target, booked } = planned.plan
  const withCost = kind.type === 'receipt'
  const reRated = withCost && await rateMoved(before, after)
  const steps: StockFollowStep[] = []
  for (const [warehouseId, m] of booked) {
    const lines = target.get(warehouseId)
    if (!lines?.length) steps.push({ warehouseId, movementNumber: m.movementNumber, action: 'revert', was: quantitiesOf(m.lines), now: {} })
    else if (keyOf(lines, withCost) !== keyOf(m.lines, withCost) || reRated || (withCost && discountMoved(before, after, warehouseId))) steps.push({ warehouseId, movementNumber: m.movementNumber, action: 'edit', was: quantitiesOf(m.lines), now: quantitiesOf(lines) })
  }
  for (const [warehouseId, lines] of target) if (!booked.has(warehouseId)) steps.push({ warehouseId, action: 'book', was: {}, now: quantitiesOf(lines) })
  return steps
}

export interface StockFollowed {
  /** Movements booked again with the document's new lines. */
  edited: string[]
  /** Movements of a warehouse the document names no more, reverted. */
  reverted: string[]
  /** Movements booked for a warehouse the document names for the first time. */
  booked: string[]
}

/**
 * Book the document's stock again as its edited lines say (after the document is written). Null when its stock does
 * not follow; what it did otherwise, each movement by its number.
 *
 * `mark`: the one the document carries now, taken off once this has finished; `due`: an earlier edit's goods may never have
 * been booked again, so those whose cost is not the document's are now (#1789).
 */
export async function followDocumentStock(orgId: string, before: IInvoice, after: IInvoice, userId: string, { mark, due = false }: { mark?: string; due?: boolean } = {}): Promise<StockFollowed | null> {
  const finished = async <T>(done: T): Promise<T> => {
    if (mark) await Invoice.updateOne({ _id: after.id, orgId, recostDue: mark }, { $unset: { recostDue: 1 } }).exec()
    return done
  }
  const planned = await planOf(orgId, before, after)
  if (!planned) return finished(null)
  if ('refusal' in planned) {
    logger.warn({ orgId, documentId: after.id, code: planned.refusal.code }, 'document-stock: the edited lines would not book, the stock stays as it is')
    return null
  }
  const { kind, target, booked } = planned.plan
  const r = getRepos()
  const done: StockFollowed = { edited: [], reverted: [], booked: [] }
  // A return into our stock arrives at what the goods left at, never at its price (`returnCostOf`).
  const comesBackAt = kind.type === 'return' && kind.side === 'to' ? await returnCostOf(after, r) : null
  const withCost = kind.type === 'receipt'
  const reRated = withCost && await rateMoved(before, after)
  const receivedAt = withCost ? await receiptCostOf(after, target, r, { booked }) : null

  for (const [warehouseId, m] of booked) {
    const lines = target.get(warehouseId)
    if (!lines?.length) {
      const reverted = await revertMovement(orgId, String(m.id), userId, r, { forDocument: String(after.id) })
      if (reverted) done.reverted.push(m.movementNumber)
      continue
    }
    const moved = reRated || (withCost && discountMoved(before, after, warehouseId))
    const same = keyOf(lines, withCost) === keyOf(m.lines, withCost)
    if (!moved && !due && same) continue
    const edited: EditedLine[] = await Promise.all(lines.map(async l => ({
      productId: String(l.productId),
      quantity: Number(l.quantity),
      unitCost: Number(l.unitPrice) || 0,
      ...(comesBackAt ? { resolvedUnitCost: await comesBackAt(String(l.productId), warehouseId) } : receivedAt?.(l, warehouseId)),
    })))
    // #1789: a mark says the goods may wait, not that these do. Booked again at the cost they have, they would move the
    // average of what is left of the article, where more of it was sold since than was there beside them.
    const waits = due && keyOf(worthOf(edited), true) !== keyOf(worthOf(m.lines), true)
    if (!moved && !waits && same) continue
    const recost = moved || waits
    const saved = await editBookedMovement(orgId, String(m.id), { lines: edited }, userId, { forDocument: String(after.id), recost }, r)
    if (saved) done.edited.push(m.movementNumber)
  }
  for (const [warehouseId, lines] of target) {
    if (booked.has(warehouseId)) continue
    // Checked before the document was written (`documentStockRefusal`); what a warehouse lacks now is let below zero.
    const made = await createInvoiceStockMovement({ ...after, lines }, userId, r, { allowNegative: true, whole: after })
    done.booked.push(...made.map(x => x.movementNumber))
  }
  if (done.edited.length || done.reverted.length || done.booked.length) {
    logger.info({ orgId, documentId: after.id, ...done }, 'document-stock: the stock follows the edited document')
  }
  return finished(done)
}
