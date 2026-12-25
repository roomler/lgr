import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import type { Elysia } from 'elysia'
import { AuditLog, FiscalDevice, FiscalPresence, Invoice, Org, POSSession } from 'db/models'
import { mongoose } from 'db/connection'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { fiscalDeviceController } from 'api/src/controllers/fiscal-device.controller'
import { autoCloseTick } from 'api/src/invoicing/lib/session-auto-close'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestFiscalDevice } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { until } from '../helpers/receipt-world'
import { secondTill, type SecondTill } from '../helpers/second-till'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1646, the owner's ruling of 2026-12-25 (FR-9.11 item 6): a session somebody forgot, that printed on two devices, closes
 * by itself on the device its sales were made on when the other one holds only stornos of it. That one Z prints, and POS
 * Sessions marks that the other device still owes one. With sales on both a person closes it, and that is marked too.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const A = 'ED123456'
const B = 'ED654321'
const Z = 0x45
const OPENED = new Date('2026-12-10T08:00:00Z')
const AFTER_TIME = new Date('2026-12-10T19:30:00Z') // 21:30 in Sofia, the org closes at 21:00

let app: Elysia
const second: string[] = []
beforeAll(async () => { await setupTestDB(); app = tillApp().use(fiscalDeviceController) as unknown as Elysia }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const id of second.splice(0)) unregisterPrinter(id)
  forgetDevices()
  await clearCollections()
}, 30_000)

const zs = (sim: EltradeSimulator) => sim.executed.filter(c => c.cmd === Z).length
const sessionOf = (id: string): Promise<any> => POSSession.findById(id).lean().exec()
const oid = (id: string) => new mongoose.Types.ObjectId(id)

async function deviceB(w: TillWorld) {
  const device = await createTestFiscalDevice(w.oid, w.warehouse._id, { name: 'Eltrade B', deviceNumber: B, manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as Parameters<typeof createTestFiscalDevice>[2])
  const id = String(device._id)
  const sim = new EltradeSimulator()
  sim.serial = B
  const connect = () => registerPrinter(id, new EltradeFiscalPrinter(sim.exchange, id))
  connect()
  second.push(id)
  return { id, sim, connect }
}

/** Yesterday's sale on A, its day closed; today's session, opened before the org's time, sells on B and is forgotten. */
async function twoDevices() {
  const w = await tillWorld(app)
  await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.autoClose': { enabled: true, time: '21:00' }, 'settings.timezone': 'Europe/Sofia' } }).exec()
  const sale = String((await w.sell(1)).json.transaction._id)
  expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 112 } })).json.fiscalStatus).toBe('closed')
  const b = await deviceB(w)
  const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 50, currency: 'EUR' })
  expect(opened.status).toBe(200)
  const id = String(opened.json.session.id ?? opened.json.session._id)
  const sell = async () => {
    const sold = await w.call('POST', `/trade/pos/session/${id}/transaction`, w.saleBody(1))
    expect(sold.status).toBe(200)
    return String(sold.json.transaction._id)
  }
  const sold = await sell()
  await POSSession.updateOne({ _id: id }, { $set: { openedAt: OPENED } }).exec()
  expect((await sessionOf(id)).deviceFloat.deviceNumber).toBe(B)
  w.sim!.executed.length = b.sim.executed.length = 0
  w.sim!.cash = 100
  return {
    w, b, id, sale, sold, sell,
    storno: async () => {
      const r = await w.call('POST', `/trade/pos/session/${id}/storno`, { originalTransactionId: sale, reason: 'customer_return' })
      expect([r.status, r.json.message]).toEqual([200, undefined])
    },
    tick: async () => (await autoCloseTick(AFTER_TIME)).outcomes.filter(o => o.sessionId === id),
    /** The row POS Sessions shows. */
    row: async () => (await w.call('GET', '/trade/pos/session?size=50')).json.sessions.find((s: any) => String(s._id ?? s.id) === id),
    zs: () => ({ A: zs(w.sim!), B: zs(b.sim) }),
  }
}
type Two = Awaited<ReturnType<typeof twoDevices>>
const setStorno = (t: Two, set: Record<string, unknown>) => Invoice.updateOne({ type: 'cash_storno', orgId: t.w.oid }, { $set: set }).exec()
const closedOnB = (t: Two) => [{ sessionId: t.id, closed: true, fiscalStatus: 'closed' }]
const aPersons = (t: Two) => [{ sessionId: t.id, closed: false, reason: 'device_ambiguous' }]
const owesA = [{ name: 'Eltrade A3', deviceNumber: A, owesZ: true }]

