import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestWarehouse, createTestProduct } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { stockMovementDocumentData } from 'services/biz/stock-movement-document.service'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { buildStockMovementHtml, generateStockMovementPDF, type StockMovementData } from 'reporting/pdf/stock-movement.pdf'
import { Invoice, Org, Product, Role, StockMovement, User } from 'db/models'
import { config } from 'config'
import { ALL, withImplied, type Grant } from 'config/access'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { stockReceiptLevelOf, type StockReceiptPriceLevel } from 'config/stock-receipt-price'
import { movementLinePrice } from 'config/movement-prices'

/**
 * „Print Stock Movement" (owner, 2026-12-10): `GET /warehouse/movement/:id/export`, and `/stock-receipt`, the name a tab
 * of the SPA left open across the release still calls.
 *
 * Every movement prints, of any type and status, as its stock movement document: no price unless asked (on `/export`;
 * the alias prints the default level when none is named, as it did), else the levels asked for in their order, each the
 * role's to see (FR-27.11), where `booked`, the line's own price, is a cost figure (S-39). A level is the price the
 * movement KEPT when it happened (`config/movement-prices`); a draft, or a movement that keeps none, prints the
 * catalogue's of the day it is printed, and says so („Цени към"). The document that booked the movement is named on it
 * for a session that reads its kind (#493), while it stands.
 *
 * What a movement keeps is written when it is booked, edited or its document saved; these tests set or clear it
 * themselves. Invented names. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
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
/** One query parameter, after the language. */
const q = (name: string, value: string) => `&${name}=${encodeURIComponent(value)}`
/** A session's grant of exactly these capabilities: what a role of the org's own carries. */
const grantWith = (caps: readonly string[]): Grant => ({ caps: new Set(caps) }) as Grant
const pad = (n: number) => String(n).padStart(2, '0')
/** A day as the sheet prints it. */
const day = (d: Date) => `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`
const DAY_MS = 86_400_000

