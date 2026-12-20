import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes, randomUUID } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections, testDbUri } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { withFakeGoogle, type FakeIdentity } from '../helpers/fake-oauth-provider'
import { createApiApp } from '../../../api/src/api.js'
import { AuditLog, Code, EmailLog, Identity, Invite, Org, OrgApp, OrgHome, Role, Sequence, User } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { IdentityError, createIdentity, identityForOperatorJoin } from 'services/biz/identity/identity.service'
import { executeIdentityMigration, loadMigrationInput, planIdentityMigration } from 'services/biz/identity/identity-migration.service'
import { sessionFor } from 'services/biz/auth.service'

/**
 * FR-20.42 (B29): a LINKED server (registered with the cloud) makes no person. A person is made on the
 * cloud and reaches the server with an invitation's join, the move or a restore. A server that is not
 * linked (role master, no node token file) and the cloud make people as they always did.
 *
 * Every case runs on the three sides. On a linked server it is refused, and the counts of people,
 * memberships and organisations are the same before and after.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE_ID = 'master-abcdefghijklmnop'
const PASSWORD = 'a-password-of-sixteen'
const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile }
let tmp = ''

beforeAll(async () => {
  await setupTestDB()
  // The operator script builds no index of its own: the app does, on start.
  await Promise.all([User, Identity, Role, Sequence].map(M => M.init()))
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  Object.assign(config.node, { role: saved.role, id: saved.id })
  Object.assign(config.outbox, { tokenFile: saved.tokenFile })
  forgetAllHomes()
  await clearCollections()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
})

type Side = 'linked' | 'master' | 'cloud'
const SIDES: Side[] = ['linked', 'master', 'cloud']

/** The node token file the supervisor keeps while the server is registered: its token may well have run out. */
function tokenFile(): string {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'lgr-linked-'))
  const file = join(tmp, 'node-token.json')
  writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'expired', expiresAt: 0 }))
  return file
}

/** This process as one side; on a server, `orgIds` live there. */
async function becomeSide(side: Side, orgIds: string[] = []): Promise<void> {
  if (side === 'cloud') return
  Object.assign(config.node, { role: 'master', id: NODE_ID })
  for (const orgId of orgIds) await homeNewOrg(orgId)
  Object.assign(config.outbox, { tokenFile: side === 'linked' ? tokenFile() : '' })
}

const counts = async () => ({
  people: await Identity.countDocuments().exec(),
  members: await User.countDocuments().exec(),
  orgs: await Org.countDocuments().exec(),
})
/** What a refused registration must not have sent or issued either. */
const traces = async () => ({ codes: await Code.countDocuments().exec(), mails: await EmailLog.countDocuments().exec() })

const send = (app: Elysia, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }))

const newcomer = () => {
  const tag = randomBytes(3).toString('hex')
  return { email: `nova-${tag}@shop.test`, username: `nova_${tag}`, password: PASSWORD, firstName: 'Nova', lastName: 'Person' }
}

/** An org with an administrator; on a server it lives there. */
async function anOrg(side: Side) {
  const org = await createTestOrg({ slug: `shop-${randomBytes(3).toString('hex')}` } as any)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  await becomeSide(side, [String(org._id)])
  return { org, admin, app: new Elysia().use(createApiApp()) }
}

const anInvite = (org: any, admin: any, extra: Record<string, unknown> = {}) => Invite.create({
  code: `invite-${randomBytes(8).toString('hex')}`, orgId: org._id, inviterId: admin._id, status: 'active', useCount: 0, maxUses: 1,
  expiresAt: new Date(Date.now() + 86_400_000), ...extra,
})
const usesOf = async (invite: any) => ((await Invite.findById(invite._id).lean().exec()) as any).useCount

