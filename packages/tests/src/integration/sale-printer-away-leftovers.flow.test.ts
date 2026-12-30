import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, FiscalDevice, Invoice, Sequence, StockMovement } from 'db/models'
import { BULGARIAN_TIME_ZONE, localDayOf } from 'services/biz/local-day'
import { printedHere } from 'services/biz/cash-register/printer-away'
import { deviceFromSettledDocument } from 'fiscal/fiscal-route'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { allowSalesWithoutPrinter, createTestFiscalDevice, createTestStockLevel, createTestWarehouse } from '../helpers/factories'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { until } from '../helpers/receipt-world'
import { failed, printNoneByHand, printed, printedBefore, read } from '../helpers/unsent-world'

/**
 * #1742: what the second review of #1712 left. All of a shop that sells without its printer, where LGR has printed before.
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

const NEW = 'ED777777'
const oid = (id: string) => new Invoice.base.Types.ObjectId(id)
const idOf = (r: any) => String(r.json?.transaction?._id ?? r.json?.invoice?._id ?? r.json?.invoice?.id)
const settle = (w: TillWorld, id: string, body: object) => w.call('POST', `/cash-register/documents/${id}/settle`, body)
const byHand = (w: TillWorld, id: string, more: object = {}) => settle(w, id, { printed: true, byHand: true, ...more })
const row = async (w: TillWorld, id: string) => (await w.call('GET', `/cash-register/documents/${id}`)).json.row
const unsent = async (w: TillWorld) => (await w.call('GET', '/trade/pos/session?unsent=true')).json.unsentSales
const slipNow = () => `${localDayOf(new Date(), BULGARIAN_TIME_ZONE)}T${new Intl.DateTimeFormat('en-GB', { timeZone: BULGARIAN_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())}`
const counters = async (w: TillWorld) => Object.fromEntries((await Sequence.find({ orgId: w.oid, prefix: /^UNP-/ }).lean() as any[]).map(s => [s.prefix, s.lastNumber]))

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
const oneMore = (w: TillWorld): Promise<any> => createTestFiscalDevice(w.org._id, w.warehouse._id, { name: 'New', deviceNumber: NEW, manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
/** The old device out of use and another in its place, which the simulator plays from here on. */
async function replaced(w: TillWorld): Promise<{ deviceId: string; sim: TillWorld['sim'] }> {
  await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: false } })
  const next = await oneMore(w)
  ;(w.sim as any).serial = NEW
  return { deviceId: String(next._id), sim: w.sim }
}

describe('a sale from the office, with the printer away (#1742)', () => {
  it('by bank transfer is owed no receipt, for no device prints one of it', async () => {
    const w = await away()
    const before = await counters(w)
    const r = await w.cashierBackOfficeSale(1, { receipt: 'fiscal', paymentMethod: 'bank_transfer' })
    expect(r.status).toBe(200)
    expect((await read(idOf(r))).register).toMatchObject({ isFiscal: false, fiscal: { state: 'none' } })
    expect(await unsent(w)).toEqual([])
    expect(await counters(w)).toEqual(before)
    // In cash it is owed one, as before.
    expect((await read(idOf(await w.cashierBackOfficeSale(1, { receipt: 'fiscal' })))).register).toMatchObject({ isFiscal: true, printerAway: true, fiscal: { state: 'failed' } })
  }, 60_000)

  it('by cash on delivery on a device that takes none is refused in words, and its transfer goes with it', async () => {
    const w = await away()
    await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { manufacturer: 'tremol' } })
    const other = await createTestWarehouse(w.oid, { name: 'Second', code: 'W2' } as any)
    await createTestStockLevel(w.oid, w.product._id, other._id, { quantity: 9, availableQuantity: 9, avgCost: 4 } as any)
    const asked: any = await StockMovement.create({
      orgId: w.oid, movementNumber: 'SM-2026-90001', type: 'transfer', status: 'draft', date: new Date(), fromWarehouseId: other._id, toWarehouseId: w.warehouse._id,
      createdBy: w.user._id, lines: [{ productId: w.product._id, quantity: 1, unitCost: 4, totalCost: 4 }],
    } as any)
    const docs = await Invoice.countDocuments({ orgId: w.oid })
    const r = await w.cashierBackOfficeSale(1, { receipt: 'fiscal', paymentMethod: 'cash_on_delivery', pendingTransferIds: [String(asked._id)] })
    expect(r).toMatchObject({ status: 422, json: { code: 'cod_not_supported', message: expect.any(String) } })
    expect(await Invoice.countDocuments({ orgId: w.oid })).toBe(docs)
    expect(((await StockMovement.findById(asked._id).lean()) as any).status).toBe('cancelled')
  }, 60_000)
})

