/**
 * #1553, part B: the receipt of a till sale nothing was ever sent of, printed later because a person asks, at most once.
 *
 * ⚠ RULED (goran, 2026-12-23): only while the sale's own session is open. After its close the receipt would stand in
 * another day's Z, so nothing offers it any more and the screens say only that the sale has no receipt.
 *
 * Two kinds, both proved not printed by having no `fiscal.attemptedAt`, which is stored before a document's first command:
 *  - `pending`, its request dead: it goes on through its retry's own path (`resumeKeyedSale`), which prints it and runs
 *    what is left of it. ⚠ `kept`: there is no basket here to ring up again, so nothing that refuses it removes it.
 *  - `failed`, finished: its money and its stock are booked. Only the receipt is printed, claimed inside the device's
 *    turn, so of two presses one prints and the other finds it printed.
 *
 * What only the door has (the device, the session, who sold) it hands in: `api/src/invoicing/lib/print-later.ts`.
 */
import { Invoice, User } from 'db/models'
import { LEASE_MS, leaseClock } from '../hot-path-key.js'
import { saleProgress } from './in-doubt.js'
import { isPendingNumber } from './pending-number.js'
import { NOTHING_SENT, SALE_RECEIPT_PRINTING, STILL_AT_WORK, neverSent, notNow, printingLater, resumeKeyedSale } from './unsent-sale.js'
import {
  RegisterRefusal, SESSION_CLOSING, decideSaleMode, originOf, printSaleStep, runSaleSteps, sessionIsOpen, stornoClaimed, type RegisterContext, type RegisterUser,
} from './register.service.js'

/** Nothing of this sale was ever sent to a printer, nothing of it was reversed, and it is LGR's own till sale. The session is the door's to ask. */
export function withoutReceipt(doc: any): boolean {
  const reg = doc?.register
  return doc?.type === 'cash_sale' && doc.status === 'paid' && !!reg?.sessionId && !reg.legacy && originOf(doc) !== 'import'
    && (reg.fiscal?.state === 'pending' || reg.fiscal?.state === 'failed') && !reg.fiscal.attemptedAt && !reg.fiscal.inDoubt
    && !stornoClaimed(doc) && !reg.stornoedBy?.length && !reg.refundClaims?.length
}

/** The same as a filter: what the claim asks in one atomic update, and what the lists are read with. */
export const WITHOUT_RECEIPT = {
  type: 'cash_sale', status: 'paid', 'register.sessionId': { $exists: true }, 'register.legacy': { $exists: false }, 'register.origin': { $ne: 'import' },
  'register.fiscal.state': { $in: ['pending', 'failed'] }, 'register.fiscal.attemptedAt': null, 'register.fiscal.inDoubt': { $ne: true },
  'register.stornoState': { $nin: ['full', 'partial'] }, 'register.stornoedBy.0': { $exists: false }, 'register.refundClaims.0': { $exists: false },
}

/** Somebody is at it now: its own request, or a person's print of it. */
export function atWork(doc: any, now = Date.now()): boolean {
  return saleProgress(doc, now) === 'live' || printingLater(doc, now)
}

/** A sale without a receipt as the till and the close show it. `running`: its request may still be at work, so it is not offered yet. */
export interface UnsentSale { id: string; number: string | null; total: number; currency: string; at: string; running?: true }

export const NO_OPERATOR = { code: 'seller_no_operator', message: 'Whoever rang this sale up has no operator code, and a fiscal receipt names its operator.' } as const

/** Who sold it, as the УНП and the receipt name them: ⚠ never who presses. The code is the one the sale was rung up with. */
export async function sellerOf(orgId: string, doc: any): Promise<RegisterUser> {
  const id = String(doc.createdBy ?? doc.register?.cashierId)
  const u: any = await User.findOne({ _id: id, orgId }, { firstName: 1, lastName: 1, operatorCode: 1 }).lean().exec()
  return { id, firstName: u?.firstName, lastName: u?.lastName, operatorCode: doc.register?.operatorCode ?? u?.operatorCode }
}

