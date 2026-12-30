import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { setupTestDB, teardownTestDB } from '../setup'
import { builtinRoleIdOf, createTestContact, createTestInvite, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { AuditLog, Code, Contact, Identity, InternalOrder, Org, Product, Tag, User, Warehouse, Workstation } from 'db/models'
import * as restores from 'services/biz/backup/backup-restore.service'
import { upsertTags } from 'services/biz/tag.service'

/**
 * #1832: what is saved or shown when a name is taken, over the real routes. A refused change saves nothing, of the person,
 * their membership or their role, also where two save at once; no answer shows an organisation's id or the driver's text.
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const PASSWORD = 'a-long-password-1'
let app: any, org: any, other: any, admin: any, token = ''
let seq = 0
const n = () => ++seq

async function send(method: string, path: string, body?: unknown, signed = true) {
  const res = await app.handle(new Request(`http://localhost/api${path}`, {
    method, headers: { 'content-type': 'application/json', ...(signed ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json, text }
}
const call = (method: string, path: string, body?: unknown) => send(method, `/org/${org._id}${path}`, body)
/** An answer that names the org, the database, a collection or an index. */
const leaks = (text: string) => [String(org._id), 'E11000', 'collection', 'orgId', 'dup key'].filter(w => text.includes(w))

const trail = (id: string, more: object = {}) => AuditLog.countDocuments({ entityId: { $in: [id, new mongoose.Types.ObjectId(id)] }, ...more })

/** A person of the org as the Users page makes one, with a session, and the row and the person as stored. */
async function person(over: Record<string, unknown> = {}) {
  const i = n()
  const made = await call('POST', '/user', { email: `p${i}@refused.test`, username: `person${i}`, password: PASSWORD, firstName: 'Ana', lastName: 'Old', roleKey: 'seller', ...over })
  expect([made.status, made.text]).toEqual([200, made.text])
  // Its trail is written after the answer: waited for, so that `stored` counts what a later save adds.
  const id = String(made.json.user._id)
  for (let i = 0; i < 200 && await trail(id) < 2; i++) await new Promise(done => setTimeout(done, 10))
  return { id, identityId: made.json.user.identityId, username: made.json.user.username as string }
}
/** Everything a save of this person may write: every membership, the person, their open links, their trail. */
const stored = async (p: { id: string; identityId?: unknown }) => JSON.stringify([
  await User.find(p.identityId ? { identityId: p.identityId } : { _id: p.id }).sort({ _id: 1 }).lean(),
  p.identityId ? await Identity.findById(p.identityId).select('+password').lean() : null,
  await Code.find({ userId: p.id }).sort({ _id: 1 }).lean(),
  await trail(p.id),
])
const EVERYTHING = { password: 'another-long-password-2', firstName: 'Eva', middleName: 'M', lastName: 'New', position: 'boss', roleKey: 'manager' }

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({})).use(createApiApp())
  org = await createTestOrg({ slug: 'refused-a' } as any)
  other = await createTestOrg({ slug: 'refused-b' } as any)
  admin = await createTestUser(org._id, { role: 'admin', email: 'admin@refused.test', username: 'theadmin' } as any)
  token = await (signer as any).decorator.jwt.sign({ id: String(admin._id), orgId: String(org._id), email: 'admin@refused.test', username: 'theadmin', firstName: 'O', lastName: 'A' })
}, 60_000)
afterAll(teardownTestDB, 60_000)