describe('which device a receipt was printed on by hand (#1742)', () => {
  it('the device was replaced: the person says which, and its УНП and storno are that one\'s', async () => {
    const w = await away()
    const id = await sold(w)
    const now = await replaced(w)
    expect((await row(w, id)).fiscal.slipDevices).toEqual([{ number: NEW, name: 'New' }, { number: 'ED123456', name: 'Eltrade A3', inactive: true }])
    const before = await counters(w)
    // Not said, or one that is none of this shop's: nothing is written, and no number is drawn.
    for (const more of [{}, { deviceNumber: 'ED000000' }]) {
      expect(await byHand(w, id, more)).toMatchObject({ status: 422, json: { code: 'by_hand_which_device', deviceNumbers: [NEW, 'ED123456'] } })
    }
    expect([(await read(id)).register.fiscal.state, await counters(w)]).toEqual(['failed', before])

    reconnect(now)
    const slip = String(w.sim!.lastDocNumber || 1)
    expect((await byHand(w, id, { deviceNumber: NEW, receiptNumber: slip, printedAt: slipNow(), confirmNumber: true })).status).toBe(200)
    const { register } = await read(id)
    expect(register).toMatchObject({ fiscalDeviceNumber: NEW, fiscalReceiptNumber: slip, fiscal: { state: 'printed' } })
    expect(register.unp).toStartWith(`${NEW}-`)
    expect((await counters(w))['UNP-ED123456']).toBe(before['UNP-ED123456'])
    const entry = () => AuditLog.findOne({ entityId: oid(id), action: 'receipt_by_hand' }).lean().exec() as Promise<any>
    await until(async () => !!(await entry()), 'the trail says that it was printed by hand')
    expect((await entry()).changes).toContainEqual(expect.objectContaining({ field: 'fiscalDeviceNumber', oldValue: 'ED123456', newValue: NEW }))
    // Its storno prints there.
    expect((await w.storno(id)).status).toBe(200)
    expect(printed(w)).toBe(1)
    expect((await Invoice.findOne({ orgId: w.oid, type: 'cash_storno' }).lean() as any).register.fiscalDeviceNumber).toBe(NEW)
  }, 60_000)

  it('printed on the old one before it was replaced: that is said too', async () => {
    const w = await away()
    const id = await sold(w)
    await replaced(w)
    expect((await byHand(w, id, { deviceNumber: 'ED123456' })).status).toBe(200)
    expect((await read(id)).register.unp).toStartWith('ED123456-')
    // And of one that is no more in LGR at all.
    const later = await (async () => { forgetDevices(); await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: false } }); await FiscalDevice.updateOne({ orgId: w.oid, deviceNumber: 'ED123456' }, { $set: { isActive: true } }); return sold(w) })()
    await FiscalDevice.deleteOne({ orgId: w.oid, deviceNumber: 'ED123456' })
    await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: true } })
    expect((await row(w, later)).fiscal.slipDevices).toEqual([{ number: 'ED123456', missing: true }, { number: NEW, name: 'New' }])
    expect((await byHand(w, later)).status).toBe(422)
  }, 60_000)

  it('the mark runs where the device it names is held, and any other answer where the sale\'s own is', async () => {
    const w = await away()
    const id = await sold(w)
    const next = await oneMore(w)
    const goesTo = async (body: object) => ((await deviceFromSettledDocument({ params: { orgId: w.orgId, id }, body } as any)) as any)?.deviceId
    expect(await goesTo({ printed: true, byHand: true, deviceNumber: NEW })).toBe(String(next._id))
    expect(await goesTo({ printed: true, byHand: true })).toBe(w.deviceId)
    expect(await goesTo({ printed: true, deviceNumber: NEW })).toBe(w.deviceId)
  }, 60_000)

  it('two devices in the warehouse: the one the person says, and its storno waits for that one', async () => {
    const w = await away()
    await oneMore(w)
    const id = await sold(w)
    expect((await read(id)).register.fiscalDeviceNumber).toBeUndefined()
    expect(await byHand(w, id)).toMatchObject({ status: 422, json: { code: 'by_hand_which_device' } })
    expect((await byHand(w, id, { deviceNumber: NEW })).status).toBe(200)
    const { register } = await read(id)
    expect([register.fiscalDeviceNumber, register.unp.slice(0, 9)]).toEqual([NEW, `${NEW}-`])
    expect((await row(w, id)).fiscal.slipDevices).toBeUndefined()
    // The other one is here, and it is not asked to print the storno.
    reconnect(w)
    expect(await w.storno(id)).toMatchObject({ status: 409, json: { code: 'storno_device_away', deviceNumbers: [NEW] } })
  }, 60_000)

  it('its number is held against the device that is said, not against the sale\'s own', async () => {
    const w = await away()
    const id = await sold(w)
    const now = await replaced(w)
    reconnect(now)
    const last = w.sim!.lastDocNumber
    expect(await byHand(w, id, { deviceNumber: NEW, receiptNumber: String(last + 50), printedAt: slipNow() })).toMatchObject({ status: 422, json: { code: 'receipt_number_off_device', last } })
    expect((await read(id)).register).toMatchObject({ fiscalDeviceNumber: 'ED123456', fiscal: { state: 'failed' } })
  }, 60_000)

  it('one device alone is not asked about, and a sale whose number is drawn keeps its device', async () => {
    const w = await away()
    const [a, b] = [await sold(w), await sold(w)]
    expect((await row(w, a)).fiscal.slipDevices).toEqual([{ number: 'ED123456', name: 'Eltrade A3' }])
    expect((await byHand(w, a)).status).toBe(200)
    expect((await settle(w, a, { printed: false, byHandBack: true })).status).toBe(200)
    await oneMore(w)
    expect((await row(w, a)).fiscal.slipDevices).toBeUndefined()
    expect(await byHand(w, a, { deviceNumber: NEW })).toMatchObject({ status: 422, json: { code: 'by_hand_which_device', deviceNumbers: ['ED123456'] } })
    expect((await byHand(w, a)).status).toBe(200)
    expect((await read(a)).register.fiscalDeviceNumber).toBe('ED123456')
    // One with no number yet is asked about: the other device stands there now.
    expect((await byHand(w, b)).status).toBe(422)
  }, 60_000)

  it('a sale of a shop that prints is asked nothing, with two devices there', async () => {
    const w = await tillWorld(app)
    await oneMore(w)
    const id = await failed(w)
    // Its turn on the device never came, so its number is not drawn: that alone is no reason to ask.
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.unp': 1 } })
    expect((await row(w, id)).fiscal).toMatchObject({ failedReceipt: true })
    expect((await row(w, id)).fiscal.slipDevices).toBeUndefined()
    expect((await byHand(w, id)).status).toBe(200)
    expect((await read(id)).register.fiscalDeviceNumber).toBe('ED123456')
    expect((await read(id)).register.unp).toStartWith('ED123456-')
  }, 60_000)

  it('printed by LGR on another device while the person answers: what they said is not written over it', async () => {
    const w = await away()
    await oneMore(w)
    const id = await sold(w)
    const real = Invoice.findOneAndUpdate
    let done = false
    ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
      if (done || !u?.$set?.['register.settled']?.byHand) return (real as any).call(Invoice, f, u, ...rest)
      done = true
      const chain: any = { lean: () => chain, exec: async () => {
        // A print that drew its number on the first device and was refused before anything was sent.
        await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscalDeviceNumber': 'ED123456', 'register.unp': 'ED123456-0001-0000099' } })
        return (real as any).call(Invoice, f, u, ...rest).lean().exec()
      } }
      return chain
    }
    try { expect(await byHand(w, id, { deviceNumber: NEW })).toMatchObject({ status: 409, json: { code: 'receipt_not_by_hand' } }) } finally { (Invoice as any).findOneAndUpdate = real }
    expect(done).toBe(true)
    expect((await read(id)).register).toMatchObject({ fiscalDeviceNumber: 'ED123456', unp: 'ED123456-0001-0000099', fiscal: { state: 'failed' } })
  }, 60_000)
})

