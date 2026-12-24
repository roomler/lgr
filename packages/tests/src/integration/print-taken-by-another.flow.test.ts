import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { DesktopRollout, Invoice, POSSession } from 'db/models'
import { DeviceUpdatingError, setTurnRefusal } from 'fiscal/device-turn'
import { getPrinter } from 'fiscal/fiscal-device.service'
import { runReceiptSteps } from 'services/biz/cash-register/payment-receipt.service'
import { printUnsent } from 'services/biz/cash-register/print-later'
import { runSaleSteps, runStornoSteps, type RegisterContext } from 'services/biz/cash-register/register.service'
import { NOTHING_SENT } from 'services/biz/cash-register/unsent-sale'
import { LEASE_MS } from 'services/biz/hot-path-key'
import { isOutcomeUnknown } from 'ui-shared/composables/idempotency'
import { createApiApp } from '../../../api/src/api.js'
import { refusalOfRecord } from '../../../api/src/lib/till-turn.js'
import { settleDevice } from '../../../api/src/invoicing/lib/cash-register-till.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { draftOf, line, pay, raw, receiptsOf, send, sessionOf, until } from '../helpers/receipt-world'
import { dead, failed, opens, print, printed, read } from '../helpers/unsent-world'

/**
 * #1566: two runs hold one document, and one of them prints it. The other prints nothing, books nothing and ends nothing:
 * it answers that the request is still at work, and the same press afterwards gets what the first one did. And the refund
 * door, which ends a later print that died as the close and the storno door do.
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
afterEach(async () => { setTurnRefusal(refusalOfRecord); forgetDevices(); await clearCollections() }, 30_000)

const KEY = 'key-of-the-second-run'
const PAST = () => new Date(Date.now() - 1000)
const set = (id: unknown, $set: Record<string, unknown>, $unset: Record<string, 1> = {}) =>
  Invoice.updateOne({ _id: id }, { $set, ...(Object.keys($unset).length ? { $unset } : {}) }).exec()
const close = (w: TillWorld, cash: number) => w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash } })

/** `run` once, right before the first write of an invoice that `when` names (`after`: right after it). */
async function around<T>(when: (update: any) => boolean, run: (id: string) => Promise<unknown>, go: () => Promise<T>, after = false): Promise<T> {
  const real = Invoice.findOneAndUpdate
  let done = false
  ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
    if (done || !when(u)) return (real as any).call(Invoice, f, u, ...rest)
    done = true
    const write = () => (real as any).call(Invoice, f, u, ...rest).lean().exec()
    const chain = {
      lean: () => chain,
      exec: async () => {
        if (!after) { await run(String(f._id)); return write() }
        const written = await write()
        await run(String(f._id))
        return written
      },
    }
    return chain
  }
  try {
    const out = await go()
    expect(done).toBe(true)
    return out
  } finally { (Invoice as any).findOneAndUpdate = real }
}

/** Slips of text the device began: its open, the command that starts one. */
const slips = (w: TillWorld) => w.sim!.executed.filter(c => c.cmd === 0x26).length

/** The write that lets a document print: another run's lands first, in the same milliseconds. */
const ITS_ATTEMPT = (u: any) => u?.$set?.['register.fiscal.attemptedAt'] instanceof Date
const taken = <T>(go: () => Promise<T>) => around(ITS_ATTEMPT, id => set(id, { 'register.fiscal.attemptedAt': new Date() }), go)

/** The other run's device answers, and it does the rest of the document. */
async function otherRunFinishes(w: TillWorld, id: string, steps: (c: RegisterContext, id: string) => Promise<any>) {
  await set(id, { 'register.fiscal.state': 'printed', 'register.fiscal.receiptNo': '0000042', 'register.fiscalReceiptNumber': '0000042', 'register.printedAt': new Date() })
  const user = { id: String(w.user._id), operatorCode: '0001' }
  await steps({ orgId: w.orgId, user, session: null, printer: null, allowNegative: true, audit: { module: 'trade', entityType: 'pos_transaction' } }, id)
}

/** The one answer on which the screens keep their key, so that the same press is the same request. */
function stillAtWork(r: { status: number; json: any }) {
  expect(r).toMatchObject({ status: 409, json: { code: 'idempotency_in_progress' } })
  expect(isOutcomeUnknown({ response: { status: r.status, data: r.json } })).toBe(true)
}
const only = async (w: TillWorld, type: string): Promise<any> => {
  const found: any[] = await Invoice.find({ orgId: w.oid, type }).lean().exec()
  expect(found).toHaveLength(1)
  return found[0]
}

