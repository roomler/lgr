import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice } from 'db/models'
import { recordPrinted, recordUnproved } from 'services/biz/cash-register/record-printed'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact } from '../helpers/factories'
import { sessionOf } from '../helpers/receipt-world'
import { around, fiscalOf, payment, refund, sale, settle, slipNow, storno, the } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { failed, printed, read } from '../helpers/unsent-world'

/**
 * #1632: a person said that a receipt was reversed on the device. It stays said, whatever the device proves or prints after it and
 * whoever answers at the same moment: its number is never the document's own, so no storno cites it. And a number typed wrong for
 * LGR's own receipt is taken back, or the real one could never be typed.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

let app: any
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
}, 120_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

/** A sale of `quantity` whose receipt failed, settled so or printed by hand (`slip`: its number), and LGR's own may have come out. */
async function maybe(o: { byHand?: boolean; slip?: string; quantity?: number } = {}) {
  const w = await tillWorld(app)
  let id: string
  if (o.quantity) {
    id = String((await w.sell(o.quantity)).json.transaction._id)
    await Invoice.updateOne({ _id: id }, {
      $set: { 'register.fiscal.state': 'failed', 'register.receiptError': 'no answer' },
      $unset: { 'register.fiscal.printedAt': 1, 'register.printedAt': 1, 'register.fiscal.receiptNo': 1, 'register.fiscalReceiptNumber': 1 },
    }).exec()
    w.sim!.receipts.length = 0
  } else id = await failed(w)
  w.sim!.lastDocNumber = 60
  if (o.byHand) expect((await settle(w, id, { printed: true, byHand: true, ...(o.slip ? { receiptNumber: o.slip, printedAt: slipNow() } : {}) })).status).toBe(200)
  await Invoice.updateOne({ _id: id }, {
    $set: {
      ...(o.byHand ? {} : { 'register.settled.printed': false, 'register.settled.by': w.user._id, 'register.settled.at': new Date() }),
      'register.settled.mayHavePrinted': { at: new Date() },
    },
  }).exec()
  return { w, id }
}
const own = (w: TillWorld, id: string, body: Record<string, unknown>) => settle(w, id, { ownReceipt: true, ...body })
const became = (w: TillWorld, id: string, cameOut: string) => own(w, id, { printed: true, cameOut })
const number = (receiptNumber: string) => ({ printed: true, receiptNumber, printedAt: slipNow() })
/** LGR's own receipt, typed as `its` and said to be reversed on the device. */
async function reversed(w: TillWorld, id: string, its = '41') {
  expect((await own(w, id, { printed: true, receiptNumber: its })).status).toBe(200)
  expect((await became(w, id, 'reversed')).status).toBe(200)
}
/** The run that printed it wakes, and has the device's word for its number. */
const proved = async (id: string, its?: string) => {
  const d = await read(id)
  return recordPrinted({ ...d, register: { ...d.register, fiscal: { ...d.register.fiscal, attemptedAt: new Date(0) } } }, its)
}
const part = async (w: TillWorld, id: string) => {
  const r = await w.storno(id, undefined, { lines: [{ lineId: String((await read(id)).lines[0]._id), quantity: 1 }] })
  expect(r.status).toBe(200)
}
const entries = (id: string, action: string): Promise<any[]> => AuditLog.find({ entityId: new Invoice.base.Types.ObjectId(id), action }).sort({ _id: 1 }).lean().exec() as any
const money = async (w: TillWorld) => { const s = await sessionOf(w); return [s.totalCash, s.transactionCount, (await w.stock()).quantity, printed(w)] }
const cited = (w: TillWorld) => w.sim!.receipts.filter(r => !r.voided).at(-1)?.header[5]
/** All of a document but the device's own word for a receipt beside it. */
const besideItsWord = ({ updatedAt: _, register: { provedReceipts: __, ...register }, ...doc }: any) => ({ ...doc, register })
const REFUSED = { status: 409, json: { code: 'receipt_number_reversed' } }

