import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice, POSSession, Sequence, StockMovement } from 'db/models'
import { recordPrinted } from 'services/biz/cash-register/record-printed'
import { runReceiptSteps } from 'services/biz/cash-register/payment-receipt.service'
import { runSaleSteps, runStornoSteps, type RegisterContext } from 'services/biz/cash-register/register.service'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { pay, raw, sessionOf, TODAY } from '../helpers/receipt-world'
import { secondTill, type Answer, type SecondTill } from '../helpers/second-till'
import { around, KEY, lapse, payment, refund, sale, settle, storno, the, type Case } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { printed, read } from '../helpers/unsent-world'

/**
 * #1617: what a storno, a payment's receipt and a refund's storno do as they end with nothing booked. "Not printed" never voids
 * what the run that printed it knows by then; a till storno ends before its sale is free again; and no number drawn is missing.
 * Two real processes, the one that stands still being the second, on one database and one simulated device.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

let app: any
let other: SecondTill
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
  other = await secondTill()
}, 120_000)
afterAll(async () => { await other?.stop(); await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const world = async () => { const w = await tillWorld(app); await other.joins(w); return w }
const KINDS: Record<string, (w: TillWorld) => Promise<Case>> = { 'a storno': storno, 'a payment': payment }

describe('a person says "not printed" while the run that printed it wakes (#1617)', () => {
  /** On paper, its run standing before it says so, and held for a person meanwhile. */
  async function held(kind: string) {
    const w = await world()
    const c = await KINDS[kind](w)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    await lapse(w, c.type)
    w.sim!.lastDocNumber++
    await c.press()
    const doc = await the(w, c.type)
    expect(doc.register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })
    return { w, c, first, id: doc._id }
  }
  const stands = async (c: Case, id: unknown, said: Answer) => {
    expect(said).toMatchObject({ status: 409, json: { code: 'receipt_printed_after_all' } })
    await c.done()
    const doc = await read(id)
    expect([doc.status, doc.register.fiscal.state, doc.register.fiscal.inDoubt, doc.register.cancelledAt, doc.register.receiptError, !!doc.completedAt, doc.leaseUntil])
      .toEqual(['paid', 'printed', undefined, undefined, undefined, true, undefined])
  }

  for (const kind of Object.keys(KINDS)) {
    it(`${kind}, once their word is written: it printed, it is booked once, and they read so`, async () => {
      const { w, c, first, id } = await held(kind)
      const said = await around(u => u.$set?.['register.settled']?.printed === false, () => first.goOn(), () => settle(w, id, { printed: false }), true)
      await stands(c, id, said)
    }, 90_000)

    it(`${kind}, as it is about to be voided: the same`, async () => {
      const { w, c, first, id } = await held(kind)
      const said = await around(u => !!u.$set?.['register.cancelledAt'], () => first.goOn(), () => settle(w, id, { printed: false }))
      await stands(c, id, said)
    }, 90_000)

    it(`${kind}, found printed and not booked yet as it is about to be voided: it is never voided, and its own run books it`, async () => {
      const { w, c, first, id } = await held(kind)
      const said = await around(u => !!u.$set?.['register.cancelledAt'], async () => { await recordPrinted(await read(id), '0000102') }, () => settle(w, id, { printed: false }))
      const between = await read(id)
      expect([between.status, between.register.fiscal.state]).toEqual(['paid', 'printed'])
      await first.goOn()
      await stands(c, id, said)
    }, 90_000)

    it(`${kind}, between what the door read and what it writes: the same, and nothing is on the trail as settled`, async () => {
      const { w, c, first, id } = await held(kind)
      const said = await around(u => u.$set?.['register.settled']?.printed === false, () => first.goOn(), () => settle(w, id, { printed: false }))
      await stands(c, id, said)
      expect(await AuditLog.countDocuments({ entityId: id, action: 'settle_receipt' })).toBe(0)
    }, 90_000)

    it(`${kind} that is being given up already: the paper comes too late, and it is voided, once`, async () => {
      const { w, first, id } = await held(kind)
      const said = await around(u => !!u.$set?.['register.cancelledAt'], () => first.goOn(), () => settle(w, id, { printed: false }), true)
      expect(said.status).toBe(200)
      const doc = await read(id)
      expect([doc.status, doc.register.fiscal.state, !!doc.completedAt, doc.statusHistory.filter((s: any) => s.status === 'voided').length]).toEqual(['voided', 'failed', true, 1])
    }, 90_000)
  }

  for (const kind of Object.keys(KINDS)) it(`${kind} nobody printed, whose giving up stopped halfway: the same word finishes it, and it is free`, async () => {
    const { w, c, first, id } = await held(kind)
    let dies = true
    const real = Invoice.findOneAndUpdate
    ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
      if (dies && u.$set?.status === 'voided') { dies = false; throw new Error('the process ended') }
      return (real as any).call(Invoice, f, u, ...rest)
    }
    try { expect((await settle(w, id, { printed: false })).status).toBe(500) } finally { (Invoice as any).findOneAndUpdate = real }
    expect((await read(id)).status).toBe('paid')
    await lapse(w, c.type)
    expect((await settle(w, id, { printed: false })).status).toBe(200)
    const doc = await read(id)
    expect([doc.status, !!doc.completedAt, doc.leaseUntil]).toEqual(['voided', true, undefined])
    // The run that stands there is of no use any more, whatever it knows.
    await first.goOn()
    expect((await read(id)).status).toBe('voided')
    expect((await w.call('POST', c.path, c.body, 'another-key')).status).toBe(200)
  }, 90_000)
})

