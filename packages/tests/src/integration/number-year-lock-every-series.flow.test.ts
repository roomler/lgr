import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestAccount, createTestContact, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { journalController } from 'api/src/accounting/controllers/journal.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { inventoryCountController } from 'api/src/warehouse/controllers/inventory-count.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { DATE_LEAVES_NUMBER_YEAR } from 'services/biz/number-year-lock'
import { InternalOrder, InventoryCount, JournalEntry, Order, Org, StockMovement } from 'db/models'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'

/**
 * #1406: the lock of #1402 (`number-year-lock.ts`), on every other numbered series. An edit that moves the date of a
 * sent supplier order (`ORDO`), a confirmed customer order (`ORDI`), a journal entry (`JE`), a stock movement (`SM`,
 * draft or booked) or an inventory count (`IC`) out of the year its number names is refused: 422
 * `date_leaves_number_year`, with the sentence an invoice gets. A move within the year is taken, and so is a save that
 * keeps the date's year of a document whose date and number disagreed before the rule. A draft order holds a draft
 * number only, and moves to any year. A posted journal entry and a completed count are not edited at all.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any)
    .use(orderController).use(internalOrderController).use(journalController)
    .use(movementController).use(inventoryCountController) as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

const SENTENCE = "This document's number belongs to 2026: its date must stay in 2026. Issue a new document for 2027."
/** A date before the rule: a 2026 number dated 30 December 2025, as a number drawn by the clock's year could be. */
const MISMATCHED = new Date('2025-12-30T00:00:00.000Z')
const day = (d: unknown) => new Date(d as string).toISOString().slice(0, 10)

async function world() {
  const org = await createTestOrg()
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.timezone': 'Europe/Sofia' } }).exec()
  const orgId = String(org._id)
  const user = await createTestUser(org._id, { role: 'admin' } as any)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const supplier = await createTestContact(org._id, { type: 'supplier', companyName: 'Доставчик' } as any)
  const customer = await createTestContact(org._id, { type: 'customer', companyName: 'Клиент' } as any)
  const main = await createTestWarehouse(org._id, { isDefault: true } as any)
  const second = await createTestWarehouse(org._id, { name: 'Втори склад', code: `W2-${Date.now() % 100000}` } as any)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20 } as any)

  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  async function ok(method: string, path: string, body?: any) {
    const res = await call(method, path, body)
    expect([path, res.status, res.json?.code, res.json?.message]).toEqual([path, 200, undefined, undefined])
    return res.json
  }
  const idOf = (doc: any) => String(doc._id ?? doc.id)

  /** A supplier order as its form saves it; `send` issues its `ORDO` number. */
  const orderBody = (issueDate: string) => ({
    issueDate,
    supplierGroups: [{ supplierId: String(supplier._id), lines: [{ productId: String(bolt._id), description: 'Болт', quantity: 5, unit: 'pcs', allocations: [{ warehouseId: String(main._id), quantity: 5 }] }] }],
  })
  async function order(send = true) {
    const id = idOf((await ok('POST', '/invoicing/orders', orderBody('2026-12-31'))).order)
    if (send) await ok('POST', `/invoicing/orders/${id}/send`)
    return id
  }
  /** A customer order as its form saves it; `confirm` issues its `ORDI` number. */
  const internalOrderBody = (issueDate: string) => ({
    contactId: String(customer._id), issueDate, requestedDeliveryDate: '2027-01-30',
    lines: [{ productId: String(bolt._id), description: 'Болт', quantity: 2 }],
  })
  async function internalOrder(confirm = true) {
    const id = idOf((await ok('POST', '/invoicing/internal-orders', internalOrderBody('2026-12-31'))).internalOrder)
    if (confirm) await ok('POST', `/invoicing/internal-orders/${id}/confirm`)
    return id
  }
  /** A journal entry made by hand, a draft, as its form saves it. */
  async function journalEntry() {
    const debit = String((await createTestAccount(org._id))._id)
    const credit = String((await createTestAccount(org._id))._id)
    return idOf((await ok('POST', '/accounting/journal', {
      date: '2026-12-31', description: 'by hand', lines: [{ accountId: debit, debit: 5, credit: 0 }, { accountId: credit, debit: 0, credit: 5 }],
    })).journalEntry)
  }
  /** A transfer between our warehouses (no journal entry is owed for one), a draft or booked. */
  async function movement(book = true) {
    const line = { productId: String(bolt._id), quantity: 4, unitCost: 5, totalCost: 20 }
    if (book) {
      const receipt = idOf((await ok('POST', '/warehouse/movement', { type: 'receipt', date: '2026-12-01', toWarehouseId: String(main._id), lines: [{ ...line, quantity: 10, totalCost: 50 }], totalAmount: 50 })).stockMovement)
      await ok('POST', `/warehouse/movement/${receipt}/confirm`, {})
    }
    const id = idOf((await ok('POST', '/warehouse/movement', { type: 'transfer', date: '2026-12-31', fromWarehouseId: String(main._id), toWarehouseId: String(second._id), lines: [line], totalAmount: 0 })).stockMovement)
    if (book) await ok('POST', `/warehouse/movement/${id}/confirm`, {})
    return id
  }
  /** An inventory count in progress. */
  async function count() {
    return idOf((await ok('POST', '/warehouse/inventory-count', {
      warehouseId: String(main._id), date: '2026-12-31', type: 'partial',
      lines: [{ productId: String(bolt._id), systemQuantity: 0, countedQuantity: 3, variance: 3 }],
    })).inventoryCount)
  }

  return { orgId, call, ok, order, orderBody, internalOrder, internalOrderBody, journalEntry, movement, count }
}

