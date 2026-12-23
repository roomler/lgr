import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice, POSSession } from 'db/models'
import { BULGARIAN_TIME_ZONE, localDayOf } from 'services/biz/local-day'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact } from '../helpers/factories'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { sessionOf, until } from '../helpers/receipt-world'
import { dead, failed, opens, print, read } from '../helpers/unsent-world'

/**
 * #1583: LGR's print of a sale's receipt failed and a person printed it on the device by hand. They say so at the settle
 * door: nothing prints, nothing is booked, and what was known before is on the trail. Only of a sale that stands `failed`.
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

const settle = (w: TillWorld, id: string, body: Record<string, unknown>, as?: string) => w.call('POST', `/cash-register/documents/${id}/settle`, { printed: true, ...body }, undefined, as)
const byHand = (w: TillWorld, id: string, body: Record<string, unknown> = {}, as?: string) => settle(w, id, { byHand: true, ...body }, as)
const row = async (w: TillWorld, id: string) => (await w.call('GET', `/cash-register/documents/${id}`)).json.row
const trail = (id: string, action: string) => AuditLog.find({ entityId: new Invoice.base.Types.ObjectId(id), action }).lean().exec() as Promise<any[]>
/** Now, as the slip shows it. */
const slipNow = (ago = 0) => {
  const at = new Date(Date.now() - ago)
  return `${localDayOf(at, BULGARIAN_TIME_ZONE)}T${new Intl.DateTimeFormat('en-GB', { timeZone: BULGARIAN_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)}`
}
/** The person prints on the device: its counter moves, and LGR hears nothing of it. */
const onTheDevice = (w: TillWorld) => String(++w.sim!.lastDocNumber)
/** Runs `then` right after the write whose update `which` names was decided to be sent, before it is. */
function before(which: (u: any) => boolean, then: () => Promise<unknown>) {
  const real = Invoice.findOneAndUpdate
  let done = false
  ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
    if (done || !which(u)) return (real as any).call(Invoice, f, u, ...rest)
    done = true
    const chain: any = { lean: () => chain, exec: async () => { await then(); return (real as any).call(Invoice, f, u, ...rest).lean().exec() } }
    return chain
  }
  return () => { (Invoice as any).findOneAndUpdate = real; expect(done).toBe(true) }
}
const marks = (u: any) => !!u?.$set?.['register.settled']?.byHand

