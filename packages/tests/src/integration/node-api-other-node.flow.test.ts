import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { FencedExport, Identity, Invite, MirrorBlob, MirrorState, OnpremCredential, OrgHome, OrgMove, RelayJob, ServerNode, User } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes } from 'db/home/home'
import { generateSealKey } from 'services/biz/crypto/node-seal'
import { authorize } from 'services/biz/idp/idp.service'
import { blobUnavailable } from 'services/biz/replication/mirror-blobs'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { showsB } from '../../../../scripts/tenant-node-client'

/**
 * What the node API does for ANOTHER node (FR-20 criterion 38, roomler/lgr#1262), asked as node a about the things of org b
 * that the field lane has no live copy of: b's live move (its copy, its failure, its report, its move back), its promotion's
 * fenced export, an accepted join, a document job, a sign-in code, a file row waiting on the mirror. Each is refused to node
 * a and leaves b's thing as it was; asked as node b the same request is heard, so a refusal is the node's and not a broken
 * request's. The lane asks the rest (`integration/tenant-node-client.flow.test.ts`).
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const REDIRECT = 'http://127.0.0.1:47123/auth/idp/callback'
const app = new Elysia().use(createApiApp())
const made: string[] = []

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { forgetAllHomes(); await clearCollections(); for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }) })

async function shop() {
  const org = await createTestOrg()
  const identity: any = await Identity.create({ email: `p-${randomBytes(4).toString('hex')}@shop.test`, firstName: 'Petya', lastName: 'Petrova' })
  const admin = await createTestUser(org._id, { role: 'admin', identityId: identity._id, email: identity.email } as any)
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  await OrgHome.updateOne({ orgId: org._id }, { $set: { home: stub.nodeId, epoch: 1, state: 'active', since: new Date(), changedBy: 'test' } }, { upsert: true })
  forgetAllHomes()
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) }))
    const text = await res.text()
    let json: any = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: res.status, json, text }
  }
  return { org, orgId: String(org._id), identity, admin, nodeId: stub.nodeId, token, call }
}

type Shop = Awaited<ReturnType<typeof shop>>
const move = (s: Shop, over: Record<string, unknown>) => OrgMove.create({ orgId: s.org._id, from: 'global', epochFrom: 1, epochTo: 2, startedBy: s.admin._id, startedAt: new Date(), ...over } as any)
const code = (r: { status: number; json: any }) => `${r.status} ${r.json?.code ?? ''}`.trim()

/** A join of the shop's org that waits for its server: a person accepted the server's invitation at `at` (a valid invite: it has its `code`). */
async function aJoinOf(s: Shop, at = new Date(Date.now() - 30_000)) {
  const newcomer: any = await Identity.create({ email: `n-${randomBytes(4).toString('hex')}@shop.test`, firstName: 'Nina', lastName: 'Newcomer' })
  return (await Invite.create({
    code: randomBytes(12).toString('hex'), orgId: s.org._id, origin: 'node', nodeId: s.nodeId, proposalId: new mongoose.Types.ObjectId(),
    inviterId: s.admin._id, inviterIdentityId: s.identity._id, targetEmail: newcomer.email, maxUses: 1, useCount: 1, status: 'exhausted',
    expiresAt: new Date(Date.now() + 86_400_000), join: { identityId: newcomer._id, acceptedAt: at, state: 'accepted' },
  } as any)) as any
}
const joinState = async (join: any) => String(((await Invite.findById(join._id).lean()) as any).join.state)
const listedJoins = async (s: Shop) => ((await s.call('GET', '/api/node/v1/member-joins')).json.items as any[]).map(i => `${i.joinId} ${i.orgId}`)

