import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestOrg } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { mongoose } from 'db/connection'
import {
  Desktop,
  DesktopEnrollmentCode,
  DesktopEnrollmentKey,
  DesktopEnrollmentKeyUse,
  Identity,
  LocalCredential,
  NodeState,
  Org,
  OrgHome,
  ReplJournal,
  ReplOrg,
  User,
} from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { logger } from 'services/logger'
import { orgHasData } from 'services/biz/move/move-bundle'
import { OLD_COPY_WORDS, oldCopyHere, oldCopyRound, oldCopyState, oldCopyTick, reportOf, requestOldCopyRemoval } from 'services/biz/move/old-copy-removal.service'

/**
 * An administrator removes an organisation's old copy from a server (FR-20, block B42). The server's
 * half: the request, refused at once by what the server can check itself.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile }
let root = ''
const SERVER = new mongoose.Types.ObjectId().toHexString()
const ASKER = { id: new mongoose.Types.ObjectId().toHexString(), iid: new mongoose.Types.ObjectId().toHexString(), username: 'ana', firstName: 'Ana', lastName: 'Petrova' }
let n = 0

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

beforeEach(() => {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = SERVER
  // The server's token for lgrai.app, as enrolment leaves it.
  root = mkdtempSync(join(tmpdir(), 'lgr-old-copy-'))
  ;(config.outbox as any).tokenFile = join(root, 'node-token.json')
  writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
})

afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
  forgetAllHomes()
  await clearCollections()
}, 60_000)

/** The org's home row on this server. */
async function homeRow(orgId: string, home: string, state: string, epoch = 3) {
  await OrgHome.updateOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { $set: { home, state, epoch } }, { upsert: true })
}

/** An org that moved back to lgrai.app at epoch 3 and left its data here: an old copy. */
async function oldCopy(name = 'Old Copy Ltd') {
  // Its data is written as lgrai.app writes an org's data; then this node is the server it left.
  ;(config.node as any).role = 'global'
  let orgId = ''
  try {
    const org = await createTestOrg({ slug: `old-copy-${++n}` } as any)
    orgId = String(org._id)
    await Org.updateOne({ _id: org._id }, { $set: { name } })
    await createTestContact(org._id as any, { companyName: 'Kept Ltd' })
  } finally {
    ;(config.node as any).role = 'master'
  }
  forgetAllHomes()
  await homeRow(orgId, 'global', 'active')
  return orgId
}

const records = () => NodeState.find({ _id: { $regex: '^old-copy:' } }).lean() as Promise<any[]>

async function refused(p: Promise<unknown>) {
  const e: any = await captureRejection(p)
  return { status: e?.statusCode, code: e?.code, message: e?.message }
}

describe('an administrator asks to remove an old copy (requestOldCopyRemoval)', () => {
  it('refuses on lgrai.app as for an organisation that does not exist, and writes nothing', async () => {
    const orgId = await oldCopy()
    ;(config.node as any).role = 'global'
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 404, code: 'not_found' })
    ;(config.node as any).role = 'master'
    expect(await refused(requestOldCopyRemoval('not-an-id', 'Old Copy Ltd', ASKER))).toMatchObject({ status: 404, code: 'not_found' })
    expect(await records()).toEqual([])
  })

  it('refuses lives_here while the organisation lives on this server, and writes nothing', async () => {
    const orgId = await oldCopy()
    await homeRow(orgId, SERVER, 'active', 2)
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toEqual({
      status: 409,
      code: 'lives_here',
      message: 'This organization lives on this server; this action removes only the copy it left when it moved away.',
    })
    expect(await records()).toEqual([])
  })

  it('refuses moving while a move freezes the home row or a restore holds it, and writes nothing', async () => {
    const orgId = await oldCopy()
    for (const [home, state] of [[SERVER, 'frozen'], ['global', 'freezing'], ['global', 'hold']]) {
      await homeRow(orgId, home, state)
      expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toEqual({
        status: 409,
        code: 'moving',
        message: 'A move or a restore holds the organization here, or its home record changed after the removal was asked for; nothing was removed.',
      })
      expect(await oldCopyState(orgId)).toEqual({ state: 'moving', name: 'Old Copy Ltd' })
    }
    expect(await records()).toEqual([])
  })

  it('refuses fenced where this server fenced the organization when the copy on lgrai.app was promoted, at once and in the tick, and removes nothing', async () => {
    const orgId = await oldCopy()
    await homeRow(orgId, 'global', 'fenced', 4)
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toEqual({
      status: 409,
      code: 'fenced',
      message: "This server fenced the organization when lgrai.app's copy was promoted; an old copy left by a promotion cannot be removed in this release. Nothing was removed.",
    })
    expect(await oldCopyState(orgId)).toEqual({ state: 'fenced', name: 'Old Copy Ltd' })
    expect(await records()).toEqual([])

    // A request written before the promotion reached this server: the tick refuses it fenced and asks nobody.
    await homeRow(orgId, 'global', 'active', 3)
    const d = await decide(orgId, says(orgId, {}), () => homeRow(orgId, 'global', 'fenced', 4))
    expect(d).toMatchObject({ first: 1, second: 0, questions: [], row: { phase: 'refused', refusal: refusalOf('fenced') } })
    expect(await orgHasData(mongoose.connection.db!, new mongoose.Types.ObjectId(orgId))).not.toBeNull()
  })

  it('refuses nothing_here when this server holds no data of the organisation, and writes nothing', async () => {
    const orgId = new mongoose.Types.ObjectId().toHexString()
    await homeRow(orgId, 'global', 'active')
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 409, code: 'nothing_here' })
    expect(await records()).toEqual([])
  })

  it('refuses name_differs unless the typed name, trimmed and NFC, is exactly the copy\'s name', async () => {
    const orgId = await oldCopy('Café Ltd')
    for (const typed of ['café ltd', 'Cafe Ltd', 'Café Ltd.', '']) {
      expect(await refused(requestOldCopyRemoval(orgId, typed, ASKER))).toMatchObject({ status: 422, code: 'name_differs' })
    }
    expect(await records()).toEqual([])
    const asked = await requestOldCopyRemoval(orgId, '  Café Ltd \n', ASKER)
    expect(asked.typedName).toBe('Café Ltd')
  })

  it('writes the request with who asked, when, and the name typed', async () => {
    const orgId = await oldCopy()
    const before = Date.now()
    const asked = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    const rows = await records()
    expect(rows).toHaveLength(1)
    expect(rows[0]._id).toBe(`old-copy:${orgId}:${asked.requestId}`)
    expect(rows[0]._id.length).toBeLessThanOrEqual(80)
    expect(rows[0].value).toMatchObject({
      orgId,
      requestId: asked.requestId,
      phase: 'requested',
      requestedBy: { userId: ASKER.id, identityId: ASKER.iid, name: 'Ana Petrova', username: 'ana' },
      typedName: 'Old Copy Ltd',
    })
    expect(new Date(rows[0].value.requestedAt).getTime()).toBeGreaterThanOrEqual(before)
    expect(new Date(rows[0].value.requestedAt).getTime()).toBeLessThanOrEqual(Date.now())
    expect(await oldCopyHere(orgId)).toMatchObject({ open: { requestId: asked.requestId, phase: 'requested' }, last: null })
  })

  it('refuses a second request while the first is open, and allows one after a refusal', async () => {
    const orgId = await oldCopy()
    const first = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 409, code: 'already_requested' })
    const key = `old-copy:${orgId}:${first.requestId}`
    await NodeState.updateOne({ _id: key }, { $set: { 'value.phase': 'confirmed' } })
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 409, code: 'already_requested' })
    expect(await records()).toHaveLength(1)

    await NodeState.updateOne({ _id: key }, { $set: { 'value.phase': 'refused', 'value.refusal': { code: 'cloud_unreachable', message: 'x' } } })
    const second = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    expect(second.requestId).not.toBe(first.requestId)
    expect(await records()).toHaveLength(2)
    expect(await oldCopyHere(orgId)).toMatchObject({ open: { requestId: second.requestId, phase: 'requested' }, last: { requestId: first.requestId, phase: 'refused' } })
  })

  it('answers nothing on lgrai.app or for an id that is not one', async () => {
    const orgId = await oldCopy()
    await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    expect(await oldCopyHere('not-an-id')).toEqual({ open: null, last: null })
    ;(config.node as any).role = 'global'
    expect(await oldCopyHere(orgId)).toEqual({ open: null, last: null })
  })
})

