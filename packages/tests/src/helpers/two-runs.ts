import { expect } from 'bun:test'
import { Invoice, POSSession } from 'db/models'
import { BULGARIAN_TIME_ZONE, localDayOf } from 'services/biz/local-day'
import { draftOf, pay, raw, send, sessionOf, TODAY } from './receipt-world'
import type { Answer } from './second-till'
import type { TillWorld } from './till-world'
import { printed, read } from './unsent-world'

/** #1608: one press of each kind, made by two runs on one key, and what a person does to its document meanwhile. */

export const KEY = 'key-of-both-runs'
export type Kind = 'cash_sale' | 'cash_storno' | 'payment_receipt'
export const the = (w: TillWorld, type: Kind): Promise<any> => Invoice.findOne({ orgId: w.oid, type }).lean().exec()
export const slips = (w: TillWorld) => w.sim!.executed.filter(c => c.cmd === 0x27).length

/** What a press of each kind asks, and what it left once it is done, once. */
export interface Case { type: Kind; path: string; body: unknown; press: () => Promise<Answer>; done: () => Promise<void> }

export async function sale(w: TillWorld, text = false): Promise<Case> {
  w.sim!.unfiscalizedUnit = text
  return {
    type: 'cash_sale', path: `/trade/pos/session/${w.sessionId}/transaction`, body: w.saleBody(1), press: () => w.sell(1, { text }, KEY),
    done: async () => {
      expect(await Invoice.countDocuments({ orgId: w.oid, type: 'cash_sale' })).toBe(1)
      expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
      expect([(await w.stock()).quantity, text ? slips(w) : printed(w)]).toEqual([9, 1])
    },
  }
}

export async function storno(w: TillWorld, text = false): Promise<Case> {
  const saleId = String((await w.sell(1, { text })).json.transaction._id)
  w.sim!.unfiscalizedUnit = text
  return {
    type: 'cash_storno', path: `/trade/pos/session/${w.sessionId}/storno`, body: { originalTransactionId: saleId, reason: 'customer_return' }, press: () => w.storno(saleId, KEY),
    done: async () => {
      expect(await Invoice.countDocuments({ orgId: w.oid, type: 'cash_storno' })).toBe(1)
      expect((await read(saleId)).register.stornoState).toBe('full')
      expect(await sessionOf(w)).toMatchObject({ totalCash: 0, transactionCount: 2 })
      expect([(await w.stock()).quantity, text ? slips(w) : printed(w)]).toEqual([10, 2])
    },
  }
}

export async function payment(w: TillWorld): Promise<Case> {
  const inv = await draftOf(w, { method: 'bank_transfer' })
  expect((await send(w, inv.id)).status).toBe(200)
  return {
    type: 'payment_receipt', path: `/invoices/${inv.id}/payments`, body: { date: TODAY(), amount: 24, method: 'cash' }, press: () => pay(w, inv.id, 24, 'cash', KEY),
    done: async () => {
      expect(await Invoice.countDocuments({ orgId: w.oid, type: 'payment_receipt' })).toBe(1)
      const now = await raw(inv.id)
      expect([now.status, now.amountPaid, now.payments.length, now.receiptHolds?.length ?? 0]).toEqual(['paid', 24, 1, 0])
      expect([(await sessionOf(w)).totalCash, printed(w)]).toEqual([24, 1])
    },
  }
}

/** An invoice paid on a receipt, and a credit note of it whose refund two runs make on one key. */
export async function refund(w: TillWorld) {
  const inv = await draftOf(w, { method: 'cash' })
  expect((await send(w, inv.id)).status).toBe(200)
  const note = await draftOf(w, { type: 'credit_note', method: 'bank_transfer', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
  expect((await send(w, note.id)).status).toBe(200)
  const receipt = await the(w, 'payment_receipt')
  return {
    note, press: (key = KEY) => pay(w, note.id, 24, 'cash', key),
    claims: async () => ((await read(receipt._id)).register.refundClaims ?? []).length,
    its: (): Promise<any> => Invoice.findOne({ orgId: w.oid, type: 'payment_storno', clientKey: KEY }).lean().exec() as any,
  }
}
/** The write that claims what a receipt holds, and the one that holds the money. */
export const CLAIM = (u: any) => !!u?.$push?.['register.refundClaims']
export const HOLD = (u: any) => !!u?.$push?.receiptHolds

/** Its lease runs out under it. The renewal it sent as it took its turn may still be on its way, and would undo that. */
export const lapse = async (w: TillWorld, type: Kind) => {
  const { _id } = await the(w, type)
  for (let quiet = 0; quiet < 3; quiet++) {
    const renewed = await Invoice.updateOne({ _id, leaseUntil: { $gte: new Date() } }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).exec()
    if (renewed.modifiedCount) quiet = 0
    await Bun.sleep(20)
  }
}
/** Its session closed meanwhile, whoever closed it. */
export const closed = (w: TillWorld) => POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closed', closedAt: new Date() } }).exec()
export const settle = (w: TillWorld, id: unknown, body: Record<string, unknown>) => w.call('POST', `/cash-register/documents/${id}/settle`, body)
/** Now, as a slip shows it. */
export const slipNow = () => `${localDayOf(new Date(), BULGARIAN_TIME_ZONE)}T${new Intl.DateTimeFormat('en-GB', { timeZone: BULGARIAN_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())}`
export const fiscalOf = async (w: TillWorld, id: unknown) => (await w.call('GET', `/cash-register/documents/${id}`)).json.row.fiscal

/** `run` once, right before the first write of an invoice that `when` names (`after`: right after it). */
export async function around<T>(when: (update: any) => boolean, run: (id: string) => Promise<unknown>, go: () => Promise<T>, after = false): Promise<T> {
  const real = Invoice.findOneAndUpdate
  let done = false
  ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
    if (done || !when(u)) return (real as any).call(Invoice, f, u, ...rest)
    done = true
    const write = () => (real as any).call(Invoice, f, u, ...rest).lean().exec()
    const chain = {
      lean: () => chain,
      exec: async () => {
        if (!after) { await run(String(f._id)); return write() }
        const written = await write()
        await run(String(f._id))
        return written
      },
    }
    return chain
  }
  try {
    const out = await go()
    expect(done).toBe(true)
    return out
  } finally { (Invoice as any).findOneAndUpdate = real }
}

/**
 * The renewals of a lease sent from here on (`hot-path-key.ts#keepLease`, whose first goes at once and is waited for by nobody):
 * `landed` answers once each has. In a shop another run takes a document over only after its lease lapsed; a test that writes that
 * run's lease before then has it overwritten by one still on its way (#1852).
 */
export function renewals(): { landed: () => Promise<void>; undo: () => void } {
  const real = Invoice.updateOne
  const sent: Promise<unknown>[] = []
  ;(Invoice as any).updateOne = function (this: unknown, f: any, u: any, ...rest: any[]) {
    const q = (real as any).call(Invoice, f, u, ...rest)
    if (Object.keys(u?.$set ?? {}).join() !== 'leaseUntil') return q
    const exec = q.exec.bind(q)
    q.exec = () => { const p = exec(); sent.push(p); return p }
    return q
  }
  return {
    landed: async () => { expect(sent.length).toBeGreaterThan(0); await Promise.all(sent) },
    undo: () => { (Invoice as any).updateOne = real },
  }
}
