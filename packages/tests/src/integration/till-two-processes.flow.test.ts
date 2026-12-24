import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice, POSSession } from 'db/models'
import { BULGARIAN_TIME_ZONE, localDayOf } from 'services/biz/local-day'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { draftOf, gate, pay, raw, send, sessionOf, TODAY, until } from '../helpers/receipt-world'
import { secondTill, type Answer, type SecondTill } from '../helpers/second-till'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { printed, read } from '../helpers/unsent-world'

/**
 * #1608: a run that stood still BEFORE it began its own attempt, and wakes while another run prints its document, or after.
 * Two real processes on one database and one simulated device: the one that stands still is the second process, and the
 * press that takes its document over, once its lease lapsed, is this one.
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

const KEY = 'key-of-both-runs'
type Kind = 'cash_sale' | 'cash_storno' | 'payment_receipt'
const the = (w: TillWorld, type: Kind): Promise<any> => Invoice.findOne({ orgId: w.oid, type }).lean().exec()
const slips = (w: TillWorld) => w.sim!.executed.filter(c => c.cmd === 0x27).length

/** What a press of each kind asks, and what it left once it is done, once. */
interface Case { type: Kind; path: string; body: unknown; press: () => Promise<Answer>; done: () => Promise<void> }

async function sale(w: TillWorld, text = false): Promise<Case> {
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

async function storno(w: TillWorld, text = false): Promise<Case> {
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

async function payment(w: TillWorld): Promise<Case> {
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

/** Holds the device before it runs `cmd` for the first time, whoever sends it. */
function holdAt(w: TillWorld, cmd: number) {
  const { closed, open } = gate()
  let there = false
  w.sim!.beforeCommand = async c => {
    if (c !== cmd || there) return
    there = true
    await closed
  }
  return { reached: () => until(() => there, `command ${cmd.toString(16)}`), open: () => { open(); w.sim!.beforeCommand = null } }
}
/** Its lease runs out under it. The renewal it sent as it took its turn may still be on its way, and would undo that. */
const lapse = async (w: TillWorld, type: Kind) => {
  const { _id } = await the(w, type)
  for (let quiet = 0; quiet < 3; quiet++) {
    const renewed = await Invoice.updateOne({ _id, leaseUntil: { $gte: new Date() } }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).exec()
    if (renewed.modifiedCount) quiet = 0
    await Bun.sleep(20)
  }
}
const stillAtWork = (r: Answer) => expect(r).toMatchObject({ status: 409, json: { code: 'idempotency_in_progress' } })
/** The document as the run that prints it holds it: its own attempt, and nobody's word against it. */
const atWork = (doc: any, began: any) => {
  expect([doc.status, doc.register.fiscal.state, doc.register.fiscal.attemptedAt, doc.register.unp]).toEqual(['paid', 'pending', began.register.fiscal.attemptedAt, began.register.unp])
  expect([doc.register.fiscal.inDoubt, doc.register.fiscal.error, doc.register.receiptError, doc.completedAt, doc.register.fiscal.mode]).toEqual([undefined, undefined, undefined, undefined, began.register.fiscal.mode])
}

/** Its session closed meanwhile, whoever closed it. */
const closed = (w: TillWorld) => POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closed', closedAt: new Date() } }).exec()
const settle = (w: TillWorld, id: unknown, body: Record<string, unknown>) => w.call('POST', `/cash-register/documents/${id}/settle`, body)
/** Now, as a slip shows it. */
const slipNow = () => `${localDayOf(new Date(), BULGARIAN_TIME_ZONE)}T${new Intl.DateTimeFormat('en-GB', { timeZone: BULGARIAN_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())}`
const fiscalOf = async (w: TillWorld, id: unknown) => (await w.call('GET', `/cash-register/documents/${id}`)).json.row.fiscal

const KINDS: Record<string, (w: TillWorld) => Promise<Case>> = {
  'a sale': sale, 'a sale on a slip': w => sale(w, true), 'a storno': storno, 'a storno on a slip': w => storno(w, true), 'a payment': payment,
}
const PLACES: Record<string, string> = {
  lease: 'between its lease and its first read',
  number: 'before it writes the number',
  turn: 'before it reads the document in its turn on the device',
  session: 'once it read the document, before it asks for its session',
  unp: 'before it writes the number of the sale (УНП)',
  mode: 'before it writes how the document prints',
  begin: 'before it begins',
}
/** Each kind's places. `text` ones draw no number of the sale. */
const STOPS: Array<[string, string]> = [
  ...['lease', 'number', 'turn', 'session', 'unp', 'begin'].map((p): [string, string] => ['a sale', p]),
  ...['lease', 'number', 'turn', 'session', 'mode', 'begin'].map((p): [string, string] => ['a sale on a slip', p]),
  ...['lease', 'number', 'turn', 'session', 'unp', 'begin'].map((p): [string, string] => ['a storno', p]),
  ...['lease', 'number', 'turn', 'session', 'begin'].map((p): [string, string] => ['a storno on a slip', p]),
  ...['lease', 'number', 'turn', 'session', 'unp', 'begin'].map((p): [string, string] => ['a payment', p]),
]

describe('a run that stood still before its own attempt, while another prints its document (#1608)', () => {
  for (const [kind, place] of STOPS) {
    // Nothing of it is on the device yet, and then its receipt is open there: two ways to read another run's print.
    const text = kind.endsWith('slip')
    for (const [when, cmd] of [['has begun', text ? 0x26 : 0x90], ['is about to close it', text ? 0x27 : 0x38]] as const) {
      it(`${kind}, ${PLACES[place]}; the other ${when}`, async () => {
        const w = await tillWorld(app)
        await other.joins(w)
        const c = await KINDS[kind](w)
        const first = await other.stopped(c.path, c.body, KEY, place)
        await lapse(w, c.type)
        const device = holdAt(w, cmd)
        const press = c.press()
        await device.reached()
        const began = await the(w, c.type)
        expect(began.register.fiscal.attemptedAt).toBeInstanceOf(Date)

        const late = await Promise.race([first.goOn(), Bun.sleep(20_000).then(() => { device.open(); return { status: 0, json: 'no answer while the other prints' } })])
        stillAtWork(late)
        atWork(await the(w, c.type), began)

        device.open()
        expect((await press).status).toBe(200)
        await c.done()
        const doc = await the(w, c.type)
        expect([doc.register.fiscal.state, doc.register.fiscal.inDoubt, doc.register.receiptError, !!doc.completedAt]).toEqual(['printed', undefined, undefined, true])
      }, 90_000)
    }

    it(`${kind}, ${PLACES[place]}; the other is done`, async () => {
      const w = await tillWorld(app)
      await other.joins(w)
      const c = await KINDS[kind](w)
      const first = await other.stopped(c.path, c.body, KEY, place)
      await lapse(w, c.type)
      const pressed = await c.press()
      expect(pressed.status).toBe(200)
      const was = await the(w, c.type)
      const late = await first.goOn()
      stillAtWork(late)
      expect({ ...await the(w, c.type), updatedAt: was.updatedAt }).toEqual(was)
      await c.done()
    }, 90_000)
  }
})

describe('a run that stood still before it wrote, while the rest happened without it (#1608)', () => {
  it('a storno that prints nothing, finished by the other before its session closed: not ended, and its sale not given back', async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const saleId = String((await w.sell(1)).json.transaction._id)
    await Invoice.updateOne({ _id: saleId }, { $set: { 'register.fiscal.state': 'none' }, $unset: { 'register.fiscalReceiptNumber': 1, 'register.fiscal.receiptNo': 1 } }).exec()
    const first = await other.stopped(`/trade/pos/session/${w.sessionId}/storno`, { originalTransactionId: saleId, reason: 'customer_return' }, KEY, 'failed-check')
    await lapse(w, 'cash_storno')
    expect((await w.storno(saleId, KEY)).status).toBe(200)
    const was = await the(w, 'cash_storno')
    expect([was.register.fiscal.state, !!was.completedAt]).toEqual(['none', true])
    await closed(w)

    await first.goOn()
    expect({ ...await the(w, 'cash_storno'), updatedAt: was.updatedAt }).toEqual(was)
    expect((await read(saleId)).register.stornoState).toBe('full')
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity]).toEqual([0, 10])
  }, 90_000)

  it('a sale the other printed before its session closed: not removed with its receipt on paper', async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, 'session')
    await lapse(w, c.type)
    expect((await c.press()).status).toBe(200)
    const was = await the(w, c.type)
    await closed(w)
    stillAtWork(await first.goOn())
    expect({ ...await the(w, c.type), updatedAt: was.updatedAt }).toEqual(was)
  }, 90_000)

  it('part of an invoice, paid by the other: its money is not held a second time', async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const inv = await draftOf(w, { method: 'bank_transfer' })
    expect((await send(w, inv.id)).status).toBe(200)
    const first = await other.stopped(`/invoices/${inv.id}/payments`, { date: TODAY(), amount: 10, method: 'cash' }, KEY, 'hold')
    await lapse(w, 'payment_receipt')
    expect((await pay(w, inv.id, 10, 'cash', KEY)).status).toBe(200)
    stillAtWork(await first.goOn())
    const now = await raw(inv.id)
    expect([now.amountPaid, now.payments.length, now.receiptHolds?.length ?? 0]).toEqual([10, 1, 0])
    expect((await pay(w, inv.id, 14, 'cash', 'key-of-the-rest')).status).toBe(200)
  }, 90_000)

  for (const kind of ['a storno', 'a payment']) it(`${kind} that printed, held for a person meanwhile: the paper proves it, and it is booked`, async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const c = await KINDS[kind](w)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    await lapse(w, c.type)
    // Something else printed since, so nothing on the device says whose the last one is.
    w.sim!.lastDocNumber++
    await c.press()
    expect((await the(w, c.type)).register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })

    expect((await first.goOn()).status).toBe(200)
    await c.done()
    const doc = await the(w, c.type)
    expect([doc.register.fiscal.state, doc.register.fiscal.inDoubt, doc.register.receiptError, !!doc.completedAt, doc.leaseUntil]).toEqual(['printed', undefined, undefined, true, undefined])
  }, 90_000)

  for (const kind of ['a storno', 'a payment']) it(`${kind} the device refused, held for a person meanwhile: its own run knows, and gives it up`, async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const c = await KINDS[kind](w)
    const paper = printed(w)
    w.sim!.beforeCommand = cmd => { if (cmd === 0x90 || cmd === 0x2e) throw new Error('no answer') }
    const first = await other.stopped(c.path, c.body, KEY, 'failed')
    w.sim!.beforeCommand = null
    await lapse(w, c.type)
    w.sim!.lastDocNumber++
    await c.press()
    expect((await the(w, c.type)).register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })

    await first.goOn()
    const doc = await the(w, c.type)
    expect([doc.status, doc.register.fiscal.state, doc.register.fiscal.inDoubt, printed(w)]).toEqual(['voided', 'failed', undefined, paper])
    // Nothing of it is held any more, so the same thing is done again, once.
    const again = await w.call('POST', c.path, c.body, 'another-key')
    expect(again.status).toBe(200)
    expect(printed(w)).toBe(paper + 1)
  }, 90_000)

  /** A sale whose receipt is on paper and whose run stands before it says so; a person looked, found nothing, and printed one by hand. */
  async function byHandMeanwhile(slip: (w: TillWorld, own: string) => string | undefined) {
    const w = await tillWorld(app)
    await other.joins(w)
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    const own = String(w.sim!.lastDocNumber)
    await lapse(w, c.type)
    w.sim!.lastDocNumber++
    await c.press()
    const { _id } = await the(w, c.type)
    expect((await settle(w, _id, { printed: false })).status).toBe(200)
    expect((await settle(w, _id, { printed: true, byHand: true })).status).toBe(200)
    const number = slip(w, own)
    if (number) expect((await settle(w, _id, { printed: true, receiptNumber: number, printedAt: slipNow(), confirmNumber: true })).json.code).toBeUndefined()
    const session = await sessionOf(w)
    await first.goOn()
    expect(printed(w)).toBe(1)
    const after = await sessionOf(w)
    expect([after.totalCash, after.transactionCount]).toEqual([session.totalCash, session.transactionCount])
    const trail: any[] = await AuditLog.find({ entityId: _id, action: 'receipt_printed_twice' }).lean().exec()
    return { w, id: _id, own, number, trail, fiscal: await fiscalOf(w, _id), doc: await read(_id) }
  }

  it('a sale printed by hand whose own receipt came out after all: both numbers on its page and on the trail, and nothing reversed', async () => {
    const r = await byHandMeanwhile(w => String(w.sim!.lastDocNumber))
    expect(r.fiscal).toMatchObject({ state: 'printed', byHand: true, receiptNumber: r.number, alsoPrinted: { at: expect.any(String) } })
    expect(Number(r.fiscal.alsoPrinted.receiptNumber)).toBe(Number(r.own))
    expect(r.trail.map(t => t.changes.map((x: any) => [x.field, x.oldValue, Number(x.newValue)]))).toEqual([[['receiptNumber', r.number, Number(r.own)]]])
    expect(r.doc.register).toMatchObject({ fiscalReceiptNumber: r.number, settled: { printed: true, byHand: true } })
    expect(await Invoice.countDocuments({ orgId: r.w.oid, type: 'cash_storno' })).toBe(0)
  }, 90_000)

  it('and where the person gave no number: LGR\'s stands beside "by hand", and the slip still wants its own', async () => {
    const r = await byHandMeanwhile(() => undefined)
    expect(r.fiscal).toMatchObject({ byHand: true, numberMissing: true })
    expect(Number(r.fiscal.alsoPrinted.receiptNumber)).toBe(Number(r.own))
    expect(r.trail).toHaveLength(1)
    // Typed later off LGR's own slip, there was only ever one.
    expect((await settle(r.w, r.id, { printed: true, receiptNumber: r.own, printedAt: slipNow(), confirmNumber: true })).json.code).toBeUndefined()
    expect((await fiscalOf(r.w, r.id)).alsoPrinted).toBeUndefined()
  }, 90_000)

  it('the number of LGR\'s own slip, typed as one by hand: one receipt, and nobody is told of two', async () => {
    const r = await byHandMeanwhile((_, own) => own)
    expect([r.fiscal.alsoPrinted, r.trail]).toEqual([undefined, []])
  }, 90_000)
})

