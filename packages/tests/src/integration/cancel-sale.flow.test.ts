import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  createTestOrg,
  createTestUser,
  createTestWarehouse,
  createTestProduct,
  createTestStockLevel,
  createTestFiscalDevice,
} from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { posController } from 'api/src/invoicing/controllers/pos.controller'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { AuditLog, Invoice, Org, POSSession } from 'db/models'
import { mongoose } from 'db/connection'
import { cancelSale } from 'services/biz/cash-register/cancel-sale'
import { finishDeadSales } from 'api/src/invoicing/lib/cash-register-till'
import { printReceiptLater } from 'api/src/invoicing/lib/print-later'
import { captureRejection } from '../helpers/capture-rejection'
import { getRepos } from 'services/context'
import { getNextNumber } from 'services/biz/sequence.service'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'


/**
 * FR-20.135 (#1281): "The customer left: cancel this sale" (`services/biz/cash-register/cancel-sale.ts`). Of a sale whose answer never
 * came the till is told that it was made, or that it was not and never will be. ⚠ Never both, on a real database, whatever
 * step the sale is at when it is asked: that is what this file is for.
 */

let app: Elysia
const registered: string[] = []
const spies: Array<{ mockRestore(): void }> = []

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(posController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const s of spies.splice(0)) s.mockRestore()
  for (const id of registered.splice(0)) unregisterPrinter(id)
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const tokenFor = (id: string, orgId: string, role: 'admin' | 'sales' = 'admin'): Promise<string> => (signer as any).decorator.jwt.sign({
  id, orgId, role, email: 'c@test.com', username: 'cashier', firstName: 'Иван', lastName: 'Петров', operatorCode: '0001',
  permissions: DEFAULT_ROLE_PERMISSIONS[role], ownRecordsModules: [],
})
async function post(path: string, token: string, body: any, key?: string) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify(body),
  }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}
