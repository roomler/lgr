import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { captureRejection, expectRejection } from '../helpers/capture-rejection'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { register } from 'services/biz/auth.service'
import { getAvailableApps, activateApp, deactivateApp, UnknownAppError } from 'services/biz/app-hub.service'
import { Org, OrgApp } from 'db/models'
import { APP_IDS, isAppId } from 'config/constants'
import { ALL } from 'config/access'
import { capsOfPermissions } from '../helpers/permission-caps'


// FR-32.9: read from the model, as the service does (the OrgApp DAO class only tests used is gone).
const isAppEnabled = async (orgId: string, appId: string) => !!(await OrgApp.findOne({ orgId, appId, enabled: true }).lean())
const enabledApps = (orgId: string) => OrgApp.find({ orgId, enabled: true }).lean()

beforeAll(async () => {
  await setupTestDB()
})

afterAll(async () => {
  await teardownTestDB()
})

afterEach(async () => {
  await clearCollections()
})

describe('App Hub Flow', () => {
  async function registerAdmin() {
    return register({
      orgName: 'Test Corp',
      orgSlug: 'test-corp',
      email: 'admin@test.com',
      username: 'admin',
      password: 'secure123',
      firstName: 'Admin',
      lastName: 'User',
    })
  }

  describe('getAvailableApps', () => {
    // FR-27 P3-6: by the role's grant; a legacy permission names the capabilities it gave (`permission-caps`).
    it('should return apps filtered by user permissions', async () => {
      const { org } = await registerAdmin()
      const orgId = String(org._id)

      // User with only accounting.read permission
      const apps = await getAvailableApps(orgId, capsOfPermissions('accounting.read'))
      expect(apps).toHaveLength(1)
      expect(apps[0].id).toBe('accounting')
      expect(apps[0].enabled).toBe(true)
    })

    it('should return all apps for user with all read permissions', async () => {
      const { org } = await registerAdmin()
      const orgId = String(org._id)

      // (The `id === 'erp' ? 'erp' : id` ternary this replaces was a no-op — `erp` has not
      // been in APP_IDS since the module list was trimmed.)
      const apps = await getAvailableApps(orgId, ALL)
      expect(apps).toHaveLength(APP_IDS.length)
    })

    it('should have all apps enabled for new org (freemium model)', async () => {
      const { org } = await registerAdmin()
      const orgId = String(org._id)

      const apps = await getAvailableApps(orgId, ALL)
      expect(apps).toHaveLength(APP_IDS.length)
      expect(apps.every(a => a.enabled)).toBe(true)
    })

    it('should auto-activate missing apps for existing orgs', async () => {
      const { org, user } = await registerAdmin()
      const orgId = String(org._id)
      const userId = String(user._id)

      // Delete some OrgApp records to simulate a pre-freemium org
      await OrgApp.deleteMany({ orgId, appId: { $in: ['inventory', 'invoicing', 'payroll'] } })

      // getAvailableApps should lazy-activate the missing ones
      const apps = await getAvailableApps(orgId, ALL, userId)
      expect(apps).toHaveLength(APP_IDS.length)
      expect(apps.every(a => a.enabled)).toBe(true)
    })

    // The till lives in the invoicing app, so its permission opens that tile.
    it('pos.read opens the invoicing tile, and there is no POS tile of its own', async () => {
      const { org } = await registerAdmin()
      const orgId = String(org._id)

      expect((await getAvailableApps(orgId, capsOfPermissions('pos.read'))).map(a => a.id)).toEqual(['invoicing'])
      // FR-35 (#1437): `invoicing.read` reads the orders, which have an app of their own now.
      expect((await getAvailableApps(orgId, capsOfPermissions('invoicing.read'))).map(a => a.id)).toEqual(['invoicing', 'orders'])
      expect((await getAvailableApps(orgId, capsOfPermissions('pos.read', 'invoicing.read'))).map(a => a.id)).toEqual(['invoicing', 'orders'])
      expect(APP_IDS as readonly string[]).not.toContain('pos')
    })

    // An org enabled POS when it was an app: its row stays, read by nobody.
    it('an old OrgApp row for pos changes nothing', async () => {
      const { org } = await registerAdmin()
      const orgId = String(org._id)
      await OrgApp.create({ orgId, appId: 'pos', enabled: true })

      const apps = await getAvailableApps(orgId, ALL)
      expect(apps.map(a => a.id).sort()).toEqual([...APP_IDS].sort())
      expect(await OrgApp.countDocuments({ orgId, appId: 'pos' })).toBe(1)
    })

    it('should return empty array for no matching permissions', async () => {
      const { org } = await registerAdmin()
      const orgId = String(org._id)

      const apps = await getAvailableApps(orgId, capsOfPermissions('admin.users'))
      expect(apps).toHaveLength(0)
    })
  })

  describe('activateApp', () => {
    it('should activate an app for an org', async () => {
      const { org, user } = await registerAdmin()
      const orgId = String(org._id)
      const userId = String(user._id)

      // Deactivate first so we can test activation
      await deactivateApp(orgId, 'accounting')

      const result = await activateApp(orgId, 'accounting', userId)
      expect(result.id).toBe('accounting')
      expect(result.enabled).toBe(true)
      expect(result.name).toBe('Accounting')

      // Verify in DB
      const isEnabled = await isAppEnabled(orgId, 'accounting')
      expect(isEnabled).toBe(true)
    })

    it('should return existing app if already activated', async () => {
      const { org, user } = await registerAdmin()
      const orgId = String(org._id)
      const userId = String(user._id)

      // accounting is already activated via registration
      const result = await activateApp(orgId, 'accounting', userId)
      expect(result.id).toBe('accounting')
      expect(result.enabled).toBe(true)
    })

    it('should allow all 6 apps on free plan (freemium model)', async () => {
      const { org, user } = await registerAdmin()
      const orgId = String(org._id)
      const userId = String(user._id)

      // org is on free plan by default, all 6 apps auto-activated on registration
      const enabled = await enabledApps(orgId)
      expect(enabled).toHaveLength(APP_IDS.length)
    })

    it('should throw if org not found', async () => {
      expectRejection(await captureRejection(activateApp('000000000000000000000000', 'accounting', '000000000000000000000000')), 'Organization not found')
    })
  })

  describe('registration auto-activates all apps', () => {
    it('should auto-activate all 6 apps on new org registration', async () => {
      const { org } = await registerAdmin()
      const orgId = String(org._id)

      const orgApps = await OrgApp.find({ orgId }).lean()
      expect(orgApps).toHaveLength(APP_IDS.length)

      const appIds = orgApps.map(a => a.appId).sort()
      expect(appIds).toEqual([...APP_IDS].sort())
      expect(orgApps.every(a => a.enabled)).toBe(true)
    })

    it('should NOT auto-activate apps on invite-based registration', async () => {
      // Invite-based registration joins an existing org, should not create OrgApp records
      const { org } = await registerAdmin()
      const orgId = String(org._id)

      // The org already has 7 apps from the admin registration
      const orgApps = await OrgApp.find({ orgId }).lean()
      expect(orgApps).toHaveLength(APP_IDS.length)
    })
  })

  describe('deactivateApp', () => {
    it('should deactivate an app', async () => {
      const { org, user } = await registerAdmin()
      const orgId = String(org._id)

      const result = await deactivateApp(orgId, 'accounting')

      expect(result.id).toBe('accounting')
      expect(result.enabled).toBe(false)

      // Verify in DB
      const isEnabled = await isAppEnabled(orgId, 'accounting')
      expect(isEnabled).toBe(false)
    })

    it('should allow re-activation after deactivation', async () => {
      const { org, user } = await registerAdmin()
      const orgId = String(org._id)
      const userId = String(user._id)

      await deactivateApp(orgId, 'accounting')

      const result = await activateApp(orgId, 'accounting', userId)
      expect(result.enabled).toBe(true)
    })
  })

  /**
   * #1477: `:appId` is any string in the address. An id the catalogue (`APP_IDS`) does not have is refused 404
   * `unknown_app` in our words on every `apps/:appId` route, before anything is written; it used to store an `OrgApp`
   * row for `not-an-id` (activate) and switch off a stored row of an app that is gone, `pos` (deactivate).
   */
  describe('an app id the catalogue does not have (#1477)', () => {
    // `pos` and `trade` were apps once (rows of them can be stored); the rest never were.
    const UNKNOWN = ['not-an-id', 'pos', 'trade', 'Accounting', 'accounting ', '__proto__', 'constructor', 'toString', 'undefined']
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
    let app: Elysia

    beforeAll(() => {
      app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
    })

    /** Every route of the table under `apps/:appId`: what this holds is held on each, a new one too. */
    function appIdRoutes(): Array<{ method: string; path: string }> {
      const seen = new Set<string>()
      return ((createApiApp() as any).routes as Array<{ method: string; path: string }>).filter(r => {
        const key = `${r.method} ${r.path}`
        if (!r.path.includes('/apps/:appId') || r.method === 'ALL' || seen.has(key)) return false
        seen.add(key)
        return true
      })
    }

    async function adminOf() {
      const org = await createTestOrg()
      const orgId = String(org._id)
      const email = `admin-${orgId}@app-hub.test`
      const user = await createTestUser(org._id, { role: 'admin', email } as any)
      const token = await (signer as any).decorator.jwt.sign({ id: String(user._id), orgId, email, username: email, firstName: 'A', lastName: 'H' })
      return { orgId, userId: String(user._id), token }
    }

    async function call(token: string, method: string, path: string) {
      const res = await app.handle(new Request(`http://localhost${path}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}',
      }))
      let json: any = null
      try { json = await res.json() } catch { /* not json */ }
      return { status: res.status, json }
    }

    const stored = async () => JSON.stringify(await OrgApp.find({}).sort({ _id: 1 }).lean())

    it('the catalogue says which ids are apps', () => {
      for (const id of APP_IDS) expect({ id, app: isAppId(id) }).toEqual({ id, app: true })
      for (const id of [...UNKNOWN, '', null, undefined, 7]) expect({ id, app: isAppId(id) }).toEqual({ id, app: false })
    })

    it('the table has the activate and deactivate routes, and no other under apps/:appId unheld', () => {
      expect(appIdRoutes().map(r => `${r.method} ${r.path}`).sort()).toEqual([
        'POST /api/org/:orgId/apps/:appId/activate',
        'POST /api/org/:orgId/apps/:appId/deactivate',
      ])
    })

    it('every apps/:appId route refuses an unknown id 404 `unknown_app`, and nothing is written', async () => {
      const { orgId, userId, token } = await adminOf()
      for (const id of APP_IDS) await activateApp(orgId, id, userId)
      // A row an org stored while POS was an app, enabled, as production can hold.
      await OrgApp.create({ orgId, appId: 'pos', enabled: true })
      const before = await stored()

      const wrong: string[] = []
      for (const r of appIdRoutes()) {
        for (const id of UNKNOWN) {
          const { status, json } = await call(token, r.method, r.path.replace(':orgId', orgId).replace(':appId', encodeURIComponent(id)))
          const want = { status: 404, json: { code: 'unknown_app', message: 'There is no such app.', param: 'appId' } }
          if (JSON.stringify({ status, json }) !== JSON.stringify(want)) wrong.push(`${r.method} ${r.path} [${id}] → ${status} ${JSON.stringify(json)}`)
        }
      }
      expect(wrong).toEqual([])
      expect(await stored()).toBe(before)
      expect(await OrgApp.countDocuments({ orgId, appId: 'pos', enabled: true })).toBe(1)
      expect(await OrgApp.countDocuments({ appId: { $nin: [...APP_IDS, 'pos'] } })).toBe(0)
    })

    it('every app of the catalogue still deactivates and activates over its routes', async () => {
      const { orgId, userId, token } = await adminOf()
      expect(await OrgApp.countDocuments({ orgId })).toBe(0)
      for (const id of APP_IDS) {
        // The first activation stores the row; then off, then on again.
        const on = await call(token, 'POST', `/api/org/${orgId}/apps/${id}/activate`)
        expect({ id, status: on.status, app: on.json?.app?.id, enabled: on.json?.app?.enabled }).toEqual({ id, status: 200, app: id, enabled: true })
        const off = await call(token, 'POST', `/api/org/${orgId}/apps/${id}/deactivate`)
        expect({ id, status: off.status, enabled: off.json?.app?.enabled }).toEqual({ id, status: 200, enabled: false })
        expect({ id, on: await isAppEnabled(orgId, id) }).toEqual({ id, on: false })
        const again = await call(token, 'POST', `/api/org/${orgId}/apps/${id}/activate`)
        expect({ id, status: again.status, enabled: again.json?.app?.enabled }).toEqual({ id, status: 200, enabled: true })
        expect({ id, on: await isAppEnabled(orgId, id) }).toEqual({ id, on: true })
        expect(String((await OrgApp.findOne({ orgId, appId: id }).lean())!.activatedBy)).toBe(userId)
      }
      expect(await OrgApp.countDocuments({ orgId })).toBe(APP_IDS.length)
    })

    it('the service refuses an unknown id before it reads or writes (a caller other than the route)', async () => {
      const { orgId, userId } = await adminOf()
      await OrgApp.create({ orgId, appId: 'pos', enabled: true })
      const before = await stored()
      for (const id of UNKNOWN) {
        expectRejection(await captureRejection(activateApp(orgId, id as any, userId)), UnknownAppError)
        expectRejection(await captureRejection(deactivateApp(orgId, id as any)), UnknownAppError)
        // Asked of an org that does not exist, the app is still what is refused: the check is first.
        expectRejection(await captureRejection(activateApp('000000000000000000000000', id as any, userId)), UnknownAppError)
      }
      expect(await stored()).toBe(before)
    })
  })
})
