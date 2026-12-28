/**
 * FR-21 D-4 — one write path for every cash-register document.
 *
 * A sale rung up at the till is a cash-register document (`Invoice`, `cash_sale`, with the
 * `register` block of D-3), and so is its storno (`cash_storno`, D-2). Both are written here.
 *
 * The steps are #155's resumable steps, moved off `POSTransaction` onto the document:
 *
 *   claim the key → insert (under `~pending:<key>` when keyed) → number → УНП → print once →
 *   session totals → stock → complete → audit
 *
 * Each step records on the document that it ran, so a retry after a crash, or a duplicate request
 * with the same `Idempotency-Key`, runs only what is missing.
 *
 * ⚠ ONE failure rule (D-4). Until the sale has reached the fiscal device (a receipt pending, printed
 * or unknown) or the drawer (the session's totals applied), a failure removes the document: the back
 * office's and the import's behaviour. From then on nothing is undone. The failure is recorded on the
 * document (`register.stockError`, `register.receiptError`) and shown: the till's behaviour. A
 * receipt that printed cannot be taken back, and neither can the money in the drawer.
 *
 * ⚠ A print runs in the document's turn on the device (`printer.operation`), from the counter read to
 * the close. That is what makes the counter evidence, and why what a print that threw left behind is
 * decided there (`print-verdict.ts`).
 *
 * ⚠ `unknown` means a person must look at the device: nothing reads it as `failed`, and nothing reads
 * it as `printed`. A sale's money stands either way (D-4). A storno's and a receipt's wait on the
 * answer (`holdInDoubt`), and a person gives it at the journal's settle door (`settle.service.ts`).
 *
 * What only a door knows is handed in: the fiscal device (a `RegisterPrinter`, which the till builds
 * from `fiscal/*` — `services` must not import it), the session the sale rings into, the request's
 * key, and the user.
 */
import { Invoice, POSSession, StockMovement } from 'db/models'
import { roundCents, tillLineAmounts } from 'config/pos-totals'
import { getRepos } from '../../context.js'
import { logger } from '../../logger/logger.js'
import { createAuditEntry } from '../audit-log.service.js'
import { generateUNP } from '../sequence.service.js'
import { getNextInvoiceNumber, issuableRefusal } from '../invoice-numbering.service.js'
import { createInvoiceStockMovement, returnedUnitCost, reverseInvoiceStockMovement } from '../invoicing.service.js'
import { createNumberedMovement } from '../movement-number.js'
import { confirmMovement } from '../warehouse.service.js'
import { PendingTransferError, confirmTransferMovements, discardPendingTransfers } from '../stock-transfer.service.js'
import { IdempotencyError, LEASE_MS, assertSameRequest, clientKeyIs, keepLease, takeLease, waitForCompletion } from '../hot-path-key.js'
import { exchangeRateFor, fromPosTransaction } from './mapping.js'
import { unitsOf } from './copy.js'
import type { RegisterPrinter } from './printer.js'
import { receiptMoment, saleInDoubt, saleProgress } from './in-doubt.js'
import { UNPROVED_STORNO_STATES } from './counting.js'
import { provedNotPrinted } from './print-verdict.js'
import { asOneRun, attemptIs, turnBegun } from './held.js'
import { judgeLeft, leaveText, numberLeft } from './stood-still.js'
import { receiptMode, type ReceiptMode } from './receipt-mode.js'
import { registerOpeningFloat } from './opening-float.js'
import { budgetClaims, fitsBudget, printedByRate } from './refund-budget.js'
import { asPlanRead, stornoLine, type StornoPlan } from './storno-lines.js'
import { deviceTotals } from './receipt-lines.js'
import { movementLineValue } from '../line-rounding.js'
import { PENDING_NUMBER, isPendingNumber } from './pending-number.js'
import { datedAsItPrints, isMoneyDocument, numberDayOf } from './dated-as-it-prints.js'
import { giveWayToACancel, NOTHING_SENT, PRINTER_AWAY, madeWithPrinterAway, SALE_RECEIPT_PRINTING, STILL_AT_WORK, asItWasRead, assertDecided, assertLeaseOurs, assertOurs, beginPrint, endFailed, keepDrawn, keepUnnumbered, keepUnsent, leaveUnsent, neverSent, noFurther, notOverPrinted, printingLater, sameAttempt, withMemory } from './unsent-sale.js'
import { recordPrinted, recordUnproved } from './record-printed.js'
import { takeBackReturned } from './storno-goods.js'
import { giveWay, givingUp, putBackVoided, voidGivenUp } from './give-up.js'
import { givesWayToOwedZ, notStarted, numberInTurn } from './owed-z-sale.js'
import { itsDevice, receiptOf, type ReceiptAway } from './printer-away.js'

export { PENDING_NUMBER, isPendingNumber }

/**
 * #279: a sale that rings into no session (the back office, the import) is numbered only AFTER its
 * stock moved. It reaches neither a device nor a drawer, so a refused dispatch removes it, and a
 * number drawn before that refusal was lost: a gap in CS, a legal sequence SUPTO audits. A sale with
 * a session is numbered first: its receipt needs the number, and once its drawer has the money a
 * stock failure is recorded on it, never rolled back (D-4), so it leaves no gap.
 */
const numbersAfterStock = (doc: any) => doc?.type === 'cash_sale' && !doc?.register?.sessionId
/** FR-9.12 (#1349): a printing storno, keyless too, draws its number in its turn after an owed Z: no gap in CS. */
const printingStorno = (doc: any) => doc?.type === 'cash_storno' && doc?.register?.fiscal?.state === 'pending'
/** A receipt waits the same way, for the hold on its invoice (FR-23): one that gives way draws none. */
const numbersLater = (doc: any) => numbersAfterStock(doc) || isMoneyDocument(doc) || printingStorno(doc)

type ObjectId = InstanceType<typeof Invoice.base.Types.ObjectId>
const oid = (v: unknown): ObjectId => new Invoice.base.Types.ObjectId(String(v))
/** A fresh id: a storno's, chosen before its insert so the sale's claim can name it. */
export const newDocumentId = (): ObjectId => new Invoice.base.Types.ObjectId()
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100

// ── What a door brings ───────────────────────────────────────────────────────

export type RegisterOrigin = 'pos' | 'backoffice' | 'import'

/** Who rings the sale up: the signed-in user, as the session token names them. */
export interface RegisterUser {
  id: string
  firstName?: string
  lastName?: string
  /** The operator code every УНП names (`DDDDDDDD-OOOO-NNNNNNN`). */
  operatorCode?: string
}

/** The session a sale rings into: its drawer takes the money, its close posts the revenue. */
export interface RegisterSession {
  id: string
  warehouseId: string
  cashierId?: string
  currency?: string
}

/** What a door needs to run a document's steps, on the first attempt or on a resume. */
export interface RegisterContext {
  orgId: string
  user: RegisterUser
  session?: RegisterSession | null
  /** The fiscal device the receipt prints on: the till's, when one is connected. */
  printer?: RegisterPrinter | null
  /** Book the dispatch even below zero: the till (whose own check runs before the print), an import. */
  allowNegative?: boolean
  /** Move no stock at all: an import whose goods another document already moved. */
  skipStock?: boolean
  /**
   * A door's own work after the dispatch: the back office re-derives the order a sale consumes. It
   * runs again on a resume, so it must be safe to repeat.
   */
  afterStock?: (doc: any) => Promise<void>
  /** How the audit trail names the document: the till's `pos_transaction`, the back office's `invoice`. */
  audit: { module: string; entityType: string }
}

/** A request the service refused, as the route answers it. */
export class RegisterRefusal extends Error {
  constructor(public statusCode: number, public body: Record<string, unknown>) {
    super(String(body.message ?? body.code ?? 'refused'))
    this.name = 'RegisterRefusal'
  }
}

// ── The till's documents ─────────────────────────────────────────────────────

/** A line of the till's request: net prices, net line value, as `PosTerminalView` sends it. */
export interface TillLine {
  productId: string
  name: string
  quantity: number
  unitPrice: number
  discount?: number
  taxRate?: number
  taxAmount?: number
  lineTotal: number
  priceExplanation?: unknown[]
}

export interface TillSaleInput {
  orgId: string
  user: RegisterUser
  session: RegisterSession
  /** The org's base currency, for `exchangeRate`. */
  baseCurrency?: string
  customerId?: string
  lines: TillLine[]
  /** The server's own totals (`validateTotals`), never the client's. */
  totals: { subtotal: number; discountTotal: number; taxTotal: number; total: number; changeDue: number; roundsLines?: boolean }
  /** What the customer handed over, per method. */
  payments: { method: string; amount: number; reference?: string }[]
  /** The device the receipt prints on, which says how, in the sale's turn (`decideSaleMode`). */
  printer: RegisterPrinter | null
  /** With none: the warehouse's, which is away (#1712). */
  away?: ReceiptAway | null
}

/**
 * The document a till sale becomes: the copy of the POS row the till would have written (D-1). One
 * mapping for the copy migration and for new sales, so every reader that still speaks POS rows
 * reads a new sale exactly as it reads a copied one, and an R1 binary rolled back to reads both as
 * the rows it wrote.
 */
export async function tillSaleDocument(input: TillSaleInput): Promise<Record<string, any>> {
  const now = new Date()
  const { session, totals, printer, user } = input
  const currency = session.currency || input.baseCurrency || 'EUR'
  if (exchangeRateFor(currency, input.baseCurrency) === null) {
    throw new RegisterRefusal(422, {
      code: 'currency_unmapped',
      message: `The session's currency ${currency} has no fixed rate to the organization's ${input.baseCurrency}`,
    })
  }
  const row = {
    _id: newDocumentId(),
    orgId: oid(input.orgId),
    sessionId: oid(session.id),
    transactionNumber: '',
    type: 'sale',
    status: 'completed',
    ...(input.customerId ? { customerId: oid(input.customerId) } : {}),
    // #573: each line's VAT and net are the server's, from its terms. They are what the sale's total is
    // shared out by per rate, on the receipt and in the VAT it books, and the request's could be anything.
    lines: input.lines.map(l => ({ ...l, ...tillLineAmounts(l, totals.roundsLines), productId: oid(l.productId) })),
    subtotal: totals.subtotal,
    discountTotal: totals.discountTotal,
    taxTotal: totals.taxTotal,
    total: totals.total,
    payments: input.payments,
    changeDue: totals.changeDue,
    ...receiptOf(printer, input.away),
    createdBy: oid(user.id),
    createdAt: now,
    updatedAt: now,
  }
  const units = await unitsOf(input.orgId, input.lines)
  const doc = fromPosTransaction(
    row,
    { currency, warehouseId: oid(session.warehouseId), ...(session.cashierId ? { cashierId: oid(session.cashierId) } : {}) },
    { baseCurrency: input.baseCurrency, unitOf: productId => units.get(String(productId)), printsArticles: true },
  )
  // A sale, not a copy: no legacy block, the times of its own insert, and the operator signed in.
  delete doc.register.legacy
  delete doc.createdAt
  delete doc.updatedAt
  // #554: the VAT its device takes out, which the drawer's journal entry books. A copied row keeps what it had.
  Object.assign(doc, deviceTotals(doc), totals.roundsLines ? { roundsLines: true } : {}) // #1537
  doc.statusHistory = [{ status: 'paid', changedAt: now, changedBy: oid(user.id), reason: 'cash_register_sale' }]
  if (user.operatorCode) doc.register.operatorCode = user.operatorCode
  return doc
}

