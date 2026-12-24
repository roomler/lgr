import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import type { CapabilityId } from 'config/access'
import { config } from 'config'
import { BackgroundTask, DocFile, Role, StockLevel, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { mapStoreOperations } from 'services/biz/doc-import/map-movement'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1571: a stock document's line of an article without an average cost is booked at a price somebody stated, the
 * document's or the article's purchase price. Where nobody stated one, the review says before the commit that it will be
 * booked at 0, and a person who sees costs may go on.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const KEEPER: CapabilityId[] = ['movements.view', 'movements.create', 'products.view', 'doc-import.read', 'files.view', 'files.manage']
const MARK = 'it will be booked at a cost of 0', WITHHELD = 'only a role that sees costs may import it'

let app: any, orgId: string, warehouseId: string
const tokens: Record<string, string> = {}
const ids: Record<string, string> = {}
let seq = 3000710000

/** A line as the разписка prints it: `price` undefined, and the document states none. */
const item = (description: string, quantity: number, price?: number) =>
  ({ description, quantity, unit: 'бр', ...(price === undefined ? { prices: {} } : { unit_price: price, total: +(quantity * price).toFixed(2), prices: { 'Цена': price } }) })
const file = (line_items: any[], kind = 'stokrazp', title = 'СТОКОВА РАЗПИСКА') => {
  const number = String(++seq)
  return { fileId: `f-${number}`, filename: `${kind}_${number}.pdf`, text: `${title} ${number}`, draft: {
    extraction: { document_number: number, issue_date: '2026-12-10', currency: 'EUR', supplier: {}, customer: {}, line_items }, validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub',
  } }
}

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
const analyze = async (who: string, items: any[]) => (await settled('doc-import', who, await call('POST', '/doc-import/analyze', who, { target: 'movement', items, context: { warehouseId } }))).results as any[]
/** As the dialog sends it: the document as it was answered. */
const commit = async (who: string, docs: any[]) => (await settled('doc-import', who, await call('POST', '/doc-import/commit', who, {
  target: 'movement', items: docs.map(d => ({ fileId: d.fileId, mapped: d.mapped, ...(d.extraMovements ? { extraMovements: d.extraMovements } : {}), options: { adjustStock: true, createMissingProducts: true } })),
}))).results as any[]
const costsOf = async (id: string) => ((await StockMovement.findById(id).lean()) as any).lines.map((l: any) => l.unitCost)
const marks = (d: any): string[] => d.diagnostics.warnings.filter((w: string) => w.includes(MARK) || w.includes(WITHHELD))
const average = async (name: string) => (await StockLevel.findOne({ orgId, warehouseId, productId: ids[name] }).lean() as any)?.avgCost

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
  const org = await createTestOrg({ slug: 'import-zero-cost' } as any)
  orgId = String(org._id)
  warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  for (const who of ['admin', 'keeper']) await createTestProduct(org._id, { name: `Дар ${who}`, sku: `Дар ${who}`, purchasePrice: 0.75 } as any)
  // With an average, bought at a price, and neither: one of each for whoever books it.
  for (const who of ['admin', 'keeper']) {
    for (const [kind, purchasePrice] of [['среден', 0.5], ['купен', 0.75], ['нищо', 0]] as const) {
      const name = `Болт ${kind} ${who}`
      const p: any = await createTestProduct(org._id, { name, sku: name, purchasePrice } as any)
      ids[name] = String(p._id)
      if (kind === 'среден') await StockLevel.create({ orgId, productId: p._id, warehouseId, quantity: 10, avgCost: 0.4 } as any)
    }
  }
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  for (const who of ['admin', 'keeper']) {
    const person = await createTestUser(org._id, { role: who === 'admin' ? 'admin' : 'member', username: `izc-${who}`, email: `${who}@izc.test` } as any)
    if (who === 'keeper') {
      const role: any = await Role.create({ orgId, name: who, caps: KEEPER, isBuiltin: false, edited: true, version: 1 } as any)
      await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    }
    tokens[who] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
}, 120_000)
afterAll(async () => { await Bun.sleep(200); await teardownTestDB() })

