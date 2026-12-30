import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { accessRuleFor } from 'config/access'
import { orgRouteRest } from 'services/biz/route-permission'
import { KEYED_PARAMS, NO_SUCH_RECORD, idParamsOf, isIdStyleParam } from 'services/biz/route-ids'

/**
 * #1474: an org route whose address carries an id that cannot name a record answers 404 in our words, from one
 * place (`services/biz/route-ids.ts`, asked by the session plugins' transform hook), never a CastError as a 500.
 * Seen on a live shop: `GET /invoices/undefined` → `Cast to ObjectId failed for value "undefined"`, logged at error
 * level. The property is over the real route table, as `read-permission.flow` is:
 *
 *   - every route under an org with an id-style parameter (`:id`, `:xxxId`) answers 404 `no_such_record` to
 *     `undefined` and to `not-an-id` in each of them, a write too (the hook runs before the body is validated);
 *   - every such route has its rule in `config/access/routes.ts`;
 *   - a parameter that holds another kind of key (`KEYED_PARAMS`) names a route that exists, and its key passes;
 *   - a caller the route refuses is refused first: 403, never a word about the id.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NO_SUCH_ID = '0123456789abcdef01234567'
const MALFORMED = ['undefined', 'not-an-id'] as const
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

let app: Elysia
let orgId: string
const tokens: Record<string, string> = {}

interface Route { method: string; path: string }

function orgRoutes(): Route[] {
  const routes = (createApiApp() as any).routes as Route[]
  const seen = new Set<string>()
  return routes.filter(r => {
    const key = `${r.method} ${r.path}`
    if (seen.has(key) || orgRouteRest(r.path) === null || r.method === 'ALL') return false
    seen.add(key)
    return true
  })
}

/** The route's address with `param` set to `value`, every other id a well-formed one that names nothing. */
function addressOf(path: string, param: string, value: string): string {
  return path.replace(':orgId', orgId).replace(/:([A-Za-z][A-Za-z0-9]*)/g, (_m, name: string) => (name === param ? encodeURIComponent(value) : NO_SUCH_ID))
}

async function call(method: string, path: string, token: string) {
  const writes = !['GET', 'HEAD', 'OPTIONS'].includes(method)
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(writes ? { 'content-type': 'application/json' } : {}) },
    ...(writes ? { body: '{}' } : {}),
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org = await createTestOrg()
  orgId = String(org._id)
  for (const role of ['admin', 'warehouse_manager']) {
    const email = `${role}@malformed-id.test`
    const user = await createTestUser(org._id, { role, email } as any)
    tokens[role] = await (signer as any).decorator.jwt.sign({
      id: String(user._id), orgId, email, username: role, firstName: 'M', lastName: 'I',
    })
  }
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

describe('an id in an org address that cannot name a record (#1474)', () => {
  it('the route table has id-style routes, and each has its rule', () => {
    const withIds = orgRoutes().filter(r => idParamsOf(r.path).length)
    expect(withIds.length).toBeGreaterThan(200)
    const ruleless = withIds.filter(r => !accessRuleFor(r.method, orgRouteRest(r.path)!)).map(r => `${r.method} ${r.path}`)
    expect(ruleless).toEqual([])
  })

  it('every such route answers 404 in our words to `undefined` and `not-an-id`, a write too', async () => {
    const wrong: string[] = []
    let asked = 0
    for (const r of orgRoutes()) {
      for (const { name, shape } of idParamsOf(r.path)) {
        if (!shape) continue
        for (const value of MALFORMED) {
          asked++
          const { status, json } = await call(r.method, addressOf(r.path, name, value), tokens.admin)
          if (status !== 404 || json?.code !== NO_SUCH_RECORD || json?.param !== name || !json?.message) {
            wrong.push(`${r.method} ${r.path} [${name}=${value}] → ${status} ${JSON.stringify(json)?.slice(0, 160)}`)
          }
        }
      }
    }
    expect(asked).toBeGreaterThan(400)
    expect(wrong).toEqual([])
  }, 300_000)

  it('the GET of the live shop answers 404 `no_such_record`, not a cast error', async () => {
    const { status, json } = await call('GET', `/api/org/${orgId}/invoices/undefined`, tokens.admin)
    expect(status).toBe(404)
    expect(json).toEqual({ code: NO_SUCH_RECORD, message: 'Not found: this address names no record.', param: 'id' })
  })

  it('a well-formed id that names nothing still reaches the handler, which says what it is', async () => {
    const { status, json } = await call('GET', `/api/org/${orgId}/invoices/${NO_SUCH_ID}`, tokens.admin)
    expect(status).toBe(404)
    expect(json?.code).not.toBe(NO_SUCH_RECORD)
    expect(json?.message).toBe('Invoice not found')
  })

  /**
   * A real key of each route whose id-style parameter is another kind of key. Both ways: an entry of `KEYED_PARAMS`
   * needs its key here, and a key here needs its entry, or the guard would refuse a server's or a report's address.
   */
  const REAL_KEYS: Record<string, string> = {
    'apps/:appId/activate': 'accounting',
    'apps/:appId/deactivate': 'accounting',
    'reports/:id/run': 'stock-levels',
    'reports/:id/export': 'stock-levels',
    'supto/export/:tableId': '18.1',
    'nodes/:id': 'master-abcdefghijklmnop',
    'nodes/:id/relays': 'master-abcdefghijklmnop',
    'nodes/:id/revoke': 'master-abcdefghijklmnop',
    'nodes/:id/ask': 'master-abcdefghijklmnop',
    'nodes/:id/ask/take-back': 'master-abcdefghijklmnop',
  }

  it('every keyed parameter names a route of the table, and its real key passes', async () => {
    expect(KEYED_PARAMS.map(k => k.route).sort()).toEqual(Object.keys(REAL_KEYS).sort())
    const routes = orgRoutes()
    for (const k of KEYED_PARAMS) {
      expect({ k: k.route, isId: isIdStyleParam(k.param) }).toEqual({ k: k.route, isId: true })
      const matching = routes.filter(r => orgRouteRest(r.path) === k.route && r.path.includes(`:${k.param}`))
      expect({ k: k.route, found: matching.length > 0 }).toEqual({ k: k.route, found: true })
      for (const r of matching) {
        const passed = await call(r.method, addressOf(r.path, k.param, REAL_KEYS[k.route]), tokens.admin)
        expect({ route: `${r.method} ${r.path}`, code: passed.json?.code }).not.toEqual({ route: `${r.method} ${r.path}`, code: NO_SUCH_RECORD })
      }
    }
  })

  it("a server's address takes a node id, and `undefined` there is refused too", async () => {
    const { status, json } = await call('GET', `/api/org/${orgId}/nodes/undefined`, tokens.admin)
    expect(status).toBe(404)
    expect(json?.code).toBe(NO_SUCH_RECORD)
    const named = await call('GET', `/api/org/${orgId}/nodes/master-abcdefghijklmnop`, tokens.admin)
    expect(named.status).toBe(404)
    expect(named.json?.message).toBe('Server not found')
  })

  it('a caller the route refuses is told that first (403), never whether the id is well formed', async () => {
    const { status, json } = await call('GET', `/api/org/${orgId}/payroll/employee/undefined`, tokens.warehouse_manager)
    expect(status).toBe(403)
    expect(json?.code).not.toBe(NO_SUCH_RECORD)
  })

  it('an anonymous caller is 401, before anything about the id', async () => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/invoices/undefined`))
    expect(res.status).toBe(401)
  })
})
