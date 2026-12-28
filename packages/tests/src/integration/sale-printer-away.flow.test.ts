import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, FiscalDevice, Invoice, POSSession, Sequence } from 'db/models'
import { buildDailyDigest } from 'services/biz/digest/daily-digest.service'
import { localDayOf } from 'services/biz/local-day'
import { printedHere } from 'services/biz/cash-register/printer-away'
import { PRINTER_AWAY } from 'services/biz/cash-register/unsent-sale'
import { createApiApp } from '../../../api/src/api.js'
import { autoCloseDevice } from '../../../api/src/invoicing/lib/auto-close-device'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { allowSalesWithoutPrinter, createTestFiscalDevice, TEST_ORG_TIME_ZONE } from '../helpers/factories'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { sessionOf, until } from '../helpers/receipt-world'
import { dead, opens, print, printNoneByHand, printed, printedBefore, read } from '../helpers/unsent-world'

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

/** The gate off and the printer away, in a shop where LGR has printed before. */
async function away(): Promise<TillWorld> {
  const w = await tillWorld(app)
  await printedBefore(w)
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
    const digest: any = await buildDailyDigest(w.orgId, localDayOf(new Date(), TEST_ORG_TIME_ZONE))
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

    const both = await Promise.all([printNoneByHand(w, id), printNoneByHand(w, id)])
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
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'fiscal_device_not_connected' } })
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

  it('one whose request died before it was finished is finished by its key, printer back or not, and prints only once the question is answered', async () => {
    for (const back of [false, true]) {
      const w = await away()
      const id = await dead(w, { where: u => u?.$set?.['register.fiscal.state'] === 'failed' })
      if (back) reconnect(w)
      const again = await w.sell(1, {}, 'key-of-the-unsent-sale')
      expect(again).toMatchObject({ status: 200, json: { receiptCode: 'printer_away', receiptError: PRINTER_AWAY } })
      expect([String(again.json.transaction._id), opens(w)]).toEqual([id, 0])
      expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
      expect(await unsent(w)).toMatchObject([{ id, away: true }])
      reconnect(w)
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_by_hand_not_answered' } })
      expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
      expect([opens(w), printed(w)]).toEqual([1, 1])
      forgetDevices()
      await clearCollections()
    }
  }, 90_000)

  it('one that died prints from the list too, by a press that answers, and by none that does not', async () => {
    const w = await away()
    const id = await dead(w, { where: u => u?.$set?.['register.fiscal.state'] === 'failed' })
    reconnect(w)
    expect(await unsent(w)).toMatchObject([{ id, away: true }])
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_by_hand_not_answered' } })
    expect(opens(w)).toBe(0)
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect([opens(w), printed(w)]).toEqual([1, 1])
  }, 60_000)

  it('the question is asked again after a print that failed, and the answer stands on the trail', async () => {
    const w = await away()
    const id = await sold(w)
    reconnect(w)
    w.sim!.disconnected = true
    expect((await printNoneByHand(w, id)).json.printed).not.toBe(true)
    await FiscalDevice.updateMany({}, { $set: { status: 'online' } })
    // Another text stands on it now.
    expect((await read(id)).register.receiptError).not.toBe(PRINTER_AWAY)
    expect(await unsent(w)).toMatchObject([{ id, away: true }])
    expect((await row(w, id)).fiscal).toMatchObject({ notSent: true, printerAway: true })
    reconnect(w)
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_by_hand_not_answered' } })
    expect(opens(w)).toBe(0)
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    const entry = () => AuditLog.findOne({ entityId: new Invoice.base.Types.ObjectId(id), action: 'print_receipt' }).lean().exec() as Promise<any>
    await until(async () => !!(await entry()), 'the trail says that it was printed later')
    expect((await entry()).changes).toContainEqual(expect.objectContaining({ field: 'noReceiptByHand', newValue: 'yes' }))
  }, 90_000)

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
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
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
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    const { register } = await read(id)
    expect([register.isFiscal, register.fiscal.mode, register.fiscal.state, register.unp]).toEqual([false, 'text', 'printed', undefined])
  }, 60_000)
})

