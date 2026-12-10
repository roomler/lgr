import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestWarehouse, createTestProduct } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { receiptBillController } from 'api/src/invoicing/controllers/receipt-bill.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { billStockMovementsData } from 'services/biz/stock-movement-print.service'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { buildStockMovementsHtml, generateStockMovementPDF } from 'reporting/pdf/stock-movement.pdf'
import { Invoice, Org, Product, Role, StockMovement, User } from 'db/models'
import { config } from 'config'
import { withImplied } from 'config/access'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { STOCK_RECEIPT_PRICE_LEVELS, stockReceiptLevelOf, type StockReceiptPriceLevel } from 'config/stock-receipt-price'

/**
 * „Складова разписка" printed from a supplier bill: `GET /invoicing/export/:id?doc=stock_receipt`.
 *
 * It prints the goods the bill booked — the completed receipts whose `invoiceId` is the bill: the
 * ones a bill makes when it is received (one per warehouse), or the receipts a bill was made from,
 * which it claims while still a draft. Refused for anything but a supplier bill (422), for a voided
 * one (422), and when nothing is booked (404). `GET /invoices/:id` names the receipts, so the form
 * offers the print only when there is something to print.
 *
 * Owner, 2026-11-15: it is the sheet the warehouse prices the goods from. `?priceLevel=` says which
 * price its lines carry (`config/stock-receipt-price`): a level of the catalogue, or `booked`, what the
 * receipt was booked at. Without one it prints „Цена на едро". A level the caller's role does not see is
 * refused (403), a name that is no level too (422). Since 2026-12-10 `?priceLevels=` asks for several,
 * comma-separated, printed in that order, each checked the same way, and sent empty asks for none.
 *
 * Since 2026-12-10 (owner) each receipt prints as its own stock movement document (`stock-movement.pdf`), the
 * one its movement prints, a page each, and a level is the price the movement KEPT when it happened
 * (`config/movement-prices`); a receipt that keeps none (booked before they were kept) prints the
 * catalogue's of the day it is printed. The tests set or clear what a receipt keeps themselves.
 *
 * Driven over HTTP through the real controllers. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows
 * deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any)
    .use(invoiceController).use(invoiceExportController).use(receiptBillController).use(movementController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
async function tokenFor(u: { id: string; orgId: string }) {
  return (signer as any).decorator.jwt.sign({
    id: u.id, orgId: u.orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
}

/** A level by the key a request names it with. */
const level = (key: string): StockReceiptPriceLevel => {
  const found = stockReceiptLevelOf(key)
  if (!found) throw new Error(`no such level: ${key}`)
  return found
}
const BOOKED = level('booked')

/** The pages a bill prints at `levels`: one stock movement document per receipt it booked. */
async function pagesOf(orgId: string, bill: any, locale: string, levels: StockReceiptPriceLevel[]) {
  const data = await billStockMovementsData(orgId, bill, locale, levels)
  if (!data) throw new Error('the bill booked no goods')
  return data.sheets
}
const tier = (name: string, finalPrice: number) => ({ name, percent: 0, finalPrice, manualOverride: true })

/** Just the text of a page, for what it says rather than its markup. */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const pad = (n: number) => String(n).padStart(2, '0')
/** A day as the sheet prints it. */
const day = (d: Date) => `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`
/** A rendered PDF, but for what differs between any two renders of the same page (see `print-signers.flow`). */
const pdfBody = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
  .replace(/\/(CreationDate|ModDate) \(D:[^)]*\)/g, '/$1 ()')
  .replace(/node\d{8}/g, 'node')
  .replace(/\/Names \[[^\]]*\]/g, '/Names []')