describe('the device proves a receipt a person said was reversed (#1632)', () => {
  it('beside one by hand: nothing of what they said changes, and nothing is asked again', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await reversed(w, id)
    const was = await read(id)
    await proved(id, '0000041')
    expect(besideItsWord(await read(id))).toEqual(besideItsWord(was))
    // That it did is a fact all the same.
    expect((await read(id)).register.provedReceipts).toEqual(['0000041'])
    expect((await entries(id, 'receipt_printed_twice')).map(t => t.changes[0].newValue)).toEqual(['0000041'])
    expect(await settle(w, id, number('41'))).toMatchObject(REFUSED)
    expect((await w.storno(id)).status).toBe(200)
    expect(cited(w)).toBe('50')
  })

  it('of a sale settled "not printed", a part of it reversed: it is not made the sale\'s own, and the next storno cites nothing', async () => {
    const { w, id } = await maybe({ quantity: 2 })
    await part(w, id)
    await reversed(w, id)
    const [was, before] = [await read(id), await money(w)]
    await proved(id, '0000041')
    expect(besideItsWord(await read(id))).toEqual(besideItsWord(was))
    expect(await money(w)).toEqual(before)
    await part(w, id)
    expect(printed(w)).toBe(0)
  })

  it('its number could not be read: it may be the reversed one, so the sale does not stand printed by it, and a person is asked', async () => {
    const { w, id } = await maybe({ quantity: 2 })
    await part(w, id)
    await reversed(w, id)
    await proved(id)
    expect((await read(id)).register.fiscal.state).toBe('failed')
    expect(await fiscalOf(w, id)).toMatchObject({ alsoPrinted: { receiptNumber: '41', said: 'reversed' }, cameOut: { at: expect.any(String) } })
  })

  it('only the counter says so: nothing is asked again', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await reversed(w, id)
    await Bun.sleep(5)
    const was = await read(id)
    await recordUnproved(was, { state: 'unknown', maybe: '0000041', error: 'x', receiptError: 'x' })
    expect(await read(id)).toEqual(was)
  })

  for (const [what, place, o] of [['one by hand', 'settled', { byHand: true, slip: '50' }], ['the number on record', 'fiscal', {}]] as const) it(`beside ${what}, while they say it: what they said stands`, async () => {
    const { w, id } = await maybe(o)
    expect((await own(w, id, number('41'))).status).toBe(200)
    if (place === 'fiscal') await proved(id, '0000044')
    const its = place === 'fiscal' ? '0000044' : '0000041'
    const say = () => (place === 'fiscal' ? settle(w, id, { printed: true, cameOut: 'reversed' }) : became(w, id, 'reversed'))
    await around(u => !!u.$set?.[`register.${place}.alsoPrinted`], say, () => proved(id, its))
    expect((await read(id)).register[place].alsoPrinted).toMatchObject({ said: { answer: 'reversed' } })
    expect(await settle(w, id, number(its))).toMatchObject(REFUSED)
  })

  for (const place of ['settled', 'fiscal'] as const) it(`beside (${place}), said while the device proves another one: its number is kept`, async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    const at = new Date()
    // The sale stands printed by LGR's word for the second place, and by a person's for the first.
    await Invoice.updateOne({ _id: id }, { $set: { [`register.${place}.alsoPrinted`]: { at, receiptNumber: '0000041' }, ...(place === 'fiscal' ? { 'register.settled.byHand': false } : {}) } }).exec()
    const say = () => settle(w, id, { printed: true, ...(place === 'settled' ? { ownReceipt: true } : {}), cameOut: 'reversed' })
    await around(u => !!u.$set?.[`register.${place}.alsoPrinted`], say, () => proved(id, '0000044'))
    const now = await read(id)
    expect([now.register[place].alsoPrinted.receiptNumber, now.register.reversedReceipts]).toEqual(['0000044', ['0000041']])
    expect(await settle(w, id, number('41'))).toMatchObject(REFUSED)
  })

  it('not the last one beside, of a sale settled "not printed": neither its number nor one that could not be read makes the sale printed', async () => {
    const { w, id } = await maybe({ quantity: 2 })
    await part(w, id)
    await reversed(w, id)
    await Bun.sleep(5)
    await recordUnproved(await read(id), { state: 'unknown', maybe: '0000044', error: 'x', receiptError: 'x' })
    expect((await own(w, id, { printed: true, receiptNumber: '44' })).status).toBe(200)
    expect((await became(w, id, 'none')).status).toBe(200)
    expect((await read(id)).register).toMatchObject({ reversedReceipts: ['41'], settled: { alsoPrinted: { receiptNumber: '44', said: { answer: 'none' } } } })
    for (const its of ['0000041', undefined]) {
      await proved(id, its)
      expect((await read(id)).register).toMatchObject({ fiscal: { state: 'failed' }, settled: { printed: false } })
      expect((await read(id)).register.fiscalReceiptNumber).toBeUndefined()
    }
    await part(w, id)
    expect(printed(w)).toBe(0)
  })

  it('one a person said is not there, and the device proves that it is: that is news, and is asked about', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    expect((await became(w, id, 'none')).status).toBe(200)
    await proved(id, '0000041')
    expect((await fiscalOf(w, id)).alsoPrinted).toEqual({ receiptNumber: '0000041', at: expect.any(String) })
    expect(await entries(id, 'came_out_checked')).toHaveLength(1)
  })
})

