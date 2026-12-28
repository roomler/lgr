import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, FiscalDevice, Invoice } from 'db/models'
import { buildDailyDigest } from 'services/biz/digest/daily-digest.service'
import { localDayOf } from 'services/biz/local-day'
import { PRINTER_AWAY } from 'services/biz/cash-register/unsent-sale'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { allowSalesWithoutPrinter, createTestFiscalDevice } from '../helpers/factories'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { sessionOf, until } from '../helpers/receipt-world'
import { dead, opens, print, printed, read } from '../helpers/unsent-world'

/**
 * #1712: an org that sells without its printer (the gate off) and has one. A sale made while it is away is named, for the
 * cashier and the admin, and printed once, when a person asks. ⚠ Nothing prints it by itself, and a shop with no printer
 * sees nothing of this.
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

const row = async (w: TillWorld, id: string) => (await w.call('GET', `/cash-register/documents/${id}`)).json.row
const unsent = async (w: TillWorld) => (await w.call('GET', '/trade/pos/session?unsent=true')).json.unsentSales
const preview = async (w: TillWorld) => (await w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`)).json

/** The gate off and the printer away. */
async function away(): Promise<TillWorld> {
  const w = await tillWorld(app)
  await allowSalesWithoutPrinter(w.oid)
  forgetDevices()
  return w
}
async function sold(w: TillWorld, key?: string): Promise<string> {
  const r = await w.sell(1, {}, key)
  expect(r.status).toBe(200)
  return String(r.json.transaction._id)
}

describe('a sale made while the printer is away, where that is allowed (#1712)', () => {
  it('is booked, and says that it has no receipt', async () => {
    const w = await away()
    const r = await w.sell(1)
    expect(r).toMatchObject({ status: 200, json: { receiptCode: 'printer_away', receiptError: PRINTER_AWAY, transaction: { fiscal: { state: 'failed' } } } })
    const sale = await read(r.json.transaction._id)
    expect(sale.completedAt).toBeTruthy()
    expect(sale.register).toMatchObject({ isFiscal: true, fiscalDeviceNumber: 'ED123456', fiscal: { state: 'failed', mode: 'fiscal' } })
    // No УНП of a receipt that is not there.
    expect([sale.register.unp, sale.register.fiscal.attemptedAt]).toEqual([undefined, undefined])
    expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
    expect((await w.stock()).quantity).toBe(9)
  }, 60_000)

  it('is named at the till, in the close, in the journal and in the digest', async () => {
    const w = await away()
    const id = await sold(w)
    expect(await unsent(w)).toMatchObject([{ id, total: 12, away: true }])
    expect((await preview(w)).unsentSales).toMatchObject([{ id, away: true }])
    expect((await row(w, id)).fiscal).toMatchObject({ notSent: true, printerAway: true, failedReceipt: true, printableBy: String(w.user._id) })
    const failed = (await w.call('GET', '/cash-register/documents?fiscalState=failed')).json.rows
    expect(failed.map((r: any) => r.id)).toEqual([id])
    const digest: any = await buildDailyDigest(w.orgId, localDayOf(new Date()))
    expect(digest.receipts.rows.map((r: any) => r.id)).toEqual([id])
  }, 60_000)

  it('is not printed by itself once the printer is back, and prints once when a person asks', async () => {
    const w = await away()
    const id = await sold(w)
    reconnect(w)
    // What a till does next: it looks at its sessions, at the close, and sells.
    await unsent(w)
    await preview(w)
    expect((await w.sell(1, {}, 'the-next-sale')).json.receiptError).toBeUndefined()
    expect([opens(w), printed(w)]).toEqual([1, 1])
    expect((await read(id)).register.fiscal.state).toBe('failed')

    const both = await Promise.all([print(w, id), print(w, id)])
    expect(both.map(r => r.status).every(s => s === 200 || s === 409)).toBe(true)
    expect([opens(w), printed(w)]).toEqual([2, 2])
    const sale = await read(id)
    expect(sale.register.unp).toMatch(/^ED123456-0001-\d{7}$/)
    expect([sale.register.fiscal.state, sale.register.receiptError]).toEqual(['printed', undefined])
    expect(await sessionOf(w)).toMatchObject({ totalCash: 24, transactionCount: 2 })
    // Recorded as printed later, by whom.
    const entry = () => AuditLog.findOne({ entityId: new Invoice.base.Types.ObjectId(id), action: 'print_receipt' }).lean().exec()
    await until(async () => !!(await entry()), 'the trail says that it was printed later')
    expect(await unsent(w)).toEqual([])
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_waiting' } })
    expect(opens(w)).toBe(2)
  }, 60_000)

  it('with the printer still away the press says so, and the sale stays named', async () => {
    const w = await away()
    const id = await sold(w)
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'fiscal_device_not_connected' } })
    expect(await unsent(w)).toMatchObject([{ id, away: true }])
  }, 60_000)

  it('its key asked again answers the same sale and prints nothing, with the printer back too', async () => {
    const w = await away()
    const id = await sold(w, 'the-same-key')
    reconnect(w)
    const again = await w.sell(1, {}, 'the-same-key')
    expect(again).toMatchObject({ status: 200, json: { receiptCode: 'printer_away' } })
    expect(String(again.json.transaction._id)).toBe(id)
    expect(opens(w)).toBe(0)
    expect(await sessionOf(w)).toMatchObject({ transactionCount: 1 })
  }, 60_000)

  it('one whose request died before it was finished prints by the same press, once', async () => {
    const w = await away()
    const id = await dead(w, { where: u => u?.$set?.['register.fiscal.state'] === 'failed' })
    reconnect(w)
    const again = await w.sell(1, {}, 'key-of-the-unsent-sale')
    expect(String(again.json.transaction._id)).toBe(id)
    expect([again.json.receiptError, opens(w), printed(w)]).toEqual([undefined, 1, 1])
    expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
  }, 60_000)

  it('said to be printed by hand on the device, it is not printed by LGR', async () => {
    const w = await away()
    const id = await sold(w)
    expect((await w.call('POST', `/cash-register/documents/${id}/settle`, { printed: true, byHand: true })).status).toBe(200)
    reconnect(w)
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_by_hand', why: 'already' } })
    expect([opens(w), await unsent(w)]).toEqual([0, []])
  }, 60_000)

  it('is reversed with nothing on the device, for nothing of it is there', async () => {
    const w = await away()
    const id = await sold(w)
    reconnect(w)
    expect((await w.storno(id)).status).toBe(200)
    expect([opens(w), await unsent(w)]).toEqual([0, []])
    expect((await w.stock()).quantity).toBe(10)
  }, 60_000)

  it('a warehouse with two devices names neither, and the one that is back prints it under its own number', async () => {
    const w = await away()
    await createTestFiscalDevice(w.org._id, w.warehouse._id, { name: 'The other', deviceNumber: 'ED999999', manufacturer: 'eltrade', connectionType: 'browser' } as any)
    const id = await sold(w)
    expect((await read(id)).register.fiscalDeviceNumber).toBeUndefined()
    expect(await unsent(w)).toMatchObject([{ id, away: true }])
    reconnect(w)
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    const sale = await read(id)
    expect(sale.register).toMatchObject({ fiscalDeviceNumber: 'ED123456', fiscal: { state: 'printed' } })
    expect(sale.register.unp).toStartWith('ED123456-')
    expect(opens(w)).toBe(1)
  }, 60_000)

  it('on a device that is not fiscalized it prints as a slip, with no УНП', async () => {
    const w = await away()
    const id = await sold(w)
    w.sim!.unfiscalizedUnit = true
    reconnect(w)
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    const { register } = await read(id)
    expect([register.isFiscal, register.fiscal.mode, register.fiscal.state, register.unp]).toEqual([false, 'text', 'printed', undefined])
  }, 60_000)
})