/** Every document of the org here, by collection: what a removal would take. */
async function documentsOf(orgId: string) {
  const db = mongoose.connection.db!
  const id = new mongoose.Types.ObjectId(orgId)
  const out: Record<string, number> = {}
  for (const c of await db.listCollections({ type: 'collection' }).toArray()) {
    const n = await db.collection(c.name).countDocuments(c.name === 'orgs' ? { _id: id } : { orgId: id })
    if (n) out[c.name] = n
  }
  return out
}

/** lgrai.app's answer about an org, as `GET /api/node/v1/org-home` gives it. */
const says = (orgId: string, fields: Record<string, unknown>) => () => Response.json({ orgId, name: 'Old Copy Ltd', home: 'global', state: 'active', epoch: 3, moving: false, ...fields })

/**
 * A request of the org decided by the tick against `answer`, which stands in for lgrai.app and keeps
 * every question. A second tick follows, and the org's documents here are counted around both.
 */
async function decide(orgId: string, answer: () => Response, between?: () => Promise<unknown>) {
  const asked = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
  if (between) await between()
  const before = await documentsOf(orgId)
  expect(before.contacts).toBeGreaterThan(0)
  const questions: { url: string; authorization: string | null }[] = []
  const fetchImpl = (async (input: any, init: any) => {
    questions.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') })
    return answer()
  }) as unknown as typeof fetch
  const first = await oldCopyTick(new Date(), fetchImpl)
  const second = await oldCopyTick(new Date(), fetchImpl)
  expect(await documentsOf(orgId)).toEqual(before)
  const row: any = ((await NodeState.findById(`old-copy:${orgId}:${asked.requestId}`).lean()) as any)?.value
  return { first, second, questions, row }
}

const refusalOf = (code: keyof typeof OLD_COPY_WORDS) => ({ code, message: OLD_COPY_WORDS[code] })