describe('a number once said to be reversed stays refused, whatever came out after it (#1632)', () => {
  for (const then of ['reversed', 'none', undefined]) it(`LGR's own beside one by hand, and one more after it, ${then ? `said "${then}"` : 'not answered'}`, async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await reversed(w, id)
    await proved(id, '0000044')
    expect((await fiscalOf(w, id)).alsoPrinted).toMatchObject({ receiptNumber: '0000044' })
    if (then) expect((await became(w, id, then)).status).toBe(200)
    const was = await read(id)
    for (const typed of ['41', '0041']) expect(await settle(w, id, number(typed))).toMatchObject(REFUSED)
    // Nor does the device's word for it ask anything any more.
    await proved(id, '0000041')
    expect(besideItsWord(await read(id))).toEqual(besideItsWord(was))
    expect((await w.storno(id)).status).toBe(200)
    expect(cited(w)).toBe('50')
  })

  it('one more that a person found, off its slip, the same', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await reversed(w, id)
    await Bun.sleep(5)
    await recordUnproved(await read(id), { state: 'unknown', maybe: '0000044', error: 'x', receiptError: 'x' })
    await reversed(w, id, '44')
    for (const typed of ['41', '44']) expect(await settle(w, id, number(typed))).toMatchObject(REFUSED)
  })

  it('and once its sale has another receipt: one by hand, and one more after that', async () => {
    const { w, id } = await maybe({})
    await Invoice.updateOne({ _id: id }, { $set: { 'register.reversedReceipts': ['0000041'] } }).exec()
    expect(await settle(w, id, { byHand: true, ...number('41') })).toMatchObject(REFUSED)
    expect(await own(w, id, number('41'))).toMatchObject(REFUSED)
    expect((await settle(w, id, { byHand: true, ...number('50') })).status).toBe(200)
    expect(await settle(w, id, number('41'))).toMatchObject(REFUSED)
  })

  it('of a payment, beside the number on record', async () => {
    const w = await tillWorld(app)
    await (await payment(w)).press()
    const id = String((await the(w, 'payment_receipt'))._id)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.settled': { printed: true, by: w.user._id, at: new Date(), receiptNumber: '101' } } }).exec()
    w.sim!.lastDocNumber = 800
    for (const its of ['0000777', '0000778']) {
      await proved(id, its)
      expect((await settle(w, id, { printed: true, cameOut: 'reversed' })).status).toBe(200)
    }
    for (const typed of ['777', '778']) expect(await settle(w, id, { printed: true, receiptNumber: typed })).toMatchObject(REFUSED)
    expect((await settle(w, id, { printed: true, receiptNumber: '779' })).status).toBe(200)
  })

  it('what is kept of them is bounded: the last fifty', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await reversed(w, id)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.reversedReceipts': Array.from({ length: 50 }, (_, i) => String(1000 + i)) } }).exec()
    await proved(id, '0000044')
    const kept = (await read(id)).register.reversedReceipts
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([50, '1001', '41'])
  })

  it('it counts as taken for another sale, as one that stands beside does', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await reversed(w, id)
    await proved(id, '0000044')
    const other = await failed(w, 'key-of-the-second-sale')
    w.sim!.lastDocNumber = 60
    expect((await settle(w, other, { byHand: true, ...number('41') })).json.code).toBe('receipt_number_taken')
  })
})

