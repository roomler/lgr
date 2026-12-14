import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { readFileSync } from 'fs'
import { join } from 'path'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { AuditLog, InventoryCount, Org, Product, ProductCategory, Role, StockLevel, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { PRICE_LEVEL_CAPS, type CapabilityId } from 'config/access'
import { marginOver } from 'config/price-precision'
import { invoiceDocI18n } from 'reporting/invoice-doc.i18n'
import { exportHeadings, fileHeadings } from 'ui-shared/components/product-list/product-export-dialog'
import { IMPORT_LANGUAGES, catalogueTranslator, importHeadings, warehouseLabelsOf } from 'ui-shared/components/product-list/product-import-dialog'

/**
 * The Products page's Import (#1225): `POST /warehouse/product/import`, `config/product-import`.
 *
 * Every file here is one the real Export wrote (`POST /warehouse/product/export`), edited with exceljs as a person
 * edits it in Excel, and sent back with the heading words the dialog sends: the four catalogues' (`importHeadings`).
 *
 *   - the preview writes nothing and says what an apply does: rows matched, SKUs not found, shared and repeated, the
 *     changes per field, the categories it creates, the stock changes per warehouse, the problems by row;
 *   - the apply changes exactly what was edited, each field kind as the product form saves it, and books a quantity
 *     as a completed inventory count with its adjustment movement;
 *   - a role is offered and allowed only what it may do; another org is never touched.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let org: any
let orgId: string
let otherBolt: string
const p: Record<string, string> = {}
const wh: Record<string, string> = {}
const tokens: Record<string, string> = {}

const T = Object.fromEntries(IMPORT_LANGUAGES.map((l) => [l, catalogueTranslator(JSON.parse(readFileSync(join(import.meta.dir, `../../../ui-shared/src/locales/${l}.json`), 'utf8')))]))
const HEADINGS = importHeadings(T)
const WAREHOUSE_LABELS = warehouseLabelsOf(T)
const fileWords = (l: string) => fileHeadings(T[l], exportHeadings(T[l], l))
const BG = fileWords('bg')
const EN = fileWords('en')
const TYPES_BG = invoiceDocI18n('bg').article.types

async function personWith(key: string, caps: CapabilityId[] | null): Promise<void> {
  const person = await createTestUser(org._id, { role: caps ? 'member' : 'admin', username: key, email: `${key}@import.test` } as any)
  if (caps) {
    const role: any = await Role.create({ orgId: org._id, name: `Import ${key}`, caps, isBuiltin: false, edited: true, version: 1, legacy: { role: 'member', permissions: [] } } as any)
    await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(person._id)
    forgetRole(role._id)
  }
  tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(person._id).exec())!))
}

const COLUMNS = ['sku', 'name', 'code', 'tariffCode', 'category', 'type', 'unit', 'stock', 'stockByWarehouse', 'minStockLevel', 'purchasePrice', 'sellingPrice', 'tier_1', 'tier_3', 'isActive']

/** The Export's file, as the dialog asks for it (the scope `all`, every active article). */
async function exported(language: 'bg' | 'en', columns = COLUMNS, meta: { label: string; value: string }[] = [], view: Record<string, unknown> = {}): Promise<Uint8Array> {
  const words = language === 'bg' ? BG : EN
  const labels: Record<string, string> = { yes: T[language]('common.yes'), no: T[language]('common.no') }
  for (const c of columns) labels[c] = words[c]
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/warehouse/product/export`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.admin}`, 'content-type': 'application/json' },
    body: JSON.stringify({ format: 'xlsx', scope: 'all', columns, labels, meta, locale: language, ...view }),
  }))
  expect(res.status).toBe(200)
  return new Uint8Array(await res.arrayBuffer())
}

/** The file with its cells edited as a person edits them in Excel: by SKU and column key; `null` empties a cell. */
async function edited(bytes: Uint8Array, columns: string[], cells: Record<string, Record<string, unknown>>, extraRows: unknown[][] = []): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(bytes.buffer as ArrayBuffer)
  const ws = wb.worksheets[0]
  const skuCol = columns.indexOf('sku') + 1
  let last = 0
  ws.eachRow((row, n) => {
    last = n
    const sku = String(row.getCell(skuCol).value ?? '')
    for (const [key, value] of Object.entries(cells[sku] ?? {})) row.getCell(columns.indexOf(key) + 1).value = value as any
  })
  for (const values of extraRows) ws.getRow(++last).values = values as any
  return new Uint8Array(await wb.xlsx.writeBuffer())
}

