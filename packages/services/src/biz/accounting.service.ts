import type { ClientSession } from 'mongoose'
import { PostingJob } from 'db/models'
import type { Filter, RepositoryRegistry } from 'dal'
import type { IAccount, IFiscalPeriod, IFiscalYear, IJournalEntry } from 'dal/entities'
import { getRepos } from '../context.js'
import { logger } from '../logger/logger.js'
import { fiscalDayOf, fiscalRangeFilter } from '../utils/fiscal-range.js'
import { inTransaction, isDuplicateKey } from './transaction.js'
import { localDayEnd, localDayOf, localDayStart, zoneOrBulgarian } from './local-day.js'
import { openingStart, startsAt } from './accounting-books/opening.js'
import { balanceProblem, baseTotals, draftBounds, settledDifference, settleDraft, settleRounding, settlingLineOf } from './journal-balance.js'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

export function computeFiscalYearRange(date: Date, fiscalYearStart: number) {
  const month = date.getMonth() + 1 // 1-based
  const year = date.getFullYear()
  const startYear = month >= fiscalYearStart ? year : year - 1
  const startDate = new Date(startYear, fiscalYearStart - 1, 1)
  const endDate = new Date(startYear + 1, fiscalYearStart - 1, 0) // last day of month before next FY start
  const name = fiscalYearStart === 1 ? `FY ${startYear}` : `FY ${startYear}/${startYear + 1}`
  return { startDate, endDate, name }
}

export function generateMonthlyPeriods(
  fiscalYearId: string,
  orgId: string,
  fyStartDate: Date,
) {
  const periods = []
  for (let i = 0; i < 12; i++) {
    const periodMonth = fyStartDate.getMonth() + i
    const periodYear = fyStartDate.getFullYear() + Math.floor(periodMonth / 12)
    const normalizedMonth = periodMonth % 12
    const startDate = new Date(periodYear, normalizedMonth, 1)
    const endDate = new Date(periodYear, normalizedMonth + 1, 0) // last day of month
    periods.push({
      orgId,
      fiscalYearId,
      name: MONTH_NAMES[normalizedMonth],
      number: i + 1,
      startDate,
      endDate,
      status: 'open',
    })
  }
  return periods
}

/**
 * The org's day of `at` (#1452), at noon of it on the server's clock: a fiscal period's dates are midnights, on the
 * server's clock or typed in as UTC (`fiscal-range.ts`), and noon is inside the day either way. An entry's date is not always a calendar date: an invoice's entry takes its `issueDate`, a till sale's the moment it
 * was rung, a payment's its time, a session's close `new Date()` (`auto-journal.service.ts`). Read on the server's
 * clock (UTC), an entry of 00:20 on 1 January in Sofia (22:20 UTC on the 31st) went into December's period.
 */
function orgDayOnServerClock(at: Date, timeZone: string): Date {
  const [y, m, d] = localDayOf(at, timeZone).split('-').map(Number)
  return new Date(y, m - 1, d, 12)
}

export async function ensureFiscalPeriod(orgId: string, at: Date, repos?: RepositoryRegistry): Promise<string> {
  const r = repos ?? getRepos()

  // 0. The period of the org's month, never the server's (#1452).
  const org = await r.orgs.findById(orgId)
  const date = orgDayOnServerClock(at, zoneOrBulgarian(org?.settings?.timezone))

  // 1. Check if a fiscal period already exists for this date
  const existing = await r.fiscalPeriods.findOne({ orgId, ...fiscalRangeFilter(date) } as any)
  if (existing) return existing.id

  // 2. Look up org's fiscalYearStart setting
  if (!org) throw new Error(`Org ${orgId} not found`)
  const fiscalYearStart = (org as any).settings?.fiscalYearStart || 1

  // 3. Compute fiscal year boundaries
  const { startDate, endDate, name } = computeFiscalYearRange(date, fiscalYearStart)

  // 4. Find or create fiscal year
  const fiscalYear = await fiscalYearFor(r, orgId, date, { startDate, endDate, name })

  // 5. Its 12 monthly periods. ⚠ A new org's first bookings come at once (a sale posts its invoice, its stock
  // movement and its payment side by side), and each found no period in step 1. Until 2026-11-25 each inserted all
  // twelve: all but one met E11000 on the periods' unique index, and the payment's entry waited for the postings
  // drain. Now each period is made by whoever reaches it first and the others land on it; one a stopped run never
  // made is made now.
  for (const period of generateMonthlyPeriods(fiscalYear.id, orgId, startDate)) {
    await r.fiscalPeriods.create(period as any).catch(madeMeanwhile)
  }

  // 6. The year's period that holds the date, whoever made it
  const matching = await r.fiscalPeriods.findOne({ orgId, fiscalYearId: fiscalYear.id, ...fiscalRangeFilter(date) })
  if (!matching) throw new Error(`Failed to find matching period for date ${date.toISOString()}`)
  return matching.id
}

/** A duplicate key: another booking made the row a moment ago, and that row is the one. Anything else is thrown. */
function madeMeanwhile(e: unknown): null {
  if (isDuplicateKey(e)) return null
  throw e
}

