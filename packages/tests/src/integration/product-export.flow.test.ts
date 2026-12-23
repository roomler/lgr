import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB } from '../setup'
import {
  createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse,
} from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { Contact, Invoice, Order, Org, Product, Role, StockLevel, User } from 'db/models'
import { mongoose } from 'db/connection'
import { PRICE_TIERS } from 'config/constants'
import { PRODUCT_EXPORT_COLUMNS } from 'config/product-export'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { ALL, PRICE_LEVEL_CAPS, type CapabilityId } from 'config/access'
import { exportProducts, productExportPdfOptions } from 'services/biz/product-export.service'
import { getProductsSupplyTotals } from 'services/biz/product-supply.service'
import { buildReportHtml } from 'reporting/pdf/report.pdf'
import { generateReportExcel } from 'reporting/excel/report.excel'
import { mkdtempSync, readdirSync, rmdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * The Products page's Export (owner, 2026-12-10): `POST /warehouse/product/export`, `config/product-export`.
 *
 *   - the three scopes: the ticked articles of THIS org, the list's filter across every page in the list's order, and
 *     every active article;
 *   - the columns: the request's order, unknown keys dropped, and every column a role may not see dropped by the
 *     session (costs, supplier facts, the selling price, a slot's level);
 *   - the gates: anonymous 401, `products.export` 403, the list's own refusals (a supplier filter without bills, a sort
 *     on a hidden price);
 *   - the count first: over a format's limit is 422 `too_many`, nothing rendered; nothing to export is the headings.
 *
 * The Excel file is read back with exceljs; the PDF through `buildReportHtml`, which lays it out without Chrome.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const { Types } = mongoose
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let org: any
let orgId: string
let other: any
const p: Record<string, string> = {}
const wh: Record<string, string> = {}
const tokens: Record<string, string> = {}
let foreignId: string

/** Everything a column can need: the role every gate case takes one capability away from. */
const FULL: CapabilityId[] = [
  'products.view', 'products.lookup', 'products.export', 'stock-levels.lookup', 'bills.view', 'products.costs', ...PRICE_LEVEL_CAPS,
]
const without = (...gone: CapabilityId[]) => FULL.filter((c) => !gone.includes(c))

async function personWith(key: string, caps: CapabilityId[] | null): Promise<void> {
  const person = await createTestUser(org._id, { role: caps ? 'member' : 'admin', username: key, email: `${key}@export.test` } as any)
  if (caps) {
    const role: any = await Role.create({ orgId: org._id, name: `Export ${key}`, caps, isBuiltin: false, edited: true, version: 1, legacy: { role: 'member', permissions: [] } } as any)
    await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(person._id)
    forgetRole(role._id)
  }
  tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(person._id).exec())!))
}

async function post(token: string | null, body: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/warehouse/product/export`, {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  const bytes = new Uint8Array(await res.arrayBuffer())
  let json: any = null
  try { json = JSON.parse(new TextDecoder().decode(bytes)) } catch { /* a file */ }
  return { status: res.status, headers: res.headers, bytes, json }
}

async function list(token: string, query: string) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/warehouse/product?${query}`, { headers: { authorization: `Bearer ${token}` } }))
  return { status: res.status, json: await res.json() as any }
}

/** The sheet's table: the heading row (found by its first heading) and the rows under it. */
async function sheetOf(bytes: Uint8Array, firstHeading: string): Promise<{ headings: string[]; rows: unknown[][]; all: unknown[][] }> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(bytes.buffer as ArrayBuffer)
  const ws = wb.worksheets[0]
  const all: unknown[][] = []
  ws.eachRow((row) => { all.push((row.values as unknown[]).slice(1)) })
  const at = all.findIndex((r) => r[0] === firstHeading)
  expect(at).toBeGreaterThan(-1)
  return { headings: all[at].map(String), rows: all.slice(at + 1), all }
}

