import { expect } from 'bun:test'
import { Invoice } from 'db/models'
import type { TillWorld } from './till-world'

/** #1553: till sales nothing was ever sent of to the printer, in both states a crash leaves, and what a person does about them. */

const KEY = 'key-of-the-unsent-sale'
export const read = (id: unknown): Promise<any> => Invoice.findById(id).lean().exec()
export const printed = (w: TillWorld) => w.sim!.receipts.filter(r => !r.voided).length
export const opens = (w: TillWorld) => w.sim!.executed.filter(c => c.cmd === 0x90).length
export const print = (w: TillWorld, id: string, as?: string) => w.call('POST', `/cash-register/documents/${id}/print-receipt`, undefined, undefined, as)

/** A sale of 12 whose process ended before the write `where` names. Its lease lapsed, unless `live`. */
export async function dead(w: TillWorld, o: { where?: (u: any) => boolean; live?: boolean; office?: boolean; key?: string } = {}): Promise<string> {
  const where = o.where ?? ((u: any) => !!u?.$set?.['register.fiscal.attemptedAt'])
  const real = Invoice.findOneAndUpdate
  let done = false
  ;(Invoice as any).findOneAndUpdate = function (filter: any, update: any, ...rest: any[]) {
    if (done || !where(update)) return (real as any).call(Invoice, filter, update, ...rest)
    done = true
    const chain = { lean: () => chain, exec: async () => { throw new Error('the process ended') } }
    return chain
  }
  try {
    await (o.office ? w.cashierBackOfficeSale(1, { receipt: 'fiscal' }, KEY) : w.sell(1, {}, o.key ?? KEY))
  } finally { (Invoice as any).findOneAndUpdate = real }
  expect(done).toBe(true)
  const sale: any = await Invoice.findOne({ orgId: w.oid, type: 'cash_sale' }).sort({ _id: -1 }).lean()
  expect([sale.register.fiscal.state, sale.register.fiscal.attemptedAt, sale.completedAt]).toEqual(['pending', undefined, undefined])
  if (!o.live) await Invoice.updateOne({ _id: sale._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } })
  return String(sale._id)
}

/** A sale that finished with its receipt `failed` and nothing sent, as #1524 left four: the device did not say how it prints. */
export async function failed(w: TillWorld, key = KEY): Promise<string> {
  const id = String((await w.sell(1, {}, key)).json.transaction._id)
  await Invoice.updateOne({ _id: id }, {
    $set: { 'register.fiscal.state': 'failed', 'register.fiscal.error': 'no answer', 'register.receiptError': 'no answer' },
    $unset: { 'register.fiscal.attemptedAt': 1, 'register.fiscal.counterBefore': 1, 'register.fiscal.printedAt': 1, 'register.printedAt': 1, 'register.fiscal.receiptNo': 1, 'register.fiscalReceiptNumber': 1 },
  })
  w.sim!.executed.length = 0
  w.sim!.receipts.length = 0
  return id
}
