import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { receiptBillController } from 'api/src/invoicing/controllers/receipt-bill.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { productLedgerController } from 'api/src/warehouse/controllers/product-ledger.controller'
import { contactLedgerController } from 'api/src/invoicing/controllers/contact-ledger.controller'
import { applyOpeningStock } from 'api/src/warehouse/lib/opening-stock'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { confirmMovement } from 'services/biz/warehouse.service'
import { forgetRole } from 'services/biz/access/live'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { AuditLog, Product, Role, StockMovement } from 'db/models'

/**
 * Owner, 2026-12-10: „Print Stock Movement" prints a movement's price columns at the values they had when the movement
 * happened. A movement keeps its articles' prices (`services/biz/movement-prices.service.ts`): taken at its booking,
 * again at an edit of it and at a save of the document that holds it, never at a print.
 *
 * Driven over HTTP through the real controllers, as the forms drive them.
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController).use(receiptBillController).use(movementController)
    .use(productLedgerController).use(contactLedgerController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

const price = (level: string, value: number) => ({ level, price: value })
/** The bolt as the world prices it: selling 10, „Доставна цена" 6, „Цена на едро" 8 (the print's order). */
const BOLT = [price('selling', 10), price('Доставна цена', 6), price('Цена на едро', 8)]

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const supplier = await createTestContact(org._id, { companyName: 'Доставчик АД', type: 'supplier' } as any)
  const customer = await createTestContact(org._id, { companyName: 'Клиент ООД', type: 'customer' } as any)
  const main = await createTestWarehouse(org._id, { isDefault: true } as any)
  const second = await createTestWarehouse(org._id, { name: 'Втори склад', code: `W2-${Date.now() % 100000}` } as any)
  const tiers = [{ name: 'Цена на едро', percent: 0, finalPrice: 8, manualOverride: true }, { name: 'Доставна цена', percent: 0, finalPrice: 6, manualOverride: true }]
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20, priceTiers: tiers } as any)
  const nut = await createTestProduct(org._id, { sku: 'PRD-0002', name: 'Гайка М8', purchasePrice: 2, sellingPrice: 4, taxRate: 20, priceTiers: [] } as any)

  const tokenOf = (user: any, role: string) => (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role, email: `${role}@test.com`, username: role,
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS[role as 'admin'] ?? [], ownRecordsModules: [],
  })
  const token = await tokenOf(admin, 'admin')
  async function call(method: string, path: string, body?: any, as: string = token) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  const line = (product: any, quantity: number, unitCost = 5) => ({ productId: String(product._id), quantity, unitCost, totalCost: quantity * unitCost })
  /** A movement made through the API, and booked unless asked not to. */
  async function movement(type: string, sides: Record<string, unknown>, lines: any[], opts: { confirm?: boolean } = {}) {
    const made = await call('POST', '/warehouse/movement', { type, date: '2026-12-10', ...sides, lines, totalAmount: 0 })
    expect(made.status).toBe(200)
    const id = String(made.json.stockMovement._id || made.json.stockMovement.id)
    if (opts.confirm !== false) expect((await call('POST', `/warehouse/movement/${id}/confirm`, {})).status).toBe(200)
    return id
  }
  const into = { toWarehouseId: String(main._id) }
  /** 100 of each on the shelf. */
  const stocked = () => movement('receipt', { ...into, contactId: String(supplier._id) }, [line(bolt, 100), line(nut, 100, 2)])
  const mv = (id: unknown) => StockMovement.findById(id).lean().exec() as Promise<any>
  const reprice = (product: any, set: Record<string, unknown>) => Product.updateOne({ _id: product._id }, { $set: set }).exec()

  /** A sales invoice typed by hand: it dispatches its own goods when it is issued. */
  async function sale(lines: Array<[any, number, number]>) {
    const ls = lines.map(([p, q, unitPrice]) => ({ productId: String(p._id), warehouseId: String(main._id), description: p.name, quantity: q, unit: 'pcs', unitPrice, taxRate: 20 }))
    const net = ls.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
    const made = await call('POST', '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: String(customer._id), issueDate: '2026-12-10', dueDate: '2027-01-10',
      currency: 'EUR', lines: ls, subtotal: net, total: +(net * 1.2).toFixed(2),
    })
    expect([made.status, made.json?.message]).toEqual([200, undefined])
    return made.json.invoice
  }
  /** A supplier bill typed by hand: it receives its own goods. */
  async function bill(lines: Array<[any, number, number]>) {
    const ls = lines.map(([p, q, unitPrice]) => ({ productId: String(p._id), warehouseId: String(main._id), description: p.name, quantity: q, unitPrice, taxRate: 20 }))
    const net = ls.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
    const made = await call('POST', '/invoices', {
      type: 'invoice', direction: 'incoming', contactId: String(supplier._id), issueDate: '2026-12-10', currency: 'EUR',
      lines: ls, subtotal: net, total: +(net * 1.2).toFixed(2),
    })
    expect(made.status).toBe(200)
    return made.json.invoice
  }
  /** The movements a document holds. */
  const movementsOf = (doc: any) => StockMovement.find({ orgId, invoiceId: doc.id || doc._id }).sort({ createdAt: 1 }).lean().exec() as Promise<any[]>
  /** The re-takes the audit log holds for a document's movements (written after the response: waited for). */
  async function retakes(doc: any, atLeast: number): Promise<any[]> {
    const filter = { orgId: org._id, entityType: 'stock_movement', correlationId: new mongoose.Types.ObjectId(String(doc.id || doc._id)), 'changes.field': 'repricedLines' }
    for (let i = 0; i < 50; i++) {
      const rows = await AuditLog.find(filter).lean().exec()
      if (rows.length >= atLeast) return rows
      await Bun.sleep(20)
    }
    return AuditLog.find(filter).lean().exec()
  }

  return { org, orgId, admin, supplier, customer, main, second, bolt, nut, tokenOf, call, line, movement, into, stocked, mv, reprice, sale, bill, movementsOf, retakes }
}

