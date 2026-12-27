import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { EmailLog, Identity, Invite, Outbox, Role, ServerNode, User } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { sessionFor } from 'services/biz/auth.service'
import { ROLE_LABEL, proposeInvite } from 'services/biz/relay/invite-relay.service'
import { fitRoleLabel } from 'services/biz/relay/invite-proposal.service'
import { drainOne, giveUp } from 'services/biz/relay/outbox-worker'
import * as worker from 'services/biz/relay/outbox-worker'
import { inviteDao } from 'services/dao/invite.dao'
import { aLinkedServer } from './linked-server'

/**
 * FR-20.42 (B29, the server's half): on a LINKED server an invitation is an outbox item of kind
 * `invite`, the proposal the server sends to the cloud, never an invitation row of its own. A server
 * that is not linked (role master, no node token file) and the cloud invite as they always did.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE_ID = 'master-abcdefghijklmnop'
const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile, sendgrid: config.email.sendgridApiKey }
const realFetch = globalThis.fetch
let tmp = ''

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  globalThis.fetch = realFetch
  Object.assign(config.node, { role: saved.role, id: saved.id })
  Object.assign(config.outbox, { tokenFile: saved.tokenFile })
  Object.assign(config.email, { sendgridApiKey: saved.sendgrid })
  forgetAllHomes()
  await clearCollections()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
})

type Side = 'linked' | 'master' | 'cloud'
const SIDES: Side[] = ['linked', 'master', 'cloud']

/** The supervisor's token file. A linked server keeps it while the cloud cannot be reached, its token run out. */
function tokenFile(current: boolean): string {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'lgr-linked-'))
  const file = join(tmp, 'node-token.json')
  writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: current ? Math.floor(Date.now() / 1000) + 60 * 86_400 : 0 }))
  return file
}

/** This process as one side; on a server, `orgIds` live there. */
async function becomeSide(side: Side, orgIds: string[], current: boolean): Promise<void> {
  if (side === 'cloud') return
  Object.assign(config.node, { role: 'master', id: NODE_ID })
  for (const orgId of orgIds) await homeNewOrg(orgId)
  Object.assign(config.outbox, { tokenFile: side === 'linked' ? tokenFile(current) : '' })
}

const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
const bearer = async (member: any, person?: any) => ({ authorization: `Bearer ${await (await jwt()).sign({ ...(await sessionFor(member, person)), exp: Math.floor(Date.now() / 1000) + 3600 })}` })

const send = (app: Elysia, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }))

/** An org whose administrator is a person; on a server it lives there. `current`: the server's token has not run out. */
async function anOrg(side: Side, current = false) {
  const org = await createTestOrg({ slug: `shop-${randomBytes(3).toString('hex')}` } as any)
  const person: any = await Identity.create({ email: `ana-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop', isActive: true })
  const admin = await createTestUser(org._id, { role: 'admin', identityId: person._id, email: person.email } as any)
  await becomeSide(side, [String(org._id)], current)
  return { org, orgId: String(org._id), person, admin, app: new Elysia().use(createApiApp()), headers: await bearer(admin, person) }
}
type Org = Awaited<ReturnType<typeof anOrg>>

const invite = (s: Org, body: Record<string, unknown>, headers = s.headers) => send(s.app, 'POST', `/api/org/${s.orgId}/invite`, body, headers)

/** What an invitation may write: on a linked server only the item. */
const counts = async () => ({
  people: await Identity.countDocuments().exec(),
  members: await User.countDocuments().exec(),
  invites: await Invite.countDocuments().exec(),
  items: await Outbox.countDocuments({ kind: 'invite' }).exec(),
})

describe('an invitation on a linked server is an outbox item (POST /api/org/:orgId/invite)', () => {
  for (const side of SIDES) {
    it(`${side}: one address and a role ${side === 'linked' ? 'make one invite item holding message 1, and no invitation, person or membership' : 'make an invitation row, as today'}`, async () => {
      const s = await anOrg(side)
      const roleId = await builtinRoleIdOf(s.org._id, 'member')
      await Role.updateOne({ _id: roleId }, { $set: { name: 'Kasa (smjena) #2 — vodja' } }).exec()
      const before = await counts()
      const res = await invite(s, { targetEmail: '  Nova.Person@Shop.TEST ', assignRoleId: roleId, expiresInHours: 72 })
      const body: any = await res.json()
      if (side === 'linked') {
        expect(body.id).toMatch(/^[0-9a-f]{24}$/)
        const item: any = await Outbox.findById(body.id).lean().exec()
        expect({ kind: item.kind, orgId: String(item.orgId), state: item.state, payload: item.payload }).toEqual({
          kind: 'invite', orgId: s.orgId, state: 'queued',
          payload: {
            proposalId: body.id, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: 'nova.person@shop.test',
            assignRoleId: roleId, roleLabel: 'Kasa smjena 2 vodja', expiresInHours: 72,
            // #1464: the invitation's own id, beside the proposal's.
            offerId: expect.stringMatching(/^[0-9a-f]{24}$/),
          },
        })
        expect(item.payload.offerId).not.toBe(body.id)
        expect(await counts()).toEqual({ ...before, items: before.items + 1 })
      } else {
        expect(res.status).toBe(200)
        expect(body.invite.targetEmail).toBe('nova.person@shop.test')
        expect(await counts()).toEqual({ ...before, invites: before.invites + 1 })
      }
    })

    it(`${side}: no address, an open link or more than one use ${side === 'linked' ? 'is refused 422 one_address, and nothing is written' : 'is taken as today'}`, async () => {
      const s = await anOrg(side)
      const before = await counts()
      for (const request of [{}, { maxUses: 5 }, { targetEmail: 'nova@shop.test', maxUses: 5 }, { targetEmail: 'nova@shop.test', maxUses: 0 }]) {
        const res = await invite(s, request)
        const body: any = await res.json()
        if (side === 'linked') expect({ request, status: res.status, code: body.code }).toEqual({ request, status: 422, code: 'one_address' })
        else expect({ request, status: res.status }).toEqual({ request, status: 200 })
      }
      expect(await counts()).toEqual(side === 'linked' ? before : { ...before, invites: before.invites + 4 })
    })

    it(`${side}: a session that names no person ${side === 'linked' ? 'is refused 403 inviter_unknown, and nothing is written' : 'invites as today'}`, async () => {
      const s = await anOrg(side)
      const before = await counts()
      const res = await invite(s, { targetEmail: 'nova@shop.test' }, await bearer(s.admin))
      const body: any = await res.json()
      if (side === 'linked') {
        expect([res.status, body.code]).toEqual([403, 'inviter_unknown'])
        expect(await counts()).toEqual(before)
      } else {
        expect(res.status).toBe(200)
        expect(await counts()).toEqual({ ...before, invites: before.invites + 1 })
      }
    })

    it(`${side}: hours outside 1 to 720 ${side === 'linked' ? 'are refused 422 invalid_expiry (the cloud takes no other), and nothing is written' : 'are taken as today'}`, async () => {
      const s = await anOrg(side)
      const before = await counts()
      for (const hours of [0, 721, 1.5]) {
        const res = await invite(s, { targetEmail: `nova-${hours}@shop.test`, expiresInHours: hours })
        const body: any = await res.json()
        if (side === 'linked') expect({ hours, status: res.status, code: body.code }).toEqual({ hours, status: 422, code: 'invalid_expiry' })
        else expect({ hours, status: res.status }).toEqual({ hours, status: 200 })
      }
      expect(await counts()).toEqual(side === 'linked' ? before : { ...before, invites: before.invites + 3 })
    })
  }

  it('linked: the permission and the role checks run first, as today', async () => {
    const s = await anOrg('linked')
    const bo: any = await Identity.create({ email: `bo-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Bo', lastName: 'Shop', isActive: true })
    const member: any = await createTestUser(s.org._id, { role: 'member', identityId: bo._id, email: bo.email } as any)
    const before = await counts()
    const res = await invite(s, { targetEmail: 'nova@shop.test' }, await bearer(member, bo))
    expect(res.status).toBe(403)
    const legacy = await invite(s, { targetEmail: 'nova@shop.test', assignRole: 'member' })
    expect([legacy.status, ((await legacy.json()) as any).code]).toEqual([422, 'legacy_role_field'])
    expect(await counts()).toEqual(before)
  })
})

