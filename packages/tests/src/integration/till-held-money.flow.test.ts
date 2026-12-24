import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Invoice } from 'db/models'
import { setTurnRefusal } from 'fiscal/device-turn'
import { letGo } from 'services/biz/cash-register/payment-hold'
import { runReceiptSteps } from 'services/biz/cash-register/payment-receipt.service'
import type { RegisterContext } from 'services/biz/cash-register/register.service'
import { createApiApp } from '../../../api/src/api.js'
import { documentContext } from '../../../api/src/invoicing/lib/cash-register-till.js'
import { refusalOfRecord } from '../../../api/src/lib/till-turn.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { draftOf, gate, pay, raw, send, TODAY, until } from '../helpers/receipt-world'
import { secondTill, type Answer, type SecondTill } from '../helpers/second-till'
import { around, CLAIM, HOLD, KEY, refund, settle } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { printed } from '../helpers/unsent-world'

/**
 * #1608: the money a payment's receipt holds on its invoice, a refund's storno on its credit note, and what that storno claims
 * of the receipt it cites. Two runs share them, for there is one document: a run that wakes takes them away only when the other
 * has done with them. Taken from one a person still has to settle, the same money was paid again by bank and booked twice.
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

const world = async () => { const w = await tillWorld(app); await other.joins(w); return w }
const stillAtWork = (r: Answer) => expect(r).toMatchObject({ status: 409, json: { code: 'idempotency_in_progress' } })
/** The one document both runs are at. */
const its = (w: TillWorld): Promise<any> => Invoice.findOne({ orgId: w.oid, clientKey: KEY }).lean().exec() as any
const free = async (w: TillWorld) => { await Invoice.updateOne({ orgId: w.oid, clientKey: KEY }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).exec() }

/** 24 in cash on `id`: a payment of an invoice, or a refund on a credit note. What is held for it, and claimed. */
interface Money { id: string; press: (key?: string) => Promise<Answer>; byBank: () => Promise<Answer>; left: () => Promise<{ holds: number; claims: number }> }
async function payment(w: TillWorld): Promise<Money> {
  const { id } = await draftOf(w, { method: 'bank_transfer' })
  expect((await send(w, id)).status).toBe(200)
  return {
    id, press: (key = KEY) => pay(w, id, 24, 'cash', key), byBank: () => pay(w, id, 24, 'bank_transfer', 'by-the-bank'),
    left: async () => ({ holds: (await raw(id)).receiptHolds?.length ?? 0, claims: 0 }),
  }
}
async function refunded(w: TillWorld): Promise<Money> {
  const { note, press, claims } = await refund(w)
  return {
    id: note.id, press, byBank: () => pay(w, note.id, 24, 'bank_transfer', 'by-the-bank'),
    left: async () => ({ holds: (await raw(note.id)).receiptHolds?.length ?? 0, claims: await claims() }),
  }
}
/** What stands while the money of one waits. A payment claims nothing. */
const KINDS = [['a payment', payment, { holds: 1, claims: 0 }], ['a refund', refunded, { holds: 1, claims: 1 }]] as const
const bookedOnce = async (id: string) => {
  const now = await raw(id)
  expect([now.status, now.amountPaid, now.payments.length, now.receiptHolds?.length ?? 0]).toEqual(['paid', 24, 1, 0])
}

/** The other run's receipt closes, or not: no answer comes, and its counter cannot be read. */
async function inDoubt(w: TillWorld, press: () => Promise<Answer>) {
  let hit = false
  w.sim!.beforeCommand = cmd => {
    if (cmd === 0x38 && !hit) { hit = true; w.sim!.loseNextAnswers = 50; return }
    if (!hit) return
    w.sim!.loseNextAnswers = 0
    if (cmd === 0x71) throw new Error('no counter')
  }
  expect(await press()).toMatchObject({ status: 409, json: { code: 'receipt_in_doubt' } })
  w.sim!.beforeCommand = null
  w.sim!.loseNextAnswers = 0
  expect((await its(w)).register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })
}

