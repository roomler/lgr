import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Desktop, Invoice, Org, POSSession } from 'db/models'
import { setTurnRefusal } from 'fiscal/device-turn'
import { askTurn, takeTurnWord, type TurnCtx } from 'services/biz/desktop/till-turn.service'
import { keepLease } from 'services/biz/hot-path-key'
import { confirmTurn } from 'services/biz/desktop/till-turn-confirm.service'
import { saleProgress } from 'services/biz/cash-register/in-doubt'
import { isOutcomeUnknown } from 'ui-shared/composables/idempotency'
import { createApiApp } from '../../../api/src/api.js'
import { refusalOfRecord, yesParts } from '../../../api/src/lib/till-turn.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { gate, sessionOf, until } from '../helpers/receipt-world'

/**
 * #1553: the API's process ends between writing a sale and printing it. The sale stands, paid, its receipt `pending`
 * with no `attemptedAt`: proof that nothing was sent. Its keyed retry prints it, once; a retry that finds no printer, or
 * one held, is told so and leaves it as it was; whatever ends it without printing says what is true.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const V = '1.2.3'
const KEY = 'key-of-the-dead-sale'
let app: any
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const read = (id: unknown): Promise<any> => Invoice.findById(id).lean().exec()
const opens = (w: TillWorld) => w.sim!.executed.filter(c => c.cmd === 0x90).length
const printed = (w: TillWorld) => w.sim!.receipts.filter(r => !r.voided).length
const sales = (w: TillWorld) => Invoice.countDocuments({ orgId: w.oid, type: 'cash_sale' })
const close = (w: TillWorld, cash: number) => w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash } })

/** Where the process ended: before the sale drew its number, and with its УНП drawn, one write before its first command. */
const BEFORE_ITS_NUMBER = (u: any) => !!u?.$set?.invoiceNumber
const BEFORE_ITS_PRINT = (u: any) => !!u?.$set?.['register.fiscal.attemptedAt']

type Sell = (w: TillWorld) => Promise<{ status: number; json: any }>
const atTheTill: Sell = w => w.sell(1, {}, KEY)
const inTheOffice: Sell = w => w.cashierBackOfficeSale(1, { receipt: 'fiscal' }, KEY)

/** A sale of 12 whose process ended `where`: that write never lands, and its lease lapses. */
async function dead(w: TillWorld, where: (u: any) => boolean = BEFORE_ITS_PRINT, sell: Sell = atTheTill): Promise<string> {
  const real = Invoice.findOneAndUpdate
  let done = false
  ;(Invoice as any).findOneAndUpdate = function (filter: any, update: any, ...rest: any[]) {
    if (done || !where(update)) return (real as any).call(Invoice, filter, update, ...rest)
    done = true
    const chain = { lean: () => chain, exec: async () => { throw new Error('the process ended') } }
    return chain
  }
  try { await sell(w) } finally { (Invoice as any).findOneAndUpdate = real }
  expect(done).toBe(true)
  const sale: any = await Invoice.findOne({ orgId: w.oid, type: 'cash_sale' }).sort({ _id: -1 }).lean()
  expect(sale).toMatchObject({ status: 'paid', register: { fiscal: { state: 'pending' } } })
  expect([sale.register.fiscal.attemptedAt, sale.completedAt, opens(w)]).toEqual([undefined, undefined, 0])
  await Invoice.updateOne({ _id: sale._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } })
  return String(sale._id)
}

/** Told that the receipt is still to come, in the one code a till keeps its key and its basket on, and nothing changed. */
async function stillPending(w: TillWorld, id: string, r: { status: number; json: any }, why: string) {
  expect(r).toMatchObject({ status: 409, json: { code: 'idempotency_in_progress', reason: 'receipt_not_sent', why } })
  expect(r.json.message).toContain('The sale is recorded, but nothing of it was sent to the fiscal printer yet.')
  expect(r.json.message).not.toContain('Nothing was written')
  expect(isOutcomeUnknown({ response: { status: r.status, data: r.json } })).toBe(true)
  const sale = await read(id)
  expect(sale.register.fiscal.state).toBe('pending')
  expect([sale.register.fiscal.attemptedAt, sale.completedAt, sale.register.receiptError]).toEqual([undefined, undefined, undefined])
  // Its lease is free, and it still reads as a sale whose request died: the next retry, or the close, finds it at once.
  expect(saleProgress(sale)).toBe('dead')
  expect([opens(w), await sales(w)]).toEqual([0, 1])
  expect((await sessionOf(w)).totalCash).toBe(0)
}