const pdfOf = async (res: Response) => pdfBody(new Uint8Array(await res.arrayBuffer()))

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const supplier = await createTestContact(org._id, { companyName: 'Доставчик АД', type: 'supplier' } as any)
  const customer = await createTestContact(org._id, { companyName: 'Клиент ООД', type: 'customer' } as any)
  const north = await createTestWarehouse(org._id, { name: 'Склад Север', isDefault: true } as any)
  const south = await createTestWarehouse(org._id, { name: 'Склад Юг' } as any)
  // The catalogue's prices, none of them a figure a bill below books at: a level is never mistaken for a cost.
  // The bolt has a „Цена 2" of nothing; the nut has no „Доставна цена", „Цена 1" or „Цена 2" slot at all.
  const bolt = await createTestProduct(org._id, {
    sku: 'PRD-0001', name: 'Болт М8', unit: 'pcs', purchasePrice: 5, sellingPrice: 0.09, taxRate: 20,
    priceTiers: [tier('Доставна цена', 0.0391), tier('Цена на едро', 0.0611), tier('Цена 1', 0.0724), tier('Цена 2', 0)],
  } as any)
  const nut = await createTestProduct(org._id, {
    sku: 'PRD-0002', name: 'Гайка М8', unit: 'kg', purchasePrice: 2, sellingPrice: 19.9, taxRate: 20,
    priceTiers: [tier('Цена на едро', 15.75)],
  } as any)
  const token = await tokenFor({ id: String(user._id), orgId })

  async function raw(method: string, path: string, body?: any, as: string = token) {
    return app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
  }
  async function call(method: string, path: string, body?: any) {
    const res = await raw(method, path, body)
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  /** A supplier bill, as the bill form saves one: a draft, its lines in the warehouses given. */
  async function bill(lines: Array<[any, any, number, number]>, extra: Record<string, any> = {}) {
    const ls = lines.map(([p, wh, quantity, unitPrice]) => ({
      productId: String(p._id), warehouseId: String(wh._id), description: `${p.name} (по фактура)`,
      quantity, unit: p.unit, unitPrice, taxRate: 20,
    }))
    const subtotal = ls.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
    const res = await call('POST', '/invoices', {
      type: 'invoice', direction: 'incoming', contactId: String(supplier._id), issueDate: '2026-10-29', currency: 'EUR',
      reference: 'SUP-77', lines: ls, subtotal, total: +(subtotal * 1.2).toFixed(2), ...extra,
    })
    expect(res.status).toBe(200)
    return res.json.invoice
  }

  /**
   * The bill every price test prints: a bolt into the north, a nut and more bolts into the south. Received, its
   * receipts keeping no prices (booked before movements kept them), so a level is the catalogue's of the day it prints;
   * what a receipt keeps has its own tests below.
   */
  async function receivedBill() {
    const b = await bill([[bolt, north, 100, 0.0472], [nut, south, 2.5, 12.5], [bolt, south, 10, 0.05]])
    expect((await call('POST', `/invoices/${b.id}/receive`)).status).toBe(200)
    await forgetPrices()
    return b
  }

  /** A completed goods receipt from the supplier, as the receipt form books it. */
  async function receipt(lines: Array<[any, number, number]>) {
    const ls = lines.map(([p, q, cost]) => ({ productId: String(p._id), quantity: q, unitCost: cost, totalCost: q * cost }))
    const created = await call('POST', '/warehouse/movement', {
      type: 'receipt', date: '2026-10-20', toWarehouseId: String(north._id), contactId: String(supplier._id),
      lines: ls, totalAmount: ls.reduce((s, l) => s + l.totalCost, 0),
    })
    expect(created.status).toBe(200)
    const id = created.json.stockMovement._id || created.json.stockMovement.id
    expect((await call('POST', `/warehouse/movement/${id}/confirm`, {})).status).toBe(200)
    return StockMovement.findById(id).lean().exec() as Promise<any>
  }

  /**
   * What each line prints, by warehouse: at a level `[name, quantity, price]`, at several in an order
   * `[name, quantity, [the price at each]]`.
   */
  async function printed(billId: string, at: StockReceiptPriceLevel | StockReceiptPriceLevel[]) {
    const sheets = await pagesOf(orgId, await Invoice.findById(billId).lean().exec(), 'bg', Array.isArray(at) ? at : [at])
    return Object.fromEntries(sheets.map(s => [s.to?.name, s.lines.map(l => [l.name, l.quantity, Array.isArray(at) ? l.unitPrices : l.unitPrices![0]])]))
  }

  /** The org's movements keep no prices: booked before they were kept, and not filled in yet. */
  async function forgetPrices() {
    await StockMovement.updateMany({ orgId }, { $unset: { pricesAt: 1, pricesFrom: 1, 'lines.$[].prices': 1 } } as any).exec()
  }

  /** What a movement kept when it happened: each line's prices by level, in line order, taken `at`. */
  async function keepPrices(movementId: unknown, perLine: Array<Record<string, number>>, at: Date) {
    const set: Record<string, unknown> = { pricesAt: at, pricesFrom: 'booking' }
    perLine.forEach((prices, i) => { set[`lines.${i}.prices`] = Object.entries(prices).map(([key, price]) => ({ level: key, price })) })
    await StockMovement.updateOne({ _id: movementId }, { $set: set }).exec()
  }

  const stockReceipt = (id: string, query = 'doc=stock_receipt&format=pdf&locale=bg', as?: string) =>
    raw('GET', `/invoicing/export/${id}?${query}`, undefined, as)
  /** The print at a level, as the dialog asked for it until 2026-12-10. */
  const stockReceiptAt = (id: string, key: string, as?: string) =>
    stockReceipt(id, `doc=stock_receipt&format=pdf&locale=bg&priceLevel=${encodeURIComponent(key)}`, as)
  /** The print at several levels, comma-separated in their order, as the dialog asks for it. */
  const stockReceiptAtLevels = (id: string, keys: string, as?: string) =>
    stockReceipt(id, `doc=stock_receipt&format=pdf&locale=bg&priceLevels=${encodeURIComponent(keys)}`, as)

  /**
   * A session on a role of the org's own (FR-27) that reads bills and prints them but was not given „Цена на едро"
   * or „Цена 3": as the role editor would save it, with what its pages imply.
   */
  async function stockClerk(): Promise<string> {
    await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
    const role: any = await Role.create({
      orgId: org._id, name: 'Склад', isBuiltin: false, edited: true, version: 1,
      legacy: { role: 'member', permissions: ['invoicing.read', 'inventory.read'] },
      caps: withImplied(['bills.view', 'sales-docs.view', 'sales-docs.export', 'products.view', 'products.price:selling', 'products.price:1', 'products.price:2']),
    } as any)
    const member = await createTestUser(org._id, { role: 'member', username: 'sklad', email: 'sklad@stock-receipt.test' } as any)
    await User.updateOne({ _id: member._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(member._id)
    forgetRole(role._id)
    return (signer as any).decorator.jwt.sign(await tokenize((await User.findById(member._id).exec())!))
  }

  return {
    org, orgId, user, supplier, customer, north, south, bolt, nut, call, bill, receivedBill, receipt, printed, forgetPrices, keepPrices,
    stockReceipt, stockReceiptAt, stockReceiptAtLevels, stockClerk,
  }
}

describe('„Складова разписка" of a supplier bill', () => {
  it('a bill received into two warehouses: two receipts, named on the bill, printed one section each', async () => {
    const w = await world()
    const b = await w.receivedBill()

    // The form learns there is something to print — by number, date and warehouse.
    const page = await w.call('GET', `/invoices/${b.id}`)
    const listed = page.json.invoice.stockMovements
    expect(listed.map((m: any) => m.warehouseName).sort()).toEqual(['Склад Север', 'Склад Юг'])
    expect(listed.every((m: any) => /^SM-/.test(m.number) && m.id && m.date)).toBe(true)

    // What the print is made of: the receipts' own lines, the catalog's names and units, and, as
    // booked, the bill's prices (what a bill that receives its own goods books them at).
    const inv = await Invoice.findById(b.id).lean().exec()
    const sections = await pagesOf(w.orgId, inv, 'bg', [BOOKED])
    const byWh = Object.fromEntries(sections.map(s => [s.to?.name, s]))
    expect(byWh['Склад Север'].lines).toEqual([{ name: 'Болт М8', unit: 'pcs', quantity: 100, unitPrices: [0.0472] }])
    expect(byWh['Склад Юг'].lines).toEqual([
      { name: 'Гайка М8', unit: 'kg', quantity: 2.5, unitPrices: [12.5] },
      { name: 'Болт М8', unit: 'pcs', quantity: 10, unitPrices: [0.05] },
    ])
    expect(sections.map(s => s.number).sort()).toEqual(listed.map((m: any) => m.number).sort())

    const res = await w.stockReceiptAt(b.id, 'booked')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    // Two receipts, one file: named by the bill (2026-12-10).
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${page.json.invoice.invoiceNumber}-SM.pdf"`)
    const pdf = Buffer.from(await res.arrayBuffer())
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF')
  }, 120_000)

  it('a DRAFT bill made from receipts prints them: its receipts are booked, whatever the bill', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])
    const made = await w.call('POST', '/invoicing/bills/from-receipt', { movementIds: [String(r._id)] })
    expect(made.status).toBe(200)
    const draft = made.json.invoice
    expect(draft.status).toBe('draft')

    const page = await w.call('GET', `/invoices/${draft.id}`)
    expect(page.json.invoice.stockMovements.map((m: any) => [m.number, m.warehouseName])).toEqual([[r.movementNumber, 'Склад Север']])

    // As booked, the receipt's own costs: it booked them, and the bill keeps the supplier's prices apart.
    expect(await w.printed(draft.id, BOOKED)).toEqual({ 'Склад Север': [['Болт М8', 10, 5.5], ['Гайка М8', 4, 2.25]] })
    // At a level, the catalogue's figures: where the receipt came from changes nothing.
    expect(await w.printed(draft.id, level('Цена на едро'))).toEqual({ 'Склад Север': [['Болт М8', 10, 0.0611], ['Гайка М8', 4, 15.75]] })

    const res = await w.stockReceipt(draft.id)
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
  }, 120_000)

  it('a bill that booked nothing: nothing named, and 404', async () => {
    const w = await world()
    const b = await w.bill([[w.bolt, w.north, 5, 5]])
    expect((await w.call('GET', `/invoices/${b.id}`)).json.invoice.stockMovements).toEqual([])
    const res = await w.stockReceipt(b.id)
    expect(res.status).toBe(404)
    expect((await res.json()).code).toBe('no_goods_booked')
  }, 60_000)

  it('a voided bill: its goods were reversed — nothing named, and 422', async () => {
    const w = await world()
    const b = await w.bill([[w.bolt, w.north, 5, 5]])
    expect((await w.call('POST', `/invoices/${b.id}/receive`)).status).toBe(200)
    expect((await w.call('POST', `/invoices/${b.id}/void`)).status).toBe(200)
    // The receipt is still there, completed, with the bill's id — the print must not offer it.
    expect(await StockMovement.countDocuments({ orgId: w.orgId, invoiceId: b.id, type: 'receipt', status: 'completed' }).exec()).toBe(1)

    expect((await w.call('GET', `/invoices/${b.id}`)).json.invoice.stockMovements).toEqual([])
    const res = await w.stockReceipt(b.id)
    expect(res.status).toBe(422)
    expect((await res.json()).code).toBe('bill_voided')
  }, 60_000)

  it('a sales invoice is no supplier bill: 422, and its page names no receipts', async () => {
    const w = await world()
    const res0 = await w.call('POST', '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: String(w.customer._id), issueDate: '2026-10-29', currency: 'EUR',
      lines: [{ productId: String(w.bolt._id), warehouseId: String(w.north._id), description: 'Болт М8', quantity: 1, unitPrice: 9, taxRate: 20 }],
      subtotal: 9, total: 10.8,
    })
    expect(res0.status).toBe(200)
    const id = res0.json.invoice.id
    expect((await w.call('GET', `/invoices/${id}`)).json.invoice).not.toHaveProperty('stockMovements')
    const res = await w.stockReceipt(id)
    expect(res.status).toBe(422)
    expect((await res.json()).code).toBe('not_a_bill')
  }, 60_000)

  it('prints as PDF only', async () => {
    const w = await world()
    const b = await w.bill([[w.bolt, w.north, 5, 5]])
    expect((await w.call('POST', `/invoices/${b.id}/receive`)).status).toBe(200)
    expect((await w.stockReceipt(b.id, 'doc=stock_receipt&format=xlsx')).status).toBe(400)
  }, 60_000)
})