// ── The steps ────────────────────────────────────────────────────────────────

/**
 * Set fields of the register block, returning the document after the write. ⚠ A voided document takes
 * none: whatever comes back to it (a print that outlived its lease) reads it as it stands. Nor does one that printed (`notOverPrinted`).
 */
export async function setRegister(id: unknown, set: Record<string, unknown>, only: Record<string, unknown> = {}): Promise<any> {
  const $set = Object.fromEntries(Object.entries(set).map(([k, v]) => [`register.${k}`, v]))
  const written = await Invoice.findOneAndUpdate({ _id: id, status: { $ne: 'voided' }, ...notOverPrinted(set), ...only }, { $set }, { new: true }).lean().exec()
  // A УНП drawn is on its document whatever became of that one meanwhile: given up, it is voided with it (#1617).
  if (!written && set.unp) await Invoice.updateOne({ _id: id, 'register.unp': { $in: [null, ''] } }, { $set: { 'register.unp': set.unp } }).exec()
  return written ?? Invoice.findById(id).lean().exec()
}

/**
 * Hold a document that nothing can prove (FR-23): `unknown`, booking no money and printing nothing, a
 * receipt's amount still held on its invoice and a storno's claim still on its sale, until a person
 * settles it (`settleInDoubt`). Its lease goes, so it is no dead request. ⚠ Only the attempt this run read: another's lease is its own (#1592).
 * Nor one decided since: a person's word, or the paper's.
 */
export async function holdInDoubt(doc: any): Promise<any> {
  const held = await Invoice.findOneAndUpdate(
    { _id: doc._id, status: { $ne: 'voided' }, completedAt: { $exists: false }, 'register.fiscal.state': { $in: ['pending', 'unknown'] }, ...sameAttempt(doc) },
    { $set: { 'register.fiscal.state': 'unknown', 'register.fiscal.inDoubt': true, 'register.receiptError': IN_DOUBT }, $unset: { leaseUntil: 1 } },
    { new: true },
  ).lean().exec()
  return held ?? Invoice.findById(doc._id).lean().exec()
}

/** What cannot print at all: `failed` if it never reached the device (and no other run began since), else nothing can prove it and it is held. */
export function couldNotPrint(doc: any, reason: string): Promise<any> {
  return doc.register?.fiscal?.attemptedAt ? holdInDoubt(doc) : endFailed(doc, reason)
}

/**
 * A document whose request died, still `pending`, for the next person to touch it. ⚠ It NEVER prints:
 * whoever is at the counter now is doing something else. What proves anything, read in the device's
 * turn: it never reached the device, or the counter did not move and nothing is open. Those did not
 * print. Anything else, no device to ask included, is held for a person.
 */
export async function decideInterrupted(c: RegisterContext, doc: any, receiptError: string): Promise<void> {
  if (doc.register?.fiscal?.state !== 'pending') return
  const decide = async (fresh: any) => {
    const fiscal = fresh.register?.fiscal
    const neverPrinted = !fiscal?.attemptedAt
      || (!!c.printer && provedNotPrinted({ before: fiscal.counterBefore, ...(await readDevice(c.printer)) }))
    if (!neverPrinted) {
      logger.warn({ documentId: String(fresh._id), type: fresh.type }, 'Interrupted fiscal document cannot be proved either way — held for a person')
      return holdInDoubt(fresh)
    }
    logger.warn({ documentId: String(fresh._id), type: fresh.type }, 'Interrupted fiscal document did not print')
    return endFailed(fresh, receiptError)
  }
  if (c.printer) await inTurn(c.printer, doc, decide)
  else await decide(doc)
}

/**
 * Give a keyed document its real number: it was inserted under `PENDING_NUMBER`. A number the
 * counter handed out twice is retried, as an unkeyed insert does. Null after three. Its year: `numberDayOf` (#1402).
 * ⚠ It answers a new read of the document, so it asks whose that is (`assertOurs`, #1608).
 */
export async function numberPending(orgId: string, doc: any, at: Date = new Date(), day: Date = numberDayOf(doc, at)): Promise<any | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const number = await getNextInvoiceNumber(orgId, 'outgoing', doc.type, { day })
    try {
      // No match: already numbered (a resumed request got there first). Either way it is done.
      const numbered = await Invoice.findOneAndUpdate(
        { _id: doc._id, orgId, invoiceNumber: { $regex: `^${PENDING_NUMBER}` } },
        { $set: { invoiceNumber: number, numberHistory: [{ number, allocatedAt: at, status: doc.status }] } },
        { new: true },
      ).lean().exec()
      const stands = numbered ?? await Invoice.findOne({ _id: doc._id, orgId }).lean().exec()
      return stands ? assertOurs(doc, stands) : await putBackVoided(doc, number, at)
    } catch (e: any) {
      if (e?.code !== 11000) throw e
      logger.warn({ orgId, id: String(doc._id), number, attempt }, 'Cash-register number already taken, retrying')
    }
  }
  return null
}

/**
 * #1402: one numbered though it never printed (a turn that never came) is dated as it was written, since no print dates
 * it (`datedAsItPrints`): its number takes that date's year, never the clock's, and the two agree.
 */
export const numberUnprinted = (orgId: string, doc: any) => numberPending(orgId, doc, new Date(), doc.issueDate ?? new Date())

/**
 * A fiscal document, printed at most once. `print` talks to the device and returns the receipt
 * number; this wraps it in the counter check and records the outcome on the document. Throws only
 * what `print` throws.
 *
 * - **First attempt:** store `attemptedAt` and the device's last document number, then print. If the
 *   print throws, what it left behind is decided here, in the turn (`afterFailedPrint`).
 * - **An interrupted attempt** (`attemptedAt` set, still `pending`): ask the device again, in a turn
 *   that is not the one the counter was read in. Nothing closed and nothing open → it did not print;
 *   print it (`provedNotPrinted`). ⚠ Anything else is never printed again, a counter moved by exactly
 *   one included: on a shared device that may be another document's receipt, and booked as this
 *   one's it hands a customer someone else's number, or refunds a storno the device never saw. A
 *   second fiscal receipt for one sale is the failure this exists to prevent, so the document goes
 *   `unknown` and the cashier checks the device. A payment's receipt or a refund's storno is held for a
 *   person instead (`holdInDoubt`), because here the reading decides whether money is booked, and
 *   `runStornoSteps` holds a storno that comes back `unknown`, whichever way it got there.
 */
async function printOnce(printer: RegisterPrinter, doc: any, print: () => Promise<string>): Promise<any> {
  const fiscal = doc.register?.fiscal || {}
  if (fiscal.attemptedAt) {
    const before = fiscal.counterBefore
    const { now, open } = await readDevice(printer)
    if (!provedNotPrinted({ before, now, open })) {
      logger.warn({ documentId: String(doc._id), before, now, open }, 'Interrupted fiscal receipt: device cannot confirm it — not reprinting')
      if (isMoneyDocument(doc)) return holdInDoubt(doc)
      return setRegister(doc._id, {
        'fiscal.state': 'unknown',
        receiptError: 'The receipt was interrupted and the device cannot confirm whether it printed. Check the device; do not ring the sale up again.',
      }, sameAttempt(doc))
    }
    // Nothing closed and nothing open: it never printed. Print it.
  }

  // What an earlier document left open goes first, in this turn: closing it moves the counter, and
  // that is no print of this document. It touches nothing of this one, so it comes before the record.
  try {
    await printer.clearLeftovers?.()
  } catch (e: any) {
    // Nothing of this document reached the device. ⚠ Not `afterFailedPrint`: abandoning here would act on
    // the earlier document's receipt, and its fallback finishing THAT one says nothing about this one.
    logger.error({ documentId: String(doc._id), error: e?.message }, 'Fiscal device could not be cleared: nothing of this document reached it')
    await printer.failed().catch(() => {})
    return endFailed(doc, e?.message)
  }
  // A session's opening amount the device has not had yet, for the same reason: its slip moves the counter.
  await registerOpeningFloat(printer, doc.register?.sessionId)
  // The counter goes on the record BEFORE this document touches the device: of two runs one writes it, and only that one prints.
  const counterBefore = await printer.lastReceiptNumber().catch(() => undefined)
  const begun = await beginPrint(doc, counterBefore, printer.memoryNumber?.())
  if (!begun) return assertOurs(doc, await Invoice.findById(doc._id).lean().exec())
  await datedAsItPrints(begun)
  let receiptNo: string
  try {
    receiptNo = await print()
  } catch (e: any) {
    return afterFailedPrint(printer, withMemory(begun, printer), counterBefore, e)
  }
  return recordPrinted(withMemory(begun, printer), ...await numberLeft(printer, begun, counterBefore, receiptNo))
}

/** What the device says now, as far as it can. */
export async function readDevice(printer: RegisterPrinter): Promise<{ now?: number; open?: boolean }> {
  const now = await printer.lastReceiptNumber().catch(() => undefined)
  const open = await printer.receiptOpen?.().catch(() => undefined)
  return { now, open }
}

/**
 * What anything new hears while a session is not `open`. ⚠ A sale let in during a close's Z printed after
 * it: on the next day's Z, with its money in no drawer, while the closed session's report and entry counted it.
 */
export const SESSION_CLOSING = {
  code: 'session_closing',
  message: 'This session is being closed, so it takes nothing new: nothing was rung up, reversed or printed. Wait for the close to finish, then open a new session.',
} as const

/** Whether the session a document joined still takes it. One with no session joined nothing. */
export const sessionIsOpen = async (doc: any): Promise<boolean> =>
  !doc.register?.sessionId || !!(await POSSession.exists({ _id: doc.register.sessionId, status: 'open' }).exec())

/** What a receipt in doubt says: nothing was booked, and who does what next. */
const IN_DOUBT = 'The receipt was interrupted and nothing can prove whether it printed, so nothing was booked. Check the device, then settle it in the cash-register journal.'

/**
 * A print threw. Still in the document's turn: get the receipt off the device, then read what is left
 * (`print-verdict.ts`). A receipt that may be real is never voided and never printed again. `doc`: as `beginPrint` wrote it.
 */