describe('goods that come in', () => {
  it('cost the price the document prints, else the purchase price; and nothing is asked of such a document', async () => {
    for (const who of ['admin', 'keeper']) {
      const [d] = await analyze(who, [file([item(`Болт среден ${who}`, 2, 0.9), item(`Болт нищо ${who}`, 3, 0.6), item(`Болт купен ${who}`, 4)])])
      // More than twice its average of 0.4 (#1602): said, and to a role without costs without a figure.
      expect(d.diagnostics.warnings).toEqual([`"Болт среден ${who}": ${who === 'admin' ? 'the document\'s cost of 0.9 is far from the average cost of 0.4 — it will move the average' : 'the document\'s cost is far from the article\'s average cost'}`])
      if (who === 'admin') expect(d.mapped).toMatchObject({ totalAmount: 6.6, lines: [{ unitCost: 0.9 }, { unitCost: 0.6 }, { unitCost: 0.75 }] })
      const [r] = await commit(who, [d])
      expect(r).toMatchObject({ ok: true })
      expect(await costsOf(r.id)).toEqual([0.9, 0.6, 0.75])
      expect([await average(`Болт среден ${who}`), await average(`Болт нищо ${who}`), await average(`Болт купен ${who}`)]).toEqual([expect.closeTo(5.8 / 12, 4), 0.6, 0.75])
    }
  })

  it('at a price nobody states: the review names the line, a person who sees costs goes on, and one who does not is refused by name', async () => {
    for (const who of ['admin', 'keeper']) {
      const name = `Мостра ${who}`
      ids[name] = String((await createTestProduct(orgId as any, { name, sku: name, purchasePrice: 0 } as any) as any)._id)
      const [d] = await analyze(who, [file([item(`Болт среден ${who}`, 1), item(name, 5), item(`Непозната ${who}`, 1)])])
      expect(marks(d).map(w => /^"([^"]+)"/.exec(w)?.[1])).toEqual([name, `Непозната ${who}`])
      expect(marks(d).every(w => w.includes(who === 'admin' ? MARK : WITHHELD))).toBe(true)
      const [r] = await commit(who, [d])
      if (who === 'admin') {
        expect(r.ok).toBe(true)
        expect((await costsOf(r.id)).slice(1)).toEqual([0, 0])
      } else {
        expect(r).toMatchObject({ ok: false, code: 'cost_unknown', refused: 'no_cost' })
        expect(await StockMovement.countDocuments({ orgId, 'lines.productId': ids[name] })).toBe(0)
      }
    }
  })

  it('a value of 0 on the document: a person who sees costs decides, one who does not is refused, though the article has a purchase price', async () => {
    for (const who of ['admin', 'keeper']) {
      const [d] = await analyze(who, [file([{ ...item(`Дар ${who}`, 5, 0.9), total: 0 }])])
      expect(d.diagnostics.warnings.some((w: string) => w.includes(who === 'admin' ? 'prints a value of 0' : 'a person\'s to confirm'))).toBe(true)
      expect(JSON.stringify(d.mapped).includes('"free"')).toBe(who === 'admin')
      const [r] = await commit(who, [d])
      if (who === 'admin') expect(await costsOf(r.id)).toEqual([0])
      else expect(r).toMatchObject({ ok: false, code: 'cost_unknown', refused: 'no_cost' })
    }
  })

  it('a caller without a session is asked nothing: a job books the 0 it was given', async () => {
    const [d] = await analyze('admin', [file([item('Без сесия', 5)])])
    const by = String((await User.findOne({ username: 'izc-admin' }).lean() as any)._id)
    const [r] = await commitDocuments(orgId, by, 'movement', [{ fileId: d.fileId, mapped: d.mapped, options: { adjustStock: true, createMissingProducts: true } }] as any)
    expect(r).toMatchObject({ ok: true })
    expect(await costsOf(String(r!.id))).toEqual([0])
  })

  it('a deliveries export: the purchase price before its own, which is the last to be asked', async () => {
    const bare: any = await createTestProduct(orgId as any, { name: 'Само цена', sku: 'SC-1', purchasePrice: 0 } as any)
    const free: any = await createTestProduct(orgId as any, { name: 'Без нищо', sku: 'BN-1', purchasePrice: 0 } as any)
    const bought: any = await createTestProduct(orgId as any, { name: 'С покупна', sku: 'SP-1', purchasePrice: 0.3 } as any)
    const row = (name: string, price: number) => ({ name, qty: 2, unit: 'бр', price })
    const { movements, warnings } = await mapStoreOperations(orgId, { rows: [row('Само цена', 0.8), row('Без нищо', 0), row('С покупна', 0.8)] } as any, { date: '2026-12-11', warehouseId })
    expect(movements[0].lines.map(l => [String(l.productId), l.unitCost])).toEqual([[String(bare._id), 0.8], [String(free._id), 0], [String(bought._id), 0.3]])
    expect(movements[0].totalAmount).toBe(2.2)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('"Без нищо"')
  })
})