const LABELS: Record<string, string> = {
  sku: 'Код', name: 'Наименование', code: 'Стар код', tariffCode: 'Митнически код', barcode: 'Баркод', description: 'Описание',
  category: 'Категория', type: 'Тип', tags: 'Етикети', unit: 'Мярка', stock: 'Наличност', stockByWarehouse: 'По складове',
  reserved: 'Резервирано', onOrder: 'Поръчано', suppliers: 'Доставчици', lastPurchase: 'Последна покупка', lastCost: 'Последна цена',
  minStockLevel: 'Мин.', maxStockLevel: 'Макс.', toOrder: 'За поръчка', purchasePrice: 'Покупна цена', sellingPrice: 'Продажна цена',
  tier_delivery: 'Цена с ТО', tier_wholesale: 'Цена на едро', tier_1: 'Цена 1', tier_2: 'Цена 2', taxRate: 'ДДС', isActive: 'Активен',
  yes: 'Да', no: 'Не',
}

const body = (over: Record<string, unknown>) => ({ format: 'xlsx', scope: 'all', columns: ['sku'], labels: LABELS, locale: 'bg', ...over })

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  org = await createTestOrg({ slug: 'product-export' } as any)
  orgId = String(org._id)
  other = await createTestOrg({ slug: 'product-export-other' } as any)
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()

  const w1 = await createTestWarehouse(org._id, { name: 'Склад А', code: 'WA', isDefault: true } as any)
  const w2 = await createTestWarehouse(org._id, { name: 'Склад Б', code: 'WB' } as any)
  wh.a = String(w1._id)
  wh.b = String(w2._id)
  const tiers = (list: Array<[string, number]>) => list.map(([name, finalPrice]) => ({ name, finalPrice, percent: 10, manualOverride: false }))
  const make = async (key: string, over: Record<string, unknown>) => {
    p[key] = String((await createTestProduct(org._id, { taxRate: 20, minStockLevel: 0, ...over } as any))._id)
  }
  await make('bolt', {
    name: 'Болт М8', sku: 'EX-001', code: '0001', tariffCode: '73181568', barcode: '3800000000011', description: 'Шестостенна глава',
    category: 'Болтове', unit: 'бр', tags: ['DIN 933', 'М8Х25'], purchasePrice: 0.1234, sellingPrice: 0.25, minStockLevel: 50, maxStockLevel: 100,
    priceTiers: tiers([['Доставна цена', 0.11], ['Цена на едро', 0.2], ['Цена 1', 0.3], ['Цена 2', 0.28]]),
  })
  await make('nut', { name: 'Гайка М8', sku: 'EX-002', purchasePrice: 0.05, sellingPrice: 0.12, priceTiers: tiers([['Цена 1', 0.1]]) })
  await make('washer', { name: 'Шайба М8', sku: 'EX-003', purchasePrice: 0.01, sellingPrice: 0.03 })
  await make('anchor', { name: 'Анкер', sku: 'EX-004', isActive: false })
  await make('screw', { name: 'Винт', sku: 'EX-005', tags: ['DIN 7985'], priceTiers: tiers([['Цена 1', 0.5]]) })
  foreignId = String((await createTestProduct(other._id, { name: 'Болт чужд', sku: 'EX-999' } as any))._id)

  await createTestStockLevel(org._id, p.bolt as any, w1._id as any, { quantity: 30, availableQuantity: 30 } as any)
  await createTestStockLevel(org._id, p.bolt as any, w2._id as any, { quantity: 10, availableQuantity: 10 } as any)
  await createTestStockLevel(org._id, p.nut as any, w1._id as any, { quantity: 5, availableQuantity: 5 } as any)
  await createTestStockLevel(org._id, p.screw as any, w2._id as any, { quantity: 20, availableQuantity: 20 } as any)

  // On order: a sent supplier order for 7 bolts into Склад А.
  const supplier = await createTestContact(org._id, { type: 'supplier', companyName: 'Доставчик Едно' } as any)
  const admin = await createTestUser(org._id, { role: 'admin', username: 'owner', email: 'owner@export.test' } as any)
  await Order.create({
    orgId: org._id, orderNumber: 'ORDO-2026-00001', status: 'sent', statusHistory: [{ status: 'sent', changedAt: new Date() }],
    issueDate: new Date(), expectedDate: new Date('2026-12-20'), currency: 'EUR', exchangeRate: 1, createdBy: admin._id,
    supplierGroups: [{ supplierId: supplier._id, lines: [{ productId: p.bolt, description: 'Болт М8', quantity: 7, unit: 'бр', allocations: [{ warehouseId: w1._id, quantity: 7 }] }] }],
  } as any)
  // Bought: a received bill for the bolt, the supplier fact behind Suppliers / Last purchase / Last cost.
  await createTestInvoice(org._id, supplier._id as any, {
    invoiceNumber: 'BILL-EX-1', direction: 'incoming', status: 'received', issueDate: new Date('2026-11-20T00:00:00Z'),
    lines: [{ productId: p.bolt, description: 'Болт М8', quantity: 100, unit: 'бр', unitPrice: 0.1111, discount: 0, taxRate: 20, taxAmount: 2.22, lineTotal: 13.33 }],
  } as any)

  await personWith('admin', null)
  await personWith('full', FULL)
  await personWith('noExport', without('products.export'))
  await personWith('noCosts', without('products.costs'))
  await personWith('noBills', without('bills.view'))
  await personWith('noSelling', without('products.price:selling'))
  await personWith('noTier1', without('products.price:1' as CapabilityId))
}, 120_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('who may export', () => {
  it('answers 401 to an anonymous caller', async () => {
    expect((await post(null, body({}))).status).toBe(401)
  })

  it('answers 403 to a role without products.export, before anything is read', async () => {
    const r = await post(tokens.noExport, body({}))
    expect(r.status).toBe(403)
    expect(JSON.stringify(r.json)).toContain('products.export')
  })

  it('refuses a supplier filter to a role without bills, as the list does', async () => {
    const r = await post(tokens.noBills, body({ scope: 'filter', filter: { supplierId: '0123456789abcdef01234567' } }))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('capability_required')
    expect(r.json.capabilities).toEqual(['bills.view'])
  })

  it('refuses an order by a price the role does not see: the order would give it away', async () => {
    const r = await post(tokens.noCosts, body({ scope: 'filter', filter: { sortBy: 'purchasePrice', sortOrder: 'asc' } }))
    expect(r.status).toBe(403)
    expect(r.json.capabilities).toContain('products.costs')
  })
})