type World = Awaited<ReturnType<typeof world>>

/** Each series: how one is made (numbered), its edit with a date, the stored number and date, and a date written raw. */
interface Series {
  name: string
  make: (w: World) => Promise<string>
  edit: (w: World, id: string, date: string) => Promise<{ status: number; json: any }>
  stored: (id: string) => Promise<{ number: string; date: unknown }>
  setDate: (id: string, date: Date) => Promise<unknown>
}

const SERIES: Series[] = [
  {
    name: 'a sent supplier order (ORDO)',
    make: w => w.order(),
    edit: (w, id, date) => w.call('PUT', `/invoicing/orders/${id}`, w.orderBody(date)),
    stored: async id => { const o: any = await Order.findById(id).lean().exec(); return { number: o.orderNumber, date: o.issueDate } },
    setDate: (id, date) => Order.updateOne({ _id: id }, { $set: { issueDate: date } }).exec(),
  },
  {
    name: 'a confirmed customer order (ORDI)',
    make: w => w.internalOrder(),
    edit: (w, id, date) => w.call('PUT', `/invoicing/internal-orders/${id}`, w.internalOrderBody(date)),
    stored: async id => { const o: any = await InternalOrder.findById(id).lean().exec(); return { number: o.orderNumber, date: o.issueDate } },
    setDate: (id, date) => InternalOrder.updateOne({ _id: id }, { $set: { issueDate: date } }).exec(),
  },
  {
    name: 'a journal entry made by hand (JE)',
    make: w => w.journalEntry(),
    edit: (w, id, date) => w.call('PUT', `/accounting/journal/${id}`, { date }),
    stored: async id => { const e: any = await JournalEntry.findById(id).lean().exec(); return { number: e.entryNumber, date: e.date } },
    setDate: (id, date) => JournalEntry.updateOne({ _id: id }, { $set: { date } }).exec(),
  },
  {
    name: 'a booked stock movement (SM)',
    make: w => w.movement(),
    edit: (w, id, date) => w.call('PUT', `/warehouse/movement/${id}`, { date }),
    stored: async id => { const m: any = await StockMovement.findById(id).lean().exec(); return { number: m.movementNumber, date: m.date } },
    setDate: (id, date) => StockMovement.updateOne({ _id: id }, { $set: { date } }).exec(),
  },
  {
    name: 'a draft stock movement (SM: its number is drawn when it is made)',
    make: w => w.movement(false),
    edit: (w, id, date) => w.call('PUT', `/warehouse/movement/${id}`, { date }),
    stored: async id => { const m: any = await StockMovement.findById(id).lean().exec(); return { number: m.movementNumber, date: m.date } },
    setDate: (id, date) => StockMovement.updateOne({ _id: id }, { $set: { date } }).exec(),
  },
  {
    name: 'an inventory count in progress (IC)',
    make: w => w.count(),
    edit: (w, id, date) => w.call('PUT', `/warehouse/inventory-count/${id}`, { date }),
    stored: async id => { const c: any = await InventoryCount.findById(id).lean().exec(); return { number: c.countNumber, date: c.date } },
    setDate: (id, date) => InventoryCount.updateOne({ _id: id }, { $set: { date } }).exec(),
  },
]

