import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { NodeState, Org, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { OLD_COPY_WORDS, requestOldCopyRemoval } from 'services/biz/move/old-copy-removal.service'
import { serverStatusController } from '../../../api/src/controllers/server-status.controller'

/**
 * The two routes of a server's old-copy removal (FR-20, block B42): what an administrator, signed in
 * at a server into an organisation that moved away, sees of the copy it left there, and how they ask
 * for that copy to be removed.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: Reflect.get(config.node, 'id') }
const SERVER = new mongoose.Types.ObjectId().toHexString()
const NOT_HERE = 'This page is on the organization\'s server'
const ASKER = { id: new mongoose.Types.ObjectId().toHexString(), iid: new mongoose.Types.ObjectId().toHexString(), username: 'ana', firstName: 'Ana', lastName: 'Petrova' }
/** The fields of a request the page is shown, and nothing else. */
const VIEW_KEYS = ['by', 'documents', 'heardAt', 'phase', 'refusal', 'removedAt', 'reportCut', 'reportTry', 'requestId', 'requestedAt']
let n = 0

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

beforeEach(() => {
  Object.assign(config.node, { role: 'master', id: SERVER })
})

afterEach(async () => {
  Object.assign(config.node, saved)
  forgetAllHomes()
  await clearCollections()
}, 60_000)

/** The org's home row on this server. */
async function homeRow(orgId: string, home: string, state: string, epoch = 3) {
  await OrgHome.updateOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { $set: { home, state, epoch } }, { upsert: true })
}

/**
 * An org that moved back to lgrai.app at epoch 3 and left its data here: an old copy, with the
 * sessions its administrator and a member hold at this server.
 */
async function oldCopy(name = 'Old Copy Ltd') {
  // Its data is written as lgrai.app writes an org's data; then this node is the server it left.
  Object.assign(config.node, { role: 'global' })
  let orgId = ''
  const people = { admin: '', member: '' }
  try {
    const org = await createTestOrg({ slug: `old-copy-${++n}` })
    orgId = String(org._id)
    const oid = new mongoose.Types.ObjectId(orgId)
    await Org.updateOne({ _id: org._id }, { $set: { name } })
    await createTestContact(oid, { companyName: 'Kept Ltd' })
    people.admin = String((await createTestUser(oid, { role: 'admin' }))._id)
    people.member = String((await createTestUser(oid, { role: 'member' }))._id)
  } finally {
    Object.assign(config.node, { role: 'master' })
  }
  forgetAllHomes()
  await homeRow(orgId, 'global', 'active')
  return { orgId, admin: await sessionOf(orgId, people.admin, 'admin'), member: await sessionOf(orgId, people.member, 'member') }
}

/** A stored record, as the page reads it. */
interface View {
  requestId: string
  phase: string
  requestedAt: string
  by: string | null
  refusal: { code: string; words: string } | null
  removedAt: string | null
  documents: { name: string; count: number }[]
  heardAt: string | null
  reportTry: { triedAt: string; status: number | null; code: string | null } | null
  reportCut: number | null
}

interface Answer {
  oldCopy?: { state?: string; name?: string | null; open?: View | null; last?: View | null }
  code?: string
  message?: string
}

type Signer = { decorator: { jwt: { sign: (payload: Record<string, unknown>) => Promise<string> } } }
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

/** A session at this server into the org, of a person whose membership the copy holds with a role. */
const sessionOf = (orgId: string, userId: string, role: string) =>
  (signer as unknown as Signer).decorator.jwt.sign({
    id: userId,
    orgId,
    role,
    email: `${role}@old-copy.test`,
    username: role,
    firstName: 'Ana',
    lastName: 'Petrova',
    permissions: [],
  })

const app = new Elysia().use(serverStatusController)

async function call(method: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; json: Answer }> {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await app.handle(new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }))
  const json = (await res.json().catch(() => ({}))) as Answer
  return { status: res.status, json }
}

const page = (orgId: string) => `/org/${orgId}/server/old-copy`