describe('a document whose attempt another run took books nothing (#1566)', () => {
  for (const text of [false, true]) {
    it(`a sale${text ? ' on a slip' : ''}: still at work, and the same press gets the sale once the other finished`, async () => {
      const w = await tillWorld(app)
      const sell = () => w.sell(1, { text }, KEY)
      stillAtWork(await taken(sell))
      const sale = await only(w, 'cash_sale')
      expect([sale.register.fiscal.state, sale.completedAt, sale.register.movementId]).toEqual(['pending', undefined, undefined])
      expect(await sessionOf(w)).toMatchObject({ totalCash: 0, transactionCount: 0 })
      expect((await w.stock()).quantity).toBe(10)
      expect([printed(w), slips(w)]).toEqual([0, 0])

      await otherRunFinishes(w, String(sale._id), runSaleSteps)
      const again = await sell()
      expect(again).toMatchObject({ status: 200, json: { transaction: { _id: String(sale._id), fiscalReceiptNumber: '0000042' } } })
      expect(again.json.receiptError).toBeUndefined()
      await only(w, 'cash_sale')
      expect(await sessionOf(w)).toMatchObject({ totalCash: 12, transactionCount: 1 })
      expect((await w.stock()).quantity).toBe(9)
      expect(printed(w)).toBe(0)
    }, 60_000)
  }

  for (const text of [false, true]) it(`a storno${text ? ' on a slip' : ''}: nothing goes back and the sale stays claimed, and the same press gets the storno once the other finished`, async () => {
    const w = await tillWorld(app)
    w.sim!.unfiscalizedUnit = text
    const saleId = String((await w.sell(1)).json.transaction._id)
    const press = () => w.storno(saleId, KEY)
    stillAtWork(await taken(press))
    const storno = await only(w, 'cash_storno')
    expect([storno.status, storno.register.fiscal.state, storno.completedAt]).toEqual(['paid', 'pending', undefined])
    expect((await read(saleId)).register.stornoState).toBe('full')
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity, printed(w), slips(w)]).toEqual([12, 9, text ? 0 : 1, text ? 1 : 0])

    await otherRunFinishes(w, String(storno._id), runStornoSteps)
    expect(await press()).toMatchObject({ status: 200, json: { transaction: { _id: String(storno._id) } } })
    await only(w, 'cash_storno')
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity, printed(w), slips(w)]).toEqual([0, 10, text ? 0 : 1, text ? 1 : 0])
  }, 60_000)

  it('a payment: the invoice stays unpaid with its money held, and the same press gets the payment once the other finished', async () => {
    const w = await tillWorld(app)
    const inv = await draftOf(w, { method: 'bank_transfer' })
    expect((await send(w, inv.id)).status).toBe(200)
    const press = () => pay(w, inv.id, 24, 'cash', KEY)
    stillAtWork(await taken(press))
    const [receipt] = await receiptsOf(inv.id)
    expect([receipt.status, receipt.register.fiscal.state, receipt.completedAt]).toEqual(['paid', 'pending', undefined])
    const unpaid = await raw(inv.id)
    expect([unpaid.amountPaid, unpaid.receiptHolds.length, (await sessionOf(w)).totalCash, printed(w)]).toEqual([0, 1, 0, 0])

    await otherRunFinishes(w, String(receipt._id), runReceiptSteps)
    expect(await press()).toMatchObject({ status: 200, json: { invoice: { status: 'paid', amountPaid: 24 } } })
    expect([(await receiptsOf(inv.id)).length, (await raw(inv.id)).payments.length, (await sessionOf(w)).totalCash, printed(w)]).toEqual([1, 1, 24, 0])
  }, 60_000)

  it('an invoice paid as it is issued: issued, unpaid, and the same press gets its receipt once the other finished', async () => {
    const w = await tillWorld(app)
    const inv = await draftOf(w)
    const press = () => send(w, inv.id, KEY)
    stillAtWork(await taken(press))
    const issued = await raw(inv.id)
    expect([issued.status, issued.amountPaid, (await sessionOf(w)).totalCash]).toEqual(['sent', 0, 0])
    const [receipt] = await receiptsOf(inv.id)

    await otherRunFinishes(w, String(receipt._id), runReceiptSteps)
    expect(await press()).toMatchObject({ status: 200, json: { invoice: { status: 'paid', invoiceNumber: issued.invoiceNumber }, receipt: { state: 'printed' } } })
    expect([(await receiptsOf(inv.id)).length, (await sessionOf(w)).totalCash, printed(w)]).toEqual([1, 24, 0])
  }, 60_000)
})

