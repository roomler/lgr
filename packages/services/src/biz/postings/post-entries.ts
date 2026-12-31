/**
 * The journal entries the four ledger events owe (FR-29 slice D), one function per posting.
 *
 * Each makes its posting's entry once: with a `postingKey` (`posting-keys.ts`) an entry that already holds the key IS
 * the posting, so a job retried after a lost answer, an event handled twice and a drain on the other pod all end with
 * one entry. Each answers the entry's id, or null when there is nothing to post (the org keeps no such journal or
 * accounts, a cash sale's invoice, a quote, goods of no known cost). A failure is thrown, for the job to keep.
 *
 * Called by the posting jobs (`posting.service.ts`) and, for documents it brings in, by the fenced import (FR-20.84,
 * through `events/handlers.ts`, which re-exports them).
 */
import { isQuoteType } from 'config/constants'
import { Invoice, PostingJob, POSSession } from 'db/models'
import { getRepos } from '../../context.js'
import { createAuditEntry, generateCorrelationId, systemActor } from '../audit-log.service.js'
import {
  createInvoiceJournalEntry,
  createPaymentJournalEntry,
  createMovementCorrectionEntry,
  createMovementReversalEntry,
  createMovementValuationEntry,
  createPOSSessionJournalEntry,
  createReversalEntry,
} from '../auto-journal.service.js'
import { loadPosRows } from '../cash-register/pos-union.js'
import { postingKeyOf, postingSettingsOf } from './posting-rules.js'
import { linesWorth, worthMoreThan } from '../average-history.js'
import { correctedBeyond, correctionsOf, stockAccountsOf } from './movement-correction.js'
import type { IJournalEntry, IStockMovement } from 'dal/entities'

/** The entry that already holds this posting key, if any. */
async function postedAs(orgId: string, postingKey: string | undefined): Promise<string | null> {
  if (!postingKey) return null
  const made = await getRepos().journalEntries.findOne({ orgId, postingKey }, { select: ['_id'] })
  return made ? String(made.id) : null
}

/** An issued invoice's journal entry (`invoice.posted`). */
export async function postInvoiceJournal(payload: { orgId: string; invoiceId: string; userId: string; postingKey?: string }): Promise<string | null> {
  const r = getRepos()
  const accountingSettings = (await postingSettingsOf(payload.orgId)).accounting
  if (!accountingSettings?.defaultSaleJournalId && !accountingSettings?.defaultPurchaseJournalId) return null

  const invoice = await r.invoices.findByIdInOrg(payload.invoiceId, payload.orgId)
  if (!invoice) return null
  // #171: an invoice for a cash sale documents revenue its cash sale already carries.
  if (invoice.cashSaleRef?.cashSaleId) return null
  // An issued quote — a proforma or an offer — is not a receivable (FR-22.22): `/send` owes none, and one owed
  // anyway posts nothing.
  if (isQuoteType(invoice.type)) return null

  // A posting made before, whose link to the invoice was not written: written now, and nothing posted again.
  const made = await postedAs(payload.orgId, payload.postingKey)
  if (made) {
    if (String(invoice.journalEntryId ?? '') !== made) await r.invoices.updateInOrg(payload.invoiceId, payload.orgId, { journalEntryId: made })
    return made
  }

  const isOutgoing = invoice.direction === 'outgoing'
  const journalId = isOutgoing
    ? accountingSettings.defaultSaleJournalId
    : accountingSettings.defaultPurchaseJournalId

  const je = await createInvoiceJournalEntry(
    payload.orgId,
    invoice,
    {
      receivableAccountId: accountingSettings.defaultReceivableAccountId,
      payableAccountId: accountingSettings.defaultPayableAccountId,
      revenueAccountId: accountingSettings.defaultRevenueAccountId,
      expenseAccountId: accountingSettings.defaultExpenseAccountId,
      outputVatAccountId: accountingSettings.defaultOutputVatAccountId,
      inputVatAccountId: accountingSettings.defaultInputVatAccountId,
    },
    { journalId },
    accountingSettings.autoPostInvoiceEntries ?? false,
    r,
    { postingKey: payload.postingKey },
  )
  if (!je) return null

  await r.invoices.updateInOrg(payload.invoiceId, payload.orgId, { journalEntryId: je.id })

  // Audit trail with correlation
  const correlationId = generateCorrelationId()
  createAuditEntry({
    orgId: payload.orgId,
    userId: payload.userId,
    action: 'post',
    module: 'invoicing',
    entityType: 'invoice',
    entityId: payload.invoiceId,
    entityName: invoice.invoiceNumber,
    correlationId,
  })
  createAuditEntry({
    orgId: payload.orgId,
    actor: systemActor('invoice.posted'),
    action: 'auto_create',
    module: 'accounting',
    entityType: 'journal_entry',
    entityId: je.id,
    entityName: je.entryNumber,
    correlationId,
    changes: [{ field: 'source', oldValue: null, newValue: `invoice:${invoice.invoiceNumber}` }],
  })
  return String(je.id)
}

