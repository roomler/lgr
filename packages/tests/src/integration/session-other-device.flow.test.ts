import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import type { Elysia } from 'elysia'
import { AuditLog, FiscalDevice, FiscalPresence, Invoice, POSSession } from 'db/models'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { deviceFromOpenSession, setFiscalForwarding } from 'fiscal/fiscal-route'
import { fiscalDeviceController } from 'api/src/controllers/fiscal-device.controller'
import { otherDevicesOf } from 'api/src/invoicing/lib/other-devices'
import { otherDevicesOwing } from 'ui-shared/cash-register/other-devices'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import en from '../../../ui-shared/src/locales/en.json'
import mk from '../../../ui-shared/src/locales/mk.json'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestFiscalDevice } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { until } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1646: a session that sells on device B and reverses a sale of device A. Its close prints the Z of the device it closes
 * on, and no other: another cashier may be selling on A. What it says, in its preview, its answer and the session's
 * report, is that A has a slip of this session and no Z since, so that somebody prints it from A's page.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const A = 'ED123456'
const B = 'ED654321'
const Z = 0x45

let app: Elysia
const second: string[] = []
beforeAll(async () => { await setupTestDB(); await FiscalPresence.init(); app = tillApp().use(fiscalDeviceController) as unknown as Elysia }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const id of second.splice(0)) unregisterPrinter(id)
  forgetDevices()
  await clearCollections()
}, 30_000)

const zs = (sim: EltradeSimulator) => sim.executed.filter(c => c.cmd === Z).length
const onA = (owesZ: boolean, how: { sessionOpen?: true; gone?: true } = {}) => [{ name: 'Eltrade A3', deviceNumber: A, owesZ, ...how }]
/** Another process holds the device now. */
async function onPodB(w: TillWorld, deviceId: string, deviceNumber: string) {
  unregisterPrinter(deviceId)
  const now = new Date()
  await FiscalPresence.create({ orgId: w.orgId, deviceNumber, deviceId, kind: 'user', label: 'x', podId: 'pod-b', podAddr: 'http://10.0.0.2:4001', connId: 'c', connectedAt: now, heartbeatAt: now } as unknown as Parameters<typeof FiscalPresence.create>[0])
}

/** A second device connected in the shop, newer than the first, so the one a warehouse's lookup comes to. */
async function deviceB(w: TillWorld) {
  const device = await createTestFiscalDevice(w.oid, w.warehouse._id, { name: 'Eltrade B', deviceNumber: B, manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as Parameters<typeof createTestFiscalDevice>[2])
  const id = String(device._id)
  const sim = new EltradeSimulator()
  sim.serial = B
  registerPrinter(id, new EltradeFiscalPrinter(sim.exchange, id))
  second.push(id)
  return { id, sim }
}

async function opened(w: TillWorld, as = w.token) {
  const r = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 50, currency: 'EUR' }, undefined, as)
  expect(r.status).toBe(200)
  const id = String(r.json.session.id ?? r.json.session._id)
  return {
    id,
    sell: async (quantity = 1) => {
      const sale = await w.call('POST', `/trade/pos/session/${id}/transaction`, w.saleBody(quantity), undefined, as)
      expect(sale.status).toBe(200)
      return String(sale.json.transaction._id)
    },
    storno: async (saleId: string) => {
      const r = await w.call('POST', `/trade/pos/session/${id}/storno`, { originalTransactionId: saleId, reason: 'customer_return' })
      expect([r.status, r.json.message]).toEqual([200, undefined])
    },
    preview: async () => (await w.call('GET', `/trade/pos/session/${id}/close-preview`)).json,
    report: async () => (await w.call('GET', `/trade/pos/session/${id}/report`)).json,
    close: (key?: string, body: Record<string, unknown> = {}) => w.call('POST', `/trade/pos/session/${id}/close`, { counted: { cash: 50 }, ...body }, key),
  }
}