describe('the tick asks lgrai.app and confirms or refuses (oldCopyTick)', () => {
  it('refuses cloud_unreachable unless lgrai.app answers a 200 with home, state and moving', async () => {
    const orgId = await oldCopy()
    const answers: (() => Response)[] = [
      () => {
        throw new TypeError('fetch failed')
      },
      () => Response.json({ code: 'not_found' }, { status: 404 }),
      () => new Response('', { status: 404 }),
      () => new Response('upstream', { status: 500 }),
      () => Response.json({ orgId, name: 'Old Copy Ltd', home: 'global', state: 'active', epoch: 3 }),
      () => new Response('not json', { status: 200 }),
    ]
    for (const answer of answers) {
      const d = await decide(orgId, answer)
      expect(d).toMatchObject({ first: 1, second: 0, row: { phase: 'refused', refusal: refusalOf('cloud_unreachable'), answer: null } })
      expect(d.questions).toEqual([{ url: `https://lgrai.test/api/node/v1/org-home?orgId=${orgId}`, authorization: 'Bearer node-token' }])
    }
  })

  it('refuses cloud_unreachable when lgrai.app answers about another organization than the one asked, even an answer that confirms', async () => {
    const orgId = await oldCopy()
    const other = new mongoose.Types.ObjectId().toHexString()
    for (const answer of [says(other, {}), says(other, { state: 'frozen' }), says('', {}), says(orgId, { orgId: undefined })]) {
      const d = await decide(orgId, answer)
      expect(d).toMatchObject({ first: 1, second: 0, row: { phase: 'refused', status: 200, refusal: refusalOf('cloud_unreachable'), answer: null } })
      expect(d.questions).toEqual([{ url: `https://lgrai.test/api/node/v1/org-home?orgId=${orgId}`, authorization: 'Bearer node-token' }])
    }
  })

  it('refuses cloud_unreachable with nothing asked when this server holds no token for lgrai.app', async () => {
    const orgId = await oldCopy()
    const d = await decide(orgId, says(orgId, {}), async () => rmSync(config.outbox.tokenFile, { force: true }))
    expect(d).toMatchObject({ first: 1, second: 0, questions: [], row: { phase: 'refused', refusal: refusalOf('cloud_unreachable') } })
  })

  it('refuses home_not_elsewhere, home_not_active and moving on what lgrai.app says', async () => {
    const orgId = await oldCopy()
    const cases: [Record<string, unknown>, keyof typeof OLD_COPY_WORDS][] = [
      [{ home: 'this' }, 'home_not_elsewhere'],
      [{ state: 'frozen' }, 'home_not_active'],
      [{ home: 'other', state: 'hold' }, 'home_not_active'],
      [{ moving: true }, 'moving'],
    ]
    for (const [fields, code] of cases) {
      const d = await decide(orgId, says(orgId, fields))
      expect(d).toMatchObject({ first: 1, second: 0, row: { phase: 'refused', refusal: refusalOf(code), answer: { home: 'global', state: 'active', moving: false, ...fields } } })
      expect(d.questions).toHaveLength(1)
    }
  })

  it('refuses moving with nothing asked when the home row here froze after the request', async () => {
    const orgId = await oldCopy()
    const d = await decide(orgId, says(orgId, {}), () => homeRow(orgId, 'global', 'frozen'))
    expect(d).toMatchObject({ first: 1, second: 0, questions: [], row: { phase: 'refused', refusal: refusalOf('moving') } })
    expect(d.row.askedAt).toBeUndefined()
  })

  it('confirms when lgrai.app says the org lives on lgrai.app or on another server, active and not moving', async () => {
    for (const home of ['global', 'other']) {
      const orgId = await oldCopy()
      const d = await decide(orgId, says(orgId, { home, epoch: 5 }))
      expect(d).toMatchObject({ first: 1, second: 0, row: { phase: 'confirmed', localEpoch: 3, answer: { orgId, home, state: 'active', epoch: 5, moving: false } } })
      expect(d.row.refusal).toBeUndefined()
      expect(d.row.askedAt).toBeDefined()
      expect(d.questions).toHaveLength(1)
      expect(await oldCopyHere(orgId)).toMatchObject({ open: { phase: 'confirmed' }, last: null })
    }
  })
})

/** When lgrai.app, standing in, says it heard of a removal: its own clock. */
const HEARD_AT = new Date('2026-06-01T10:00:00.000Z')

/**
 * lgrai.app, standing in: the org lives on lgrai.app, active and not moving. It keeps every question, and
 * hears every report of a removal at `HEARD_AT`, keeping the reports apart from the questions.
 */
function cloud(orgId: string) {
  const questions: string[] = []
  const reports: any[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') {
      reports.push({ url: String(input), authorization: (init.headers as Record<string, string>)?.authorization, body: JSON.parse(String(init.body)) })
      return Response.json({ ok: true, heardAt: HEARD_AT.toISOString() })
    }
    questions.push(String(input))
    return says(orgId, { epoch: 5 })()
  }) as unknown as typeof fetch
  return { questions, reports, fetchImpl }
}

const recordOf = async (key: string): Promise<any> => {
  const row: any = await NodeState.findById(key).lean()
  return row?.value
}

/** The home row here, read raw: the fence marks it with a field the model does not declare. */
const rowOf = (orgId: string) => OrgHome.collection.findOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { projection: { _id: 0, home: 1, state: 1, epoch: 1, fencedBy: 1 } })

/** A request of the org, confirmed against the home row here at epoch 3: where a removal starts. */
async function confirmed(orgId: string) {
  const asked = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
  expect(await oldCopyTick(new Date(), cloud(orgId).fetchImpl)).toBe(1)
  const key = `old-copy:${orgId}:${asked.requestId}`
  expect(await recordOf(key)).toMatchObject({ phase: 'confirmed', localEpoch: 3 })
  return key
}

/**
 * An old copy with what a removal takes and what it keeps, beside a second org that lives on this
 * server with rows of the same kinds. The old copy's request is confirmed.
 */
async function world() {
  const orgId = await oldCopy()
  const other = await oldCopy('Lives Here Ltd')
  await homeRow(other, SERVER, 'active', 2)
  const oid = new mongoose.Types.ObjectId(orgId)
  const otherOid = new mongoose.Types.ObjectId(other)
  const person = new mongoose.Types.ObjectId()
  const neighbour = new mongoose.Types.ObjectId()
  await Identity.collection.insertMany([
    { _id: person, email: 'ana@example.test', firstName: 'Ana', lastName: 'Petrova' },
    { _id: neighbour, email: 'ivo@example.test', firstName: 'Ivo', lastName: 'Ivanov' },
  ])
  await LocalCredential.collection.insertMany([
    { forOrgId: oid, source: 'lgrai', identityId: person, kind: 'pin', verifier: 'v1' },
    { forOrgId: oid, identityId: person, kind: 'password', verifier: 'v2' },
    { forOrgId: otherOid, source: 'lgrai', identityId: neighbour, kind: 'pin', verifier: 'v3' },
  ])
  for (const [org, tag] of [[oid, 'a'], [otherOid, 'b']] as const) {
    await DesktopEnrollmentKey.collection.insertOne({ orgId: org, name: `key ${tag}`, keyHash: `key-${tag}`, keyPrefix: tag })
    await DesktopEnrollmentCode.collection.insertOne({ orgId: org, codeHash: `code-${tag}`, codePrefix: tag, expiresAt: new Date(Date.now() + 3_600_000) })
    await ReplOrg.collection.insertOne({ orgId: org, pages: [{ from: 1, to: 2 }] })
    await NodeState.create({ _id: `kept-import:${tag}`, value: { orgId: String(org), state: 'running', leaseUntil: new Date() } })
  }
  await NodeState.create({ _id: 'kept-import:a-done', value: { orgId, state: 'done', doneAt: new Date(0) } })
  await NodeState.create({ _id: `move:${orgId}`, value: { orgId, phase: 'done' } })
  const key = await confirmed(orgId)
  return { orgId, oid, other, otherOid, person, neighbour, key }
}

