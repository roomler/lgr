import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { PRICE_LEVEL_CAPS, type CapabilityId } from 'config/access'
import { config } from 'config'
import { BackgroundTask, Org, Product, Role, StockLevel, StockMovement, User } from 'db/models'
import { taskStore } from 'services/background/task.store'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { costToSend, importedCost, storedCost } from '../../../web/src/modules/inventory/composables/useMovementValues'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1536, #1562: the movement form saves its lines itself. A role without `products.costs` cannot state a cost: a line it
 * sends without one, or with 0, gets the cost of the line it was, of the document it came from, or of its article, each
 * line its own; one that brings goods in with a cost nobody knows is refused by name. A role with costs saves what it says.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const WORK: CapabilityId[] = ['movements.view', 'movements.create', 'movements.edit', 'movements.edit-booked', 'products.view', 'stock-levels.lookup', 'doc-import.read', 'doc-import.extract', ...PRICE_LEVEL_CAPS]
const MOVEMENT = '/warehouse/movement'
const PEOPLE = ['admin', 'keeper'] as const

let app: any, orgId: string, main: string, second: string, elsewhere: string
const tokens: Record<string, string> = {}
let made = 0

async function call(method: string, path: string, who: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method, headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: res.status, json: await res.json() as any }
}
/** An article, with what it costs at each warehouse and what it is bought at (0: nobody knows). */
async function article(costs: { main?: number; second?: number; purchase?: number; tiers?: any[] } = {}) {
  const name = `Артикул ${++made}`
  const p: any = await createTestProduct(orgId as any, { name, sku: `MFC-${made}`, purchasePrice: costs.purchase ?? 0, ...(costs.tiers ? { priceTiers: costs.tiers } : {}) } as any)
  for (const [warehouseId, avgCost] of [[main, costs.main], [second, costs.second]] as const) {
    if (avgCost) await StockLevel.create({ orgId, productId: p._id, warehouseId, quantity: 10, avgCost } as any)
  }
  return { id: String(p._id), name, sku: `MFC-${made}` }
}
const stored = async (id: string) => (await StockMovement.findById(id).lean()) as any
const costsOf = async (id: string) => (await stored(id)).lines.map((l: any) => l.unitCost)
const idOf = (json: any) => String(json.stockMovement._id ?? json.stockMovement.id)
const said = (productId: string, quantity: number, unitCost: number) => ({ productId, quantity, unitCost, totalCost: quantity * unitCost })
/** What a page left open from before the deploy says for a role without costs. */
const zero = (productId: string, quantity: number) => said(productId, quantity, 0)
const total = (lines: any[]) => lines.reduce((s, l) => s + (l.totalCost ?? 0), 0)
const receipt = (lines: any[], extra: any = {}) => ({ type: 'receipt', date: '2026-10-12', toWarehouseId: main, lines, totalAmount: total(lines), ...extra })
/** A draft as somebody with costs saved it. */
const draft = async (body: any) => {
  const { status, json } = await call('POST', MOVEMENT, 'admin', body)
  expect(status).toBe(200)
  return idOf(json)
}
/** The lines the form holds once it opened a movement, as this person was sent it, and what it says of one on a save. */
const opened = async (id: string, who: string) => (await call('GET', `${MOVEMENT}/${id}`, who)).json.stockMovement.lines
  .map((l: any, at: number) => ({ productId: l.productId, quantity: l.quantity, ...storedCost(l, at) }))
const sent = (lines: any[]) => lines.map(l => ({ productId: l.productId, quantity: l.quantity, ...costToSend(l), totalCost: l.quantity * (l.unitCost ?? 0) }))

