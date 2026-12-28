/**
 * #1553: a till sale whose request died before anything of it was sent to the printer: written and paid, its receipt
 * still `pending`, with no `fiscal.attemptedAt`, which is stored before a document's first command. That is proof that
 * nothing printed, so it stays printable: by its own keyed retry (`resumeKeyedSale`), at most once.
 *
 * ⚠ What may have been sent (`attemptedAt`) is none of this: it is `printOnce`'s to judge, and nothing here prints it.
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { Invoice, POSSession } from 'db/models'
import { LEASE_MS } from '../hot-path-key.js'
import { attemptIs } from './held.js'
import { notStarted } from './owed-z-sale.js'
import type { RegisterPrinter } from './printer.js'
import { RegisterRefusal, SESSION_CLOSING, rollBack, runSaleSteps, setRegister, settleKeyedDocument, type RegisterContext } from './register.service.js'

/** What stands on a sale finished with nothing sent (its close, its storno, a shop that sells without a printer). */
export const NOTHING_SENT = 'The sale stopped before anything was sent to the fiscal printer, so its receipt was not printed.'

/** #1712: what stands on a sale made while the shop's printer was away, where the org sells without it. The till says it by `receiptCode`. */
export const PRINTER_AWAY = 'The fiscal printer was not connected when the sale was made, so its receipt was not printed.'

/**
 * That sale, while its receipt is still not out. ⚠ The device may have printed one by hand meanwhile, so whoever prints it is asked first.
 * ⚠ By its own field, never by the error's text: a later print that failed, a retry and a close each write another over that.
 */
export const madeWithPrinterAway = (doc: any): boolean =>
  !!doc?.register?.printerAway && ['pending', 'failed'].includes(doc.register.fiscal?.state) && !doc.register.fiscal.attemptedAt

/** #1712: a print of it asked for without that question answered: from a page left open, or by a program. Nothing is sent. */
export const BY_HAND_NOT_ANSWERED = {
  code: 'receipt_by_hand_not_answered',
  message: 'The fiscal printer was not connected to LGR when this sale was made, so its receipt may have been printed by hand on the device. Nothing was printed now. Look for that receipt first. If there is none, load this page again and print it from there.',
} as const

/** Nothing of this sale was ever sent to a printer, and nothing has decided that it will not be. */
export function neverSent(doc: any): boolean {
  return doc?.type === 'cash_sale' && doc.register?.fiscal?.state === 'pending' && !doc.register.fiscal.attemptedAt
}

/** A finished sale whose receipt a person prints now (`print-later.ts`): its lease is that print's, whatever it prints. */
export function printingLater(doc: any, now = Date.now()): boolean {
  return doc?.type === 'cash_sale' && !!doc.completedAt && doc.register?.fiscal?.state === 'pending' && !!doc.leaseUntil && new Date(doc.leaseUntil).getTime() >= now
}

/** What a storno hears meanwhile, and one that read the sale before that print and claims it after. True of both. */
export const SALE_RECEIPT_PRINTING = {
  code: 'sale_receipt_printing',
  message: 'The receipt of this sale is being printed, or has just been. Nothing was reversed. Try again in a moment.',
} as const

/**
 * What a storno's claim asks of its sale: the print state it was decided from. Printed since (`print-later.ts`), the
 * storno would print none, and the refund would leave with nothing on the device (#281). Null matches a sale with no state.
 */
export function asItWasRead(original: any): Record<string, unknown> {
  return { 'register.fiscal.state': original?.register?.fiscal?.state ?? null }
}

/**
 * What a write of the register block asks of the document as it stands. ⚠ Two runs can hold one sale: a print whose lease
 * lapsed under it (its process stood still, its bridge went to another) wakes after the other printed. It writes neither
 * "failed" nor another УНП over that.
 */
export function notOverPrinted(set: Record<string, unknown>): Record<string, unknown> {
  const before = 'unp' in set || 'fiscal.mode' in set || ('fiscal.state' in set && set['fiscal.state'] !== 'printed')
  return { ...(before ? { 'register.fiscal.state': { $ne: 'printed' } } : {}), ...('unp' in set ? { 'register.unp': { $in: [null, ''] } } : {}) }
}

