import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, FiscalDevice, FiscalPresence, Invoice, POSSession } from 'db/models'
import { recordPrinted } from 'services/biz/cash-register/record-printed'
import { createApiApp } from '../../../api/src/api.js'
import { floatInItsOwnTurn } from '../../../api/src/invoicing/lib/cash-register-till.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { databaseAlwaysHeard } from '../helpers/database-heard'
import { clerkSale, clerkSession, gate, pay, raw, sessionOf, until } from '../helpers/receipt-world'
import { secondTill, type Answer, type SecondTill } from '../helpers/second-till'
import { fiscalOf, KEY, lapse, payment, sale, settle, storno, type Case, type Kind } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { printed } from '../helpers/unsent-world'

/**
 * #1617: a run that stood still AFTER it began its own attempt wakes, and sends the printer nothing more. Two real processes on
 * one database and one simulated device, as in `till-two-processes.flow.test.ts`: the one that stands still is the second, and
 * by its own clock longer than any lease. The look itself, driver by driver: `unit/print-look.test.ts`.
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

const STOOD_STILL = /LGR stood still/
const FISCAL: Record<string, (w: TillWorld) => Promise<Case>> = { 'a sale': sale, 'a storno': storno, 'a payment': payment }
const KINDS: typeof FISCAL = { ...FISCAL, 'a sale on a slip': w => sale(w, true), 'a storno on a slip': w => storno(w, true) }
/** What the press that stood still hears of a document another run printed: that run's outcome, once. */
const theOthers = (r: Answer) => expect([r.status, r.json.receiptError, r.json.warning]).toEqual([200, undefined, undefined])
/** The document of the press that stood still, and not another till's of its kind. */
const the = (w: TillWorld, type: Kind): Promise<any> => Invoice.findOne({ orgId: w.oid, type, clientKey: KEY }).lean().exec()
const actions = async (id: unknown) => (await AuditLog.find({ entityId: id }).lean().exec()).map((a: any) => a.action)
const deviceState = async (w: TillWorld) => (await FiscalDevice.findById(w.deviceId).lean().exec() as any).status
const paper = (w: TillWorld) => w.sim!.receipts.filter(r => !r.voided)
/** A world whose second process is stopped at `place` of a press of this kind, its lease run out. */
async function stoodStill(kind: string, place: string, opts: { holds?: boolean; clerk?: boolean } = {}) {
  const w = await tillWorld(app)
  await other.joins(w, opts)
  const clerk = opts.clerk ? await clerkSession(w) : undefined
  const c = await KINDS[kind](w)
  const first = await other.stopped(c.path, c.body, KEY, place)
  await lapse(w, c.type)
  return { w, c, clerk, first }
}