describe('PUT /user: a refused change saves nothing', () => {
  it('a taken username beside every other field: 409 in words, and the person, the memberships, the role and the trail are as they were', async () => {
    const held = await person(), p = await person()
    // Another membership of theirs, switched off: it carries copies of the name, the address and the password.
    await createTestUser(other._id, { email: `${p.username}@elsewhere.test`, identityId: p.identityId, isActive: false } as any)
    const before = await stored(p)
    for (const isActive of [true, false]) {
      const r = await call('PUT', `/user/${p.id}`, { ...EVERYTHING, email: `moved${n()}@refused.test`, username: held.username, isActive })
      expect([r.status, r.json.code, r.json.field, r.json.value]).toEqual([409, 'name_taken', 'username', held.username])
      expect(await stored(p)).toBe(before)
    }
  })

  it('an address or a password that is refused: the role beside it is not given', async () => {
    const held = await person(), p = await person()
    const heldEmail = (await Identity.findById(held.identityId).lean() as any).email
    const before = await stored(p)
    const taken = await call('PUT', `/user/${p.id}`, { ...EVERYTHING, email: heldEmail })
    expect([taken.status, taken.json.code, await stored(p)]).toEqual([409, 'email_taken', before])
    // Their address is proven: the password is theirs.
    await Identity.updateOne({ _id: p.identityId }, { $set: { emailVerified: true } })
    const proven = await stored(p)
    const theirs = await call('PUT', `/user/${p.id}`, EVERYTHING)
    expect([theirs.status, theirs.json.code, await stored(p)]).toEqual([409, 'credentials_are_theirs', proven])
  })

  it('a membership with no person: its provider links and its open activation link stay', async () => {
    const held = await person()
    const bare: any = await createTestUser(org._id, { role: 'seller', oauthProviders: [{ provider: 'google', providerId: `g${n()}` }] } as any)
    await Code.create({ userId: bare._id, orgId: org._id, type: 'user_activation', tokenHash: `t${n()}`, validTo: new Date(Date.now() + 60_000) } as any)
    const p = { id: String(bare._id) }, before = await stored(p)
    const r = await call('PUT', `/user/${p.id}`, { email: `bare${n()}@refused.test`, username: held.username })
    expect([r.status, r.json.code, await stored(p)]).toEqual([409, 'name_taken', before])
    // And taken, they go with the old address.
    const ok = await call('PUT', `/user/${p.id}`, { email: `bare${n()}@refused.test` })
    const after: any = await User.findById(p.id).lean()
    expect([ok.status, after.oauthProviders, await Code.countDocuments({ userId: p.id })]).toEqual([200, [], 0])
  })

  it('two saves at once onto one username: one is saved whole, the other not at all', async () => {
    for (let round = 0; round < 6; round++) {
      const pair = [await person(), await person()], name = `wanted${n()}`
      const before = await Promise.all(pair.map(stored))
      const said = await Promise.all(pair.map((p, i) => call('PUT', `/user/${p.id}`, { ...EVERYTHING, email: `race${round}-${i}@refused.test`, username: name })))
      expect(said.map(r => r.status).sort()).toEqual([200, 409])
      const won = said.findIndex(r => r.status === 200), lost = 1 - won
      expect([said[lost]!.json.code, await stored(pair[lost]!)]).toEqual(['name_taken', before[lost]!])
      const [row, who]: any[] = [await User.findById(pair[won]!.id).lean(), await Identity.findById(pair[won]!.identityId).lean()]
      expect([row.username, row.email, who.email, row.firstName, who.firstName, String(row.roleId)]).toEqual([name, `race${round}-${won}@refused.test`, `race${round}-${won}@refused.test`, 'Eva', 'Eva', await builtinRoleIdOf(org._id, 'manager')])
    }
  }, 60_000)

  it('two saves of one person at once: the person and the membership say the same afterwards', async () => {
    for (let round = 0; round < 6; round++) {
      const p = await person()
      const said = await Promise.all([1, 2].map(i => call('PUT', `/user/${p.id}`, { email: `same${round}-${i}@refused.test`, firstName: `F${i}`, username: `same${round}x${i}` })))
      expect(said.filter(r => r.status !== 200).map(r => r.text)).toEqual([])
      const [row, who]: any[] = [await User.findById(p.id).lean(), await Identity.findById(p.identityId).lean()]
      expect([row.email, row.firstName]).toEqual([who.email, who.firstName])
      expect(row.username.endsWith(row.firstName.slice(1))).toBe(true)
    }
  }, 60_000)

  it('nothing refused: everything is saved, the sessions end once for each, and the role is in the trail', async () => {
    const p = await person(), before: any = await Identity.findById(p.identityId).lean()
    const r = await call('PUT', `/user/${p.id}`, { ...EVERYTHING, email: `Whole${n()}@refused.test`, username: `whole${n()}` })
    const [row, who]: any[] = [await User.findById(p.id).lean(), await Identity.findById(p.identityId).select('+password').lean()]
    expect([r.status, row.firstName, row.position, row.password === who.password, row.email === who.email, String(row.roleId), row.roleHistory.length])
      .toEqual([200, 'Eva', 'boss', true, true, await builtinRoleIdOf(org._id, 'manager'), 2])
    expect([await Bun.password.verify(EVERYTHING.password, who.password), who.tokenVersion - before.tokenVersion]).toEqual([true, 2])
    for (let i = 0; i < 200 && await trail(p.id) < 4; i++) await new Promise(done => setTimeout(done, 10))
    expect([await trail(p.id), await trail(p.id, { 'changes.field': 'role' })]).toEqual([4, 2])
  })
})