async function afterFailedPrint(printer: RegisterPrinter, doc: any, before: number | undefined, e: any): Promise<any> {
  // The driver would not send it. The device never saw it and is as it was, so nothing is abandoned,
  // nothing is read, and a healthy device is not marked in error.
  if (e?.printStage === 'refused') {
    logger.warn({ documentId: String(doc._id), error: e?.message }, 'Fiscal receipt refused before anything was sent')
    return endFailed(doc, e?.message)
  }
  const { verdict, now, open, late, look, maybe } = await judgeLeft(printer, doc, before, e?.printStage, () => readDevice(printer))
  const why = look ? `${e?.message}. ${look}` : e?.message
  logger.error({ documentId: String(doc._id), unp: doc.register?.unp, error: e?.message, stage: e?.printStage, before, now, open, verdict, late }, 'Fiscal receipt printing FAILED')
  // ⚠ `printed` stands, and the failure is not dropped: a driver that finishes a part-paid receipt
  // tenders the rest in cash, whatever LGR recorded, so the device's day may not read as the document.
  if (verdict === 'printed') {
    return recordUnproved(doc, {
      state: 'printed', number: String(now).padStart(7, '0'), error: e?.message,
      receiptError: `The receipt printed, but the device reported a problem, so its payment types may differ from this document's. Check the device: ${e?.message}`,
    })
  }
  // A device that refused a refund and took the receipt back is in working order: that was the law, not a fault.
  if (verdict !== 'failed' || !e?.refusedRefund) await printer.failed().catch(() => {})
  if (verdict === 'failed') return endFailed(doc, why)
  return recordUnproved(doc, { state: 'unknown', maybe, error: why, receiptError: `The receipt may have printed, so it will not be printed again. Check the device: ${why}` })
}

/**
 * `step`, in the document's turn on the device, on the document as it stands when the turn comes: it
 * may have been given up, or finished by a retry, while it waited. Its lease is renewed throughout, and its age asked before each command (#1617).
 * ⚠ One another run began meanwhile is left to it (`assertOurs`, against `doc` as it was read before the wait).
 */
export async function inTurn(printer: RegisterPrinter, doc: any, step: (fresh: any) => Promise<any>): Promise<any> {
  return asOneRun(printer.deviceNumber, doc, async (its) => {
    const stop = keepLease(Invoice, doc._id, undefined, { ...its, lease: doc.leaseUntil })
    try {
      return await printer.operation(async () => {
        const fresh: any = assertOurs(doc, await Invoice.findById(doc._id).lean().exec())
        if (!fresh || fresh.status === 'voided' || fresh.register?.fiscal?.state !== 'pending') return fresh ?? doc
        turnBegun()
        return step(fresh)
      }, { held: stop.held })
    } finally {
      await stop()
    }
  })
}

/** A device that never came free printed nothing. A resume could not ask it, so that one is unknown. An owed Z: `owed-z-sale.ts`. */
async function printInTurn(printer: RegisterPrinter, doc: any, step: (fresh: any) => Promise<any>, opts: { refuseOwedZ?: boolean; resumed?: boolean } = {}): Promise<any> {
  try {
    return await inTurn(printer, doc, step)
  } catch (e: any) {
    if (e?.code !== 'device_busy' || (opts.refuseOwedZ && await givesWayToOwedZ(doc, e))) throw e
    if (opts.resumed && neverSent(doc)) throw await leaveUnsent(doc, e) // #1553
    if (doc.register?.fiscal?.attemptedAt) return setRegister(doc._id, { 'fiscal.state': 'unknown', 'fiscal.error': e.message, receiptError: e.message }, sameAttempt(doc))
    // ⚠ Never one another run booked meanwhile: a slip's storno finished as `none` was ended here, and its sale given back (#1608).
    const ended = await endFailed(doc, e.message)
    if (ended?.register?.fiscal?.state !== 'failed') throw new RegisterRefusal(409, { ...STILL_AT_WORK })
    return ended
  }
}

/**
 * This document prints fiscally, and draws its УНП for that. In its turn: one that gives way before it draws none,
 * and of several requests racing on one key only the one whose insert won ever comes this far. ⚠ Only over the attempt it read:
 * `also` clears that one, and another run's cleared let the document print a second time (#1608).
 */
export async function asFiscal(c: RegisterContext, printer: RegisterPrinter, doc: any, also: Record<string, unknown> = {}): Promise<any> {
  const operatorCode = c.user.operatorCode ?? doc.register?.operatorCode
  if (!operatorCode) throw new Error('This user has no operator code, and a fiscal receipt names its operator.')
  if ('fiscal.attemptedAt' in also) attemptIs(null)
  return setRegister(doc._id, {
    isFiscal: true, 'fiscal.mode': 'fiscal', ...also, ...itsDevice(doc, printer),
    ...(doc.register?.unp ? {} : { unp: await generateUNP(c.orgId, printer.deviceNumber, operatorCode as string) }),
  }, sameAttempt(doc))
}

/**
 * How a sale prints, decided in its turn, from what the device says now (`receiptMode`), as a receipt's is. No
 * request has a say: the till's switch once made a fiscal device print a slip the Z never saw.
 *
 * ⚠ One that started fiscally stays fiscal, whatever the device says now: what it may have left there is
 * `printOnce`'s to judge. One that started as text is asked again. A slip has no legal weight and an interrupted
 * one is simply printed again (`printSaleStep`), so on a device fiscalized since it prints fiscally: that is the
 * first the device hears of the sale. Unlike a receipt it holds no money back to wait for a person over (D-4).
 *
 * ⚠ A status that cannot be read is never "not fiscalized". It takes the path of a device that went away: a fiscal sale
 * with its УНП, as one whose print cannot reach the device has, not printed, and its money stands.
 */
export async function decideSaleMode(c: RegisterContext, printer: RegisterPrinter, doc: any): Promise<any> {
  const fiscal = doc.register?.fiscal
  if (fiscal?.attemptedAt && fiscal.mode !== 'text') return doc
  let mode: ReceiptMode
  try {
    mode = await receiptMode(printer)
  } catch (e: any) {
    await printer.failed().catch(() => {})
    if (c.user.operatorCode || doc.register?.operatorCode) await asFiscal(c, printer, doc)
    return endFailed(doc, `The device could not say how it prints, so the receipt was not printed: ${e?.message}`)
  }
  if (mode === 'text') return fiscal?.mode === 'text' ? doc : setRegister(doc._id, { isFiscal: false, 'fiscal.mode': 'text', ...itsDevice(doc, printer) }, sameAttempt(doc))
  if (!c.user.operatorCode && !doc.register?.operatorCode) return endFailed(doc, 'This user has no operator code, and a fiscal receipt names its operator.')
  return asFiscal(c, printer, doc, fiscal?.attemptedAt ? { 'fiscal.attemptedAt': null } : {})
}

/** The sale's receipt: fiscal or text, at most once. */
export async function printSaleStep(c: RegisterContext, doc: any, printer = c.printer): Promise<any> {
  if (!printer) {
    if (neverSent(doc)) return couldNotPrint(doc, madeWithPrinterAway(doc) ? PRINTER_AWAY : NOTHING_SENT) // #1553: proved, so nobody is asked
    return setRegister(doc._id, { 'fiscal.state': 'unknown', receiptError: 'The fiscal device is no longer connected — check whether the receipt printed.' }, sameAttempt(doc))
  }
  if (doc.register?.fiscal?.mode === 'text') {
    if (!printer.printsText) {
      // It prints text because the device said so, and nobody has a switch for that.
      return endFailed(doc, 'This fiscal device is not fiscalized and cannot print a text receipt, so the receipt was not printed.')
    }
    await registerOpeningFloat(printer, doc.register?.sessionId)
    // A text receipt has no legal weight: an interrupted one is simply printed again.
    const begun = await beginPrint(doc)
    if (!begun) return assertOurs(doc, await Invoice.findById(doc._id).lean().exec())
    await datedAsItPrints(begun)
    try {
      await printer.printText(doc)
      await printer.reached()
      logger.info({ documentId: String(doc._id), number: doc.invoiceNumber }, 'Receipt printed (non-fiscal text mode)')
      return recordPrinted(begun, undefined)
    } catch (e: any) {
      await leaveText(printer, begun)
      logger.error({ documentId: String(doc._id), error: e?.message }, 'Receipt printing FAILED')
      await printer.failed().catch(() => {})
      return endFailed(begun, e?.message)
    }
  }
  return printOnce(printer, doc, async () => {
    const receiptNo = doc.type === 'payment_storno' ? await printer.printStorno(doc) : await printer.printSale(doc)
    await printer.reached()
    logger.info({ documentId: String(doc._id), unp: doc.register?.unp, receiptNo }, 'Fiscal receipt printed')
    return receiptNo
  })
}

/**
 * The session's money per bucket. Cash on delivery has its own: the courier collects it, so it is
 * never in the drawer, the close expects it without counting it, and it must not raise expected cash.
 */
interface SessionBuckets { cash: number; card: number; other: number; cashOnDelivery: number }
const bucketOf = (method: string): keyof SessionBuckets =>
  (method === 'cash' ? 'cash' : method === 'card' ? 'card' : method === 'cash_on_delivery' ? 'cashOnDelivery' : 'other')

/** What a document handed over per close bucket, as the request sent it: tendered, not kept. */
function tenderedBuckets(doc: any): SessionBuckets {
  const out: SessionBuckets = { cash: 0, card: 0, other: 0, cashOnDelivery: 0 }
  for (const p of doc.payments || []) out[bucketOf(p.method)] += Number(p.tendered ?? p.amount) || 0
  return out
}

/**
 * #145: how much of a storno's refund leaves each close bucket.
 *
 * With explicit refund `payments` (how the operator actually pays it back), those are summed.
 * Without them it mirrors the ORIGINAL sale: what it put in each bucket comes back out of it —
 * card and other as paid, cash as tendered minus the change it handed back, which is the very
 * amount the sale added to `totalCash`. Never negative.
 */
export function stornoRefundBuckets(
  payments: { method: string; amount: number }[] | undefined,
  original: { payments?: { method: string; amount: number }[]; changeDue?: number },
): SessionBuckets {
  const out: SessionBuckets = { cash: 0, card: 0, other: 0, cashOnDelivery: 0 }
  const source = payments?.length ? payments : original.payments || []
  for (const p of source) out[bucketOf(p.method)] += Number(p.amount) || 0
  if (!payments?.length) out.cash -= Number(original.changeDue) || 0
  return {
    cash: Math.max(0, round2(out.cash)),
    card: Math.max(0, round2(out.card)),
    other: Math.max(0, round2(out.other)),
    cashOnDelivery: Math.max(0, round2(out.cashOnDelivery)),
  }
}

/**
 * The session's accumulators — claimed and applied in one Mongo transaction, so never twice.
 *
 * ⚠ Never on a closed session: its report and its close are final, and money arriving there would be
 * posted a second time (the close counted the drawer that held it as cash over). The document stays
 * unclaimed, and the money is on the payment that follows, in no session.
 */