describe('createIdentity', () => {
  for (const side of SIDES) {
    it(`${side}: ${side === 'linked' ? 'refuses with create_on_lgrai and makes nobody' : 'makes the person'}`, async () => {
      await becomeSide(side)
      const before = await counts()
      const err = await captureRejection(
        createIdentity({ email: 'Nova@Shop.test', firstName: 'Nova', lastName: 'Person', isActive: true }, 'identity_exists'),
      )
      if (side === 'linked') {
        expect(err).toBeInstanceOf(IdentityError)
        expect([err.status, err.code]).toEqual([409, 'create_on_lgrai'])
        expect(await counts()).toEqual(before)
      } else {
        expect(err).toBeNull()
        expect(await Identity.exists({ email: 'nova@shop.test' }).exec()).toBeTruthy()
        expect(await counts()).toEqual({ ...before, people: before.people + 1 })
      }
    })
  }
})

describe('registering (POST /api/auth/register)', () => {
  for (const side of SIDES) {
    it(`${side}: a new organisation ${side === 'linked' ? 'is refused with create_on_lgrai; nothing is written or sent' : 'is registered'}`, async () => {
      await becomeSide(side)
      const app = new Elysia().use(createApiApp())
      const before = { ...(await counts()), ...(await traces()) }
      const res = await send(app, 'POST', '/api/auth/register', { ...newcomer(), orgName: 'Nova Co', orgSlug: `nova-${randomBytes(3).toString('hex')}` })
      const body: any = await res.json()
      if (side === 'linked') {
        expect([res.status, body.code]).toEqual([409, 'create_on_lgrai'])
        expect(body.message).toBe(new IdentityError('create_on_lgrai').message)
        expect({ ...(await counts()), ...(await traces()) }).toEqual(before)
      } else {
        expect(res.status).toBe(200)
        const after = await counts()
        expect(after).toEqual({ people: before.people + 1, members: before.members + 1, orgs: before.orgs + 1 })
      }
    })

    it(`${side}: through an invitation of this server ${side === 'linked' ? 'answers as for an unknown code; the invitation is not used' : 'joins the organisation'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      const invite = await anInvite(org, admin)
      const before = { ...(await counts()), ...(await traces()) }
      const res = await send(app, 'POST', '/api/auth/register', { ...newcomer(), inviteCode: invite.code })
      const body: any = await res.json()
      if (side === 'linked') {
        // An invitation row this server made before it was linked admits nobody (`findByCode` finds none).
        const unknown = await send(app, 'POST', '/api/auth/register', { ...newcomer(), inviteCode: 'no-such-invite' })
        expect({ status: res.status, body }).toEqual({ status: unknown.status, body: await unknown.json() })
        expect(res.status).toBe(400)
        expect({ ...(await counts()), ...(await traces()) }).toEqual(before)
        expect(await usesOf(invite)).toBe(0)
      } else {
        expect(res.status).toBe(200)
        expect(await counts()).toEqual({ people: before.people + 1, members: before.members + 1, orgs: before.orgs })
        expect(await usesOf(invite)).toBe(1)
      }
    })

    it(`${side}: through another server's invitation ${side === 'linked' ? 'answers as for an unknown code; nothing is written or sent' : 'makes the person only'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      // The org lives on another server (on the cloud: a registered one).
      await OrgHome.collection.updateOne({ orgId: org._id }, { $set: { orgId: org._id, home: 'master-anotherserver0000', epoch: 1, state: 'active', since: new Date() } }, { upsert: true })
      forgetAllHomes()
      const who = newcomer()
      const invite = await anInvite(org, admin, { origin: 'node', targetEmail: who.email })
      const before = { ...(await counts()), ...(await traces()) }
      const res = await send(app, 'POST', '/api/auth/register', { ...who, inviteCode: invite.code })
      const body: any = await res.json()
      if (side === 'linked') {
        const unknown = await send(app, 'POST', '/api/auth/register', { ...newcomer(), inviteCode: 'no-such-invite' })
        expect({ status: res.status, body }).toEqual({ status: unknown.status, body: await unknown.json() })
        expect(res.status).toBe(400)
        expect({ ...(await counts()), ...(await traces()) }).toEqual(before)
      } else {
        expect([res.status, body.joinsOn]).toEqual([200, 'server'])
        expect(await counts()).toEqual({ people: before.people + 1, members: before.members, orgs: before.orgs })
      }
      expect(await usesOf(invite)).toBe(0)
    })
  }
})

