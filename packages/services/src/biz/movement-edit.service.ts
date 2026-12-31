/**
 * Editing a booked stock movement (owner, 2026-12-08): a completed transfer, correction or other movement that no
 * document holds is changed in place and booked again, under its own number.
 *
 * - **The booking.** In one transaction the old lines are taken back exactly as a revert would take them (their mirror,
 *   at the costs they moved at, so an average they moved goes back: `movement-revert.service#mirrorLines`), and the new
 *   lines are booked as a confirm books them (`warehouse.service#bookLines`). No mirror document is made: the movement
 *   itself says what moved, and the audit log says what it said before. Only the warehouses whose stock the booking
 *   moved are taken back (a completed movement's `fromWarehouseId` / `toWarehouseId`; an external side moved nothing).
 *   An edit that changes neither the lines nor the warehouses books nothing again.
 * - **What it refuses**, as a revert does: a movement that is not booked, a reversal, one reverted, a record of goods
 *   another movement moved, one another document holds (an invoice, a bill, a till sale, a Files import, a production
 *   order), and an article costed in layers. Also one booked from an imported document (its `notes` carry the import's
 *   marker, which is also what keeps that import from booking it twice), one whose journal entry is posted or owed
 *   (revert it instead: the entry would have to be undone too) but a receipt, a change of warehouse on a correction that came with an
 *   inventory count, and an edit that would take a level below zero (or further below), unless the organization allows
 *   negative stock.
 * - **A receipt's entry follows** (#1841, `postings/movement-correction`): an entry for the difference, in the edit's own
 *   transaction, by hand as for a bill. Refused where neither the entry's day nor today is open; and by hand its day stays.
 * - **A count follows.** A correction's inventory count is made to say what the correction now says.
 * - **Its prices are taken again** (owner, 2026-12-10: `movement-prices.service`), in the edit's own write: each line
 *   holds its article's prices of now, and `pricesAt` / `pricesFrom: 'edit'` move only when a line's figures did (or
 *   the movement had none). The audit entry says so, and how many lines, never the figures.
 * - **Versions.** Each edit raises `revision`. The page sends the revision it loaded and a revert claims the one it
 *   read, so neither acts on lines the other changed meanwhile (`movement_changed`).
 */
import { QTY_DECIMALS, formatQtyText, roundPrice, roundTo } from 'config/price-precision'
import type { RepositoryRegistry } from 'dal'
import type { IStockMovement, IStockMovementLine } from 'dal/entities'
import type { ClientSession } from 'mongoose'
import { InventoryCount, Org, PostingJob, Product, StockLevel, Warehouse } from 'db/models'
import { getRepos } from '../context.js'
import { averagesAround, keepFound, linesWorth } from './average-history.js'
import { saysItsReturn } from './goods-back-cost.js'
import { createAuditEntry } from './audit-log.service.js'
import { costingOfArticles } from './costing.service.js'
import { costsOfLines, costUnknown, type FormLine } from './doc-import/form-costs.js'
import { movementExternalSides } from './external-warehouses.js'
import { claimedAsRead, endedHolderRefusal, finishReleaseOf, movementHolder, type EndedHolderRefusal } from './movement-holder.service.js'
import { articlePrices, priceTakeChanges, pricesAtEdit } from './movement-prices.service.js'
import { atTheAverage, mirrorLines, type ReversalShape } from './movement-revert.service.js'
import { belowZeroQuestion, movementComingIn } from './price-below-zero.js'
import { bookCorrection, receiptBooksOf, shelfWorth } from './postings/movement-correction.js'
import { postingKeyOf } from './postings/posting-rules.js'
import { settlePosting } from './postings/posting.service.js'
import { localDayOf } from './local-day.js'
import { orgTimeZone } from './org-day.js'
import { inTransaction } from './transaction.js'
import { bookLines } from './warehouse.service.js'

export type MovementEditRefusalCode =
  | 'edit_not_completed'
  | 'edit_is_reversal'
  | 'edit_reverted'
  | 'edit_record_only'
  | 'edit_referenced'
  | 'edit_imported'
  | 'edit_posted'
  | 'edit_entry_day'
  | 'edit_entry_closed'
  | 'edit_entry_accounts'
  | 'edit_layered_costing'
  | 'edit_count_warehouse'
  | 'edit_short_stock'
  | 'edit_no_lines'
  | 'cost_unknown'
  | 'price_below_zero'
  | 'movement_changed'
  | EndedHolderRefusal['code']