describe('a booking keeps its articles\' prices', () => {
  it('the catalogue\'s prices of the moment it was booked, which a later change of the catalogue leaves', async () => {
    const w = await world()
    const before = Date.now()
    const id = await w.movement('receipt', w.into, [w.line(w.bolt, 3), w.line(w.nut, 1, 2)])
    const m = await w.mv(id)
    expect(m.lines.map((l: any) => l.prices)).toEqual([BOLT, [price('selling', 4)]])
    expect(m.pricesFrom).toBe('booking')
    expect(m.pricesAt.getTime()).toBeGreaterThanOrEqual(before)
    // The rest of each line is what the booking wrote.
    expect(m.lines[0]).toMatchObject({ quantity: 3, unitCost: 5, resolvedUnitCost: 5 })

    await w.reprice(w.bolt, { sellingPrice: 12, 'priceTiers.0.finalPrice': 9 })
    const later = await w.mv(id)
    expect(later.lines[0].prices).toEqual(BOLT)
    expect(later.pricesAt.getTime()).toBe(m.pricesAt.getTime())
  })

  it('a draft keeps none, and a booking that is refused (rolled back) leaves none', async () => {
    const w = await world()
    await w.stocked()
    // FIFO with stock on hand and no layer: the booking is refused, and undone whole.
    await w.reprice(w.bolt, { costingMethod: 'fifo' })
    const id = await w.movement('dispatch', { fromWarehouseId: String(w.main._id) }, [w.line(w.nut, 1, 2), w.line(w.bolt, 2)], { confirm: false })
    expect((await w.mv(id)).pricesAt).toBeUndefined()
    const refused = await w.call('POST', `/warehouse/movement/${id}/confirm`, {})
    expect([refused.status, refused.json?.code]).toEqual([422, 'no_cost_layer'])
    const m = await w.mv(id)
    expect([m.status, m.pricesAt, m.pricesFrom]).toEqual(['draft', undefined, undefined])
    expect(m.lines.map((l: any) => l.prices)).toEqual([undefined, undefined])
  })

  it('opening stock, which books without a booking, keeps them too', async () => {
    const w = await world()
    const done = await applyOpeningStock(w.orgId, String(w.main._id), [{ name: 'Болт М8', quantity: 7, cost: 5 }, { name: 'Гайка М8', quantity: 2, cost: 2 }], String(w.admin._id), async () => {})
    expect(done.adjusted).toBe(2)
    const m: any = await StockMovement.findOne({ orgId: w.orgId, movementNumber: done.movementNumber }).lean().exec()
    expect([m.status, m.pricesFrom]).toEqual(['completed', 'booking'])
    expect(m.lines.map((l: any) => l.prices)).toEqual([BOLT, [price('selling', 4)]])
  })

  it('a movement a site replays keeps the snapshot the site took; one without takes it here', async () => {
    const w = await world()
    const theirs = new Date('2026-11-02T10:00:00Z')
    const raw = (over: Record<string, any>) => StockMovement.collection.insertOne({
      orgId: w.org._id, movementNumber: `SM-2026-0${Math.floor(Math.random() * 9000) + 1000}`, type: 'receipt', status: 'draft', date: new Date('2026-11-02'),
      toWarehouseId: w.main._id, totalAmount: 5, createdBy: w.admin._id, importedFrom: { site: 'another site', at: new Date() }, ...over,
    } as any)
    const kept = (await raw({ pricesAt: theirs, pricesFrom: 'booking', lines: [{ productId: w.bolt._id, quantity: 1, unitCost: 5, totalCost: 5, prices: [price('selling', 99)] }] })).insertedId
    const bare = (await raw({ lines: [{ productId: w.bolt._id, quantity: 1, unitCost: 5, totalCost: 5 }] })).insertedId
    await confirmMovement(String(kept))
    await confirmMovement(String(bare))

    const k = await w.mv(kept)
    expect([k.status, k.pricesFrom, k.pricesAt.toISOString()]).toEqual(['completed', 'booking', theirs.toISOString()])
    expect(k.lines[0].prices).toEqual([price('selling', 99)])
    const b = await w.mv(bare)
    expect([b.status, b.pricesFrom]).toEqual(['completed', 'booking'])
    expect(b.lines[0].prices).toEqual(BOLT)
  })
})