describe('which articles, in which order', () => {
  it('selected: the ticked articles of this org, once each, in the list order; another org\'s and a malformed id match nothing', async () => {
    const r = await post(tokens.admin, body({ scope: 'selected', productIds: [p.washer, p.bolt, foreignId, 'not-an-id', p.bolt], columns: ['sku', 'name'] }))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename="products-\d{4}-\d{2}-\d{2}\.xlsx"$/)
    const { rows } = await sheetOf(r.bytes, 'Код')
    // The list's default order: by name.
    expect(rows.map((x) => x[0])).toEqual(['EX-001', 'EX-003'])
  })

  it('filter: the rows the list pages through, in its order, for a plain, a price and a stock order', async () => {
    for (const [sortBy, sortOrder] of [['sku', 'desc'], ['tier_1', 'desc'], ['stock', 'asc'], ['name', 'asc']] as const) {
      const query = `isActive=true&sortBy=${sortBy}&sortOrder=${sortOrder}`
      const pages: string[] = []
      for (let page = 0; page < 3; page++) pages.push(...(await list(tokens.admin, `${query}&page=${page}&size=2`)).json.products.map((x: any) => x.sku))
      expect(pages.length).toBe(4)
      const r = await post(tokens.admin, body({ scope: 'filter', filter: { isActive: 'true', sortBy, sortOrder, page: '1', size: '2' } }))
      expect(r.status).toBe(200)
      expect({ sortBy, skus: (await sheetOf(r.bytes, 'Код')).rows.map((x) => x[0]) }).toEqual({ sortBy, skus: pages })
    }
  })

  it('filter: the list\'s search and its warehouse, every page', async () => {
    const r = await post(tokens.admin, body({ scope: 'filter', filter: { search: 'м8' }, columns: ['sku'] }))
    const listed = (await list(tokens.admin, 'search=%D0%BC8&size=50')).json.products.map((x: any) => x.sku)
    expect((await sheetOf(r.bytes, 'Код')).rows.map((x) => x[0])).toEqual(listed)
    expect(listed.length).toBe(3)
  })

  it('filter without a filter is the list unfiltered: every article, active or not', async () => {
    const r = await post(tokens.admin, body({ scope: 'filter', sortBy: 'sku', sortOrder: 'asc' }))
    expect((await sheetOf(r.bytes, 'Код')).rows.map((x) => x[0])).toEqual(['EX-001', 'EX-002', 'EX-003', 'EX-004', 'EX-005'])
  })

  it('selected without ids is "all that match the filter"', async () => {
    const r = await post(tokens.admin, body({ scope: 'selected', filter: { search: 'винт' } }))
    expect((await sheetOf(r.bytes, 'Код')).rows.map((x) => x[0])).toEqual(['EX-005'])
  })

  it('selected with ticks AND a filter is the union, sorted as one list: a ticked article the filter hides stays in, once', async () => {
    // The filter (active, „м8") finds the bolt, the nut and the washer; the ticks are the bolt again and the
    // deactivated anchor, which the filter hides. Four rows, each once.
    const selection = { scope: 'selected', productIds: [p.anchor, p.bolt], filter: { search: 'м8', isActive: 'true', sortBy: 'name', sortOrder: 'asc' } }
    const skus = async (over: Record<string, unknown>) =>
      (await sheetOf((await post(tokens.admin, body({ ...selection, ...over }))).bytes, 'Код')).rows.map((x) => x[0])
    // The filter's order (by name: Анкер, Болт, Гайка, Шайба), unless the request gives its own.
    expect(await skus({})).toEqual(['EX-004', 'EX-001', 'EX-002', 'EX-003'])
    expect(await skus({ sortBy: 'sku', sortOrder: 'desc' })).toEqual(['EX-004', 'EX-003', 'EX-002', 'EX-001'])
    // The filter's part follows the filter's own Status: alone, it does not find the deactivated anchor.
    expect(await skus({ productIds: undefined })).toEqual(['EX-001', 'EX-002', 'EX-003'])
  })

  it('ticked ids alone keep the grid\'s order and its warehouse: the request\'s sortBy and warehouseId', async () => {
    const ticked = { scope: 'selected', productIds: [p.bolt, p.nut, p.screw], columns: ['sku', 'stock', 'stockByWarehouse'], sortBy: 'stock', sortOrder: 'asc' }
    // Every warehouse: the nut 5, the screw 20, the bolt 30 + 10.
    const every = (await sheetOf((await post(tokens.admin, body(ticked))).bytes, 'Код')).rows
    expect(every.map((x) => x.slice(0, 2))).toEqual([['EX-002', 5], ['EX-005', 20], ['EX-001', 40]])
    // Склад Б: the bolt 10, the screw 20; the nut holds none there, and an article without a figure sorts last.
    const inB = (await sheetOf((await post(tokens.admin, body({ ...ticked, warehouseId: wh.b }))).bytes, 'Код')).rows
    expect(inB.map((x) => x[0])).toEqual(['EX-001', 'EX-005', 'EX-002'])
    expect(inB[0].slice(1)).toEqual([10, 'Склад Б: 10'])
    expect(inB[2][1] ?? null).toBeNull()
  })

  it('filter: the filter\'s warehouse selects what is held there and scopes the figures; the request\'s only scopes them', async () => {
    const asked = { scope: 'filter', columns: ['sku', 'stock'], filter: { warehouseId: wh.b, sortBy: 'sku', sortOrder: 'asc' } }
    const figures = async (over: Record<string, unknown>) =>
      (await sheetOf((await post(tokens.admin, body({ ...asked, ...over }))).bytes, 'Код')).rows.map((x) => [x[0], x[1] ?? null])
    expect(await figures({})).toEqual([['EX-001', 10], ['EX-005', 20]])
    expect(await figures({ warehouseId: wh.a })).toEqual([['EX-001', 30], ['EX-005', null]])
  })

  it('all: the request\'s sort and warehouse, never the filter\'s', async () => {
    const r = await post(tokens.admin, body({
      scope: 'all', columns: ['sku', 'stock'], sortBy: 'sku', sortOrder: 'asc', warehouseId: wh.b,
      filter: { search: 'винт', warehouseId: wh.a, sortBy: 'name', sortOrder: 'desc' },
    }))
    const { rows } = await sheetOf(r.bytes, 'Код')
    expect(rows.map((x) => [x[0], x[1] ?? null])).toEqual([['EX-001', 10], ['EX-002', null], ['EX-003', null], ['EX-005', 20]])
  })

  it('a warehouse that is not an id is refused by the body\'s schema; null means every warehouse', async () => {
    expect((await post(tokens.admin, body({ warehouseId: 'not-an-id' }))).status).toBe(422)
    const r = await post(tokens.admin, body({ warehouseId: null, sortBy: null, sortOrder: null, columns: ['sku', 'stock'], scope: 'selected', productIds: [p.bolt] }))
    expect(r.status).toBe(200)
    expect((await sheetOf(r.bytes, 'Код')).rows).toEqual([['EX-001', 40]])
  })

  it('all: every active article, whatever the filter', async () => {
    const r = await post(tokens.admin, body({ scope: 'all', filter: { search: 'винт' } }))
    const { rows } = await sheetOf(r.bytes, 'Код')
    const active = (await list(tokens.admin, 'isActive=true&size=50')).json
    expect(rows.map((x) => x[0]).sort()).toEqual(['EX-001', 'EX-002', 'EX-003', 'EX-005'])
    expect(rows.length).toBe(active.total)
  })

  it('nothing to export is the headings alone', async () => {
    const r = await post(tokens.admin, body({ scope: 'selected', productIds: [foreignId], columns: ['sku', 'name'] }))
    expect(r.status).toBe(200)
    const { headings, rows } = await sheetOf(r.bytes, 'Код')
    expect(headings).toEqual(['Код', 'Наименование'])
    expect(rows).toEqual([])
  })
})

