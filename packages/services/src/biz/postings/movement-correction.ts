/**
 * #1841: received goods whose cost or quantity is corrected after their stock entry was made: an entry for the difference, in
 * the correction's own transaction, so that the stock account and the shelf move by the same. One rule for a bill and for a
 * receipt typed by hand (`movement-edit.service`); the entry that stood before stays as it was posted.
 *
 * - **How much.** What the correction did to the value of the shelf, never the new amount less the entry's: a movement whose
 *   entry and shelf stood apart before this stays so, by as much. The part sold since went into the cost of its sale at the
 *   average of its time, and no sale is costed again: with all of it sold the shelf does not move, and there is no entry.
 *   ⚠ Goods that came onto a level below zero lost there what the level was short of (`warehouse.service#moveLevel`), and
 *   their account kept it: the difference says that too (`lostBelowZero`), as if they had come in so from the start.
 * - **When.** On the day of the entry it corrects; that day's books closed, today. Both closed: refused before anything is
 *   written (`StockEntryRefusal`), unless the entry waits as a draft itself: then so does this one, on the same day.
 * - **Its key** is `corrected:<the entry's id>:<the movement's revision>`, by the movement's id where goods at 0 had no entry.
 *   The first is a link too (`accounting.service#reversalsOf`): voided or deleted, the entry takes its corrections with it.
 * - **Goods the books never took are not touched**: no stock accounts, received before there were any, or an entry voided by hand.
 */
import type { IJournalEntry, IStockMovement } from 'dal/entities'
import type { ClientSession } from 'mongoose'
import { PostingJob, StockLevel, StockMovement } from 'db/models'
import { getRepos } from '../../context.js'
import { closedPeriodReason, CORRECTED, correctionsFor } from '../accounting.service.js'
import { createAuditEntry, generateCorrelationId, systemActor } from '../audit-log.service.js'
import { createMovementCorrectionEntry, createMovementValuationEntry } from '../auto-journal.service.js'
import { linesWorth, lostBelowZero } from '../average-history.js'
import { localDayOf } from '../local-day.js'
import { orgTimeZone } from '../org-day.js'
import { postingKeyOf, postingSettingsOf } from './posting-rules.js'

const cents = (n: number) => Math.round((n + (n < 0 ? -1 : 1) * 1e-9) * 100) / 100 || 0

export interface StockEntryRefusal {
  code: 'edit_entry_closed' | 'edit_entry_accounts'
  message: string
  params: Record<string, unknown>
}

/** What the books hold of a receipt's goods, and how a correction of them is booked. */
export interface ReceiptBooks {
  /** Its stock entry; none where it came in at nothing, or where its posting is still owed. */
  entry: IJournalEntry | null
  owed: boolean
  accounts: { inventory: string; other: string }
  journalId?: string
  /** The day the difference is booked on. */
  date: Date
  status: IJournalEntry['status']
}

/**
 * What the books hold of this movement's goods, null where they never took them, or why a correction could not be booked.
 */
export async function receiptBooksOf(orgId: string, movement: IStockMovement, session?: ClientSession): Promise<ReceiptBooks | { refusal: StockEntryRefusal } | null> {
  if (movement.type !== 'receipt') return null
  const r = getRepos()
  const postingKey = postingKeyOf({ event: 'stock.movement.confirmed', movementId: String(movement.id) })
  const [byLink, { inventory: settings, accounting }] = await Promise.all([
    movement.journalEntryId ? r.journalEntries.findByIdInOrg(String(movement.journalEntryId), orgId) : null,
    postingSettingsOf(orgId),
  ])
  const entry = byLink ?? await r.journalEntries.findOne({ orgId, postingKey }, session ? { session } : undefined)
  if (entry?.status === 'voided') return null
  const job = entry ? null : await PostingJob.findOne({ orgId, postingKey }, { state: 1 }, session ? { session } : {}).lean().exec()
  if (!entry && !job) return null

  const set = settings?.defaultInventoryAccountId && settings.defaultCOGSAccountId
    ? { inventory: String(settings.defaultInventoryAccountId), other: String(settings.defaultCOGSAccountId) } : null
  // Without the accounts an owed posting makes no entry either (`postMovementValuation`).
  if (!entry && !set) return null
  const movementNumber = movement.movementNumber
  // Where the entry put the goods, whatever the settings say since. Rewritten by hand to more lines, it does not say which.
  let accounts = set
  if (entry?.lines.length === 2) {
    const at = set && String(entry.lines[1]!.accountId) === set.inventory ? 1 : 0
    accounts = { inventory: String(entry.lines[at]!.accountId), other: String(entry.lines[1 - at]!.accountId) }
  }
  if (!accounts) {
    return { refusal: { code: 'edit_entry_accounts', params: { movementNumber, entryNumber: entry!.entryNumber }, message: `${movementNumber} has its journal entry ${entry!.entryNumber}, and no stock accounts are set to book the difference on: set them in the accounting settings first. Nothing was changed.` } }
  }

  const own = new Date(entry?.date ?? movement.date ?? new Date())
  const books = { entry, owed: !entry && job!.state !== 'done', accounts, ...(accounting?.defaultSaleJournalId ? { journalId: String(accounting.defaultSaleJournalId) } : {}) }
  const status = entry?.status ?? (settings?.autoPostJournalEntries ? 'posted' : 'draft')
  if (status !== 'posted' || !(await closedPeriodReason(orgId, own, r))) return { ...books, date: own, status }
  // An owed entry goes into its closed period as a draft that waits (`heldIfClosed`), and its correction with it.
  if (books.owed) return { ...books, date: own, status: 'draft' }
  const today = new Date()
  if (!(await closedPeriodReason(orgId, today, r))) return { ...books, date: today, status }
  const day = localDayOf(own, await orgTimeZone(orgId))
  return { refusal: { code: 'edit_entry_closed', params: { movementNumber, day }, message: `${movementNumber} has its journal entry of ${day}. The books of that day and of today are closed, so the difference cannot be booked: open one of the two periods first. Nothing was changed.` } }
}