/**
 * The fiscal year that holds `date`. A year typed in by hand may not carry the computed timestamps (its form sends UTC
 * midnights, this computes the server's): one that holds the date and has no periods yet is the one. A second year
 * over the same dates is refused by the unique start, or overlaps it: when the start is refused, the year that holds
 * it was made a moment ago by another booking, and is the one.
 */
async function fiscalYearFor(
  r: RepositoryRegistry, orgId: string, date: Date, computed: { startDate: Date; endDate: Date; name: string },
): Promise<IFiscalYear> {
  const { startDate, endDate, name } = computed
  const exact = await r.fiscalYears.findOne({ orgId, startDate, endDate } as any)
  if (exact) return exact
  const typed = await r.fiscalYears.findOne({ orgId, ...fiscalRangeFilter(date) } as any)
  if (typed && !(await r.fiscalPeriods.findOne({ orgId, fiscalYearId: typed.id } as any))) return typed
  const made = await r.fiscalYears.create({ orgId, name, startDate, endDate, status: 'open' } as any).catch(madeMeanwhile)
  if (made) return made
  const theirs = await r.fiscalYears.findOne({ orgId, startDate })
  if (!theirs) throw new Error(`Failed to find the fiscal year starting ${startDate.toISOString()}`)
  return theirs
}

/** The entry is not in a state to do this, or names what it cannot: a person can be told why. */
export class JournalEntryRefusedError extends Error {}

/** The entry's debits and credits differ (#1535). */
export class EntryUnbalancedError extends JournalEntryRefusedError {
  readonly code = 'entry_unbalanced'
}

/** The entry would be posted into a fiscal period or year that is closed or locked (#1459). */
export class PeriodClosedError extends JournalEntryRefusedError {
  readonly code = 'period_closed'
}

/**
 * The reversal of a held entry is held until its original is posted (#1459, `auto-journal.service.ts#createReversalEntry`):
 * posted first, it would undo in the books what is not in them yet.
 */
export class OriginalHeldError extends JournalEntryRefusedError {
  readonly code = 'original_held'
}

/**
 * The reversal of a held entry is dated before its original (#1465): the original, a draft, was dated again after it.
 * Posted so, the books would hold an undoing before what it undoes, and a period between the two would show neither.
 */
export class ReversalBeforeOriginalError extends JournalEntryRefusedError {
  readonly code = 'reversal_before_original'
}

/**
 * #1467 mend: a reversal never stands without its original, nor stands alone where its original is posted. A reversal
 * is not deleted while its original stands (posted after it, or goes with it), nor voided on its own while its original
 * is posted (voiding the original takes it with it). Deleted or voided alone, the original stood undone by nothing.
 */
export class ReversalFollowsOriginalError extends JournalEntryRefusedError {
  readonly code = 'reversal_follows_original'
}

/**
 * #1467 mend: a draft is not deleted while a reversal of it stands posted (made before #1467's order check, or posted by
 * hand before it). Deleted, its reversal would undo in the books what is in none (a receipt's inventory reverted, −10).
 */
export class ReversalStandsError extends JournalEntryRefusedError {
  readonly code = 'reversal_stands'
}

/**
 * The posting key of the reversal that undoes a withdrawn payment's entry in a closed period, before the entry's id
 * (`retired:<id>`, `cash-settlement.service.ts#retireJournalEntry`).
 */
export const RETIRED = 'retired:'

/**
 * #1841: the posting key of an entry that corrects a receipt's stock entry, before the entry's id and the movement's revision
 * (`postings/movement-correction.ts`).
 */
export const CORRECTED = 'corrected:'

/**
 * #1467: the reversals of an entry, by each link a reversal carries: `reverses` (#1467, on every reversal
 * `createReversalEntry` makes), `heldBack.originalId` (one held for a held original before #1467) and the key of a
 * withdrawn payment's (`retired:<id>`). Each branch names the org, so each reads its own index. #1841: and the entries that
 * correct it, which go the way it goes too. ⚠ They are not told by `reversedIdOf`: each stands in the books beside it.
 */
const reversalsOf = (orgId: string, originalId: string): Filter<IJournalEntry> => ({
  $or: [{ orgId, reverses: originalId }, { orgId, 'heldBack.originalId': originalId }, { orgId, postingKey: `${RETIRED}${originalId}` },
    { orgId, ...correctionsFor(originalId) }],
} as Filter<IJournalEntry>)
/** The entries that correct this one. */
export const correctionsFor = (id: string): Record<string, unknown> => ({ postingKey: { $regex: `^${CORRECTED}${id}:` } })
const corrects = (entry: Pick<IJournalEntry, 'postingKey'>): boolean => String(entry.postingKey ?? '').startsWith(CORRECTED)
/** The id of the entry this one corrects, or undefined when it is no correction. */
const correctedIdOf = (entry: Pick<IJournalEntry, 'postingKey'>): string | undefined => corrects(entry) ? entry.postingKey!.slice(CORRECTED.length).split(':')[0] : undefined
/**
 * #1465: the reversals held for an entry, which go the way it goes (#1467: of either kind, `original_held` or a withdrawn
 * payment's held `period_closed`). A draft deleted or voided, or an entry voided, is out of the books for good, and its
 * reversal, posted, would undo what is in none: it was refused for ever, and listed on the journal's banner for ever.
 */
