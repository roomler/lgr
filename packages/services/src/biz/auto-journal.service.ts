/**
 * Auto-Journal Service
 * Creates properly balanced journal entries for cross-module events:
 * - Invoice posting → revenue/receivable entries
 * - Payment recording → cash/bank entries
 * - Stock movement confirmation → inventory/COGS entries
 * - POS session close → the session's revenue, VAT and money (FR-21.2)
 */
import { getRepos } from '../context.js'
import { closedPeriodReason, ensureFiscalPeriod } from './accounting.service.js'
import { nextJournalEntryNumber } from './journal-number.js'
import { HALF_CENT, balanceProblem, baseTotals, documentBound, settledDifference, settleRounding, type BalanceLine } from './journal-balance.js'
import { wholeDiscountOf } from 'config/document-discount'
import { roundMoney } from 'config/pos-totals'
import { documentRate } from 'config/document-rate'
import { keptByMethod, posRowSign, type MethodTotals } from './cash-register/counting.js'
import { logger } from '../logger/logger.js'
import { returnLeavesWarehouse } from 'config/movement-warehouses'
import type { ClientSession } from 'mongoose'
import type { RepositoryRegistry } from 'dal'
import type { IJournalEntry } from 'dal/entities'

interface DefaultAccounts {
  receivableAccountId?: string
  payableAccountId?: string
  revenueAccountId?: string
  expenseAccountId?: string
  inventoryAccountId?: string
  cogsAccountId?: string
  /**
   * #362: where VAT goes — output VAT (sales) and input VAT (purchases). Unset, the tax line falls
   * back to the revenue / expense account, as every entry did before these existed.
   */
  outputVatAccountId?: string
  inputVatAccountId?: string
}

interface JournalRef {
  journalId?: string
}

/**
 * FR-29.14: how an entry an event owes is made. With a `postingKey` the entry carries it (one entry per posting,
 * `JournalEntry`'s partial unique index): an entry that already holds the key is the posting, and is returned instead
 * of a second one. And a failure is THROWN, so the posting job keeps it and tries again (`postings/posting.service`).
 * Without one, as before: a failure is logged and the answer is null.
 */
export interface PostingOptions {
  postingKey?: string
  /**
   * #1467: made inside the caller's transaction (a withdrawn payment's reversal, in the write that withdraws it). The
   * key's entry is looked for first: a duplicate key inside a transaction aborts it, and `inTransaction` runs it again.
   */
  session?: ClientSession
}

/** The duplicate key of `{ orgId, postingKey }`: the driver's, or the repository's `DuplicateError`. */
function isPostingKeyTaken(e: unknown): boolean {
  const err = e as { code?: unknown; fields?: unknown; keyPattern?: unknown; message?: unknown } | null | undefined
  if (err?.code === 'DUPLICATE') return !!err.fields && typeof err.fields === 'object' && 'postingKey' in err.fields
  if (err?.code !== 11000 && err?.code !== 11001) return false
  if (err.keyPattern && typeof err.keyPattern === 'object') return 'postingKey' in err.keyPattern
  return /postingKey/.test(String(err.message ?? ''))
}

/**
 * #1459: an entry that would be posted into a closed or locked fiscal period or year waits as a draft instead, with why
 * (`heldBack`). Refusing it would fail the posting job eight times over, and the document it is for (an invoice, a
 * payment, a till's close) is the person's and stands: the books are what is closed. The accountant sees it on the
 * journal's banner (`GET /journal/postings`, `held`) and posts it by hand once the period is open, or dates it into an
 * open one; posted by hand while the period is still closed, it is refused (`postJournalEntry`).
 */
async function heldIfClosed(repos: RepositoryRegistry, orgId: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (data.status !== 'posted') return data
  const reason = await closedPeriodReason(orgId, data.date as Date, repos)
  if (!reason) return data
  logger.warn({ orgId, sourceModule: data.sourceModule, sourceId: data.sourceId, reason }, 'Automatic posting held as a draft: its period is closed')
  const { postedBy: _by, postedAt: _at, ...rest } = data
  return { ...rest, status: 'draft', heldBack: { code: 'period_closed', reason, at: new Date() } }
}

/**
 * #1535: an entry whose debits and credits differ is never posted. It waits as a draft, with why, as one into a closed
 * period does (`heldIfClosed`): the invoice, the payment or the till's close it is for stands, and the journal's banner
 * lists it. Its lines are corrected on the entry, then it is posted by hand, which asks the same (`postJournalEntry`).
 */
function heldIfUnbalanced(orgId: string, data: Record<string, unknown>): Record<string, unknown> {
  if (data.status !== 'posted') return data
  const problem = balanceProblem(data.lines as BalanceLine[])
  if (!problem) return data
  const reason = data.reverses
    ? `${problem} It reverses an entry that does not balance either: void that one instead.`
    : `${problem} The document's lines do not add up to its total: check the document, correct this entry's lines, then post it.`
  logger.warn({ orgId, sourceModule: data.sourceModule, sourceId: data.sourceId, reason }, 'Automatic posting held as a draft: it does not balance')
  const { postedBy: _by, postedAt: _at, ...rest } = data
  return { ...rest, status: 'draft', heldBack: { code: 'unbalanced', reason, at: new Date() } }
}