describe('a receipt a person printed on the device by hand (#1583)', () => {
  it('without its number: said, on the trail by its own name, and nothing prints or moves', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const was = await read(id)
    const [session, stock, last] = [await sessionOf(w), await w.stock(), w.sim!.lastDocNumber]
    expect((await row(w, id)).fiscal).toMatchObject({ state: 'failed', failedReceipt: true })

    expect(await byHand(w, id)).toMatchObject({ status: 200, json: { document: { row: { fiscal: { state: 'printed', byHand: true, numberMissing: true } } } } })

    const sale = await read(id)
    expect(sale.register.settled).toMatchObject({ printed: true, byHand: true })
    expect(String(sale.register.settled.by)).toBe(String(w.user._id))
    expect([sale.register.receiptError, sale.register.fiscal.error, sale.register.fiscalReceiptNumber]).toEqual([undefined, undefined, undefined])
    expect([sale.register.unp, sale.invoiceNumber, sale.total]).toEqual([was.register.unp, was.invoiceNumber, was.total])
    const after: any = await sessionOf(w)
    expect([after.totalCash, after.totalSales, after.transactionCount]).toEqual([(session as any).totalCash, (session as any).totalSales, (session as any).transactionCount])
    expect(await w.stock()).toEqual(stock)
    expect([opens(w), w.sim!.lastDocNumber]).toEqual([0, last])
    expect((await row(w, id)).fiscal.failedReceipt).toBeUndefined()

    const said = await trail(id, 'receipt_by_hand')
    expect(said.length).toBe(1)
    expect(said[0].changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'printed', oldValue: 'failed', newValue: 'by hand' }), expect.objectContaining({ field: 'receiptError', oldValue: 'no answer' }),
    ]))
    expect((await trail(id, 'settle_receipt')).length).toBe(0)
  }, 60_000)

  it('nothing offers to print it any more, and a print pressed after it says why', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    expect((await w.call('GET', '/trade/pos/session?unsent=true')).json.unsentSales.length).toBe(1)
    await byHand(w, id)
    expect((await w.call('GET', '/trade/pos/session?unsent=true')).json.unsentSales).toEqual([])
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_by_hand', why: 'already' } })
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('its session closed, and its printer held by another program: still said, without a number', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closed' } })
    forgetDevices()
    // The number is checked against the device, so it waits; the word itself does not.
    expect(await byHand(w, id, { receiptNumber: '7', printedAt: slipNow() })).toMatchObject({ status: 409, json: { code: 'receipt_number_unchecked' } })
    expect((await read(id)).register.fiscal.state).toBe('failed')
    expect(await byHand(w, id)).toMatchObject({ status: 200 })
    reconnect(w)
    const number = onTheDevice(w)
    expect(await settle(w, id, { receiptNumber: number, printedAt: slipNow() })).toMatchObject({ status: 200 })
    expect((await read(id)).register.fiscalReceiptNumber).toBe(number)
  }, 60_000)

  it('with its number, the storno cites the slip: its number, its date and its time', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    // Rung up in the morning, printed by hand hours after.
    await Invoice.collection.updateOne({ _id: new Invoice.base.Types.ObjectId(id) }, { $set: { createdAt: new Date(Date.now() - 26 * 3_600_000) } })
    const [number, at] = [onTheDevice(w), slipNow(3_600_000)]
    expect(await byHand(w, id, { receiptNumber: number, printedAt: at })).toMatchObject({ status: 200 })
    expect((await trail(id, 'receipt_by_hand'))[0].changes).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'receiptNumber', newValue: number })]))
    expect((await w.storno(id)).status).toBe(200)
    const storno = w.sim!.receipts.filter(r => !r.voided).at(-1)!
    expect([storno.header[5], storno.header[6].slice(0, 16)]).toEqual([number, at])
  }, 60_000)

  it('a storno with no number to cite is refused before anything is written, and goes through once it is added', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await byHand(w, id)
    expect(await w.storno(id)).toMatchObject({ status: 409, json: { code: 'sale_number_missing' } })
    expect(await Invoice.countDocuments({ type: 'cash_storno' })).toBe(0)
    const number = onTheDevice(w)
    // Its slip's moment comes with the number.
    expect(await settle(w, id, { receiptNumber: number })).toMatchObject({ status: 422, json: { code: 'receipt_moment_required' } })
    expect(await settle(w, id, { receiptNumber: number, printedAt: slipNow() })).toMatchObject({ status: 200, json: { document: { row: { fiscal: { byHand: true, receiptNumber: number } } } } })
    expect((await trail(id, 'correct_receipt_number'))[0].changes).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'receiptNumber', oldValue: null, newValue: number })]))
    expect((await w.storno(id)).status).toBe(200)
    expect(w.sim!.receipts.filter(r => !r.voided).at(-1)!.header[5]).toBe(number)
  }, 60_000)

  it('one a script marked, with no word of "by hand" on it, reads so and takes its number (2026-12-23)', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'printed', 'register.settled': { printed: true, by: w.user._id, at: new Date() } }, $unset: { 'register.receiptError': 1 } })
    expect((await row(w, id)).fiscal).toMatchObject({ byHand: true, numberMissing: true })
    const [number, at] = [onTheDevice(w), slipNow()]
    expect(await settle(w, id, { receiptNumber: number, printedAt: at })).toMatchObject({ status: 200 })
    expect((await read(id)).register.settled).toMatchObject({ byHand: true, receiptNumber: number })
    // And its moment is corrected as its number is.
    const later = slipNow(600_000)
    expect(await settle(w, id, { receiptNumber: number, printedAt: later })).toMatchObject({ status: 200 })
    expect((await w.storno(id)).status).toBe(200)
    expect(w.sim!.receipts.filter(r => !r.voided).at(-1)!.header[6].slice(0, 16)).toBe(later)
  }, 60_000)

  it('a sale LGR printed whose device gave no number takes one, and is not read as printed by hand', async () => {
    const w = await tillWorld(app)
    const id = String((await w.sell(1)).json.transaction._id)
    const number = (await read(id)).register.fiscalReceiptNumber
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.fiscalReceiptNumber': 1, 'register.fiscal.receiptNo': 1 } })
    expect((await row(w, id)).fiscal).toMatchObject({ numberMissing: true })
    expect((await row(w, id)).fiscal.byHand).toBeUndefined()
    expect(await settle(w, id, { receiptNumber: number })).toMatchObject({ status: 200 })
    expect((await row(w, id)).fiscal.byHand).toBeUndefined()
    expect((await w.storno(id)).status).toBe(200)
  }, 60_000)

  it('the number is checked as every typed one is: digits, the device\'s last, another sale\'s; and the moment', async () => {
    const w = await tillWorld(app)
    const other = (await w.sell(1)).json.transaction.fiscalReceiptNumber
    const id = await failed(w)
    const asks = (receiptNumber: string, printedAt = slipNow(), more = {}) => byHand(w, id, { receiptNumber, printedAt, ...more })
    expect((await asks('12a')).json.code).toBe('receipt_number_required')
    expect((await asks(String(w.sim!.lastDocNumber + 5))).json.code).toBe('receipt_number_off_device')
    expect((await asks(String(Number(other)))).json.code).toBe('receipt_number_taken')
    const number = onTheDevice(w)
    expect((await asks(number, 'yesterday')).json.code).toBe('receipt_moment_required')
    expect((await asks(number, slipNow(-3_600_000))).json.code).toBe('receipt_moment_required')
    expect((await asks(number, slipNow(48 * 3_600_000))).json.code).toBe('receipt_moment_required')
    expect((await read(id)).register.fiscal.state).toBe('failed')
    expect((await asks(String(Number(other)), slipNow(), { confirmNumber: true })).status).toBe(200)
    expect((await trail(id, 'receipt_by_hand'))[0].changes.map((c: any) => c.field)).toContain('confirmedOver')
  }, 60_000)

  it('an invoice issued before the number carries none, so the number is still taken', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await byHand(w, id)
    const contact = await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any)
    expect((await w.call('POST', `/invoices/${id}/to-invoice`, { contactId: String(contact._id), issue: false })).status).toBe(200)
    expect(await settle(w, id, { receiptNumber: onTheDevice(w), printedAt: slipNow() })).toMatchObject({ status: 200 })
  }, 60_000)

  it('whoever may not settle may not say it', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    expect((await byHand(w, id, {}, w.tokenAs ? await w.tokenAs('warehouse_manager') : undefined)).status).toBe(403)
    expect((await read(id)).register.fiscal.state).toBe('failed')
  }, 60_000)
})

