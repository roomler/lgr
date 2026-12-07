import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, Invite, Org, OrgHome, RelayReceipt, ServerNode } from 'db/models'
import { mongoose } from 'db/connection'
import { inviteDao } from 'services/dao/invite.dao'
import { forgetAllHomes } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode, revokeNodeForOrg } from 'services/biz/node/node.service'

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

/** SendGrid, faked: every request is kept, and answered `status`. */
function fakeSendGrid(status = 202) {
  ;(config.email as any).sendgridApiKey = 'SG.test'
  const sent: any[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith('https://api.sendgrid.com/')) {
      sent.push(JSON.parse(init.body))
      return new Response(status < 300 ? '' : 'provider down', { status })
    }
    return realFetch(url, init)
  }) as any
  return sent
}
const invitesOf = (orgId: string) => Invite.find({ orgId }).lean().exec() as Promise<any[]>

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

describe('the cloud: a proposal it records', () => {
  it('is one row and one mail in the cloud\'s words, and the answer holds the id, the expiry, the mail and the link', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const roleId = oid()
    const body = proposal(s, { targetEmail: '  Newcomer@Mail.TEST ', roleLabel: 'Night Cashier', assignRoleId: roleId })
    const before = Date.now()
    const r = await propose(s, body)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body).sort()).toEqual(['expiresAt', 'inviteId', 'link', 'mail', 'state'])
    expect(r.body.state).toBe('recorded')
    expect(r.body.mail).toBe('sent')

    const rows = await invitesOf(s.orgId)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(r.body.inviteId).toBe(String(row._id))
    expect(r.body.link).toBe(`${config.email.appUrl}/invite/${row.code}`)
    expect(new Date(r.body.expiresAt).getTime()).toBe(new Date(row.expiresAt).getTime())
    expect(new Date(row.expiresAt).getTime() - before).toBeGreaterThanOrEqual(72 * 3600_000 - 5_000)
    expect(new Date(row.expiresAt).getTime() - before).toBeLessThanOrEqual(72 * 3600_000 + 60_000)
    expect(row).toMatchObject({
      origin: 'node', nodeId: s.nodeId, targetEmail: 'newcomer@mail.test', maxUses: 1, useCount: 0, status: 'active',
      roleLabel: 'Night Cashier', mailOutcome: 'sent',
    })
    expect(String(row.proposalId)).toBe(body.proposalId)
    expect(String(row.inviterIdentityId)).toBe(String(s.ana._id))
    // The inviter is the cloud's copy of the membership, never the server's word.
    expect(String(row.inviterId)).toBe(String(s.anaMember._id))
    expect(String(row.assignRoleId)).toBe(roleId)

    // The cloud's template: its org row's name, its person's name, its link. The role label is never mailed.
    expect(sent).toHaveLength(1)
    expect(sent[0].personalizations[0].to[0].email).toBe('newcomer@mail.test')
    expect(sent[0].subject).toBe('Ana Shop invited you to Shop Co on LGR')
    const html = sent[0].content[0].value
    expect(html).toContain(r.body.link)
    expect(html).not.toContain('Night Cashier')
  })

  it('says the mail did not go when it did not, and still gives the link', async () => {
    const s = await aLinkedServer()
    ;(config.email as any).sendgridApiKey = ''
    const r = await propose(s, proposal(s))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ state: 'recorded', mail: 'not_sent' })
    const [row] = await invitesOf(s.orgId)
    expect(r.body.link).toBe(`${config.email.appUrl}/invite/${row.code}`)
    expect(row.mailOutcome).toBe('not_sent')
  })

  it('takes a role label of letters of any script, digits and spaces, up to 120 characters, and nothing else', async () => {
    const s = await aLinkedServer()
    for (const roleLabel of ['Касиер 2', 'Verkäufer', 'x'.repeat(120)]) {
      expect((await propose(s, proposal(s, { roleLabel }))).status).toBe(200)
    }
    for (const roleLabel of ['<b>Admin</b>', 'Cashier!', 'x'.repeat(121), '']) {
      const r = await propose(s, proposal(s, { roleLabel }))
      expect(r.status).toBe(422)
    }
    expect(await invitesOf(s.orgId)).toHaveLength(3)
  })
})

