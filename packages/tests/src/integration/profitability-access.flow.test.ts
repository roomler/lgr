import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'

import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser, createTestProduct, createTestContact, createTestInvoice, createTestWarehouse } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Org, StockMovement, User, type IUser } from 'db/models'
import { readFirstSheet } from 'reporting/excel/read-sheet.excel'
import { tokenize } from 'services/biz/auth.service'
import { rolesFromSets } from 'migrations/migrations/0015-roles-from-sets'

/**
 * FR-34 (#1324) — the profitability report through the reports routes: the cost figures decide whether it is offered
 * (FR-34.3), bills whether its supplier dimensions are (FR-34.6, 403 `capability_required` on run and export), the
 * handler's own parameter check answers 422, the base rows are capped at the workbook's cap (FR-34.7), and the file
 * prints the tree (FR-34.8).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let orgId: string
const people: Record<string, IUser> = {}
const tokens: Record<string, string> = {}

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  let json: any = null
  try { json = await res.clone().json() } catch { /* not json */ }
  return { status: res.status, json, type: res.headers.get('content-type') }
}

const sign = async (key: string) => { tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(people[key]._id).exec())!)) }
const MAY = { preset: 'custom', from: '2026-05-01', to: '2026-05-31' }
const catalogEntry = async (key: string) => ((await call('GET', '/reports/catalog', tokens[key])).json?.reports ?? []).find((r: any) => r.id === 'profitability')
const dims = (entry: any) => entry?.params.find((p: any) => p.key === 'groupBy')?.options.map((o: any) => o.value)

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org = await createTestOrg({ slug: 'profitability-access' } as any)
  orgId = String(org._id)
  people.admin = await createTestUser(org._id, { role: 'admin', username: 'admin', email: 'admin@profitability.test' } as any)
  people.counter = await createTestUser(org._id, { role: 'member', username: 'counter', email: 'counter@profitability.test' } as any)
  people.shelf = await createTestUser(org._id, { role: 'member', username: 'shelf', email: 'shelf@profitability.test' } as any)
  await rolesFromSets.up({ db: mongoose.connection.db as any, log: () => {}, orgFilter: {} })
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
  for (const key of Object.keys(people)) await sign(key)
  // Reads the movements and their costs, exports, and reads no bill.
  const counter = await call('POST', '/roles', tokens.admin, {
    name: 'Counter', caps: ['reports.view', 'reports-inventory.profitability', 'reports.export', 'movements.view', 'products.view', 'products.costs'],
  })
  expect(counter.json.role.caps).not.toContain('bills.view')
  // The same without the cost figures.
  const shelf = await call('POST', '/roles', tokens.admin, { name: 'Shelf', caps: ['reports.view', 'reports-inventory.profitability', 'movements.view', 'products.view'] })
  expect(shelf.json.role.caps).not.toContain('products.costs')
  expect((await call('PUT', `/user/${people.counter._id}`, tokens.admin, { roleId: counter.json.role.id })).status).toBe(200)
  expect((await call('PUT', `/user/${people.shelf._id}`, tokens.admin, { roleId: shelf.json.role.id })).status).toBe(200)
}, 60_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('profitability — who is offered what', () => {
  it('an admin: the report, every dimension, a run with its caps and an export', async () => {
    const entry = await catalogEntry('admin')
    expect(entry).toMatchObject({ view: 'custom', route: '/profitability', category: 'inventory', icon: 'mdi-finance' })
    expect(dims(entry)).toEqual(['product', 'productTag', 'client', 'clientTag', 'supplier', 'supplierTag'])
    const ran = await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, groupBy: ['supplier', 'product'] } })
    expect(ran.status).toBe(200)
    expect(ran.json.meta).toMatchObject({ cap: 50_000, groupBy: ['supplier', 'product'], dict: { products: {}, contacts: {} } })
    const file = await call('POST', '/reports/profitability/export', tokens.admin, { format: 'xlsx', params: { period: MAY, groupBy: ['supplier'] } })
    expect(file.status).toBe(200)
    expect(file.type).toContain('spreadsheetml')
  })

  it('a role without bills: no supplier dimension offered, and a run or export that asks for one is 403', async () => {
    expect(dims(await catalogEntry('counter'))).toEqual(['product', 'productTag', 'client', 'clientTag'])
    for (const groupBy of [['supplier'], ['product', 'supplierTag']]) {
      const ran = await call('POST', '/reports/profitability/run', tokens.counter, { params: { period: MAY, groupBy } })
      expect(ran.status).toBe(403)
      expect(ran.json).toMatchObject({ code: 'capability_required', capabilities: ['bills.view'] })
    }
    const file = await call('POST', '/reports/profitability/export', tokens.counter, { format: 'xlsx', params: { period: MAY, groupBy: ['supplier'] } })
    expect(file.status).toBe(403)
    expect(file.json.code).toBe('capability_required')
    // FR-34.20: the Products list's supplier filter, as the list refuses it.
    const supplierId = String(new mongoose.Types.ObjectId())
    for (const productFilter of [{ supplierId }, { noSupplier: 'true' }]) {
      const filtered = await call('POST', '/reports/profitability/run', tokens.counter, { params: { period: MAY, productFilter } })
      expect(filtered.status).toBe(403)
      expect(filtered.json).toMatchObject({ code: 'capability_required', capabilities: ['bills.view'] })
    }
    const filteredFile = await call('POST', '/reports/profitability/export', tokens.counter, { format: 'xlsx', params: { period: MAY, productFilter: { supplierId } } })
    expect(filteredFile.status).toBe(403)
    expect((await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, productFilter: { supplierId } } })).status).toBe(200)
    expect((await call('POST', '/reports/profitability/run', tokens.counter, { params: { period: MAY, groupBy: ['client', 'productTag'] } })).status).toBe(200)
  })

  it('a role without the cost figures is not offered the report, and its run is 404', async () => {
    expect(await catalogEntry('shelf')).toBeUndefined()
    expect((await call('POST', '/reports/profitability/run', tokens.shelf, { params: { period: MAY } })).status).toBe(404)
  })

  it('a dimension twice is 422, as any parameter the registry refuses', async () => {
    const ran = await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, groupBy: ['client', 'client'] } })
    expect(ran.status).toBe(422)
    expect((await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, groupBy: ['warehouse'] } })).status).toBe(422)
  })
})

