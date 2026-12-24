import { config } from 'config'
import { DocFile, Journal, JournalEntry, Org, StockLevel, StockMovement } from 'db/models'
import { analyzeDocuments } from 'services/biz/doc-import/analyze'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { analyzeDocFile, commitDocFile } from 'services/biz/files/doc-pipeline.service'
import { confirmMovement } from 'services/biz/warehouse.service'
import { postMovementValuation } from 'services/biz/postings/post-entries'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { createTestAccount, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from './factories'

/** #1602: a shop with its articles, their levels and its books, and the goods receipts it imports, by the dialog and in Files. */
export type Line = { name?: string; quantity: number; price?: number; value?: number | null }
let seq = 3000720000

export async function shop(opts: { books?: boolean } = {}) {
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
  const level = async (name = 'Болт', at = warehouseId) => {
    const l: any = await StockLevel.findOne({ orgId, warehouseId: at, productId: ids[name] }).lean()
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
export type Shop = Awaited<ReturnType<typeof shop>>

export const doc = (lines: Line[], over: Record<string, unknown> = {}, text = '', kind = 'stokrazp', title = 'СТОКОВА РАЗПИСКА') => {
  const number = String(++seq)
  return { fileId: `f-${number}`, filename: `${kind}_${number}.pdf`, text: `${title} ${number}\n${text}`, draft: { extraction: {
    document_number: number, issue_date: '2026-12-10', currency: 'EUR', supplier: {}, customer: {},
    line_items: lines.map(l => ({ description: l.name ?? 'Болт', quantity: l.quantity, unit: 'бр', ...(l.price === undefined ? { prices: {} } : { unit_price: l.price, prices: { 'Цена': l.price } }), ...(l.value === undefined ? (l.price === undefined ? {} : { total: +(l.quantity * l.price).toFixed(2) }) : { total: l.value }) })),
    ...over,
  }, validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub' } } as any
}
export const analyze = (s: Shop, items: any[]) => analyzeDocuments(s.orgId, 'movement', items, { warehouseId: s.warehouseId })
export const commit = (s: Shop, docs: any[], options: Record<string, unknown> = {}, by: any = s.uid) => commitDocuments(s.orgId, by, 'movement', docs.map(d => ({ fileId: d.fileId, mapped: d.mapped, ...(d.extraMovements ? { extraMovements: d.extraMovements } : {}), options: { adjustStock: true, createMissingProducts: true, ...options } }))) as Promise<any[]>
export const keys = (warnings: string[] | undefined) => (warnings ?? []).map(w => warningKey(w)?.key)

// ── Files: a stored document, its removal and its new versions ──
const cell = (...cells: Array<[number, string]>) => cells.reduce((out, [at, text]) => out.padEnd(at, ' ') + text, '')
/** A line of a stored document: name, quantity, price, and its value where that is not their product (0: free). */
export type FileLine = [string, number, number, number?]
const valueOf = ([, q, p, value]: FileLine) => value ?? q * p
/** What the model reads in a document `parse-table` refuses (`modelReads`), by its text. */
const readings = new Map<string, unknown>()
/** The layout `parse-table` reads without a model, where price × quantity is the value on every line. */
export function note(lines: FileLine[], number = '3000702001', supplier = 'ТЕСТ СЕНТЕР ЕООД', store = 'Main'): string {
  const text = layout(lines, number, supplier, store)
  readings.set(text, { document_number: number, issue_date: '2026-08-27', currency: 'EUR', supplier: { name: supplier }, customer: {}, net_total: lines.reduce((s, l) => s + valueOf(l), 0),
    line_items: lines.map(l => ({ description: l[0], quantity: l[1], unit: 'БР', unit_price: l[2], prices: { 'Цена': l[2] }, total: valueOf(l) })) })
  return text
}
/** A model in this process that reads such a document right. Answers how to stop it. */
export function modelReads(): () => void {
  const was = config.ocr.serverUrl
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => {
    const extraction = readings.get(((await req.json()) as { text: string }).text)
    return extraction ? Response.json({ extraction, validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub' }) : new Response('unknown text', { status: 404 })
  } })
  ;(config.ocr as any).serverUrl = `http://127.0.0.1:${server.port}`
  return () => { (config.ocr as any).serverUrl = was; server.stop(true); readings.clear() }
}
const layout = (lines: FileLine[], number: string, supplier: string, store: string) => [
  cell([52, 'СТОКОВА'], [90, 'Номер:']), cell([92, 'Дата:']), cell([100, number]), cell([100, '27.08.2026']), cell([52, 'РАЗПИСКА']),
  cell([0, 'Склад / Магазин:'], [35, store], [67, 'Доставчик:'], [88, supplier]),
  cell([0, 'N'], [23, 'Име'], [47, 'М'], [52, 'Кол'], [59, 'Цен'], [69, 'Цен'], [79, 'Цен'], [87, 'Стой'], [96, 'Забележка']),
  cell([0, 'o'], [47, 'я'], [60, 'а'], [70, 'а1'], [80, 'а2'], [87, 'ност']), cell([47, 'р']), cell([47, '.']),
  ...lines.map((l, i) => cell([0, String(i + 1)], [5, l[0]], [47, 'БР'], [52, String(l[1])], [59, String(l[2])], [69, '0.4'], [79, '0.3'], [87, valueOf(l).toFixed(2)])),
  cell([0, 'Словом: тест'], [70, 'Данъчна основа'], [90, lines.reduce((s, l) => s + valueOf(l), 0).toFixed(2)]),
].join('\n')
export async function stored(s: Shop, lines: FileLine[], number = '3000702001', store?: string) {
  const f: any = await DocFile.create({ orgId: s.orgId, docType: 'goods_receipt', docNumber: number, docDate: '2026-08-27', originalName: `stokrazp_${number}.pdf`, currentPath: 'x', currentChecksum: `c-${number}-1`, mimeType: 'application/pdf', size: 1, uploadedBy: s.uid, extractedText: note(lines, number, undefined, store), extractMethod: 'native', status: 'extracted' } as any)
  return String(f._id)
}
/** The document uploaded again, as `doc-store` leaves it. */
export const version = (id: string, n: number, lines: FileLine[], number?: string, store?: string) =>
  DocFile.updateOne({ _id: id }, { $set: { version: n, currentChecksum: `c-${n}`, analysis: null, status: 'uploaded', extractedText: note(lines, number, undefined, store), uploadedAt: new Date() } })
/** A document of Files, booked. */
export async function booked(s: Shop, lines: FileLine[], opts: { number?: string; takeStatedCosts?: boolean; store?: string } = {}) {
  const id = await stored(s, lines, opts.number, opts.store)
  await analyzeDocFile(s.orgId, s.uid, id)
  const r: any = await commitDocFile(s.orgId, s.uid, id, { takeStatedCosts: opts.takeStatedCosts })
  if (!r.ok) throw new Error(`not booked: ${JSON.stringify(r)}`)
  return id
}
/** Goods sold at the till, or anything else that moves them: booked. */
export async function moved(s: Shop, name: string, quantity: number, over: Record<string, unknown> = {}, line: Record<string, unknown> = {}) {
  const m = await StockMovement.create({ orgId: s.orgId, movementNumber: `SM-T${++seq}`, type: 'dispatch', status: 'draft', date: new Date(), fromWarehouseId: s.warehouseId, lines: [{ productId: s.ids[name], quantity, unitCost: 0, totalCost: 0, ...line }], totalAmount: 0, createdBy: s.uid, ...over })
  return confirmMovement(String(m._id))
}
/** A receipt somebody enters by hand, at a cost. */
export const receipt = (s: Shop, name: string, quantity: number, unitCost: number) =>
  moved(s, name, quantity, { type: 'receipt', fromWarehouseId: undefined, toWarehouseId: s.warehouseId }, { unitCost, totalCost: quantity * unitCost })