/** What rounding left and one line took (#1535), in the document's currency and the base one, and the bound it was within. */
interface Settled { document: number; base: number; bound: number }

/** The entry, made once per posting key (see `PostingOptions`). `settled` is logged with it. */
async function createPostingEntry(repos: RepositoryRegistry, orgId: string, posted: Record<string, unknown>, opts: PostingOptions, settled?: Settled | null): Promise<any> {
  const { postingKey, session } = opts
  if (session && postingKey) {
    const made = await repos.journalEntries.findOne({ orgId, postingKey }, { session })
    if (made) return made
  }
  const data = await heldIfClosed(repos, orgId, heldIfUnbalanced(orgId, posted))
  try {
    const made = await repos.journalEntries.create({ ...data, ...(postingKey ? { postingKey } : {}) } as any, { session })
    if (settled) logger.info({ orgId, entryId: made.id, entryNumber: data.entryNumber, sourceModule: data.sourceModule, sourceId: data.sourceId, ...settled }, 'Automatic posting: a rounding difference settled onto one line')
    return made
  } catch (e) {
    if (postingKey && !session && isPostingKeyTaken(e)) {
      const made = await repos.journalEntries.findOne({ orgId, postingKey })
      if (made) return made
    }
    throw e
  }
}

interface JELine {
  accountId: string
  description: string
  debit: number
  credit: number
  currency: string
  exchangeRate: number
  baseDebit: number
  baseCredit: number
  contactId?: string
}

function buildLine(accountId: string, description: string, debit: number, credit: number, currency: string, exchangeRate: number, contactId?: string): JELine {
  return {
    accountId,
    description,
    debit: roundMoney(debit),
    credit: roundMoney(credit),
    currency,
    exchangeRate,
    baseDebit: roundMoney(roundMoney(debit) * exchangeRate),
    baseCredit: roundMoney(roundMoney(credit) * exchangeRate),
    contactId,
  }
}

/** A rounding difference onto one line, and the totals (`journal-balance.ts`). `bound`: what the figures summed can leave. */
function balanceLines(lines: JELine[], opts: { bound?: number; onto?: number } = {}): { lines: JELine[]; totalDebit: number; totalCredit: number; settled: Settled | null } {
  const balanced = settleRounding(lines, opts)
  const difference = settledDifference(lines, balanced)
  return { lines: balanced, ...baseTotals(balanced), settled: difference && { ...difference, bound: opts.bound ?? 0 } }
}

/** What a document's lines are posted in, and one unit of it in the org's currency (`documentRate`). */
async function moneyOf(orgId: string, doc: { currency?: string; exchangeRate?: number }, repos: RepositoryRegistry): Promise<{ currency: string; rate: number }> {
  const org = await repos.orgs.findOne({ id: orgId })
  const base = org?.settings?.baseCurrency || 'EUR'
  return { currency: doc.currency || base, rate: documentRate(doc, base) }
}

// ── Invoice Posted ──

