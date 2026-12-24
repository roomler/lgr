/**
 * How a storno, a payment's receipt or a refund's storno ends with nothing booked (#1617): given up, because its receipt did not
 * print, or giving way before anything of it was sent. Out of `register.service.ts`, which is on the large-files list (FR-32.26).
 *
 * ⚠ Neither is done over what another run did meanwhile, and no number drawn for a document leaves with it (SUPTO: none may be
 * missing): what has one stays, voided, under its number and with its УНП.
 */
import { Invoice } from 'db/models'
import { letGo } from './payment-hold.js'
import { isPendingNumber } from './pending-number.js'
import { RegisterRefusal, rollBack } from './register.service.js'
import { STILL_AT_WORK } from './unsent-sale.js'

/**
 * The first step of giving one up, before anything it holds goes back: from here on its paper changes nothing any more
 * (`notOverSettled` asks for `cancelledAt`). ⚠ Only of one that still stands `failed`: its first run may have found that it printed
 * after a person said that it did not, and what printed, booked or not yet, is never voided. That run books it. One another
 * run was giving up when it stopped goes on, and one given up already is answered as it stands.
 */
export async function givingUp(doc: any): Promise<any> {
  const mine: any = await Invoice.findOneAndUpdate(
    { _id: doc._id, orgId: doc.orgId, status: { $ne: 'voided' }, completedAt: { $exists: false }, 'register.fiscal.state': 'failed', 'register.cancelledAt': null },
    { $set: { 'register.cancelledAt': new Date() } },
    { new: true },
  ).lean().exec()
  if (mine) return mine
  const stands: any = await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }).lean().exec()
  if (!stands) return { ...doc, status: 'voided', completedAt: new Date() }
  if (stands.status !== 'voided' && stands.register?.fiscal?.state !== 'failed') throw new RegisterRefusal(409, { ...STILL_AT_WORK })
  return stands
}

/** The last step, once what it held went back: voided, with its number and its УНП (SUPTO 18.5). */
export async function voidGivenUp(doc: any, by: unknown, reason: string): Promise<any> {
  const now = new Date()
  const voided: any = await Invoice.findOneAndUpdate(
    { _id: doc._id, completedAt: { $exists: false }, 'register.fiscal.state': 'failed' },
    {
      $set: { status: 'voided', 'register.cancelledAt': now, completedAt: now },
      $push: { statusHistory: { status: 'voided', fromStatus: 'paid', changedAt: now, changedBy: new Invoice.base.Types.ObjectId(String(by)), reason } },
      $unset: { leaseUntil: 1 },
    },
    { new: true },
  ).lean().exec()
  return voided ?? Invoice.findById(doc._id).lean().exec()
}

/**
 * One nobody started gives way: ended, what it holds given back (`letGo`), then removed as if it never was. ⚠ One whose number was
 * drawn already, by a run that died in its turn, is not removed: it stays under that number, voided.
 */
export async function giveWay(doc: any): Promise<void> {
  const ended = await letGo(doc)
  if (isPendingNumber(ended.invoiceNumber)) return rollBack(ended)
  await voidGivenUp(ended, ended.createdBy, 'gave_way_before_print')
}

/**
 * A number drawn for a document that gave way and was removed before the number was written on it: it is put back under that
 * number, voided. ⚠ Never a sale: a voided one would count in every reader of the rows (`posRowSign`).
 */
export async function putBackVoided(doc: any, number: string, at: Date): Promise<any | null> {
  if (doc.type === 'cash_sale') return null
  const { clientKey: _key, requestHash: _hash, leaseUntil: _lease, ...rest } = doc
  const reason = 'It gave way before anything was sent to the fiscal printer, while its number was being drawn.'
  await Invoice.create({
    ...rest, invoiceNumber: number, numberHistory: [{ number, allocatedAt: at, status: 'voided' }], status: 'voided', completedAt: at,
    statusHistory: [...(doc.statusHistory ?? []), { status: 'voided', fromStatus: 'paid', changedAt: at, changedBy: doc.createdBy, reason: 'gave_way_before_print' }],
    register: { ...doc.register, cancelledAt: at, receiptError: reason, fiscal: { ...doc.register.fiscal, state: 'failed', error: reason } },
  })
  return Invoice.findById(doc._id).lean().exec()
}