/** Google's redirect back, for a flow this browser started with `state`. */
function callbackRequest(state: Record<string, unknown>): Request {
  const nonce = randomUUID()
  const encoded = Buffer.from(JSON.stringify({ mode: 'login', nonce, ...state })).toString('base64url')
  return new Request(`http://localhost/api/oauth/callback/google?code=provider-code&state=${encoded}`, {
    headers: { cookie: `__Host-oauth_state=${nonce}` },
  })
}
const google = (email: string): FakeIdentity => ({ providerId: `g-${randomBytes(4).toString('hex')}`, email, name: 'Nova Person' })
const front = (path: string) => `${config.oauth.frontendUrl}${path}`
const pendingCookie = (res: Response) => res.headers.getSetCookie().find(c => c.startsWith('__Host-oauth_pending='))

describe('a first sign-in with a provider', () => {
  for (const side of SIDES) {
    it(`${side}: through an invitation ${side === 'linked' ? 'ends on the login page as for an unknown code; the invitation is not used' : 'makes the person and the membership'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      const invite = await anInvite(org, admin)
      const before = await counts()
      const res = await withFakeGoogle(google(newcomer().email), () => app.handle(callbackRequest({ inviteCode: invite.code })))
      if (side === 'linked') {
        const unknown = await withFakeGoogle(google(newcomer().email), () => app.handle(callbackRequest({ inviteCode: 'no-such-invite' })))
        expect(res.headers.get('location')).toBe(unknown.headers.get('location')!)
        expect(res.headers.get('location')).toStartWith(front('/auth/login?error='))
        expect(await counts()).toEqual(before)
        expect(await usesOf(invite)).toBe(0)
      } else {
        expect(res.headers.get('location')).toBe(front('/auth/oauth-callback'))
        expect(await counts()).toEqual({ ...before, people: before.people + 1, members: before.members + 1 })
        expect(await usesOf(invite)).toBe(1)
      }
    })

    it(`${side}: a sign-up ${side === 'linked' ? 'ends on the login page with create_on_lgrai before any form' : 'goes on to the registration form'}`, async () => {
      await becomeSide(side)
      const app = new Elysia().use(createApiApp())
      const res = await withFakeGoogle(google(newcomer().email), () => app.handle(callbackRequest({ mode: 'register' })))
      if (side === 'linked') {
        expect(res.headers.get('location')).toBe(front('/auth/login?error=create_on_lgrai'))
        expect(pendingCookie(res)).toBeUndefined()
      } else {
        expect(res.headers.get('location')).toBe(front('/auth/register?oauth=1'))
        expect(pendingCookie(res)).toBeDefined()
      }
    })

    it(`${side}: a sign-up's form ${side === 'linked' ? 'is refused with create_on_lgrai; nothing is written' : 'founds the organisation'}`, async () => {
      // A sign-up begun before the server was linked: the form is sent after.
      await becomeSide(side === 'linked' ? 'master' : side)
      const app = new Elysia().use(createApiApp())
      const started = await withFakeGoogle(google(newcomer().email), () => app.handle(callbackRequest({ mode: 'register' })))
      const cookie = pendingCookie(started)!.split(';')[0]
      if (side === 'linked') Object.assign(config.outbox, { tokenFile: tokenFile() })
      const before = await counts()
      const res = await send(app, 'POST', '/api/oauth/pending/register', { orgName: 'Nova Co', orgSlug: `nova-${randomBytes(3).toString('hex')}`, username: 'nova' }, { cookie })
      const body: any = await res.json()
      if (side === 'linked') {
        expect([res.status, body.code]).toEqual([409, 'create_on_lgrai'])
        expect(await counts()).toEqual(before)
      } else {
        expect(res.status).toBe(200)
        expect(await counts()).toEqual({ people: before.people + 1, members: before.members + 1, orgs: before.orgs + 1 })
      }
    })

    it(`${side}: a person this side already holds signs in with their provider as before`, async () => {
      const { org, app } = await anOrg(side)
      const link = google(`kept-${randomBytes(3).toString('hex')}@shop.test`)
      const person = await Identity.create({
        email: link.email, firstName: 'Kept', lastName: 'Person', isActive: true,
        oauthProviders: [{ provider: 'google', providerId: link.providerId, verified: true, linkedAt: new Date() }],
      })
      await createTestUser(org._id, { email: link.email, identityId: person._id } as any)
      const before = await counts()
      const callback = await withFakeGoogle(link, () => app.handle(callbackRequest({})))
      expect(callback.headers.get('location')).toBe(front('/auth/oauth-callback'))
      const handoff = callback.headers.getSetCookie().find(c => c.startsWith('__Host-oauth_handoff='))!
      const redeemed = await send(app, 'POST', '/api/auth/oauth-code/redeem', undefined, { cookie: handoff.split(';')[0] })
      const body: any = await redeemed.json()
      expect([redeemed.status, body.org?.slug]).toEqual([200, org.slug])
      expect(await counts()).toEqual(before)
    })
  }
})