describe('the role label is made to fit the cloud\'s rule', () => {
  it('keeps letters of any script, marks, digits and single spaces, at most 120; what is left of nothing is no label', () => {
    const cases: Array<[unknown, string | undefined]> = [
      ['Kasa (smjena) #2 — vodja', 'Kasa smjena 2 vodja'],
      ['Касиер', 'Касиер'],
      ['Café  Über', 'Café Über'],
      ['x'.repeat(130), 'x'.repeat(120)],
      ['ab '.repeat(50), 'ab '.repeat(40).trim()],
      ['\u{1D49C}'.repeat(70), '\u{1D49C}'.repeat(60)],
      ['*** / ***', undefined],
      ['   ', undefined],
      ['', undefined],
      [undefined, undefined],
      [null, undefined],
    ]
    for (const [name, label] of cases) {
      expect({ name, label: fitRoleLabel(name) }).toEqual({ name, label })
      if (label !== undefined) expect([label, ROLE_LABEL.test(label), label.length <= 120]).toEqual([label, true, true])
    }
  })
})

/**
 * The words of every code the invitation route answers on a linked server, where the invitation dialog
 * looks them up: its own refusals and the cloud's that it passes on, the waiting answer and its reasons.
 * The last line: what withdrawing one answers (the route's own and the cloud's revoke passed on).
 */
const WORDED = {
  'settings.inviteErrors': [
    'one_address', 'inviter_unknown', 'invalid_expiry',
    'org_not_on_node', 'invalid_email', 'invalid_role_label', 'already_member', 'already_invited', 'member_id_taken', 'proposal_conflict',
    'cloud_unreachable', 'invite_refused', 'already_accepted', 'unknown_proposal', 'not_home', 'clone_alarm', 'rate_limited',
    'relay_disabled',
  ],
  'settings.inviteResult': ['waiting', 'emailRelayOff', 'mailRelayOff'],
  'settings.inviteResult.waitReasons': ['cloud_unreachable', 'cloud_too_old', 'rate_limited', 'not_home', 'clone_alarm'],
}

describe('the words of the route\'s answers', () => {
  it('stand in the four languages, under settings.inviteErrors and settings.inviteResult', async () => {
    const { readFileSync } = await import('fs')
    for (const locale of ['en', 'bg', 'de', 'mk']) {
      const texts = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales', `${locale}.json`), 'utf8'))
      for (const [block, codes] of Object.entries(WORDED)) {
        const words = block.split('.').reduce((at: any, key) => at?.[key], texts)
        for (const code of codes) expect({ locale, block, code, text: typeof words?.[code] }).toEqual({ locale, block, code, text: 'string' })
      }
    }
  })
})

const MINUTE = 60_000
const DAY = 86_400_000
const later = (ms: number) => new Date(Date.now() + ms)
const itemOf = (id: string) => Outbox.findById(id).lean().exec() as Promise<any>

/** An invite item as the route writes it, due now, on a linked server whose token is current. */
async function anInviteItem() {
  const s = await anOrg('linked', true)
  const id = new mongoose.Types.ObjectId().toHexString()
  const payload = {
    proposalId: id, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: 'nova@shop.test',
    assignRoleId: await builtinRoleIdOf(s.org._id, 'member'), roleLabel: 'Member',
  }
  await Outbox.create({ _id: id, orgId: s.orgId, kind: 'invite', payload, state: 'queued', nextAt: new Date(Date.now() - 1000) })
  return { ...s, id, payload }
}

type Answer = { status: number; body: unknown } | 'down'
/** The cloud, faked: keeps what it was asked and gives the answers in turn, the last one from then on ('down': not reached). */
function fakeCloud(...answers: Answer[]) {
  const asked: Array<{ url: string; auth: string; body: any }> = []
  const impl = (async (url: any, init: any) => {
    asked.push({ url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body) })
    const answer = answers[Math.min(asked.length, answers.length) - 1]
    if (answer === 'down') throw new Error('connect ECONNREFUSED')
    return typeof answer.body === 'string' ? new Response(answer.body, { status: answer.status }) : Response.json(answer.body, { status: answer.status })
  }) as any
  return { asked, impl }
}

