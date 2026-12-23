import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice, Org, POSSession } from 'db/models'
import { claimForStorno, newDocumentId } from 'services/biz/cash-register/register.service'
import { planStorno, type StornoPlan } from 'services/biz/cash-register/storno-lines'
import { NOTHING_SENT } from 'services/biz/cash-register/unsent-sale'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { clerkSale, clerkSession, sessionOf, until } from '../helpers/receipt-world'

/**
 * #1553, part B: a person prints the receipt of a till sale nothing was ever sent of, once, while its session is open; and
 * the journal, the close and the till say which sales those are. Part A is `unsent-sale.flow.test.ts`.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const KEY = 'key-of-the-unsent-sale'
let app: any
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const read = (id: unknown): Promise<any> => Invoice.findById(id).lean().exec()
const printed = (w: TillWorld) => w.sim!.receipts.filter(r => !r.voided).length
const opens = (w: TillWorld) => w.sim!.executed.filter(c => c.cmd === 0x90).length
const print = (w: TillWorld, id: string, as?: string) => w.call('POST', `/cash-register/documents/${id}/print-receipt`, undefined, undefined, as)
const row = async (w: TillWorld, id: string) => (await w.call('GET', `/cash-register/documents/${id}`)).json.row
const unsent = async (w: TillWorld) => (await w.call('GET', '/trade/pos/session?unsent=true')).json.unsentSales
const entries = (id: string) => AuditLog.find({ entityId: new Invoice.base.Types.ObjectId(id), action: 'print_receipt' }).lean().exec() as Promise<any[]>

/** A sale of 12 whose process ended before the write `where` names. Its lease lapsed, unless `live`. */
async function dead(w: TillWorld, o: { where?: (u: any) => boolean; live?: boolean; office?: boolean; key?: string } = {}): Promise<string> {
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
async function failed(w: TillWorld, key = KEY): Promise<string> {
  const id = String((await w.sell(1, {}, key)).json.transaction._id)
  await Invoice.updateOne({ _id: id }, {
    $set: { 'register.fiscal.state': 'failed', 'register.fiscal.error': 'no answer', 'register.receiptError': 'no answer' },
    $unset: { 'register.fiscal.attemptedAt': 1, 'register.fiscal.counterBefore': 1, 'register.fiscal.printedAt': 1, 'register.printedAt': 1, 'register.fiscal.receiptNo': 1, 'register.fiscalReceiptNumber': 1 },
  })
  w.sim!.executed.length = 0
  w.sim!.receipts.length = 0
  return id
}
const KINDS = [['pending', dead], ['failed', failed]] as const

/** Another session owes the device its Z, and the device refuses to run it. */
async function owedZ(w: TillWorld) {
  const { _id, sessionNumber, clientKey, ...s }: any = await sessionOf(w)
  await POSSession.collection.insertOne({
    ...s, sessionNumber: 'POS-OWED', status: 'closed', closedAt: new Date(), fiscalStatus: 'owed',
    zOwed: { state: 'owed', deviceId: new POSSession.base.Types.ObjectId(w.deviceId!), since: new Date() },
  })
  w.sim!.refuseZ = true
}

describe('the receipt of a sale nothing was sent of, printed later (#1553)', () => {
  for (const [kind, make] of KINDS) {
    it(`${kind}: prints once, books its money and its goods once, and names who sold it and who printed it`, async () => {
      const w = await tillWorld(app)
      const id = await make(w)
      // No УНП drawn yet: it is drawn now, by whoever sold.
      await Invoice.updateOne({ _id: id }, { $unset: { 'register.unp': 1 } })
      expect((await row(w, id)).fiscal).toMatchObject({ notSent: true, printableBy: String(w.user._id) })
      const r = await print(w, id, w.clerkToken)
      expect(r).toMatchObject({ status: 200, json: { printed: true } })
      const sale = await read(id)
      expect(sale.register.fiscal.state).toBe('printed')
      expect([sale.register.receiptError, sale.register.fiscal.error, sale.leaseUntil]).toEqual([undefined, undefined, undefined])
      expect(sale.completedAt).toBeTruthy()
      // The seller's operator, 0001. The clerk who pressed is 0002.
      expect(sale.register.unp).toMatch(/^ED123456-0001-\d{7}$/)
      expect([opens(w), printed(w)]).toEqual([1, 1])
      expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
      expect((await w.stock()).quantity).toBe(9)
      await until(async () => (await entries(id)).length === 1, 'the trail says who printed it')
      expect((await entries(id))[0]).toMatchObject({ unpNumber: sale.register.unp })
      expect(String((await entries(id))[0].userId)).toBe(String(w.clerk._id))
      const after = await row(w, id)
      expect([after.fiscal.notSent, after.fiscal.printableBy, after.fiscal.inDoubt]).toEqual([undefined, undefined, undefined])
      // Again, and it is not printed again.
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_waiting' } })
      expect(opens(w)).toBe(1)
    }, 60_000)

    it(`${kind}: two presses at once print one receipt, with one entry in the trail`, async () => {
      const w = await tillWorld(app)
      const id = await make(w)
      const both = await Promise.all([print(w, id), print(w, id, w.clerkToken), print(w, id)])
      expect(both.map(r => r.status).every(s => s === 200 || s === 409)).toBe(true)
      expect(both.filter(r => r.status === 200).length).toBeGreaterThan(0)
      expect([opens(w), printed(w)]).toEqual([1, 1])
      expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
      await until(async () => (await entries(id)).length > 0, 'the trail')
      expect((await entries(id)).length).toBe(1)
    }, 60_000)

    it(`${kind}: after its session closed nothing offers it and nothing prints it`, async () => {
      const w = await tillWorld(app)
      const id = await make(w)
      await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closed' } })
      const before = await read(id)
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_session_closed' } })
      expect(await read(id)).toEqual(before)
      const said = (await row(w, id)).fiscal
      expect([said.notSent, said.printableBy, said.inDoubt]).toEqual([true, undefined, undefined])
      expect(await unsent(w)).toEqual([])
      expect(opens(w)).toBe(0)
    }, 60_000)

    it(`${kind}: with no printer it stays as it was, also where the org sells without one`, async () => {
      const w = await tillWorld(app)
      const id = await make(w)
      await Org.updateOne({ _id: w.oid }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } })
      forgetDevices()
      const before = await read(id)
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'fiscal_device_not_connected' } })
      expect(await read(id)).toEqual(before)
      reconnect(w)
      expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
      expect(opens(w)).toBe(1)
    }, 60_000)

    it(`${kind}: a Z the device owes refuses it, and the sale is not removed`, async () => {
      const w = await tillWorld(app)
      const id = await make(w)
      await owedZ(w)
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'z_owed', reason: 'failed', sessions: ['POS-OWED'] } })
      const kept = await read(id)
      expect([kept.register.fiscal.state, kept.register.fiscal.attemptedAt]).toEqual([kind, undefined])
      expect(opens(w)).toBe(0)
      w.sim!.refuseZ = false
      expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
      expect(opens(w)).toBe(1)
    }, 60_000)

    it(`${kind}: a close that took the session while it waited its turn refuses it, and the sale is not removed`, async () => {
      const w = await tillWorld(app)
      const id = await make(w)
      const real = Invoice.findOneAndUpdate
      // Its session is taken right after the press took the sale: past the door, before the look at the session.
      ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
        const q = (real as any).call(Invoice, f, u, ...rest)
        if (!u?.$set?.leaseUntil) return q
        const lean = q.lean.bind(q)
        q.lean = () => { const l = lean(); const exec = l.exec.bind(l); l.exec = async () => { const out = await exec(); await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control' } }); return out }; return l }
        return q
      }
      try {
        expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'session_closing' } })
      } finally { (Invoice as any).findOneAndUpdate = real }
      const kept = await read(id)
      expect([kept.register.fiscal.state, kept.register.fiscal.attemptedAt]).toEqual([kind, undefined])
      expect(opens(w)).toBe(0)
    }, 60_000)
  }

  it('the settle door takes no "printed" for a sale nothing was sent of, whatever the number', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    const settle = (body: unknown) => w.call('POST', `/cash-register/documents/${id}/settle`, body)
    const before = await read(id)
    expect(await settle({ printed: true, receiptNumber: '55' })).toMatchObject({ status: 409, json: { code: 'sale_never_sent' } })
    expect(await settle({ printed: true, receiptNumber: '55', confirmNumber: true })).toMatchObject({ status: 409, json: { code: 'sale_never_sent' } })
    expect(await read(id)).toEqual(before)
    expect((await row(w, id)).status).toBe('completed')
    // "Not printed" is true of it, and its receipt can still be printed.
    expect((await settle({ printed: false })).status).toBe(200)
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect(opens(w)).toBe(1)
  }, 60_000)

  it('what may have been sent is never printed here', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.attemptedAt': new Date() } })
    expect((await row(w, id)).fiscal.notSent).toBeUndefined()
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_waiting' } })
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'pending' } })
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_waiting' } })
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('one reversed, refunded, imported or credited through its invoice is not printed', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const other = new Invoice.base.Types.ObjectId()
    const cases: Record<string, unknown>[] = [
      { 'register.stornoState': 'partial' },
      { 'register.stornoedBy': [other] },
      { 'register.refundClaims': [{ stornoId: other, rate: 20, cents: 100 }] },
      { 'register.origin': 'import' },
    ]
    const clean = (await read(id)).register
    for (const set of cases) {
      await Invoice.collection.updateOne({ _id: new Invoice.base.Types.ObjectId(id) }, { $set: set })
      expect([set, await print(w, id)]).toMatchObject([set, { status: 409, json: { code: 'receipt_not_waiting' } }])
      expect([set, (await row(w, id)).fiscal.notSent]).toEqual([set, undefined])
      expect(await unsent(w)).toEqual([])
      await Invoice.collection.updateOne({ _id: new Invoice.base.Types.ObjectId(id) }, { $set: { register: clean } })
    }
    const { _id, clientKey, ...sale }: any = await read(id)
    const invoice = new Invoice.base.Types.ObjectId()
    await Invoice.collection.insertMany([
      { ...sale, _id: invoice, type: 'invoice', invoiceNumber: 'INV-1', register: undefined, cashSaleRef: { cashSaleId: _id } },
      { ...sale, _id: other, type: 'credit_note', invoiceNumber: 'CN-1', register: undefined, relatedInvoiceId: invoice },
    ])
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_waiting' } })
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('a storno claimed while the print waited its turn keeps it from printing', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const real = POSSession.findOne
    // Past the door's read of the sale, before its turn: the storno takes the sale.
    ;(POSSession as any).findOne = function (...a: any[]) {
      const q = (real as any).apply(POSSession, a)
      const lean = q.lean.bind(q)
      q.lean = () => { const l = lean(); const exec = l.exec.bind(l); l.exec = async () => { const out = await exec(); await Invoice.updateOne({ _id: id }, { $set: { 'register.stornoState': 'full' } }); return out }; return l }
      return q
    }
    let r: any
    try { r = await print(w, id) } finally { (POSSession as any).findOne = real }
    expect(r).toMatchObject({ status: 409, json: { code: 'receipt_not_waiting' } })
    expect([opens(w), (await read(id)).register.fiscal.state]).toEqual([0, 'failed'])
  }, 60_000)

  it('a storno that read the sale as not printed does not go through once it printed', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const stale = await read(id)
    expect(await print(w, id)).toMatchObject({ status: 200 })
    expect(await claimForStorno(stale, newDocumentId(), planStorno(stale) as StornoPlan)).toBeNull()
    // And the door, which reads it as it stands now, reverses it on the device.
    expect((await w.storno(id)).status).toBe(200)
    expect(printed(w)).toBe(2)
  }, 60_000)

  it('a cashier prints for their own open session, and for nobody else\'s', async () => {
    const w = await tillWorld(app)
    const own = await failed(w)
    const cashier = await w.tokenAs('sales')
    expect(await print(w, own, cashier)).toMatchObject({ status: 200, json: { printed: true } })
    const theirs = await clerkSession(w)
    const id = String((await clerkSale(w, theirs, 1)).json.transaction._id)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'failed' }, $unset: { 'register.fiscal.attemptedAt': 1 } })
    const sent = opens(w)
    expect(await print(w, id, cashier)).toMatchObject({ status: 403, json: { code: 'receipt_not_yours' } })
    expect(opens(w)).toBe(sent)
  }, 60_000)

  it('one whose request is still at work is waited for, never taken from it', async () => {
    const w = await tillWorld(app)
    const id = await dead(w, { live: true })
    expect((await row(w, id)).fiscal.notSent).toBeUndefined()
    expect(await unsent(w)).toMatchObject([{ id, running: true }])
    const pressed = print(w, id)
    await new Promise(r => setTimeout(r, 400))
    expect(opens(w)).toBe(0)
    await Invoice.updateOne({ _id: id }, { $set: { leaseUntil: new Date(Date.now() - 1) } })
    expect(await pressed).toMatchObject({ status: 200, json: { printed: true } })
    expect(opens(w)).toBe(1)
  }, 60_000)

  it('one that stopped after its print was given up is finished first, and printed then', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'failed' } })
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect(opens(w)).toBe(1)
    expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
  }, 60_000)

  it('a print that fails with the receipt begun is not offered again', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    w.sim!.paper = false
    const r = await print(w, id)
    expect(r).toMatchObject({ status: 200, json: { printed: false } })
    expect(r.json.receiptError).toBeTruthy()
    expect((await read(id)).register.fiscal.attemptedAt).toBeTruthy()
    w.sim!.paper = true
    expect(await print(w, id)).toMatchObject({ status: 409 })
    expect(printed(w)).toBe(0)
  }, 60_000)

  it('a print that never reached the device leaves it printable, with its words', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.receiptError': 1, 'register.fiscal.error': 1, 'register.unp': 1 } })
    const real = Invoice.findOneAndUpdate
    ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
      if (u?.$set?.['register.unp']) throw new Error('the database went away')
      return (real as any).call(Invoice, f, u, ...rest)
    }
    try { expect((await print(w, id)).status).toBe(500) } finally { (Invoice as any).findOneAndUpdate = real }
    const kept = await read(id)
    expect(kept.register).toMatchObject({ receiptError: NOTHING_SENT, fiscal: { state: 'failed' } })
    expect(kept.leaseUntil).toBeUndefined()
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect(opens(w)).toBe(1)
  }, 60_000)

  it('a back-office sale that joined the drawer prints the same way', async () => {
    const w = await tillWorld(app)
    const id = await dead(w, { office: true })
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect([opens(w), printed(w)]).toEqual([1, 1])
    expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
  }, 60_000)
})