describe('profitability — the file prints the tree (FR-34.8)', () => {
  const JUNE = { preset: 'custom', from: '2026-06-01', to: '2026-06-30' }
  const NBSP4 = '\u00A0'.repeat(4)

  /**
   * June: an invoice to Alpha (bolt 10 at 50, cost 20; nut 4 at 10, cost 4) and a cash sale with no customer (bolt 2
   * at 10, cost 4). Bolt is tagged metal and small, nut metal.
   */
  beforeAll(async () => {
    const org = new mongoose.Types.ObjectId(orgId)
    const wh = (await createTestWarehouse(org))._id
    const alpha = await createTestContact(org, { companyName: 'Alpha Ltd' } as any)
    const bolt = await createTestProduct(org, { sku: 'BOLT', name: 'Bolt', tags: ['metal', 'small'] } as any)
    const nut = await createTestProduct(org, { sku: 'NUT', name: 'Nut', tags: ['metal'] } as any)
    const at = new Date('2026-06-10T10:00:00')
    const inv = await createTestInvoice(org, alpha._id as any, { type: 'invoice', status: 'sent', issueDate: at } as any)
    await StockMovement.create({
      orgId: org, movementNumber: 'SM-F1', status: 'completed', createdBy: org, type: 'dispatch', date: at, fromWarehouseId: wh, invoiceId: inv._id,
      lines: [
        { productId: bolt._id, quantity: 10, unitCost: 5, totalCost: 50, costAllocations: [{ totalCost: 20 }] },
        { productId: nut._id, quantity: 4, unitCost: 2.5, totalCost: 10, resolvedUnitCost: 1 },
      ],
    } as any)
    const cash = await createTestInvoice(org, undefined as any, { type: 'cash_sale', status: 'paid', contactId: undefined, issueDate: at } as any)
    await StockMovement.create({
      orgId: org, movementNumber: 'SM-F2', status: 'completed', createdBy: org, type: 'dispatch', date: at, fromWarehouseId: wh, invoiceId: cash._id,
      lines: [{ productId: bolt._id, quantity: 2, unitCost: 5, totalCost: 10, resolvedUnitCost: 2 }],
    } as any)
  }, 60_000)

  async function sheet(body: Record<string, unknown>) {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/reports/profitability/export`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.admin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'xlsx', ...body }),
    }))
    expect(res.status).toBe(200)
    const read = await readFirstSheet(new Uint8Array(await res.arrayBuffer()), { maxRows: 100 })
    return read.rows.map(r => r.cells)
  }
  /** The rows from the heading on: the title block above it is the other reports'. */
  const table = (rows: unknown[][], heading: string) => rows.slice(rows.findIndex(r => r[0] === heading))

  it('in the request\'s words and sort: a Level column, the label indented by level, the figures, the total last', async () => {
    const rows = await sheet({
      params: { period: JUNE, groupBy: ['client', 'productTag'] },
      columns: ['label', 'revenue', 'profit'],
      sortBy: [{ key: 'label', order: 'asc' }],
      labels: { label: 'Клиент / Етикет', level: 'Ниво', revenue: 'Приход', profit: 'Печалба' },
      treeLabels: { noClient: 'Без клиент (касова продажба)', noTag: '(без етикет)', noSupplier: '(без доставчик)' },
      totalsLabel: 'Общо',
      title: 'Рентабилност',
      locale: 'bg',
    })
    expect(table(rows, 'Ниво')).toEqual([
      ['Ниво', 'Клиент / Етикет', 'Приход', 'Печалба'],
      // By name in the reader's language: Bulgarian sorts Cyrillic before Latin.
      [1, 'Без клиент (касова продажба)', 10, 6],
      [2, `${NBSP4}metal`, 10, 6],
      [2, `${NBSP4}small`, 10, 6],
      [1, 'Alpha Ltd', 60, 36],
      // A line under two tags counts in both (FR-34.5): the tags add up to more than their customer.
      [2, `${NBSP4}metal`, 60, 36],
      [2, `${NBSP4}small`, 50, 30],
      // The grand total: the distinct lines', never the nodes' sum.
      ['Общо', '', 70, 42],
    ])
  })

  it('with no words sent: English headings and groups, every figure, profit descending', async () => {
    const rows = await sheet({ params: { period: JUNE, groupBy: ['client', 'product'] } })
    expect(table(rows, 'Level')).toEqual([
      ['Level', 'Customer / Article', 'Quantity', 'Revenue', 'Cost', 'Profit', 'Margin %'],
      [1, 'Alpha Ltd', 14, 60, 24, 36, 60],
      [2, `${NBSP4}Bolt`, 10, 50, 20, 30, 60],
      [2, `${NBSP4}Nut`, 4, 10, 4, 6, 60],
      [1, 'No client (cash register)', 2, 10, 4, 6, 60],
      [2, `${NBSP4}Bolt`, 2, 10, 4, 6, 60],
      ['Total', '', 16, 70, 28, 42, 60],
    ])
  })
})

describe('profitability — #1341: the cost chosen, the search in the file, the price tags', () => {
  const JULY = { preset: 'custom', from: '2026-07-01', to: '2026-07-31' }
  const NBSP4 = '\u00A0'.repeat(4)

  /**
   * July: an invoice to Gamma (washer 10 at 3, layers 8; screw 5 at 2, resolved cost 1). The washer's purchase price
   * is 0.5, the screw has none. The washer's prices carry the tags „едро" (a slot) and „vip" (a tag price).
   */
  beforeAll(async () => {
    const org = new mongoose.Types.ObjectId(orgId)
    const wh = (await createTestWarehouse(org))._id
    const gamma = await createTestContact(org, { companyName: 'Gamma Ltd', tags: ['north'] } as any)
    const washer = await createTestProduct(org, {
      sku: 'WSH', name: 'Washer', tags: ['metal'], purchasePrice: 0.5,
      priceTiers: [{ name: 'Цена 2', finalPrice: 2.5, tags: ['едро'] }],
      tagPrices: [{ name: 'VIP', tag: 'vip', price: 2 }],
    } as any)
    const screw = await createTestProduct(org, { sku: 'SCR', name: 'Screw', tags: ['metal'], purchasePrice: 0 } as any)
    const at = new Date('2026-07-10T10:00:00')
    const inv = await createTestInvoice(org, gamma._id as any, { type: 'invoice', status: 'sent', issueDate: at } as any)
    await StockMovement.create({
      orgId: org, movementNumber: 'SM-J1', status: 'completed', createdBy: org, type: 'dispatch', date: at, fromWarehouseId: wh, invoiceId: inv._id,
      lines: [
        { productId: washer._id, quantity: 10, unitCost: 3, totalCost: 30, costAllocations: [{ totalCost: 8 }] },
        { productId: screw._id, quantity: 5, unitCost: 2, totalCost: 10, resolvedUnitCost: 1 },
      ],
    } as any)
  }, 60_000)

  it('the cost is the stock\'s by default, the purchase price on the card when asked, and says which lines had none', async () => {
    const stock = await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: JULY } })
    expect(stock.status).toBe(200)
    expect(stock.json.totals).toMatchObject({ revenue: 40, cost: 13, profit: 27 })
    expect(stock.json.meta.cost).toBe('stock')
    expect(stock.json.meta.noPurchasePriceLines).toBeUndefined()

    const bought = await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: JULY, costBasis: 'purchase' } })
    expect(bought.status).toBe(200)
    // Washer 10 × 0.5, screw 5 × 0 (no purchase price).
    expect(bought.json.totals).toMatchObject({ revenue: 40, cost: 5, profit: 35 })
    expect(bought.json.meta).toMatchObject({ cost: 'purchase', noPurchasePriceLines: 1 })
    expect(bought.json.meta.costBasis).toBeUndefined()

    const bad = await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: JULY, costBasis: 'guess' } })
    expect(bad.status).toBe(422)
  })

  it('the file keeps what the results search keeps: a match, its subtree, its ancestors; the total stays the run\'s', async () => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/reports/profitability/export`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.admin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'xlsx', params: { period: JULY, groupBy: ['client', 'product'] }, columns: ['label', 'revenue'], search: 'scr' }),
    }))
    expect(res.status).toBe(200)
    const read = await readFirstSheet(new Uint8Array(await res.arrayBuffer()), { maxRows: 100 })
    const rows = read.rows.map(r => r.cells)
    expect(rows.slice(rows.findIndex(r => r[0] === 'Level'))).toEqual([
      ['Level', 'Customer / Article', 'Revenue'],
      [1, 'Gamma Ltd', 40],
      [2, `${NBSP4}Screw`, 10],
      ['Total', '', 40],
    ])
  })

  it('GET /tags?type=price lists the price tags of the articles\' prices, with how many articles carry each', async () => {
    const res = await call('GET', '/tags?type=price', tokens.admin)
    expect(res.status).toBe(200)
    expect(res.json.tags).toEqual(expect.arrayContaining([{ value: 'vip', count: 1 }, { value: 'едро', count: 1 }]))
    const narrowed = await call('GET', `/tags?type=price&search=${encodeURIComponent('ед')}`, tokens.admin)
    expect(narrowed.json.tags.map((t: any) => t.value)).toEqual(['едро'])
    // An article's tags are listed though they never entered the vocabulary, with how many articles carry each.
    const articleTags = await call('GET', '/tags?type=product&counts=true', tokens.admin)
    expect(articleTags.json.tags).toEqual(expect.arrayContaining([{ value: 'metal', count: 4 }]))
    // A search is a word, never a pattern.
    expect((await call('GET', `/tags?type=product&search=${encodeURIComponent('(')}`, tokens.admin)).status).toBe(200)
  })
})