export async function applySessionTotals(doc: any, sessionId: string, inc: Record<string, number>): Promise<void> {
  const s = await Invoice.startSession()
  try {
    await s.withTransaction(async () => {
      const claimed = await Invoice.findOneAndUpdate(
        { _id: doc._id, 'register.sessionTotalsApplied': { $ne: true } },
        { $set: { 'register.sessionTotalsApplied': true } },
        { session: s },
      ).exec()
      if (!claimed) return
      const moved = await POSSession.updateOne({ _id: oid(sessionId), status: { $ne: 'closed' } }, { $inc: inc }, { session: s }).exec()
      if (moved.matchedCount) return
      logger.error({ documentId: String(doc._id), sessionId }, 'Money for a closed session: not added to it')
      await Invoice.updateOne({ _id: doc._id }, { $unset: { 'register.sessionTotalsApplied': 1 } }, { session: s }).exec()
    })
  } finally {
    await s.endSession()
  }
}

/**
 * H1 + #145: a storno's increments. The refund leaves the drawer by the method it is paid out in, so the
 * close screen expects what is actually left: the same buckets as a sale, reversed. Its `payments` are
 * the refund: the operator's, or what the sale kept (cash tendered minus its change). ⚠ What it returned is its
 * own total, never the document's it cites: a refund's part is less than that, and a preview has no such document.
 */
function stornoIncrements(doc: any): Record<string, number> {
  const refund = stornoRefundBuckets(doc.payments, {})
  const inc: Record<string, number> = { totalReturns: Number(doc.total) || 0, transactionCount: 1 }
  if (refund.cash) inc.totalCash = -refund.cash
  if (refund.card) inc.totalCard = -refund.card
  if (refund.other) inc.totalOther = -refund.other
  if (refund.cashOnDelivery) inc.totalCashOnDelivery = -refund.cashOnDelivery
  return inc
}

/** A sale's increments: the same buckets, and the same rule, the close screen reconciles. */
export function saleIncrements(doc: any): Record<string, number> {
  const t = tenderedBuckets(doc)
  const inc: Record<string, number> = { transactionCount: 1, totalSales: Number(doc.total) || 0 }
  // Change goes back out of the drawer in cash, so the drawer keeps what was tendered in cash
  // minus the change. Adding the tendered amount made the close expect money the till had already
  // handed back.
  const cashKept = roundCents(t.cash - (Number(doc.register?.changeDue) || 0))
  if (cashKept) inc.totalCash = cashKept
  if (t.card) inc.totalCard = t.card
  // FR-9.2: mobile/voucher were accepted per transaction but never summed.
  if (t.other) inc.totalOther = t.other
  if (t.cashOnDelivery) inc.totalCashOnDelivery = t.cashOnDelivery
  return inc
}

/**
 * What a document books on its session, as it stands now, or null when it books nothing. ⚠ One function, read
 * by the steps that book it and by the close's preview, which writes nothing and has to say what the close
 * will do: its count is prefilled from that, and read as anything else the drawer closed short or over.
 *  - **A sale:** always. Its money stands (D-4).
 *  - **A receipt:** once it printed. Still `pending` it books nothing whoever finishes it: that gives it up or
 *    holds it. `failed` is given up, and `unknown` is a person's (`holdInDoubt`), whichever turn it was in.
 *  - **A storno, of a sale or of a receipt (R2):** once it printed, or had nothing to print. `unknown` is held,
 *    and `failed` is voided. ⚠ A type this does not name books nothing, silently: a new money document learns it here.
 */
export function bookedOnItsSession(doc: any): Record<string, number> | null {
  const reg = doc.register
  if (reg?.sessionTotalsApplied || doc.status === 'voided' || reg?.fiscal?.inDoubt) return null
  const state = reg?.fiscal?.state
  if (doc.type === 'cash_sale') return saleIncrements(doc)
  if (doc.type === 'payment_receipt') return state === 'printed' ? saleIncrements(doc) : null
  if (doc.type === 'cash_storno' || doc.type === 'payment_storno') return UNPROVED_STORNO_STATES.includes(String(state)) ? null : stornoIncrements(doc)
  return null
}

/** The document as `createInvoiceStockMovement` reads an invoice: an entity, with `id`. */
// A sale numbered after its stock (#279) still holds its placeholder here: the stock path's messages
// quote `invoiceNumber || id`, so they name the id rather than `~pending:…`.
const asInvoiceEntity = (doc: any) => ({
  ...doc, id: String(doc._id), orgId: String(doc.orgId),
  invoiceNumber: isPendingNumber(doc.invoiceNumber) ? '' : doc.invoiceNumber,
})

/**
 * The sale's dispatch, through the invoice path (D-7): the movement carries `invoiceId`, so FR-07
 * shows the sale's number and FR-11.10 sees a sale that moved nothing. A crash after the movement
 * was created finds it again by that id, and confirms it if it never was.
 */
async function moveSaleStock(c: RegisterContext, doc: any): Promise<string | undefined> {
  const r = getRepos()
  let moved: any[] = await StockMovement.find({ orgId: doc.orgId, invoiceId: doc._id, type: 'dispatch' }).lean().exec()
  // A copied sale an older release had dispatched under its note, before it recorded the movement.
  if (!moved.length && doc.register?.legacy?.transactionNumber) {
    const legacy: any = await StockMovement.findOne({ orgId: doc.orgId, type: 'dispatch', notes: `POS sale ${doc.register.legacy.transactionNumber}` }).lean().exec()
    if (legacy) {
      await StockMovement.updateOne({ _id: legacy._id, invoiceId: { $exists: false } }, { $set: { invoiceId: doc._id } }).exec()
      moved = [legacy]
    }
  }
  if (moved.length) {
    for (const m of moved) if (m.status === 'draft') await confirmMovement(String(m._id), r)
    return String(moved[0]._id)
  }
  await createInvoiceStockMovement(asInvoiceEntity(doc) as any, c.user.id, r, c.allowNegative ? { allowNegative: true } : undefined)
  const created: any = await StockMovement.findOne({ orgId: doc.orgId, invoiceId: doc._id, type: 'dispatch' }, { _id: 1 }).lean().exec()
  return created ? String(created._id) : undefined
}

/**
 * The transfers a sale asked for (FR-21.24), confirmed before it dispatches, under the same failure rule.
 * ⚠ They are the document's (`register.transfersToConfirm`), so that whatever finishes the sale confirms
 * them. They lived only in the request, and a sale settled after its request died dispatched from a
 * warehouse that never received them: -1 there, the source untouched, and nothing said so.
 * `pendingTransferIds` says they are confirmed, so a resume does not ask again.
 */
async function confirmAskedTransfers(orgId: string, doc: any): Promise<any> {
  const asked = doc.register?.transfersToConfirm
  if (!asked?.length || doc.pendingTransferIds?.length) return doc
  try {
    await confirmTransferMovements(orgId, asked.map(String), { forDocumentId: String(doc._id) })
  } catch (e: any) {
    if (e instanceof PendingTransferError) throw e
    throw new Error(`Transfer confirmation failed: ${e.message}`)
  }
  return Invoice.findOneAndUpdate({ _id: doc._id, orgId: doc.orgId }, { $set: { pendingTransferIds: asked } }, { new: true }).lean().exec()
}

/**
 * Whether a failure can still take the sale back (D-4): not once a receipt may have printed, nor
 * once the drawer has counted the money, nor once a УНП was drawn for it (#1617).
 */
function reachedDeviceOrDrawer(doc: any): boolean {
  const state = doc.register?.fiscal?.state
  return !!doc.register?.sessionTotalsApplied || !!doc.register?.unp || state === 'pending' || state === 'printed' || state === 'unknown'
}

/**
 * Remove a sale that failed before it reached the device or the drawer, and the transfers it asked for that it
 * never confirmed (#454): they are its own (`register.transfersToConfirm`), and nothing will confirm them now. One
 * it did confirm is a real movement and stays. ⚠ Only as this run read it: one another run prints, or finished, is no failure of this one (#1608).
 * Nor is one another run numbered since, or one with a УНП, whoever drew it: that one stays as it is, for its retry or its session's close (#1617). ⚠ A
 * sale this run numbered before its turn does go, and leaves a gap of one in CS (accepted, #1349).
 */
export async function rollBack(doc: any, only: Record<string, unknown> = {}): Promise<void> {
  const gone = await Invoice.deleteOne({ _id: doc._id, orgId: doc.orgId, ...noFurther(doc), 'register.unp': { $in: [null, ''] }, ...only }).exec()
  if (!gone.deletedCount && await Invoice.exists({ _id: doc._id, orgId: doc.orgId }).exec()) throw new RegisterRefusal(409, { ...STILL_AT_WORK })
  await discardPendingTransfers(String(doc.orgId), doc.register?.transfersToConfirm)
}

/**
 * A sale whose session stopped taking anything before it started, or a refund's storno before it held anything. As
 * any sale that failed before it reached the device or the drawer, it never was: the document goes, and the cashier
 * hears why, with the basket still on the screen. ⚠ Removed, not voided: a sale is flipped to `cancelled` by its
 * storno alone, and a voided one would count in every reader of the rows (`posRowSign`).
 */
export async function giveWayToTheClose(doc: any, read = doc): Promise<never> {
  if (doc.type === 'cash_sale' && doc.register?.unp) await keepDrawn(read, SESSION_CLOSING) // never removed (#1617)
  await rollBack(doc)
  throw new RegisterRefusal(409, { ...SESSION_CLOSING })
}

/**
 * Run whatever the sale has not done yet, then mark it complete. Refuses — after removing the document — only what failed before the sale reached the device or the drawer.
 *
 * ⚠ A session takes nothing new unless it is open, and the door's read says nothing about the moment after
 * it. So a sale looks at its session once it is written, as the close looks at the session's documents once
 * it has claimed it: one of the two sees the other. Read as open, the close finds this sale and refuses; read as
 * not open, this sale gives way. It looks here first, with no number or УНП yet on a keyed sale, and again
 * in its turn on the device. `finishing`: a sale whose request died is no new sale, and its money stands (D-4). `resumed`: its keyed retry. `kept`: by a person with no basket (`print-later.ts`), so nothing removes it.
 * `leased`, of every document's steps: as the write that took its lease answered it, for the first read (`assertLeaseOurs`).
 */