const heldFor = (orgId: string, originalId: string): Filter<IJournalEntry> => ({ orgId, status: 'draft', ...reversalsOf(orgId, originalId) })
/** What a void writes. */
const VOIDED: Partial<IJournalEntry> = { status: 'voided' }

/** The id of the entry a reversal reverses, by whichever link it carries (`reversalsOf`), or undefined when it is none. */
export function reversedIdOf(entry: Pick<IJournalEntry, 'reverses' | 'heldBack' | 'postingKey'>): string | undefined {
  const key = String(entry.postingKey ?? '')
  // #1841: a correction held with its entry names it as a held reversal does, and is none.
  if (corrects(entry)) return undefined
  const id = entry.reverses ?? entry.heldBack?.originalId ?? (key.startsWith(RETIRED) ? key.slice(RETIRED.length) : undefined)
  return id ? String(id) : undefined
}

/** The entry a reversal reverses (`reversedIdOf`), or null when it is none. */
async function originalOf(entry: IJournalEntry, r: RepositoryRegistry, session?: ClientSession): Promise<IJournalEntry | null> {
  const id = reversedIdOf(entry)
  return id ? r.journalEntries.findByIdInOrg(id, entry.orgId, session ? { session } : undefined) : null
}

/** A posted entry's balances taken back, in the session. */
async function unpostBalancesIn(entry: IJournalEntry, session: ClientSession, r: RepositoryRegistry): Promise<void> {
  const effects = balanceEffects(entry, await accountsOf(entry, r))
  await r.accounts.adjustBalances(entry.orgId, Object.fromEntries(Object.entries(effects).map(([id, amount]) => [id, -amount])), { session })
}

/**
 * #1465, #1467 mend: an entry's reversals go with it, inside the caller's transaction, whatever state they are in: a
 * draft, held or not, is voided; a posted one is voided too, its balances with it, when its period is open, and the whole
 * void is refused when it is closed (`PeriodClosedError`, naming both): the books hold the two or neither. Returns the
 * posted ones voided.
 */
async function reversalsGoWithIn(entry: IJournalEntry, session: ClientSession, r: RepositoryRegistry): Promise<IJournalEntry[]> {
  // #1841: an entry that corrects this one may be undone by a reversal of its own, which goes with it.
  const corrections = await r.journalEntries.findMany({ orgId: entry.orgId, status: { $ne: 'voided' }, ...correctionsFor(entry.id) } as Filter<IJournalEntry>, undefined, { session })
  await r.journalEntries.updateMany(heldFor(entry.orgId, entry.id), VOIDED, { session })
  const posted = await r.journalEntries.findMany({ status: 'posted', ...reversalsOf(entry.orgId, entry.id) }, undefined, { session })
  for (const reversal of posted) {
    const closed = await closedPeriodReason(entry.orgId, reversal.date, r)
    if (closed) throw new PeriodClosedError(`${entry.entryNumber} is ${corrects(reversal) ? 'corrected by' : 'undone by its reversal'} ${reversal.entryNumber}, which goes with it, and ${reversal.entryNumber}'s books are closed: ${closed}`)
    const voided = await r.journalEntries.updateInOrg(reversal.id, entry.orgId, VOIDED, { status: 'posted' }, { session })
    if (voided) await unpostBalancesIn(reversal, session, r)
  }
  for (const correction of corrections) posted.push(...await reversalsGoWithIn(correction, session, r))
  return posted
}

/**
 * A draft voided with its reversals (`reversalsGoWithIn`), inside the caller's transaction (#1465, #1467: the write that
 * takes back what it was for, a payment or an invoice's own posting, is in the same one). False when it is no draft (any
 * more).
 */
export async function voidDraftIn(orgId: string, entryId: string, session: ClientSession, r: RepositoryRegistry = getRepos()): Promise<boolean> {
  const voided = await r.journalEntries.updateInOrg(entryId, orgId, VOIDED, { status: 'draft' }, { session })
  if (voided) await reversalsGoWithIn(voided, session, r)
  return !!voided
}

/**
 * #1467 mend: a draft the caller must see gone (an invoice's own issue draft, as it is attached to a cash sale), voided
 * inside its transaction. One voided meanwhile is gone already; one posted meanwhile refuses the whole write: left
 * standing, the books would count the sale twice, its own posting and the cash sale's.
 */
export async function voidDraftOrRefuse(orgId: string, entryId: string, session: ClientSession, r: RepositoryRegistry = getRepos()): Promise<void> {
  if (await voidDraftIn(orgId, entryId, session, r)) return
  const now = await r.journalEntries.findByIdInOrg(entryId, orgId, { session })
  if (now && now.status !== 'voided') {
    throw new JournalEntryRefusedError(`${now.entryNumber} was ${now.status} meanwhile, and is no draft to void: void it in the journal first.`)
  }
}

