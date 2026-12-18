/**
 * FR-9.12 (#1349): a sale whose turn on the device met a Z the device owes an earlier session, which did not print
 * first in that turn (`api/src/invoicing/lib/owed-z.ts`, `ZOwedError`). Nothing of the sale was sent. One nobody started
 * gives way, as one refused at its door is (`assertSaleMayOpen`): removed, and the till says why in the org's language
 * (409 `z_owed`, its `reason` and `sessions`), never kept as a sale with no receipt.
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 */
import { Invoice } from 'db/models'
import { RegisterRefusal, rollBack } from './register.service.js'

/** Nothing of it has happened: not a print, nor the drawer, nor the stock. */
export function notStarted(doc: any): boolean {
  const reg = doc.register
  return (reg?.fiscal?.state === 'pending' || reg?.fiscal?.state === 'none') && !reg.fiscal.attemptedAt && !reg.sessionTotalsApplied
}

/**
 * Throws the sale's refusal when `e` is an owed Z's and the sale, read afresh, never started (it is removed first).
 * False otherwise: the turn's failure is then the device's being busy, as before.
 */
export async function givesWayToOwedZ(doc: any, e: any): Promise<false> {
  if (!e?.zOwed || !e.refusal) return false
  const fresh: any = await Invoice.findById(doc._id).lean().exec()
  if (!fresh || !notStarted(fresh)) return false
  await rollBack(fresh)
  throw new RegisterRefusal(409, { ...e.refusal, message: e.message })
}
