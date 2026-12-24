/**
 * FR-9.12 (#1349): a sale, a storno or a payment receipt whose turn on the device met a Z the device owes an earlier
 * session, which did not print first in that turn (`api/src/invoicing/lib/owed-z.ts`, `ZOwedError`). Nothing of the sale was sent. One nobody started
 * gives way, as one refused at its door is (`assertSaleMayOpen`): removed, and the till says why in the org's language
 * (409 `z_owed`, its `reason` and `sessions`), never kept as a sale with no receipt.
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { Invoice } from 'db/models'
import { RegisterRefusal, numberPending, rollBack } from './register.service.js'
import { isPendingNumber } from './pending-number.js'

/** Nothing of it has happened: not a print, nor the drawer, nor the stock. */
export function notStarted(doc: any): boolean {
  const reg = doc.register
  return (reg?.fiscal?.state === 'pending' || reg?.fiscal?.state === 'none') && !reg.fiscal.attemptedAt && !reg.sessionTotalsApplied
}

/**
 * Throws the document's refusal when `e` is an owed Z's and the document, read afresh, never started: what it held is
 * given back (`giveBack`: a storno's claim on its sale, a receipt's hold; it may answer the document as it left it), and it is removed, never voided. False
 * otherwise: the turn's failure is then the device's being busy, as before. A sale, a storno, a payment receipt.
 */
export async function givesWayToOwedZ(doc: any, e: any, giveBack?: (doc: any) => Promise<unknown>): Promise<false> {
  if (!e?.zOwed || !e.refusal) return false
  const fresh: any = await Invoice.findById(doc._id).lean().exec()
  if (!fresh || !notStarted(fresh)) return false
  await rollBack(await giveBack?.(fresh) ?? fresh)
  throw new RegisterRefusal(409, { ...e.refusal, message: e.message })
}

/**
 * A storno or a receipt that prints draws its number first thing in its turn on the device, so after an owed Z went first
 * in that turn: one that gives way to it has drawn no number, nor a УНП (each drawn after this). A number that cannot be
 * drawn gives back what it held (`giveBack`), and the document never was, as before its turn.
 */
export async function numberInTurn(orgId: string, doc: any, giveBack: (doc: any) => Promise<unknown>): Promise<any> {
  if (!isPendingNumber(doc.invoiceNumber)) return doc
  const numbered = await numberPending(orgId, doc)
  if (numbered) return numbered
  await rollBack(await giveBack(doc) ?? doc)
  throw new RegisterRefusal(409, { message: 'Could not allocate the cash-register number after 3 attempts' })
}
