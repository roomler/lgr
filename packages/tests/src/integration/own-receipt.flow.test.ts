import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice } from 'db/models'
import { receiptMoment } from 'services/biz/cash-register/in-doubt'
import { releaseStornoClaim } from 'services/biz/cash-register/register.service'
import { BULGARIAN_TIME_ZONE } from 'services/biz/local-day'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact } from '../helpers/factories'
import { sessionOf } from '../helpers/receipt-world'
import { around, fiscalOf, settle, slipNow } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { failed, printed, read } from '../helpers/unsent-world'

/**
 * #1617: LGR's own receipt of a sale may have come out after a person settled it (`register.settled.mayHavePrinted`). Whoever may
 * settle looks at the device and says that there is none, or its number. Of a sale settled "not printed" it is the sale's receipt
 * then; beside one by hand, or of a sale reversed meanwhile, it is said, for a person to reverse. LGR reverses nothing by it.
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

/** A sale whose receipt failed, settled so or printed by hand (with `slip`'s number), and LGR's own may have come out, as number 41. */
async function maybe(o: { byHand?: boolean; slip?: string } = {}) {
  const w = await tillWorld(app)
  const id = await failed(w)
  w.sim!.lastDocNumber = 60
  if (o.byHand) expect((await settle(w, id, { printed: true, byHand: true, ...(o.slip ? { receiptNumber: o.slip, printedAt: slipNow() } : {}) })).status).toBe(200)
  await Invoice.updateOne({ _id: id }, {
    $set: {
      ...(o.byHand ? {} : { 'register.settled.printed': false, 'register.settled.by': w.user._id, 'register.settled.at': new Date() }),
      'register.settled.mayHavePrinted': { at: new Date(), receiptNumber: '0000041' },
    },
  }).exec()
  return { w, id }
}
const own = (w: TillWorld, id: string, body: Record<string, unknown>) => settle(w, id, { ownReceipt: true, ...body })
/** It came out, with what its slip shows: a sale it becomes the receipt of takes all three, another its number. */
const cameOut = (number = '41', printedAt = slipNow()) => ({ printed: true, receiptNumber: number, printedAt })
/** A storno of it, with nothing printed: it was settled as not printed. */
const reversed = async (w: TillWorld, id: string) => { expect((await w.storno(id, 'its-storno')).status).toBe(200); expect(printed(w)).toBe(0) }
/** What the last receipt the device closed cites: its number, its date and time, and the УНП. */
const cited = (w: TillWorld) => { const { header } = w.sim!.receipts.filter(r => !r.voided).at(-1)!; return { number: header[5], at: header[6].slice(0, 16), unp: header[1] } }
const inShopTime = (iso: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: BULGARIAN_TIME_ZONE, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso)).replace(' ', 'T')
const trail = (id: string): Promise<any[]> => AuditLog.find({ entityId: new Invoice.base.Types.ObjectId(id), action: 'own_receipt_checked' }).lean().exec() as any
/** Everything but what is said of LGR's own receipt. */
const besides = async (w: TillWorld, id: string) => {
  const { updatedAt: _u, ...doc } = await read(id)
  const { mayHavePrinted: _m, alsoPrinted: _a, ...settled } = doc.register.settled
  const s = await sessionOf(w)
  return JSON.stringify([{ ...doc, register: { ...doc.register, settled } }, s.totalCash, s.transactionCount, (await w.stock()).quantity, printed(w)])
}