/**
 * What the record of a print asks of its document: that no person settled meanwhile what it printed. ⚠ A run can wake long
 * after its lease (its process stood still), and the number off the slip is what a storno may cite by then. One settled "not
 * printed" takes it: that it printed is news. So does a payment's receipt settled with no number; a sale with none was printed by hand.
 * ⚠ Not one being given up: what it held is going back (`givingUp`, #1617).
 */
export function notOverSettled(doc: any): Record<string, unknown> {
  return doc?.type === 'cash_sale' ? { 'register.settled.printed': { $ne: true } } : { 'register.settled.receiptNumber': { $in: [null, ''] }, 'register.cancelledAt': null }
}

/** The document's attempt as this run read it: another's that began since is that run's to judge. */
export function sameAttempt(doc: any): Record<string, unknown> {
  return { 'register.fiscal.attemptedAt': doc.register?.fiscal?.attemptedAt ?? null }
}

/**
 * ⚠ The one write that lets a document print: `attemptedAt`, before its first command, only while it is still `pending`
 * and nobody else began since it was read. Of two runs one gets it, and null means: send nothing.
 */
export async function beginPrint(doc: any, counterBefore?: number, memoryNumber?: string): Promise<any | null> {
  const begun: any = await Invoice.findOneAndUpdate(
    { _id: doc._id, status: { $ne: 'voided' }, 'register.fiscal.state': 'pending', ...sameAttempt(doc) },
    {
      $set: {
        'register.fiscal.attemptedAt': new Date(), ...(counterBefore === undefined ? {} : { 'register.fiscal.counterBefore': counterBefore }),
        ...(memoryNumber ? { 'register.fiscal.memoryNumber': memoryNumber } : {}),
      },
      // ⚠ #1650: never the number an earlier attempt met: the memory, or the device, may be another one by now.
      ...(memoryNumber ? {} : { $unset: { 'register.fiscal.memoryNumber': 1 } }),
    },
    { new: true },
  ).lean().exec()
  if (begun) attemptIs(begun.register.fiscal.attemptedAt)
  return begun
}

/**
 * #1650: `begun` with the memory's number as the device says it now that the receipt went out, or tried to: a print that began
 * before LGR had it may know it by its end. What it said at the beginning stands where it says nothing now.
 */
export function withMemory(begun: any, printer: RegisterPrinter): any {
  const memoryNumber = printer.memoryNumber?.()
  return memoryNumber ? { ...begun, register: { ...begun.register, fiscal: { ...begun.register.fiscal, memoryNumber } } } : begun
}

/** That number, for the write that says a receipt printed, or may have. */
export const memoryOf = (doc: any): Record<string, string> =>
  doc.register?.fiscal?.memoryNumber ? { 'register.fiscal.memoryNumber': doc.register.fiscal.memoryNumber } : {}

/**
 * What ends or removes a document asks of it: that it is no further than this run read it. ⚠ A storno that prints nothing has no
 * attempt to tell two runs apart: one that was finished meanwhile, its refund booked, was ended as `failed` when its session had
 * closed, and its sale given back for a second refund (#1608). Its state tells one booked that way since, its totals one that is
 * being finished, and its end one whose session had closed, which has no totals. ⚠ And its number: one another run drew since would
 * leave with it, and none may be missing (SUPTO, #1617).
 */
export function noFurther(doc: any): Record<string, unknown> {
  return { ...sameAttempt(doc), invoiceNumber: doc.invoiceNumber, 'register.fiscal.state': doc.register?.fiscal?.state ?? null, completedAt: doc.completedAt ?? null, 'register.sessionTotalsApplied': doc.register?.sessionTotalsApplied ?? null }
}