let docs = 0
/** A document analyzed by `who`: its lines as the form takes them. A name no article has comes at the document's price. */
async function imported(who: string, items: Array<{ name: string; quantity: number; price: number; value?: number; tiers?: Record<string, number> }>, fileId = `mfc-${++docs}`) {
  const line_items = items.map(i => ({ description: i.name, quantity: i.quantity, unit: 'бр', unit_price: i.price, total: i.value ?? +(i.quantity * i.price).toFixed(2), prices: { 'Цена': i.price, ...i.tiers } }))
  const number = `30007${String(10000 + made * 100 + docs)}`
  const draftDoc = { extraction: { document_number: number, issue_date: '2026-10-10', currency: 'EUR', supplier: {}, customer: {}, line_items }, validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub' }
  const started = await call('POST', '/doc-import/analyze', who, { target: 'movement', items: [{ fileId, filename: `stokrazp_${number}.pdf`, text: `СТОКОВА РАЗПИСКА ${number}`, draft: draftDoc }], context: { warehouseId: main } })
  expect(started.status).toBe(200)
  for (let i = 0; i < 400; i++) {
    const { json } = await call('GET', `/doc-import/task/${started.json.taskId}`, who)
    if (json.status === 'completed' && await BackgroundTask.exists({ _id: started.json.taskId, status: 'completed' })) {
      const [r] = json.result.results
      return { result: r, lines: r.mapped.lines.map((l: any, at: number) => ({ productId: l.productId, quantity: l.quantity, ...importedCost(l, r.fileId, at), productUpdate: l.productUpdate, priceTiers: l.priceTiers })) }
    }
    await Bun.sleep(20)
  }
  throw new Error('the job did not settle')
}
const forgetAnalyses = async () => { taskStore.clear(); await BackgroundTask.deleteMany({ orgId, type: 'doc-import-analyze' }) }

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
  const org = await createTestOrg({ slug: 'movement-form-costs' } as any)
  orgId = String(org._id)
  const warehouse = async (name: string, more: any = {}) => String((await createTestWarehouse(org._id, { name, code: `MFC-${name}`, ...more } as any))._id)
  main = await warehouse('Main', { isDefault: true })
  second = await warehouse('Second')
  elsewhere = await warehouse('Elsewhere', { isExternal: true })
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  for (const who of PEOPLE) {
    const person = await createTestUser(org._id, { role: who === 'admin' ? 'admin' : 'member', username: `mfc-${who}`, email: `${who}@mfc.test` } as any)
    if (who === 'keeper') {
      const role: any = await Role.create({ orgId, name: who, caps: WORK, isBuiltin: false, edited: true, version: 1 } as any)
      await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    }
    tokens[who] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
}, 120_000)
afterAll(async () => { await Bun.sleep(200); await teardownTestDB() })