/** Why a booked movement is not edited, as the API answers it: a code the page words, and what it names. */
export class MovementEditError extends Error {
  constructor(readonly status: 409 | 422, readonly code: MovementEditRefusalCode, message: string, readonly params: Record<string, unknown> = {}) {
    super(message)
  }

  get body(): Record<string, unknown> {
    return { ...this.params, code: this.code, message: this.message }
  }
}

/** One line as the form sends it. */
export interface EditedLine {
  productId: string
  quantity: number
  /** Left out by a page that was not shown it, which says where it stood instead (`doc-import/form-costs`). */
  unitCost?: number
  importedFrom?: FormLine['importedFrom']
  storedLine?: number
  totalCost?: number
  batchNumber?: string
  serialNumbers?: string[]
  /**
   * What the goods are worth where they arrive, apart from `unitCost` (a customer's return, valued at what it left at,
   * never its price). Kept only for the document that holds the movement (`forDocument`); a page's line never sends it.
   */
  resolvedUnitCost?: number
}

/** What an edit may change. Left out, a field stays; `null` clears a warehouse or the partner. */
export interface BookedMovementEdit {
  date?: string
  fromWarehouseId?: string | null
  toWarehouseId?: string | null
  contactId?: string | null
  lines?: EditedLine[]
  totalAmount?: number
  reference?: string
  notes?: string
  /** The revision the page loaded (absent on a movement never edited: 0). Another one refuses the edit. */
  revision?: number
}

export interface BookedMovementEditOptions {
  /**
   * The caller sees no costs (FR-27.11.C.1): the page showed no line's cost, and what it says of one is not read. Each
   * line keeps its own, and an article it adds costs what it costs in the warehouse now (`doc-import/form-costs`, the
   * draft's rule); one that comes in with a cost nobody knows refuses the edit.
   */
  keepCosts?: boolean
  /**
   * #1365: the id of the document that booked this movement, re-booking it to follow an edit of its own lines
   * (`document/document-stock.ts`). It may change what it holds, so its holding is no refusal; and the journal entry of
   * a dispatch or a return stays as posted, as the document's own does after an edit (`invoicing.md`, Draft+Issued Invoice Numbering).
   */
  forDocument?: string
  /** #1782: with `forDocument`, what the goods cost moved (a discount of their bill) though the lines read the same: booked again. */
  recost?: boolean
  /** #1841: a person said that a price below zero is right. */
  takeBelowZero?: boolean
}

/** The marker an import writes into `notes` (`doc-import`), which is also what keeps it from booking a document twice. */
export const IMPORT_MARKER = /\b((?:stokrazp|sklrazp|sklisk|corr|storeOperations):[^\s()]+)/

const round2 = (n: number) => Math.round(n * 100) / 100
const fmtQty = (n: number) => formatQtyText(n)
const idText = (v: unknown) => (v == null || v === '' ? '' : String(v))

function cleanLine(l: EditedLine | IStockMovementLine): IStockMovementLine {
  return lineOf(l, false)
}

/** A line as it is booked; `keepResolved` keeps what the goods are worth where they arrive (the document's own, #1365). */
function lineOf(l: EditedLine | IStockMovementLine, keepResolved: boolean): IStockMovementLine {
  const quantity = Number(l.quantity) || 0
  const unitCost = Number(l.unitCost) || 0
  const resolved = keepResolved ? Number(l.resolvedUnitCost) : Number.NaN
  return {
    productId: String(l.productId),
    quantity,
    unitCost,
    totalCost: round2(quantity * unitCost),
    ...(Number.isFinite(resolved) ? { resolvedUnitCost: resolved } : {}),
    ...(l.batchNumber ? { batchNumber: l.batchNumber } : {}),
    ...((l as IStockMovementLine).expiryDate ? { expiryDate: (l as IStockMovementLine).expiryDate } : {}),
    ...(l.serialNumbers?.length ? { serialNumbers: l.serialNumbers } : {}),
  } as IStockMovementLine
}

