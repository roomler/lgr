import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import ExcelJS from 'exceljs'
import { DocFile, Product, StockLevel, StockMovement } from 'db/models'
import { analyzeDocuments } from 'services/biz/doc-import/analyze'
import { mapInvoiceExtraction } from 'services/biz/doc-import/map-invoice'
import { mapMovementExtraction, mapStoreOperations } from 'services/biz/doc-import/map-movement'
import { draftFromLayoutText } from 'services/biz/doc-import/parse-table'
import { parseStoreOperations } from 'services/biz/doc-import/xlsx'
import { analyzeDocFile, commitDocFile } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { createInvoiceStockMovement } from 'services/biz/invoicing.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { uploadPath, useTempUploadDir } from '../helpers/upload-path'

/**
 * #1571: what a line COST, for an article the document creates and for one it finds without an average: the value over the
 * quantity, without VAT and after the discounts, in the org's currency. What is not certain is marked.
 */
let restoreUploads: () => void
beforeAll(async () => { await setupTestDB(); restoreUploads = useTempUploadDir() }, 60_000)
afterAll(async () => { restoreUploads(); await teardownTestDB() })
afterEach(async () => { await clearCollections() })

type Line = { quantity: number; price?: number; value?: number | null; rate?: number }
const VERIFY = (w: string) => w.includes('VERIFY before committing')

async function shop() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  const known = async (name: string, purchasePrice = 0, avgCost?: number) => {
    const p: any = await createTestProduct(org._id, { name, sku: name, purchasePrice } as any)
    if (avgCost !== undefined) await createTestStockLevel(org._id, p._id, warehouseId as any, { quantity: 10, avgCost } as any)
    return String(p._id)
  }
  return { org, orgId, warehouseId, known }
}
const extraction = (lines: Array<Line & { name: string }>, over: Record<string, unknown> = {}): any => ({
  document_number: '3000711000', issue_date: '2026-12-10', currency: 'EUR', supplier: {}, customer: {},
  line_items: lines.map(l => ({ description: l.name, quantity: l.quantity, unit: 'бр', ...(l.price === undefined ? { prices: {} } : { unit_price: l.price, prices: { 'Цена': l.price } }), ...(l.value === undefined ? {} : { total: l.value }), ...(l.rate === undefined ? {} : { vat_rate: l.rate }) })),
  ...over,
})
/** One document with the same line twice: of an article it creates and of one it finds. */
async function both(line: Line, over: Record<string, unknown> = {}, text = '') {
  const s = await shop()
  await s.known('Известен')
  const r = await mapMovementExtraction(s.orgId, extraction([{ name: 'Непознат', ...line }, { name: 'Известен', ...line }], over), 'goods_receipt', { warehouseId: s.warehouseId, text })
  return { costs: r.movements[0]!.lines.map(l => l.unitCost), created: r.perLine[0]!.candidateNew?.cost, marked: r.warnings.filter(VERIFY), warnings: r.warnings }
}

