import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestWarehouse, createTestProduct } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { buildStockReceiptData, invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { buildMovementStockReceiptData, movementStockReceiptRefusal } from 'services/biz/stock-receipt-document.service'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { buildStockReceiptHtml, generateStockReceiptPDF } from 'reporting/pdf/stock-receipt.pdf'
import { Invoice, Org, Role, StockMovement, User } from 'db/models'
import { config } from 'config'
import { withImplied } from 'config/access'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { stockReceiptLevelOf, type StockReceiptPriceLevel } from 'config/stock-receipt-price'

/**
 * „Складова разписка" printed from a stock movement (owner, 2026-12-07): `GET /warehouse/movement/:id/stock-receipt`.
 *
 * A receipt a supplier bill booked prints THAT BILL's stock receipt, the file `GET /invoicing/export/:billId
 * ?doc=stock_receipt` prints, under the same name. Any other movement that brought goods into one of our warehouses
 * (a receipt no bill booked, a transfer, an adjustment that found goods) prints its own: one section, the lines that
 * received a quantity, at the price level asked for, where `booked` is the line's own cost. „Приел" is the bill's
 * creator on a bill's receipt, the movement's on its own.
 *
 * A dispatch, a write-off, a draft and goods taken back print none (422, with a code the screens word). The cost of a
 * movement is a cost figure (S-39): a role without them gets no booked price; a session told of no bill (#493) gets
 * the movement's own receipt, which names none. Invented names. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows
 * deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController).use(invoiceExportController).use(movementController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
async function tokenFor(u: { id: string; orgId: string }) {
  return (signer as any).decorator.jwt.sign({
    id: u.id, orgId: u.orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Елена', lastName: 'Петрова', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
}

const level = (key: string): StockReceiptPriceLevel => {
  const found = stockReceiptLevelOf(key)
  if (!found) throw new Error(`no such level: ${key}`)
  return found
}
const tier = (name: string, finalPrice: number) => ({ name, percent: 0, finalPrice, manualOverride: true })
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
/** A rendered PDF, but for what differs between any two renders of the same page (see `print-signers.flow`). */
const pdfText = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
  .replace(/\/(CreationDate|ModDate) \(D:[^)]*\)/g, '/$1 ()')
  .replace(/node\d{8}/g, 'node')
  .replace(/\/Names \[[^\]]*\]/g, '/Names []')