/** Yesterday's sale on A, its day closed by its session's Z; today's session sells on B. */
async function twoDevices() {
  const w = await tillWorld(app)
  const sale = String((await w.sell(1)).json.transaction._id)
  expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 112 } })).json.fiscalStatus).toBe('closed')
  const b = await deviceB(w)
  const s = await opened(w)
  await s.sell(2)
  w.sim!.executed.length = 0
  w.sim!.cash = 100 // what another cashier has in it today: a storno in cash needs it
  return { w, b, s, sale }
}
const zOfPage = (w: TillWorld, id: string) => w.call('POST', `/fiscal/device/${id}/z-report`, { confirmed: true })
/** The id as the trail stores it. */
const rowId = async (id: string) => (await FiscalDevice.findById(id).exec())!._id
const onTrail = (id: string) => until(async () => !!(await AuditLog.exists({ action: 'z_report', entityId: await rowId(id) }).exec()), 'the Z on the trail')

describe('a close names the other device its session printed on (#1646)', () => {
  it('its preview, its answer, its retry and its report say it, and the Z printed is the session\'s own device\'s alone', async () => {
    const { w, b, s, sale } = await twoDevices()
    expect((await s.preview()).otherDevices).toBeUndefined()
    await s.storno(sale)

    expect((await s.preview()).otherDevices).toEqual(onA(true))
    expect((await s.report()).otherDevices).toEqual(onA(true))
    const closed = await s.close('close-of-today-0001')
    expect([closed.status, closed.json.fiscalStatus]).toEqual([200, 'closed'])
    expect(closed.json.otherDevices).toEqual(onA(true))
    expect([zs(b.sim), zs(w.sim!)]).toEqual([1, 0])

    const again = await s.close('close-of-today-0001')
    expect([again.status, again.json.otherDevices]).toEqual([200, onA(true)])
    expect((await s.report()).otherDevices).toEqual(onA(true))
    // The device it closed on, not the one a close would find now.
    unregisterPrinter(b.id)
    expect((await s.close('close-of-today-0001')).json.otherDevices).toEqual(onA(true))
    expect((await s.report()).otherDevices).toEqual(onA(true))
    expect([zs(b.sim), zs(w.sim!)]).toEqual([1, 0])
  })

  it('a close without a fiscal report says it too', async () => {
    const { s, sale } = await twoDevices()
    await s.storno(sale)
    const closed = await s.close(undefined, { closeWithoutFiscal: true })
    expect([closed.json.fiscalStatus, closed.json.otherDevices]).toEqual(['skipped', onA(true)])
  })

  it('the Z printed from that device\'s page settles it; one of the other device\'s page does not', async () => {
    const { w, b, s, sale } = await twoDevices()
    await s.storno(sale)
    expect((await zOfPage(w, b.id)).status).toBe(200)
    await onTrail(b.id)
    expect((await s.preview()).otherDevices).toEqual(onA(true))

    expect((await zOfPage(w, w.deviceId)).status).toBe(200)
    await onTrail(w.deviceId)
    expect((await s.preview()).otherDevices).toEqual(onA(false))
    expect((await s.close()).json.otherDevices).toEqual(onA(false))
  })

  it('an entry of another kind, of another organization or from before the slip is no Z of that device since', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    const other = await tillWorld(app)
    const entry = { orgId: w.oid, userId: w.user._id, action: 'z_report', module: 'fiscal', entityType: 'fiscal_device', entityId: await rowId(w.deviceId) }
    await AuditLog.create({ ...entry, action: 'x_report' }, { ...entry, orgId: other.oid }, { ...entry, entityType: 'pos_session' }, { ...entry, timestamp: new Date(Date.now() - 60_000) })
    expect((await s.preview()).otherDevices).toEqual(onA(true))
    await AuditLog.create(entry)
    expect((await s.preview()).otherDevices).toEqual(onA(false))
  })

  it('the close of another session on that device settles it, and only one of this organization', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    const z = { fiscalDeviceId: w.deviceId, fiscalClosedAt: new Date(Date.now() + 1000) }
    const other = await tillWorld(app)
    await POSSession.updateOne({ _id: other.sessionId }, { $set: z }).exec()
    expect((await s.preview()).otherDevices).toEqual(onA(true))
    await POSSession.updateOne({ _id: w.sessionId }, { $set: z }).exec()
    expect((await s.preview()).otherDevices).toEqual(onA(false))
  })

  it('a slip after that Z owes one again', async () => {
    const { w, s, sale } = await twoDevices()
    const later = await opened(w, w.clerkToken)
    const second = await later.sell(1)
    await Invoice.updateOne({ _id: second }, { $set: { 'register.fiscalDeviceNumber': A, 'register.printedAt': new Date(Date.now() + 5000), 'register.fiscal.printedAt': new Date(Date.now() + 5000) } }).exec()
    await s.storno(sale)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalClosedAt: new Date(Date.now() + 1000) } }).exec()
    expect((await s.preview()).otherDevices).toEqual(onA(false))
    // Two slips of one session on it, the newest after the Z.
    await Invoice.updateOne({ _id: second }, { $set: { 'register.sessionId': s.id } }).exec()
    expect((await s.preview()).otherDevices).toEqual(onA(true))
  })

  it('what may have printed counts; a text slip, a print that failed, another session\'s and another organization\'s do not', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    const storno = { type: 'cash_storno', orgId: w.oid }
    const set = (fields: Record<string, unknown>) => Invoice.updateOne(storno, { $set: fields }).exec()
    const named = async () => (await s.report()).otherDevices

    await set({ 'register.fiscal.state': 'unknown' })
    expect(await named()).toEqual(onA(true))
    await set({ 'register.fiscal.state': 'failed' })
    expect(await named()).toBeUndefined()
    await set({ 'register.fiscal.state': 'printed', 'register.isFiscal': false })
    expect(await named()).toBeUndefined()
    await set({ 'register.isFiscal': true, 'register.fiscalDeviceNumber': '' })
    expect(await named()).toBeUndefined()
    await set({ 'register.fiscalDeviceNumber': null })
    expect(await named()).toBeUndefined()
    await set({ 'register.fiscalDeviceNumber': A, 'register.sessionId': w.sessionId })
    expect(await named()).toBeUndefined()
    await set({ 'register.sessionId': s.id })
    expect(await named()).toEqual(onA(true))
    const other = await tillWorld(app)
    await set({ orgId: other.oid })
    expect(await named()).toBeUndefined()
  })

  it('a print that failed counts when its receipt came out after all, or may have; one never sent does not', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    const doc = (await Invoice.findOne({ type: 'cash_storno', orgId: w.oid }).lean().exec())!
    const is = async (fiscal: Record<string, unknown>, register: Record<string, unknown> = {}) => {
      await Invoice.updateOne({ _id: doc._id }, { $set: { register: { ...doc.register, ...register, fiscal: { mode: 'fiscal', attemptedAt: doc.register!.fiscal!.attemptedAt, ...fiscal } } } }).exec()
      return (await s.report()).otherDevices
    }
    const its = { at: new Date(), receiptNumber: '0000009' }
    const settled = { printed: false, by: w.user._id, at: new Date() }
    for (const state of ['failed', 'none']) {
      expect(await is({ state })).toBeUndefined()
      expect(await is({ state }, { settled })).toBeUndefined()
      expect(await is({ state, inDoubt: true })).toEqual(onA(true))
      expect(await is({ state, alsoPrinted: its })).toEqual(onA(true))
      expect(await is({ state }, { settled: { ...settled, alsoPrinted: its } })).toEqual(onA(true))
      expect(await is({ state }, { settled: { ...settled, mayHavePrinted: its } })).toEqual(onA(true))
      expect(await is({ state }, { reversedReceipts: ['9'] })).toEqual(onA(true))
      expect(await is({ state }, { provedReceipts: ['9'] })).toEqual(onA(true))
    }
    // One LGR is at, or died in: sent, or nothing of it was.
    expect(await is({ state: 'pending' })).toEqual(onA(true))
    expect(await is({ state: 'pending', attemptedAt: undefined })).toBeUndefined()
    // It came out when LGR tried it: a Z of that device since then settles it, whenever LGR heard of the receipt.
    await is({ state: 'failed', alsoPrinted: { ...its, at: new Date(Date.now() + 60_000) } })
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalClosedAt: new Date(Date.now() + 1000) } }).exec()
    expect((await s.report()).otherDevices).toEqual(onA(false))
  })

  it('the opening amount told to another device counts, one still owed does not', async () => {
    const { s } = await twoDevices()
    const float = (state: string) => POSSession.updateOne({ _id: s.id }, { $set: { deviceFloat: { state, deviceNumber: A, registeredAt: new Date() } } }).exec()
    await float('pending')
    expect((await s.report()).otherDevices).toBeUndefined()
    await float('registered')
    expect((await s.report()).otherDevices).toEqual(onA(true))
  })

  it('the device is this organization\'s; one with no row is named by its number', async () => {
    const foreign = await tillWorld(app) // the same number in another organization, found first
    await FiscalDevice.updateOne({ _id: foreign.deviceId }, { $set: { name: 'Not ours' } }).exec()
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    expect((await s.report()).otherDevices).toEqual(onA(true))
    await FiscalDevice.deleteOne({ _id: w.deviceId }).exec()
    expect((await s.report()).otherDevices).toEqual([{ name: A, owesZ: true, gone: true }])
  })

  it('one inactive in LGR is gone, whose Z LGR prints no more, unless LGR has one of it since', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    await opened(w, w.clerkToken)
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: false } }).exec()
    await POSSession.updateOne({ cashierId: { $ne: w.user._id }, orgId: w.oid }, { $set: { 'deviceFloat.deviceNumber': A } }).exec()
    expect((await s.preview()).otherDevices).toEqual(onA(true, { gone: true }))
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalDeviceId: w.deviceId, fiscalClosedAt: new Date(Date.now() + 1000) } }).exec()
    expect((await s.preview()).otherDevices).toEqual(onA(false))
  })

  it('a close whose look at the other device fails is a close all the same', async () => {
    const { b, s, sale } = await twoDevices()
    await s.storno(sale)
    const broken = spyOn(AuditLog, 'exists').mockImplementation((() => { throw new Error('the database is away') }) as unknown as typeof AuditLog.exists)
    try {
      const closed = await s.close()
      expect([closed.status, closed.json.fiscalStatus, closed.json.otherDevices]).toEqual([200, 'closed', undefined])
    } finally {
      broken.mockRestore()
    }
    expect(zs(b.sim)).toBe(1)
    expect((await POSSession.findById(s.id).lean().exec())!.status).toBe('closed')
  })
})