describe('node a asks for what is org b\'s: its moves', () => {
  it('b\'s live copy is served to its own node and to no other; its failure, its report and its move back are heard from its own node only', async () => {
    const [a, b, c] = [await shop(), await shop(), await shop()]
    const dir = join(config.upload.dir, b.orgId, 'backups', 'moves')
    mkdirSync(dir, { recursive: true }); made.push(join(config.upload.dir, b.orgId))
    writeFileSync(join(dir, 'b.bundle'), 'bundle'); writeFileSync(join(dir, 'b.files'), 'files')
    const copy = await move(b, { kind: 'to_master', state: 'copying', to: b.nodeId, bundle: { file: 'b.bundle', sha256: 'a'.repeat(64), bytes: 6, documents: 0, people: 0, credentials: 0 }, files: { file: 'b.files', sha256: 'b'.repeat(64), bytes: 5, count: 0 } })
    const back = await move(c, { kind: 'to_global', state: 'freezing', from: c.nodeId, to: 'global' })
    const stateOf = async (m: any) => String(((await OrgMove.findById(m._id).lean()) as any).state)
    for (const part of ['bundle', 'files']) {
      expect(code(await a.call('GET', `/api/node/v1/moves/${copy._id}/${part}`))).toBe('404 not_found')
      expect((await b.call('GET', `/api/node/v1/moves/${copy._id}/${part}`)).status).toBe(200)
    }
    expect(code(await a.call('POST', `/api/node/v1/moves/${copy._id}/failed`, { reason: 'from another node' }))).toBe('409 not_copying')
    expect(code(await a.call('POST', `/api/node/v1/moves/${copy._id}/copied`, { digests: {}, people: 0, credentials: 0 }))).toBe('409 not_copying')
    expect(await stateOf(copy)).toBe('copying')
    expect(code(await a.call('POST', `/api/node/v1/moves/${back._id}/drained`, { head: 3 }))).toBe('404 not_found')
    expect(await stateOf(back)).toBe('freezing')
    expect(code(await a.call('POST', `/api/node/v1/moves/${back._id}/failed`, { reason: 'from another node' }))).toBe('409 not_copying')
    expect(await stateOf(back)).toBe('freezing')
    // As the move's own node the same requests are heard: the move back drains and the copy's failure ends it.
    expect((await c.call('POST', `/api/node/v1/moves/${back._id}/drained`, { head: 3 })).status).toBe(200)
    expect(await stateOf(back)).not.toBe('freezing')
    expect((await b.call('POST', `/api/node/v1/moves/${copy._id}/failed`, { reason: 'its own' })).status).toBe(200)
    expect(await stateOf(copy)).toBe('aborted')
  })

  it('b\'s promotion\'s fenced export: its status and its chunks are b\'s node\'s only, and a chunk from another node writes nothing', async () => {
    const [a, b] = [await shop(), await shop()]
    const promo = await move(b, { kind: 'promote', state: 'done', from: b.nodeId, to: 'global', endedAt: new Date() })
    expect(code(await a.call('GET', `/api/node/v1/moves/${promo._id}/fenced-export`))).toBe('404 not_found')
    expect((await b.call('GET', `/api/node/v1/moves/${promo._id}/fenced-export`)).json.state).toBe('none')
    const sha = createHash('sha256').update('x').digest('hex')
    const put = async (s: typeof a) => {
      const res = await app.handle(new Request(`http://localhost/api/node/v1/moves/${promo._id}/fenced-export?offset=0&size=1&sha256=${sha}`, { method: 'PUT', headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/octet-stream' }, body: 'x' }))
      return { status: res.status, json: await res.json().catch(() => null) }
    }
    expect(code(await put(a))).toBe('404 not_found')
    expect(await FencedExport.countDocuments({ moveId: promo._id })).toBe(0)
    expect((await put(b)).status).toBe(200)
    expect(await FencedExport.countDocuments({ moveId: promo._id })).toBe(1)
  })
})

describe('node a asks for what is org b\'s: its joins, its jobs, its code, its people, its files', () => {
  it('b\'s accepted join is listed to its own node and to no other, and acknowledged by its own node and by no other', async () => {
    const [a, b] = [await shop(), await shop()]
    const join = await aJoinOf(b)
    const joinId = String(join._id)
    expect(await listedJoins(b)).toEqual([`${joinId} ${b.orgId}`])
    expect(await listedJoins(a)).toEqual([])
    const ack = (s: Shop) => s.call('POST', '/api/node/v1/member-joins/ack', { items: [{ joinId, outcome: 'joined' }] })
    // Node a's acknowledgement is answered as for a join that is not there: nothing moves, and no membership is made.
    const refused = await ack(a)
    expect([refused.status, refused.json.acked, refused.json.results]).toEqual([200, 0, [{ joinId, result: 'unknown' }]])
    expect(await joinState(join)).toBe('accepted')
    expect(await User.collection.countDocuments({ _id: join.proposalId })).toBe(0)
    // As b's own node the same acknowledgement is heard: the join is taken, with its membership.
    const own = await ack(b)
    expect([own.status, own.json.acked, own.json.results]).toEqual([200, 1, [{ joinId, result: 'moved', state: 'joined' }]])
    expect(await joinState(join)).toBe('joined')
    expect(await User.collection.countDocuments({ _id: join.proposalId, orgId: b.org._id })).toBe(1)
  })

  it('b\'s accepted join that has waited its time is ended by a read of its own node, and by a read of no other', async () => {
    const [a, b] = [await shop(), await shop()]
    const old = await aJoinOf(b, new Date(Date.now() - 31 * 86_400_000))
    expect(await listedJoins(a)).toEqual([])
    expect(await joinState(old)).toBe('accepted')
    expect(await listedJoins(b)).toEqual([])
    expect(await joinState(old)).toBe('ended')
  })

  it('b\'s document job is read by its own node and is unknown to node a', async () => {
    const [a, b] = [await shop(), await shop()]
    await RelayJob.create({ _id: `${b.nodeId}:tn-job-0001`, nodeId: b.nodeId, orgId: b.org._id, op: 'match-lines', state: 'done', result: { ok: 1 }, leaseUntil: new Date(Date.now() + 60_000), createdAt: new Date() } as any)
    expect(code(await a.call('GET', '/api/node/v1/relay/documents/tn-job-0001'))).toBe('404 unknown_job')
    expect((await b.call('GET', '/api/node/v1/relay/documents/tn-job-0001')).json.state).toBe('done')
  })

  it('b\'s sign-in code is redeemed by its own node, and node a gets no assertion for it', async () => {
    const [a, b] = [await shop(), await shop()]
    const redeem = async (s: typeof a, c: string, verifier: string) => s.call('POST', '/api/node/v1/idp/redeem', { code: c, codeVerifier: verifier, redirectUri: REDIRECT })
    const make = async () => {
      const verifier = randomBytes(32).toString('base64url')
      const { code: c } = await authorize({ identityId: String(b.identity._id), tv: b.identity.tokenVersion ?? 0, amr: ['pwd'], clientId: b.nodeId, orgId: b.orgId, redirectUri: REDIRECT, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), codeChallengeMethod: 'S256' })
      return { c, verifier }
    }
    const [one, two] = [await make(), await make()]
    const refused = await redeem(a, one.c, one.verifier)
    expect([refused.status, refused.json?.assertion]).toEqual([400, undefined])
    const own = await redeem(b, two.c, two.verifier)
    expect([own.status, typeof own.json?.assertion]).toEqual([200, 'string'])
  })

  it('node a sees none of b\'s in what the cloud tells it: its registration, its people, its credentials', async () => {
    const [a, b] = [await shop(), await shop()]
    expect(((await a.call('GET', '/api/node/v1/self')).json.orgs as any[]).map(o => o.id)).toEqual([a.orgId])
    // Each org has a mirror record with a chain, and a refusal that says its history went back: the registration says that of a's, in
    // `mirrors` and `wentBack`, and not a word of b's, in any field of it (the client looks for b's id, slug and chain hash in all of it).
    const refusedAt = new Date(Date.now() - 60_000)
    const chains = { a: 'ab'.repeat(32), b: 'cd'.repeat(32) }
    for (const [s, hash] of [[a, chains.a], [b, chains.b]] as const) {
      await MirrorState.create({ orgId: s.org._id, nodeId: s.nodeId, watermark: 7, chainHash: hash, instanceEpoch: 'inst', journalEpoch: 1, lastPageAt: new Date(refusedAt.getTime() - 60_000), lastRefusal: { reason: 'diverged', at: refusedAt } } as any)
    }
    const self = await a.call('GET', '/api/node/v1/self')
    expect([(self.json.mirrors as any[]).map(m => m.orgId), (self.json.wentBack as any[]).map(m => m.orgId)]).toEqual([[a.orgId], [a.orgId]])
    expect(showsB(self.json, { id: b.orgId, slug: String(b.org.slug), chainHash: chains.b })).toBeNull()
    expect(showsB(self.json, { id: a.orgId, slug: String(a.org.slug), chainHash: chains.a })).not.toBeNull()
    const people = ((await a.call('GET', '/api/node/v1/identity-changes?limit=500')).json.items as any[]).map(i => i.iid)
    expect(people).toContain(String(a.identity._id))
    expect(people).not.toContain(String(b.identity._id))
    // Node a holds a seal key (without one the cloud answers 409 before it looks at any org) and each org has a credential:
    // the feed then answers, and what it lists is a's own.
    await ServerNode.updateOne({ _id: a.nodeId }, { $set: { sealKey: generateSealKey().publicKey } })
    for (const s of [a, b]) await OnpremCredential.create({ identityId: s.identity._id, orgId: s.org._id, kind: 'password', verifier: '$argon2id$v=19$m=1,t=1,p=1$x$y', tvAtSet: 0, setAt: new Date() })
    const creds = await a.call('GET', '/api/node/v1/credential-changes?limit=500')
    expect(creds.status).toBe(200)
    expect((creds.json.items as any[]).map(i => i.org)).toEqual([a.orgId])
  })

  it('a file of b that the mirror waits for is not touched by node a\'s word that it is unavailable', async () => {
    const [a, b] = [await shop(), await shop()]
    const sha256 = createHash('sha256').update('file of b').digest('hex')
    await MirrorBlob.create({ orgId: b.org._id, sha256, state: 'wanted', offset: 0, failures: 0 } as any)
    const row = async () => ((await MirrorBlob.findOne({ orgId: b.org._id, sha256 }).lean()) as any)
    await blobUnavailable(a.nodeId, b.orgId, sha256, 'missing')
    expect([(await row()).failures, (await row()).lastError]).toEqual([0, undefined])
    await blobUnavailable(b.nodeId, b.orgId, sha256, 'missing')
    expect((await row()).failures).toBe(1)
  })
})