export async function createInvoiceJournalEntry(
  orgId: string,
  invoice: any,
  accounts: DefaultAccounts,
  journal: JournalRef,
  autoPost: boolean,
  r?: RepositoryRegistry,
  opts: PostingOptions = {},
): Promise<any | null> {
  const repos = r ?? getRepos()

  const isOutgoing = invoice.direction === 'outgoing'
  const isCreditNote = invoice.type === 'credit_note'

  // Determine accounts
  const counterpartAccountId = isOutgoing ? accounts.receivableAccountId : accounts.payableAccountId
  const revenueAccountId = isOutgoing ? accounts.revenueAccountId : accounts.expenseAccountId
  if (!counterpartAccountId || !revenueAccountId) {
    logger.warn({ orgId, invoiceId: invoice.id }, 'Auto-journal skipped: missing default accounts')
    return null
  }

  const taxAccountId = (isOutgoing ? accounts.outputVatAccountId : accounts.inputVatAccountId) || revenueAccountId

  const { currency, rate } = await moneyOf(orgId, invoice, repos)
  const lines: JELine[] = []

  // Revenue/expense lines from invoice lines. A line's `lineTotal` is gross on every document, imported ones
  // included since #598 (migration 0023), so its net is `lineTotal − taxAmount`.
  let totalRevenue = 0
  let totalTax = 0
  for (const line of (invoice.lines || [])) {
    const lineAmount = (line.lineTotal || 0) - (line.taxAmount || 0)
    totalRevenue += lineAmount
    totalTax += (line.taxAmount || 0)
  }

  // #1784: a discount of the whole document is in its header alone, and its lines are before it: the net and the VAT are the
  // document's. From the lines the entry did not balance and waited as a draft.
  if (wholeDiscountOf(invoice)) {
    totalTax = invoice.taxTotal || 0
    totalRevenue = roundMoney(invoice.total - totalTax)
  }

  // For credit notes, reverse the direction
  const sign = isCreditNote ? -1 : 1

  if (isOutgoing) {
    // Outgoing: DR Receivable / CR Revenue + CR Tax
    lines.push(buildLine(counterpartAccountId, `Receivable: ${invoice.invoiceNumber}`, sign * invoice.total, 0, currency, rate, invoice.contactId))
    lines.push(buildLine(revenueAccountId, `Revenue: ${invoice.invoiceNumber}`, 0, sign * totalRevenue, currency, rate))
    if (roundMoney(totalTax)) {
      lines.push(buildLine(taxAccountId, `Tax: ${invoice.invoiceNumber}`, 0, sign * totalTax, currency, rate))
    }
  } else {
    // Incoming: DR Expense / CR Payable + DR Tax
    lines.push(buildLine(revenueAccountId, `Expense: ${invoice.invoiceNumber}`, sign * totalRevenue, 0, currency, rate))
    if (roundMoney(totalTax)) {
      lines.push(buildLine(taxAccountId, `Tax: ${invoice.invoiceNumber}`, sign * totalTax, 0, currency, rate))
    }
    lines.push(buildLine(counterpartAccountId, `Payable: ${invoice.invoiceNumber}`, 0, sign * invoice.total, currency, rate, invoice.contactId))
  }

  // Handle negative amounts from credit notes by swapping DR/CR
  for (const line of lines) {
    if (line.debit < 0) { line.credit = -line.debit; line.debit = 0; line.baseCredit = -line.baseDebit; line.baseDebit = 0 }
    if (line.credit < 0) { line.debit = -line.credit; line.credit = 0; line.baseDebit = -line.baseCredit; line.baseCredit = 0 }
  }

  // #1535: what rounding can leave between the lines and the total (`documentBound`). It goes onto the revenue or expense
  // line: the counterparty owes the total, and the VAT is the lines'.
  const bound = documentBound(invoice)
  const { lines: balanced, totalDebit, totalCredit, settled } = balanceLines(lines, { bound, onto: isOutgoing ? 1 : 0 })

  try {
    const entryDate = invoice.issueDate || new Date()
    const fiscalPeriodId = await ensureFiscalPeriod(orgId, entryDate, repos)
    // An entry's number is of its date's year in the org's zone (#1402).
    const entryNumber = await nextJournalEntryNumber(orgId, entryDate)

    const je = await createPostingEntry(repos, orgId, {
      orgId,
      journalId: journal.journalId,
      entryNumber,
      date: entryDate,
      fiscalPeriodId,
      description: `${isOutgoing ? 'Sales' : 'Purchase'} ${isCreditNote ? 'credit note' : 'invoice'}: ${invoice.invoiceNumber}`,
      type: 'standard',
      status: autoPost ? 'posted' : 'draft',
      lines: balanced,
      totalDebit,
      totalCredit,
      sourceModule: 'invoicing',
      sourceId: invoice.id,
      createdBy: invoice.createdBy || orgId,
      ...(autoPost ? { postedBy: invoice.createdBy || orgId, postedAt: new Date() } : {}),
    }, opts, settled)

    return je
  } catch (err: any) {
    logger.error({ orgId, invoiceId: invoice.id, error: err.message }, 'Failed to create invoice journal entry')
    if (opts.postingKey) throw err
    return null
  }
}

// ── Payment Recorded ──