/**
 * What a set of lines books, for comparing two of them: the article, its quantity, its cost and its batch. To the
 * places each keeps (`QTY_DECIMALS`, `PRICE_DECIMALS`: eight since #1254, four before), as the form holds them: a
 * figure it rounded is not a change, and one changed in its eighth place is. A false change is not harmless: booked
 * again, a transfer's goods would arrive at today's average where they left instead of what they cost then.
 */
const lineKey = (lines: IStockMovementLine[]) =>
  JSON.stringify(lines.map(l => [String(l.productId), roundTo(l.quantity, QTY_DECIMALS), roundPrice(l.unitCost), l.batchNumber ?? '', (l.serialNumbers ?? []).join(',')]))

async function nameOfArticle(orgId: string, productId: string): Promise<{ product: string; sku: string }> {
  const p = await Product.findOne({ _id: productId, orgId }, { name: 1, sku: 1 }).lean().exec()
  return { product: String(p?.name ?? ''), sku: String(p?.sku ?? '') }
}

/** Every refusal that does not depend on what the edit changes. */
async function refusalOf(orgId: string, m: IStockMovement, r: RepositoryRegistry, session: ClientSession, forDocument?: string): Promise<MovementEditError | null> {
  // The document that booked it, re-booking it to follow its own edit (#1365).
  const itsDocument = !!forDocument && !!m.invoiceId && String(m.invoiceId) === forDocument
  const movementNumber = m.movementNumber
  const numberOf = async (id: unknown) => (id ? (await r.stockMovements.findById(String(id), { select: ['movementNumber'], session }))?.movementNumber ?? '' : '')
  if (m.status !== 'completed') {
    return new MovementEditError(409, 'edit_not_completed', `${movementNumber} is not booked: a draft is edited as a draft`, { movementNumber })
  }
  if (m.reversalOf) {
    const originalNumber = await numberOf(m.reversalOf)
    return new MovementEditError(409, 'edit_is_reversal', `${movementNumber} reverts ${originalNumber}: a reversal is not edited`, { movementNumber, originalNumber })
  }
  if (m.reversedBy) {
    const reversalNumber = await numberOf(m.reversedBy)
    return new MovementEditError(409, 'edit_reverted', `${movementNumber} was reverted by ${reversalNumber}: it is no longer edited`, { movementNumber, reversalNumber })
  }
  if (m.recordOnly) {
    return new MovementEditError(409, 'edit_record_only', `${movementNumber} records goods another movement moved: there is nothing of its own to change`, { movementNumber })
  }
  const holder = itsDocument ? null : await movementHolder(orgId, m)
  if (holder) {
    const ended = endedHolderRefusal(movementNumber, holder)
    if (ended) return new MovementEditError(409, ended.code, ended.message, ended.params)
    return new MovementEditError(409, 'edit_referenced', `${movementNumber} belongs to ${holder.name}: change it there, with its document`, { movementNumber, document: holder.name })
  }
  const marker = IMPORT_MARKER.exec(String(m.notes ?? ''))?.[1]
  if (marker) {
    return new MovementEditError(409, 'edit_imported', `${movementNumber} was booked from the imported document ${marker}: correct it at its source`, { movementNumber, document: marker })
  }
  // Its entry posted, or still owed (queued, failed): only a job that ran and posted nothing leaves nothing to undo.
  // Transfers and corrections never have one (`posting-rules#postsEvent`, `VALUED_MOVEMENT_TYPES`). The document's own
  // re-booking is not refused: its entry stays as posted, as the document's does. A receipt's is corrected (#1841).
  if (itsDocument || m.type === 'receipt') return null
  const job: any = await PostingJob.findOne(
    { orgId, postingKey: postingKeyOf({ event: 'stock.movement.confirmed', movementId: String(m.id) }) }, { state: 1, journalEntryId: 1 }, { session },
  ).lean().exec()
  if (m.journalEntryId || (job && (job.state !== 'done' || job.journalEntryId))) {
    return new MovementEditError(409, 'edit_posted', `${movementNumber} has its journal entry: revert it instead, which takes the entry back too`, { movementNumber })
  }
  return null
}