/** The info table's rows of a sheet, as text. */
function infoRows(data: StockMovementData): string[] {
  const { html } = buildStockMovementHtml(data)
  const at = html.indexOf('<table class="info">')
  if (at < 0) return []
  return html.slice(at, html.indexOf('</table>', at)).split('</tr>').map(r => text(r).trim()).filter(Boolean)
}
/** The „Цени към" row of a sheet, or null. */
const asOf = (data: StockMovementData) => infoRows(data).find(r => r.startsWith('Цени към:')) ?? null

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const maker = await createTestUser(org._id, { firstName: 'Елена', lastName: 'Петрова' } as any)
  const colleague = await createTestUser(org._id, { firstName: 'Иван', lastName: 'Колев', username: 'ivan', email: 'ivan@movement-print.test' } as any)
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

  /** A supplier bill received: a bolt and a nut into the warehouses given, one receipt per warehouse. */
  async function receivedBill(into: { bolt: any; nut: any } = { bolt: north, nut: south }) {
    const ls = [[bolt, into.bolt, 100, 0.0472], [nut, into.nut, 2.5, 12.5]].map(([p, wh, quantity, unitPrice]: any) => ({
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
  const transfer = (lines: Array<[any, number, number]>) =>
    movement({ type: 'transfer', fromWarehouseId: String(north._id), toWarehouseId: String(south._id), lines })
  const dispatch = (lines: Array<[any, number, number]>) =>
    movement({ type: 'dispatch', fromWarehouseId: String(north._id), contactId: String(customer._id), lines })
  const writeOff = (lines: Array<[any, number, number]>) => movement({ type: 'adjustment', fromWarehouseId: String(north._id), lines })

  /** The print, as each route answers it; `query` follows the language (`q`). */
  const exported = (id: unknown, query = '', as?: string) =>
    raw('GET', `/warehouse/movement/${String(id)}/export?locale=bg${query}`, undefined, as)
  const aliased = (id: unknown, query = '', as?: string) =>
    raw('GET', `/warehouse/movement/${String(id)}/stock-receipt?locale=bg${query}`, undefined, as)
  const billPrint = (id: unknown, query = '', as?: string) =>
    raw('GET', `/invoicing/export/${String(id)}?doc=stock_receipt&format=pdf&locale=bg${query}`, undefined, as)

  /** What a movement prints at `keys` (comma-separated, in order; '' for none), for a session of `grant`. */
  async function sheetOf(id: unknown, keys: string, grant: Grant = ALL): Promise<StockMovementData> {
    const m = await StockMovement.findById(id).lean().exec()
    return stockMovementDocumentData(orgId, m, { locale: 'bg', levels: keys ? keys.split(',').map(level) : [], session: { grant } })
  }
  /** That sheet, rendered as a route renders it. */
  const fileOf = async (id: unknown, keys: string, grant: Grant = ALL) => pdfText((await generateStockMovementPDF(await sheetOf(id, keys, grant)))!)

  /** What a movement kept when it happened: each line's prices by level, in line order, taken `at`. */
  async function keepPrices(id: unknown, perLine: Array<Record<string, number>>, at: Date) {
    const set: Record<string, unknown> = { pricesAt: at, pricesFrom: 'booking' }
    perLine.forEach((prices, i) => { set[`lines.${i}.prices`] = Object.entries(prices).map(([key, price]) => ({ level: key, price })) })
    await StockMovement.updateOne({ _id: id }, { $set: set }).exec()
  }
  /** The org's movements keep no prices: booked before they were kept, and not filled in since. */
  async function forgetPrices() {
    await StockMovement.updateMany({ orgId }, { $unset: { pricesAt: 1, pricesFrom: 1, 'lines.$[].prices': 1 } } as any).exec()
  }

  /** A session on a role of its own (FR-27), with exactly these capabilities and what they imply. */
  async function sessionWith(name: string, caps: string[]) {
    await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
    const role: any = await Role.create({
      orgId: org._id, name, isBuiltin: false, edited: true, version: 1,
      legacy: { role: 'member', permissions: ['inventory.read'] }, caps: withImplied(caps as any),
    } as any)
    const member = await createTestUser(org._id, { role: 'member', username: name.toLowerCase(), email: `${name.toLowerCase()}@movement-print.test` } as any)
    await User.updateOne({ _id: member._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(member._id)
    forgetRole(role._id)
    return { caps: role.caps as string[], token: await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(member._id).exec())!)) as string }
  }

  return {
    org, orgId, maker, colleague, customer, north, south, bolt, nut, call, receivedBill, movement, receipt, transfer, dispatch,
    writeOff, exported, aliased, billPrint, sheetOf, fileOf, keepPrices, forgetPrices, sessionWith,
  }
}

describe('„Print Stock Movement" of any movement', () => {
  it('a receipt: no price unless asked; at a level, its price and value; named by its number', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])

    const none = await w.exported(r._id)
    expect(none.status).toBe(200)
    expect(none.headers.get('content-type')).toBe('application/pdf')
    expect(none.headers.get('content-disposition')).toBe(`attachment; filename="${r.movementNumber}.pdf"`)
    expect(await pdfBody(none)).toBe(await w.fileOf(r._id, ''))
    // No price asked: the sheet the movement e-mail attaches, with the receiver named (a print by a session).
    const plain = await w.sheetOf(r._id, '')
    expect([plain.prices, plain.receivedBy, plain.lines.map(l => l.unitPrices)]).toEqual([undefined, 'Елена Петрова', [undefined, undefined]])
    const mailed = await stockMovementDocumentData(w.orgId, await StockMovement.findById(r._id).lean().exec(), { locale: 'bg' })
    expect({ ...plain, receivedBy: undefined }).toEqual({ ...mailed, receivedBy: undefined })

    const wholesale = await w.sheetOf(r._id, 'Цена на едро')
    expect(wholesale.lines.map(l => [l.name, l.unit, l.quantity, l.unitPrices])).toEqual([
      ['Болт М8', 'pcs', 10, [0.0611]], ['Гайка М8', 'kg', 4, [15.75]],
    ])
    expect([wholesale.prices, wholesale.currencies, wholesale.document]).toEqual([[{ kind: 'tier', tier: 'Цена на едро' }], ['EUR'], undefined])
    const res = await w.exported(r._id, q('priceLevel', 'Цена на едро'))
    expect(res.status).toBe(200)
    expect(await pdfBody(res)).toBe(await w.fileOf(r._id, 'Цена на едро'))

    // As booked: each line's own price, the goods' way in.
    const booked = await w.sheetOf(r._id, 'booked')
    expect([booked.lines.map(l => l.unitPrices), booked.prices]).toEqual([[[5.5], [2.25]], [{ kind: 'booked', word: 'in' }]])
    expect(infoRows(booked)).toContain('Цена: Цена на заприходяване (€)')
  }, 180_000)

  it('the alias prints the same, and the default level when none is named; `priceLevels=` sent empty asks for none on both', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5]])
    const file = async (res: Response) => {
      expect(res.status).toBe(200)
      return pdfBody(res)
    }
    const none = await w.fileOf(r._id, '')
    const wholesale = await w.fileOf(r._id, 'Цена на едро')
    expect(none).not.toBe(wholesale)

    expect(await file(await w.exported(r._id))).toBe(none)
    expect(await file(await w.exported(r._id, '&priceLevels='))).toBe(none)
    const aliasNone = await w.aliased(r._id)
    expect(aliasNone.headers.get('content-disposition')).toBe(`attachment; filename="${r.movementNumber}.pdf"`)
    expect(await file(aliasNone)).toBe(wholesale)
    expect(await file(await w.aliased(r._id, '&priceLevels='))).toBe(none)
    expect(await file(await w.aliased(r._id, q('priceLevel', 'selling')))).toBe(await file(await w.exported(r._id, q('priceLevel', 'selling'))))
    // An empty list beside a level asks two things: refused, as both parameters are.
    const both = await w.exported(r._id, `&priceLevels=${q('priceLevel', 'selling')}`)
    expect([both.status, (await both.json()).code]).toEqual([422, 'conflicting_price_levels'])
  }, 180_000)

  it('several levels: each line at every level asked, in the order asked, in the route\'s file too', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])
    const asked = 'Цена на едро,booked,Доставна цена'

    const data = await w.sheetOf(r._id, asked)
    // The nut has no „Доставна цена": a dash there. A level and a booked price are both in the org's currency here.
    expect(data.lines.map(l => [l.name, l.unitPrices])).toEqual([['Болт М8', [0.0611, 5.5, 0.0391]], ['Гайка М8', [15.75, 2.25, null]]])
    expect(data.currencies).toEqual(['EUR', 'EUR', 'EUR'])

    const res = await w.exported(r._id, q('priceLevels', asked))
    expect(res.status).toBe(200)
    const print = await pdfBody(res)
    expect(print).toBe(await w.fileOf(r._id, asked))
    expect(print).not.toBe(await w.fileOf(r._id, 'Доставна цена,booked,Цена на едро'))
    // A list of one prints what `priceLevel` prints.
    expect(await pdfBody(await w.exported(r._id, q('priceLevels', 'selling')))).toBe(await pdfBody(await w.exported(r._id, q('priceLevel', 'selling'))))
  }, 180_000)

  it('a transfer, a dispatch, a write-off, a draft and a reverted receipt print too, with prices', async () => {
    const w = await world()
    await w.receipt([[w.bolt, 10, 5.5]])
    const transfer = await w.transfer([[w.bolt, 4, 5.5]])
    const dispatch = await w.dispatch([[w.bolt, 1, 5.5]])
    const writeOff = await w.writeOff([[w.bolt, 1, 5.5]])
    const draft = await w.receipt([[w.bolt, 3, 5.5]], { draft: true })
    const reverted = await w.receipt([[w.nut, 2, 2]])
    expect((await w.call('POST', `/warehouse/movement/${reverted._id}/revert`)).status).toBe(200)

    for (const m of [transfer, dispatch, writeOff, draft, reverted]) {
      const res = await w.exported(m._id, q('priceLevels', 'booked,selling'))
      expect({ number: m.movementNumber, status: res.status, file: res.headers.get('content-disposition') })
        .toEqual({ number: m.movementNumber, status: 200, file: `attachment; filename="${m.movementNumber}.pdf"` })
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
    }

    // Goods that left a warehouse left at their own price: „Цена на изписване"; a receipt's came in.
    for (const [m, word] of [[transfer, 'out'], [dispatch, 'out'], [writeOff, 'out'], [draft, 'in'], [reverted, 'in']] as const) {
      expect({ number: m.movementNumber, prices: (await w.sheetOf(m._id, 'booked')).prices })
        .toEqual({ number: m.movementNumber, prices: [{ kind: 'booked', word }] })
    }
    expect(infoRows(await w.sheetOf(transfer._id, 'booked'))).toContain('Цена: Цена на изписване (€)')

    const t = await w.sheetOf(transfer._id, 'booked,selling')
    expect([t.from, t.to]).toEqual([{ name: 'Склад Север', external: false }, { name: 'Склад Юг', external: false }])
    expect(t.lines.map(l => [l.name, l.quantity, l.unitPrices])).toEqual([['Болт М8', 4, [5.5, 0.09]]])
    // The transfer brought its goods into a warehouse of ours: who received them is named. A dispatch and a
    // write-off received nothing, and a draft has not happened.
    expect(t.receivedBy).toBe('Елена Петрова')
    for (const m of [dispatch, writeOff, draft]) expect((await w.sheetOf(m._id, 'booked')).receivedBy).toBeUndefined()
    expect((await w.sheetOf(draft._id, 'selling')).draft).toBe(true)
  }, 240_000)

  it('a movement the org does not have: 404; a name that is no level: 422', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 1, 5.5]])
    for (const print of [w.exported, w.aliased]) {
      const res = await print('0123456789abcdef01234567', q('priceLevel', 'booked'))
      expect({ status: res.status, message: (await res.json()).message }).toEqual({ status: 404, message: 'Stock movement not found' })
      // No id at all: the route table's own 404, before the handler (#1474).
      const junk = await print('junk', q('priceLevel', 'booked'))
      expect({ status: junk.status, code: (await junk.json()).code }).toEqual({ status: 404, code: 'no_such_record' })
    }
    const junk = await w.exported(r._id, q('priceLevel', 'Цена 11'))
    expect([junk.status, (await junk.json()).code]).toEqual([422, 'unknown_price_level'])
  }, 60_000)
})