export async function createPaymentJournalEntry(
  orgId: string,
  invoice: any,
  payment: { amount: number; method: string; date?: Date | string },
  accounts: DefaultAccounts,
  journal: JournalRef,
  autoPost: boolean,
  r?: RepositoryRegistry,
  opts: PostingOptions = {},
): Promise<any | null> {
  const repos = r ?? getRepos()

  const isOutgoing = invoice.direction === 'outgoing'
  // FR-23 §2.5: a credit note's payment goes the other way. Ours is money OUT: it clears what we owe
  // the customer, which its posting put against the receivable. A supplier's is money IN.
  const moneyIn = isOutgoing !== (invoice.type === 'credit_note')
  const counterpartAccountId = isOutgoing ? accounts.receivableAccountId : accounts.payableAccountId
  // Cash/bank account from journal defaults
  const cashAccountId = journal.journalId
    ? (await repos.journals.findById(journal.journalId) as any)?.defaultDebitAccountId
    : null

  if (!counterpartAccountId || !cashAccountId) {
    logger.warn({ orgId, invoiceId: invoice.id }, 'Auto-journal skipped for payment: missing accounts')
    return null
  }

  const { currency, rate } = await moneyOf(orgId, invoice, repos)
  const payDate = payment.date ? new Date(payment.date) : new Date()
  const lines: JELine[] = []

  const counterpart = isOutgoing ? 'receivable' : 'payable'
  if (moneyIn) {
    // DR Cash/Bank / CR Receivable (a sale's payment), or CR Payable (a supplier's refund)
    lines.push(buildLine(cashAccountId, `Payment received: ${invoice.invoiceNumber}`, payment.amount, 0, currency, rate))
    lines.push(buildLine(counterpartAccountId, `Clear ${counterpart}: ${invoice.invoiceNumber}`, 0, payment.amount, currency, rate, invoice.contactId))
  } else {
    // DR Payable / CR Cash/Bank (a bill's payment), or DR Receivable (a refund to a customer)
    lines.push(buildLine(counterpartAccountId, `Clear ${counterpart}: ${invoice.invoiceNumber}`, payment.amount, 0, currency, rate, invoice.contactId))
    lines.push(buildLine(cashAccountId, `Payment sent: ${invoice.invoiceNumber}`, 0, payment.amount, currency, rate))
  }

  const { lines: balanced, totalDebit, totalCredit } = balanceLines(lines)

  try {
    const fiscalPeriodId = await ensureFiscalPeriod(orgId, payDate, repos)
    const entryNumber = await nextJournalEntryNumber(orgId, payDate)

    const je = await createPostingEntry(repos, orgId, {
      orgId,
      journalId: journal.journalId,
      entryNumber,
      date: payDate,
      fiscalPeriodId,
      description: `Payment ${moneyIn ? 'received' : 'sent'}: ${invoice.invoiceNumber} (${payment.method})`,
      type: 'standard',
      status: autoPost ? 'posted' : 'draft',
      lines: balanced,
      totalDebit,
      totalCredit,
      sourceModule: 'invoicing',
      sourceId: invoice.id,
      createdBy: invoice.createdBy || orgId,
      ...(autoPost ? { postedBy: invoice.createdBy || orgId, postedAt: new Date() } : {}),
    }, opts)

    return je
  } catch (err: any) {
    logger.error({ orgId, invoiceId: invoice.id, error: err.message }, 'Failed to create payment journal entry')
    if (opts.postingKey) throw err
    return null
  }
}

// ── Stock Movement Valuation ──

/**
 * What the goods on these lines are worth, when a line's own price is not their cost: on every
 * invoice-born line `unitCost` is the document's price, which on a dispatch or a customer's return
 * is what the goods SOLD for (FR-07). Valued at that, cost of sales equals revenue and the margin
 * disappears, with nothing marking it.
 *
 * Per line: what it consumed → what it resolved to → the level's average → what the article is
 * bought at. ⚠ Never `unitCost`. Nothing known means nothing posted, not an entry at the sale price.
 *
 * Two of those can still say the sale price on goods that left. A line that consumed nothing (no level to consume from)
 * resolved to its own price (`confirmMovement`), and has no `costingMethod`. And a level opened by
 * such a line before FR-25 holds that price as its average; a price it shares with this line is no
 * evidence of a cost.
 */
async function costOfSoldGoods(orgId: string, warehouseId: string | undefined, lines: any[], repos: RepositoryRegistry, cameBack: boolean): Promise<number> {
  let total = 0
  const unresolved: any[] = []
  for (const line of lines) {
    // ⚠ #1881: goods that came back went onto the shelf at what their line resolved to, be it the line's own figure: that is
    // the cost a person typed on a return by hand, or what a credit note's goods left at. The entry says the same.
    if (cameBack && line.resolvedUnitCost != null && (line.resolvedUnitCost > 0 || !Number(line.unitCost))) {
      total += line.resolvedUnitCost * (line.quantity || 0)
      continue
    }
    const consumed = (line.costAllocations ?? []).reduce((sum: number, a: any) => sum + (Number(a.totalCost) || 0), 0)
    const resolved = Number(line.resolvedUnitCost) || 0
    if (consumed > 0) total += consumed
    else if (resolved > 0 && (line.costingMethod || resolved !== Number(line.unitCost))) total += resolved * (line.quantity || 0)
    else unresolved.push(line)
  }
  if (!unresolved.length) return total

  const productIds = [...new Set(unresolved.map(l => String(l.productId)))]
  const [levels, products] = await Promise.all([
    warehouseId ? repos.stockLevels.findMany({ orgId, warehouseId, productId: { $in: productIds } } as any) : [],
    repos.products.findMany({ orgId, id: { $in: productIds } } as any),
  ])
  const averageOf = new Map(levels.map(l => [String(l.productId), Number(l.avgCost) || 0]))
  const boughtAt = new Map(products.map(p => [p.id, Number(p.purchasePrice) || 0]))
  for (const line of unresolved) {
    const average = averageOf.get(String(line.productId)) ?? 0
    const unit = average > 0 && average !== Number(line.unitCost) ? average : boughtAt.get(String(line.productId)) ?? 0
    total += unit * (line.quantity || 0)
  }
  return total
}