describe('what a person says of it, and what becomes of its device (#1712)', () => {
  const settle = (w: TillWorld, id: string, body: object) => w.call('POST', `/cash-register/documents/${id}/settle`, body)

  it('said to be printed by hand of the wrong sale, that is taken back: its storno goes as before, and it prints when asked', async () => {
    const w = await away()
    const [a, b] = [await sold(w, 'the-first-sale'), await sold(w, 'the-second-sale')]
    for (const id of [a, b]) {
      expect((await settle(w, id, { printed: true, byHand: true })).status).toBe(200)
      expect((await row(w, id)).fiscal).toMatchObject({ byHand: true, byHandBack: true })
      // A fiscal receipt is reversed on its device alone.
      expect(await w.storno(id)).toMatchObject({ status: 409, json: { code: 'storno_device_away' } })
      const { unp } = (await read(id)).register
      expect((await settle(w, id, { printed: false, byHandBack: true })).status).toBe(200)
      const { register } = await read(id)
      expect([register.fiscal.state, register.settled, register.unp, register.receiptError, register.fiscalReceiptNumber]).toEqual(['failed', undefined, unp, PRINTER_AWAY, undefined])
      expect(await AuditLog.countDocuments({ entityId: new Invoice.base.Types.ObjectId(id), action: 'by_hand_taken_back' })).toBe(1)
      expect(await settle(w, id, { printed: false, byHandBack: true })).toMatchObject({ status: 409, json: { code: 'by_hand_stands' } })
    }
    expect((await w.storno(a)).status).toBe(200)
    expect(await unsent(w)).toMatchObject([{ id: b, away: true }])
    const { unp } = (await read(b)).register
    reconnect(w)
    expect(await print(w, b)).toMatchObject({ status: 409, json: { code: 'receipt_by_hand_not_answered' } })
    expect(await printNoneByHand(w, b)).toMatchObject({ status: 200, json: { printed: true } })
    expect([opens(w), printed(w), (await read(b)).register.unp]).toEqual([1, 1, unp])
  }, 90_000)

  it('is not taken back once a storno stands on it, nor of a receipt LGR printed', async () => {
    const w = await away()
    const id = await sold(w)
    await settle(w, id, { printed: true, byHand: true })
    await Invoice.updateOne({ _id: id }, { $set: { 'register.stornoState': 'partial' } })
    expect(await settle(w, id, { printed: false, byHandBack: true })).toMatchObject({ status: 409, json: { code: 'by_hand_stands' } })
    reconnect(w)
    const own = String((await w.sell(1, {}, 'printed-by-lgr')).json.transaction._id)
    expect(await settle(w, own, { printed: false, byHandBack: true })).toMatchObject({ status: 409, json: { code: 'by_hand_stands' } })
    expect((await read(own)).register.fiscal.state).toBe('printed')
  }, 60_000)

  it('a device that replaces the broken one prints it, under its own number', async () => {
    const w = await away()
    const id = await sold(w)
    await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: false } })
    const next: any = await createTestFiscalDevice(w.org._id, w.warehouse._id, { name: 'New', deviceNumber: 'ED777777', manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
    ;(w.sim as any).serial = 'ED777777'
    reconnect({ deviceId: String(next._id), sim: w.sim })
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    const { register } = await read(id)
    expect(register.fiscalDeviceNumber).toBe('ED777777')
    expect(register.unp).toStartWith('ED777777-')
  }, 60_000)

  it('a device put out of use in the middle of a session does not leave its automatic close to a person', async () => {
    const w = await away()
    const id = await sold(w)
    await POSSession.updateOne({ _id: w.sessionId }, { $unset: { deviceFloat: 1 } })
    const look = async (): Promise<any> => autoCloseDevice(w.orgId, await POSSession.findById(w.sessionId).lean())
    expect((await look()).device.deviceNumber).toBe('ED123456')
    await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: false } })
    expect(await look()).toEqual({ device: null })
    // One that may have printed there is still a person's to close.
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.attemptedAt': new Date() } })
    expect(await look()).toEqual({ ambiguous: true })
  }, 60_000)

  it('cash on delivery is refused where the device that is away takes none, and nothing is written', async () => {
    const w = await away()
    await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { manufacturer: 'tremol' } })
    const before = await Invoice.countDocuments({ orgId: w.oid })
    expect(await w.sell(1, { method: 'cash_on_delivery' })).toMatchObject({ status: 422, json: { code: 'cod_not_supported' } })
    expect(await Invoice.countDocuments({ orgId: w.oid })).toBe(before)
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

