import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, OrgHome, ServerNode } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'

/**
 * FR-20.42 (B29, the cloud's half): a linked server proposes an invitation, and the cloud records it
 * and mails it, or refuses it with a code. The cloud checks the server, the organisation and the
 * inviter in a fixed order; a refusal is never 404, because 404 from these routes means "this cloud
 * does not have the route" (the server's version test).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const realFetch = globalThis.fetch
const saved = { key: config.email.sendgridApiKey, perHour: config.relay.mailPerHour, perDay: config.relay.mailPerDay }

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => {
  globalThis.fetch = realFetch
  ;(config.email as any).sendgridApiKey = saved.key
  ;(config.relay as any).mailPerHour = saved.perHour
  ;(config.relay as any).mailPerDay = saved.perDay
  forgetAllHomes()
  await clearCollections()
})

const oid = () => randomBytes(12).toString('hex')
const call = (app: any, method: string, path: string, token?: string, body?: unknown) => app.handle(new Request(`http://localhost${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
}))

/**
 * A server registered for a new org and home of it, the way the mirror's suites make one. The cloud's
 * copy of the org's people is made first: once the org lives on the server, the cloud writes none of
 * its users.
 */
async function aLinkedServer() {
  const org = await createTestOrg({ name: 'Shop Co' } as any)
  const person = (first: string, extra: Record<string, unknown> = {}) => Identity.create({
    email: `${first.toLowerCase()}-${randomBytes(3).toString('hex')}@shop.test`, firstName: first, lastName: 'Shop',
    password: '$argon2id$v=19$m=65536,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA', ...extra,
  }) as Promise<any>
  const member = (who: any, extra: Record<string, unknown> = {}) =>
    createTestUser(org._id, { role: 'admin', identityId: who._id, email: who.email, firstName: who.firstName, lastName: 'Shop', ...extra } as any) as Promise<any>
  const ana = await person('Ana')
  const anaMember = await member(ana)
  // An active person whose membership was ended, a person deactivated on the cloud, and a member of another org.
  const cleo = await person('Cleo')
  await member(cleo, { isActive: false, deactivatedAt: new Date() })
  const dora = await person('Dora', { isActive: false })
  await member(dora)
  const stranger = await person('Stranger')
  const elsewhere = await createTestOrg({ name: 'Other Co' } as any)
  await createTestUser(elsewhere._id, { identityId: stranger._id, email: stranger.email } as any)

  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(anaMember._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const nodeToken = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  await OrgHome.collection.insertOne({ orgId: org._id, home: stub.nodeId, epoch: 1, state: 'active', since: new Date() } as any)
  forgetAllHomes()
  return {
    orgId: String(org._id), oid: org._id as any, otherOrgId: String(elsewhere._id),
    ana, anaMember, cleo, dora, stranger,
    nodeId: stub.nodeId, nodeToken, app: new Elysia().use(createApiApp()),
  }
}
type Server = Awaited<ReturnType<typeof aLinkedServer>>

/** Route 1: what the server sends when an administrator invites. */
const proposal = (s: Server, extra: Record<string, unknown> = {}) => ({
  proposalId: oid(), orgId: s.orgId, inviterIid: String(s.ana._id), targetEmail: `newcomer-${randomBytes(3).toString('hex')}@mail.test`,
  roleLabel: 'Cashier', expiresInHours: 72, ...extra,
})
const propose = async (s: Server, body: Record<string, unknown>) => {
  const res = await call(s.app, 'POST', '/api/node/v1/relay/invites', s.nodeToken, body)
  return { status: res.status as number, body: await res.json().catch(() => null) as any }
}

describe('the cloud: what it checks before it records a proposal, in order', () => {
  it('a server with a clone alarm is refused first, whatever else is wrong', async () => {
    const s = await aLinkedServer()
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    const r = await propose(s, proposal(s, { orgId: s.otherOrgId, targetEmail: 'not an address' }))
    expect([r.status, r.body?.code]).toEqual([409, 'clone_alarm'])
  })

  it('an organisation the server does not hold is refused next', async () => {
    const s = await aLinkedServer()
    const r = await propose(s, proposal(s, { orgId: s.otherOrgId, targetEmail: 'not an address', inviterIid: oid() }))
    expect([r.status, r.body?.code]).toEqual([403, 'org_not_on_node'])
  })

  it('then an organisation that does not live on the server now', async () => {
    const s = await aLinkedServer()
    await OrgHome.collection.deleteOne({ orgId: s.oid })
    forgetAllHomes()
    const r = await propose(s, proposal(s, { targetEmail: 'not an address', inviterIid: oid() }))
    expect([r.status, r.body?.code]).toEqual([409, 'not_home'])
  })

  it('then an address that is not one', async () => {
    const s = await aLinkedServer()
    const r = await propose(s, proposal(s, { targetEmail: 'not an address', inviterIid: oid() }))
    expect([r.status, r.body?.code]).toEqual([422, 'invalid_email'])
  })

  it('then an inviter who is not an active person with an active membership in that organisation', async () => {
    const s = await aLinkedServer()
    for (const inviterIid of [oid(), String(s.cleo._id), String(s.dora._id), String(s.stranger._id)]) {
      const r = await propose(s, proposal(s, { inviterIid }))
      expect([r.status, r.body?.code]).toEqual([403, 'inviter_unknown'])
    }
  })
})