describe('a save of the document that holds it takes them again', () => {
  it('an issued sales invoice: its dispatch keeps the prices of the issue; saved after a price change, it takes them again once', async () => {
    const w = await world()
    await w.stocked()
    const inv = await w.sale([[w.bolt, 5, 20]])
    expect((await w.call('POST', `/invoices/${inv.id}/send`)).status).toBe(200)
    const [dispatch] = await w.movementsOf(inv)
    expect([dispatch.type, dispatch.pricesFrom]).toEqual(['dispatch', 'booking'])
    expect(dispatch.lines[0].prices).toEqual(BOLT)

    // Saved with the catalogue as it was: nothing is written.
    expect((await w.call('PUT', `/invoices/${inv.id}`, { notes: 'без промяна' })).status).toBe(200)
    expect((await w.mv(dispatch._id)).pricesAt.getTime()).toBe(dispatch.pricesAt.getTime())

    await w.reprice(w.bolt, { sellingPrice: 11 })
    expect((await w.call('PUT', `/invoices/${inv.id}`, { notes: 'след промяна на цената' })).status).toBe(200)
    const retaken = await w.mv(dispatch._id)
    expect(retaken.pricesFrom).toBe('document')
    expect(retaken.pricesAt.getTime()).toBeGreaterThan(dispatch.pricesAt.getTime())
    expect(retaken.lines[0].prices).toEqual([price('selling', 11), ...BOLT.slice(1)])
    // The rest of the movement is as it was.
    expect(retaken.lines[0]).toMatchObject({ quantity: 5, costingMethod: dispatch.lines[0].costingMethod })
    expect(retaken.revision).toBe(dispatch.revision)

    const rows = await w.retakes(inv, 1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'update', module: 'warehouse', entityName: dispatch.movementNumber })
    expect(String(rows[0].entityId)).toBe(String(dispatch._id))
    expect(rows[0].changes.map((c: any) => [c.field, c.newValue instanceof Date ? 'date' : c.newValue])).toEqual([
      ['pricesAt', 'date'], ['pricesFrom', 'document'], ['repricedLines', 1],
    ])
    expect(rows[0].changes[1].oldValue).toBe('booking')
    // Never the figures.
    expect(JSON.stringify(rows[0].changes)).not.toContain('selling')

    // Saved again with nothing changed: nothing written, no second entry.
    expect((await w.call('PUT', `/invoices/${inv.id}`, { notes: 'пак' })).status).toBe(200)
    expect((await w.mv(retaken._id)).pricesAt.getTime()).toBe(retaken.pricesAt.getTime())
    await Bun.sleep(150)
    expect(await w.retakes(inv, 1)).toHaveLength(1)
  })

  it('a movement the document holds that kept none (booked before the release) takes them at the save', async () => {
    const w = await world()
    await w.stocked()
    const inv = await w.sale([[w.nut, 2, 5]])
    expect((await w.call('POST', `/invoices/${inv.id}/send`)).status).toBe(200)
    const [dispatch] = await w.movementsOf(inv)
    await StockMovement.updateOne({ _id: dispatch._id }, { $unset: { pricesAt: 1, pricesFrom: 1, 'lines.0.prices': 1 } }).exec()
    expect((await w.call('PUT', `/invoices/${inv.id}`, { notes: 'x' })).status).toBe(200)
    const m = await w.mv(dispatch._id)
    expect([m.pricesFrom, m.lines[0].prices]).toEqual(['document', [price('selling', 4)]])
    expect((await w.retakes(inv, 1))[0].changes.map((c: any) => [c.field, c.oldValue])).toEqual([['pricesAt', null], ['pricesFrom', null], ['repricedLines', null]])
  })

  it('a bill saved with product updates: its booked receipt follows the prices the save wrote', async () => {
    const w = await world()
    const b = await w.bill([[w.bolt, 10, 5]])
    expect((await w.call('POST', `/invoices/${b.id}/receive`)).status).toBe(200)
    const [receipt] = await w.movementsOf(b)
    expect([receipt.type, receipt.pricesFrom, receipt.lines[0].prices]).toEqual(['receipt', 'booking', BOLT])

    const put = await w.call('PUT', `/invoices/${b.id}`, { productUpdates: [{ productId: String(w.bolt._id), sellingPrice: 15 }] })
    expect(put.status).toBe(200)
    const m = await w.mv(receipt._id)
    expect([m.pricesFrom, m.lines[0].prices]).toEqual(['document', [price('selling', 15), ...BOLT.slice(1)]])
    expect(await w.retakes(b, 1)).toHaveLength(1)
  })

  it('a bill made from receipts: received, its receipts take the prices of the receive, after the bill carried its own', async () => {
    const w = await world()
    const r = await w.movement('receipt', { ...w.into, contactId: String(w.supplier._id) }, [w.line(w.bolt, 10)])
    const made = await w.call('POST', '/invoicing/bills/from-receipt', { movementIds: [r] })
    expect(made.status).toBe(200)
    const b = made.json.invoice
    // Made from it, the bill holds it: no save yet, nothing taken again.
    await w.reprice(w.bolt, { sellingPrice: 13 })
    expect((await w.mv(r)).lines[0].prices).toEqual(BOLT)

    expect((await w.call('POST', `/invoices/${b.id}/receive`)).status).toBe(200)
    const m = await w.mv(r)
    expect([m.pricesFrom, m.lines[0].prices]).toEqual(['document', [price('selling', 13), ...BOLT.slice(1)]])
    const rows = await w.retakes(b, 1)
    expect(rows).toHaveLength(1)
    expect(String(rows[0].entityId)).toBe(r)
  })

  it('a reverted movement and its reversal keep theirs, and so does every movement of a voided document', async () => {
    const w = await world()
    await w.stocked()
    const inv = await w.sale([[w.bolt, 2, 20]])
    expect((await w.call('POST', `/invoices/${inv.id}/send`)).status).toBe(200)
    const [dispatch] = await w.movementsOf(inv)
    // As a Files rollback leaves them: the movement reverted, its reversal under the same document.
    const reversal = (await StockMovement.collection.insertOne({
      orgId: w.org._id, movementNumber: 'SM-2026-09999', type: 'receipt', status: 'completed', date: new Date(), toWarehouseId: w.main._id,
      invoiceId: dispatch.invoiceId, reversalOf: dispatch._id, lines: [{ productId: w.bolt._id, quantity: 2, unitCost: 5, totalCost: 10, prices: BOLT }],
      pricesAt: dispatch.pricesAt, pricesFrom: 'booking', totalAmount: 10, createdBy: w.admin._id,
    } as any)).insertedId
    await StockMovement.updateOne({ _id: dispatch._id }, { $set: { reversedBy: reversal } }).exec()
    await w.reprice(w.bolt, { sellingPrice: 14 })
    expect((await w.call('PUT', `/invoices/${inv.id}`, { notes: 'x' })).status).toBe(200)
    for (const id of [dispatch._id, reversal]) {
      const m = await w.mv(id)
      expect([m.pricesFrom, m.pricesAt.getTime(), m.lines[0].prices]).toEqual(['booking', dispatch.pricesAt.getTime(), BOLT])
    }

    // A void books its reversal under the document and marks neither: a save of the voided document takes nothing.
    const other = await w.sale([[w.nut, 1, 5]])
    expect((await w.call('POST', `/invoices/${other.id}/send`)).status).toBe(200)
    expect((await w.call('POST', `/invoices/${other.id}/void`, {})).status).toBe(200)
    const held = await w.movementsOf(other)
    expect(held.map(m => m.type)).toEqual(['dispatch', 'receipt'])
    await w.reprice(w.nut, { sellingPrice: 5 })
    const saved = await w.call('PUT', `/invoices/${other.id}`, { notes: 'анулирана' })
    expect(saved.status).toBe(200)
    for (const m of held) expect((await w.mv(m._id)).pricesAt.getTime()).toBe(m.pricesAt.getTime())
  })
})