describe('begun, and nothing of it sent (#1617)', () => {
  for (const kind of Object.keys(KINDS)) {
    it(`${kind}: another run printed it since, and it prints no second one`, async () => {
      const { w, c, first } = await stoodStill(kind, 'begun')
      expect((await c.press()).status).toBe(200)
      const was = await the(w, c.type)
      const sent = w.sim!.executed.length
      theOthers(await first.goOn())
      expect(w.sim!.executed.length).toBe(sent)
      expect({ ...await the(w, c.type), updatedAt: was.updatedAt }).toEqual(was)
      await c.done()
    }, 90_000)
  }

  it('a sale nobody touched: it stands with no receipt, told why, and the device is not marked in error', async () => {
    const { w, first } = await stoodStill('a sale', 'begun')
    const sent = w.sim!.executed.length
    const late = await first.goOn()
    expect([late.status, w.sim!.executed.length]).toEqual([200, sent])
    expect(late.json.receiptError).toMatch(STOOD_STILL)
    const doc = await the(w, 'cash_sale')
    expect([doc.register.fiscal.state, !!doc.completedAt, (await sessionOf(w)).totalCash]).toEqual(['failed', true, 12])
    expect(await deviceState(w)).toBe('online')
    // The next one prints.
    const next = await w.sell(1, {}, 'the-next-sale')
    expect([next.json.receiptError, paper(w).length]).toEqual([undefined, 1])
  }, 90_000)

  it('a storno nobody touched: given up, and its sale can be reversed again', async () => {
    const { w, first } = await stoodStill('a storno', 'begun')
    expect((await first.goOn()).status).toBe(503)
    expect((await the(w, 'cash_storno')).status).toBe('voided')
    const again = await w.storno(String((await the(w, 'cash_storno')).register.storno.originalId), 'another-storno')
    expect([again.status, paper(w).filter(r => r.kind === 'storno').length]).toEqual([200, 1])
  }, 90_000)

  for (const kind of ['a sale', 'a payment']) {
    it(`${kind} in its turn, and not begun: nothing is asked of the device, and it is not marked in error`, async () => {
      const { w, c, first } = await stoodStill(kind, 'turn')
      const sent = w.sim!.executed.length
      await first.goOn()
      const doc = await the(w, c.type)
      expect([w.sim!.executed.length, doc.register.fiscal.state, doc.status, await deviceState(w)]).toEqual([sent, 'failed', kind === 'a sale' ? 'paid' : 'voided', 'online'])
    }, 90_000)
  }

  it('a payment another touch gave up: it stays given up, and nothing of it is printed', async () => {
    const { w, c, first } = await stoodStill('a payment', 'begun')
    const id = c.path.split('/')[2]
    expect((await pay(w, id, 24, 'cash', 'another-key-0001')).status).toBe(200)
    await first.goOn()
    const docs: any[] = await Invoice.find({ orgId: w.oid, type: 'payment_receipt' }).sort({ clientKey: -1 }).lean().exec()
    expect(docs.map(d => [d.status, d.register.fiscal.state])).toEqual([['voided', 'failed'], ['paid', 'printed']])
    expect([paper(w).length, (await raw(id)).amountPaid, (await sessionOf(w)).totalCash]).toEqual([1, 24, 24])
  }, 90_000)

  it('a receipt printed later from the sale\'s page: the same', async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, 'turn')
    await lapse(w, 'cash_sale')
    const { _id } = await the(w, 'cash_sale')
    // Its session's close ends it: finished, and nothing of it was sent.
    await Invoice.updateOne({ _id }, { $set: { completedAt: new Date(), 'register.fiscal.state': 'failed', 'register.fiscal.error': 'x', 'register.receiptError': 'x' }, $unset: { leaseUntil: 1 } }).exec()
    await first.goOn()
    // In its turn and before it has asked the device how it prints, and once it has begun: neither sends anything.
    for (const place of ['failed-check', 'begun']) {
      const later = await other.stopped(`/cash-register/documents/${_id}/print-receipt`, {}, undefined, place)
      const sent = w.sim!.executed.length
      await later.goOn()
      expect([place, w.sim!.executed.length]).toEqual([place, sent])
    }
    expect((await the(w, 'cash_sale')).register.fiscal).toMatchObject({ state: 'failed', error: expect.stringMatching(STOOD_STILL) })
  }, 90_000)
})

describe('half sent, and another till has had the device since (#1617)', () => {
  for (const kind of Object.keys(FISCAL)) {
    it(`${kind}: its line does not go on the receipt the other till has open`, async () => {
      const { w, c, clerk, first } = await stoodStill(kind, 'after90', { clerk: true })
      const { closed, open } = gate()
      let there = false
      w.sim!.beforeCommand = async cmd => { if (cmd === 0x35 && !there) { there = true; await closed } }
      const theirs = clerkSale(w, clerk!, 2, 'key-of-the-clerk')
      await until(() => there, 'the clerk\'s receipt to be open')
      const sent = w.sim!.executed.length
      const late = first.goOn()
      const done = await Promise.race([late.then(() => true), Bun.sleep(15_000).then(() => false)])
      // It asked what is open and what the last number is, and sent nothing else.
      expect(w.sim!.executed.slice(sent).filter(x => ![0x4a, 0x71].includes(x.cmd))).toEqual([])
      open()
      const sold = await theirs
      await late
      expect(done).toBe(true)
      expect([sold.json.receiptError, sold.json.transaction.fiscalReceiptNumber]).toEqual([undefined, paper(w).at(-1)!.number])
      expect([paper(w).at(-1)!.sales.length, paper(w).at(-1)!.total]).toEqual([1, 24])
      const doc = await the(w, c.type)
      expect([doc.register.fiscal.state, doc.register.fiscalReceiptNumber]).toEqual(['failed', undefined])
      expect(await deviceState(w)).toBe('online')
    }, 90_000)

    it(`${kind}, its money on the device: the other's receipt is not taken for it, and a person is asked`, async () => {
      const { w, c, clerk, first } = await stoodStill(kind, 'after35', { clerk: true })
      const sold = await clerkSale(w, clerk!, 2, 'key-of-the-clerk')
      expect(sold.status).toBe(200)
      const sent = w.sim!.executed.length
      await first.goOn()
      expect(w.sim!.executed.slice(sent).filter(x => ![0x4a, 0x71].includes(x.cmd))).toEqual([])
      const doc = await the(w, c.type)
      expect([doc.register.fiscal.state, doc.register.fiscalReceiptNumber, doc.status]).toEqual(['unknown', undefined, 'paid'])
      expect(!!doc.register.fiscal.inDoubt).toBe(kind !== 'a sale')
    }, 90_000)
  }

  it('the device was another\'s for a while, and nobody can say what is open on it: left as it is', async () => {
    const { w, first } = await stoodStill('a sale', 'after31', { holds: true })
    await FiscalPresence.updateOne({ orgId: w.oid }, { $set: { podId: 'another#1' } }).exec()
    await first.goOn()
    expect([w.sim!.receipt?.sales.length, (await the(w, 'cash_sale')).register.fiscal.state]).toEqual([1, 'failed'])
    expect((await the(w, 'cash_sale')).register.receiptError).toMatch(/may still be open on the fiscal device/)
    // The next document voids it before it opens its own: nothing of it is sold to the next customer.
    const next = await w.sell(1, {}, 'the-next-sale')
    expect([next.json.receiptError, w.sim!.receipts.map(r => [!!r.voided, r.sales.length])]).toEqual([undefined, [[true, 1], [false, 1]]])
  }, 90_000)

  it('its row on the device was lost and taken back meanwhile: the same', async () => {
    const { w, first } = await stoodStill('a sale', 'after31', { holds: true })
    await FiscalPresence.updateOne({ orgId: w.oid }, { $set: { connectedAt: new Date() } }).exec()
    await first.goOn()
    expect(w.sim!.receipt?.sales.length).toBe(1)
  }, 90_000)
})