const owed = () => Object.assign(new Error('a Z is owed'), { code: 'device_busy', zOwed: true, refusal: { code: 'z_owed' } })
const alone = (w: TillWorld): RegisterContext => ({
  orgId: w.orgId, user: { id: String(w.user._id), operatorCode: '0001' }, session: null, allowNegative: true, audit: { module: 'trade', entityType: 'pos_transaction' },
  printer: { deviceNumber: 'ED123456', operation: async () => { throw owed() } } as unknown as RegisterContext['printer'],
})
const STEPS: Record<string, (c: RegisterContext, id: string) => Promise<any>> = {
  cash_sale: runSaleSteps, cash_storno: runStornoSteps, payment_receipt: runReceiptSteps, payment_storno: runReceiptSteps,
}
/** This process's run of the document, on a device that owes a Z: it gives way. The code it says. */
const givesWay = (w: TillWorld, doc: any): Promise<string | undefined> => STEPS[doc.type](alone(w), String(doc._id)).then(() => undefined, (e: any) => e?.body?.code ?? e?.message)

describe('a till storno that gives way (#1617)', () => {
  /** `run` right before the write of the sale that gives it back, or right after it. */
  async function atTheSale<T>(saleId: string, run: () => Promise<unknown>, go: () => Promise<T>, after = false): Promise<T> {
    const real = Invoice.updateOne
    ;(Invoice as any).updateOne = function (f: any, u: any, ...rest: any[]) {
      const write = () => (real as any).call(Invoice, f, u, ...rest).exec()
      if (String(f._id) !== saleId || !f['register.stornoedBy']) return (real as any).call(Invoice, f, u, ...rest)
      return { exec: async () => { if (!after) { await run(); return write() } const out = await write(); await run(); return out } }
    }
    try { return await go() } finally { (Invoice as any).updateOne = real }
  }
  const saleOf = (c: Case) => (c.body as any).originalTransactionId as string
  /** The storno as its request left it before its turn: written, its sale claimed, nothing drawn. */
  async function waiting(w: TillWorld, c: Case, stop = 'turn') {
    const first = await other.stopped(c.path, c.body, KEY, stop)
    await lapse(w, c.type)
    return { first, doc: await the(w, c.type) }
  }
  const reversedOnce = async (w: TillWorld, saleId: string) => {
    expect((await read(saleId)).register).toMatchObject({ stornoState: 'full' })
    expect((await read(saleId)).register.stornoedBy).toHaveLength(1)
    expect([printed(w), (await w.stock()).quantity, (await sessionOf(w)).totalCash]).toEqual([2, 10, 0])
  }

  it('its sale is never free while the storno can still print, whoever goes on in between', async () => {
    const w = await world()
    const c = await storno(w)
    const { first, doc } = await waiting(w, c)
    const seen: unknown[] = []
    const gave = await atTheSale(saleOf(c), async () => {
      seen.push((await read(doc._id)).register.fiscal.state)
      await first.goOn()
    }, () => givesWay(w, doc), true)
    // The run that woke found it ended, and voided it under a number before this one could remove it.
    expect([seen, gave, (await read(doc._id)).status]).toEqual([['failed'], 'idempotency_in_progress', 'voided'])
    expect(printed(w)).toBe(1)
    expect((await w.storno(saleOf(c), 'another-key')).status).toBe(200)
    await reversedOnce(w, saleOf(c))
  }, 90_000)

  it('ended hard once it is ended: the sale is held for a lease, then its next storno finds it and goes on', async () => {
    const w = await world()
    const c = await storno(w)
    const { doc } = await waiting(w, c)
    expect(await atTheSale(saleOf(c), async () => { throw new Error('the process ended') }, () => givesWay(w, doc))).toBe('the process ended')
    expect((await read(doc._id)).register.fiscal.state).toBe('failed')
    expect((await read(saleOf(c))).register.stornoState).toBe('full')
    await Invoice.updateOne({ _id: doc._id }, { $set: { leaseUntil: new Date(Date.now() + 60_000) } }).exec()
    expect((await w.storno(saleOf(c), 'another-key')).status).toBe(409)
    await lapse(w, c.type)
    expect((await w.storno(saleOf(c), 'another-key')).status).toBe(200)
    await reversedOnce(w, saleOf(c))
    expect((await read(doc._id)).status).toBe('voided')
  }, 90_000)

  it('ended hard once its sale is free: the sale is reversed at once, and the close finds what is left', async () => {
    const w = await world()
    const c = await storno(w)
    const { doc } = await waiting(w, c)
    expect(await atTheSale(saleOf(c), async () => { throw new Error('the process ended') }, () => givesWay(w, doc), true)).toBe('the process ended')
    expect((await w.storno(saleOf(c), 'another-key')).status).toBe(200)
    await reversedOnce(w, saleOf(c))
    await Invoice.updateOne({ _id: doc._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).exec()
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { closingBalance: 0 })).status).toBe(200)
    const left = await read(doc._id)
    expect([left.status, !!left.completedAt]).toEqual(['voided', true])
    expect((await read(saleOf(c))).register.stornoedBy).toHaveLength(1)
  }, 90_000)
})