/**
 * #1881: a return by hand that booked nothing (in at 0, or between two of our own warehouses) has no entry to refuse its edit for.
 * Its posting is owed again, in the edit's transaction: what it is worth now is booked like every return, or nothing still. Not where
 * its goods were worth something and no entry was made: the books never took those.
 */
async function owesEntryNow(orgId: string, original: IStockMovement, session: ClientSession): Promise<boolean> {
  if (original.type !== 'return') return false
  if (!(original.fromWarehouseId && original.toWarehouseId) && Math.abs(linesWorth(original)) >= 0.005) return false
  const owed = await PostingJob.updateOne(
    { orgId, postingKey: postingKeyOf({ event: 'stock.movement.confirmed', movementId: String(original.id) }), state: 'done', journalEntryId: null },
    { $set: { state: 'queued', attempts: 0, nextAttemptAt: new Date() }, $unset: { doneAt: 1 } }, { session },
  ).exec()
  return owed.modifiedCount > 0
}

/** The quantities of these articles in these warehouses, as this transaction reads them. */
async function levelsOf(orgId: string, warehouseIds: string[], productIds: string[], session: ClientSession): Promise<Map<string, number>> {
  if (!warehouseIds.length || !productIds.length) return new Map()
  const rows = await StockLevel.find(
    { orgId, warehouseId: { $in: warehouseIds }, productId: { $in: productIds } },
    { warehouseId: 1, productId: 1, quantity: 1 },
    { session },
  ).lean().exec()
  return new Map(rows.map(l => [`${String(l.warehouseId)}|${String(l.productId)}`, Number(l.quantity) || 0]))
}

/** Signed quantity and value per article, as a correction's count reads them: into the warehouse +, a write-off −. */
function deltasOf(lines: IStockMovementLine[], sign: number): Map<string, { qty: number; value: number }> {
  const out = new Map<string, { qty: number; value: number }>()
  for (const l of lines) {
    const d = out.get(String(l.productId)) ?? { qty: 0, value: 0 }
    d.qty += sign * Number(l.quantity)
    d.value += sign * Number(l.quantity) * (Number(l.unitCost) || 0)
    out.set(String(l.productId), d)
  }
  return out
}

/**
 * A correction's inventory count, made to say what the correction says now. Each article keeps the system quantity it
 * was counted against; one the edit adds is counted against its level as it stood without the correction. A count that
 * came first (the correction was made from it) keeps every article it counted, an article the correction no longer
 * moves at no difference; a count the correction made lists only what the correction moves.
 */
async function followCount(
  orgId: string, original: IStockMovement, lines: IStockMovementLine[], before: Map<string, number>, session: ClientSession,
): Promise<string | null> {
  const count: any = await InventoryCount.findOne({ _id: original.inventoryCountId, orgId }, null, { session }).lean().exec()
  if (!count || count.status !== 'completed') return null
  const warehouseId = String(count.warehouseId)
  const sign = original.toWarehouseId ? 1 : -1
  const now = deltasOf(lines, sign)
  const was = deltasOf(original.lines, sign)
  const countFirst = new Date(count.createdAt) < new Date(original.createdAt)
  const counted = new Set<string>()
  const out: any[] = []
  for (const l of count.lines ?? []) {
    const productId = String(l.productId)
    counted.add(productId)
    const d = now.get(productId)
    if (!d || Math.abs(d.qty) < 1e-9) {
      if (countFirst) out.push({ ...l, countedQuantity: l.systemQuantity, variance: 0, varianceCost: 0 })
      continue
    }
    out.push({ ...l, countedQuantity: Number(l.systemQuantity) + d.qty, variance: d.qty, varianceCost: round2(d.value) })
  }
  for (const [productId, d] of now) {
    if (counted.has(productId) || Math.abs(d.qty) < 1e-9) continue
    const systemQuantity = (before.get(`${warehouseId}|${productId}`) ?? 0) - (was.get(productId)?.qty ?? 0)
    out.push({ productId, systemQuantity, countedQuantity: systemQuantity + d.qty, variance: d.qty, varianceCost: round2(d.value) })
  }
  await InventoryCount.updateOne({ _id: count._id, orgId, status: 'completed' }, { $set: { lines: out } }, { session }).exec()
  return String(count._id)
}