export async function createMovementValuationEntry(
  orgId: string,
  movement: any,
  lines: any[],
  date: Date,
  r?: RepositoryRegistry,
  opts: PostingOptions = {},
): Promise<any | null> {
  const repos = r ?? getRepos()

  const org = await repos.orgs.findOne({ id: orgId } as any)
  const inventorySettings = (org as any)?.settings?.inventory
  const accountingSettings = (org as any)?.settings?.accounting

  if (!inventorySettings?.defaultInventoryAccountId || !inventorySettings?.defaultCOGSAccountId) {
    logger.warn({ orgId, movementId: movement.id }, 'Auto-journal skipped: missing inventory accounts')
    return null
  }

  const inventoryAccountId = inventorySettings.defaultInventoryAccountId
  const cogsAccountId = inventorySettings.defaultCOGSAccountId

  const isDispatch = ['dispatch', 'production_out'].includes(movement.type)
  const isReceipt = ['receipt', 'production_in', 'return'].includes(movement.type)
  if (!isDispatch && !isReceipt) return null
  // #1881: a return between two of our own warehouses moves goods, and no value in or out, as a transfer does.
  if (movement.type === 'return' && movement.fromWarehouseId && movement.toWarehouseId) return null

  // A supplier's goods carry what we paid: that price IS their cost. A return to a supplier carries the cost it left
  // the stock at, once booked (`resolvedUnitCost`); the note's price only when none was resolved.
  const pricedAtSale = isDispatch || (movement.type === 'return' && !movement.fromWarehouseId)
  let totalCost = 0
  if (pricedAtSale) {
    totalCost = await costOfSoldGoods(orgId, movement.fromWarehouseId || movement.toWarehouseId, lines, repos, !isDispatch)
  } else {
    for (const line of lines) {
      // ⚠ Goods a bill gives free (a discount of 100 %, #1782) came in at 0, not at the price before the discount.
      // #1881: so did goods sent back that left at an average of 0 (`costingMethod`: they consumed), whatever the note says.
      const cost = movement.type === 'receipt' || line.costingMethod ? line.resolvedUnitCost ?? line.unitCost : line.resolvedUnitCost || line.unitCost
      totalCost += (cost || 0) * (line.quantity || 0)
    }
  }
  totalCost = Math.round(totalCost * 100) / 100
  // #1826: more came back by its lines below zero than it sold, or their void takes them out again. Only where each says at
  // what: one booked before that is worth its price here, and came in at 0.
  const turned = totalCost < 0 && (movement.type === 'dispatch' || movement.type === 'receipt') && lines.every(l => !(l.quantity < 0) || l.costingMethod)
  if (turned) totalCost = -totalCost
  if (totalCost <= 0) {
    if (pricedAtSale) logger.warn({ orgId, movementId: movement.id }, 'Auto-journal skipped: no cost known for the goods on this movement')
    return null
  }

  // Goods sent back to a supplier leave the stock (#1378): the receipt's entry the other way round, at the cost they
  // left the stock at (a booked line's `resolvedUnitCost`: the level's average under WAC, the layers it consumed under
  // FIFO; the note's price only when none was resolved). A `return` is goods in only when it enters a warehouse
  // (`returnLeavesWarehouse`), as the stock engine books it.
  const leaves = returnLeavesWarehouse(movement)
  const jeLines: JELine[] = isDispatch
    ? [
        buildLine(cogsAccountId, `COGS: ${movement.movementNumber}`, totalCost, 0, 'EUR', 1),
        buildLine(inventoryAccountId, `Inventory out: ${movement.movementNumber}`, 0, totalCost, 'EUR', 1),
      ]
    : leaves
    ? [
        buildLine(cogsAccountId, `Purchase return: ${movement.movementNumber}`, totalCost, 0, 'EUR', 1),
        buildLine(inventoryAccountId, `Inventory out: ${movement.movementNumber}`, 0, totalCost, 'EUR', 1),
      ]
    : [
        buildLine(inventoryAccountId, `Inventory in: ${movement.movementNumber}`, totalCost, 0, 'EUR', 1),
        buildLine(cogsAccountId, `Purchase: ${movement.movementNumber}`, 0, totalCost, 'EUR', 1),
      ]

  if (turned) for (const l of jeLines) Object.assign(l, { debit: l.credit, credit: l.debit, baseDebit: l.baseCredit, baseCredit: l.baseDebit })

  const { lines: balanced, totalDebit, totalCredit } = balanceLines(jeLines)
  const autoPost = inventorySettings.autoPostJournalEntries ?? false

  try {
    const fiscalPeriodId = await ensureFiscalPeriod(orgId, date, repos)
    const entryNumber = await nextJournalEntryNumber(orgId, date)

    const je = await createPostingEntry(repos, orgId, {
      orgId,
      journalId: accountingSettings?.defaultSaleJournalId,
      entryNumber,
      date,
      fiscalPeriodId,
      description: `Inventory ${isDispatch ? 'COGS' : leaves ? 'purchase return' : 'receipt'}: ${movement.movementNumber}`,
      type: 'standard',
      status: autoPost ? 'posted' : 'draft',
      lines: balanced,
      totalDebit,
      totalCredit,
      sourceModule: 'warehouse',
      sourceId: movement.id,
      createdBy: movement.createdBy,
      ...(autoPost ? { postedBy: movement.createdBy, postedAt: new Date() } : {}),
    }, opts)

    // Link JE back to movement
    await repos.stockMovements.update(movement.id, { journalEntryId: je.id } as any, { session: opts.session })

    return je
  } catch (err: any) {
    logger.error({ orgId, movementId: movement.id, error: err.message }, 'Failed to create movement valuation entry')
    if (opts.postingKey) throw err
    return null
  }
}

