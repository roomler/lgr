import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { FiscalDevice, FiscalPresence, Invoice, Org, POSSession, StockLevel } from 'db/models'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { deviceFromCounter, deviceFromTillSale, deviceFromTillStorno, setFiscalForwarding } from 'fiscal/fiscal-route'
import { POD_ID } from 'services/biz/fiscal-presence.service'
import { createIdempotentAction } from 'ui-shared/composables/idempotency'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestFiscalDevice, createTestWarehouse } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { draftOf, pay, send } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'
import { dead, read } from '../helpers/unsent-world'

/**
 * #1646, what the review of #1640 left: a sale that may have printed waits for its device while that one is held by another
 * server process or just changing, a refund that prints nothing waits for none, and a test for each condition by which a
 * document's own device is found.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const A = 'ED123456'
const B = 'ED654321'
const KEY = 'key-of-the-unsent-sale'

let app: Elysia
const second: string[] = []
beforeAll(async () => { await setupTestDB(); await FiscalPresence.init(); app = tillApp() as any }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  setFiscalForwarding(null)
  for (const id of second.splice(0)) unregisterPrinter(id)
  forgetDevices()
  await clearCollections()
}, 30_000)

/** A second device connected in the shop. */
async function other(w: TillWorld) {
  const device: any = await createTestFiscalDevice(w.oid, w.warehouse._id as any, { name: 'Eltrade B', deviceNumber: B, manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
  const id = String(device._id)
  const sim = new EltradeSimulator()
  sim.serial = B
  registerPrinter(id, new EltradeFiscalPrinter(sim.exchange, id))
  second.push(id)
  return { id, sim }
}
/** The live row of a device that is not in this process's routing. */
async function heldBy(w: TillWorld, podId: string, deviceNumber = A, deviceId = w.deviceId) {
  unregisterPrinter(deviceId)
  const now = new Date()
  await FiscalPresence.create({ orgId: w.orgId, deviceNumber, deviceId, kind: 'user', label: 'x', podId, podAddr: 'http://10.0.0.2:4001', connId: 'c', connectedAt: now, heartbeatAt: now } as any)
}
const back = async (w: TillWorld) => {
  await FiscalPresence.deleteMany({})
  registerPrinter(w.deviceId, new EltradeFiscalPrinter(w.sim!.exchange, w.deviceId))
}
const status = (w: TillWorld, set: string) => FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { status: set } })
const gateOff = (w: TillWorld) => Org.updateOne({ _id: w.oid }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } })
/** A dead sale something was sent of, and nothing came of it: its device's counter stands where it was. */
async function sent(w: TillWorld, o: { office?: boolean; minutesAgo?: number } = {}) {
  const id = await dead(w, o)
  await Invoice.updateOne({ _id: id }, { $set: {
    'register.fiscal.attemptedAt': new Date(Date.now() - (o.minutesAgo ?? 0) * 60_000), 'register.fiscal.mode': 'fiscal', 'register.fiscal.counterBefore': w.sim!.lastDocNumber,
  } })
  return id
}
const press = (w: TillWorld, office = false, key = KEY) => (office ? w.cashierBackOfficeSale(1, { receipt: 'fiscal' }, key) : w.sell(1, {}, key))
const sales = (w: TillWorld) => Invoice.countDocuments({ orgId: w.oid, type: 'cash_sale' })
const code = (r: any) => [r.status, r.json?.code, r.json?.reason]