async function importFile(token: string | null, bytes: Uint8Array, options: Record<string, unknown>) {
  const form = new FormData()
  form.append('file', new File([bytes], 'products.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
  form.append('options', JSON.stringify({ headings: HEADINGS, warehouseLabels: WAREHOUSE_LABELS, ...options }))
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/warehouse/product/import`, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: form,
  }))
  return { status: res.status, json: await res.json() as any }
}

const level = async (product: string, warehouse: string) =>
  Number((await StockLevel.findOne({ orgId, productId: product, warehouseId: warehouse }).lean().exec() as any)?.quantity ?? 0)
const product = async (key: string) => (await Product.findById(p[key]).lean().exec()) as any
const tierOf = (prod: any, name: string) => prod.priceTiers.find((t: any) => t.name === name)

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  org = await createTestOrg({ slug: 'product-import' } as any)
  orgId = String(org._id)
  const other = await createTestOrg({ slug: 'product-import-other' } as any)
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()

  const a = await createTestWarehouse(org._id, { name: 'Склад А', code: 'WA', isDefault: true } as any)
  const b = await createTestWarehouse(org._id, { name: 'Склад Б', code: 'WB' } as any)
  const x = await createTestWarehouse(org._id, { name: 'Чужд склад', code: 'WX', isExternal: true } as any)
  wh.a = String(a._id)
  wh.b = String(b._id)
  wh.x = String(x._id)
  const bolts = await ProductCategory.create({ orgId: org._id, name: 'Болтове' } as any)

  const make = async (key: string, over: Record<string, unknown>) => {
    p[key] = String((await createTestProduct(org._id, { minStockLevel: 0, ...over } as any))._id)
  }
  // „Цена 1" fixed by hand; „Цена 3" follows the purchase price at 50 %.
  await make('bolt', {
    name: 'Болт М8', sku: 'EX-001', code: '0001', tariffCode: '73181568', category: 'Болтове', categoryId: bolts._id, unit: 'бр',
    purchasePrice: 0.1, sellingPrice: 0.25, minStockLevel: 5,
    priceTiers: [
      { name: 'Цена 1', finalPrice: 0.3, percent: 200, manualOverride: true, contactIds: [], tags: ['VIP'] },
      { name: 'Цена 3', finalPrice: 0.15, percent: 50, manualOverride: false, contactIds: [], tags: [] },
    ],
  })
  await make('nut', { name: 'Гайка М8', sku: 'EX-002', category: 'Разни', purchasePrice: 0.05, sellingPrice: 0.12 })
  await make('washer', { name: 'Шайба М8', sku: 'EX-003', code: 'W-3', purchasePrice: 0.01, sellingPrice: 0.03 })
  await make('fitting', { name: 'Монтаж', sku: 'EX-SVC', type: 'service', trackInventory: false, sellingPrice: 20 })
  otherBolt = String((await createTestProduct(other._id, { name: 'Болт чужд', sku: 'EX-001', code: 'OTHER' } as any))._id)
  // Two articles one SKU names once it is trimmed: written past the model, as an old import left them.
  const raw = (await createTestProduct(org._id, { name: 'Анкер 1', sku: 'AMB-1' } as any)) as any
  await Product.collection.insertOne({ ...(await Product.findById(raw._id).lean().exec() as any), _id: undefined as any, sku: 'AMB-1 ', name: 'Анкер 2' })

  await createTestStockLevel(org._id, p.bolt as any, a._id as any, { quantity: 30, availableQuantity: 30, avgCost: 0.1 } as any)
  await createTestStockLevel(org._id, p.bolt as any, b._id as any, { quantity: 10, availableQuantity: 10, avgCost: 0.1 } as any)
  await createTestStockLevel(org._id, p.nut as any, a._id as any, { quantity: 5, availableQuantity: 5, avgCost: 0.05 } as any)

  await personWith('admin', null)
  const base: CapabilityId[] = ['products.view', 'products.lookup', 'products.edit', 'products.export', 'stock-levels.lookup', 'products.costs', ...PRICE_LEVEL_CAPS]
  // Edits articles; does not see „Цена 1", may not count stock, may not create a category.
  await personWith('clerk', base.filter((c) => c !== 'products.price:1'))
  await personWith('viewer', ['products.view', 'products.lookup'])
}, 120_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('who may import', () => {
  it('answers 401 to an anonymous caller and 403 to a role that may not edit articles', async () => {
    const file = await exported('bg', ['sku', 'code'])
    expect((await importFile(null, file, { dryRun: true })).status).toBe(401)
    expect((await importFile(tokens.viewer, file, { dryRun: true })).status).toBe(403)
  })

  it('refuses what is not the Export\'s file, in words', async () => {
    const notXlsx = await importFile(tokens.admin, new TextEncoder().encode('sku;code\nEX-001;1'), { dryRun: true })
    expect(notXlsx.status).toBe(422)
    expect(notXlsx.json.code).toBe('unreadable')
    const wb = new ExcelJS.Workbook()
    wb.addWorksheet('x').addRow(['Something', 'Else'])
    const noHeadings = await importFile(tokens.admin, new Uint8Array(await wb.xlsx.writeBuffer()), { dryRun: true })
    expect(noHeadings.status).toBe(422)
    expect(noHeadings.json.code).toBe('no_headings')
  })
})

describe('an exported file, edited, imported back', () => {
  let file: Uint8Array

  beforeAll(async () => {
    const base = await exported('bg')
    file = await edited(base, COLUMNS, {
      'EX-001': {
        code: 'NEW-1', tariffCode: 73181500, category: 'Нова категория', type: TYPES_BG.raw_material, unit: 'кг', minStockLevel: 12,
        purchasePrice: 0.2, sellingPrice: '0,5', tier_1: 0.45, stockByWarehouse: 'Склад А: 25; Склад Б: 10', stock: 35,
      },
      // A category in another case links to the one there is; the Stock column is of the warehouse chosen.
      'EX-002': { category: 'болтове', stock: 8, sellingPrice: 'много' },
      // Emptied cells change nothing.
      'EX-003': { code: null, tariffCode: null, category: null, type: null, unit: null, purchasePrice: null, sellingPrice: null, stock: null },
      'EX-SVC': { stockByWarehouse: 'Склад А: 4', type: 'Нещо' },
    }, [
      ['NOPE-1', 'Няма го', 'X'],
      ['EX-002', 'Гайка М8', 'REPEATED'],
      ['AMB-1', 'Анкер', 'A-1'],
      [null, 'Без код', 'Y'],
    ])
  })

  it('previews what an apply would do, and writes nothing', async () => {
    const before = await product('bolt')
    const r = await importFile(tokens.admin, file, { dryRun: true, language: 'bg' })
    expect(r.status).toBe(200)
    const s = r.json
    expect(s.dryRun).toBe(true)
    expect(s.language).toBe('bg')
    expect(s.matched).toBe(4)
    expect(s.notFound).toEqual([expect.objectContaining({ sku: 'NOPE-1' })])
    expect(s.ambiguous).toEqual([expect.objectContaining({ sku: 'AMB-1' })])
    // The Export wrote both articles the trimmed SKU names, and the file adds a row of each SKU again.
    expect(s.repeated.map((x: any) => x.sku).sort()).toEqual(['AMB-1', 'AMB-1', 'EX-002'])
    const changes = Object.fromEntries(s.fields.map((f: any) => [f.key, f.changes]))
    expect(changes).toEqual({
      code: 1, tariffCode: 1, category: 2, type: 1, unit: 1, minStockLevel: 1, purchasePrice: 1, sellingPrice: 1, tier_1: 1, tier_3: 0, quantity: 1,
    })
    expect(s.tiersFollowPurchase).toBe(1)
    expect(s.newCategories).toEqual(['Нова категория'])
    // No warehouse in the file's header and two of the org's own: the Stock column waits for a choice.
    expect(s.stock.suggestedWarehouseId).toBeNull()
    expect(s.stock.warehouses.map((w: any) => w.name).sort()).toEqual(['Склад А', 'Склад Б'])
    expect(s.stock.changes).toEqual([{ warehouseId: wh.a, name: 'Склад А', articles: 1, difference: -5 }])
    const codes = s.problems.map((x: any) => `${x.code}:${x.field ?? ''}`).sort()
    expect(codes).toEqual(['bad_number:sellingPrice', 'no_sku:', 'not_tracked:quantity', 'unknown_type:type'])
    expect(await product('bolt')).toEqual(before)
    expect(await level(p.bolt, wh.a)).toBe(30)
  })

  it('reads the Stock column for the warehouse chosen, and the other stock column beside it', async () => {
    const r = await importFile(tokens.admin, file, { dryRun: true, stockWarehouseId: wh.a })
    // The bolt's 35 restates nothing the list says and differs from it: a conflict, nothing booked for Склад А.
    expect(r.json.stock.changes).toEqual([{ warehouseId: wh.a, name: 'Склад А', articles: 1, difference: 3 }])
    expect(r.json.problems.some((x: any) => x.code === 'quantity_conflict' && x.sku === 'EX-001')).toBe(true)
  })

  it('applies exactly the ticked fields, as the product form saves them, and books the quantities as a count', async () => {
    const fields = ['code', 'tariffCode', 'category', 'type', 'unit', 'minStockLevel', 'purchasePrice', 'sellingPrice', 'tier_1', 'tier_3', 'quantity']
    const r = await importFile(tokens.admin, file, { dryRun: false, fields, stockWarehouseId: null })
    expect(r.status).toBe(200)
    const s = r.json
    expect(s.applied.updated).toBe(2)
    expect(s.applied.categories.map((c: any) => c.name)).toEqual(['Нова категория'])
    expect(s.applied.counts).toHaveLength(1)

    const bolt = await product('bolt')
    expect(bolt.code).toBe('NEW-1')
    expect(bolt.tariffCode).toBe('73181500')
    expect(bolt.category).toBe('Нова категория')
    expect(String(bolt.categoryId)).toBe(s.applied.categories[0].id)
    expect(bolt.type).toBe('raw_material')
    expect(bolt.unit).toBe('кг')
    expect(bolt.minStockLevel).toBe(12)
    expect(bolt.purchasePrice).toBe(0.2)
    expect(bolt.sellingPrice).toBe(0.5)
    // A slot's price set from the file is fixed by hand, its margin over the NEW purchase price; its filters stay.
    expect(tierOf(bolt, 'Цена 1')).toMatchObject({ finalPrice: 0.45, manualOverride: true, percent: marginOver(0.2, 0.45), tags: ['VIP'] })
    // The slot that follows the purchase price moved with it, as in the form.
    expect(tierOf(bolt, 'Цена 3')).toMatchObject({ finalPrice: 0.3, percent: 50, manualOverride: false })
    expect(bolt.codeLower).toBe('new-1')
    expect(bolt.categoryLower).toBe('нова категория')
    expect(bolt.searchLower).toContain('73181500')

    const nut = await product('nut')
    expect(nut.category).toBe('Болтове')
    expect(nut.sellingPrice).toBe(0.12)
    const washer = await product('washer')
    expect(washer.code).toBe('W-3')

    // One count for Склад А, completed, with its adjustment movement booked: the bolt 30 → 25; Склад Б untouched.
    expect(await level(p.bolt, wh.a)).toBe(25)
    expect(await level(p.bolt, wh.b)).toBe(10)
    const count: any = await InventoryCount.findById(s.applied.counts[0].id).lean().exec()
    expect(count.status).toBe('completed')
    expect(String(count.warehouseId)).toBe(wh.a)
    expect(count.lines.map((l: any) => [String(l.productId), l.systemQuantity, l.countedQuantity])).toEqual([[p.bolt, 30, 25]])
    const movement: any = await StockMovement.findById(count.adjustmentMovementId).lean().exec()
    expect(movement.type).toBe('adjustment')
    expect(movement.status).toBe('completed')
    expect(s.applied.counts[0].movementNumber).toBe(movement.movementNumber)

    // One parent entry, and each article's update under it.
    const parent: any = await AuditLog.findOne({ orgId: org._id, action: 'import' }).lean().exec()
    expect(parent).toBeTruthy()
    const children: any[] = await AuditLog.find({ orgId: org._id, correlationId: parent.correlationId, action: 'update', entityType: 'product' }).lean().exec()
    expect(children.map((c) => String(c.entityId)).sort()).toEqual([p.bolt, p.nut].sort())
    const boltEntry = children.find((c) => String(c.entityId) === p.bolt)
    expect(boltEntry.changes.find((c: any) => c.field === 'code')).toMatchObject({ oldValue: '0001', newValue: 'NEW-1' })

    // Another org's article of the same SKU is never touched.
    expect(((await Product.findById(otherBolt).lean().exec()) as any).code).toBe('OTHER')
  })

  it('changes nothing the second time: the file now says what is stored', async () => {
    const r = await importFile(tokens.admin, file, { dryRun: true, stockWarehouseId: null })
    const changes = Object.fromEntries(r.json.fields.map((f: any) => [f.key, f.changes]))
    expect(changes.code).toBe(0)
    expect(changes.category).toBe(0)
    expect(changes.quantity).toBe(0)
    expect(r.json.newCategories).toEqual([])
  })
})

describe('what a role may not do', () => {
  it('is not offered, and refused when asked for', async () => {
    const base = await exported('bg', ['sku', 'code', 'category', 'tier_1', 'stockByWarehouse'])
    const file = await edited(base, ['sku', 'code', 'category', 'tier_1', 'stockByWarehouse'], {
      'EX-003': { code: 'CLERK-3', category: 'Категория на служителя', tier_1: 9, stockByWarehouse: 'Склад А: 7' },
    })
    const preview = await importFile(tokens.clerk, file, { dryRun: true })
    expect(preview.status).toBe(200)
    const byKey = Object.fromEntries(preview.json.fields.map((f: any) => [f.key, f]))
    expect(byKey.tier_1).toMatchObject({ allowed: false, refusal: 'level', changes: 0 })
    expect(byKey.quantity).toMatchObject({ allowed: false, refusal: 'counts' })
    expect(preview.json.mayCreateCategories).toBe(false)
    expect(preview.json.problems).toEqual([expect.objectContaining({ code: 'category_not_allowed', sku: 'EX-003' })])

    for (const field of ['tier_1', 'quantity']) {
      const refused = await importFile(tokens.clerk, file, { dryRun: false, fields: ['code', field] })
      expect(refused.status).toBe(403)
      expect(refused.json.code).toBe('field_not_allowed')
    }
    expect((await product('washer')).code).toBe('W-3')

    const applied = await importFile(tokens.clerk, file, { dryRun: false, fields: ['code', 'category'] })
    expect(applied.status).toBe(200)
    const washer = await product('washer')
    expect(washer.code).toBe('CLERK-3')
    expect(washer.category).not.toBe('Категория на служителя')
    expect(await ProductCategory.countDocuments({ orgId, name: 'Категория на служителя' })).toBe(0)
  })
})

describe('a file in English', () => {
  it('is read in its language: the warehouse its header names, and its thousands', async () => {
    const columns = ['sku', 'stock', 'stockByWarehouse']
    // Exported with the list's stock figures of Склад Б: the header block names it under the Stock heading.
    const base = await exported('en', columns, [{ label: EN.stock, value: 'Склад Б' }], { warehouseId: wh.b })
    const file = await edited(base, columns, { 'EX-002': { stockByWarehouse: 'Склад Б: 1,234', stock: 1234 }, 'EX-003': { stockByWarehouse: 'Някъде: 3; Чужд склад: 2' } })
    const r = await importFile(tokens.admin, file, { dryRun: true })
    expect(r.json.language).toBe('en')
    expect(r.json.stock.suggestedWarehouseId).toBe(wh.b)
    expect(r.json.stock.changes).toEqual([{ warehouseId: wh.b, name: 'Склад Б', articles: 1, difference: 1234 }])
    expect(r.json.problems.map((x: any) => `${x.code}:${x.value}`).sort()).toEqual(['external_warehouse:Чужд склад', 'unknown_warehouse:Някъде'])
  })
})