describe('an edit of a booked movement takes them again', () => {
  it('in the edit\'s own write: a line repriced and a line added; an edit that reprices nothing keeps its pricesAt', async () => {
    const w = await world()
    await w.stocked()
    const sides = { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }
    const id = await w.movement('transfer', sides, [w.line(w.bolt, 4)])
    const booked = await w.mv(id)
    await w.reprice(w.bolt, { sellingPrice: 11 })

    const res = await w.call('PUT', `/warehouse/movement/${id}`, { ...sides, lines: [w.line(w.bolt, 3), w.line(w.nut, 1, 2)], revision: 0 })
    expect(res.status).toBe(200)
    const edited = await w.mv(id)
    expect([edited.revision, edited.pricesFrom]).toEqual([1, 'edit'])
    expect(edited.lines.map((l: any) => [l.quantity, l.prices])).toEqual([[3, [price('selling', 11), ...BOLT.slice(1)]], [1, [price('selling', 4)]]])
    expect(edited.pricesAt.getTime()).toBeGreaterThan(booked.pricesAt.getTime())
    let audit: any = null
    for (let i = 0; i < 50 && !audit; i++) {
      audit = await AuditLog.findOne({ orgId: w.org._id, entityId: new mongoose.Types.ObjectId(id), action: 'update' }).lean().exec()
      if (!audit) await Bun.sleep(20)
    }
    expect(audit.changes.filter((c: any) => ['pricesFrom', 'repricedLines'].includes(c.field)).map((c: any) => [c.field, c.oldValue, c.newValue]))
      .toEqual([['pricesFrom', 'booking', 'edit'], ['repricedLines', null, 2]])

    // Only the notes: the catalogue is as the edit took it, so the movement keeps its pricesAt.
    expect((await w.call('PUT', `/warehouse/movement/${id}`, { notes: 'бележка', revision: 1 })).status).toBe(200)
    const noted = await w.mv(id)
    expect([noted.revision, noted.pricesAt.getTime(), noted.lines[1].prices]).toEqual([2, edited.pricesAt.getTime(), [price('selling', 4)]])

    // Only the notes again, the nut repriced meanwhile: taken again, with nothing booked again.
    await w.reprice(w.nut, { sellingPrice: 4.5 })
    expect((await w.call('PUT', `/warehouse/movement/${id}`, { notes: 'втора бележка', revision: 2 })).status).toBe(200)
    const again = await w.mv(id)
    expect([again.revision, again.pricesFrom, again.lines.map((l: any) => l.quantity)]).toEqual([3, 'edit', [3, 1]])
    expect(again.lines[1].prices).toEqual([price('selling', 4.5)])
    expect(again.pricesAt.getTime()).toBeGreaterThan(edited.pricesAt.getTime())
  })
})