describe('half sent, and nobody else has had the device (#1617)', () => {
  for (const kind of Object.keys(FISCAL)) {
    for (const place of ['after90', 'after31']) {
      it(`${kind}, ${place === 'after90' ? 'open' : 'with its line'}: voided, and it did not print`, async () => {
        const { w, c, first } = await stoodStill(kind, place, { holds: true })
        const before = paper(w).length
        await first.goOn()
        expect([w.sim!.receipt, w.sim!.receipts.at(-1)!.voided, paper(w).length]).toEqual([null, true, before])
        const doc = await the(w, c.type)
        expect([doc.register.fiscal.state, doc.status]).toEqual(['failed', kind === 'a sale' ? 'paid' : 'voided'])
        expect(doc.register.receiptError).not.toMatch(/may still be open/)
        expect(await deviceState(w)).toBe('online')
      }, 90_000)
    }
  }

  for (const kind of Object.keys(FISCAL)) {
    it(`${kind}, paid on the device: it can only be finished, as in any print that fails there, and it is booked once`, async () => {
      const { w, c, first } = await stoodStill(kind, 'after35', { holds: true })
      await first.goOn()
      const doc = await the(w, c.type)
      expect([w.sim!.receipt, doc.register.fiscal.state, doc.status, doc.register.fiscalReceiptNumber]).toEqual([null, 'printed', 'paid', paper(w).at(-1)!.number])
      await c.done()
    }, 90_000)
  }

  it('a slip: closed', async () => {
    const { w, first } = await stoodStill('a sale on a slip', 'after26', { holds: true })
    await first.goOn()
    expect([(w.sim as any).nonFiscalOpen, (await the(w, 'cash_sale')).register.fiscal.state]).toEqual([false, 'failed'])
  }, 90_000)

  it('a slip, and another may have had the device: left', async () => {
    const { w, first } = await stoodStill('a sale on a slip', 'after26')
    await first.goOn()
    expect([(w.sim as any).nonFiscalOpen, (await the(w, 'cash_sale')).register.fiscal.state]).toEqual([true, 'failed'])
  }, 90_000)
})