describe('the removal: the fence first, then what goes (oldCopyRound)', () => {
  it('refuses moving a confirmed request whose home row changed since, asks nobody, and removes nothing', async () => {
    const changed: [string, string, number][] = [[SERVER, 'frozen', 4], ['global', 'frozen', 3], ['global', 'active', 4], ['global', 'hold', 3]]
    for (const [home, state, epoch] of changed) {
      const orgId = await oldCopy()
      const key = await confirmed(orgId)
      await homeRow(orgId, home, state, epoch)
      const before = await documentsOf(orgId)
      const { questions, fetchImpl } = cloud(orgId)
      expect(await oldCopyRound(new Date(), fetchImpl)).toEqual({ decided: 0, removed: 0 })
      expect(await recordOf(key)).toMatchObject({ phase: 'refused', localEpoch: 3, refusal: refusalOf('moving') })
      expect(await documentsOf(orgId)).toEqual(before)
      expect(await rowOf(orgId)).toEqual({ home, state, epoch })
      expect(questions).toEqual([])
    }
  })

  it('removes the copy: kept imports ended, enrollment keys, their uses, codes and delivered credentials gone, pages emptied, documents last', async () => {
    const w = await world()
    await desktopOf(w.oid, 'a')
    const before = await documentsOf(w.orgId)
    const { questions, fetchImpl } = cloud(w.orgId)
    const at = new Date()
    expect(await oldCopyRound(at, fetchImpl)).toEqual({ decided: 0, removed: 1 })
    expect(questions).toEqual([])
    expect(await orgHasData(mongoose.connection.db!, w.oid)).toBeNull()
    const stays = [OrgHome.collection.collectionName, ReplOrg.collection.collectionName]
    expect(await documentsOf(w.orgId)).toEqual(Object.fromEntries(stays.map(c => [c, 1])))
    expect(await LocalCredential.collection.countDocuments({ forOrgId: w.oid, source: 'lgrai' })).toBe(0)
    expect(await DesktopEnrollmentKey.collection.countDocuments({ orgId: w.oid })).toBe(0)
    expect(await DesktopEnrollmentKeyUse.collection.countDocuments({ orgId: w.oid })).toBe(0)
    expect(await DesktopEnrollmentCode.collection.countDocuments({ orgId: w.oid })).toBe(0)
    const kept: any = await NodeState.findById('kept-import:a').lean()
    expect(kept.value).toMatchObject({ orgId: w.orgId, state: 'done', doneAt: at, leaseUntil: null })
    const mirror: any = await ReplOrg.collection.findOne({ orgId: w.oid })
    expect(mirror.pages).toEqual([])

    const went = Object.fromEntries(Object.entries(before).filter(([c]) => !stays.includes(c)))
    const record = await recordOf(w.key)
    expect(record).toMatchObject({
      phase: 'removed',
      localEpoch: 3,
      removingAt: at,
      removedAt: at,
      endedImports: 1,
      requestedBy: { userId: ASKER.id, identityId: ASKER.iid, name: 'Ana Petrova', username: 'ana' },
    })
    expect(record.counts).toEqual({ ...went, [LocalCredential.collection.collectionName]: 1 })
    expect(record.error).toBeUndefined()
    expect(await oldCopyHere(w.orgId)).toMatchObject({ open: null, last: { phase: 'removed' } })
  })
})

type HomeRowHere = { home: string; state: string; epoch: number; fencedBy?: string }

/** The home row here set to exactly `row`, read raw as the removal reads it: no mark unless `row` carries one. */
async function rowIs(orgId: mongoose.Types.ObjectId, row: HomeRowHere) {
  await OrgHome.collection.updateOne({ orgId }, { $unset: { fencedBy: '' } })
  await OrgHome.collection.updateOne({ orgId }, { $set: row })
  forgetAllHomes()
}

describe('a removal past its licence goes on only under its own fence (oldCopyRound)', () => {
  // The home row a round can find under a removing record: each one without this removal's fence.
  const unfenced: [string, (w: { orgId: string; key: string }) => HomeRowHere][] = [
    ['back to active with no mark', () => ({ home: 'global', state: 'active', epoch: 3 })],
    ['frozen with the mark of another record', w => ({ home: 'global', state: 'frozen', epoch: 3, fencedBy: `old-copy:${w.orgId}:9` })],
    ['frozen with this mark at another epoch', w => ({ home: 'global', state: 'frozen', epoch: 4, fencedBy: w.key })],
    ['held by a restore with this mark still on it', w => ({ home: 'global', state: 'hold', epoch: 3, fencedBy: w.key })],
  ]
  for (const [title, rowFor] of unfenced) {
    it(`stops a removing record whose home row is ${title}: the reason is on the record, nothing goes, lgrai.app hears nothing, and with the fence back the next round removes the copy`, async () => {
      const w = await world()
      await desktopOf(w.oid, 'a')
      const db = mongoose.connection.db!
      // Past the licence, as a round that stopped after it leaves the record; then the row loses the fence.
      await NodeState.updateOne({ _id: w.key }, { $set: { 'value.phase': 'removing', 'value.removingAt': new Date() } })
      const row = rowFor(w)
      await rowIs(w.oid, row)
      const counted = async () => ({
        contacts: await db.collection('contacts').countDocuments({ orgId: w.oid }),
        orgs: await Org.collection.countDocuments({ _id: w.oid }),
        keys: await DesktopEnrollmentKey.collection.countDocuments({ orgId: w.oid }),
        pages: ((await ReplOrg.collection.findOne({ orgId: w.oid }))?.pages ?? []).length,
      })
      const start = await counted()
      expect(start).toEqual({ contacts: 1, orgs: 1, keys: 1, pages: 1 })
      const before = await documentsOf(w.orgId)

      const held = cloud(w.orgId)
      expect(await oldCopyRound(new Date(), held.fetchImpl)).toEqual({ decided: 0, removed: 0 })
      expect([held.questions, held.reports]).toEqual([[], []])
      const stopped = await recordOf(w.key)
      expect(stopped).toMatchObject({ phase: 'removing', error: { message: 'the home row here no longer carries the fence of this removal; nothing more is removed without it' } })
      expect([stopped.counts, stopped.endedImports, stopped.removedAt]).toEqual([undefined, undefined, undefined])
      expect(await counted()).toEqual(start)
      expect(await documentsOf(w.orgId)).toEqual(before)
      expect(await NodeState.countDocuments({ _id: 'kept-import:a', 'value.state': 'running' })).toBe(1)
      expect(await rowOf(w.orgId)).toEqual(row)

      await rowIs(w.oid, { home: 'global', state: 'frozen', epoch: 3, fencedBy: w.key })
      const freed = cloud(w.orgId)
      expect(await oldCopyRound(new Date(), freed.fetchImpl)).toEqual({ decided: 0, removed: 1 })
      expect(freed.questions).toEqual([])
      expect(freed.reports).toHaveLength(1)
      const record = await recordOf(w.key)
      expect(record).toMatchObject({ phase: 'removed', endedImports: 1 })
      expect(record.error).toBeUndefined()
      expect(await counted()).toEqual({ contacts: 0, orgs: 0, keys: 0, pages: 0 })
      expect(await orgHasData(db, w.oid)).toBeNull()
      expect(await rowOf(w.orgId)).toEqual({ home: 'global', state: 'active', epoch: 3 })
    })
  }
})