/** A draft voided with the reversals held for it, in one transaction (#1465). False when it is no draft (any more). */
export async function voidDraftEntry(orgId: string, entryId: string, repos?: RepositoryRegistry): Promise<boolean> {
  return inTransaction(session => voidDraftIn(orgId, entryId, session, repos ?? getRepos()))
}

/**
 * A draft deleted with the reversals held for it, in one transaction (#1465). False when it is no draft (any more).
 * #1467: a reversal itself, held or not, is refused while its original stands (`ReversalFollowsOriginalError`), and so
 * is an original while a reversal of it stands posted (`ReversalStandsError`). #1885: one that came back once after its delete
 * (`made_again`) is named by its posting job alone from then on, made where there is none (a test copy has no jobs): so a
 * correction of its goods makes it no more, whatever they are worth (`postings/movement-correction.ts#receiptBooksOf`).
 */
export async function deleteDraftEntry(orgId: string, entryId: string, repos?: RepositoryRegistry): Promise<boolean> {
  const r = repos ?? getRepos()
  return inTransaction(async session => {
    const entry = await r.journalEntries.findByIdInOrg(entryId, orgId, { session })
    if (entry?.status !== 'draft') return false
    const original = await originalOf(entry, r, session)
    if (original && original.status !== 'voided') {
      throw new ReversalFollowsOriginalError(`This entry reverses ${original.entryNumber}, which stands: it is posted after ${original.entryNumber}, or goes with it when ${original.entryNumber} is voided or deleted, never alone.`)
    }
    const posted = await r.journalEntries.findOne({ status: 'posted', ...reversalsOf(orgId, entryId) }, { session })
    if (posted) {
      if (corrects(posted)) throw new ReversalStandsError(`${entry.entryNumber} is corrected by ${posted.entryNumber}, which is posted: post ${entry.entryNumber} too, or void ${posted.entryNumber} first.`)
      throw new ReversalStandsError(`${entry.entryNumber} is undone by its reversal ${posted.entryNumber}, which is posted: post ${entry.entryNumber}, which ${posted.entryNumber} then undoes, or void ${posted.entryNumber} first.`)
    }
    const corrections = await r.journalEntries.findMany({ orgId, status: 'draft', ...correctionsFor(entryId) } as Filter<IJournalEntry>, undefined, { session })
    const deleted = await r.journalEntries.deleteInOrg(entryId, orgId, { status: 'draft' }, { session })
    if (deleted) for (const id of [entryId, ...corrections.map(c => c.id)]) await r.journalEntries.deleteMany(heldFor(orgId, id), { session })
    if (deleted && entry.heldBack?.code === 'made_again' && entry.sourceId) {
      await r.stockMovements.updateInOrg(String(entry.sourceId), orgId, {}, { journalEntryId: entryId }, { session, unset: ['journalEntryId'] })
      const now = new Date()
      await PostingJob.updateOne({ orgId, postingKey: entry.postingKey }, {
        $set: { journalEntryId: entryId },
        $setOnInsert: { event: 'stock.movement.confirmed', movementId: entry.sourceId, state: 'done', attempts: 0, nextAttemptAt: now, doneAt: now },
      }, { session, upsert: true }).exec()
    }
    return deleted
  })
}

/**
 * Why nothing may be posted, or voided, on `at` (#1459), or null when it may: the fiscal period of its DAY in the org's
 * zone, or the fiscal year of that day, is closed or locked. Only the day is read, never the period an entry carries:
 * the reports read an entry by its day (#1452), and a draft's date can be edited after its period was set.
 *
 * ⚠ Until #1459 only the books import and the shadow sales refused a closed period: a post by hand and every automatic
 * posting went into one, and changed books someone had closed.
 */
export async function closedPeriodReason(orgId: string, at: Date | string, repos?: RepositoryRegistry): Promise<string | null> {
  const r = repos ?? getRepos()
  const org = await r.orgs.findById(orgId)
  const date = orgDayOnServerClock(new Date(at), zoneOrBulgarian(org?.settings?.timezone))
  const period = await r.fiscalPeriods.findOne({ orgId, ...fiscalRangeFilter(date) })
  // A year typed by hand has no periods until a booking makes them (`ensureFiscalPeriod`): a draft made with a period
  // named in its body, dated in such a year, has none for its day, and the year's own dates say it holds the day.
  const year = period
    ? await r.fiscalYears.findByIdInOrg(String(period.fiscalYearId), orgId)
    : await r.fiscalYears.findOne({ orgId, ...fiscalRangeFilter(date) })

  if (year && year.status !== 'open') return `The fiscal year ${year.name} is ${year.status}: nothing is posted into it until it is open again.`
  if (!period || period.status === 'open') return null
  return `The fiscal period ${period.name}${year ? ` of ${year.name}` : ''} is ${period.status}: nothing is posted into it until it is open again.`
}