/**
 * A closed till session's journal entry (`pos.session.closed`). A session that has one (`journalEntryId`) gets no
 * second.
 */
export async function postPosSessionJournal(payload: { orgId: string; sessionId: string; userId: string; postingKey?: string }): Promise<string | null> {
  const r = getRepos()
  const accountingSettings = (await postingSettingsOf(payload.orgId)).accounting
  if (!accountingSettings?.defaultSaleJournalId) return null

  const session = await r.posSessions.findByIdInOrg(payload.sessionId, payload.orgId)
  if (!session) return null
  // ⚠ Read from the model: the repository's session does not carry its entry.
  const linked = await POSSession.findOne({ _id: payload.sessionId, orgId: payload.orgId }, { journalEntryId: 1 }).lean().exec()
  if (linked?.journalEntryId) return String(linked.journalEntryId)
  const made = await postedAs(payload.orgId, payload.postingKey)
  if (made) {
    await POSSession.updateOne({ _id: payload.sessionId, orgId: payload.orgId }, { $set: { journalEntryId: made } }).exec()
    return made
  }

  // The session's rows from both stores, each once (FR-21.8): a till sale is a POS row until
  // R2 and a cash-register document after it, and a session can span the switch.
  const rows = await loadPosRows({ orgId: payload.orgId, sessionId: payload.sessionId })

  const result = await createPOSSessionJournalEntry(
    payload.orgId,
    session,
    rows,
    {
      receivableAccountId: accountingSettings.defaultReceivableAccountId,
      revenueAccountId: accountingSettings.defaultRevenueAccountId,
      outputVatAccountId: accountingSettings.defaultOutputVatAccountId,
      cashOverShortAccountId: accountingSettings.cashOverShortAccountId,
    },
    { journalId: accountingSettings.defaultSaleJournalId },
    accountingSettings.autoPostInvoiceEntries ?? false,
    r,
    { postingKey: payload.postingKey },
  )
  if (!result) return null

  const correlationId = generateCorrelationId()
  createAuditEntry({
    orgId: payload.orgId,
    userId: payload.userId,
    action: 'close',
    module: 'pos',
    entityType: 'pos_session',
    entityId: payload.sessionId,
    entityName: session.sessionNumber,
    correlationId,
  })
  createAuditEntry({
    orgId: payload.orgId,
    actor: systemActor('pos.session.closed'),
    action: 'auto_create',
    module: 'accounting',
    entityType: 'journal_entry',
    entityId: result.journalEntry.id,
    entityName: result.journalEntry.entryNumber,
    correlationId,
    changes: [{ field: 'source', oldValue: null, newValue: `pos_session:${session.sessionNumber}` }],
  })
  return String(result.journalEntry.id)
}

/**
 * One payment's journal entry (`payment.recorded`), stamped on THAT payment row: the row is found by its own id, or by
 * the receipt that took it (FR-23). A row that has an entry gets no second, and a row that is gone (an automatic
 * payment withdrawn since) owes nothing any more. The row says the amount, the method and the date.
 *
 * `auditPayment`: also the `record_payment` row on the invoice that the event handler always wrote.
 */