describe('the other device holds only stornos: it closes on the device of its sales (#1646)', () => {
  it('that one Z prints, on that device, and the session is that device\'s', async () => {
    const t = await twoDevices()
    await t.storno()
    expect(await t.tick()).toEqual(closedOnB(t))
    expect(t.zs()).toEqual({ A: 0, B: 1 })
    const s = await sessionOf(t.id)
    expect([s.status, String(s.fiscalDeviceId), !!s.autoClosedAt, s.autoCloseLeft]).toEqual(['closed', t.b.id, true, undefined])
    expect(await t.tick()).toEqual([])
    expect(t.zs()).toEqual({ A: 0, B: 1 })
  })

  it('by its number, never the first one connected: the same with its sales on the older device', async () => {
    const t = await twoDevices()
    await t.storno()
    // The other way about: the sales and the opening amount on A, the storno on B, which a lookup by warehouse comes to first.
    await Invoice.updateOne({ _id: t.sold }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    await setStorno(t, { 'register.fiscalDeviceNumber': B })
    await POSSession.updateOne({ _id: t.id }, { $set: { 'deviceFloat.deviceNumber': A } }).exec()
    expect((await t.w.call('GET', `/trade/pos/session/${t.id}/close-preview`)).json.fiscalDevice.deviceNumber).toBe(B)
    expect(await t.tick()).toEqual(closedOnB(t))
    expect(t.zs()).toEqual({ A: 1, B: 0 })
    expect(String((await sessionOf(t.id)).fiscalDeviceId)).toBe(t.w.deviceId)
  })

  it('that device away: the Z is owed on it, and none prints on the other, which is connected', async () => {
    const t = await twoDevices()
    await t.storno()
    unregisterPrinter(t.b.id)
    expect(await t.tick()).toEqual([{ sessionId: t.id, closed: true, fiscalStatus: 'owed' }])
    expect(t.zs()).toEqual({ A: 0, B: 0 })
    expect((await sessionOf(t.id)).zOwed).toMatchObject({ deviceNumber: B, state: 'owed' })
    expect((await t.row()).otherDevices).toEqual(owesA)
  })

  it('that device lost a moment ago, or held by another server process: the close waits', async () => {
    const t = await twoDevices()
    await t.storno()
    unregisterPrinter(t.b.id, { lost: true })
    expect(await t.tick()).toEqual([{ sessionId: t.id, closed: false, reason: 'bridge_just_lost' }])
    const now = new Date()
    await FiscalPresence.create({ orgId: t.w.org._id, deviceNumber: B, deviceId: t.b.id, kind: 'user', label: 'B', podId: 'another-pod', connId: 'c1', connectedAt: now, heartbeatAt: now } as any)
    expect(await t.tick()).toEqual([{ sessionId: t.id, closed: false, reason: 'held_elsewhere' }])
    const s = await sessionOf(t.id)
    expect([s.status, s.autoCloseLeft, s.zOwed]).toEqual(['open', undefined, undefined])
    expect(t.zs()).toEqual({ A: 0, B: 0 })
  })

  it('a refund on a credit note is a storno too; a sale there that printed nothing is not there', async () => {
    const t = await twoDevices()
    await t.storno()
    await setStorno(t, { type: 'payment_storno' })
    const unprinted = await t.sell()
    await Invoice.updateOne({ _id: unprinted }, { $set: { 'register.fiscalDeviceNumber': A, 'register.fiscal.state': 'failed' } }).exec()
    expect(await t.tick()).toEqual(closedOnB(t))
    expect((await t.row()).otherDevices).toEqual(owesA)
  })

  it('a storno that may have printed there is marked; one that did not leaves nothing to mark', async () => {
    for (const [state, marked] of [['unknown', owesA], ['failed', undefined]] as const) {
      const t = await twoDevices()
      await t.storno()
      await setStorno(t, { 'register.fiscal.state': state })
      expect(await t.tick()).toEqual(closedOnB(t))
      expect(t.zs()).toEqual({ A: 0, B: 1 })
      expect((await t.row()).otherDevices).toEqual(marked as any)
    }
  })

  it('what it decides by is this organization\'s and this session\'s', async () => {
    const t = await twoDevices()
    await t.storno()
    const foreign = await tillWorld(app)
    const theirs = String((await foreign.sell(1)).json.transaction._id)
    await Invoice.updateOne({ _id: theirs }, { $set: { 'register.sessionId': oid(t.id) } }).exec()
    const later = await t.sell()
    await Invoice.updateOne({ _id: later }, { $set: { 'register.fiscalDeviceNumber': A, 'register.sessionId': oid(t.w.sessionId) } }).exec()
    expect(await t.tick()).toEqual(closedOnB(t))
  })
})

describe('anything but a storno on the other device leaves it to a person (#1646)', () => {
  /** What a second sale of the session is made to be, on A. */
  const SLIPS: Record<string, Record<string, unknown>> = {
    'a sale that printed': {},
    'a sale that may have printed': { 'register.fiscal.state': 'unknown' },
    'a sale still at work': { 'register.fiscal.state': 'pending' },
    'a failed sale held in doubt': { 'register.fiscal.state': 'failed', 'register.fiscal.inDoubt': true },
    'a sale that failed, whose receipt came out': { 'register.fiscal.state': 'failed', 'register.fiscal.alsoPrinted': { at: new Date() } },
    'a sale settled "not printed", whose receipt came out': { 'register.fiscal.state': 'failed', 'register.settled': { printed: false, at: new Date(), alsoPrinted: { at: new Date() } } },
    'a sale settled "not printed", whose receipt may have': { 'register.fiscal.state': 'failed', 'register.settled': { printed: false, at: new Date(), mayHavePrinted: { at: new Date() } } },
    'a failed sale with a receipt reversed on the device': { 'register.fiscal.state': 'failed', 'register.reversedReceipts': ['0000123'] },
    'a failed sale with a receipt the device proved': { 'register.fiscal.state': 'failed', 'register.provedReceipts': ['0000123'] },
    'a voided sale whose receipt came out': { status: 'voided', 'register.fiscal.state': 'failed', 'register.fiscal.alsoPrinted': { at: new Date() } },
    'a sale on a text slip': { 'register.isFiscal': false, 'register.fiscal.mode': 'text' },
    'a sale that says nothing of its print': { 'register.fiscal': {} },
    'a payment receipt': { type: 'payment_receipt' },
  }
  for (const [what, set] of Object.entries(SLIPS)) {
    it(what, async () => {
      const t = await twoDevices()
      await t.storno()
      await Invoice.updateOne({ _id: await t.sell() }, { $set: { ...set, 'register.fiscalDeviceNumber': A } }).exec()
      expect(await t.tick()).toEqual(aPersons(t))
      expect(t.zs()).toEqual({ A: 0, B: 0 })
      expect((await sessionOf(t.id)).status).toBe('open')
    })
  }

  for (const state of ['registered', 'pending']) {
    it(`the opening amount, ${state === 'registered' ? 'which it has' : 'which may have reached it'}`, async () => {
      const t = await twoDevices()
      await t.storno()
      await POSSession.updateOne({ _id: t.id }, { $set: { 'deviceFloat.state': state, 'deviceFloat.deviceNumber': A } }).exec()
      expect(await t.tick()).toEqual(aPersons(t))
      expect(t.zs()).toEqual({ A: 0, B: 0 })
    })
  }

  it('and one with no sale at all: only its opening amount on the one, only stornos on the other, or stornos on both', async () => {
    const t = await twoDevices()
    await t.storno()
    await Invoice.updateOne({ _id: t.sold }, { $set: { 'register.fiscal.state': 'failed' } }).exec()
    expect(await t.tick()).toEqual(aPersons(t))
    await Invoice.updateOne({ _id: t.sold }, { $set: { type: 'cash_storno', 'register.fiscal.state': 'printed' } }).exec()
    await POSSession.updateOne({ _id: t.id }, { $unset: { deviceFloat: 1 } }).exec()
    expect(await t.tick()).toEqual(aPersons(t))
    expect(t.zs()).toEqual({ A: 0, B: 0 })
  })

  it('and one whose sales\' device is in use no more', async () => {
    const t = await twoDevices()
    await t.storno()
    await FiscalDevice.updateOne({ _id: t.b.id }, { $set: { isActive: false } }).exec()
    expect(await t.tick()).toEqual(aPersons(t))
    expect(t.zs()).toEqual({ A: 0, B: 0 })
  })

  it('asked again once the close holds the session: a sale and an opening amount that landed on A since the pass looked', async () => {
    for (const lands of ['a sale', 'the opening amount'] as const) {
      const t = await twoDevices()
      await t.storno()
      const claim = POSSession.findOneAndUpdate.bind(POSSession)
      const spy = spyOn(POSSession, 'findOneAndUpdate').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
        const q: any = (claim as any)(filter, update, ...rest)
        if (update?.$set?.status !== 'closing_control') return q
        return { exec: async () => {
          if (lands === 'a sale') await Invoice.collection.updateOne({ _id: oid(t.sold) }, { $set: { 'register.fiscalDeviceNumber': A } })
          else await POSSession.collection.updateOne({ _id: oid(t.id) }, { $set: { 'deviceFloat.deviceNumber': A } })
          return q.exec()
        } }
      }) as any)
      try {
        expect(await t.tick()).toEqual(aPersons(t))
      } finally {
        spy.mockRestore()
      }
      expect(t.zs()).toEqual({ A: 0, B: 0 })
      const s = await sessionOf(t.id)
      expect([s.status, s.autoCloseLeft?.reason, s.autoCloseClaimedAt]).toEqual(['open', 'device_ambiguous', undefined])
    }
  })
})