describe('a run that stood still once it held the money, while the other took the document over (#1608)', () => {
  for (const [kind, make, waiting] of KINDS) {
    for (const [stop, where] of [['held', 'held the money'], ...(kind === 'a refund' ? [['claimed', 'claimed it of the receipt']] : [])]) {
      it(`${kind}, held for a person, once the first ${where}: it stays held, the bank cannot take it, and "it printed" books it once`, async () => {
        const w = await world()
        const m = await make(w)
        const first = await other.stopped(`/invoices/${m.id}/payments`, { date: TODAY(), amount: 24, method: 'cash' }, KEY, stop)
        await free(w)
        await inDoubt(w, m.press)
        const was = await its(w)
        stillAtWork(await first.goOn())
        expect(await m.left()).toEqual(waiting)
        expect({ ...await its(w), updatedAt: was.updatedAt }).toEqual(was)
        expect(await m.byBank()).toMatchObject({ status: 409, json: { code: 'receipt_in_doubt' } })
        expect((await settle(w, was._id, { printed: true })).status).toBe(200)
        await bookedOnce(m.id)
      }, 90_000)
    }

    it(`${kind}, held for a person, who then says "not printed": it is free, and is done again`, async () => {
      const w = await world()
      const m = await make(w)
      const first = await other.stopped(`/invoices/${m.id}/payments`, { date: TODAY(), amount: 24, method: 'cash' }, KEY, 'held')
      await free(w)
      await inDoubt(w, m.press)
      stillAtWork(await first.goOn())
      w.sim!.receipt = null
      expect((await settle(w, (await its(w))._id, { printed: false })).status).toBe(200)
      expect(await m.left()).toEqual({ holds: 0, claims: 0 })
      expect((await m.press('another-key')).status).toBe(200)
      await bookedOnce(m.id)
    }, 90_000)

    it(`${kind}, printed and not booked yet: it stays held until the other books it`, async () => {
      const w = await world()
      const m = await make(w)
      const first = await other.stopped(`/invoices/${m.id}/payments`, { date: TODAY(), amount: 24, method: 'cash' }, KEY, 'held')
      await free(w)
      const PRINTED = (u: any) => u?.$set?.['register.fiscal.state'] === 'printed'
      let meanwhile: unknown
      const r = await around(PRINTED, async () => { meanwhile = [(await first.goOn()).status, await m.left(), (await m.byBank()).status] }, m.press, true)
      expect(meanwhile).toEqual([409, waiting, 409])
      expect(r.status).toBe(200)
      await bookedOnce(m.id)
    }, 90_000)
  }

  it('a payment that gave way and was not removed any more: the same press again says why nothing was recorded', async () => {
    const w = await world()
    const m = await payment(w)
    await around(HOLD, async () => { throw new Error('the process ended') }, m.press)
    await letGo(await its(w))
    await free(w)
    const said = await m.press()
    expect(said.status).toBe(503)
    expect(said.json.message).toContain('It stopped before anything was sent to the fiscal printer')
    expect(await m.left()).toEqual({ holds: 0, claims: 0 })
    expect((await m.press('another-key')).status).toBe(200)
    await bookedOnce(m.id)
  }, 60_000)

  it('a receipt on delivery the other printed, which books nothing: its hold goes, so the courier\'s money can be recorded', async () => {
    const w = await world()
    const { id } = await draftOf(w, { method: 'cash_on_delivery' })
    const user = { id: String(w.user._id), operatorCode: '0001' }
    await around(HOLD, async () => {
      const receipt: any = await Invoice.findOne({ orgId: w.oid, type: 'payment_receipt' }).lean().exec()
      const done = await runReceiptSteps(await documentContext(w.orgId, user, receipt), String(receipt._id))
      expect([done.register.fiscal.state, !!done.completedAt]).toEqual(['printed', true])
    }, () => send(w, id, KEY))
    expect([(await raw(id)).receiptHolds?.length ?? 0, printed(w)]).toEqual([0, 1])
    expect((await pay(w, id, 24, 'cash_on_delivery', 'the-courier')).status).toBe(200)
    await bookedOnce(id)
  }, 60_000)
})