/** A desktop of the org, and the use of the enrollment key that registered it. */
async function desktopOf(org: mongoose.Types.ObjectId, tag: string) {
  const desktopId = new mongoose.Types.ObjectId()
  await Desktop.collection.insertOne({ _id: desktopId, orgId: org, name: `till ${tag}`, keyPrefix: tag })
  await DesktopEnrollmentKeyUse.collection.insertOne({ orgId: org, desktopId, keyPrefix: tag, usedAt: new Date() })
}

/** Every row that names the org by its id, by collection, as stored: the org, its data, its credentials and its node rows. */
async function rowsNaming(orgId: string) {
  const db = mongoose.connection.db!
  const id = new mongoose.Types.ObjectId(orgId)
  const filter = { $or: [{ _id: id }, { orgId: id }, { orgId }, { forOrgId: id }, { 'value.orgId': orgId }] }
  const out: Record<string, unknown[]> = {}
  for (const c of await db.listCollections({ type: 'collection' }).toArray()) {
    const docs = await db.collection(c.name).find(filter).sort({ _id: 1 }).toArray()
    if (docs.length) out[c.name] = docs
  }
  return out
}

const countsOf = (rows: Record<string, unknown[]>) => Object.fromEntries(Object.entries(rows).map(([c, docs]) => [c, docs.length]))