describe('the prices of the moment the movement happened (owner, 2026-12-10)', () => {
  it('a movement that kept its prices prints them, whatever the catalogue says since; no „Цени към" on its own day', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])
    await w.keepPrices(r._id, [{ selling: 0.08, 'Цена на едро': 0.055 }, { selling: 18.5, 'Цена на едро': 14.2 }], new Date(r.date))
    // The catalogue moves on.
    await Product.updateOne({ _id: w.bolt._id, 'priceTiers.name': 'Цена на едро' }, { $set: { sellingPrice: 0.1, 'priceTiers.$.finalPrice': 0.0688 } }).exec()
    await Product.updateOne({ _id: w.nut._id }, { $set: { sellingPrice: 21 } }).exec()

    const data = await w.sheetOf(r._id, 'Цена на едро,selling,booked')
    expect(data.lines.map(l => l.unitPrices)).toEqual([[0.055, 0.08, 5.5], [14.2, 18.5, 2.25]])
    expect(asOf(data)).toBeNull()
    const res = await w.exported(r._id, q('priceLevels', 'Цена на едро,selling,booked'))
    expect(await pdfBody(res)).toBe(await w.fileOf(r._id, 'Цена на едро,selling,booked'))
  }, 120_000)

  it('what the booking itself kept prints, after the catalogue moved on (the snapshot as the booking writes it)', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])
    // Kept by the confirm itself, from the catalogue of that moment: nothing in this test wrote them.
    expect(r.pricesFrom).toBe('booking')
    expect(r.pricesAt).toBeInstanceOf(Date)
    expect(r.lines.map((l: any) => [movementLinePrice(l, 'selling'), movementLinePrice(l, 'Цена на едро')])).toEqual([[0.09, 0.0611], [19.9, 15.75]])
    // The catalogue moves on.
    await Product.updateOne({ _id: w.bolt._id, 'priceTiers.name': 'Цена на едро' }, { $set: { sellingPrice: 0.1, 'priceTiers.$.finalPrice': 0.0688 } }).exec()
    await Product.updateOne({ _id: w.nut._id, 'priceTiers.name': 'Цена на едро' }, { $set: { sellingPrice: 21, 'priceTiers.$.finalPrice': 16 } }).exec()

    const data = await w.sheetOf(r._id, 'Цена на едро,selling')
    expect(data.lines.map(l => l.unitPrices)).toEqual([[0.0611, 0.09], [15.75, 19.9]])
    // Dated 20.10 and booked today: the sheet says which day the prices are of.
    expect(asOf(data)).toBe(`Цени към: ${day(r.pricesAt)}`)
    const res = await w.exported(r._id, q('priceLevels', 'Цена на едро,selling'))
    expect(await pdfBody(res)).toBe(await w.fileOf(r._id, 'Цена на едро,selling'))
  }, 120_000)

  it('kept on another day (an edit, the document saved later, or filled in for an older movement): „Цени към" says which', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5]])
    const later = new Date(new Date(r.date).getTime() + 14 * DAY_MS)
    await w.keepPrices(r._id, [{ selling: 0.08 }], later)
    const data = await w.sheetOf(r._id, 'selling')
    expect(data.lines.map(l => l.unitPrices)).toEqual([[0.08]])
    expect(asOf(data)).toBe(`Цени към: ${day(later)}`)
  }, 60_000)

  it('a level the movement kept no price at prints a dash, even where the catalogue has one now', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5], [w.nut, 4, 2.25]])
    await w.keepPrices(r._id, [{ selling: 0.08 }, {}], new Date(r.date))
    expect((await w.sheetOf(r._id, 'selling,Цена на едро')).lines.map(l => l.unitPrices)).toEqual([[0.08, null], [null, null]])
  }, 60_000)

  it('one that keeps none, and a draft, print the catalogue as it stands, under „Цени към" of today', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5]])
    await w.forgetPrices()
    const draft = await w.receipt([[w.bolt, 3, 5.5]], { draft: true })
    // A draft has not happened yet: even prices set on it are not its own.
    await w.keepPrices(draft._id, [{ selling: 0.07 }], new Date(draft.date))
    await Product.updateOne({ _id: w.bolt._id }, { $set: { sellingPrice: 0.1 } }).exec()

    for (const m of [r, draft]) {
      const data = await w.sheetOf(m._id, 'selling,booked')
      expect({ number: m.movementNumber, prices: data.lines.map(l => l.unitPrices), live: data.pricesTaken?.live })
        .toEqual({ number: m.movementNumber, prices: [[0.1, 5.5]], live: true })
      expect(asOf(data)).toBe(`Цени към: ${day(new Date())}`)
    }
    // The line's own price is the movement's figure, of its own day: alone, it needs no „Цени към".
    expect(asOf(await w.sheetOf(r._id, 'booked'))).toBeNull()
  }, 60_000)

  it('a transfer, a dispatch and a write-off print the prices they kept', async () => {
    const w = await world()
    await w.receipt([[w.bolt, 10, 5.5]])
    const kept = [[await w.transfer([[w.bolt, 4, 5.5]]), 0.081], [await w.dispatch([[w.bolt, 1, 5.5]]), 0.082], [await w.writeOff([[w.bolt, 1, 5.5]]), 0.083]] as const
    for (const [m, price] of kept) await w.keepPrices(m._id, [{ selling: price, 'Цена на едро': 0.05 }], new Date(m.date))
    await Product.updateOne({ _id: w.bolt._id }, { $set: { sellingPrice: 0.1 } }).exec()

    for (const [m, price] of kept) {
      const data = await w.sheetOf(m._id, 'selling,Цена на едро,booked')
      expect({ number: m.movementNumber, prices: data.lines.map(l => l.unitPrices), asOf: asOf(data) })
        .toEqual({ number: m.movementNumber, prices: [[price, 0.05, 5.5]], asOf: null })
    }
  }, 60_000)
})

