import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser, createTestProduct, createTestWarehouse, createTestAccount } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { AuditLog, BackupRun, Product, ProductCategory } from 'db/models'
import { TAKEN_LISTS, isNameTaken } from 'services/biz/taken-name'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { exportHeadings, fileHeadings } from 'ui-shared/components/product-list/product-export-dialog'
import { IMPORT_LANGUAGES, catalogueTranslator, importHeadings, warehouseLabelsOf } from 'ui-shared/components/product-list/product-import-dialog'

/**
 * #1805: a name, a code or a number that another row of the list holds, a deleted one too, over the real routes. The person is
 * told in words, a 409, on a create and on a rename; the row that holds it is neither renamed nor brought back.
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: any, w: any
const id = (d: any) => String(d?._id ?? d?.id)
let seq = 0
const n = () => ++seq

async function world() {
  const A = await createTestOrg({ slug: 'taken-a' } as any)
  const user = await createTestUser(A._id, { role: 'admin', email: 'admin@taken-a.test' } as any)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId: String(A._id), email: 'admin@taken-a.test', username: 'taken', firstName: 'O', lastName: 'A',
    role: 'admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const product = await createTestProduct(A._id, { name: 'Bolt', sku: 'T-BOLT' } as any)
  const warehouse = await createTestWarehouse(A._id, { name: 'WH', isDefault: true } as any)
  const account = await createTestAccount(A._id, { code: '501', name: 'Cash' } as any)
  async function send(method: string, path: string, body?: unknown) {
    const form = body instanceof FormData
    const res = await app.handle(new Request(`http://localhost/api/org/${id(A)}${path}`, {
      method, headers: { ...(form ? {} : { 'content-type': 'application/json' }), authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    }))
    const text = await res.text()
    let json: any = null
    try { json = JSON.parse(text) } catch { /* not json */ }
    return { status: res.status, json, text }
  }
  return { A, user, product, warehouse, account, send, call: send }
}

const LISTS: any[] = [
  { name: 'ProductCategory', path: '/warehouse/product-category', field: 'name', make: (v: string) => ({ name: v }) },
  { name: 'Warehouse', path: '/warehouse/warehouse', field: 'code', make: (v: string) => ({ name: `W ${n()}`, code: v, type: 'warehouse' }) },
  { name: 'PriceList', path: '/warehouse/price-list', field: 'name', make: (v: string) => ({ name: v, currency: 'EUR' }) },
  { name: 'Product', path: '/warehouse/product', field: 'sku', make: (v: string) => ({ name: `P ${n()}`, sku: v, category: 'c', unit: 'pcs', purchasePrice: 1, sellingPrice: 2, taxRate: 20, type: 'goods' }) },
  { name: 'OperationType', path: '/warehouse/operation-types', field: 'code', make: (v: string) => ({ name: 'O', code: v, type: 'incoming', warehouseId: id(w.warehouse), sequencePrefix: 'X' }) },
  { name: 'StockLot', path: '/warehouse/lots', field: 'name', make: (v: string) => ({ name: v, productId: id(w.product), trackingType: 'lot' }) },
  { name: 'PaymentTerm', path: '/accounting/payment-terms', field: 'name', make: (v: string) => ({ name: v, lines: [] }) },
  { name: 'FiscalPosition', path: '/accounting/fiscal-positions', field: 'name', make: (v: string) => ({ name: v, taxMaps: [] }) },
  { name: 'Journal', path: '/accounting/journals', field: 'code', make: (v: string) => ({ name: 'J', code: v, type: 'sale' }) },
  { name: 'POSPaymentMethod', path: '/pos/payment-methods', field: 'code', make: (v: string) => ({ name: 'M', code: v, type: 'cash' }) },
  { name: 'FiscalDevice', path: '/fiscal/device', field: 'deviceNumber', make: (v: string) => ({ deviceNumber: v.padEnd(8, '0').slice(-8), name: 'D', manufacturer: 'datecs', connectionType: 'browser', warehouseId: id(w.warehouse) }) },
  { name: 'Workstation', path: '/fiscal/workstation', field: 'code', make: (v: string) => ({ name: 'S', code: v, warehouseId: id(w.warehouse) }) },
  { name: 'User', path: '/user', field: 'username', make: (v: string) => ({ email: `u${n()}@taken-a.test`, username: v, password: 'a-long-password-1', firstName: 'U', lastName: 'S' }) },
  { name: 'Employee', path: '/payroll/employee', field: 'employeeNumber', make: (v: string) => ({ employeeNumber: v, firstName: 'E', lastName: 'E', department: 'd', position: 'p', employmentType: 'full_time', contractStartDate: '2026-01-01', salary: { baseSalary: 1, currency: 'EUR', frequency: 'monthly' } }) },
  { name: 'BankAccount', path: '/accounting/bank-account', field: 'accountNumber', make: (v: string) => ({ name: 'B', bankName: 'B', accountNumber: v, iban: '', swift: '', accountId: id(w.account), currency: 'EUR' }) },
  { name: 'Account', path: '/accounting/account', field: 'code', make: (v: string) => ({ code: v, name: 'A', type: 'asset', subType: 'current_asset' }) },
]
const made = (json: any) => json && Object.values(json).find((v: any) => v && typeof v === 'object' && (v._id || v.id)) as any