for (const [what, o] of [['settled as not printed', {}], ['printed by hand', { byHand: true, slip: '50' }], ['printed by hand, with no number yet', { byHand: true }]] as const) describe(`a sale ${what} (#1617)`, () => {
  it('there is none: its page asks no more, the trail says who looked, and the sale stays as it was', async () => {
    const { w, id } = await maybe(o)
    expect((await fiscalOf(w, id)).mayHavePrinted).toMatchObject({ receiptNumber: '0000041' })
    const was = await besides(w, id)
    const r = await own(w, id, { printed: false })
    expect(r.status).toBe(200)
    expect([r.json.document.row.fiscal.mayHavePrinted, r.json.document.row.fiscal.alsoPrinted]).toEqual([undefined, undefined])
    expect(await besides(w, id)).toBe(was)
    const [said, ...more] = await trail(id)
    expect(more).toEqual([])
    expect([String(said.userId), said.changes.map((c: any) => [c.field, c.oldValue, c.newValue])]).toEqual([String(w.user._id), [['printed', 'unknown', 'no'], ['receiptNumber', '0000041', null]]])
  })

  it('its number, beside one by hand or once the sale is reversed: for a person to reverse, and the sale stays as it was', async () => {
    const { w, id } = await maybe(o)
    if (!('byHand' in o)) await reversed(w, id)
    const was = await besides(w, id)
    const r = await own(w, id, { printed: true, receiptNumber: '41' })
    expect(r.status).toBe(200)
    expect(r.json.document.row.fiscal.alsoPrinted).toEqual({ receiptNumber: '41', at: expect.any(String), correctable: true })
    expect(r.json.document.row.fiscal.mayHavePrinted).toBeUndefined()
    expect(await besides(w, id)).toBe(was)
    expect((await trail(id)).map(t => [String(t.userId), t.changes.map((c: any) => [c.field, c.newValue])])).toEqual([[String(w.user._id), [['printed', 'yes'], ['receiptNumber', '41']]]])
  })

  it('beside it, typed wrong: corrected by naming the one it replaces, and on the trail with both', async () => {
    const { w, id } = await maybe(o)
    if (!('byHand' in o)) await reversed(w, id)
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    // Another page's, which never saw the number on record, and one that saw an older one.
    for (const stale of [{}, { corrects: '40' }]) expect((await own(w, id, { printed: true, receiptNumber: '42', ...stale })).json.code).toBe('own_receipt_answered')
    const was = await besides(w, id)
    expect((await own(w, id, { printed: true, receiptNumber: '42', corrects: '41' })).json.document.row.fiscal.alsoPrinted).toMatchObject({ receiptNumber: '42' })
    expect(await besides(w, id)).toBe(was)
    expect((await trail(id)).at(-1).changes.map((c: any) => [c.field, c.oldValue, c.newValue])).toEqual([['receiptNumber', '41', '42']])
    expect((await own(w, id, { printed: true, receiptNumber: '99', corrects: '42' })).json.code).toBe('receipt_number_off_device')
  })

  for (const [body, opposite] of [[{ printed: false }, cameOut()], [cameOut(), { printed: false }]] as Array<[any, any]>) {
    it(`"${body.printed ? 'its number' : 'none'}", pressed twice and at once: one answer, one entry, and the opposite is refused`, async () => {
      const { w, id } = await maybe(o)
      const both = await Promise.all([own(w, id, body), own(w, id, body)])
      expect(both.map(r => r.status)).toEqual([200, 200])
      expect((await own(w, id, body)).status).toBe(200)
      const was = await read(id)
      expect(await own(w, id, opposite)).toMatchObject({ status: 409, json: { code: 'own_receipt_answered' } })
      expect(await read(id)).toEqual(was)
      expect(await trail(id)).toHaveLength(1)
    })
  }

  it('two people who say the opposite at once: one is heard, and the other reads so', async () => {
    const { w, id } = await maybe(o)
    const both = await Promise.all([own(w, id, { printed: false }), own(w, id, cameOut())])
    expect(both.map(r => r.status).sort()).toEqual([200, 409])
    expect(await trail(id)).toHaveLength(1)
  })
})