describe('the removal owes its proofs (oldCopyRound)', () => {
  it('keeps what is no copy: the persons, a credential without a source, a file, the node rows, the journal, and the home row as it began', async () => {
    const w = await world()
    await User.collection.insertOne({ orgId: w.oid, identityId: w.person, username: 'ana', email: 'ana@example.test' })
    await ReplJournal.collection.insertOne({ orgId: w.oid, coll: 'contacts', docId: new mongoose.Types.ObjectId(), seq: 1, op: 'upsert' })
    const uploads = config.upload.dir
    Object.assign(config.upload, { dir: join(root, 'uploads') })
    try {
      const folder = join(config.upload.dir, w.orgId, 'docs')
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'kept.pdf'), 'kept')
      const persons = await Identity.collection.find({}).sort({ _id: 1 }).toArray()
      const sourceless = await LocalCredential.collection.find({ forOrgId: w.oid, source: { $exists: false } }).toArray()
      const journal = await ReplJournal.collection.find({ orgId: w.oid }).toArray()
      const nodeRows = async () => (await NodeState.find({}, { _id: 1 }).lean()).map(r => String(r._id)).sort()
      const rowsBefore = await nodeRows()
      expect(persons.map(p => String(p._id))).toEqual(expect.arrayContaining([String(w.person), String(w.neighbour)]))
      expect(sourceless).toHaveLength(1)
      expect(journal).toHaveLength(1)
      expect(rowsBefore).toEqual(expect.arrayContaining([w.key, `move:${w.orgId}`, 'kept-import:a', 'kept-import:a-done']))

      const { fetchImpl } = cloud(w.orgId)
      expect(await oldCopyRound(new Date(), fetchImpl)).toEqual({ decided: 0, removed: 1 })
      expect(await orgHasData(mongoose.connection.db!, w.oid)).toBeNull()
      expect(await User.collection.countDocuments({ orgId: w.oid })).toBe(0)
      expect(await Identity.collection.find({}).sort({ _id: 1 }).toArray()).toEqual(persons)
      expect(await LocalCredential.collection.find({ forOrgId: w.oid }).toArray()).toEqual(sourceless)
      expect(readFileSync(join(folder, 'kept.pdf'), 'utf8')).toBe('kept')
      expect(await nodeRows()).toEqual(rowsBefore)
      expect(await ReplJournal.collection.find({ orgId: w.oid }).toArray()).toEqual(journal)
      expect(await rowOf(w.orgId)).toEqual({ home: 'global', state: 'active', epoch: 3 })
      expect(await recordOf(w.key)).toMatchObject({ phase: 'removed', localEpoch: 3 })
    } finally {
      Object.assign(config.upload, { dir: uploads })
    }
  })

  it('leaves the second org untouched: every collection holds the same rows of it, each as it was', async () => {
    const w = await world()
    await desktopOf(w.oid, 'a')
    await desktopOf(w.otherOid, 'b')
    const before = await rowsNaming(w.other)
    for (const name of [LocalCredential, DesktopEnrollmentKey, DesktopEnrollmentCode, Desktop, DesktopEnrollmentKeyUse, ReplOrg, NodeState].map(m => m.collection.collectionName)) {
      expect(before[name]).toHaveLength(1)
    }
    const { fetchImpl } = cloud(w.orgId)
    expect(await oldCopyRound(new Date(), fetchImpl)).toEqual({ decided: 0, removed: 1 })
    expect(await orgHasData(mongoose.connection.db!, w.oid)).toBeNull()
    const after = await rowsNaming(w.other)
    expect(countsOf(after)).toEqual(countsOf(before))
    expect(after).toEqual(before)
  })

  it('stops after the licence when a step throws: the error is on the record, nothing after the step goes, and the next round finishes without asking', async () => {
    const w = await world()
    const before = await documentsOf(w.orgId)
    const keys = DesktopEnrollmentKey.collection.collectionName
    const codes = DesktopEnrollmentCode.collection.collectionName
    const spy = spyOn(LocalCredential, 'deleteMany').mockImplementationOnce(() => {
      throw new Error('the delivered credentials could not be deleted')
    })
    try {
      const first = cloud(w.orgId)
      expect(await oldCopyRound(new Date(), first.fetchImpl)).toEqual({ decided: 0, removed: 0 })
      expect(first.questions).toEqual([])
    } finally {
      spy.mockRestore()
    }
    const stopped = await recordOf(w.key)
    expect(stopped).toMatchObject({ phase: 'removing', endedImports: 1, error: { message: 'the delivered credentials could not be deleted' } })
    expect(stopped.counts).toEqual({ [keys]: 1, [codes]: 1 })
    expect(await LocalCredential.collection.countDocuments({ forOrgId: w.oid, source: 'lgrai' })).toBe(1)
    expect((await ReplOrg.collection.findOne({ orgId: w.oid }))?.pages).toHaveLength(1)
    expect(await documentsOf(w.orgId)).toEqual(Object.fromEntries(Object.entries(before).filter(([c]) => c !== keys && c !== codes)))
    expect(await rowOf(w.orgId)).toEqual({ home: 'global', state: 'frozen', epoch: 3, fencedBy: w.key })

    const next = cloud(w.orgId)
    expect(await oldCopyRound(new Date(), next.fetchImpl)).toEqual({ decided: 0, removed: 1 })
    expect(next.questions).toEqual([])
    const stays = [OrgHome.collection.collectionName, ReplOrg.collection.collectionName]
    const record = await recordOf(w.key)
    expect(record).toMatchObject({ phase: 'removed', endedImports: 1 })
    expect(record.counts).toEqual({ ...Object.fromEntries(Object.entries(before).filter(([c]) => !stays.includes(c))), [LocalCredential.collection.collectionName]: 1 })
    expect(record.error).toBeUndefined()
    expect(await orgHasData(mongoose.connection.db!, w.oid)).toBeNull()
    expect(await rowOf(w.orgId)).toEqual({ home: 'global', state: 'active', epoch: 3 })
  })

  it('does nothing in a round after removed: nothing is deleted, nobody is asked, and the record stays as it is', async () => {
    const w = await world()
    expect(await oldCopyRound(new Date(), cloud(w.orgId).fetchImpl)).toEqual({ decided: 0, removed: 1 })
    const record = await recordOf(w.key)
    expect(record).toMatchObject({ phase: 'removed' })
    expect(record.liftedAt).toBeInstanceOf(Date)
    // Rows of the kinds the removal takes, written after it: a later round must not take them.
    await mongoose.connection.db!.collection('contacts').insertOne({ orgId: w.oid, companyName: 'Later Ltd' })
    await LocalCredential.collection.insertOne({ forOrgId: w.oid, source: 'lgrai', identityId: w.person, kind: 'pin', verifier: 'v4' })
    await DesktopEnrollmentKey.collection.insertOne({ orgId: w.oid, name: 'key c', keyHash: 'key-c', keyPrefix: 'c' })
    await ReplOrg.collection.updateOne({ orgId: w.oid }, { $set: { pages: [{ from: 3, to: 4 }] } })
    await NodeState.create({ _id: 'kept-import:c', value: { orgId: w.orgId, state: 'running', leaseUntil: new Date() } })
    const before = await rowsNaming(w.orgId)

    const later = cloud(w.orgId)
    expect(await oldCopyRound(new Date(Date.now() + 60_000), later.fetchImpl)).toEqual({ decided: 0, removed: 0 })
    expect(later.questions).toEqual([])
    expect(await rowsNaming(w.orgId)).toEqual(before)
    expect(await recordOf(w.key)).toEqual(record)
    expect(await rowOf(w.orgId)).toEqual({ home: 'global', state: 'active', epoch: 3 })
  })

  it('takes a fence left before the licence as its own, and refuses moving a row frozen without its mark or with another', async () => {
    const w = await world()
    // A round that stopped between the fence and the licence: the row carries the mark, the record is still confirmed.
    await OrgHome.collection.updateOne({ orgId: w.oid }, { $set: { state: 'frozen', fencedBy: w.key } })
    const { questions, fetchImpl } = cloud(w.orgId)
    expect(await oldCopyRound(new Date(), fetchImpl)).toEqual({ decided: 0, removed: 1 })
    expect(questions).toEqual([])
    expect(await recordOf(w.key)).toMatchObject({ phase: 'removed', localEpoch: 3 })
    expect(await orgHasData(mongoose.connection.db!, w.oid)).toBeNull()
    expect(await rowOf(w.orgId)).toEqual({ home: 'global', state: 'active', epoch: 3 })

    for (const mark of [null, 'another']) {
      const orgId = await oldCopy()
      const key = await confirmed(orgId)
      const fenced = mark ? { fencedBy: `old-copy:${orgId}:9` } : {}
      await OrgHome.collection.updateOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { $set: { state: 'frozen', ...fenced } })
      const before = await documentsOf(orgId)
      const asked = cloud(orgId)
      expect(await oldCopyRound(new Date(), asked.fetchImpl)).toEqual({ decided: 0, removed: 0 })
      expect(asked.questions).toEqual([])
      expect(await recordOf(key)).toMatchObject({ phase: 'refused', localEpoch: 3, refusal: refusalOf('moving') })
      expect(await documentsOf(orgId)).toEqual(before)
      expect(await rowOf(orgId)).toEqual({ home: 'global', state: 'frozen', epoch: 3, ...fenced })
    }
  })

  it('removes once when two rounds start together: one licence, the counts are what was there, and no fence is left behind', async () => {
    const w = await world()
    const before = await documentsOf(w.orgId)
    const [one, two] = [cloud(w.orgId), cloud(w.orgId)]
    const results = await Promise.all([oldCopyRound(new Date(), one.fetchImpl), oldCopyRound(new Date(), two.fetchImpl)])
    expect(results.map(r => r.removed).sort()).toEqual([0, 1])
    expect([...one.questions, ...two.questions]).toEqual([])
    const stays = [OrgHome.collection.collectionName, ReplOrg.collection.collectionName]
    const record = await recordOf(w.key)
    expect(record).toMatchObject({ phase: 'removed', endedImports: 1 })
    expect(record.counts).toEqual({ ...Object.fromEntries(Object.entries(before).filter(([c]) => !stays.includes(c))), [LocalCredential.collection.collectionName]: 1 })
    expect(await orgHasData(mongoose.connection.db!, w.oid)).toBeNull()
    expect(await rowOf(w.orgId)).toEqual({ home: 'global', state: 'active', epoch: 3 })

    // The second round read the request as confirmed, and reaches its fence only after the first removed the copy and lifted the fence.
    const orgId = await oldCopy()
    const key = await confirmed(orgId)
    let release = () => {}
    const gate = new Promise<void>(r => (release = r))
    const original = OrgHome.collection.updateOne
    const spy = spyOn(OrgHome.collection, 'updateOne').mockImplementationOnce((async (...args: unknown[]) => {
      await gate
      return Reflect.apply(original, OrgHome.collection, args)
    }) as never)
    try {
      const slow = oldCopyRound(new Date(), cloud(orgId).fetchImpl)
      for (let i = 0; i < 300 && spy.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 10))
      expect(spy.mock.calls.length).toBe(1)
      expect(await oldCopyRound(new Date(), cloud(orgId).fetchImpl)).toEqual({ decided: 0, removed: 1 })
      const done = await recordOf(key)
      expect(done).toMatchObject({ phase: 'removed' })
      release()
      expect(await slow).toEqual({ decided: 0, removed: 0 })
      expect(await recordOf(key)).toEqual(done)
    } finally {
      release()
      spy.mockRestore()
    }
    expect(await rowOf(orgId)).toEqual({ home: 'global', state: 'active', epoch: 3 })
  })

  it('the desktop rows: the copy takes its desktop and the use of its enrollment key, and the second org keeps both as they were', async () => {
    const w = await world()
    await desktopOf(w.oid, 'a')
    await desktopOf(w.otherOid, 'b')
    const kinds = [Desktop, DesktopEnrollmentKeyUse].map(m => m.collection)
    const theirs = await Promise.all(kinds.map(c => c.find({ orgId: w.otherOid }).toArray()))
    expect(await Promise.all(kinds.map(c => c.countDocuments({ orgId: w.oid })))).toEqual([1, 1])
    expect(await oldCopyRound(new Date(), cloud(w.orgId).fetchImpl)).toEqual({ decided: 0, removed: 1 })
    // The desktop goes with the documents; the use goes with the keys it speaks of, and each is counted.
    expect(await Promise.all(kinds.map(c => c.countDocuments({ orgId: w.oid })))).toEqual([0, 0])
    const record = await recordOf(w.key)
    expect(kinds.map(c => record.counts[c.collectionName])).toEqual([1, 1])
    expect(await Promise.all(kinds.map(c => c.find({ orgId: w.otherOid }).toArray()))).toEqual(theirs)
  })
})