describe('a document another run prints is never ended as failed by one whose turn did not come (#1566)', () => {
  for (const what of ['a sale', 'a payment'] as const) {
    it(`${what}, begun while this run asks the device how it prints: not judged as this one's interrupted print, nor sent`, async () => {
      const w = await tillWorld(app)
      let press = () => w.sell(1, {}, KEY)
      if (what === 'a payment') {
        const inv = await draftOf(w, { method: 'bank_transfer' })
        await send(w, inv.id)
        press = () => pay(w, inv.id, 24, 'cash', KEY)
      }
      const type = what === 'a sale' ? 'cash_sale' : 'payment_receipt'
      let began = false
      w.sim!.beforeCommand = async () => {
        if (began) return
        const doc = await Invoice.findOneAndUpdate({ orgId: w.oid, type }, { $set: { 'register.fiscal.attemptedAt': new Date(), 'register.fiscal.counterBefore': w.sim!.lastDocNumber } }).lean().exec()
        began = !!doc
      }
      stillAtWork(await press())
      const doc = await only(w, type)
      expect([began, doc.register.fiscal.state, doc.completedAt, opens(w), (await sessionOf(w)).totalCash]).toEqual([true, 'pending', undefined, 0, 0])
    }, 60_000)
  }

  /** The device's turn does not come, and meanwhile the other run began to print the document `which` names. */
  const noTurn = (w: TillWorld, type: string) => setTurnRefusal(async () => {
    await Invoice.updateOne({ orgId: w.oid, type }, { $set: { 'register.fiscal.attemptedAt': new Date() } }).exec()
    throw new Error('the database is away')
  })

  it('a sale: still at work, and nothing booked', async () => {
    const w = await tillWorld(app)
    noTurn(w, 'cash_sale')
    stillAtWork(await w.sell(1, {}, KEY))
    const sale = await only(w, 'cash_sale')
    expect([sale.register.fiscal.state, sale.completedAt, (await sessionOf(w)).totalCash]).toEqual(['pending', undefined, 0])
  }, 60_000)

  it('a storno: it is not voided, and its sale is not given back for a second one', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1)).json.transaction._id)
    noTurn(w, 'cash_storno')
    stillAtWork(await w.storno(saleId, KEY))
    const storno = await only(w, 'cash_storno')
    expect([storno.status, storno.register.fiscal.state, (await read(saleId)).register.stornoState]).toEqual(['paid', 'pending', 'full'])
  }, 60_000)

  it('a payment: it is not voided, and its money stays held', async () => {
    const w = await tillWorld(app)
    const inv = await draftOf(w, { method: 'bank_transfer' })
    await send(w, inv.id)
    noTurn(w, 'payment_receipt')
    stillAtWork(await pay(w, inv.id, 24, 'cash', KEY))
    const [receipt] = await receiptsOf(inv.id)
    expect([receipt.status, receipt.register.fiscal.state, receipt.register.fiscal.inDoubt]).toEqual(['paid', 'pending', undefined])
    expect((await raw(inv.id)).receiptHolds).toHaveLength(1)
  }, 60_000)
})

describe('what a dead request left, begun again by its own retry as somebody else finishes it (#1566)', () => {
  it('a storno: not voided and not held, and its sale is not given back', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1)).json.transaction._id)
    // Its process ended before its first command, and its lease lapsed.
    const real = Invoice.findOneAndUpdate
    ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
      if (!ITS_ATTEMPT(u)) return (real as any).call(Invoice, f, u, ...rest)
      const chain = { lean: () => chain, exec: async () => { throw new Error('the process ended') } }
      return chain
    }
    try { await w.storno(saleId, KEY) } finally { (Invoice as any).findOneAndUpdate = real }
    const { _id } = await only(w, 'cash_storno')
    await set(_id, { leaseUntil: PAST() })
    expect((await read(_id)).register.fiscal).toMatchObject({ state: 'pending' })

    const began = new Date()
    const r = await around(u => u?.$set?.['register.fiscal.state'] === 'failed', () => set(_id, { 'register.fiscal.attemptedAt': began }), () => w.storno(saleId, 'another-press-of-the-storno'))
    expect(r).toMatchObject({ status: 409, json: { code: 'storno_in_progress' } }) // the sale is claimed, as for any storno at work
    const storno = await only(w, 'cash_storno')
    expect([storno.status, storno.register.fiscal.state, storno.register.fiscal.inDoubt, storno.register.fiscal.attemptedAt]).toEqual(['paid', 'pending', undefined, began])
    expect((await read(saleId)).register.stornoState).toBe('full')
    expect(printed(w)).toBe(1)
  }, 60_000)
})

describe('a second storno while the first is not finished (#1566)', () => {
  it('is told that the sale is being reversed, and "already cancelled" only once the first is done', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1)).json.transaction._id)
    stillAtWork(await taken(() => w.storno(saleId, KEY)))
    const first = await only(w, 'cash_storno')
    for (const key of ['another-press-of-the-storno', undefined]) {
      expect(await w.storno(saleId, key)).toMatchObject({ status: 409, json: { code: 'storno_in_progress' } })
    }
    expect([(await only(w, 'cash_storno'))._id, printed(w)]).toEqual([first._id, 1])

    await otherRunFinishes(w, String(first._id), runStornoSteps)
    const after = await w.storno(saleId, 'a-press-after-it-was-done')
    expect([after.status, after.json.message]).toEqual([400, 'Original transaction is already cancelled'])
    expect((await only(w, 'cash_storno'))._id).toEqual(first._id)
  }, 60_000)

  it('the first may still fail, and then the sale can be reversed', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1)).json.transaction._id)
    stillAtWork(await taken(() => w.storno(saleId, KEY)))
    const { _id } = await only(w, 'cash_storno')
    expect(await w.storno(saleId, 'while-it-runs')).toMatchObject({ status: 409, json: { code: 'storno_in_progress' } })
    await set(_id, { 'register.fiscal.state': 'failed', 'register.fiscal.error': 'no paper' })
    const c: RegisterContext = { orgId: w.orgId, user: { id: String(w.user._id), operatorCode: '0001' }, session: null, printer: null, allowNegative: true, audit: { module: 'trade', entityType: 'pos_transaction' } }
    await runStornoSteps(c, String(_id))
    expect((await read(_id)).status).toBe('voided')
    expect((await w.storno(saleId, 'after-it-failed')).status).toBe(200)
    expect(printed(w)).toBe(2)
  }, 60_000)

  it('one from before stornos were marked complete has neither mark nor lease: it was done long ago', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1)).json.transaction._id)
    expect((await w.storno(saleId, KEY)).status).toBe(200)
    await Invoice.updateOne({ _id: (await only(w, 'cash_storno'))._id }, { $unset: { completedAt: 1, leaseUntil: 1 } }).exec()
    const r = await w.storno(saleId, 'another-press-of-the-storno')
    expect([r.status, r.json.message]).toEqual([400, 'Original transaction is already cancelled'])
  }, 60_000)
})