describe('POS Sessions marks it (#1646)', () => {
  it('that the other device owes a Z, until LGR has one of it', async () => {
    const t = await twoDevices()
    await t.storno()
    expect((await t.row()).otherDevices).toBeUndefined()
    await t.tick()
    expect((await t.row()).otherDevices).toEqual(owesA)
    expect((await t.w.call('POST', `/fiscal/device/${t.w.deviceId}/z-report`, { confirmed: true })).status).toBe(200)
    await until(async () => !(await t.row()).otherDevices, 'the mark gone with the Z of A')
    expect((await sessionOf(t.id)).status).toBe('closed')
  })

  it('a session a person closed says it in the dialog, as before: no mark in the list, and nothing kept', async () => {
    const t = await twoDevices()
    await t.storno()
    const closed = await t.w.call('POST', `/trade/pos/session/${t.id}/close`, { counted: { cash: 50 } })
    expect([closed.status, closed.json.fiscalStatus, closed.json.otherDevices]).toEqual([200, 'closed', owesA])
    expect(t.zs()).toEqual({ A: 0, B: 1 })
    expect((await t.row()).otherDevices).toBeUndefined()
    expect((await sessionOf(t.id)).autoClosedBeside).toBeUndefined()
  })

  it('a session on one device closes by itself as before, with none of it, and the list asks nothing more', async () => {
    const t = await twoDevices()
    expect(await t.tick()).toEqual(closedOnB(t))
    expect(t.zs()).toEqual({ A: 0, B: 1 })
    const s = await sessionOf(t.id)
    expect([s.autoClosedBeside, s.autoCloseLeft]).toEqual([undefined, undefined])
    const reads = spyOn(Invoice, 'find')
    try {
      expect('otherDevices' in (await t.row())).toBe(false)
      expect(reads.mock.calls).toHaveLength(0)
    } finally {
      reads.mockRestore()
    }
  })

  it('a list whose look at a device fails is a list all the same', async () => {
    const t = await twoDevices()
    await t.storno()
    await t.tick()
    const broken = spyOn(FiscalDevice, 'findOne').mockImplementation((() => { throw new Error('the database is away') }) as any)
    try {
      expect(await t.row()).toMatchObject({ status: 'closed' })
    } finally {
      broken.mockRestore()
    }
  })

  it('that it is left to a person, once, with its word on the trail; the till sells on and a person closes it', async () => {
    const t = await twoDevices()
    await Invoice.updateOne({ _id: await t.sell() }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    const trail = () => AuditLog.countDocuments({ orgId: t.w.org._id, action: 'auto_close_left' }).exec()
    expect(await t.tick()).toEqual(aPersons(t))
    const { at } = (await sessionOf(t.id)).autoCloseLeft
    expect((await t.row()).autoCloseLeft).toMatchObject({ reason: 'device_ambiguous' })
    await until(async () => await trail() === 1, 'the word on the trail')
    expect(await t.tick()).toEqual(aPersons(t))
    const s = await sessionOf(t.id)
    expect([s.autoCloseLeft.at, s.fiscalStatus, s.fiscalError, s.zInDoubtAt]).toEqual([at, undefined, undefined, undefined])
    expect(await trail()).toBe(1)
    await t.sell()
    expect((await t.w.call('POST', `/trade/pos/session/${t.id}/close`, { counted: { cash: 50 } })).json.fiscalStatus).toBe('closed')
    expect((await sessionOf(t.id)).autoCloseLeft).toBeUndefined()
  })

  it('and no more once it is not: the mark goes with what it was for, also while the close still waits', async () => {
    const t = await twoDevices()
    await t.storno()
    await Invoice.updateOne({ _id: t.sold }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    expect(await t.tick()).toEqual(aPersons(t))
    expect((await sessionOf(t.id)).autoCloseLeft).toBeTruthy()
    await Invoice.updateOne({ _id: t.sold }, { $set: { 'register.fiscalDeviceNumber': B } }).exec()
    unregisterPrinter(t.b.id, { lost: true })
    expect(await t.tick()).toEqual([{ sessionId: t.id, closed: false, reason: 'bridge_just_lost' }])
    expect((await sessionOf(t.id)).autoCloseLeft).toBeUndefined()
    // Another reason's mark is not this one's to take off.
    await POSSession.updateOne({ _id: t.id }, { $set: { autoCloseLeft: { reason: 'z_not_run', at: new Date() } } }).exec()
    await t.tick()
    expect((await sessionOf(t.id)).autoCloseLeft?.reason).toBe('z_not_run')
  })

  it('never on a session a person has taken since the pass read it', async () => {
    const t = await twoDevices()
    await Invoice.updateOne({ _id: await t.sell() }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    const distinct = Invoice.distinct.bind(Invoice)
    const spy = spyOn(Invoice, 'distinct').mockImplementation(((...args: any[]) => ({ exec: async () => {
      await POSSession.collection.updateOne({ _id: oid(t.id) }, { $set: { status: 'closing_control' } })
      return (distinct as any)(...args).exec()
    } })) as any)
    try {
      expect(await t.tick()).toEqual(aPersons(t))
    } finally {
      spy.mockRestore()
    }
    expect((await sessionOf(t.id)).autoCloseLeft).toBeUndefined()
  })
})

describe('two server processes run the sweep at once (#1646)', () => {
  let other: SecondTill
  beforeAll(async () => { other = await secondTill() }, 120_000)
  afterAll(async () => { await other?.stop() }, 60_000)

  /** The two share the world's own device A, so here the sales are on A and the storno on B. */
  async function shared() {
    const t = await twoDevices()
    await t.storno()
    await Invoice.updateOne({ _id: t.sold }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    await setStorno(t, { 'register.fiscalDeviceNumber': B })
    await POSSession.updateOne({ _id: t.id }, { $set: { 'deviceFloat.deviceNumber': A } }).exec()
    await other.joins(t.w)
    return t
  }

  it('one Z, whichever claims it', async () => {
    const t = await shared()
    const [here, there] = await Promise.all([t.tick(), other.ticks(AFTER_TIME)])
    expect([...here, ...there].filter(o => o.closed)).toHaveLength(1)
    expect(t.zs()).toEqual({ A: 1, B: 0 })
  }, 60_000)

  it('one Z, with the other process standing right before its claim while this one closes', async () => {
    const t = await shared()
    const there = await other.stoppedTick(AFTER_TIME, 'claim')
    expect((await t.tick()).map(o => o.closed)).toEqual([true])
    expect((await there.goOn({ onTime: true })).map(o => o.closed)).toEqual([false])
    expect(t.zs()).toEqual({ A: 1, B: 0 })
    const s = await sessionOf(t.id)
    expect([s.status, s.fiscalStatus, s.autoCloseLeft]).toEqual(['closed', 'closed', undefined])
  }, 60_000)
})

describe('the screen says it (#1646)', () => {
  const words = (loc: string) => JSON.parse(readFileSync(join(import.meta.dir, `../../../ui-shared/src/locales/${loc}.json`), 'utf8')).pos.sessions as Record<string, string>
  const KEYS = ['otherDeviceZ', 'otherDeviceZTitle', 'autoCloseLeftDeviceTitle']

  it('in four languages, the device named, and no second Z asked for while a session is open on it', () => {
    const all = ['bg', 'en', 'de', 'mk'].map(words)
    for (const w of all) for (const key of KEYS) expect(w[key]?.length).toBeGreaterThan(5)
    for (const key of KEYS) expect(new Set(all.map(w => w[key])).size).toBe(4)
    for (const w of all) for (const key of KEYS.slice(0, 2)) expect(w[key]).toContain('{device}')
    expect(words('en').otherDeviceZTitle).toContain('print none now')
  })

  it('POS Sessions, in the row itself', () => {
    const page = readFileSync(join(import.meta.dir, '../../../web/src/modules/invoicing/pos/views/PosSessionsView.vue'), 'utf8')
    expect(page).toContain('v-for="d in item.otherDevices"')
    expect(page).toContain('data-testid="session-other-device-z"')
    expect(page).toContain("device_ambiguous: 'pos.sessions.autoCloseLeftDeviceTitle'")
  })
})