describe('the document that booked a movement (#493)', () => {
  it('a bill\'s receipt names the bill, and who entered it received the goods; a bill of one receipt prints that receipt\'s file', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill({ bolt: w.north, nut: w.north })
    expect(receipts).toHaveLength(1)
    await StockMovement.updateOne({ _id: receipts[0]._id }, { $set: { createdBy: w.colleague._id } }).exec()

    const data = await w.sheetOf(receipts[0]._id, 'booked')
    expect(data.document).toEqual({ kind: 'bill', number: bill.invoiceNumber, date: new Date(bill.issueDate).toISOString().slice(0, 10), draft: false })
    expect(data.receivedBy).toBe('Елена Петрова')
    // As booked: the bill's prices, in the bill's currency.
    expect(data.lines.map(l => [l.name, l.unitPrices])).toEqual([['Болт М8', [0.0472]], ['Гайка М8', [12.5]]])
    expect(infoRows(data)).toContain(`Входяща фактура: № ${bill.invoiceNumber} от ${day(new Date(bill.issueDate))}`)

    const own = await w.exported(receipts[0]._id, q('priceLevel', 'booked'))
    const fromBill = await w.billPrint(bill._id, q('priceLevel', 'booked'))
    expect(fromBill.headers.get('content-disposition')).toBe(`attachment; filename="${receipts[0].movementNumber}.pdf"`)
    expect(await pdfBody(own)).toBe(await pdfBody(fromBill))
  }, 120_000)

  it('a bill of several receipts prints each on its own page, named by the bill; each receipt prints its own', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()
    expect(receipts).toHaveLength(2)
    const asked = 'booked,Цена на едро'

    const fromBill = await w.billPrint(bill._id, q('priceLevels', asked))
    expect(fromBill.headers.get('content-disposition')).toBe(`attachment; filename="${bill.invoiceNumber}-SM.pdf"`)
    const sheets = await Promise.all(receipts.map(m => w.sheetOf(m._id, asked)))
    expect(await pdfBody(fromBill)).toBe(pdfText((await generateStockMovementPDF(sheets))!))
    for (const m of receipts) expect(await pdfBody(await w.exported(m._id, q('priceLevels', asked)))).toBe(await w.fileOf(m._id, asked))
  }, 180_000)

  it('a session that does not read bills: no bill on the sheet, its receipt\'s creator received the goods', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill({ bolt: w.north, nut: w.north })
    await StockMovement.updateOne({ _id: receipts[0]._id }, { $set: { createdBy: w.colleague._id } }).exec()
    const stock = await w.sessionWith('Sklad', ['movements.view', 'products.view', 'products.price:wholesale'])
    expect(stock.caps).not.toContain('bills.view')

    const data = await w.sheetOf(receipts[0]._id, 'Цена на едро', grantWith(stock.caps))
    expect([data.document, data.receivedBy]).toEqual([undefined, 'Иван Колев'])
    expect(infoRows(data).join(' ')).not.toContain(bill.invoiceNumber)
    const res = await w.exported(receipts[0]._id, q('priceLevel', 'Цена на едро'), stock.token)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${receipts[0].movementNumber}.pdf"`)
    expect(await pdfBody(res)).toBe(await w.fileOf(receipts[0]._id, 'Цена на едро', grantWith(stock.caps)))
  }, 120_000)

  it('a voided bill is named no more: its receipts print as their own', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()
    await StockMovement.updateMany({ _id: { $in: receipts.map(m => m._id) } }, { $set: { createdBy: w.colleague._id } }).exec()
    expect((await w.call('POST', `/invoices/${bill._id}/void`)).status).toBe(200)

    for (const m of receipts) {
      const data = await w.sheetOf(m._id, 'booked')
      expect({ number: m.movementNumber, document: data.document, receivedBy: data.receivedBy })
        .toEqual({ number: m.movementNumber, document: undefined, receivedBy: 'Иван Колев' })
      const res = await w.aliased(m._id, q('priceLevel', 'booked'))
      expect(res.status).toBe(200)
      expect(await pdfBody(res)).toBe(await w.fileOf(m._id, 'booked'))
    }
  }, 120_000)
})

