import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import type { Types } from 'mongoose'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser, createTestWarehouse } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, Org, OrgHome, User, Warehouse } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { WAREHOUSE_COLORS, warehouseFill, warehouseInk } from 'config/warehouse-colors'

/**
 * The org menu names a shop by its own warehouse (owner, 2026-12-13): the company's two shops are two orgs of one
 * name, told apart by their default warehouse („Пазарджик", „София") in that warehouse's colour.
 *
 * What the menu needs from the server: every org of the list carries `warehouse: { name, color? }` (its default
 * warehouse that is active and keeps stock here; of several, the oldest; none: no key), read in ONE query for all the
 * person's orgs; a membership kept on its server carries none; every way into an org and `/auth/me` say it for the org
 * entered; and the user menu's role comes with the grant (`access.role.display`). The colour is a palette key, never
 * anything else (422).
 */

let app: Elysia
const PW = crypto.randomUUID()
let seq = 0

beforeAll(async () => {
  await setupTestDB()
  await Identity.init()
  await User.init()
  app = new Elysia().use(createApiApp())
}, 120_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(() => {
  forgetAllHomes()
})

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  const res = await app.handle(
    new Request(`http://localhost/api${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  )
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}

/** An org named as the company is: both shops carry this one name. */
async function shop(prefix: string) {
  const o = await createTestOrg({ slug: `${prefix}-${Date.now()}-${++seq}`, name: 'Fixture Trading Ltd' } as any)
  return { id: String(o._id), slug: o.slug as string, _id: o._id as Types.ObjectId }
}

/** One person, with an admin membership in each org. */
async function personIn(orgs: { _id: Types.ObjectId }[]) {
  const email = `wh-${Date.now()}-${++seq}@x.test`
  const identity = await Identity.create({
    email,
    firstName: 'Ware',
    lastName: 'House',
    password: await Bun.password.hash(PW),
    passwordSetBy: 'self',
  })
  for (const o of orgs) {
    await createTestUser(o._id, { email, username: email.split('@')[0], identityId: identity._id } as any)
  }
  return { identity, username: email.split('@')[0] }
}

const at = (iso: string) => new Date(iso)

describe('the org menu names each org by its own warehouse', () => {
  it('two orgs of one name: each row its default warehouse and colour; none, and a kept-on-server row, carry no key', async () => {
    const pz = await shop('whpz')
    const sf = await shop('whsf')
    const bare = await shop('whbare')
    const away = await shop('whaway')

    // PZ: its default, and what is NOT its warehouse: another default that is external, one switched off, and a plain
    // warehouse older than all of them.
    await createTestWarehouse(pz._id, { name: 'Склад стар', code: 'old', isDefault: false, createdAt: at('2020-01-01') } as any)
    await createTestWarehouse(pz._id, { name: 'Пазарджик', code: 'pz', isDefault: true, color: 'purple', createdAt: at('2024-01-01') } as any)
    await createTestWarehouse(pz._id, { name: 'Външен', code: 'ext', isDefault: true, isExternal: true, createdAt: at('2021-01-01') } as any)
    await createTestWarehouse(pz._id, { name: 'Закрит', code: 'shut', isDefault: true, isActive: false, createdAt: at('2019-01-01') } as any)
    // SF: two defaults (a data slip): the oldest names the org, though it was written second.
    await createTestWarehouse(sf._id, { name: 'София 2', code: 'sf2', isDefault: true, color: 'green', createdAt: at('2025-01-01') } as any)
    await createTestWarehouse(sf._id, { name: 'София', code: 'sf', isDefault: true, color: 'blue', createdAt: at('2023-01-01') } as any)
    // Bare: a warehouse, but no default.
    await createTestWarehouse(bare._id, { name: 'Някакъв', code: 'any', isDefault: false } as any)
    // Away: an org whose home is a server, with a default warehouse.
    await createTestWarehouse(away._id, { name: 'На сървъра', code: 'srv', isDefault: true, color: 'red' } as any)

    const { identity, username } = await personIn([pz, sf, bare])
    // The cloud's copy of a membership the org's server keeps: no role, in an org that lives on a server (B29).
    const copy = await createTestUser(away._id, { email: identity.email, username: `copy-${seq}`, identityId: identity._id } as any)
    await User.collection.updateOne({ _id: copy._id }, { $unset: { roleId: 1 } })
    await OrgHome.create({ orgId: away._id, home: 'node-shop-1', epoch: 1, state: 'active' } as any)
    await Org.updateOne({ _id: away._id }, { $set: { homeEpochHighWater: 1 } }).exec()
    forgetAllHomes()

    const signIn = await call('POST', '/auth/login', { body: { username, password: PW, orgSlug: pz.slug } })
    expect(signIn.status).toBe(200)

    const find = spyOn(Warehouse, 'find')
    const list = await call('GET', '/auth/orgs', { token: signIn.body.token })
    const queries = find.mock.calls.length
    find.mockRestore()
    expect(list.status).toBe(200)
    // One query for every org of the list, never one per org.
    expect(queries).toBe(1)

    const by = Object.fromEntries(list.body.orgs.map((o: any) => [o.slug, o]))
    expect(list.body.orgs.map((o: any) => o.name)).toEqual(Array(4).fill('Fixture Trading Ltd'))
    expect(by[pz.slug].warehouse).toEqual({ name: 'Пазарджик', color: 'purple' })
    expect(by[sf.slug].warehouse).toEqual({ name: 'София', color: 'blue' })
    expect('warehouse' in by[bare.slug]).toBe(false)
    expect(by[away.slug].keptOnServer).toBe(true)
    expect('warehouse' in by[away.slug]).toBe(false)
    // The rows keep their role for whoever reads it (the picker); the menu shows the warehouse instead.
    expect(by[pz.slug].role).toBe('admin')
  })

  it('a default warehouse with no colour is named without one', async () => {
    const o = await shop('whplain')
    await createTestWarehouse(o._id, { name: 'Основен', code: 'main', isDefault: true } as any)
    const { username } = await personIn([o])
    const signIn = await call('POST', '/auth/login', { body: { username, password: PW, orgSlug: o.slug } })
    expect(signIn.body.org.warehouse).toEqual({ name: 'Основен' })
    const list = await call('GET', '/auth/orgs', { token: signIn.body.token })
    expect(list.body.orgs[0].warehouse).toEqual({ name: 'Основен' })
  })
})

describe('every way into an org says its warehouse, and /auth/me its role for the user menu', () => {
  it('a sign-in, a switch and /auth/me name the org entered by its warehouse; an org with none says nothing', async () => {
    const pz = await shop('whin-pz')
    const sf = await shop('whin-sf')
    const bare = await shop('whin-bare')
    await createTestWarehouse(pz._id, { name: 'Пазарджик', code: 'pz', isDefault: true, color: 'purple' } as any)
    await createTestWarehouse(sf._id, { name: 'София', code: 'sf', isDefault: true, color: 'blue' } as any)
    const { username } = await personIn([pz, sf, bare])

    const signIn = await call('POST', '/auth/login', { body: { username, password: PW, orgSlug: pz.slug } })
    expect(signIn.status).toBe(200)
    expect(signIn.body.org).toMatchObject({ id: pz.id, warehouse: { name: 'Пазарджик', color: 'purple' } })
    // The org list of the same answer agrees.
    expect(signIn.body.orgs.find((o: any) => o.orgId === sf.id).warehouse).toEqual({ name: 'София', color: 'blue' })

    const switched = await call('POST', '/auth/switch', { token: signIn.body.token, body: { orgId: sf.id } })
    expect(switched.status).toBe(200)
    expect(switched.body.org).toMatchObject({ id: sf.id, warehouse: { name: 'София', color: 'blue' } })

    const me = await call('GET', '/auth/me', { token: switched.body.token })
    expect(me.status).toBe(200)
    expect(me.body.org.warehouse).toEqual({ name: 'София', color: 'blue' })
    // The user menu's third line: a built-in role by its template key, which the SPA translates.
    expect(me.body.access.role.display).toBe('admin')
    expect(switched.body.access.role.display).toBe('admin')

    const toBare = await call('POST', '/auth/switch', { token: signIn.body.token, body: { orgId: bare.id } })
    expect(toBare.status).toBe(200)
    expect('warehouse' in toBare.body.org).toBe(false)
    const meBare = await call('GET', '/auth/me', { token: toBare.body.token })
    expect('warehouse' in meBare.body.org).toBe(false)
  })
})

describe('the warehouse colour: a palette key, or none', () => {
  async function adminOf() {
    const o = await shop('whcolor')
    const { username } = await personIn([o])
    const signIn = await call('POST', '/auth/login', { body: { username, password: PW, orgSlug: o.slug } })
    expect(signIn.status).toBe(200)
    return { org: o, token: signIn.body.token as string }
  }
  const base = (code: string) => `/org/${code}/warehouse/warehouse`

  it('takes every palette key on a create and an update, and an empty one as none', async () => {
    const { org, token } = await adminOf()
    for (const color of WAREHOUSE_COLORS) {
      const made = await call('POST', base(org.id), { token, body: { name: `W ${color}`, code: `c-${color}`, type: 'warehouse', color } })
      expect(made.status).toBe(200)
      expect(made.body.warehouse.color).toBe(color)
    }
    const none = await call('POST', base(org.id), { token, body: { name: 'W none', code: 'c-none', type: 'warehouse', color: '' } })
    expect(none.status).toBe(200)
    expect((await Warehouse.findById(none.body.warehouse.id).lean().exec() as any).color).toBeUndefined()

    const id = none.body.warehouse.id
    const painted = await call('PUT', `${base(org.id)}/${id}`, { token, body: { color: 'teal' } })
    expect(painted.status).toBe(200)
    expect((await Warehouse.findById(id).lean().exec() as any).color).toBe('teal')
    // Empty clears it: the field is gone, not an empty string.
    const cleared = await call('PUT', `${base(org.id)}/${id}`, { token, body: { color: '' } })
    expect(cleared.status).toBe(200)
    const stored: any = await Warehouse.findById(id).lean().exec()
    expect('color' in stored).toBe(false)
  })

  it('refuses anything else with 422, and stores nothing', async () => {
    const { org, token } = await adminOf()
    for (const color of ['#800080', 'Purple', 'magenta', 'rgb(1,2,3)', 'purple-darken-1', ' ']) {
      const made = await call('POST', base(org.id), { token, body: { name: 'W bad', code: `bad-${++seq}`, type: 'warehouse', color } })
      expect([color, made.status]).toEqual([color, 422])
    }
    expect(await Warehouse.countDocuments({ orgId: org._id, name: 'W bad' })).toBe(0)

    const ok = await call('POST', base(org.id), { token, body: { name: 'W ok', code: 'ok', type: 'warehouse', color: 'indigo' } })
    const id = ok.body.warehouse.id
    const bad = await call('PUT', `${base(org.id)}/${id}`, { token, body: { color: '#3f51b5' } })
    expect(bad.status).toBe(422)
    expect((await Warehouse.findById(id).lean().exec() as any).color).toBe('indigo')
  })

  it('the model takes only a palette key too (a script or an import)', async () => {
    const o = await shop('whmodel')
    let failed = false
    try {
      await Warehouse.create({ orgId: o._id, name: 'X', code: 'x', type: 'warehouse', color: '#ff0000' } as any)
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
  })
})

describe('the badge reads in both themes', () => {
  it('every palette key has a fill and a light ink; no colour has neither', () => {
    for (const c of WAREHOUSE_COLORS) {
      expect(warehouseFill(c)).toBeTruthy()
      expect(warehouseInk(c, true)).toBe(`${c}-lighten-2`)
      expect(warehouseInk(c, false)).toBe(warehouseFill(c))
    }
    expect(warehouseFill(undefined)).toBeUndefined()
    expect(warehouseFill('#fff')).toBeUndefined()
    expect(warehouseInk('', true)).toBeUndefined()
  })
})
