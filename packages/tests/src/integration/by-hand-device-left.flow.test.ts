import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { FiscalDevice, Invoice, Sequence } from 'db/models'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { allowSalesWithoutPrinter, createTestFiscalDevice, createTestWarehouse } from '../helpers/factories'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { printNoneByHand, printed, printedBefore, read } from '../helpers/unsent-world'

/**
 * #1751: a receipt printed by hand on a device that was put out of use or moved to another warehouse before somebody said so. Only of a shop
 * that sells without its printer. The page offers every device that may have printed it, and says of each where it is now.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

let app: any
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const OLD = 'ED123456'
const NEW = 'ED777777'
const idOf = (r: any) => String(r.json?.transaction?._id)
const settle = (w: TillWorld, id: string, body: object) => w.call('POST', `/cash-register/documents/${id}/settle`, body)
const byHand = (w: TillWorld, id: string, more: object = {}) => settle(w, id, { printed: true, byHand: true, ...more })
const fiscal = async (w: TillWorld, id: string) => (await w.call('GET', `/cash-register/documents/${id}`)).json.row.fiscal
const offered = async (w: TillWorld, id: string) => (await fiscal(w, id)).slipDevices
const edit = async (w: TillWorld, deviceId: string, body: object) => expect((await w.call('PUT', `/fiscal/device/${deviceId}`, body)).status).toBe(200)
const unps = async (w: TillWorld) => Object.fromEntries((await Sequence.find({ orgId: w.oid, prefix: /^UNP-/ }).lean() as any[]).map(s => [s.prefix, s.lastNumber]))
const device = async (w: TillWorld, name: string, deviceNumber: string, warehouse: any = w.warehouse) =>
  String((await createTestFiscalDevice(w.org._id, warehouse._id, { name, deviceNumber, manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any))._id)

async function away(): Promise<TillWorld> {
  const w = await tillWorld(app, { stock: 50 })
  await printedBefore(w)
  await allowSalesWithoutPrinter(w.oid)
  forgetDevices()
  return w
}
async function sold(w: TillWorld): Promise<string> {
  const r = await w.sell(1)
  expect(r).toMatchObject({ status: 200, json: { receiptCode: 'printer_away' } })
  return idOf(r)
}

describe('a sale made with the printer away, in a warehouse with two devices (#1751)', () => {
  it('one put out of use since is offered beside the other, and says so; it takes the mark and its УНП', async () => {
    const w = await away()
    await device(w, 'New', NEW)
    const id = await sold(w)
    expect((await read(id)).register.fiscalDeviceNumber).toBeUndefined()
    expect(await offered(w, id)).toEqual([{ number: OLD, name: 'Eltrade A3' }, { number: NEW, name: 'New' }])
    await edit(w, w.deviceId, { isActive: false })
    // Those in use first, and since when the other is not.
    expect(await offered(w, id)).toEqual([{ number: NEW, name: 'New' }, { number: OLD, name: 'Eltrade A3', inactive: true, since: expect.any(String) }])
    // Put out of use before this version wrote when: still the one that left, so no other warehouse's is offered.
    const other: any = await createTestWarehouse(w.oid, { name: 'Second', code: 'W2' } as any)
    await device(w, 'Not of here', 'ED000009', other)
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $unset: { deactivatedAt: 1 } })
    expect(await offered(w, id)).toEqual([{ number: NEW, name: 'New' }, { number: OLD, name: 'Eltrade A3', inactive: true }])
    const before = await unps(w)
    expect(await byHand(w, id)).toMatchObject({ status: 422, json: { code: 'by_hand_which_device', deviceNumbers: [NEW, OLD] } })
    expect(await unps(w)).toEqual(before)
    expect((await byHand(w, id, { deviceNumber: OLD })).status).toBe(200)
    expect((await read(id)).register).toMatchObject({ fiscalDeviceNumber: OLD, unp: expect.stringMatching(new RegExp(`^${OLD}-`)), fiscal: { state: 'printed' } })
    expect((await unps(w))[`UNP-${NEW}`]).toBe(before[`UNP-${NEW}`])
  }, 60_000)

  it('one moved to another warehouse since is offered, and says where it is now', async () => {
    const w = await away()
    await device(w, 'New', NEW)
    const id = await sold(w)
    const other: any = await createTestWarehouse(w.oid, { name: 'Second', code: 'W2' } as any)
    await device(w, 'Not of here', 'ED000009', other)
    await edit(w, w.deviceId, { warehouseId: String(other._id) })
    expect(await offered(w, id)).toEqual([{ number: NEW, name: 'New' }, { number: OLD, name: 'Eltrade A3', nowIn: 'Second' }])
    // One that never stood here is refused as before.
    expect(await byHand(w, id, { deviceNumber: 'ED000009' })).toMatchObject({ status: 422, json: { code: 'by_hand_which_device' } })
    // And both at once.
    await edit(w, w.deviceId, { isActive: false })
    expect((await offered(w, id))[1]).toEqual({ number: OLD, name: 'Eltrade A3', nowIn: 'Second', inactive: true, since: expect.any(String) })
    expect((await byHand(w, id, { deviceNumber: OLD })).status).toBe(200)
    expect((await read(id)).register.unp).toStartWith(`${OLD}-`)
  }, 60_000)

  it('one that left with nothing on record of it: the others of the organization are offered, never the wrong one alone', async () => {
    const w = await away()
    await device(w, 'New', NEW)
    const id = await sold(w)
    const other: any = await createTestWarehouse(w.oid, { name: 'Second', code: 'W2' } as any)
    // As a move before this version left it: only the warehouse it is in now.
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { warehouseId: other._id } })
    expect(await offered(w, id)).toEqual([{ number: NEW, name: 'New' }, { number: OLD, name: 'Eltrade A3', nowIn: 'Second' }])
    // Its row gone altogether: the one that is left is asked about all the same, and is not taken for it.
    await FiscalDevice.deleteOne({ _id: w.deviceId })
    expect(await offered(w, id)).toEqual([{ number: NEW, name: 'New' }])
    expect(await byHand(w, id)).toMatchObject({ status: 422, json: { code: 'by_hand_which_device', deviceNumbers: [NEW] } })
    expect((await read(id)).register).toMatchObject({ fiscal: { state: 'failed' } })
    expect((await byHand(w, id, { deviceNumber: NEW })).status).toBe(200)
  }, 60_000)

  it('one moved away before the sale, and one that came since, are told apart', async () => {
    const w = await away()
    const second = await device(w, 'New', NEW)
    const third = await device(w, 'Third', 'ED888888')
    const other: any = await createTestWarehouse(w.oid, { name: 'Second', code: 'W2' } as any)
    const comes = await device(w, 'Comes', 'ED999999', other)
    await edit(w, third, { warehouseId: String(other._id) })
    const id = await sold(w)
    expect((await offered(w, id)).map((d: any) => d.number)).toEqual([OLD, NEW])
    await edit(w, comes, { warehouseId: String(w.warehouse._id) })
    await edit(w, second, { isActive: false })
    expect((await offered(w, id)).map((d: any) => [d.number, !!d.inactive])).toEqual([[OLD, false], ['ED999999', false], [NEW, true]])
  }, 60_000)

  it('one that came since the sale is not taken for the one that left with nothing on record', async () => {
    const w = await away()
    await device(w, 'New', NEW)
    const id = await sold(w)
    const other: any = await createTestWarehouse(w.oid, { name: 'Second', code: 'W2' } as any)
    const comes = await device(w, 'Comes', 'ED999999', other)
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { warehouseId: other._id } })
    await edit(w, comes, { warehouseId: String(w.warehouse._id) })
    expect((await offered(w, id)).map((d: any) => [d.number, d.nowIn])).toEqual([[NEW, undefined], ['ED999999', undefined], [OLD, 'Second']])
  }, 60_000)

  it('one put out of use before the sale is offered too, for a shop may print by hand on just that one', async () => {
    const w = await away()
    await device(w, 'New', NEW)
    const old = await device(w, 'Old', 'ED555555')
    await edit(w, old, { isActive: false })
    const id = await sold(w)
    expect((await offered(w, id)).map((d: any) => [d.number, !!d.inactive])).toEqual([[OLD, false], [NEW, false], ['ED555555', true]])
  }, 60_000)
})

describe('a sale that names its one device (#1751)', () => {
  it('is asked nothing about one put out of use long before it, and says of its own that it is out of use', async () => {
    const w = await away()
    const old = await device(w, 'Of before', NEW)
    await edit(w, old, { isActive: false })
    const [a, b] = [await sold(w), await sold(w)]
    expect((await read(a)).register.fiscalDeviceNumber).toBe(OLD)
    expect(await offered(w, a)).toEqual([{ number: OLD, name: 'Eltrade A3' }])
    expect((await byHand(w, a)).status).toBe(200)
    // In use again, it is one of two: the person says which.
    await edit(w, old, { isActive: true })
    expect(((await FiscalDevice.findById(old).lean()) as any).deactivatedAt).toBeFalsy()
    await edit(w, w.deviceId, { isActive: false })
    expect(await offered(w, b)).toEqual([{ number: NEW, name: 'Of before' }, { number: OLD, name: 'Eltrade A3', inactive: true, since: expect.any(String) }])
    // And out of use once more, it may still have printed it meanwhile.
    await edit(w, old, { isActive: false })
    expect((await offered(w, b)).map((d: any) => [d.number, d.inactive])).toEqual([[OLD, true], [NEW, true]])
  }, 60_000)

  it('marked, its device replaced, the mark taken back: the page says whose number it carries and where that device is', async () => {
    const w = await away()
    const id = await sold(w)
    expect((await byHand(w, id)).status).toBe(200)
    expect((await settle(w, id, { printed: false, byHandBack: true })).status).toBe(200)
    // While it stands here there is nothing to say.
    expect((await fiscal(w, id)).numberOf).toBeUndefined()
    await edit(w, w.deviceId, { isActive: false })
    const next = await device(w, 'New', NEW)
    expect((await fiscal(w, id)).numberOf).toEqual({ number: OLD, name: 'Eltrade A3', inactive: true, since: expect.any(String) })
    // Nothing else changed: it prints on no other, and takes the mark of no other.
    ;(w.sim as any).serial = NEW
    reconnect({ deviceId: next, sim: w.sim } as any)
    expect((await printNoneByHand(w, id)).status).toBe(409)
    expect((await byHand(w, id, { deviceNumber: NEW })).status).toBe(422)
    expect(printed(w)).toBe(0)
    // What the page says to do: its storno goes through and prints nothing, and the sale made again prints here.
    expect((await w.storno(id)).status).toBe(200)
    expect(printed(w)).toBe(0)
    expect((await Invoice.findOne({ orgId: w.oid, type: 'cash_storno' }).lean() as any).register.fiscal.state).not.toBe('printed')
    const again = await w.sell(1)
    expect([again.status, printed(w)]).toEqual([200, 1])
    expect((await read(idOf(again))).register.unp).toStartWith(`${NEW}-`)
    // Reversed, it says nothing more.
    expect((await fiscal(w, id)).numberOf).toBeUndefined()
  }, 60_000)
})
