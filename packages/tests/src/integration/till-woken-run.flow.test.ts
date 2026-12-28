import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice } from 'db/models'
import { setTurnRefusal } from 'fiscal/device-turn'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter } from 'fiscal/fiscal-device.service'
import { runReceiptSteps } from 'services/biz/cash-register/payment-receipt.service'
import { recordPrinted } from 'services/biz/cash-register/record-printed'
import { rollBack, runStornoSteps, type RegisterContext } from 'services/biz/cash-register/register.service'
import { returnStornoStock } from 'services/biz/cash-register/storno-return'
import { endFailed } from 'services/biz/cash-register/unsent-sale'
import { createApiApp } from '../../../api/src/api.js'
import { finishDeadSale } from '../../../api/src/invoicing/lib/cash-register-till.js'
import { refusalOfRecord } from '../../../api/src/lib/till-turn.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { clerkSale, clerkSession, draftOf, gate, pay, raw, send, sessionOf, TODAY, until } from '../helpers/receipt-world'
import { secondTill, type Answer, type SecondTill } from '../helpers/second-till'
import { around, CLAIM, fiscalOf, HOLD, KEY, lapse, payment, refund, sale, settle, slipNow, storno, the, type Case } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { dead, failed, print, printed, read } from '../helpers/unsent-world'

/**
 * #1608, what a run may say when it wakes: what only the device's counter told it proves nothing, for another till prints on
 * the same device; and what another run finished is not begun, ended or claimed again. Two real processes, as in
 * `till-two-processes.flow.test.ts`; where the order of two writes is all there is to it, one process and `around`.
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
afterEach(async () => { setTurnRefusal(refusalOfRecord); forgetDevices(); await clearCollections() }, 30_000)

const KINDS: Record<string, (w: TillWorld) => Promise<Case>> = { 'a sale': sale, 'a storno': storno, 'a payment': payment }
const set = (id: unknown, $set: Record<string, unknown>, $unset: Record<string, 1> = {}) =>
  Invoice.updateOne({ _id: id }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) }).exec()
const PAST = () => new Date(Date.now() - 1000)
const stillAtWork = (r: Answer) => expect(r).toMatchObject({ status: 409, json: { code: 'idempotency_in_progress' } })
const trail = (id: unknown, action: string) => AuditLog.countDocuments({ entityId: id, action })
/** As it stands, but for the moment of its last write. */
const same = async (id: unknown, was: any) => expect({ ...await read(id), updatedAt: was.updatedAt }).toEqual(was)
const world = async () => { const w = await tillWorld(app); await other.joins(w); return w }
/** A run with no device, as whoever finishes a document has. */
const alone = (w: TillWorld): RegisterContext => ({
  orgId: w.orgId, user: { id: String(w.user._id), operatorCode: '0001' }, session: null, printer: null, allowNegative: true, audit: { module: 'trade', entityType: 'pos_transaction' },
})

