import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, Invoice } from 'db/models'
import { recordPrinted } from 'services/biz/cash-register/record-printed'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { sessionOf } from '../helpers/receipt-world'
import { around, fiscalOf, payment, refund, sale, settle, storno, the } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { printed, read } from '../helpers/unsent-world'

/**
 * #1617: a receipt of a document came out that it does not stand printed with (`register.fiscal.alsoPrinted`): it stands with
 * another number, or it was given up as not printed. Whoever may settle looks, and says that there is no second receipt, or that
 * it was reversed on the device. The page says so from then on and asks nothing, and nothing else of the document changes.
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

/** The four that print, each done once. */
const KINDS: Record<string, (w: TillWorld) => Promise<any>> = {
  'a sale': async (w) => { await (await sale(w)).press(); return the(w, 'cash_sale') },
  'a storno': async (w) => { await (await storno(w)).press(); return the(w, 'cash_storno') },
  'a payment': async (w) => { await (await payment(w)).press(); return the(w, 'payment_receipt') },
  'a refund': async (w) => { const r = await refund(w); expect((await r.press()).status).toBe(200); return r.its() },
}
/** One a run of LGR's printed again, as number 777, after another run did, or after it was given up. */
const another = (doc: any, number = '0000777') => recordPrinted({ ...doc, register: { ...doc.register, fiscal: { ...doc.register.fiscal, attemptedAt: new Date(0) } } }, number)
async function cameOut(kind: string, voided = false) {
  const w = await tillWorld(app)
  const doc = await KINDS[kind](w)
  const id = String(doc._id)
  if (voided) await Invoice.updateOne({ _id: id }, { $set: { status: 'voided', 'register.fiscal.state': 'failed' }, $unset: { 'register.fiscalReceiptNumber': 1, 'register.fiscal.receiptNo': 1 } }).exec()
  await another(doc)
  expect((await fiscalOf(w, id)).cameOut).toEqual({ receiptNumber: '0000777', at: expect.any(String) })
  return { w, id, doc }
}
const say = (w: TillWorld, id: string, cameOut: string) => settle(w, id, { printed: true, cameOut })
const trail = (id: string): Promise<any[]> => AuditLog.find({ entityId: new Invoice.base.Types.ObjectId(id), action: 'came_out_checked' }).lean().exec() as any
/** Everything but what is said of the other receipt. */
const besides = async (w: TillWorld, id: string) => {
  const { updatedAt: _u, ...doc } = await read(id)
  const { alsoPrinted: _a, ...fiscal } = doc.register.fiscal
  const s = await sessionOf(w)
  return JSON.stringify([{ ...doc, register: { ...doc.register, fiscal } }, s.totalCash, s.transactionCount, (await w.stock()).quantity, printed(w)])
}
const unchanged = async (id: string, go: () => Promise<any>) => {
  const was = await read(id)
  const r = await go()
  expect(await read(id)).toEqual(was)
  expect(await trail(id)).toEqual([])
  return r
}

for (const kind of Object.keys(KINDS)) for (const voided of kind === 'a sale' ? [false] : [false, true]) {
  describe(`${kind} ${voided ? 'given up as not printed' : 'standing with another number'}, and its receipt came out (#1617)`, () => {
    for (const [answer, opposite] of [['none', 'reversed'], ['reversed', 'none']]) {
      it(`"${answer}": the page says it, the trail who, and no money, number or stock changes; the opposite is refused`, async () => {
        const { w, id } = await cameOut(kind, voided)
        const was = await besides(w, id)
        const r = await say(w, id, answer)
        expect(r.status).toBe(200)
        expect(r.json.document.row.fiscal.cameOut).toEqual({ receiptNumber: '0000777', at: expect.any(String), said: answer })
        expect(await besides(w, id)).toBe(was)
        expect((await read(id)).register.fiscal.alsoPrinted).toEqual({ at: expect.any(Date), receiptNumber: '0000777', said: { answer, by: w.user._id, at: expect.any(Date) } })
        const now = await read(id)
        expect((await say(w, id, answer)).status).toBe(200)
        expect(await say(w, id, opposite)).toMatchObject({ status: 409, json: { code: 'came_out_answered' } })
        expect(await read(id)).toEqual(now)
        const [said, ...more] = await trail(id)
        expect(more).toEqual([])
        expect([String(said.userId), said.unpNumber, said.changes.map((c: any) => [c.field, c.oldValue, c.newValue])])
          .toEqual([String(w.user._id), now.register.unp, [['secondReceipt', '0000777', answer]]])
      }, 60_000)
    }
  })
}

