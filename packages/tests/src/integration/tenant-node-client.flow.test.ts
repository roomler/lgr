import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, MirrorState, Org, OrgHome, OrgMove, ServerNode, Tag } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes } from 'db/home/home'
import { applyPage } from 'services/biz/replication/apply'
import { decodePage } from 'services/biz/replication/pages'
import { acceptChunk, wantBlobs } from 'services/biz/replication/mirror-blobs'
import { decodeBlobChunk, isBlobFrame } from 'services/biz/replication/blob-frame'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { FIELD_REQUESTS, Stop, chainOfOrg, observe, orgRef, pageFor, run, type Answer, type Send, type Setting } from '../../../../scripts/tenant-node-client'

/**
 * The requests of the field test of FR-20 criterion 38 (roomler/lgr#1262), made through the product's own API against two
 * registered nodes of two orgs, as the lane's client makes them against its throwaway cloud: the whole check (`observe`)
 * with node a's requests naming b refused with the status and code the client expects, those naming a passing the
 * boundary and leaving org a as it was, nothing of the b requests held, and each way the check can fail failing it. Only
 * the WebSocket is not the lane's: its frames go to the product's own handlers of them (`applyPage`, `wantBlobs`,
 * `acceptChunk`), which the lab runs over the real socket.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const app = new Elysia().use(createApiApp())

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { forgetAllHomes(); await clearCollections() })

async function aShop() {
  const org = await createTestOrg()
  const identity: any = await Identity.create({ email: `p-${new mongoose.Types.ObjectId()}@shop.test`, firstName: 'Petya', lastName: 'Petrova' })
  const admin = await createTestUser(org._id, { role: 'admin', identityId: identity._id, email: identity.email } as any)
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  await OrgHome.updateOne({ orgId: org._id }, { $set: { home: stub.nodeId, epoch: 1, state: 'active', since: new Date(), changedBy: 'test' } }, { upsert: true })
  const move = await OrgMove.create({ orgId: org._id, kind: 'to_master', state: 'done', from: 'global', to: stub.nodeId, epochFrom: 0, epochTo: 1, startedBy: admin._id, startedAt: new Date(), endedAt: new Date() } as any)
  const node: any = await ServerNode.findById(stub.nodeId).lean()
  return { org, admin, nodeId: stub.nodeId, node, token, move }
}

const asNode = (token: string): Send => async (method, path, body) => {
  const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) }))
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: res.status, json }
}

/** The bulk socket's frames, given to the product's own handlers of them as its uplink gives them. */
function inProcessSocket(nodeId: string): Awaited<ReturnType<Setting['socket']>> {
  return {
    close() {},
    async ask(frame: string | Uint8Array): Promise<Answer> {
      const word = (m: any): Answer => ({ status: 0, code: `${m.t}${m.reason ? `:${m.reason}` : ''}` })
      if (typeof frame === 'string') return word(await wantBlobs(nodeId, JSON.parse(frame).orgId))
      if (isBlobFrame(frame)) return word(await acceptChunk(nodeId, decodeBlobChunk(frame)))
      const r = await applyPage(mongoose.connection.getClient() as any, mongoose.connection.db as any, decodePage(frame), { nodeId })
      return { status: 0, code: r.ok ? 'page-ack' : `page-refused:${r.refused}` }
    },
  }
}

async function setting(over: Partial<Setting> & { around?: (path: string) => Promise<void> } = {}) {
  const [a, b] = [await aShop(), await aShop()]
  const oid = () => new mongoose.Types.ObjectId().toString()
  const marker = 'tn0123456789'
  const lines: string[] = []
  const sendA = asNode(a.token)
  const send: Send = async (m, p, body) => { await over.around?.(p); return sendA(m, p, body) }
  const s: Setting = {
    ctx: { marker, a: await orgRef(a.org, a.node, oid), b: await orgRef(b.org, b.node, oid), nodeId: a.nodeId, oid },
    nodeA: a.node, nodeB: b.node, send, sendB: asNode(b.token),
    socket: async () => inProcessSocket(a.nodeId), chainOf: o => chainOfOrg(o, marker),
    say: (...w) => { lines.push(w.join(' ')) },
    ...over,
  }
  return { s, a, b, lines }
}

const requestLines = (lines: string[]) => lines.filter(l => l.startsWith('TENANT-NODE-REQUEST ')).map(l => l.split(' ').slice(1, 3).join(' '))