const round2 = (n: number) => Math.round(n * 100) / 100 || 0

const isDebitNormal = (accountType: string) => ['asset', 'expense'].includes(accountType)

/** The entry's accounts, in its own org: a line can name another org's account, and must not reach it. */
async function accountsOf(entry: IJournalEntry, r: RepositoryRegistry): Promise<Map<string, IAccount>> {
  const ids = [...new Set(entry.lines.map(l => l.accountId))]
  const accounts = await r.accounts.findMany({ orgId: entry.orgId, id: { $in: ids } } as any)
  return new Map(accounts.map(a => [a.id, a]))
}

/**
 * What an entry's lines do to its accounts' balances: ONE amount per account, however many lines
 * name it. A sales document puts a line on the revenue account for every goods group it sold.
 *
 * ⚠ Until FR-25 each line wrote "the balance as loaded before the loop, plus this line", so only
 * the last line on an account counted.
 */
function balanceEffects(entry: IJournalEntry, accounts: Map<string, IAccount>): Record<string, number> {
  const effects: Record<string, number> = {}
  // The cache follows the books, as every statement does: the shadow ledger is in none of them.
  if (entry.ledger === 'shadow') return effects
  for (const line of entry.lines) {
    const account = accounts.get(line.accountId)
    if (!account) continue
    const amount = isDebitNormal(account.type) ? line.baseDebit - line.baseCredit : line.baseCredit - line.baseDebit
    effects[line.accountId] = (effects[line.accountId] ?? 0) + amount
  }
  for (const id of Object.keys(effects)) effects[id] = round2(effects[id])
  return effects
}

/** Whose entries `auto-journal.service.ts` makes. */
const AUTOMATIC = new Set(['invoicing', 'pos', 'warehouse'])

/** The line of an org's entry that takes a cent (`settlingLineOf`), by the org's receivable, payable and VAT accounts. */
export async function settlingLineIn(orgId: string, lines: Parameters<typeof settlingLineOf>[0], repos?: RepositoryRegistry): Promise<number | undefined> {
  const org = await (repos ?? getRepos()).orgs.findById(orgId)
  const kept = (org?.settings as { accounting?: Record<string, unknown> } | undefined)?.accounting
  const accounts = [kept?.defaultReceivableAccountId, kept?.defaultPayableAccountId, kept?.defaultOutputVatAccountId, kept?.defaultInputVatAccountId]
  return settlingLineOf(lines, new Set(accounts.filter(Boolean).map(String)))
}

export async function postJournalEntry(entryId: string, userId: string, repos?: RepositoryRegistry): Promise<IJournalEntry> {
  const r = repos ?? getRepos()
  const entry = await r.journalEntries.findById(entryId)
  if (!entry) throw new Error('Journal entry not found')
  if (entry.status !== 'draft') throw new JournalEntryRefusedError('Only draft entries can be posted')

  // #1535: read from its lines, never its stored totals. An automatic draft made before carries what rounding left
  // (`settleDraft`), and one typed by hand what the conversion did: settled as it is posted. A reversal keeps its lines.
  const reversesOther = !!reversedIdOf(entry)
  const onto = reversesOther ? undefined : await settlingLineIn(entry.orgId, entry.lines, r)
  const lines = reversesOther ? entry.lines : AUTOMATIC.has(entry.sourceModule ?? '') ? settleDraft(entry.lines, onto) : settleRounding(entry.lines, { onto })
  const problem = balanceProblem(lines)
  if (problem) {
    throw new EntryUnbalancedError(`Total debits must equal total credits. ${problem} ${reversesOther
      ? 'It reverses another entry, and its lines are not edited: void that entry, and this one goes with it.'
      : 'Correct its lines, then post it.'}`)
  }
  const settled = lines.some((l, i) => (['debit', 'credit', 'baseDebit', 'baseCredit'] as const).some(f => l[f] !== entry.lines[i]![f]))

  const accounts = await accountsOf(entry, r)
  for (const line of entry.lines) {
    if (!accounts.has(line.accountId)) throw new JournalEntryRefusedError(`Account ${line.accountId} not found`)
  }

  // #1459: never into a closed or locked period or year.
  const closed = await closedPeriodReason(entry.orgId, entry.date, r)
  if (closed) throw new PeriodClosedError(closed)
  // #1459: a reversal held for its original waits until the original is posted. #1467 mend: any reversal, by any link
  // (`reversedIdOf`), held or a plain draft: posted first, it undid in the books what was not in them (a receipt's
  // inventory reverted, then the original deleted: −10). #1841: and a correction, which changes what is not in them yet.
  const originalId = reversedIdOf(entry) ?? correctedIdOf(entry)
  if (originalId) {
    const does = corrects(entry) ? 'corrects' : 'reverses'
    const original = await r.journalEntries.findByIdInOrg(originalId, entry.orgId)
    if (original?.status !== 'posted') {
      const name = original?.entryNumber ?? 'an entry'
      throw new OriginalHeldError(original?.status === 'voided'
        ? `This entry ${does} ${name}, which is voided: there is nothing in the books for it to ${corrects(entry) ? 'correct' : 'undo'}.`
        : `This entry ${does} ${name}, which is not posted: post ${original?.entryNumber ?? 'it'} first.`)
    }
    // #1465: and after it. The original, a draft until now, may have been dated again; days in the org's zone, as the
    // reports read both.
    const zone = zoneOrBulgarian((await r.orgs.findById(entry.orgId))?.settings?.timezone)
    const [its, theirs] = [localDayOf(entry.date, zone), localDayOf(original.date, zone)]
    if (theirs > its) {
      throw new ReversalBeforeOriginalError(`This entry ${does} ${original.entryNumber}, dated ${theirs}, after this entry's ${its}: date this entry ${theirs} or later, then post it.`)
    }
  }

  // Claimed before the balances move: of two posts at once, one moves them and the other is refused. An automatic
  // posting held as a draft (`heldBack`) is held no more. #1467: a reversal held for its original before `reverses` was
  // written keeps the link `heldBack` held, so its original's void still sees it posted.
  const original = entry.heldBack?.code === 'original_held' && !entry.reverses && !corrects(entry) ? entry.heldBack.originalId : undefined
  const updated = await r.journalEntries.updateInOrg(entryId, entry.orgId, {
    status: 'posted',
    postedBy: userId,
    postedAt: new Date(),
    ...(original ? { reverses: original } : {}),
    ...(settled ? { lines, ...baseTotals(lines) } : {}),
  } as any, { status: 'draft' }, { unset: ['heldBack'] })
  if (!updated) throw new JournalEntryRefusedError('Only draft entries can be posted')

  await r.accounts.adjustBalances(entry.orgId, balanceEffects({ ...entry, lines }, accounts))

  const difference = settled ? settledDifference(entry.lines, lines) : null
  if (difference) logger.info({ orgId: entry.orgId, entryId, entryNumber: entry.entryNumber, ...difference, bound: draftBounds(entry.lines) }, 'Posted by hand: a rounding difference settled onto one line')
  logger.info({ entryId, entryNumber: entry.entryNumber }, 'Journal entry posted')
  return updated
}