export async function runSaleSteps(c: RegisterContext, id: string, opts: { finishing?: boolean; resumed?: boolean; kept?: boolean; leased?: any } = {}): Promise<any> {
  let doc: any = assertLeaseOurs(opts.leased, await Invoice.findOne({ _id: oid(id), orgId: oid(c.orgId) }).lean().exec())
  if (!doc) throw new RegisterRefusal(404, { message: 'Cash-register document not found' })
  if (notStarted(doc)) await giveWayToACancel(doc, !!(opts.finishing || opts.resumed || opts.kept)) // FR-20.135, #1721
  if (!opts.finishing && notStarted(doc) && !(await sessionIsOpen(doc))) await (opts.kept ? keepUnsent : giveWayToTheClose)(doc)

  if (isPendingNumber(doc.invoiceNumber) && !numbersAfterStock(doc)) {
    const numbered = await numberPending(c.orgId, doc)
    if (!numbered) {
      await (opts.kept ? keepUnnumbered : rollBack)(doc)
      throw new RegisterRefusal(409, { message: 'Could not allocate the cash-register number after 3 attempts' })
    }
    doc = numbered
  }

  // One fiscal operation from the first command to the last, so a graceful stop cannot land
  // between "open receipt" and "close receipt" (FR-20.23). The device says how it prints in that turn.
  if (doc.register?.fiscal?.state === 'pending') {
    // #1712: made with the printer away, it prints when a person says that it has no receipt by hand (`kept`), never by its retry.
    const printer = madeWithPrinterAway(doc) && !opts.kept ? null : c.printer
    doc = printer
      ? await printInTurn(printer, doc, async (fresh) => {
        if (notStarted(fresh) && !(await sessionIsOpen(fresh))) await (opts.kept ? keepUnsent(fresh) : giveWayToTheClose(fresh, doc))
        const decided = assertOurs(fresh, await decideSaleMode(c, printer, fresh))
        return decided.register?.fiscal?.state === 'pending' ? printSaleStep(c, decided) : decided
      }, { refuseOwedZ: opts.kept ? undefined : true, resumed: opts.resumed })
      : await printSaleStep(c, doc, null)
    assertDecided(doc)
  }

  const sessionId = doc.register?.sessionId ? String(doc.register.sessionId) : c.session?.id
  const booked = bookedOnItsSession(doc)
  if (sessionId && booked) {
    await applySessionTotals(doc, sessionId, booked)
    doc = await Invoice.findById(doc._id).lean().exec()
  }

  if (!c.skipStock && !doc.register?.movementId && !doc.register?.stockError) {
    try {
      doc = await confirmAskedTransfers(c.orgId, doc)
      const movementId = await moveSaleStock(c, doc)
      if (movementId) doc = await setRegister(doc._id, { movementId: oid(movementId) })
    } catch (e: any) {
      if (!reachedDeviceOrDrawer(doc)) {
        await rollBack(doc)
        if (e instanceof RegisterRefusal) throw e
        // Only a refusal of our own carries its status and code (a `PendingTransferError`, …): a
        // driver error's numeric code (E11000) and its raw message are no answer for a client.
        const own = typeof e?.code === 'string' && Number.isInteger(e?.statusCode) && e.statusCode >= 400 && e.statusCode < 500
        throw new RegisterRefusal(own ? e.statusCode : 400, own ? { code: e.code, message: e?.message } : { message: e?.message })
      }
      logger.error({ documentId: String(doc._id), error: e?.message }, 'Cash-register stock movement failed')
      doc = await setRegister(doc._id, { stockError: e?.message })
    }
  }

  // #279: a sessionless sale draws its number now that its stock is settled. Should the counter fail
  // three times (it hands a number out twice), the sale is undone as any failure before a device or a
  // drawer is (D-4): its dispatch reversed, the document removed. No number was lost.
  if (isPendingNumber(doc.invoiceNumber)) {
    const numbered = await numberPending(c.orgId, doc)
    if (!numbered) {
      if (doc.register?.movementId) await reverseInvoiceStockMovement(asInvoiceEntity(doc) as any, c.user.id, getRepos(), { allowNegative: true })
      await rollBack(doc)
      throw new RegisterRefusal(409, { message: 'Could not allocate the cash-register number after 3 attempts' })
    }
    doc = numbered
  }
  // Derived state only (a sale's order counters), re-derived by the order's later writes: a failure here must not leave a sale that moved its goods unfinished.
  if (c.afterStock) {
    await c.afterStock(doc).catch((e: any) => logger.error({ documentId: String(doc._id), error: e?.message }, 'Cash-register afterStock failed'))
  }

  const done: any = await Invoice.findOneAndUpdate(
    { _id: doc._id, completedAt: { $exists: false } },
    { $set: { completedAt: new Date() }, $unset: { leaseUntil: 1 } },
    { new: true },
  ).lean().exec()
  if (done) {
    createAuditEntry({
      orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode, action: 'create', module: c.audit.module,
      entityType: c.audit.entityType, entityId: String(done._id), entityName: done.invoiceNumber, unpNumber: done.register?.unp,
    })
  }
  return done ?? Invoice.findById(doc._id).lean().exec()
}

/**
 * A sale whose request died, finished for whoever comes to it: a person settling it, its session's close, its
 * storno. It prints nothing: a receipt still `pending` goes `unknown`, or `failed` with nothing
 * ever sent (#1553), and its money stands (D-4). The till's rule on stock: its own check ran before the print, and
 * after it the dispatch must not fail.
 */
export function finishSale(c: RegisterContext, id: string, leased?: any): Promise<any> {
  return runSaleSteps({ ...c, printer: null, allowNegative: true }, id, { finishing: true, leased })
}

/** The outcome of an insert: the new document, or the one a concurrent request with the key made. */
export type InsertOutcome = { inserted: any } | { existing: any }

/**
 * Insert a new cash-register document: under its key's placeholder when keyed, otherwise under its number; a till
 * day of the past under its history series' (`opts.number`, drawn at each attempt: #1321). A number taken is retried; in a caller's transaction (`session`, #1563) by its own next run.
 */
export async function insertRegisterDocument(
  orgId: string,
  document: Record<string, any>,
  keyed?: { key: string; hash: string }, opts: { number?: () => Promise<string>; session?: import('mongoose').ClientSession } = {},
): Promise<InsertOutcome> {
  // FR-20.81: refused before the insert, never at the number after it (a storno's caller gives its
  // claim back on any throw from here).
  const frozen = await issuableRefusal(orgId, 'outgoing', document.type)
  if (frozen) throw new RegisterRefusal(409, { code: frozen.code, message: frozen.message })
  let lastErr: any
  for (let attempt = 0; attempt < 3; attempt++) {
    // A keyed document waits under its key; a sessionless cash sale under its own id (#279), and
    // `runSaleSteps` numbers it after its stock.
    const number = opts.number ? await opts.number() : keyed
      ? `${PENDING_NUMBER}${keyed.key}`
      : numbersLater(document) ? `${PENDING_NUMBER}doc:${String(document._id ?? (document._id = newDocumentId()))}` : await getNextInvoiceNumber(orgId, 'outgoing', document.type, { day: document.issueDate ??= new Date() })
    const fields = {
      ...document,
      issueDate: document.issueDate ?? new Date(),
      dueDate: document.dueDate ?? document.issueDate ?? new Date(),
      invoiceNumber: number,
      numberHistory: [{ number, allocatedAt: new Date(), status: document.status }],
      ...(keyed ? { clientKey: keyed.key, requestHash: keyed.hash, leaseUntil: new Date(Date.now() + LEASE_MS) } : {}),
      // ⚠ Unkeyed too: a close finishes a sale of its session that died, and with no lease `keepLease` has
      // nothing to renew, so one waiting its turn behind a slow Z would read as dead by its age alone.
      ...(!keyed && document.type === 'cash_sale' && document.register?.sessionId ? { leaseUntil: new Date(Date.now() + LEASE_MS) } : {}),
    }
    try {
      return { inserted: (await (opts.session ? new Invoice(fields).save({ session: opts.session }) : Invoice.create(fields))).toObject() }
    } catch (e: any) {
      lastErr = e
      if (e?.code !== 11000 || opts.session) throw e
      if (keyed) {
        // A racing duplicate of this keyed request won the insert. (Its placeholder number is unique
        // per key too, so a duplicate on EITHER index means the same request.)
        const existing = await Invoice.findOne({ orgId, clientKey: clientKeyIs(keyed.key) }).lean().exec()
        if (existing) return { existing }
        throw e
      }
      logger.warn({ orgId, number, attempt }, 'Cash-register number already taken, retrying')
    }
  }
  throw new RegisterRefusal(409, { message: `Could not allocate the cash-register number after 3 attempts: ${lastErr?.message || 'duplicate'}` })
}

// ── Keyed retries ────────────────────────────────────────────────────────────

/**
 * A request whose key is already on a document: replay it, finish it, or wait for whoever is
 * finishing it. Never starts the sale a second time. Returns the document to answer with.
 *
 * `context` builds what resuming needs (the device, the session); it runs only when this request
 * takes the work over, and may refuse. `door` (#1553, `resumeKeyedSale`) comes before the lease: refused there, nothing changes.
 */
export async function settleKeyedDocument(
  existing: any,
  hash: string,
  context: () => Promise<RegisterContext>,
  run: (c: RegisterContext, id: string, leased: any) => Promise<any>,
  door?: (doc: any) => Promise<RegisterContext | 'wait' | undefined>,
): Promise<any> {
  try {
    assertSameRequest(existing.requestHash, hash)
  } catch (e: any) {
    if (e instanceof IdempotencyError) throw new RegisterRefusal(e.statusCode, { code: e.code, message: e.message })
    throw e
  }
  const orgId = String(existing.orgId)
  // Held for a person: nothing is left for a retry to do, and it takes no lease it would only leave behind.
  if (existing.completedAt || existing.register?.fiscal?.inDoubt) return existing
  for (let round = 0; round < 2; round++) {
    const ready = await door?.(existing)
    const leased = ready !== 'wait' && await takeLease(Invoice, orgId, existing._id)
    if (leased) return run(ready || await context(), String(existing._id), leased)
    const { doc, leaseLapsed } = await waitForCompletion(Invoice, orgId, existing._id)
    if (doc?.completedAt) return doc
    if (!leaseLapsed) break
    existing = doc
  }
  throw new RegisterRefusal(409, { ...STILL_AT_WORK })
}

// ── Storno (D-2, §3.5) ───────────────────────────────────────────────────────

/** A sale whose fiscal receipt nothing can prove: a storno of it, or a refund citing it, cannot say what it reverses. */
export const saleInDoubtRefusal = (sale: any) => ({
  code: 'sale_receipt_in_doubt',
  receipt: { id: String(sale._id), number: sale.invoiceNumber },
  message: `Nothing can prove whether the receipt of sale ${sale.invoiceNumber} printed, so a storno cannot say what it reverses. Nothing was reversed. Check the device, then settle it on its page in the cash-register journal.`,
})

const REFUNDED_SALE = () => new RegisterRefusal(409, {
  code: 'cash_sale_refunded',
  message: 'A credit note already refunded part of this sale on a storno receipt, so the whole sale cannot be stornoed.',
})