/** A script of `scripts/`, as an operator runs it on this side. */
async function runScript(side: Side, script: string, args: string[]) {
  const REPO = join(import.meta.dir, '..', '..', '..', '..')
  const node = side === 'cloud' ? {} : { LGR_NODE_ROLE: 'master', LGR_NODE_ID: NODE_ID, LGR_NODE_TOKEN_FILE: side === 'linked' ? tokenFile() : '' }
  const proc = Bun.spawn(['bun', join(REPO, 'scripts', script), ...args], {
    cwd: REPO,
    env: { ...process.env, MONGODB_URI: testDbUri(), ...node },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, out: out + err }
}

/** `scripts/seed-user.ts`, as an operator runs it on this side. */
const seedUser = (side: Side, orgSlug: string, who: ReturnType<typeof newcomer>) => runScript(side, 'seed-user.ts', ['--org', orgSlug,
  '--email', who.email, '--username', who.username, '--password', who.password, '--first', who.firstName, '--last', who.lastName,
  '--role', 'member', '--execute'])

describe('an operator script that adds a person (identityForOperatorJoin)', () => {
  for (const side of SIDES) {
    it(`${side}: a new person ${side === 'linked' ? 'is refused with create_on_lgrai; a person it holds still joins' : 'is made'}`, async () => {
      const { org } = await anOrg(side)
      const before = await counts()
      const fields = { email: newcomer().email, password: 'hash', firstName: 'Nova', lastName: 'Person', isActive: true }
      const err = await captureRejection(identityForOperatorJoin(fields, org._id))
      if (side === 'linked') {
        expect(err).toBeInstanceOf(IdentityError)
        expect(err.code).toBe('create_on_lgrai')
        expect(await counts()).toEqual(before)
        const held = await Identity.create({ email: `held-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Held', lastName: 'Person' })
        const joined = await identityForOperatorJoin({ ...fields, email: held.email }, org._id)
        expect([String(joined?.identity._id), joined?.created]).toEqual([String(held._id), false])
      } else {
        expect(err).toBeNull()
        expect(await counts()).toEqual({ ...before, people: before.people + 1 })
      }
    })

    it(`${side}: scripts/seed-user.ts ${side === 'linked' ? 'stops with the refusal before it writes anything' : 'adds the member'}`, async () => {
      const { org } = await anOrg(side)
      const who = newcomer()
      const before = { ...(await counts()), roles: await Role.countDocuments().exec() }
      const run = await seedUser(side, org.slug as string, who)
      if (side === 'linked') {
        expect(run.code).toBe(2)
        expect(run.out).toContain('create_on_lgrai')
        expect(run.out).toContain(new IdentityError('create_on_lgrai').message)
        expect({ ...(await counts()), roles: await Role.countDocuments().exec() }).toEqual(before)
      } else {
        expect({ code: run.code, out: run.code === 0 ? '' : run.out }).toEqual({ code: 0, out: '' })
        expect(await counts()).toEqual({ people: before.people + 1, members: before.members + 1, orgs: before.orgs })
      }
    }, 60_000)
  }
})

const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
const bearer = async (member: any, person?: any) => ({ authorization: `Bearer ${await (await jwt()).sign({ ...(await sessionFor(member, person)), exp: Math.floor(Date.now() / 1000) + 3600 })}` })
/** The operator code counter of the org, and the audit entries of a creation of a member. */
const operatorCounter = async (org: any) => ((await Sequence.findOne({ orgId: org._id, prefix: 'OPERATOR', year: 0 }).lean().exec()) as any)?.lastNumber ?? null
const creations = () => AuditLog.countDocuments({ action: 'create', entityType: 'user' }).exec()

describe('"Add user" (POST /api/org/:orgId/user)', () => {
  for (const side of SIDES) {
    it(`${side}: ${side === 'linked' ? 'answers 409 invite_only with the cloud\'s address; nothing is written and no operator code is taken' : 'adds the member'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      const headers = await bearer(admin)
      const before = { ...(await counts()), counter: await operatorCounter(org), creations: await creations() }
      const res = await send(app, 'POST', `/api/org/${org._id}/user`, newcomer(), headers)
      const body: any = await res.json()
      if (side === 'linked') {
        expect([res.status, body.code, body.manageOn]).toEqual([409, 'invite_only', 'https://lgrai.test'])
        expect(body).toEqual({ code: 'invite_only', message: new IdentityError('invite_only').message, manageOn: 'https://lgrai.test' })
        expect({ ...(await counts()), counter: await operatorCounter(org), creations: await creations() }).toEqual(before)
      } else {
        expect(res.status).toBe(200)
        expect(await counts()).toEqual({ people: before.people + 1, members: before.members + 1, orgs: before.orgs })
        expect(await operatorCounter(org)).not.toBe(before.counter)
      }
    })
  }

  it('linked: a member who exists is still changed and deactivated there (the membership is the server\'s)', async () => {
    const { org, admin, app } = await anOrg('linked')
    const headers = await bearer(admin)
    const clerk = await createTestUser(org._id, { role: 'member' } as any)
    const changed = await send(app, 'PUT', `/api/org/${org._id}/user/${clerk._id}`, { position: 'Cashier' }, headers)
    expect(changed.status).toBe(200)
    expect(((await User.findById(clerk._id).lean().exec()) as any).position).toBe('Cashier')
    const ended = await send(app, 'DELETE', `/api/org/${org._id}/user/${clerk._id}`, undefined, headers)
    expect(ended.status).toBe(200)
    expect(((await User.findById(clerk._id).lean().exec()) as any).isActive).toBe(false)
  })
})

/**
 * The administrator's pages (Users, Invitations) learn from the lists themselves that people come through the
 * cloud: an empty list says nothing. `viaCloud: true` on a linked server; absent on the other two sides.
 */
describe('the lists say that people come through the cloud (viaCloud)', () => {
  const viaCloudOf = async (res: Response) => {
    const body = await res.json() as Record<string, unknown>
    return { status: res.status, viaCloud: 'viaCloud' in body ? body.viaCloud : 'absent' }
  }
  for (const side of SIDES) {
    const expected = { status: 200, viaCloud: side === 'linked' ? true : 'absent' }
    it(`${side}: the invitations (GET /api/org/:orgId/invite) ${side === 'linked' ? 'say viaCloud: true' : 'carry no viaCloud'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      expect(await viaCloudOf(await send(app, 'GET', `/api/org/${org._id}/invite`, undefined, await bearer(admin)))).toEqual(expected)
    })
    it(`${side}: the users (GET /api/org/:orgId/user) ${side === 'linked' ? 'say viaCloud: true' : 'carry no viaCloud'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      expect(await viaCloudOf(await send(app, 'GET', `/api/org/${org._id}/user`, undefined, await bearer(admin)))).toEqual(expected)
    })
  }
})

/**
 * A person this side holds, who signs in with a provider and is a member of another org here (the accept is Bearer only).
 * Their provider proved their address (#1411 mend 4: `/auth/orgs` lists a pinned invitation's code only to a proven one).
 */
async function aPerson(side: Side) {
  const home = await createTestOrg({ slug: `home-${randomBytes(3).toString('hex')}` } as any)
  await becomeSide(side, [String(home._id)])
  const link = google(`joiner-${randomBytes(3).toString('hex')}@shop.test`)
  const person = await Identity.create({
    email: link.email, firstName: 'Joiner', lastName: 'Person', isActive: true, emailVerified: true,
    oauthProviders: [{ provider: 'google', providerId: link.providerId, verified: true, linkedAt: new Date() }],
  })
  const member = await createTestUser(home._id, { email: link.email, identityId: person._id } as any)
  return { person, link, headers: await bearer(member, person) }
}
const memberOf = (org: any, person: any) => User.exists({ orgId: org._id, identityId: person._id }).exec()

describe('an invitation row of this server (accepted on the cloud; on a linked server it admits nobody)', () => {
  for (const side of SIDES) {
    it(`${side}: accepting it ${side === 'linked' ? 'answers 409 accept_on_cloud with the cloud\'s address for any code; nothing is written' : 'joins the organisation'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      const invite = await anInvite(org, admin)
      const { person, headers } = await aPerson(side)
      const before = { ...(await counts()), ...(await traces()) }
      const res = await send(app, 'POST', `/api/invite/${invite.code}/accept`, undefined, headers)
      const body: any = await res.json()
      if (side === 'linked') {
        expect([res.status, body.code, body.manageOn]).toEqual([409, 'accept_on_cloud', 'https://lgrai.test'])
        expect(body).toEqual({ code: 'accept_on_cloud', message: new IdentityError('accept_on_cloud').message, manageOn: 'https://lgrai.test' })
        // For any code, before it is looked up: an unknown one answers the same.
        const unknown = await send(app, 'POST', '/api/invite/no-such-invite/accept', undefined, headers)
        expect({ status: unknown.status, body: await unknown.json() }).toEqual({ status: 409, body })
        expect({ ...(await counts()), ...(await traces()) }).toEqual(before)
        expect([await usesOf(invite), await memberOf(org, person)]).toEqual([0, null])
      } else {
        expect(res.status).toBe(200)
        expect(await counts()).toEqual({ people: before.people, members: before.members + 1, orgs: before.orgs })
        expect(await usesOf(invite)).toBe(1)
        expect(await memberOf(org, person)).toBeTruthy()
      }
    })

    it(`${side}: its page (GET /api/invite/:code) ${side === 'linked' ? 'answers as for an unknown code' : 'shows it'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      const invite = await anInvite(org, admin)
      const res = await send(app, 'GET', `/api/invite/${invite.code}`)
      const body: any = await res.json()
      if (side === 'linked') {
        const unknown = await send(app, 'GET', '/api/invite/no-such-invite')
        expect({ status: res.status, body }).toEqual({ status: unknown.status, body: await unknown.json() })
        expect(res.status).toBe(404)
      } else {
        expect([res.status, body.code, body.isValid]).toEqual([200, invite.code, true])
      }
    })

    it(`${side}: a person this side holds, signing in with a provider through it, ${side === 'linked' ? 'ends on the login page as for an unknown code and joins nothing' : 'joins the organisation'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      const invite = await anInvite(org, admin)
      const { person, link } = await aPerson(side)
      const before = await counts()
      const res = await withFakeGoogle(link, () => app.handle(callbackRequest({ inviteCode: invite.code })))
      if (side === 'linked') {
        const unknown = await withFakeGoogle(link, () => app.handle(callbackRequest({ inviteCode: 'no-such-invite' })))
        expect(res.headers.get('location')).toBe(unknown.headers.get('location')!)
        expect(res.headers.get('location')).toStartWith(front('/auth/login?error='))
        expect(await counts()).toEqual(before)
        expect([await usesOf(invite), await memberOf(org, person)]).toEqual([0, null])
      } else {
        expect(res.headers.get('location')).toBe(front('/auth/oauth-callback'))
        expect(await counts()).toEqual({ ...before, members: before.members + 1 })
        expect(await usesOf(invite)).toBe(1)
        expect(await memberOf(org, person)).toBeTruthy()
      }
    })

    it(`${side}: the organisation picker (GET /api/auth/orgs) ${side === 'linked' ? 'lists no invitation of this server' : 'lists it, with its code'}`, async () => {
      const { org, admin, app } = await anOrg(side)
      const { person, headers } = await aPerson(side)
      const invite = await anInvite(org, admin, { targetEmail: person.email })
      const res = await send(app, 'GET', '/api/auth/orgs', undefined, headers)
      const body: any = await res.json()
      expect(res.status).toBe(200)
      expect(body.orgs.map((o: any) => o.slug)).toEqual([expect.stringMatching(/^home-/)])
      expect(body.invitations.map((i: any) => [i.code, i.slug])).toEqual(side === 'linked' ? [] : [[invite.code, org.slug]])
    })
  }
})

/** What founding an organisation writes: the org, its admin's membership, its roles, its app rows and its home. */
const founded = async () => ({
  ...(await counts()),
  roles: await Role.countDocuments().exec(),
  apps: await OrgApp.countDocuments().exec(),
  homes: await OrgHome.countDocuments().exec(),
})

describe('founding an organisation', () => {
  for (const side of SIDES) {
    it(`${side}: POST /api/auth/orgs ${side === 'linked' ? 'is refused with found_on_lgrai before anything is written' : 'founds it with the person as its admin'}`, async () => {
      const { person, headers } = await aPerson(side)
      const app = new Elysia().use(createApiApp())
      const slug = `nova-${randomBytes(3).toString('hex')}`
      const before = await founded()
      const res = await send(app, 'POST', '/api/auth/orgs', { name: 'Nova Co', slug }, headers)
      const body: any = await res.json()
      if (side === 'linked') {
        expect([res.status, body.code]).toEqual([409, 'found_on_lgrai'])
        expect(body).toEqual({ code: 'found_on_lgrai', message: new IdentityError('found_on_lgrai').message })
        expect(await founded()).toEqual(before)
        expect(await Org.exists({ slug }).exec()).toBeNull()
      } else {
        expect(res.status).toBe(200)
        const after = await founded()
        expect([after.orgs, after.members]).toEqual([before.orgs + 1, before.members + 1])
        expect(after.roles).toBeGreaterThan(before.roles)
        const org: any = await Org.findOne({ slug }).lean().exec()
        expect(await memberOf(org, person)).toBeTruthy()
      }
    })

    it(`${side}: an operator script that would found one asks first, and ${side === 'linked' ? 'is refused with found_on_lgrai' : 'may'}`, async () => {
      await becomeSide(side)
      const { foundingRefusal } = await import('services/biz/identity/identity.service')
      const refusal = foundingRefusal()
      if (side === 'linked') {
        expect(refusal).toBeInstanceOf(IdentityError)
        expect([refusal?.status, refusal?.code]).toEqual([409, 'found_on_lgrai'])
      } else {
        expect(refusal).toBeNull()
      }
    })
  }

  it('scripts/import-regal-pz.ts asks before it founds a missing org, and nothing is written before it asks', async () => {
    // The script reads a private workbook before it connects, so it cannot run here: its order is read instead.
    const { readFileSync } = await import('fs')
    const source = readFileSync(join(import.meta.dir, '..', '..', '..', '..', 'scripts', 'import-regal-pz.ts'), 'utf8')
    const bootstrap = source.slice(source.indexOf('async function bootstrapOrg('))
    const asked = bootstrap.indexOf('foundingRefusal()')
    expect(asked).toBeGreaterThan(0)
    expect(asked).toBeLessThan(bootstrap.indexOf('Org.create('))
    expect(bootstrap.slice(0, asked)).not.toMatch(/\.(create|insertMany|updateOne|updateMany|findOneAndUpdate|save|deleteMany|bulkWrite)\(/)
  })
})

/** The identity migration as its one caller, `scripts/migrate-identities.ts --execute`, runs it: load, plan, execute. */
async function migrateIdentities(runId: string) {
  const input = await loadMigrationInput()
  const plan = planIdentityMigration(input.users, { existingIdentityEmails: input.existingIdentityEmails, existingLinks: input.existingLinks })
  return executeIdentityMigration(plan, runId)
}
/** Every membership as stored, to prove that a run left them exactly as they were. */
const memberships = () => User.find({}).sort({ _id: 1 }).lean().exec()
const withoutPerson = () => User.countDocuments({ identityId: { $exists: false } }).exec()
/** An org on this side with two memberships that have no person: its admin, and a member made before people existed. */
async function membersWithoutPerson(side: Side) {
  const { org } = await anOrg(side)
  await createTestUser(org._id, { role: 'member', email: `loner-${randomBytes(3).toString('hex')}@shop.test` } as any)
  return withoutPerson()
}

describe('the identity migration', () => {
  for (const side of SIDES) {
    it(`${side}: ${side === 'linked' ? 'makes nobody: each membership without a person stays as it is and is counted; a second run changes nothing' : 'gives each membership without a person one; a second run changes nothing'}`, async () => {
      const left = await membersWithoutPerson(side)
      const before = { ...(await counts()), memberships: await memberships() }
      const first = await migrateIdentities('run-1')
      if (side === 'linked') {
        expect(first).toEqual({ runId: 'run-1', created: 0, linked: 0, skippedUsers: 0, leftWithoutPerson: left, failed: [] })
        expect({ ...(await counts()), memberships: await memberships() }).toEqual(before)
        expect(await migrateIdentities('run-2')).toEqual({ ...first, runId: 'run-2' })
        expect({ ...(await counts()), memberships: await memberships() }).toEqual(before)
      } else {
        expect({ created: first.created, linked: first.linked, left: first.leftWithoutPerson, failed: first.failed }).toEqual({ created: left, linked: left, left: 0, failed: [] })
        expect(await withoutPerson()).toBe(0)
        const after = { ...(await counts()), memberships: await memberships() }
        expect(after.people).toBe(before.people + left)
        const second = await migrateIdentities('run-2')
        expect([second.created, second.linked, second.leftWithoutPerson]).toEqual([0, 0, 0])
        expect({ ...(await counts()), memberships: await memberships() }).toEqual(after)
      }
    })
  }

  it('linked: its one caller, scripts/migrate-identities.ts --execute, stops at its home guard before it and writes nothing, twice', async () => {
    // On any master the script's guard (`assertAllOrgsHome`) refuses before the migration runs: a master's home scope
    // is always a filter. The function's own rule above holds should it ever be reached there.
    await membersWithoutPerson('linked')
    const before = { ...(await counts()), memberships: await memberships() }
    for (const run of [1, 2]) {
      const res = await runScript('linked', 'migrate-identities.ts', ['--execute'])
      const said = res.out.includes('The identity migration runs only while every org is homed on this node') && res.out.includes('Nothing was written.')
      expect({ run, code: res.code, said, out: said ? '' : res.out }).toEqual({ run, code: 2, said: true, out: '' })
      expect({ ...(await counts()), memberships: await memberships() }).toEqual(before)
    }
  }, 60_000)
})

describe('the words of the refusals', () => {
  it('stand in the four languages, where the login page, the Users page and the invitation page look them up', async () => {
    const { readFileSync } = await import('fs')
    for (const locale of ['en', 'bg', 'de', 'mk']) {
      const texts = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales', `${locale}.json`), 'utf8'))
      for (const code of ['create_on_lgrai', 'invite_only', 'accept_on_cloud', 'found_on_lgrai']) expect({ locale, code, text: typeof texts.identity.errors[code] }).toEqual({ locale, code, text: 'string' })
    }
  })
})