describe('a tag', () => {
  it('renamed to one that is there: 409 in words, neither the tag nor what carries it is changed; another type\'s holds nothing', async () => {
    const [a, b] = [await Tag.create({ orgId: org._id, type: 'product', value: 'red' } as any), await Tag.create({ orgId: org._id, type: 'product', value: 'blue' } as any)]
    await Tag.create({ orgId: org._id, type: 'contact', value: 'green' } as any)
    const article = await createTestProduct(org._id, { tags: ['blue'] } as any)
    const r = await call('PUT', `/tags/${b._id}`, { value: 'red' })
    expect([r.status, r.json]).toEqual([409, { code: 'name_taken', message: '"red" is already used by another record in Tags. Choose another one.', field: 'value', value: 'red', back: false }])
    expect([(await Tag.findById(b._id).lean() as any).value, (await Product.findById(article._id).lean() as any).tags, (await Tag.findById(a._id).lean() as any).value]).toEqual(['blue', ['blue'], 'red'])
    expect((await call('PUT', `/tags/${b._id}`, { value: 'blue' })).status).toBe(200)
    expect([(await call('PUT', `/tags/${b._id}`, { value: 'green' })).status, (await Product.findById(article._id).lean() as any).tags]).toEqual([200, ['green']])
  })

  it('new, on a record that is saved: twice in one list, or by two saves at once, is no refusal after the save', async () => {
    const twice = await call('POST', '/invoicing/contact', { companyName: 'Twice', type: 'customer', tags: ['vip', 'vip'] })
    expect([twice.status, await Tag.countDocuments({ orgId: org._id, type: 'contact', value: 'vip' })]).toEqual([200, 1])
    for (let i = 0; i < 5; i++) await Promise.all([1, 2, 3].map(() => upsertTags(String(org._id), 'contact', [`race${i}`])))
    expect(await Tag.countDocuments({ orgId: org._id, type: 'contact', value: /^race/ })).toBe(5)
  })
})

it('an empty tag is none: the record is saved, and says so', async () => {
  const r = await call('POST', '/invoicing/contact', { companyName: 'Empty tag', type: 'customer', tags: ['', 'loyal'] })
  expect([r.status, r.text.includes('Not saved')]).toEqual([200, false])
  expect((await Tag.find({ orgId: org._id, type: 'contact', value: { $in: ['', 'loyal'] } }).lean()).map((t: any) => t.value)).toEqual(['loyal'])
})

describe('a duplicate on a model outside the table', () => {
  for (const [what, path, name] of [['a restore', '/backup/restore/apply', 'applyRestore'], ['a look into a backup', '/backup/restore/inspect', 'inspectBundle']] as const) {
    it(`${what} that meets one says it in the same words`, async () => {
      const met = Object.assign(new Error(`E11000 duplicate key error collection: lgr.tags index: orgId_1_value_1 dup key: { orgId: ObjectId('${org._id}'), value: "x" }`), { code: 11000, keyPattern: { orgId: 1, value: 1 } })
      const were = config.backup.sysAdmins, asked = spyOn(restores, name).mockImplementation((async () => { throw met }) as any)
      config.backup.sysAdmins = ['admin@refused.test']
      try {
        const r = await call('POST', path, { source: { type: 'run', runId: String(new mongoose.Types.ObjectId()) }, inspectionId: 'x' })
        expect([asked.mock.calls.length, r.status, r.json.detail, leaks(r.text)]).toEqual([1, 422, 'Not saved: another record already has the same "value"', []])
      } finally { asked.mockRestore(); config.backup.sysAdmins = were }
    })
  }

  it('a fiscal year of the same start: still a 500, with a code, and neither the org\'s id nor the driver\'s text', async () => {
    const year = { name: 'FY', startDate: '2031-01-01', endDate: '2031-12-31' }
    expect((await call('POST', '/accounting/fiscal-year', year)).status).toBe(200)
    const r = await call('POST', '/accounting/fiscal-year', year)
    expect([r.status, r.json.code, r.json.fields, r.json.message, typeof r.json.ref, leaks(r.text)]).toEqual([500, 'duplicate_record', ['startDate'], 'Not saved: another record already has the same "startDate"', 'string', []])
  })
})

