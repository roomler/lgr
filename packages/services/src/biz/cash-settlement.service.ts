import { Invoice } from 'db/models'
import { getRepos } from '../context.js'
import { eventBus } from '../events/event-bus.js'
import { logger } from '../logger/logger.js'
import { createAuditEntry } from './audit-log.service.js'
import type { ClientSession } from 'mongoose'
import { closedPeriodReason, JournalEntryRefusedError, RETIRED, voidDraftIn, voidPostedIn } from './accounting.service.js'
import { createReversalEntry } from './auto-journal.service.js'
import { notBeingVoided } from './invoice-payment.js'
import { inTransaction } from './transaction.js'
import { enqueuePosting } from './postings/posting.service.js'

/**
 * A sales invoice paid at the counter — in cash or by card — is paid the moment it is issued.
 *
 * The money changed hands when the invoice was written, so there is no later collection to wait
 * for. Nothing recorded that until 2026-10: every cash invoice stayed `sent` with its whole total
 * due — 501 of them on prod, €35.7k of "receivables" nobody owed — in the aging report and in
 * every client's open balance. A card sale followed in FR-22.19 (D-3): it cost a second dialog on
 * the list row, and the method picked a second time.
 *
 * `syncCashSettlement` brings ONE issued outgoing invoice, debit note or credit note in line with that rule.
 * Every path that issues or edits one calls it: `/send`, `PUT /invoices/:id` and the import
 * conversion (`convertDraftInvoice`), which is how most invoices arrive.
 *  - Method cash or card → whatever is still outstanding becomes one payment by that method,
 *    dated the invoice's issue date and marked with the method's origin (`cash_on_issue`,
 *    `card_on_issue`), and the document is paid. An edit that raises the total tops it up; one
 *    that lowers it shrinks the automatic part.
 *  - Method changed → the automatic payments of the old method go again (their journal entries
 *    are voided): what they recorded was never received that way. When the new method is
 *    settled on issue too, it takes over what is outstanding; otherwise the status follows what
 *    is left. A payment recorded by hand is never touched.
 *  - A draft is left alone. It is not an invoice yet: it has no number, and a paid document
 *    can no longer be issued or voided. It is settled when it is issued.
 * Bank transfer and cash on delivery (наложен платеж) are deliberately not settled here: the
 * money comes later, from the bank or the courier.
 *
 * A credit note refunded at the counter gives its money back as it is issued: the same rule, the
 * other way round (the owner's decision of 2026-11-27, FR-25 R3). Its refund is a payment row like
 * any other, stored positive as the note is, so `amountPaid` is what went back and the note is
 * `paid` once all of it has. Its journal entry is money out (`createPaymentJournalEntry`, FR-23
 * §2.5). Until then such a note stayed due where nothing prints: the customer had the money in
 * hand while aging took it off their balance, and the books' `501` showed a refund LGR never
 * recorded.
 *
 * A debit note charged at the counter is paid as it is issued, as an invoice is (the owner's decision of
 * 2026-11-27): it charges the client more, and in cash or by card that money changed hands as it was written.
 * Its payment is money in, as an invoice's is (`createPaymentJournalEntry`), and where LGR prints it goes
 * through the payment action, which prints, as an invoice's does (`printsAtCounter`). Until then such a note
 * stayed due with nothing recorded. None did on production that day: there was no such note in any org.
 *
 * ⚠ FR-23: where LGR prints (`settings.cashRegister.requireConnectedDevice` not off) a printed
 * receipt and its payment are the settlement, because money taken at the counter goes through the
 * payment action, which prints. So the caller says who settles (`settles`). `/send` does not call
 * this for a document a person issues, and `PUT` calls it with `settles: false`: an edit never adds or
 * shrinks a payment, withdraws only this rule's own rows the method no longer says, and derives
 * status and due. The import conversion settles as it always did, in every org: another system
 * printed that receipt. Printing never lives in here, because the conversion comes through here.
 *
 * ⚠ What it read is a check, and its write is what makes it hold: conditional, as a money-moving `PUT` is,
 * on the `amountPaid` it read and no hold. A payment forced between the read and an unconditional write
 * left a row of 10 on `amountPaid` 0, and the next payment took the whole total: rows of 46 on a total of
 * 36. A write that lost reads again and runs the rule once more. If that loses too the document is left
 * alone: every payment derives what is due in its own write, so it stands as the last one left it.
 */

