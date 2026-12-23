import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { BackgroundTask, DocFile, Invoice, JournalEntry, StockLevel, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1580: a bill's line the document prints no price of. Its goods come in at the article's average, else its purchase
 * price; with neither the review says before the commit that they will be booked at 0. The bill's own figures stay the paper's.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const EIK = '123456786'
let app: any, token: string, orgId: string, warehouseId: string
let seq = 7000580000

const item = (description: string, quantity: number, price?: number | null, total?: number | null) =>
  ({ description, quantity, unit: 'бр', vat_rate: 20, ...(price === undefined ? {} : { unit_price: price }), total: total !== undefined ? total : price ? +(quantity * price).toFixed(2) : null })
/** A supplier's bill; its totals are those of the lines that print a value. */
function bill(line_items: any[]) {
  const number = String(++seq), net = +line_items.reduce((s, l) => s + (l.total ?? 0), 0).toFixed(2), vat = +(net * 0.2).toFixed(2)
  return { fileId: `f-${number}`, filename: `invoicem_${number}.pdf`, text: `ФАКТУРА ${number} EUR ЕИК ${EIK}`, draft: {
    extraction: {
      document_number: number, issue_date: '2026-12-10', currency: 'EUR', supplier: { name: 'ДОСТАВЧИК ООД', company_id: '999000214' }, customer: { name: 'НИЕ ООД', company_id: EIK },
      line_items, net_total: net, vat_total: vat, gross_total: +(net + vat).toFixed(2),
    }, validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub',
  } }
}

async function call(method: string, path: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  const json = await res.json() as any
  if (res.status !== 200) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`)
  return json
}
async function settled(started: any) {
  for (let i = 0; i < 400; i++) {
    const json = await call('GET', `/doc-import/task/${started.taskId}`)
    if (json.status === 'completed' && await BackgroundTask.exists({ _id: started.taskId, status: 'completed' })) return json.result.results as any[]
    if (json.status === 'failed') throw new Error(json.error)
    await Bun.sleep(20)
  }
  throw new Error('the job did not settle')
}
const analyze = async (target: string, ...items: any[]) => settled(await call('POST', '/doc-import/analyze', { target, items, context: { warehouseId } }))
/** As the dialog sends it; `convert`: received at once. */
const commit = async (target: string, docs: any[], convert = true) => settled(await call('POST', '/doc-import/commit', {
  target, items: docs.map(d => ({ fileId: d.fileId, mapped: d.mapped, options: { convert, adjustStock: true, createMissingProducts: true } })),
}))
const asked = (d: any): string[] => d.diagnostics.warnings.filter((w: string) => w.includes('VERIFY before committing'))
/** Would the Files review tick it? */
async function ticked(d: any, target = 'sales_invoice', docType = 'invoice') {
  const doc: any = await DocFile.create({
    orgId, docType, docNumber: d.fileId, docDate: '2026-12-10', originalName: `${d.fileId}.pdf`, currentPath: 'x.pdf', currentChecksum: d.fileId, mimeType: 'application/pdf', size: 1,
    uploadedBy: (await User.findOne({ orgId }).lean() as any)._id, status: 'analyzed', extractMethod: 'native',
    analysis: { target, docKind: d.docKind, mapped: d.mapped, diagnostics: d.diagnostics, arithmetic: d.arithmetic ?? [] },
  } as any)
  return (await call('POST', '/files/analysis', { docFileIds: [String(doc._id)] })).results[0].recommended
}
async function article(name: string, over: { purchasePrice?: number; avgCost?: number; trackInventory?: boolean } = {}) {
  const { avgCost, ...product } = over
  const p: any = await createTestProduct(orgId as any, { name, sku: name, purchasePrice: 0, ...product } as any)
  if (avgCost) await StockLevel.create({ orgId, productId: p._id, warehouseId, quantity: 10, avgCost } as any)
  return String(p._id)
}
const level = async (productId: string) => { const l: any = await StockLevel.findOne({ orgId, warehouseId, productId }).lean(); return l && [l.quantity, l.avgCost] }
const received = async (invoiceId: string) => (await StockMovement.find({ orgId, invoiceId, type: 'receipt', status: 'completed', reversedBy: null }).lean() as any[]).flatMap(m => m.lines.map((l: any) => [l.quantity, l.unitCost, l.resolvedUnitCost]))

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
  const org = await createTestOrg({ slug: 'import-bill-no-price', taxNumber: EIK } as any)
  orgId = String(org._id)
  warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  await createTestContact(org._id, { companyName: 'ДОСТАВЧИК ООД', type: 'supplier', taxNumber: '999000214' } as any)
  const admin = await createTestUser(org._id, { role: 'admin', username: 'ibnp', email: 'a@ibnp.test' } as any)
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  token = await signer.decorator.jwt.sign(await tokenize(await User.findById(admin._id) as any))
}, 120_000)
afterAll(async () => { await Bun.sleep(200); await teardownTestDB() })

describe('goods of a document that prints no price', () => {
  // The bill, and the stock note that says the same.
  for (const target of ['bill', 'movement']) {
    it(`${target}: the average they have, else the purchase price, and nothing is asked`, async () => {
      const ids = [await article(`Среден ${target}`, { avgCost: 2, purchasePrice: 5 }), await article(`Купен ${target}`, { purchasePrice: 0.75 }), await article(`Платен ${target}`)]
      const lines = [item(`Среден ${target}`, 10), item(`Купен ${target}`, 4), item(`Платен ${target}`, 3, 1.5)]
      const doc = target === 'bill' ? bill(lines) : { ...bill(lines), filename: `stokrazp_${seq}.pdf`, text: `СТОКОВА РАЗПИСКА ${seq}` }
      const [d] = await analyze(target, doc)
      expect(asked(d)).toEqual([])
      if (target === 'bill') expect(await ticked(d)).toBe(true)
      const [r] = await commit(target, [d])
      expect({ ok: r.ok, error: r.error }).toEqual({ ok: true, error: undefined })
      expect(await Promise.all(ids.map(level))).toEqual([[20, 2], [4, 0.75], [3, 1.5]])
      if (target !== 'bill') return
      expect(await received(r.id)).toEqual([[10, 0, 2], [4, 0, 0.75], [3, 1.5, 1.5]])
      const saved: any = await Invoice.findById(r.id).lean()
      expect([saved.subtotal, saved.taxTotal, saved.total, saved.totalBase, saved.amountDue]).toEqual([4.5, 0.9, 5.4, 5.4, 5.4])
      expect(saved.lines.map((l: any) => [l.unitPrice, l.lineTotal, l.priceUnstated])).toEqual([[0, 0, true], [0, 0, true], [1.5, 5.4, undefined]])
    })
  }

  it('with neither the review says that they will be booked at 0, once per article, and does not tick the bill', async () => {
    const id = await article('Нищо')
    const service = await article('Услуга', { trackInventory: false })
    const [d] = await analyze('bill', bill([item('Нищо', 5), item('Нищо', 1), item('Услуга', 1)]))
    expect(service).toBeTruthy()
    expect(asked(d)).toEqual(['"Нищо": neither the document nor the article states a price — it will be booked at a cost of 0, VERIFY before committing'])
    expect(await ticked(d)).toBe(false)
    const [r] = await commit('bill', [d])
    expect(r.ok).toBe(true)
    expect(await level(id)).toEqual([6, 0])
  })

  it('a line the bill prints at 0 is free: booked at 0 as it says, and asked about', async () => {
    const id = await article('Дар', { avgCost: 2, purchasePrice: 2 })
    for (const [n, line] of [item('Дар', 10, 0, 0), item('Дар', 10, 2, 0)].entries()) {
      const [d] = await analyze('bill', bill([line]))
      expect(asked(d)).toEqual(['"Дар": the document prints a value of 0 — it will be booked at a cost of 0, VERIFY before committing'])
      expect(await ticked(d)).toBe(false)
      await commit('bill', [d])
      expect(await level(id)).toEqual(n ? [30, expect.closeTo(20 / 30, 4)] : [20, 1])
    }
  })

  it('a sale and a supplier\'s credit note are not asked', async () => {
    await article('Продаден')
    const sale = bill([item('Продаден', 2)])
    const { supplier, customer } = sale.draft.extraction
    Object.assign(sale.draft.extraction, { supplier: customer, customer: supplier })
    const note = bill([item('Продаден', -2)])
    note.text = `КРЕДИТНО ИЗВЕСТИЕ ${note.text}`
    for (const [target, doc] of [['sales_invoice', sale], ['bill', note]] as const) {
      const [d] = await analyze(target, doc)
      expect([target, asked(d), d.mapped.lines[0].priceUnstated]).toEqual([target, [], undefined])
    }
  })

  it('an article made after the analysis: its cost where it has one, else the answer of the import says so', async () => {
    const [d] = await analyze('bill', bill([item('После купен', 2), item('После нищо', 2)]))
    expect(asked(d)).toEqual([])
    const ids = [await article('После купен', { purchasePrice: 0.5 }), await article('После нищо')]
    const [r] = await commit('bill', [d])
    expect(r).toMatchObject({ ok: true, error: '"После нищо": neither the document nor the article states a price — it will be booked at a cost of 0, VERIFY before committing' })
    expect(await Promise.all(ids.map(level))).toEqual([[2, 0.5], [2, 0]])
  })
})

describe('the draft bill, which a person saves and receives', () => {
  /** What the form sends: the stored line, as it was read. */
  const lineOf = (l: any, over: Record<string, unknown> = {}) => ({
    productId: String(l.productId), description: l.description, quantity: l.quantity, unit: l.unit, unitPrice: l.unitPrice, discount: 0, taxRate: l.taxRate, taxAmount: l.taxAmount, lineTotal: l.lineTotal,
    warehouseId: String(l.warehouseId), sourceText: l.sourceText, ...(l.priceUnstated ? { priceUnstated: true } : {}), ...over,
  })
  const save = async (id: string, lines: any[]) => {
    const net = +lines.reduce((s, l) => s + l.lineTotal - l.taxAmount, 0).toFixed(2), tax = +lines.reduce((s, l) => s + l.taxAmount, 0).toFixed(2)
    await call('PUT', `/invoices/${id}`, { lines, subtotal: net, taxTotal: tax, total: +(net + tax).toFixed(2) })
  }
  const linesOf = async (id: string) => (await call('GET', `/invoices/${id}`)).invoice.lines as any[]

  it('comes in at the average on the day it is received, also after an edit of another line', async () => {
    const [a, b] = [await article('Чернова', { avgCost: 3 }), await article('Друг')]
    const [d] = await analyze('bill', bill([item('Чернова', 10), item('Друг', 1, 4)]))
    const [r] = await commit('bill', [d], false)
    await save(r.id, (await linesOf(r.id)).map(l => lineOf(l)))
    await StockLevel.updateOne({ orgId, productId: a }, { $set: { avgCost: 3.5 } })
    await call('POST', `/invoices/${r.id}/receive`, {})
    expect(await level(a)).toEqual([20, 3.5])
    const [open, priced] = await linesOf(r.id)
    await save(r.id, [lineOf(open), lineOf(priced, { quantity: 2, taxAmount: 1.6, lineTotal: 9.6 })])
    expect(await received(r.id)).toEqual([[10, 0, 3.5], [2, 4, 4]])
    expect([await level(a), await level(b)]).toEqual([[20, 3.5], [2, 4]])
  })

  it('a price a person puts on the line is its cost', async () => {
    const id = await article('Оценен', { avgCost: 3 })
    const [d] = await analyze('bill', bill([item('Оценен', 10)]))
    const [r] = await commit('bill', [d], false)
    await save(r.id, (await linesOf(r.id)).map(l => lineOf(l, { unitPrice: 5, taxAmount: 10, lineTotal: 60 })))
    await call('POST', `/invoices/${r.id}/receive`, {})
    expect(await received(r.id)).toEqual([[10, 5, 5]])
    expect(await level(id)).toEqual([20, 4])
  })

  it('a line typed at 0 by hand comes in at 0, as before', async () => {
    const id = await article('Ръчен', { avgCost: 2 })
    const contactId = String((await createTestContact(orgId as any, { companyName: 'Ръчен доставчик', type: 'supplier' } as any) as any)._id)
    const { invoice } = await call('POST', '/invoices', {
      type: 'invoice', direction: 'incoming', contactId, issueDate: '2026-12-10', dueDate: '2026-12-10', currency: 'EUR', subtotal: 0, taxTotal: 0, total: 0,
      lines: [{ productId: id, description: 'Ръчен', quantity: 10, unit: 'бр', unitPrice: 0, taxRate: 20, taxAmount: 0, lineTotal: 0, warehouseId }],
    })
    await call('POST', `/invoices/${invoice.id ?? invoice._id}/receive`, {})
    expect(await level(id)).toEqual([20, 1])
    expect(await JournalEntry.countDocuments({ orgId, status: 'unbalanced' })).toBe(0)
  })
})