describe('a warehouse where LGR never printed a fiscal receipt (#1712, the ruling of 2026-12-28)', () => {
  /** Everything a person or a report reads of `n` sales of a shop, its close and its digest, without what differs by the run. */
  async function dayOf(w: TillWorld, n: number) {
    const sales: any[] = []
    for (let i = 0; i < n; i++) sales.push(await w.sell(1))
    const docs = await Promise.all(sales.map(s => read(s.json.transaction._id)))
    const seen = await preview(w)
    const list = await unsent(w)
    const rows = await Promise.all(docs.map(d => row(w, String(d._id))))
    const failed = (await w.call('GET', '/cash-register/documents?fiscalState=failed')).json.rows
    const closed = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: seen.expected.cash } })
    const digest: any = await buildDailyDigest(w.orgId, localDayOf(new Date(), TEST_ORG_TIME_ZONE))
    return {
      answers: sales.map(s => [s.status, s.json.receiptCode, s.json.receiptError, s.json.transaction.fiscal]),
      registers: docs.map(({ register: g }) => [g.isFiscal, g.fiscal, g.fiscalDeviceNumber, g.unp, g.receiptError, g.printerAway]),
      close: [seen.unsentSales, seen.expected.cash, seen.report.counts, closed.status, closed.json.session.difference],
      list, rows: rows.map(x => x.fiscal), failed, digest: digest.receipts,
    }
  }

  it('sells as a shop with no device does: 9 sales, a close and a digest, with a device that was connected once', async () => {
    const w = await tillWorld(app)
    await allowSalesWithoutPrinter(w.oid)
    // Connected once, on one day, and never since.
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: true, status: 'offline', lastCommunicationAt: new Date(Date.now() - 15 * 86_400_000) } })
    forgetDevices()
    const day = await dayOf(w, 9)
    expect(day.answers).toEqual(Array(9).fill([200, undefined, undefined, { state: 'none' }]))
    expect(day.registers).toEqual(Array(9).fill([false, { state: 'none' }, undefined, undefined, undefined, undefined]))
    expect([day.list, day.failed, day.close.slice(3)]).toEqual([[], [], [200, 0]])
    expect(day.close[0] ?? []).toEqual([])
    await clearCollections()
    const bare = await tillWorld(app, { device: false })
    await allowSalesWithoutPrinter(bare.oid)
    expect(day).toEqual(await dayOf(bare, 9))
  }, 120_000)

  it('is told by a receipt LGR printed, whatever became of the device', async () => {
    const w = await tillWorld(app)
    const here = () => printedHere(w.orgId, w.warehouse._id)
    expect(await here()).toBe(false)
    const id = await printedBefore(w)
    expect(await here()).toBe(true)
    // Replaced, renumbered, moved away, gone; and one more beside it.
    for (const now of [{ isActive: false }, { deviceNumber: 'ED555555' }, { warehouseId: new Invoice.base.Types.ObjectId() }]) {
      await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: now })
      expect(await here()).toBe(true)
    }
    await FiscalDevice.deleteOne({ _id: w.deviceId })
    await createTestFiscalDevice(w.org._id, w.warehouse._id, { name: 'New', deviceNumber: 'ED777777', manufacturer: 'eltrade', connectionType: 'browser' } as any)
    expect(await here()).toBe(true)
    // Another warehouse: not by its org's receipts, but by those of a device that moved there.
    const other = new Invoice.base.Types.ObjectId()
    expect(await printedHere(w.orgId, other)).toBe(false)
    const moved: any = await createTestFiscalDevice(w.org._id, other as any, { name: 'Moved', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser' } as any)
    expect(await printedHere(w.orgId, other)).toBe(true)
    await FiscalDevice.deleteOne({ _id: moved._id })
    // Its session still open, so that it is read each time.
    await POSSession.updateMany({ orgId: w.oid }, { $set: { status: 'open' } })
    // A receipt a person printed by hand, a slip, and a print that failed are none of LGR's.
    for (const [is, was] of [
      [{ 'register.settled': { printed: true, byHand: true, receiptNumber: '12' } }, { 'register.settled': 1 }],
      [{ 'register.settled': { printed: true } }, { 'register.settled': 1 }],
      [{ 'register.fiscal.mode': 'text' }, {}],
      [{ 'register.fiscal.state': 'failed' }, {}],
    ] as const) {
      await Invoice.updateOne({ _id: id }, { $set: is })
      expect(await here()).toBe(false)
      await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.mode': 'fiscal', 'register.fiscal.state': 'printed' }, ...(Object.keys(was).length ? { $unset: was } : {}) })
      expect(await here()).toBe(true)
    }
  }, 60_000)

  it('reads by an index: at most what the warehouse itself sold', async () => {
    const w = await away()
    const doc: any = await Invoice.findOne({ type: 'cash_sale' }).lean()
    const plan: any = await Invoice.findOne({ orgId: w.oid, 'register.sessionId': { $in: [doc.register.sessionId] } }).sort({ 'register.sessionId': -1 }).explain('queryPlanner')
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('register.sessionId_1')
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).not.toMatch(/COLLSCAN|"SORT"/)
    expect(await Sequence.countDocuments({ orgId: w.oid, prefix: /^UNP-/ })).toBe(1)
    expect(await POSSession.countDocuments({ orgId: w.oid })).toBe(2)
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
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect([opens(w), printed(w)]).toEqual([1, 1])
  }, 60_000)

  it('that asked for none is owed none', async () => {
    const w = await away()
    expect((await w.cashierBackOfficeSale(1)).status).toBe(200)
    expect(await unsent(w)).toEqual([])
  }, 60_000)
})
