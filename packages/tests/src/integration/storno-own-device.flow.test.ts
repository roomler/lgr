import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { DesktopRollout, FiscalDevice, FiscalPresence, Invoice, Org, POSSession, Sequence } from 'db/models'
import { decodeCp1251 } from 'fiscal/cp1251'
import { CMD } from 'fiscal/datecs'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { deviceFromCounter, deviceFromJournalStorno, deviceFromTillStorno, setFiscalForwarding } from 'fiscal/fiscal-route'
import { TREMOL_CMD } from 'fiscal/tremol'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { POD_ID } from 'services/biz/fiscal-presence.service'
import { receiptRefusalKey, receiptRefusalMessage } from 'ui-shared/cash-register/receipt-refusal'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import en from '../../../ui-shared/src/locales/en.json'
import mk from '../../../ui-shared/src/locales/mk.json'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestFiscalDevice, createTestWarehouse } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { draftOf, pay, send } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'
import { dead, read } from '../helpers/unsent-world'

/**
 * #1640: a storno goes to the device that printed the sale, by its number, and to no other: that device's УНП and receipt
 * number are what it cites. Each test has a second device in the shop, the one a warehouse's lookup comes to first.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const A = 'ED123456'
const B = 'ED654321'

let app: Elysia
const second: string[] = []
beforeAll(async () => { await setupTestDB(); await FiscalPresence.init(); app = tillApp() as any }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const id of second.splice(0)) unregisterPrinter(id)
  forgetDevices()
  await clearCollections()
}, 30_000)

/** A second device connected in the shop, newer than the sale's, so the first one found. */
async function other(w: TillWorld) {
  const device: any = await createTestFiscalDevice(w.oid, w.warehouse._id as any, { name: 'Eltrade B', deviceNumber: B, manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
  const id = String(device._id)
  const sim = new EltradeSimulator()
  sim.serial = B
  registerPrinter(id, new EltradeFiscalPrinter(sim.exchange, id))
  second.push(id)
  return { id, sim }
}

const sold = async (w: TillWorld, quantity = 2) => String((await w.sell(quantity)).json.transaction._id)
const journal = (w: TillWorld, id: string, body: Record<string, unknown> = {}) =>
  w.call('POST', `/cash-register/documents/${id}/storno`, { reason: 'customer_return', sessionId: w.sessionId, ...body })
const stornoOf = (w: TillWorld): Promise<any> => Invoice.findOne({ orgId: w.oid, type: 'cash_storno' }).lean().exec()

/** Everything a storno could have written. */
const everything = async (w: TillWorld) => JSON.stringify([
  await Invoice.find({ orgId: w.oid }).sort({ _id: 1 }).lean().exec(),
  await POSSession.findById(w.sessionId).lean().exec(),
  await Sequence.find({}).sort({ _id: 1 }).lean().exec(),
  await w.stock(),
])

describe('a storno goes to the sale\'s own device (#1640)', () => {
  it('at the till, with another one connected first', async () => {
    const w = await tillWorld(app)
    const id = await sold(w)
    const b = await other(w)

    const r = await w.storno(id)

    expect([r.status, r.json.code]).toEqual([200, undefined])
    const slip = w.sim!.receipts.at(-1)!
    expect([slip.kind, slip.header[1], slip.header[5]]).toEqual(['storno', (await read(id)).register.unp, (await read(id)).register.fiscalReceiptNumber])
    expect(b.sim.executed).toEqual([])
    const storno = await stornoOf(w)
    expect([storno.register.fiscalDeviceNumber, storno.register.unp.slice(0, 8)]).toEqual([A, A])
  })

  it('from the journal, and a part of it', async () => {
    const w = await tillWorld(app)
    const id = await sold(w)
    const b = await other(w)
    const lineId = String((await read(id)).lines[0]._id)

    expect((await journal(w, id, { lines: [{ lineId, quantity: 1 }] })).status).toBe(200)
    expect((await journal(w, id)).status).toBe(200)

    expect(w.sim!.receipts.filter(r => r.kind === 'storno')).toHaveLength(2)
    expect(b.sim.executed).toEqual([])
  })

  /** A driver that says nothing of its device but "taken": what each frame it was sent says. */
  const TAKES: Record<string, { manufacturer: string; openStorno: number; make: (id: string, sent: Sent) => any }> = {
    Tremol: {
      manufacturer: 'tremol', openStorno: TREMOL_CMD.OPEN_FISCAL_RECEIPT,
      make: (id, sent) => new WsTremolFiscalPrinter(async (frame: Buffer | Uint8Array) => {
        const f = Buffer.from(frame)
        sent.push({ cmd: f[3], text: decodeCp1251(f.subarray(4, f.length - 3)) })
        return Buffer.from([0x06])
      }, id),
    },
    Datecs: {
      manufacturer: 'datecs', openStorno: CMD.OPEN_STORNO,
      make: (id, sent) => new WebSocketFiscalPrinter(async (frame: Buffer) => {
        const cmd = frame[3] - 0x20
        sent.push({ cmd, text: frame.subarray(4, frame.length - 6).toString('utf8') })
        return Buffer.from([0x01, 0x20, 0x20, frame[3], ...Buffer.from(cmd === CMD.CLOSE_RECEIPT ? '77,1' : ''), 0x05, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x03])
      }, id),
    },
  }
  type Sent = Array<{ cmd: number; text: string }>
  for (const [name, d] of Object.entries(TAKES)) {
    it(`on two ${name} too, which would print it whoever's it is`, async () => {
      const w = await tillWorld(app)
      const id = await sold(w)
      const b = await other(w)
      await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { manufacturer: d.manufacturer } })
      const [onA, onB]: [Sent, Sent] = [[], []]
      registerPrinter(w.deviceId, d.make(w.deviceId, onA))
      registerPrinter(b.id, d.make(b.id, onB))

      const r = await w.storno(id)

      expect([r.status, r.json.code]).toEqual([200, undefined])
      expect(onB).toEqual([])
      const opened = onA.find(s => s.cmd === d.openStorno)!
      expect(opened.text).toContain((await stornoOf(w)).register.unp)
      expect((await stornoOf(w)).register.fiscalDeviceNumber).toBe(A)
    })
  }
})