describe('who prints what (S-39, FR-27.11)', () => {
  it('`booked` on a movement is a cost figure: 403 without the costs, on both routes; the levels the role sees print', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5]])
    const stock = await w.sessionWith('Sklad', ['movements.view', 'products.view', 'products.price:wholesale'])
    expect(stock.caps).not.toContain('products.costs')

    for (const print of [w.exported, w.aliased]) {
      const res = await print(r._id, q('priceLevel', 'booked'), stock.token)
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ code: 'capability_required', capabilities: ['products.costs'] })
    }
    const grant = grantWith(stock.caps)
    expect(await pdfBody(await w.exported(r._id, q('priceLevel', 'Цена на едро'), stock.token))).toBe(await w.fileOf(r._id, 'Цена на едро', grant))
    // None named: none on `/export`; on the alias the default level, which this role sees.
    expect(await pdfBody(await w.exported(r._id, '', stock.token))).toBe(await w.fileOf(r._id, '', grant))
    expect(await pdfBody(await w.aliased(r._id, '', stock.token))).toBe(await w.fileOf(r._id, 'Цена на едро', grant))
    // A role without „Цена на едро": the alias prints the first level it sees in its place.
    const shelf = await w.sessionWith('Shelf', ['movements.view', 'products.view', 'products.price:selling'])
    const fallback = await w.aliased(r._id, '', shelf.token)
    expect(fallback.status).toBe(200)
    expect(Buffer.from(await fallback.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
  }, 180_000)

  it('several levels: one the role does not see refuses the whole print, naming every capability missing', async () => {
    const w = await world()
    const r = await w.receipt([[w.bolt, 10, 5.5]])
    const shelf = await w.sessionWith('Shelf', ['movements.view', 'products.view', 'products.price:wholesale', 'products.price:selling'])

    const seen = await w.exported(r._id, q('priceLevels', 'selling,Цена на едро'), shelf.token)
    expect(seen.status).toBe(200)
    expect(seen.headers.get('content-disposition')).toBe(`attachment; filename="${r.movementNumber}.pdf"`)
    for (const [keys, capabilities] of [
      ['selling,booked', ['products.costs']],
      // „Цена с ТО" and the booked price are both cost figures: the capability once.
      ['Доставна цена,booked,Цена 1', ['products.costs', 'products.price:1']],
    ] as const) {
      const res = await w.exported(r._id, q('priceLevels', keys), shelf.token)
      expect({ keys, status: res.status }).toEqual({ keys, status: 403 })
      expect(await res.json()).toMatchObject({ code: 'capability_required', capabilities })
    }
  }, 120_000)

  it('a bill\'s print keeps the bill\'s gates; its receipts print as movements, under the movement\'s', async () => {
    const w = await world()
    const { bill, receipts } = await w.receivedBill()
    // A role that reads bills reads their prices, the costs (`bills.view` implies them): `booked` prints from either.
    const buyer = await w.sessionWith('Buyer', ['movements.view', 'bills.view', 'sales-docs.view', 'sales-docs.export', 'products.view'])
    expect(buyer.caps).toContain('products.costs')
    for (const res of [await w.billPrint(bill._id, q('priceLevel', 'booked'), buyer.token), await w.exported(receipts[0]._id, q('priceLevel', 'booked'), buyer.token)]) {
      expect(res.status).toBe(200)
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF')
    }

    // A role that reads bills but does not print their documents: no bill print, and its receipts print as movements.
    const reader = await w.sessionWith('Reader', ['movements.view', 'bills.view', 'products.view', 'products.price:wholesale'])
    expect((await w.billPrint(bill._id, q('priceLevel', 'Цена на едро'), reader.token)).status).toBe(403)
    const readerOwn = await w.exported(receipts[0]._id, q('priceLevel', 'Цена на едро'), reader.token)
    expect(readerOwn.status).toBe(200)
    expect(await pdfBody(readerOwn)).toBe(await w.fileOf(receipts[0]._id, 'Цена на едро', grantWith(reader.caps)))
  }, 180_000)
})