/**
 * A posted entry voided by hand, in one transaction with its reversals (`voidPostedIn`). `taken` receives the posted
 * reversals voided with it, for the caller's audit.
 */
export async function voidJournalEntry(entryId: string, repos?: RepositoryRegistry, taken?: IJournalEntry[]): Promise<IJournalEntry> {
  const r = repos ?? getRepos()
  const entry = await r.journalEntries.findById(entryId)
  if (!entry) throw new Error('Journal entry not found')
  if (entry.status !== 'posted') throw new JournalEntryRefusedError('Only posted entries can be voided')
  // #1459: voiding takes an entry out of the books it is in, so a closed period refuses it as it refuses a post. A
  // reversal dated into an open period undoes it there (`auto-journal.service.ts#createReversalEntry`). #1467 mend: a
  // posted reversal would go with it, and the refusal names it.
  const closed = await closedPeriodReason(entry.orgId, entry.date, r)
  if (closed) {
    const reversal = await r.journalEntries.findOne({ status: 'posted', ...reversalsOf(entry.orgId, entry.id) })
    throw new PeriodClosedError(reversal
      ? `${entry.entryNumber} and ${corrects(reversal) ? 'its correction' : 'its reversal'} ${reversal.entryNumber}, which goes with it, are voided together, and ${entry.entryNumber}'s books are closed: ${closed}`
      : closed)
  }

  const updated = await inTransaction(async session => {
    const out = await voidPostedIn(entry, session, r)
    taken?.splice(0, taken.length, ...out.reversals)
    return out.voided
  })
  logger.info({ entryId, entryNumber: entry.entryNumber, reversals: taken?.map(e => e.entryNumber) }, 'Journal entry voided')
  return updated
}

/**
 * A posted entry voided inside the caller's transaction, its balances with it (#1467: a withdrawn payment's entry in the
 * write that withdraws it). The caller has checked its period is open (`closedPeriodReason`). #1467 mend, one rule: a
 * reversal never stands without its original.
 *
 * - A reversal is refused on its own while its original is posted (`ReversalFollowsOriginalError`): voiding the original
 *   takes it with it. Voided alone, the original stood undone by nothing.
 * - Its reversals go with it (`reversalsGoWithIn`): a draft, held or not, and a posted one with its balances, or the
 *   whole void is refused when that one's period is closed. Before, a posted reversal refused the void until it was
 *   voided first, by hand, and so for a while stood alone.
 */
export async function voidPostedIn(
  entry: IJournalEntry, session: ClientSession, r: RepositoryRegistry = getRepos(),
): Promise<{ voided: IJournalEntry; reversals: IJournalEntry[] }> {
  const original = await originalOf(entry, r, session)
  if (original?.status === 'posted') {
    throw new ReversalFollowsOriginalError(`This entry reverses ${original.entryNumber}, which is posted: void ${original.entryNumber}, which takes this entry with it.`)
  }
  const voided = await r.journalEntries.updateInOrg(entry.id, entry.orgId, VOIDED, { status: 'posted' }, { session })
  if (!voided) throw new JournalEntryRefusedError('Only posted entries can be voided')
  await unpostBalancesIn(entry, session, r)
  const reversals = await reversalsGoWithIn(entry, session, r)
  return { voided, reversals }
}