describe('another till printed while a run stood still before its payment: the counter it moved proves nothing (#1608)', () => {
  /** The run stands between its lines and its payment, another holds its document for a person, and another cashier's sale prints. */
  async function meanwhile(w: TillWorld, kind: string) {
    const clerk = await clerkSession(w)
    const c = await KINDS[kind](w)
    const first = await other.stopped(c.path, c.body, KEY, 'wire35')
    await lapse(w, c.type)
    await c.press()
    const held = await Invoice.findOne({ orgId: w.oid, clientKey: KEY }).lean().exec() as any
    expect(held.register.fiscal.state).toBe('unknown')
    const theirs = await clerkSale(w, clerk, 1, 'key-of-the-clerk')
    expect(theirs.status).toBe(200)
    return { c, first, held, theirs: String(theirs.json.transaction.fiscalReceiptNumber) }
  }

  for (const [kind, code] of [['a storno', 'storno_in_doubt'], ['a payment', 'receipt_in_doubt']]) it(`${kind}: it stays a person's to settle, books nothing, and takes no number`, async () => {
    const w = await world()
    const { c, first, held } = await meanwhile(w, kind)
    const [paper, cash] = [printed(w), (await sessionOf(w)).totalCash]
    expect(await first.goOn()).toMatchObject({ status: 409, json: { code } })
    await same(held._id, held)
    expect((await sessionOf(w)).totalCash).toBe(cash)

    // They looked: nothing of it is on the device. It is given up, and the same thing is done again, once.
    expect((await settle(w, held._id, { printed: false })).status).toBe(200)
    expect((await read(held._id)).status).toBe('voided')
    expect((await w.call('POST', c.path, c.body, 'another-key')).status).toBe(200)
    expect(printed(w)).toBe(paper + 1)
  }, 90_000)

  it('a sale: it stays unknown, and takes no number of another sale', async () => {
    const w = await world()
    const { first, held, theirs } = await meanwhile(w, 'a sale')
    expect((await first.goOn()).status).toBe(200)
    await same(held._id, held)
    expect(held.register.fiscalReceiptNumber).toBeUndefined()
    expect(await w.storno(String(held._id), 'its-storno')).toMatchObject({ status: 409, json: { code: 'sale_receipt_in_doubt' } })
    expect(await Invoice.countDocuments({ orgId: w.oid, 'register.fiscalReceiptNumber': theirs })).toBe(1)
  }, 90_000)
})

describe('a sale a person settled while its own run stood still, and which only the counter says printed (#1608)', () => {
  /** Settled "not printed", with nothing open on the device any more. The run stands right before `command`. */
  async function settledMeanwhile(w: TillWorld, command: string) {
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, command)
    await lapse(w, c.type)
    await c.press()
    const { _id } = await the(w, c.type)
    const open = w.sim!.receipt
    w.sim!.receipt = null
    expect((await settle(w, _id, { printed: false })).status).toBe(200)
    return { id: _id, first, open }
  }
  const byHand = async (w: TillWorld, id: unknown, slip?: string) =>
    expect((await settle(w, id, { printed: true, byHand: true, ...(slip ? { receiptNumber: slip, printedAt: slipNow() } : {}) })).status).toBe(200)

  it('printed by hand with no number: its page says that LGR\'s may have come out too, and no more, until that slip\'s number is typed', async () => {
    const w = await world()
    const { id, first } = await settledMeanwhile(w, 'wire35')
    await byHand(w, id)
    w.sim!.lastDocNumber++ // The one receipt there is.
    const was = await read(id)
    expect((await first.goOn()).status).toBe(200)
    const now = await read(id)
    expect([now.register.fiscal, now.register.printedAt, now.register.settled.alsoPrinted]).toEqual([was.register.fiscal, was.register.printedAt, undefined])
    const number = String(w.sim!.lastDocNumber).padStart(7, '0')
    const said = await fiscalOf(w, id)
    expect([said.alsoPrinted, said.mayHavePrinted]).toEqual([undefined, { at: expect.any(String), receiptNumber: number }])
    expect([printed(w), await trail(id, 'receipt_printed_twice')]).toEqual([0, 0])

    expect((await settle(w, id, { printed: true, receiptNumber: String(Number(number)), printedAt: slipNow() })).status).toBe(200)
    expect((await fiscalOf(w, id)).mayHavePrinted).toBeUndefined()
  }, 90_000)

  it('printed by hand with that number: there is one receipt, and nothing is said', async () => {
    const w = await world()
    const { id, first } = await settledMeanwhile(w, 'wire35')
    w.sim!.lastDocNumber++
    await byHand(w, id, String(w.sim!.lastDocNumber))
    const was = await read(id)
    await first.goOn()
    await same(id, was)
  }, 90_000)

  it('printed, with the number off LGR\'s own slip, while another till prints the next one: there is one receipt, and nothing is said', async () => {
    const w = await world()
    const clerk = await clerkSession(w)
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, 'wire38')
    await lapse(w, c.type)
    await c.press()
    const { _id } = await the(w, c.type)
    // It is out: somebody closed it on the device, and typed its number.
    w.sim!.receipt = null
    const number = String(++w.sim!.lastDocNumber)
    expect((await settle(w, _id, { printed: true, receiptNumber: number })).status).toBe(200)
    expect((await clerkSale(w, clerk, 1, 'key-of-the-clerk')).status).toBe(200)
    const was = await read(_id)
    await first.goOn()
    await same(_id, was)
    expect((await fiscalOf(w, _id)).mayHavePrinted).toBeUndefined()
  }, 90_000)

  it('a second receipt that did come out, its close unanswered: said as a maybe, with its number', async () => {
    const w = await world()
    const { id, first, open } = await settledMeanwhile(w, 'wire38')
    w.sim!.lastDocNumber = 40
    await byHand(w, id, '40')
    w.sim!.lastDocNumber = 100
    w.sim!.receipt = open
    // It closes, and every answer to the close is lost.
    w.sim!.beforeCommand = cmd => { if (cmd === 0x38) w.sim!.loseNextAnswers = 20; else w.sim!.loseNextAnswers = 0 }
    await first.goOn()
    expect(printed(w)).toBe(1)
    const said = await fiscalOf(w, id)
    expect(said).toMatchObject({ state: 'printed', byHand: true, receiptNumber: '40', mayHavePrinted: { receiptNumber: '0000101' } })
    expect([said.alsoPrinted, await trail(id, 'receipt_printed_twice')]).toEqual([undefined, 0])
  }, 120_000)

  it('settled "not printed" and no more: that stands, its page says the maybe, and it is still there once a person says "by hand"', async () => {
    const w = await world()
    const { id, first } = await settledMeanwhile(w, 'wire35')
    // Two more on the device: nothing says whose they are, so there is no number to say.
    w.sim!.lastDocNumber += 2
    const was = await read(id)
    await first.goOn()
    const now = await read(id)
    expect([now.register.fiscal, now.register.receiptError]).toEqual([was.register.fiscal, was.register.receiptError])
    expect(await fiscalOf(w, id)).toMatchObject({ state: 'failed', failedReceipt: true, mayHavePrinted: { at: expect.any(String) } })
    await byHand(w, id)
    const said = await fiscalOf(w, id)
    expect([said.byHand, said.mayHavePrinted]).toEqual([true, { at: expect.any(String) }])
  }, 90_000)
})