describe('no number drawn is missing when one gives way (#1617)', () => {
  const series = async (w: TillWorld) => Object.fromEntries((await Sequence.find({ orgId: w.oid, prefix: { $not: /^INV|^CN/ } }).lean().exec() as any[]).map(s => [`${s.prefix}:${s.year}`, s.lastNumber as number]))
  const documents = (w: TillWorld): Promise<any[]> => Invoice.find({ orgId: w.oid, type: { $in: ['cash_sale', 'cash_storno', 'payment_receipt', 'payment_storno'] } }).lean().exec() as any
  /** Every number the two series gave stands on a document of its own. */
  async function noneMissing(w: TillWorld) {
    const docs = await documents(w)
    const s = await series(w)
    const drawn = (re: RegExp) => Object.entries(s).filter(([k]) => re.test(k)).reduce((n, [, v]) => n + v, 0)
    const numbers = docs.map(d => d.invoiceNumber).filter(n => !n.startsWith('~'))
    const unps = docs.map(d => d.register.unp).filter(Boolean)
    expect({ numbers: new Set(numbers).size, unps: new Set(unps).size }).toEqual({ numbers: drawn(/^CASH_SALE/), unps: drawn(/^UNP/) })
  }
  interface Money { press: { path: string; body: unknown }; again: () => Promise<Answer>; its: () => Promise<any>; free: () => Promise<void> }
  const MAKE: Record<string, (w: TillWorld) => Promise<Money>> = {
    'a storno': async (w) => {
      const c = await storno(w)
      const saleId = (c.body as any).originalTransactionId
      return { press: c, again: () => w.storno(saleId, 'another-key'), its: () => the(w, 'cash_storno'), free: async () => expect((await read(saleId)).register.stornoState).toBe('none') }
    },
    'a payment': async (w) => {
      const c = await payment(w)
      const id = c.path.split('/')[2]
      return { press: c, again: () => pay(w, id, 24, 'cash', 'another-key'), its: () => the(w, 'payment_receipt'), free: async () => expect((await raw(id)).receiptHolds ?? []).toEqual([]) }
    },
    'a refund': async (w) => {
      const r = await refund(w)
      return {
        press: { path: `/invoices/${r.note.id}/payments`, body: { date: TODAY(), amount: 24, method: 'cash' } }, again: () => r.press('another-key'),
        its: async () => await Invoice.findOne({ orgId: w.oid, type: 'payment_storno' }).lean().exec(),
        free: async () => { expect((await raw(r.note.id)).receiptHolds ?? []).toEqual([]); expect(await r.claims()).toBe(0) },
      }
    },
  }

  for (const kind of Object.keys(MAKE)) for (const [stop, where] of [['number', 'drew it and has not written it'], ['unp', 'wrote it, and drew its УНП'], ['begin', 'has both']] as const) {
    it(`${kind} whose first run ${where}: it stays, voided, under what was drawn, and is done again`, async () => {
      const w = await world()
      const m = await MAKE[kind](w)
      const first = await other.stopped(m.press.path, m.press.body, KEY, stop)
      const doc = await m.its()
      await Invoice.updateOne({ _id: doc._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).exec()
      const paper = printed(w)
      expect(await givesWay(w, doc)).toBe('z_owed')
      await m.free()
      await first.goOn()
      expect(printed(w)).toBe(paper)
      const left = await read(doc._id)
      expect([left?.status, left?.register.fiscal.state, !!left?.completedAt, left?.leaseUntil]).toEqual(['voided', 'failed', true, undefined])
      await noneMissing(w)
      await m.free()
      expect((await m.again()).status).toBe(200)
      expect(printed(w)).toBe(paper + 1)
      await noneMissing(w)
    }, 90_000)
  }

  it('a sale that has its УНП is not removed: the run that drew it prints it', async () => {
    const w = await world()
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, 'begin')
    await lapse(w, c.type)
    expect(await givesWay(w, await the(w, c.type))).toBe('idempotency_in_progress')
    expect((await first.goOn()).status).toBe(200)
    await c.done()
    await noneMissing(w)
  }, 90_000)
})