/**
 * Not printed. ⚠ Of the attempt this run made or read, and no other: `doc` as `beginPrint` wrote it, where this run printed (#1592).
 * An attempt is enough to tell: a sale the close booked as `unknown` meanwhile is `failed` once its own run knows it. And one
 * held for a person meanwhile is in doubt no longer, as one that printed is not (`recordPrinted`): this run ends it now (#1608).
 */
export async function endFailed(doc: any, reason: string): Promise<any> {
  const only = doc.register?.fiscal?.attemptedAt ? sameAttempt(doc) : noFurther(doc)
  const ended = await setRegister(doc._id, { 'fiscal.state': 'failed', 'fiscal.error': reason, receiptError: reason }, only)
  if (ended?.register?.fiscal?.state !== 'failed' || !ended.register.fiscal.inDoubt) return ended
  return await Invoice.findOneAndUpdate(
    { _id: doc._id, 'register.fiscal.state': 'failed', 'register.fiscal.inDoubt': true },
    { $unset: { 'register.fiscal.inDoubt': 1 }, $set: { leaseUntil: new Date(Date.now() + LEASE_MS) } },
    { new: true },
  ).lean().exec() ?? ended
}

/** Another run is at this request's document. ⚠ A client keeps its key on this code alone (`isOutcomeUnknown`), so the same press gets what that run did. */
export const STILL_AT_WORK = { code: 'idempotency_in_progress', message: 'This request is still being processed — retry with the same Idempotency-Key.' } as const

/**
 * `now`, the document as this run reads it again, while it is still this run's. `read`: as it read it before it waited, for
 * its number, its turn or the device. An attempt that is there only now is another run's. ⚠ Asked of every such read before
 * anything is done with it: taken for this run's own interrupted print it was judged, held, or sent a second time (#1566, #1608).
 */
export function assertOurs(read: any, now: any): any {
  const [was, is] = [read, now].map(d => d?.register?.fiscal?.attemptedAt)
  if (is && new Date(is).getTime() !== new Date(was ?? 0).getTime()) throw new RegisterRefusal(409, { ...STILL_AT_WORK })
  return now
}

/**
 * The same of a run's first read. `leased`: the document as the write that took its lease answered it, or its insert. The lease
 * is its own token: it lapsed under this run and another took it, or that one is done and gave it back. ⚠ An attempt
 * begun in between is in the first read already, so nothing after it could tell (#1608).
 */
export function assertLeaseOurs(leased: any, now: any): any {
  if (leased && now && +new Date(leased.leaseUntil ?? 0) !== +new Date(now.leaseUntil ?? 0)) throw new RegisterRefusal(409, { ...STILL_AT_WORK })
  return now
}

/**
 * Asked right after a receipt or a refund took what it holds (its money on the invoice, its claim on the receipt it cites): that
 * nobody printed it, gave it up or removed it since, for whoever did gave back what it held, and what is put there after that stays
 * for good (#1608). ⚠ By its print's state and not its end: that is decided first, and given back after. `giveBack` hears
 * that state, none for one removed: a document has one hold and one claim, whichever run put them there, and one that is not
 * given up may still need them.
 */
export async function assertStillPending(doc: any, giveBack: (state: string | undefined) => Promise<unknown>): Promise<void> {
  const now: any = await Invoice.findById(doc._id, { 'register.fiscal.state': 1 }).lean().exec()
  const state: string | undefined = now?.register?.fiscal?.state
  if (state === 'pending') return
  await giveBack(state)
  throw new RegisterRefusal(409, { ...STILL_AT_WORK })
}

/**
 * A document's print step is over. ⚠ One still `pending` was not printed by this run: another's attempt landed first
 * (`beginPrint`), and that run decides whether it printed and books it. So this one books nothing, gives nothing back and
 * ends nothing (#1566).
 */
export function assertDecided(doc: any): void {
  if (!doc || doc.register?.fiscal?.state === 'pending') throw new RegisterRefusal(409, { ...STILL_AT_WORK })
}