describe('GET /org/:orgId/server/old-copy: what the server holds of the org, and what was asked', () => {
  it('refuses an anonymous caller with 401', async () => {
    const { orgId } = await oldCopy()
    expect((await call('GET', page(orgId), null)).status).toBe(401)
  })

  it('is not there where the code does not run on a server: 404', async () => {
    const { orgId, admin } = await oldCopy()
    Object.assign(config.node, { role: 'global' })
    const res = await call('GET', page(orgId), admin)
    expect([res.status, res.json.message]).toEqual([404, NOT_HERE])
  })

  it('refuses a member with 403', async () => {
    const { orgId, member } = await oldCopy()
    const res = await call('GET', page(orgId), member)
    expect([res.status, res.json.oldCopy]).toEqual([403, undefined])
  })

  it('refuses the administrator of another organization: the tenant guard, 403', async () => {
    const { orgId } = await oldCopy()
    const other = await oldCopy('Other Copy Ltd')
    const res = await call('GET', page(orgId), other.admin)
    expect([res.status, res.json.oldCopy]).toEqual([403, undefined])
    // The same session is an administrator in its own org.
    expect((await call('GET', page(other.orgId), other.admin)).status).toBe(200)
  })

  it('answers lives_here for an organization that lives on this server', async () => {
    const { orgId, admin } = await oldCopy('Lives Here Ltd')
    await homeRow(orgId, SERVER, 'active', 2)
    const res = await call('GET', page(orgId), admin)
    expect([res.status, res.json.oldCopy]).toEqual([200, { state: 'lives_here', name: 'Lives Here Ltd', open: null, last: null }])
  })

  it('answers removable for an old copy, with the name to type and nothing asked yet', async () => {
    const { orgId, admin } = await oldCopy()
    const res = await call('GET', page(orgId), admin)
    expect([res.status, res.json.oldCopy]).toEqual([200, { state: 'removable', name: 'Old Copy Ltd', open: null, last: null }])
  })

  it('answers nothing_here when this server holds no data of the organization, and no name', async () => {
    const { orgId, admin } = await oldCopy()
    expect((await call('GET', page(orgId), admin)).json.oldCopy?.state).toBe('removable')
    // The session's role was read on that first call and is kept for a minute, so it still signs in.
    await emptied(orgId)
    const res = await call('GET', page(orgId), admin)
    expect([res.status, res.json.oldCopy]).toEqual([200, { state: 'nothing_here', name: null, open: null, last: null }])
  })

  it('shows a request through its projection only: no epoch, no answer, no identity, no typed name', async () => {
    const { orgId, admin } = await oldCopy()
    const at = (time: string) => new Date(`2026-06-01T${time}.000Z`)
    const counts: Record<string, number> = { invoices: 1000, contacts: 1000 }
    for (let i = 0; i < 205; i++) counts[`c${String(i).padStart(3, '0')}`] = i
    // A finished request as the round leaves it, every internal field set.
    await NodeState.create({
      _id: `old-copy:${orgId}:7`,
      value: {
        orgId, requestId: '7', seq: 7, phase: 'removed',
        requestedBy: { userId: ASKER.id, identityId: ASKER.iid, name: 'Ana Petrova', username: 'ana' },
        requestedAt: at('08:00:00'), typedName: 'Old Copy Ltd',
        askedAt: at('08:01:00'), status: 200, answer: { orgId, name: 'Old Copy Ltd', home: 'global', state: 'active', epoch: 5, moving: false },
        localEpoch: 3, decidedAt: at('08:01:00'), removingAt: at('08:02:00'), counts, endedImports: 1,
        error: { at: at('08:02:30'), message: 'stopped short' }, removedAt: at('08:03:00'), liftedAt: at('08:03:01'),
        heardAt: at('08:05:00'), reportTry: { triedAt: at('08:04:00'), status: 503, code: null }, reportCut: 2,
      },
    })
    await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    const res = await call('GET', page(orgId), admin)
    const { open, last } = res.json.oldCopy ?? {}
    expect(Object.keys(open ?? {}).sort()).toEqual(VIEW_KEYS)
    expect(Object.keys(last ?? {}).sort()).toEqual(VIEW_KEYS)
    expect(open).toEqual({
      requestId: '8', phase: 'requested', requestedAt: expect.any(String), by: 'Ana Petrova', refusal: null,
      removedAt: null, documents: [], heardAt: null, reportTry: null, reportCut: null,
    })
    // What went, largest first and by name among equals, at most 200 collections.
    const documents = [{ name: 'contacts', count: 1000 }, { name: 'invoices', count: 1000 }]
    for (let i = 204; documents.length < 200; i--) documents.push({ name: `c${String(i).padStart(3, '0')}`, count: i })
    expect(last).toEqual({
      requestId: '7', phase: 'removed', requestedAt: '2026-06-01T08:00:00.000Z', by: 'Ana Petrova', refusal: null,
      removedAt: '2026-06-01T08:03:00.000Z', documents, heardAt: '2026-06-01T08:05:00.000Z',
      reportTry: { triedAt: '2026-06-01T08:04:00.000Z', status: 503, code: null }, reportCut: 2,
    })
    const text = JSON.stringify(res.json)
    for (const internal of [ASKER.id, ASKER.iid, 'localEpoch', 'typedName', 'answer', 'liftedAt', 'stopped short']) expect(text).not.toContain(internal)
  })
})