describe('a sale that may have printed, retried while its device is held by another process or just changing (#1646)', () => {
  for (const [what, podId] of [['held', 'pod-b'], ['changing', POD_ID]]) {
    for (const row of ['online', 'error']) {
      it(`${what}, its row ${row}: the till keeps its key, nothing is written, and the same press prints it once`, async () => {
        for (const [office, gate] of [[false, true], [true, true], [false, false]]) {
          const w = await tillWorld(app)
          const id = await sent(w, { office })
          if (!gate) await gateOff(w)
          await heldBy(w, podId)
          await status(w, row)
          const before = JSON.stringify(await read(id))

          expect(code(await press(w, office))).toEqual([409, 'idempotency_in_progress', undefined])
          expect(JSON.stringify(await read(id))).toBe(before) // its lease too: the next press does not wait for it

          await back(w)
          expect((await press(w, office)).status).toBe(200)
          expect([(await read(id)).register.fiscal.state, w.sim!.receipts.length, await sales(w)]).toEqual(['printed', 1, 1])
          forgetDevices()
          await clearCollections()
        }
      }, 60_000)
    }
  }

  it('so the web till sells its basket once', async () => {
    const w = await tillWorld(app)
    const id = await sent(w)
    const [till, body] = [createIdempotentAction(), w.saleBody(1)]
    const key = () => till.headers(body)['Idempotency-Key']!
    await Invoice.updateOne({ _id: id }, { $set: { clientKey: key() } })
    const complete = async () => {
      const r = await w.sell(1, {}, key())
      till.settle(r.status === 200 ? undefined : { response: { status: r.status, data: r.json } })
      return r.status
    }
    await heldBy(w, POD_ID)
    expect(await complete()).toBe(409)
    await back(w)
    expect(await complete()).toBe(200)
    expect([await sales(w), w.sim!.receipts.length]).toEqual([1, 1])
  })

  it('it waits as its last read says, not as the sale was when the press came: another run tried it meanwhile', async () => {
    for (const office of [false, true]) {
      const w = await tillWorld(app)
      const id = await dead(w, { live: true, office })
      await heldBy(w, POD_ID)
      const pressed = press(w, office)
      await new Promise(res => setTimeout(res, 600))
      await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.attemptedAt': new Date(), 'register.fiscal.mode': 'fiscal', leaseUntil: new Date(Date.now() - 1000) } })

      expect(code(await pressed)).toEqual([409, 'idempotency_in_progress', undefined])
      await clearCollections()
    }
  }, 30_000)

  describe('what ends the waiting, with nothing printed again and a person to look', () => {
    const looked = async (w: TillWorld, id: string) => {
      const sale = await read(id)
      expect([sale.register.fiscal.state, !!sale.completedAt, w.sim!.receipts.length, await sales(w)]).toEqual(['unknown', true, 0, 1])
    }
    it('its device is held by nobody any more', async () => {
      const w = await tillWorld(app)
      const id = await sent(w)
      await heldBy(w, 'pod-b')
      expect((await press(w)).status).toBe(409)
      await FiscalPresence.deleteMany({})
      expect((await press(w)).status).toBe(200)
      await looked(w, id)
    })

    it('five minutes since it was sent', async () => {
      for (const [minutesAgo, ends] of [[4, false], [6, true]] as const) {
        const w = await tillWorld(app)
        const id = await sent(w, { minutesAgo })
        await heldBy(w, POD_ID)
        expect((await press(w)).status).toBe(ends ? 200 : 409)
        if (ends) await looked(w, id)
        await clearCollections()
      }
    })

    it('its session\'s close', async () => {
      const w = await tillWorld(app)
      const id = await sent(w)
      await heldBy(w, POD_ID)
      expect((await press(w)).status).toBe(409)
      expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { closingBalance: 112, closeWithoutFiscal: true })).status).toBe(200)
      await looked(w, id)
    })
  })

  it('one whose print is decided waits for no device', async () => {
    const w = await tillWorld(app)
    const id = await sent(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'printed', 'register.fiscalReceiptNumber': '0000123' } })
    await heldBy(w, POD_ID)
    expect((await press(w)).status).toBe(200)
    expect([(await read(id)).register.fiscal.state, !!(await read(id)).completedAt]).toEqual(['printed', true])
  })

  it('with its device in error and held by nobody it is booked at once: its money, and goods the shop has no more', async () => {
    const w = await tillWorld(app)
    const id = await sent(w)
    // One with no session on it is booked on the till's own.
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.sessionId': 1 } })
    await StockLevel.updateMany({ orgId: w.oid }, { $set: { quantity: 0, availableQuantity: 0 } })
    unregisterPrinter(w.deviceId)
    await status(w, 'error')
    const before: any = await POSSession.findById(w.sessionId).lean().exec()

    expect((await press(w)).status).toBe(200)

    const after: any = await POSSession.findById(w.sessionId).lean().exec()
    const sale = await read(id)
    expect([sale.register.fiscal.state, sale.register.stockError, !!sale.register.movementId]).toEqual(['unknown', undefined, true])
    expect(after.totalSales - (before.totalSales ?? 0)).toBe(12)
  })
})