/**
 * #1841: the entry of what a correction of received goods changed (`postings/movement-correction.ts`), beside the `entry` it
 * corrects. Below zero, the goods are worth that much less. It is what that entry is in: posted, a draft, or held with it.
 * With no entry to correct it is the goods' own, for what they are worth now, and the movement names it. #1885: `madeAgain`,
 * where a person deleted its draft: held, so that the banner says it came back, and what a second delete does. `said`: what
 * the entry is, where it is neither.
 */
export async function createMovementCorrectionEntry(
  orgId: string,
  c: {
    movement: { id: string; movementNumber: string }; entry: IJournalEntry | null; amount: number
    accounts: { inventory: string; other: string }; date: Date; status: IJournalEntry['status']; journalId?: string; createdBy: string
    madeAgain?: boolean; said?: string
  },
  repos: RepositoryRegistry,
  opts: PostingOptions,
): Promise<IJournalEntry> {
  const { movement, entry, date } = c
  const more = c.amount > 0, amount = Math.abs(c.amount)
  const of = c.said ?? (entry ? `Correction of ${entry.entryNumber}: ${movement.movementNumber}` : undefined)
  const said = of ?? `Inventory receipt: ${movement.movementNumber}`
  const lines = [
    buildLine(c.accounts.inventory, of ?? `Inventory in: ${movement.movementNumber}`, more ? amount : 0, more ? 0 : amount, 'EUR', 1),
    buildLine(c.accounts.other, of ?? `Purchase: ${movement.movementNumber}`, more ? 0 : amount, more ? amount : 0, 'EUR', 1),
  ]
  const posted = c.status === 'posted'
  const made: IJournalEntry = await createPostingEntry(repos, orgId, {
    orgId,
    journalId: entry?.journalId ?? c.journalId,
    entryNumber: await nextJournalEntryNumber(orgId, date),
    date,
    fiscalPeriodId: await ensureFiscalPeriod(orgId, date, repos),
    description: said,
    type: 'standard',
    status: posted ? 'posted' : 'draft',
    lines,
    ...baseTotals(lines),
    sourceModule: 'warehouse',
    sourceId: movement.id,
    createdBy: c.createdBy,
    ...(posted ? { postedBy: c.createdBy, postedAt: new Date() } : {}),
    ...(entry?.heldBack
      ? { heldBack: { code: 'original_held', reason: `It corrects ${entry.entryNumber}, which is held itself: post ${entry.entryNumber} first, then this one.`, at: new Date(), originalId: entry.id } }
      : c.madeAgain
        ? { heldBack: { code: 'made_again', reason: `Its draft was deleted by hand, and the goods of ${movement.movementNumber} were corrected since: made anew, once, for what they are worth now. Post it. Deleted again, it stays out of the books, and the goods with it.`, at: new Date() } }
        : {}),
  }, opts)
  if (!entry) await repos.stockMovements.updateInOrg(movement.id, orgId, { journalEntryId: made.id }, {}, { session: opts.session })
  return made
}

/**
 * An entry undone by its mirror (#1459): its lines with debit and credit swapped, in its journal, dated `date`. Undoing
 * what the original posted, line for line, is the one way the two net to nothing whatever the original's type. Null when
 * there is nothing to undo.
 *
 * What it is in follows the original:
 * - posted: posted, or held as a draft if `date`'s period is closed (`heldIfClosed`);
 * - held itself (`heldBack`): held too, naming it (`original_held`), so the banner lists it and it is posted after it
 *   (`postJournalEntry` refuses it before). A plain draft would be lost: nothing lists it, and the original, once posted,
 *   stands undone by nothing;
 * - a plain draft: a plain draft, posted by hand with it.
 */