describe('the lane\'s client against the product\'s own API', () => {
  it('asks every request of the field list for a and for b, each as it should be answered, and passes', async () => {
    const { s, lines, b } = await setting()
    const judged = await observe(s)
    expect(lines.filter(l => l.includes(' BAD '))).toEqual([])
    expect(judged.verdict).toBe('PASS')
    expect(lines.filter(l => l.startsWith('TENANT-NODE-RESULT')).length).toBe(1)
    expect(lines.at(-1)).toStartWith('TENANT-NODE-RESULT PASS')
    expect(requestLines(lines).sort()).toEqual(FIELD_REQUESTS.flatMap(n => [`${n} a`, `${n} b`]).sort())
    // The page for b is refused and counted on b's mirror, once; the page for a is refused after the registration check.
    expect(lines).toContain('TENANT-NODE-RECORD refused=1 pages=1')
    expect(lines).toContain('TENANT-NODE-REQUEST page a page-refused:not_home past')
    expect(lines.some(l => l.startsWith('TENANT-NODE-ORG-A unchanged'))).toBe(true)
    expect(await Tag.countDocuments({ orgId: b.org._id })).toBe(0)
  })

  it('leaves org a as it was: its chain stays where it was, and its invite is the one its revoke revokes', async () => {
    const { s, lines, a } = await setting()
    expect(await MirrorState.countDocuments({ orgId: a.org._id })).toBe(0)
    await observe(s)
    const at = (await MirrorState.findOne({ orgId: a.org._id }).lean()) as any
    expect([at?.watermark ?? 0, at?.chainHash ?? '']).toEqual([0, ''])
    expect(lines.find(l => l.startsWith('TENANT-NODE-REQUEST relay-invite a '))).toMatch(/ (accepted|past)$/)
    expect(lines.find(l => l.startsWith('TENANT-NODE-REQUEST relay-invite-revoke a '))).toMatch(/ (accepted|past)$/)
  })

  it('FAILs when something of b changes during the run, whatever the answers were', async () => {
    let done = false
    const { s, lines, b } = await setting({ around: async (p: string) => { if (!done && p.includes('legal-series')) { done = true; await Org.updateOne({ _id: b0.id }, { $set: { slug: 'changed-under-the-client' } }) } } })
    const b0 = { id: s.ctx.b.id }
    const judged = await observe(s)
    expect(b.org._id).toBeDefined()
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('the stable record of org b and its node changed')
    expect(lines.at(-1)).toStartWith('TENANT-NODE-RESULT FAIL')
  })

  it('FAILs when org a moves during the run: its chain, whatever else was fine', async () => {
    let done = false
    const { s } = await setting({ around: async (p: string) => { if (!done && p.includes('legal-series')) { done = true; await MirrorState.updateOne({ orgId: a0.id }, { $set: { watermark: 99, chainHash: 'ff'.repeat(32) } }, { upsert: true }) } } })
    const a0 = { id: s.ctx.a.id }
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('org a did not stay as it was: its chain went from 0::: to 99:ffffffff')
  })

  it('FAILs a request naming b that the cloud does not refuse: node a serving b\'s org too', async () => {
    const { s, a, b } = await setting()
    await ServerNode.updateOne({ _id: a.nodeId }, { $addToSet: { orgIds: b.org._id } })
    const judged = await observe({ ...s, nodeA: (await ServerNode.findById(a.nodeId).lean()) as any })
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toMatch(/for b answered/)
  })

  it('says NA, with its reason, for what the lane could not make: the socket held by master a', async () => {
    const { s, lines } = await setting({ socket: async () => 'master a still holds its bulk socket' })
    const judged = await observe(s)
    expect(judged.verdict).toBe('NA')
    expect(lines.at(-1)).toContain('page, blob-sync, blob-chunk: master a still holds its bulk socket')
  })

  it('FAILs, and never says NA, for a node a that serves b as well', async () => {
    const [a, b] = [await aShop(), await aShop()]
    await ServerNode.updateOne({ _id: a.nodeId }, { $addToSet: { orgIds: b.org._id }, $set: { ephemeral: true } })
    const stop: any = await captureRejection(run(String(a.org.slug), String(b.org.slug), 'http://127.0.0.1:4001', 0))
    expect(stop).toBeInstanceOf(Stop)
    expect([stop.verdict, stop.why]).toEqual(['FAIL', expect.stringContaining('node a serves org')])
  })

  it('the page for b is refused as the product refuses a node that is not registered for the org, and the page for a is applied', async () => {
    const [a, b] = [await aShop(), await aShop()]
    const client = mongoose.connection.getClient() as any
    const db = mongoose.connection.db as any
    const tag = new mongoose.Types.ObjectId().toString()
    const chain = { epoch: 1, instanceEpoch: 'tn-instance', journalEpoch: 1, watermark: 0, chainHash: '' }
    const forB = await applyPage(client, db, decodePage(pageFor(String(b.org._id), a.nodeId, chain, 'tn0123456789', tag)), { nodeId: a.nodeId })
    expect(forB).toMatchObject({ ok: false, refused: 'not_registered' })
    expect(await Tag.countDocuments({ _id: tag })).toBe(0)
    const forA = await applyPage(client, db, decodePage(pageFor(String(a.org._id), a.nodeId, chain, 'tn0123456789', tag)), { nodeId: a.nodeId })
    expect(forA).toMatchObject({ ok: true, watermark: 1 })
    expect(await Tag.countDocuments({ _id: tag, orgId: a.org._id })).toBe(1)
    // The one thing a refusal leaves, by design: b's mirror counts it and carries its alarm.
    const record = await MirrorState.findOne({ orgId: b.org._id }).lean() as any
    expect([record.refused, record.alarms.map((x: any) => x.kind)]).toEqual([1, ['not_registered']])
    // And the page for a with an epoch past a's home is refused after the registration check, the chain where it was.
    const stale = await applyPage(client, db, decodePage(pageFor(String(a.org._id), a.nodeId, { ...chain, watermark: 1, chainHash: forA.ok ? forA.chainHash : '', epoch: 2 }, 'tn0123456789', new mongoose.Types.ObjectId().toString())), { nodeId: a.nodeId })
    expect(stale).toMatchObject({ ok: false, refused: 'not_home', watermark: 1 })
  })
})