describe('the columns', () => {
  it('in the request\'s order, unknown keys dropped, headed by the labels; figures as numbers, a date as a date', async () => {
    const columns = ['name', 'nope', 'sku', 'stock', 'stockByWarehouse', 'onOrder', 'toOrder', 'tier_1', 'suppliers', 'lastPurchase', 'lastCost', 'isActive', 'type', 'tags', 'taxRate', 'sku']
    const r = await post(tokens.admin, body({ scope: 'selected', productIds: [p.bolt, p.washer], columns, meta: [{ label: 'Филтър', value: 'всички' }] }))
    expect(r.status).toBe(200)
    const { headings, rows, all } = await sheetOf(r.bytes, 'Наименование')
    expect(headings).toEqual(['Наименование', 'Код', 'Наличност', 'По складове', 'Поръчано', 'За поръчка', 'Цена 1', 'Доставчици', 'Последна покупка', 'Последна цена', 'Активен', 'Тип', 'Етикети', 'ДДС'])
    expect(all.some((x) => x[0] === 'Филтър: всички')).toBe(true)
    const [bolt, washer] = rows
    const supply = (await getProductsSupplyTotals(orgId, [p.bolt]))[p.bolt]
    expect(supply.incoming).toBe(7)
    // on hand 40, on order 7: position 47 is under the minimum of 50, so order up to the maximum of 100.
    expect(bolt.slice(0, 8)).toEqual(['Болт М8', 'EX-001', 40, 'Склад А: 30; Склад Б: 10', 7, 53, 0.3, 'Доставчик Едно'])
    expect(bolt[8]).toBeInstanceOf(Date)
    expect((bolt[8] as Date).toISOString().slice(0, 10)).toBe('2026-11-20')
    expect(bolt.slice(9)).toEqual([0.1111, 'Да', 'Стока', 'DIN 933; М8Х25', 20])
    // A dash in the grid is an empty cell: no stock, nothing ordered, no slot, no supplier, no purchase.
    expect(washer[0]).toBe('Шайба М8')
    expect([washer[2], washer[4], washer[5], washer[6], washer[8], washer[9]].every((v) => v === undefined || v === null)).toBe(true)
  })

  it('a role without the costs gets no cost column, and no cost figure anywhere in the file', async () => {
    const columns = ['name', 'purchasePrice', 'lastCost', 'tier_delivery', 'sellingPrice', 'tier_1']
    const r = await post(tokens.noCosts, body({ scope: 'selected', productIds: [p.bolt], columns }))
    const { headings, all } = await sheetOf(r.bytes, 'Наименование')
    expect(headings).toEqual(['Наименование', 'Продажна цена', 'Цена 1'])
    const cells = all.flat()
    for (const cost of [0.1234, 0.1111, 0.11]) expect(cells).not.toContain(cost)
  })

  it('a role without bills gets no supplier fact', async () => {
    const r = await post(tokens.noBills, body({ scope: 'selected', productIds: [p.bolt], columns: ['name', 'suppliers', 'lastPurchase', 'lastCost', 'purchasePrice'] }))
    const { headings, all } = await sheetOf(r.bytes, 'Наименование')
    expect(headings).toEqual(['Наименование', 'Покупна цена'])
    expect(all.flat()).not.toContain('Доставчик Едно')
  })

  it('a role without the selling price, and one without a slot\'s level, lose that column alone', async () => {
    const asked = { scope: 'selected', productIds: [p.bolt], columns: ['name', 'sellingPrice', 'tier_1', 'tier_2', 'tier_wholesale'] }
    expect((await sheetOf((await post(tokens.noSelling, body(asked))).bytes, 'Наименование')).headings)
      .toEqual(['Наименование', 'Цена 1', 'Цена 2', 'Цена на едро'])
    expect((await sheetOf((await post(tokens.noTier1, body(asked))).bytes, 'Наименование')).headings)
      .toEqual(['Наименование', 'Продажна цена', 'Цена 2', 'Цена на едро'])
    // The role that holds them all sees them all.
    expect((await sheetOf((await post(tokens.full, body(asked))).bytes, 'Наименование')).headings)
      .toEqual(['Наименование', 'Продажна цена', 'Цена 1', 'Цена 2', 'Цена на едро'])
  })

  it('no column the role may see is a 422, never an empty file', async () => {
    const r = await post(tokens.noCosts, body({ columns: ['purchasePrice', 'nope'] }))
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('no_columns')
  })
})