describe('a sale whose receipt waits for its till\'s update (#1566)', () => {
  it('printed later, it says so too, finished or not, and a refusal in the device\'s turn passes on what it knows', async () => {
    for (const make of [dead, failed]) {
      const w = await tillWorld(app)
      const id = await make(w)
      await DesktopRollout.create({
        orgId: w.oid, version: '9.9.9',
        silentRefused: [{ name: 'a-till', desktopId: new Invoice.base.Types.ObjectId(), deviceIds: [w.deviceId], at: new Date() }],
      } as any)
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'till_updating', waits: true } })
      expect(printed(w)).toBe(0)
      if (make === failed) {
        for (const waits of [true, undefined]) {
          const operation = async () => { throw Object.assign(new DeviceUpdatingError(w.deviceId), waits === undefined ? {} : { waits }) }
          const e: any = await captureRejection(printUnsent({ orgId: w.orgId, printer: { operation } } as any, id))
          expect([e.body.code, e.body.why, e.body.waits]).toEqual(['receipt_not_now', 'till_updating', waits])
        }
      }
      forgetDevices()
    }
  }, 60_000)

  it('its retry says whether only a person ends the wait, as the first press did', async () => {
    const w = await tillWorld(app)
    const id = await dead(w, { key: KEY })
    await DesktopRollout.create({
      orgId: w.oid, version: '9.9.9',
      silentRefused: [{ name: 'a-till', desktopId: new Invoice.base.Types.ObjectId(), deviceIds: [w.deviceId], at: new Date() }],
    } as any)
    const r = await w.sell(1, {}, KEY)
    expect(r).toMatchObject({ status: 409, json: { code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'till_updating', waits: true } })
    expect(r.json.message).toContain('an administrator can release its devices')
    expect([(await read(id)).register.fiscal.state, printed(w)]).toEqual(['pending', 0])
  }, 60_000)
})