const UPLOADS = config.upload.dir
let dir = ''
beforeAll(async () => {
  await setupTestDB()
  dir = config.upload.dir = mkdtempSync(join(tmpdir(), 'lgr-taken-'))
  app = new Elysia().onError(spaErrorHandler({})).use(createApiApp())
  w = await world()
}, 60_000)
afterAll(async () => {
  config.upload.dir = UPLOADS
  if (dir) rmSync(dir, { recursive: true, force: true })
  await teardownTestDB()
}, 60_000)

/** The lists whose Delete is for good: what is left inactive there was switched off. An account's code is never changed. */
const GOES = new Set(['Product', 'BankAccount', 'Account'])
const SWITCHED_OFF: any = { isActive: false }

describe('a name another row of the list holds', () => {
  it('every list of the table is asked below, and the other way round', () => {
    expect(LISTS.map(l => l.name).sort()).toEqual(Object.keys(TAKEN_LISTS).sort())
    for (const l of LISTS) expect([l.name, TAKEN_LISTS[l.name]!.fields.includes(l.field), !!mongoose.models[l.name]]).toEqual([l.name, true, true])
    // The lists with a page that makes a row active again: the Users page does not show who was deactivated.
    expect(Object.keys(TAKEN_LISTS).filter(k => TAKEN_LISTS[k]!.back).sort()).toEqual(['Account', 'BankAccount', 'Employee', 'FiscalDevice', 'Product', 'ProductCategory', 'Warehouse'])
  })

  it('a model whose rows can be switched off, with a unique key of its org, is in the table, or no person names its rows', () => {
    // A stored document's number and an analytic's path come from its paper or the import, an article of posting and a payroll element from the seed.
    const unnamed = ['AccountingAnalytic', 'DocFile', 'PayrollElement', 'PostingRule']
    const unique = (m: mongoose.Model<any>) => m.schema.indexes().some(([keys, how]) => how?.unique && 'orgId' in keys && Object.keys(keys).length > 1)
    const found = Object.values(mongoose.models).filter(m => m.schema.path('isActive') && unique(m)).map(m => m.modelName)
    const listed = Object.keys(TAKEN_LISTS).filter(name => mongoose.models[name]!.schema.path('isActive'))
    expect(found.sort()).toEqual([...listed, ...unnamed].sort())
  })

  for (const L of LISTS) it(`${L.name}: an active one and a deleted one, on a create and on a rename`, async () => {
    const first = L.make(`T${1000 + n()}`), second = L.make(`T${1000 + n()}`)
    const held = first[L.field], list = TAKEN_LISTS[L.name]!
    const [a, b] = [await w.call('POST', L.path, first), await w.call('POST', L.path, second)]
    expect([a.status, b.status, a.text]).toEqual([200, 200, a.text])
    const A = made(a.json), B = made(b.json), Model = mongoose.models[L.name]!
    const create = () => w.call('POST', L.path, { ...L.make('x'), [L.field]: held })
    const rename = () => w.call('PUT', `${L.path}/${id(B)}`, { ...second, [L.field]: held })
    const count = await Model.countDocuments({ orgId: w.A._id })
    // A device's number and an account's code do not change after the create.
    const asks = L.name === 'FiscalDevice' || L.name === 'Account' ? [create] : [create, rename]
    for (const ask of asks) {
      const r = await ask()
      expect([r.status, r.json]).toEqual([409, { code: 'name_taken', message: `"${held}" is already used by another record in ${list.label}. Choose another one.`, field: L.field, value: held, ...(list.list ? { list: list.list } : {}), back: false }])
    }

    if (GOES.has(L.name)) await Model.updateOne({ _id: id(A) }, { $set: SWITCHED_OFF })
    else expect((await w.call('DELETE', `${L.path}/${id(A)}`)).status).toBe(200)
    const before = await Model.findById(id(A)).lean()
    for (const ask of asks) {
      const r = await ask()
      expect([r.status, r.json.code, r.json.value, r.json.back]).toEqual([409, 'name_taken_by_deleted', held, !!list.back])
      expect([r.json.message.includes('a deleted or inactive record'), r.json.message.includes('make it active again')]).toEqual([true, !!list.back])
    }
    // The deleted one is as it was, the other one keeps its own name, and nothing was made.
    expect([await Model.findById(id(A)).lean(), (await Model.findById(id(B)).lean() as any)[L.field], await Model.countDocuments({ orgId: w.A._id })]).toEqual([before, second[L.field], count])
  }, 30_000)

  it('another organisation\'s row holds nothing here, and a number the server gives is no name of a person\'s', async () => {
    const other = await createTestOrg({ slug: 'taken-b' } as any)
    await ProductCategory.create({ orgId: other._id, name: 'Чужда', isActive: false } as any)
    expect((await w.call('POST', '/warehouse/product-category', { name: 'Чужда' })).status).toBe(200)
    const key = (collection: string, keyValue: object) => Object.assign(new Error(`E11000 duplicate key error collection: lgr.${collection} index: x dup key: {}`), { code: 11000, keyValue })
    const orgId = w.A._id
    expect([
      isNameTaken(key('users', { orgId, username: 'x' })), isNameTaken(key('users', { orgId, operatorCode: '0001' })), isNameTaken(key('users', { orgId, identityId: orgId })),
      isNameTaken(key('stockmovements', { orgId, movementNumber: 'x' })), isNameTaken(key('users', { username: 'x' })), isNameTaken(new Error('x')), isNameTaken(null),
    ]).toEqual([true, false, false, false, false, false, false])
  })
})