describe('who is told of it (#1553)', () => {
  it('the journal says no receipt and not in doubt, and shows no placeholder for a number', async () => {
    const w = await tillWorld(app)
    const id = await dead(w, { where: u => !!u?.$set?.invoiceNumber })
    expect((await read(id)).invoiceNumber).toStartWith('~pending:')
    const r = await row(w, id)
    expect(r).toMatchObject({ number: '', status: 'completed', fiscal: { notSent: true } })
    expect(r.fiscal.inDoubt).toBeUndefined()
    const { rows } = (await w.call('GET', '/cash-register/documents')).json
    expect(rows).toMatchObject([{ id, number: '', status: 'completed', fiscal: { notSent: true, printableBy: String(w.user._id) } }])
  }, 60_000)

  it('the close names both kinds with what they need to be printed, and no sale that printed', async () => {
    const w = await tillWorld(app)
    await w.sell(1, {}, 'a-sale-that-printed')
    const one = await failed(w, 'the-failed-one')
    const two = await dead(w)
    const p = (await w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`)).json
    expect(p.unsentSales.map((s: any) => s.id)).toEqual([one, two])
    expect(p.expected.cash).toBe(136) // 100 opened with
    expect((await print(w, two)).status).toBe(200)
    const after = (await w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`)).json
    expect(after.unsentSales.map((s: any) => s.id)).toEqual([one])
    expect(after.expected.cash).toBe(136)
  }, 60_000)

  it('the till is told only when it asks, of its open session', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    expect(await unsent(w)).toMatchObject([{ id, total: 12, currency: 'EUR' }])
    expect((await w.call('GET', '/trade/pos/session')).json.unsentSales).toBeUndefined()
  }, 60_000)
})