describe('a refund at the counter of a till sale with no receipt (#1566)', () => {
  /** The till's sale of 12, invoiced, and a credit note of all of it, issued with its money still to go back. */
  async function credited(w: TillWorld, saleId: string) {
    const contact = await draftOf(w, { method: 'bank_transfer' })
    const from = await w.call('POST', `/invoices/${saleId}/to-invoice`, { contactId: contact.contactId })
    if (from.status !== 200) throw new Error(`invoice: ${from.status} ${JSON.stringify(from.json)}`)
    const invoice = await raw(String(from.json.invoice.id))
    const note = await draftOf(w, { type: 'credit_note', method: 'bank_transfer', lines: [line(w, 1)], extra: { relatedInvoiceId: String(invoice._id), contactId: contact.contactId } })
    expect((await send(w, note.id)).status).toBe(200)
    return { note, invoice }
  }

  it('its later print died before anything was sent: ended as failed, and the refund says the sale has no receipt', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const { note, invoice } = await credited(w, id)
    await set(id, { 'register.fiscal.state': 'pending', leaseUntil: PAST() }, { 'register.fiscal.error': 1, 'register.receiptError': 1 })

    const r = await pay(w, note.id, 12)
    expect(r).toMatchObject({ status: 409, json: { code: 'no_receipt_to_storno', reason: 'sale_no_receipt', invoice: { number: invoice.invoiceNumber } } })
    expect(r.json.message).toContain('has no receipt')
    expect(r.json.message).not.toContain('before LGR')
    expect((await read(id)).register).toMatchObject({ receiptError: NOTHING_SENT, fiscal: { state: 'failed', error: NOTHING_SENT } })
    expect((await read(id)).leaseUntil).toBeUndefined()
    expect(printed(w)).toBe(0)
    // The way out it names is open.
    expect((await pay(w, note.id, 12, 'bank_transfer')).status).toBe(200)
  }, 60_000)

  it('one that failed, and one rung up where nothing prints, say the same', async () => {
    for (const state of ['failed', 'none']) {
      const w = await tillWorld(app)
      const id = await failed(w)
      const { note } = await credited(w, id)
      await set(id, { 'register.fiscal.state': state })
      expect(await pay(w, note.id, 12)).toMatchObject({ status: 409, json: { code: 'no_receipt_to_storno', reason: 'sale_no_receipt' } })
      forgetDevices()
    }
  }, 60_000)

  it('one of an imported day says that it was imported, whose receipt the other system printed', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const { note } = await credited(w, id)
    await set(id, { 'register.fiscal.state': 'none', 'register.origin': 'import' })
    expect(await pay(w, note.id, 12)).toMatchObject({ status: 409, json: { code: 'no_receipt_to_storno', reason: 'imported' } })
  }, 60_000)

  it('one whose receipt prints now is waited for, and left to the run that prints it, fiscal or not', async () => {
    for (const text of [false, true]) {
      const w = await tillWorld(app)
      const id = await failed(w)
      const { note } = await credited(w, id)
      await set(id, { 'register.fiscal.state': 'pending', leaseUntil: new Date(Date.now() + 60_000), ...(text ? { 'register.isFiscal': false, 'register.fiscal.mode': 'text' } : {}) })
      const before = await read(id)
      expect(await pay(w, note.id, 12)).toMatchObject({ status: 409, json: { code: 'payment_in_progress' } })
      expect(await read(id)).toEqual(before)
      forgetDevices()
    }
  }, 60_000)

  it('one that may have printed waits for a person, and nothing says that it has no receipt', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const { note } = await credited(w, id)
    await set(id, { 'register.fiscal.state': 'pending', leaseUntil: PAST(), 'register.fiscal.attemptedAt': PAST() })
    expect(await pay(w, note.id, 12)).toMatchObject({ status: 409, json: { code: 'sale_receipt_in_doubt' } })
    expect((await read(id)).register.fiscal.state).toBe('pending')
    // A slip nobody can speak for has no way through a settle door: another receipt's words, never "it has none".
    for (const state of ['pending', 'unknown']) {
      await set(id, { 'register.isFiscal': false, 'register.fiscal.mode': 'text', 'register.fiscal.state': state })
      expect(await pay(w, note.id, 12)).toMatchObject({ status: 409, json: { code: 'no_receipt_to_storno', reason: 'other_kind' } })
    }
  }, 60_000)
})