describe('the way back of a deleted category', () => {
  it('made active again by the page\'s request: the day it was deleted goes, and the name is its own', async () => {
    const { json } = await w.call('POST', '/warehouse/product-category', { name: 'Връщане' }), path = `/warehouse/product-category/${id(json.productCategory)}`
    await w.call('DELETE', path)
    const deleted: any = await ProductCategory.findById(id(json.productCategory)).lean()
    // An edit of a deleted one leaves it deleted.
    await w.call('PUT', path, { name: 'Връщане', isActive: false })
    const edited: any = await ProductCategory.findById(id(json.productCategory)).lean()
    await w.call('PUT', path, { name: 'Връщане', isActive: true })
    const back: any = await ProductCategory.findById(id(json.productCategory)).lean()
    expect([deleted.isActive, !!deleted.deactivatedAt, edited.isActive, !!edited.deactivatedAt, back.isActive, back.deactivatedAt]).toEqual([false, true, false, true, true, undefined])
  })
})

describe('the other ways in', () => {
  const deletedCategory = async (name: string) => String((await ProductCategory.create({ orgId: w.A._id, name, isActive: false, deactivatedAt: new Date('2026-01-02') } as any))._id)

  it('a new article from a till or a document line, with the SKU of a deleted one: said in words, and nothing made', async () => {
    await createTestProduct(w.A._id, { name: 'Стар болт', sku: 'OLD-1', isActive: false } as any)
    const r = await w.call('POST', '/warehouse/product/quick', { name: 'Нов болт', sku: 'OLD-1' })
    expect([r.status, r.json.code, r.json.value, await Product.countDocuments({ orgId: w.A._id, name: 'Нов болт' })]).toEqual([409, 'name_taken_by_deleted', 'OLD-1', 0])
  })

  it('the Products import, with the name of a deleted category: no error, no second one, and it stays deleted', async () => {
    const category = await deletedCategory('Стара категория')
    const T = Object.fromEntries(IMPORT_LANGUAGES.map(l => [l, catalogueTranslator(JSON.parse(readFileSync(join(import.meta.dir, `../../../ui-shared/src/locales/${l}.json`), 'utf8')))]))
    const words = fileHeadings(T.bg, exportHeadings(T.bg, 'bg')) as Record<string, string>
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('S')
    ws.addRow([words.sku, words.name, words.category])
    ws.addRow(['T-BOLT', 'Bolt', 'Стара категория'])
    const form = new FormData()
    form.append('file', new File([new Uint8Array(await wb.xlsx.writeBuffer())], 'p.xlsx'))
    form.append('options', JSON.stringify({ headings: importHeadings(T), warehouseLabels: warehouseLabelsOf(T), dryRun: false, fields: ['category'] }))
    // #1832: the preview names it, before anything is applied.
    const look = new FormData()
    for (const [k, v] of form) look.append(k, k === 'options' ? JSON.stringify({ ...JSON.parse(String(v)), dryRun: true }) : v as any)
    const preview = await w.send('POST', '/warehouse/product/import', look)
    expect([preview.status, preview.json.deletedCategories, preview.json.newCategories]).toEqual([200, ['Стара категория'], []])
    const r = await w.send('POST', '/warehouse/product/import', form)
    const rows: any[] = await ProductCategory.find({ orgId: w.A._id, name: 'Стара категория' }).lean()
    expect([r.status, String((await Product.findById(id(w.product)).lean() as any).categoryId), rows.map(c => [String(c._id), c.isActive])]).toEqual([200, category, [[category, false]]])
  })

  it('a merging restore whose category has the name of one deleted here: refused and counted, and the one here stays as it is', async () => {
    const orgId = id(w.A), kept: any = await ProductCategory.create({ orgId, name: 'От архива' } as any)
    const outcome = await runBackupForOrg(orgId, '2026-09-10', { kind: 'full' })
    expect(outcome?.status).toBe('completed')
    const run: any = await BackupRun.findOne({ orgId, date: '2026-09-10' }).lean()
    await ProductCategory.deleteOne({ _id: kept._id })
    const here = await deletedCategory('От архива'), actor = { userId: id(w.user), email: 'admin@taken-a.test' }, source = { type: 'run', runId: String(run._id) } as any
    const inspection: any = await inspectBundle(orgId, source, actor)
    const done: any = await applyRestore(orgId, source, { mode: 'merge', inspectionId: String(inspection._id), actor })
    const rows: any[] = await ProductCategory.find({ orgId, name: 'От архива' }).lean()
    expect([JSON.stringify(done).includes('ProductCategory: 1 documents were refused by a unique index'), rows.map(c => [String(c._id), c.isActive])]).toEqual([true, [[here, false]]])
  }, 60_000)

  it('what was refused is in no trail', async () => {
    expect(await AuditLog.countDocuments({ orgId: w.A._id, entityName: 'Нов болт' })).toBe(0)
  })
})