describe('the opening amount (#1617)', () => {
  const owed = async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { deviceFloat: { state: 'pending' } } }).exec()
    w.sim!.serviceIn = 0; w.sim!.cash = 0; w.sim!.serviceSlips.length = 0
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, 'float')
    await lapse(w, 'cash_sale')
    return { w, c, first }
  }
  it('another run sent it meanwhile: it is on the device once', async () => {
    const { w, c, first } = await owed()
    expect((await c.press()).status).toBe(200)
    // It had not begun: another run's attempt is there, and that run's is the answer.
    expect((await first.goOn()).json.code).toBe('idempotency_in_progress')
    expect([w.sim!.serviceSlips.length, w.sim!.serviceIn, w.sim!.cash]).toEqual([1, 100, 112])
    expect((await sessionOf(w)).deviceFloat.state).toBe('registered')
  }, 90_000)
  it('nobody did: it stays owed, and goes once with the next document', async () => {
    const { w, first } = await owed()
    await first.goOn()
    expect([w.sim!.serviceSlips.length, (await sessionOf(w)).deviceFloat.state]).toEqual([0, 'pending'])
    await w.sell(1, {}, 'the-next-sale')
    expect([w.sim!.serviceSlips.length, w.sim!.serviceIn, (await sessionOf(w)).deviceFloat.state]).toEqual([1, 100, 'registered'])
  }, 90_000)
})

describe('the opening amount in a turn of its own, which holds no lease (#1617)', () => {
  const steady = performance.now
  let silenceCounts: () => void
  beforeAll(() => { silenceCounts = databaseAlwaysHeard() })
  afterAll(() => silenceCounts())
  afterEach(() => { performance.now = steady })
  const owing = async () => {
    const w = await tillWorld(app)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { deviceFloat: { state: 'pending' } } }).exec()
    w.sim!.serviceIn = 0; w.sim!.cash = 0; w.sim!.serviceSlips.length = 0
    return w
  }
  it('stood still between the read and the amount, for less than any lease: not sent, and still owed', async () => {
    const w = await owing()
    w.sim!.beforeCommand = cmd => { if (cmd === 0x46) { w.sim!.beforeCommand = null; performance.now = () => steady.call(performance) + 20_000 } }
    await floatInItsOwnTurn(w.deviceId, 'ED123456', w.sessionId)
    expect([w.sim!.serviceSlips.length, (await sessionOf(w)).deviceFloat.state]).toEqual([0, 'pending'])
    await floatInItsOwnTurn(w.deviceId, 'ED123456', w.sessionId)
    expect([w.sim!.serviceSlips.length, (await sessionOf(w)).deviceFloat.state]).toEqual([1, 'registered'])
  }, 60_000)
  it('another run wrote its own attempt since it was read: that one stands, and nothing is sent over it', async () => {
    const w = await owing()
    let there = false
    w.sim!.beforeCommand = async cmd => {
      if (cmd !== 0x46 || there) return
      there = true
      await POSSession.updateOne({ _id: w.sessionId }, { $set: { 'deviceFloat.deviceNumber': 'ED123456', 'deviceFloat.serviceInBefore': 500 } }).exec()
    }
    await floatInItsOwnTurn(w.deviceId, 'ED123456', w.sessionId)
    expect([w.sim!.serviceSlips.length, (await sessionOf(w)).deviceFloat.serviceInBefore]).toEqual([0, 500])
  }, 60_000)
})

