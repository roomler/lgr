import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import type { CapabilityId } from 'config/access'
import { config } from 'config'
import { BackgroundTask, DocFile, Product, Role, StockLevel, StockMovement, User } from 'db/models'
import { taskStore } from 'services/background/task.store'
import { forgetRole } from 'services/biz/access/live'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { uploadPath, useTempUploadDir } from '../helpers/upload-path'

/**
 * #1536: a role without `products.costs` is sent no cost of a stock document by any route, and what it sends back is
 * booked at the costs it was not shown, exactly as a role with costs books it. Never at 0.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const WORK: CapabilityId[] = ['movements.view', 'movements.create', 'products.view', 'stock-levels.lookup', 'doc-import.read', 'doc-import.extract', 'files.view', 'files.manage']
const AVG = 0.7731, PURCHASE = 0.6419, DELIVERY = 0.8523
/** The average, the purchase price, the delivery price, and the values made of them; the seconds of a timestamp are none. */
const COSTS = /0\.7731|0\.6419|0\.8523|(?<!\d\d:\d\d:|\d)(?:4\.64|7\.73|3\.41)|"cost"|unitCost|totalAmount|printedPrice|"percent"|Доставна цена/

let app: any, orgId: string, warehouseId: string, stub: ReturnType<typeof Bun.serve>
const serverUrl = config.ocr.serverUrl
const tokens: Record<string, string> = {}
const nuts: Record<string, string> = {}

const item = (description: string, quantity: number, prices: Record<string, number> = {}) =>
  ({ description, quantity, unit: 'бр', unit_price: DELIVERY, total: +(quantity * DELIVERY).toFixed(2), prices: { 'Цена': DELIVERY, ...prices } })
const draftOf = (number: string, line_items: any[]) => ({
  extraction: { document_number: number, issue_date: '2026-10-10', currency: 'EUR', supplier: {}, customer: {}, line_items },
  validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub',
})
const file = (number: string, line_items: any[]) => ({ fileId: `f-${number}`, filename: `stokrazp_${number}.pdf`, text: `СТОКОВА РАЗПИСКА ${number}`, draft: draftOf(number, line_items) })

async function call(method: string, path: string, who: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method, headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: res.status, json: await res.json() as any }
}
async function settled(door: string, who: string, started: { status: number; json: any }) {
  expect(started.status).toBe(200)
  for (let i = 0; i < 400; i++) {
    const { json } = await call('GET', `/${door}/task/${started.json.taskId}`, who)
    if (json.status === 'completed' && await BackgroundTask.exists({ _id: started.json.taskId, status: 'completed' })) return json.result
    if (json.status === 'failed') throw new Error(json.error)
    await Bun.sleep(20)
  }
  throw new Error('the job did not settle')
}
const analyze = async (who: string, items: any[], target = 'movement') =>
  settled('doc-import', who, await call('POST', '/doc-import/analyze', who, { target, items, context: { warehouseId } }))
/** As the dialog sends it: the document as it was answered. */
const commit = async (who: string, docs: any[], target = 'movement') => (await settled('doc-import', who, await call('POST', '/doc-import/commit', who, {
  target, items: docs.map(d => ({ fileId: d.fileId, mapped: d.mapped, ...(d.extraMovements ? { extraMovements: d.extraMovements } : {}), options: { adjustStock: true, createMissingProducts: true } })),
}))).results
const bookedLines = async (id: string) => ((await StockMovement.findById(id).lean()) as any)
/** The keeper's role changed, and read again at once. */
async function caps(change: Record<string, any>) {
  const role: any = await Role.findOneAndUpdate({ orgId, name: 'keeper' }, { ...change, $inc: { version: 1 } } as any)
  forgetRole(role._id)
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === '_id' || k === 'productId' ? undefined : x)))

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
  stub = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(draftOf('3000709200', [item('Гайка админ', 6), item('Нова шайба', 4)])) })
  config.ocr.serverUrl = `http://127.0.0.1:${stub.port}`
  const org = await createTestOrg({ slug: 'import-withheld-costs' } as any)
  orgId = String(org._id)
  warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  for (const who of ['admin', 'keeper']) {
    // One article for each, alike, so that what the two book can be compared.
    const p: any = await createTestProduct(org._id, {
      name: who === 'admin' ? 'Гайка админ' : 'Гайка склад', sku: `N-${who}`, purchasePrice: PURCHASE,
      priceTiers: [{ name: 'Доставна цена', percent: 0, finalPrice: DELIVERY }, { name: 'Цена 1', percent: 10, finalPrice: 0.99 }, { name: 'Цена 2', percent: 12, finalPrice: 1.11 }],
    } as any)
    nuts[who] = String(p._id)
    await StockLevel.create({ orgId, productId: p._id, warehouseId, quantity: 10, avgCost: AVG } as any)
  }
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  for (const who of ['admin', 'keeper']) {
    const person = await createTestUser(org._id, { role: who === 'admin' ? 'admin' : 'member', username: `iwc-${who}`, email: `${who}@iwc.test` } as any)
    if (who === 'keeper') {
      const role: any = await Role.create({ orgId, name: who, caps: WORK, isBuiltin: false, edited: true, version: 1 } as any)
      await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    }
    tokens[who] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
}, 120_000)
afterAll(async () => { config.ocr.serverUrl = serverUrl; stub.stop(true); await Bun.sleep(200); await teardownTestDB() })