const RECORDED = { state: 'recorded', inviteId: 'a'.repeat(24), expiresAt: '2026-12-15T10:00:00.000Z', mail: 'sent', link: 'https://lgrai.test/invite/abc' }
const beside = async () => ({ ...(await counts()), items: await Outbox.countDocuments().exec(), mails: await EmailLog.countDocuments().exec() })

/** Rounds of the worker on one item: each answered by the cloud in turn; what each left on the item. */
async function rounds(id: string, cloud: ReturnType<typeof fakeCloud>, n: number) {
  const seen: Array<{ outcome: string; state: string; waits: number; reason: string }> = []
  let now = new Date()
  for (let i = 0; i < n; i++) {
    const outcome = await drainOne(now, cloud.impl)
    const item = await itemOf(id)
    seen.push({ outcome, state: item.state, waits: item.nextAt.getTime() - now.getTime(), reason: String(item.lastError ?? '').split(':')[0] })
    now = item.nextAt
  }
  return seen
}

describe('the worker knows the kind of an item', () => {
  it('an invite item goes to the invitation route with message 1 as its body; a mail item where it goes today', async () => {
    const s = await anInviteItem()
    await Outbox.create({ _id: 'mail-1', orgId: s.orgId, kind: 'mail', payload: { to: 'customer@buyer.test', subject: 'Invoice 1', html: '<p>Hi</p>' }, state: 'queued', nextAt: new Date(Date.now() - 5000) })
    const cloud = fakeCloud({ status: 200, body: { state: 'sent' } }, { status: 200, body: RECORDED })
    expect([await drainOne(new Date(), cloud.impl), await drainOne(new Date(), cloud.impl)]).toEqual(['sent', 'sent'])
    expect(cloud.asked.map(a => [a.url, a.auth])).toEqual([
      ['https://lgrai.test/api/node/v1/relay/mail', 'Bearer node-token'],
      ['https://lgrai.test/api/node/v1/relay/invites', 'Bearer node-token'],
    ])
    expect(cloud.asked[0].body).toMatchObject({ outboxId: 'mail-1', orgId: s.orgId, to: 'customer@buyer.test', subject: 'Invoice 1', html: '<p>Hi</p>' })
    expect(cloud.asked[1].body).toEqual(s.payload)
  })

  it('recorded: the item is sent and keeps the cloud\'s answer; no EmailLog row, and it is never sent again', async () => {
    const s = await anInviteItem()
    const cloud = fakeCloud({ status: 200, body: RECORDED })
    expect(await drainOne(new Date(), cloud.impl)).toBe('sent')
    const item = await itemOf(s.id)
    expect({ state: item.state, answer: item.answer, payload: item.payload }).toEqual({
      state: 'sent', payload: s.payload,
      answer: { status: 200, state: 'recorded', inviteId: RECORDED.inviteId, expiresAt: new Date(RECORDED.expiresAt), mail: 'sent', link: RECORDED.link },
    })
    expect(await drainOne(later(DAY), cloud.impl)).toBe('idle')
    expect([cloud.asked.length, await EmailLog.countDocuments().exec()]).toEqual([1, 0])
  })

  it('rate_limited, not_home and clone_alarm: it waits with the worker\'s own backoff, its last reason saying which', async () => {
    const s = await anInviteItem()
    const cloud = fakeCloud(
      { status: 429, body: { code: 'rate_limited', message: 'over the limit', retryAfterSecs: 3600 } },
      { status: 409, body: { code: 'not_home', message: 'moving' } },
      { status: 409, body: { code: 'clone_alarm', message: 'a twin' } },
    )
    expect(await rounds(s.id, cloud, 3)).toEqual([
      { outcome: 'retry', state: 'queued', waits: MINUTE, reason: 'rate_limited' },
      { outcome: 'retry', state: 'queued', waits: 2 * MINUTE, reason: 'not_home' },
      { outcome: 'retry', state: 'queued', waits: 4 * MINUTE, reason: 'clone_alarm' },
    ])
    expect((await itemOf(s.id)).answer).toBeUndefined()
  })

  it('401: it waits a minute, as a mail does', async () => {
    const s = await anInviteItem()
    expect(await rounds(s.id, fakeCloud({ status: 401, body: { message: 'Unauthorized' } }), 2)).toEqual([
      { outcome: 'retry', state: 'queued', waits: MINUTE, reason: 'cloud_unreachable' },
      { outcome: 'retry', state: 'queued', waits: MINUTE, reason: 'cloud_unreachable' },
    ])
  })

  it('404, the cloud does not take invitations yet: it waits with the backoff, says so, and nothing is written beside the item', async () => {
    const s = await anInviteItem()
    const before = await beside()
    expect(await rounds(s.id, fakeCloud({ status: 404, body: 'NOT_FOUND' }), 2)).toEqual([
      { outcome: 'retry', state: 'queued', waits: MINUTE, reason: 'cloud_too_old' },
      { outcome: 'retry', state: 'queued', waits: 2 * MINUTE, reason: 'cloud_too_old' },
    ])
    expect(await beside()).toEqual(before)
    expect((await itemOf(s.id)).answer).toBeUndefined()
  })

  it('not reached, or a 5xx: it waits with the backoff, as a mail does', async () => {
    const s = await anInviteItem()
    expect(await rounds(s.id, fakeCloud('down', { status: 503, body: 'Service Unavailable' }), 3)).toEqual([
      { outcome: 'retry', state: 'queued', waits: MINUTE, reason: 'cloud_unreachable' },
      { outcome: 'retry', state: 'queued', waits: 2 * MINUTE, reason: 'cloud_unreachable' },
      { outcome: 'retry', state: 'queued', waits: 4 * MINUTE, reason: 'cloud_unreachable' },
    ])
  })

  it('every other refusal: the item fails, keeps the code and what came with it, and is never sent again', async () => {
    const other = { inviteId: 'b'.repeat(24), proposalId: 'c'.repeat(24), expiresAt: '2026-12-20T00:00:00.000Z' }
    const refusals: Array<{ status: number; body: Record<string, unknown>; kept: Record<string, unknown> }> = [
      ...([[403, 'org_not_on_node'], [422, 'invalid_email'], [422, 'invalid_role_label'], [403, 'inviter_unknown'], [409, 'already_member'],
        [409, 'member_id_taken'], [409, 'proposal_conflict'], [409, 'a_code_of_a_later_cloud']] as const)
        .map(([status, code]) => ({ status, body: { code, message: `no: ${code}` }, kept: { status, code, message: `no: ${code}` } })),
      { status: 409, body: { code: 'already_invited', message: 'invited', ...other }, kept: { status: 409, code: 'already_invited', message: 'invited', ...other, expiresAt: new Date(other.expiresAt) } },
      { status: 400, body: { message: 'no code at all' }, kept: { status: 400, code: 'http_400', message: 'no code at all' } },
    ]
    for (const refusal of refusals) {
      // Each in an org of its own, made as the test's other orgs are: before this process is a server.
      Object.assign(config.node, { role: saved.role, id: saved.id })
      forgetAllHomes()
      const s = await anInviteItem()
      const cloud = fakeCloud({ status: refusal.status, body: refusal.body })
      expect(await drainOne(new Date(), cloud.impl)).toBe('failed')
      const item = await itemOf(s.id)
      expect({ state: item.state, answer: item.answer, reason: item.lastError.split(':')[0], payload: item.payload })
        .toEqual({ state: 'failed', answer: refusal.kept, reason: refusal.kept.code as string, payload: s.payload })
      expect(await drainOne(later(DAY), cloud.impl)).toBe('idle')
      expect(cloud.asked.length).toBe(1)
    }
    expect(await EmailLog.countDocuments().exec()).toBe(0)
  })

  it('45 days without an answer: it fails with its reason and keeps its address and id; no EmailLog row', async () => {
    const s = await anInviteItem()
    expect(await drainOne(new Date(), fakeCloud('down').impl)).toBe('retry')
    expect(await giveUp(later(46 * DAY))).toBe(1)
    const item = await itemOf(s.id)
    expect([item.state, item.lastError.split(':').slice(0, 2).join(':'), item.payload, item.answer]).toEqual(['failed', 'Not sent in 45 days: cloud_unreachable', s.payload, undefined])
    expect(await EmailLog.countDocuments().exec()).toBe(0)
  })

  it('the cloud as its route\'s own function: the item ends sent, the cloud holds one invitation with its id, and a second sending makes neither a second invitation nor a second mail', async () => {
    const s = await aLinkedServer()
    // This process is also the server the org lives on, linked. Its token has run out: the route only queues.
    Object.assign(config.node, { role: 'master', id: s.nodeId })
    Object.assign(config.outbox, { tokenFile: tokenFile(false) })
    const app = new Elysia().use(createApiApp())
    const res = await send(app, 'POST', `/api/org/${s.orgId}/invite`, { targetEmail: ' Nova@Shop.test', assignRoleId: await builtinRoleIdOf(s.oid, 'member') }, await bearer(s.anaMember, s.ana))
    const { id } = (await res.json()) as any
    expect(res.status).toBe(202)

    Object.assign(config.outbox, { tokenFile: tokenFile(true) })
    const cloud = theCloudInThisProcess(s.nodeId)
    expect(await drainOne(later(2 * MINUTE), cloud.impl)).toBe('sent')
    await Outbox.updateOne({ _id: id }, { $set: { state: 'queued', nextAt: new Date() } }).exec()
    expect(await drainOne(later(2 * MINUTE), cloud.impl)).toBe('sent')

    const rows: any[] = await Invite.find({ proposalId: id }).lean().exec()
    const item = await itemOf(id)
    expect(rows.map(r => [r.targetEmail, r.origin, r.nodeId])).toEqual([['nova@shop.test', 'node', s.nodeId]])
    expect([item.state, item.answer.inviteId, item.answer.mail]).toEqual(['sent', String(rows[0]._id), 'sent'])
    expect([cloud.asked.length, cloud.mails.length]).toEqual([2, 1])
  })
})