describe('when a slip printed (#1646)', () => {
  for (const number of [false, true]) {
    it(`one in doubt that a person says printed, ${number ? 'with' : 'without'} its number, after that device's Z, printed before that Z`, async () => {
      const { w, b, s, sale } = await twoDevices()
      w.sim!.dropAfter = 0x38 // its last command went out, and no answer came
      expect((await w.call('POST', `/trade/pos/session/${s.id}/storno`, { originalTransactionId: sale, reason: 'customer_return' })).status).toBe(409)
      w.sim!.disconnected = false
      w.sim!.dropAfter = null
      expect((await s.preview()).otherDevices).toEqual(onA(true))
      await new Promise(done => setTimeout(done, 20))
      expect((await zOfPage(w, w.deviceId)).status).toBe(200)
      await onTrail(w.deviceId)
      expect((await s.preview()).otherDevices).toEqual(onA(false))

      await new Promise(done => setTimeout(done, 20))
      const doc = await Invoice.findOne({ orgId: w.oid, type: 'cash_storno' }).lean().exec()
      const settled = await w.call('POST', `/cash-register/documents/${String(doc!._id)}/settle`, { printed: true, ...(number ? { receiptNumber: String(w.sim!.lastDocNumber) } : {}) })
      expect(settled.status).toBe(200)
      expect((await Invoice.findById(doc!._id).lean().exec())!.register!.fiscal!.state).toBe('printed')
      expect((await s.preview()).otherDevices).toEqual(onA(false))
      expect((await s.close()).json.otherDevices).toEqual(onA(false))
      expect([zs(b.sim), zs(w.sim!)]).toEqual([1, 1])
    })
  }

  it('one by hand, or whose moment was typed off the slip, when its slip says; one with no moment, when LGR tried; one never tried, when it was made', async () => {
    const { w, s } = await twoDevices()
    const id = await s.sell(1)
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalClosedAt: at(-60) } }).exec()
    await AuditLog.create({ orgId: w.oid, userId: w.user._id, action: 'z_report', module: 'fiscal', entityType: 'fiscal_device', entityId: await rowId(w.deviceId), timestamp: at(-5) })
    const said = { printed: true, by: w.user._id, at: at(0), receiptNumber: '0000077' }
    const owes = async (settled: Record<string, unknown> | null, tried: Date | null, moment: Date | null, printedAt = moment) => {
      const both = { 'register.settled': settled, 'register.fiscal.attemptedAt': tried, 'register.fiscal.printedAt': moment, 'register.printedAt': printedAt }
      const kept = Object.entries(both).filter(([, v]) => v), gone = Object.entries(both).filter(([, v]) => !v)
      await Invoice.updateOne({ _id: id }, {
        $set: { 'register.fiscalDeviceNumber': A, ...Object.fromEntries(kept) }, ...(gone.length ? { $unset: Object.fromEntries(gone.map(([k]) => [k, 1])) } : {}),
      }).exec()
      return (await s.preview()).otherDevices[0].owesZ
    }
    // The Z came five minutes ago; LGR tried ten minutes ago.
    expect(await owes({ ...said, byHand: true }, at(-10), at(-2))).toBe(true)
    expect(await owes(said, at(-10), at(-2))).toBe(true)
    expect(await owes(said, at(-10), said.at, at(-10))).toBe(false)
    expect(await owes(null, at(-10), at(-2))).toBe(true) // LGR's own, with the device's answer
    expect(await owes(null, at(-10), null)).toBe(false)
    expect(await owes(null, at(-2), null)).toBe(true)
    expect(await owes(null, null, null)).toBe(true) // made after that Z
    await Invoice.collection.updateOne({ register: { $exists: true }, _id: (await Invoice.findById(id).exec())!._id }, { $set: { createdAt: at(-10) } })
    expect(await owes(null, null, null)).toBe(false)
  })
})