describe('"reversed", said while another person types that number (#1632)', () => {
  const PRESSES = { cash_sale: sale, cash_storno: storno, payment_receipt: payment }
  for (const kind of ['cash_sale', 'cash_storno', 'payment_receipt'] as const) it(`for a ${kind} in doubt: one of the two is heard`, async () => {
    const w = await tillWorld(app)
    await (await PRESSES[kind](w)).press()
    const id = String((await the(w, kind))._id)
    await Invoice.updateOne({ _id: id }, {
      $set: { 'register.fiscal.state': 'unknown', 'register.fiscal.inDoubt': true, 'register.fiscal.alsoPrinted': { at: new Date(), receiptNumber: '0000777' }, leaseUntil: new Date(Date.now() - 1000) },
      $unset: { completedAt: 1, 'register.fiscalReceiptNumber': 1, 'register.fiscal.receiptNo': 1, 'register.sessionTotalsApplied': 1 },
    }).exec()
    w.sim!.lastDocNumber = 800
    let said: any
    const typed = await around(u => !!u.$set?.['register.settled']?.printed, async () => { said = await settle(w, id, { printed: true, cameOut: 'reversed' }) }, () => settle(w, id, { printed: true, receiptNumber: '777' }))
    expect(said.status).toBe(200)
    expect(typed).toMatchObject(REFUSED)
    expect((await read(id)).register).toMatchObject({ fiscal: { state: 'unknown', inDoubt: true, alsoPrinted: { said: { answer: 'reversed' } } } })
    expect((await settle(w, id, { printed: true, receiptNumber: '778' })).status).toBe(200)
  })

  it('for a payment\'s receipt that only the counter says printed: its refund does not cite the reversed one', async () => {
    const w = await tillWorld(app)
    const r = await refund(w)
    const id = String((await the(w, 'payment_receipt'))._id)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.inDoubt': true, 'register.fiscal.error': 'counter only', 'register.receiptError': 'x' } }).exec()
    await proved(id, '0000050')
    w.sim!.lastDocNumber = 60
    const typed = await around(u => !!u.$set?.['register.settled']?.printed, () => settle(w, id, { printed: true, cameOut: 'reversed' }), () => settle(w, id, { printed: true, receiptNumber: '50' }))
    expect(typed).toMatchObject(REFUSED)
    expect((await r.press()).status).toBe(200)
    expect((await r.its())?.register?.storno?.originalReceiptNumber).not.toBe('50')
  })

  it('for one by hand, and for LGR\'s own that becomes the sale\'s, of the receipt that came out beside its number', async () => {
    for (const [body, write] of [[{ byHand: true }, (u: any) => !!u.$set?.['register.settled']?.byHand], [{ ownReceipt: true }, (u: any) => !!u.$set?.['register.settled']?.receiptNumber]] as const) {
      const { w, id } = await maybe()
      await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.alsoPrinted': { at: new Date(), receiptNumber: '0000044' } } }).exec()
      const typed = await around(write, () => settle(w, id, { printed: true, cameOut: 'reversed' }), () => settle(w, id, { ...body, ...number('44') }))
      expect(typed).toMatchObject(REFUSED)
      expect((await read(id)).register.fiscal.state).toBe('failed')
    }
  })

  it('while the number of LGR\'s own beside it is corrected: "reversed" stands', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    const typed = await around(u => !!u.$set?.['register.settled.alsoPrinted'], () => became(w, id, 'reversed'), () => own(w, id, { printed: true, receiptNumber: '43', corrects: '41' }))
    expect(typed).toMatchObject({ status: 409, json: { code: 'own_receipt_answered' } })
    expect((await read(id)).register.settled.alsoPrinted).toMatchObject({ receiptNumber: '41', said: { answer: 'reversed' } })
  })
})