describe('the price a stock receipt prints', () => {
  it('each level prints the catalogue\'s own figure for it, line by line', async () => {
    const w = await world()
    const b = await w.receivedBill()

    expect(await w.printed(b.id, level('Цена на едро'))).toEqual({
      'Склад Север': [['Болт М8', 100, 0.0611]],
      'Склад Юг': [['Гайка М8', 2.5, 15.75], ['Болт М8', 10, 0.0611]],
    })
    expect(await w.printed(b.id, level('selling'))).toEqual({
      'Склад Север': [['Болт М8', 100, 0.09]],
      'Склад Юг': [['Гайка М8', 2.5, 19.9], ['Болт М8', 10, 0.09]],
    })
    // The slot drawn as „Цена с ТО", by the name it is stored under and by its label alike.
    for (const key of ['Доставна цена', 'Цена с ТО']) {
      expect(await w.printed(b.id, level(key))).toEqual({
        'Склад Север': [['Болт М8', 100, 0.0391]],
        'Склад Юг': [['Гайка М8', 2.5, null], ['Болт М8', 10, 0.0391]],
      })
    }
    // As booked: what the receipts hold, which is no level of the catalogue.
    expect(await w.printed(b.id, BOOKED)).toEqual({
      'Склад Север': [['Болт М8', 100, 0.0472]],
      'Склад Юг': [['Гайка М8', 2.5, 12.5], ['Болт М8', 10, 0.05]],
    })
  }, 60_000)

  it('an article with no price at the level has none: no slot, a slot of nothing; never another level\'s figure', async () => {
    const w = await world()
    const b = await w.receivedBill()
    // „Цена 1": the nut has no such slot.
    expect(await w.printed(b.id, level('Цена 1'))).toEqual({
      'Склад Север': [['Болт М8', 100, 0.0724]],
      'Склад Юг': [['Гайка М8', 2.5, null], ['Болт М8', 10, 0.0724]],
    })
    // „Цена 2": the bolt's is zero, the nut has none.
    expect(await w.printed(b.id, level('Цена 2'))).toEqual({
      'Склад Север': [['Болт М8', 100, null]],
      'Склад Юг': [['Гайка М8', 2.5, null], ['Болт М8', 10, null]],
    })
    // „Цена 9": nobody has it.
    expect(await w.printed(b.id, level('Цена 9'))).toEqual({
      'Склад Север': [['Болт М8', 100, null]],
      'Склад Юг': [['Гайка М8', 2.5, null], ['Болт М8', 10, null]],
    })
    // A selling price of nothing is no price either.
    await Product.updateOne({ _id: w.nut._id }, { $set: { sellingPrice: 0 } }).exec()
    expect((await w.printed(b.id, level('selling')))['Склад Юг']).toEqual([['Гайка М8', 2.5, null], ['Болт М8', 10, 0.09]])
  }, 60_000)

  it('a receipt that keeps no prices: the catalogue\'s figure of the day it is printed, which the page dates', async () => {
    const w = await world()
    const b = await w.receivedBill()
    await Product.updateOne({ _id: w.bolt._id, 'priceTiers.name': 'Цена на едро' }, { $set: { 'priceTiers.$.finalPrice': 0.0688 } }).exec()
    expect((await w.printed(b.id, level('Цена на едро')))['Склад Север']).toEqual([['Болт М8', 100, 0.0688]])
    // What was booked is what was booked.
    expect((await w.printed(b.id, BOOKED))['Склад Север']).toEqual([['Болт М8', 100, 0.0472]])
    for (const sheet of await pagesOf(w.orgId, await Invoice.findById(b.id).lean().exec(), 'bg', [level('Цена на едро')])) {
      expect(sheet.pricesTaken?.live).toBe(true)
      expect(text(buildStockMovementsHtml([sheet]).html)).toContain(`Цени към: ${day(new Date())}`)
    }
  }, 60_000)

  it('an article the catalogue no longer has: the bill line\'s wording, no price at a level, its booked price as booked', async () => {
    const w = await world()
    const b = await w.receivedBill()
    await Product.deleteOne({ _id: w.nut._id }).exec()
    expect((await w.printed(b.id, level('Цена на едро')))['Склад Юг']).toEqual([['Гайка М8 (по фактура)', 2.5, null], ['Болт М8', 10, 0.0611]])
    expect((await w.printed(b.id, level('selling')))['Склад Юг']).toEqual([['Гайка М8 (по фактура)', 2.5, null], ['Болт М8', 10, 0.09]])
    expect((await w.printed(b.id, BOOKED))['Склад Юг']).toEqual([['Гайка М8 (по фактура)', 2.5, 12.5], ['Болт М8', 10, 0.05]])
  }, 60_000)

  it('the page: the level by name, each line at it, a dash where there is none, and no total', async () => {
    const w = await world()
    const b = await w.receivedBill()
    const inv = await Invoice.findById(b.id).lean().exec()

    const data = await pagesOf(w.orgId, inv, 'bg', [level('Цена 1')])
    for (const sheet of data) {
      expect(sheet.prices).toEqual([{ kind: 'tier', tier: 'Цена 1' }])
      expect(sheet.currencies).toEqual(['EUR'])
    }
    const { html } = buildStockMovementsHtml(data)
    const page = text(html)
    // Each receipt is its own document, under the title its movement prints (2026-12-10), the bill named on it.
    expect(page.match(/СТОКОВА РАЗПИСКА/g)).toHaveLength(2)
    expect(page.match(/Входяща фактура: № [^ ]+ от 29\.10\.2026/g)).toHaveLength(2)
    expect(page.match(/Цена: Цена 1 \(€\)/g)).toHaveLength(2)
    // 100 × 0.0724 = 7.24 and 10 × 0.0724 = 0.72 to the cent; the nut has no „Цена 1".
    expect(html).toContain('<td class="c-price fit">0.0724</td>')
    expect(html).toContain('<td class="c-amount fit">7.24</td>')
    expect(html).toContain('<td class="c-amount fit">0.72</td>')
    expect(html.match(/<td class="c-price fit">—<\/td>/g)).toHaveLength(1)
    expect(html.match(/<td class="c-amount fit">—<\/td>/g)).toHaveLength(1)
    // Not the booked figures, and nothing added up.
    for (const booked of ['0.0472', '12.50', '31.25']) expect({ booked, printed: page.includes(booked) }).toEqual({ booked, printed: false })
    expect(page).not.toMatch(/Общо|ДДС/)

    // The other names a sheet can carry, from the same bill.
    const named = async (key: string) => text(buildStockMovementsHtml(await pagesOf(w.orgId, inv, 'bg', [level(key)])).html)
    expect(await named('Цена на едро')).toContain('Цена: Цена на едро (€)')
    expect(await named('selling')).toContain('Цена: Продажна цена (€)')
    expect(await named('Доставна цена')).toContain('Цена: Цена с ТО (€)')
    const asBooked = await named('booked')
    expect(asBooked).toContain('Цена: Цена на заприходяване (€)')
    expect(asBooked).toContain('0.0472')
    expect(asBooked).not.toMatch(/Общо|ДДС/)
  }, 60_000)
})