describe('a session open on that device prints its Z (#1646)', () => {
  it('its own close does, and nobody prints one meanwhile: one Z on it in all', async () => {
    const { w, b, s, sale } = await twoDevices()
    await s.storno(sale)
    unregisterPrinter(b.id)
    const other = await opened(w, w.clerkToken)
    await other.sell(1)
    registerPrinter(b.id, new EltradeFiscalPrinter(b.sim.exchange, b.id))
    expect((await s.preview()).otherDevices).toEqual(onA(true, { sessionOpen: true }))
    expect((await s.close()).json.otherDevices).toEqual(onA(true, { sessionOpen: true }))
    expect((await s.report()).otherDevices).toEqual(onA(true, { sessionOpen: true }))

    unregisterPrinter(b.id)
    expect((await w.call('POST', `/trade/pos/session/${other.id}/close`, { counted: { cash: 62 } }, undefined, w.clerkToken)).json.fiscalStatus).toBe('closed')
    expect((await s.report()).otherDevices).toEqual(onA(false))
    expect([zs(b.sim), zs(w.sim!)]).toEqual([1, 1])
  })

  it('one that works on this device, is closed, or carries LGR\'s Z prints none there; one being closed does', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    const other = await opened(w, w.clerkToken)
    const set = (fields: Record<string, unknown>) => POSSession.updateOne({ _id: other.id }, { $set: fields }).exec()
    const said = async () => (await s.report()).otherDevices
    // Its opening amount alone, on the session's own device, then on the other.
    await set({ deviceFloat: { state: 'registered', deviceNumber: B, registeredAt: new Date() } })
    expect(await said()).toEqual(onA(true))
    await set({ 'deviceFloat.deviceNumber': A })
    expect(await said()).toEqual(onA(true, { sessionOpen: true }))
    // Its sale is on the session's own device: it works there, whatever its opening amount or its stornos.
    const sold = await other.sell(1)
    expect(await said()).toEqual(onA(true))
    await Invoice.updateOne({ type: 'cash_storno', orgId: w.oid }, { $set: { 'register.sessionId': s.id } }).exec()
    const storno = await Invoice.findOne({ type: 'cash_storno', orgId: w.oid }).lean().exec()
    for (const type of ['cash_storno', 'payment_storno']) {
      const { _id: _, ...copy } = storno as unknown as Record<string, unknown>
      await Invoice.collection.insertOne({ ...copy, type, invoiceNumber: `copy-${type}`, clientKey: `copy-${type}`, register: { ...(copy.register as object), sessionId: (await POSSession.findById(other.id).exec())!._id, unp: `copy-${type}` } } as unknown as Parameters<typeof Invoice.collection.insertOne>[0])
      expect(await said()).toEqual(onA(true))
    }
    // The newest of its sales decides.
    const next = await other.sell(1)
    await Invoice.updateOne({ _id: sold }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    expect(await said()).toEqual(onA(true))
    await Invoice.updateOne({ _id: next }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    expect(await said()).toEqual(onA(true, { sessionOpen: true }))
    await set({ status: 'closing_control' })
    expect(await said()).toEqual(onA(true, { sessionOpen: true }))
    await set({ zReportNumber: '7' })
    expect(await said()).toEqual(onA(true))
    await POSSession.updateOne({ _id: other.id }, { $unset: { zReportNumber: 1 }, $set: { status: 'closed' } }).exec()
    expect(await said()).toEqual(onA(true))
  })

  it('neither the session itself nor one of another organization is that session', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    await Invoice.updateOne({ 'register.sessionId': s.id, type: 'cash_sale' }, { $set: { 'register.fiscalDeviceNumber': A } }).exec()
    const foreign = await tillWorld(app) // open, on a device with the same number
    expect((await foreign.sell(1)).status).toBe(200)
    expect((await s.report()).otherDevices).toEqual(onA(true))
    expect(w.orgId).not.toBe(foreign.orgId)
  })
})