/** The sales of these sessions that nothing was sent of. The caller asks it of open sessions only. */
export async function unsentSales(orgId: string, sessionIds: unknown[]): Promise<UnsentSale[]> {
  if (!sessionIds.length) return []
  const Id = Invoice.base.Types.ObjectId
  const docs: any[] = await Invoice.find(
    { ...WITHOUT_RECEIPT, type: 'cash_sale', orgId: new Id(orgId), 'register.sessionId': { $in: sessionIds.map(s => new Id(String(s))) } },
    { type: 1, status: 1, invoiceNumber: 1, total: 1, currency: 1, createdAt: 1, leaseUntil: 1, completedAt: 1, tags: 1, reference: 1, register: 1 },
  ).sort({ _id: 1 }).lean().exec()
  return docs.filter(withoutReceipt).map(d => ({
    id: String(d._id), number: isPendingNumber(d.invoiceNumber) ? null : d.invoiceNumber, total: d.total, currency: d.currency || 'EUR', at: new Date(d.createdAt).toISOString(),
    ...(atWork(d) ? { running: true as const } : {}),
  }))
}

/** Its lease is nobody's, or its holder's process died: a filter on a sale. */
const leaseFree = (now = new Date()) => [{ leaseUntil: null }, { leaseUntil: { $lt: now } }]

/**
 * Ends as `failed` each finished sale whose later print died between its claim and its first command, for the close of its
 * session (`{ 'register.sessionId' }`) and for its storno (`{ _id }`): nothing was sent, and nobody is at it. ⚠ Never one with
 * `attemptedAt`: that one may have printed, and a person says. True when one was.
 */
export async function endUnsentPrints(orgId: string, which: Record<string, unknown>): Promise<boolean> {
  const ended = await Invoice.updateMany(
    { ...WITHOUT_RECEIPT, ...which, orgId, 'register.fiscal.state': 'pending', completedAt: { $exists: true }, $or: leaseFree() },
    { $set: { 'register.fiscal.state': 'failed', 'register.fiscal.error': NOTHING_SENT, 'register.receiptError': NOTHING_SENT }, $unset: { leaseUntil: 1 } },
  ).exec()
  return ended.modifiedCount > 0
}

/** The same for the one sale a storno is about to reverse. */
export const endUnsentPrintOf = async (sale: any): Promise<boolean> =>
  neverSent(sale) && await endUnsentPrints(String(sale.orgId), { _id: sale._id })

/** A storno lost its claim. ⚠ Not to another storno but to a print: what it decided (does it print?) no longer holds, so it stops. */
export async function assertNotPrintedSince(original: any): Promise<void> {
  const now: any = await Invoice.findOne({ _id: original._id, orgId: original.orgId }, { 'register.fiscal.state': 1, 'register.stornoState': 1 }).lean().exec()
  if (!now || now.register?.stornoState === 'full' || now.register?.fiscal?.state === original.register?.fiscal?.state) return
  throw new RegisterRefusal(409, { ...SALE_RECEIPT_PRINTING })
}

/** A `pending` one, by its retry's own path. True when THIS press printed it. */
export async function resumeUnsent(doc: any, context: () => Promise<RegisterContext>, door: (c: RegisterContext) => Promise<void>): Promise<{ doc: any; ran: boolean }> {
  let ran = false
  try {
    const done = await resumeKeyedSale(doc, doc.requestHash, context, door, (c, id, leased) => {
      ran = true
      return runSaleSteps(c, id, { resumed: true, kept: true, leased })
    })
    return { doc: done, ran }
  } catch (e: unknown) {
    if (e instanceof RegisterRefusal && e.body.zOwed) throw new RegisterRefusal(409, e.body.zOwed as Record<string, unknown>)
    // Said for a till that holds a key; a person at the journal holds none.
    if (e instanceof RegisterRefusal && e.body.code === 'idempotency_in_progress') throw notNow({ code: e.body.reason === 'receipt_not_sent' ? e.body.why : 'sale_in_progress', waits: e.body.waits })
    throw e
  }
}

/**
 * The claim of a later print, held while it runs: the lease it wrote is its name, so it renews and gives back only its own.
 * A device that answers late takes minutes, and a lease that lapsed under it would let a storno or a second print in.
 * Answers what stops it, which answers the lease as it stands.
 */