const nameOf = (who: string) => (who === 'admin' ? 'Гайка админ' : 'Гайка склад')

describe('no route tells a role without costs a stock document\'s cost', () => {
  let docFileId: string
  beforeAll(async () => {
    docFileId = String((await DocFile.create({
      orgId, docType: 'goods_receipt', docNumber: 'stokrazp_3000709200', docDate: '2026-10-10', originalName: 'stokrazp_3000709200.pdf', currentPath: 'x.pdf', currentChecksum: 'x',
      mimeType: 'application/pdf', size: 1, uploadedBy: (await User.findOne({ username: 'iwc-admin' }).lean() as any)._id, extractedText: 'СТОКОВА РАЗПИСКА 3000709200', extractMethod: 'tesseract',
    } as any))._id)
  })
  const items = [file('3000709201', [item('Гайка админ', 6, { 'Цена 1': 1.23 }), item('Гайка админ', -4), item('Нова шайба', 4)])]
  const routes: Array<[string, (who: string) => Promise<any>]> = [
    ['POST /files/:id/analyze', async who => settled('files', who, await call('POST', `/files/${docFileId}/analyze`, who, {}))],
    ['POST /files/analyze-batch', async who => settled('files', who, await call('POST', '/files/analyze-batch', who, { docFileIds: [docFileId], force: true }))],
    ['POST /files/analysis', async who => (await call('POST', '/files/analysis', who, { docFileIds: [docFileId] })).json],
    ['GET /files/', async who => (await call('GET', '/files/', who)).json.docFiles.map((d: any) => d.analysis)],
    ['POST /doc-import/analyze', async who => analyze(who, items)],
  ]
  for (const [name, read] of routes) {
    it(name, async () => {
      expect(JSON.stringify(await read('admin'))).toMatch(/0\.7731|0\.8523/)
      const sent = JSON.stringify(await read('keeper'))
      expect(sent).toContain('Нова шайба')
      expect(sent.match(COSTS)).toBeNull()
    })
  }

  it('GET /files/ leaves out the costs of a second movement and of a price list', async () => {
    const line = { productId: nuts.admin, productName: 'Гайка админ', quantity: 4, unitCost: AVG, printedPrice: DELIVERY, sourceText: 'Гайка админ', priceTiers: [{ name: 'Доставна цена', finalPrice: DELIVERY, percent: 32.8 }, { name: 'Цена 1', finalPrice: 1.23, percent: 91.6 }] }
    await DocFile.updateOne({ _id: docFileId }, { $set: { 'analysis.extraMovements': [{ type: 'adjustment', lines: [line], totalAmount: 3.41 }], 'analysis.priceOnly': [line] } } as any)
    const [analysis] = (await call('GET', '/files/', 'keeper')).json.docFiles.map((d: any) => d.analysis)
    expect(analysis.extraMovements[0].lines[0].quantity).toBe(4)
    expect(JSON.stringify(analysis).match(COSTS)).toBeNull()
  })

  it('a job is told by who reads it: the same one, to its starter, before and after the role loses the costs', async () => {
    const started = await call('POST', '/doc-import/analyze', 'keeper', { target: 'movement', items, context: { warehouseId } })
    await caps({ $addToSet: { caps: 'products.costs' } })
    const shown = JSON.stringify(await settled('doc-import', 'keeper', started))
    await caps({ $pull: { caps: 'products.costs' } })
    expect(shown).toContain('0.7731')
    expect(JSON.stringify(await settled('doc-import', 'keeper', started)).match(COSTS)).toBeNull()
  })

  it('#1602: what an import says of a cost far from the average, and the costs a person takes, by the role of who asks', async () => {
    const p: any = await createTestProduct(orgId as any, { name: 'Скок', sku: 'JUMP' } as any)
    await StockLevel.create({ orgId, productId: p._id, warehouseId, quantity: 10, avgCost: 0.1 } as any)
    const send = async (who: string, number: string, line: any) => {
      const [d] = (await analyze(who, [file(number, [line])])).results
      return call('POST', '/doc-import/commit', who, { target: 'movement', items: [{ fileId: d.fileId, mapped: d.mapped, options: { adjustStock: true, takeStatedCosts: true } }] })
    }
    await caps({ $addToSet: { caps: 'products.costs' } })
    const started = await send('keeper', '3000709291', item('Скок', 10))
    expect((await settled('doc-import', 'keeper', started)).results[0].warnings).toEqual(['"Скок": booked at 0.8523, far from the average cost of 0.1 it had'])
    await caps({ $pull: { caps: 'products.costs' } })
    expect((await settled('doc-import', 'keeper', started)).results[0].warnings).toEqual(['"Скок": booked at a cost far from the article\'s average cost'])
    // Price × quantity is not the value: only a role that sees costs takes such a cost.
    const misread = { ...item('Скок', 10), total: 90 }
    const average = async () => (await StockLevel.findOne({ orgId, productId: p._id }).lean() as any).avgCost
    const before = await average()
    expect((await settled('doc-import', 'keeper', await send('keeper', '3000709292', misread))).results[0]).toMatchObject({ ok: true })
    expect(await average()).toBeCloseTo(before, 4)
    expect((await settled('doc-import', 'admin', await send('admin', '3000709293', misread))).results[0]).toMatchObject({ ok: true })
    expect(await average()).toBeCloseTo((30 * before + 90) / 40, 4)
  })

  it('the comparison of a snapshot, which prints the delivery price, takes the costs', async () => {
    expect((await call('POST', `/files/${docFileId}/compare`, 'keeper')).json).toMatchObject({ code: 'capability_required', capabilities: ['products.costs'] })
  })
})