export interface TrialBalanceRow {
  accountId: string
  code: string
  name: string
  type: string
  debit: number
  credit: number
}

/** Which posted entries a trial balance covers: all of them, when nothing narrows it. */
export interface TrialBalanceScope {
  fiscalYearId?: string
  fiscalPeriodId?: string
  /** The last moment that counts. */
  asOf?: Date
}

/**
 * The fiscal periods a scope names, or undefined when it names none.
 *
 * A year is its periods, read in this org: another org's year or period has none here and the report
 * comes back empty. A period outside the named year is no period at all.
 */
async function periodsInScope(orgId: string, scope: TrialBalanceScope, r: RepositoryRegistry): Promise<IFiscalPeriod[] | undefined> {
  if (!scope.fiscalYearId && !scope.fiscalPeriodId) return undefined
  if (!scope.fiscalYearId) {
    const period = await r.fiscalPeriods.findByIdInOrg(scope.fiscalPeriodId!, orgId)
    return period ? [period] : []
  }
  const periods = await r.fiscalPeriods.findMany({ orgId, fiscalYearId: scope.fiscalYearId } as any)
  return scope.fiscalPeriodId ? periods.filter(p => p.id === scope.fiscalPeriodId) : periods
}

/**
 * The lines a trial balance adds up (#1459). Scoped to periods, it reads their days in the org's zone, from 00:00 of the
 * first to the end of the last, as every report bounds a day (#1452), and never the `fiscalPeriodId` an entry carries:
 * an entry dated with a moment between 00:00 in the zone and 00:00 UTC on a month's first day is in that month for
 * every other report, and an entry made before #1452 carries the month before. A year's periods follow each other, so
 * their days are one window.
 */
async function trialBalanceLines(orgId: string, scope: TrialBalanceScope, r: RepositoryRegistry) {
  const periods = await periodsInScope(orgId, scope, r)
  const zone = await orgZone(orgId, r)
  if (!periods) return r.journalEntries.sumPostedLines({ orgId, to: scope.asOf, startsAt: startsAt(await openingStart(orgId, scope.asOf, zone, r)) })
  if (!periods.length) return []
  const first = periods.map(p => fiscalDayOf(p.startDate)).sort()[0]
  const last = periods.map(p => fiscalDayOf(p.endDate)).sort().at(-1)!
  const end = localDayEnd(last, zone)
  return r.journalEntries.sumPostedLines({ orgId, from: localDayStart(first, zone), to: scope.asOf && scope.asOf < end ? scope.asOf : end })
}

const orgZone = async (orgId: string, r: RepositoryRegistry) => zoneOrBulgarian((await r.orgs.findById(orgId))?.settings?.timezone)

export async function getTrialBalance(orgId: string, scope: TrialBalanceScope = {}, repos?: RepositoryRegistry): Promise<TrialBalanceRow[]> {
  const r = repos ?? getRepos()
  const accountTotals = new Map((await trialBalanceLines(orgId, scope, r)).map(t => [t.accountId, t]))

  const accounts = await r.accounts.findMany({ orgId }, { code: 1 })
  const rows: TrialBalanceRow[] = []

  for (const account of accounts) {
    const totals = accountTotals.get(account.id)
    if (!totals) continue

    const net = round2(totals.debit - totals.credit)
    rows.push({
      accountId: account.id,
      code: account.code,
      name: account.name,
      type: account.type,
      debit: net > 0 ? net : 0,
      credit: net < 0 ? -net : 0,
    })
  }

  return rows
}

export interface ProfitLossRow {
  account: string
  /** Net, on the account's own side: what the totals add up. */
  amount: number
  /** The turnover on each side, as the books show it. */
  debit: number
  credit: number
}

export interface ProfitLossData {
  revenue: ProfitLossRow[]
  expenses: ProfitLossRow[]
  totalRevenue: number
  totalExpenses: number
  netIncome: number
}

/**
 * ⚠ `amount` nets the two sides, and that is all it does. A debit on a revenue account is not
 * reclassified: in books that keep cost of sales on the revenue account (`D702 K304`) it is a cost,
 * and that account's `amount` is the margin; in another org the same debit reverses a sale. Nothing
 * here can tell which, so each row carries both sides for the reader who can.
 */