describe('rules that stayed green when they were taken out (#1566)', () => {
  it('a later print holds its lease for as long as the device takes', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    // The clock's third of a lease, wound by hand.
    const real = globalThis.setInterval
    const wound: Array<() => void> = []
    globalThis.setInterval = ((fn: () => void, ms: number, ...a: any[]) => { if (ms === LEASE_MS / 3) wound.push(fn); return (real as any)(fn, ms, ...a) }) as any
    let during: { before: Date; kept: Date } | undefined
    w.sim!.beforeCommand = async cmd => {
      if (during || cmd !== 0x90) return
      const before = new Date(Date.now() + 1_000)
      during = { before, kept: before }
      const claimed = (await read(id)).leaseUntil
      await Bun.sleep(20)
      for (const tick of wound) tick()
      await until(async () => (await read(id)).leaseUntil > claimed, 'the renewal of its lease', 3_000).catch(() => {})
      during = { before: claimed, kept: (await read(id)).leaseUntil }
    }
    try { expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } }) } finally { globalThis.setInterval = real }
    expect(during!.kept.getTime()).toBeGreaterThan(during!.before.getTime())
    expect((await read(id)).leaseUntil).toBeUndefined()
  }, 60_000)

  it('a later print that lost its claim does not end as failed what the other run holds', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const others = new Date(Date.now() + 90_000)
    // Another run took the claim, and the session began to close, which stops this one before it sends anything.
    const r = await around(u => u?.$set?.['register.fiscal.state'] === 'pending' && !!u.$set.leaseUntil, async () => {
      await set(id, { leaseUntil: others })
      await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control' } })
    }, () => print(w, id), true)
    expect(r).toMatchObject({ status: 409, json: { code: 'session_closing' } })
    const now = await read(id)
    expect([now.register.fiscal.state, now.leaseUntil, opens(w)]).toEqual(['pending', others, 0])
  }, 60_000)

  it('the close ends as failed only a sale that finished: one still being rung up is left, and holds the close', async () => {
    const w = await tillWorld(app)
    const id = await dead(w, { live: true })
    // Written a moment ago by a release whose sales carried no lease: its age says that it is at work.
    await set(id, {}, { leaseUntil: 1 })
    expect(await close(w, 100)).toMatchObject({ status: 409, json: { code: 'receipts_unfinished' } })
    const now = await read(id)
    expect([now.register.fiscal.state, now.register.receiptError, now.completedAt]).toEqual(['pending', undefined, undefined])
  }, 60_000)

  it('a print that breaks writes nothing over the receipt another run printed meanwhile', async () => {
    const w = await tillWorld(app)
    let id = ''
    w.sim!.beforeCommand = async cmd => {
      if (cmd !== 0x90 || id) return
      id = String((await only(w, 'cash_sale'))._id)
      await set(id, { 'register.fiscal.state': 'printed', 'register.fiscal.receiptNo': '0000042', 'register.fiscalReceiptNumber': '0000042' })
      w.sim!.disconnected = true
      throw new Error('Bridge disconnected')
    }
    const r = await w.sell(1, {}, KEY)
    expect(r.status).toBe(200)
    expect(r.json.receiptError).toBeUndefined()
    expect((await read(id)).register).toMatchObject({ fiscalReceiptNumber: '0000042', fiscal: { state: 'printed', receiptNo: '0000042' } })
    expect((await read(id)).register.fiscal.error).toBeUndefined()
  }, 60_000)

  it('a sale that is gone after its print step is told as one at work, and nothing is booked', async () => {
    const w = await tillWorld(app)
    stillAtWork(await around(ITS_ATTEMPT, id => Invoice.deleteOne({ _id: id }).exec(), () => w.sell(1, {}, KEY)))
    expect([await Invoice.countDocuments({ orgId: w.oid, type: 'cash_sale' }), (await sessionOf(w)).totalCash, printed(w)]).toEqual([0, 0, 0])
  }, 60_000)

  it('a device that cannot be cleared ends as failed only its own attempt, never one another run began', async () => {
    const w = await tillWorld(app)
    const driver: any = getPrinter(w.deviceId)
    const attempt = new Date()
    driver.clearLeftovers = async () => {
      await set((await only(w, 'cash_sale'))._id, { 'register.fiscal.attemptedAt': attempt })
      throw new Error('it cannot be cleared')
    }
    stillAtWork(await w.sell(1, {}, KEY))
    const now = await only(w, 'cash_sale')
    expect([now.register.fiscal.state, now.register.fiscal.attemptedAt, now.register.receiptError, now.completedAt]).toEqual(['pending', attempt, undefined, undefined])
    expect([(await sessionOf(w)).totalCash, opens(w)]).toEqual([0, 0])
  }, 60_000)

  it('a device that prints no text ends as failed only its own attempt, never one another run began', async () => {
    const w = await tillWorld(app)
    ;(getPrinter(w.deviceId) as any).openNonFiscalReceipt = undefined
    const attempt = new Date()
    const IS_TEXT = (u: any) => u?.$set?.['register.fiscal.mode'] === 'text'
    stillAtWork(await around(IS_TEXT, id => set(id, { 'register.fiscal.attemptedAt': attempt }), () => w.sell(1, { text: true }, KEY), true))
    const now = await only(w, 'cash_sale')
    expect([now.register.fiscal.state, now.register.fiscal.attemptedAt, now.register.receiptError, now.completedAt]).toEqual(['pending', attempt, undefined, undefined])
    expect([(await sessionOf(w)).totalCash, slips(w)]).toEqual([0, 0])
  }, 60_000)

  it('a device that does not say how it prints ends as failed only its own attempt, never one another run began', async () => {
    const w = await tillWorld(app)
    let id = ''
    w.sim!.beforeCommand = async () => {
      if (!id) {
        id = String((await only(w, 'cash_sale'))._id)
        await set(id, { 'register.fiscal.attemptedAt': new Date() })
        w.sim!.disconnected = true
      }
      throw new Error('Bridge disconnected')
    }
    stillAtWork(await w.sell(1, {}, KEY))
    const now = await read(id)
    expect([now.register.fiscal.state, now.register.receiptError, now.completedAt]).toEqual(['pending', undefined, undefined])
    expect((await sessionOf(w)).totalCash).toBe(0)
  }, 60_000)
})

/**
 * #1592: a print whose lease lapsed under it (its process stood still, its bridge went to another) wakes after another run
 * proved that nothing printed and began again. Its error is about its own attempt, and ends that one alone.
 */