describe('never of a sale it is not true of (#1583)', () => {
  const refuses = async (w: TillWorld, id: string, why: string) => {
    const was = await read(id)
    expect((await row(w, id)).fiscal.failedReceipt).toBeUndefined()
    expect(await byHand(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_by_hand', why } })
    expect(await read(id)).toEqual(was)
    expect((await trail(id, 'receipt_by_hand')).length).toBe(0)
  }

  it('printed by LGR: its number and its moment stay', async () => {
    const w = await tillWorld(app)
    await refuses(w, String((await w.sell(1)).json.transaction._id), 'printed')
  }, 60_000)
  it('unsent and waiting for its own retry, or at work', async () => {
    const w = await tillWorld(app)
    await refuses(w, await dead(w), 'at_work')
    await refuses(w, await dead(w, { live: true, key: 'another-key-of-it' }), 'at_work')
  }, 60_000)
  it('being printed later', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'pending', leaseUntil: new Date(Date.now() + 60_000) } })
    await refuses(w, id, 'at_work')
  }, 60_000)
  it('in doubt: a person looks at the device first', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'unknown' } })
    await refuses(w, id, 'in_doubt')
  }, 60_000)
  it('stornoed', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    expect((await w.storno(id)).status).toBe(200)
    await refuses(w, id, 'reversed')
  }, 60_000)
  it('a slip, and a sale that was to print nothing', async () => {
    const w = await tillWorld(app)
    const id = String((await w.sell(1, { text: true })).json.transaction._id)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'failed' } })
    await refuses(w, id, 'no_fiscal_receipt')
  }, 60_000)
})