export async function getProfitLoss(orgId: string, startDate: Date, endDate: Date, repos?: RepositoryRegistry): Promise<ProfitLossData> {
  const r = repos ?? getRepos()
  const accountTotals = new Map((await r.journalEntries.sumPostedLines({ orgId, from: startDate, to: endDate })).map(t => [t.accountId, t]))

  const accounts = await r.accounts.findMany({ orgId, type: { $in: ['revenue', 'expense'] } }, { code: 1 })
  const revenue: ProfitLossRow[] = []
  const expenses: ProfitLossRow[] = []

  for (const account of accounts) {
    const debit = round2(accountTotals.get(account.id)?.debit ?? 0)
    const credit = round2(accountTotals.get(account.id)?.credit ?? 0)
    const label = `${account.code} - ${account.name}`
    if (account.type === 'revenue') {
      revenue.push({ account: label, amount: round2(credit - debit), debit, credit })
    } else {
      expenses.push({ account: label, amount: round2(debit - credit), debit, credit })
    }
  }

  const totalRevenue = round2(revenue.reduce((sum, r) => sum + r.amount, 0))
  const totalExpenses = round2(expenses.reduce((sum, e) => sum + e.amount, 0))

  return { revenue, expenses, totalRevenue, totalExpenses, netIncome: round2(totalRevenue - totalExpenses) }
}

export interface BalanceSheetRow {
  account: string
  balance: number
  /** The row that is no account: what revenue and expenses add up to while nothing has closed them. */
  unclosedResult?: boolean
}

export interface BalanceSheetData {
  assets: BalanceSheetRow[]
  liabilities: BalanceSheetRow[]
  equity: BalanceSheetRow[]
  totalAssets: number
  totalLiabilities: number
  totalEquity: number
  totalLiabilitiesAndEquity: number
}

/**
 * The balance sheet as of a moment, read from posted entries. `Account.balance` is a cache with no
 * date, and an auto-posted entry never touches it, so it cannot say what the books say.
 *
 * Two things a plain sum per account would get wrong:
 * - **An account can run on both sides.** On a customers account one partner owes us and another
 *   has paid in advance; netting them hides a receivable and a liability. So a partner on the far
 *   side of an asset or liability account shows on the other side of the sheet, under the same
 *   account. Lines that name no partner stay on the account's own side, whatever their sign.
 *   ⚠ Only an account that does run on both sides: `balanceSide` says so where the chart knows. Cash
 *   paid to a supplier names the supplier on 501, and that is still cash, not a liability.
 * - **Revenue and expenses have to go somewhere.** Until a closing entry moves them to equity, what
 *   they add up to is a row of its own in equity, or the two sides differ by exactly that.
 */
/** Whether a partner can sit on the far side of this account. Unset: the chart does not say, so it can. */
const canCross = (a: IAccount) => (a.type === 'asset' || a.type === 'liability') && (a.balanceSide ?? 'both') === 'both'

export async function getBalanceSheet(orgId: string, asOf: Date = new Date(), repos?: RepositoryRegistry): Promise<BalanceSheetData> {
  const r = repos ?? getRepos()
  // From the last imported opening, the moments of its own day counted after it (`opening.ts`, #1459).
  const start = startsAt(await openingStart(orgId, asOf, await orgZone(orgId, r), r))
  const [totals, accounts] = await Promise.all([
    r.journalEntries.sumPostedLines({ orgId, to: asOf, byContact: true, startsAt: start }),
    r.accounts.findMany({ orgId }, { code: 1 }),
  ])
  const accountOf = new Map(accounts.map(a => [a.id, a]))

  const ownSide = new Map<string, number>()
  const farSide = new Map<string, number>()
  for (const t of totals) {
    const account = accountOf.get(t.accountId)
    if (!account) continue
    const net = isDebitNormal(account.type) ? t.debit - t.credit : t.credit - t.debit
    const crosses = t.contactId && net < 0 && canCross(account)
    if (crosses) farSide.set(t.accountId, (farSide.get(t.accountId) ?? 0) - net)
    else ownSide.set(t.accountId, (ownSide.get(t.accountId) ?? 0) + net)
  }

  const assets: BalanceSheetRow[] = []
  const liabilities: BalanceSheetRow[] = []
  const equity: BalanceSheetRow[] = []
  let result = 0
  for (const account of accounts) {
    const own = round2(ownSide.get(account.id) ?? 0)
    const far = round2(farSide.get(account.id) ?? 0)
    const label = `${account.code} - ${account.name}`
    if (account.type === 'revenue') result += own
    else if (account.type === 'expense') result -= own
    // A deactivated account still holds what is on it: dropping the row would unbalance the sheet.
    else if (account.isActive || own) {
      const section = account.type === 'asset' ? assets : account.type === 'liability' ? liabilities : equity
      section.push({ account: label, balance: own })
    }
    if (far) (account.type === 'asset' ? liabilities : assets).push({ account: label, balance: far })
  }

  result = round2(result)
  if (result) equity.push({ account: 'Unclosed result', balance: result, unclosedResult: true })

  const total = (rows: BalanceSheetRow[]) => round2(rows.reduce((sum, row) => sum + row.balance, 0))
  const totalLiabilities = total(liabilities)
  const totalEquity = total(equity)

  return {
    assets,
    liabilities,
    equity,
    totalAssets: total(assets),
    totalLiabilities,
    totalEquity,
    totalLiabilitiesAndEquity: round2(totalLiabilities + totalEquity),
  }
}
