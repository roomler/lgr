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
import { Invoice } from 'db/models'
import { LEASE_MS } from '../hot-path-key.js'
import { saleProgress } from './in-doubt.js'
import { isPendingNumber } from './pending-number.js'
import { NOTHING_SENT, resumeKeyedSale } from './unsent-sale.js'
import {
  RegisterRefusal, SESSION_CLOSING, decideSaleMode, originOf, printSaleStep, runSaleSteps, sessionIsOpen, stornoClaimed, type RegisterContext,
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
  if (saleProgress(doc, now) === 'live') return true
  return doc?.register?.fiscal?.state === 'pending' && !!doc.leaseUntil && new Date(doc.leaseUntil).getTime() >= now
}

/** A sale without a receipt as the till and the close show it. `running`: its request may still be at work, so it is not offered yet. */
export interface UnsentSale { id: string; number: string | null; total: number; currency: string; at: string; running?: true }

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

/** Why it does not print now, in one code: the sale stays exactly as it was, and the same press prints it later. */
export function notNow(refused: { code?: unknown; message?: unknown }): RegisterRefusal {
  return new RegisterRefusal(409, {
    code: 'receipt_not_now',
    ...(refused.code ? { why: String(refused.code) } : {}),
    message: `The receipt was not sent to the fiscal printer, and the sale is as it was. ${refused.message ?? ''}`.trim(),
  })
}

/** A `pending` one, by its retry's own path. True when THIS press printed it. */
export async function resumeUnsent(doc: any, context: () => Promise<RegisterContext>, door: (c: RegisterContext) => Promise<void>): Promise<{ doc: any; ran: boolean }> {
  let ran = false
  try {
    const done = await resumeKeyedSale(doc, doc.requestHash, context, door, (c, id) => {
      ran = true
      return runSaleSteps(c, id, { resumed: true, kept: true })
    })
    return { doc: done, ran }
  } catch (e: unknown) {
    if (e instanceof RegisterRefusal && e.body.zOwed) throw new RegisterRefusal(409, e.body.zOwed as Record<string, unknown>)
    // Said for a till that holds a key; a person at the journal holds none.
    if (e instanceof RegisterRefusal && e.body.code === 'idempotency_in_progress') throw notNow({ code: e.body.why ?? 'sale_in_progress' })
    throw e
  }
}

/** A finished one: its receipt alone, claimed in the device's turn. True when THIS press sent it. */
export async function printUnsent(c: RegisterContext, id: unknown): Promise<{ doc: any; ran: boolean }> {
  const printer = c.printer!
  const where = { _id: id, orgId: c.orgId }
  try {
    return await printer.operation(async () => {
      const before: any = await Invoice.findOneAndUpdate(
        { ...where, ...WITHOUT_RECEIPT, completedAt: { $exists: true } },
        { $set: { 'register.fiscal.state': 'pending', leaseUntil: new Date(Date.now() + LEASE_MS) }, $unset: { 'register.fiscal.error': 1, 'register.receiptError': 1 } },
      ).lean().exec()
      if (!before) return { doc: await Invoice.findOne(where).lean().exec(), ran: false }
      // ⚠ Only while nothing was sent: from `attemptedAt` on, what it left behind is a person's to settle, never `failed`.
      const putBack = () => {
        const said = before.register.receiptError ?? NOTHING_SENT
        return Invoice.updateOne(
          { ...where, 'register.fiscal.state': 'pending', 'register.fiscal.attemptedAt': null },
          { $set: { 'register.fiscal.state': 'failed', 'register.fiscal.error': before.register.fiscal.error ?? said, 'register.receiptError': said } },
        ).exec()
      }
      try {
        // Asked in the turn, as a new sale asks it: a close takes its session first and its Z after, in a turn of its own.
        if (!(await sessionIsOpen(before))) throw new RegisterRefusal(409, { ...SESSION_CLOSING })
        const decided = await decideSaleMode(c, printer, await Invoice.findOne(where).lean().exec())
        const doc = decided.register?.fiscal?.state === 'pending' ? await printSaleStep(c, decided) : decided
        return { doc, ran: true }
      } catch (e) {
        await putBack()
        throw e
      } finally {
        await Invoice.updateOne(where, { $unset: { leaseUntil: 1 } }).exec()
      }
    })
  } catch (e: any) {
    // Its turn never came: the device is busy, owes a Z that did not print, or its till is updating.
    if (e?.zOwed && e.refusal) throw new RegisterRefusal(409, { ...e.refusal, message: e.message })
    if (e?.code === 'device_busy') throw notNow({ code: e.reason === 'till_updating' ? 'till_updating' : e.code, message: e.message })
    throw e
  }
}
