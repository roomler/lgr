import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import jwt from '@elysiajs/jwt'
import { Elysia } from 'elysia'
import { config } from 'config'
import type { CapabilityId } from 'config/access'
import { BackgroundTask, DocFile, Invoice, Product, Role, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { editBookedMovement } from 'services/biz/movement-edit.service'
import { movementComingIn } from 'services/biz/price-below-zero'
import { createApiApp } from '../../../api/src/api.js'
import { createTestContact, createTestUser } from '../helpers/factories'
import { shop, stored, type Shop } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1841: goods that come in at a price below zero are asked about at every door that takes goods in with a price, by the
 * requests a page sends: 409 `price_below_zero` (an import: the document's result with that code), nothing booked, and the
 * same request with `takeBelowZero` books them. NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock).
 */
let app: Elysia, s: Shop, supplier: string
const tokens: Record<string, string> = {}
const CLERK: CapabilityId[] = ['files.view', 'files.manage', 'movements.view', 'movements.create', 'movements.edit', 'doc-import.read', 'movements.edit-booked' as CapabilityId]
let signer: any
beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp()) as any
  signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
}, 120_000)
afterAll(async () => { await Bun.sleep(200); await teardownTestDB() })
let n = 0
beforeEach(async () => {
  s = await shop()
  await s.article('Болт', 2, 100, 2)
  supplier = String((await createTestContact(s.org._id, { companyName: 'Доставчик ООД', type: 'supplier' } as any))._id)
  for (const who of ['owner', 'clerk']) {
    const person = await createTestUser(s.org._id, { role: who === 'owner' ? 'admin' : 'member', username: `below-${who}-${++n}`, email: `${who}${n}@below.test` } as any)
    if (who === 'clerk') await User.updateOne({ _id: person._id }, { $set: { roleId: (await Role.create({ orgId: s.orgId, name: who, caps: CLERK, isBuiltin: false, edited: true, version: 1 } as any) as any)._id } })
    tokens[who] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
})

async function call(method: string, path: string, body?: unknown, who = 'owner'): Promise<{ status: number; json: any }> {
  const res = await app.handle(new Request(`http://localhost/api/org/${s.orgId}${path}`, { method, headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
  return { status: res.status, json: await res.json().catch(() => null) }
}
async function job(path: string, body: unknown, task = '/files/task', who = 'owner'): Promise<any> {
  const started = await call('POST', path, body, who)
  expect([path, started.status, started.json?.message]).toEqual([path, 200, undefined])
  for (let i = 0; i < 400; i++) {
    const { json } = await call('GET', `${task}/${started.json.taskId}`, undefined, who)
    if (json.status === 'completed' && await BackgroundTask.exists({ _id: started.json.taskId, status: 'completed' })) return json.result
    if (json.status === 'failed') throw new Error(json.error)
    await Bun.sleep(25)
  }
  throw new Error('the job did not settle')
}

const line = (quantity: number, unitPrice: number, over: Record<string, unknown> = {}) =>
  ({ productId: s.ids['Болт'], description: 'Болт', quantity, unitPrice, taxRate: 20, warehouseId: s.warehouseId, ...over })
async function draft(lines: any[], over: Record<string, unknown> = {}): Promise<string> {
  const subtotal = lines.reduce((sum, l) => sum + l.quantity * l.unitPrice * (1 - (l.discount ?? 0) / 100), 0)
  const made = await call('POST', '/invoices', { type: 'invoice', direction: 'incoming', contactId: supplier, issueDate: '2026-12-10', currency: 'EUR', lines, subtotal, taxTotal: subtotal * 0.2, total: subtotal * 1.2, ...over })
  expect([made.status, made.json?.message]).toEqual([200, undefined])
  return String(made.json.invoice.id)
}
const receive = (id: string, body: unknown = {}) => call('POST', `/invoices/${id}/receive`, body)
const asked = (quantity = 3200, price = -0.95) => [expect.objectContaining({ product: 'Болт', sku: 'Болт', quantity, price })]
const question = (r: { status: number; json: any }) => [r.status, r.json?.code, r.json?.belowZero]
const movementDraft = (unitCost: number, over: Record<string, unknown> = {}, quantity = 3200) => StockMovement.create({
  orgId: s.orgId, movementNumber: `SM-B${++n}`, type: 'receipt', status: 'draft', date: new Date(), toWarehouseId: s.warehouseId, totalAmount: quantity * unitCost,
  lines: [{ productId: s.ids['Болт'], quantity, unitCost, totalCost: quantity * unitCost }], createdBy: s.uid, ...over,
} as any).then((m: any) => String(m._id))
const mapped = (price: number, reference: string) => ({
  type: 'invoice', direction: 'incoming', contactId: supplier, issueDate: '2026-12-10', dueDate: '2026-12-10', currency: 'EUR', exchangeRate: 1, reference,
  billingAddress: { street: '', city: '', postalCode: '', country: 'BG' },
  lines: [{ ...line(3200, price), unit: 'бр', discount: 0, taxAmount: 640 * price, lineTotal: 3840 * price }], subtotal: 3200 * price, taxTotal: 640 * price, total: 3840 * price,
})

describe('a bill', () => {
  it('⚠ received (`/receive`): asked with the article and the price, a draft until the answer, and booked by it', async () => {
    const id = await draft([line(3200, -0.95)])
    const first = await receive(id)
    expect(question(first)).toEqual([409, 'price_below_zero', asked()])
    expect(first.json.message).toContain('3200 x Болт at -0.95')
    expect([(await Invoice.findById(id).lean() as any).status, await s.level(), await StockMovement.countDocuments({ orgId: s.orgId })]).toEqual(['draft', [100, 2], 0])
    expect((await receive(id, { takeBelowZero: true })).status).toBe(200)
    expect((await s.level())[0]).toBe(3300)
  })

  it('⚠ issued (`/send`), the same', async () => {
    const id = await draft([line(3200, -0.95)])
    expect(question(await call('POST', `/invoices/${id}/send`, {}))).toEqual([409, 'price_below_zero', asked()])
    expect(await s.level()).toEqual([100, 2])
    expect((await call('POST', `/invoices/${id}/send`, { takeBelowZero: true })).status).toBe(200)
  })

  it('⚠ corrected after it was received (`PUT`): asked before it is saved, and not again of a line that stood so', async () => {
    const id = await draft([line(3200, 0.95)])
    expect((await receive(id)).status).toBe(200)
    const before = await s.level()
    const body = { lines: [line(3200, -0.95)], subtotal: -3040, taxTotal: -608, total: -3648 }
    expect(question(await call('PUT', `/invoices/${id}`, body))).toEqual([409, 'price_below_zero', asked()])
    expect([(await Invoice.findById(id).lean() as any).lines[0].unitPrice, await s.level()]).toEqual([0.95, before])
    expect((await call('PUT', `/invoices/${id}`, { ...body, takeBelowZero: true })).status).toBe(200)
    const held: any = await Invoice.findById(id).lean()
    expect([held.lines[0].unitPrice, 'takeBelowZero' in held]).toEqual([-0.95, false])
    expect((await call('PUT', `/invoices/${id}`, { ...body, notes: 'a note' })).status).toBe(200)
    expect(question(await call('PUT', `/invoices/${id}`, { ...body, lines: [line(3300, -0.95)] }))[1]).toBe('price_below_zero')
  })

  it('a draft is saved without a question', async () => {
    const id = await draft([line(3200, 0.95)])
    expect((await call('PUT', `/invoices/${id}`, { lines: [line(3200, -0.95)] })).status).toBe(200)
  })

  it('⚠ never asked: a line without stock, one below zero by its quantity, a price of 0, goods sold', async () => {
    await Product.updateOne({ _id: await s.article('Транспорт') }, { $set: { trackInventory: false } })
    for (const lines of [
      [line(10, 1), { description: 'Отстъпка', quantity: 1, unitPrice: -5, taxRate: 20 }],
      [line(10, 1), line(1, -5, { productId: s.ids['Транспорт'] })],
      [line(-10, 1)], [line(10, 0)], [line(10, 1)],
    ]) expect([lines, (await receive(await draft(lines))).status]).toEqual([lines, 200])
    const customer = String((await createTestContact(s.org._id, { companyName: 'Клиент', type: 'customer' } as any))._id)
    const sold = await draft([line(1, -1)], { direction: 'outgoing', contactId: customer })
    expect((await call('POST', `/invoices/${sold}/send`, {})).json?.code).not.toBe('price_below_zero')
  })
})

/** Goods put in by hand at a cost: a correction into the warehouse, the one kind whose value may be below zero (`movementQuantityRefusal`). */
const INTO = { type: 'adjustment' }
describe('goods in by hand', () => {
  it('⚠ a draft confirmed: asked, and booked by the answer', async () => {
    const id = await movementDraft(-0.95, INTO)
    expect(question(await call('POST', `/warehouse/movement/${id}/confirm`, {}))).toEqual([409, 'price_below_zero', asked()])
    expect(await s.level()).toEqual([100, 2])
    expect((await call('POST', `/warehouse/movement/${id}/confirm`, { takeBelowZero: true })).status).toBe(200)
    expect((await s.level())[0]).toBe(3300)
  })

  it('⚠ a role that sees no costs is asked of the goods, never told the price', async () => {
    const first = await call('POST', `/warehouse/movement/${await movementDraft(-0.95, INTO)}/confirm`, {}, 'clerk')
    expect([first.status, first.json.code, first.json.belowZero[0].quantity, first.json.belowZero[0].price]).toEqual([409, 'price_below_zero', 3200, undefined])
    expect(JSON.stringify(first.json)).not.toContain('0.95')
  })

  it('⚠ a goods receipt takes no price below zero at all, typed, edited or confirmed (owner, 2026-12-07)', async () => {
    const body = (unitCost: number) => ({ type: 'receipt', date: '2026-12-10', toWarehouseId: s.warehouseId, totalAmount: 0, lines: [{ productId: s.ids['Болт'], quantity: 5, unitCost, totalCost: 5 * unitCost }] })
    expect((await call('POST', '/warehouse/movement', body(-0.95))).status).toBe(422)
    const made = await call('POST', '/warehouse/movement', body(0.95))
    const id = String(made.json.stockMovement.id ?? made.json.stockMovement._id)
    expect((await call('POST', `/warehouse/movement/${id}/confirm`, {})).status).toBe(200)
    expect((await call('PUT', `/warehouse/movement/${id}`, { lines: body(-0.95).lines })).status).toBe(422)
    expect((await call('POST', `/warehouse/movement/${await movementDraft(-0.95)}/confirm`, { takeBelowZero: true })).json.code).toBe('negative_quantity_not_adjustment')
    expect(await s.level()).toEqual([105, 1.95])
  })

  // The API's own floor on a cost (422, above) stands before this one.
  it('⚠ its edit (`editBookedMovement`): asked in the edit\'s own words, nothing changed, and not again of what stood so', async () => {
    const id = await movementDraft(-0.95, INTO, 5), edit = (quantity: number, opts = {}) =>
      editBookedMovement(s.orgId, id, { lines: [{ productId: s.ids['Болт']!, quantity, unitCost: -0.95 }] }, s.uid, opts).then(r => [200, r!.stockMovement.lines[0]!.quantity], e => [e.status, e.body.code, e.body.belowZero])
    expect((await call('POST', `/warehouse/movement/${id}/confirm`, { takeBelowZero: true })).status).toBe(200)
    expect(await edit(5)).toEqual([200, 5])
    expect([await edit(7), (await s.level())[0]]).toEqual([[409, 'price_below_zero', asked(7)], 105])
    expect((await edit(7, { keepCosts: true }))[0]).toBe(200)
    expect([await edit(9, { takeBelowZero: true }), (await s.level())[0]]).toEqual([[200, 9], 109])
  })

  it('goods that leave, or move between our warehouses, bring nothing in', () => {
    const lines = [{ productId: 'p', quantity: 1, unitCost: -1 }]
    expect(movementComingIn({ toWarehouseId: 'b', lines })).toHaveLength(1)
    for (const sides of [{ fromWarehouseId: 'a' }, { fromWarehouseId: 'a', toWarehouseId: 'b' }, {}]) expect(movementComingIn({ ...sides, lines })).toEqual([])
  })
})

/** The paper's price read below zero, as a minus on it is. */
const belowZeroIn = (id: string) => DocFile.updateOne({ _id: id }, { $set: { 'analysis.mapped.lines.0.unitCost': -2 }, $unset: { 'analysis.mapped.lines.0.atAverage': 1 } })

describe('an import from a paper', () => {
  it('⚠ a bill (`/doc-import/commit`): asked before anything is made, and booked by the answer', async () => {
    const items = (options: Record<string, unknown> = {}) => ({ target: 'bill', items: [{ mapped: mapped(-0.95, '4000000101'), options: { convert: true, ...options } }] })
    const [first] = (await job('/doc-import/commit', items(), '/doc-import/task')).results
    expect([first.ok, first.code, first.belowZero]).toEqual([false, 'price_below_zero', asked()])
    expect(await Invoice.countDocuments({ orgId: s.orgId })).toBe(0)
    const [then] = (await job('/doc-import/commit', items({ takeBelowZero: true }), '/doc-import/task')).results
    expect([then.ok, then.error, (await s.level())[0]]).toEqual([true, undefined, 3300])
  })

  it('⚠ a goods receipt (`/doc-import/commit`): the same, and no article is repriced before the answer', async () => {
    const items = (options: Record<string, unknown> = {}) => ({ target: 'movement', items: [{ mapped: { type: 'receipt', toWarehouseId: s.warehouseId, date: '2026-12-10', lines: [{ productId: s.ids['Болт'], productName: 'Болт', quantity: 3200, unitCost: -0.95 }] }, options }] })
    const [first] = (await job('/doc-import/commit', items(), '/doc-import/task')).results
    expect([first.ok, first.code, first.belowZero, await StockMovement.countDocuments({ orgId: s.orgId })]).toEqual([false, 'price_below_zero', asked(), 0])
    const [then] = (await job('/doc-import/commit', items({ takeBelowZero: true }), '/doc-import/task')).results
    expect([then.ok, (await s.level())[0]]).toEqual([true, 3300])
  })

  it('⚠ drafts issued from the import (`/doc-import/convert`, `/bills/import/convert`)', async () => {
    const bill = await draft([line(3200, -0.95)]), second = await draft([line(3200, -0.95)]), note = await movementDraft(-0.95)
    for (const [path, body] of [
      ['/doc-import/convert', { target: 'bill', ids: [bill] }], ['/bills/import/convert', { invoiceIds: [second] }], ['/doc-import/convert', { target: 'movement', ids: [note] }],
    ] as const) {
      const was = (await s.level())[0]!
      const [first] = (await call('POST', path, body)).json.results
      expect([path, first.ok, first.code, first.belowZero, (await s.level())[0]]).toEqual([path, false, 'price_below_zero', asked(), was])
      const [then] = (await call('POST', path, { ...body, takeBelowZero: true })).json.results
      expect([path, then.ok, (await s.level())[0]]).toEqual([path, true, was + 3200])
    }
  })

  it('⚠ Files (`/files/:id/commit`, `/files/commit-batch`)', async () => {
    await s.article('Гайка')
    for (const [number, commit] of [
      ['3000702101', async (id: string, take: boolean) => job(`/files/${id}/commit`, take ? { takeBelowZero: true } : {})],
      ['3000702102', async (id: string, take: boolean) => (await job('/files/commit-batch', { docFileIds: [id], ...(take ? { takeBelowZero: [id] } : {}) })).results[0]],
    ] as const) {
      const id = await stored(s, [['Гайка', 10, 2]], number)
      await job(`/files/analyze-batch`, { docFileIds: [id] })
      await belowZeroIn(id)
      const first = await commit(id, false)
      expect([number, first.ok, first.code, first.belowZero?.[0]?.price]).toEqual([number, false, 'price_below_zero', -2])
      const then = await commit(id, true)
      expect([number, then.ok, then.error]).toEqual([number, true, undefined])
    }
  })
})
