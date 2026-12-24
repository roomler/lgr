import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice } from 'db/models'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { sessionOf } from '../helpers/receipt-world'
import { fiscalOf, settle, slipNow } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { failed, printed, read } from '../helpers/unsent-world'

/**
 * #1617: LGR's own receipt of a sale may have come out after a person settled it (`register.settled.mayHavePrinted`). Whoever may
 * settle looks at the device and says that there is none, or its number; LGR reverses nothing by it.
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
const trail = (id: string): Promise<any[]> => AuditLog.find({ entityId: new Invoice.base.Types.ObjectId(id), action: 'own_receipt_checked' }).lean().exec() as any
/** Everything but what is said of LGR's own receipt. */
const besides = async (w: TillWorld, id: string) => {
  const { updatedAt: _u, ...doc } = await read(id)
  const { mayHavePrinted: _m, alsoPrinted: _a, ...settled } = doc.register.settled
  const s = await sessionOf(w)
  return JSON.stringify([{ ...doc, register: { ...doc.register, settled } }, s.totalCash, s.transactionCount, (await w.stock()).quantity, printed(w)])
}

for (const [what, o] of [['settled as not printed', {}], ['printed by hand', { byHand: true, slip: '50' }], ['printed by hand, with no number yet', { byHand: true }]] as const) describe(`a sale ${what} (#1617)`, () => {
  it('there is none: its page asks no more, the trail says who looked, and nothing else changes', async () => {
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

  it('its number: it stands beside what was said, for a person to reverse, and nothing else changes', async () => {
    const { w, id } = await maybe(o)
    const was = await besides(w, id)
    const r = await own(w, id, { printed: true, receiptNumber: '41' })
    expect(r.status).toBe(200)
    expect(r.json.document.row.fiscal.alsoPrinted).toEqual({ receiptNumber: '41', at: expect.any(String) })
    expect(r.json.document.row.fiscal.mayHavePrinted).toBeUndefined()
    expect(await besides(w, id)).toBe(was)
    expect((await trail(id)).map(t => [String(t.userId), t.changes.map((c: any) => [c.field, c.newValue])])).toEqual([[String(w.user._id), [['printed', 'yes'], ['receiptNumber', '41']]]])
    expect(await Invoice.countDocuments({ orgId: w.oid, type: 'cash_storno' })).toBe(0)
  })

  for (const [body, opposite] of [[{ printed: false }, { printed: true, receiptNumber: '41' }], [{ printed: true, receiptNumber: '41' }, { printed: false }]]) {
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
    const both = await Promise.all([own(w, id, { printed: false }), own(w, id, { printed: true, receiptNumber: '41' })])
    expect(both.map(r => r.status).sort()).toEqual([200, 409])
    expect(await trail(id)).toHaveLength(1)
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
    expect((await own(w, id, { printed: true, receiptNumber: '99', confirmNumber: true })).status).toBe(200)
    expect((await trail(id))[0].changes.map((c: any) => c.field)).toContain('confirmedOver')
  })

  it('the number of the receipt by hand is that slip, and no second one', async () => {
    const { w, id } = await maybe({ byHand: true, slip: '50' })
    expect(await unchanged(id, () => own(w, id, { printed: true, receiptNumber: '0050' }))).toMatchObject({ status: 422, json: { code: 'own_receipt_is_by_hand' } })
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

  it('said to have come out, and then its sale printed by hand: both stay said; under its own number, there was one', async () => {
    const { w, id } = await maybe()
    expect((await own(w, id, { printed: true, receiptNumber: '41' })).status).toBe(200)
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
