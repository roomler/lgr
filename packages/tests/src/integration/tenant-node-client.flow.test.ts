import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { MirrorState, OrgHome, OrgMove, Tag } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes } from 'db/home/home'
import { applyPage } from 'services/biz/replication/apply'
import { decodePage } from 'services/biz/replication/pages'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { classify, httpProbes, keptIn, pageFor, type Answer, type Ctx, type Result, type Sent } from '../../../../scripts/tenant-node-client'

/**
 * The requests of the field test of FR-20 criterion 38 (roomler/lgr#1262), made through the product's own API against two
 * registered nodes of two orgs, as the lane's client makes them against its throwaway cloud: node a's requests naming b
 * are refused with the status and code the client expects, those naming a pass the boundary, and nothing of the b
 * requests is held. The socket's frames (a page, the file frames) are the lane's alone, apart from the page, which is
 * given to the product's own apply.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const app = new Elysia().use(createApiApp())

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { forgetAllHomes(); await clearCollections() })

async function aShop() {
  const org = await createTestOrg()
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  await OrgHome.updateOne({ orgId: org._id }, { $set: { home: stub.nodeId, epoch: 1, state: 'active', since: new Date(), changedBy: 'test' } }, { upsert: true })
  const move = await OrgMove.create({ orgId: org._id, kind: 'to_master', state: 'done', from: 'global', to: stub.nodeId, epochFrom: 0, epochTo: 1, startedBy: admin._id, startedAt: new Date(), endedAt: new Date() } as any)
  return { org, nodeId: stub.nodeId, token, ref: { id: String(org._id), slug: String(org.slug), inviter: String((admin as any).identityId ?? new mongoose.Types.ObjectId()), moveId: String(move._id) } }
}

describe('the lane\'s client against the product\'s own API', () => {
  it('every request naming b is refused with its expected status and code, every one naming a passes the boundary, nothing of b is kept', async () => {
    const [a, b] = [await aShop(), await aShop()]
    const oid = () => new mongoose.Types.ObjectId().toString()
    const ctx: Ctx = { marker: 'tn0123456789', a: a.ref, b: b.ref, nodeId: a.nodeId, oid }
    const send = async (method: string, path: string, body?: unknown) => {
      const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${a.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) }))
      const text = await res.text()
      let json: any = null
      try { json = JSON.parse(text) } catch { /* not JSON */ }
      return { status: res.status, json }
    }
    const sent: Sent = { proposal: oid(), tag: oid(), strings: [] }
    const seen: Result[] = []
    for (const p of httpProbes(ctx, send, sent)) {
      for (const n of ['a', 'b'] as const) {
        const answer: Answer = await p.ask(n)
        seen.push({ id: p.id, kind: p.kind, org: n, answer, outcome: classify(p, n, answer) })
      }
    }
    const bad = seen.filter(r => r.outcome === 'unexpected').map(r => `${r.id} ${r.org} ${r.answer.status} ${r.answer.code}`)
    expect(bad).toEqual([])
    expect(seen.filter(r => r.org === 'b' && r.outcome === 'refused').length).toBe(14)
    expect(seen.filter(r => r.org === 'a' && r.outcome === 'accepted').length).toBe(9)
    expect(seen.filter(r => r.org === 'a' && r.outcome === 'past').map(r => r.id)).toEqual(['relay-mail', 'relay-vat-lookup', 'relay-invite', 'relay-invite-revoke', 'old-copy-removed'])
    expect(await keptIn({ oids: [sent.proposal, sent.tag], strings: [...sent.strings, `tn-${ctx.marker}-b`] }, a.nodeId, b.ref.id)).toEqual([])
  })

  it('the page for b is refused as the product refuses a node that is not registered for the org, and the page for a is applied', async () => {
    const [a, b] = [await aShop(), await aShop()]
    const client = mongoose.connection.getClient() as any
    const db = mongoose.connection.db as any
    const tag = new mongoose.Types.ObjectId().toString()
    const chain = { epoch: 1, instanceEpoch: 'tn-instance', journalEpoch: 1, watermark: 0, chainHash: '' }
    const forB = await applyPage(client, db, decodePage(pageFor(b.ref.id, a.nodeId, chain, 'tn0123456789', tag)), { nodeId: a.nodeId })
    expect(forB).toMatchObject({ ok: false, refused: 'not_registered' })
    expect(await Tag.countDocuments({ _id: tag })).toBe(0)
    const forA = await applyPage(client, db, decodePage(pageFor(a.ref.id, a.nodeId, chain, 'tn0123456789', tag)), { nodeId: a.nodeId })
    expect(forA).toMatchObject({ ok: true, watermark: 1 })
    expect(await Tag.countDocuments({ _id: tag, orgId: a.ref.id })).toBe(1)
    // The one thing a refusal leaves, by design: b's mirror counts it and carries its alarm.
    const record = await MirrorState.findOne({ orgId: b.ref.id }).lean() as any
    expect([record.refused, record.alarms.map((x: any) => x.kind)]).toEqual([1, ['not_registered']])
  })
})