describe('whether LGR printed here, of a receipt settled after its session closed (#1742)', () => {
  it('is read again: the next sale is owed its receipt', async () => {
    const w = await away()
    const first: any = await Invoice.findOne({ orgId: w.oid, type: 'cash_sale' }).lean()
    await Invoice.updateOne({ _id: first._id }, {
      $set: { 'register.fiscal.state': 'unknown', 'register.fiscal.attemptedAt': new Date() }, $unset: { 'register.fiscalReceiptNumber': 1, 'register.fiscal.receiptNo': 1 },
    })
    expect(await printedHere(w.orgId, w.warehouse._id)).toBe(false)
    expect(idOf(await w.sell(1)).length).toBe(24)
    expect(await unsent(w)).toEqual([])
    await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: false } }) // the word stands with no device to ask
    expect((await settle(w, String(first._id), { printed: true, receiptNumber: '0000001', confirmNumber: true })).status).toBe(200)
    await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: true } })
    expect(await printedHere(w.orgId, w.warehouse._id)).toBe(true)
    const id = await sold(w)
    expect(await unsent(w)).toMatchObject([{ id, away: true }])
    reconnect(w)
    expect(await printNoneByHand(w, id)).toMatchObject({ status: 200, json: { printed: true } })
  }, 60_000)

  it('a closed session with nothing sent in it is read once', async () => {
    const w = await away()
    const first: any = await Invoice.findOne({ orgId: w.oid, type: 'cash_sale' }).lean()
    await Invoice.updateOne({ _id: first._id }, { $set: { 'register.isFiscal': false, 'register.fiscal': { state: 'none' } } })
    expect(await printedHere(w.orgId, w.warehouse._id)).toBe(false)
    const real = Invoice.findOne
    const asked: string[] = []
    ;(Invoice as any).findOne = function (f: any, ...rest: any[]) { for (const s of f?.['register.sessionId']?.$in ?? []) asked.push(String(s)); return (real as any).call(Invoice, f, ...rest) }
    try { expect(await printedHere(w.orgId, w.warehouse._id)).toBe(false) } finally { (Invoice as any).findOne = real }
    expect(asked).toContain(w.sessionId)
    expect(asked).not.toContain(String(first.register.sessionId))
  }, 60_000)
})
