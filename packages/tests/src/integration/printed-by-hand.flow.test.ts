import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, FiscalDevice, Invoice, POSSession, Sequence, User } from 'db/models'
import { setTurnRefusal } from 'fiscal/device-turn'
import { receiptMoment } from 'services/biz/cash-register/in-doubt'
import { notOverSettled } from 'services/biz/cash-register/unsent-sale'
import { BULGARIAN_TIME_ZONE, localDayOf } from 'services/biz/local-day'
import { createApiApp } from '../../../api/src/api.js'
import { refusalOfRecord } from '../../../api/src/lib/till-turn.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact } from '../helpers/factories'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { sessionOf, until } from '../helpers/receipt-world'
import { dead, failed, opens, print, printed, read } from '../helpers/unsent-world'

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
/** A moment as the slip shows it. ⚠ Every slip here is held against its sale by the minute, never by the day: true at midnight too. */
const onSlip = (at: Date) => `${localDayOf(at, BULGARIAN_TIME_ZONE)}T${new Intl.DateTimeFormat('en-GB', { timeZone: BULGARIAN_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)}`
const slipNow = (ago = 0) => onSlip(new Date(Date.now() - ago))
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
/** The sale as if it was rung up so many hours ago. */
const rungUp = (id: string, hoursAgo: number) => Invoice.collection.updateOne({ _id: new Invoice.base.Types.ObjectId(id) }, { $set: { createdAt: new Date(Date.now() - hoursAgo * 3_600_000) } })
/** What the device printed last: the number, the moment and the УНП a storno cites, off its header. */
const cited = (w: TillWorld) => { const { header } = w.sim!.receipts.filter(r => !r.voided).at(-1)!; return { number: header[5], at: header[6].slice(0, 16), unp: header[1] } }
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
    await rungUp(id, 26)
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
    await rungUp(id, 2)
    const later = slipNow(3_600_000)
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
    expect((await asks(number, slipNow(-3_600_000))).json.code).toBe('receipt_moment_in_future')
    expect((await asks(number, slipNow(48 * 3_600_000))).json.code).toBe('receipt_moment_before_sale')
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

