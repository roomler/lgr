/**
 * #1553: a till sale whose request died before anything of it was sent to the printer: written and paid, its receipt
 * still `pending`, with no `fiscal.attemptedAt`, which is stored before a document's first command. That is proof that
 * nothing printed, so it stays printable: by its own keyed retry (`resumeKeyedSale`), at most once.
 *
 * ⚠ What may have been sent (`attemptedAt`) is none of this: it is `printOnce`'s to judge, and nothing here prints it.
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { Invoice } from 'db/models'
import { RegisterRefusal, SESSION_CLOSING, runSaleSteps, settleKeyedDocument, type RegisterContext } from './register.service.js'

/** What stands on a sale finished with nothing sent (its close, its storno, a shop that sells without a printer). */
export const NOTHING_SENT = 'The sale stopped before anything was sent to the fiscal printer, so its receipt was not printed.'

/** Nothing of this sale was ever sent to a printer, and nothing has decided that it will not be. */
export function neverSent(doc: any): boolean {
  return doc?.type === 'cash_sale' && doc.register?.fiscal?.state === 'pending' && !doc.register.fiscal.attemptedAt
}

/**
 * What a storno's claim asks of a sale it read as never printed: printed since (`print-later.ts`), its storno, decided from
 * the old reading, would print none, and the refund would leave with nothing on the device (#281).
 */
export function stillUnprinted(original: any): Record<string, unknown> {
  return original?.register?.fiscal?.state === 'failed' ? { 'register.fiscal.state': 'failed' } : {}
}

/** Why it cannot print now, by the code its door or its turn refused with: a door's own words say that nothing was written. */
const WHY: Record<string, string> = {
  fiscal_device_not_connected: 'The fiscal printer is not connected.',
  till_updating: 'The till that carries the fiscal printer is updating.',
}

/**
 * The sale stands, its receipt does not, and the same request prints it later. ⚠ The code is the one of a request not
 * finished yet, on purpose: a till keeps its key and its basket on that code alone (`isOutcomeUnknown`), a page from
 * before this one too. On any other it drops the key, and the next press sells the basket a second time.
 */
export function receiptNotSent(refused: { code?: unknown; message?: unknown }): RegisterRefusal {
  const why = String(refused.code ?? '')
  return new RegisterRefusal(409, {
    code: 'idempotency_in_progress',
    reason: 'receipt_not_sent',
    ...(why ? { why } : {}),
    message: `The sale is recorded, but nothing of it was sent to the fiscal printer yet. ${WHY[why] ?? refused.message ?? ''} Retry with the same Idempotency-Key once the printer is free: the receipt prints then, and the sale is not made twice.`,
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

async function lapse(doc: any): Promise<void> {
  await Invoice.updateOne(
    { _id: doc._id, completedAt: { $exists: false }, 'register.fiscal.state': 'pending', 'register.fiscal.attemptedAt': null },
    { $set: { leaseUntil: new Date(Date.now() - 1) } },
  ).exec()
}

/**
 * The keyed retry of a sale (`settleKeyedDocument`). One nothing was sent of asks the `door` a new sale asks first, and
 * only then takes its lease: refused there, it is told so and stays as it was, for the next retry to print.
 */
export function resumeKeyedSale(existing: any, hash: string, context: () => Promise<RegisterContext>, door: (c: RegisterContext) => Promise<void>, run = (c: RegisterContext, id: string) => runSaleSteps(c, id, { resumed: true })): Promise<any> {
  return settleKeyedDocument(existing, hash, context, run, async doc => {
    if (!neverSent(doc)) return undefined
    // Somebody is at it now: its answer is waited for, like any document's.
    if (doc.leaseUntil && new Date(doc.leaseUntil).getTime() >= Date.now()) return 'wait'
    try {
      const c = await context()
      await door(c)
      return c
    } catch (e: unknown) {
      throw e instanceof RegisterRefusal ? receiptNotSent(e.body) : e
    }
  })
}