describe('until it is closed, a session has no other device while nobody holds its own (#1646)', () => {
  /** A session that sold on A, the shop's only one connected, in a warehouse with a newer row B. */
  async function oneOfTwo() {
    const w = await tillWorld(app)
    const row = await createTestFiscalDevice(w.oid, w.warehouse._id, { name: 'Eltrade B', deviceNumber: B, manufacturer: 'eltrade', connectionType: 'browser', status: 'offline' } as Parameters<typeof createTestFiscalDevice>[2])
    expect((await w.sell(1)).status).toBe(200)
    const named = async () => Promise.all(['close-preview', 'report'].map(async what => {
      const r = await w.call('GET', `/trade/pos/session/${w.sessionId}/${what}`)
      return [r.status, r.json.otherDevices]
    }))
    return { w, b: String(row._id), named }
  }
  const NONE = [[200, undefined], [200, undefined]]

  it('with its device connected, away, or held by another process that cannot be asked', async () => {
    const { w, named } = await oneOfTwo()
    expect(await named()).toEqual(NONE)
    unregisterPrinter(w.deviceId)
    expect(await named()).toEqual(NONE)
    await onPodB(w, w.deviceId, A)
    expect(await named()).toEqual(NONE)
  })

  it('its device held by another process alone: the others are named', async () => {
    const { w, b, s, sale } = await twoDevices()
    await s.storno(sale)
    unregisterPrinter(w.deviceId)
    await onPodB(w, b.id, B)
    expect((await s.preview()).otherDevices).toEqual(onA(true))
    expect((await s.report()).otherDevices).toEqual(onA(true))
  })

  it('its report runs where its device is, as the preview; a closed one\'s where it is', async () => {
    const { w } = await oneOfTwo()
    await onPodB(w, w.deviceId, A)
    const forwarded: string[] = []
    setFiscalForwarding({
      async forward(to, request) { forwarded.push(`${to} ${new URL(request.url).pathname.split('/').pop()}`); return new Response('{"from":"pod-b"}', { status: 200, headers: { 'content-type': 'application/json' } }) },
      isHop: () => false,
      clientIp: () => null,
    })
    try {
      const report = () => w.call('GET', `/trade/pos/session/${w.sessionId}/report`)
      expect((await report()).json).toEqual({ from: 'pod-b' })
      expect(forwarded).toEqual(['http://10.0.0.2:4001 report'])
      const ctx = { user: null, body: {}, params: { orgId: w.orgId, id: w.sessionId } }
      expect((await deviceFromOpenSession(ctx))?.deviceNumber).toBe(A)
      expect(await deviceFromOpenSession({ ...ctx, params: { ...ctx.params, orgId: String((await tillWorld(app)).orgId) } })).toBeNull()
      expect(await deviceFromOpenSession({ ...ctx, params: { ...ctx.params, id: 'none' } })).toBeNull()
      await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closed' } }).exec()
      expect((await report()).json.report).toBeDefined()
      expect(forwarded).toHaveLength(1)
    } finally {
      setFiscalForwarding(null)
    }
  })
})