describe('what a storno cites, and what the door takes (#1583, the review)', () => {
  /** A sale whose turn on the device never came: written, paid, its receipt failed, and no УНП drawn. */
  async function neverItsTurn(w: TillWorld): Promise<string> {
    setTurnRefusal(async () => { throw new Error('the database is away') })
    let sold: any
    try { sold = await w.sell(1) } finally { setTurnRefusal(refusalOfRecord) }
    const id = String(sold.json.transaction._id)
    const { register } = await read(id)
    expect([register.fiscal.state, register.unp, register.isFiscal]).toEqual(['failed', undefined, true])
    return id
  }
  const drawn = async (w: TillWorld) => (await Sequence.findOne({ orgId: w.oid, prefix: 'UNP-ED123456', year: 0 }).lean().exec() as any)?.lastNumber ?? 0

  it('a sale printed later, past midnight: its storno cites the receipt, not the sale', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await rungUp(id, 26)
    expect((await print(w, id)).status).toBe(200)
    const { register, createdAt } = await read(id)
    expect((await w.storno(id)).status).toBe(200)
    const [printedAt, sold] = [register.printedAt, createdAt].map(onSlip)
    expect(cited(w)).toMatchObject({ number: register.fiscalReceiptNumber, at: printedAt })
    expect(cited(w).at).not.toBe(sold)
  }, 60_000)

  it('the moment a document has: its print, or its own when it has none, never the moment of a settle', () => {
    const [createdAt, printedAt, at] = ['2026-12-01T08:00:00Z', '2026-12-01T12:00:00Z', '2026-12-05T09:00:00Z'].map(d => new Date(d))
    expect(receiptMoment({ createdAt, register: { printedAt } })).toEqual(printedAt)
    expect(receiptMoment({ createdAt, register: {} })).toEqual(createdAt)
    expect(receiptMoment({ createdAt, register: { printedAt: at, settled: { printed: true, at } } })).toEqual(createdAt)
    expect(receiptMoment({ createdAt, register: { printedAt: at, settled: { printed: true, at }, fiscal: { attemptedAt: printedAt } } })).toEqual(printedAt)
  })

  it('a credit note waits on its invoice: the word is taken, and with the number the note gives the money back on a storno', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await rungUp(id, 5)
    const contact = await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any)
    expect((await w.call('POST', `/invoices/${id}/to-invoice`, { contactId: String(contact._id), issue: true })).status).toBe(200)
    const invoice: any = await Invoice.findOne({ orgId: w.oid, 'cashSaleRef.cashSaleId': new Invoice.base.Types.ObjectId(id) }).lean()
    const l = invoice.lines[0]
    expect((await w.call('POST', '/invoices', {
      type: 'credit_note', direction: 'outgoing', status: 'draft', issueDate: slipNow().slice(0, 10), currency: 'EUR', contactId: String(contact._id), relatedInvoiceId: String(invoice._id),
      lines: [{ productId: String(l.productId), warehouseId: String(l.warehouseId), description: l.description, quantity: 1, unit: l.unit, unitPrice: 10, taxRate: 20 }],
      subtotal: 10, taxTotal: 2, total: 12, paymentMethod: 'cash',
    })).status).toBe(200)
    const note: any = await Invoice.findOne({ orgId: w.oid, type: 'credit_note' }).lean()
    const issue = () => w.call('POST', `/invoices/${note._id}/send`, {})

    expect((await row(w, id)).fiscal.failedReceipt).toBe(true)
    expect(await byHand(w, id)).toMatchObject({ status: 200 })
    // Nothing to cite yet: the note does not issue, and it says of which sale.
    expect(await issue()).toMatchObject({ status: 409, json: { code: 'no_receipt_to_storno', reason: 'no_number' } })
    const [number, typedAt, at] = [onTheDevice(w), slipNow(4 * 3_600_000), slipNow(3_600_000)]
    expect((await settle(w, id, { receiptNumber: number, printedAt: typedAt })).status).toBe(200)
    // Its moment is corrected between the door's read of the sale and the storno's claim on it: it cites the correction.
    const undo = before(u => !!u?.$push?.['register.refundClaims'], () => settle(w, id, { receiptNumber: number, printedAt: at }))
    let issued: any
    try { issued = await issue() } finally { undo() }
    expect(issued.status).toBe(200)
    expect(cited(w)).toMatchObject({ number, at })
    expect(w.sim!.receipts.at(-1)!.kind).toBe('storno')
  }, 60_000)

  it('the device silent behind a connected bridge: the number waits, and the word is taken without it', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    w.sim!.disconnected = true
    expect(await byHand(w, id, { receiptNumber: '7', printedAt: slipNow() })).toMatchObject({ status: 409, json: { code: 'receipt_number_unchecked' } })
    expect((await read(id)).register.fiscal.state).toBe('failed')
    expect((await byHand(w, id)).status).toBe(200)
  }, 60_000)

  it('a sale whose turn never came draws its УНП as it is marked, once of two at once, and its storno cites it', async () => {
    const w = await tillWorld(app)
    const id = await neverItsTurn(w)
    const was = await drawn(w)
    const both = await Promise.all([byHand(w, id), byHand(w, id)])
    expect(both.map(r => r.status).sort()).toEqual([200, 409])
    const { unp } = (await read(id)).register
    expect([unp, await drawn(w)]).toEqual([`ED123456-0001-${String(was + 1).padStart(7, '0')}`, was + 1])
    expect((await trail(id, 'receipt_by_hand')).map(t => t.unpNumber)).toEqual([unp])
    const number = onTheDevice(w)
    expect((await settle(w, id, { receiptNumber: number, printedAt: slipNow() })).status).toBe(200)
    expect((await w.storno(id)).status).toBe(200)
    expect(cited(w)).toMatchObject({ number, unp })
    // One that has its УНП draws none.
    const other = await failed(w, 'another-key-of-it')
    const before = await drawn(w)
    expect((await byHand(w, other)).status).toBe(200)
    expect(await drawn(w)).toBe(before)
  }, 60_000)

  it('one that lost draws none; one a script marked draws with its number; whoever sold with no operator code is said', async () => {
    const w = await tillWorld(app)
    const id = await neverItsTurn(w)
    const was = await drawn(w)
    await User.updateOne({ _id: w.user._id }, { $unset: { operatorCode: 1 } })
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.operatorCode': 1 } })
    expect(await byHand(w, id)).toMatchObject({ status: 409, json: { code: 'seller_no_operator' } })
    await User.updateOne({ _id: w.user._id }, { $set: { operatorCode: '0001' } })
    const undo = before(marks, () => Invoice.updateOne({ _id: id }, { $set: { 'register.stornoState': 'partial' } }))
    try { expect((await byHand(w, id)).status).toBe(409) } finally { undo() }
    expect([(await read(id)).register.unp, await drawn(w)]).toEqual([undefined, was])
    await Invoice.updateOne({ _id: id }, { $set: { 'register.stornoState': 'none', 'register.fiscal.state': 'printed', 'register.settled': { printed: true, by: w.user._id, at: new Date() } } })
    expect((await settle(w, id, { receiptNumber: onTheDevice(w), printedAt: slipNow() })).status).toBe(200)
    expect([(await read(id)).register.unp, await drawn(w)]).toEqual([`ED123456-0001-${String(was + 1).padStart(7, '0')}`, was + 1])
  }, 60_000)

  it('the word "unknown" for a number is none: said on the page, refused at the storno\'s door, and replaced', async () => {
    const w = await tillWorld(app)
    for (const state of [{}, { $unset: { 'register.fiscal': 1 } }]) {
      const id = String((await w.sell(1)).json.transaction._id)
      const number = (await read(id)).register.fiscalReceiptNumber
      await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscalReceiptNumber': 'unknown' }, ...state })
      const { fiscal } = await row(w, id)
      expect([fiscal.numberMissing, fiscal.receiptNumber]).toEqual([true, undefined])
      expect(await w.storno(id)).toMatchObject({ status: 409, json: { code: 'sale_number_missing' } })
      expect(await Invoice.countDocuments({ orgId: w.oid, type: 'cash_storno', relatedInvoiceId: id })).toBe(0)
      // An invoice that carries the word cites nothing.
      const contact = await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any)
      expect((await w.call('POST', `/invoices/${id}/to-invoice`, { contactId: String(contact._id), issue: false })).status).toBe(200)
      expect((await settle(w, id, { receiptNumber: number })).status).toBe(200)
      await Invoice.deleteMany({ orgId: w.oid, 'cashSaleRef.cashSaleId': new Invoice.base.Types.ObjectId(id) })
      expect((await w.storno(id)).status).toBe(200)
      expect(cited(w).number).toBe(number)
    }
  }, 60_000)

  it('a slip from before the sale, the same day too, is refused with both times; one within the clocks\' ten minutes is not', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const number = onTheDevice(w)
    const sold = (await read(id)).createdAt
    const typed = slipNow(12 * 60_000)
    const early = await byHand(w, id, { receiptNumber: number, printedAt: typed })
    expect(early).toMatchObject({ status: 422, json: { code: 'receipt_moment_before_sale', otherAt: sold.toISOString() } })
    expect(onSlip(new Date(early.json.slipAt))).toBe(typed)
    for (const at of [early.json.slipAt, early.json.otherAt]) expect(early.json.message).toContain(onSlip(new Date(at)).slice(11))
    expect((await read(id)).register.fiscal.state).toBe('failed')
    expect((await byHand(w, id, { receiptNumber: number, printedAt: slipNow(8 * 60_000) })).status).toBe(200)
  }, 60_000)

  it('"not printed" and "by hand" at once is no answer', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const was = await read(id)
    expect(await byHand(w, id, { printed: false })).toMatchObject({ status: 422, json: { code: 'receipt_answer_contradicts' } })
    expect(await read(id)).toEqual(was)
  }, 60_000)

  it('the page names the device the slip is from', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    expect((await row(w, id)).fiscal).toMatchObject({ deviceName: 'Eltrade A3', deviceNumber: 'ED123456' })
    await byHand(w, id)
    expect((await row(w, id)).fiscal.deviceName).toBe('Eltrade A3')
  }, 60_000)

  /** A sale whose run stands still between its receipt and the record of it, its lease lapsed; `then` happens meanwhile. */
  async function asleep(w: TillWorld, then: (id: string) => Promise<unknown>): Promise<{ id: string; lgr: string }> {
    let id = ''
    const undo = before(u => u?.$set?.['register.fiscal.state'] === 'printed' && !u.$set['register.settled'], async () => {
      const sale: any = await Invoice.findOne({ orgId: w.oid, type: 'cash_sale' }).sort({ _id: -1 }).lean()
      id = String(sale._id)
      await Invoice.updateOne({ _id: id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } })
      // The run's own process holds the device's turn, so the door here takes the person's word alone.
      await FiscalDevice.updateMany({ orgId: w.oid }, { $set: { isActive: false } })
      await then(id)
    })
    try { await w.sell(1, {}, 'key-of-the-run-asleep') } finally { undo() }
    expect(printed(w)).toBe(1)
    return { id, lgr: String(w.sim!.lastDocNumber).padStart(7, '0') }
  }
  it('a run that wakes after a person settled it never replaces their number, at either door', async () => {
    const w = await tillWorld(app)
    const { id } = await asleep(w, async id => expect((await settle(w, id, { receiptNumber: '7001' })).status).toBe(200))
    expect((await read(id)).register).toMatchObject({ fiscalReceiptNumber: '7001', settled: { receiptNumber: '7001' }, fiscal: { state: 'printed', receiptNo: '7001' } })

    const w2 = await tillWorld(app)
    const at = slipNow()
    const hand = await asleep(w2, async (id) => {
      expect((await settle(w2, id, { printed: false })).status).toBe(200)
      expect((await byHand(w2, id, { receiptNumber: '7002', printedAt: at })).status).toBe(200)
    })
    const { register } = await read(hand.id)
    expect(register).toMatchObject({ fiscalReceiptNumber: '7002', settled: { byHand: true, receiptNumber: '7002' } })
    expect(onSlip(register.printedAt)).toBe(at)
  }, 60_000)
  it('settled "not printed" and it did print: the run says so, and the number is LGR\'s own', async () => {
    const w = await tillWorld(app)
    const { id, lgr } = await asleep(w, async id => expect((await settle(w, id, { printed: false })).status).toBe(200))
    expect((await read(id)).register).toMatchObject({ fiscalReceiptNumber: lgr, fiscal: { state: 'printed' } })
    // A payment's receipt settled with no number takes the device's too, until it is being given up (#1617).
    expect(notOverSettled({ type: 'payment_receipt' })).toEqual({ 'register.settled.receiptNumber': { $in: [null, ''] }, 'register.cancelledAt': null })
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

describe('each thing that stands in the way, alone (#1583)', () => {
  const claimOf = () => ({ stornoId: new Invoice.base.Types.ObjectId(), rate: 20, cents: 1200 })
  /** What is so of the sale, and why the page and the door say no. */
  const WAYS: [string, () => Record<string, unknown>, string][] = [
    ['a storno has a part', () => ({ 'register.stornoState': 'partial' }), 'reversed'],
    ['a storno is named on it', () => ({ 'register.stornoedBy': [new Invoice.base.Types.ObjectId()] }), 'reversed'],
    ['a refund took from it', () => ({ 'register.refundClaims': [claimOf()] }), 'reversed'],
    ['held in doubt', () => ({ 'register.fiscal.inDoubt': true }), 'in_doubt'],
    ['voided', () => ({ status: 'voided' }), 'reversed'],
    ['a slip', () => ({ 'register.fiscal.mode': 'text' }), 'no_fiscal_receipt'],
  ]
  for (const [name, set, why] of [...WAYS,
    ['an imported day', () => ({ 'register.origin': 'import' }), 'no_fiscal_receipt'],
    ['a copied till row', () => ({ 'register.legacy': { source: 'postransactions', type: 'sale' } }), 'no_fiscal_receipt'],
  ] as typeof WAYS) {
    it(`${name}: not offered, and refused`, async () => {
      const w = await tillWorld(app)
      const id = await failed(w)
      await Invoice.collection.updateOne({ _id: new Invoice.base.Types.ObjectId(id) }, { $set: set() })
      expect((await row(w, id)).fiscal.failedReceipt).toBeUndefined()
      expect(await byHand(w, id)).toMatchObject({ status: 409, json: { why } })
      expect((await read(id)).register.settled).toBeUndefined()
    }, 60_000)
  }
  it('its request is still finishing it: not offered, and refused', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await Invoice.updateOne({ _id: id }, { $set: { leaseUntil: new Date(Date.now() + 60_000) }, $unset: { completedAt: 1 } })
    expect((await row(w, id)).fiscal.failedReceipt).toBeUndefined()
    expect(await byHand(w, id)).toMatchObject({ status: 409, json: { why: 'at_work' } })
  }, 60_000)

  for (const [name, set, why] of [...WAYS,
    ['somebody took its lease', () => ({ leaseUntil: new Date(Date.now() + 60_000) }), 'at_work'],
    ['a print was tried and failed', () => ({ 'register.fiscal.attemptedAt': new Date() }), 'at_work'],
  ] as typeof WAYS) {
    it(`${name}, between the read and the claim: the claim refuses by itself`, async () => {
      const w = await tillWorld(app)
      const id = await failed(w)
      const undo = before(marks, () => Invoice.collection.updateOne({ _id: new Invoice.base.Types.ObjectId(id) }, { $set: set() }))
      let r: any
      try { r = await byHand(w, id) } finally { undo() }
      expect(r).toMatchObject({ status: 409, json: { why } })
      const { register } = await read(id)
      expect([register.settled, register.fiscal.state]).toEqual([undefined, 'failed'])
      expect((await trail(id, 'receipt_by_hand')).length).toBe(0)
    }, 60_000)
  }

  it('the slip\'s moment corrected by two at once: one is written, and the other does not write over it', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await rungUp(id, 5)
    const number = onTheDevice(w)
    const [first, mine, theirs] = [4, 3, 2].map(h => slipNow(h * 3_600_000))
    expect((await byHand(w, id, { receiptNumber: number, printedAt: first })).status).toBe(200)
    const undo = before(u => !!u?.$set?.['register.settled.receiptNumber'], () => settle(w, id, { receiptNumber: number, printedAt: theirs }))
    let r: any
    try { r = await settle(w, id, { receiptNumber: number, printedAt: mine }) } finally { undo() }
    expect(r.status).toBe(409)
    expect((await w.storno(id)).status).toBe(200)
    expect(cited(w).at).toBe(theirs)
  }, 60_000)

  it('a seller, whom the route lets in, is refused by the door itself', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    expect(await byHand(w, id, {}, await w.tokenAs('seller'))).toMatchObject({ status: 403, json: { message: 'Settling a receipt requires manager or admin authorization' } })
    expect((await read(id)).register.fiscal.state).toBe('failed')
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