describe('a voided storno whose goods had come back (#1617)', () => {
  /** As an older version left it: the device's counter taken for a print, the goods back in stock, a person's to settle. */
  async function older(w: TillWorld) {
    const c = await storno(w)
    expect((await c.press()).status).toBe(200)
    const doc = await the(w, c.type)
    expect(await StockMovement.countDocuments({ invoiceId: doc._id, type: 'return' })).toBe(1)
    await Invoice.updateOne({ _id: doc._id }, { $set: { 'register.fiscal.state': 'unknown', 'register.fiscal.inDoubt': true }, $unset: { completedAt: 1, 'register.sessionTotalsApplied': 1 } }).exec()
    return doc._id
  }
  const shown = async (w: TillWorld, id: unknown) => {
    const list = (await w.call('GET', '/cash-register/documents?kind=storno')).json.rows.find((r: any) => r.id === String(id))
    return [list.stock, (await w.call('GET', `/cash-register/documents/${id}`)).json.row.stock]
  }

  it('settled "not printed": its goods read as taken back, in the list and on its page', async () => {
    const w = await world()
    const id = await older(w)
    expect(await shown(w, id)).toEqual(['moved', 'moved'])
    expect((await settle(w, id, { printed: false })).status).toBe(200)
    expect((await w.stock()).quantity).toBe(9)
    expect(await shown(w, id)).toEqual(['takenBack', 'takenBack'])
  }, 60_000)

  it('sold since, so they could not be: an error, as before, until somebody takes them back', async () => {
    const w = await world()
    const id = await older(w)
    expect((await w.sell(10, {}, 'the-rest')).status).toBe(200)
    expect((await settle(w, id, { printed: false })).status).toBe(200)
    expect(await shown(w, id)).toEqual(['error', 'error'])
    await StockMovement.updateOne({ invoiceId: id, type: 'return' }, { $set: { reversedBy: id } }).exec()
    expect(await shown(w, id)).toEqual(['takenBack', 'takenBack'])
  }, 60_000)

  it('one that stands: moved, as it was', async () => {
    const w = await world()
    const c = await storno(w)
    await c.press()
    expect(await shown(w, (await the(w, c.type))._id)).toEqual(['moved', 'moved'])
    expect(await POSSession.countDocuments({ _id: w.sessionId })).toBe(1)
  }, 60_000)
})