describe('what a line cost', () => {
  const table: Array<[string, Line, number, boolean]> = [
    ['less 25 %, the price before it', { quantity: 10, price: 2, value: 15 }, 1.5, true],
    ['a price for a hundred', { quantity: 500, price: 12, value: 60 }, 0.12, true],
    ['a price with VAT', { quantity: 10, price: 2.4, value: 20 }, 2, true],
    ['a price misread', { quantity: 10, price: 200, value: 20 }, 2, true],
    ['a price rounded to a cent', { quantity: 1000, price: 0.01, value: 7.7 }, 0.0077, false],
    ['a plain line', { quantity: 3, price: 0.6, value: 1.8 }, 0.6, false],
    ['a plain line whose value is rounded', { quantity: 3, price: 0.3333, value: 1 }, 0.3333, false],
    ['a price and no value', { quantity: 3, price: 0.6 }, 0.6, false],
    ['a value and no price', { quantity: 4, value: 3 }, 0.75, false],
    ['a price some cents off its value', { quantity: 10, price: 1, value: 10.05 }, 1.005, false],
    ['a price so small that the value is rounded to 0', { quantity: 1, price: 0.004, value: 0 }, 0.004, false],
  ]
  for (const [name, line, cost, marked] of table) {
    it(name, async () => {
      const r = await both(line)
      expect(r.costs).toEqual([cost, cost])
      expect(r.created).toBe(cost)
      expect(r.marked).toHaveLength(marked ? 2 : 0)
    })
  }

  it('the discount on the whole document, and values with VAT, by its totals', async () => {
    const discounted = await both({ quantity: 10, price: 2, value: 20 }, { net_total: 36, vat_total: 7.2, gross_total: 43.2 }, 'Сума: 40.00\nОтстъпка: 4.00\nДанъчна основа: 36.00')
    expect(discounted.costs).toEqual([1.8, 1.8])
    const withVat = await both({ quantity: 10, price: 2.4, value: 24 }, { net_total: 40, vat_total: 8, gross_total: 48 })
    expect(withVat.costs).toEqual([2, 2])
    // An advance is no discount.
    const advance = await both({ quantity: 10, price: 2, value: 20 }, { net_total: 30, vat_total: 6, gross_total: 36 }, 'Сума: 40.00\nПриспаднат аванс: 10.00\nДанъчна основа: 30.00')
    expect(advance.costs).toEqual([2, 2])
  })

  it('values with VAT where the document prints no net: the net is its total less its VAT', async () => {
    const r = await both({ quantity: 10, price: 2.4, value: 24 }, { vat_total: 8, gross_total: 48 })
    expect([r.costs, r.marked]).toEqual([[2, 2], []])
    const plain = await both({ quantity: 10, price: 2, value: 20 }, { vat_total: 8, gross_total: 48 })
    expect([plain.costs, plain.marked]).toEqual([[2, 2], []])
  })
  it('a line without a value beside lines with VAT: its price is with VAT too', async () => {
    const s = await shop()
    const lines = [{ name: 'А', quantity: 10, price: 2.4, value: 24 }, { name: 'Б', quantity: 10, price: 2.4 }]
    const cost = async (over: any, of = lines) => (await mapMovementExtraction(s.orgId, extraction(of, over), 'goods_receipt', { warehouseId: s.warehouseId })).movements[0]!.lines.map(l => l.unitCost)
    expect(await cost({ net_total: 40, vat_total: 8, gross_total: 48 })).toEqual([2, 2])
    expect(await cost({ net_total: 48, vat_total: 9.6, gross_total: 57.6 })).toEqual([2.4, 2.4])
  })
  it('only the total with VAT: one mark, where the lines add up to it and a cost is taken from them', async () => {
    const r = await both({ quantity: 10, price: 2.4, value: 24 }, { gross_total: 48 })
    expect([r.costs, r.marked]).toEqual([[2.4, 2.4], ['it is not certain that the document\'s prices are without VAT — VERIFY before committing']])
    expect((await both({ quantity: 10, price: 2, value: 20 }, { gross_total: 48 })).marked).toEqual([])
    expect((await both({ quantity: 10, price: 2, value: 20 }, { vat_total: 0, gross_total: 40 })).marked).toEqual([])
    const s = await shop(); await s.known('Среден', 0, 0.4)
    const known = await mapMovementExtraction(s.orgId, extraction([{ name: 'Среден', quantity: 10, price: 2.4, value: 24 }], { gross_total: 24 }), 'goods_receipt', { warehouseId: s.warehouseId })
    // An average it is not certain of is left, and the line says so (#1602).
    expect(known.movements[0]!.lines[0]).toMatchObject({ unitCost: 0.4, statedCost: 2.4 })
    expect(known.warnings).toEqual(['"Среден": it is not certain that the document\'s cost of 2.4 is without VAT — the average cost of 0.4 is kept'])
  })
  it('two VAT rates: each line by its own; where no rate gives the net and none is printed, a mark', async () => {
    const s = await shop()
    const lines = [{ name: 'А', quantity: 10, price: 2.4, value: 24, rate: 20 }, { name: 'Б', quantity: 10, price: 1.09, value: 10.9, rate: 9 }]
    const map = (of: any[], over: any) => mapMovementExtraction(s.orgId, extraction(of, over), 'goods_receipt', { warehouseId: s.warehouseId })
    for (const over of [{ net_total: 30, vat_total: 4.9, gross_total: 34.9 }, { vat_total: 4.9, gross_total: 34.9 }]) {
      const r = await map(lines, over)
      expect([r.movements[0]!.lines.map(l => l.unitCost), r.warnings.filter(VERIFY)]).toEqual([[2, 1], []])
    }
    expect((await map(lines.map(({ rate: _rate, ...l }) => l), { vat_total: 4.9, gross_total: 34.9 })).warnings.filter(VERIFY)).toHaveLength(1)
    // Goods that go back on the same note: the sum is of signed values.
    const back = await map([{ ...lines[0]!, quantity: 20, value: 48 }, { ...lines[1]!, quantity: -10, value: -10.9 }], { net_total: 30, vat_total: 7.1, gross_total: 37.1 })
    expect(back.movements[0]!.lines[0]!.unitCost).toBe(2)
  })

  it('a „ТО" column and no value column: the price less its discount', async () => {
    const text = [
      'No                    Име                    Мяр         Кол       Цена        ТО',
      '1      ТЕСТ БОЛТ                             БР             10     2.000        25',
      '',
      'Словом: тест                                                       Данъчна основа                      15.00',
    ].join('\n')
    const [line] = draftFromLayoutText(text, 'goods_receipt')!.extraction.line_items!
    expect([line!.quantity, line!.unit_price, line!.total]).toEqual([10, 1.5, 15])
  })

  it('a layout with a „ТО" column: the value, not the price before the discount', async () => {
    const row = (...cells: Array<[number, string]>) => cells.reduce((out, [at, t]) => out.padEnd(at, ' ') + t, '')
    const text = [
      row([52, 'СТОКОВА РАЗПИСКА'], [90, 'Номер:']), row([100, '3000711001']), row([100, '10.12.2026']),
      row([0, 'N'], [23, 'Име'], [47, 'Мяр'], [54, 'Кол'], [64, 'Цена'], [74, 'ТО'], [84, 'Стойност']),
      row([0, '1'], [5, 'ТЕСТ БОЛТ'], [47, 'БР'], [54, '1'], [64, '10.86'], [74, '4.88'], [84, '10.33']),
      row([0, 'Словом: тест'], [60, 'Данъчна основа'], [84, '10.33']),
    ].join('\n')
    const draft = draftFromLayoutText(text, 'goods_receipt')
    expect(draft?.extraction.line_items).toHaveLength(1)
    const s = await shop()
    const [d]: any[] = await analyzeDocuments(s.orgId, 'movement', [{ fileId: 'f', filename: 'stokrazp_3000711001.pdf', text, draft: draft! } as any], { warehouseId: s.warehouseId })
    expect(d.mapped.lines.map((l: any) => l.unitCost)).toEqual([10.33])
    expect(d.diagnostics.warnings.filter(VERIFY)).toEqual([])
  })
})