describe('made active again: the day it was switched off goes', () => {
  const ROWS: any[] = [
    ['Warehouse', '/warehouse/warehouse', () => createTestWarehouse(org._id, { name: `W${n()}` } as any), Warehouse],
    ['Workstation', '/fiscal/workstation', async () => Workstation.create({ orgId: org._id, code: `S${n()}`, name: 'S', warehouseId: (await createTestWarehouse(org._id))._id } as any), Workstation],
    ['Contact', '/invoicing/contact', () => createTestContact(org._id), Contact],
    ['Product', '/warehouse/product', () => createTestProduct(org._id), Product],
  ]
  for (const [name, path, make, Model] of ROWS) it(name, async () => {
    const row = await make(), at = `${path}/${row._id}`
    await Model.updateOne({ _id: row._id }, { $set: { isActive: false, deactivatedAt: new Date('2026-01-02') } })
    expect((await call('PUT', at, { name: 'Still off', isActive: false })).status).toBe(200)
    const off: any = await Model.findById(row._id).lean()
    expect((await call('PUT', at, { isActive: true })).status).toBe(200)
    const on: any = await Model.findById(row._id).lean()
    expect([off.isActive, off.deactivatedAt?.toISOString().slice(0, 10), on.isActive, on.deactivatedAt]).toEqual([false, '2026-01-02', true, undefined])
  })
})

describe('two registrations at once', () => {
  const form = (over: object) => ({ email: `r${n()}@refused.test`, username: `reg${n()}`, password: PASSWORD, firstName: 'R', lastName: 'R', ...over })

  it('by one invitation with one username: one joins, the other is told as one who comes later is, and nothing is left of them', async () => {
    const invite: any = await createTestInvite(org._id, admin._id, { maxUses: 50, assignRoleId: await builtinRoleIdOf(org._id, 'seller') } as any)
    for (let i = 0; i < 5; i++) {
      const forms = [1, 2, 3].map(() => form({ inviteCode: invite.code, username: `joins${i}` }))
      const said = await Promise.all(forms.map(f => send('POST', '/auth/register', f, false)))
      expect(said.map(r => r.status).sort()).toEqual([200, 400, 400])
      for (const r of said.filter(r => r.status !== 200)) expect([r.json, leaks(r.text)]).toEqual([{ message: 'This username is already taken in this organization' }, []])
      expect(await Identity.countDocuments({ email: { $in: forms.map(f => f.email) } })).toBe(1)
    }
  }, 60_000)

  it('of one organisation\'s address: one founds it, the other is told it is taken', async () => {
    for (let i = 0; i < 5; i++) {
      const said = await Promise.all([1, 2, 3].map(() => send('POST', '/auth/register', form({ orgName: 'Founded', orgSlug: `founded-${i}` }), false)))
      expect(said.map(r => r.status).sort()).toEqual([200, 400, 400])
      for (const r of said.filter(r => r.status !== 200)) expect([r.json, leaks(r.text)]).toEqual([{ message: 'Organization slug already taken' }, []])
      expect(await Org.countDocuments({ slug: `founded-${i}` })).toBe(1)
    }
  }, 120_000)
})

describe('a registration the server cannot make', () => {
  it('says the reference and none of the machinery\'s words, and leaves nobody behind', async () => {
    const create = Org.create, email = `r${n()}@refused.test`
    ;(Org as any).create = () => Promise.reject(Object.assign(new Error('connection 5 to 10.0.0.7:27017 closed'), { name: 'MongoNetworkError' }))
    try {
      const r = await send('POST', '/auth/register', { email, username: `reg${n()}`, password: PASSWORD, firstName: 'R', lastName: 'R', orgName: 'Down', orgSlug: 'down-1' }, false)
      expect([r.status, r.json]).toEqual([500, { message: `Internal server error (ref ${r.json.ref})`, ref: r.json.ref }])
    } finally {
      Org.create = create
    }
    expect(await Identity.countDocuments({ email })).toBe(0)
  })
})

describe('a customer order with a new tag', () => {
  it('is saved, with its tag, and says so', async () => {
    const contact = await createTestContact(org._id), warehouse = await createTestWarehouse(org._id), article = await createTestProduct(org._id)
    const r = await call('POST', '/invoicing/internal-orders', { contactId: String(contact._id), warehouseId: String(warehouse._id), tags: ['urgent'], issueDate: '2026-12-01', requestedDeliveryDate: '2026-12-02', lines: [{ productId: String(article._id), productName: 'A', description: 'A', quantity: 1, unit: 'pcs', unitPrice: 1, taxRate: 20 }] })
    expect([r.status, r.text]).toEqual([200, r.text])
    expect([await InternalOrder.countDocuments({ orgId: org._id }), await Tag.countDocuments({ orgId: org._id, type: 'internal_order', value: 'urgent' })]).toEqual([1, 1])
  })
})