async function printsOnce(w: TillWorld, id: string, sell: Sell) {
  const r = await sell(w)
  expect(r.status).toBe(200)
  expect(r.json.receiptError).toBeUndefined()
  const again = await sell(w)
  expect(again.status).toBe(200)
  const sale = await read(id)
  expect(sale.register.fiscal.state).toBe('printed')
  expect(sale.completedAt).toBeTruthy()
  expect([opens(w), printed(w), await sales(w)]).toEqual([1, 1, 1])
  expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
  expect((await w.stock()).quantity).toBe(9)
}

async function desktopOf(w: TillWorld) {
  const row: any = await Desktop.create({
    orgId: w.oid, name: 'TILL-A', installationId: `i-${w.orgId}`, machineId: 'm', publicKey: 'x'.repeat(60),
    status: 'active', appVersion: '0.2.0', fiscalDeviceIds: [w.deviceId], lastSeenAt: new Date(),
  } as any)
  const ctx: TurnCtx = { offer: { version: V, minVersion: null }, cloud: false, serverOnTrial: async () => false, sells: async () => ({ sells: false, why: [] }) as any }
  return {
    async yes(): Promise<string> {
      const { turn } = (await askTurn(w.orgId, row, { version: V, wayBack: true, runs: '0.2.0' }, ctx)) as any
      expect(await confirmTurn(w.orgId, row, { turn, version: V }, { ...ctx, parts: yesParts })).toMatchObject({ answer: 'yes' })
      return turn
    },
    async back(turn: string) { await takeTurnWord(w.orgId, await Desktop.findById(row._id).lean() as any, { step: 'give_back', turn }, Date.now()) },
  }
}

const DOORS: [string, Sell][] = [['the till', atTheTill], ['a back-office sale in a session', inTheOffice]]

describe('#1553: the keyed retry of a sale nothing was sent of', () => {
  for (const [door, sell] of DOORS) {
    for (const [name, where] of [['before its number', BEFORE_ITS_NUMBER], ['one write before its print', BEFORE_ITS_PRINT]] as const) {
      it(`${door}, stopped ${name}: the retry prints it, once`, async () => {
        const w = await tillWorld(app)
        await printsOnce(w, await dead(w, where, sell), sell)
      })
    }

    it(`${door}, the printer not back yet: told so, it stays pending, and prints once the printer is back`, async () => {
      const w = await tillWorld(app)
      const id = await dead(w, BEFORE_ITS_NUMBER, sell)
      forgetDevices()
      for (let i = 0; i < 2; i++) await stillPending(w, id, await sell(w), 'fiscal_device_not_connected')
      reconnect(w as any)
      await printsOnce(w, id, sell)
    })

    it(`${door}, under its till's update: told so, it stays pending, and prints once the turn is back`, async () => {
      const w = await tillWorld(app)
      const till = await desktopOf(w)
      const id = await dead(w, BEFORE_ITS_PRINT, sell)
      const turn = await till.yes()
      for (let i = 0; i < 2; i++) {
        const r = await sell(w)
        await stillPending(w, id, r, 'till_updating')
        // #1566: inside the update's time it is a minute's wait, and nobody is sent to an administrator.
        expect(r.json.waits).toBe(false)
        expect(r.json.message).toContain('is updating')
        expect(r.json.message).not.toContain('administrator')
      }
      await till.back(turn)
      await printsOnce(w, id, sell)
    })

    it(`${door}, its turn on the device not coming: told so, its lease free again, and the next retry prints it`, async () => {
      const w = await tillWorld(app)
      const id = await dead(w, BEFORE_ITS_PRINT, sell)
      setTurnRefusal(async () => { throw new Error('the database is away') })
      try { await stillPending(w, id, await sell(w), 'device_busy') } finally { setTurnRefusal(refusalOfRecord) }
      await printsOnce(w, id, sell)
    })
  }

  it('a device in error is told in its own words, and the sale stays pending', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    forgetDevices()
    const { FiscalDevice } = await import('db/models')
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { status: 'error' } })
    const r = await w.sell(1, {}, KEY)
    expect(r.json.message).toContain('is in error state')
    expect(r).toMatchObject({ status: 409, json: { code: 'idempotency_in_progress', reason: 'receipt_not_sent' } })
    expect((await read(id)).register.fiscal.state).toBe('pending')
  })

  it('where a sale needs no printer the retry ends as before: the sale stands, and the till can go on', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    forgetDevices()
    await Org.updateOne({ _id: w.oid }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } })
    const r = await w.sell(1, {}, KEY)
    expect(r.status).toBe(200)
    expect(r.json.receiptError).toContain('before anything was sent')
    expect(await read(id)).toMatchObject({ register: { fiscal: { state: 'failed' } } })
    expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
  })

  it('one that may have been sent is never printed again: with no printer it is unknown, as before', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.attemptedAt': new Date(), 'register.fiscal.counterBefore': w.sim!.lastDocNumber - 1 } })
    forgetDevices()
    const r = await w.sell(1, {}, KEY)
    expect(r.status).toBe(200)
    expect((await read(id)).register.fiscal.state).toBe('unknown')
    reconnect(w as any)
    await w.sell(1, {}, KEY)
    expect(opens(w)).toBe(0)
  })

  it('two retries at once print it once', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    const both = await Promise.all([w.sell(1, {}, KEY), w.sell(1, {}, KEY)])
    expect(both.map(r => r.status)).toEqual([200, 200])
    expect((await read(id)).register.fiscal.state).toBe('printed')
    expect([opens(w), await sales(w)]).toEqual([1, 1])
  })

  it('a retry beside the request that is printing it waits for that one, printer or not', async () => {
    const w = await tillWorld(app)
    const held = gate()
    let asked = false
    w.sim!.beforeCommand = () => { asked = true; return held.closed }
    const first = w.sell(1, {}, KEY)
    await until(() => asked, 'the sale to ask the device how it prints')
    expect((await Invoice.findOne({ orgId: w.oid, type: 'cash_sale' }).lean() as any).register.fiscal.attemptedAt).toBeUndefined()
    // Its bridge is not registered for a moment: the request that has the printer goes on with it.
    forgetDevices()
    const second = w.sell(1, {}, KEY)
    await Bun.sleep(300)
    w.sim!.beforeCommand = null
    held.open()
    const answers = await Promise.all([first, second])
    expect(answers.map(r => [r.status, r.json.receiptError])).toEqual([[200, undefined], [200, undefined]])
    expect([opens(w), await sales(w)]).toEqual([1, 1])
  })
})