describe('a run that gives way before it printed, while the other is at the document (#1608)', () => {
  /** `run` once, right after a question whether `field` holds this document was answered. */
  async function afterAsked<T>(field: string, run: () => Promise<unknown>, go: () => Promise<T>): Promise<T> {
    const real = Invoice.exists
    let done = false
    ;(Invoice as any).exists = function (filter: any, ...rest: any[]) {
      const query = (real as any).call(Invoice, filter, ...rest)
      if (done || !(field in filter)) return query
      done = true
      return { exec: async () => { const said = await query.exec(); await run(); return said } }
    }
    try {
      const out = await go()
      expect(done).toBe(true)
      return out
    } finally { (Invoice as any).exists = real }
  }
  const alone = (w: TillWorld, printer: unknown): RegisterContext => ({
    orgId: w.orgId, user: { id: String(w.user._id), operatorCode: '0001' }, session: null, printer: printer as RegisterContext['printer'], allowNegative: true, audit: { module: 'trade', entityType: 'pos_transaction' },
  })
  const caught = (p: Promise<unknown>) => p.then(() => null, (e: any) => e?.body?.code as string)
  /** The other run, on a device that owes a Z: it gives way. */
  const givesWay = async (w: TillWorld) => {
    const owed = Object.assign(new Error('a Z is owed'), { code: 'device_busy', zOwed: true, refusal: { code: 'z_owed' } })
    return caught(runReceiptSteps(alone(w, { operation: async () => { throw owed } }), String((await its(w))._id)))
  }

  it('a refund whose claim did not fit then, and that the other holds for a person by now: nothing of it is taken away', async () => {
    const w = await world()
    const m = await refunded(w)
    const receipt: any = await Invoice.findOne({ orgId: w.oid, type: 'payment_receipt' }).lean().exec()
    const theirs = { stornoId: w.oid, rate: 20, cents: 2400 }
    const late = await around(HOLD, () => Invoice.updateOne({ _id: receipt._id }, { $push: { 'register.refundClaims': theirs } }).exec(), () =>
      afterAsked('register.refundClaims.stornoId', async () => {
        await Invoice.updateOne({ _id: receipt._id }, { $pull: { 'register.refundClaims': { stornoId: theirs.stornoId } } }).exec()
        await free(w)
        await inDoubt(w, m.press)
      }, m.press))
    stillAtWork(late)
    expect(await m.left()).toEqual({ holds: 1, claims: 1 })
    expect((await m.byBank()).status).toBe(409)
    expect((await settle(w, (await its(w))._id, { printed: true })).status).toBe(200)
    await bookedOnce(m.id)
  }, 60_000)

  for (const [kind, make, what, when] of [['a payment', payment, 'holds the money', HOLD], ['a refund', refunded, 'holds the money', HOLD], ['a refund', refunded, 'claims it of the receipt', CLAIM]] as const) {
    it(`${kind} the other gave back and removed, whose run then ${what}: nothing is left behind`, async () => {
      const w = await world()
      const m = await make(w)
      let gave: unknown
      stillAtWork(await around(when, async () => { await free(w); gave = await givesWay(w) }, m.press))
      expect([gave, await its(w), await m.left()]).toEqual(['z_owed', null, { holds: 0, claims: 0 }])
      expect((await m.press('another-key')).status).toBe(200)
      await bookedOnce(m.id)
    }, 60_000)
  }

  for (const [kind, make] of KINDS) {
    it(`${kind} the other gives back and is about to remove: what this run holds then goes too`, async () => {
      const w = await world()
      const m = await make(w)
      const { closed, open } = gate()
      const realDelete = Invoice.deleteOne
      let gives: Promise<unknown> | undefined
      let there = false
      try {
        const late = await around(HOLD, async () => {
          await free(w)
          ;(Invoice as any).deleteOne = (...args: any[]) => ({ exec: async () => { there = true; await closed; return (realDelete as any).apply(Invoice, args).exec() } })
          gives = givesWay(w)
          await until(() => there, 'the other to give way')
          // It is removed before this run's turn on the device, if it comes to one.
          setTurnRefusal(async () => { open(); await gives; return null })
        }, m.press)
        stillAtWork(late)
        open()
        expect(await gives).toBe('z_owed')
      } finally { (Invoice as any).deleteOne = realDelete; open() }
      expect([await its(w), await m.left(), printed(w)]).toEqual([null, { holds: 0, claims: 0 }, kind === 'a refund' ? 1 : 0])
      setTurnRefusal(refusalOfRecord)
      expect((await m.press('another-key')).status).toBe(200)
      await bookedOnce(m.id)
    }, 60_000)

    it(`${kind} there was no room for, and that the other holds by now: it is removed with what the other held`, async () => {
      const w = await world()
      const m = await make(w)
      const { closed, open } = gate()
      let turn: Promise<unknown> | undefined
      let there = false
      const claimed = (until: Date | null) => Invoice.updateOne({ _id: m.id }, { $set: { voidingUntil: until } }).exec()
      await around(HOLD, () => claimed(new Date(Date.now() + 60_000)), () => afterAsked('receiptHolds.receiptId', async () => {
        await claimed(null)
        await free(w)
        turn = caught(runReceiptSteps(alone(w, { operation: async (step: () => Promise<unknown>) => { there = true; await closed; return step() } }), String((await its(w))._id)))
        await until(() => there, 'the other to wait for its turn')
        expect((await m.left()).holds).toBe(1)
      }, m.press))
      open()
      expect(await turn).toBe('idempotency_in_progress')
      expect([await its(w), await m.left()]).toEqual([null, { holds: 0, claims: 0 }])
      expect((await m.press('another-key')).status).toBe(200)
      await bookedOnce(m.id)
    }, 60_000)
  }
})