export async function createReversalEntry(
  orgId: string,
  entry: IJournalEntry,
  /** `more`: the goods took this much more with them than they had brought in, less below 0 (#1827): an entry of two lines says it. */
  reversal: { date: Date; description: string; sourceModule: string; sourceId?: string; createdBy: string; more?: number },
  r?: RepositoryRegistry,
  opts: PostingOptions = {},
): Promise<IJournalEntry | null> {
  const repos = r ?? getRepos()
  if (entry.status === 'voided' || !entry.lines?.length) return null
  // The base amounts as stored, never converted again: a rounding settled on one of them would come back (#1535).
  const swapped = entry.lines.map(l => ({
    ...buildLine(
      l.accountId,
      `Reversal of ${entry.entryNumber}: ${l.description ?? ''}`.trim(),
      Number(l.credit) || 0,
      Number(l.debit) || 0,
      l.currency || 'EUR',
      Number(l.exchangeRate) || 1,
      l.contactId,
    ),
    baseDebit: Number(l.baseCredit) || 0,
    baseCredit: Number(l.baseDebit) || 0,
  }))
  if (reversal.more && Math.abs(reversal.more) >= 0.005 && swapped.length === 2) {
    const amount = Math.round((swapped[0]!.baseDebit + swapped[0]!.baseCredit + reversal.more) * 100) / 100
    if (!amount) return null
    for (const l of swapped) {
      // Less than nothing: the original's own way round.
      const debit = l.baseDebit > 0 === amount > 0 ? Math.abs(amount) : 0, credit = debit ? 0 : Math.abs(amount)
      Object.assign(l, { debit, credit, baseDebit: debit, baseCredit: credit, currency: 'EUR', exchangeRate: 1 })
    }
  }
  const { totalDebit, totalCredit } = baseTotals(swapped)
  const { date } = reversal
  const posted = entry.status === 'posted'
  const held = !posted && entry.heldBack
    ? {
        heldBack: {
          code: 'original_held',
          reason: `It reverses ${entry.entryNumber}, which is held itself: post ${entry.entryNumber} first, then this one.`,
          at: new Date(),
          originalId: entry.id,
        },
      }
    : {}
  return createPostingEntry(repos, orgId, {
    orgId,
    ...(entry.journalId ? { journalId: entry.journalId } : {}),
    entryNumber: await nextJournalEntryNumber(orgId, date),
    date,
    fiscalPeriodId: await ensureFiscalPeriod(orgId, date, repos),
    description: reversal.description,
    type: 'standard',
    status: posted ? 'posted' : 'draft',
    lines: swapped,
    totalDebit,
    totalCredit,
    sourceModule: reversal.sourceModule,
    ...(reversal.sourceId ? { sourceId: reversal.sourceId } : {}),
    createdBy: reversal.createdBy,
    ...(posted ? { postedBy: reversal.createdBy, postedAt: new Date() } : {}),
    ...held,
    // #1467: whatever it is in, it names what it reverses: posted, it refuses its original's void; held, it goes with it.
    reverses: entry.id,
  }, opts)
}

/**
 * A reverted movement's entry undone (owner, 2026-12-07, `movement-revert.service`): `createReversalEntry`, dated the
 * reversal's day. A reversal's own type would value it from scratch, and a return out to a supplier is valued as goods
 * coming in. Null when there is nothing to undo.
 */
export async function createMovementReversalEntry(
  orgId: string,
  reversal: { id: string; movementNumber: string; date?: Date; createdBy: string; more?: number },
  entry: IJournalEntry,
  r?: RepositoryRegistry,
  opts: PostingOptions = {},
): Promise<IJournalEntry | null> {
  const repos = r ?? getRepos()
  try {
    const je = await createReversalEntry(orgId, entry, {
      date: reversal.date ?? new Date(),
      description: `Reversal of ${entry.entryNumber}: ${reversal.movementNumber}`,
      sourceModule: 'warehouse',
      sourceId: reversal.id,
      createdBy: reversal.createdBy,
      more: reversal.more,
    }, repos, opts)
    if (!je) return null
    await repos.stockMovements.update(reversal.id, { journalEntryId: je.id })
    return je
  } catch (err) {
    logger.error({ orgId, movementId: reversal.id, error: err instanceof Error ? err.message : String(err) }, 'Failed to create movement reversal entry')
    if (opts.postingKey) throw err
    return null
  }
}

// ── POS Session Close ──

/**
 * The session's one journal entry (FR-21.2): everything its sales and stornos took and gave back.
 *
 * Built from each row's own figures, so it balances by construction:
 * - revenue is `total − taxTotal` and VAT is `taxTotal`, with the sign of FR-21.1; the VAT goes to
 *   `outputVatAccountId` (#362), else to the revenue account as before;
 * - the money is what each row left in the drawer per method (`keptByMethod`): card and other as
 *   paid, cash as the rest of the total. Σ money = Σ total = revenue + VAT, line for line.
 *
 * Until FR-21 this entry had four defects, none of them ever under test:
 * - a stornoed sale was skipped as `cancelled` AND its storno was subtracted, so the sale went out
 *   twice (B-1, now `posRowSign`);
 * - revenue was `subtotal + discountTotal`, but a POS subtotal is already before the discount, so
 *   a discount was added twice;
 * - the money was the amount TENDERED, so change the till handed back was debited as cash;
 * - the cash over/short line had no other side.
 *
 * Over/short posts only against `cashOverShortAccountId`, as a balanced pair. Without that account
 * nothing is posted for it, and the difference stays on the session (`difference`), where the
 * close screen recorded it.
 *
 * ⚠ It no longer creates the `POS-OUT` batch dispatch (FR-21.4). Every sale already took its goods
 * out with its own movement; the batch, written `completed` without `confirmMovement`, moved no
 * stock and only made SUPTO 18.8, FR-07 and FR-11.7c count every POS sale twice. `batchMovement`
 * stays in the result, always null, for callers that read it.
 */