/** What changed, for the audit log: a field per change, the lines as `SKU quantity @ cost`. */
async function changesOf(orgId: string, before: IStockMovement, after: IStockMovement): Promise<{ field: string; oldValue: unknown; newValue: unknown }[]> {
  const changes: { field: string; oldValue: unknown; newValue: unknown }[] = []
  const side = (m: IStockMovement, s: 'From' | 'To') => idText(s === 'From' ? m.fromWarehouseId ?? m.externalFromWarehouseId : m.toWarehouseId ?? m.externalToWarehouseId)
  const pairs: [string, unknown, unknown][] = [
    ['date', before.date ? new Date(before.date).toISOString() : null, after.date ? new Date(after.date).toISOString() : null],
    ['fromWarehouseId', side(before, 'From') || null, side(after, 'From') || null],
    ['toWarehouseId', side(before, 'To') || null, side(after, 'To') || null],
    ['contactId', idText(before.contactId) || null, idText(after.contactId) || null],
    ['reference', before.reference ?? null, after.reference ?? null],
    ['notes', before.notes ?? null, after.notes ?? null],
  ]
  for (const [field, oldValue, newValue] of pairs) if (oldValue !== newValue) changes.push({ field, oldValue, newValue })
  if (lineKey(before.lines.map(cleanLine)) !== lineKey(after.lines.map(cleanLine))) {
    const ids = [...new Set([...before.lines, ...after.lines].map(l => String(l.productId)))]
    const skus = new Map((await Product.find({ _id: { $in: ids }, orgId }, { sku: 1 }).lean().exec()).map(p => [String(p._id), String(p.sku ?? p._id)]))
    const text = (m: IStockMovement) => m.lines.map(l => `${skus.get(String(l.productId)) ?? String(l.productId)} ${fmtQty(Number(l.quantity))} @ ${Number(l.unitCost) || 0}`).join('; ')
    changes.push({ field: 'lines', oldValue: text(before), newValue: text(after) })
  }
  return changes
}

export interface BookedMovementEdited {
  stockMovement: IStockMovement
  /** The correction's inventory count, made to say what it says now. */
  countId?: string
}

/**
 * Edit a booked movement. Null when there is no such movement in the organization; a `MovementEditError` when it may
 * not be edited this way; a `StockBookingRefusedError` when a booking refuses (named, as a confirm's is).
 */
