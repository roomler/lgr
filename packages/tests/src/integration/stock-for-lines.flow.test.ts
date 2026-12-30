import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'

import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { STOCK_IDS_PER_REQUEST } from 'config/stock-lines'
import { mongoose } from 'db/connection'
import { Org, Product, StockLevel, User, Warehouse } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { rolesFromSets } from 'migrations/migrations/0015-roles-from-sets'

/**
 * #1833: `GET /warehouse/stock-level/for-lines`, the levels of a form's articles in one warehouse, in one request. Every
 * figure is the one the list answers for the article alone (`?productId=&warehouseId=&size=1`), which the movement form
 * asked line by line; and a role sees no more of it than of the list.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let orgId = ''
let otherOrg: any
const tokens: Record<string, string> = {}
const wh: Record<string, string> = {}
const ids: Record<string, string> = {}
const newId = () => new mongoose.Types.ObjectId()

async function get(path: string, who = 'admin') {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/warehouse${path}`, { headers: tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {} }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}
const forLines = (productIds: string[], warehouseId: string, who?: string) =>
  get(`/stock-level/for-lines?warehouseId=${warehouseId}&productIds=${productIds.join(',')}`, who)

/** What the form showed and filled in from the list's one row: absent, or its figures. */
const FIGURES = ['quantity', 'availableQuantity', 'avgCost']
const figures = (row: any) => (row ? Object.fromEntries(FIGURES.filter(k => k in row).map(k => [k, row[k]])) : undefined)

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org: any = await createTestOrg({ slug: 'stock-for-lines' } as any)
  orgId = String(org._id)
  otherOrg = await createTestOrg({ slug: 'stock-for-lines-other' } as any)
  const people: Record<string, any> = {
    admin: await createTestUser(org._id, { role: 'admin', username: 'admin', email: 'admin@stock-for-lines.test' } as any),
    clerk: await createTestUser(org._id, { role: 'member', username: 'clerk', email: 'clerk@stock-for-lines.test' } as any),
    outsider: await createTestUser(org._id, { role: 'member', username: 'outsider', email: 'outsider@stock-for-lines.test' } as any),
  }
  await rolesFromSets.up({ db: mongoose.connection.db as any, log: () => {}, orgFilter: {} })
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
  const sign = async (key: string) => { tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(people[key]._id).exec())!)) }
  for (const key of Object.keys(people)) await sign(key)
  for (const [key, caps] of [['clerk', ['stock-levels.lookup', 'products.view']], ['outsider', ['crm.view']]] as const) {
    const send = (method: string, path: string, body: unknown) => app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${tokens.admin}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    const made: any = await (await send('POST', '/roles', { name: `Role ${key}`, caps })).json()
    expect(made.role?.caps ?? made).not.toContain('products.costs')
    expect((await send('PUT', `/user/${people[key]._id}`, { roleId: made.role.id })).status).toBe(200)
  }

  for (const [key, of] of [['main', org], ['second', org], ['foreign', otherOrg]] as const) {
    wh[key] = String((await Warehouse.create({ orgId: of._id, code: key, name: key, type: 'warehouse' } as any))._id)
  }
  const article = async (key: string, of: any = org, more: Record<string, unknown> = {}) => {
    ids[key] = String((await Product.create({ orgId: of._id, sku: key, name: `Article ${key}`, category: 'General', type: 'goods', unit: 'pcs', ...more } as any))._id)
  }
  for (const key of ['plain', 'held', 'crumb', 'minus', 'zero', 'elsewhere', 'none']) await article(key)
  await article('off', org, { isActive: false, deactivatedAt: new Date() })
  await article('theirs', otherOrg)
  ids.gone = String(newId())
  ids.unknown = String(newId())
  const level = (key: string, warehouse: string, figures: Record<string, number>, of: any = org) =>
    StockLevel.create({ orgId: of._id, productId: ids[key], warehouseId: wh[warehouse], reservedQuantity: 0, ...figures } as any)
  await level('plain', 'main', { quantity: 12, availableQuantity: 12, avgCost: 2.5 })
  await level('plain', 'second', { quantity: 700, availableQuantity: 700, avgCost: 9 })
  await level('held', 'main', { quantity: 10, reservedQuantity: 6, availableQuantity: 4, avgCost: 1.25 })
  await level('minus', 'main', { quantity: -3, availableQuantity: -3, avgCost: 0 })
  await level('zero', 'main', { quantity: 0, availableQuantity: 0, avgCost: 4 })
  await level('elsewhere', 'second', { quantity: 5, availableQuantity: 5, avgCost: 1 })
  await level('off', 'main', { quantity: 8, availableQuantity: 8, avgCost: 3 })
  await level('gone', 'main', { quantity: 2, availableQuantity: 2, avgCost: 6 })
  await level('theirs', 'foreign', { quantity: 99, availableQuantity: 99, avgCost: 99 }, otherOrg)
  // As a level written before the available quantity was kept, past the model.
  await StockLevel.collection.insertOne({ orgId: org._id, productId: new mongoose.Types.ObjectId(ids.crumb), warehouseId: new mongoose.Types.ObjectId(wh.main), quantity: 40.74000000000001, avgCost: 1 } as any)
}, 60_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('the levels of a form\'s articles in one request (#1833)', () => {
  it('each article\'s figures are the list\'s own for it alone, in both warehouses, whoever asks', async () => {
    const all = Object.values(ids)
    let levels = 0
    for (const who of ['admin', 'clerk']) for (const warehouse of ['main', 'second', 'foreign']) {
      const { status, json } = await forLines(all, wh[warehouse], who)
      expect(status).toBe(200)
      const answered = new Map<string, any>(json.levels.map((l: any) => [l.productId, l]))
      expect(answered.size).toBe(json.levels.length)
      for (const [key, id] of Object.entries(ids)) {
        const list = await get(`/stock-level?productId=${id}&warehouseId=${wh[warehouse]}&size=1`, who)
        expect(list.status).toBe(200)
        expect([who, warehouse, key, figures(answered.get(id))]).toEqual([who, warehouse, key, figures(list.json.stockLevels[0])])
        if (answered.has(id)) levels++
      }
    }
    // Seven articles have a level in main and two in second, for each of the two people; none in another org's warehouse.
    expect(levels).toBe(2 * (7 + 2))
  })

  it('says what is reserved, a deactivated article and one that is gone, and nothing for an article without a level', async () => {
    const { json } = await forLines([ids.held, ids.off, ids.gone, ids.none, ids.elsewhere], wh.main)
    const by = Object.fromEntries(json.levels.map((l: any) => [l.productId, [l.quantity, l.availableQuantity]]))
    expect(by).toEqual({ [ids.held]: [10, 4], [ids.off]: [8, 8], [ids.gone]: [2, 2] })
  })

  it('a role without the cost figures gets none, and no answer carries more than the figures', async () => {
    const mine = await forLines([ids.plain, ids.held], wh.main)
    expect(mine.json.levels.map((l: any) => Object.keys(l).sort())).toEqual(Array(2).fill(['availableQuantity', 'avgCost', 'productId', 'quantity']))
    const clerks = await forLines([ids.plain, ids.held], wh.main, 'clerk')
    expect(clerks.status).toBe(200)
    expect(clerks.json.levels.map((l: any) => Object.keys(l).sort())).toEqual(Array(2).fill(['availableQuantity', 'productId', 'quantity']))
  })

  it('is refused to whoever the list is refused to', async () => {
    expect([(await get('/stock-level', 'outsider')).status, (await forLines([ids.plain], wh.main, 'outsider')).status]).toEqual([403, 403])
    expect((await forLines([ids.plain], wh.main, 'nobody')).status).toBe(401)
  })

  it('another organization\'s warehouse or article answers nothing', async () => {
    expect((await forLines([ids.theirs, ids.plain], wh.foreign)).json).toEqual({ levels: [] })
    expect((await forLines([ids.theirs], wh.main)).json).toEqual({ levels: [] })
  })

  it('takes a limited number of articles, and only ids', async () => {
    const some = (n: number) => Array.from({ length: n }, () => String(newId()))
    expect((await forLines(some(STOCK_IDS_PER_REQUEST), wh.main)).status).toBe(200)
    expect((await forLines(some(STOCK_IDS_PER_REQUEST + 1), wh.main)).status).toBe(422)
    for (const query of ['', `warehouseId=${wh.main}`, `productIds=${ids.plain}`, `warehouseId=${wh.main}&productIds=`, `warehouseId=undefined&productIds=${ids.plain}`, `warehouseId=${wh.main}&productIds=${ids.plain},nope`]) {
      expect([query, (await get(`/stock-level/for-lines?${query}`)).status]).toEqual([query, 422])
    }
  })
})
