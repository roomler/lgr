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
 * - **Its key** is `corrected:<the entry's id>:<the movement's revision>`, a link too (`accounting.service#reversalsOf`): voided or
 *   deleted, the entry takes its corrections with it.
 * - **No entry to correct**: goods that came in at 0 get their own now, for what they are worth. So do goods whose DRAFT was
 *   deleted by hand, as a draft again: the difference alone would be of something the books do not hold (10 at 30.00, the draft
 *   deleted, corrected to 3.00: -270.00 for good, beside a shelf of 30.00). #1885: ONCE, held as `made_again`, so the journal's
 *   banner says why it is there and what a second delete does: the goods stay out of the books for good (`out`).
 * - **Goods the books never took are not touched**: no stock accounts, received before there were any, or an entry voided by hand.
 * - ⚠ **The entry is read in the correction's transaction and written to in it** (`bookCorrection`): one voided, deleted, posted
 *   or edited by hand meanwhile makes the edit run again, on what it is then. Only read, the correction was left alone.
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
import { postingKeyOf, postingSettingsOf, type PostingSettings } from './posting-rules.js'

const cents = (n: number) => Math.round((n + (n < 0 ? -1 : 1) * 1e-9) * 100) / 100 || 0

export interface StockEntryRefusal {
  code: 'edit_entry_closed' | 'edit_entry_accounts'
  message: string
  params: Record<string, unknown>
}

/** What the books hold of a receipt's goods, and how a correction of them is booked. */
export interface ReceiptBooks {
  /** Its stock entry; none where it came in at nothing, where its posting is still owed, or where its draft was deleted. */
  entry: IJournalEntry | null
  owed: boolean
  /** Its draft was deleted by hand, once: it comes back. */
  deleted: boolean
  /** Its posting ran and the books hold nothing of the goods: no entry, only what the shelf did not take is kept. */
  out?: boolean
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
  const inIt = session ? { session } : undefined
  const { inventory: settings, accounting } = await postingSettingsOf(orgId)
  const byLink = movement.journalEntryId ? await r.journalEntries.findByIdInOrg(String(movement.journalEntryId), orgId, inIt) : null
  const entry = byLink ?? await r.journalEntries.findOne({ orgId, postingKey }, inIt)
  if (entry?.status === 'voided') return null
  const job = entry ? null : await PostingJob.findOne({ orgId, postingKey }, { state: 1, journalEntryId: 1 }, inIt ?? {}).lean().exec()
  const owed = !!job && job.state !== 'done'
  // Named by its movement, and not there: a draft deleted by hand (only a draft can be). Named by its job alone: deleted twice
  // (`deleteDraftEntry`), and out for good, at 0 and back at a price too.
  const deleted = !entry && !owed && !!movement.journalEntryId
  const set = stockAccountsOf(settings)
  const own = new Date(entry?.date ?? movement.date ?? new Date())
  if (!entry && !owed && !deleted) {
    // Its posting ran and made none: it came in at nothing, or before there were accounts, and then it is in no book.
    if (!job) return null
    if (job.journalEntryId || Math.abs(linesWorth(movement) + await correctedBeyond(orgId, String(movement.id), session)) >= 0.005) {
      return set && { entry: null, owed, deleted, out: true, accounts: set, date: own, status: 'draft' }
    }
  }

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

  const books = { entry, owed, deleted, accounts, ...(accounting?.defaultSaleJournalId ? { journalId: String(accounting.defaultSaleJournalId) } : {}) }
  const status = entry?.status ?? (settings?.autoPostJournalEntries && !deleted ? 'posted' : 'draft')
  if (status !== 'posted' || !(await closedPeriodReason(orgId, own, r))) return { ...books, date: own, status }
  // An owed entry goes into its closed period as a draft that waits (`heldIfClosed`), and its correction with it.
  if (books.owed) return { ...books, date: own, status: 'draft' }
  const today = new Date()
  if (!(await closedPeriodReason(orgId, today, r))) return { ...books, date: today, status }
  // Goods that had none get their own, like every receipt: in closed books it waits as a draft (`heldIfClosed`).
  if (!entry) return { ...books, date: own, status }
  const day = localDayOf(own, await orgTimeZone(orgId))
  return { refusal: { code: 'edit_entry_closed', params: { movementNumber, day }, message: `${movementNumber} has its journal entry of ${day}. The books of that day and of today are closed, so the difference cannot be booked: open one of the two periods first. Nothing was changed.` } }
}