/** A second org on the same server, homed there, with Ana a member of it on the cloud. */
async function aSecondOrgOn(s: Server) {
  const org = await createTestOrg({ name: 'Second Co' } as any)
  await createTestUser(org._id, { role: 'admin', identityId: s.ana._id, email: s.ana.email } as any)
  await ServerNode.updateOne({ _id: s.nodeId }, { $addToSet: { orgIds: org._id } })
  await OrgHome.collection.insertOne({ orgId: org._id, home: s.nodeId, epoch: 1, state: 'active', since: new Date() } as any)
  forgetAllHomes()
  return String(org._id)
}

describe('the cloud: the same proposal again', () => {
  it('answers what it answered first, with no second row and no second mail', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const body = proposal(s)
    const first = await propose(s, body)
    expect(first.status).toBe(200)
    const again = await propose(s, { ...body, targetEmail: body.targetEmail.toUpperCase(), roleLabel: 'Other Label' })
    expect(again).toEqual(first)
    expect(await invitesOf(s.orgId)).toHaveLength(1)
    expect(sent).toHaveLength(1)
  })

  it('two at once: one row and one mail, and the loser answers with the same invitation', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const body = proposal(s)
    const [a, b] = await Promise.all([propose(s, body), propose(s, body)])
    expect([a.status, b.status]).toEqual([200, 200])
    for (const k of ['state', 'inviteId', 'expiresAt', 'link']) expect(b.body[k]).toEqual(a.body[k])
    expect(await invitesOf(s.orgId)).toHaveLength(1)
    expect(sent).toHaveLength(1)
    // What lets only one in, however the two interleave.
    const indexes = await Invite.collection.indexes()
    expect(indexes.some((i: any) => i.unique && Object.keys(i.key).join() === 'proposalId')).toBe(true)
  })

  it('another address, organisation or server under the same id is a conflict, and the row stays as it was', async () => {
    const s = await aLinkedServer()
    const body = proposal(s)
    expect((await propose(s, body)).status).toBe(200)
    const secondOrg = await aSecondOrgOn(s)
    const other = await aLinkedServer()
    for (const [server, extra] of [
      [s, { targetEmail: 'someone-else@mail.test' }],
      [s, { orgId: secondOrg }],
      [other, { orgId: other.orgId, inviterIid: String(other.ana._id) }],
    ] as Array<[Server, Record<string, unknown>]>) {
      const r = await propose(server, { ...body, ...extra })
      expect([r.status, r.body?.code]).toEqual([409, 'proposal_conflict'])
    }
    const rows = await Invite.find({ proposalId: body.proposalId }).lean().exec() as any[]
    expect(rows).toHaveLength(1)
    expect([String(rows[0].orgId), rows[0].nodeId, rows[0].targetEmail]).toEqual([s.orgId, s.nodeId, body.targetEmail])
  })
})

describe('the cloud: the mail\'s outcome', () => {
  it('a stop between the row and the mail: the repeat says recorded, the mail not sent, and gives the link', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const body = proposal(s)
    // The cloud stops right after the insert, when it reads the org's name for the mail (the home
    // check before it reads the org's epoch only).
    const realFindById = Org.findById
    ;(Org as any).findById = function (this: any, id: unknown, projection: any, ...rest: unknown[]) {
      if (projection && 'name' in projection) throw new Error('the cloud stopped')
      return (realFindById as any).call(this, id, projection, ...rest)
    }
    try {
      expect((await propose(s, body)).status).toBe(500)
    } finally {
      ;(Org as any).findById = realFindById
    }
    const [row] = await invitesOf(s.orgId)
    expect(row.mailOutcome).toBeUndefined()

    const again = await propose(s, body)
    expect(again.status).toBe(200)
    expect(again.body).toEqual({
      state: 'recorded', inviteId: String(row._id), expiresAt: new Date(row.expiresAt).toISOString(), mail: 'not_sent',
      link: `${config.email.appUrl}/invite/${row.code}`,
    })
    // No mail on the repeat: the administrator passes the link on.
    expect(sent).toHaveLength(0)
    expect(await invitesOf(s.orgId)).toHaveLength(1)
  })
})