const pdfBody = async (res: Response) => pdfText(new Uint8Array(await res.arrayBuffer()))

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const maker = await createTestUser(org._id, { firstName: 'Елена', lastName: 'Петрова' } as any)
  const colleague = await createTestUser(org._id, { firstName: 'Иван', lastName: 'Колев', username: 'ivan', email: 'ivan@stock-receipt.test' } as any)
  const supplier = await createTestContact(org._id, { companyName: 'Доставчик АД', type: 'supplier' } as any)
  const customer = await createTestContact(org._id, { companyName: 'Клиент ООД', type: 'customer' } as any)
  const north = await createTestWarehouse(org._id, { name: 'Склад Север', isDefault: true } as any)
  const south = await createTestWarehouse(org._id, { name: 'Склад Юг' } as any)
  const bolt = await createTestProduct(org._id, {
    sku: 'PRD-0001', name: 'Болт М8', unit: 'pcs', purchasePrice: 5, sellingPrice: 0.09, taxRate: 20,
    priceTiers: [tier('Доставна цена', 0.0391), tier('Цена на едро', 0.0611)],
  } as any)
  const nut = await createTestProduct(org._id, {
    sku: 'PRD-0002', name: 'Гайка М8', unit: 'kg', purchasePrice: 2, sellingPrice: 19.9, taxRate: 20,
    priceTiers: [tier('Цена на едро', 15.75)],
  } as any)
  const token = await tokenFor({ id: String(maker._id), orgId })

  async function raw(method: string, path: string, body?: any, as: string = token) {
    return app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
  }
  async function call(method: string, path: string, body?: any, as?: string) {
    const res = await raw(method, path, body, as)
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  /** A supplier bill received into the two warehouses: two receipts. */
  async function receivedBill() {
    const ls = [[bolt, north, 100, 0.0472], [nut, south, 2.5, 12.5]].map(([p, wh, quantity, unitPrice]: any) => ({
      productId: String(p._id), warehouseId: String(wh._id), description: p.name, quantity, unit: p.unit, unitPrice, taxRate: 20,
    }))
    const made = await call('POST', '/invoices', {
      type: 'invoice', direction: 'incoming', contactId: String(supplier._id), issueDate: '2026-10-29', currency: 'EUR',
      reference: 'SUP-77', lines: ls, subtotal: 35.97, total: 43.16,
    })
    expect(made.status).toBe(200)
    expect((await call('POST', `/invoices/${made.json.invoice.id}/receive`)).status).toBe(200)
    const bill: any = await Invoice.findById(made.json.invoice.id).lean().exec()
    const receipts: any[] = await StockMovement.find({ orgId, invoiceId: bill._id, type: 'receipt' }).sort({ movementNumber: 1 }).lean().exec()
    expect(receipts).toHaveLength(2)
    return { bill, receipts }
  }

  /** A movement as its form saves it, booked unless told otherwise. */
  async function movement(body: Record<string, any>, opts: { draft?: boolean } = {}) {
    const lines = (body.lines as Array<[any, number, number]>).map(([p, quantity, unitCost]) => ({
      productId: String(p._id), quantity, unitCost, totalCost: quantity * unitCost,
    }))
    const created = await call('POST', '/warehouse/movement', {
      date: '2026-10-20', ...body, lines, totalAmount: lines.reduce((s, l) => s + l.totalCost, 0),
    })
    expect([created.status, created.json?.message]).toEqual([200, undefined])
    const id = created.json.stockMovement._id || created.json.stockMovement.id
    if (!opts.draft) expect((await call('POST', `/warehouse/movement/${id}/confirm`, {})).status).toBe(200)
    return StockMovement.findById(id).lean().exec() as Promise<any>
  }
  const receipt = (lines: Array<[any, number, number]>, opts?: { draft?: boolean }) =>
    movement({ type: 'receipt', toWarehouseId: String(north._id), contactId: String(supplier._id), lines }, opts)

  const stockReceipt = (id: unknown, key?: string, as?: string) =>
    raw('GET', `/warehouse/movement/${String(id)}/stock-receipt?locale=bg${key === undefined ? '' : `&priceLevel=${encodeURIComponent(key)}`}`, undefined, as)
  const billStockReceipt = (id: unknown, key: string) =>
    raw('GET', `/invoicing/export/${String(id)}?doc=stock_receipt&format=pdf&locale=bg&priceLevel=${encodeURIComponent(key)}`)
  /** The same two prints at several levels, comma-separated in their order (2026-12-10). */
  const stockReceiptAtLevels = (id: unknown, keys: string, as?: string) =>
    raw('GET', `/warehouse/movement/${String(id)}/stock-receipt?locale=bg&priceLevels=${encodeURIComponent(keys)}`, undefined, as)
  const billStockReceiptAtLevels = (id: unknown, keys: string) =>
    raw('GET', `/invoicing/export/${String(id)}?doc=stock_receipt&format=pdf&locale=bg&priceLevels=${encodeURIComponent(keys)}`)
  /** What the movements list says of each row: may it print a stock receipt. */
  async function listed(as?: string): Promise<Record<string, boolean>> {
    const res = await call('GET', '/warehouse/movement?size=100', undefined, as)
    expect(res.status).toBe(200)
    return Object.fromEntries(res.json.stockMovements.map((m: any) => [m.number, m.printsStockReceipt]))
  }

  /** A session on a role of its own (FR-27), with exactly these capabilities and what they imply. */
  async function sessionWith(name: string, caps: string[]) {
    await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
    const role: any = await Role.create({
      orgId: org._id, name, isBuiltin: false, edited: true, version: 1,
      legacy: { role: 'member', permissions: ['inventory.read'] }, caps: withImplied(caps as any),
    } as any)
    const member = await createTestUser(org._id, { role: 'member', username: name.toLowerCase(), email: `${name.toLowerCase()}@stock-receipt.test` } as any)
    await User.updateOne({ _id: member._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(member._id)
    forgetRole(role._id)
    return { caps: role.caps as string[], token: await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(member._id).exec())!)) as string }
  }

  return {
    org, orgId, maker, colleague, customer, north, south, bolt, nut, call, receivedBill, movement, receipt,
    stockReceipt, billStockReceipt, stockReceiptAtLevels, billStockReceiptAtLevels, listed, sessionWith,
  }
}