describe('each line gets its own cost', () => {
  it('an imported line reads its document before the draft it is put on', async () => {
    for (const who of PEOPLE) {
      const a = await article({ main: 3 })
      const id = await draft(receipt([said(a.id, 5, 2)]))
      const { lines } = await imported(who, [{ name: `Непознат ${who}`, quantity: 4, price: 9.75 }])
      lines[0].productId = a.id
      expect((await call('PUT', `${MOVEMENT}/${id}`, who, { lines: sent(lines), totalAmount: 39 })).status).toBe(200)
      expect({ who, costs: await costsOf(id), total: (await stored(id)).totalAmount }).toEqual({ who, costs: [9.75], total: 39 })
    }
  })

  for (const costs of [[2, 8], [0, 8]]) {
    it(`an article twice on a draft at ${costs.join(' and ')} keeps both, saved again by anybody`, async () => {
      const a = await article({ main: 3 })
      const lines = [said(a.id, 6, costs[0]), said(a.id, 6, costs[1])]
      for (const who of PEOPLE) {
        const id = await draft(receipt(lines))
        const again = sent(await opened(id, who))
        expect((await call('PUT', `${MOVEMENT}/${id}`, who, { lines: again, totalAmount: total(again) })).status).toBe(200)
        expect({ who, costs: await costsOf(id), total: (await stored(id)).totalAmount }).toEqual({ who, costs, total: 6 * (costs[0] + costs[1]) })
      }
      // The page from before the deploy, and a caller that says nothing at all.
      const id = await draft(receipt(lines))
      for (const again of [[zero(a.id, 6), zero(a.id, 6)], [6, 6].map(quantity => ({ productId: a.id, quantity, totalCost: 0 }))]) {
        expect((await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { lines: again, totalAmount: 0 })).status).toBe(200)
        expect(await costsOf(id)).toEqual(costs)
      }
    })
  }

  it('after the first of the two is removed, or a quantity is changed, the other keeps its own', async () => {
    const a = await article({ main: 3 })
    for (const who of PEOPLE) {
      const removed = await draft(receipt([said(a.id, 6, 2), said(a.id, 6, 8)]))
      await call('PUT', `${MOVEMENT}/${removed}`, who, { lines: sent((await opened(removed, who)).slice(1)), totalAmount: 48 })
      expect({ who, costs: await costsOf(removed) }).toEqual({ who, costs: [8] })
      const changed = await draft(receipt([said(a.id, 6, 2), said(a.id, 4, 8)]))
      const [first, other] = await opened(changed, who)
      await call('PUT', `${MOVEMENT}/${changed}`, who, { lines: sent([{ ...first, quantity: 4 }, { ...other, quantity: 6 }]), totalAmount: 56 })
      expect({ who, costs: await costsOf(changed) }).toEqual({ who, costs: [2, 8] })
    }
    // Without the places a page of today names, the quantity tells them apart.
    const id = await draft(receipt([said(a.id, 6, 2), said(a.id, 4, 8)]))
    await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { lines: [zero(a.id, 4), zero(a.id, 6)], totalAmount: 0 })
    expect(await costsOf(id)).toEqual([8, 2])
  })

  it('two unmatched lines in the same words, each pointed at an article by hand, keep the document\'s two prices', async () => {
    const a = await article({ main: 3 })
    for (const [who, quantities] of [['admin', [4, 4]], ['keeper', [4, 4]], ['keeper', [4, 7]]] as const) {
      const words = `Еднакъв ${++made}`
      const { lines } = await imported(who, [{ name: words, quantity: quantities[0], price: 2.5 }, { name: words, quantity: quantities[1], price: 9.75 }])
      for (const l of lines) l.productId = a.id
      for (const path of [MOVEMENT, `${MOVEMENT}/with-update`]) {
        const { status, json } = await call('POST', path, who, receipt(sent(lines)))
        expect({ path, status }).toEqual({ path, status: 200 })
        expect({ who, costs: await costsOf(idOf(json)) }).toEqual({ who, costs: [2.5, 9.75] })
      }
      if (who === 'admin') continue
      const rest = await call('POST', MOVEMENT, who, receipt(sent(lines.slice(1))))
      expect(await costsOf(idOf(rest.json))).toEqual([9.75])
      // A caller that names the document and the words, and not the place.
      const placeless = sent(lines).map((l: any) => ({ ...l, importedFrom: { fileId: l.importedFrom.fileId, sourceText: l.importedFrom.sourceText } }))
      expect(await costsOf(idOf((await call('POST', MOVEMENT, who, receipt(placeless))).json))).toEqual([2.5, 9.75])
    }
  })

  it('a line pointed at another article than the analysis found takes that article\'s cost, in the form and in the import', async () => {
    const [a, b] = [await article({ main: 3 }), await article({ main: 7 })]
    const { result, lines } = await imported('keeper', [{ name: a.name, quantity: 4, price: 1 }])
    lines[0].productId = b.id
    expect(await costsOf(idOf((await call('POST', MOVEMENT, 'keeper', receipt(sent(lines)))).json))).toEqual([7])
    result.mapped.lines[0].productId = b.id
    const started = await call('POST', '/doc-import/commit', 'keeper', { target: 'movement', items: [{ fileId: result.fileId, mapped: result.mapped, options: { adjustStock: true } }] })
    let answer: any
    for (let i = 0; i < 400 && answer?.status !== 'completed'; i++) { await Bun.sleep(20); answer = (await call('GET', `/doc-import/task/${started.json.taskId}`, 'keeper')).json }
    expect(await costsOf(answer.result.results[0].id)).toEqual([7])
  })

  it('a stored line given another article takes that article\'s cost, not the one it had', async () => {
    const [a, b] = [await article({ main: 3 }), await article({ main: 7 })]
    const id = await draft(receipt([said(a.id, 6, 2)]))
    const lines = sent((await opened(id, 'keeper')).map((l: any) => ({ ...l, productId: b.id })))
    expect((await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { lines, totalAmount: 0 })).status).toBe(200)
    expect(await costsOf(id)).toEqual([7])
  })

  it('a document analyzed again in another order: a line is found by its words, not by its place alone', async () => {
    const a = await article({ main: 3 })
    const items = [{ name: 'Първи ред', quantity: 4, price: 2.5 }, { name: 'Втори ред', quantity: 4, price: 9.75 }]
    const { lines } = await imported('keeper', items, 'mfc-order')
    await imported('keeper', [...items].reverse(), 'mfc-order')
    for (const l of lines) l.productId = a.id
    expect(await costsOf(idOf((await call('POST', MOVEMENT, 'keeper', receipt(sent(lines)))).json))).toEqual([2.5, 9.75])
  })

  it('the last analysis of a file counts, live and after a restart', async () => {
    const a = await article({ main: 3 })
    await imported('keeper', [{ name: 'Два пъти', quantity: 4, price: 1.5 }], 'mfc-twice')
    const { lines } = await imported('keeper', [{ name: 'Два пъти', quantity: 4, price: 6.5 }], 'mfc-twice')
    lines[0].productId = a.id
    for (const live of [true, false]) {
      if (!live) taskStore.clear()
      expect({ live, costs: await costsOf(idOf((await call('POST', MOVEMENT, 'keeper', receipt(sent(lines)))).json)) }).toEqual({ live, costs: [6.5] })
    }
  })
})