/** What these articles are worth in these warehouses together, as this transaction reads them. */
export async function shelfWorth(orgId: string, warehouseIds: string[], productIds: string[], session: ClientSession): Promise<number> {
  const levels = await StockLevel.find({ orgId, warehouseId: { $in: warehouseIds }, productId: { $in: productIds } }, { quantity: 1, avgCost: 1 }, { session }).lean().exec()
  return levels.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.avgCost) || 0), 0)
}

/**
 * Book the difference a correction made, in its transaction: `was` the movement as it stood, `now` as it is saved,
 * `shelfMoved` what the shelf is worth more since. Returns what to tell the audit log after the commit.
 */
export async function bookCorrection(
  orgId: string, books: ReceiptBooks, was: IStockMovement, now: IStockMovement, shelfMoved: number, userId: string, session: ClientSession,
): Promise<(() => void) | null> {
  const r = getRepos()
  const postingKey = postingKeyOf({ event: 'stock.movement.confirmed', movementId: String(was.id) })
  let { entry } = books
  if (books.owed) {
    // Still owed: made here for the goods as they came in. Its job, run later, would value them as they are now.
    entry = await createMovementValuationEntry(orgId, was, was.lines, was.date || new Date(), r, { postingKey, session })
    await PostingJob.updateOne({ orgId, postingKey }, { $set: { state: 'done', doneAt: new Date(), ...(entry ? { journalEntryId: entry.id } : {}) }, $unset: { lastError: 1 } }, { session }).exec()
  }
  const said = linesWorth(now) - linesWorth(was)
  const moved = shelfMoved + lostBelowZero(now) - lostBelowZero(was)
  // What the shelf did not take of what the lines say (sold since): kept, for the entry that takes the goods back.
  const beyond = Math.abs(moved - said) < 0.005 ? 0 : cents(moved - said)
  if (beyond) await StockMovement.updateOne({ _id: was.id, orgId }, { $inc: { correctedBeyond: beyond } }, { session }).exec()
  const amount = cents(cents(linesWorth(now)) - cents(linesWorth(was)) + beyond)
  if (!amount) return null
  const made = await createMovementCorrectionEntry(orgId, {
    movement: was, entry, amount, accounts: books.accounts, date: books.date, status: entry?.status ?? books.status, journalId: books.journalId, createdBy: userId,
  }, r, { postingKey: `${CORRECTED}${entry?.id ?? was.id}:${now.revision}`, session })
  return () => createAuditEntry({
    orgId, actor: systemActor('stock.movement.confirmed'), action: 'auto_create', module: 'accounting', entityType: 'journal_entry',
    entityId: made.id, entityName: made.entryNumber, correlationId: generateCorrelationId(),
    changes: [{ field: 'source', oldValue: null, newValue: `movement:${was.movementNumber}` }],
  })
}

/** The entries that correct this movement's own, in the order they were made; one voided by hand is out of the books. */
export async function correctionsOf(orgId: string, movementId: string, entryId?: string): Promise<IJournalEntry[]> {
  const found: IJournalEntry[] = []
  for (const id of [movementId, ...(entryId ? [entryId] : [])]) {
    found.push(...await getRepos().journalEntries.findMany({ orgId, ...correctionsFor(id) } as never, { createdAt: 1 }))
  }
  return found.filter(e => e.status !== 'voided')
}

/** What the shelf did not take of this movement's corrections (`bookCorrection`): in no answer, it is a cost. */
export async function correctedBeyond(orgId: string, movementId: string): Promise<number> {
  const m = await StockMovement.findOne({ _id: movementId, orgId }, { correctedBeyond: 1 }).lean<{ correctedBeyond?: number }>().exec()
  return Number(m?.correctedBeyond) || 0
}