describe('„Складова разписка" of a receipt a supplier bill booked', () => {
  it('prints that bill\'s stock receipt: the same file under the same name, from either of its receipts', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()

    const fromBill = await w.billStockReceipt(bill._id, 'booked')
    expect(fromBill.status).toBe(200)
    const sheet = await pdfBody(fromBill)
    for (const m of receipts) {
      const res = await w.stockReceipt(m._id, 'booked')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/pdf')
      expect(res.headers.get('content-disposition')).toContain(`"${bill.invoiceNumber}-stock-receipt.pdf"`)
      expect(await pdfBody(res)).toBe(sheet)
    }
    expect(await w.listed()).toMatchObject(Object.fromEntries(receipts.map(m => [m.movementNumber, true])))
  }, 180_000)

  it('at several levels too (2026-12-10): from either of its receipts, the bill\'s file at those levels, in that order', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()

    const fromBill = await w.billStockReceiptAtLevels(bill._id, 'booked,Цена на едро')
    expect(fromBill.status).toBe(200)
    const sheet = await pdfBody(fromBill)
    expect(sheet).not.toBe(await pdfBody(await w.billStockReceiptAtLevels(bill._id, 'Цена на едро,booked')))
    for (const m of receipts) {
      const res = await w.stockReceiptAtLevels(m._id, 'booked,Цена на едро')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-disposition')).toContain(`"${bill.invoiceNumber}-stock-receipt.pdf"`)
      expect(await pdfBody(res)).toBe(sheet)
    }
  }, 180_000)

  it('„Приел" is who entered the bill, whoever booked its receipts; the movement\'s own receipt names its creator', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()
    await StockMovement.updateMany({ _id: { $in: receipts.map(m => m._id) } }, { $set: { createdBy: w.colleague._id } }).exec()

    expect((await buildStockReceiptData(w.orgId, bill, 'bg', [level('booked')]))!.receivedBy).toBe('Елена Петрова')
    const own = await buildMovementStockReceiptData(w.orgId, { ...receipts[0], createdBy: w.colleague._id }, 'bg', [level('booked')])
    expect(own!.receivedBy).toBe('Иван Колев')
  }, 60_000)

  it('a voided bill took its goods back: its receipts print none, and say so without naming the bill', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()
    expect((await w.call('POST', `/invoices/${bill._id}/void`)).status).toBe(200)

    for (const m of receipts) {
      const res = await w.stockReceipt(m._id, 'booked')
      expect(res.status).toBe(422)
      const body = await res.json()
      expect(body.code).toBe('stock_receipt_voided')
      expect(body.message).not.toContain(bill.invoiceNumber)
    }
    expect(Object.values(await w.listed()).some(Boolean)).toBe(false)
  }, 60_000)
})