/** The accounts a stock entry is booked on, null where the organization has none. */
export const stockAccountsOf = (settings: PostingSettings['inventory']): ReceiptBooks['accounts'] | null =>
  settings?.defaultInventoryAccountId && settings.defaultCOGSAccountId
    ? { inventory: String(settings.defaultInventoryAccountId), other: String(settings.defaultCOGSAccountId) } : null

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
  const made: IJournalEntry[] = []
  // ⚠ #1885: each entry made here has its line in the audit log, the owed one and the one beside a correction of nothing too.
  const audit = () => {
    for (const e of made) {
      createAuditEntry({
        orgId, actor: systemActor('stock.movement.confirmed'), action: 'auto_create', module: 'accounting', entityType: 'journal_entry',
        entityId: e.id, entityName: e.entryNumber, correlationId: generateCorrelationId(),
        changes: [{ field: 'source', oldValue: null, newValue: `movement:${was.movementNumber}` }],
      })
    }
  }
  if (books.owed) {
    // Still owed: made here for the goods as they came in. Its job, run later, would value them as they are now.
    entry = await createMovementValuationEntry(orgId, was, was.lines, was.date || new Date(), r, { postingKey, session })
    if (entry) made.push(entry)
    await PostingJob.updateOne({ orgId, postingKey }, { $set: { state: 'done', doneAt: new Date(), ...(entry ? { journalEntryId: entry.id } : {}) }, $unset: { lastError: 1 } }, { session }).exec()
  }
  const said = linesWorth(now) - linesWorth(was)
  const moved = shelfMoved + lostBelowZero(now) - lostBelowZero(was)
  // What the shelf did not take of what the lines say (sold since): kept, for the entry that takes the goods back.
  const beyond = Math.abs(moved - said) < 0.005 ? 0 : cents(moved - said)
  if (beyond) await StockMovement.updateOne({ _id: was.id, orgId }, { $inc: { correctedBeyond: beyond } }, { session }).exec()
  if (books.out) return null
  // Beside an entry, what the correction changed; without one, all the goods are worth to the books now.
  const amount = entry || books.owed
    ? cents(cents(linesWorth(now)) - cents(linesWorth(was)) + beyond)
    : cents(cents(linesWorth(now)) + await correctedBeyond(orgId, String(was.id), session))
  if (!amount) return audit
  // ⚠ Written to, so that a void, a delete or a post of it by hand meets this transaction, and one of the two runs again.
  if (entry && !(await r.journalEntries.updateInOrg(entry.id, orgId, { updatedAt: new Date() }, { status: entry.status }, { session }))) {
    throw new Error(`${entry.entryNumber} was changed a moment ago: open ${was.movementNumber} again. Nothing was changed.`)
  }
  const its = await createMovementCorrectionEntry(orgId, {
    movement: was, entry, amount, accounts: books.accounts, date: books.date, status: entry?.status ?? books.status, journalId: books.journalId, createdBy: userId, madeAgain: books.deleted,
  }, r, { postingKey: entry ? `${CORRECTED}${entry.id}:${now.revision}` : postingKey, session })
  if (!entry) await PostingJob.updateOne({ orgId, postingKey }, { $set: { journalEntryId: its.id } }, { session }).exec()
  made.push(its)
  return audit
}

/** The entries that correct this one, in the order they were made; one voided by hand is out of the books. */
export async function correctionsOf(orgId: string, entryId: string): Promise<IJournalEntry[]> {
  const found = await getRepos().journalEntries.findMany({ orgId, ...correctionsFor(entryId) } as never, { createdAt: 1 })
  return found.filter(e => e.status !== 'voided')
}

/** What the shelf did not take of this movement's corrections (`bookCorrection`): in no answer, it is a cost. */
export async function correctedBeyond(orgId: string, movementId: string, session?: ClientSession): Promise<number> {
  const m = await StockMovement.findOne({ _id: movementId, orgId }, { correctedBeyond: 1 }, session ? { session } : {}).lean<{ correctedBeyond?: number }>().exec()
  return Number(m?.correctedBeyond) || 0
}