export function holdPrint(where: Record<string, unknown>, lease: Date, everyMs = LEASE_MS / 3): (() => Promise<Date>) & { stoodStill: () => boolean } {
  const clock = leaseClock()
  let mine = lease
  let last: Promise<unknown> = Promise.resolve()
  const timer = setInterval(() => {
    last = last.then(async () => {
      const landed = clock.renewing()
      const next = new Date(Date.now() + LEASE_MS)
      const renewed = await Invoice.updateOne({ ...where, leaseUntil: mine }, { $set: { leaseUntil: next } }).exec()
      if (!renewed.matchedCount) return
      mine = next
      landed()
    }).catch(() => { /* the next one, or the lease lapses, which is the safe way round */ })
  }, everyMs)
  timer.unref?.()
  return Object.assign(async () => {
    clearInterval(timer)
    await last
    return mine
  }, { stoodStill: clock.stoodStill })
}

/** Another run is at this receipt now. */
const beingPrinted = () => notNow({ code: 'receipt_printing', message: 'It is being printed already.' })

/** A finished one: its receipt alone, claimed in the device's turn. True when THIS press sent it. */
export async function printUnsent(c: RegisterContext, id: unknown): Promise<{ doc: any; ran: boolean }> {
  const printer = c.printer!
  const where = { _id: id, orgId: c.orgId }
  try {
    return await printer.operation(async () => {
      const lease = new Date(Date.now() + LEASE_MS)
      // ⚠ One `pending` is another run's until its lease lapses: a turn is one process's, and the other may be elsewhere.
      const before: any = await Invoice.findOneAndUpdate(
        { ...where, ...WITHOUT_RECEIPT, completedAt: { $exists: true }, $or: [{ 'register.fiscal.state': 'failed' }, ...leaseFree()] },
        { $set: { 'register.fiscal.state': 'pending', leaseUntil: lease }, $unset: { 'register.fiscal.error': 1, 'register.receiptError': 1 } },
      ).lean().exec()
      if (!before) {
        const doc: any = await Invoice.findOne(where).lean().exec()
        if (printingLater(doc)) throw beingPrinted()
        return { doc, ran: false }
      }
      const stop = holdPrint(where, lease)
      try {
        // Asked in the turn, as a new sale asks it: a close takes its session first and its Z after, in a turn of its own.
        if (!(await sessionIsOpen(before))) throw new RegisterRefusal(409, { ...SESSION_CLOSING })
        // #1617: from here on every command asks how old the claim is.
        const held = <T>(step: () => Promise<T>) => printer.operation(step, { stoodStill: stop.stoodStill })
        const decided = await held(async () => decideSaleMode(c, printer, await Invoice.findOne(where).lean().exec()))
        // ⚠ Claimed with no attempt, so one that stands here is another run's: never taken for this one's interrupted print.
        const lost = (d: any) => d.register?.fiscal?.state === 'pending' && !!d.register.fiscal.attemptedAt
        if (lost(decided)) throw beingPrinted()
        const doc = decided.register?.fiscal?.state === 'pending' ? await held(() => printSaleStep(c, decided)) : decided
        // ⚠ And after it: a print that failed before its own attempt answers the document as another run has it by now (`endFailed`).
        if (lost(doc)) throw beingPrinted()
        return { doc, ran: true }
      } catch (e) {
        // ⚠ Only while nothing was sent and the claim is still this one's: from `attemptedAt` on, what it left behind is a
        // person's to settle, never `failed`.
        const said = before.register.receiptError ?? NOTHING_SENT
        await Invoice.updateOne(
          { ...where, 'register.fiscal.state': 'pending', 'register.fiscal.attemptedAt': null, leaseUntil: await stop() },
          { $set: { 'register.fiscal.state': 'failed', 'register.fiscal.error': before.register.fiscal.error ?? said, 'register.receiptError': said } },
        ).exec()
        throw e
      } finally {
        await Invoice.updateOne({ ...where, leaseUntil: await stop() }, { $unset: { leaseUntil: 1 } }).exec()
      }
    })
  } catch (e: any) {
    // Its turn never came: the device is busy, owes a Z that did not print, or its till is updating.
    if (e?.zOwed && e.refusal) throw new RegisterRefusal(409, { ...e.refusal, message: e.message })
    // Another run began it after this one's claim (`assertOurs`).
    if (e instanceof RegisterRefusal && e.body.code === STILL_AT_WORK.code) throw beingPrinted()
    if (e?.code === 'device_busy') throw notNow({ code: e.reason === 'till_updating' ? 'till_updating' : e.code, message: e.message, waits: e.waits })
    throw e
  }
}