/** The cloud as its own route's function, in this process: route 1 is `proposeInvite`, and its mail goes to a faked SendGrid. */
function theCloudInThisProcess(nodeId: string) {
  const asked: any[] = []
  const mails: any[] = []
  Object.assign(config.email, { sendgridApiKey: 'SG.test' })
  const impl = (async (url: any, init: any) => {
    const target = String(url)
    if (target.startsWith('https://api.sendgrid.com/')) {
      mails.push(JSON.parse(init.body))
      return new Response('', { status: 202 })
    }
    if (target !== 'https://lgrai.test/api/node/v1/relay/invites') throw new Error(`not the cloud's route 1: ${target}`)
    const body = JSON.parse(init.body)
    asked.push(body)
    const server = { role: config.node.role, id: config.node.id }
    Object.assign(config.node, { role: saved.role, id: saved.id })
    try {
      const answer = await proposeInvite(await ServerNode.findById(nodeId).lean().exec(), body)
      return Response.json(answer.body, { status: answer.status })
    } finally {
      Object.assign(config.node, server)
    }
  }) as any
  globalThis.fetch = impl
  return { asked, mails, impl }
}

/** FR-20.132 (#1674): the organisation's mail through lgrai.app is off for this server. */
describe('an invitation the cloud did not mail because the server\'s mail is off', () => {
  const OFF = { ...RECORDED, mail: 'not_sent', mailReason: 'relay_disabled' }

  it('the route and the list say so, with the link; an answer of a cloud that names no reason has none', async () => {
    const s = await anOrg('linked', true)
    const cloud = fakeCloud({ status: 200, body: OFF }, { status: 200, body: { ...RECORDED, mail: 'not_sent' } })
    globalThis.fetch = cloud.impl
    const off: any = await (await invite(s, { targetEmail: 'nova@shop.test' })).json()
    expect(off).toMatchObject({ state: 'recorded', mail: 'not_sent', mailReason: 'relay_disabled', link: RECORDED.link })
    const older: any = await (await invite(s, { targetEmail: 'ivo@shop.test' })).json()
    expect([older.mail, 'mailReason' in older]).toEqual(['not_sent', false])
    // Both read as live: the faked expiry may have passed by this clock.
    await Outbox.updateMany({ kind: 'invite' }, { $set: { 'answer.expiresAt': later(DAY) } }).exec()
    const list: any = await (await send(s.app, 'GET', `/api/org/${s.orgId}/invite`, undefined, s.headers)).json()
    const shown = (id: string) => { const { state, mail, mailReason, link } = list.items.find((i: any) => i.id === id); return { state, mail, mailReason, link } }
    expect(shown(off.id)).toEqual({ state: 'active', mail: 'not_sent', mailReason: 'relay_disabled', link: RECORDED.link })
    expect(shown(older.id)).toEqual({ state: 'active', mail: 'not_sent', mailReason: undefined, link: RECORDED.link })
  })

  it('a member\'s, refused relay_disabled: the code and words reach the administrator, and it is not sent again', async () => {
    const s = await anInviteItem()
    const cloud = fakeCloud({ status: 403, body: { code: 'relay_disabled', message: 'off' } })
    expect(await drainOne(new Date(), cloud.impl)).toBe('failed')
    expect((await itemOf(s.id)).answer).toMatchObject({ status: 403, code: 'relay_disabled', message: 'off' })
    expect(await drainOne(later(DAY), cloud.impl)).toBe('idle')
  })

  it('one that waited here while the switch went off: the cloud records it, mails nothing, and the item keeps the link', async () => {
    const s = await aLinkedServer()
    Object.assign(config.node, { role: 'master', id: s.nodeId })
    Object.assign(config.outbox, { tokenFile: tokenFile(false) })
    const app = new Elysia().use(createApiApp())
    const res = await send(app, 'POST', `/api/org/${s.orgId}/invite`, { targetEmail: 'nova@shop.test', assignRoleId: await builtinRoleIdOf(s.oid, 'member') }, await bearer(s.anaMember, s.ana))
    const { id } = (await res.json()) as any
    expect(res.status).toBe(202)
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { relays: [{ orgId: s.oid, mail: false }] } })
    Object.assign(config.outbox, { tokenFile: tokenFile(true) })
    const cloud = theCloudInThisProcess(s.nodeId)
    expect(await drainOne(later(2 * MINUTE), cloud.impl)).toBe('sent')
    const row: any = await Invite.findOne({ proposalId: id }).lean().exec()
    expect((await itemOf(id)).answer).toMatchObject({ mail: 'not_sent', mailReason: 'relay_disabled', link: expect.stringContaining(`/invite/${row.code}`) })
    expect(cloud.mails).toHaveLength(0)
  })
})