describe('the look never costs the answer, nor reads every session (#1646)', () => {
  it('the preview, the report and a close\'s retry answer without it when it fails', async () => {
    const { s, sale } = await twoDevices()
    await s.storno(sale)
    const broken = spyOn(AuditLog, 'exists').mockImplementation((() => { throw new Error('the database is away') }) as unknown as typeof AuditLog.exists)
    try {
      const preview = await s.preview()
      expect([preview.fiscalDevice.deviceNumber, preview.otherDevices]).toEqual([B, undefined])
      const report = await s.report()
      expect([!!report.report, report.otherDevices]).toEqual([true, undefined])
      expect((await s.close('close-of-today-0003')).status).toBe(200)
      const again = await s.close('close-of-today-0003')
      expect([again.status, again.json.fiscalStatus, again.json.otherDevices]).toEqual([200, 'closed', undefined])
    } finally {
      broken.mockRestore()
    }
    expect((await s.report()).otherDevices).toEqual(onA(true))
  })

  it('a Z of a device since a slip is found by an index', async () => {
    const { w } = await twoDevices()
    await POSSession.createIndexes()
    const plan = await POSSession.find({ orgId: w.oid, fiscalDeviceId: await rowId(w.deviceId), fiscalClosedAt: { $gt: new Date() } }).explain('queryPlanner')
    expect(JSON.stringify(plan)).toContain('"indexName":"orgId_1_fiscalDeviceId_1_fiscalClosedAt_1"')
  })
})