/** A storno has a claim on this sale, on part of it or on all of it. */
export const stornoClaimed = (doc: any): boolean => doc?.register?.stornoState === 'full' || doc?.register?.stornoState === 'partial'

/** Something other than the sale's own stornos took from what it printed: a credit note's refund. */
const refundTookFrom = (sale: any): boolean => {
  const own = new Set((sale.register?.stornoedBy ?? []).map(String))
  return (sale.register?.refundClaims ?? []).some((c: any) => !own.has(String(c.stornoId)))
}

/**
 * Why a sale cannot be stornoed, or null when it can. `part`: the request names its lines. What is left of a sale a
 * refund took from can go back line by line, while it fits (`claimForStorno`), but "all of it" is not there any more.
 */
export async function stornoRefusal(original: any, opts: { part?: boolean } = {}): Promise<RegisterRefusal | null> {
  if (!original) return new RegisterRefusal(404, { message: 'Original transaction not found' })
  if (original.type === 'cash_storno') return new RegisterRefusal(400, { message: 'Cannot storno a storno transaction' })
  if (original.type !== 'cash_sale') return new RegisterRefusal(404, { message: 'Original transaction not found' })
  if (original.status !== 'paid') return new RegisterRefusal(400, { code: 'storno_not_paid', message: 'Only a completed sale can be stornoed' })
  // ⚠ While one may have printed nothing else of the sale goes through, even a line it does not name: a person is
  // about to look at the device, and pressing on past it is how the device ends up with two.
  if (stornoClaimed(original)) {
    const held = await stornoInDoubtOf(original)
    if (held) return new RegisterRefusal(409, stornoInDoubtRefusal(held))
  }
  if (original.register?.stornoState === 'full') {
    // A claim with no storno yet (being written, or dead and its age not lapsed), or one not finished, which may still fail
    // and give the sale back (#1566). ⚠ By its lease too: one from before `completedAt` has neither, and was done long ago.
    const ids = original.register?.stornoedBy ?? []
    const its: any[] = await Invoice.find({ _id: { $in: ids }, orgId: original.orgId }, { completedAt: 1, leaseUntil: 1 }).lean().exec()
    if (ids.length && (!its.length || its.some(s => !s.completedAt && s.leaseUntil))) return new RegisterRefusal(409, { code: 'storno_in_progress', message: 'This sale is already being reversed' })
    return new RegisterRefusal(400, { message: 'Original transaction is already cancelled' })
  }
  // ⚠ Read as not printed it refunds with no storno on the device, which #281 forbids: a person says first.
  if (saleInDoubt(original)) {
    return new RegisterRefusal(409, saleInDoubtRefusal(original))
  }
  // FR-23: a credit note's refund took part of what its receipt printed, so all of it would give that part
  // back a second time. What is left of it goes back by its lines.
  if (!opts.part && refundTookFrom(original)) return REFUNDED_SALE()
  if (originOf(original) === 'import') {
    return new RegisterRefusal(409, {
      code: 'storno_imported_day',
      message: 'An imported till day is corrected by importing it again, not by a storno.',
    })
  }
  // ⚠ Whatever it prints, fiscal or text. Nothing of it is booked yet, so a storno refunds money that never
  // landed, and the retry of the sale then books it and moves its stock with nothing to bring that back. One
  // whose request died its door finishes first (`finishDeadSale`), so this is one still running. Or its receipt is (#1553).
  if (saleProgress(original) || printingLater(original) || (original.register?.isFiscal && original.register?.fiscal?.state === 'pending')) {
    return new RegisterRefusal(409, !saleProgress(original) ? { ...SALE_RECEIPT_PRINTING } : {
      code: 'sale_in_progress',
      message: 'This sale is still being rung up, so there is nothing to reverse yet. Nothing was reversed. Wait for it to finish, then try again.',
    })
  }
  return invoicedRefusal(original)
}

/** The storno of this sale that a person has to settle, if there is one. The sale names its stornos. */
async function stornoInDoubtOf(original: any): Promise<any | null> {
  const ids = original.register?.stornoedBy ?? []
  if (!ids.length) return null
  return Invoice.findOne({ _id: { $in: ids }, orgId: original.orgId, type: 'cash_storno', 'register.fiscal.inDoubt': true }, { invoiceNumber: 1 }).lean().exec()
}

/**
 * What a storno that may have printed answers, the first time and every time after it: nothing was
 * reversed, a person looks at the device, and pressing again would print a second fiscal storno. A
 * 503 `fiscal_error` said "not printed", which nobody knows.
 */
export const stornoInDoubtRefusal = (storno: any) => ({
  code: 'storno_in_doubt',
  receipt: { id: String(storno._id), number: storno.invoiceNumber },
  message: `Storno ${storno.invoiceNumber} may have printed, and nothing was reversed. Check the device, then settle it on its page in the cash-register journal. Do not press storno again.`,
})

/**
 * D-14: a quantity is corrected once. An invoiced sale is corrected through its invoice (a credit
 * note returns the goods and counts negative); a storno on top would return them twice. An invoice
 * still being claimed (a `~pending:` draft) counts too.
 *
 * ⚠ Asked again AFTER `claimForStorno`: the invoice path writes its claim and then reads the sale's
 * `stornoState`, and the storno writes its claim and then reads the invoices. Of the two racing, at
 * least one sees the other. Read only before the claim, both could pass.
 */
export async function invoicedRefusal(original: any): Promise<RegisterRefusal | null> {
  const invoiced = await Invoice.exists({ orgId: original.orgId, 'cashSaleRef.cashSaleId': original._id, status: { $nin: ['voided', 'cancelled'] } }).exec()
  if (!invoiced) return null
  return new RegisterRefusal(409, {
    code: 'cash_sale_invoiced',
    message: 'An invoice was issued for this sale. Correct it with a credit note to that invoice, not a storno.',
  })
}

/** Where a cash sale came from, for documents written before `register.origin` existed. */
export function originOf(doc: any): RegisterOrigin {
  if (doc?.register?.origin) return doc.register.origin
  if ((doc?.tags || []).includes('cash-register-import') || /^salesAnalysis:/.test(doc?.reference || '')) return 'import'
  return 'backoffice'
}

export { printedFiscally } from './storno-device.js'

/** Whether the sale printed a text slip: its storno prints one too, where the device still prints them (#467). */
export function printedAsText(original: any): boolean {
  return original.register?.fiscal?.mode === 'text' && original.register?.fiscal?.state === 'printed'
}

export interface StornoInput {
  orgId: string
  user: RegisterUser
  original: any
  reason: string
  /** How the refund is paid back. Absent: as the sale was paid. */
  payments?: { method: string; amount: number; reference?: string }[]
  /** What it takes of the sale (`planStorno`). */
  plan: StornoPlan
  /** The session the refund leaves; a till sale's storno needs one in its own warehouse. */
  session: RegisterSession | null
  /** Whether a storno receipt prints: the sale's was fiscal and the device is there. */
  printsReceipt: boolean
  /** Whether a slip prints instead: the sale printed one, and the device is there and prints text (#467). */
  printsSlip?: boolean
  printer: RegisterPrinter | null
}

/** The storno document of a sale: positive amounts, the sign is the type (D-2). */
export function stornoDocument(input: StornoInput): Record<string, any> {
  const { original, session, user, printer, printsReceipt, plan } = input
  const reg = original.register || {}
  // Not the whole sale in one go: its own lines and its own money, and only those print and come back.
  const part = plan.partial
  const now = new Date()
  // The refund as the operator pays it back, or as the sale was paid: what it KEPT per method (the
  // change it handed back stays handed back). A back-office sale may carry no payment rows; its
  // header method then names the whole total, as the journal reads it.
  const paid = input.payments?.length
    ? input.payments
    : original.payments?.length
      ? original.payments
      : [{ method: original.paymentMethod || 'cash', amount: original.total }]
  const refund = paid.map((p: any) => ({ date: now, method: p.method, amount: round2(p.amount), ...(p.reference ? { reference: p.reference } : {}) }))
  const methods = [...new Set(refund.map((p: any) => p.method))]
  const warehouseId = session?.warehouseId ?? reg.warehouseId ?? (original.lines || []).find((l: any) => l.warehouseId)?.warehouseId
  const slip = !printsReceipt && !!input.printsSlip && !!printer
  return {
    orgId: original.orgId,
    type: 'cash_storno',
    direction: 'outgoing',
    status: 'paid',
    statusHistory: [{ status: 'paid', changedAt: now, changedBy: oid(user.id), reason: 'cash_register_storno' }],
    contactId: original.contactId,
    issueDate: now,
    dueDate: now,
    currency: original.currency,
    exchangeRate: original.exchangeRate, ...(original.roundsLines ? { roundsLines: true } : {}), // #1537: by its sale's rule
    lines: part ? plan.lines.map(p => stornoLine(original, p)) : (original.lines || []).map(({ _id, cashSaleLineId, ...l }: any) => l),
    subtotal: part ? plan.subtotal : original.subtotal,
    discountTotal: part ? plan.discountTotal : original.discountTotal || 0,
    taxTotal: part ? plan.taxTotal : original.taxTotal || 0,
    total: part ? plan.total : original.total,
    totalBase: part ? round2(plan.total * (Number(original.exchangeRate) || 1)) : original.totalBase,
    amountPaid: part ? plan.total : original.total,
    amountDue: 0,
    paidAt: now,
    payments: refund,
    ...(methods.length === 1 ? { paymentMethod: methods[0] } : {}),
    relatedInvoiceId: original._id,
    // Unkeyed too: a storno nobody finished is found by this lapsing (`interruptedDocuments`).
    leaseUntil: new Date(now.getTime() + LEASE_MS),
    billingAddress: { street: '-', city: '-', postalCode: '-', country: '-' },
    attachments: [],
    register: {
      origin: originOf(original) === 'pos' ? 'pos' : 'backoffice',
      ...(session ? { sessionId: oid(session.id) } : {}),
      ...(warehouseId ? { warehouseId: oid(warehouseId) } : {}),
      cashierId: session?.cashierId ? oid(session.cashierId) : oid(user.id),
      ...((printsReceipt || slip) && printer ? { fiscalDeviceNumber: printer.deviceNumber } : {}),
      ...(user.operatorCode ? { operatorCode: user.operatorCode } : {}),
      isFiscal: printsReceipt,
      fiscal: printsReceipt ? { state: 'pending', mode: 'fiscal' } : slip ? { state: 'pending', mode: 'text' } : { state: 'none' },
      // What the slip says it reverses, in the words a refund's storno uses (`paymentStornoDocument`).
      ...(slip ? { receiptText: `Сторно на бон № ${original.invoiceNumber}` } : {}),
      changeDue: 0,
      storno: {
        originalId: original._id,
        ...(reg.unp ? { originalUnp: reg.unp } : {}),
        ...(reg.fiscalReceiptNumber ? { originalReceiptNumber: reg.fiscalReceiptNumber } : {}),
        // Its receipt's moment, which may have printed later, or by hand (#1583).
        originalDate: receiptMoment(original),
        reason: input.reason,
        ...(part ? { partial: true } : {}),
      },
    },
    createdBy: oid(user.id),
  }
}