describe('it did come out, of a sale settled as not printed: it is the sale\'s receipt (#1617)', () => {
  it('printed, with its number and the moment on its slip, and no money moves; its storno prints, and cites them', async () => {
    const { w, id } = await maybe()
    const was = await read(id)
    const money = async () => { const s = await sessionOf(w); return [s.totalCash, s.transactionCount, (await w.stock()).quantity, printed(w)] }
    const before = await money()
    const slip = cameOut('41')
    const r = await own(w, id, slip)
    expect(r.status).toBe(200)
    const { fiscal } = r.json.document.row
    expect(fiscal).toMatchObject({ state: 'printed', receiptNumber: '41', numberTyped: true, momentTyped: true })
    expect([fiscal.mayHavePrinted, fiscal.alsoPrinted, fiscal.failedReceipt, fiscal.byHand, fiscal.notSent]).toEqual([undefined, undefined, undefined, undefined, undefined])
    const now = await read(id)
    expect(now.register.settled).toEqual({ printed: true, by: w.user._id, at: expect.any(Date), receiptNumber: '41' })
    expect([now.register.receiptError, now.register.fiscal.error, now.register.fiscal.receiptNo, now.register.unp, now.total, now.invoiceNumber, now.leaseUntil])
      .toEqual([undefined, undefined, '41', was.register.unp, was.total, was.invoiceNumber, undefined])
    expect([inShopTime(receiptMoment(now).toISOString()), await money()]).toEqual([slip.printedAt, before])
    const [said, ...more] = await trail(id)
    expect(more).toEqual([])
    expect([String(said.userId), said.changes.map((c: any) => [c.field, c.oldValue, c.newValue])]).toEqual([String(w.user._id), [
      ['printed', 'unknown', 'yes'], ['receiptError', 'no answer', null], ['printedAt', null, now.register.printedAt.toISOString()], ['receiptNumber', '0000041', '41'],
    ]])
    expect((await w.storno(id)).status).toBe(200)
    expect([printed(w), cited(w)]).toEqual([1, { number: '41', at: slip.printedAt, unp: was.register.unp }])
  })

  it('its slip is asked for as one by hand is: its date and time, and not from before the sale', async () => {
    const { w, id } = await maybe()
    const was = await read(id)
    const early = `${Number(slipNow().slice(0, 4)) - 1}${slipNow().slice(4)}`
    for (const [printedAt, code] of [[undefined, 'receipt_moment_required'], [early, 'receipt_moment_before_sale']]) expect(await own(w, id, { ...cameOut(), printedAt })).toMatchObject({ status: 422, json: { code } })
    expect([await read(id), await trail(id)]).toEqual([was, []])
  })

  it('typed wrong, its number, its date and time are corrected like every typed one, until something cites them', async () => {
    const { w, id } = await maybe()
    await Invoice.collection.updateOne({ _id: new Invoice.base.Types.ObjectId(id) }, { $set: { createdAt: new Date(Date.now() - 3_600_000) } })
    expect((await own(w, id, cameOut())).status).toBe(200)
    const at = (await read(id)).register.printedAt
    expect((await settle(w, id, { printed: true, receiptNumber: '42' })).json.document.row.fiscal).toMatchObject({ receiptNumber: '42', momentTyped: true })
    expect((await read(id)).register.printedAt).toEqual(at)
    const earlier = inShopTime(new Date(Date.now() - 20 * 60_000).toISOString())
    expect((await settle(w, id, { printed: true, receiptNumber: '42', printedAt: earlier })).status).toBe(200)
    const now = await read(id)
    expect([inShopTime(now.register.printedAt.toISOString()), +now.register.fiscal.printedAt === +now.register.printedAt, now.register.settled.byHand]).toEqual([earlier, true, undefined])
    expect((await w.storno(id)).status).toBe(200)
    expect(cited(w)).toMatchObject({ number: '42', at: earlier })
    expect((await settle(w, id, { printed: true, receiptNumber: '43' })).json.code).toBe('receipt_number_cited')
  })

  for (const attemptedAt of [new Date(Date.now() - 60_000), null]) it(`one a person settled as printed ${attemptedAt ? 'at its attempt' : 'with no attempt on record'} has no moment of theirs: its number alone is corrected`, async () => {
    const { w, id } = await maybe()
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.state': 'unknown', ...(attemptedAt ? { 'register.fiscal.attemptedAt': attemptedAt } : {}) }, $unset: { 'register.settled': 1 } }).exec()
    expect((await settle(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    expect((await fiscalOf(w, id)).momentTyped).toBeUndefined()
    const at = (await read(id)).register.printedAt
    expect((await settle(w, id, { printed: true, receiptNumber: '42', printedAt: slipNow() })).status).toBe(200)
    expect((await read(id)).register).toMatchObject({ printedAt: at, fiscalReceiptNumber: '42' })
  })

  it('a refund that claims the sale stands in the way, as a storno does: its number stands beside', async () => {
    const { w, id } = await maybe()
    await Invoice.updateOne({ _id: id }, { $set: { 'register.refundClaims': [{ stornoId: new Invoice.base.Types.ObjectId(), rate: 20, cents: 100 }] } }).exec()
    expect((await own(w, id, cameOut())).status).toBe(200)
    expect((await read(id)).register).toMatchObject({ fiscal: { state: 'failed' }, settled: { printed: false, alsoPrinted: { receiptNumber: '41' } } })
  })

  it('reversed between the question and the answer: it stands beside, and the storno stays as it is', async () => {
    const { w, id } = await maybe()
    const r = await around(u => u.$set?.['register.settled']?.receiptNumber === '41', () => reversed(w, id), () => own(w, id, cameOut()))
    expect(r.status).toBe(200)
    expect((await read(id)).register).toMatchObject({ stornoState: 'full', fiscal: { state: 'failed' }, settled: { printed: false, alsoPrinted: { receiptNumber: '41' } } })
    expect(await trail(id)).toHaveLength(1)
  })

  it('said by hand between the question and the answer: two are on paper, and both are said', async () => {
    const { w, id } = await maybe()
    const byHand = () => settle(w, id, { printed: true, byHand: true, receiptNumber: '50', printedAt: slipNow() })
    expect((await around(u => u.$set?.['register.settled']?.receiptNumber === '41', byHand, () => own(w, id, cameOut()))).status).toBe(200)
    expect(await fiscalOf(w, id)).toMatchObject({ byHand: true, receiptNumber: '50', alsoPrinted: { receiptNumber: '41' } })
  })

  it('its request still finishing it: said so, and nothing is written; once it died, whoever says this finishes the sale', async () => {
    const { w, id } = await maybe()
    const lease = (ms: number) => Invoice.updateOne({ _id: id }, { $set: { leaseUntil: new Date(Date.now() + ms) }, $unset: { completedAt: 1 } }).exec()
    await lease(60_000)
    const was = await read(id)
    expect((await own(w, id, cameOut())).json.code).toBe('sale_in_progress')
    expect(await read(id)).toEqual(was)
    await lease(-1000)
    // And holds it while they do.
    let held: unknown
    expect((await around(u => !!u.$set?.completedAt, async () => { held = (await read(id)).leaseUntil > new Date() }, () => own(w, id, cameOut()))).status).toBe(200)
    expect(held).toBe(true)
    const now = await read(id)
    expect([!!now.completedAt, now.leaseUntil, now.register.fiscal.state]).toEqual([true, undefined, 'printed'])
    expect((await sessionOf(w)).totalCash).toBe(12)
  })

  it('beside a storno whose claim went back since: the correction makes it the sale\'s', async () => {
    const { w, id } = await maybe()
    await reversed(w, id)
    expect((await own(w, id, { printed: true, receiptNumber: '42' })).status).toBe(200)
    const sale = await read(id)
    await releaseStornoClaim(sale, sale.register.stornoedBy[0])
    expect((await own(w, id, { ...cameOut(), corrects: '42' })).status).toBe(200)
    expect((await read(id)).register).toMatchObject({ fiscal: { state: 'printed' }, settled: { printed: true, receiptNumber: '41' } })
    expect((await fiscalOf(w, id)).alsoPrinted).toBeUndefined()
  })

  it('its session closed since: the report it keeps stays, and still counts the sale as not printed; an open one counts it as printed', async () => {
    const { w, id } = await maybe()
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { closingBalance: 12 })).status).toBe(200)
    const kept = async () => { const s = await sessionOf(w); return [(await w.call('GET', `/trade/pos/session/${w.sessionId}/report`)).json, s.totalCash, s.status] }
    const was = await kept()
    expect(JSON.stringify(was[0])).toContain('"unprinted":1')
    expect((await own(w, id, cameOut())).status).toBe(200)
    expect(await kept()).toEqual(was)

    const open = await maybe()
    expect((await own(open.w, open.id, cameOut())).status).toBe(200)
    expect((await open.w.call('POST', `/trade/pos/session/${open.w.sessionId}/close`, { closingBalance: 12 })).status).toBe(200)
    expect(JSON.stringify((await open.w.call('GET', `/trade/pos/session/${open.w.sessionId}/report`)).json)).toContain('"unprinted":0')
  }, 60_000)

  it('an invoice made meanwhile stays as it is, and holds no correction up', async () => {
    const { w, id } = await maybe()
    const contact = await createTestContact(w.oid)
    expect((await w.call('POST', `/invoices/${id}/to-invoice`, { contactId: String(contact._id), issue: true })).status).toBe(200)
    const invoice = (): Promise<any> => Invoice.findOne({ orgId: w.oid, 'cashSaleRef.cashSaleId': new Invoice.base.Types.ObjectId(id) }).lean().exec() as any
    const was = await invoice()
    expect((await own(w, id, cameOut())).status).toBe(200)
    expect(await invoice()).toEqual(was)
    expect((await settle(w, id, { printed: true, receiptNumber: '42' })).status).toBe(200)
  })
})