/** Why a receipt a person asked for does not print now, in one code: the sale stays exactly as it was, and the same press prints it later. */
export function notNow(refused: { code?: unknown; message?: unknown; waits?: unknown }): RegisterRefusal {
  return new RegisterRefusal(409, {
    code: 'receipt_not_now',
    ...(refused.code ? { why: String(refused.code) } : {}),
    ...(typeof refused.waits === 'boolean' ? { waits: refused.waits } : {}), // #1566: as `receiptNotSent` keeps it
    message: `The receipt was not sent to the fiscal printer, and the sale is as it was. ${refused.message ?? ''}`.trim(),
  })
}

/** Why it cannot print now, by the code its door or its turn refused with: a door's own words say that nothing was written. */
const WHY: Record<string, string> = {
  fiscal_device_not_connected: 'The fiscal printer is not connected.',
  till_updating: 'The till that carries the fiscal printer is updating.',
  session_closing: 'The session is being closed.',
}
const UPDATE_WAITS = 'The till that carries the fiscal printer waits for its update to be ended. If it does not sell again within a few minutes, an administrator can release its devices on the Desktops page.'

/**
 * The sale stands, its receipt does not, and the same request prints it later. ⚠ The code is the one of a request not
 * finished yet, on purpose: a till keeps its key and its basket on that code alone (`isOutcomeUnknown`), a page from
 * before this one too. On any other it drops the key, and the next press sells the basket a second time.
 */
export function receiptNotSent(refused: { code?: unknown; message?: unknown; waits?: unknown }): RegisterRefusal {
  const why = String(refused.code ?? '')
  // #1540: past its update's 2 minutes only the till's word or an administrator ends it, and the retry says so too (#1566).
  const waits = typeof refused.waits === 'boolean' ? refused.waits : undefined
  return new RegisterRefusal(409, {
    code: 'idempotency_in_progress',
    reason: 'receipt_not_sent',
    ...(why ? { why } : {}),
    ...(waits === undefined ? {} : { waits }),
    message: `The sale is recorded, but nothing of it was sent to the fiscal printer yet. ${waits ? UPDATE_WAITS : WHY[why] ?? refused.message ?? ''} Retry with the same Idempotency-Key once the printer is free: the receipt prints then, and the sale is not made twice.`,
  })
}

/**
 * A resumed sale whose turn on the device did not come, nothing sent: left as its request left it, its lease given back
 * so that the next retry can take it, and the refusal to throw. ⚠ The lease lapses, it is never unset: with none the
 * back office reads the document as finished (`settleCreate`).
 */
export async function leaveUnsent(doc: any, e: any): Promise<RegisterRefusal> {
  await lapse(doc)
  const refusal = receiptNotSent({ code: e?.reason === 'till_updating' ? 'till_updating' : e?.code, message: e?.message })
  if (e?.zOwed && e.refusal) refusal.body.zOwed = { ...e.refusal, message: e.message }
  return refusal
}

/** One a person prints later (`print-later.ts`), whose session stopped taking anything: it stays, and is never removed. */
export async function keepUnsent(doc: any): Promise<never> {
  await lapse(doc)
  throw new RegisterRefusal(409, { ...SESSION_CLOSING })
}

/**
 * A sale with a УНП whose turn did not come (its session closes, its device owes a Z): it is never removed, so its till hears
 * that it stands, and why its receipt waits (#1617). ⚠ `read`: as this run first read it. A УНП drawn since is another run's, which is about to print it.
 */
export async function keepDrawn(read: any, e: { code?: unknown; message?: unknown; zOwed?: unknown; refusal?: unknown }): Promise<never> {
  if (!read.register?.unp) throw new RegisterRefusal(409, { ...STILL_AT_WORK })
  throw await leaveUnsent(read, e)
}

/** The same, when its number could not be drawn: its session is open, and the same press tries again. */
export async function keepUnnumbered(doc: any): Promise<never> {
  await lapse(doc)
  throw notNow({ code: 'number_not_drawn', message: 'Its number could not be allocated after 3 attempts.' })
}

/** What a new sale, or a storno, sent to a closed session hears: the till says it in its own language by the code (#1721). */
export const SESSION_CLOSED = { code: 'session_closed', message: 'Session is closed' } as const