describe('the route sends the item at once and tells the administrator what happened', () => {
  /** A linked server whose token is current, the cloud faked as `answers`, and one invitation proposed through the route. */
  async function proposed(...answers: Answer[]) {
    const s = await anOrg('linked', true)
    const cloud = fakeCloud(...answers)
    globalThis.fetch = cloud.impl
    const started = Date.now()
    const res = await invite(s, { targetEmail: 'Nova@Shop.test' })
    const body: any = await res.json()
    return { s, cloud, status: res.status, body, item: await itemOf(body.id), took: Date.now() - started }
  }

  it('recorded: 200 with the item\'s id, the address, the expiry, whether the mail went and the link; the item is sent', async () => {
    const { cloud, status, body, item } = await proposed({ status: 200, body: RECORDED })
    expect({ status, body }).toEqual({
      status: 200,
      body: { state: 'recorded', id: item._id, targetEmail: 'nova@shop.test', inviteId: RECORDED.inviteId, expiresAt: RECORDED.expiresAt, mail: 'sent', link: RECORDED.link },
    })
    expect([item.state, item.attempts, cloud.asked.length, cloud.asked[0].url]).toEqual(['sent', 1, 1, 'https://lgrai.test/api/node/v1/relay/invites'])
  })

  it('a refusal of the cloud: its status and code passed on with what came with it; the item is kept, refused with its code', async () => {
    const other = { inviteId: 'b'.repeat(24), proposalId: 'c'.repeat(24), expiresAt: '2026-12-20T00:00:00.000Z' }
    const { status, body, item } = await proposed({ status: 409, body: { code: 'already_invited', message: 'invited', ...other } })
    expect({ status, body }).toEqual({ status: 409, body: { code: 'already_invited', message: 'invited', id: item._id, targetEmail: 'nova@shop.test', ...other } })
    expect([item.state, item.answer.code]).toEqual(['failed', 'already_invited'])
  })

  it('not reached, or an answer that means later: 202 waiting with the item\'s id and the reason; the item leaves on a later round', async () => {
    for (const [answer, reason] of [
      ['down', 'cloud_unreachable'],
      [{ status: 503, body: 'Service Unavailable' }, 'cloud_unreachable'],
      [{ status: 401, body: { message: 'Unauthorized' } }, 'cloud_unreachable'],
      [{ status: 404, body: 'NOT_FOUND' }, 'cloud_too_old'],
      [{ status: 429, body: { code: 'rate_limited', message: 'over', retryAfterSecs: 3600 } }, 'rate_limited'],
      [{ status: 409, body: { code: 'not_home', message: 'moving' } }, 'not_home'],
      [{ status: 409, body: { code: 'clone_alarm', message: 'a twin' } }, 'clone_alarm'],
    ] as Array<[Answer, string]>) {
      Object.assign(config.node, { role: saved.role, id: saved.id })
      forgetAllHomes()
      const { status, body, item } = await proposed(answer)
      expect({ reason, status, body }).toEqual({ reason, status: 202, body: { state: 'waiting', code: 'waiting', message: expect.any(String), id: item._id, targetEmail: 'nova@shop.test', reason } })
      expect([item.state, item.attempts, item.nextAt.getTime() > Date.now() + 50_000]).toEqual(['queued', 1, true])
    }
  })

  it('a server whose token has run out: 202 waiting, and the cloud is not called', async () => {
    const s = await anOrg('linked', false)
    const cloud = fakeCloud({ status: 200, body: RECORDED })
    globalThis.fetch = cloud.impl
    const res = await invite(s, { targetEmail: 'nova@shop.test' })
    const body: any = await res.json()
    expect([res.status, body.state, body.reason, cloud.asked.length, (await itemOf(body.id)).attempts]).toEqual([202, 'waiting', 'cloud_unreachable', 0, 0])
  })

  it('the attempt is bounded to a few seconds: a cloud that does not answer leaves the item waiting', async () => {
    const s = await anOrg('linked', true)
    globalThis.fetch = (async (_url: any, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
    })) as any
    const started = Date.now()
    const res = await invite(s, { targetEmail: 'nova@shop.test' })
    const body: any = await res.json()
    expect([res.status, body.reason, Date.now() - started < 9_000]).toEqual([202, 'cloud_unreachable', true])
    expect((await itemOf(body.id)).state).toBe('queued')
  }, 20_000)
})