describe('the cloud: the server\'s mail budget, which invitations share with relayed mail', () => {
  const relayMail = (s: Server) => call(s.app, 'POST', '/api/node/v1/relay/mail', s.nodeToken, {
    outboxId: `mail-${oid()}`, orgId: s.orgId, to: 'customer@mail.test', subject: 'Your invoice', html: '<p>Hello</p>',
  })

  it('an invitation past the hour\'s budget is refused, and so is the relayed mail after it', async () => {
    const s = await aLinkedServer()
    fakeSendGrid()
    ;(config.relay as any).mailPerHour = 2
    const first = proposal(s)
    const answered = await propose(s, first)
    expect((await propose(s, proposal(s))).status).toBe(200)
    const third = proposal(s)
    const r = await propose(s, third)
    expect([r.status, r.body?.code, r.body?.retryAfterSecs]).toEqual([429, 'rate_limited', 3600])
    expect(await Invite.exists({ proposalId: third.proposalId })).toBeNull()
    // An earlier check still answers first.
    const unknown = await propose(s, proposal(s, { inviterIid: oid() }))
    expect([unknown.status, unknown.body?.code]).toEqual([403, 'inviter_unknown'])
    // A recorded proposal is still answered as it was first.
    expect(await propose(s, first)).toEqual(answered)
    // The two invitations spent the budget of relayed mail too.
    const mail = await relayMail(s)
    expect([mail.status, (await mail.json()).code]).toEqual([429, 'rate_limited'])
  })

  it('relayed mail spends the budget of invitations, by the day as well', async () => {
    const s = await aLinkedServer()
    fakeSendGrid()
    ;(config.relay as any).mailPerDay = 2
    expect((await relayMail(s)).status).toBe(200)
    expect((await relayMail(s)).status).toBe(200)
    const r = await propose(s, proposal(s))
    expect([r.status, r.body?.code, r.body?.retryAfterSecs]).toEqual([429, 'rate_limited', 6 * 3600])
    expect(await invitesOf(s.orgId)).toHaveLength(0)
  })
})

describe('the cloud: an address that is a member or invited already, and an id that is a membership', () => {
  it('an address that is a member there, in the cloud\'s copy, is already_member, even a member whose membership ended', async () => {
    const s = await aLinkedServer()
    for (const targetEmail of [s.ana.email.toUpperCase(), s.cleo.email]) {
      const r = await propose(s, proposal(s, { targetEmail }))
      expect([r.status, r.body?.code]).toEqual([409, 'already_member'])
    }
    // Before the id that is a membership already, and before the budget.
    ;(config.relay as any).mailPerHour = 0
    const r = await propose(s, proposal(s, { targetEmail: s.ana.email, proposalId: String(s.anaMember._id) }))
    expect([r.status, r.body?.code]).toEqual([409, 'already_member'])
    expect(await invitesOf(s.orgId)).toHaveLength(0)
  })

  it('an address with a live invitation of that organisation under another proposal is already_invited, with its id and expiry', async () => {
    const s = await aLinkedServer()
    const first = proposal(s, { targetEmail: 'twice@mail.test' })
    const recorded = await propose(s, first)
    expect(recorded.status).toBe(200)
    const r = await propose(s, proposal(s, { targetEmail: 'TWICE@mail.test' }))
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'already_invited', inviteId: recorded.body.inviteId, proposalId: first.proposalId, expiresAt: recorded.body.expiresAt })
    // Before the id that is a membership already.
    const taken = await propose(s, proposal(s, { targetEmail: 'twice@mail.test', proposalId: String(s.anaMember._id) }))
    expect(taken.body?.code).toBe('already_invited')

    // Not live any more: expired, or revoked. And another organisation's invitation is its own.
    await Invite.updateOne({ proposalId: first.proposalId }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    expect((await propose(s, proposal(s, { targetEmail: 'twice@mail.test' }))).status).toBe(200)
    await Invite.updateMany({ orgId: s.oid }, { $set: { status: 'revoked' } })
    expect((await propose(s, proposal(s, { targetEmail: 'twice@mail.test' }))).status).toBe(200)
    const secondOrg = await aSecondOrgOn(s)
    expect((await propose(s, proposal(s, { orgId: secondOrg, targetEmail: 'twice@mail.test' }))).status).toBe(200)
  })

  it('an id that is a membership already, in any organisation, is member_id_taken, before the budget', async () => {
    const s = await aLinkedServer()
    const other: any = await createTestUser((await createTestOrg())._id, {} as any)
    ;(config.relay as any).mailPerHour = 0
    for (const proposalId of [String(s.anaMember._id), String(other._id)]) {
      const r = await propose(s, proposal(s, { proposalId }))
      expect([r.status, r.body?.code]).toEqual([409, 'member_id_taken'])
    }
    expect(await invitesOf(s.orgId)).toHaveLength(0)
  })
})