describe('a sale that was decided while its retry waited for the press before it (#1646)', () => {
  for (const was of ['unsent', 'sent']) for (const office of [false, true]) it(`${office ? 'in the back office' : 'at the till'}, found ${was}: what stands now is answered, and its key is not lost`, async () => {
    const w = await tillWorld(app)
    const id = await dead(w, { live: true, office })
    const went = { 'register.fiscal.attemptedAt': new Date(), 'register.fiscal.mode': 'fiscal' }
    if (was === 'sent') await Invoice.updateOne({ _id: id }, { $set: went })
    await heldBy(w, 'pod-b')

    const retry = press(w, office)
    await new Promise(done => setTimeout(done, 600))
    // It printed, and the process that ran it went: its lease is over.
    await Invoice.updateOne({ _id: id }, { $set: { ...went, 'register.fiscal.state': 'printed', 'register.fiscalReceiptNumber': '0000123', leaseUntil: new Date(Date.now() - 1000) } })

    expect((await retry).status).toBe(200)
    expect([await sales(w), w.sim!.receipts.length, !!(await read(id)).completedAt]).toEqual([1, 0, true])
  })

  it('the till lets it be pressed with no printer connected: nothing else ends a waiting whose printer stays away', async () => {
    const page = await Bun.file(`${import.meta.dir}/../../../web/src/modules/invoicing/pos/views/PosTerminalView.vue`).text()
    expect(page).toContain(':disabled="cart.length === 0 || saleStopped" :loading="loading || (!!saleWaits && !answerLost)" data-testid="complete-sale" @click="pressSale"')
    expect(page).toContain('const saleStopped = computed(() => !!finishing.value || ((saleBlocked.value || !!unsure.value) && !answerLost.value))')
  })
})

describe('a request that finds its device gone from the process it was sent to (#1646)', () => {
  beforeEach(() => setFiscalForwarding({ forward: async () => null, isHop: () => true, clientIp: () => null }))

  it('a sale that is made keeps its key, sent or not, and a new one is told that nothing was done', async () => {
    for (const make of [dead, sent]) {
      const w = await tillWorld(app)
      const id = await make(w)
      await heldBy(w, 'pod-c')
      expect(code(await press(w))).toEqual([409, 'idempotency_in_progress', undefined])
      expect((await read(id)).register.fiscal.state).toBe('pending')
      expect(code(await press(w, false, 'key-of-a-new-sale-01'))).toEqual([409, 'fiscal_holder_moved', undefined])
      expect(await sales(w)).toBe(1)
      await clearCollections()
    }
  })
})