export async function postPaymentJournal(payload: {
  orgId: string
  invoiceId: string
  paymentId?: string
  receiptId?: string
  userId: string
  postingKey?: string
  auditPayment?: boolean
}): Promise<string | null> {
  const r = getRepos()
  const accountingSettings = (await postingSettingsOf(payload.orgId)).accounting
  if (!accountingSettings?.defaultCashJournalId && !accountingSettings?.defaultBankJournalId) return null
  // ⚠ Read raw: the repository's invoice carries its payments without their ids or entries.
  const raw: any = await Invoice.findOne({ _id: payload.invoiceId, orgId: payload.orgId }).lean().exec()
  if (!raw) return null
  const payment = (raw.payments || []).find((p: any) => payload.paymentId
    ? String(p._id) === payload.paymentId
    : !!payload.receiptId && String(p.receiptId ?? '') === payload.receiptId)
  if (!payment) return null
  if (payment.journalEntryId) return String(payment.journalEntryId)
  // ⚠ Stamped in place, on that row only: the array is never written back, which lost whatever another payment wrote
  // in between.
  const stamp = (journalEntryId: string) => Invoice.updateOne(
    { _id: payload.invoiceId, orgId: payload.orgId, 'payments._id': payment._id },
    { $set: { 'payments.$.journalEntryId': journalEntryId } },
  ).exec()
  const made = await postedAs(payload.orgId, payload.postingKey)
  if (made) {
    await stamp(made)
    return made
  }

  const invoice = { ...raw, id: String(raw._id) }
  const je = await createPaymentJournalEntry(
    payload.orgId,
    invoice,
    { amount: payment.amount, method: payment.method, date: payment.date },
    {
      receivableAccountId: accountingSettings.defaultReceivableAccountId,
      payableAccountId: accountingSettings.defaultPayableAccountId,
    },
    { journalId: payment.method === 'cash' ? accountingSettings.defaultCashJournalId : accountingSettings.defaultBankJournalId },
    accountingSettings.autoPostPaymentEntries ?? false,
    r,
    { postingKey: payload.postingKey },
  )
  if (!je) return null
  await stamp(je.id)

  const correlationId = generateCorrelationId()
  if (payload.auditPayment) {
    createAuditEntry({
      orgId: payload.orgId,
      userId: payload.userId,
      action: 'record_payment',
      module: 'invoicing',
      entityType: 'invoice',
      entityId: payload.invoiceId,
      entityName: invoice.invoiceNumber,
      correlationId,
      changes: [{ field: 'payment', oldValue: null, newValue: `${payment.method}: ${payment.amount}` }],
    })
  }
  createAuditEntry({
    orgId: payload.orgId,
    actor: systemActor('payment.recorded'),
    action: 'auto_create',
    module: 'accounting',
    entityType: 'journal_entry',
    entityId: je.id,
    entityName: je.entryNumber,
    correlationId,
    changes: [{ field: 'source', oldValue: null, newValue: `payment:${invoice.invoiceNumber}` }],
  })
  return String(je.id)
}

/** The line in the audit log of an entry a movement's posting made: every entry has one (#1885). */
function auditOf(orgId: string, entry: Pick<IJournalEntry, 'id' | 'entryNumber'>, movement: Pick<IStockMovement, 'movementNumber'>): void {
  createAuditEntry({
    orgId,
    actor: systemActor('stock.movement.confirmed'),
    action: 'auto_create',
    module: 'accounting',
    entityType: 'journal_entry',
    entityId: entry.id,
    entityName: entry.entryNumber,
    correlationId: generateCorrelationId(),
    changes: [{ field: 'source', oldValue: null, newValue: `movement:${movement.movementNumber}` }],
  })
}

/** Whether a movement's posting ran and the books hold nothing of it: it made no entry, or a person deleted its draft (`own`: the entry it names). */
async function inNoBook(orgId: string, postingKey: string, own: unknown): Promise<boolean> {
  if (own) return !(await getRepos().journalEntries.findByIdInOrg(String(own), orgId, { select: ['_id'] }))
  return !!await PostingJob.exists({ orgId, postingKey, state: 'done' }).exec()
}

/**
 * #1885: goods taken back that are in no book, whose sale is: the value the shelf lost with them beyond what they had brought
 * it (`worth` below zero), or kept. Else the two stay apart by it for good (100 at 3.00, 40 sold, 60 at 2.00, the first draft
 * deleted, voided: 0 beside 50). One entry, not the goods' own and its reversal: they come to the same.
 */
async function postTakenBeyond(payload: { orgId: string; postingKey?: string }, reversal: IStockMovement, original: IStockMovement, worth: number): Promise<string | null> {
  const amount = Math.round(worth * 100) / 100
  const { inventory, accounting } = await postingSettingsOf(payload.orgId)
  const accounts = stockAccountsOf(inventory)
  if (!amount || !accounts) return null
  const made = await createMovementCorrectionEntry(payload.orgId, {
    movement: reversal, entry: null, amount, accounts, date: new Date(reversal.date ?? new Date()), status: inventory?.autoPostJournalEntries ? 'posted' : 'draft',
    ...(accounting?.defaultSaleJournalId ? { journalId: String(accounting.defaultSaleJournalId) } : {}), createdBy: reversal.createdBy,
    said: `Inventory difference: ${reversal.movementNumber} took back ${original.movementNumber}, which has no entry`,
  }, getRepos(), { postingKey: payload.postingKey })
  auditOf(payload.orgId, made, reversal)
  return String(made.id)
}