describe('a receipt that came out, and a document that says otherwise (#1617)', () => {
  for (const kind of Object.keys(FISCAL)) {
    it(`${kind} two runs printed: the first number stands, the second goes beside it, and a person is told`, async () => {
      const { w, c, first } = await stoodStill(kind, 'begun')
      const begun = await the(w, c.type)
      expect((await c.press()).status).toBe(200)
      const was = await the(w, c.type)
      theOthers(await first.goOn())
      // Its frame was past the last look when its process stopped: the one way left to a second receipt.
      await recordPrinted(begun, '0000777')
      const doc = await the(w, c.type)
      expect([doc.register.fiscalReceiptNumber, doc.register.fiscal.receiptNo, doc.register.printedAt]).toEqual([was.register.fiscalReceiptNumber, was.register.fiscal.receiptNo, was.register.printedAt])
      expect(doc.register.fiscal.alsoPrinted).toMatchObject({ receiptNumber: '0000777' })
      expect((await fiscalOf(w, doc._id)).cameOut).toMatchObject({ receiptNumber: '0000777' })
      expect(await actions(doc._id)).toContain('receipt_came_out')
      // The same number is the same slip.
      await Invoice.updateOne({ _id: doc._id }, { $unset: { 'register.fiscal.alsoPrinted': 1 } }).exec()
      await recordPrinted(begun, was.register.fiscalReceiptNumber.replace(/^0+/, ''))
      expect((await the(w, c.type)).register.fiscal.alsoPrinted).toBeUndefined()
    }, 90_000)
  }

  it('one that gave no number, over what a person settled, and a second slip: nothing is said', async () => {
    const { w, first } = await stoodStill('a sale', 'begun')
    const begun = await the(w, 'cash_sale')
    await first.goOn()
    await Invoice.updateOne({ _id: begun._id }, { $set: { 'register.fiscal.state': 'printed', 'register.settled': { printed: true, receiptNumber: '55', at: new Date() }, 'register.fiscalReceiptNumber': '55' } }).exec()
    await recordPrinted(begun, undefined)
    expect((await the(w, 'cash_sale')).register.fiscal.alsoPrinted).toBeUndefined()
    const slip = await stoodStill('a sale on a slip', 'begun')
    const its = await the(slip.w, 'cash_sale')
    await slip.c.press()
    await slip.first.goOn()
    await recordPrinted(its, undefined)
    expect((await the(slip.w, 'cash_sale')).register.fiscal.alsoPrinted).toBeUndefined()
  }, 90_000)

  for (const kind of ['a storno', 'a payment']) {
    it(`${kind} a person settled as not printed, and its run knows that it was: said on its page and on the trail`, async () => {
      const { w, c, first } = await stoodStill(kind, 'printed')
      await c.press()
      const { _id } = await the(w, c.type)
      expect((await settle(w, _id, { printed: false })).status).toBe(200)
      const was = await the(w, c.type)
      expect(was.status).toBe('voided')
      const cash = (await sessionOf(w)).totalCash
      await first.goOn()
      const doc = await the(w, c.type)
      const number = paper(w).at(-1)!.number
      expect([doc.status, doc.register.fiscal.state, (await sessionOf(w)).totalCash]).toEqual(['voided', 'failed', cash])
      expect((await fiscalOf(w, _id)).cameOut).toMatchObject({ receiptNumber: number })
      const said: any = await AuditLog.findOne({ entityId: _id, action: 'receipt_came_out' }).lean().exec()
      expect(said.changes).toMatchObject([{ field: 'receiptNumber', oldValue: 'not printed', newValue: number }])
    }, 90_000)
  }

  it('a sale a person settled as not printed takes its number, and the trail says so', async () => {
    const { w, c, first } = await stoodStill('a sale', 'printed')
    await c.press()
    const { _id } = await the(w, 'cash_sale')
    expect((await settle(w, _id, { printed: false })).status).toBe(200)
    await first.goOn()
    const doc = await the(w, 'cash_sale')
    expect([doc.register.fiscal.state, doc.register.fiscalReceiptNumber]).toEqual(['printed', paper(w)[0].number])
    expect(await actions(_id)).toContain('receipt_came_out')
    expect((await fiscalOf(w, _id)).cameOut).toBeUndefined()
  }, 90_000)

  for (const kind of ['a sale', 'a payment']) {
    it(`${kind} settled as printed with another number: that stands until a person corrects it`, async () => {
      const { w, c, first } = await stoodStill(kind, 'printed')
      const right = paper(w)[0].number!
      w.sim!.lastDocNumber++
      await c.press()
      const { _id } = await the(w, c.type)
      const wrong = String(w.sim!.lastDocNumber)
      expect((await settle(w, _id, { printed: true, receiptNumber: wrong, confirmNumber: true })).status).toBe(200)
      await first.goOn()
      expect((await the(w, c.type)).register.fiscalReceiptNumber).toBe(wrong)
      expect(await fiscalOf(w, _id)).toMatchObject({ receiptNumber: wrong, cameOut: { receiptNumber: right } })
      expect(await actions(_id)).toContain('receipt_came_out')

      const corrected = await settle(w, _id, { printed: true, receiptNumber: String(Number(right)), confirmNumber: true })
      expect(corrected.status).toBe(200)
      const now = await fiscalOf(w, _id)
      expect([Number(now.receiptNumber), now.cameOut]).toEqual([Number(right), undefined])
    }, 90_000)
  }

  it('one settled as printed with no number takes it, and nothing is said', async () => {
    const { w, c, first } = await stoodStill('a payment', 'printed')
    await c.press()
    const { _id } = await the(w, c.type)
    expect((await settle(w, _id, { printed: true })).status).toBe(200)
    await first.goOn()
    const doc = await the(w, c.type)
    expect([doc.register.fiscalReceiptNumber, doc.register.fiscal.alsoPrinted, (await sessionOf(w)).totalCash, printed(w)]).toEqual([paper(w)[0].number, undefined, 24, 1])
  }, 90_000)
})