describe('the currency of the document', () => {
  const line = { quantity: 10, price: 1.95583, value: 19.5583 }
  it('leva by the fixed rate, its prices for sale too', async () => {
    const r = await both(line, { currency: 'BGN', issue_date: '2025-12-31' }, 'Всичко 39.12 лв.')
    expect([r.costs, r.marked]).toEqual([[1, 1], []])
    // Beside the euro it is not certain which of the two the lines are in.
    const shown = await both(line, { currency: 'BGN', issue_date: '2025-12-10' }, 'Всичко 39.12 лв. (20.00 €)')
    expect([shown.costs, shown.marked.length]).toEqual([[1, 1], 2])
    const s = await shop(); await s.known('Известен')
    const prices = { 'Цена': 1.95583, 'Прод. цена': 3.91166, 'Цена 1': 5.86749 }
    const sold = await mapMovementExtraction(s.orgId, extraction([], { currency: 'BGN', issue_date: '2025-12-10', line_items: ['Непознат', 'Известен'].map(description => ({ description, quantity: 10, unit: 'бр', total: 19.5583, prices })) }), 'goods_receipt', { warehouseId: s.warehouseId, text: '39.12 лв.' })
    expect(sold.perLine[0]!.candidateNew).toMatchObject({ cost: 1, selling: 2, tiers: { 'Цена 1': 3 } })
    expect(sold.movements[0]!.lines[1]!.productUpdate).toEqual({ sellingPrice: 2 })
    expect(sold.movements[0]!.lines[1]!.priceTiers!.find(t => t.name === 'Цена 1')!.finalPrice).toBe(3)
    expect((await both(line, { currency: null, issue_date: '2025-12-10' }, 'Всичко 39.12 лв.')).costs).toEqual([1, 1])
  })
  it('from the changeover on nothing is turned from leva: one that states them is marked', async () => {
    for (const [currency, text, issue_date] of [['BGN', 'Капитал 5000 лв.', '2026-12-10'], ['BGN', '24.00 € / 46.94 лв.', '2026-01-01'], [null, 'Капитал 5000 лв.', '2026-12-10'], ['BGN', '39.12 лв.', null], ['BGN', '', '2026-12-10']] as const) {
      const r = await both({ quantity: 10, price: 1, value: 10 }, { currency, issue_date }, text)
      expect([currency, text, r.costs, r.marked.length]).toEqual([currency, text, [1, 1], 2])
    }
    // Neither the euro nor the lev is printed: the reader's word for the page's language is nothing to ask about.
    for (const currency of ['BGN', null, 'EUR']) {
      const r = await both({ quantity: 10, price: 1, value: 10 }, { currency }, 'Всичко 20.00')
      expect([currency, r.costs, r.marked]).toEqual([currency, [1, 1], []])
    }
  })
  it('what brings its prices to the article is marked too: a line with an average, and a note of prices alone', async () => {
    const s = await shop(); await s.known('Среден', 0, 0.4)
    const note = (quantity: number, prices: Record<string, number>) => mapMovementExtraction(s.orgId, extraction([], { currency: 'BGN', line_items: [{ description: 'Среден', quantity, unit: 'бр', prices }] }), 'goods_receipt', { warehouseId: s.warehouseId, text: '20.00 лв.' })
    const priced = await note(10, { 'Цена': 1, 'Прод. цена': 2 })
    expect([priced.movements[0]!.lines[0]!.unitCost, priced.warnings.filter(VERIFY).length]).toEqual([0.4, 1])
    expect((await note(10, { 'Цена': 1 })).warnings.filter(VERIFY)).toEqual([])
    const alone = await note(0, { 'Цена': 1, 'Прод. цена': 2 })
    expect([alone.movements.length, alone.priceOnly!.length, alone.warnings.filter(VERIFY).length]).toEqual([0, 1, 1])
  })
  it('one that is not certain is marked, and the euro is not turned into leva by a word of the reader', async () => {
    const r = await both(line, { currency: 'BGN', issue_date: '2025-12-10' }, 'Всичко 39.12')
    expect([r.costs, r.marked.length]).toEqual([[1.95583, 1.95583], 2])
    const euro = await both(line, { currency: 'BGN' }, 'Всичко 39.12 €')
    expect([euro.costs, euro.marked]).toEqual([[1.95583, 1.95583], []])
  })
  it('another is marked, and the purchase price goes before it', async () => {
    const s = await shop()
    await s.known('Купен', 0.75)
    const r = await mapMovementExtraction(s.orgId, extraction([{ name: 'Купен', ...line }, { name: 'Непознат', ...line }], { currency: 'USD' }), 'goods_receipt', { warehouseId: s.warehouseId, text: 'USD' })
    expect(r.movements[0]!.lines.map(l => l.unitCost)).toEqual([0.75, 1.95583])
    expect(r.warnings.filter(w => VERIFY(w) && w.includes('USD'))).toHaveLength(2)
  })
})