describe('the list is the server\'s own (GET /api/org/:orgId/invite)', () => {
  /** An invite item of `s`'s org, made `age` minutes ago, with `fields` (its state and what comes with it). */
  async function anItemOf(s: Org, email: string, age: number, fields: Record<string, unknown>) {
    const id = new mongoose.Types.ObjectId().toHexString()
    const payload = { proposalId: id, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: email, assignRoleId: await builtinRoleIdOf(s.org._id, 'member'), roleLabel: 'Member' }
    const at = new Date(Date.now() - age * MINUTE)
    await Outbox.collection.insertOne({ _id: id, orgId: s.org._id, kind: 'invite', payload, attempts: 1, nextAt: later(MINUTE), createdAt: at, updatedAt: at, ...fields } as any)
    return id
  }
  const answered = (expiresAt: Date, mail: string) => ({ status: 200, state: 'recorded', inviteId: 'a'.repeat(24), expiresAt, mail, link: 'https://lgrai.test/invite/abc' })

  for (const side of SIDES) {
    it(`${side}: ${side === 'linked' ? 'the org\'s invite items, newest first, each in a state this server knows; no invitation row' : 'the invitation rows, as today'}`, async () => {
      const s = await anOrg(side)
      await inviteDao.createInvite({ orgId: s.orgId, inviterId: String(s.admin._id), targetEmail: 'row@shop.test', maxUses: 1, assignRoleId: await builtinRoleIdOf(s.org._id, 'member') } as any)
      const ends = later(DAY)
      const ids = {
        fresh: await anItemOf(s, 'fresh@shop.test', 8, { state: 'queued', attempts: 0 }),
        later: await anItemOf(s, 'later@shop.test', 7, { state: 'queued', lastError: 'cloud_too_old: lgrai.app does not take invitations from a server yet (404: Not Found)' }),
        sending: await anItemOf(s, 'sending@shop.test', 6, { state: 'sending', leaseUntil: later(MINUTE), lastError: 'not_home: moving' }),
        active: await anItemOf(s, 'active@shop.test', 5, { state: 'sent', doneAt: new Date(), answer: answered(ends, 'sent') }),
        expired: await anItemOf(s, 'expired@shop.test', 4, { state: 'sent', doneAt: new Date(), answer: answered(new Date(Date.now() - MINUTE), 'not_sent') }),
        refused: await anItemOf(s, 'refused@shop.test', 3, { state: 'failed', doneAt: new Date(), answer: { status: 409, code: 'already_member', message: 'member' }, lastError: 'already_member: member' }),
        gaveUp: await anItemOf(s, 'gave-up@shop.test', 2, { state: 'failed', doneAt: new Date(), lastError: 'Not sent in 45 days: cloud_unreachable: lgrai.app could not be reached: connect ECONNREFUSED' }),
        withdrawn: await anItemOf(s, 'withdrawn@shop.test', 1, { state: 'withdrawn', withdrawnAt: new Date(), attempts: 0 }),
      }
      // Neither another org's item nor a mail is an invitation of this org.
      await Outbox.collection.insertOne({ _id: new mongoose.Types.ObjectId().toHexString(), orgId: new mongoose.Types.ObjectId(), kind: 'invite', payload: { targetEmail: 'elsewhere@shop.test' }, state: 'queued', attempts: 0, nextAt: new Date(), createdAt: new Date(), updatedAt: new Date() } as any)
      await Outbox.collection.insertOne({ _id: 'mail-of-this-org', orgId: s.org._id, kind: 'mail', payload: { to: 'mail@shop.test' }, state: 'queued', attempts: 0, nextAt: new Date(), createdAt: new Date(), updatedAt: new Date() } as any)

      const res = await send(s.app, 'GET', `/api/org/${s.orgId}/invite`, undefined, s.headers)
      const body: any = await res.json()
      expect(res.status).toBe(200)
      if (side !== 'linked') {
        expect([body.invites.map((r: any) => r.targetEmail), body.total]).toEqual([['row@shop.test'], 1])
        return
      }
      expect(body.invites.map((r: any) => [r.targetEmail, r.state, r.reason ?? r.code ?? null])).toEqual([
        ['withdrawn@shop.test', 'withdrawn', null],
        ['gave-up@shop.test', 'not_sent', 'cloud_unreachable'],
        ['refused@shop.test', 'refused', 'already_member'],
        ['expired@shop.test', 'expired', null],
        ['active@shop.test', 'active', null],
        ['sending@shop.test', 'waiting', 'not_home'],
        ['later@shop.test', 'waiting', 'cloud_too_old'],
        ['fresh@shop.test', 'waiting', null],
      ])
      expect(body.total).toBe(8)
      const byId = (id: string) => body.invites.find((r: any) => r.id === id)
      expect(byId(ids.active)).toEqual({
        id: ids.active, targetEmail: 'active@shop.test', assignRoleId: await builtinRoleIdOf(s.org._id, 'member'), roleLabel: 'Member',
        invitedBy: { iid: String(s.person._id), name: 'Ana Shop' }, createdAt: expect.any(String),
        state: 'active', expiresAt: ends.toISOString(), mail: 'sent', link: 'https://lgrai.test/invite/abc',
      })
      expect([byId(ids.expired).expiresAt, byId(ids.expired).mail, byId(ids.withdrawn).withdrawnAt]).toEqual([expect.any(String), 'not_sent', expect.any(String)])
      expect(Object.keys(byId(ids.fresh)).sort()).toEqual(['assignRoleId', 'createdAt', 'id', 'invitedBy', 'roleLabel', 'state', 'targetEmail'])
    })
  }
})

const withdraw = (s: Org, id: string, headers = s.headers) => send(s.app, 'DELETE', `/api/org/${s.orgId}/invite/${id}`, undefined, headers)
const REVOKE_URL = 'https://lgrai.test/api/node/v1/relay/invites/revoke'
const revokeOne = (now: Date, impl: typeof fetch): Promise<string> => (worker as any).revokeOne(now, impl)

/** Revoke rounds on one withdrawn item, from when its revoke is due: the outcome and what each left on it. */
async function revokeRounds(id: string, cloud: ReturnType<typeof fakeCloud>, n: number) {
  const seen: Array<[string, string, string]> = []
  let now: Date = (await itemOf(id)).revoke.nextAt
  for (let i = 0; i < n; i++) {
    const outcome = await revokeOne(now, cloud.impl)
    const r = (await itemOf(id)).revoke
    seen.push([outcome, r.state, String(r.lastError ?? '').split(':')[0]])
    now = r.state === 'owed' ? r.nextAt : new Date(now.getTime() + DAY)
  }
  return seen
}