/**
 * Claim the sale for its storno, atomically. Read-then-write let two clicks (or two tills) both pass
 * an "is it stornoed?" check and refund the same sale twice. Exactly one caller wins this update.
 *
 * ⚠ The claim has no lease of its own. `releaseStornoClaim` gives the sale back for a storno proved not to
 * have printed, or settled so by a person, and the lease on the storno document says who is working on that
 * document and takes nothing over from the sale. A claim whose storno was never written is the one thing
 * that lapses: `releaseOrphanClaims`, by its age, id by id.
 *
 * ⚠ Answers the sale as claimed, and the storno is written from that: a receipt number corrected since the
 * door read the sale is the one it cites, and from here on a correction gives way (`correctReceiptNumber`).
 *
 * ⚠ R3: one atomic update for all of it, lines and money, with the check that it fits inside it. Each line as the plan
 * read it, so several parts never reverse more than was sold, and what it takes per VAT rate within what the receipt
 * still holds (`fitsBudget`), so a refund citing the sale and a storno of it each take from one budget, whichever comes
 * first: of the two at once one gives way (`takeBudget` asks the reverse). Each claim carries its own age (`at`):
 * `cancelledAt` is one per sale, and a second claim refreshing it hid an older orphan. It is written only by the claim
 * that leaves nothing of the sale, which is when the sale reads as cancelled.
 */
export async function claimForStorno(original: any, stornoId: ObjectId, plan: StornoPlan): Promise<any | null> {
  const now = new Date()
  const fits: any = fitsBudget(printedByRate(original), plan.want)
  return Invoice.findOneAndUpdate(
    {
      _id: original._id, orgId: original.orgId, type: 'cash_sale', status: 'paid', 'register.stornoState': { $ne: 'full' }, ...asItWasRead(original),
      $expr: { $and: [...fits.$expr.$and, ...asPlanRead(plan.read)] },
    },
    {
      $set: { 'register.stornoState': plan.completes ? 'full' : 'partial', ...(plan.completes ? { 'register.cancelledAt': now } : {}) },
      $push: {
        'register.stornoedBy': stornoId,
        'register.stornoClaims': { $each: plan.lines.map(p => ({ stornoId, lineId: p.key, milli: p.milli, cents: p.cents, at: now })) },
        'register.refundClaims': { $each: budgetClaims(stornoId, plan.want) },
      },
    },
    { new: true },
  ).lean().exec()
}

/**
 * The update that takes one storno's claim off its sale, lines and money with it. The sale is given back with nothing
 * left on it, and a part given back leaves a sale that is no longer all reversed, whoever else is on it.
 */
function withoutClaim(id: ObjectId): any[] {
  const not = { $ne: ['$$this', id] }
  const notIts = { $ne: ['$$this.stornoId', id] }
  const others = { $filter: { input: { $ifNull: ['$register.stornoedBy', []] }, cond: not } }
  const none = { $eq: [{ $size: others }, 0] }
  const lines = { $in: [id, { $ifNull: ['$register.stornoClaims.stornoId', []] }] }
  const money = { $in: [id, { $ifNull: ['$register.refundClaims.stornoId', []] }] }
  return [{
    $set: {
      'register.stornoedBy': others,
      'register.stornoState': { $cond: [none, 'none', { $cond: [lines, 'partial', '$register.stornoState'] }] },
      'register.cancelledAt': { $cond: [{ $or: [none, lines] }, '$$REMOVE', '$register.cancelledAt'] },
      'register.stornoClaims': { $cond: [lines, { $filter: { input: '$register.stornoClaims', cond: notIts } }, '$register.stornoClaims'] },
      'register.refundClaims': { $cond: [money, { $filter: { input: '$register.refundClaims', cond: notIts } }, '$register.refundClaims'] },
    },
  }]
}

/**
 * Give the sale back: its storno never happened.
 *
 * ⚠ Only while THIS storno holds the claim. A storno whose receipt failed released the sale long
 * ago if its retry arrives after another storno claimed it; an unconditional release would hand
 * that one's claim back too, and a third storno could then refund the sale twice.
 */
export async function releaseStornoClaim(original: any, stornoId: unknown): Promise<void> {
  await Invoice.updateOne(
    { _id: original._id, orgId: original.orgId, 'register.stornoedBy': oid(stornoId) },
    withoutClaim(oid(stornoId)),
  ).exec()
}

/**
 * #454: the storno of this claim was written. Its claim is no longer an orphan whatever is found later: a sale
 * carried somewhere without its storno (an import, a move or a restore that held the storno back) has no document
 * for it there, and `releaseOrphanClaims` read that as "never written", so a press could refund it again.
 *
 * ⚠ Never fatal. The storno exists; a claim left unmarked is what every claim was before this, and its document
 * still keeps it where it is.
 */
export async function markStornoWritten(original: any, stornoId: unknown): Promise<void> {
  await Invoice.updateOne(
    { _id: original._id, orgId: original.orgId },
    { $set: { 'register.stornoClaims.$[c].written': true } },
    { arrayFilters: [{ 'c.stornoId': oid(stornoId) }] },
  ).exec()
}

/**
 * A claim on a sale whose storno was never written: the process died between `claimForStorno` and the insert.
 * Nothing printed and nothing was booked, but the journal reads it as stornoed with nothing related, the next
 * press is refused, and SUPTO 18.5 lists a cancellation that never happened. So an id in `stornoedBy` with no
 * document, on a claim older than a lease, is pulled, by whoever reads the sale next. True when one was.
 *
 * ⚠ Id by id, never the sale: several can be there, and a live insert is milliseconds behind its claim. So the
 * write is conditional on the id and on that claim's own age (`at`), in one atomic update that only gives the sale
 * back with nothing left on it. `cancelledAt` is written by the claim that took the last of the sale, so past a lease
 * it says that of every claim on it, and it is the only age a claim from before R3 has.
 */
export async function releaseOrphanClaims(sale: any, now = Date.now()): Promise<boolean> {
  const reg = sale?.register
  if (!stornoClaimed(sale) || !reg.stornoedBy?.length) return false
  const before = new Date(now - LEASE_MS)
  const written = new Set((await Invoice.find({ _id: { $in: reg.stornoedBy }, orgId: sale.orgId }, { _id: 1 }).lean().exec()).map((d: any) => String(d._id)))
  let released = false
  for (const id of reg.stornoedBy) {
    if (written.has(String(id))) continue
    const pulled = await Invoice.updateOne(
      {
        _id: sale._id, orgId: sale.orgId, 'register.stornoedBy': oid(id),
        $or: [{ 'register.stornoClaims': { $elemMatch: { stornoId: oid(id), at: { $lt: before } } } }, { 'register.cancelledAt': { $lt: before } }],
        // #454: a storno that was written, and is only not here, keeps its claim (`markStornoWritten`).
        'register.stornoClaims': { $not: { $elemMatch: { stornoId: oid(id), written: true } } },
      },
      withoutClaim(oid(id)),
    ).exec()
    if (pulled.modifiedCount) {
      logger.warn({ saleId: String(sale._id), stornoId: String(id) }, 'A storno claim with no document was released')
      released = true
    }
  }
  return released
}

/** The same, for the sales of a session as it closes: what a request that died left must not outlive its day. */
export async function releaseOrphanClaimsOfSession(orgId: string, sessionId: string): Promise<void> {
  const before = new Date(Date.now() - LEASE_MS)
  const claimed: any[] = await Invoice.find(
    {
      orgId: oid(orgId), type: 'cash_sale', 'register.sessionId': oid(sessionId), 'register.stornoState': { $in: ['full', 'partial'] },
      $or: [{ 'register.cancelledAt': { $lt: before } }, { 'register.stornoClaims.at': { $lt: before } }],
    },
    { orgId: 1, register: 1 },
  ).lean().exec()
  for (const sale of claimed) await releaseOrphanClaims(sale)
}

/** A line of a storno's return: what it sold for, as FR-07 and the digest read `totalCost`, and what it cost apart. */
interface ReturnedLine { productId: unknown; quantity: number; unitCost: number; totalCost: number; resolvedUnitCost: number }

/**
 * The storno's return (D-7): the goods go back where they left from, at the cost they left at.
 *
 * The till restocked at the SALE price, which pulled `avgCost` towards the selling price. The
 * original dispatch recorded what each line cost when it left; the return brings it back at that
 * (`returnedUnitCost`), through `confirmMovement` like every movement. If the sale moved no stock,
 * neither does its storno. A crash after the return was created finds it again by the storno's id.
 * A part brings back what its own lines name, and nothing else (`partReturned`).
 *
 * ⚠ The cost goes in `resolvedUnitCost`, which stock, the layers and the valuation entry read, and
 * `unitCost` stays the price, as on every invoice-born line (#467). At cost there, FR-07 showed a
 * returned line's cost as its value, and the period's profit kept what the customer took back.
 */
export async function returnStornoStock(userId: string, storno: any, original: any): Promise<string | undefined> {
  const r = getRepos()
  const existing: any[] = await StockMovement.find({ orgId: storno.orgId, invoiceId: storno._id, type: 'return' }).lean().exec()
  if (existing.length) {
    for (const m of existing) if (m.status === 'draft') await confirmMovement(String(m._id), r)
    return String(existing[0]._id)
  }
  const dispatches: any[] = await StockMovement.find({
    orgId: original.orgId, invoiceId: original._id, type: 'dispatch', status: 'completed',
  }).lean().exec()
  const orgId = String(storno.orgId)
  let first: string | undefined
  for (const d of dispatches) {
    const lines: ReturnedLine[] = storno.register?.storno?.partial
      ? await partReturned(orgId, d, storno, original.roundsLines === true)
      : await Promise.all((d.lines || []).map(async (l: any) => {
        const price = Number(l.unitCost) || 0
        return {
          productId: l.productId, quantity: l.quantity, unitCost: price, totalCost: movementLineValue(l.quantity, price, original.roundsLines === true),
          resolvedUnitCost: await returnedUnitCost(orgId, String(l.productId), String(d.fromWarehouseId), [l], r),
        }
      }))
    if (!lines.length) continue
    const movement = await createNumberedMovement(r, String(storno.orgId), {
      type: 'return',
      status: 'draft',
      date: new Date(),
      toWarehouseId: d.fromWarehouseId,
      ...(storno.contactId ? { contactId: storno.contactId } : {}),
      invoiceId: storno._id,
      lines,
      totalAmount: round2(lines.reduce((s: number, l: any) => s + l.totalCost, 0)),
      notes: `Storno ${storno.invoiceNumber} of ${original.invoiceNumber}`,
      createdBy: userId,
    })
    await confirmMovement(movement.id, r)
    first ??= movement.id
  }
  return first
}