const oldCopyRecords = () => NodeState.countDocuments({ _id: { $regex: '^old-copy:' } })

describe('POST /org/:orgId/server/old-copy: the administrator asks for the copy to be removed', () => {
  it('refuses a wrong name at once with name_differs, and writes nothing', async () => {
    const { orgId, admin } = await oldCopy()
    const res = await call('POST', page(orgId), admin, { name: 'Old Copy' })
    expect([res.status, res.json]).toEqual([422, { code: 'name_differs', message: OLD_COPY_WORDS.name_differs }])
    expect(await oldCopyRecords()).toBe(0)
  })

  it('writes the request with the right name and answers it open; the page then shows it under open', async () => {
    const { orgId, admin } = await oldCopy()
    const res = await call('POST', page(orgId), admin, { name: 'Old Copy Ltd' })
    const open = { requestId: '1', phase: 'requested', requestedAt: expect.any(String), by: 'Ana Petrova', refusal: null, removedAt: null, documents: [], heardAt: null, reportTry: null, reportCut: null }
    expect([res.status, res.json]).toEqual([200, { oldCopy: { open } }])
    const read = await call('GET', page(orgId), admin)
    expect(read.json.oldCopy).toEqual({ state: 'removable', name: 'Old Copy Ltd', open: { ...open, requestedAt: res.json.oldCopy?.open?.requestedAt }, last: null })
  })

  it('refuses a second request while one is open with the service\'s code, and a member with 403', async () => {
    const { orgId, admin, member } = await oldCopy()
    expect((await call('POST', page(orgId), member, { name: 'Old Copy Ltd' })).status).toBe(403)
    expect((await call('POST', page(orgId), admin, { name: 'Old Copy Ltd' })).status).toBe(200)
    const again = await call('POST', page(orgId), admin, { name: 'Old Copy Ltd' })
    expect([again.status, again.json]).toEqual([409, { code: 'already_requested', message: OLD_COPY_WORDS.already_requested }])
    expect(await oldCopyRecords()).toBe(1)
  })

  it('refuses a body without a name, an empty name and one of 201 characters by the schema: 422', async () => {
    const { orgId, admin } = await oldCopy()
    for (const body of [{}, { name: '' }, { name: 'x'.repeat(201) }]) expect((await call('POST', page(orgId), admin, body)).status).toBe(422)
    expect(await oldCopyRecords()).toBe(0)
  })
})

/** Every row of the org here but its home row, deleted: the server holds no data of it any more. */
async function emptied(orgId: string) {
  const db = mongoose.connection.db
  if (!db) throw new Error('the database is not connected')
  const id = new mongoose.Types.ObjectId(orgId)
  const filter = { $or: [{ _id: id }, { orgId: id }, { orgId }, { forOrgId: id }] }
  for (const c of await db.listCollections({ type: 'collection' }).toArray()) {
    if (c.name !== OrgHome.collection.collectionName) await db.collection(c.name).deleteMany(filter)
  }
}