it('a run the counter tells "printed" while another run is at the document: it is left to that one (#1608)', async () => {
  const w = await world()
  const others = new Date(Date.now() + 5_000)
  w.sim!.beforeCommand = async cmd => {
    if (cmd !== 0x38) return
    w.sim!.beforeCommand = null
    await set((await the(w, 'cash_sale'))._id, { 'register.fiscal.attemptedAt': others })
    w.sim!.receipt = null
    w.sim!.lastDocNumber++
  }
  stillAtWork(await w.sell(1, {}, KEY))
  const doc = await the(w, 'cash_sale')
  expect([doc.register.fiscal.state, doc.register.fiscal.attemptedAt, doc.register.fiscal.error, doc.register.fiscalReceiptNumber]).toEqual(['pending', others, undefined, undefined])
}, 60_000)

describe('a receipt that did print, settled "not printed" meanwhile (#1608)', () => {
  for (const kind of ['a storno', 'a payment']) it(`${kind} given up: its run writes nothing over it, and says beside it that it printed (#1617)`, async () => {
    const w = await world()
    const c = await KINDS[kind](w)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    await lapse(w, c.type)
    w.sim!.lastDocNumber++
    await c.press()
    const { _id } = await the(w, c.type)
    expect((await settle(w, _id, { printed: false })).status).toBe(200)
    const was = await read(_id)
    expect(was.status).toBe('voided')
    await first.goOn()
    const now = (await read(_id)).register
    const { alsoPrinted, ...fiscal } = now.fiscal
    expect(fiscal).toEqual(was.register.fiscal)
    const its = w.sim!.receipts.at(-1)!.number
    expect([alsoPrinted.receiptNumber, now.provedReceipts]).toEqual([its, [its]])
    await set(_id, {}, { 'register.fiscal.alsoPrinted': 1, 'register.provedReceipts': 1 })
    await same(_id, was)
  }, 90_000)
})