/** What a request with such a key hears. ⚠ Final: a till ends the sale on it and offers it no more. */
export const SALE_CANCELLED = {
  code: 'sale_cancelled',
  message: 'This sale was cancelled at the till because it had no answer. Nothing was rung up or printed. If the customer is still there, ring the basket up again as a new sale.',
} as const

/**
 * The sale's half of `cancel-sale.ts`: a new one, just inserted, whose key was refused meanwhile goes, and says so. ⚠ Only under the lease it was
 * inserted with. One that stood still here until its lease lapsed may have been taken over, and its till told that it stands.
 * `later` (#1721): any other run of it, for the request that wrote it may have died before this look. Then only a cancel that told its till
 * "there is no such sale" (`done`) takes it away: one that found it told that it stands.
 */
export async function giveWayToACancel(doc: any, later = false): Promise<void> {
  if (!doc.clientKey || !doc.register?.sessionId) return
  const refused = later ? { refusedSales: { $elemMatch: { key: doc.clientKey, done: { $exists: true } } } } : { 'refusedSales.key': doc.clientKey }
  if (!await POSSession.exists({ _id: doc.register.sessionId, orgId: doc.orgId, ...refused }).exec()) return
  await rollBack(doc, { leaseUntil: doc.leaseUntil })
  throw new RegisterRefusal(409, { ...SALE_CANCELLED })
}

async function lapse(doc: any): Promise<void> {
  await Invoice.updateOne(
    { _id: doc._id, completedAt: { $exists: false }, 'register.fiscal.state': 'pending', 'register.fiscal.attemptedAt': null },
    { $set: { leaseUntil: new Date(Date.now() - 1) } },
  ).exec()
}

/** How long after it was sent a sale waits for its own device (`waitsForItsDevice`). Its run's lease is the first two minutes of it. */
const WAITS_FOR_DEVICE_MS = 5 * 60_000

/**
 * #1646: a sale that may have printed, whose device some process holds and this one cannot ask now (held by another, or its
 * connection just changing), waits for it: its counter says whether it printed. Its till keeps its key on that answer.
 * ⚠ Not for ever, for the till can neither sell nor close meanwhile: once nobody holds the device, five minutes after it was sent,
 * or at its session's close, it is booked with no device, as `unknown`, and a person looks. Nothing is printed for it then.
 */
export const waitsForItsDevice = (sale: any, now = Date.now()): boolean =>
  sale.register?.fiscal?.state === 'pending' && !!sale.register.fiscal.attemptedAt && now - new Date(sale.register.fiscal.attemptedAt).getTime() < WAITS_FOR_DEVICE_MS

/**
 * The keyed retry of a sale (`settleKeyedDocument`). One whose print is not decided asks for its device before it takes its lease:
 * refused, it stays as it was for the next retry, which would wait two minutes for a lease left behind (#1646). One nothing was sent of
 * asks the `door` a new sale asks too, and is told that nothing was. ⚠ `context` gets the sale as it was read last, not as the press found it.
 */
export function resumeKeyedSale(existing: any, hash: string, context: (sale: any) => Promise<RegisterContext>, door: (c: RegisterContext) => Promise<void>, run = (c: RegisterContext, id: string, leased: any) => runSaleSteps(c, id, { resumed: true, leased })): Promise<any> {
  let last = existing
  return settleKeyedDocument(existing, hash, () => context(last), run, async doc => {
    last = doc
    if (doc.register?.fiscal?.state !== 'pending') return undefined
    // Somebody is at it now: its answer is waited for, like any document's.
    if (doc.leaseUntil && new Date(doc.leaseUntil).getTime() >= Date.now()) return 'wait'
    const unsent = neverSent(doc)
    if (unsent && notStarted(doc)) await giveWayToACancel(doc, true) // before its door says that it stands
    try {
      const c = await context(doc)
      if (unsent) await door(c)
      return c
    } catch (e: unknown) {
      throw unsent && e instanceof RegisterRefusal ? receiptNotSent(e.body) : e
    }
  })
}