describe('„Складова разписка" of a movement no bill booked', () => {
  it('a receipt prints its own: one section, the goods at the level asked for, and „Приел" its creator', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])

    const wholesale = await buildMovementStockReceiptData(w.orgId, r, 'bg', [level('Цена на едро')])
    expect(wholesale!.sections.map(s => [s.number, s.warehouse, s.lines.map(l => [l.name, l.unit, l.quantity, ...l.unitPrices])])).toEqual([
      [r.movementNumber, 'Склад Север', [['Болт М8', 'pcs', 10, 0.0611], ['Гайка М8', 'kg', 4, 15.75]]],
    ])
    expect([wholesale!.bill, wholesale!.receivedBy]).toEqual([undefined, 'Елена Петрова'])
    // As booked: each line's own cost.
    const booked = await buildMovementStockReceiptData(w.orgId, r, 'bg', [level('booked')])
    expect(booked!.sections[0].lines.map(l => l.unitPrices)).toEqual([[5.5], [2.25]])
    const page = text(buildStockReceiptHtml(wholesale!).html)
    expect(page).toContain('Приел: Елена Петрова')
    expect(page).not.toContain('Входяща фактура')

    const res = await w.stockReceipt(r._id, 'Цена на едро')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(`"${r.movementNumber}-stock-receipt.pdf"`)
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
    // With no level named, what the dialog opens on: „Цена на едро".
    expect((await w.stockReceipt(r._id)).status).toBe(200)
    expect((await w.listed())[r.movementNumber]).toBe(true)
  }, 120_000)

  it('at several levels (2026-12-10): each line at every level asked, in the order asked, in the route\'s file too', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])
    const asked = [level('Цена на едро'), level('booked'), level('Доставна цена')]

    const data = await buildMovementStockReceiptData(w.orgId, r, 'bg', asked)
    // The nut has no „Доставна цена": a dash there. A level and a booked cost are both in the org's currency.
    expect(data!.sections[0].lines.map(l => [l.name, l.unitPrices])).toEqual([['Болт М8', [0.0611, 5.5, 0.0391]], ['Гайка М8', [15.75, 2.25, null]]])
    expect(data!.currencies).toEqual(['EUR', 'EUR', 'EUR'])

    const res = await w.stockReceiptAtLevels(r._id, 'Цена на едро,booked,Доставна цена')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(`"${r.movementNumber}-stock-receipt.pdf"`)
    const print = await pdfBody(res)
    expect(print).toBe(pdfText((await generateStockReceiptPDF(data!))!))
    const reversed = await buildMovementStockReceiptData(w.orgId, r, 'bg', [...asked].reverse())
    expect(print).not.toBe(pdfText((await generateStockReceiptPDF(reversed!))!))
  }, 120_000)

  it('a transfer prints the goods it brought into the warehouse they went to, and where they came from', async () => {
    const w = await world()
    await w.receipt([[w.bolt, 10, 5.5]])
    const t = await w.movement({ type: 'transfer', fromWarehouseId: String(w.north._id), toWarehouseId: String(w.south._id), lines: [[w.bolt, 4, 5.5]] })

    const data = await buildMovementStockReceiptData(w.orgId, t, 'bg', [level('Цена на едро')])
    expect(data!.sections.map(s => [s.warehouse, s.lines.map(l => [l.name, l.quantity, ...l.unitPrices])])).toEqual([['Склад Юг', [['Болт М8', 4, 0.0611]]]])
    expect(data!.from).toEqual({ name: 'Склад Север', external: false })
    expect(text(buildStockReceiptHtml(data!).html)).toContain('От склад: Склад Север')

    const res = await w.stockReceipt(t._id, 'Цена на едро')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(`"${t.movementNumber}-stock-receipt.pdf"`)
    expect((await w.listed())[t.movementNumber]).toBe(true)
  }, 120_000)

  it('an adjustment prints only the lines that brought goods in; one that only took some away prints none', async () => {
    const w = await world()
    await w.receipt([[w.bolt, 10, 5.5]])
    const mixed = await w.movement({ type: 'adjustment', toWarehouseId: String(w.north._id), lines: [[w.bolt, -2, 5.5], [w.nut, 3, 2]] })
    const data = await buildMovementStockReceiptData(w.orgId, mixed, 'bg', [level('booked')])
    expect(data!.sections[0].lines.map(l => [l.name, l.quantity, ...l.unitPrices])).toEqual([['Гайка М8', 3, 2]])

    const taken = await w.movement({ type: 'adjustment', toWarehouseId: String(w.north._id), lines: [[w.bolt, -1, 5.5]] })
    const res = await w.stockReceipt(taken._id, 'booked')
    expect(res.status).toBe(422)
    expect((await res.json()).code).toBe('no_goods_received')
    expect(await w.listed()).toMatchObject({ [mixed.movementNumber]: true, [taken.movementNumber]: false })
  }, 120_000)

  it('a dispatch, a write-off and a draft bring nothing in; a reverted receipt took its goods back: none prints', async () => {
    const w = await world()
    const kept = await w.receipt([[w.bolt, 10, 5.5]])
    const dispatch = await w.movement({ type: 'dispatch', fromWarehouseId: String(w.north._id), contactId: String(w.customer._id), lines: [[w.bolt, 1, 5.5]] })
    const writeOff = await w.movement({ type: 'adjustment', fromWarehouseId: String(w.north._id), lines: [[w.bolt, 1, 5.5]] })
    const draft = await w.receipt([[w.bolt, 3, 5.5]], { draft: true })
    const reverted = await w.receipt([[w.nut, 2, 2]])
    expect((await w.call('POST', `/warehouse/movement/${reverted._id}/revert`)).status).toBe(200)

    for (const [m, code] of [[dispatch, 'not_a_stock_receipt'], [writeOff, 'not_a_stock_receipt'], [draft, 'not_a_stock_receipt'], [reverted, 'stock_receipt_voided']] as const) {
      const res = await w.stockReceipt(m._id, 'booked')
      expect({ number: m.movementNumber, status: res.status, code: (await res.json()).code }).toEqual({ number: m.movementNumber, status: 422, code })
    }
    const rows = await w.listed()
    expect(rows).toMatchObject({ [kept.movementNumber]: true, [dispatch.movementNumber]: false, [writeOff.movementNumber]: false, [draft.movementNumber]: false, [reverted.movementNumber]: false })
    // What the list and the route decide by, on the stored rows.
    expect(movementStockReceiptRefusal(await StockMovement.findById(reverted._id).lean().exec())?.code).toBe('stock_receipt_voided')

    const junk = await w.stockReceipt(kept._id, 'Цена 11')
    expect(junk.status).toBe(422)
    expect((await junk.json()).code).toBe('unknown_price_level')
    expect((await w.stockReceipt('0123456789abcdef01234567', 'booked')).status).toBe(404)
  }, 120_000)
})