describe('what the door asks of whoever says it (#1617)', () => {
  it('pressed twice at once, one answer and one entry; the opposite at once, one is heard', async () => {
    const { w, id } = await cameOut('a payment')
    expect((await Promise.all([say(w, id, 'none'), say(w, id, 'none')])).map(r => r.status)).toEqual([200, 200])
    expect(await trail(id)).toHaveLength(1)
    const two = await cameOut('a sale')
    expect((await Promise.all([say(two.w, two.id, 'none'), say(two.w, two.id, 'reversed')])).map(r => r.status).sort()).toEqual([200, 409])
    expect(await trail(two.id)).toHaveLength(1)
  }, 60_000)

  it('one more that comes out after the answer is asked about again', async () => {
    const { w, id, doc } = await cameOut('a sale')
    expect((await say(w, id, 'none')).status).toBe(200)
    await another(doc, '0000778')
    expect((await fiscalOf(w, id)).cameOut).toEqual({ receiptNumber: '0000778', at: expect.any(String) })
    expect((await say(w, id, 'reversed')).json.document.row.fiscal.cameOut).toMatchObject({ receiptNumber: '0000778', said: 'reversed' })
    expect((await trail(id)).map(t => t.changes[0].oldValue)).toEqual(['0000777', '0000778'])
  }, 60_000)

  it('one more that comes out while they answer is not the one they looked for', async () => {
    const { w, id, doc } = await cameOut('a sale')
    const r = await around(u => !!u.$set?.['register.fiscal.alsoPrinted.said'], () => another(doc, '0000778'), () => say(w, id, 'none'))
    expect(r).toMatchObject({ status: 409, json: { code: 'came_out_answered' } })
    expect((await fiscalOf(w, id)).cameOut).toEqual({ receiptNumber: '0000778', at: expect.any(String) })
    expect(await trail(id)).toEqual([])
  }, 60_000)

  it('a receipt open on the device: not final yet; a device that is away leaves it to the person', async () => {
    const { w, id } = await cameOut('a storno')
    w.sim!.receipt = { voided: false } as any
    expect((await unchanged(id, () => say(w, id, 'none'))).json.code).toBe('receipt_open_on_device')
    forgetDevices()
    expect((await say(w, id, 'none')).status).toBe(200)
  }, 60_000)

  it('answered before: whoever says it from an older page hears so, whatever the device is doing', async () => {
    const { w, id } = await cameOut('a sale')
    expect((await say(w, id, 'reversed')).status).toBe(200)
    w.sim!.receipt = { voided: false } as any
    expect((await say(w, id, 'reversed')).status).toBe(200)
    expect((await say(w, id, 'none')).json.code).toBe('came_out_answered')
  }, 60_000)

  it('a document nobody asks it of, one whose number was corrected to it since, a word that is none, and who may not settle', async () => {
    const w = await tillWorld(app)
    const plain = String((await KINDS['a sale'](w))._id)
    expect(await unchanged(plain, () => say(w, plain, 'none'))).toMatchObject({ status: 409, json: { code: 'receipt_not_in_doubt' } })
    const c = await cameOut('a payment')
    expect((await unchanged(c.id, () => say(c.w, c.id, 'maybe'))).status).toBe(422)
    const cashier = await c.w.tokenAs('seller')
    expect((await unchanged(c.id, () => c.w.call('POST', `/cash-register/documents/${c.id}/settle`, { printed: true, cameOut: 'none' }, undefined, cashier))).status).toBe(403)
    expect((await unchanged(c.id, () => say(w, c.id, 'none'))).status).toBe(404)
    await Invoice.updateOne({ _id: c.id }, { $set: { 'register.fiscalReceiptNumber': '777' } }).exec()
    expect((await unchanged(c.id, () => say(c.w, c.id, 'none'))).json.code).toBe('receipt_not_in_doubt')
  }, 60_000)

  it('its trail and its answer are one write: one that cannot be written leaves the question', async () => {
    const { w, id } = await cameOut('a refund')
    const real = AuditLog.insertMany
    ;(AuditLog as any).insertMany = async () => { throw new Error('no room') }
    try { expect((await unchanged(id, () => say(w, id, 'none'))).status).toBe(500) } finally { (AuditLog as any).insertMany = real }
    expect((await say(w, id, 'none')).status).toBe(200)
  }, 60_000)
})