describe('what the dialog sends back is booked at the costs it left out', () => {
  /** Analyzed and committed by `who`; what was booked, without the ids. */
  async function roundTrip(who: string, number: string, live = true) {
    const { results } = await analyze(who, [file(number, [item(nameOf(who), 6, { 'Цена 1': 1.23, 'Прод. цена': 1.5 }), item(nameOf(who), -4), item(`Нова ${who}`, 4, { 'Цена 2': 1.8 })])])
    if (!live) taskStore.clear() // A restart: only the row is left.
    const [r] = await commit(who, results)
    expect({ ok: r.ok, movements: r.ids?.length }).toEqual({ ok: true, movements: 2 })
    const movements = await Promise.all(r.ids.map(bookedLines))
    const [level]: any[] = await StockLevel.find({ orgId, productId: nuts[who] }).lean()
    const made: any = await Product.findOne({ orgId, name: `Нова ${who}` }).lean()
    const known: any = await Product.findById(nuts[who]).lean()
    return plain({
      movements: movements.map(m => ({ type: m.type, totalAmount: m.totalAmount, lines: m.lines.map((l: any) => ({ quantity: l.quantity, unitCost: l.unitCost, totalCost: l.totalCost, productUpdate: l.productUpdate, priceTiers: l.priceTiers })) })),
      avgCost: level.avgCost, quantity: level.quantity,
      made: { purchasePrice: made.purchasePrice, sellingPrice: made.sellingPrice, tiers: made.priceTiers },
      known: { purchasePrice: known.purchasePrice, sellingPrice: known.sellingPrice, tiers: known.priceTiers },
    })
  }

  it('a receipt with a returned line and a new article: the same for a role with costs and one without', async () => {
    const full = await roundTrip('admin', '3000709211')
    const without = await roundTrip('keeper', '3000709212')
    expect(full.movements[0].lines.map((l: any) => l.unitCost)).toEqual([DELIVERY, DELIVERY])
    expect(without).toEqual(full)
    expect(without.avgCost).toBeCloseTo((10 * AVG + 6 * DELIVERY) / 16, 4)
  })

  it('and after the server restarted', async () => {
    expect((await roundTrip('keeper', '3000709213', false)).movements[0].lines[0].unitCost).toBe(DELIVERY)
  })

  it('a line pointed at an article by hand takes the price of the document, as it does for a role with costs', async () => {
    for (const who of ['admin', 'keeper']) {
      const { results } = await analyze(who, [file(who === 'admin' ? '3000709221' : '3000709222', [item(`Без име ${who}`, 4)])])
      results[0].mapped.lines[0].productId = nuts[who]
      const [r] = await commit(who, results)
      expect({ who, unitCost: (await bookedLines(r.id)).lines[0].unitCost }).toEqual({ who, unitCost: DELIVERY })
    }
  })

  it('without the analysis the article\'s own average is taken, and an unknown cost is refused by name, never 0', async () => {
    const { results } = await analyze('keeper', [file('3000709231', [item('Гайка склад', 6)]), file('3000709232', [item('Гайка склад', 6), item('Никъде', 4)])])
    taskStore.clear()
    await BackgroundTask.deleteMany({ orgId, type: 'doc-import-analyze' })
    const before = await StockMovement.countDocuments({ orgId })
    const average = (await StockLevel.findOne({ orgId, productId: nuts.keeper }).lean() as any).avgCost
    const [known, unknown] = await commit('keeper', results)
    expect((await bookedLines(known.id)).lines[0].unitCost).toBe(average)
    expect(unknown).toMatchObject({ ok: false, code: 'cost_unknown', refused: 'no_cost', reference: 'stokrazp_3000709232' })
    expect(await StockMovement.countDocuments({ orgId })).toBe(before + 1)
    expect(await Product.exists({ orgId, name: 'Никъде' })).toBeNull()
  })

  it('#1556: goods that go out at a cost nobody knows are booked at 0, also of an article the document creates', async () => {
    const free = async (name: string) => String((await createTestProduct(orgId as any, { name, sku: name, purchasePrice: 0 } as any) as any)._id)
    const [out, back] = [await free('Без цена изход'), await free('Без цена вход')]
    const note = { ...file('3000709233', [item('Без цена изход', 3), item('Никой', 2)]), filename: 'sklrazp_3000709233.pdf', text: 'СКЛАДОВА РАЗПИСКА 3000709233' }
    const { results } = await analyze('keeper', [note, file('3000709234', [item('Гайка склад', 1), item('Без цена изход', -2)]), file('3000709235', [item('Без цена вход', 2)])])
    expect(results[0].mapped).toMatchObject({ type: 'transfer', fromWarehouseId: warehouseId })
    taskStore.clear()
    await BackgroundTask.deleteMany({ orgId, type: 'doc-import-analyze' })
    const [transfer, returned, arrives] = await commit('keeper', results)
    expect([transfer.error, transfer.ok]).toEqual(['1 new product(s) created', true])
    expect((await bookedLines(transfer.id)).lines.map((l: any) => [l.quantity, l.unitCost])).toEqual([[3, 0], [2, 0]])
    expect(returned.ok).toBe(true)
    expect((await bookedLines(returned.ids[1])).lines.map((l: any) => [String(l.productId), l.unitCost])).toEqual([[out, 0]])
    // What comes in is still refused, by name.
    expect(arrives).toMatchObject({ ok: false, code: 'cost_unknown', reference: 'stokrazp_3000709235' })
    expect(await StockMovement.countDocuments({ orgId, 'lines.productId': back })).toBe(0)
  })

  it('another person\'s analysis fills nothing', async () => {
    const { results } = await analyze('admin', [file('3000709241', [item('Чужда', 4)])])
    delete results[0].mapped.lines[0].unitCost
    expect((await commit('keeper', results))[0]).toMatchObject({ ok: false, code: 'cost_unknown' })
  })

  it('a day of till takings in the layout of a stock export keeps its prices and total', async () => {
    const parsed = { storeOperations: { books: 'sale', operation: 'Продажби', rows: [{ name: 'Гайка склад', unit: 'бр', qty: 2, price: 3, total: 6 }], periodStart: '2026-10-11', warehouse: 'Main' } }
    const read = async (who: string) => (await analyze(who, [{ fileId: 'f-till', filename: 'storeOperations_20261011.xlsx', parsed }], 'cash_sale')).results[0]
    const till = ['sales-docs.create', 'sales-docs.import', 'sales-docs.view']
    await caps({ $addToSet: { caps: { $each: till } } })
    const [full, without] = [await read('admin'), await read('keeper')]
    await caps({ $pull: { caps: { $in: till } } })
    expect(full.mapped.total).toBeGreaterThan(0)
    expect({ ...without.mapped, tags: [] }).toEqual({ ...full.mapped, tags: [] }) // A tag names the job.
  })
})