describe('asking the route for a level', () => {
  it('prints the level asked for, and „Цена на едро" when none is', async () => {
    const w = await world()
    const b = await w.receivedBill()
    for (const res of [await w.stockReceipt(b.id), await w.stockReceiptAt(b.id, 'Цена 1')]) {
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/pdf')
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
    }
  }, 120_000)

  it('a name that is no level: 422, and not the default in its place', async () => {
    const w = await world()
    const b = await w.receivedBill()
    for (const junk of ['Цена 11', 'wholesale', 'total']) {
      const res = await w.stockReceiptAt(b.id, junk)
      expect({ junk, status: res.status }).toEqual({ junk, status: 422 })
      const body = await res.json()
      expect(body.code).toBe('unknown_price_level')
      expect(body.message).toContain(junk)
    }
  }, 60_000)

  it('a level the caller\'s role does not see: 403, whatever the request says; the levels it sees print', async () => {
    const w = await world()
    const b = await w.receivedBill()
    // The org's people get a role each (FR-27), and this one was not given „Цена на едро" or „Цена 3".
    const asMember = await w.stockClerk()

    for (const [key, capability] of [['Цена на едро', 'products.price:wholesale'], ['Цена 3', 'products.price:3']]) {
      const res = await w.stockReceiptAt(b.id, key, asMember)
      expect({ key, status: res.status }).toEqual({ key, status: 403 })
      expect(await res.json()).toMatchObject({ code: 'capability_required', capabilities: [capability] })
    }
    // What it does see prints: a level of its own, the booked price, and, with no level named, the
    // first level it sees in place of the „Цена на едро" it does not.
    for (const res of [await w.stockReceiptAt(b.id, 'Цена 1', asMember), await w.stockReceiptAt(b.id, 'booked', asMember), await w.stockReceipt(b.id, undefined, asMember)]) {
      expect(res.status).toBe(200)
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
    }
    // The Administrator of the same org still prints every level.
    expect((await w.stockReceiptAt(b.id, 'Цена на едро')).status).toBe(200)
  }, 180_000)
})

