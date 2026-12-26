/**
 * FR-9.12 (#1349): a sale, a storno or a payment receipt whose turn on the device met a Z the device owes an earlier
 * session, which did not print first in that turn (`api/src/invoicing/lib/owed-z.ts`, `ZOwedError`). Nothing of the sale was sent. One nobody started
 * gives way, as one refused at its door is (`assertSaleMayOpen`): removed, and the till says why in the org's language
 * (409 `z_owed`, its `reason` and `sessions`), never kept as a sale with no receipt.
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { Invoice } from 'db/models'
import { giveWay } from './give-up.js'
import { RegisterRefusal, numberPending, rollBack } from './register.service.js'
import { isPendingNumber } from './pending-number.js'
import { STILL_AT_WORK, keepDrawn } from './unsent-sale.js'

/** Nothing of it has happened: not a print, nor the drawer, nor the stock. */
export function notStarted(doc: any): boolean {
  const reg = doc.register
  return (reg?.fiscal?.state === 'pending' || reg?.fiscal?.state === 'none') && !reg.fiscal.attemptedAt && !reg.sessionTotalsApplied
}

/**
 * Throws the document's refusal when `e` is an owed Z's and the document, read afresh, never started: it gives way (`giveWay`: ended,
 * what it held given back, then removed; under a number an earlier run drew, voided). A sale holds nothing, and is removed; one with
 * a УНП stays, and its till hears why its receipt waits (`keepDrawn`). False
 * otherwise: the turn's failure is then the device's being busy, as before. A sale, a storno, a payment receipt.
 * ⚠ Numbered since `doc` was read, it is another run's, which is about to print it (#1617).
 */
export async function givesWayToOwedZ(doc: any, e: any): Promise<false> {
  if (!e?.zOwed || !e.refusal) return false
  const fresh: any = await Invoice.findById(doc._id).lean().exec()
  if (!fresh || !notStarted(fresh)) return false
  if (fresh.invoiceNumber !== doc.invoiceNumber) throw new RegisterRefusal(409, { ...STILL_AT_WORK })
  if (fresh.type === 'cash_sale' && fresh.register?.unp) await keepDrawn(doc, e)
  await (fresh.type === 'cash_sale' ? rollBack : giveWay)(fresh)
  throw new RegisterRefusal(409, { ...e.refusal, message: e.message })
}

/**
 * A storno or a receipt that prints draws its number first thing in its turn on the device, so after an owed Z went first
 * in that turn: one that gives way to it has drawn no number, nor a УНП (each drawn after this). A number that cannot be
 * drawn gives way (`giveWay`), and the document never was, as before its turn. ⚠ Another run may have ended it meanwhile: whoever
 * calls this prints nothing, and draws no УНП, for one that is not `pending` any more (#1617).
 */
export async function numberInTurn(orgId: string, doc: any): Promise<any> {
  if (!isPendingNumber(doc.invoiceNumber)) return doc
  const numbered = await numberPending(orgId, doc)
  if (numbered) return numbered
  await giveWay(doc)
  throw new RegisterRefusal(409, { message: 'Could not allocate the cash-register number after 3 attempts' })
}