describe('#1593: Files, reconcile', () => {
  let restoreUploads: () => void
  beforeAll(() => { restoreUploads = useTempUploadDir() })
  afterAll(() => restoreUploads())

  /** A stored „Доставки" export; a row is [name, quantity, price, value]. */
  async function stored(name: string, rows: Array<[string, number, number, number]>) {
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Sheet1')
    ;['', 'Склад: Main', 'Период: 24.07.2026 - 24.07.2026', 'Операция: Доставки'].forEach((v, i) => { ws.getRow(i + 1).getCell(1).value = v })
    ;['Име', 'Мярка', 'Количество', 'Цена', 'Стойност'].forEach((h, i) => { ws.getRow(9).getCell(i + 1).value = h })
    rows.forEach(([n, ...figures], i) => { [n, 'БР', ...figures].forEach((v, c) => { ws.getRow(10 + i).getCell(c + 1).value = v }) })
    const path = uploadPath(orgId, `${name}.xlsx`)
    await Bun.write(path, Buffer.from(await wb.xlsx.writeBuffer()))
    return String((await DocFile.create({
      orgId, docType: 'store_operations', docNumber: name, docDate: '2026-07-24', originalName: `storeOperations_${name}.xlsx`, currentPath: path, currentChecksum: name,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 1, uploadedBy: (await User.findOne({ username: 'iwc-admin' }).lean() as any)._id,
    } as any))._id)
  }
  const reconcile = async (who: string, id: string, query = '') => settled('files', who, await call('POST', `/files/${id}/reconcile${query}`, who))
  const article = async (name: string) => String((await createTestProduct(orgId as any, { name, sku: name, purchasePrice: 0 } as any) as any)._id)

  for (const [what, row, key] of [['nobody states', [2, 0, 0], 'only a role that sees costs'], ['is said to be 0', [2, 0.9, 0], 'only a role that sees costs']] as const) {
    it(`goods whose cost ${what} are refused to a role without costs before anything is booked, and booked by one with costs`, async () => {
      const [known, open] = [`Със цена ${what}`, `Без цена ${what}`]
      const ids = [await article(known), await article(open)]
      const id = await stored(`20260724_${what.length}`, [[known, 4, 1.5, 6], [open, ...row]])
      const before = await StockMovement.countDocuments({ orgId })
      const preview = await reconcile('keeper', id)
      expect(preview.refused).toBeUndefined()
      expect(preview.deltas).toHaveLength(2)
      expect(preview.warnings.join()).toContain(key)
      for (const query of ['?execute=true', '?execute=true&force=true']) {
        const r = await reconcile('keeper', id, query)
        expect(r).toMatchObject({ executed: false, code: 'cost_unknown', refused: 'no_cost' })
        expect(r.reference).toBe(`20260724_${what.length}`)
        expect({ deltas: r.deltas, warnings: r.warnings }).toEqual({ deltas: preview.deltas, warnings: preview.warnings })
      }
      expect(await StockMovement.countDocuments({ orgId })).toBe(before)
      expect(await StockLevel.countDocuments({ orgId, productId: { $in: ids } })).toBe(0)
      expect((await DocFile.findById(id).lean() as any).status).not.toBe('committed')
      const booked = await reconcile('admin', id, '?execute=true')
      expect(booked).toMatchObject({ executed: true, verified: true })
      expect(booked.refused).toBeUndefined()
      const m: any = await StockMovement.findOne({ orgId, movementNumber: booked.bookedNow[0] }).lean()
      expect(m.lines.map((l: any) => [String(l.productId), l.unitCost])).toEqual([[ids[0], 1.5], [ids[1], 0]])
    })
  }

  it('goods of one article on a paid and on a free line are refused as the free line alone is; a role with costs books their average', async () => {
    const pid = await article('Платен и даром')
    const id = await stored('20260724_paidfree', [['Платен и даром', 4, 1.5, 6], ['Платен и даром', 2, 0.9, 0]])
    expect(await reconcile('keeper', id, '?execute=true')).toMatchObject({ executed: false, code: 'cost_unknown', refused: 'no_cost' })
    expect(await StockLevel.countDocuments({ orgId, productId: pid })).toBe(0)
    expect(await reconcile('admin', id, '?execute=true')).toMatchObject({ executed: true, verified: true })
    expect((await StockLevel.findOne({ orgId, productId: pid }).lean() as any)).toMatchObject({ quantity: 6, avgCost: 1 })
  })

  it('a document whose reading finds no number is named by the one it is filed under', async () => {
    await article('БЕЗ НОМЕР')
    const row = (...cells: Array<[number, string]>) => cells.reduce((out, [at, t]) => out.padEnd(at, ' ') + t, '')
    const doc: any = await DocFile.create({
      orgId, docType: 'goods_receipt', docNumber: '3000711777', docDate: '2026-07-24', originalName: 'scan', currentPath: 'x', currentChecksum: 'scan', mimeType: 'application/pdf', size: 1, extractMethod: 'native',
      uploadedBy: (await User.findOne({ username: 'iwc-admin' }).lean() as any)._id,
      extractedText: [
        row([52, 'СТОКОВА РАЗПИСКА']), row([100, '24.07.2026']),
        row([0, 'N'], [23, 'Име'], [47, 'Мяр'], [54, 'Кол'], [64, 'Цена'], [84, 'Стойност']),
        row([0, '1'], [5, 'БЕЗ НОМЕР'], [47, 'БР'], [54, '2'], [64, '0.00'], [84, '0.00']),
        row([0, 'Словом: тест'], [60, 'Данъчна основа'], [84, '0.00']),
      ].join('\n'),
    } as any)
    expect(await reconcile('keeper', String(doc._id), '?execute=true')).toMatchObject({ executed: false, refused: 'no_cost', reference: '3000711777' })
  })

  it('a role without costs books what has a cost, and what goes out at none', async () => {
    const ids = [await article('Идва със цена'), await article('Излиза без цена')]
    const id = await stored('20260724_9', [['Идва със цена', 4, 1.5, 6], ['Излиза без цена', -2, 0, 0]])
    const r = await reconcile('keeper', id, '?execute=true')
    expect(r).toMatchObject({ executed: true, verified: true })
    const lines = (await StockMovement.find({ orgId, movementNumber: { $in: r.bookedNow } }).sort({ movementNumber: 1 }).lean() as any[]).flatMap(m => m.lines.map((l: any) => [m.type, String(l.productId), l.quantity, l.unitCost]))
    expect(lines).toEqual([['receipt', ids[0], 4, 1.5], ['adjustment', ids[1], 2, 0]])
  })
})