/**
 * What a part brings back of one dispatch: the lines it names that left from there, at the cost that product left at.
 * A product the sale's dispatch does not carry (no stock kept on it) moved nothing, and comes back as nothing. Several
 * lines of one product are one cost, weighted, because which of them a part returns is not something the shelf knows.
 * Its price is its own line's, which is the sale's.
 */
async function partReturned(orgId: string, dispatch: any, storno: any, rounds: boolean): Promise<ReturnedLine[]> {
  const out: ReturnedLine[] = []
  for (const l of storno.lines || []) {
    if (!l.productId || (l.warehouseId && String(l.warehouseId) !== String(dispatch.fromWarehouseId))) continue
    const left = (dispatch.lines || []).filter((x: any) => String(x.productId) === String(l.productId))
    const quantity = left.reduce((s: number, x: any) => s + (Number(x.quantity) || 0), 0)
    if (!(quantity > 0)) continue
    const price = Number(l.unitPrice) || 0
    out.push({
      productId: l.productId, quantity: l.quantity, unitCost: price, totalCost: movementLineValue(l.quantity, price, rounds),
      resolvedUnitCost: await returnedUnitCost(orgId, String(l.productId), String(dispatch.fromWarehouseId), left, getRepos()),
    })
  }
  return out
}

/**
 * A storno whose request died, for its sale's next storno or its session's close. It prints nothing. What it can prove goes
 * on as proved, anything else is held, and one another run began to print since is left to it (#1566). */
export async function finishInterruptedStorno(c: RegisterContext, doc: any): Promise<any> {
  await decideInterrupted(c, doc, 'The storno was interrupted before its receipt printed.')
  if (await Invoice.exists({ _id: doc._id, 'register.fiscal.state': 'pending' }).exec()) return doc
  return runStornoSteps({ ...c, printer: null }, String(doc._id))
}

/**
 * A text sale's storno (#467): a slip, as the sale's was, with „Сторно на бон № …" under its lines, as a refund's
 * storno prints one, on the device that printed the sale. No УНП: nothing on a device cites it. In its turn, as a
 * fiscal storno: a close finds it, or it finds the close.
 *
 * ⚠ Only on a device that still says it is not fiscalized: a fiscalized one never prints text, and holds no record of
 * the sale a storno of its own would cite. There, or where the device cannot say, nothing prints and the storno is
 * booked as one of a text sale always was (`none`). A slip that fails gives the sale back, as a sale's does: it has
 * no legal weight, and the next press prints it again.
 */
async function printStornoSlip(printer: RegisterPrinter, doc: any): Promise<any> {
  return printInTurn(printer, doc, async (fresh) => {
    fresh = await numberInTurn(String(fresh.orgId), fresh)
    if (fresh.register?.fiscal?.state !== 'pending') return fresh
    if (fresh.register?.sessionId && !(await POSSession.exists({ _id: fresh.register.sessionId, status: 'open' }).exec())) {
      return couldNotPrint(fresh, 'The session closed before this storno could print.')
    }
    const mode = await receiptMode(printer).catch((e: any) => {
      logger.warn({ documentId: String(fresh._id), error: e?.message }, 'The device could not say how it prints: the storno of a text sale prints nothing')
      return undefined
    })
    if (mode !== 'text' || !printer.printsText) return setRegister(fresh._id, { fiscal: { state: 'none' }, receiptText: null }, { 'register.fiscal.state': 'pending', ...sameAttempt(fresh) })
    await registerOpeningFloat(printer, fresh.register?.sessionId)
    const begun = await beginPrint(fresh)
    if (!begun) return assertOurs(fresh, await Invoice.findById(fresh._id).lean().exec())
    try {
      await printer.printText(fresh)
      await printer.reached()
      logger.info({ documentId: String(fresh._id), number: fresh.invoiceNumber }, 'Storno printed (non-fiscal text mode)')
      return recordPrinted(begun, undefined)
    } catch (e: any) {
      await leaveText(printer, begun)
      logger.error({ documentId: String(fresh._id), error: e?.message }, 'Storno slip printing FAILED')
      await printer.failed().catch(() => {})
      return endFailed(begun, e?.message)
    }
  }, { refuseOwedZ: true })
}

/**
 * A storno that has not started, and whose sale no longer names it. Past a lease a claim with no document is
 * pulled (`releaseOrphanClaims`), so a request that stalled that long between its claim and its insert wakes
 * with no claim, and another storno may hold the sale by now. Going on, that is two stornos of one sale. A
 * copied row never claimed anything, and its sale may not name it.
 */
function lostItsClaim(doc: any, original: any): boolean {
  const state = doc.register?.fiscal?.state
  if ((state !== 'pending' && state !== 'none') || doc.register?.legacy) return false
  return !(original.register?.stornoedBy ?? []).some((id: unknown) => String(id) === String(doc._id))
}

/**
 * Run whatever the storno has not done yet, then mark it complete.
 *
 * ⚠ #145: nothing is refunded until the device's answer is known.
 * - **`failed`**, proved to have left nothing: the sale is given back, the storno voided, and the operator told to retry.
 * - **`unknown`** may be on the device, so it is neither of those: it keeps its claim on the sale, books
 *   no refund, no stock and no session totals, and is held (`holdInDoubt`). Voided and given back, the
 *   next press printed a second fiscal storno. A person settles it (`settleInDoubt`).
 */
export async function runStornoSteps(c: RegisterContext, id: string, leased?: any): Promise<any> {
  let doc: any = assertLeaseOurs(leased, await Invoice.findOne({ _id: oid(id), orgId: oid(c.orgId) }).lean().exec())
  if (!doc) throw new RegisterRefusal(404, { message: 'Storno not found' })
  const original: any = await Invoice.findOne({ _id: doc.relatedInvoiceId, orgId: doc.orgId }).lean().exec()
  if (!original) throw new RegisterRefusal(404, { message: 'Original transaction not found' })
  // A person's to settle: nothing more happens to it here, whoever comes back to it.
  if (doc.register?.fiscal?.inDoubt) return doc
  // FR-9.12: one that prints gives way to an owed Z in its turn with nothing drawn: its number and УНП come after it.
  if (isPendingNumber(doc.invoiceNumber) && !(c.printer && doc.register?.fiscal?.state === 'pending')) {
    const numbered = await numberPending(c.orgId, doc)
    if (!numbered) {
      // Past its print it stands, under its placeholder, for the next touch. Before it, it never was.
      if (doc.register?.fiscal?.state === 'pending' || doc.register?.fiscal?.state === 'none') await giveWay(doc)
      throw new RegisterRefusal(409, { message: 'Could not allocate the cash-register number after 3 attempts' })
    }
    doc = numbered
  }

  if (lostItsClaim(doc, original)) doc = await couldNotPrint(doc, 'Another storno of this sale took over from this one, which had stopped before it started.')
  // ⚠ With nothing to print there is no turn to look in, so it looks here: once it is written, as a sale does.
  if (doc.register?.fiscal?.state === 'none' && notStarted(doc) && !(await sessionIsOpen(doc))) {
    doc = await couldNotPrint(doc, 'The session closed before this storno could be booked.')
  }

  if (doc.register?.fiscal?.state === 'pending' && doc.register.fiscal.mode === 'text') {
    doc = c.printer
      ? await printStornoSlip(c.printer, doc)
      : await couldNotPrint(doc, 'The fiscal device is no longer connected, so the storno was not printed.')
  } else if (doc.register?.fiscal?.state === 'pending') {
    if (!c.printer) {
      doc = await couldNotPrint(doc, 'The fiscal device is no longer connected, so the storno was not printed.')
    } else {
      const printer = c.printer
      doc = await printInTurn(printer, doc, async (fresh) => {
        fresh = await numberInTurn(c.orgId, fresh)
        if (fresh.register?.fiscal?.state !== 'pending') return fresh
        // In the turn, as a receipt does: a close finds this storno, or this storno finds the close.
        // A refund that prints after the Z leaves a drawer that was already counted.
        if (fresh.register?.sessionId && !(await POSSession.exists({ _id: fresh.register.sessionId, status: 'open' }).exec())) {
          return couldNotPrint(fresh, 'The session closed before this storno could print.')
        }
        if (!fresh.register?.unp) fresh = assertOurs(fresh, await setRegister(fresh._id, { unp: await generateUNP(c.orgId, printer.deviceNumber, c.user.operatorCode as string) }))
        return printOnce(printer, fresh, async () => {
          const receiptNo = await printer.printStorno(fresh, original)
          await printer.reached()
          logger.info({ documentId: id, unp: fresh.register?.unp, receiptNo }, 'Storno fiscal receipt printed')
          return receiptNo
        })
      }, { refuseOwedZ: true })
    }
  }

  assertDecided(doc)
  if (doc.register?.fiscal?.state === 'unknown') return holdInDoubt(doc)
  if (doc.register?.fiscal?.state === 'failed') {
    doc = await givingUp(doc) // ⚠ its first run may have found meanwhile that it printed (#1617)
    if (doc.status === 'voided') return doc // given up already, or removed by the run that ended it: no number is drawn for it
    if (isPendingNumber(doc.invoiceNumber)) doc = (await numberUnprinted(c.orgId, doc)) ?? doc // a turn that never came
    if (doc.register.movementId) await takeBackReturned(c, doc) // an older version's, held after its goods came back
    await releaseStornoClaim(original, doc._id)
    return voidGivenUp(doc, c.user.id, 'storno_receipt_not_printed')
  }

  const sessionId = doc.register?.sessionId ? String(doc.register.sessionId) : undefined
  const booked = bookedOnItsSession(doc)
  if (sessionId && booked) {
    await applySessionTotals(doc, sessionId, booked)
    doc = await Invoice.findById(doc._id).lean().exec()
  }

  if (!doc.register?.movementId && !doc.register?.stockError) {
    try {
      const movementId = await returnStornoStock(c.user.id, doc, original)
      if (movementId) doc = await setRegister(doc._id, { movementId: oid(movementId) })
    } catch (e: any) {
      logger.error({ documentId: id, error: e?.message }, 'Storno stock return failed')
      doc = await setRegister(doc._id, { stockError: e?.message })
    }
  }

  const done: any = await Invoice.findOneAndUpdate(
    { _id: doc._id, completedAt: { $exists: false } },
    { $set: { completedAt: new Date() }, $unset: { leaseUntil: 1 } },
    { new: true },
  ).lean().exec()
  if (done) {
    createAuditEntry({
      orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode, action: 'storno', module: c.audit.module,
      entityType: c.audit.entityType, entityId: String(done._id),
      entityName: `${done.invoiceNumber} (storno of ${original.invoiceNumber})`, unpNumber: done.register?.unp,
    })
  }
  return done ?? Invoice.findById(doc._id).lean().exec()
}