describe('which cost an arrival is booked at', () => {
  it('the printed one before the average and the purchase price; one mark for two lines of one article', async () => {
    const s = await shop()
    await s.known('Среден', 0.5, 0.4); await s.known('Купен', 0.75); await s.known('Нищо')
    const r = await mapMovementExtraction(s.orgId, extraction([
      { name: 'Среден', quantity: 10, price: 2, value: 20 }, { name: 'Купен', quantity: 2, price: 0.9, value: 1.8 }, { name: 'Купен', quantity: 2 },
      { name: 'Нищо', quantity: 1 }, { name: 'Нищо', quantity: 2 },
    ]), 'goods_receipt', { warehouseId: s.warehouseId })
    expect(r.movements[0]!.lines.map(l => l.unitCost)).toEqual([2, 0.9, 0.75, 0, 0])
    expect(r.warnings.filter(VERIFY)).toHaveLength(1)
  })

  it('a value of 0: at 0 and marked, never at the purchase price in silence', async () => {
    const s = await shop()
    await s.known('Купен', 0.75)
    const r = await mapMovementExtraction(s.orgId, extraction([{ name: 'Купен', quantity: 5, price: 0.9, value: 0 }]), 'goods_receipt', { warehouseId: s.warehouseId })
    expect(r.movements[0]!.lines[0]).toMatchObject({ unitCost: 0, free: true })
    expect(r.warnings.filter(w => w.includes('prints a value of 0'))).toHaveLength(1)
  })

  it('a value of 0 and no price is no price; beside a price of 0 the line is free', async () => {
    const s = await shop()
    await s.known('Среден', 0.5, 0.4); await s.known('Купен', 0.75); await s.known('Нищо')
    const map = (price?: number) => mapMovementExtraction(s.orgId, extraction(['Среден', 'Купен', 'Нищо', 'Непознат'].map(name => ({ name, quantity: 5, value: 0, ...(price === undefined ? {} : { price }) }))), 'goods_receipt', { warehouseId: s.warehouseId })
    const none = await map()
    expect(none.movements[0]!.lines.map(l => [l.unitCost, !!l.free])).toEqual([[0.4, false], [0.75, false], [0, false], [0, false]])
    expect(none.warnings.filter(VERIFY).map(w => w.includes('neither the document nor the article'))).toEqual([true, true])
    const free = await map(0)
    expect(free.movements[0]!.lines.map(l => [l.unitCost, !!l.free])).toEqual([[0.4, false], [0, true], [0, true], [0, true]])
    expect(free.warnings.filter(VERIFY).every(w => w.includes('prints a value of 0'))).toBe(true)
  })

  it('what comes back with only a sale price takes it, marked, also where its value is 0', async () => {
    const s = await shop()
    await s.known('Купен', 1.5); await s.known('Нищо')
    for (const value of [-3, 0]) {
      const r = await mapMovementExtraction(s.orgId, extraction(['Купен', 'Нищо', 'Непознат'].map(name => ({ name, quantity: -2, price: 1.5, value }))), 'transfer_note', { warehouseId: s.warehouseId })
      const back = r.movements.find(m => m.toWarehouseId)!
      expect([value, back.lines.map(l => [l.unitCost, !!l.free]), r.perLine[2]!.candidateNew?.cost]).toEqual([value, [[1.5, false], [1.5, false], [1.5, false]], 1.5])
      expect(r.warnings.filter(VERIFY).map(w => [/^"([^"]+)"/.exec(w)?.[1], w.includes('only the price it was sold at')])).toEqual([['Нищо', true], ['Непознат', true]])
    }
  })

  it('what comes back over a note of goods that leave: the purchase price before the sale price', async () => {
    const s = await shop()
    await s.known('Купен', 0.75); await s.known('Нищо')
    for (const kind of ['transfer_note', 'issue_note'] as const) {
      const r = await mapMovementExtraction(s.orgId, extraction([{ name: 'Купен', quantity: -2, price: 1.5, value: -3 }, { name: 'Нищо', quantity: -2, price: 1.5, value: -3 }]), kind, { warehouseId: s.warehouseId })
      const back = r.movements.find(m => m.toWarehouseId)!
      expect([kind, back.lines.map(l => l.unitCost)]).toEqual([kind, [0.75, 1.5]])
    }
  })
})

/** The „Доставки" export; a row is [name, quantity, price, value]. */
async function book(rows: Array<[string, number, number, number]>, currency = ''): Promise<Buffer> {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Sheet1')
  ws.getRow(2).getCell(1).value = 'Склад: ОБЕКТИ:СКЛАД - 1'
  ws.getRow(3).getCell(1).value = 'Период: 24.07.2026 - 24.07.2026'
  ws.getRow(4).getCell(1).value = 'Операция: Доставки'
  if (currency) ws.getRow(5).getCell(1).value = `Валута: ${currency}`
  ;['Име', 'Мярка', 'Количество', 'Цена', 'Стойност'].forEach((h, i) => { ws.getRow(9).getCell(i + 1).value = h })
  rows.forEach(([name, qty, price, value], i) => [name, 'БР', qty, price, value].forEach((v, c) => { ws.getRow(10 + i).getCell(c + 1).value = v }))
  const total = ws.getRow(10 + rows.length); total.getCell(1).value = 'Всичко'; total.getCell(3).value = rows.reduce((s, r) => s + r[1], 0)
  return Buffer.from(await wb.xlsx.writeBuffer())
}

describe('a deliveries export', () => {
  it('its value and its currency; a line that does not agree is marked where its cost is taken', async () => {
    const s = await shop()
    await s.known('Купен', 0.75)
    const opts = { date: '2026-07-24', warehouseId: s.warehouseId }
    const r = await mapStoreOperations(s.orgId, await parseStoreOperations(await book([['Непознат', 10, 2, 15], ['Купен', 10, 2, 15]])), opts)
    expect(r.movements[0]!.lines.map(l => l.unitCost)).toEqual([1.5, 0.75])
    expect(r.warnings.filter(VERIFY)).toHaveLength(1)
    const inLeva = await parseStoreOperations(await book([['Непознат', 10, 1.95583, 19.5583]], 'Лева'))
    for (const [date, cost, marks] of [['2025-07-24', 1, 0], ['2026-07-24', 1.95583, 1]] as const) {
      const lev = await mapStoreOperations(s.orgId, inLeva, { ...opts, date })
      expect([date, lev.movements[0]!.lines[0]!.unitCost, lev.warnings.filter(VERIFY).length]).toEqual([date, cost, marks])
    }
    // An empty cell reads as 0: only a price beside it makes the value of 0 one.
    const empty = await mapStoreOperations(s.orgId, await parseStoreOperations(await book([['Купен', 2, 0, 0], ['Непознат', 2, 0.9, 0]])), opts)
    expect(empty.movements[0]!.lines.map(l => [l.unitCost, !!l.free])).toEqual([[0.75, false], [0, true]])
    expect(empty.warnings.filter(VERIFY)).toHaveLength(1)
  })

  it('what a reconcile brings in without an average costs what the document says, and not 0 in silence', async () => {
    const s = await shop()
    const user = await createTestUser(s.org._id)
    await s.known('Първи'); await s.known('Нов'); await s.known('Купен', 0.75); await s.known('Нищо'); await s.known('Дар', 0.75)
    const gone = await s.known('Махнат')
    const uid = String(user._id)
    const put = async (id: any, rows: any, version: number) => {
      const path = uploadPath(s.org._id, `lc-${version}.xlsx`); await Bun.write(path, await book(rows))
      await DocFile.updateOne({ _id: id }, { $set: { currentPath: path, version, analysis: null, status: 'uploaded' } })
    }
    const doc: any = await DocFile.create({ orgId: s.org._id, docType: 'store_operations', docNumber: '20260724_120000', docDate: '2026-07-24', originalName: 'storeOperations_20260724_120000.xlsx', currentPath: 'x', currentChecksum: 'c1', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 1, uploadedBy: user._id } as any)
    await put(doc._id, [['Първи', 5, 1, 5], ['Махнат', 5, 0, 0]], 1)
    await analyzeDocFile(s.orgId, uid, String(doc._id))
    expect((await commitDocFile(s.orgId, uid, String(doc._id))).ok).toBe(true)
    await Product.updateOne({ _id: gone }, { $set: { purchasePrice: 0.75 } })
    await put(doc._id, [['Първи', 7, 1, 7], ['Нов', 10, 2, 15], ['Купен', 2, 0, 0], ['Нищо', 1, 0, 0], ['Дар', 2, 0.9, 0]], 2)
    const preview = await reconcileDocFile(s.orgId, uid, String(doc._id))
    const r = await reconcileDocFile(s.orgId, uid, String(doc._id), { execute: true })
    expect(r.verified).toBe(true)
    const m: any = await StockMovement.findOne({ orgId: s.orgId, movementNumber: r.bookedNow![0] }).lean()
    expect(m.lines.map((l: any) => l.unitCost).sort()).toEqual([0, 0, 0.75, 1, 1.5])
    // The dialog's own sentences, so that a screen says them in the reader's language; and before it is booked too.
    const said = (r.warnings ?? []).map(w => [warningKey(w)?.key, warningKey(w)?.params.text])
    expect(said).toEqual([['value', 'Нов'], ['noCost', 'Нищо'], ['freeLine', 'Дар']])
    expect(preview.warnings).toEqual(r.warnings!)
    // Goods that go out leave at their average, which is 0 here, and nothing is asked of them.
    const out: any = await StockMovement.findOne({ orgId: s.orgId, movementNumber: r.bookedNow![1] }).lean()
    expect(out.lines.map((l: any) => [String(l.productId), l.unitCost])).toEqual([[gone, 0]])
  })
})

describe('a bill', () => {
  const EIK = '123456786'
  async function bill(lines: Array<Line & { name: string }>, over: Record<string, unknown>, text = '', known = true) {
    const org = await createTestOrg({ taxNumber: EIK } as any)
    if (known) for (const l of lines) await createTestProduct(org._id, { name: l.name, sku: l.name } as any)
    const ext = extraction(lines, { supplier: { name: 'ДОСТАВЧИК ООД', company_id: '999000214' }, customer: { name: 'НИЕ ООД', company_id: EIK }, ...over })
    const r = await mapInvoiceExtraction(String(org._id), { extraction: ext, validation: { status: 'valid', checks: [] }, model: 't', engine: 't' } as any, text)
    return { ...r, invoice: r.mapped }
  }
  it('values with VAT are taken without it, by the bill\'s totals', async () => {
    const vat = await bill([{ name: 'А', quantity: 10, price: 2.4, value: 24, rate: 20 }], { net_total: 20, vat_total: 4, gross_total: 24 })
    expect(vat.invoice.lines[0].unitPrice).toBe(2)
    const plain = await bill([{ name: 'А', quantity: 10, price: 2, value: 20, rate: 20 }], { net_total: 20, vat_total: 4, gross_total: 24 })
    expect([plain.invoice.lines[0].unitPrice, plain.invoice.exchangeRate]).toEqual([2, 1])
    const nine = await bill([{ name: 'А', quantity: 10, price: 1.09, value: 10.9, rate: 9 }], { net_total: 10, vat_total: 0.9, gross_total: 10.9 })
    expect(nine.invoice.lines[0].unitPrice).toBe(1)
  })
  it('a sale of ours keeps its lines as they are printed', async () => {
    const sale = { supplier: { name: 'НИЕ ООД', company_id: EIK }, customer: { name: 'КЛИЕНТ ООД', company_id: '999000214' } }
    const vat = await bill([{ name: 'А', quantity: 10, price: 2.4, value: 24, rate: 20 }], { ...sale, net_total: 20, vat_total: 4, gross_total: 24 })
    expect([vat.invoice.direction, vat.invoice.lines[0].unitPrice]).toEqual(['outgoing', 2.4])
    const advance = await bill([{ name: 'А', quantity: 10, price: 2, value: 20, rate: 20 }, { name: 'Б', quantity: 10, price: 2, value: 20, rate: 20 }], { ...sale, net_total: 26, vat_total: 5.2, gross_total: 31.2 }, 'Сума: 40.00\nОтстъпка: 4.00\nПриспаднат аванс: 10.00\nДанъчна основа: 26.00')
    expect(advance.invoice.lines.map((l: any) => l.unitPrice)).toEqual([2, 2])
  })
  it('a discount beside an advance is what the goods cost less, the advance is not', async () => {
    const r = await bill([{ name: 'А', quantity: 10, price: 2, value: 20, rate: 20 }, { name: 'Б', quantity: 10, price: 2, value: 20, rate: 20 }], { net_total: 26, vat_total: 5.2, gross_total: 31.2 }, 'Сума: 40.00\nОтстъпка: 4.00\nПриспаднат аванс: 10.00\nДанъчна основа: 26.00')
    expect(r.invoice.lines.map((l: any) => l.unitPrice)).toEqual([1.8, 1.8])
  })
  it('in euro and read as in leva: rate 1, and one mark for the bill, whatever its lines match', async () => {
    const lines = [{ name: 'А', quantity: 5, price: 2, value: 10, rate: 20 }, { name: 'Б', quantity: 5, price: 2, value: 10, rate: 20 }]
    for (const known of [false, true]) {
      const r = await bill(lines, { currency: 'BGN', net_total: 20, vat_total: 4, gross_total: 24 }, 'Всичко 24.00 € / 46.94 лв.', known)
      expect([known, r.invoice.exchangeRate, +(r.invoice.total * r.invoice.exchangeRate).toFixed(2), r.warnings.filter(VERIFY).map(w => warningKey(w)?.key)]).toEqual([known, 1, 24, ['currencyUnsureAll']])
    }
    const dollars = await bill(lines, { currency: 'USD', net_total: 20, vat_total: 4, gross_total: 24 }, 'USD', false)
    expect(dollars.warnings.filter(VERIFY).map(w => warningKey(w))).toEqual([{ key: 'foreignPrices', params: { currency: 'USD', base: 'EUR' } }])
  })
  it('in leva by the reader\'s word alone has no rate, and is marked', async () => {
    const over = { currency: 'BGN', issue_date: '2025-12-10', exchange_rate: 1.95583, net_total: 20, vat_total: 4, gross_total: 24 }, line = { name: 'А', quantity: 10, price: 2, value: 20, rate: 20 }
    const word = await bill([line], over, 'Всичко 24.00')
    expect([word.invoice.exchangeRate, word.warnings.filter(VERIFY).length]).toEqual([1, 1])
    const euro = await bill([line], over, 'Всичко 24.00 €')
    expect([euro.invoice.exchangeRate, euro.warnings.filter(VERIFY).length]).toEqual([1, 0])
  })
  it('in leva carries the fixed rate', async () => {
    const r = await bill([{ name: 'А', quantity: 10, price: 1.95583, value: 19.56, rate: 20 }], { currency: 'BGN', issue_date: '2025-12-10', net_total: 19.56, vat_total: 3.91, gross_total: 23.47 }, 'Всичко 23.47 лв.')
    expect(r.invoice.currency).toBe('BGN')
    expect(r.invoice.exchangeRate).toBeCloseTo(1 / 1.95583, 8)
  })

  for (const [name, currency, exchangeRate, cost] of [['in leva', 'BGN', 1 / 1.95583, 1], ['„in leva" beside the rate a document in euro prints', 'BGN', 1.95583, 1.95583], ['in euro', 'EUR', 1.95583, 1.95583], ['„in leva" at a rate of 1, as nobody converted it', 'BGN', 1, 1.95583], ['in dollars, by the bill\'s own rate', 'USD', 0.9, 1.760247]] as const) {
    it(`${name}: the stock is booked at ${cost}, the document's line stays as it is`, async () => {
      const s = await shop()
      const id = await s.known('А')
      const user = await createTestUser(s.org._id)
      const contact = await createTestContact(s.org._id)
      const invoice: any = await createTestInvoice(s.org._id, contact._id, { direction: 'incoming', invoiceNumber: 'B-1', currency, exchangeRate, lines: [{ productId: id, description: 'А', quantity: 10, unit: 'бр', unitPrice: 1.95583, discount: 0, taxRate: 20, taxAmount: 3.91, lineTotal: 19.56, warehouseId: s.warehouseId }] } as any)
      await createInvoiceStockMovement({ ...invoice.toObject(), orgId: s.orgId, _id: String(invoice._id), id: String(invoice._id) } as any, String(user._id))
      const m: any = await StockMovement.findOne({ orgId: s.orgId }).lean()
      expect(m.lines[0].unitCost).toBe(1.95583)
      expect((await StockLevel.findOne({ orgId: s.orgId, productId: id }).lean() as any).avgCost).toBeCloseTo(cost, 6)
    })
  }
})