const saleBody = (productId: string) => ({
  type: 'sale', lines: [{ productId, name: 'Болт', quantity: 2, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 20 }],
  subtotal: 20, discountTotal: 0, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }], changeDue: 0,
})
async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const warehouse = await createTestWarehouse(org._id)
  const user = await createTestUser(org._id, { operatorCode: '0001' } as any)
  const product = await createTestProduct(org._id, { sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, product._id, warehouse._id, { quantity: 1000 })
  const device = await createTestFiscalDevice(org._id, warehouse._id, { name: 'Eltrade A3', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
  const deviceId = String(device._id)
  const sim = new EltradeSimulator()
  registerPrinter(deviceId, new EltradeFiscalPrinter(sim.exchange, deviceId))
  registered.push(deviceId)
  const session = await getRepos().posSessions.create({
    orgId, warehouseId: String(warehouse._id), cashierId: String(user._id), sessionNumber: await getNextNumber(orgId, 'POS', 6),
    openedAt: new Date(), status: 'open', openingBalance: 0, currency: 'EUR', totalSales: 0, totalReturns: 0, totalCash: 0, totalCard: 0, transactionCount: 0,
  } as any)
  const token = await tokenFor(String(user._id), orgId)
  const url = `/org/${orgId}/trade/pos/session/${session.id}`
  const body = saleBody(String(product._id))
  return {
    orgId, sim, token, url, sessionId: String(session.id), deviceId, body, user,
    sell: (key?: string, b: any = body) => post(`${url}/transaction`, token, b, key),
    cancel: (key?: string) => post(`${url}/cancel-sale`, token, {}, key),
  }
}
const key = (n: number) => String(n).padStart(32, '0')
const sales = (orgId: string) => Invoice.find({ orgId, type: 'cash_sale' }).lean().exec() as Promise<any[]>
const receipts = (sim: EltradeSimulator) => sim.receipts.filter(r => r.kind === 'fiscal' && !r.voided).length
const until = async (is: () => Promise<unknown> | unknown) => { for (let i = 0; i < 300 && !(await is()); i++) await new Promise(r => setTimeout(r, 10)) }
function gate() {
  let open!: () => void
  const wait = new Promise<void>(r => { open = r })
  return { open, wait }
}
/** The sale's look for its key on the session: `after` runs once it has read. */
function atItsLook(after: (saw: boolean) => Promise<void>) {
  const real = POSSession.exists.bind(POSSession) as any
  let first = true
  spies.push(spyOn(POSSession, 'exists').mockImplementation(((filter: any) => {
    if (!filter?.['refusedSales.key'] || !first) return real(filter)
    first = false
    return { exec: async () => { const saw = await real(filter).exec(); await after(!!saw); return saw } }
  }) as any))
}

describe('a sale with no answer, whose customer left', () => {
  it('was never made: its key is refused for good, said once in the trail, and the till sells on', async () => {
    const w = await world()
    expect(await w.cancel(key(1))).toEqual({ status: 200, json: { cancelled: true } })
    expect((await w.cancel(key(1))).json).toEqual({ cancelled: true })
    const late = await w.sell(key(1))
    expect([late.status, late.json.code]).toEqual([409, 'sale_cancelled'])
    // The key is what is refused, before anything the body says.
    expect((await w.sell(key(1), { ...w.body, total: 1 })).json.code).toBe('sale_cancelled')
    expect([(await sales(w.orgId)).length, receipts(w.sim)]).toEqual([0, 0])
    const trail: any[] = await AuditLog.find({ orgId: w.orgId, action: 'cancel' }).lean().exec()
    expect(trail.map(a => [a.entityType, a.entityId?.toString(), a.changes?.[0]?.newValue])).toEqual([['pos_session', w.sessionId, key(1)]])
    expect((await w.sell(key(2))).status).toBe(200)
    expect(((await POSSession.findById(w.sessionId).lean().exec()) as any).transactionCount).toBe(1)
  }, 60_000)

  it('was made: the sale comes back with its receipt, and nothing is refused', async () => {
    const w = await world()
    const made = await w.sell(key(1))
    const said = await w.cancel(key(1))
    expect([said.status, said.json.transaction.id, said.json.transaction.fiscal.state]).toEqual([200, made.json.transaction.id, 'printed'])
    expect(((await POSSession.findById(w.sessionId).lean().exec()) as any).refusedSales).toBeUndefined()
    expect((await w.sell(key(1))).json.transaction.id).toBe(made.json.transaction.id)
    expect([(await sales(w.orgId)).length, receipts(w.sim)]).toEqual([1, 1])
  }, 60_000)

  it('asked for by nobody else: another cashier, another organisation, no key, another document\'s key', async () => {
    const w = await world()
    const other = await tokenFor(String((await createTestUser(w.orgId as any, { role: 'sales' } as any))._id), w.orgId, 'sales')
    const refused = await post(`${w.url}/cancel-sale`, other, {}, key(1))
    expect([refused.status, refused.json.code]).toEqual([403, 'session_not_yours'])
    const elsewhere = await world()
    expect((await post(`${w.url.replace(w.orgId, elsewhere.orgId)}/cancel-sale`, elsewhere.token, {}, key(1))).status).toBe(404)
    expect((await w.cancel()).status).toBe(400)
    expect((await w.sell(key(3))).status).toBe(200)
    await Invoice.updateOne({ clientKey: key(3) }, { $set: { 'register.sessionId': elsewhere.sessionId } }).exec()
    expect((await w.cancel(key(3))).json.code).toBe('idempotency_key_reused')
    expect(((await POSSession.findById(w.sessionId).lean().exec()) as any).refusedSales).toBeUndefined()
  }, 60_000)
})

describe('a sale that is being made while its cancel is asked', () => {
  it('⚠ past the door and not written yet: cancelled, and the sale gives way with its own code', async () => {
    const w = await world()
    const g = gate()
    const real = Invoice.create.bind(Invoice) as any
    let atInsert = false
    spies.push(spyOn(Invoice, 'create').mockImplementation((async (doc: any) => { atInsert = true; await g.wait; return real(doc) }) as any))
    const sale = w.sell(key(1))
    await until(() => atInsert)
    expect((await w.cancel(key(1))).json).toEqual({ cancelled: true })
    g.open()
    const refused = await sale
    expect([refused.status, refused.json.code]).toEqual([409, 'sale_cancelled'])
    expect([(await sales(w.orgId)).length, receipts(w.sim)]).toEqual([0, 0])
  }, 60_000)

  /** The cancel found no sale. The sale is written then, and `then` holds the cancel's own write or its second look. */
  function betweenItsLooks(then: (write: () => Promise<any>, saleGoes: () => void) => Promise<any>) {
    const g = gate()
    const create = Invoice.create.bind(Invoice) as any
    const at = { insert: false }
    spies.push(spyOn(Invoice, 'create').mockImplementation((async (doc: any) => { at.insert = true; await g.wait; return create(doc) }) as any))
    const update = POSSession.updateOne.bind(POSSession) as any
    spies.push(spyOn(POSSession, 'updateOne').mockImplementation(((filter: any, set: any) => (set?.$push?.refusedSales ? { exec: () => then(() => update(filter, set).exec(), g.open) } : update(filter, set))) as any))
    return at
  }

  it('⚠ written between the cancel\'s two looks, and the key before it: the cancel waits, and both say "refused"', async () => {
    const w = await world()
    const at = betweenItsLooks(async (write, saleGoes) => {
      const done = await write()
      saleGoes()
      await until(() => Invoice.exists({ clientKey: key(1) }).exec())
      return done
    })
    // The sale stands still once it has read its session, long enough for a cancel that does not wait to answer.
    atItsLook(() => new Promise(r => setTimeout(r, 400)))
    const sale = w.sell(key(1))
    await until(() => at.insert)
    const said = await w.cancel(key(1))
    expect([said.json, (await sale).json.code]).toEqual([{ cancelled: true }, 'sale_cancelled'])
    expect([(await sales(w.orgId)).length, receipts(w.sim)]).toEqual([0, 0])
  }, 60_000)

  it('⚠ written between the cancel\'s two looks, and past its own look before the key: both say "made"', async () => {
    const w = await world()
    let looked = false
    atItsLook(async () => { looked = true; await new Promise(r => setTimeout(r, 300)) })
    const at = betweenItsLooks(async (write, saleGoes) => {
      saleGoes()
      await until(() => looked)
      return write()
    })
    const sale = w.sell(key(1))
    await until(() => at.insert)
    const said = await w.cancel(key(1))
    const answered = await sale
    expect([answered.status, said.json.transaction?.id]).toEqual([200, answered.json.transaction.id])
    expect([(await sales(w.orgId)).length, receipts(w.sim)]).toEqual([1, 1])
  }, 60_000)

  it('written, and past its look: the cancel waits for it, and shows it as made', async () => {
    const w = await world()
    let looked = false
    atItsLook(async () => { looked = true; await new Promise(r => setTimeout(r, 300)) })
    const sale = w.sell(key(1))
    await until(() => looked)
    const said = await w.cancel(key(1))
    const answered = await sale
    expect([answered.status, said.json.transaction?.id]).toEqual([200, answered.json.transaction.id])
    expect(receipts(w.sim)).toBe(1)
  }, 60_000)

  it('⚠ one that stood still past its lease, its cancel told that it stands, does not take itself away after that', async () => {
    const w = await world()
    const g = gate()
    let looked = false
    atItsLook(async (saw) => { looked = saw; await g.wait })
    // Its key is refused after the door read the session, as the cancel's own second look finds it.
    const real = Invoice.create.bind(Invoice) as any
    spies.push(spyOn(Invoice, 'create').mockImplementation((async (doc: any) => {
      await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.sessionId) }, { $push: { refusedSales: { key: key(1), at: new Date() } } } as any)
      return real(doc)
    }) as any))
    const sale = w.sell(key(1))
    await until(() => looked)
    await Invoice.updateOne({ clientKey: key(1) }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).exec()
    const said = await w.cancel(key(1))
    expect(said.json.transaction?.id).toBeTruthy()
    g.open()
    expect((await sale).json.code).toBe('idempotency_in_progress')
    expect((await sales(w.orgId)).map(s => String(s._id))).toEqual([said.json.transaction.id])
    // Its own retry finishes it, as any sale whose request died.
    expect((await w.sell(key(1))).json.transaction.id).toBe(said.json.transaction.id)
  }, 60_000)

  it('its request still at work when the wait is over: nothing is said of it', async () => {
    const w = await world()
    const g = gate()
    let looked = false
    atItsLook(async () => { looked = true; await g.wait })
    const sale = w.sell(key(1))
    await until(() => looked)
    const said = await captureRejection(cancelSale(w.orgId, { id: w.sessionId }, key(1), { id: String(w.user._id) }, 200))
    expect(said.body.code).toBe('idempotency_in_progress')
    g.open()
    expect((await sale).status).toBe(200)
  }, 60_000)

  it('⚠ at any moment: 60 sales, each cancelled somewhere in its making, are each made or refused, and never both', async () => {
    const w = await world()
    const ends = { made: 0, refused: 0 }
    for (let i = 1; i <= 60; i++) {
      const [sale, said] = await Promise.all([w.sell(key(i)), new Promise(r => setTimeout(r, i % 30)).then(() => w.cancel(key(i)))])
      const there = await Invoice.countDocuments({ orgId: w.orgId, clientKey: key(i) }).exec()
      if (said.json.cancelled) {
        ends.refused++
        expect([i, there, sale.status, sale.json.code]).toEqual([i, 0, 409, 'sale_cancelled'])
      } else {
        ends.made++
        expect([i, there, sale.status, said.json.transaction?.id]).toEqual([i, 1, 200, sale.json.transaction?.id])
      }
    }
    expect(receipts(w.sim)).toBe(ends.made)
    expect(((await POSSession.findById(w.sessionId).lean().exec()) as any).transactionCount).toBe(ends.made)
    console.log(`cancelled in their making: ${ends.refused} refused, ${ends.made} made`)
    expect(Math.min(ends.made, ends.refused)).toBeGreaterThan(0)
  }, 120_000)
})