describe('what a role reads of them (FR-27.11.C)', () => {
  it('the movement\'s page and the confirm\'s answer carry only the levels the role sees, „Доставна цена" with the costs', async () => {
    const w = await world()
    const id = await w.movement('receipt', w.into, [w.line(w.bolt, 1)])
    expect((await w.call('GET', `/warehouse/movement/${id}`)).json.stockMovement.lines[0].prices).toEqual(BOLT)

    const role = await Role.create({ orgId: w.org._id, name: 'Склад', caps: ['movements.view', 'movements.lookup', 'movements.create', 'movements.edit', 'products.price:wholesale'] })
    forgetRole(role._id)
    const clerk = await w.tokenOf(await createTestUser(w.org._id, { role: 'member', roleId: role._id } as any), 'member')
    const page = await w.call('GET', `/warehouse/movement/${id}`, undefined, clerk)
    expect(page.status).toBe(200)
    expect(page.json.stockMovement.lines[0].prices).toEqual([price('Цена на едро', 8)])

    const draft = await w.movement('receipt', w.into, [w.line(w.bolt, 1)], { confirm: false })
    const confirmed = await w.call('POST', `/warehouse/movement/${draft}/confirm`, {}, clerk)
    expect(confirmed.status).toBe(200)
    expect(confirmed.json.stockMovement.lines[0].prices).toEqual([price('Цена на едро', 8)])
    expect(confirmed.json.stockMovement.lines[0].unitCost).toBeUndefined()
    // Stored whole.
    expect((await w.mv(draft)).lines[0].prices).toEqual(BOLT)
  })

  it('a role without the selling price and without a slot reads neither, in every answer that carries a movement\'s lines', async () => {
    const w = await world()
    // The bolt has a price at „Цена 3" too, which the role below does not see.
    await w.reprice(w.bolt, { priceTiers: [
      { name: 'Цена на едро', percent: 0, finalPrice: 8, manualOverride: true }, { name: 'Доставна цена', percent: 0, finalPrice: 6, manualOverride: true },
      { name: 'Цена 3', percent: 0, finalPrice: 9, manualOverride: true },
    ] })
    const STORED = [...BOLT, price('Цена 3', 9)]
    // It sees the costs (so „Доставна цена") and „Цена на едро"; not the selling price, not „Цена 3".
    const SEEN = [price('Доставна цена', 6), price('Цена на едро', 8)]
    const role = await Role.create({
      orgId: w.org._id, name: 'Склад и цени',
      caps: [
        'movements.view', 'movements.lookup', 'movements.create', 'movements.edit', 'movements.edit-booked', 'movements.revert', 'bills.view',
        'products.view', 'products.costs', 'products.price:wholesale',
      ],
    })
    forgetRole(role._id)
    const clerk = await w.tokenOf(await createTestUser(w.org._id, { role: 'member', roleId: role._id } as any), 'member')
    const seen = (lines: any[]) => lines.map((l: any) => l.prices)

    // Its own draft: the create's answer and a draft edit's answer carry no prices (none are taken yet).
    const made = await w.call('POST', '/warehouse/movement', { type: 'receipt', date: '2026-12-10', ...w.into, lines: [w.line(w.bolt, 2)], totalAmount: 10 }, clerk)
    expect(made.status).toBe(200)
    const id = String(made.json.stockMovement._id || made.json.stockMovement.id)
    expect(seen(made.json.stockMovement.lines)).toEqual([undefined])
    const drafted = await w.call('PUT', `/warehouse/movement/${id}`, { notes: 'черновата' }, clerk)
    expect([drafted.status, seen(drafted.json.stockMovement.lines)]).toEqual([200, [undefined]])

    // Booked: the confirm's answer, the page.
    const confirmed = await w.call('POST', `/warehouse/movement/${id}/confirm`, {}, clerk)
    expect([confirmed.status, seen(confirmed.json.stockMovement.lines)]).toEqual([200, [SEEN]])
    const page = await w.call('GET', `/warehouse/movement/${id}`, undefined, clerk)
    expect([page.status, seen(page.json.stockMovement.lines)]).toEqual([200, [SEEN]])
    expect((await w.mv(id)).lines[0].prices).toEqual(STORED)
    // An edit of the booked movement: its answer.
    const edited = await w.call('PUT', `/warehouse/movement/${id}`, { notes: 'поправена', revision: 0 }, clerk)
    expect([edited.status, seen(edited.json.stockMovement.lines)]).toEqual([200, [SEEN]])
    // The list never carries a movement's lines; nor do the product's and the contact's ledgers, whoever reads them.
    for (const as of [clerk, undefined]) {
      for (const path of ['/warehouse/movement?page=0&size=50', '/warehouse/movement?page=0&size=50&fields=list', `/warehouse/product-ledger/${w.bolt._id}`]) {
        const res = await w.call('GET', path, undefined, as)
        expect([path, res.status]).toEqual([path, 200])
        expect(JSON.stringify(res.json)).not.toContain('"prices"')
      }
    }
    const contactLedger = await w.call('GET', `/invoicing/contact-ledger/${w.supplier._id}`)
    expect(contactLedger.status).toBe(200)
    expect(JSON.stringify(contactLedger.json)).not.toContain('"prices"')

    // The same request again (its key): the replay answers the movement as it is now, booked.
    const key = 'movement-prices-replay-1'
    const first = await app.handle(new Request(`http://localhost/org/${w.orgId}/warehouse/movement`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${clerk}`, 'idempotency-key': key },
      body: JSON.stringify({ type: 'receipt', date: '2026-12-10', ...w.into, lines: [w.line(w.bolt, 1)], totalAmount: 5 }),
    }))
    const firstId = String(((await first.json()) as any).stockMovement._id)
    expect((await w.call('POST', `/warehouse/movement/${firstId}/confirm`, {})).status).toBe(200)
    const again = await app.handle(new Request(`http://localhost/org/${w.orgId}/warehouse/movement`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${clerk}`, 'idempotency-key': key },
      body: JSON.stringify({ type: 'receipt', date: '2026-12-10', ...w.into, lines: [w.line(w.bolt, 1)], totalAmount: 5 }),
    }))
    const replay: any = await again.json()
    expect([replay.replayed, seen(replay.stockMovement.lines)]).toEqual([true, [SEEN]])

    // Reverted: the mirror the answer carries (the original it names by its number only).
    const reverted = await w.call('POST', `/warehouse/movement/${id}/revert`, {}, clerk)
    expect(reverted.status).toBe(200)
    expect(seen(reverted.json.stockMovement.lines)).toEqual([SEEN])
    expect(reverted.json.reverted.lines).toBeUndefined()

    // A supplier bill's page names the receipts it booked (`billStockReceipts`), never their lines: no kept price
    // reaches it, for this role or any.
    const b = await w.bill([[w.bolt, 3, 5]])
    expect((await w.call('POST', `/invoices/${b.id}/receive`)).status).toBe(200)
    for (const as of [clerk, undefined]) {
      const billPage = await w.call('GET', `/invoices/${b.id}`, undefined, as)
      expect(billPage.status).toBe(200)
      expect(billPage.json.invoice.stockMovements).toHaveLength(1)
      expect(JSON.stringify(billPage.json)).not.toContain('"prices"')
    }
  })
})