describe('of two at once one wins, and the other hears why (#1583)', () => {
  it('two people', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const both = await Promise.all([byHand(w, id), byHand(w, id), byHand(w, id)])
    expect(both.map(r => r.status).sort()).toEqual([200, 409, 409])
    expect(both.filter(r => r.status === 409).map(r => r.json.why)).toEqual(['already', 'already'])
    expect((await trail(id, 'receipt_by_hand')).length).toBe(1)
  }, 60_000)

  it('the receipt printed later in between: its number stands, and nobody writes "by hand" over it', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const undo = before(marks, () => print(w, id))
    let r: any
    try { r = await byHand(w, id) } finally { undo() }
    expect(r).toMatchObject({ status: 409, json: { why: 'printed' } })
    const sale = await read(id)
    expect([!!sale.register.fiscalReceiptNumber, sale.register.settled, opens(w)]).toEqual([true, undefined, 1])
  }, 60_000)

  it('said by hand while a print later waits its turn: nothing prints', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const undo = before(u => u?.$set?.['register.fiscal.state'] === 'pending', () => byHand(w, id))
    let r: any
    try { r = await print(w, id) } finally { undo() }
    expect(r).toMatchObject({ status: 409, json: { code: 'receipt_not_by_hand', why: 'already' } })
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('a storno in between: the sale is reversed, and stays so', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const undo = before(marks, () => w.storno(id))
    let r: any
    try { r = await byHand(w, id) } finally { undo() }
    expect(r).toMatchObject({ status: 409, json: { why: 'reversed' } })
    expect((await read(id)).register.settled).toBeUndefined()
  }, 60_000)

  it('said by hand while a storno is on its way: the storno stops, for it would print none of a printed sale', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const undo = before(u => !!u?.$push?.['register.stornoClaims'], () => byHand(w, id))
    let r: any
    try { r = await w.storno(id) } finally { undo() }
    expect(r).toMatchObject({ status: 409, json: { code: 'sale_receipt_printing' } })
    expect((await read(id)).register.stornoState ?? 'none').toBe('none')
  }, 60_000)
})

it('a sale whose request died after its print failed is finished by whoever says it, once', async () => {
  const w = await tillWorld(app)
  const id = await dead(w, { where: u => !!u?.$set?.['register.sessionTotalsApplied'] || !!u?.$set?.['register.fiscal.attemptedAt'] })
  await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'failed', 'register.receiptError': 'no answer' } })
  expect(await byHand(w, id)).toMatchObject({ status: 200 })
  const sale = await read(id)
  expect([!!sale.completedAt, sale.leaseUntil, sale.register.fiscal.state]).toEqual([true, undefined, 'printed'])
  expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
  expect((await w.stock()).quantity).toBe(9)
  await until(async () => (await trail(id, 'receipt_by_hand')).length === 1, 'the trail')
}, 60_000)