describe('the slip of another device with the number of the reversed one (#1636)', () => {
  // A receipt number is unique on its own device alone, and a sale's is of the device its УНП names: its storno belongs there.
  it('is refused with the device it has to be of, and the receipt printed there after it is taken and reversed', async () => {
    const { w, id } = await maybe({ byHand: true })
    await proved(id, '0000041')
    expect((await became(w, id, 'reversed')).status).toBe(200)
    const device = (await read(id)).register.fiscalDeviceNumber
    expect(device).toBeTruthy()
    // The slip of the other device says 41 as well. Confirming it changes nothing, and the device's own number is nobody's to remove.
    for (const typed of [number('41'), { ...number('41'), confirmNumber: true }]) {
      const res = await settle(w, id, typed)
      expect(res).toMatchObject({ status: 409, json: { code: 'receipt_number_reversed', deviceNumbers: [device] } })
      expect(res.json.message).toContain(`print the receipt by hand on ${device}`)
    }
    expect((await own(w, id, { printed: true, takeBack: '41' })).status).toBe(409)
    expect((await w.storno(id)).json.code).toBe('sale_number_missing')
    // The way out it names: by hand on the sale's own device.
    expect((await settle(w, id, number('42'))).status).toBe(200)
    expect((await w.storno(id)).status).toBe(200)
    expect(cited(w)).toBe('42')
  })

  /** Refused in the words that ask for no receipt by hand. */
  const noAdvice = (res: any) => {
    expect(res).toMatchObject(REFUSED)
    expect(res.json.deviceNumbers).toBeUndefined()
    expect(res.json.message).not.toContain('by hand')
  }
  const askedAgain = async (id: string) => { await Bun.sleep(5); await recordUnproved(await read(id), { state: 'unknown', error: 'x', receiptError: 'x' }) }

  it('of a sale whose receipt by hand has its number, typed for LGR\'s own: no second receipt is asked for', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await reversed(w, id)
    await askedAgain(id)
    noAdvice(await own(w, id, { printed: true, receiptNumber: '41' }))
    // Nor when that number is corrected.
    noAdvice(await settle(w, id, number('41')))
  })

  it('of a sale reversed already, with nothing printed: a receipt by hand would be taken by nothing', async () => {
    const { w, id } = await maybe()
    expect((await w.storno(id)).status).toBe(200)
    await reversed(w, id)
    await askedAgain(id)
    noAdvice(await own(w, id, { printed: true, receiptNumber: '41' }))
  })

  it('of a sale that names no device: there is none to name', async () => {
    const { w, id } = await maybe({ byHand: true })
    await Invoice.updateOne({ _id: id }, { $set: { 'register.reversedReceipts': ['41'] }, $unset: { 'register.fiscalDeviceNumber': 1 } }).exec()
    noAdvice(await settle(w, id, number('41')))
  })

  it('of one said to be by hand only now: the device is named there too', async () => {
    const { w, id } = await maybe()
    await Invoice.updateOne({ _id: id }, { $set: { 'register.reversedReceipts': ['41'] } }).exec()
    expect(await settle(w, id, { byHand: true, ...number('41') })).toMatchObject({ status: 409, json: { code: 'receipt_number_reversed', deviceNumbers: ['ED123456'] } })
    expect((await settle(w, id, { byHand: true, ...number('42') })).status).toBe(200)
  })

  it('of a storno and a payment, which nobody prints by hand elsewhere, no device is said', async () => {
    for (const [kind, make] of [['cash_storno', storno], ['payment_receipt', payment]] as const) {
      const w = await tillWorld(app)
      await (await make(w)).press()
      const id = String((await the(w, kind))._id)
      await Invoice.updateOne({ _id: id }, { $set: { 'register.reversedReceipts': ['41'], 'register.fiscal.state': 'unknown', 'register.fiscal.inDoubt': true }, $unset: { completedAt: 1, 'register.fiscalReceiptNumber': 1 } }).exec()
      const res = await settle(w, id, { printed: true, receiptNumber: '41' })
      noAdvice(res)
    }
  })
})

