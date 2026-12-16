import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'

import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Org, User, type IUser } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { rolesFromSets } from 'migrations/migrations/0015-roles-from-sets'

/**
 * FR-34 (#1324) — the profitability report through the reports routes: the cost figures decide whether it is offered
 * (FR-34.3), bills whether its supplier dimensions are (FR-34.6, 403 `capability_required` on run and export), the
 * handler's own parameter check answers 422, and the base rows are capped at the workbook's cap (FR-34.7).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let orgId: string
const people: Record<string, IUser> = {}
const tokens: Record<string, string> = {}

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  let json: any = null
  try { json = await res.clone().json() } catch { /* not json */ }
  return { status: res.status, json, type: res.headers.get('content-type') }
}

const sign = async (key: string) => { tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(people[key]._id).exec())!)) }
const MAY = { preset: 'custom', from: '2026-05-01', to: '2026-05-31' }
const catalogEntry = async (key: string) => ((await call('GET', '/reports/catalog', tokens[key])).json?.reports ?? []).find((r: any) => r.id === 'profitability')
const dims = (entry: any) => entry?.params.find((p: any) => p.key === 'groupBy')?.options.map((o: any) => o.value)

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org = await createTestOrg({ slug: 'profitability-access' } as any)
  orgId = String(org._id)
  people.admin = await createTestUser(org._id, { role: 'admin', username: 'admin', email: 'admin@profitability.test' } as any)
  people.counter = await createTestUser(org._id, { role: 'member', username: 'counter', email: 'counter@profitability.test' } as any)
  people.shelf = await createTestUser(org._id, { role: 'member', username: 'shelf', email: 'shelf@profitability.test' } as any)
  await rolesFromSets.up({ db: mongoose.connection.db as any, log: () => {}, orgFilter: {} })
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
  for (const key of Object.keys(people)) await sign(key)
  // Reads the movements and their costs, exports, and reads no bill.
  const counter = await call('POST', '/roles', tokens.admin, {
    name: 'Counter', caps: ['reports.view', 'reports.export', 'movements.view', 'products.view', 'products.costs'],
  })
  expect(counter.json.role.caps).not.toContain('bills.view')
  // The same without the cost figures.
  const shelf = await call('POST', '/roles', tokens.admin, { name: 'Shelf', caps: ['reports.view', 'movements.view', 'products.view'] })
  expect(shelf.json.role.caps).not.toContain('products.costs')
  expect((await call('PUT', `/user/${people.counter._id}`, tokens.admin, { roleId: counter.json.role.id })).status).toBe(200)
  expect((await call('PUT', `/user/${people.shelf._id}`, tokens.admin, { roleId: shelf.json.role.id })).status).toBe(200)
}, 60_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('profitability — who is offered what', () => {
  it('an admin: the report, every dimension, a run with its caps and an export', async () => {
    const entry = await catalogEntry('admin')
    expect(entry).toMatchObject({ view: 'custom', route: '/profitability', category: 'inventory', icon: 'mdi-finance' })
    expect(dims(entry)).toEqual(['product', 'productTag', 'client', 'clientTag', 'supplier', 'supplierTag'])
    const ran = await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, groupBy: ['supplier', 'product'] } })
    expect(ran.status).toBe(200)
    expect(ran.json.meta).toMatchObject({ cap: 50_000, groupBy: ['supplier', 'product'], dict: { products: {}, contacts: {} } })
    const file = await call('POST', '/reports/profitability/export', tokens.admin, { format: 'xlsx', params: { period: MAY, groupBy: ['supplier'] } })
    expect(file.status).toBe(200)
    expect(file.type).toContain('spreadsheetml')
  })

  it('a role without bills: no supplier dimension offered, and a run or export that asks for one is 403', async () => {
    expect(dims(await catalogEntry('counter'))).toEqual(['product', 'productTag', 'client', 'clientTag'])
    for (const groupBy of [['supplier'], ['product', 'supplierTag']]) {
      const ran = await call('POST', '/reports/profitability/run', tokens.counter, { params: { period: MAY, groupBy } })
      expect(ran.status).toBe(403)
      expect(ran.json).toMatchObject({ code: 'capability_required', capabilities: ['bills.view'] })
    }
    const file = await call('POST', '/reports/profitability/export', tokens.counter, { format: 'xlsx', params: { period: MAY, groupBy: ['supplier'] } })
    expect(file.status).toBe(403)
    expect(file.json.code).toBe('capability_required')
    // FR-34.20: the Products list's supplier filter, as the list refuses it.
    const supplierId = String(new mongoose.Types.ObjectId())
    for (const productFilter of [{ supplierId }, { noSupplier: 'true' }]) {
      const filtered = await call('POST', '/reports/profitability/run', tokens.counter, { params: { period: MAY, productFilter } })
      expect(filtered.status).toBe(403)
      expect(filtered.json).toMatchObject({ code: 'capability_required', capabilities: ['bills.view'] })
    }
    const filteredFile = await call('POST', '/reports/profitability/export', tokens.counter, { format: 'xlsx', params: { period: MAY, productFilter: { supplierId } } })
    expect(filteredFile.status).toBe(403)
    expect((await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, productFilter: { supplierId } } })).status).toBe(200)
    expect((await call('POST', '/reports/profitability/run', tokens.counter, { params: { period: MAY, groupBy: ['client', 'productTag'] } })).status).toBe(200)
  })

  it('a role without the cost figures is not offered the report, and its run is 404', async () => {
    expect(await catalogEntry('shelf')).toBeUndefined()
    expect((await call('POST', '/reports/profitability/run', tokens.shelf, { params: { period: MAY } })).status).toBe(404)
  })

  it('a dimension twice is 422, as any parameter the registry refuses', async () => {
    const ran = await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, groupBy: ['client', 'client'] } })
    expect(ran.status).toBe(422)
    expect((await call('POST', '/reports/profitability/run', tokens.admin, { params: { period: MAY, groupBy: ['warehouse'] } })).status).toBe(422)
  })
})