describe('a role without costs cannot state one', () => {
  it('a line typed by hand takes what the article costs, else what it is bought at; one with costs books its 0', async () => {
    const [known, bought, unknown] = [await article({ main: 3 }), await article({ purchase: 4 }), await article()]
    for (const path of [MOVEMENT, `${MOVEMENT}/with-update`]) {
      const lines = [zero(known.id, 5), zero(bought.id, 2)]
      const without = await call('POST', path, 'keeper', receipt(lines))
      expect({ path, status: without.status }).toEqual({ path, status: 200 })
      expect(await stored(idOf(without.json))).toMatchObject({ totalAmount: 23, lines: [{ unitCost: 3, totalCost: 15 }, { unitCost: 4, totalCost: 8 }] })
      const typed = await call('POST', path, 'admin', receipt([...lines, zero(unknown.id, 1)]))
      expect(await stored(idOf(typed.json))).toMatchObject({ totalAmount: 0, lines: [{ unitCost: 0 }, { unitCost: 0 }, { unitCost: 0 }] })
      // A cost it does send is kept as it always was.
      expect(await costsOf(idOf((await call('POST', path, 'keeper', receipt([said(known.id, 5, 1.25)]))).json))).toEqual([1.25])
    }
  })

  it('confirmed, the receipt leaves the article\'s average where it was', async () => {
    const a = await article({ main: 3 })
    const id = idOf((await call('POST', MOVEMENT, 'keeper', receipt([zero(a.id, 10)]))).json)
    expect((await call('POST', `${MOVEMENT}/${id}/confirm`, 'admin', {})).status).toBe(200)
    expect(await StockLevel.findOne({ orgId, productId: a.id, warehouseId: main }).lean()).toMatchObject({ quantity: 20, avgCost: 3 })
  })

  it('a cost nobody knows refuses the save by name, on every route, and saves nothing', async () => {
    const [a, known] = [await article(), await article({ main: 3 })]
    const id = await draft(receipt([said(known.id, 1, 3)]))
    const before = await StockMovement.countDocuments({ orgId })
    const refusal = { code: 'cost_unknown', product: a.name, sku: a.sku }
    const lines = [zero(known.id, 1), zero(a.id, 5)]
    for (const [method, path, body] of [
      ['POST', MOVEMENT, receipt(lines)], ['POST', `${MOVEMENT}/with-update`, receipt(lines)], ['PUT', `${MOVEMENT}/${id}`, { lines, totalAmount: 0 }],
      ['POST', MOVEMENT, receipt(lines, { type: 'adjustment' })], ['POST', MOVEMENT, receipt(lines, { type: 'return' })],
      ['POST', MOVEMENT, receipt(lines, { type: 'transfer', fromWarehouseId: elsewhere })],
    ] as const) {
      const { status, json } = await call(method, path, 'keeper', body)
      expect({ method, path, status, ...json }).toMatchObject({ method, path, status: 422, ...refusal })
      expect(json.message).toContain(a.name)
    }
    expect(await StockMovement.countDocuments({ orgId })).toBe(before)
    expect(await costsOf(id)).toEqual([3])
  })

  it('nor is a document whose analysis is gone booked at 0', async () => {
    const [a, known] = [await article(), await article({ main: 3 })]
    const { lines } = await imported('keeper', [{ name: 'Изгубен', quantity: 4, price: 9.75 }])
    await forgetAnalyses()
    lines[0].productId = a.id
    expect(await call('POST', MOVEMENT, 'keeper', receipt(sent(lines)))).toMatchObject({ status: 422, json: { code: 'cost_unknown', sku: a.sku } })
    lines[0].productId = known.id
    expect(await costsOf(idOf((await call('POST', MOVEMENT, 'keeper', receipt(sent(lines)))).json))).toEqual([3])
  })

  it('goods that go out, or move between our own warehouses, are saved at 0 where nobody knows a cost, imported or typed', async () => {
    const a = await article()
    const { lines } = await imported('keeper', [{ name: 'Изгубен навън', quantity: 4, price: 9.75 }])
    await forgetAnalyses()
    lines[0].productId = a.id
    for (const [type, sides] of [
      ['dispatch', { fromWarehouseId: main }], ['transfer', { fromWarehouseId: main, toWarehouseId: second }], ['transfer', { fromWarehouseId: main, toWarehouseId: elsewhere }],
      ['adjustment', { fromWarehouseId: main }], ['return', { fromWarehouseId: main }],
      // One that names no warehouse moves nothing.
      ['receipt', {}],
    ] as const) {
      for (const [how, out] of [['imported', sent(lines)], ['typed', [zero(a.id, 4)]]] as const) {
        const { status, json } = await call('POST', MOVEMENT, 'keeper', { type, date: '2026-10-12', ...sides, lines: out, totalAmount: 0 })
        expect({ type, sides, how, status, costs: status === 200 ? await costsOf(idOf(json)) : json.code }).toEqual({ type, sides, how, status: 200, costs: [0] })
      }
    }
  })

  it('a return that left at 0 and is turned to come in has no cost yet: the article\'s, else refused', async () => {
    const [a, known] = [await article(), await article({ main: 3 })]
    for (const [p, answer] of [[a, { status: 422, costs: [0] }], [known, { status: 200, costs: [3] }]] as const) {
      const id = await draft({ type: 'return', date: '2026-10-12', fromWarehouseId: main, lines: [zero(p.id, 2)], totalAmount: 0 })
      const { status } = await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { fromWarehouseId: null, toWarehouseId: main, lines: sent(await opened(id, 'keeper')), totalAmount: 0 })
      expect({ status, costs: await costsOf(id) }).toEqual({ ...answer, costs: [...answer.costs] })
    }
  })

  it('an article nobody has a cost of: at the price the document prints (#1571), and where it prints none refused in the form, never 0', async () => {
    const [a, priced] = [await article(), await article()]
    const { lines } = await imported('keeper', [{ name: a.name, quantity: 4, price: 0 }])
    expect(await call('POST', MOVEMENT, 'keeper', receipt(sent(lines)))).toMatchObject({ status: 422, json: { code: 'cost_unknown', sku: a.sku } })
    const { lines: known } = await imported('keeper', [{ name: priced.name, quantity: 4, price: 9.75 }])
    const { status, json } = await call('POST', MOVEMENT, 'keeper', receipt(sent(known)))
    expect({ status, costs: await costsOf(idOf(json)) }).toEqual({ status: 200, costs: [9.75] })
  })

  it('a line the document prints a value of 0 for is refused, not saved at the purchase price in silence (#1571)', async () => {
    const [free, plain] = [await article({ purchase: 5 }), await article({ purchase: 5 })]
    const { lines } = await imported('keeper', [{ name: free.name, quantity: 4, price: 9.75, value: 0 }])
    expect(await call('POST', MOVEMENT, 'keeper', receipt(sent(lines)))).toMatchObject({ status: 422, json: { code: 'cost_unknown', sku: free.sku } })
    const { lines: typed } = await imported('keeper', [{ name: plain.name, quantity: 4, price: 9.75 }])
    expect((await call('POST', MOVEMENT, 'keeper', receipt(sent(typed)))).status).toBe(200)
  })

  it('a 0 saved while the goods were leaving is no cost once they come in', async () => {
    const a = await article()
    const into = (quantity: number) => receipt([zero(a.id, quantity)], { type: 'adjustment' })
    const id = idOf((await call('POST', MOVEMENT, 'keeper', into(-2))).json)
    expect(await costsOf(id)).toEqual([0])
    expect(await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { lines: sent([{ ...(await opened(id, 'keeper'))[0], quantity: 5 }]), totalAmount: 0 })).toMatchObject({ status: 422, json: { code: 'cost_unknown' } })
  })

  it('a transfer shows what the goods cost where they leave, and is never refused between our own warehouses', async () => {
    const [both, there, unknown] = [await article({ main: 3, second: 9 }), await article({ second: 9, purchase: 4 }), await article()]
    const body = { type: 'transfer', date: '2026-10-12', fromWarehouseId: main, toWarehouseId: second, totalAmount: 0 }
    const { status, json } = await call('POST', MOVEMENT, 'keeper', { ...body, lines: [zero(both.id, 2), { productId: both.id, quantity: 1, totalCost: 0 }, zero(there.id, 1), zero(unknown.id, 1)] })
    expect(status).toBe(200)
    expect(await costsOf(idOf(json))).toEqual([3, 3, 9, 0])
    const arriving = await call('POST', MOVEMENT, 'keeper', { ...body, fromWarehouseId: elsewhere, toWarehouseId: main, lines: [zero(both.id, 2)] })
    expect(await costsOf(idOf(arriving.json))).toEqual([3])
  })

  it('a booked movement edited keeps each line\'s cost, and takes no article nobody has a cost of', async () => {
    const [a, b, unknown] = [await article({ main: 3 }), await article({ main: 5 }), await article()]
    const id = await draft(receipt([said(a.id, 6, 2), said(a.id, 6, 8)], { type: 'adjustment' }))
    expect((await call('POST', `${MOVEMENT}/${id}/confirm`, 'admin', {})).status).toBe(200)
    const lines = await opened(id, 'keeper')
    const edit = (more: any[], revision: number) => call('PUT', `${MOVEMENT}/${id}`, 'keeper', { lines: [...sent(lines), ...more], totalAmount: 0, revision })
    expect(await edit([zero(unknown.id, 1)], 0)).toMatchObject({ status: 422, json: { code: 'cost_unknown', sku: unknown.sku } })
    expect((await edit([zero(b.id, 1)], 0)).status).toBe(200)
    expect(await costsOf(id)).toEqual([2, 8, 5])
    // One removed: the other keeps its own.
    expect((await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { lines: sent((await opened(id, 'keeper')).slice(1)), totalAmount: 0, revision: 1 })).status).toBe(200)
    expect(await costsOf(id)).toEqual([8, 5])
  })

  it('a booked line split in two costs what it did: an added line of an article booked at one cost takes that cost', async () => {
    const a = await article({ main: 3 })
    const id = await draft(receipt([said(a.id, 12, 2)]))
    expect((await call('POST', `${MOVEMENT}/${id}/confirm`, 'admin', {})).status).toBe(200)
    const level = async () => { const l: any = await StockLevel.findOne({ orgId, productId: a.id, warehouseId: main }).lean(); return [l.quantity, +l.avgCost.toFixed(4)] }
    expect(await level()).toEqual([22, 2.4545])
    const [line] = await opened(id, 'keeper')
    const split = [...sent([{ ...line, quantity: 7 }]), zero(a.id, 5)]
    expect((await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { lines: split, totalAmount: 0, revision: 0 })).status).toBe(200)
    expect({ costs: await costsOf(id), total: (await stored(id)).totalAmount, level: await level() }).toEqual({ costs: [2, 2], total: 24, level: [22, 2.4545] })

    // Booked at two costs, neither is the added line's: what the article costs today.
    const b = await article({ main: 5 })
    const two = await draft(receipt([said(b.id, 5, 2), said(b.id, 5, 8)]))
    expect((await call('POST', `${MOVEMENT}/${two}/confirm`, 'admin', {})).status).toBe(200)
    expect((await call('PUT', `${MOVEMENT}/${two}`, 'keeper', { lines: [...sent(await opened(two, 'keeper')), zero(b.id, 1)], totalAmount: 0, revision: 0 })).status).toBe(200)
    expect(await costsOf(two)).toEqual([2, 8, 5])
  })

  it('a booked transfer takes an added article at what it costs where it leaves', async () => {
    const [a, b] = [await article({ main: 3 }), await article({ main: 4, second: 9 })]
    const sides = { fromWarehouseId: main, toWarehouseId: second }
    const id = await draft({ type: 'transfer', date: '2026-10-12', ...sides, lines: [said(a.id, 1, 3)], totalAmount: 3 })
    expect((await call('POST', `${MOVEMENT}/${id}/confirm`, 'admin', {})).status).toBe(200)
    expect((await call('PUT', `${MOVEMENT}/${id}`, 'keeper', { ...sides, lines: [zero(a.id, 1), zero(b.id, 1)], totalAmount: 0, revision: 0 })).status).toBe(200)
    expect(await costsOf(id)).toEqual([3, 4])
  })
})