/** A reversal's entry: the original's, swapped (`createMovementReversalEntry`), or none when the original has none. */
async function postMovementReversal(payload: { orgId: string; postingKey?: string }, reversal: IStockMovement): Promise<string | null> {
  const r = getRepos()
  const originalId = String(reversal.reversalOf)
  const original = await r.stockMovements.findByIdInOrg(originalId, payload.orgId, { select: ['journalEntryId', 'fromWarehouseId', 'toWarehouseId', 'lines', 'movementNumber'] })
  // #1841: less what the shelf had not taken of its corrections. Goods below zero in value count the other way round.
  const beyond = original ? await correctedBeyond(payload.orgId, originalId) : 0
  const more = original ? worthMoreThan(original, reversal) - beyond * (linesWorth(original) < 0 ? -1 : 1) : 0
  const postingKey = postingKeyOf({ event: 'stock.movement.confirmed', movementId: originalId })
  // #1827: the two come to nothing only where the goods left at what they came in at. Else the original's is made first.
  const own = original?.journalEntryId ?? await postedAs(payload.orgId, postingKey)
  // #1885: the goods came in, and the books hold nothing of them: what they took beyond what they came in at is all to book.
  if (original?.toWarehouseId && !original.fromWarehouseId && await inNoBook(payload.orgId, postingKey, own)) {
    return postTakenBeyond(payload, reversal, original, more * (linesWorth(original) < 0 ? 1 : -1))
  }
  const corrections = own ? await correctionsOf(payload.orgId, String(own)) : []
  const entryId = own
    ?? (Math.abs(more) >= 0.005 ? await postMovementValuation({ orgId: payload.orgId, movementId: originalId, postingKey }) : null)
  if (!entryId) return null
  const entry = await r.journalEntries.findByIdInOrg(String(entryId), payload.orgId)
  if (!entry) return null
  // #1841: each of its corrections is undone by a reversal of its own, before the entry's, whose key says all is done.
  for (const correction of corrections) {
    const key = `${postingKeyOf({ event: 'stock.movement.confirmed', movementId: reversal.id })}:${correction.id}`
    // Made by a run before this one, whose answer was lost: it has its line in the audit log.
    if (await postedAs(payload.orgId, key)) continue
    const undone = await createReversalEntry(payload.orgId, correction, {
      date: reversal.date ?? new Date(), description: `Reversal of ${correction.entryNumber}: ${reversal.movementNumber}`,
      sourceModule: 'warehouse', sourceId: reversal.id, createdBy: reversal.createdBy,
    }, r, { postingKey: key })
    if (undone) auditOf(payload.orgId, undone, reversal)
  }
  const je = await createMovementReversalEntry(payload.orgId, { ...reversal, more }, entry, r, { postingKey: payload.postingKey })
  if (!je) return null
  auditOf(payload.orgId, je, reversal)
  return String(je.id)
}

/** A completed movement's valuation entry (`stock.movement.confirmed`). One that has an entry gets no second. */
export async function postMovementValuation(payload: { orgId: string; movementId: string; postingKey?: string }): Promise<string | null> {
  const r = getRepos()
  const movement = await r.stockMovements.findByIdInOrg(payload.movementId, payload.orgId)
  if (!movement || movement.status !== 'completed') return null
  if (movement.journalEntryId) return String(movement.journalEntryId)
  const made = await postedAs(payload.orgId, payload.postingKey)
  if (made) {
    await r.stockMovements.updateInOrg(payload.movementId, payload.orgId, { journalEntryId: made })
    return made
  }

  // Owner, 2026-12-07 (`movement-revert.service`): a reversal undoes the original's entry, line for line. A movement
  // reverted before its own entry was made gets none, and its reversal then finds none to undo.
  if (movement.reversalOf) return postMovementReversal(payload, movement)
  if (movement.reversedBy) {
    const reversal = await r.stockMovements.findByIdInOrg(String(movement.reversedBy), payload.orgId, { select: ['lines'] })
    if (!reversal || Math.abs(worthMoreThan(movement, reversal)) < 0.005) return null
  }

  const je = await createMovementValuationEntry(
    payload.orgId,
    movement,
    movement.lines || [],
    movement.date || new Date(),
    r,
    { postingKey: payload.postingKey },
  )
  if (!je) return null

  auditOf(payload.orgId, je, movement)
  return String(je.id)
}