describe('a session with one device sees no difference (#1646)', () => {
  it('its preview, its answer, its retry and its report hold the fields they held', async () => {
    const w = await tillWorld(app)
    const sale = String((await w.sell(2)).json.transaction._id)
    expect((await w.storno(sale)).status).toBe(200)
    const get = async (path: string) => Object.keys((await w.call('GET', `/trade/pos/session/${w.sessionId}/${path}`)).json).sort()
    const close = async () => Object.keys((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } }, 'close-of-today-0002')).json).sort()

    expect(await get('close-preview')).toEqual([
      'currency', 'deadDocuments', 'deadSales', 'expected', 'fiscalDevice', 'openSessionsOnWarehouse', 'report', 'unfinishedReceipts', 'unsentSales',
    ])
    expect(await get('report')).toEqual(['error', 'printedAt', 'report'])
    expect(await close()).toEqual(['fiscalStatus', 'report', 'session', 'zReportNumber'])
    expect(await close()).toEqual(['fiscalStatus', 'report', 'session', 'zReportNumber'])
    expect(await get('report')).toEqual(['error', 'printedAt', 'report'])
    expect(zs(w.sim!)).toBe(1)
  })

  it('with no device a close uses, nothing is told from it', async () => {
    const { w, s, sale } = await twoDevices()
    await s.storno(sale)
    const session = (await POSSession.findById(s.id).lean().exec())!
    expect(await otherDevicesOf(w.orgId, session, null)).toEqual({})
    expect((await otherDevicesOf(w.orgId, session, { deviceNumber: B })).otherDevices).toEqual(onA(true))
  })

  it('nor does one in a shop with no device, or whose device is off now', async () => {
    const none = await tillWorld(app, { device: false })
    expect((await none.sell(1)).status).toBe(200)
    const w = await tillWorld(app)
    expect((await w.sell(1)).status).toBe(200)
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: false } }).exec()
    for (const x of [none, w]) {
      const before = await x.call('GET', `/trade/pos/session/${x.sessionId}/close-preview`)
      expect([before.status, before.json.fiscalDevice, before.json.otherDevices]).toEqual([200, null, undefined])
      const closed = await x.call('POST', `/trade/pos/session/${x.sessionId}/close`, { counted: { cash: 112 } })
      expect([closed.status, closed.json.fiscalStatus, closed.json.otherDevices]).toEqual([200, 'skipped', undefined])
    }
  })
})