describe('the count comes first', () => {
  const admin = () => ({ id: 'owner', orgId, access: ALL })

  it('more rows than the format holds is 422 too_many with the count and the limit, nothing rendered', async () => {
    const xlsx = await exportProducts(orgId, body({ scope: 'all' }) as any, admin(), { limits: { xlsx: 3 } })
    expect('refusal' in xlsx && xlsx.refusal).toEqual({ statusCode: 422, body: { code: 'too_many', count: 4, limit: 3, format: 'xlsx' } })
    const pdf = await exportProducts(orgId, body({ scope: 'all', format: 'pdf' }) as any, admin(), { limits: { pdf: 1 } })
    expect('refusal' in pdf && pdf.refusal).toEqual({ statusCode: 422, body: { code: 'too_many', count: 4, limit: 1, format: 'pdf' } })
    // At the limit, the file.
    expect('file' in await exportProducts(orgId, body({ scope: 'all' }) as any, admin(), { limits: { xlsx: 4 } })).toBe(true)
  })

  it('reads in batches: a batch of one gives the same file as one batch', async () => {
    const asked = body({ scope: 'all', columns: ['sku', 'stock', 'suppliers', 'toOrder', 'tier_1'] }) as any
    const one = await exportProducts(orgId, asked, admin(), { batchSize: 1 })
    const all = await exportProducts(orgId, asked, admin())
    if (!('file' in one) || !('file' in all)) throw new Error('no file')
    expect((await sheetOf(one.file.bytes, 'Код')).rows).toEqual((await sheetOf(all.file.bytes, 'Код')).rows)
  })

  it('a batch that fails reaches the caller and leaves no file behind', async () => {
    // ⚠ A temp folder of its own: CI runs other files beside this one, and their exports in flight lie in the shared one (#1568).
    const own = mkdtempSync(join(tmpdir(), 'lgr-px-'))
    const names = ['TMPDIR', 'TMP', 'TEMP'] as const
    const kept = names.map((n) => process.env[n])
    const files = () => readdirSync(own).filter((f) => f.startsWith('lgr-export-'))
    let midway = -1
    async function* failing() {
      yield [{ sku: 'EX-001' }]
      for (let i = 0; i < 200 && !files().length; i++) await new Promise((r) => setTimeout(r, 10))
      midway = files().length
      throw new Error('the second batch failed')
    }
    try {
      for (const n of names) process.env[n] = own
      const err = await captureRejection(generateReportExcel({ title: 'T', orgName: 'O', columns: [{ key: 'sku', header: 'Код' }], rows: failing() }))
      expect(err?.message).toBe('the second batch failed')
      expect(midway).toBe(1)
      expect(files()).toEqual([])
    } finally {
      names.forEach((n, i) => { if (kept[i] === undefined) delete process.env[n]; else process.env[n] = kept[i] })
      rmdirSync(own)
    }
  })
})