describe('the cloud: tenancy, before anything of the organisation is read or written', () => {
  /** The org's own data, which a refused call must never read or write. */
  const ORG_DATA = ['invites', 'users', 'identities', 'relay_receipts', 'emaillogs']

  /** Route 1 refused with `status` and `code`, having read and written nothing of the org, and mailed nothing. */
  async function refusedCleanly(s: Server, sent: any[], status: number, code: string) {
    const ops: Array<{ coll: string; args: string }> = []
    mongoose.set('debug', (coll: string, _method: string, ...args: unknown[]) => { ops.push({ coll, args: JSON.stringify(args) }) })
    let r: any
    try {
      r = await propose(s, proposal(s))
    } finally {
      mongoose.set('debug', false)
    }
    expect([r.status, r.body?.code]).toEqual([status, code])
    expect(ops.filter(o => ORG_DATA.includes(o.coll)).map(o => o.coll)).toEqual([])
    // The org's own row is read only for its home's epoch, by the home check itself.
    expect(ops.filter(o => o.coll === 'orgs' && !o.args.includes('homeEpochHighWater'))).toEqual([])
    expect(await invitesOf(s.orgId)).toHaveLength(0)
    expect(await RelayReceipt.countDocuments({ nodeId: s.nodeId })).toBe(0)
    expect(sent).toHaveLength(0)
  }

  it('an organisation that lives on another server, or on the cloud, is not home', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: 'master-elsewhere00000000' } })
    forgetAllHomes()
    await refusedCleanly(s, sent, 409, 'not_home')
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: 'global' } })
    forgetAllHomes()
    await refusedCleanly(s, sent, 409, 'not_home')
    await OrgHome.collection.deleteOne({ orgId: s.oid })
    forgetAllHomes()
    await refusedCleanly(s, sent, 409, 'not_home')
  })

  it('an organisation on this server in any state but active is not home', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    for (const state of ['freezing', 'frozen', 'fenced', 'hold']) {
      await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state } })
      forgetAllHomes()
      await refusedCleanly(s, sent, 409, 'not_home')
    }
  })

  it('a server with a clone alarm, and a server whose registration was revoked', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    await refusedCleanly(s, sent, 409, 'clone_alarm')
    await ServerNode.updateOne({ _id: s.nodeId }, { $unset: { cloneAlarm: 1 } })
    await revokeNodeForOrg(s.orgId, s.nodeId, String(s.anaMember._id))
    await refusedCleanly(s, sent, 401, 'node_revoked')
  })
})