describe('what an older version left printed and in doubt, on the counter\'s word alone (#1608)', () => {
  /** That version's own write, and what it went on to do: a storno's goods came back, and it was called complete. */
  async function left(w: TillWorld, kind: string) {
    const c = await KINDS[kind](w)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    await lapse(w, c.type)
    w.sim!.lastDocNumber++
    await c.press()
    const doc = await the(w, c.type)
    const number = '0000777'
    await set(doc._id, { 'register.fiscal.state': 'printed', 'register.fiscal.error': 'no answer', 'register.receiptError': 'The receipt printed, but the device reported a problem', 'register.fiscal.receiptNo': number, 'register.fiscalReceiptNumber': number, 'register.printedAt': new Date() })
    if (c.type === 'cash_storno') {
      const movementId = await returnStornoStock(String(w.user._id), doc, await read(doc.relatedInvoiceId))
      await set(doc._id, { 'register.movementId': movementId, completedAt: new Date() })
      expect((await w.stock()).quantity).toBe(10)
    }
    return { c, id: doc._id, wakes: first.goOn }
  }

  for (const kind of ['a storno', 'a payment']) {
    it(`${kind}: "not printed" gives it up, and what it stood for is done again`, async () => {
      const w = await world()
      const { c, id, wakes } = await left(w, kind)
      const said = await fiscalOf(w, id)
      expect([said.inDoubt, said.moneyMissing, said.receiptNumber]).toEqual([true, undefined, undefined])
      const cash = (await sessionOf(w)).totalCash
      expect((await settle(w, id, { printed: false })).status).toBe(200)
      const doc = await read(id)
      expect([doc.status, doc.register.fiscal.state, doc.register.fiscal.inDoubt, doc.register.fiscalReceiptNumber, doc.register.fiscal.receiptNo, !!doc.completedAt]).toEqual(['voided', 'failed', undefined, undefined, undefined, true])
      expect((await sessionOf(w)).totalCash).toBe(cash)
      if (kind === 'a storno') {
        // Its goods are with the customer again, and the sale stands.
        expect([(await w.stock()).quantity, (await read(doc.relatedInvoiceId)).register.stornoState]).toEqual([9, 'none'])
      }
      expect((await w.call('POST', c.path, c.body, 'another-key')).status).toBe(200)
      if (kind === 'a storno') expect((await w.stock()).quantity).toBe(10)
      await wakes()
      expect((await read(id)).status).toBe('voided')
    }, 90_000)

    it(`${kind}: "printed" books it once, under the number off the slip or none`, async () => {
      for (const number of ['101', undefined]) {
        const w = await world()
        const { c, id, wakes } = await left(w, kind)
        expect((await settle(w, id, { printed: true, ...(number ? { receiptNumber: number, confirmNumber: true } : {}) })).status).toBe(200)
        await c.done()
        const doc = await read(id)
        expect([doc.status, doc.register.fiscal.state, doc.register.fiscal.inDoubt, doc.register.fiscal.error, doc.register.receiptError, doc.register.fiscalReceiptNumber, !!doc.completedAt]).toEqual(['paid', 'printed', undefined, undefined, undefined, number, true])
        await wakes()
        await c.done()
        forgetDevices()
        await clearCollections()
      }
    }, 120_000)
  }

  it('a storno whose settling process ended between its goods and its end: a lease finds it, and the goods are not taken twice', async () => {
    const w = await world()
    const { id, wakes } = await left(w, 'a storno')
    const VOIDED = (u: any) => u?.$set?.status === 'voided'
    expect((await around(VOIDED, async () => { throw new Error('the process ended') }, () => settle(w, id, { printed: false }))).status).toBe(500)
    const stopped = await read(id)
    expect([stopped.status, stopped.register.fiscal.state, stopped.completedAt, stopped.leaseUntil > new Date(), (await w.stock()).quantity]).toEqual(['paid', 'failed', undefined, true, 9])

    await set(id, { leaseUntil: PAST() })
    expect((await settle(w, id, { printed: false })).status).toBe(200)
    const doc = await read(id)
    expect([doc.status, doc.register.stockError, (await w.stock()).quantity, (await read(doc.relatedInvoiceId)).register.stornoState]).toEqual(['voided', undefined, 9, 'none'])
    await wakes()
  }, 90_000)

  it('a storno whose goods left again meanwhile: given up all the same, and it says that they could not be taken back', async () => {
    const w = await world()
    const { id, wakes } = await left(w, 'a storno')
    expect((await w.sell(10, {}, 'all-that-is-left')).status).toBe(200)
    expect((await settle(w, id, { printed: false })).status).toBe(200)
    const doc = await read(id)
    expect([doc.status, (await w.stock()).quantity, (await read(doc.relatedInvoiceId)).register.stornoState]).toEqual(['voided', 0, 'none'])
    expect(doc.register.stockError).toBeTruthy()
    await wakes()
  }, 90_000)
})