describe('the PDF', () => {
  const admin = () => ({ id: 'owner', orgId, access: ALL })

  it('is the reports\' house style: the headings, the rows, the filters, landscape past seven columns', async () => {
    const columns = ['sku', 'name', 'unit', 'stock', 'sellingPrice', 'tier_1', 'tier_2', 'taxRate', 'isActive']
    const built = await productExportPdfOptions(orgId, body({ format: 'pdf', scope: 'selected', productIds: [p.bolt], columns, meta: [{ label: 'Склад', value: 'всички' }] }) as any, admin())
    if ('refusal' in built) throw new Error('refused')
    const { html, landscape } = buildReportHtml(built.options)
    expect(landscape).toBe(true)
    for (const text of ['Код', 'Наименование', 'Цена 2', 'Болт М8', 'EX-001', 'Склад', 'всички', 'Артикули']) expect(html).toContain(text)
  })

  it('of nothing is the headings alone', async () => {
    const built = await productExportPdfOptions(orgId, body({ format: 'pdf', scope: 'selected', productIds: [foreignId], columns: ['sku', 'name'] }) as any, admin())
    if ('refusal' in built) throw new Error('refused')
    const { html } = buildReportHtml(built.options)
    expect(html).toContain('<thead>')
    expect(html).toContain('Наименование')
    expect(html).not.toContain('empty-note')
  })
})