describe('a refund that prints nothing asks for no device (#1646)', () => {
  /** An invoice whose receipt is on A, and A held by a process that does not answer. */
  async function world(two: boolean) {
    const w = await tillWorld(app)
    const inv = await draftOf(w, { method: 'cash' })
    expect((await send(w, inv.id)).status).toBe(200)
    if (two) await other(w)
    const noteBy = (method: string) => draftOf(w, { type: 'credit_note', method, extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
    const away = async () => {
      await heldBy(w, 'pod-b')
      setFiscalForwarding({ forward: async () => null, isHop: () => false, clientIp: () => null })
    }
    return { w, inv, noteBy, away }
  }
  const UNREACHABLE = [503, 'fiscal_holder_unreachable']

  for (const two of [true, false]) {
    it(`by bank it is issued and given back though the process with ${two ? 'the receipt\'s device' : 'the shop\'s only device'} does not answer`, async () => {
      const { w, noteBy, away } = await world(two)
      const [bank, cash] = [await noteBy('bank_transfer'), await noteBy('cash')]
      await away()

      const issued = await send(w, bank.id)
      expect([issued.status, issued.json.code]).toEqual([200, undefined])
      const paid = await pay(w, bank.id, 24, 'bank_transfer')
      expect([paid.status, paid.json.code]).toEqual([200, undefined])
      // In cash it prints, and waits for that process.
      const r = await send(w, cash.id)
      expect([r.status, r.json.code]).toEqual(UNREACHABLE)
    })
  }

  it('nor in cash where the shop prints nothing', async () => {
    const { w, noteBy, away } = await world(true)
    const note = await noteBy('bank_transfer')
    expect((await send(w, note.id)).status).toBe(200)
    await away()
    expect((await pay(w, note.id, 24, 'cash')).json.code).toBe(UNREACHABLE[1])
    await gateOff(w)
    expect((await pay(w, note.id, 24, 'cash')).status).toBe(200)
    expect(w.sim!.receipts.filter(r => r.kind === 'storno')).toHaveLength(0)
  })
})

describe('each condition by which a document\'s own device is found (#1646)', () => {
  const at = (w: TillWorld, more: Record<string, unknown> = {}) => ({ params: { orgId: w.orgId, id: w.sessionId }, user: { id: String(w.user._id) }, body: {}, ...more })

  it('another organisation\'s sale, or its device of the same number, is never found', async () => {
    const theirs = await tillWorld(app)
    const sold = String((await theirs.sell(2)).json.transaction._id)
    const unfinished = await dead(theirs)
    await Invoice.updateMany({ _id: { $in: [sold, unfinished] } }, { $set: { 'register.fiscalDeviceNumber': B } })
    const inv = await draftOf(theirs, { method: 'cash' })
    expect((await send(theirs, inv.id)).status).toBe(200)
    const note = await draftOf(theirs, { type: 'credit_note', method: 'bank_transfer', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
    await other(theirs)
    const w = await tillWorld(app)
    const b = await other(w)
    unregisterPrinter(b.id)
    const own = { orgId: w.orgId, deviceId: w.deviceId, deviceNumber: A }

    expect(await deviceFromTillSale(at(w, { key: KEY }))).toEqual(own)
    expect(await deviceFromTillStorno(at(w, { body: { originalTransactionId: sold } }))).toEqual(own)
    // Theirs by bank asks for no device: found here, this one's request would not either.
    expect(await deviceFromCounter(at(w, { params: { orgId: w.orgId, id: note.id } }))).toMatchObject(own)
    const mine = String((await w.sell(2)).json.transaction._id)
    unregisterPrinter(w.deviceId) // or the shop's lookup finds it all the same
    expect(await deviceFromTillStorno(at(w, { body: { originalTransactionId: mine } }))).toEqual(own)

    registerPrinter(w.deviceId, new EltradeFiscalPrinter(w.sim!.exchange, w.deviceId))
    for (const r of [await w.storno(sold), await w.call('POST', `/cash-register/documents/${sold}/storno`, { reason: 'customer_return', sessionId: w.sessionId })]) expect(r.status).toBe(404)
    expect((await read(sold)).register.stornoState).toBe('none')
    // Its own goes through, though the other organisation's device of that number is in another warehouse.
    expect((await w.storno(mine)).status).toBe(200)
    expect([w.sim!.receipts.at(-1)!.kind, theirs.sim!.receipts.filter(r => r.kind === 'storno').length]).toEqual(['storno', 0])
  })

  it('a key names the device of a sale, and of one that is not finished', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    const b = await other(w)
    unregisterPrinter(w.deviceId)
    const device = async () => (await deviceFromTillSale(at(w, { key: KEY })))?.deviceId
    expect(await device()).toBe(w.deviceId)
    await Invoice.collection.updateOne({ _id: (await read(id))._id }, { $set: { completedAt: new Date() } })
    expect(await device()).toBe(b.id)
    await Invoice.collection.updateOne({ _id: (await read(id))._id }, { $set: { type: 'payment_receipt' }, $unset: { completedAt: 1 } })
    expect(await device()).toBe(b.id)
  })

  it('a refund\'s is of a credit note alone, and an active one of the session\'s warehouse', async () => {
    const w = await tillWorld(app)
    const inv = await draftOf(w, { method: 'cash' })
    expect((await send(w, inv.id)).status).toBe(200)
    const note = await draftOf(w, { type: 'credit_note', method: 'cash', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
    const b = await other(w)
    await heldBy(w, 'pod-b')
    const device = async () => (await deviceFromCounter(at(w, { params: { orgId: w.orgId, id: note.id } })))?.deviceId
    expect(await device()).toBe(w.deviceId)

    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: false } })
    expect(await device()).toBe(b.id)
    const far = await createTestWarehouse(w.oid, { code: 'WH-FAR', name: 'Far' })
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: true, warehouseId: far._id } })
    expect(await device()).toBe(b.id)

    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { warehouseId: w.warehouse._id } })
    expect(await device()).toBe(w.deviceId)
    // A debit note on the same invoice takes money: it prints where its session prints.
    await Invoice.collection.updateOne({ _id: (await read(note.id))._id }, { $set: { type: 'debit_note' } })
    expect(await device()).toBe(b.id)
  })

  it('a storno on it is refused to one with no operator code, in those words and not as a device that is away', async () => {
    const w = await tillWorld(app)
    const id = String((await w.sell(1)).json.transaction._id)
    w.user.operatorCode = undefined as any
    const token = await w.tokenAs('admin')
    const papers = w.sim!.receipts.length

    const r = await w.call('POST', `/trade/pos/session/${w.sessionId}/storno`, { originalTransactionId: id, reason: 'customer_return' }, undefined, token)

    expect([r.status, r.json.code]).toEqual([400, undefined])
    expect(r.json.message).toContain('operator code')
    expect([w.sim!.receipts.length, (await read(id)).register.stornoState]).toEqual([papers, 'none'])
  })
})
