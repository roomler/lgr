import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import ExcelJS from 'exceljs'
import { BackgroundTask, DocFile, Journal, JournalEntry, Org, StockLevel, StockMovement } from 'db/models'
import { analyzeDocuments } from 'services/biz/doc-import/analyze'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { reviewFor } from 'services/biz/doc-import/cost-view'
import { parseSpreadsheet } from 'services/biz/doc-import/xlsx'
import { deleteDocFiles } from 'services/biz/files/doc-delete.service'
import { analyzeDocFile, analyzeDocFilesBatch, commitDocFile, commitDocFilesBatch } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { confirmMovement } from 'services/biz/warehouse.service'
import { postMovementValuation } from 'services/biz/postings/post-entries'
import { preselectedDocs, expandedDocs } from 'ui-shared/composables/useDocImport'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestAccount, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1602: an imported goods receipt moves the average cost of an article that has one, by what the document says the goods
 * cost, as a receipt entered by hand does; and a second copy, a removal and a new version leave the average where it belongs.
 */
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { await clearCollections() })

type Line = { name?: string; quantity: number; price?: number; value?: number | null }
let seq = 3000720000

async function shop(opts: { books?: boolean } = {}) {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  const uid = String((await createTestUser(org._id, { role: 'admin' } as any))._id)
  if (opts.books) {
    const [inv, cogs] = await Promise.all(['304', '702'].map(code => createTestAccount(org._id, { code, name: code } as any)))
    const journal = await Journal.create({ orgId, name: 'Sales', code: 'S1', type: 'sale' })
    await Org.updateOne({ _id: org._id }, { $set: { 'settings.accounting.defaultSaleJournalId': journal._id, 'settings.inventory.defaultInventoryAccountId': inv!._id, 'settings.inventory.defaultCOGSAccountId': cogs!._id, 'settings.inventory.autoPostJournalEntries': true } })
  }
  const ids: Record<string, string> = {}
  const article = async (name: string, avgCost?: number, quantity = 10, purchasePrice = 0) => {
    const p: any = await createTestProduct(org._id, { name, sku: name, purchasePrice } as any)
    ids[name] = String(p._id)
    if (avgCost !== undefined) await createTestStockLevel(org._id, p._id, warehouseId as any, { quantity, avgCost } as any)
    return String(p._id)
  }
  const level = async (name = 'Болт') => {
    const l: any = await StockLevel.findOne({ orgId, warehouseId, productId: ids[name] }).lean()
    return [l?.quantity, +Number(l?.avgCost).toFixed(4)]
  }
  /** What the ledger says of the inventory account: every posting owed, made. */
  const inventory = async () => {
    for (const m of await StockMovement.find({ orgId, status: 'completed' }).sort({ _id: 1 }).lean()) await postMovementValuation({ orgId, movementId: String(m._id) })
    const org2: any = await Org.findById(orgId).lean()
    const account = String(org2.settings.inventory.defaultInventoryAccountId)
    const entries: any[] = await JournalEntry.find({ orgId }).lean()
    return +entries.flatMap(e => e.lines).filter((l: any) => String(l.accountId) === account).reduce((s: number, l: any) => s + (l.debit || 0) - (l.credit || 0), 0).toFixed(2)
  }
  return { org, orgId, warehouseId, uid, article, level, inventory, ids }
}
type Shop = Awaited<ReturnType<typeof shop>>

