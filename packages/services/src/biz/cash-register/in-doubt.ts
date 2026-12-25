import { LEASE_MS } from '../hot-path-key.js'

/**
 * FR-23: a till sale whose fiscal receipt nothing can prove. Its money stands (D-4), so unlike a receipt
 * or a storno it holds nothing back, but a storno of it cannot say what it reverses: read as not
 * printed, the refund leaves with no storno on the device (#281), which is why the door refuses it
 * (`stornoRefusal`) until a person has looked at the device (`settleInDoubt`). A text sale prints nothing
 * to reverse, and is not one of these: what stands in its way is `saleProgress`, when it is not finished.
 *
 * `unknown`, or still `pending` with nobody working on it: its request died. One with no key has no
 * lease to lapse, so its age says the same.
 */
export function saleInDoubt(doc: any, now = Date.now()): boolean {
  if (doc?.type !== 'cash_sale' || !doc.register?.isFiscal) return false
  const state = doc.register.fiscal?.state
  if (state === 'unknown') return true
  if (state !== 'pending') return false
  return doc.leaseUntil ? new Date(doc.leaseUntil).getTime() < now : new Date(doc.createdAt ?? now).getTime() < now - LEASE_MS
}

/**
 * How far a sale nobody finished got: `live` while someone is working on it, `dead` once its request died,
 * and null when it is finished or none of this applies. It has to be "no `completedAt`", not "`pending`": a
 * sale can stop after its print and before its session's totals, and the rows count it all the same. The
 * money of one that died stands (D-4), so it is finished, printing nothing, before anything reads the
 * session's figures or reverses it (`finishSale`).
 *
 * A copied POS row carries no `completedAt` of its own, and what it did is long done. ⚠ No lease says nothing
 * on its own: a sale from before `completedAt` existed has neither, and running its steps would dispatch it
 * again. So only a sale of a session is judged by its age. A lapsed lease is a request that died, whatever
 * else the sale is.
 */
export function saleProgress(doc: any, now = Date.now()): 'live' | 'dead' | null {
  if (doc?.type !== 'cash_sale' || doc.completedAt || doc.register?.legacy) return null
  if (doc.leaseUntil) return new Date(doc.leaseUntil).getTime() < now ? 'dead' : 'live'
  if (!doc.register?.sessionId) return null
  return new Date(doc.createdAt ?? 0).getTime() < now - LEASE_MS ? 'dead' : 'live'
}

/**
 * The same, as a filter on a sale: what the settle door claims. ⚠ An `unknown` one only with its lease free: a
 * sale goes `unknown` before its totals and its stock, and a settle landing there ran its steps beside whoever
 * was finishing it, and dispatched it twice. A lease left by a crash lapses, and then this finds it.
 */
export function saleInDoubtFilter(now = new Date()): Record<string, unknown> {
  return {
    type: 'cash_sale',
    'register.isFiscal': true,
    $or: [
      { 'register.fiscal.state': 'unknown', leaseUntil: null },
      { 'register.fiscal.state': 'unknown', leaseUntil: { $lt: now } },
      { 'register.fiscal.state': 'pending', leaseUntil: { $lt: now } },
      { 'register.fiscal.state': 'pending', leaseUntil: null, createdAt: { $lt: new Date(now.getTime() - LEASE_MS) } },
    ],
  }
}

/**
 * #1608: a storno or a payment's receipt an older version left printed and in doubt at once, whose paper is proved: only its
 * money is missing. ⚠ With an error on its print only the counter said so, which another till moves: that one is in doubt like every other.
 */
export function moneyMissing(doc: any): boolean {
  const fiscal = doc?.register?.fiscal
  return doc?.type !== 'cash_sale' && !!fiscal?.inDoubt && fiscal.state === 'printed' && !fiscal.error
}

/**
 * #1583: a sale whose receipt a person printed on the fiscal device by hand, and said so at the settle door (`by-hand.ts`).
 * LGR did not print it. ⚠ One settled as printed with no number is one too: the door has always asked a sale for its
 * number, so only a script that wrote what the owner said (2026-12-23) left such.
 */
export function printedByHand(doc: any): boolean {
  const settled = doc?.type === 'cash_sale' ? doc.register?.settled : undefined
  return !!settled?.printed && (!!settled.byHand || !settled.receiptNumber)
}

/**
 * A sale whose receipt's date and time a person typed off its slip with its number: one by hand (#1583), or LGR's own, found after
 * the sale was settled as not printed (#1617, `own-receipt.ts`). ⚠ Told by its two moments, both off the slip: a settle writes the moment it was said, or its attempt's, beside its own.
 */
export function momentTyped(doc: any): boolean {
  const { settled, printedAt, fiscal } = doc?.register ?? {}
  return doc?.type === 'cash_sale' && !!settled?.printed && !!settled.receiptNumber && !!printedAt
    && +new Date(printedAt) === +new Date(fiscal?.printedAt ?? 0) && +new Date(printedAt) !== +new Date(settled.at)
}

/**
 * The date and time a storno of this document cites: those of its receipt (Н-18 чл. 31 ал. 2), which may have printed hours
 * after the sale: later (`print-later.ts`), or by hand, and then its slip says when. A document from before `printedAt` has
 * its own. ⚠ In one case `printedAt` is not the receipt's: a settle that knew of no attempt wrote its own moment (`settled.at`).
 */
export function receiptMoment(doc: any): Date {
  const { printedAt, settled, fiscal } = doc.register ?? {}
  const settledThen = !!settled?.at && !settled.byHand && +new Date(printedAt) === +new Date(settled.at)
  return (settledThen ? fiscal?.attemptedAt : printedAt) ?? doc.createdAt ?? doc.issueDate
}

/** Its fiscal receipt has a number a storno can cite. ⚠ Digits: older documents hold the word "unknown", which no driver takes. */
export const hasReceiptNumber = (doc: any): boolean => /^\d+$/.test(String(doc?.register?.fiscalReceiptNumber ?? ''))

/** A sale or a payment whose fiscal receipt stands printed with no such number: a person brings it off the slip. */
export function receiptNumberMissing(doc: any): boolean {
  const reg = doc?.register
  if (!(doc?.type === 'payment_receipt' || (doc?.type === 'cash_sale' && reg?.isFiscal)) || reg?.fiscal?.mode === 'text' || hasReceiptNumber(doc)) return false
  // One from before the print's state was kept: only what stands for its number says that it printed.
  return reg?.fiscal?.state ? reg.fiscal.state === 'printed' : !!reg?.fiscalReceiptNumber
}

/** #1617: one that printed, a storno too, whose number LGR could not read, and says so (`stood-still.ts#numberLeft`): a person looks at the slip. */
export function numberUnread(doc: any): boolean {
  const reg = doc?.register
  return !!reg?.isFiscal && reg.fiscal?.state === 'printed' && !reg.fiscal.inDoubt && doc.status !== 'voided' && !!reg.receiptError && !hasReceiptNumber(doc)
}