// At shop size (opt-in, it takes minutes and measures a machine): every active article of a 25,000-article catalogue
// as Excel with every column, and 5,000 of them as a PDF. Prints the time, the process's peak memory above where it
// started, and the longest the event loop waited; the ceilings are generous, to catch a regression and not a machine.
// `LGR_PERF=1 bun test packages/tests/src/integration/product-export.flow.test.ts --timeout 900000`
const perf = process.env.LGR_PERF === '1' ? describe : describe.skip
perf('at shop size (opt-in: LGR_PERF=1)', () => {
  /** Peak RSS and JS heap above where they started, and the longest wait of a 10 ms timer, while `fn` runs. */
  async function measured<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number; peakMb: number; heapMb: number; lagMs: number }> {
    Bun.gc(true)
    const start = process.memoryUsage()
    let peak = start.rss
    let heap = start.heapUsed
    let lag = 0
    let last = performance.now()
    const timer = setInterval(() => {
      const now = performance.now()
      lag = Math.max(lag, now - last - 10)
      last = now
      const m = process.memoryUsage()
      peak = Math.max(peak, m.rss)
      heap = Math.max(heap, m.heapUsed)
    }, 10)
    const t0 = performance.now()
    try {
      const value = await fn()
      return { value, ms: performance.now() - t0, peakMb: (peak - start.rss) / 2 ** 20, heapMb: (heap - start.heapUsed) / 2 ** 20, lagMs: lag }
    } finally {
      clearInterval(timer)
    }
  }

  it('exports 25,000 articles with every column as Excel, and 5,000 as a PDF', async () => {
    const big: any = await createTestOrg({ slug: 'product-export-perf' } as any)
    const bigId = String(big._id)
    const ARTICLES = 25_000
    const BILLS = 20_000
    const SUPPLIERS = 200
    const rnd = (n: number) => Math.floor(Math.random() * n)
    const warehouses = [
      await createTestWarehouse(big._id, { name: 'Perf A', code: 'PA', isDefault: true } as any),
      await createTestWarehouse(big._id, { name: 'Perf B', code: 'PB' } as any),
    ]
    const ids = Array.from({ length: ARTICLES }, () => new Types.ObjectId())
    const suppliers = Array.from({ length: SUPPLIERS }, () => new Types.ObjectId())
    await Contact.collection.insertMany(suppliers.map((_id, i) => ({ _id, orgId: big._id, type: 'supplier', companyName: `Supplier ${i}`, isActive: true })))
    const products = ids.map((_id, i) => {
      const price = 1 + rnd(5000) / 100
      return {
        _id, orgId: big._id, sku: `PRF-${String(i).padStart(6, '0')}`, code: String(i), tariffCode: '73181568', barcode: `380${String(i).padStart(10, '0')}`,
        name: `Article ${i} DIN 933 M${6 + (i % 10)}X${20 + (i % 80)}`, description: `Description of article ${i}`, category: `Perf ${i % 5}`,
        type: 'goods', unit: 'pcs', tags: ['DIN 933', `M${6 + (i % 10)}`], purchasePrice: price, sellingPrice: price * 1.4, currency: 'EUR', taxRate: 20,
        trackInventory: true, minStockLevel: i % 3 ? 10 : 0, maxStockLevel: i % 3 ? 50 : 0, isActive: i % 50 !== 0,
        priceTiers: PRICE_TIERS.map((t, k) => ({ name: t.name, percent: 10 + k, finalPrice: price * (1.1 + k / 20), manualOverride: false })),
      }
    })
    for (let i = 0; i < products.length; i += 5000) await Product.collection.insertMany(products.slice(i, i + 5000))
    const levels = ids.flatMap((productId, i) => warehouses.filter((_, k) => (i + k) % 3).map((wh) => ({
      orgId: big._id, productId, warehouseId: wh._id, quantity: rnd(200), reservedQuantity: 0, availableQuantity: 0, avgCost: 1,
    })))
    for (let i = 0; i < levels.length; i += 5000) await StockLevel.collection.insertMany(levels.slice(i, i + 5000))
    const bills = Array.from({ length: BILLS }, (_, i) => ({
      orgId: big._id, invoiceNumber: `BILL-PRF-${i}`, type: 'invoice', direction: 'incoming', status: 'received',
      contactId: suppliers[rnd(SUPPLIERS)], issueDate: new Date(Date.UTC(2026, rnd(11), 1 + rnd(27))), currency: 'EUR',
      lines: Array.from({ length: 3 + rnd(6) }, () => ({ productId: ids[rnd(ARTICLES)], quantity: 1 + rnd(20), unitPrice: 1 + rnd(50) })),
    }))
    for (let i = 0; i < bills.length; i += 5000) await Invoice.collection.insertMany(bills.slice(i, i + 5000) as any)
    await Invoice.syncIndexes()
    const active = products.filter((p) => p.isActive).length

    const owner = { id: 'owner', orgId: bigId, access: ALL }
    const every = PRODUCT_EXPORT_COLUMNS.map((c) => c.key)
    const xlsx = await measured(() => exportProducts(bigId, { format: 'xlsx', scope: 'all', columns: every, labels: LABELS, locale: 'bg' } as any, owner))
    if (!('file' in xlsx.value)) throw new Error(`xlsx refused: ${JSON.stringify(xlsx.value)}`)
    const sheet = await sheetOf(xlsx.value.file.bytes, 'Код')
    console.log(`export xlsx: ${sheet.rows.length} rows x ${sheet.headings.length} columns, ${(xlsx.value.file.bytes.length / 2 ** 20).toFixed(1)} MB, `
      + `${(xlsx.ms / 1000).toFixed(1)} s, peak RSS +${xlsx.peakMb.toFixed(0)} MB, heap +${xlsx.heapMb.toFixed(0)} MB, longest event-loop wait ${xlsx.lagMs.toFixed(0)} ms`)
    expect(sheet.rows.length).toBe(active)
    expect(sheet.headings.length).toBe(every.length)

    // A print of the grid's usual columns over one category: 5,000 articles, every one active or not as the filter says.
    const print = ['sku', 'name', 'category', 'unit', 'stock', 'reserved', 'onOrder', 'suppliers', 'purchasePrice', 'sellingPrice', 'tier_1', 'tier_2']
    const pdf = await measured(() => exportProducts(bigId, { format: 'pdf', scope: 'filter', filter: { category: 'Perf 0' }, columns: print, labels: LABELS, locale: 'bg' } as any, owner))
    if (!('file' in pdf.value)) throw new Error(`pdf refused: ${JSON.stringify(pdf.value)}`)
    console.log(`export pdf: 5000 rows x ${print.length} columns, ${(pdf.value.file.bytes.length / 2 ** 20).toFixed(1)} MB, `
      + `${(pdf.ms / 1000).toFixed(1)} s, peak RSS +${pdf.peakMb.toFixed(0)} MB, heap +${pdf.heapMb.toFixed(0)} MB, longest event-loop wait ${pdf.lagMs.toFixed(0)} ms`)
    expect(new TextDecoder().decode(pdf.value.file.bytes.slice(0, 5))).toBe('%PDF-')

    expect(xlsx.ms).toBeLessThan(120_000)
    expect(xlsx.peakMb).toBeLessThan(1024)
    expect(pdf.ms).toBeLessThan(180_000)
  }, 900_000)
})