describe('the screens say it (#1646)', () => {
  type Words = { pos: { close: Record<string, string> } }
  const say = (words: unknown) => (key: string, params: Record<string, unknown> = {}) => {
    const text = (words as Words).pos.close[key.replace('pos.close.', '')]
    return Object.entries(params).reduce((out, [k, v]) => out.replaceAll(`{${k}}`, String(v)), text)
  }

  it('in four languages, naming each device that owes a Z and no other', () => {
    const devices = [{ name: 'Eltrade A3', deviceNumber: A, owesZ: true }, { name: 'Tremol', deviceNumber: 'ZK1', owesZ: false }, { name: 'ED777', owesZ: true }]
    const said = [en, bg, de, mk].map(words => otherDevicesOwing(say(words), devices))
    for (const lines of said) {
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain(`Eltrade A3 (${A})`)
      expect(lines[1]).toContain('ED777')
      expect(lines.join()).not.toMatch(/[{}]|undefined|Tremol/)
    }
    expect(new Set(said.map(lines => lines[0])).size).toBe(4)
    // With a session open on it, and out of use in LGR: words of their own, in each language, and never the page.
    const kinds = [{ ...devices[0] }, { ...devices[0], sessionOpen: true }, { ...devices[0], gone: true }, { ...devices[0], gone: true, sessionOpen: true }]
    for (const [words, page] of [[en, 'page'], [bg, 'страницата'], [de, 'Seite'], [mk, 'страницата']] as const) {
      const [plain, open, gone, both] = otherDevicesOwing(say(words), kinds)
      expect(new Set([plain, open, gone]).size).toBe(3)
      expect(both).toBe(gone)
      expect([plain, open, gone].map(line => line.includes(page))).toEqual([true, false, false])
      for (const line of [plain, open, gone]) expect(line).toContain(`Eltrade A3 (${A})`)
    }
    expect(otherDevicesOwing(say(en), undefined)).toEqual([])
  })

  it('the close dialog before and after the close, and the session\'s report on its page', () => {
    const pos = join(import.meta.dir, '../../../web/src/modules/invoicing/pos')
    const dialog = readFileSync(join(pos, 'components/CloseSessionDialog.vue'), 'utf8')
    expect(dialog).toContain('v-for="line in otherDevicesOwing(t, preview?.otherDevices)"')
    expect(dialog).toContain('v-for="line in otherDevicesOwing(t, result.otherDevices)"')
    expect(dialog.match(/otherDevices: data\.otherDevices/g)).toHaveLength(2)
    const page = readFileSync(join(pos, 'views/PosSessionsView.vue'), 'utf8')
    expect(page).toContain('v-for="line in otherDevicesOwing(t, reportOtherDevices)"')
    expect(page).toContain('reportOtherDevices.value = data.otherDevices')
  })
})