/** Marks the cash payments this rule records, so it can tell them from ones a person entered. */
export const CASH_ON_ISSUE = 'cash_on_issue'
/** The same, for a card payment taken at the counter (FR-22.19). */
export const CARD_ON_ISSUE = 'card_on_issue'

/** The methods paid at the counter as the invoice is written, and the origin each one's payment carries. */
export const SETTLED_ON_ISSUE: Readonly<Record<string, string>> = { cash: CASH_ON_ISSUE, card: CARD_ON_ISSUE }
const METHOD_OF_ORIGIN: Readonly<Record<string, string>> = { [CASH_ON_ISSUE]: 'cash', [CARD_ON_ISSUE]: 'card' }
const AUTO_ORIGINS = new Set(Object.keys(METHOD_OF_ORIGIN))
/** The audit field each origin's total is logged under. */
const AUDIT_FIELD: Readonly<Record<string, string>> = { [CASH_ON_ISSUE]: 'cashOnIssue', [CARD_ON_ISSUE]: 'cardOnIssue' }

/** Issued states: the document has its number and stands as a claim on the client. */
const ISSUED = ['sent', 'overdue', 'partially_paid', 'paid']

/** The outgoing documents this rule settles: an invoice or a debit note paid at the counter, and a credit note refunded there. */
export const SETTLED_TYPES: ReadonlySet<string> = new Set(['invoice', 'debit_note', 'credit_note'])
/** Whether `doc` is a document this rule settles once it is issued. */
export const settlesOnIssue = (doc: { direction?: string; type?: string } | null | undefined): boolean =>
  !!doc && doc.direction === 'outgoing' && SETTLED_TYPES.has(String(doc.type))

export type CashSettlementAction = 'settled' | 'adjusted' | 'unsettled' | 'none'