describe('a number typed wrong for LGR\'s own receipt is taken back (#1632)', () => {
  const back = (w: TillWorld, id: string, takeBack: string) => own(w, id, { printed: true, takeBack })
  const taken = (id: string) => entries(id, 'own_number_taken_back')

  it('the real number of the one by hand is typed then, and the sale is reversed; no money moved by it, and the trail has it all', async () => {
    const { w, id } = await maybe({ byHand: true })
    await reversed(w, id, '52')
    // The dead end: the slip printed by hand says 52.
    expect(await settle(w, id, number('52'))).toMatchObject(REFUSED)
    expect((await w.storno(id)).json.code).toBe('sale_number_missing')
    expect((await fiscalOf(w, id)).takeBack).toEqual(['52'])

    const before = await money(w)
    const r = await back(w, id, '52')
    expect(r.status).toBe(200)
    expect(r.json.document.row.fiscal).toMatchObject({ byHand: true, numberMissing: true, alsoPrinted: { at: expect.any(String), correctable: true } })
    expect([r.json.document.row.fiscal.alsoPrinted.receiptNumber, r.json.document.row.fiscal.alsoPrinted.said, r.json.document.row.fiscal.takeBack]).toEqual([undefined, undefined, undefined])
    expect(await money(w)).toEqual(before)
    const [entry, ...more] = await taken(id)
    expect([more, String(entry.userId), entry.changes.map((c: any) => [c.field, c.oldValue, c.newValue])]).toEqual([[], String(w.user._id), [['receiptNumber', '52', null], ['secondReceipt', 'reversed', null]]])
    expect(await entries(id, 'came_out_checked')).toHaveLength(1)

    expect((await settle(w, id, number('52'))).status).toBe(200)
    expect((await own(w, id, { printed: true, receiptNumber: '51', corrects: '' })).status).toBe(200)
    expect((await became(w, id, 'reversed')).status).toBe(200)
    expect((await w.storno(id)).status).toBe(200)
    expect(cited(w)).toBe('52')
  })

  it('one more came out after it: the earlier number is taken back all the same, and what stands beside stays', async () => {
    const { w, id } = await maybe({ byHand: true })
    await reversed(w, id, '52')
    await proved(id, '0000044')
    expect((await fiscalOf(w, id)).takeBack).toEqual(['52'])
    expect((await back(w, id, '0052')).status).toBe(200)
    expect((await fiscalOf(w, id)).alsoPrinted).toMatchObject({ receiptNumber: '0000044' })
    expect((await settle(w, id, number('52'))).status).toBe(200)
  })

  const TURNED = { status: 409, json: { code: 'came_out_answered' } }
  for (const kept of [false, true]) it(`the device proves it at that moment, ${kept ? 'one more beside it since' : 'the one that stands beside'}: a number the device gave stays, whichever is written first`, async () => {
    const world = async () => {
      const { w, id } = await maybe({ byHand: true })
      await reversed(w, id, '52')
      if (kept) await proved(id, '0000044')
      return { w, id }
    }
    const taking = (u: any) => !!u.$unset?.['register.settled.alsoPrinted.said'] || !!u.$pull?.['register.reversedReceipts']
    const proving = (u: any) => !!u.$push?.['register.provedReceipts']
    // The proof first: its word is on the document, whether its entry is on the trail yet or not.
    const a = await world()
    const r = await around(taking, async () => {
      await proved(a.id, '0000052')
      await AuditLog.deleteMany({ action: 'receipt_printed_twice' }).exec()
    }, () => back(a.w, a.id, '52'))
    expect(r).toMatchObject(TURNED)
    expect(await taken(a.id)).toHaveLength(0)
    expect((await fiscalOf(a.w, a.id)).takeBack).toBeUndefined()
    expect(await settle(a.w, a.id, number('52'))).toMatchObject(REFUSED)
    // The person first: then the device's receipt stands beside, as one nobody answered for, and its number is nobody's to correct.
    const b = await world()
    let said: any
    await around(proving, async () => { said = await back(b.w, b.id, '52') }, () => proved(b.id, '52'))
    expect(said.status).toBe(200)
    const its = (await fiscalOf(b.w, b.id)).alsoPrinted
    expect(its).toEqual({ receiptNumber: '52', at: expect.any(String) })
    expect((await became(b.w, b.id, 'reversed')).status).toBe(200)
    expect(await back(b.w, b.id, '52')).toMatchObject(TURNED)
  }, 60_000)

  it('never what the device gave of a sale settled "not printed", by the document or by the trail of one from before', async () => {
    for (const forget of ['trail', 'document'] as const) {
      const { w, id } = await maybe({ quantity: 2 })
      await part(w, id)
      await reversed(w, id)
      await proved(id, '0000041')
      expect(await entries(id, 'receipt_came_out')).toHaveLength(1)
      // The storno of that part was given up since, so nothing cites the sale.
      await Invoice.updateOne({ _id: id }, { $unset: { 'register.stornoState': 1, 'register.stornoClaims': 1, 'register.stornoedBy': 1, 'register.refundClaims': 1, ...(forget === 'document' ? { 'register.provedReceipts': 1 } : {}) } }).exec()
      if (forget === 'trail') await AuditLog.deleteMany({ action: 'receipt_came_out' }).exec()
      expect((await fiscalOf(w, id)).takeBack).toBeUndefined()
      expect(await back(w, id, '41')).toMatchObject(TURNED)
    }
  }, 60_000)

  it('never one nobody typed, though nothing says that the device gave it', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    await Invoice.updateOne({ _id: id }, { $set: { 'register.settled.alsoPrinted': { at: new Date(), receiptNumber: '0000041' } } }).exec()
    expect((await became(w, id, 'reversed')).status).toBe(200)
    expect((await fiscalOf(w, id)).takeBack).toBeUndefined()
    expect(await back(w, id, '41')).toMatchObject(TURNED)
  })

  it('taken back by another person at that moment, and typed again: what they typed stands', async () => {
    const { w, id } = await maybe({ byHand: true })
    await reversed(w, id, '52')
    await around(u => !!u.$unset?.['register.settled.alsoPrinted.said'], async () => {
      expect((await back(w, id, '52')).status).toBe(200)
      expect((await own(w, id, { printed: true, receiptNumber: '52', corrects: '' })).status).toBe(200)
    }, () => back(w, id, '52'))
    expect((await read(id)).register.settled.alsoPrinted).toEqual({ at: expect.any(Date), receiptNumber: '52' })
    expect(await taken(id)).toHaveLength(1)
  })

  it('taken back while another person types the number of one more: it is not kept as reversed', async () => {
    const { w, id } = await maybe({ byHand: true })
    await reversed(w, id, '52')
    await Bun.sleep(5)
    await recordUnproved(await read(id), { state: 'unknown', maybe: '0000044', error: 'x', receiptError: 'x' })
    await around(u => !!u.$set?.['register.settled.alsoPrinted'], () => back(w, id, '52'), () => own(w, id, { printed: true, receiptNumber: '44' }))
    expect((await read(id)).register.reversedReceipts).toBeUndefined()
    expect((await settle(w, id, number('52'))).status).toBe(200)
  })

  it('the page is told before they say "reversed" whether that can be undone: only of a number a person typed, and until something cites the sale', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    const beside = async () => (await fiscalOf(w, id)).alsoPrinted
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    expect(await beside()).toMatchObject({ receiptNumber: '41', mayTakeBack: true })
    expect((await w.storno(id)).status).toBe(200)
    expect((await beside()).mayTakeBack).toBeUndefined()
    const given = await maybe({ byHand: true, slip: '50' })
    await proved(given.id, '0000041')
    expect((await fiscalOf(given.w, given.id)).alsoPrinted.mayTakeBack).toBeUndefined()
    const nameless = await maybe({ byHand: true, slip: '50' })
    await proved(nameless.id)
    expect((await fiscalOf(nameless.w, nameless.id)).alsoPrinted).toEqual({ at: expect.any(String), correctable: true })
  }, 60_000)

  it('pressed twice and at once: one answer and one entry', async () => {
    const { w, id } = await maybe({ byHand: true })
    await reversed(w, id, '52')
    expect((await Promise.all([back(w, id, '52'), back(w, id, '52')])).map(r => r.status)).toEqual([200, 200])
    expect((await back(w, id, '52')).status).toBe(200)
    expect(await taken(id)).toHaveLength(1)
  })

  it('never what the device gave LGR or confirmed, nor a number nobody typed, nor one that is not said to be reversed', async () => {
    const a = await maybe({ byHand: true, slip: '50' })
    await proved(a.id, '0000041')
    expect((await became(a.w, a.id, 'reversed')).status).toBe(200)
    const b = await maybe({ byHand: true, slip: '50' })
    await reversed(b.w, b.id)
    await proved(b.id, '0000041')
    const c = await maybe({ byHand: true, slip: '50' })
    expect((await own(c.w, c.id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    for (const { w, id } of [a, b, c]) {
      const was = await read(id)
      expect((await fiscalOf(w, id)).takeBack).toBeUndefined()
      for (const its of ['41', '50', 'x', '']) expect(await back(w, id, its)).toMatchObject({ status: 409, json: { code: 'came_out_answered' } })
      expect(await read(id)).toEqual(was)
    }
  }, 60_000)

  it('not once a storno or an invoice cites the sale\'s number, one made at that moment too', async () => {
    const a = await maybe({ byHand: true, slip: '50' })
    await reversed(a.w, a.id)
    expect((await a.w.storno(a.id)).status).toBe(200)
    const b = await maybe({ byHand: true, slip: '50' })
    await reversed(b.w, b.id)
    const contact = await createTestContact(b.w.oid)
    expect((await b.w.call('POST', `/invoices/${b.id}/to-invoice`, { contactId: String(contact._id), issue: true })).status).toBe(200)
    for (const { w, id } of [a, b]) {
      expect((await fiscalOf(w, id)).takeBack).toBeUndefined()
      expect((await back(w, id, '41')).json.code).toBe('receipt_number_cited')
    }
    const c = await maybe({ byHand: true, slip: '50' })
    await reversed(c.w, c.id)
    const r = await around(u => !!u.$unset?.['register.settled.alsoPrinted.said'], async () => { expect((await c.w.storno(c.id)).status).toBe(200) }, () => back(c.w, c.id, '41'))
    expect(r.json.code).toBe('receipt_number_cited')
    expect((await read(c.id)).register.settled.alsoPrinted).toMatchObject({ receiptNumber: '41', said: { answer: 'reversed' } })
  }, 60_000)

  it('by the right of the settle door, in its own shop, and with its entry on the trail or not at all', async () => {
    const { w, id } = await maybe({ byHand: true })
    await reversed(w, id, '52')
    const was = await read(id)
    const cashier = await w.tokenAs('seller')
    expect((await w.call('POST', `/cash-register/documents/${id}/settle`, { printed: true, ownReceipt: true, takeBack: '52' }, undefined, cashier)).status).toBe(403)
    const other = await tillWorld(app)
    expect((await back(other, id, '52')).status).toBe(404)
    const real = AuditLog.insertMany
    ;(AuditLog as any).insertMany = async () => { throw new Error('no trail') }
    try { expect((await back(w, id, '52')).status).toBeGreaterThanOrEqual(500) } finally { (AuditLog as any).insertMany = real }
    expect(await read(id)).toEqual(was)
  })
})