export async function editBookedMovement(
  orgId: string, movementId: string, edit: BookedMovementEdit, userId: string, opts: BookedMovementEditOptions = {}, repos?: RepositoryRegistry,
): Promise<BookedMovementEdited | null> {
  const r = repos ?? getRepos()
  const org = await Org.findById(orgId, { 'settings.inventory.allowNegativeStock': 1 }).lean().exec()
  const mayGoNegative = org?.settings?.inventory?.allowNegativeStock === true
  if (!opts.forDocument) await finishReleaseOf(orgId, movementId, userId)

  const done = await inTransaction(async (session) => {
    const original = await r.stockMovements.findOne({ id: movementId, orgId }, { session })
    if (!original) return null
    const movementNumber = original.movementNumber
    const refused = await refusalOf(orgId, original, r, session, opts.forDocument)
    if (refused) throw refused
    if (edit.revision !== undefined && (original.revision ?? 0) !== Number(edit.revision)) {
      throw new MovementEditError(409, 'movement_changed', `${movementNumber} was changed since it was opened: open it again`, { movementNumber })
    }

    // The sides as the page shows them: an external one is kept apart on a completed movement.
    const bookedFrom = original.fromWarehouseId ?? original.externalFromWarehouseId
    const bookedTo = original.toWarehouseId ?? original.externalToWarehouseId
    const from = edit.fromWarehouseId === undefined ? bookedFrom : (edit.fromWarehouseId || undefined)
    const to = edit.toWarehouseId === undefined ? bookedTo : (edit.toWarehouseId || undefined)
    const sidesChanged = idText(from) !== idText(bookedFrom) || idText(to) !== idText(bookedTo)

    const lines = (edit.lines ?? original.lines).map(l => lineOf(l, !!opts.forDocument))
    if (!lines.length) {
      throw new MovementEditError(422, 'edit_no_lines', `${movementNumber} would move nothing: revert it instead`, { movementNumber })
    }
    // The form sends no batch, expiry or serial numbers: a line keeps its article's, as the movement has them.
    const had = new Map<string, IStockMovementLine>()
    for (const l of original.lines) if (!had.has(String(l.productId))) had.set(String(l.productId), l)
    for (const l of lines) {
      const was = had.get(String(l.productId))
      if (!was) continue
      if (!l.batchNumber && was.batchNumber) l.batchNumber = was.batchNumber
      if (!l.expiryDate && was.expiryDate) l.expiryDate = was.expiryDate
      if (!l.serialNumbers?.length && was.serialNumbers?.length) l.serialNumbers = was.serialNumbers
    }
    // #1826: goods a line below zero brought back keep what they came back at, else every save would ask again what they cost.
    if (original.type === 'dispatch') {
      for (const l of lines) {
        const was = l.quantity < 0 && !lines.some(o => o.quantity > 0 && String(o.productId) === String(l.productId))
          ? original.lines.find(o => o.quantity < 0 && String(o.productId) === String(l.productId) && saysItsReturn(o)) : undefined
        if (was) Object.assign(l, { resolvedUnitCost: was.resolvedUnitCost, costingMethod: was.costingMethod })
      }
    }
    if (opts.keepCosts) {
      const type = original.type
      const booked = { type, fromWarehouseId: bookedFrom, toWarehouseId: bookedTo, ...await movementExternalSides(orgId, { fromWarehouseId: bookedFrom, toWarehouseId: bookedTo }) }
      const sides = { type, fromWarehouseId: from, toWarehouseId: to, ...await movementExternalSides(orgId, { fromWarehouseId: from, toWarehouseId: to }) }
      const found = await costsOfLines(orgId, userId, edit.lines ?? lines, sides, { ...booked, lines: original.lines }, session)
      if ('unknown' in found) {
        const { code, message, ...named } = await costUnknown(orgId, found.unknown)
        throw new MovementEditError(422, code, message, { movementNumber, ...named })
      }
      for (const [at, l] of lines.entries()) {
        l.unitCost = found.costs[at]
        l.totalCost = round2(Number(l.quantity) * l.unitCost)
      }
    }
    const linesChanged = opts.recost === true || lineKey(lines) !== lineKey(original.lines.map(cleanLine))
    const restock = sidesChanged || linesChanged
    // #1841: a document asks before its own edit is written (`document-stock#editBelowZero`).
    if (restock && !opts.takeBelowZero && !opts.forDocument) {
      const below = await belowZeroQuestion(orgId, movementComingIn({ fromWarehouseId: from, toWarehouseId: to, lines }), { known: movementComingIn({ fromWarehouseId: bookedFrom, toWarehouseId: bookedTo, lines: original.lines }), showsPrices: !opts.keepCosts })
      if (below) throw new MovementEditError(409, below.code, below.message, { movementNumber, belowZero: below.belowZero })
    }

    // #1841: what the books hold of received goods follows the edit, or the edit is refused before anything is booked.
    const found = restock || edit.date ? await receiptBooksOf(orgId, edit.date ? { ...original, date: new Date(edit.date) } : original, session) : null
    if (found && 'refusal' in found && restock) throw new MovementEditError(409, found.refusal.code, found.refusal.message, found.refusal.params)
    // Its entry stands on its day, whether a difference could be booked or not; goods without one may move.
    if (found && ('refusal' in found || found.entry || found.owed) && edit.date) {
      const zone = await orgTimeZone(orgId), day = localDayOf(original.date, zone)
      if (localDayOf(new Date(edit.date), zone) !== day) {
        throw new MovementEditError(409, 'edit_entry_day', `${movementNumber} has its journal entry of ${day}: its date stays. To receive it on another day, revert it.`, { movementNumber, day })
      }
    }
    const books = found && !('refusal' in found) ? found : null

    if (original.inventoryCountId && sidesChanged) {
      const count: any = await InventoryCount.findOne({ _id: original.inventoryCountId, orgId }, { countNumber: 1 }, { session }).lean().exec()
      const countNumber = String(count?.countNumber ?? '')
      throw new MovementEditError(422, 'edit_count_warehouse', `${movementNumber} came with inventory count ${countNumber}: its warehouse stays as it is`, { movementNumber, countNumber })
    }

    let booked: Awaited<ReturnType<typeof bookLines>> | null = null
    let before = new Map<string, number>()
    let shelfMoved = 0
    if (restock) {
      const productIds = [...new Set([...original.lines, ...lines].map(l => String(l.productId)))]
      // Layers would have to be put back one by one, at their own costs: only the average is (all organizations are WAC).
      const costing = await costingOfArticles(orgId, productIds, r, { session })
      const layered = productIds.find(id => (costing.get(id)?.method ?? 'wac') !== 'wac')
      if (layered) {
        const method = String(costing.get(layered)?.method ?? '')
        throw new MovementEditError(422, 'edit_layered_costing', `${movementNumber}: an article in it is costed ${method}, and only an average cost is put back`, { movementNumber, ...await nameOfArticle(orgId, layered), method })
      }

      const warehouseIds = [...new Set([original.fromWarehouseId, original.toWarehouseId, from, to].filter(Boolean).map(String))]
      before = await levelsOf(orgId, warehouseIds, productIds, session)
      const worth = books ? await shelfWorth(orgId, warehouseIds, productIds, session) : 0

      // The old lines back: what `bookLines` booked, inverted. The warehouses whose stock they moved swap sides and the
      // lines go back at the costs they moved at (`mirrorLines`, `reversalOf` set for `restoreAverage`). For a movement
      // that fits its type this is the revert's mirror; one that does not (historic, FR-22.31b) is undone as it was
      // booked, never as its type says. No document is made.
      const taken = await averagesAround(orgId, original, () => true, session)
      const base = { id: original.id, orgId, movementNumber, date: original.date }
      const inverse: ReversalShape = {
        type: original.type, negate: false,
        ...(original.toWarehouseId ? { fromWarehouseId: String(original.toWarehouseId) } : {}),
        ...(original.fromWarehouseId ? { toWarehouseId: String(original.fromWarehouseId) } : {}),
      }
      if (inverse.fromWarehouseId || inverse.toWarehouseId) {
        await bookLines({
          ...base, type: original.type, fromWarehouseId: inverse.fromWarehouseId, toWarehouseId: inverse.toWarehouseId,
          lines: atTheAverage(await mirrorLines(orgId, original, inverse, session), original, taken), reversalOf: String(original.id),
        } as IStockMovement, r, undefined, session)
      }
      // The new lines, as a confirm books them.
      booked = await bookLines({
        ...base, type: original.type, date: edit.date ? new Date(edit.date) : original.date,
        fromWarehouseId: from ? String(from) : undefined, toWarehouseId: to ? String(to) : undefined, lines,
      } as IStockMovement, r, { keepsLevel: from ? false : opts.forDocument ? true : original.type === 'receipt' ? 'byHand' : false }, session)
      // #1822: as if the goods had come in so from the start.
      if (!sidesChanged) {
        booked.lines = keepFound(booked.lines, original)
        await taken.settle({ lines: booked.lines })
      }
      if (books) shelfMoved = await shelfWorth(orgId, warehouseIds, productIds, session) - worth

      if (!mayGoNegative) {
        const after = await levelsOf(orgId, warehouseIds, productIds, session)
        for (const [key, quantity] of after) {
          const held = before.get(key) ?? 0
          if (!(quantity < -1e-9 && quantity < held - 1e-9)) continue
          const [warehouseId, productId] = key.split('|')
          const wh = await Warehouse.findOne({ _id: warehouseId, orgId }, { name: 1 }).lean().exec()
          const named = await nameOfArticle(orgId, productId)
          const available = fmtQty(held)
          const needed = fmtQty(held - quantity)
          throw new MovementEditError(422, 'edit_short_stock', `„${named.product}“ (${named.sku}): ${String(wh?.name ?? 'the warehouse')} holds ${available}, and the edit takes ${needed} away. Nothing was changed.`, { movementNumber, ...named, warehouse: String(wh?.name ?? ''), available, needed })
        }
      }
    }

    const set: Partial<IStockMovement> = { revision: (original.revision ?? 0) + 1, editedAt: new Date(), editedBy: userId }
    // What the edit clears, and the side a booking now names elsewhere: removed, never written as null.
    const unset: string[] = []
    if (edit.date) set.date = new Date(edit.date)
    if (edit.contactId) set.contactId = edit.contactId
    else if (edit.contactId === null || edit.contactId === '') unset.push('contactId')
    if (edit.reference !== undefined) set.reference = edit.reference
    if (edit.notes !== undefined) set.notes = edit.notes
    // A role that sees no costs sends no total either (the page shows none): it is what the lines it kept say.
    const total = opts.keepCosts || edit.totalAmount === undefined ? round2(lines.reduce((s, l) => s + Number(l.totalCost), 0)) : edit.totalAmount
    // Its articles' prices are taken again (owner, 2026-12-10), in this write: booked again, as that booking read them.
    const kept = booked ? booked.lines : original.lines
    const taken = pricesAtEdit(original, kept, booked ? booked.prices : await articlePrices(orgId, kept.map(l => l.productId), { session, repos: r }))
    if (taken.changed) {
      set.lines = taken.lines
      set.pricesAt = new Date()
      set.pricesFrom = 'edit'
    }
    if (booked) {
      set.lines = taken.lines
      set.totalAmount = total
      // Completed, the stock fields name only what moved: an external side is kept apart (`bookMovement`).
      const side = (stock: 'fromWarehouseId' | 'toWarehouseId', apart: 'externalFromWarehouseId' | 'externalToWarehouseId', id: unknown, external: boolean) => {
        if (!id) {
          unset.push(stock, apart)
          return
        }
        set[external ? apart : stock] = String(id)
        unset.push(external ? stock : apart)
      }
      side('fromWarehouseId', 'externalFromWarehouseId', from, booked.fromExternal)
      side('toWarehouseId', 'externalToWarehouseId', to, booked.toExternal)
    } else if (edit.totalAmount !== undefined && !opts.keepCosts) {
      set.totalAmount = edit.totalAmount
    }
    // ⚠ The version it read: a revert or another edit since then (each claims the same way) wins, and this one is told.
    // So does a bill or an invoice made from it since: its lines are these.
    const saved = await r.stockMovements.updateInOrg(
      movementId, orgId, set,
      { status: 'completed', reversedBy: { $exists: false }, revision: original.revision ?? { $exists: false }, ...claimedAsRead(original) },
      { session, unset },
    )
    if (!saved) throw new MovementEditError(409, 'movement_changed', `${movementNumber} was changed a moment ago: open it again`, { movementNumber })

    const countId = booked && original.inventoryCountId ? await followCount(orgId, original, lines, before, session) : null
    const entered = booked && books ? await bookCorrection(orgId, books, original, saved, shelfMoved, userId, session) : null
    const owes = !!booked && !opts.forDocument && await owesEntryNow(orgId, original, session)
    return { original, saved, countId, entered, owes, repriced: taken.changed ? taken.repriced : null }
  })
  if (!done) return null

  const { original, saved, countId, entered, owes, repriced } = done
  entered?.()
  if (owes) await settlePosting(orgId, { event: 'stock.movement.confirmed', movementId, movementType: saved.type })
  // Prices taken again: when and on what, before and after, and how many lines changed (never the figures).
  const prices = repriced === null ? [] : priceTakeChanges(original, saved, repriced)
  createAuditEntry({
    orgId, userId, action: 'update', module: 'warehouse', entityType: 'stock_movement',
    entityId: String(saved.id), entityName: saved.movementNumber, changes: [...await changesOf(orgId, original, saved), ...prices],
  })
  if (countId) {
    createAuditEntry({ orgId, userId, action: 'update', module: 'warehouse', entityType: 'inventory_count', entityId: countId, correlationId: String(saved.id) })
  }
  return { stockMovement: saved, ...(countId ? { countId } : {}) }
}