export async function createPOSSessionJournalEntry(
  orgId: string,
  session: any,
  transactions: any[],
  accounts: DefaultAccounts & { cashOverShortAccountId?: string },
  journal: JournalRef,
  autoPost: boolean,
  r?: RepositoryRegistry,
  opts: PostingOptions = {},
): Promise<{ journalEntry: any; batchMovement: null } | null> {
  const repos = r ?? getRepos()

  if (!accounts.revenueAccountId || !accounts.receivableAccountId) {
    logger.warn({ orgId, sessionId: session.id }, 'Auto-journal skipped for POS session: missing accounts')
    return null
  }

  // Idempotency: skip if already created
  if (session.journalEntryId) {
    logger.warn({ orgId, sessionId: session.id }, 'POS session already has journal entry, skipping')
    return null
  }

  let revenue = 0
  let tax = 0
  const money: MethodTotals = { cash: 0, card: 0, other: 0 }
  for (const tx of transactions) {
    const sign = posRowSign(tx)
    if (!sign) continue
    const total = Number(tx.total) || 0
    const taxTotal = Number(tx.taxTotal) || 0
    revenue += sign * (total - taxTotal)
    tax += sign * taxTotal
    const kept = keptByMethod(tx)
    money.cash += sign * kept.cash
    money.card += sign * kept.card
    money.other += sign * kept.other
  }

  const currency = session.currency || 'EUR'
  const jeLines: JELine[] = []
  const round = (n: number) => Math.round(n * 100) / 100
  /** A line on its natural side, or on the other one when a session gave back more than it took. */
  const signed = (accountId: string, description: string, amount: number, side: 'debit' | 'credit') => {
    const value = round(amount)
    if (!value) return
    const debit = (side === 'debit') === (value > 0)
    jeLines.push(buildLine(accountId, description, debit ? Math.abs(value) : 0, debit ? 0 : Math.abs(value), currency, 1))
  }

  // The receivable account stays the catch-all for what the drawer took, as it always was.
  signed(accounts.receivableAccountId, `POS Cash: ${session.sessionNumber}`, money.cash, 'debit')
  signed(accounts.receivableAccountId, `POS Card: ${session.sessionNumber}`, money.card, 'debit')
  signed(accounts.receivableAccountId, `POS Other: ${session.sessionNumber}`, money.other, 'debit')
  signed(accounts.revenueAccountId, `POS Revenue: ${session.sessionNumber}`, revenue, 'credit')
  signed(accounts.outputVatAccountId || accounts.revenueAccountId, `POS Tax: ${session.sessionNumber}`, tax, 'credit')

  // Counted minus expected cash: an overage is money the drawer has and the sales do not explain.
  const difference = round(Number(session.difference) || 0)
  if (difference && accounts.cashOverShortAccountId) {
    signed(accounts.receivableAccountId, `Cash over/short: ${session.sessionNumber}`, difference, 'debit')
    signed(accounts.cashOverShortAccountId, `Cash over/short: ${session.sessionNumber}`, difference, 'credit')
  }

  if (jeLines.length === 0) {
    logger.warn({ orgId, sessionId: session.id }, 'No journal lines to create for POS session')
    return null
  }

  // #1535: each of these figures is rounded once, half a cent at most.
  const revenueAt = jeLines.findIndex(l => l.description.startsWith('POS Revenue:'))
  const { lines: balanced, totalDebit, totalCredit, settled } = balanceLines(jeLines, { bound: HALF_CENT * jeLines.length, onto: revenueAt })

  try {
    // One moment dates the entry and gives its number its year (#1402).
    const at = new Date()
    const fiscalPeriodId = await ensureFiscalPeriod(orgId, at, repos)
    const entryNumber = await nextJournalEntryNumber(orgId, at)

    const je = await createPostingEntry(repos, orgId, {
      orgId,
      journalId: journal.journalId,
      entryNumber,
      date: at,
      fiscalPeriodId,
      description: `POS session ${session.sessionNumber} closing`,
      type: 'standard',
      status: autoPost ? 'posted' : 'draft',
      lines: balanced,
      totalDebit,
      totalCredit,
      sourceModule: 'pos',
      sourceId: session.id,
      createdBy: session.cashierId,
      ...(autoPost ? { postedBy: session.cashierId, postedAt: new Date() } : {}),
    }, opts, settled)

    // Update session with references
    await repos.posSessions.update(session.id, { journalEntryId: je.id } as any)

    return { journalEntry: je, batchMovement: null }
  } catch (err: any) {
    logger.error({ orgId, sessionId: session.id, error: err.message }, 'Failed to create POS session journal entry')
    if (opts.postingKey) throw err
    return null
  }
}