describe('who prints what (S-39, #493)', () => {
  it('a role without the cost figures gets no booked cost of a movement; the levels it sees print, its own receipt for a bill\'s', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()
    const r = await w.receipt([[w.bolt, 10, 5.5]])
    const stock = await w.sessionWith('Sklad', ['movements.view', 'products.view', 'products.price:wholesale'])
    expect(stock.caps).not.toContain('products.costs')
    expect(stock.caps).not.toContain('bills.view')

    const booked = await w.stockReceipt(r._id, 'booked', stock.token)
    expect(booked.status).toBe(403)
    expect(await booked.json()).toMatchObject({ code: 'capability_required', capabilities: ['products.costs'] })
    for (const res of [await w.stockReceipt(r._id, 'Цена на едро', stock.token), await w.stockReceipt(r._id, undefined, stock.token)]) {
      expect(res.status).toBe(200)
      expect(res.headers.get('content-disposition')).toContain(`"${r.movementNumber}-stock-receipt.pdf"`)
    }

    // A receipt a bill booked: the bill does not exist for this session, so it prints the movement's own receipt,
    // named by the movement, and the booked price is still a cost.
    const own = await w.stockReceipt(receipts[0]._id, 'Цена на едро', stock.token)
    expect(own.status).toBe(200)
    const disposition = own.headers.get('content-disposition') || ''
    expect(disposition).toContain(`"${receipts[0].movementNumber}-stock-receipt.pdf"`)
    expect(disposition).not.toContain(bill.invoiceNumber)
    expect((await w.stockReceipt(receipts[0]._id, 'booked', stock.token)).status).toBe(403)
    // The list offers the print: whether a row prints tells nothing of its costs.
    expect(await w.listed(stock.token)).toMatchObject({ [r.movementNumber]: true, [receipts[0].movementNumber]: true })
  }, 180_000)

  it('several levels: one it does not see refuses the whole print, by every capability missing; the levels it sees print', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5]])
    const shelf = await w.sessionWith('Shelf', ['movements.view', 'products.view', 'products.price:wholesale', 'products.price:selling'])

    const seen = await w.stockReceiptAtLevels(r._id, 'selling,Цена на едро', shelf.token)
    expect(seen.status).toBe(200)
    expect(seen.headers.get('content-disposition')).toContain(`"${r.movementNumber}-stock-receipt.pdf"`)
    for (const [keys, capabilities] of [
      ['selling,booked', ['products.costs']],
      // „Цена с ТО" and the booked cost are both cost figures: the capability once.
      ['Доставна цена,booked,Цена 1', ['products.costs', 'products.price:1']],
    ] as const) {
      const res = await w.stockReceiptAtLevels(r._id, keys, shelf.token)
      expect({ keys, status: res.status }).toEqual({ keys, status: 403 })
      expect(await res.json()).toMatchObject({ code: 'capability_required', capabilities })
    }
  }, 180_000)

  it('a role that sees bills prints the bill\'s receipt, booked prices included, when it may print the bill\'s documents', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()
    const buyer = await w.sessionWith('Buyer', ['movements.view', 'bills.view', 'sales-docs.view', 'sales-docs.export', 'products.view'])
    const res = await w.stockReceipt(receipts[1]._id, 'booked', buyer.token)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(`"${bill.invoiceNumber}-stock-receipt.pdf"`)

    const reader = await w.sessionWith('Reader', ['movements.view', 'bills.view', 'products.view'])
    const refused = await w.stockReceipt(receipts[1]._id, 'booked', reader.token)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'capability_required', capabilities: ['sales-docs.export'] })
  }, 180_000)
})