const doc = (lines: Line[], over: Record<string, unknown> = {}, text = '', kind = 'stokrazp', title = 'СТОКОВА РАЗПИСКА') => {
  const number = String(++seq)
  return { fileId: `f-${number}`, filename: `${kind}_${number}.pdf`, text: `${title} ${number}\n${text}`, draft: { extraction: {
    document_number: number, issue_date: '2026-12-10', currency: 'EUR', supplier: {}, customer: {},
    line_items: lines.map(l => ({ description: l.name ?? 'Болт', quantity: l.quantity, unit: 'бр', ...(l.price === undefined ? { prices: {} } : { unit_price: l.price, prices: { 'Цена': l.price } }), ...(l.value === undefined ? (l.price === undefined ? {} : { total: +(l.quantity * l.price).toFixed(2) }) : { total: l.value }) })),
    ...over,
  }, validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub' } } as any
}
const analyze = (s: Shop, items: any[]) => analyzeDocuments(s.orgId, 'movement', items, { warehouseId: s.warehouseId })
const commit = (s: Shop, docs: any[], options: Record<string, unknown> = {}, by: any = s.uid) => commitDocuments(s.orgId, by, 'movement', docs.map(d => ({ fileId: d.fileId, mapped: d.mapped, ...(d.extraMovements ? { extraMovements: d.extraMovements } : {}), options: { adjustStock: true, createMissingProducts: true, ...options } }))) as Promise<any[]>
const keys = (warnings: string[] | undefined) => (warnings ?? []).map(w => warningKey(w)?.key)

describe('the average of an article a receipt brings in', () => {
  it('moves by weight to what the document says, and nothing is asked of an ordinary difference', async () => {
    const s = await shop(); await s.article('Болт', 2)
    const [d] = await analyze(s, [doc([{ quantity: 10, price: 3 }])])
    expect(d!.diagnostics.warnings).toEqual([])
    const [r] = await commit(s, [d])
    expect([r.ok, r.error, r.warnings]).toEqual([true, undefined, undefined])
    expect(await s.level()).toEqual([20, 2.5])
    const m: any = await StockMovement.findById(r.id).lean()
    expect([m.lines[0].unitCost, m.lines[0].resolvedUnitCost, m.totalAmount]).toEqual([3, 3, 30])
  })

  it('a big difference is said with both figures, stays selected, and is said again of what was booked', async () => {
    const s = await shop(); await s.article('Болт', 0.4); await s.article('Гайка', 4)
    const [d] = await analyze(s, [doc([{ quantity: 10, price: 2 }, { name: 'Гайка', quantity: 10, price: 1.9 }])])
    expect(d!.diagnostics.warnings.map(w => warningKey(w))).toEqual([
      { key: 'costJump', params: { text: 'Болт', cost: '2', average: '0.4' } }, { key: 'costJump', params: { text: 'Гайка', cost: '1.9', average: '4' } }])
    expect([preselectedDocs([d as any]), expandedDocs([d as any])]).toEqual([[d!.fileId], [d!.fileId]])
    const [r] = await commit(s, [d])
    expect(r.ok).toBe(true)
    expect(keys(r.warnings)).toEqual(['costJumpBooked', 'costJumpBooked'])
    expect([await s.level(), await s.level('Гайка')]).toEqual([[20, 1.2], [20, 2.95]])
  })

  it('exactly two times, and exactly half, is no big difference', async () => {
    const s = await shop(); await s.article('Болт', 0.3); await s.article('Гайка', 0.3)
    const [d] = await analyze(s, [doc([{ quantity: 1, price: 0.6 }, { name: 'Гайка', quantity: 1, price: 0.15 }])])
    expect(d!.diagnostics.warnings).toEqual([])
  })

  it('two lines of one article: each cost far from the average is said', async () => {
    const s = await shop(); await s.article('Болт', 0.4)
    const [d] = await analyze(s, [doc([{ quantity: 10, price: 0.5 }, { quantity: 1, price: 2 }, { quantity: 1, price: 20 }])])
    expect(d!.diagnostics.warnings.map(w => warningKey(w)?.params.cost)).toEqual(['2', '20'])
  })

  it('a line without a cost, and a free one, keep it; the free one says so', async () => {
    const s = await shop(); await s.article('Болт', 0.4, 10, 0.9); await s.article('Мостра', 0.4, 10, 0.9)
    const [d] = await analyze(s, [doc([{ quantity: 10 }, { name: 'Мостра', quantity: 5, price: 2, value: 0 }])])
    expect(d!.diagnostics.warnings.map(w => warningKey(w))).toEqual([{ key: 'keptFree', params: { text: 'Мостра', average: '0.4' } }])
    expect(preselectedDocs([d as any])).toHaveLength(1)
    await commit(s, [d])
    expect([await s.level(), await s.level('Мостра')]).toEqual([[20, 0.4], [15, 0.4]])
  })

  const unsure: Array<[string, Line, Record<string, unknown>, string, string, number | undefined]> = [
    ['price × quantity is not the value', { quantity: 10, price: 200, value: 20 }, {}, '', 'keptFigures', 2],
    ['only a total with VAT', { quantity: 10, price: 2.4 }, { gross_total: 24 }, '', 'keptVat', 2.4],
    ['both currencies', { quantity: 10, price: 2 }, { currency: 'BGN' }, 'Всичко 20.00 € / 39.12 лв.', 'keptCurrency', 2],
    ['another currency', { quantity: 10, price: 2 }, { currency: 'USD' }, 'USD', 'keptForeign', undefined],
  ]
  for (const [name, line, over, text, key, stated] of unsure) {
    it(`an unsure cost keeps it until a person takes it: ${name}`, async () => {
      const s = await shop(); await s.article('Болт', 0.4)
      const [d] = await analyze(s, [doc([line], over, text)])
      expect(keys(d!.diagnostics.warnings).filter(k => k?.startsWith('kept') || k === 'costJump')).toEqual([key])
      expect([d!.mapped!.lines[0]!.unitCost, (d!.mapped as any).lines[0].statedCost]).toEqual([0.4, stated])
      const [again] = await analyze(s, [doc([line], over, text)])
      expect((await commit(s, [d]))[0]!.ok).toBe(true)
      expect(await s.level()).toEqual([20, 0.4])
      const [taken] = await commit(s, [again], { takeStatedCosts: true })
      expect(taken.ok).toBe(true)
      expect(await s.level()).toEqual([30, stated ? +((20 * 0.4 + 10 * stated) / 30).toFixed(4) : 0.4])
      expect(keys(taken.warnings)).toEqual(stated ? ['costJumpBooked'] : [])
    })
  }

  it('an unsure cost that is the average is not worth a word', async () => {
    const s = await shop(); await s.article('Болт', 2)
    const [d] = await analyze(s, [doc([{ quantity: 10, price: 200, value: 20 }])])
    expect(keys(d!.diagnostics.warnings)).toEqual(['value'])
  })

  it('a correction, and goods that come back over a note of goods that leave, keep it', async () => {
    const s = await shop(); await s.article('Болт', 0.4); await s.article('Гайка', 0.4)
    const [c] = await analyze(s, [doc([{ quantity: 10, price: 2 }, { name: 'Гайка', quantity: -2, price: 2 }], { correction: true }, '2000 КОРЕКЦИЯ')])
    expect(c!.docKind).toBe('correction')
    const [back] = await analyze(s, [doc([{ quantity: -10, price: 2 }], {}, '', 'sklrazp', 'СКЛАДОВА РАЗПИСКА')])
    for (const r of await commit(s, [c, back])) expect(r.ok).toBe(true)
    expect([await s.level(), await s.level('Гайка')]).toEqual([[30, 0.4], [8, 0.4]])
  })

  it('goods that leave go at it, and move nothing', async () => {
    const s = await shop(); await s.article('Болт', 0.4)
    const [d] = await analyze(s, [doc([{ quantity: 4, price: 2 }], {}, '', 'sklrazp', 'СКЛАДОВА РАЗПИСКА')])
    expect(d!.diagnostics.warnings).toEqual([])
    await commit(s, [d])
    expect(await s.level()).toEqual([6, 0.4])
  })

  it('a deliveries export is no authority on prices: the average stays, and a person may take its cost', async () => {
    const s = await shop(); await s.article('Болт', 0.4)
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('S')
    ws.getRow(3).getCell(1).value = 'Период: 24.07.2026 - 24.07.2026'; ws.getRow(4).getCell(1).value = 'Операция: Доставки'
    ws.getRow(9).values = ['Име', 'Мярка', 'Количество', 'Цена', 'Стойност']; ws.getRow(10).values = ['Болт', 'БР', 10, 2, 20]
    ws.getRow(11).getCell(1).value = 'Всичко'; ws.getRow(11).getCell(3).value = 10
    const [d] = await analyzeDocuments(s.orgId, 'movement', [{ fileId: 'x', filename: 'storeOperations.xlsx', parsed: await parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()) as any) } as any], { warehouseId: s.warehouseId, date: '2026-07-24' })
    expect(keys(d!.diagnostics.warnings)).toEqual(['keptExport'])
    await commit(s, [d])
    expect(await s.level()).toEqual([20, 0.4])
  })

  it('with nothing on the shelf, or less, the new cost is the average', async () => {
    for (const [quantity, after] of [[0, 10], [-4, 6]] as const) {
      const s = await shop(); await s.article('Болт', 0.4, quantity)
      const [d] = await analyze(s, [doc([{ quantity: 10, price: 0.5 }])])
      await commit(s, [d])
      expect(await s.level()).toEqual([after, 0.5])
    }
  })

  it('a batch: a line without a cost takes the average as the document before it left it', async () => {
    const s = await shop(); await s.article('Болт', 0.4)
    const docs = await analyze(s, [doc([{ quantity: 10, price: 2 }]), doc([{ quantity: 20 }]), doc([{ quantity: 10, price: 1.2 }])])
    await commit(s, docs)
    expect(await s.level()).toEqual([50, 1.2])
  })

  it('the same document twice moves it once', async () => {
    const s = await shop(); await s.article('Болт', 0.4)
    const [d] = await analyze(s, [doc([{ quantity: 10, price: 2 }])])
    const [first, second] = await commit(s, [d, d])
    expect([first.ok, second.ok, second.duplicate]).toEqual([true, false, true])
    expect(await s.level()).toEqual([20, 1.2])
  })
})