describe('what an older version left printed and in doubt at once (#1608)', () => {
  /** As it was left: the paper on record, the hold's mark beside it, and the money of it in no session. */
  async function left(w: TillWorld, kind: string) {
    const c = await KINDS[kind](w)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    await lapse(w, c.type)
    w.sim!.lastDocNumber++
    await c.press()
    const { _id } = await the(w, c.type)
    // That version's own write, which left the mark; and a storno it called complete.
    await Invoice.updateOne({ _id }, {
      $set: { 'register.fiscal.state': 'printed', 'register.fiscal.receiptNo': '0000777', 'register.fiscalReceiptNumber': '0000777', 'register.printedAt': new Date(), ...(c.type === 'cash_storno' ? { completedAt: new Date() } : {}) },
    }).exec()
    return { c, id: _id, wakes: first.goOn }
  }

  for (const kind of ['a storno', 'a payment']) it(`${kind}: "not printed" is refused, one press books it once, and no device is asked`, async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const { c, id, wakes } = await left(w, kind)
    forgetDevices()
    expect(await fiscalOf(w, id)).toMatchObject({ state: 'printed', inDoubt: true })
    const was = await read(id)
    expect(await settle(w, id, { printed: false })).toMatchObject({ status: 409, json: { code: 'receipt_is_printed' } })
    expect(await read(id)).toEqual(was)

    const both = await Promise.all([settle(w, id, { printed: true }), settle(w, id, { printed: true })])
    expect(both.some(r => r.status === 200)).toBe(true)
    await c.done()
    const doc = await read(id)
    expect([doc.status, doc.register.fiscal.state, doc.register.fiscal.inDoubt, doc.register.fiscalReceiptNumber, doc.register.receiptError, !!doc.completedAt]).toEqual(['paid', 'printed', undefined, '0000777', undefined, true])
    expect(doc.register.settled).toMatchObject({ printed: true })
    expect(await AuditLog.countDocuments({ entityId: id, action: /settle/ })).toBe(1)
    // And the run that printed it wakes last of all: there is nothing left of it to book.
    await wakes()
    await c.done()
  }, 90_000)

  it('a storno whose booking stops halfway is open again, so the next touch finishes it', async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const { c, id, wakes } = await left(w, 'a storno')
    const real = POSSession.updateOne
    ;(POSSession as any).updateOne = () => { throw new Error('the process ended') }
    try { expect((await settle(w, id, { printed: true })).status).toBe(500) } finally { (POSSession as any).updateOne = real }
    const stopped = await read(id)
    expect([stopped.completedAt, stopped.leaseUntil instanceof Date, stopped.register.sessionTotalsApplied]).toEqual([undefined, true, undefined])
    await lapse(w, c.type)
    expect((await settle(w, id, { printed: true })).status).toBe(200)
    await c.done()
    await wakes()
  }, 90_000)
})
