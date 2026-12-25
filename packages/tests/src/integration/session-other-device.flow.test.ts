import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import type { Elysia } from 'elysia'
import { AuditLog, FiscalDevice, Invoice, POSSession } from 'db/models'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { fiscalDeviceController } from 'api/src/controllers/fiscal-device.controller'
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
beforeAll(async () => { await setupTestDB(); app = tillApp().use(fiscalDeviceController) as unknown as Elysia }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const id of second.splice(0)) unregisterPrinter(id)
  forgetDevices()
  await clearCollections()
}, 30_000)

const zs = (sim: EltradeSimulator) => sim.executed.filter(c => c.cmd === Z).length
const onA = (owesZ: boolean) => [{ name: 'Eltrade A3', deviceNumber: A, owesZ }]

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
    expect((await s.report()).otherDevices).toEqual([{ name: A, owesZ: true }])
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