describe('a role that sees no costs', () => {
  it('is told of the difference without a figure, books what the document says, and takes no unsure cost', async () => {
    const s = await shop(); await s.article('Болт', 0.4); await s.article('Гайка', 0.4); await s.article('Мостра', 0.4)
    const person: any = await createTestUser(s.org._id, { role: 'member', username: 'keeper-1602', email: 'keeper@1602.test' } as any)
    const keeper: any = { id: String(person._id), orgId: s.orgId, role: 'member', permissions: [], access: { caps: new Set(['movements.view', 'movements.create', 'products.view', 'doc-import.read']) } }
    const [d] = await analyze(s, [doc([{ quantity: 10, price: 2 }, { name: 'Гайка', quantity: 10, price: 200, value: 30 }, { name: 'Мостра', quantity: 1, price: 7, value: 0 }])])
    await BackgroundTask.create({ orgId: s.orgId, userId: person._id, type: 'doc-import-analyze', status: 'completed', result: { results: [JSON.parse(JSON.stringify(d))] } } as any)
    const seen: any = JSON.parse(JSON.stringify(reviewFor(keeper, d as any, 'movement')))
    const said = (seen.diagnostics.warnings as string[]).filter(w => /average/.test(w))
    expect(keys(said)).toEqual(['costJumpWithheld', 'costKeptWithheld', 'costKeptWithheld'])
    for (const w of said) expect(w.replace(/^"[^"]*"/, '')).not.toMatch(/\d/)
    expect(JSON.stringify(seen.mapped)).not.toMatch(/statedCost|unitCost|printedPrice/)
    const [r] = await commit(s, [seen], { takeStatedCosts: true }, keeper)
    expect(r.ok).toBe(true)
    expect(keys(r.warnings)).toEqual(['costJumpBookedWithheld'])
    expect(r.warnings.join().replace(/"[^"]*"/g, '')).not.toMatch(/\d/)
    expect([await s.level(), await s.level('Гайка'), await s.level('Мостра')]).toEqual([[20, 1.2], [20, 0.4], [11, 0.4]])
  })
})

// ── Files: a stored document, its removal and its new versions ──
const cell = (...cells: Array<[number, string]>) => cells.reduce((out, [at, text]) => out.padEnd(at, ' ') + text, '')
/** The layout `parse-table` reads without a model: name, quantity and price of each line. */
const note = (lines: Array<[string, number, number]>, number = '3000702001', supplier = 'ТЕСТ СЕНТЕР ЕООД') => [
  cell([52, 'СТОКОВА'], [90, 'Номер:']), cell([92, 'Дата:']), cell([100, number]), cell([100, '27.08.2026']), cell([52, 'РАЗПИСКА']),
  cell([0, 'Склад / Магазин:'], [35, 'Main'], [67, 'Доставчик:'], [88, supplier]),
  cell([0, 'N'], [23, 'Име'], [47, 'М'], [52, 'Кол'], [59, 'Цен'], [69, 'Цен'], [79, 'Цен'], [87, 'Стой'], [96, 'Забележка']),
  cell([0, 'o'], [47, 'я'], [60, 'а'], [70, 'а1'], [80, 'а2'], [87, 'ност']), cell([47, 'р']), cell([47, '.']),
  ...lines.map(([name, q, p], i) => cell([0, String(i + 1)], [5, name], [47, 'БР'], [52, String(q)], [59, String(p)], [69, '0.4'], [79, '0.3'], [87, (q * p).toFixed(2)])),
  cell([0, 'Словом: тест'], [70, 'Данъчна основа'], [90, lines.reduce((s, [, q, p]) => s + q * p, 0).toFixed(2)]),
].join('\n')
async function stored(s: Shop, lines: Array<[string, number, number]>, number = '3000702001') {
  const f: any = await DocFile.create({ orgId: s.orgId, docType: 'goods_receipt', docNumber: number, docDate: '2026-08-27', originalName: `stokrazp_${number}.pdf`, currentPath: 'x', currentChecksum: `c-${number}-1`, mimeType: 'application/pdf', size: 1, uploadedBy: s.uid, extractedText: note(lines, number), extractMethod: 'native', status: 'extracted' } as any)
  return String(f._id)
}
const version = (id: string, n: number, lines: Array<[string, number, number]>) =>
  DocFile.updateOne({ _id: id }, { $set: { version: n, currentChecksum: `c-${n}`, analysis: null, status: 'uploaded', extractedText: note(lines) } })

describe('a document of Files', () => {
  it('its batch says what is far from the average, books it, and tells it of what was booked', async () => {
    const s = await shop(); await s.article('ТЕСТ БОЛТ', 0.4)
    const id = await stored(s, [['ТЕСТ БОЛТ', 10, 2]])
    const [row]: any[] = await analyzeDocFilesBatch(s.orgId, s.uid, [id])
    expect([row.recommended, row.lines[0].severity, keys(row.lines[0].messages)]).toEqual([true, 'warning', ['costJump']])
    const [r]: any[] = await commitDocFilesBatch(s.orgId, s.uid, [id])
    expect([r.ok, r.error, keys(r.warnings)]).toEqual([true, undefined, ['costJumpBooked']])
    expect(await s.level('ТЕСТ БОЛТ')).toEqual([20, 1.2])
  })

  it('removed: the average, the stock value and the ledger are where they were', async () => {
    const s = await shop({ books: true }); await s.article('ТЕСТ БОЛТ', 0.4)
    const id = await stored(s, [['ТЕСТ БОЛТ', 10, 2]])
    await analyzeDocFile(s.orgId, s.uid, id)
    expect((await commitDocFile(s.orgId, s.uid, id)).ok).toBe(true)
    expect([await s.level('ТЕСТ БОЛТ'), await s.inventory()]).toEqual([[20, 1.2], 20])
    const gone = await deleteDocFiles(s.orgId, s.uid, [id], { rollback: true, execute: true })
    expect([gone.deleted, gone.reversals?.length]).toEqual([['3000702001'], 1])
    expect([await s.level('ТЕСТ БОЛТ'), await s.inventory()]).toEqual([[10, 0.4], 0])
  })

  const versions: Array<[string, Array<[string, number, number]>, Array<[number, number]>]> = [
    ['more goods at the same price', [['ТЕСТ БОЛТ', 12, 2]], [[22, 28 / 22]]],
    ['fewer goods', [['ТЕСТ БОЛТ', 8, 2]], [[18, 20 / 18]]],
    ['another price', [['ТЕСТ БОЛТ', 10, 3]], [[20, 1.7]]],
    ['more goods at another price', [['ТЕСТ БОЛТ', 15, 1]], [[25, 19 / 25]]],
    ['the line gone', [['ТЕСТ ГАЙКА', 1, 1]], [[10, 0.4]]],
  ]
  for (const [name, lines, [[quantity, average]]] of versions as any) {
    it(`a new version, ${name}: as if it alone had been booked, once, in the ledger too`, async () => {
      const s = await shop({ books: true }); await s.article('ТЕСТ БОЛТ', 0.4); await s.article('ТЕСТ ГАЙКА', 1)
      const id = await stored(s, [['ТЕСТ БОЛТ', 10, 2]])
      await analyzeDocFile(s.orgId, s.uid, id)
      await commitDocFile(s.orgId, s.uid, id)
      await version(id, 2, lines)
      const before = await s.level('ТЕСТ БОЛТ')
      const preview = await reconcileDocFile(s.orgId, s.uid, id)
      expect([preview.executed, preview.deltas.length > 0, await s.level('ТЕСТ БОЛТ')]).toEqual([false, true, before])
      const r = await reconcileDocFile(s.orgId, s.uid, id, { execute: true })
      expect(r.verified).toBe(true)
      expect(await s.level('ТЕСТ БОЛТ')).toEqual([quantity, +average.toFixed(4)])
      const again = await reconcileDocFile(s.orgId, s.uid, id, { execute: true })
      expect([again.deltas, again.bookedNow]).toEqual([[], []])
      expect(await s.level('ТЕСТ БОЛТ')).toEqual([quantity, +average.toFixed(4)])
      const worth = lines.reduce((t: number, [, q, p]: any) => t + q * p, 0)
      expect(await s.inventory()).toBe(+worth.toFixed(2))
    })
  }

  it('a new version of one booked at the average, as every import before this: only the difference in goods is booked', async () => {
    const s = await shop(); await s.article('ТЕСТ БОЛТ', 0.4)
    const id = await stored(s, [['ТЕСТ БОЛТ', 10, 2]])
    const { analyzed } = await analyzeDocFile(s.orgId, s.uid, id)
    const old: any = JSON.parse(JSON.stringify(analyzed.mapped))
    old.lines = old.lines.map(({ documentCost: _d, atAverage: _a, ...l }: any) => ({ ...l, unitCost: 0.4 }))
    await DocFile.updateOne({ _id: id }, { $set: { 'analysis.mapped': old } })
    await commitDocFile(s.orgId, s.uid, id)
    expect(await s.level('ТЕСТ БОЛТ')).toEqual([20, 0.4])
    await version(id, 2, [['ТЕСТ БОЛТ', 10, 3]])
    expect((await reconcileDocFile(s.orgId, s.uid, id, { execute: true })).deltas).toEqual([])
    await version(id, 3, [['ТЕСТ БОЛТ', 15, 2]])
    const r = await reconcileDocFile(s.orgId, s.uid, id, { execute: true })
    expect([await s.level('ТЕСТ БОЛТ'), keys(r.warnings)]).toEqual([[25, 0.72], ['costJump']])
    await version(id, 4, [['ТЕСТ БОЛТ', 12, 2]])
    await reconcileDocFile(s.orgId, s.uid, id, { execute: true })
    expect(await s.level('ТЕСТ БОЛТ')).toEqual([22, 0.72])
  })

  it('a misread price corrected after goods were sold at it: said, and where enough of its value is left the average is right again', async () => {
    for (const [sold, off] of [[0, []], [12, ['averageOff']]] as const) {
      const s = await shop(); await s.article('ТЕСТ БОЛТ', 0.4)
      const id = await stored(s, [['ТЕСТ БОЛТ', 10, 20]])
      await analyzeDocFile(s.orgId, s.uid, id)
      await commitDocFile(s.orgId, s.uid, id)
      expect(await s.level('ТЕСТ БОЛТ')).toEqual([20, 10.2])
      if (sold) {
        const out: any = await StockMovement.create({ orgId: s.orgId, movementNumber: 'SM-SOLD', type: 'dispatch', status: 'draft', date: new Date(), fromWarehouseId: s.warehouseId, lines: [{ productId: s.ids['ТЕСТ БОЛТ'], quantity: sold, unitCost: 0, totalCost: 0 }], totalAmount: 0, createdBy: s.uid } as any)
        await confirmMovement(String(out._id))
      }
      await version(id, 2, [['ТЕСТ БОЛТ', 10, 2]])
      const preview = await reconcileDocFile(s.orgId, s.uid, id)
      expect([keys(preview.warnings).filter(k => k === 'averageOff'), preview.deltas.map(d => d.change)]).toEqual([[...off], ['cost']])
      await reconcileDocFile(s.orgId, s.uid, id, { execute: true })
      if (!sold) expect(await s.level('ТЕСТ БОЛТ')).toEqual([20, 1.2])
      else expect(await s.level('ТЕСТ БОЛТ')).toEqual([8, +((8 * 10.2 + 20) / 18).toFixed(4)])
    }
  })

  it('removed, imported again and then changed: the removed booking is no longer counted', async () => {
    const s = await shop(); await s.article('ТЕСТ БОЛТ', 0.4)
    const first = await stored(s, [['ТЕСТ БОЛТ', 10, 20]])
    await analyzeDocFile(s.orgId, s.uid, first)
    await commitDocFile(s.orgId, s.uid, first)
    await deleteDocFiles(s.orgId, s.uid, [first], { rollback: true, execute: true })
    const second = await stored(s, [['ТЕСТ БОЛТ', 10, 2]])
    await analyzeDocFile(s.orgId, s.uid, second)
    expect((await commitDocFile(s.orgId, s.uid, second, { allowDuplicate: true })).ok).toBe(true)
    expect(await s.level('ТЕСТ БОЛТ')).toEqual([20, 1.2])
    await version(second, 2, [['ТЕСТ БОЛТ', 12, 2]])
    await reconcileDocFile(s.orgId, s.uid, second, { execute: true })
    expect(await s.level('ТЕСТ БОЛТ')).toEqual([22, +(28 / 22).toFixed(4)])
  })
})