/** lgrai.app taking each report of a removal by `answer`, one call per try; where the org lives it answers as `cloud` does. */
function hears(orgId: string, answer: () => Response) {
  const reports: any[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return says(orgId, { epoch: 5 })()
    reports.push({ url: String(input), body: JSON.parse(String(init.body)) })
    return answer()
  }) as unknown as typeof fetch
  return { reports, fetchImpl }
}

describe('the report of the removal to lgrai.app (oldCopyRound)', () => {
  it('a 200 ends it: the record holds when lgrai.app heard, by its clock, and the next round sends nothing', async () => {
    const w = await world()
    const at = new Date()
    const { questions, reports, fetchImpl } = cloud(w.orgId)
    expect(await oldCopyRound(at, fetchImpl)).toEqual({ decided: 0, removed: 1 })
    const record = await recordOf(w.key)
    expect(record).toMatchObject({ phase: 'removed', removedAt: at, liftedAt: at, heardAt: HEARD_AT })
    expect(record.reportTry).toBeUndefined()
    expect(questions).toEqual([])
    expect(reports).toHaveLength(1)
    const { url, authorization, body } = reports[0]
    expect([url, authorization]).toEqual(['https://lgrai.test/api/node/v1/old-copy-removed', 'Bearer node-token'])
    const removalId = `${w.orgId}-1-${new Date(record.requestedAt).getTime().toString(36)}`
    expect(body).toMatchObject({ orgId: w.orgId, removalId, at: at.toISOString(), by: 'Ana Petrova' })
    expect(Object.fromEntries(body.documents.map((d: any) => [d.name, d.count]))).toEqual(record.counts)

    const next = cloud(w.orgId)
    expect(await oldCopyRound(new Date(at.getTime() + 60_000), next.fetchImpl)).toEqual({ decided: 0, removed: 0 })
    expect([next.questions, next.reports]).toEqual([[], []])
    expect(await recordOf(w.key)).toEqual(record)
  })

  it('a thrown call, a 500, a 404 and a 409 of either code each leave it to the next round, with what the try met written and logged once while it stands', async () => {
    const answers: [() => Response, number | null, string | null][] = [
      [() => { throw new Error('the network is down') }, null, null],
      [() => new Response('broken', { status: 500 }), 500, null],
      [() => Response.json({ code: 'not_found' }, { status: 404 }), 404, 'not_found'],
      [() => Response.json({ code: 'lives_here' }, { status: 409 }), 409, 'lives_here'],
      [() => Response.json({ code: 'moving' }, { status: 409 }), 409, 'moving'],
    ]
    const warn = spyOn(logger, 'warn')
    const logged = () => warn.mock.calls.filter(c => String(c[1]).includes('has not taken the report')).length
    try {
      for (const [answer, status, code] of answers) {
        const orgId = await oldCopy()
        const key = await confirmed(orgId)
        const at = new Date()
        const first = hears(orgId, answer)
        const before = logged()
        expect(await oldCopyRound(at, first.fetchImpl)).toEqual({ decided: 0, removed: 1 })
        const record = await recordOf(key)
        expect(record).toMatchObject({ phase: 'removed', liftedAt: at, reportTry: { triedAt: at, status, code } })
        expect(record.heardAt).toBeUndefined()
        const again = hears(orgId, answer)
        expect(await oldCopyRound(new Date(at.getTime() + 60_000), again.fetchImpl)).toEqual({ decided: 0, removed: 0 })
        expect([first.reports.length, again.reports.length, logged() - before]).toEqual([1, 1, 1])
        expect(await recordOf(key)).toEqual(record)
        forgetAllHomes()
        await clearCollections()
      }
    } finally {
      warn.mockRestore()
    }
  })

  it('sends the same removalId on every try, another for another removal of the org, and keeps each field inside the route bounds', async () => {
    const orgId = await oldCopy()
    await requestOldCopyRemoval(orgId, 'Old Copy Ltd', { ...ASKER, firstName: 'Ana'.repeat(80), lastName: '' })
    expect(await oldCopyTick(new Date(), cloud(orgId).fetchImpl)).toBe(1)
    const key = `old-copy:${orgId}:1`
    const at = new Date()
    const failing = hears(orgId, () => new Response('broken', { status: 500 }))
    expect(await oldCopyRound(at, failing.fetchImpl)).toEqual({ decided: 0, removed: 1 })
    const later = new Date(at.getTime() + 60_000)
    const taking = hears(orgId, () => new Response(null, { status: 200 }))
    expect(await oldCopyRound(later, taking.fetchImpl)).toEqual({ decided: 0, removed: 0 })
    const [one, two] = [...failing.reports, ...taking.reports].map(r => r.body)
    expect(two).toEqual(one)
    expect(one.removalId).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect([one.at.length <= 64, one.by.length, one.documents.length > 0, one.documents.length <= 200]).toEqual([true, 200, true, true])
    expect(one.documents.every((d: any) => /^[A-Za-z0-9_-]{1,64}$/.test(d.name) && Number.isSafeInteger(d.count) && d.count >= 0)).toBe(true)
    // An answer that carries no time of its own is written with this server's.
    const record = await recordOf(key)
    expect(record).toMatchObject({ phase: 'removed', heardAt: later })
    // Another removal of the same org here, even one numbered 1 again, sends another id.
    for (const another of [{ requestId: '2', seq: 2 }, { requestedAt: new Date(record.requestedAt.getTime() + 1) }]) {
      expect(reportOf({ ...record, ...another }).report.removalId).not.toBe(one.removalId)
    }
  })

  it('does not report a removal whose fence is not lifted, and reports it in the round that lifts the fence', async () => {
    const w = await world()
    const at = new Date()
    // A removal done up to its fence, which a restore holds meanwhile: the home row keeps the mark.
    await NodeState.updateOne({ _id: w.key }, { $set: { 'value.phase': 'removed', 'value.removingAt': at, 'value.removedAt': at } })
    await OrgHome.collection.updateOne({ orgId: w.oid }, { $set: { state: 'hold', fencedBy: w.key } })
    forgetAllHomes()
    const held = cloud(w.orgId)
    expect(await oldCopyRound(at, held.fetchImpl)).toEqual({ decided: 0, removed: 0 })
    expect(held.reports).toEqual([])
    const waiting = await recordOf(w.key)
    expect([waiting.liftedAt, waiting.heardAt, waiting.reportTry]).toEqual([undefined, undefined, undefined])
    await OrgHome.collection.updateOne({ orgId: w.oid }, { $set: { state: 'frozen' } })
    forgetAllHomes()
    const later = new Date(at.getTime() + 60_000)
    const freed = cloud(w.orgId)
    expect(await oldCopyRound(later, freed.fetchImpl)).toEqual({ decided: 0, removed: 0 })
    expect(freed.reports).toHaveLength(1)
    expect(await recordOf(w.key)).toMatchObject({ liftedAt: later, heardAt: HEARD_AT })
  })

  it('oldCopyHere shows a removal that lgrai.app has not heard of yet: no heardAt, and what the last try met', async () => {
    const w = await world()
    const at = new Date()
    expect(await oldCopyRound(at, hears(w.orgId, () => new Response('broken', { status: 500 })).fetchImpl)).toEqual({ decided: 0, removed: 1 })
    const shown = await oldCopyHere(w.orgId)
    expect(shown).toMatchObject({ open: null, last: { phase: 'removed', liftedAt: at, reportTry: { triedAt: at, status: 500, code: null } } })
    expect(shown.last?.heardAt).toBeUndefined()
    expect(await oldCopyRound(new Date(at.getTime() + 60_000), cloud(w.orgId).fetchImpl)).toEqual({ decided: 0, removed: 0 })
    const heard = await oldCopyHere(w.orgId)
    expect(heard).toMatchObject({ open: null, last: { phase: 'removed', heardAt: HEARD_AT } })
    expect(heard.last?.reportTry).toBeUndefined()
  })

  it('cuts a count list of more than 200 collections to the 200 largest, and counts the cut on the record', async () => {
    const w = await world()
    const at = new Date()
    expect(await oldCopyRound(at, hears(w.orgId, () => new Response('broken', { status: 500 })).fetchImpl)).toEqual({ decided: 0, removed: 1 })
    const counts = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`c${i}`, i + 1]))
    await NodeState.updateOne({ _id: w.key }, { $set: { 'value.counts': counts } })
    const { reports, fetchImpl } = cloud(w.orgId)
    expect(await oldCopyRound(new Date(at.getTime() + 60_000), fetchImpl)).toEqual({ decided: 0, removed: 0 })
    const sent: { name: string; count: number }[] = reports[0].body.documents
    expect([sent.length, sent[0].name, Math.min(...sent.map(d => d.count))]).toEqual([200, 'c204', 6])
    expect(await recordOf(w.key)).toMatchObject({ heardAt: HEARD_AT, reportCut: 5 })
  })
})