describe('what the door asks of them (#1617)', () => {
  const unchanged = async (id: string, go: () => Promise<any>) => {
    const was = await read(id)
    const r = await go()
    expect(await read(id)).toEqual(was)
    expect(await trail(id)).toEqual([])
    return r
  }

  it('digits; a number the device has not reached only once confirmed, and that is on the trail', async () => {
    const { w, id } = await maybe()
    for (const receiptNumber of [undefined, '', 'abc']) expect((await unchanged(id, () => own(w, id, { printed: true, receiptNumber }))).json.code).toBe('receipt_number_required')
    expect(await unchanged(id, () => own(w, id, { printed: true, receiptNumber: '99' }))).toMatchObject({ status: 422, json: { code: 'receipt_number_off_device', last: 60 } })
    expect((await own(w, id, { ...cameOut('99'), confirmNumber: true })).status).toBe(200)
    expect((await trail(id))[0].changes.map((c: any) => c.field)).toContain('confirmedOver')
  })

  it('the number of the receipt by hand is that slip, and no second one', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    expect(await unchanged(id, () => own(w, id, { printed: true, receiptNumber: '0050' }))).toMatchObject({ status: 422, json: { code: 'own_receipt_is_by_hand' } })
  })

  for (const typed of ['50', '0050']) it(`its number corrected to the one of the receipt by hand (${typed}): there is one slip, taken as "there is none"`, async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    const was = await besides(w, id)
    const r = await own(w, id, { printed: true, receiptNumber: typed, corrects: '41' })
    expect(r.status).toBe(200)
    const { fiscal } = r.json.document.row
    expect([fiscal.byHand, fiscal.receiptNumber, fiscal.alsoPrinted, fiscal.mayHavePrinted]).toEqual([true, '50', undefined, undefined])
    expect(await besides(w, id)).toBe(was)
    const said = await trail(id)
    expect([String(said.at(-1).userId), said.at(-1).changes.map((c: any) => [c.field, c.oldValue, c.newValue])]).toEqual([String(w.user._id), [['printed', 'yes', 'no'], ['receiptNumber', '41', null]]])
    // Pressed again, and "there is none": the same answer. Its number: the other one.
    for (const same of [{ printed: true, receiptNumber: typed, corrects: '41' }, { printed: false }]) expect((await own(w, id, same)).status).toBe(200)
    expect((await own(w, id, { printed: true, receiptNumber: '42' })).json.code).toBe('own_receipt_answered')
    expect(await trail(id)).toHaveLength(said.length)
  })

  it('and not while the device holds a receipt open, nor from a page that saw another number', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    const was = await read(id)
    expect((await own(w, id, { printed: true, receiptNumber: '50', corrects: '40' })).json.code).toBe('own_receipt_answered')
    w.sim!.receipt = { voided: false } as any
    expect((await own(w, id, { printed: true, receiptNumber: '50', corrects: '41' })).json.code).toBe('receipt_open_on_device')
    expect(await read(id)).toEqual(was)
  })

  it('what the device told LGR after a person had said that there was none is not theirs to correct', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    expect((await own(w, id, { printed: false })).status).toBe(200)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.settled.alsoPrinted': { at: new Date(), receiptNumber: '0000041' } } }).exec()
    expect((await fiscalOf(w, id)).alsoPrinted.correctable).toBeUndefined()
    const was = await read(id)
    expect((await own(w, id, { printed: true, receiptNumber: '50', corrects: '0000041' })).json.code).toBe('own_receipt_answered')
    expect(await read(id)).toEqual(was)
  })

  it('a receipt open on the device: neither answer is final yet', async () => {
    const { w, id } = await maybe()
    w.sim!.receipt = { voided: false } as any
    for (const body of [{ printed: false }, { printed: true, receiptNumber: '41' }]) expect((await unchanged(id, () => own(w, id, body))).json.code).toBe('receipt_open_on_device')
  })

  it('a device that is away: "none" stands, a number waits until it can be checked', async () => {
    const { w, id } = await maybe()
    forgetDevices()
    expect((await unchanged(id, () => own(w, id, { printed: true, receiptNumber: '41' }))).json.code).toBe('receipt_number_unchecked')
    expect((await own(w, id, { printed: false })).status).toBe(200)
  })

  it('a sale nobody asks it of, and a person who may not settle', async () => {
    const w = await tillWorld(app)
    const id = String((await w.sell(1)).json.transaction._id)
    for (const body of [{ printed: false }, { printed: true, receiptNumber: '41' }]) expect((await unchanged(id, () => own(w, id, body))).json.code).toBe('receipt_not_in_doubt')
    const m = await maybe()
    const cashier = await m.w.tokenAs('seller')
    expect((await unchanged(m.id, () => m.w.call('POST', `/cash-register/documents/${m.id}/settle`, { ownReceipt: true, printed: false }, undefined, cashier))).status).toBe(403)
  })

  it('what the device told LGR of its second receipt is no person\'s to correct; with no number, one is brought', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    const stands = (receiptNumber?: string) => Invoice.updateOne({ _id: id }, { $set: { 'register.settled.alsoPrinted': { at: new Date(), ...(receiptNumber ? { receiptNumber } : {}) } }, $unset: { 'register.settled.mayHavePrinted': 1 } }).exec()
    await stands('0000041')
    expect((await fiscalOf(w, id)).alsoPrinted.correctable).toBeUndefined()
    expect((await unchanged(id, () => own(w, id, { printed: true, receiptNumber: '42', corrects: '0000041' }))).json.code).toBe('own_receipt_answered')
    await stands()
    expect((await fiscalOf(w, id)).alsoPrinted.correctable).toBe(true)
    expect((await own(w, id, { printed: true, receiptNumber: '42', corrects: '' })).status).toBe(200)
    expect((await fiscalOf(w, id)).alsoPrinted).toMatchObject({ receiptNumber: '42' })
  })

  it('said to stand beside, and then its sale printed by hand: both stay said; under its own number, there was one', async () => {
    const { w, id } = await maybe()
    // As a claim whose storno was never written leaves it, once it is let go.
    const claim = (stornoState: string) => Invoice.updateOne({ _id: id }, { $set: { 'register.stornoState': stornoState } }).exec()
    await claim('full')
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
    await claim('none')
    expect((await settle(w, id, { printed: true, byHand: true })).status).toBe(200)
    expect(await fiscalOf(w, id)).toMatchObject({ byHand: true, alsoPrinted: { receiptNumber: '41' } })
    expect((await settle(w, id, { printed: true, receiptNumber: '41', printedAt: slipNow() })).status).toBe(200)
    expect((await fiscalOf(w, id)).alsoPrinted).toBeUndefined()
  })

  it('its trail and its answer are one write: one that cannot be written leaves the question', async () => {
    const { w, id } = await maybe()
    const real = AuditLog.insertMany
    ;(AuditLog as any).insertMany = async () => { throw new Error('no room') }
    try { expect((await unchanged(id, () => own(w, id, { printed: false }))).status).toBe(500) } finally { (AuditLog as any).insertMany = real }
    expect((await own(w, id, { printed: false })).status).toBe(200)
  })
})