describe('the movement form, which saves an imported document\'s lines itself', () => {
  const body = (lines: any[]) => ({ type: 'receipt', date: '2026-10-12', toWarehouseId: warehouseId, lines, totalAmount: 0 })
  it('a line sent without a cost is saved at the analysis\'s, on both routes, and a draft keeps its own', async () => {
    const { results } = await analyze('keeper', [file('3000709251', [item('Гайка склад', 6), item('Ръчна', 4)])])
    const lines = results[0].mapped.lines.map((l: any) => ({ productId: nuts.keeper, quantity: l.quantity, totalCost: 0, importedFrom: { fileId: results[0].fileId, sourceText: l.sourceText } }))
    for (const path of ['/warehouse/movement', '/warehouse/movement/with-update']) {
      const { status, json } = await call('POST', path, 'keeper', body(lines))
      expect({ path, status }).toEqual({ path, status: 200 })
      const id = json.stockMovement._id ?? json.stockMovement.id
      const saved = await bookedLines(id)
      expect(saved.lines.map((l: any) => l.unitCost)).toEqual([DELIVERY, DELIVERY])
      expect(saved.totalAmount).toBeCloseTo(10 * DELIVERY, 1)
      expect(saved.lines[0].importedFrom).toBeUndefined()
      const edit = await call('PUT', `/warehouse/movement/${id}`, 'keeper', { lines: [{ productId: nuts.keeper, quantity: 7, totalCost: 0 }], totalAmount: 0 })
      expect(edit.status).toBe(200)
      expect((await bookedLines(id)).lines[0]).toMatchObject({ quantity: 7, unitCost: DELIVERY })
    }
  })
})