export interface CashSettlementResult {
  action: CashSettlementAction
  /** The automatic payment recorded (positive) or withdrawn (negative) by this call, net. */
  amount: number
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const sum = (ps: any[]) => round2(ps.reduce((s, p) => s + (Number(p.amount) || 0), 0))
const NONE: CashSettlementResult = { action: 'none', amount: 0 }
/** Something got between the read and the write. */
const LOST = Symbol('settlement lost its race')

/** Status from the amounts, for a document whose payments just changed under it. */
function statusFor(total: number, paid: number): string {
  if (paid <= 0) return 'sent'
  return paid >= total ? 'paid' : 'partially_paid'
}

/**
 * The posting key of the reversal that undoes a withdrawn payment's entry in a closed period, before the entry's id
 * (`retired:<id>`). Both are the payment's, never the invoice's own posting (`cash-sale-invoice.service.ts#ownEntriesOf`, #1465).
 */
export { RETIRED }

/**
 * Take back the ledger entry an automatic payment posted, whatever state it reached, inside the transaction of the write
 * that withdraws the payment (#1467): the undo commits with it, or neither does.
 *
 * ⚠ #1459: a posted entry in a closed period is not voided (`voidJournalEntry` refuses it: it would change books someone
 * closed). It is undone by a reversal dated today instead (`createReversalEntry`), posted, or held as a draft if today's
 * period is closed too. Once per entry: its posting key is the entry's, so a second retire finds the first reversal.
 */
async function retireJournalEntry(entryId: string, session: ClientSession): Promise<void> {
  const r = getRepos()
  const je: any = await r.journalEntries.findById(entryId, { session })
  if (!je || je.status === 'voided') return
  if (je.status !== 'posted') {
    // A draft, held or not: voided with any reversal held for it (#1465).
    await voidDraftIn(String(je.orgId), entryId, session, r)
    return
  }
  if (!(await closedPeriodReason(je.orgId, je.date, r))) {
    await voidPostedIn(je, session, r)
    return
  }
  await createReversalEntry(je.orgId, je, {
    date: new Date(),
    description: `Reversal of ${je.entryNumber}: the payment is withdrawn, and its period is closed`,
    sourceModule: je.sourceModule ?? 'invoicing',
    sourceId: je.sourceId,
    createdBy: je.createdBy,
  }, r, { postingKey: `${RETIRED}${entryId}`, session })
}

async function retireAll(payments: any[], session: ClientSession): Promise<void> {
  for (const p of payments) if (p.journalEntryId) await retireJournalEntry(String(p.journalEntryId), session)
}

/**
 * For a caller that replaces automatic payments (an invoice attached to a cash sale): their entries go, in its
 * transaction (#1467), or in one of their own without one.
 */
export function retireAutomaticPayments(payments: any[], session?: ClientSession): Promise<void> {
  return session ? retireAll(payments, session) : inTransaction(s => retireAll(payments, s))
}

/**
 * #1467: the entries a document write takes back could not be undone, and so the write was not made either: the
 * document stands as it was, and says why (409 `entry_undo_failed`, `spa-fallback.ts`). Our own refusal is said whole
 * (`JournalEntryRefusedError`, e.g. a reversal that stands posted); anything else is logged, and the person told to try again.
 */
export class EntryUndoError extends Error {
  readonly name = 'EntryUndoError'
  readonly code = 'entry_undo_failed'
  readonly statusCode = 409
}

/** #1467 mend: runs `step`, an undo of journal entries, marked as such: its failure is said as `EntryUndoError`. */
export type UndoStep = (step: () => Promise<void>) => Promise<void>

/**
 * #1467: `run` in ONE transaction, the undo of the journal entries it takes back marked inside it (`undo`). Before, the
 * undo ran after the write had committed: in the cash settlement a throw was only logged (the payment's row gone, its
 * entry standing, and nothing listing it), and the attach answered a bare 500 with the invoice already attached. A
 * failed undo is said in our words (`EntryUndoError`), and nothing of the transaction is kept; anything else that fails
 * is the caller's as before.
 *
 * `doc.left` says what stands after such a failure, true to what ran before the transaction: by default the document
 * as it was. A caller whose own write committed before (an issue, an import) or that did something it cannot take back
 * (an attach, whose goods already came back) says so.
 */
export async function withEntryUndo<T>(
  doc: { orgId: string; number: string; left?: string },
  run: (session: ClientSession, undo: UndoStep) => Promise<T>,
): Promise<T> {
  let undoing = false
  const undo: UndoStep = async step => {
    undoing = true
    await step()
    undoing = false
  }
  try {
    return await inTransaction(session => {
      undoing = false
      return run(session, undo)
    })
  } catch (e: any) {
    if (!undoing) throw e
    logger.error({ orgId: doc.orgId, document: doc.number, error: e?.message }, 'The journal entries a document write takes back could not be undone: neither was made')
    const why = e instanceof JournalEntryRefusedError ? `: ${e.message}` : '. Try again in a moment.'
    throw new EntryUndoError(`${doc.left ?? `${doc.number || 'The document'} was left as it was`}: the journal entries it takes back could not be undone${why}`)
  }
}

/** #1467: `write`, and when it lands `undo` (the entries it takes back), in ONE transaction (`withEntryUndo`). */
export function writeWithUndo<T>(
  doc: { orgId: string; number: string; left?: string },
  write: (session: ClientSession) => Promise<T | null>,
  undo: (session: ClientSession) => Promise<void>,
): Promise<T | null> {
  return withEntryUndo(doc, async (session, step) => {
    const written = await write(session)
    if (written) await step(() => undo(session))
    return written
  })
}

/**
 * What a settlement did, and what it says once its transaction has committed (its audit entry, its event, its log
 * line): inside a caller's transaction, never before the commit.
 */
export interface Settled {
  result: CashSettlementResult
  after?: () => void
}

/** The caller's transaction a settlement runs in (#1467 mend: an edit's write and its settlement are one). */
export interface SettleWithin {
  session: ClientSession
  undo: UndoStep
}

export async function syncCashSettlement(orgId: string, invoiceId: string, userId: string, opts: { settles?: boolean } = {}): Promise<CashSettlementResult> {
  const settled = await settleTwice(orgId, invoiceId, userId, opts)
  settled.after?.()
  return settled.result
}

/**
 * #1467 mend: the settlement inside the caller's transaction (`withEntryUndo`): an edit of an issued document and the
 * settlement it asks for, the withdrawal of a payment and its entry's undo among it, commit together or neither does.
 * The caller runs `after` once the transaction has committed.
 */
export function settleWithin(orgId: string, invoiceId: string, userId: string, opts: { settles?: boolean }, within: SettleWithin): Promise<Settled> {
  return settleTwice(orgId, invoiceId, userId, opts, within)
}

async function settleTwice(orgId: string, invoiceId: string, userId: string, opts: { settles?: boolean }, within?: SettleWithin): Promise<Settled> {
  const first = await applySettlement(orgId, invoiceId, userId, opts, within)
  if (first !== LOST) return first
  const second = await applySettlement(orgId, invoiceId, userId, opts, within)
  if (second !== LOST) return second
  logger.warn({ orgId, invoiceId }, 'Counter settlement lost its race twice: the document is left as it stands')
  return { result: NONE }
}

async function applySettlement(
  orgId: string, invoiceId: string, userId: string, opts: { settles?: boolean }, within?: SettleWithin,
): Promise<Settled | typeof LOST> {
  const settles = opts.settles !== false
  const r = getRepos()
  const inv: any = await r.invoices.findOne({ id: invoiceId, orgId } as any, within ? { session: within.session } : undefined)
  if (!settlesOnIssue(inv) || !ISSUED.includes(inv.status)) return { result: NONE }
  // #171: an invoice for a cash sale was paid by that cash sale — its payment row says so, and
  // it is never this rule's to add, shrink or withdraw, whatever the sale was paid with.
  if (inv.cashSaleRef?.cashSaleId) return { result: NONE }

  const total = round2(inv.total)
  if (settles && total <= 0) return { result: NONE }
  const payments: any[] = inv.payments || []
  /** The origin the invoice's method settles under; none for a method paid later. */
  const origin: string | undefined = SETTLED_ON_ISSUE[inv.paymentMethod]
  const auto = payments.filter(p => AUTO_ORIGINS.has(p.origin))
  const manual = payments.filter(p => !AUTO_ORIGINS.has(p.origin))
  // Recorded under another method than the invoice now says: never received that way.
  const stale = auto.filter(p => p.origin !== origin)
  const own = auto.filter(p => p.origin === origin)

  // `added`: the automatic payment this call records. `removed`: the automatic payments it takes
  // back (their ledger entries are voided first).
  let added = 0
  let removed = 0
  let next: any[] = [...manual, ...own]
  /** The rows this call takes back, whose ledger entries go once the write has landed. */
  let retiring: any[] = []
  if (stale.length) {
    removed += sum(stale)
    retiring = stale
  }
  if (origin && settles) {
    const outstanding = round2(total - sum(next))
    if (outstanding > 0) {
      // Issued at the counter, or its total went up: the rest was taken there too.
      added = outstanding
      next = [...next, autoPayment(inv, added, origin)]
    } else if (outstanding < 0 && own.length) {
      // The total went down after it was settled: the automatic part shrinks to what is owed.
      removed += sum(own)
      retiring = [...retiring, ...own]
      added = Math.max(0, round2(total - sum(manual)))
      next = added ? [...manual, autoPayment(inv, added, origin)] : manual
    }
  }
  if (settles && !added && !removed) return { result: NONE }
  // Not settling, only what this rule would have kept in line where nothing prints is its business.
  if (!settles && !origin && !auto.length) return { result: NONE }

  // A rule that moved no money leaves what was paid as it was: a paid old document may have no rows.
  const paid = added || removed ? sum(next) : round2(inv.amountPaid)
  // What is owed now. A total lowered below what was taken stays paid, and that stays recorded for a
  // person to correct; with nothing paid and nothing withdrawn the status is not this rule's to move.
  const status = paid > 0 || removed ? statusFor(total, paid) : inv.status
  const amountDue = settles ? round2(total - paid) : Math.max(0, round2(total - paid))
  if (!settles && !removed && status === inv.status && amountDue === round2(inv.amountDue)) return { result: NONE }

  const withdrawn = removed > 0 && (!origin || !settles)
  const action: CashSettlementAction = withdrawn ? 'unsettled' : !settles || auto.length ? 'adjusted' : 'settled'
  const reason = withdrawn
    ? `${[...new Set(stale.map(p => METHOD_OF_ORIGIN[p.origin]))].join(', ')} payment withdrawn: method is now ${inv.paymentMethod || 'none'}`
    : settles ? `${inv.type === 'credit_note' ? 'refunded' : 'paid'} ${origin === CARD_ON_ISSUE ? 'by card' : 'in cash'} on issue` : 'total edited'
  const statusHistory = status === inv.status
    ? inv.statusHistory || []
    : [...(inv.statusHistory || []), { status, fromStatus: inv.status, changedAt: new Date(), changedBy: userId, reason }]
  // FR-29.15: the automatic payment this adds, and the journal entry it owes, are stored in one transaction.
  const addedPaymentId = added > 0 ? String(next[next.length - 1]._id) : undefined
  // #1467: the rows it takes back, and their journal entries' undo, in the same transaction (`writeWithUndo`). Never
  // before the write: a write that lost keeps its row, and a row whose entry was voided dropped out of the ledger with the
  // document still saying it was paid. Never after it either: an undo that failed there was only logged, the row gone and
  // its entry standing for good. #1467 mend: inside the caller's transaction when it has one (an edit: the edit's write
  // is in it too); else in its own, after an issue or an import that committed before it, and its words say so.
  const write = async (session: ClientSession) => {
    const w = await r.invoices.updateInOrg(invoiceId, orgId, {
      ...(added || removed ? { payments: next } : {}),
      amountPaid: paid,
      amountDue,
      status,
      // Paid when the money was taken: the issue date, never the moment this ran. Not settling, that is
      // on a receipt: a total raised and lowered again is paid once more, and needs a date to say so.
      paidAt: status !== 'paid' ? null : settles ? (inv.status === 'paid' && inv.paidAt ? inv.paidAt : paymentDate(inv)) : inv.paidAt ?? new Date(),
      statusHistory,
    } as any, { 'receiptHolds.0': { $exists: false }, amountPaid: inv.amountPaid ?? null, ...notBeingVoided() }, { session })
    if (w && addedPaymentId) await enqueuePosting(orgId, { event: 'payment.recorded', invoiceId, paymentId: addedPaymentId, userId }, { session })
    return w
  }
  const written = within
    ? await write(within.session).then(async w => {
      if (w) await within.undo(() => retireAll(retiring, within.session))
      return w
    })
    : await writeWithUndo({ orgId, number: inv.invoiceNumber, left: `${inv.invoiceNumber || 'The document'} is saved, and its payments were left as they were` },
      write, session => retireAll(retiring, session))
  if (!written) return LOST
  if (!added && !removed) return { result: { action, amount: 0 } }

  const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = []
  for (const o of AUTO_ORIGINS) {
    const before = sum(auto.filter(p => p.origin === o))
    const after = sum(next.filter(p => p.origin === o))
    if (before !== after) changes.push({ field: AUDIT_FIELD[o], oldValue: before || null, newValue: after || null })
  }
  changes.push({ field: 'status', oldValue: inv.status, newValue: status })
  const afterCommit = (): void => {
    createAuditEntry({
      orgId, userId, action: 'record_payment', module: 'invoicing', entityType: 'invoice', entityId: invoiceId,
      entityName: inv.invoiceNumber, changes,
    })
    if (added > 0) {
      // Same event a hand-recorded payment emits: the ledger entry, when the org keeps one.
      eventBus.emit('payment.recorded', {
        invoiceId, orgId, userId, amount: added, method: METHOD_OF_ORIGIN[origin!], date: paymentDate(inv).toISOString(),
        paymentId: String(next[next.length - 1]._id),
      })
    }
    logger.info({ orgId, invoiceId, invoiceNumber: inv.invoiceNumber, method: inv.paymentMethod, action, added, removed }, 'counter settlement')
  }
  return { result: { action, amount: round2(added - removed) }, after: afterCommit }
}

function paymentDate(inv: any): Date {
  return inv.issueDate ? new Date(inv.issueDate) : new Date()
}

function autoPayment(inv: any, amount: number, origin: string) {
  // Its own id, so that its journal entry finds this row and no other (`payment.recorded`).
  return { _id: new (Invoice.base as any).Types.ObjectId(), date: paymentDate(inv), amount, method: METHOD_OF_ORIGIN[origin], origin }
}