describe('several levels in an order (owner, 2026-12-10: "add and sort multiple prices")', () => {
  it('each line carries its price at every level asked, in the order asked; the sheet names them so', async () => {
    const w = await world()
    const b = await w.receivedBill()
    const asked = [level('Цена 1'), level('selling'), BOOKED]

    // The nut has no „Цена 1": a dash there, its other prices beside it.
    expect(await w.printed(b.id, asked)).toEqual({
      'Склад Север': [['Болт М8', 100, [0.0724, 0.09, 0.0472]]],
      'Склад Юг': [['Гайка М8', 2.5, [null, 19.9, 12.5]], ['Болт М8', 10, [0.0724, 0.09, 0.05]]],
    })
    expect(await w.printed(b.id, [...asked].reverse())).toEqual({
      'Склад Север': [['Болт М8', 100, [0.0472, 0.09, 0.0724]]],
      'Склад Юг': [['Гайка М8', 2.5, [12.5, 19.9, null]], ['Болт М8', 10, [0.05, 0.09, 0.0724]]],
    })

    const data = await pagesOf(w.orgId, await Invoice.findById(b.id).lean().exec(), 'bg', asked)
    for (const sheet of data) {
      expect(sheet.prices).toEqual([{ kind: 'tier', tier: 'Цена 1' }, { kind: 'selling' }, { kind: 'booked', word: 'in' }])
      expect(sheet.currencies).toEqual(['EUR', 'EUR', 'EUR'])
    }
    const { html } = buildStockMovementsHtml(data)
    // One heading per level, in order, in each of the two sections; the currency once; no value column.
    const headings = [...html.matchAll(/<th class="c-price c-level fit">([^<]*)<\/th>/g)].map(m => m[1])
    expect(headings).toEqual(['Цена 1', 'Продажна цена', 'Цена на заприходяване', 'Цена 1', 'Продажна цена', 'Цена на заприходяване'])
    expect(text(html).match(/Цени: Цена 1, Продажна цена, Цена на заприходяване \(€\)/g)).toHaveLength(2)
    expect(html).not.toContain('c-amount')
    expect(html.match(/<td class="c-price fit">—<\/td>/g)).toHaveLength(1)
  }, 60_000)

  it('the route prints them in the order asked: its file is the sheet of those levels, in that order', async () => {
    const w = await world()
    const b = await w.receivedBill()
    const inv = await Invoice.findById(b.id).lean().exec()
    const sheetOf = async (keys: string[]) => pdfBody((await generateStockMovementPDF(await pagesOf(w.orgId, inv, 'bg', keys.map(level))))!)

    const res = await w.stockReceiptAtLevels(b.id, 'Цена 1,selling,booked')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    const print = await pdfOf(res)
    expect(print).toBe(await sheetOf(['Цена 1', 'selling', 'booked']))
    expect(print).not.toBe(await sheetOf(['selling', 'Цена 1', 'booked']))
    // A list of one prints what `priceLevel` prints, byte for byte: the sheet of one level is the sheet it always was.
    expect(await pdfOf(await w.stockReceiptAtLevels(b.id, 'Цена 1'))).toBe(await pdfOf(await w.stockReceiptAt(b.id, 'Цена 1')))
  }, 180_000)

  it('refused, never printed with a level dropped: no such level, one asked twice, more than there are, and both parameters', async () => {
    const w = await world()
    const b = await w.receivedBill()
    const refusal = async (res: Response) => ({ status: res.status, code: (await res.json()).code })

    expect(await refusal(await w.stockReceiptAtLevels(b.id, 'Цена 1,Цена 11'))).toEqual({ status: 422, code: 'unknown_price_level' })
    // „Цена2" is „Цена 2", as everywhere a slot is named.
    expect(await refusal(await w.stockReceiptAtLevels(b.id, 'Цена 2,selling,Цена2'))).toEqual({ status: 422, code: 'duplicate_price_level' })
    const tooMany = [...STOCK_RECEIPT_PRICE_LEVELS.map(l => l.key), 'selling'].join(',')
    expect(await refusal(await w.stockReceiptAtLevels(b.id, tooMany))).toEqual({ status: 422, code: 'too_many_price_levels' })
    const both = await w.stockReceipt(b.id, `doc=stock_receipt&format=pdf&locale=bg&priceLevel=selling&priceLevels=${encodeURIComponent('Цена 1')}`)
    expect(await refusal(both)).toEqual({ status: 422, code: 'conflicting_price_levels' })
    // Every level there is, each once, is no more than there are.
    expect((await w.stockReceiptAtLevels(b.id, STOCK_RECEIPT_PRICE_LEVELS.map(l => l.key).join(','))).status).toBe(200)
  }, 120_000)

  it('one level the role does not see refuses the whole print, naming every capability missing; the levels it sees print', async () => {
    const w = await world()
    const b = await w.receivedBill()
    const asMember = await w.stockClerk()

    for (const [keys, capabilities] of [
      ['Цена 1,Цена на едро', ['products.price:wholesale']],
      ['Цена на едро,Цена 1,Цена 3', ['products.price:wholesale', 'products.price:3']],
    ] as const) {
      const res = await w.stockReceiptAtLevels(b.id, keys, asMember)
      expect({ keys, status: res.status }).toEqual({ keys, status: 403 })
      expect(await res.json()).toMatchObject({ code: 'capability_required', capabilities })
    }
    const seen = await w.stockReceiptAtLevels(b.id, 'Цена 2,selling,booked,Цена 1', asMember)
    expect(seen.status).toBe(200)
    expect(Buffer.from(await seen.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
    // The Administrator of the same org prints the levels the role was refused.
    expect((await w.stockReceiptAtLevels(b.id, 'Цена на едро,Цена 3')).status).toBe(200)
  }, 180_000)
})

describe('a receipt that kept its prices when it happened (owner, 2026-12-10)', () => {
  it('prints the prices it kept, whatever the catalogue says since, even of an article it no longer has', async () => {
    const w = await world()
    const b = await w.receivedBill()
    const into = async (wh: any): Promise<any> => StockMovement.findOne({ orgId: w.orgId, invoiceId: b.id, toWarehouseId: wh._id }).lean().exec()
    const north = await into(w.north)
    const south = await into(w.south)
    // The south receipt's lines are the bill's: the nut, then the bolts.
    await w.keepPrices(north._id, [{ selling: 0.08, 'Цена на едро': 0.055 }], new Date(north.date))
    await w.keepPrices(south._id, [{ selling: 18.5, 'Цена на едро': 14.2 }, { selling: 0.08, 'Цена на едро': 0.055 }], new Date(south.date))
    await Product.updateOne({ _id: w.bolt._id, 'priceTiers.name': 'Цена на едро' }, { $set: { sellingPrice: 0.1, 'priceTiers.$.finalPrice': 0.0688 } }).exec()
    await Product.deleteOne({ _id: w.nut._id }).exec()

    expect(await w.printed(b.id, [level('Цена на едро'), level('selling'), BOOKED])).toEqual({
      'Склад Север': [['Болт М8', 100, [0.055, 0.08, 0.0472]]],
      'Склад Юг': [['Гайка М8 (по фактура)', 2.5, [14.2, 18.5, 12.5]], ['Болт М8', 10, [0.055, 0.08, 0.05]]],
    })
    // Kept on the day the goods came: the page has no day of other prices to name.
    for (const sheet of await pagesOf(w.orgId, await Invoice.findById(b.id).lean().exec(), 'bg', [level('selling')])) {
      expect(sheet.pricesTaken?.live).toBeUndefined()
      expect(text(buildStockMovementsHtml([sheet]).html)).not.toContain('Цени към')
    }
  }, 60_000)

  it('asked for no price (`priceLevels=` sent empty) prints none; asked for nothing, the default level, as before', async () => {
    const w = await world()
    const b = await w.receivedBill()
    const inv = await Invoice.findById(b.id).lean().exec()
    const sheetOf = async (keys: string[]) => pdfBody((await generateStockMovementPDF(await pagesOf(w.orgId, inv, 'bg', keys.map(level))))!)

    const none = await w.stockReceipt(b.id, 'doc=stock_receipt&format=pdf&locale=bg&priceLevels=')
    expect(none.status).toBe(200)
    expect(await pdfOf(none)).toBe(await sheetOf([]))
    expect(await pdfOf(await w.stockReceipt(b.id))).toBe(await sheetOf(['Цена на едро']))
  }, 120_000)

  it('a bill that booked one receipt is printed under that receipt\'s number; several, under the bill\'s', async () => {
    const w = await world()
    const one = await w.bill([[w.bolt, w.north, 5, 5], [w.nut, w.north, 1, 2]])
    expect((await w.call('POST', `/invoices/${one.id}/receive`)).status).toBe(200)
    const only: any = await StockMovement.findOne({ orgId: w.orgId, invoiceId: one.id, type: 'receipt' }).lean().exec()
    const res = await w.stockReceipt(one.id)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${only.movementNumber}.pdf"`)
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
  }, 60_000)
})