describe('withdrawing an invitation that waits (DELETE /api/org/:orgId/invite/:id)', () => {
  it('before any attempt: withdrawn and kept; never sent again, and the cloud is never called', async () => {
    const s = await anInviteItem()
    const cloud = fakeCloud({ status: 200, body: RECORDED })
    globalThis.fetch = cloud.impl
    const res = await withdraw(s, s.id)
    const body: any = await res.json()
    expect([res.status, body.invite?.id, body.invite?.state]).toEqual([200, s.id, 'withdrawn'])
    for (const at of [new Date(), later(DAY), later(50 * DAY)]) {
      expect([await drainOne(at, cloud.impl), await revokeOne(at, cloud.impl)]).toEqual(['idle', 'idle'])
    }
    const item = await itemOf(s.id)
    expect([item.state, item.attempts, item.revoke, item.withdrawnBy, item.withdrawnAt instanceof Date, cloud.asked.length]).toEqual(['withdrawn', 0, undefined, String(s.admin._id), true, 0])
  })

  it('after an attempt whose answer was lost: withdrawn at once; later rounds ask the cloud to revoke it until it answers', async () => {
    const s = await anInviteItem()
    expect(await drainOne(new Date(), fakeCloud('down').impl)).toBe('retry')
    const res = await withdraw(s, s.id)
    expect([res.status, ((await res.json()) as any).invite?.state]).toEqual([200, 'withdrawn'])
    const cloud = fakeCloud('down', { status: 200, body: { state: 'revoked' } })
    // A proposal that may still be on its way is let arrive first: the revoke is not due at once.
    expect([await revokeOne(new Date(), cloud.impl), cloud.asked.length]).toEqual(['idle', 0])
    expect(await revokeRounds(s.id, cloud, 3)).toEqual([['retry', 'owed', 'cloud_unreachable'], ['done', 'done', 'cloud_unreachable'], ['idle', 'done', 'cloud_unreachable']])
    expect(cloud.asked.map(a => [a.url, a.auth, a.body])).toEqual(Array(2).fill([REVOKE_URL, 'Bearer node-token', { proposalId: s.id, orgId: s.orgId, byIid: String(s.person._id) }]))
    const item = await itemOf(s.id)
    expect([item.state, item.attempts, item.revoke.answer, await drainOne(later(DAY), cloud.impl)]).toEqual(['withdrawn', 1, { status: 200, state: 'revoked' }, 'idle'])
  })

  it('the revoke ends on revoked, unknown_proposal or already_accepted; every other answer waits, and 45 days end it', async () => {
    const waits: Answer[] = [
      { status: 404, body: 'NOT_FOUND' }, { status: 401, body: { message: 'Unauthorized' } }, { status: 503, body: 'down' },
      { status: 403, body: { code: 'inviter_unknown', message: 'who' } }, { status: 409, body: { code: 'not_home', message: 'moving' } },
    ]
    for (const [answer, ends] of [[{ status: 409, body: { code: 'unknown_proposal', message: 'none' } }, 'unknown_proposal'], [{ status: 409, body: { code: 'already_accepted', message: 'accepted' } }, 'already_accepted']] as Array<[Answer, string]>) {
      afterEachLike()
      const s = await anInviteItem()
      await drainOne(new Date(), fakeCloud('down').impl)
      await withdraw(s, s.id)
      const seen = await revokeRounds(s.id, fakeCloud(...waits, answer), 6)
      expect(seen.map(([o, st, why]) => `${o}/${st}/${why}`)).toEqual([
        'retry/owed/cloud_too_old', 'retry/owed/cloud_unreachable', 'retry/owed/cloud_unreachable', 'retry/owed/inviter_unknown', 'retry/owed/not_home', 'done/done/not_home',
      ])
      expect((await itemOf(s.id)).revoke.answer.code).toBe(ends)
    }
    afterEachLike()
    const s = await anInviteItem()
    await drainOne(new Date(), fakeCloud('down').impl)
    await withdraw(s, s.id)
    const cloud = fakeCloud('down')
    expect(await revokeOne(later(46 * DAY), cloud.impl)).toBe('given_up')
    expect([(await itemOf(s.id)).state, (await itemOf(s.id)).revoke.state, await revokeOne(later(47 * DAY), cloud.impl), cloud.asked.length]).toEqual(['withdrawn', 'given_up', 'idle', 1])
  })

  it('while a round is sending it: withdrawn; the answer that arrives after changes nothing, and the revoke is owed', async () => {
    const s = await anInviteItem()
    let during: any
    await drainOne(new Date(), (async () => {
      during = await (await withdraw(s, s.id)).json()
      return Response.json(RECORDED, { status: 200 })
    }) as any)
    const item = await itemOf(s.id)
    expect([during.invite?.state, item.state, item.answer, item.revoke?.state, item.revoke?.byIid]).toEqual(['withdrawn', 'withdrawn', undefined, 'owed', String(s.person._id)])
  })

  it('a session that names no person withdraws one never sent; one that was sent is refused 403 inviter_unknown and unchanged', async () => {
    const quiet = await anInviteItem()
    expect((await withdraw(quiet, quiet.id, await bearer(quiet.admin))).status).toBe(200)
    afterEachLike()
    const sent = await anInviteItem()
    await drainOne(new Date(), fakeCloud('down').impl)
    const res = await withdraw(sent, sent.id, await bearer(sent.admin))
    const item = await itemOf(sent.id)
    expect([res.status, ((await res.json()) as any).code, item.state, item.revoke]).toEqual([403, 'inviter_unknown', 'queued', undefined])
  })

  for (const side of SIDES) {
    it(`${side}: ${side === 'linked' ? 'an invitation row is not this server\'s to revoke: 404, and the row stays' : 'an invitation row is revoked, as today'}`, async () => {
      const s = await anOrg(side, true)
      const row = await inviteDao.createInvite({ orgId: s.orgId, inviterId: String(s.admin._id), targetEmail: 'row@shop.test', maxUses: 1, assignRoleId: await builtinRoleIdOf(s.org._id, 'member') } as any)
      const res = await withdraw(s, String(row._id))
      expect([res.status, (await Invite.findById(row._id).lean().exec() as any).status]).toEqual(side === 'linked' ? [404, 'active'] : [200, 'revoked'])
    })
  }
})