describe('the margins of the prices a document delivers', () => {
  const tiers = () => [{ name: 'Доставна цена', percent: 0, finalPrice: 0.85 }, { name: 'Цена 1', percent: 10, finalPrice: 0.99 }, { name: 'Цена 2', percent: 12, finalPrice: 1.11 }, { name: 'Цена 3', percent: 33, finalPrice: 1.5 }]
  const kept = async (id: string) => ((await Product.findById(id).lean()) as any).priceTiers.map((t: any) => [t.name, t.finalPrice, t.percent])
  const delivered = { 'Цена 1': 1.28, 'Цена 2': 1.11 }

  it('from the form with product update: the same for a role with costs and one without, on a create and on a draft', async () => {
    const { buildProductUpdates } = await import('ui-shared/composables/gr-product-update')
    for (const route of ['create', 'edit']) {
      const seen: any[] = []
      for (const who of PEOPLE) {
        const a = await article({ main: 0.7, purchase: 0.64, tiers: tiers() })
        const { lines } = await imported(who, [{ name: a.name, quantity: 4, price: 0.85, tiers: delivered }])
        const body = { lines: sent(lines), totalAmount: 0, productUpdates: buildProductUpdates(lines) }
        const { status } = route === 'create'
          ? await call('POST', `${MOVEMENT}/with-update`, who, { ...receipt([]), ...body })
          : await call('PUT', `${MOVEMENT}/${await draft(receipt([said(a.id, 1, 1)]))}`, who, body)
        expect({ route, who, status }).toEqual({ route, who, status: 200 })
        seen.push(await kept(a.id))
      }
      expect(seen[0]).toEqual([['Доставна цена', 0.85, 0], ['Цена 1', 1.28, 100], ['Цена 2', 1.11, 73.4], ['Цена 3', 1.5, 33]])
      expect(seen[1]).toEqual(seen[0])
    }
  })

  it('without the analysis: a new price has its margin over the purchase price, any other keeps the one it had', async () => {
    const { buildProductUpdates } = await import('ui-shared/composables/gr-product-update')
    const after = [['Доставна цена', 0.85, 0], ['Цена 1', 1.28, 100], ['Цена 2', 1.11, 12], ['Цена 3', 1.5, 33]]
    const a = await article({ main: 0.7, purchase: 0.64, tiers: tiers() })
    const form = await imported('keeper', [{ name: a.name, quantity: 4, price: 0.85, tiers: delivered }])
    await forgetAnalyses()
    expect((await call('POST', `${MOVEMENT}/with-update`, 'keeper', { ...receipt(sent(form.lines)), productUpdates: buildProductUpdates(form.lines) })).status).toBe(200)
    expect(await kept(a.id)).toEqual(after)

    const b = await article({ main: 0.7, purchase: 0.64, tiers: tiers() })
    const { result } = await imported('keeper', [{ name: b.name, quantity: 4, price: 0.85, tiers: delivered }])
    await forgetAnalyses()
    const started = await call('POST', '/doc-import/commit', 'keeper', { target: 'movement', items: [{ fileId: result.fileId, mapped: result.mapped, options: { adjustStock: true } }] })
    let answer: any
    for (let i = 0; i < 400 && answer?.status !== 'completed'; i++) { await Bun.sleep(20); answer = (await call('GET', `/doc-import/task/${started.json.taskId}`, 'keeper')).json }
    expect(answer.result.results[0].ok).toBe(true)
    expect(await kept(b.id)).toEqual(after)
  })
})