describe('a run whose turn on the device never came, or that wakes before its claim, after another finished its document (#1608)', () => {
  /** A slip's storno, whose device goes silent as the other run books it: it prints nothing (`none`). */
  async function bookedAsNone(w: TillWorld, whole: boolean) {
    const saleId = String((await w.sell(1, { text: true })).json.transaction._id)
    let id: any
    setTurnRefusal(async () => {
      if (id) return null
      id = (await the(w, 'cash_storno'))._id
      await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal': { state: 'none' } }, $unset: { 'register.receiptText': 1 } }).exec()
      if (whole) await runStornoSteps(alone(w), String(id))
      throw new Error('the database is away')
    })
    const r = await w.storno(saleId, KEY)
    return { r, id, saleId }
  }

  it('a storno booked with no slip: it is not ended, and its sale is not given back for a second one', async () => {
    const w = await world()
    const { r, id, saleId } = await bookedAsNone(w, true)
    stillAtWork(r)
    const doc = await read(id)
    expect([doc.status, doc.register.fiscal.state, doc.register.receiptError, !!doc.completedAt]).toEqual(['paid', 'none', undefined, true])
    expect((await read(saleId)).register.stornoState).toBe('full')
    expect((await w.storno(saleId, 'another-key')).status).toBe(400)
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity]).toEqual([0, 10])
  }, 60_000)

  it('nor while the other is still booking it', async () => {
    const w = await world()
    const { r, id, saleId } = await bookedAsNone(w, false)
    stillAtWork(r)
    const doc = await read(id)
    expect([doc.status, doc.register.fiscal.state, doc.register.receiptError, doc.completedAt]).toEqual(['paid', 'none', undefined, undefined])
    expect((await read(saleId)).register.stornoState).toBe('full')
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity]).toEqual([12, 9])
  }, 60_000)

  for (const [what, when] of [['claims what its receipt holds', CLAIM], ['holds the money on its note', HOLD]] as const) {
    it(`a refund the other gave up, whose run then ${what}: nothing is left behind, and the refund is made again`, async () => {
      const w = await world()
      const r = await refund(w)
      stillAtWork(await around(when, async () => { await runReceiptSteps(alone(w), String((await r.its())._id)) }, r.press))
      expect((await r.its()).status).toBe('voided')
      expect([await r.claims(), (await raw(r.note.id)).receiptHolds?.length ?? 0]).toEqual([0, 0])
      expect((await r.press('another-key')).status).toBe(200)
      expect(printed(w)).toBe(2)
    }, 60_000)

    it(`a refund the other printed, whose run then ${what}: its claim stays, so nothing is refunded twice`, async () => {
      const w = await world()
      const r = await refund(w)
      stillAtWork(await around(when, async () => {
        await set((await r.its())._id, { leaseUntil: PAST() })
        expect((await r.press()).status).toBe(200)
      }, r.press))
      expect((await r.its()).register.fiscal.state).toBe('printed')
      expect([await r.claims(), (await raw(r.note.id)).receiptHolds?.length ?? 0, (await raw(r.note.id)).payments.length, printed(w)]).toEqual([1, 0, 1, 2])
    }, 60_000)
  }

  it('a refund the other is giving up right then: the claim of one that failed is given back before it is voided', async () => {
    const w = await world()
    const r = await refund(w)
    stillAtWork(await around(CLAIM, async () => set((await r.its())._id, { 'register.fiscal.state': 'failed' }), r.press))
    expect(await r.claims()).toBe(0)
  }, 60_000)
})