describe('goods that go out', () => {
  it('of an article the document creates, by a role without costs: booked, where the same article coming in is refused', async () => {
    const out = (await analyze('keeper', [file([item('Нов изход', 2)], 'sklisk', 'ИСКАНЕ За отпускане на материали')]))[0]
    const into = (await analyze('keeper', [file([item('Нов вход', 2)])]))[0]
    // Another file's id: nothing the analysis kept says what they cost.
    // The third says what the line costs, and not the article it creates.
    const halfSaid = { ...into, fileId: 'none', mapped: { ...into.mapped, lines: into.mapped.lines.map((l: any) => ({ ...l, unitCost: 2 })) } }
    const [a, b, c] = await commit('keeper', [{ ...out, fileId: 'none' }, { ...into, fileId: 'none' }, halfSaid])
    expect(a).toMatchObject({ ok: true })
    for (const refused of [b, c]) expect(refused).toMatchObject({ ok: false, code: 'cost_unknown' })
  })

  it('are booked as before, and nothing is asked of them', async () => {
    const name = 'Изход'
    ids[name] = String((await createTestProduct(orgId as any, { name, sku: name, purchasePrice: 0.75 } as any) as any)._id)
    const [d] = await analyze('admin', [file([item(name, 2)], 'sklrazp', 'СКЛАДОВА РАЗПИСКА')])
    expect([d.mapped.type, d.mapped.lines[0].unitCost, marks(d)]).toEqual(['transfer', 0, []])
    const [back] = await analyze('admin', [file([item('Болт среден admin', 1), item(name, -2)])])
    expect([back.extraMovements[0].lines[0].unitCost, marks(back)]).toEqual([0, []])
  })
})

describe('the Files app', () => {
  it('a reconcile\'s answer says what is asked of the costs, and quotes no price to a role without costs', async () => {
    const said = '"Болт": quantity 10 × price 2 = 20.00 but the document prints 15 — VERIFY before committing'
    for (const who of ['admin', 'keeper']) {
      const userId = (await User.findOne({ username: `izc-${who}` }).lean() as any)._id
      const task: any = await BackgroundTask.create({ orgId, userId, type: 'files-reconcile', status: 'completed', result: { executed: true, verified: true, deltas: [], warnings: [said] } } as any)
      const { json } = await call('GET', `/files/task/${task._id}`, who)
      expect(json.result).toMatchObject({ executed: true, verified: true, deltas: [] })
      expect(json.result.warnings).toEqual([who === 'admin' ? said : '"Болт": quantity 10 does not give the value the document prints — VERIFY before committing'])
    }
  })

  it('#1602: what a commit says of the goods it booked quotes no cost to a role without costs, one document or a batch', async () => {
    const said = '"Болт": booked at 2, far from the average cost of 0.4 it had', bare = '"Болт": booked at a cost far from the article\'s average cost'
    for (const who of ['admin', 'keeper']) {
      const userId = (await User.findOne({ username: `izc-${who}` }).lean() as any)._id
      for (const type of ['files-commit', 'files-commit-batch']) {
        const one = { ok: true, warnings: [said] }
        const task: any = await BackgroundTask.create({ orgId, userId, type, status: 'completed', result: type === 'files-commit' ? one : { results: [one] } } as any)
        const { json } = await call('GET', `/files/task/${task._id}`, who)
        expect([who, type, (type === 'files-commit' ? json.result : json.result.results[0]).warnings]).toEqual([who, type, [who === 'admin' ? said : bare]])
      }
    }
  })

  it('books the stored 0 for a person who sees costs, and refuses it for one who does not', async () => {
    const uploadedBy = (await User.findOne({ username: 'izc-admin' }).lean() as any)._id
    for (const who of ['admin', 'keeper']) {
      const name = `Файл ${who}`
      ids[name] = String((await createTestProduct(orgId as any, { name, sku: name, purchasePrice: 0 } as any) as any)._id)
      const f = file([item(name, 5)])
      const [d] = await analyze('admin', [f])
      const doc: any = await DocFile.create({
        orgId, docType: 'goods_receipt', docNumber: f.filename, docDate: '2026-12-10', originalName: f.filename, currentPath: f.filename, currentChecksum: f.filename, mimeType: 'application/pdf', size: 1, uploadedBy, status: 'analyzed', extractMethod: 'native',
        analysis: { target: 'movement', docKind: 'goods_receipt', mapped: d.mapped, diagnostics: d.diagnostics, arithmetic: [] },
      } as any)
      const { json } = await call('POST', '/files/analysis', who, { docFileIds: [String(doc._id)] })
      const [row] = json.results
      expect([row.recommended, row.committable, row.lines[0].severity, row.lines[0].messages.length]).toEqual([false, true, 'error', 1])
      const [r] = (await settled('files', who, await call('POST', '/files/commit-batch', who, { docFileIds: [String(doc._id)] }))).results
      expect(r).toMatchObject(who === 'admin' ? { ok: true } : { ok: false, code: 'cost_unknown', refused: 'no_cost' })
    }
  })
})