describe("an edit keeps every numbered series' date in its number's year (#1406)", () => {
  for (const s of SERIES) {
    describe(s.name, () => {
      it('another year is refused with the code and the sentence, and the date stays', async () => {
        const w = await world()
        const id = await s.make(w)
        const before = await s.stored(id)
        expect(before.number).toMatch(/-2026-\d+$/)
        const refused = await s.edit(w, id, '2027-01-02')
        expect([refused.status, refused.json?.code, refused.json?.message]).toEqual([422, DATE_LEAVES_NUMBER_YEAR, SENTENCE])
        expect(day((await s.stored(id)).date)).toBe('2026-12-31')
      })

      it('the same year is taken', async () => {
        const w = await world()
        const id = await s.make(w)
        const within = await s.edit(w, id, '2026-12-15')
        expect([within.status, within.json?.code, within.json?.message]).toEqual([200, undefined, undefined])
        expect(day((await s.stored(id)).date)).toBe('2026-12-15')
      })

      it('a save that keeps the date of a document whose date and number already disagree is taken', async () => {
        const w = await world()
        const id = await s.make(w)
        await s.setDate(id, MISMATCHED)
        const untouched = await s.edit(w, id, '2025-12-30')
        expect([untouched.status, untouched.json?.code, untouched.json?.message]).toEqual([200, undefined, undefined])
        expect((await s.stored(id)).number).toMatch(/-2026-\d+$/)
      })
    })
  }
})

describe('a draft order holds a draft number only: it moves to any year (#1406)', () => {
  it('a draft supplier order and a draft customer order move to 2027, and take a 2027 number when issued', async () => {
    const w = await world()
    const ordo = await w.order(false)
    const moved = await w.call('PUT', `/invoicing/orders/${ordo}`, w.orderBody('2027-01-02'))
    expect([moved.status, moved.json?.code]).toEqual([200, undefined])
    await w.ok('POST', `/invoicing/orders/${ordo}/send`)
    expect((await Order.findById(ordo).lean().exec() as any).orderNumber).toMatch(/-2027-\d+$/)

    const ordi = await w.internalOrder(false)
    const movedToo = await w.call('PUT', `/invoicing/internal-orders/${ordi}`, w.internalOrderBody('2027-01-02'))
    expect([movedToo.status, movedToo.json?.code]).toEqual([200, undefined])
    await w.ok('POST', `/invoicing/internal-orders/${ordi}/confirm`)
    expect((await InternalOrder.findById(ordi).lean().exec() as any).orderNumber).toMatch(/-2027-\d+$/)
  })
})

describe('what is not edited at all needs no lock (#1406)', () => {
  it('a posted journal entry and a completed count refuse every edit, a date in their year too', async () => {
    const w = await world()
    const entry = await w.journalEntry()
    await JournalEntry.updateOne({ _id: entry }, { $set: { status: 'posted' } }).exec()
    const posted = await w.call('PUT', `/accounting/journal/${entry}`, { date: '2026-12-15' })
    expect([posted.status, posted.json?.message]).toEqual([400, 'Can only edit draft entries'])

    const counted = await w.count()
    await InventoryCount.updateOne({ _id: counted }, { $set: { status: 'completed' } }).exec()
    const completed = await w.call('PUT', `/warehouse/inventory-count/${counted}`, { date: '2026-12-15' })
    expect(completed.status).toBe(409)
  })
})