it('a later print that stood still in the clearing before it, which then fails, while another run prints the sale: it says so, and nothing of "not printed" (#1608)', async () => {
  const w = await tillWorld(app)
  await other.joins(w)
  const id = await failed(w)
  let b: Awaited<ReturnType<SecondTill['stopped']>> | undefined
  const driver: any = new EltradeFiscalPrinter(w.sim!.exchange, w.deviceId)
  driver.clearLeftovers = async () => {
    await lapse(w, 'cash_sale')
    b = await other.stopped(`/cash-register/documents/${id}/print-receipt`, {}, undefined, 'wire90')
    throw new Error('Serial read timeout')
  }
  registerPrinter(w.deviceId, driver)
  expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'receipt_printing' } })
  expect(await b!.goOn({ onTime: true })).toMatchObject({ status: 200, json: { printed: true } })
  expect(printed(w)).toBe(1)
}, 60_000)

describe('a run hands down the lease it took, so that its first read is held against it (#1608)', () => {
  /** The request stands between its lease and its first read. `takes` begins to print, and is stopped at the device. */
  async function takenOver(w: TillWorld, o: { path: string; body: unknown; key?: string; doc: () => Promise<any>; takes: () => Promise<Answer> }) {
    const first = await other.stopped(o.path, o.body, o.key, 'lease')
    const { _id } = await o.doc()
    await set(_id, { leaseUntil: PAST() })
    const { closed, open } = gate()
    let there = false
    w.sim!.beforeCommand = async cmd => { if (cmd === 0x90 && !there) { there = true; await closed } }
    const press = o.takes()
    await until(() => there, 'its receipt to open')
    const began = await read(_id)
    expect(began.register.fiscal.attemptedAt).toBeInstanceOf(Date)
    const late = await Promise.race([first.goOn(), Bun.sleep(20_000).then((): Answer => ({ status: 0, json: 'no answer' }))])
    const now = await read(_id)
    open()
    w.sim!.beforeCommand = null
    expect([now.register.fiscal, now.register.receiptError, now.completedAt]).toEqual([began.register.fiscal, undefined, undefined])
    expect((await press).status).toBe(200)
    expect((await read(_id)).register.fiscal).toMatchObject({ state: 'printed' })
    expect((await read(_id)).register.fiscal.inDoubt).toBeUndefined()
    return late
  }
  const sold = (w: TillWorld) => () => the(w, 'cash_sale')

  it('a sale of the back office', async () => {
    const w = await world()
    stillAtWork(await takenOver(w, { path: '/invoices', body: w.cashSaleBody(1, { receipt: 'fiscal' }), key: KEY, doc: sold(w), takes: () => w.cashierBackOfficeSale(1, { receipt: 'fiscal' }, KEY) }))
    expect(printed(w)).toBe(1)
  }, 90_000)

  it('the keyed retry of a sale', async () => {
    const w = await world()
    await dead(w, { key: KEY })
    stillAtWork(await takenOver(w, { path: `/trade/pos/session/${w.sessionId}/transaction`, body: w.saleBody(1), key: KEY, doc: sold(w), takes: () => w.sell(1, {}, KEY) }))
    expect(printed(w)).toBe(1)
  }, 90_000)

  it('a receipt printed later', async () => {
    const w = await world()
    const id = await dead(w, { key: KEY })
    expect(await takenOver(w, { path: `/cash-register/documents/${id}/print-receipt`, body: {}, doc: sold(w), takes: () => w.sell(1, {}, KEY) }))
      .toMatchObject({ status: 409, json: { code: 'receipt_not_now' } })
    expect(printed(w)).toBe(1)
  }, 90_000)

  it('a dead sale finished for its storno', async () => {
    const w = await world()
    const id = await dead(w, { key: KEY })
    const late = await takenOver(w, { path: `/trade/pos/session/${w.sessionId}/storno`, body: { originalTransactionId: id, reason: 'customer_return' }, key: 'its-storno', doc: sold(w), takes: () => w.sell(1, {}, KEY) })
    expect(late.status).toBe(409)
    expect([printed(w), await Invoice.countDocuments({ orgId: w.oid, type: 'cash_storno' })]).toEqual([1, 0])
  }, 90_000)

  it('a part of a refund', async () => {
    const w = await world()
    const inv = await draftOf(w, { method: 'cash' })
    await send(w, inv.id)
    const note = await draftOf(w, { type: 'credit_note', method: 'bank_transfer', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
    await send(w, note.id)
    stillAtWork(await takenOver(w, {
      path: `/invoices/${note.id}/payments`, body: { date: TODAY(), amount: 24, method: 'cash' }, key: KEY,
      doc: () => Invoice.findOne({ orgId: w.oid, type: 'payment_storno' }).lean().exec() as any, takes: () => pay(w, note.id, 24, 'cash', KEY),
    }))
    expect(printed(w)).toBe(2)
  }, 90_000)
})

describe('guards that stayed green when they were taken out (#1608)', () => {
  /** A finished storno of a till sale, as another run left it. */
  async function reversed(w: TillWorld) {
    const saleId = String((await w.sell(1)).json.transaction._id)
    expect((await w.storno(saleId, KEY)).status).toBe(200)
    return the(w, 'cash_storno')
  }

  it('what removes or ends a document that prints nothing asks for its totals, and for its end, each alone', async () => {
    const w = await world()
    const doc = await reversed(w)
    const before = { ...doc, completedAt: undefined, register: { ...doc.register, sessionTotalsApplied: undefined, fiscal: { state: 'none' } } }
    // Its money is in the session, and it is not finished yet; or it is finished, and its session had closed.
    for (const $unset of [{ completedAt: 1 }, { 'register.sessionTotalsApplied': 1 }] as Record<string, 1>[]) {
      await Invoice.replaceOne({ _id: doc._id }, doc).exec()
      await set(doc._id, { 'register.fiscal': { state: 'none' } }, $unset)
      const was = await read(doc._id)
      const e: any = await captureRejection(rollBack(before))
      expect(e?.body?.code).toBe('idempotency_in_progress')
      await endFailed(before, 'the session closed')
      await same(doc._id, was)
    }
    // As this run read it, it goes: not with a number of the sale (УНП) another run drew since (#1617).
    await set(doc._id, {}, { completedAt: 1, 'register.sessionTotalsApplied': 1 })
    expect((await captureRejection(rollBack(before)) as any)?.body?.code).toBe('idempotency_in_progress')
    await set(doc._id, {}, { 'register.unp': 1 })
    await rollBack(before)
    expect(await read(doc._id)).toBeNull()
  }, 60_000)

  it('one taken off a person\'s hands gets a lease: should its run die then, the next touch finds it', async () => {
    const w = await world()
    const doc = await reversed(w)
    for (const ends of [() => recordPrinted(doc, '102'), () => endFailed(doc, 'the device refused it')]) {
      await set(doc._id, { 'register.fiscal.state': 'unknown', 'register.fiscal.inDoubt': true }, { completedAt: 1, leaseUntil: 1, 'register.sessionTotalsApplied': 1 })
      const now = await ends()
      expect([now.register.fiscal.inDoubt, now.leaseUntil > new Date()]).toEqual([undefined, true])
    }
  }, 60_000)

  it('a sale on a slip that printed, called unknown meanwhile: the paper stands, and the error goes', async () => {
    const w = await world()
    const c = await sale(w, true)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    await lapse(w, c.type)
    expect(await finishDeadSale(w.orgId, { id: String(w.user._id), operatorCode: '0001' }, await the(w, c.type))).toBe(true)
    expect((await the(w, c.type)).register).toMatchObject({ receiptError: expect.any(String), fiscal: { state: 'unknown' } })
    expect((await first.goOn()).status).toBe(200)
    const doc = await the(w, c.type)
    expect([doc.register.fiscal.state, doc.register.receiptError]).toEqual(['printed', undefined])
    await c.done()
  }, 90_000)

  it('a storno on a slip that printed, held for a person meanwhile: the paper stands, and it is booked', async () => {
    const w = await world()
    const c = await storno(w, true)
    const first = await other.stopped(c.path, c.body, KEY, 'printed')
    await lapse(w, c.type)
    const saleId = String((c.body as any).originalTransactionId)
    expect((await w.storno(saleId, 'another-key')).json.code).toBe('storno_in_doubt')
    expect((await first.goOn()).status).toBe(200)
    await c.done()
    const doc = await the(w, c.type)
    expect([doc.register.fiscal.state, doc.register.fiscal.inDoubt, doc.register.receiptError, !!doc.completedAt]).toEqual(['printed', undefined, undefined, true])
  }, 90_000)

  it('a payment on a device that prints a slip, as this run was told: the receipt another run prints stays a fiscal one', async () => {
    const w = await world()
    const inv = await draftOf(w, { method: 'bank_transfer' })
    await send(w, inv.id)
    w.sim!.unfiscalizedUnit = true
    const IS_TEXT = (u: any) => u?.$set?.['register.fiscal.mode'] === 'text'
    const fiscal = { 'register.isFiscal': true, 'register.fiscal.mode': 'fiscal', 'register.fiscal.attemptedAt': new Date() }
    stillAtWork(await around(IS_TEXT, id => set(id, fiscal), () => pay(w, inv.id, 24, 'cash', KEY)))
    const doc = await the(w, 'payment_receipt')
    expect([doc.register.isFiscal, doc.register.fiscal.mode, doc.register.fiscal.state]).toEqual([true, 'fiscal', 'pending'])
  }, 60_000)

  it('what a dead request left is finished as the lease finds it, not as the list read it', async () => {
    const w = await world()
    const saleId = String((await w.sell(1)).json.transaction._id)
    await around(u => u?.$set?.['register.fiscal.attemptedAt'] instanceof Date, async () => { throw new Error('the process ended') }, () => w.storno(saleId, KEY))
    const { _id } = await the(w, 'cash_storno')
    await set(_id, { leaseUntil: PAST() })
    // Between the two its own retry began to print it, and that process ended as well.
    const LEASE = (u: any) => !!u?.$set?.leaseUntil && Object.keys(u.$set).length === 1
    const began = { 'register.fiscal.attemptedAt': new Date(), 'register.fiscal.counterBefore': 5 }
    const r = await around(LEASE, id => { expect(id).toBe(String(_id)); return set(_id, began) }, () => w.storno(saleId, 'another-key'))
    expect(r).toMatchObject({ status: 409, json: { code: 'storno_in_doubt' } })
    expect((await read(_id)).register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })
  }, 60_000)
})
