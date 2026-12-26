import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Org, Role, User, type IUser } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { can, grantOfRole, sameGrant, templateGrant } from 'config/access'
import { rolesFromSets } from 'migrations/migrations/0015-roles-from-sets'

/**
 * FR-13.26 P2 (owner, 2026-12-13): `backup.restore` is given and taken away by the org's OWNER only (the person whose
 * membership is `Org.ownerId`), on any role, the Administrator's included; anyone else who would change it is refused
 * (403 `owner_only_capability`), on create and on update. The owner's switch (`ownerCaps`) changes nothing else of a
 * role, and bumps its version (FR-27.5).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let org: any
let orgId: string
const people: Record<string, IUser> = {}
const tokens: Record<string, string> = {}
const RESTORE = 'backup.restore'

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api${path.startsWith('/auth') ? '' : `/org/${orgId}`}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

const sign = async (key: string) => { tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(people[key]._id).exec())!)) }
const builtin = async (key: string) => (await Role.findOne({ orgId: org._id, templateKey: key }).lean().exec()) as any
const stored = async (id: unknown) => (await Role.findById(id).lean().exec()) as any

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  org = await createTestOrg({ slug: 'owner-granted' } as any)
  orgId = String(org._id)
  for (const [key, role] of [['owner', 'admin'], ['admin2', 'admin'], ['clerk', 'member']] as const) {
    people[key] = await createTestUser(org._id, { role, username: key, email: `${key}@owner-granted.test` } as any)
  }
  await rolesFromSets.up({ db: mongoose.connection.db as any, log: () => {}, orgFilter: {} })
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles', ownerId: people.owner._id } }).exec()
  for (const key of Object.keys(people)) await sign(key)
}, 60_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('the Administrator role and the owner-granted switch', () => {
  it('tells the editor who the owner is', async () => {
    const admin = await builtin('admin')
    expect((await call('GET', `/roles/${admin._id}`, tokens.owner)).json.isOwner).toBe(true)
    expect((await call('GET', `/roles/${admin._id}`, tokens.admin2)).json.isOwner).toBe(false)
  })

  it('refuses another Administrator who would give it, and changes nothing', async () => {
    const admin = await builtin('admin')
    const r = await call('PUT', `/roles/${admin._id}`, tokens.admin2, { ownerCaps: [RESTORE] })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('owner_only_capability')
    const after = await stored(admin._id)
    expect(after.caps ?? []).toEqual(admin.caps ?? [])
    expect(after.version ?? 1).toBe(admin.version ?? 1)
  })

  it('lets the owner give it to the Administrator (their own role), which stays `all`, with a new version', async () => {
    const admin = await builtin('admin')
    const r = await call('PUT', `/roles/${admin._id}`, tokens.owner, { ownerCaps: [RESTORE] })
    expect(r.status).toBe(200)
    expect(r.json.role).toMatchObject({ all: true, caps: [RESTORE], locked: true })
    const after = await stored(admin._id)
    expect(after.all).toBe(true)
    expect(after.caps).toEqual([RESTORE])
    expect(after.version).toBe((admin.version ?? 1) + 1)
    expect(after.edited ?? false).toBe(admin.edited ?? false)
    expect(can(grantOfRole(after), RESTORE)).toBe(true)
    // `/auth/me` answers it, so the SPA's live grant holds it beside `all`.
    const me = await call('GET', '/auth/me', tokens.admin2)
    expect(me.json.access).toMatchObject({ all: true, caps: [RESTORE] })
  })

  it('keeps the Administrator otherwise locked, for the owner too', async () => {
    const admin = await builtin('admin')
    const r = await call('PUT', `/roles/${admin._id}`, tokens.owner, { caps: ['sales-docs.view'] })
    expect([r.status, r.json.code]).toEqual([409, 'administrator_role_fixed'])
    const alone = await call('PUT', `/roles/${admin._id}`, tokens.owner, { ownerCaps: [RESTORE], name: 'Boss' })
    expect([alone.status, alone.json.code]).toEqual([422, 'owner_caps_alone'])
    const foreign = await call('PUT', `/roles/${admin._id}`, tokens.owner, { ownerCaps: ['sales-docs.view'] })
    expect([foreign.status, foreign.json.code]).toEqual([422, 'not_owner_granted'])
  })

  it('lets the owner take it away again', async () => {
    const admin = await builtin('admin')
    const r = await call('PUT', `/roles/${admin._id}`, tokens.owner, { ownerCaps: [] })
    expect(r.status).toBe(200)
    const after = await stored(admin._id)
    expect(after.caps).toEqual([])
    expect(after.version).toBe((admin.version ?? 1) + 1)
    expect(can(grantOfRole(after), RESTORE)).toBe(false)
  })
})

describe('other roles', () => {
  it('a built-in role keeps following its template when the owner gives it', async () => {
    const accountant = await builtin('accountant')
    const r = await call('PUT', `/roles/${accountant._id}`, tokens.owner, { ownerCaps: [RESTORE] })
    expect(r.status).toBe(200)
    const after = await stored(accountant._id)
    expect(after.edited ?? false).toBe(false)
    const grant = grantOfRole(after)
    expect(can(grant, RESTORE)).toBe(true)
    expect(sameGrant({ caps: new Set([...(grant.all ? [] : grant.caps)].filter(c => c !== RESTORE)) }, templateGrant('accountant'))).toBe(true)
  })

  it('the NRA Auditor stays locked', async () => {
    const auditor = await builtin('nra_auditor')
    const r = await call('PUT', `/roles/${auditor._id}`, tokens.owner, { ownerCaps: [RESTORE] })
    expect([r.status, r.json.code]).toEqual([409, 'nra_auditor_role_fixed'])
  })

  it('creating a role that holds it is the owner\'s only', async () => {
    const refused = await call('POST', '/roles', tokens.admin2, { name: 'Restorer A', caps: ['sales-docs.view', RESTORE] })
    expect([refused.status, refused.json.code]).toEqual([403, 'owner_only_capability'])
    expect(await Role.exists({ orgId: org._id, name: 'Restorer A' })).toBeNull()
    const made = await call('POST', '/roles', tokens.owner, { name: 'Restorer', caps: ['sales-docs.view', RESTORE] })
    expect(made.status).toBe(200)
    expect(made.json.role.caps).toContain(RESTORE)
  })

  it('another Administrator edits the rest of such a role, but neither adds it nor takes it away', async () => {
    const role: any = await Role.findOne({ orgId: org._id, name: 'Restorer' }).lean().exec()
    const kept = await call('PUT', `/roles/${role._id}`, tokens.admin2, { caps: ['sales-docs.view', 'contacts.view', RESTORE] })
    expect(kept.status).toBe(200)
    expect(kept.json.role.caps).toEqual(expect.arrayContaining(['contacts.view', RESTORE]))
    const removed = await call('PUT', `/roles/${role._id}`, tokens.admin2, { caps: ['sales-docs.view'] })
    expect([removed.status, removed.json.code]).toEqual([403, 'owner_only_capability'])
    expect((await stored(role._id)).caps).toContain(RESTORE)
    const copied = await call('POST', '/roles', tokens.admin2, { name: 'Copy', from: { roleId: String(role._id) } })
    expect([copied.status, copied.json.code]).toEqual([403, 'owner_only_capability'])
    const custom = await Role.create({ orgId: org._id, name: 'Plain', isBuiltin: false, all: false, caps: ['sales-docs.view'], version: 1 })
    const added = await call('PUT', `/roles/${custom._id}`, tokens.admin2, { caps: ['sales-docs.view', RESTORE] })
    expect([added.status, added.json.code]).toEqual([403, 'owner_only_capability'])
    const viaSwitch = await call('PUT', `/roles/${custom._id}`, tokens.admin2, { ownerCaps: [RESTORE] })
    expect([viaSwitch.status, viaSwitch.json.code]).toEqual([403, 'owner_only_capability'])
  })

  it('a copy of the Administrator holds every capability but the owner-granted one', async () => {
    const admin = await builtin('admin')
    const r = await call('POST', '/roles', tokens.admin2, { name: 'Admin copy', from: { roleId: String(admin._id) } })
    expect(r.status).toBe(200)
    expect(r.json.role.caps).not.toContain(RESTORE)
  })
})