describe('with the sale\'s device not here it is refused, nothing is written, and it says which device (#1640)', () => {
  const held = (w: TillWorld, podId: string) => {
    const now = new Date()
    return FiscalPresence.create({ orgId: w.orgId, deviceNumber: A, deviceId: w.deviceId, kind: 'user', label: 'x', podId, podAddr: 'http://10.0.0.2:4001', connId: 'c', connectedAt: now, heartbeatAt: now } as any)
  }
  const gone = (w: TillWorld) => unregisterPrinter(w.deviceId)
  const row = (w: TillWorld, set: Record<string, unknown>) => FiscalDevice.updateOne({ _id: w.deviceId }, { $set: set })
  const CASES: Array<[string, string, (w: TillWorld) => unknown]> = [
    ['away', 'away', async w => { gone(w); await row(w, { status: 'offline' }) }],
    ['away, its row in error', 'away', async w => { gone(w); await row(w, { status: 'error' }) }],
    ['held by another server process', 'held', async w => { gone(w); await held(w, 'pod-b') }],
    ['just being taken off its till', 'changing', async w => { gone(w); await held(w, POD_ID) }],
    ['deactivated, still connected', 'inactive', w => row(w, { isActive: false })],
    ['deactivated and away', 'inactive', async w => { gone(w); await row(w, { isActive: false }) }],
    ['with no row in LGR', 'missing', async w => { gone(w); await FiscalDevice.deleteOne({ _id: w.deviceId }) }],
    ['moved to another warehouse', 'moved', async w => row(w, { warehouseId: (await createTestWarehouse(w.oid, { code: 'WH-FAR', name: 'Far' }))._id })],
  ]
  for (const [what, why, make] of CASES) {
    it(what, async () => {
      const w = await tillWorld(app)
      const id = await sold(w)
      const b = await other(w)
      await make(w)
      const [before, onA] = [await everything(w), w.sim!.executed.length]

      for (const r of [await w.storno(id, `key-${why}-0001`), await journal(w, id)]) {
        expect([r.status, r.json.code, r.json.why, r.json.deviceNumbers]).toEqual([409, 'storno_device_away', why, [A]])
        expect(r.json.message).toContain(A)
        expect(r.json.message).toContain('Nothing was reversed')
        const number = (await read(id)).invoiceNumber
        for (const [language, words] of Object.entries({ bg, de, en, mk } as Record<string, any>)) {
          const t = (key: string, named: any = {}) => String(key.split('.').reduce((at, k) => at?.[k], words) ?? `missing: ${key}`).replace(/\{(\w+)\}/g, (_, k) => named[k] ?? `{${k}}`)
          const words_ = receiptRefusalMessage(t, { response: { data: r.json } }, '')
          expect([language, words_.includes(A), words_.includes(number), /missing|\{/.test(words_)]).toEqual([language, true, true, false])
        }
      }

      expect(await everything(w)).toBe(before)
      expect([b.sim.executed, w.sim!.executed.length]).toEqual([[], onA])
    })
  }

  it('each case has its own words', () => {
    const keys = ['away', 'held', 'changing', 'inactive', 'missing', 'moved'].map(why => receiptRefusalKey({ code: 'storno_device_away', why }))
    expect(new Set(keys).size).toBe(6)
    expect(receiptRefusalKey({ code: 'storno_device_away', why: 'one of a newer server' })).toBe(keys[0])
  })

  it('back again, the same press prints it', async () => {
    const w = await tillWorld(app)
    const id = await sold(w)
    await other(w)
    unregisterPrinter(w.deviceId)
    expect((await w.storno(id, 'key-back-again-01')).status).toBe(409)
    registerPrinter(w.deviceId, new EltradeFiscalPrinter(w.sim!.exchange, w.deviceId))

    expect((await w.storno(id, 'key-back-again-01')).status).toBe(200)
    expect(w.sim!.receipts.at(-1)!.kind).toBe('storno')
  })
})

describe('what is asked before it is asked of the same device (#1640)', () => {
  const updating = (w: TillWorld, deviceId: string) => DesktopRollout.create({
    orgId: w.oid, version: '9.9.9', yeses: [{ name: 'the turn', at: new Date(), desktopId: new Invoice.base.Types.ObjectId(), deviceIds: [deviceId], until: new Date(Date.now() + 60_000) }],
  } as any)
  const owes = async (w: TillWorld, deviceId: string) => {
    const { _id, ...session }: any = await POSSession.findById(w.sessionId).lean().exec()
    await POSSession.collection.insertOne({ ...session, sessionNumber: 'POS-OLD', status: 'closed', closedAt: new Date(), fiscalStatus: 'owed', zOwed: { state: 'unknown', deviceId: new Invoice.base.Types.ObjectId(deviceId), attemptedAt: new Date(), at: new Date() } })
  }

  it('the update of the till that carries it, connected or gone for it, and not the other one\'s', async () => {
    const w = await tillWorld(app)
    const id = await sold(w)
    const b = await other(w)
    await updating(w, w.deviceId)
    const before = await everything(w)
    expect((await w.storno(id)).json.code).toBe('till_updating')
    unregisterPrinter(w.deviceId)
    expect((await w.storno(id)).json.code).toBe('till_updating')
    expect(await everything(w)).toBe(before)

    registerPrinter(w.deviceId, new EltradeFiscalPrinter(w.sim!.exchange, w.deviceId))
    await DesktopRollout.deleteMany({})
    await updating(w, b.id)
    expect((await w.storno(id)).status).toBe(200)
  })

  it('the Z it owes, and not the other one\'s', async () => {
    const w = await tillWorld(app)
    const id = await sold(w)
    const b = await other(w)
    await owes(w, w.deviceId)
    const before = await everything(w)
    expect((await w.storno(id)).json.code).toBe('z_owed')
    expect(await everything(w)).toBe(before)

    await POSSession.deleteMany({ sessionNumber: 'POS-OLD' })
    await owes(w, b.id)
    expect((await w.storno(id)).status).toBe(200)
  })

  describe('the process that holds it', () => {
    const forwarded: string[] = []
    beforeEach(() => setFiscalForwarding({
      async forward(_to, request) { forwarded.push(new URL(request.url).pathname); return new Response('{"from":"pod-b"}', { status: 200, headers: { 'content-type': 'application/json' } }) },
      isHop: () => false,
      clientIp: () => null,
    }))
    afterEach(() => { setFiscalForwarding(null); forwarded.splice(0) })
    const onPodB = async (w: TillWorld, deviceId = w.deviceId, deviceNumber = A) => {
      unregisterPrinter(deviceId)
      const now = new Date()
      await FiscalPresence.create({ orgId: w.orgId, deviceNumber, deviceId, kind: 'user', label: 'x', podId: 'pod-b', podAddr: 'http://10.0.0.2:4001', connId: 'c', connectedAt: now, heartbeatAt: now } as any)
    }

    it('takes the storno, from the till and from the journal, though this one holds the shop\'s other device', async () => {
      const w = await tillWorld(app)
      const id = await sold(w)
      await other(w)
      await onPodB(w)
      const before = await everything(w)

      expect((await w.storno(id)).json).toEqual({ from: 'pod-b' })
      expect((await journal(w, id)).json).toEqual({ from: 'pod-b' })
      expect([forwarded.length, await everything(w)]).toEqual([2, before])
    })

    it('takes the retry of a sale that started there, at the till and from the journal, and no new one', async () => {
      for (const office of [false, true]) {
        forwarded.splice(0)
        const w = await tillWorld(app)
        const id = await dead(w, { office })
        await other(w)
        await onPodB(w)
        const press = (key: string) => (office ? w.cashierBackOfficeSale(1, { receipt: 'fiscal' }, key) : w.sell(1, {}, key))

        expect((await press('key-of-the-unsent-sale')).json).toEqual({ from: 'pod-b' })
        expect((await read(id)).register.fiscal.state).toBe('pending')
        await press('key-of-a-new-sale-01')
        expect(forwarded).toHaveLength(1)
        await clearCollections()
      }
    })

    it('and a refund on a credit note, which cites the receipt of a device of the shop', async () => {
      const w = await tillWorld(app)
      const inv = await draftOf(w, { method: 'cash' })
      expect((await send(w, inv.id)).status).toBe(200)
      const note = await draftOf(w, { type: 'credit_note', method: 'bank_transfer', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
      expect((await send(w, note.id)).status).toBe(200)
      await other(w)
      await onPodB(w)

      expect((await pay(w, note.id, 24, 'cash')).json).toEqual({ from: 'pod-b' })
      // A payment is new, and prints wherever its session prints.
      const at = (id: string) => ({ params: { orgId: w.orgId, id }, user: { id: String(w.user._id) }, body: { method: 'cash' } })
      expect((await deviceFromCounter(at(note.id)))?.deviceNumber).toBe(A)
      expect((await deviceFromCounter(at(inv.id)))?.deviceNumber).toBe(B)
      await FiscalPresence.deleteMany({})
      expect((await deviceFromCounter(at(note.id)))?.deviceNumber).toBe(B)
    })
  })

  it('a sale that printed nothing fiscal, or on no known device, goes where the shop\'s sales go', async () => {
    const w = await tillWorld(app)
    const id = await sold(w)
    await other(w)
    unregisterPrinter(w.deviceId) // or the shop's lookup finds it all the same
    const where = async () => {
      const [params, user] = [{ orgId: w.orgId, id }, { id: String(w.user._id) }]
      return [
        (await deviceFromTillStorno({ params: { orgId: w.orgId, id: w.sessionId }, user, body: { originalTransactionId: id } }))?.deviceNumber,
        (await deviceFromJournalStorno({ params, user, body: { sessionId: w.sessionId } }))?.deviceNumber,
      ]
    }
    expect(await where()).toEqual([A, A])
    const was = await read(id)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.isFiscal': false } })
    expect(await where()).toEqual([B, B])
    await Invoice.updateOne({ _id: id }, { $set: { 'register.isFiscal': true, 'register.fiscal.state': 'failed' }, $unset: { 'register.fiscalReceiptNumber': 1 } })
    expect(await where()).toEqual([B, B])
    await Invoice.updateOne({ _id: id }, { $set: { register: was.register } })
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.fiscalDeviceNumber': 1 } })
    expect(await where()).toEqual([B, B])
  })
})

describe('what goes as before (#1640)', () => {
  it('the storno of a slip prints on the first device that prints one, and with none it goes through and prints nothing', async () => {
    const w = await tillWorld(app)
    const id = String((await w.sell(1, { text: true })).json.transaction._id)
    const b = await other(w)
    b.sim.unfiscalizedUnit = true
    expect((await w.storno(id)).status).toBe(200)
    expect(b.sim.executed.some(c => c.cmd === 0x26)).toBe(true)

    const again = String((await w.sell(1)).json.transaction._id)
    await Invoice.updateOne({ _id: again }, { $set: { 'register.isFiscal': false, 'register.fiscal.mode': 'text' } })
    unregisterPrinter(b.id)
    unregisterPrinter(w.deviceId)
    expect((await w.storno(again)).status).toBe(200)
  })

  it('a fiscal sale with no device number on record goes to the first one connected, and with none it is refused as it was', async () => {
    const w = await tillWorld(app)
    const id = await sold(w)
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.fiscalDeviceNumber': 1 } })
    const b = await other(w)
    b.sim.serial = A // the simulator takes the sale's УНП, so the print goes on there
    b.sim.cash = 100
    expect((await w.storno(id)).status).toBe(200)
    expect(b.sim.receipts.at(-1)!.kind).toBe('storno')

    b.sim.serial = B
    const next = await sold(w)
    await Invoice.updateOne({ _id: next }, { $unset: { 'register.fiscalDeviceNumber': 1 } })
    unregisterPrinter(b.id)
    unregisterPrinter(w.deviceId)
    const r = await w.storno(next)
    expect([r.status, r.json.code]).toEqual([503, 'fiscal_device_unavailable'])
  })
})

describe('a sale\'s own retry finishes on the device it started on (#1640)', () => {
  const KEY = 'key-of-the-unsent-sale'
  it('one nothing was sent of prints there, and with that device away it waits', async () => {
    for (const office of [false, true]) {
      const w = await tillWorld(app)
      const id = await dead(w, { office })
      const b = await other(w)
      const press = () => (office ? w.cashierBackOfficeSale(1, { receipt: 'fiscal' }, KEY) : w.sell(1, {}, KEY))
      unregisterPrinter(w.deviceId)
      const refused = await press()
      expect([refused.status, refused.json.code, refused.json.reason]).toEqual([409, 'idempotency_in_progress', 'receipt_not_sent'])
      expect((await read(id)).register.fiscal.state).toBe('pending')

      registerPrinter(w.deviceId, new EltradeFiscalPrinter(w.sim!.exchange, w.deviceId))
      expect((await press()).status).toBe(200)
      expect([w.sim!.receipts.length, b.sim.receipts.length]).toEqual([1, 0])
      expect((await read(id)).register).toMatchObject({ fiscalDeviceNumber: A, fiscal: { state: 'printed' } })
    }
  })

  it('one nothing was sent of waits for a device in error too, where the shop may sell with none connected', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    await Org.updateOne({ _id: w.oid }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } })
    const b = await other(w)
    unregisterPrinter(w.deviceId)
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { status: 'error' } })

    const r = await w.sell(1, {}, KEY)
    expect([r.status, r.json.code, r.json.reason]).toEqual([409, 'idempotency_in_progress', 'receipt_not_sent'])

    const sale = await read(id)
    expect([sale.register.fiscal.state, sale.completedAt, b.sim.receipts.length]).toEqual(['pending', undefined, 0])
  })

  it('one that may have printed is judged by that device\'s counter alone, and with it away it is a person\'s to look at', async () => {
    for (const away of [false, true]) {
      const w = await tillWorld(app)
      const id = await dead(w)
      // Sent, and nothing came of it: its own counter stands where it was, and the other one's says nothing.
      await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.attemptedAt': new Date(), 'register.fiscal.mode': 'fiscal', 'register.fiscal.counterBefore': w.sim!.lastDocNumber } })
      const b = await other(w)
      b.sim.lastDocNumber = w.sim!.lastDocNumber
      if (away) {
        unregisterPrinter(w.deviceId)
        await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { status: 'error' } })
      }

      const r = await w.sell(1, {}, KEY)

      expect(r.status).toBe(200)
      expect(b.sim.receipts).toHaveLength(0)
      expect((await read(id)).register.fiscal.state).toBe(away ? 'unknown' : 'printed')
      expect(w.sim!.receipts).toHaveLength(away ? 0 : 1)
    }
  })

  /** While `second` is about to insert, with the other device its first, `first` inserts under the same key on the sale's own and dies before the print. */
  async function racing(w: TillWorld, b: { id: string; sim: EltradeSimulator }, type: string, press: () => Promise<any>) {
    const [create, claim] = [Invoice.create, Invoice.findOneAndUpdate]
    let died: string | undefined
    ;(Invoice as any).create = async function (...args: any[]) {
      if (args[0]?.type !== type) return (create as any).apply(Invoice, args)
      ;(Invoice as any).create = create
      unregisterPrinter(b.id)
      ;(Invoice as any).findOneAndUpdate = function (filter: any, update: any, ...rest: any[]) {
        if (!update?.$set?.['register.fiscal.attemptedAt']) return (claim as any).call(Invoice, filter, update, ...rest)
        const chain = { lean: () => chain, exec: async () => { throw new Error('the process ended') } }
        return chain
      }
      try { await press() } finally { (Invoice as any).findOneAndUpdate = claim }
      const one: any = await Invoice.findOneAndUpdate({ orgId: w.oid, type }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).sort({ _id: -1 }).lean().exec()
      expect([one.register.fiscalDeviceNumber, one.register.fiscal.state]).toEqual([A, 'pending'])
      died = String(one._id)
      registerPrinter(b.id, new EltradeFiscalPrinter(b.sim.exchange, b.id))
      return (create as any).apply(Invoice, args)
    }
    try {
      const r = await press()
      expect(died).toBeDefined()
      expect([r.status, await Invoice.countDocuments({ orgId: w.oid, type })]).toEqual([200, 1])
      expect((await read(died)).register).toMatchObject({ fiscalDeviceNumber: A, fiscal: { state: 'printed' } })
      expect([w.sim!.receipts.length, b.sim.receipts.length]).toEqual([1, 0])
    } finally { (Invoice as any).create = create }
  }

  it('a press that lost the race for the key goes on on the device of the one that won it, not on its own', async () => {
    const till = await tillWorld(app)
    await racing(till, await other(till), 'cash_sale', () => till.sell(1, {}, KEY))
    const office = await tillWorld(app)
    await racing(office, await other(office), 'cash_sale', () => office.cashierBackOfficeSale(1, { receipt: 'fiscal' }, KEY))
  })

  it('nor does the receipt of a payment', async () => {
    const w = await tillWorld(app)
    const inv = await draftOf(w, { method: 'bank_transfer' })
    expect((await send(w, inv.id)).status).toBe(200)
    await racing(w, await other(w), 'payment_receipt', () => pay(w, inv.id, 24, 'cash', KEY))
  })
})