/** Between two orgs in one case: the side and the homes as a new case finds them. */
function afterEachLike() {
  Object.assign(config.node, { role: saved.role, id: saved.id })
  forgetAllHomes()
}

/** An invite item the cloud recorded, `expiresAt` its expiry, on a linked server whose token is current. */
async function aRecordedItem(expiresAt = later(DAY)) {
  const s = await anInviteItem()
  await Outbox.updateOne({ _id: s.id }, { $set: { state: 'sent', attempts: 1, doneAt: new Date(), answer: { status: 200, state: 'recorded', inviteId: 'a'.repeat(24), expiresAt, mail: 'sent', link: 'https://lgrai.test/invite/abc' } } })
  return s
}

describe('revoking an invitation the cloud recorded needs the link (DELETE /api/org/:orgId/invite/:id)', () => {
  /** What a revoke may change on the item. */
  const held = async (id: string) => {
    const i = await itemOf(id)
    return { state: i.state, withdrawnAt: i.withdrawnAt, withdrawnBy: i.withdrawnBy, revoke: i.revoke, answer: i.answer }
  }
  const refusalOf = async (res: Response) => [res.status, ((await res.json()) as any).code]

  it('revoked, or the cloud holds none: withdrawn, the cloud asked at once in the session\'s name; an expiry past by this server\'s clock is revoked too', async () => {
    for (const [answer, expiresAt] of [
      [{ status: 200, body: { state: 'revoked' } }, later(DAY)],
      [{ status: 409, body: { code: 'unknown_proposal', message: 'none' } }, later(DAY)],
      [{ status: 200, body: { state: 'revoked' } }, new Date(Date.now() - DAY)],
    ] as Array<[Answer, Date]>) {
      afterEachLike()
      const s = await aRecordedItem(expiresAt)
      const cloud = fakeCloud(answer)
      globalThis.fetch = cloud.impl
      const res = await withdraw(s, s.id)
      const body: any = await res.json()
      expect([res.status, body.invite?.id, body.invite?.state, body.invite?.revoke]).toEqual([200, s.id, 'withdrawn', 'done'])
      expect(cloud.asked.map(a => [a.url, a.auth, a.body])).toEqual([[REVOKE_URL, 'Bearer node-token', { proposalId: s.id, orgId: s.orgId, byIid: String(s.person._id) }]])
      const item = await itemOf(s.id)
      expect([item.state, item.withdrawnBy, item.revoke.state, item.revoke.byIid, item.answer.state]).toEqual(['withdrawn', String(s.admin._id), 'done', String(s.person._id), 'recorded'])
      expect(await revokeOne(later(DAY), cloud.impl)).toBe('idle')
    }
  })

  it('already_accepted: 409 with the cloud\'s code; nothing changes', async () => {
    const s = await aRecordedItem()
    const before = await held(s.id)
    globalThis.fetch = fakeCloud({ status: 409, body: { code: 'already_accepted', message: 'accepted' } }).impl
    expect([...(await refusalOf(await withdraw(s, s.id))), await held(s.id)]).toEqual([409, 'already_accepted', before])
  })

  it('the cloud not reached (a network error, a 5xx, 401, 404, a token run out): 503 cloud_unreachable; nothing changes', async () => {
    for (const answer of ['down', { status: 503, body: 'down' }, { status: 401, body: { message: 'Unauthorized' } }, { status: 404, body: 'NOT_FOUND' }] as Answer[]) {
      afterEachLike()
      const s = await aRecordedItem()
      const before = await held(s.id)
      globalThis.fetch = fakeCloud(answer).impl
      expect([...(await refusalOf(await withdraw(s, s.id))), await held(s.id)]).toEqual([503, 'cloud_unreachable', before])
    }
    afterEachLike()
    const s = await aRecordedItem()
    writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: 0 }))
    const cloud = fakeCloud({ status: 200, body: { state: 'revoked' } })
    globalThis.fetch = cloud.impl
    expect([...(await refusalOf(await withdraw(s, s.id))), cloud.asked.length, (await itemOf(s.id)).state]).toEqual([503, 'cloud_unreachable', 0, 'sent'])
  })

  it('any other refusal of the cloud: its status and code passed on; nothing changes', async () => {
    for (const [status, code] of [[403, 'inviter_unknown'], [409, 'not_home'], [409, 'clone_alarm'], [403, 'org_not_on_node']] as Array<[number, string]>) {
      afterEachLike()
      const s = await aRecordedItem()
      const before = await held(s.id)
      globalThis.fetch = fakeCloud({ status, body: { code, message: 'no' } }).impl
      expect([...(await refusalOf(await withdraw(s, s.id))), await held(s.id)]).toEqual([status, code, before])
    }
  })

  it('a session that names no person: 403 inviter_unknown; the cloud is not called and nothing changes', async () => {
    const s = await aRecordedItem()
    const before = await held(s.id)
    const cloud = fakeCloud({ status: 200, body: { state: 'revoked' } })
    globalThis.fetch = cloud.impl
    expect([...(await refusalOf(await withdraw(s, s.id, await bearer(s.admin)))), cloud.asked.length, await held(s.id)]).toEqual([403, 'inviter_unknown', 0, before])
  })

  it('one the cloud refused: 409 invite_refused; the cloud is not called and nothing changes', async () => {
    const s = await anInviteItem()
    await drainOne(new Date(), fakeCloud({ status: 409, body: { code: 'already_member', message: 'member' } }).impl)
    const before = await held(s.id)
    const cloud = fakeCloud({ status: 200, body: { state: 'revoked' } })
    globalThis.fetch = cloud.impl
    expect([...(await refusalOf(await withdraw(s, s.id))), cloud.asked.length, await held(s.id)]).toEqual([409, 'invite_refused', 0, before])
  })

  it('the call is bounded to a few seconds: a cloud that does not answer is 503, and nothing changes', async () => {
    const s = await aRecordedItem()
    globalThis.fetch = (async (_url: any, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
    })) as any
    const started = Date.now()
    const res = await withdraw(s, s.id)
    expect([res.status, Date.now() - started < 9_000, (await itemOf(s.id)).state]).toEqual([503, true, 'sent'])
  }, 20_000)
})