describe('a print that fails ends its own attempt, never one another run began since (#1592)', () => {
  const OTHERS = new Date(Date.now() + 5_000)
  const begins = (id: unknown) => set(id, { 'register.fiscal.attemptedAt': OTHERS })
  const driver = (w: TillWorld): any => getPrinter(w.deviceId)
  /** The document as the other run holds it: its own attempt, at work, and no word of this run's failure. */
  const theirs = (doc: any) => {
    expect([doc.status, doc.register.fiscal.state, doc.register.fiscal.attemptedAt]).toEqual(['paid', 'pending', OTHERS])
    expect([doc.register.fiscal.inDoubt, doc.register.fiscal.error, doc.register.receiptError, doc.completedAt]).toEqual([undefined, undefined, undefined, undefined])
  }

  it('a sale the device refused at its open: not failed, so nobody prints it a second time', async () => {
    const w = await tillWorld(app)
    driver(w).openFiscalReceipt = async () => { await begins((await only(w, 'cash_sale'))._id); throw new Error('no answer') }
    stillAtWork(await w.sell(1, {}, KEY))
    theirs(await only(w, 'cash_sale'))
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity]).toEqual([0, 10])
  }, 60_000)

  it('a sale whose close got no answer: not unknown, for the other run is the one to say', async () => {
    const w = await tillWorld(app)
    const p = driver(w)
    p.closeFiscalReceipt = async () => {
      await begins((await only(w, 'cash_sale'))._id)
      // Nothing can be read any more, so what is left of this attempt is a maybe.
      p.getLastReceiptNumber = p.cancelFiscalReceipt = p.isReceiptOpen = async () => { throw new Error('no answer') }
      throw new Error('no answer')
    }
    stillAtWork(await w.sell(1, {}, KEY))
    theirs(await only(w, 'cash_sale'))
    expect((await sessionOf(w)).totalCash).toBe(0)
  }, 60_000)

  it('a storno its driver would not send: not voided, and its sale not given back for a second one', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1)).json.transaction._id)
    driver(w).printStornoReceipt = async () => {
      await begins((await only(w, 'cash_storno'))._id)
      throw Object.assign(new Error('it cites no number'), { printStage: 'refused' })
    }
    stillAtWork(await w.storno(saleId, KEY))
    theirs(await only(w, 'cash_storno'))
    expect([(await read(saleId)).register.stornoState, (await sessionOf(w)).totalCash]).toEqual(['full', 12])
  }, 60_000)

  it('a sale on a slip', async () => {
    const w = await tillWorld(app)
    driver(w).openNonFiscalReceipt = async () => { await begins((await only(w, 'cash_sale'))._id); throw new Error('no answer') }
    stillAtWork(await w.sell(1, { text: true }, KEY))
    theirs(await only(w, 'cash_sale'))
    expect((await sessionOf(w)).totalCash).toBe(0)
  }, 60_000)

  it('a storno on a slip: not voided, and its sale not given back', async () => {
    const w = await tillWorld(app)
    w.sim!.unfiscalizedUnit = true
    const saleId = String((await w.sell(1)).json.transaction._id)
    driver(w).openNonFiscalReceipt = async () => { await begins((await only(w, 'cash_storno'))._id); throw new Error('no answer') }
    stillAtWork(await w.storno(saleId, KEY))
    theirs(await only(w, 'cash_storno'))
    expect((await read(saleId)).register.stornoState).toBe('full')
  }, 60_000)

  it('a storno of a slip on a device that prints no slip now: the other run\'s record is not replaced by "none"', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1, { text: true })).json.transaction._id)
    w.sim!.unfiscalizedUnit = false
    const NONE = (u: any) => u?.$set?.['register.fiscal']?.state === 'none'
    stillAtWork(await around(NONE, begins, () => w.storno(saleId, KEY)))
    theirs(await only(w, 'cash_storno'))
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity]).toEqual([12, 9])
  }, 60_000)

  it('nor one that printed: its slip stands, and the storno is booked once', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1, { text: true })).json.transaction._id)
    w.sim!.unfiscalizedUnit = false
    const NONE = (u: any) => u?.$set?.['register.fiscal']?.state === 'none'
    const r = await around(NONE, id => set(id, { 'register.fiscal.attemptedAt': OTHERS, 'register.fiscal.state': 'printed' }), () => w.storno(saleId, KEY))
    expect(r.status).toBe(200)
    expect((await only(w, 'cash_storno')).register.fiscal).toMatchObject({ state: 'printed', attemptedAt: OTHERS })
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity]).toEqual([0, 10])
  }, 60_000)

  it('nor one the other run ended as not printed: it does not come back to life, its refund booked (#1608)', async () => {
    const w = await tillWorld(app)
    const saleId = String((await w.sell(1, { text: true })).json.transaction._id)
    w.sim!.unfiscalizedUnit = false
    const NONE = (u: any) => u?.$set?.['register.fiscal']?.state === 'none'
    await around(NONE, id => set(id, { 'register.fiscal.state': 'failed', 'register.fiscal.error': 'the other run said so' }), () => w.storno(saleId, KEY))
    const storno = await only(w, 'cash_storno')
    expect([storno.status, storno.register.fiscal.state, storno.register.fiscal.error]).toEqual(['voided', 'failed', 'the other run said so'])
    expect([(await sessionOf(w)).totalCash, (await w.stock()).quantity]).toEqual([12, 9])
  }, 60_000)

  it('a seller whose operator code is gone: not failed, while the other run prints it (#1608)', async () => {
    const w = await tillWorld(app)
    const id = await dead(w)
    await Invoice.updateOne({ _id: id }, { $unset: { 'register.operatorCode': 1 }, $set: { 'register.fiscal.mode': 'fiscal' } }).exec()
    const NO_CODE = (u: any) => /operator code/.test(u?.$set?.['register.fiscal.error'] ?? '')
    const user = { id: String(w.user._id) }
    const c: RegisterContext = {
      orgId: w.orgId, user, session: null, printer: await settleDevice(w.orgId, user, await read(id)), allowNegative: true, audit: { module: 'trade', entityType: 'pos_transaction' },
    }
    const e: any = await captureRejection(around(NO_CODE, begins, () => runSaleSteps(c, id, { resumed: true })))
    expect(e?.body?.code).toBe('idempotency_in_progress')
    theirs(await only(w, 'cash_sale'))
  }, 60_000)

  it('a device that prints a slip, as this run was told: the receipt another run prints stays a fiscal one (#1608)', async () => {
    const w = await tillWorld(app)
    const IS_TEXT = (u: any) => u?.$set?.['register.fiscal.mode'] === 'text'
    const fiscal = { 'register.isFiscal': true, 'register.fiscal.mode': 'fiscal', 'register.fiscal.attemptedAt': OTHERS }
    stillAtWork(await around(IS_TEXT, id => set(id, fiscal), () => w.sell(1, { text: true }, KEY)))
    const sale = await only(w, 'cash_sale')
    theirs(sale)
    expect([sale.register.isFiscal, sale.register.fiscal.mode, slips(w)]).toEqual([true, 'fiscal', 0])
  }, 60_000)

  it('a slip cut short, on a device made fiscal since: the attempt cleared is its own, never one another run began (#1608)', async () => {
    const w = await tillWorld(app)
    const press = () => w.sell(1, { text: true }, KEY)
    await around(ITS_ATTEMPT, async () => { throw new Error('the process ended') }, press, true)
    await set((await only(w, 'cash_sale'))._id, { leaseUntil: PAST() })
    w.sim!.unfiscalizedUnit = false
    const CLEARS = (u: any) => u?.$set?.['register.fiscal.attemptedAt'] === null
    stillAtWork(await around(CLEARS, begins, () => w.sell(1, {}, KEY)))
    theirs(await only(w, 'cash_sale'))
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('a payment its own run found printed, as this one was about to hold it: the paper stands (#1608)', async () => {
    const w = await tillWorld(app)
    const inv = await draftOf(w, { method: 'bank_transfer' })
    expect((await send(w, inv.id)).status).toBe(200)
    const press = () => pay(w, inv.id, 24, 'cash', KEY)
    await around(ITS_ATTEMPT, async () => { throw new Error('the process ended') }, press, true)
    const [first] = await receiptsOf(inv.id)
    await set(first._id, { leaseUntil: PAST() })
    w.sim!.lastDocNumber++
    const HELD = (u: any) => u?.$set?.['register.fiscal.inDoubt'] === true
    await around(HELD, id => set(id, { 'register.fiscal.state': 'printed', 'register.fiscalReceiptNumber': '0000042' }), press)
    const [receipt] = await receiptsOf(inv.id)
    expect([receipt.register.fiscal.state, receipt.register.fiscal.inDoubt, receipt.register.receiptError]).toEqual(['printed', undefined, undefined])
  }, 60_000)

  it('a payment nothing can prove: not held for a person while the other run prints it', async () => {
    const w = await tillWorld(app)
    const inv = await draftOf(w, { method: 'bank_transfer' })
    expect((await send(w, inv.id)).status).toBe(200)
    const press = () => pay(w, inv.id, 24, 'cash', KEY)
    // Its first request died with its attempt on the record, and the counter moved since: a maybe.
    await around(ITS_ATTEMPT, async () => { throw new Error('the process ended') }, press, true)
    const [first] = await receiptsOf(inv.id)
    const lease = new Date(Date.now() + 90_000)
    await set(first._id, { leaseUntil: PAST() })
    w.sim!.lastDocNumber++
    const HELD = (u: any) => u?.$set?.['register.fiscal.inDoubt'] === true
    stillAtWork(await around(HELD, id => set(id, { 'register.fiscal.attemptedAt': OTHERS, leaseUntil: lease }), press))
    const [receipt] = await receiptsOf(inv.id)
    theirs(receipt)
    // The other run's lease is its own.
    expect(receipt.leaseUntil).toEqual(lease)
    expect([(await raw(inv.id)).amountPaid, (await sessionOf(w)).totalCash]).toEqual([0, 0])
  }, 60_000)

  // Two more of the same kind (not in the ticket's four): a sale's retry that finds its own attempt cut short judges that one, and no later one.
  const cutShort = async (w: TillWorld, meanwhile: () => void) => {
    const press = () => w.sell(1, {}, KEY)
    await around(ITS_ATTEMPT, async () => { throw new Error('the process ended') }, press, true)
    await set((await only(w, 'cash_sale'))._id, { leaseUntil: PAST() })
    meanwhile()
    const MAYBE = (u: any) => u?.$set?.['register.fiscal.state'] === 'unknown'
    stillAtWork(await around(MAYBE, begins, press))
    theirs(await only(w, 'cash_sale'))
    expect((await sessionOf(w)).totalCash).toBe(0)
  }

  it('a sale\'s retry that nothing can prove: not unknown while the other run prints it', async () => {
    const w = await tillWorld(app)
    await cutShort(w, () => { w.sim!.lastDocNumber++ })
  }, 60_000)

  it('nor where its retry finds no printer any more', async () => {
    const w = await tillWorld(app)
    await cutShort(w, forgetDevices)
  }, 60_000)
})