describe('amounts, and what a role with costs saves', () => {
  /** What the page sends: each line and the total by the org's rule (`useMovementValues`). */
  const SAID: Array<[number, number]> = [[3, 1.115], [7, 0.333333], [1.5, 0.67], [2, 0]]
  const SIDES: Record<string, any> = {
    receipt: { toWarehouseId: 'main' }, dispatch: { fromWarehouseId: 'main' }, transfer: { fromWarehouseId: 'main', toWarehouseId: 'second' },
    adjustment: { toWarehouseId: 'main' }, return: { toWarehouseId: 'main' },
  }
  const figures = (m: any) => ({ totalAmount: m.totalAmount, lines: m.lines.map((l: any) => [l.quantity, l.unitCost, l.totalCost]) })

  for (const rounds of [false, true]) {
    it(`an organisation that ${rounds ? 'rounds' : 'does not round'} its lines: a role with costs saves exactly what it said, one without the same`, async () => {
      const { movementLineValue, movementTotal } = await import('services/biz/line-rounding')
      await Org.updateOne({ _id: orgId }, { $set: { 'settings.invoicing.roundLines': rounds } }).exec()
      for (const [type, sides] of Object.entries(SIDES)) {
        const at = Object.fromEntries(Object.entries(sides).map(([k, v]) => [k, v === 'main' ? main : second]))
        const articles = await Promise.all(SAID.map(([, cost]) => article({ main: cost })))
        const lines = SAID.map(([quantity, unitCost], i) => ({ productId: articles[i].id, quantity, unitCost, totalCost: movementLineValue(quantity, unitCost, rounds) }))
        const body = { type, date: '2026-10-12', ...at, lines, totalAmount: movementTotal(lines, rounds) }
        const expected = figures(body)
        const full = await call('POST', MOVEMENT, 'admin', body)
        expect({ type, ...figures(await stored(idOf(full.json))) }).toEqual({ type, ...expected })
        const again = { lines: [...lines].reverse(), totalAmount: body.totalAmount }
        expect((await call('PUT', `${MOVEMENT}/${idOf(full.json)}`, 'admin', again)).status).toBe(200)
        expect({ type, ...figures(await stored(idOf(full.json))) }).toEqual({ type, ...figures(again) })

        const open = (some: any[]) => some.map(l => ({ productId: l.productId, quantity: l.quantity, totalCost: 0 }))
        // The last article has no cost anywhere: a role without costs may not bring it in, so it says the other three.
        const three = { lines: lines.slice(0, 3), totalAmount: movementTotal(lines.slice(0, 3), rounds) }
        const without = await call('POST', MOVEMENT, 'keeper', { ...body, lines: open(three.lines), totalAmount: 0 })
        expect({ type, ...figures(await stored(idOf(without.json))) }).toEqual({ type, ...figures(three) })
        expect((await call('PUT', `${MOVEMENT}/${idOf(full.json)}`, 'keeper', { lines: open(again.lines), totalAmount: 0 })).status).toBe(200)
        expect({ type, ...figures(await stored(idOf(full.json))) }).toEqual({ type, ...figures(again) })
      }
      await Org.updateOne({ _id: orgId }, { $unset: { 'settings.invoicing.roundLines': 1 } }).exec()
    })
  }

  it('a note from before the organisation rounded its lines keeps its rule, saved again by anybody', async () => {
    const a = await article({ main: 1.115 })
    const lines = [said(a.id, 3, 1.115), said(a.id, 3, 1.115)]
    for (const who of PEOPLE) {
      const id = await draft(receipt(lines))
      const before = figures(await stored(id))
      await Org.updateOne({ _id: orgId }, { $set: { 'settings.invoicing.roundLines': true } }).exec()
      const again = sent(await opened(id, who))
      expect((await call('PUT', `${MOVEMENT}/${id}`, who, { lines: again, totalAmount: total(again) })).status).toBe(200)
      expect({ who, ...figures(await stored(id)) }).toEqual({ who, ...before })
      await Org.updateOne({ _id: orgId }, { $unset: { 'settings.invoicing.roundLines': 1 } }).exec()
    }
  })
})