describe('#1721: written after its till was told that there is no such sale, by a request that died before its own look', () => {
  /** The sale it leaves behind. `cancelled`: its till asked while it was past the door and not written yet. */
  async function leftBehind(w: Awaited<ReturnType<typeof world>>, cancelled = true) {
    const g = gate()
    const real = Invoice.create.bind(Invoice) as any
    let atInsert = false
    const create = spyOn(Invoice, 'create').mockImplementation((async (doc: any) => { atInsert = true; await g.wait; return real(doc) }) as any)
    atItsLook(async () => { throw new Error('the database went away') })
    const sale = w.sell(key(1))
    await until(() => atInsert)
    if (cancelled) expect((await w.cancel(key(1))).json).toEqual({ cancelled: true })
    g.open()
    expect((await sale).status).toBe(500)
    create.mockRestore()
    await Invoice.updateOne({ clientKey: key(1) }, { $set: { leaseUntil: new Date(Date.now() - 1000) } }).exec()
    const [left] = await sales(w.orgId)
    expect(left.register.fiscal.state).toBe('pending')
    return left
  }
  const nothingIsLeft = async (w: Awaited<ReturnType<typeof world>>) => {
    const session: any = await POSSession.findById(w.sessionId).lean().exec()
    expect([(await sales(w.orgId)).length, receipts(w.sim), session.transactionCount, session.totalSales]).toEqual([0, 0, 0, 0])
  }

  for (const away of [false, true]) {
    it(`⚠ a press from another window makes no sale of it, its printer ${away ? 'away' : 'there'}`, async () => {
      const w = await world()
      await leftBehind(w)
      if (away) unregisterPrinter(w.deviceId)
      const pressed = await w.sell(key(1))
      expect([pressed.status, pressed.json.code]).toEqual([409, 'sale_cancelled'])
      await nothingIsLeft(w)
    }, 60_000)
  }

  it('its till, asking again, hears the same: it was not made', async () => {
    const w = await world()
    await leftBehind(w)
    expect((await w.cancel(key(1))).json).toEqual({ cancelled: true })
    await nothingIsLeft(w)
    expect(await AuditLog.countDocuments({ orgId: w.orgId, action: 'cancel' }).exec()).toBe(1)
  }, 60_000)

  it('nobody prints its receipt later', async () => {
    const w = await world()
    const left = await leftBehind(w)
    const said = await captureRejection(printReceiptLater(w.orgId, { id: String(w.user._id), role: 'admin', operatorCode: '0001' }, String(left._id)))
    expect(said.body?.code).toBe('sale_cancelled')
    await nothingIsLeft(w)
  }, 60_000)

  it('the close of its session does not count it', async () => {
    const w = await world()
    await leftBehind(w)
    await finishDeadSales(w.orgId, { id: String(w.user._id), operatorCode: '0001' } as any, w.sessionId)
    await nothingIsLeft(w)
  }, 60_000)

  it('one nobody cancelled stands, and has no number to show', async () => {
    const w = await world()
    await leftBehind(w, false)
    const said = await w.cancel(key(1))
    expect([!!said.json.transaction.id, said.json.transaction.transactionNumber]).toEqual([true, ''])
    expect((await w.sell(key(1))).json.transaction.transactionNumber).toMatch(/\d/)
    expect(receipts(w.sim)).toBe(1)
  }, 60_000)
})

it('a sale sent to a closed session is refused by a code, which the till says in its own language (#1721)', async () => {
  const w = await world()
  await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closed' } }).exec()
  const said = await w.sell(key(1))
  expect([said.status, said.json.code]).toEqual([400, 'session_closed'])
}, 60_000)

it('a sale that stands is answered by its key, though the organisation rounds its lines otherwise since', async () => {
  const w = await world()
  const rounds = (on: boolean) => Org.updateOne({ _id: w.orgId }, { $set: { 'settings.invoicing.roundLines': on } }).exec()
  await rounds(true)
  const line = { ...w.body.lines[0], quantity: 1, unitPrice: 1.004, taxAmount: 0.2, lineTotal: 1 }
  const body = { ...w.body, lines: Array.from({ length: 20 }, () => line), subtotal: 20, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }] }
  const made = await w.sell(key(1), body)
  expect(made.status).toBe(200)
  await rounds(false)
  expect((await w.sell(key(2), body)).status).toBe(400)
  expect((await w.sell(key(1), body)).json.transaction?.id).toBe(made.json.transaction.id)
}, 60_000)