describe('the cloud: a server revokes an invitation it proposed', () => {
  const revoke = async (s: Server, body: Record<string, unknown>) => {
    const res = await call(s.app, 'POST', '/api/node/v1/relay/invites/revoke', s.nodeToken, body)
    return { status: res.status as number, body: await res.json().catch(() => null) as any }
  }
  const recordOne = async (s: Server) => {
    const body = proposal(s)
    expect((await propose(s, body)).status).toBe(200)
    return { body, row: (await Invite.findOne({ proposalId: body.proposalId }).lean().exec()) as any }
  }

  it('revokes it, and a revoked invitation admits nobody; a second revoke says the same', async () => {
    const s = await aLinkedServer()
    const { body, row } = await recordOne(s)
    const r = await revoke(s, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })
    expect([r.status, r.body]).toEqual([200, { state: 'revoked' }])
    expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('revoked')
    expect(await inviteDao.incrementUseCount(String(row._id))).toBeNull()
    expect(await revoke(s, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })).toEqual(r)
  })

  it('an accepted invitation is already_accepted, and stays as it was', async () => {
    const s = await aLinkedServer()
    const { body, row } = await recordOne(s)
    expect(await inviteDao.incrementUseCount(String(row._id))).not.toBeNull()
    const r = await revoke(s, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })
    expect([r.status, r.body?.code]).toEqual([409, 'already_accepted'])
    expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('exhausted')
  })

  it('finds it by its id and its organisation together, never by the server that proposed it', async () => {
    const s = await aLinkedServer()
    const { body, row } = await recordOne(s)
    const unknown = await revoke(s, { proposalId: oid(), orgId: s.orgId, byIid: String(s.ana._id) })
    expect([unknown.status, unknown.body?.code]).toEqual([409, 'unknown_proposal'])
    const secondOrg = await aSecondOrgOn(s)
    const elsewhere = await revoke(s, { proposalId: body.proposalId, orgId: secondOrg, byIid: String(s.ana._id) })
    expect([elsewhere.status, elsewhere.body?.code]).toEqual([409, 'unknown_proposal'])
    expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('active')

    // The org moved to another server: that server revokes what the first one proposed.
    const other = await aLinkedServer()
    await ServerNode.updateOne({ _id: other.nodeId }, { $addToSet: { orgIds: s.oid } })
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: other.nodeId, epoch: 2 } })
    forgetAllHomes()
    const moved = await revoke(other, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })
    expect([moved.status, moved.body]).toEqual([200, { state: 'revoked' }])
  })

  it('makes route 1\'s checks on the server, the organisation and the person, in the same order', async () => {
    const s = await aLinkedServer()
    const { body } = await recordOne(s)
    const as = (extra: Record<string, unknown>) => ({ proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id), ...extra })
    for (const byIid of [oid(), String(s.cleo._id), String(s.dora._id), String(s.stranger._id)]) {
      const r = await revoke(s, as({ byIid }))
      expect([r.status, r.body?.code]).toEqual([403, 'inviter_unknown'])
    }
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state: 'frozen' } })
    forgetAllHomes()
    const notHome = await revoke(s, as({ byIid: oid() }))
    expect([notHome.status, notHome.body?.code]).toEqual([409, 'not_home'])
    const notOnNode = await revoke(s, as({ orgId: s.otherOrgId, byIid: oid() }))
    expect([notOnNode.status, notOnNode.body?.code]).toEqual([403, 'org_not_on_node'])
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    const clone = await revoke(s, as({ orgId: s.otherOrgId }))
    expect([clone.status, clone.body?.code]).toEqual([409, 'clone_alarm'])
    expect((await Invite.findOne({ proposalId: body.proposalId }).lean().exec() as any).status).toBe('active')
  })
})

describe('old and new: what the cloud did before is what it does', () => {
  it('an invitation an administrator makes on the cloud is what it was, with none of a server\'s fields', async () => {
    const org = await createTestOrg({ name: 'Cloud Co' } as any)
    const admin: any = await createTestUser(org._id, { role: 'admin' } as any)
    const jwt = (new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
    const { sessionFor } = await import('services/biz/auth.service')
    const identity = admin.identityId ? await Identity.findById(admin.identityId).exec() : null
    const session = await jwt.sign({ ...(await sessionFor(admin, identity as any)), exp: Math.floor(Date.now() / 1000) + 3600 })
    const app = new Elysia().use(createApiApp())
    const res = await call(app, 'POST', `/api/org/${org._id}/invite`, session, { targetEmail: 'cloud-made@mail.test', expiresInHours: 24 })
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(Object.keys(out).sort()).toEqual(['email', 'invite', 'link'])
    const row: any = await Invite.findById(out.invite._id).lean().exec()
    for (const field of ['origin', 'nodeId', 'proposalId', 'inviterIdentityId', 'roleLabel', 'mailOutcome']) expect(row[field]).toBeUndefined()
    expect(row).toMatchObject({ targetEmail: 'cloud-made@mail.test', maxUses: 1, useCount: 0, status: 'active' })
    expect(String(row.inviterId)).toBe(String(admin._id))
  })

  it('a node route this cloud does not have answers 404, which is what a refusal of these routes never is', async () => {
    const s = await aLinkedServer()
    const res = await call(s.app, 'POST', '/api/node/v1/relay/invites/unknown', s.nodeToken, { proposalId: oid() })
    expect(res.status).toBe(404)
  })
})