describe('#1553: what else ends such a sale prints nothing and says what is true', () => {
  it('the close: its money and stock are booked, and it did not print, proved: no device to check, nothing to settle', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    const preview = await w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`)
    expect(preview.json.deadSales).toEqual([expect.objectContaining({ id, settles: false, notSent: true })])
    expect((await close(w, 112)).status).toBe(200)
    const sale = await read(id)
    expect(sale.register.fiscal.state).toBe('failed')
    expect(sale.register.receiptError).toBe('The sale stopped before anything was sent to the fiscal printer, so its receipt was not printed.')
    expect(await sessionOf(w)).toMatchObject({ status: 'closed', totalCash: 12, difference: 0 })
    expect(opens(w)).toBe(0)
    // Its retry afterwards answers with it, and prints nothing.
    const r = await w.sell(1, {}, KEY)
    expect([r.status, r.json.receiptError]).toEqual([200, sale.register.receiptError])
    expect([opens(w), await sales(w)]).toEqual([0, 1])
  })

  it('the storno: there is nothing on the device to reverse, so it goes through and prints nothing', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    const r = await w.storno(id)
    expect(r.status).toBe(200)
    expect((await read(id)).register).toMatchObject({ stornoState: 'full', fiscal: { state: 'failed' } })
    expect(await sessionOf(w)).toMatchObject({ totalCash: 0 })
    expect((await w.stock()).quantity).toBe(10)
    expect(opens(w)).toBe(0)
  })

  it('one that may have been sent is held for a person at both, as before', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.attemptedAt': new Date() } })
    expect(await w.storno(id)).toMatchObject({ status: 409, json: { code: 'sale_receipt_in_doubt' } })
    expect((await close(w, 112)).status).toBe(200)
    expect((await read(id)).register.fiscal.state).toBe('unknown')
    expect((await POSSession.findById(w.sessionId).lean() as any).status).toBe('closed')
  })
})

it('#1553: a lease given back is not taken again by a renewal still on its way', async () => {
  const landed: string[] = []
  const slow = gate()
  const model: any = { updateOne: () => ({ exec: async () => { await slow.closed; landed.push('renewed') } }) }
  const stopped = keepLease(model, 'id')().then(() => landed.push('given back'))
  slow.open()
  await stopped
  expect(landed).toEqual(['renewed', 'given back'])
})