describe('who sees nothing of it (#1712)', () => {
  const prints = async (w: TillWorld) => {
    const r = await w.sell(1)
    expect(r.status).toBe(200)
    expect([r.json.receiptError, r.json.receiptCode]).toEqual([undefined, undefined])
    return (await read(r.json.transaction._id)).register
  }

  it('a shop with no printer', async () => {
    const w = await tillWorld(app, { device: false })
    expect(await prints(w)).toMatchObject({ isFiscal: false, fiscal: { state: 'none' } })
    expect(await unsent(w)).toEqual([])
  }, 60_000)

  it('one whose only printer was put out of use, or stands in another warehouse', async () => {
    const w = await away()
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: false } })
    expect(await prints(w)).toMatchObject({ isFiscal: false, fiscal: { state: 'none' } })
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: true, warehouseId: new Invoice.base.Types.ObjectId() } })
    expect(await prints(w)).toMatchObject({ isFiscal: false, fiscal: { state: 'none' } })
    expect(await unsent(w)).toEqual([])
  }, 60_000)

  it('one with the setting on: refused, and nothing is written', async () => {
    const w = await tillWorld(app)
    forgetDevices()
    expect(await w.sell(1)).toMatchObject({ status: 409, json: { code: 'fiscal_device_not_connected' } })
    expect(await Invoice.countDocuments({ orgId: w.oid })).toBe(0)
  }, 60_000)
})

describe('a back-office sale that joins the drawer (#1712)', () => {
  it('that asked for its receipt is owed it', async () => {
    const w = await away()
    const r = await w.cashierBackOfficeSale(1, { receipt: 'fiscal' })
    expect(r.status).toBe(200)
    const [{ id, away: asked }] = await unsent(w)
    expect(asked).toBe(true)
    reconnect(w)
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect([opens(w), printed(w)]).toEqual([1, 1])
  }, 60_000)

  it('that asked for none is owed none', async () => {
    const w = await away()
    expect((await w.cashierBackOfficeSale(1)).status).toBe(200)
    expect(await unsent(w)).toEqual([])
  }, 60_000)
})
