import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { createApiApp } from '../../../api/src/api.js'
import { AuthToken, Identity, LocalCredential, NodeState, OnpremCredential, OrgHome, ServerNode, User } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { login, sessionFor } from 'services/biz/auth.service'
import { ephemeralSigningKey, signJws } from 'services/biz/crypto/ed-jws'
import { generateSealKey, openSealed, sealTo } from 'services/biz/crypto/node-seal'
import { masterSealKey } from 'services/biz/node/node-seal-key'
import {
  CLOUD_SEAL_TYPE, cloudSealKey, cloudSealOf, cloudSealStatement, credentialAad, credentialFeedPass, credentialUpPass, receiveCredentials, removeOnpremCredential,
  setOnpremCredential, upAad,
} from 'services/biz/identity/onprem-credentials.service'
import { applyIdentityChanges } from 'services/biz/identity/identity-feed.service'
import { hasPin, pinCloudOf, pinSignIn, forgetDesktopStreaks, removePin, setPin } from 'services/biz/identity/local-credentials.service'
import { asRun } from 'services/scheduler/run-signal'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * Local credentials for an org's on-prem server, set on lgrai.app (FR-20.40, plan step P2-4c).
 *
 * A person sets a local password, and at a till a PIN, on their lgrai.app account. Global keeps an
 * argon2id verifier, refuses a local password equal to the global one, and delivers each verifier
 * to the org's master sealed to the master's seal key, which only the node key can vouch for. The
 * master opens them into `local_credentials`, where its sign-ins find them, and a password change on
 * lgrai.app ends them there.
 *
 * B39 (#1108): a PIN set at a linked server goes UP, sealed to lgrai.app's seal key (which lgrai.app's identity key
 * vouches for), with the link up and cut and against a cloud without the route; lgrai.app keeps it as its account page
 * does, and a replacement server receives it. A local password never goes up, and lgrai.app refuses one.
 * #1444: a person with no password proves an on-prem credential with a code mailed to their proven address.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const GLOBAL_PW = 'global-password-0123'
const LOCAL_PW = 'local-password-4567'
const PIN = '583014'
const SERVER_PIN = '730159'
const saved = { role: config.node.role, id: config.node.id }

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  forgetDesktopStreaks()
  await clearCollections()
})

const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
const call = (app: any, method: string, path: string, token?: string, body?: unknown) => app.handle(new Request(`http://localhost${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
}))

/** A person with a password of their own, a till operator in an org that has a server, and their session. */
async function aShopWithAServer() {
  const org = await createTestOrg({ slug: `shop-${randomBytes(3).toString('hex')}` } as any)
  const identity: any = await Identity.create({
    email: `ana-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop',
    password: await Bun.password.hash(GLOBAL_PW), passwordSetBy: 'self',
  })
  const member: any = await createTestUser(org._id, { role: 'admin', identityId: identity._id, email: identity.email, operatorCode: '0007' } as any)
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(member._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL), code } as any, [ENROLL])
  const token = async (claims?: Record<string, unknown>) =>
    (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN, claims }), [TOKEN])).token
  const session = await (await jwt()).sign({ ...(await sessionFor(member, identity)), exp: Math.floor(Date.now() / 1000) + 3600 })
  return { org, orgId: String(org._id), identity, member, nodeId: stub.nodeId, token, session, app: new Elysia().use(createApiApp()) }
}

describe('the seal key', () => {
  it('reaches global only inside a token assertion the node key signed', async () => {
    const s = await aShopWithAServer()
    await s.token()
    expect(((await ServerNode.findById(s.nodeId).lean()) as any).sealKey).toBeUndefined()

    const key = generateSealKey()
    await s.token({ seal: key.publicKey })
    const node: any = await ServerNode.findById(s.nodeId).lean()
    expect(node.sealKey).toBe(key.publicKey)
    expect(node.sealKeyAt).toBeInstanceOf(Date)

    // A token without the claim keeps it; a claim that is no key is ignored.
    await s.token()
    await s.token({ seal: Buffer.alloc(32).toString('base64url') })
    await s.token({ seal: 'not-a-key' })
    expect(((await ServerNode.findById(s.nodeId).lean()) as any).sealKey).toBe(key.publicKey)
  })
})

describe('the person sets them on lgrai.app', () => {
  it('lists the orgs with a server and keeps only a verifier, never the global password', async () => {
    const s = await aShopWithAServer()
    const list = async () => (await (await call(s.app, 'GET', '/api/auth/onprem', s.session)).json()).orgs
    const put = (kind: string, body: unknown, token = s.session) => call(s.app, 'PUT', `/api/auth/onprem/${s.orgId}/${kind}`, token, body)

    const [row] = await list()
    expect(row).toMatchObject({ orgId: s.orgId, operatorCode: true, password: null, pin: null })
    expect(row.servers).toEqual([{ id: s.nodeId, name: 'Kasa server', ready: false }])
    expect((await call(s.app, 'GET', '/api/auth/onprem')).status).toBe(401)

    expect((await put('password', { secret: LOCAL_PW, currentPassword: 'wrong-password-000' })).status).toBe(403)
    const same = await put('password', { secret: GLOBAL_PW, currentPassword: GLOBAL_PW })
    expect([same.status, (await same.json()).code]).toEqual([422, 'same_as_global'])
    expect((await put('password', { secret: 'short', currentPassword: GLOBAL_PW })).status).toBe(422)
    expect((await put('password', { secret: LOCAL_PW, currentPassword: GLOBAL_PW })).status).toBe(200)
    const weak = await put('pin', { secret: '123456', currentPassword: GLOBAL_PW })
    expect([weak.status, (await weak.json()).code]).toEqual([422, 'pin_rule'])
    expect((await put('pin', { secret: PIN, currentPassword: GLOBAL_PW })).status).toBe(200)
    expect((await put('kind', { secret: PIN, currentPassword: GLOBAL_PW })).status).toBe(404)

    const after = (await list())[0]
    expect(after.password).toMatchObject({ live: true })
    expect(after.pin).toMatchObject({ live: true })
    const stored: any[] = await OnpremCredential.find({ identityId: s.identity._id }).select('+verifier').lean()
    expect(stored).toHaveLength(2)
    for (const c of stored) expect(c.verifier).toStartWith('$argon2id$')
    expect(await Bun.password.verify(LOCAL_PW, stored.find(c => c.kind === 'password').verifier)).toBe(true)

    // Removed: a tombstone, so the master hears of it.
    expect((await (await call(s.app, 'DELETE', `/api/auth/onprem/${s.orgId}/pin`, s.session)).json()).removed).toBe(true)
    expect((await list())[0].pin).toBeNull()
    const tomb: any = await OnpremCredential.findOne({ identityId: s.identity._id, kind: 'pin' }).select('+verifier').lean()
    expect(tomb.removedAt).toBeInstanceOf(Date)
    expect(tomb.verifier).toBeUndefined()

    // A password change ends them on lgrai.app too.
    await Identity.updateOne({ _id: s.identity._id }, { $inc: { tokenVersion: 1 } })
    expect((await list())[0].password).toMatchObject({ live: false })
  })

  it('refuses an org with no server, a PIN without an operator code, and a password someone else set', async () => {
    const s = await aShopWithAServer()
    const other = await createTestOrg()
    await createTestUser(other._id, { identityId: s.identity._id, email: s.identity.email } as any)
    const noServer = await call(s.app, 'PUT', `/api/auth/onprem/${other._id}/password`, s.session, { secret: LOCAL_PW, currentPassword: GLOBAL_PW })
    expect([noServer.status, (await noServer.json()).code]).toEqual([409, 'no_server'])
    expect((await (await call(s.app, 'GET', '/api/auth/onprem', s.session)).json()).orgs.map((o: any) => o.orgId)).toEqual([s.orgId])

    const { User } = await import('db/models')
    await User.updateOne({ _id: s.member._id }, { $unset: { operatorCode: 1 } })
    const noCode = await call(s.app, 'PUT', `/api/auth/onprem/${s.orgId}/pin`, s.session, { secret: PIN, currentPassword: GLOBAL_PW })
    expect([noCode.status, (await noCode.json()).code]).toEqual([422, 'no_operator_code'])

    await Identity.updateOne({ _id: s.identity._id }, { $set: { passwordSetBy: 'admin' } })
    const notOwn = await call(s.app, 'PUT', `/api/auth/onprem/${s.orgId}/password`, s.session, { secret: LOCAL_PW, currentPassword: GLOBAL_PW })
    expect([notOwn.status, (await notOwn.json()).code]).toEqual([403, 'own_password_required'])

    ;(config.node as any).role = 'master'
    expect((await call(s.app, 'GET', '/api/auth/onprem', s.session)).status).toBe(404)
  })
})

describe('the credential feed', () => {
  it('waits for the seal key, then seals each credential to that server alone', async () => {
    const s = await aShopWithAServer()
    await call(s.app, 'PUT', `/api/auth/onprem/${s.orgId}/password`, s.session, { secret: LOCAL_PW, currentPassword: GLOBAL_PW })
    const token = await s.token()
    expect((await call(s.app, 'GET', '/api/node/v1/credential-changes')).status).toBe(401)
    const waiting = await call(s.app, 'GET', '/api/node/v1/credential-changes', token)
    expect([waiting.status, (await waiting.json()).code]).toEqual([409, 'no_seal_key'])

    const key = generateSealKey()
    const sealedToken = await s.token({ seal: key.publicKey })
    const res = await call(s.app, 'GET', '/api/node/v1/credential-changes', sealedToken)
    const text = await res.text()
    for (const shape of ['$argon2', '$2a$', '$2b$', LOCAL_PW]) expect(text).not.toContain(shape)
    const body = JSON.parse(text)
    expect(body.sealKey).toBe(key.publicKey)
    expect(body.items).toHaveLength(1)
    const [item] = body.items
    expect(item).toMatchObject({ iid: String(s.identity._id), org: s.orgId, kind: 'password', tv: 0 })

    const opened = JSON.parse(openSealed(key.privateKey, item.sealed, credentialAad(s.nodeId, item))!)
    expect(await Bun.password.verify(LOCAL_PW, opened.verifier)).toBe(true)
    // Bound to its item and its server: moved, altered or opened elsewhere it does not open.
    expect(openSealed(key.privateKey, item.sealed, credentialAad(s.nodeId, { ...item, tv: 1 }))).toBeNull()
    expect(openSealed(key.privateKey, item.sealed, credentialAad('master-aaaaaaaaaaaaaaaa', item))).toBeNull()
    expect(openSealed(generateSealKey().privateKey, item.sealed, credentialAad(s.nodeId, item))).toBeNull()

    // Nothing new past the cursor; a password change makes it travel as nothing, on a full pass.
    expect((await (await call(s.app, 'GET', `/api/node/v1/credential-changes?after=${encodeURIComponent(body.cursor)}`, sealedToken)).json()).items).toEqual([])
    await Identity.updateOne({ _id: s.identity._id }, { $inc: { tokenVersion: 1 } })
    const full = await (await call(s.app, 'GET', '/api/node/v1/credential-changes', sealedToken)).json()
    expect(full.items[0].sealed).toBeNull()

    // A cloned disk holds the seal key too: a server in clone alarm is delivered nothing.
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'interactive', bootNonces: ['a', 'b'] } } })
    const clone = await call(s.app, 'GET', '/api/node/v1/credential-changes', sealedToken)
    expect([clone.status, (await clone.json()).code]).toEqual([409, 'clone_alarm'])
  })
})

describe('a master', () => {
  /** lgrai.app in this same process: its answer runs as global. */
  const viaGlobal = (app: any) => (async (url: any, init: any) => {
    const u = new URL(String(url))
    ;(config.node as any).role = 'global'
    try {
      return await app.handle(new Request(`http://localhost${u.pathname}${u.search}`, { headers: init?.headers }))
    } finally {
      ;(config.node as any).role = 'master'
    }
  }) as any

  async function aLinkedMaster() {
    const s = await aShopWithAServer()
    for (const [kind, secret] of [['password', LOCAL_PW], ['pin', PIN]]) {
      expect((await call(s.app, 'PUT', `/api/auth/onprem/${s.orgId}/${kind}`, s.session, { secret, currentPassword: GLOBAL_PW })).status).toBe(200)
    }
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = s.nodeId
    await homeNewOrg(s.orgId)
    // The master's seal key, which its supervisor signs into the next token assertion.
    const key = (await masterSealKey())!
    const token = { server: 'https://lgrai.test', token: await s.token({ seal: key.publicKey }) }
    const pass = () => credentialFeedPass(token, new Date(), viaGlobal(s.app))
    const signIn = (password: string, localAllowed?: boolean) =>
      captureRejection(login({ orgSlug: s.org.slug, username: s.member.username, password, localAllowed }))
    return { ...s, key, pass, signIn }
  }

  it('opens them, and its PIN and local password sign-ins take them; the global password stops there', async () => {
    const m = await aLinkedMaster()
    expect(await m.pass()).toBe(2)
    const held: any[] = await LocalCredential.find({ identityId: m.identity._id }).lean()
    expect(held.map(c => [c.kind, c.source, String(c.forOrgId)]).sort()).toEqual([['password', 'lgrai', m.orgId], ['pin', 'lgrai', m.orgId]])

    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: PIN })).identity.email).toBe(m.identity.email)
    expect(await m.signIn(LOCAL_PW)).toBeNull()
    // The local password stands in for the copy of the global one: once there is one, that does not sign in.
    expect((await m.signIn(GLOBAL_PW))?.code).toBe('invalid_credentials')
    // Through the tunnel a local credential does not sign in (FR-20.40).
    expect((await m.signIn(LOCAL_PW, false))?.code).toBe('invalid_credentials')
    expect(await m.signIn(GLOBAL_PW, false)).toBeNull()
    // Changing the PIN here takes the password that signs in here: the local one.
    expect((await captureRejection(setPin(String(m.identity._id), GLOBAL_PW, '736251')))?.code).toBe('wrong_password')
    expect(await captureRejection(setPin(String(m.identity._id), LOCAL_PW, '736251'))).toBeNull()
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: '736251' })).identity.email).toBe(m.identity.email)
    expect(((await LocalCredential.findOne({ identityId: m.identity._id, kind: 'pin' }).lean()) as any).source).toBeUndefined()

    // The daily full pass delivers the same again, and changes nothing: the PIN set here is newer
    // and stays, and the password's failure streak survives it.
    await LocalCredential.updateOne({ identityId: m.identity._id, kind: 'password' }, { $set: { failures: 2 } })
    await NodeState.updateOne({ _id: 'credential-feed' }, { $set: { 'value.fullAt': null } })
    expect(await m.pass()).toBe(0)
    expect(((await LocalCredential.findOne({ identityId: m.identity._id, kind: 'password' }).lean()) as any).failures).toBe(2)
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: '736251' })).identity.email).toBe(m.identity.email)
  })

  it('a password change on lgrai.app ends them here; a removal and a lost tombstone take them away', async () => {
    const m = await aLinkedMaster()
    await m.pass()
    // The identity feed brings the new tokenVersion: the local credentials it ends go.
    expect(await applyIdentityChanges([{ iid: String(m.identity._id), email: m.identity.email, firstName: 'Ana', lastName: 'Shop', tv: 1, active: true }])).toBe(1)
    expect(await LocalCredential.countDocuments({ identityId: m.identity._id })).toBe(0)
    const ended = await captureRejection(pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: PIN }))
    expect(ended?.code).toBe('pin_not_set')

    // Set again after the change: delivered again.
    ;(config.node as any).role = 'global'
    const session = await (await jwt()).sign({ ...(await sessionFor(m.member, (await Identity.findById(m.identity._id))!)), exp: Math.floor(Date.now() / 1000) + 3600 })
    expect((await call(m.app, 'PUT', `/api/auth/onprem/${m.orgId}/pin`, session, { secret: PIN, currentPassword: GLOBAL_PW })).status).toBe(200)
    ;(config.node as any).role = 'master'
    expect(await m.pass()).toBe(1)
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: PIN })).user.operatorCode).toBe('0007')

    // Removed on lgrai.app: the tombstone takes it away here.
    ;(config.node as any).role = 'global'
    expect((await (await call(m.app, 'DELETE', `/api/auth/onprem/${m.orgId}/pin`, session)).json()).removed).toBe(true)
    ;(config.node as any).role = 'master'
    expect(await m.pass()).toBe(1)
    expect(await LocalCredential.countDocuments({ identityId: m.identity._id, kind: 'pin' })).toBe(0)

    // A delivered credential lgrai.app no longer has at all (its tombstone expired) goes on the full pass.
    await LocalCredential.create({ identityId: m.identity._id, kind: 'password', verifier: '$argon2id$v=19$m=1,t=1,p=1$x$y', tvAtSet: 1, source: 'lgrai', forOrgId: '0123456789abcdef01234567' })
    await NodeState.updateOne({ _id: 'credential-feed' }, { $set: { 'value.fullAt': null } })
    await m.pass()
    expect(await LocalCredential.countDocuments({ identityId: m.identity._id, source: 'lgrai' })).toBe(0)
  })

  it('waits while lgrai.app seals to a key it no longer has', async () => {
    const m = await aLinkedMaster()
    // lgrai.app holds another key for this server (the master's own was lost and made again).
    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { sealKey: generateSealKey().publicKey } })
    expect(await m.pass()).toBe(0)
    expect(await LocalCredential.countDocuments({ identityId: m.identity._id })).toBe(0)
    // The supervisor's next token signs the master's key in again, and everything arrives.
    await m.token({ seal: m.key.publicKey })
    expect(await m.pass()).toBe(2)
  })
})

describe('B39: a PIN set at a linked server goes up to lgrai.app (FR-20.40)', () => {
  const savedLink = { tokenFile: config.outbox.tokenFile }
  let tmp = ''
  afterEach(() => {
    Object.assign(config.outbox, { tokenFile: savedLink.tokenFile })
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = ''
  })

  /** lgrai.app in this same process, as global, every request recorded as it went; `answer` stands in for it on a path. */
  const cloudIn = (app: any, sent: string[], answer?: (path: string) => Response | null) => (async (url: any, init: any) => {
    const u = new URL(String(url))
    sent.push(`${init?.method ?? 'GET'} ${u.pathname} ${init?.body ?? ''}`)
    const stood = answer?.(u.pathname)
    if (stood) return stood
    const role = config.node.role
    ;(config.node as any).role = 'global'
    try {
      return await app.handle(new Request(`http://localhost${u.pathname}${u.search}`, { method: init?.method, headers: init?.headers, body: init?.body }))
    } finally {
      ;(config.node as any).role = role
    }
  }) as any
  const asGlobal = async <T>(f: () => Promise<T> | T): Promise<T> => {
    const role = config.node.role
    ;(config.node as any).role = 'global'
    try {
      return await f()
    } finally {
      ;(config.node as any).role = role
    }
  }
  const postedItems = (line: string) => JSON.parse(line.slice(line.indexOf('{'))).items as any[]

  /** A server linked to lgrai.app, home of the shop, whose operator set their PIN there, signed in with their password. */
  async function aLinkedServerWithAPin(withPin = true) {
    const s = await aShopWithAServer()
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = s.nodeId
    await homeNewOrg(s.orgId)
    tmp = mkdtempSync(join(tmpdir(), 'lgr-b39-'))
    const file = join(tmp, 'node-token.json')
    writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'held', expiresAt: 0 }))
    Object.assign(config.outbox, { tokenFile: file })
    const key = (await masterSealKey())!
    const token = { server: 'https://lgrai.test', token: await s.token({ seal: key.publicKey }) }
    const sent: string[] = []
    const up = (fetchImpl = cloudIn(s.app, sent)) => credentialUpPass(token, new Date(), fetchImpl)
    /** Mend 2: the round, by a server clock of its own. */
    const upBy = (clock: Date) => credentialUpPass(token, clock, cloudIn(s.app, sent))
    const down = () => credentialFeedPass(token, new Date(), cloudIn(s.app, []))
    const iid = String(s.identity._id)
    if (withPin) await setPin(iid, GLOBAL_PW, SERVER_PIN)
    return { ...s, iid, key, token, sent, up, upBy, down }
  }

  it('goes up sealed to lgrai.app, never as the PIN or a verifier in the clear; lgrai.app keeps it as its account page does', async () => {
    const m = await aLinkedServerWithAPin()
    expect(await pinCloudOf(m.iid)).toBe('pending')
    expect(await m.up()).toBe('sent')
    expect(m.sent.map(l => l.split(' ').slice(0, 2).join(' '))).toEqual(['GET /api/node/v1/credential-seal', 'POST /api/node/v1/credentials'])
    // Criterion 23, for what goes up: no hash shape and no PIN on the wire.
    const wire = m.sent.join('\n')
    for (const shape of ['$argon2', '$2a$', '$2b$', SERVER_PIN]) expect(wire).not.toContain(shape)
    const [item, ...more] = postedItems(m.sent[1])
    expect(more).toEqual([])
    expect(item).toMatchObject({ iid: m.iid, org: m.orgId, kind: 'pin', tv: 0 })

    // Sealed to lgrai.app's key and bound to this server and its item: only lgrai.app opens it, and only as sent.
    const cloud = cloudSealKey()!
    expect(JSON.parse(openSealed(cloud.privateKey, item.sealed, upAad(m.nodeId, item))!).verifier).toStartWith('$argon2id$')
    expect(openSealed(cloud.privateKey, item.sealed, upAad('master-aaaaaaaaaaaaaaaa', item))).toBeNull()
    expect(openSealed(cloud.privateKey, item.sealed, upAad(m.nodeId, { ...item, tv: 1 }))).toBeNull()
    expect(openSealed(cloud.privateKey, item.sealed, credentialAad(m.nodeId, item))).toBeNull()
    expect(openSealed(m.key.privateKey, item.sealed, upAad(m.nodeId, item))).toBeNull()

    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId, kind: 'pin' }).select('+verifier').lean()
    expect(await Bun.password.verify(SERVER_PIN, kept.verifier)).toBe(true)
    const local: any = await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean()
    expect([kept.setAt.getTime(), kept.tvAtSet, local.upAt.getTime()]).toEqual([local.setAt.getTime(), 0, local.setAt.getTime()])
    expect(await pinCloudOf(m.iid)).toBe('held')
    // The account page shows it as one set there.
    const listed = await asGlobal(async () => (await (await call(m.app, 'GET', '/api/auth/onprem', m.session)).json()).orgs[0])
    expect(listed.pin).toMatchObject({ live: true, setAt: local.setAt.toISOString() })

    // Sent once: nothing goes up again. The feed brings it back as lgrai.app's, and its failure streak stays.
    m.sent.length = 0
    expect(await m.up()).toBe('nothing')
    expect(m.sent).toEqual([])
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { failures: 2 } })
    expect(await m.down()).toBe(1)
    const back: any = await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean()
    expect([back.source, String(back.forOrgId), back.failures]).toEqual(['lgrai', m.orgId, 2])
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)
  })

  it('with the link cut it stays here and signs in; a cloud without the route is said; with the link back it goes up', async () => {
    const m = await aLinkedServerWithAPin()
    const cut = (async () => { throw new Error('connect ECONNREFUSED') }) as any
    expect(await m.up(cut)).toBe('unreachable')
    expect(await pinCloudOf(m.iid)).toBe('pending')
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)

    // A cloud older than B39 answers 404: the server says so, and the PIN works here meanwhile.
    const old = cloudIn(m.app, m.sent, () => new Response(JSON.stringify({ message: 'Not found' }), { status: 404 }))
    expect(await m.up(old)).toBe('cloud_too_old')
    expect(await pinCloudOf(m.iid)).toBe('cloud_too_old')
    const said = await call(m.app, 'GET', '/api/auth/local/pin', m.session)
    expect(await said.json()).toEqual({ set: true, cloud: 'cloud_too_old' })
    expect(await OnpremCredential.countDocuments({ identityId: m.iid })).toBe(0)
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)

    // The link is back, and the cloud has the route.
    expect(await m.up()).toBe('sent')
    expect(await pinCloudOf(m.iid)).toBe('held')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(1)
  })

  it('a replacement server receives it, and its owner signs in there at a till with the link cut', async () => {
    const m = await aLinkedServerWithAPin()
    expect(await m.up()).toBe('sent')
    const firstRound = postedItems(m.sent[1])

    // The replacement: a new server for the shop with a database of its own (no PIN, no seal key, no cursor), its home.
    const B = makeNodeStub()
    await asGlobal(async () => {
      const { code } = await mintNodeEnrollmentCode(m.orgId, String(m.member._id))
      await enrollNode({ ...nodeEnrollBody(B, ENROLL), code } as any, [ENROLL])
    })
    await LocalCredential.deleteMany({})
    await NodeState.deleteMany({})
    await OrgHome.updateOne({ orgId: m.orgId }, { $set: { home: B.nodeId } })
    forgetAllHomes()
    ;(config.node as any).id = B.nodeId
    const keyB = (await masterSealKey())!
    const tokenB = { server: 'https://lgrai.test', token: (await issueNodeToken(B.assertion({ sub: B.nodeId, audience: TOKEN, claims: { seal: keyB.publicKey } }), [TOKEN])).token }
    expect(await credentialFeedPass(tokenB, new Date(), cloudIn(m.app, []))).toBe(1)
    // The line is cut: nothing more is asked of lgrai.app, and the PIN set at the old server signs in here.
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)

    // The old server is no longer the shop's home: what it sends up now is refused, and lgrai.app keeps what it holds.
    const A: any = await ServerNode.findById(m.nodeId).lean()
    const r = await asGlobal(() => receiveCredentials(A, [{ ...firstRound[0], sealed: null }], new Date().toISOString()))
    expect(r.results).toEqual([{ outcome: 'refused', code: 'org_not_on_node' }])
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(1)
  })

  it('a local password cannot be set at a linked server: none goes up, lgrai.app refuses one, and no route there sets one', async () => {
    const m = await aLinkedServerWithAPin()
    // A local password on the server as if set there (only lgrai.app's feed writes one): it never goes up.
    const verifier = await Bun.password.hash(LOCAL_PW, { algorithm: 'argon2id' })
    await LocalCredential.create({ identityId: m.identity._id, kind: 'password', verifier, tvAtSet: 0 })
    expect(await m.up()).toBe('sent')
    expect(postedItems(m.sent[1]).map(i => i.kind)).toEqual(['pin'])

    // Sent up anyway, sealed as a PIN is: lgrai.app refuses it.
    const clear = { iid: m.iid, org: m.orgId, kind: 'password', tv: 0, setAt: new Date().toISOString() }
    const sealed = sealTo(cloudSealKey()!.publicKey, JSON.stringify({ verifier }), upAad(m.nodeId, clear as any))
    const res = await asGlobal(async () => call(m.app, 'POST', '/api/node/v1/credentials', m.token.token, { now: new Date().toISOString(), items: [{ ...clear, sealed }] }))
    expect(res.status).toBe(200)
    expect((await res.json()).results).toEqual([{ outcome: 'refused', code: 'password_from_cloud' }])
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'password' })).toBe(0)

    // At the server no route sets one: the on-prem credentials and the password are lgrai.app's.
    expect((await call(m.app, 'PUT', `/api/auth/onprem/${m.orgId}/password`, m.session, { secret: LOCAL_PW, currentPassword: GLOBAL_PW })).status).toBe(404)
    const pw = await call(m.app, 'POST', '/api/auth/password', m.session, { currentPassword: GLOBAL_PW, newPassword: LOCAL_PW })
    expect((await pw.json()).code).toBe('edit_on_lgrai')
    expect((await call(m.app, 'PUT', '/api/auth/local/password', m.session, { password: GLOBAL_PW, pin: LOCAL_PW })).status).toBe(404)
  })

  it('lgrai.app takes only what opens, for this server, at the person\'s version, from the org\'s home; a removal goes up too', async () => {
    const m = await aLinkedServerWithAPin()
    const verifier = ((await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).select('+verifier').lean()) as any).verifier as string
    const clear = { iid: m.iid, org: m.orgId, kind: 'pin', tv: 0, setAt: new Date().toISOString() }
    const cloud = cloudSealKey()!.publicKey
    const send = (items: unknown[]) => asGlobal(async () => (await (await call(m.app, 'POST', '/api/node/v1/credentials', m.token.token, { now: new Date().toISOString(), items })).json()))
    const refused = (code: string) => ({ outcome: 'refused', code })
    expect((await send([
      { ...clear, sealed: JSON.stringify({ verifier }) },
      { ...clear, sealed: verifier },
      { ...clear, sealed: sealTo(cloud, JSON.stringify({ verifier }), upAad('master-aaaaaaaaaaaaaaaa', clear)) },
      { ...clear, sealed: sealTo(m.key.publicKey, JSON.stringify({ verifier }), upAad(m.nodeId, clear)) },
      { ...clear, tv: 1, sealed: sealTo(cloud, JSON.stringify({ verifier }), upAad(m.nodeId, { ...clear, tv: 1 })) },
      { ...clear, sealed: sealTo(cloud, JSON.stringify({ verifier: SERVER_PIN }), upAad(m.nodeId, clear)) },
    ])).results).toEqual([refused('unopened'), refused('unopened'), refused('unopened'), refused('unopened'), refused('stale'), refused('not_a_verifier')])
    expect(await OnpremCredential.countDocuments({})).toBe(0)
    // Mend 1 (ruling 4): one answer for a person lgrai.app does not know and for one who is not a member.
    const stranger: any = await asGlobal(() => Identity.create({ email: `x-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'X', lastName: 'Y' }))
    const nobody = { ...clear, iid: 'aaaaaaaaaaaaaaaaaaaaaaaa' }
    const outsider = { ...clear, iid: String(stranger._id) }
    expect((await send([
      { ...nobody, sealed: sealTo(cloud, JSON.stringify({ verifier }), upAad(m.nodeId, nobody)) },
      { ...outsider, sealed: sealTo(cloud, JSON.stringify({ verifier }), upAad(m.nodeId, outsider)) },
    ])).results).toEqual([refused('not_a_member'), refused('not_a_member')])
    // Not on a server: the routes are lgrai.app's. A server in clone alarm is refused whole.
    expect((await call(m.app, 'GET', '/api/node/v1/credential-seal', m.token.token)).status).toBe(404)
    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'interactive', bootNonces: ['a', 'b'] } } })
    const clone = await asGlobal(async () => call(m.app, 'POST', '/api/node/v1/credentials', m.token.token, { now: new Date().toISOString(), items: [] }))
    expect([clone.status, (await clone.json()).code]).toEqual([409, 'clone_alarm'])
    await ServerNode.updateOne({ _id: m.nodeId }, { $unset: { cloneAlarm: 1 } })

    // Taken, then removed at the server: the removal goes up, and the feed's daily pass does not bring it back.
    expect(await m.up()).toBe('sent')
    await m.down()
    await removePin(m.iid)
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toHaveLength(1)
    m.sent.length = 0
    expect(await m.up()).toBe('sent')
    expect(postedItems(m.sent[1])).toEqual([expect.objectContaining({ iid: m.iid, org: m.orgId, kind: 'pin', sealed: null })])
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toEqual([])
    const tomb: any = await OnpremCredential.findOne({ identityId: m.iid, kind: 'pin' }).select('+verifier').lean()
    expect([!!tomb.removedAt, tomb.verifier]).toEqual([true, undefined])
    await NodeState.updateOne({ _id: 'credential-feed' }, { $set: { 'value.fullAt': null } })
    await m.down()
    expect(await LocalCredential.countDocuments({ identityId: m.iid, kind: 'pin' })).toBe(0)

    // A PIN set again goes up and wins over the removal; one whose person's version moved past it is set aside unsent.
    await setPin(m.iid, GLOBAL_PW, PIN)
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(1)
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    await Identity.updateOne({ _id: m.iid }, { $inc: { tokenVersion: 1 } })
    m.sent.length = 0
    expect(await m.up()).toBe('nothing')
    expect(m.sent).toEqual([])
    expect(((await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean()) as any).upRefused).toBe('stale')
  })

  it('#1283: an answer cut in its body for a handover\'s pause says nothing of lgrai.app: neither a bad key nor a refusal', async () => {
    const m = await aLinkedServerWithAPin()
    for (const cutAt of ['/credential-seal', '/credentials']) {
      const stop = new AbortController()
      const run = { signal: stop.signal, cut: false }
      const cloud = (async (url: any, init: any) => {
        if (!String(url).endsWith(cutAt)) return cloudIn(m.app, m.sent)(url, init)
        setTimeout(() => stop.abort(new Error('paused')), 20)
        return new Response(new ReadableStream({ start(c) { init.signal.addEventListener('abort', () => c.error(init.signal.reason)) } }))
      }) as unknown as typeof fetch
      expect({ cutAt, round: await asRun(run, () => m.up(cloud)), cut: run.cut }).toEqual({ cutAt, round: 'unreachable', cut: true })
      expect(await pinCloudOf(m.iid)).toBe('pending')
    }
    expect(await NodeState.countDocuments({ 'value.cloud': { $in: ['bad_seal', 'refused'] } })).toBe(0)
    expect(await m.up()).toBe('sent')
  })

  it('takes lgrai.app\'s seal key only as signed by an identity key built in, for this server', async () => {
    const m = await aLinkedServerWithAPin()
    const good = await asGlobal(() => cloudSealStatement({ _id: m.nodeId }))
    expect(cloudSealOf(good, m.nodeId)).toBe(cloudSealKey()!.publicKey)
    expect(cloudSealOf(good, 'master-aaaaaaaaaaaaaaaa')).toBeNull()
    const forged = signJws(CLOUD_SEAL_TYPE, { v: 1, iss: 'lgrai.app', aud: m.nodeId, seal: generateSealKey().publicKey, iat: 0 }, ephemeralSigningKey())
    expect(cloudSealOf(forged, m.nodeId)).toBeNull()
    // A proxy on the way that answers with a key of its own gets nothing: no PIN goes up.
    const proxy = cloudIn(m.app, m.sent, p => (p.endsWith('/credential-seal') ? Response.json({ statement: forged }) : null))
    expect(await m.up(proxy)).toBe('bad_seal')
    expect(m.sent.map(l => l.split(' ')[1])).toEqual(['/api/node/v1/credential-seal'])
    expect(await OnpremCredential.countDocuments({})).toBe(0)
  })

  // ── Mend 1 ──────────────────────────────────────────────────────────────────────────────────

  /** lgrai.app takes the POST, and its answer never reaches the server. */
  const answerLost = (app: any, sent: string[]) => (async (url: any, init: any) => {
    const res = await cloudIn(app, sent)(url, init)
    if (String(url).endsWith('/credentials')) throw new Error('connection reset')
    return res
  }) as any
  const localPin = async (iid: string) => (await LocalCredential.findOne({ identityId: iid, kind: 'pin', removedAt: { $exists: false } }).lean()) as any

  it('ruling 1b: a PIN item sent again after its removal is refused, and the PIN stays removed', async () => {
    const m = await aLinkedServerWithAPin()
    const node: any = await ServerNode.findById(m.nodeId).lean()
    const verifier = ((await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).select('+verifier').lean()) as any).verifier as string
    const clear = { iid: m.iid, org: m.orgId, kind: 'pin' as const, tv: 0, setAt: new Date(Date.now() - 60_000).toISOString() }
    const r = await asGlobal(async () => {
      const item = { ...clear, sealed: sealTo(cloudSealKey()!.publicKey, JSON.stringify({ verifier }), upAad(m.nodeId, clear)) }
      const first = (await receiveCredentials(node, [item], new Date().toISOString())).results[0]
      const removal = (await receiveCredentials(node, [{ ...clear, sealed: null }], new Date().toISOString())).results[0]
      const replay = (await receiveCredentials(node, [item], new Date().toISOString())).results[0]
      return [first.outcome, removal.outcome, replay]
    })
    expect(r).toEqual(['taken', 'removed', { outcome: 'refused', code: 'removed' }])
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, kind: 'pin' }).select('+verifier').lean()
    expect([!!kept.removedAt, kept.verifier]).toEqual([true, undefined])
  })

  it('ruling 1a: the answer to a PIN sent up is lost, then it is removed here: the next feed pass does not bring it back', async () => {
    const m = await aLinkedServerWithAPin()
    expect(await m.up(answerLost(m.app, m.sent))).toBe('unreachable')
    // lgrai.app took it; the server never heard so.
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(1)
    expect((await localPin(m.iid)).upAt).toBeUndefined()
    await removePin(m.iid)
    expect(await hasPin(m.iid)).toBe(false)
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toHaveLength(1)
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(0)
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    expect(await hasPin(m.iid)).toBe(false)
  })

  it('ruling 1c: a removal that cannot go up for a while is not undone by the feed\'s daily full pass', async () => {
    const m = await aLinkedServerWithAPin()
    expect(await m.up()).toBe('sent')
    expect(await m.down()).toBe(1)
    await removePin(m.iid)
    // lgrai.app refuses the round (or cannot be reached), while its feed answers: the removal waits here.
    const refusing = cloudIn(m.app, m.sent, p => (p.endsWith('/credentials') ? Response.json({ code: 'busy' }, { status: 503 }) : null))
    expect(await m.up(refusing)).toBe('refused')
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toHaveLength(1)
    // The full pass delivers the PIN lgrai.app still holds: it does not come back here.
    await NodeState.updateOne({ _id: 'credential-feed' }, { $set: { 'value.fullAt': null } })
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    // The removal goes up at last, and the feed has nothing more to bring.
    expect(await m.up()).toBe('sent')
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toEqual([])
    await NodeState.updateOne({ _id: 'credential-feed' }, { $set: { 'value.fullAt': null } })
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    // A PIN set again after the removal goes up and comes back.
    await setPin(m.iid, GLOBAL_PW, PIN)
    expect(await m.up()).toBe('sent')
    expect(await m.down()).toBe(1)
    expect((await localPin(m.iid)).source).toBe('lgrai')
  })

  it('ruling 2: one PIN for two orgs: the daily full pass keeps it and its failure streak', async () => {
    const m = await aLinkedServerWithAPin()
    const org2: any = await asGlobal(async () => {
      const org = await createTestOrg({ slug: `shop2-${randomBytes(3).toString('hex')}` } as any)
      await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode: '0008' } as any)
      return org
    })
    const org2Id = String(org2._id)
    await ServerNode.updateOne({ _id: m.nodeId }, { $addToSet: { orgIds: org2._id } })
    await homeNewOrg(org2Id)
    expect(await m.up()).toBe('sent')
    expect(postedItems(m.sent[1]).map(i => i.org).sort()).toEqual([m.orgId, org2Id].sort())
    expect(await m.down()).toBe(1)
    const adopted = await localPin(m.iid)
    expect(adopted.source).toBe('lgrai')
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { failures: 2 } })
    for (let day = 0; day < 2; day++) {
      await NodeState.updateOne({ _id: 'credential-feed' }, { $set: { 'value.fullAt': null } })
      expect(await m.down()).toBe(0)
      const held = await localPin(m.iid)
      expect([held.failures, String(held.forOrgId), held.setAt.getTime()]).toEqual([2, String(adopted.forOrgId), adopted.setAt.getTime()])
    }
    expect((await pinSignIn({ orgId: org2Id, operatorCode: '0008', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)
  })

  it('ruling 3: a server far ahead of lgrai.app\'s clock is refused and its card says so; a little ahead or behind, it takes lgrai.app\'s time', async () => {
    const m = await aLinkedServerWithAPin()
    // Far ahead: lgrai.app refuses it rather than keep it at its own now, and the card says why.
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { setAt: new Date(Date.now() + 10 * 60_000) } })
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid })).toBe(0)
    expect((await localPin(m.iid)).upRefused).toBe('future_set_at')
    expect(await pinCloudOf(m.iid)).toBe('clock_ahead')
    expect(await (await call(m.app, 'GET', '/api/auth/local/pin', m.session)).json()).toEqual({ set: true, cloud: 'clock_ahead' })

    // A little ahead: lgrai.app keeps it at its own now and answers that time, which the server adopts before marking it.
    const ahead = new Date(Date.now() + 2 * 60_000)
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { setAt: ahead }, $unset: { upAt: 1, upRefused: 1 } })
    m.sent.length = 0
    const before = Date.now()
    expect(await m.up()).toBe('sent')
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean()
    const here = await localPin(m.iid)
    expect(kept.setAt.getTime()).toBeLessThan(ahead.getTime())
    expect(kept.setAt.getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect([here.setAt.getTime(), here.upAt.getTime(), here.upRefused]).toEqual([kept.setAt.getTime(), kept.setAt.getTime(), undefined])
    expect(await pinCloudOf(m.iid)).toBe('held')
    // The feed brings that very PIN back: adopted as lgrai.app's, its failure streak kept.
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { failures: 2 } })
    expect(await m.down()).toBe(1)
    expect([(await localPin(m.iid)).source, (await localPin(m.iid)).failures]).toEqual(['lgrai', 2])

    // A little behind: lgrai.app keeps it at the server's own time, shifted by the clocks' offset it measures (mend 2,
    // ruling 2: here only the time the request took), and answers that time, which the server adopts.
    await setPin(m.iid, GLOBAL_PW, PIN)
    const behind = new Date(Date.now() - 2 * 60_000)
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { setAt: behind } })
    // Newer than what lgrai.app holds (kept at its own now, above), so that it is taken.
    await asGlobal(() => OnpremCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { setAt: new Date(behind.getTime() - 60_000) } }))
    expect(await m.up()).toBe('sent')
    const behindKept: any = await OnpremCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean()
    expect(behindKept.setAt.getTime() - behind.getTime()).toBeWithin(0, 2000)
    expect([(await localPin(m.iid)).setAt.getTime(), (await localPin(m.iid)).upAt.getTime()]).toEqual([behindKept.setAt.getTime(), behindKept.setAt.getTime()])
  })

  it('ruling 6: lgrai.app holds a newer PIN of the person: the card says so, and the feed then brings that one', async () => {
    const m = await aLinkedServerWithAPin()
    // Set on the account page after the PIN set here.
    await new Promise(r => setTimeout(r, 5))
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: PIN, currentPassword: GLOBAL_PW }))
    expect(await m.up()).toBe('sent')
    expect((await localPin(m.iid)).upRefused).toBe('kept_newer')
    expect(await pinCloudOf(m.iid)).toBe('cloud_newer')
    expect(await (await call(m.app, 'GET', '/api/auth/local/pin', m.session)).json()).toEqual({ set: true, cloud: 'cloud_newer' })
    expect(await m.down()).toBe(1)
    expect(await pinCloudOf(m.iid)).toBe('held')
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: PIN })).identity.email).toBe(m.identity.email)
  })

  // ── Mend 2 ──────────────────────────────────────────────────────────────────────────────────

  /** A second org of the person, on the same server and homed there. */
  const aSecondOrgOnTheServer = async (m: Awaited<ReturnType<typeof aLinkedServerWithAPin>>) => {
    const org2: any = await asGlobal(async () => {
      const org = await createTestOrg({ slug: `shop2-${randomBytes(3).toString('hex')}` } as any)
      await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode: '0008' } as any)
      return org
    })
    await ServerNode.updateOne({ _id: m.nodeId }, { $addToSet: { orgIds: org2._id } })
    await homeNewOrg(String(org2._id))
    return String(org2._id)
  }
  const fullPassNext = () => NodeState.updateOne({ _id: 'credential-feed' }, { $set: { 'value.fullAt': null } })
  const tillRefuses = async (orgId: string, operatorCode: string, pin: string) => ((await captureRejection(pinSignIn({ orgId, operatorCode, pin }))) as any)?.code

  it('mend 2, ruling 1: one PIN per person per server: removed on lgrai.app for one org, it comes back through no other', async () => {
    const m = await aLinkedServerWithAPin()
    const org2Id = await aSecondOrgOnTheServer(m)
    // A third org of the person on no server: mend 5 (ruling 1), its PIN is the person's too, and goes with the removal.
    const org3: any = await asGlobal(async () => {
      const org = await createTestOrg({ slug: `shop3-${randomBytes(3).toString('hex')}` } as any)
      await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode: '0009' } as any)
      return org
    })
    await asGlobal(async () => OnpremCredential.create({ identityId: m.identity._id, orgId: org3._id, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date() }))
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, orgId: { $in: [m.orgId, org2Id] }, removedAt: { $exists: false } })).toBe(2)
    expect(await m.down()).toBe(1)
    const adopted = await localPin(m.iid)
    // Removed on the account page for the org the server keeps it for, then for the other: both ways round.
    const removeFor = String(adopted.forOrgId)
    expect(await asGlobal(() => removeOnpremCredential(m.iid, removeFor, 'pin'))).toBe(true)
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, orgId: { $in: [m.orgId, org2Id] }, removedAt: { $exists: false } })).toBe(0)
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, orgId: org3._id, removedAt: { $exists: true } })).toBe(1)
    await m.down()
    expect(await hasPin(m.iid)).toBe(false)
    // The daily full pass: no other org's row brings it back, and it signs in at neither org's till.
    await fullPassNext()
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    expect(await tillRefuses(m.orgId, '0007', SERVER_PIN)).toBe('pin_not_set')
    expect(await tillRefuses(org2Id, '0008', SERVER_PIN)).toBe('pin_not_set')
  })

  it('mend 2, ruling 2: lgrai.app measures the clocks\' offset; a server a little behind keeps its newer PIN, one far off either way is refused', async () => {
    const m = await aLinkedServerWithAPin()
    const behind = (ms: number) => new Date(Date.now() - ms)
    // Set on lgrai.app a minute ago; the PIN set here now, by a server clock two minutes behind.
    await asGlobal(async () => OnpremCredential.create({ identityId: m.identity._id, orgId: m.orgId, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: behind(60_000) }))
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { setAt: behind(120_000) } })
    expect(await m.upBy(behind(120_000))).toBe('sent')
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId, kind: 'pin' }).select('+verifier').lean()
    expect(await Bun.password.verify(SERVER_PIN, kept.verifier)).toBe(true)
    expect(kept.setAt.getTime()).toBeGreaterThan(Date.now() - 60_000)
    expect(kept.setAt.getTime()).toBeLessThanOrEqual(Date.now())
    // The server adopts lgrai.app's time for it (ahead of its own clock), so the feed brings back the very PIN.
    expect([(await localPin(m.iid)).setAt.getTime(), (await localPin(m.iid)).upAt.getTime()]).toEqual([kept.setAt.getTime(), kept.setAt.getTime()])
    expect(await pinCloudOf(m.iid)).toBe('held')
    await m.down()
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)

    // Ten minutes behind: the round is refused whole, the card says so, and the PIN works here meanwhile.
    await setPin(m.iid, GLOBAL_PW, PIN)
    const heldBefore: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId, kind: 'pin' }).lean()
    expect(await m.upBy(behind(10 * 60_000))).toBe('refused')
    expect(await pinCloudOf(m.iid)).toBe('clock_behind')
    expect(await (await call(m.app, 'GET', '/api/auth/local/pin', m.session)).json()).toEqual({ set: true, cloud: 'clock_behind' })
    expect((await localPin(m.iid)).upAt).toBeUndefined()
    expect(((await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId, kind: 'pin' }).lean()) as any).setAt.getTime()).toBe(heldBefore.setAt.getTime())
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: PIN })).identity.email).toBe(m.identity.email)
    // Ten minutes ahead: refused as well, the other way.
    expect(await m.upBy(new Date(Date.now() + 10 * 60_000))).toBe('refused')
    expect(await pinCloudOf(m.iid)).toBe('clock_ahead')
    // The clock set right: it goes up by itself.
    expect(await m.up()).toBe('sent')
    expect(await pinCloudOf(m.iid)).toBe('held')
  })

  it('mend 2, ruling 3: the newest act wins: a removal on lgrai.app after the PIN set here removes it here too, and says where', async () => {
    const m = await aLinkedServerWithAPin()
    // A PIN lgrai.app delivered ten minutes ago, then one set here; then the person removes theirs on lgrai.app.
    await LocalCredential.deleteMany({ identityId: m.iid })
    await asGlobal(async () => OnpremCredential.create({ identityId: m.identity._id, orgId: m.orgId, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() - 600_000) }))
    expect(await m.down()).toBe(1)
    expect((await localPin(m.iid)).source).toBe('lgrai')
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    await new Promise(r => setTimeout(r, 20))
    expect(await asGlobal(() => removeOnpremCredential(m.iid, m.orgId, 'pin'))).toBe(true)
    expect(await m.up()).toBe('sent')
    expect(await localPin(m.iid)).toBeNull()
    expect(await hasPin(m.iid)).toBe(false)
    expect(await pinCloudOf(m.iid)).toBe('removed_on_lgrai')
    expect(await (await call(m.app, 'GET', '/api/auth/local/pin', m.session)).json()).toEqual({ set: false, cloud: 'removed_on_lgrai' })
    expect(await tillRefuses(m.orgId, '0007', SERVER_PIN)).toBe('pin_not_set')
    await fullPassNext()
    await m.down()
    expect(await localPin(m.iid)).toBeNull()

    // A PIN set here after that removal is the newest act: it goes up and is held, and the card no longer says removed.
    await new Promise(r => setTimeout(r, 20))
    await setPin(m.iid, GLOBAL_PW, PIN)
    expect(await pinCloudOf(m.iid)).toBe('pending')
    expect(await m.up()).toBe('sent')
    expect(await pinCloudOf(m.iid)).toBe('held')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(1)
  })

  it('mend 2, ruling 5: the removal queue keeps one entry per person, the newest, and no cap drops one', async () => {
    const m = await aLinkedServerWithAPin()
    const others = Array.from({ length: 1000 }, (_, i) => ({ iid: i.toString(16).padStart(24, 'f'), setAt: new Date(Date.now() - 60_000).toISOString() }))
    await NodeState.updateOne({ _id: 'credential-up' }, { $set: { 'value.removals': others } }, { upsert: true })
    await removePin(m.iid)
    await new Promise(r => setTimeout(r, 5))
    await setPin(m.iid, GLOBAL_PW, PIN)
    const newest = (await localPin(m.iid)).setAt.toISOString()
    await removePin(m.iid)
    const queued = ((await NodeState.findById('credential-up').lean()) as any).value.removals as any[]
    expect(queued).toHaveLength(1001)
    expect(queued[0]).toEqual(others[0])
    const mine = queued.filter(r => r.iid === m.iid)
    expect(mine.map(r => r.setAt)).toEqual([newest])
    expect(Number.isFinite(new Date(mine[0].at).getTime())).toBe(true)
  })

  it('mend 2, ruling 6: a removal made while the feed applies its page is not undone by that page', async () => {
    const m = await aLinkedServerWithAPin()
    expect(await m.up()).toBe('sent')
    expect(await m.down()).toBe(1)
    await fullPassNext()
    // The removal lands after the page read the removal queue, before the person's item is applied.
    const findById = Identity.findById
    let armed = true
    ;(Identity as any).findById = function (this: unknown, id: unknown, ...rest: unknown[]) {
      const q: any = (findById as any).call(this, id, ...rest)
      if (armed && String(id) === m.iid) {
        armed = false
        const lean = q.lean.bind(q)
        q.lean = (...a: unknown[]) => removePin(m.iid).then(() => lean(...a))
      }
      return q
    }
    try {
      await m.down()
    } finally {
      ;(Identity as any).findById = findById
    }
    expect(armed).toBe(false)
    expect(await localPin(m.iid)).toBeNull()
    expect(await hasPin(m.iid)).toBe(false)
  })

  // ── Mend 3 ──────────────────────────────────────────────────────────────────────────────────

  /** A PIN set on lgrai.app for the server's first org, ten minutes ago, delivered here: the only PIN of the person. */
  const aDeliveredPin = async (m: Awaited<ReturnType<typeof aLinkedServerWithAPin>>) => {
    await LocalCredential.deleteMany({ identityId: m.iid })
    await asGlobal(async () => OnpremCredential.create({ identityId: m.identity._id, orgId: m.orgId, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() - 600_000) }))
    expect(await m.down()).toBe(1)
    expect((await localPin(m.iid)).source).toBe('lgrai')
  }

  it('mend 3, ruling 1: one register per person per server: removed on lgrai.app after a PIN set here, no org of the server takes that PIN', async () => {
    const m = await aLinkedServerWithAPin()
    const org2Id = await aSecondOrgOnTheServer(m)
    await aDeliveredPin(m)
    // A PIN set here, and before it went up, removed on lgrai.app for the first org: the removal is the newest act.
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    await new Promise(r => setTimeout(r, 20))
    expect(await asGlobal(() => removeOnpremCredential(m.iid, m.orgId, 'pin'))).toBe(true)
    m.sent.length = 0
    expect(await m.up()).toBe('sent')
    // Sent for both orgs: the second, with no row of its own, is refused by the person's register too.
    expect(postedItems(m.sent[1]).map(i => i.org).sort()).toEqual([m.orgId, org2Id].sort())
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(0)
    expect(await localPin(m.iid)).toBeNull()
    expect(await pinCloudOf(m.iid)).toBe('removed_on_lgrai')
    await fullPassNext()
    await m.down()
    expect(await tillRefuses(m.orgId, '0007', SERVER_PIN)).toBe('pin_not_set')
    expect(await tillRefuses(org2Id, '0008', SERVER_PIN)).toBe('pin_not_set')
    // A PIN set on lgrai.app after that, for the other org, is the newest act of the register: it comes for both tills.
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: org2Id, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW }))
    expect(await m.down()).toBe(1)
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: '615273' })).identity.email).toBe(m.identity.email)
  })

  it('mend 4, ruling 1: the register has no topology: a removal takes the row of an org on a revoked server, of one homed on a server no node lists, and (mend 5) of an org with no server', async () => {
    const m = await aLinkedServerWithAPin()
    const org3Id = await aSecondOrgOnTheServer(m)
    const anOrg = (slug: string) => asGlobal(async () => {
      const org = await createTestOrg({ slug: `${slug}-${randomBytes(3).toString('hex')}` } as any)
      await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode: '0010' } as any)
      return String(org._id)
    })
    // Homed on a server (frozen, mid-move) that no node lists any more; held by the server and homed on lgrai.app still
    // (before its move); and one on no server at all.
    const homedId = await anOrg('homed')
    const heldId = await anOrg('held')
    const noServerId = await anOrg('none')
    await asGlobal(() => OrgHome.create({ orgId: homedId, home: 'node-gone', epoch: 2, state: 'frozen' } as any))
    await ServerNode.updateOne({ _id: m.nodeId }, { $addToSet: { orgIds: new mongoose.Types.ObjectId(heldId) } })
    await asGlobal(async () => {
      const verifier = await Bun.password.hash(PIN, { algorithm: 'argon2id' })
      for (const orgId of [m.orgId, org3Id, homedId, heldId, noServerId]) await OnpremCredential.create({ identityId: m.identity._id, orgId, kind: 'pin', verifier, tvAtSet: 0, setAt: new Date(Date.now() - 60_000) })
    })
    // The server that held both orgs is revoked: they are still in the person's register. Mend 5 (ruling 1): a removal
    // takes every live row of the person, the org on no server included: it is still their PIN, and its org may come back.
    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { status: 'revoked' } })
    expect(await asGlobal(() => removeOnpremCredential(m.iid, m.orgId, 'pin'))).toBe(true)
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: false } })).toBe(0)
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, orgId: noServerId, removedAt: { $exists: true } })).toBe(1)
    // A set on the account page is newer than every act of the register, the removals of the other servers' rows included.
    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { status: 'active' } })
    const removedAt = (await OnpremCredential.findOne({ identityId: m.iid, orgId: homedId }).lean())!.removedAt!
    await OnpremCredential.updateOne({ identityId: m.iid, orgId: homedId }, { $set: { removedAt: new Date(removedAt.getTime() + 90_000) } })
    const { setAt } = await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: org3Id, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW }))
    expect(setAt.getTime()).toBe(removedAt.getTime() + 90_001)
  })

  /**
   * Mend 3, ruling 2 (the third review's P9): a PIN set here 10 s ago went up on a request that took 10 s, so lgrai.app
   * kept it at its own now; the answer was lost. The PIN was removed here 5 s after it was set, while that request was on
   * the way. `step`: the server's clock was that far behind when the PIN was set, and set right before the removal.
   */
  const removedWhileOnTheWay = async (step: number) => {
    const m = await aLinkedServerWithAPin()
    const T = Date.now()
    const setAt = new Date(T - 10_000 - step)
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { setAt } })
    expect(await credentialUpPass(m.token, setAt, answerLost(m.app, m.sent))).toBe('unreachable')
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId, kind: 'pin' }).lean()
    expect(kept.setAt.getTime()).toBeGreaterThanOrEqual(T - 1000)
    await removePin(m.iid)
    await NodeState.updateOne({ _id: 'credential-up' }, { $set: { 'value.removals.0.at': new Date(T - 5_000).toISOString() } })
    const queued = ((await NodeState.findById('credential-up').lean()) as any).value.removals[0]
    expect([queued.setAt, queued.clock]).toEqual([setAt.toISOString(), undefined])
    m.sent.length = 0
    expect(await m.up()).toBe('sent')
    expect(postedItems(m.sent[1])).toEqual([expect.objectContaining({ sealed: null, setAt: new Date(T - 5_000).toISOString(), pinSetAt: setAt.toISOString(), pinClock: 'here' })])
    // Removed on lgrai.app: the PIN it named, kept there 10 s (and the step) later than the removal's own time.
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(0)
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toEqual([])
    await fullPassNext()
    await m.down()
    // Neither a PIN nor its tombstone stays here, and the till refuses it.
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
    expect(await tillRefuses(m.orgId, '0007', SERVER_PIN)).toBe('pin_not_set')
    // The PIN sent again (a replay of that slow request) is refused by name.
    const node: any = await ServerNode.findById(m.nodeId).lean()
    const verifier = await Bun.password.hash(SERVER_PIN, { algorithm: 'argon2id' })
    const clear = { iid: m.iid, org: m.orgId, kind: 'pin' as const, tv: 0, setAt: setAt.toISOString() }
    const replay = { ...clear, sealed: sealTo(cloudSealKey()!.publicKey, JSON.stringify({ verifier }), upAad(m.nodeId, clear)) }
    expect((await asGlobal(() => receiveCredentials(node, [replay], new Date(Date.now() - 4 * 60_000).toISOString()))).results).toEqual([{ outcome: 'refused', code: 'removed' }])
  }

  it('mend 3, ruling 2: a removal names the PIN it removes: removed while its slow request was on the way', async () => {
    await removedWhileOnTheWay(0)
  })

  it('mend 3, ruling 2: a removal names the PIN it removes: with the server\'s clock set right in between', async () => {
    await removedWhileOnTheWay(120_000)
  })

  it('mend 3, ruling 3: a PIN held back while a removal here waits comes with the next pass once the removal is answered', async () => {
    const m = await aLinkedServerWithAPin()
    await aDeliveredPin(m)
    await removePin(m.iid)
    const refusing = cloudIn(m.app, m.sent, p => (p.endsWith('/credentials') ? Response.json({ code: 'busy' }, { status: 503 }) : null))
    expect(await m.up(refusing)).toBe('refused')
    // Thirty seconds after the removal here, the person sets a new PIN on lgrai.app.
    await asGlobal(async () => {
      await setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: SERVER_PIN, currentPassword: GLOBAL_PW })
      await OnpremCredential.updateOne({ identityId: m.iid, orgId: m.orgId, kind: 'pin' }, { $set: { setAt: new Date(Date.now() + 30_000) } })
    })
    // Held back while the removal waits (lgrai.app decides which act is newer), and the pass forgets its cursor.
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    expect(((await NodeState.findById('credential-feed').lean()) as any).value.fullAt).toBeNull()
    // The removal goes up; lgrai.app holds the newer PIN. The next pass brings it, no full pass asked for.
    expect(await m.up()).toBe('sent')
    expect(await m.down()).toBe(1)
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)
  })

  it('mend 3: removePin is one transaction: a failure between the tombstone and its queue entry leaves both or neither', async () => {
    const m = await aLinkedServerWithAPin()
    const updateOne = NodeState.updateOne
    ;(NodeState as any).updateOne = function () {
      ;(NodeState as any).updateOne = updateOne
      throw new Error('the queue write failed')
    }
    try {
      expect(String(((await captureRejection(removePin(m.iid))) as any)?.message)).toBe('the queue write failed')
    } finally {
      ;(NodeState as any).updateOne = updateOne
    }
    // Neither: the PIN still signs in, no tombstone, nothing queued.
    expect(await hasPin(m.iid)).toBe(true)
    expect(await LocalCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: true } })).toBe(0)
    expect(((await NodeState.findById('credential-up').lean()) as any)?.value?.removals ?? []).toEqual([])
    // Both, once it can.
    await removePin(m.iid)
    expect(await hasPin(m.iid)).toBe(false)
    expect(await LocalCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: true } })).toBe(1)
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toHaveLength(1)
  })

  it('mend 3, ruling 6: a removal made between the feed\'s read of the PIN and its write is not undone: the write\'s filter is the row as read', async () => {
    const m = await aLinkedServerWithAPin()
    await aDeliveredPin(m)
    await new Promise(r => setTimeout(r, 5))
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: SERVER_PIN, currentPassword: GLOBAL_PW }))
    // The removal lands after the pass read the person's PIN, before it writes the newer one.
    const findOne = LocalCredential.findOne
    let armed = true
    ;(LocalCredential as any).findOne = function (this: unknown, filter: any, ...rest: unknown[]) {
      const q: any = (findOne as any).call(this, filter, ...rest)
      if (armed && String(filter?.identityId) === m.iid && !('removedAt' in (filter ?? {}))) {
        armed = false
        const lean = q.lean.bind(q)
        q.lean = (...a: unknown[]) => lean(...a).then(async (held: unknown) => {
          await removePin(m.iid)
          return held
        })
      }
      return q
    }
    try {
      await m.down()
    } finally {
      ;(LocalCredential as any).findOne = findOne
    }
    expect(armed).toBe(false)
    expect(await localPin(m.iid)).toBeNull()
    expect(await tillRefuses(m.orgId, '0007', SERVER_PIN)).toBe('pin_not_set')
    // The removal goes up and takes away lgrai.app's PIN set before it; the full pass brings nothing back.
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(0)
    await fullPassNext()
    await m.down()
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
  })

  // ── Mend 4 ──────────────────────────────────────────────────────────────────────────────────

  /** A second server of the person's orgs, on paper (no process runs it): `orgIds`, active. */
  const aPaperServer = async (m: Awaited<ReturnType<typeof aLinkedServerWithAPin>>, tag: string, orgIds: string[]) => {
    const node: any = await ServerNode.findById(m.nodeId).lean()
    await asGlobal(() => ServerNode.collection.insertOne({ ...node, _id: `${node._id}-${tag}` as any, installationId: `${node.installationId}-${tag}`, publicKey: `${node.publicKey}${tag}`, orgIds: orgIds.map(o => new mongoose.Types.ObjectId(o)), status: 'active' }))
  }
  const anOrgOfThePerson = (m: Awaited<ReturnType<typeof aLinkedServerWithAPin>>, slug: string, operatorCode: string) => asGlobal(async () => {
    const org = await createTestOrg({ slug: `${slug}-${randomBytes(3).toString('hex')}` } as any)
    await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode } as any)
    return String(org._id)
  })

  it('mend 4, ruling 1 (P11): two servers share an org (S1 {A, B}, S2 {B, C}): removed on the account page for A, no row of the person stays, and S2 refuses the PIN', async () => {
    const m = await aLinkedServerWithAPin() // S2, home of C (m.orgId)
    const orgB = await aSecondOrgOnTheServer(m)
    const orgA = await anOrgOfThePerson(m, 'aa', '0009')
    await aPaperServer(m, 's1', [orgA, orgB])
    expect(await m.up()).toBe('sent')
    await m.down()
    expect((await pinSignIn({ orgId: orgB, operatorCode: '0008', pin: SERVER_PIN })).identity.email).toBe(m.identity.email)
    await new Promise(r => setTimeout(r, 20))
    expect(await asGlobal(() => removeOnpremCredential(m.iid, orgA, 'pin'))).toBe(true)
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(0)
    await m.down()
    await fullPassNext()
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    expect(await tillRefuses(orgB, '0008', SERVER_PIN)).toBe('pin_not_set')
    expect(await tillRefuses(m.orgId, '0007', SERVER_PIN)).toBe('pin_not_set')
  })

  it('mend 4, ruling 1: a person in orgs on two servers that share none: one register, so a removal on either side takes both', async () => {
    const m = await aLinkedServerWithAPin() // S1, home of A (m.orgId)
    const orgC = await anOrgOfThePerson(m, 'cc', '0009')
    await aPaperServer(m, 's2', [orgC])
    expect(await m.up()).toBe('sent')
    expect(await m.down()).toBe(1)
    // Removed on the account page for C, an org of the other server: S1's PIN goes too.
    await new Promise(r => setTimeout(r, 20))
    expect(await asGlobal(() => removeOnpremCredential(m.iid, orgC, 'pin'))).toBe(true)
    await m.down()
    expect(await hasPin(m.iid)).toBe(false)
    expect(await tillRefuses(m.orgId, '0007', SERVER_PIN)).toBe('pin_not_set')
    // A PIN set at S1 after it is newer than the register's removal: taken.
    await new Promise(r => setTimeout(r, 20))
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, orgId: m.orgId, removedAt: { $exists: false } })).toBe(1)
    // Then one set on the account page for C, newer than every act of the register; then removed at S1's till.
    await new Promise(r => setTimeout(r, 20))
    const forC = await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: orgC, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW }))
    const forA = (await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).lean())!
    expect(forC.setAt.getTime()).toBeGreaterThan(forA.setAt.getTime())
    await new Promise(r => setTimeout(r, 20))
    await removePin(m.iid)
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, kind: 'pin', removedAt: { $exists: false } })).toBe(0)
    await fullPassNext()
    await m.down()
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
  })

  it('mend 4, ruling 2 (P10): a PIN removed while its up request is on the way: the answer leaves its tombstone alone, which leaves with its removal', async () => {
    const m = await aLinkedServerWithAPin()
    const pinSetAt = (await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean())!.setAt
    const meanwhile = (async (url: any, init: any) => {
      if (String(url).endsWith('/credentials')) await removePin(m.iid)
      return cloudIn(m.app, m.sent)(url, init)
    }) as any
    expect(await m.up(meanwhile)).toBe('sent')
    // lgrai.app took it; the answer did not touch the tombstone: its own time, no `upAt`.
    const tomb: any = await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean()
    expect([!!tomb.removedAt, tomb.setAt.getTime(), tomb.upAt]).toEqual([true, pinSetAt.getTime(), undefined])
    expect(await m.up()).toBe('sent')
    // The removal is answered: the tombstone leaves with its queue entry, and lgrai.app holds no PIN.
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toEqual([])
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: false } })).toBe(0)
    // A PIN set on lgrai.app later comes with the next pass: nothing holds it back.
    await new Promise(r => setTimeout(r, 20))
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW }))
    expect(await m.down()).toBe(1)
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: '615273' })).identity.email).toBe(m.identity.email)
  })

  it('mend 4, ruling 3 (P12) and mend 5, ruling 2: a removal naming a PIN dated past lgrai.app\'s now plus five minutes is clamped, never refused, and none is kept past that', async () => {
    const m = await aLinkedServerWithAPin()
    const node: any = await ServerNode.findById(m.nodeId).lean()
    const removal = (pinSetAt: Date, at: Date) => ({ iid: m.iid, org: m.orgId, kind: 'pin', tv: 0, setAt: at.toISOString(), sealed: null, pinSetAt: pinSetAt.toISOString(), pinClock: 'here' })
    await asGlobal(async () => {
      await OnpremCredential.create({ identityId: m.identity._id, orgId: m.orgId, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() - 600_000) })
      // A year ahead: removed, its bound clamped at lgrai.app's now plus five minutes; the PIN it took is gone.
      const now = new Date()
      const far = await receiveCredentials(node, [removal(new Date(now.getTime() + 365 * 24 * 3600_000), now)], now.toISOString(), now)
      expect(far.results).toEqual([{ outcome: 'removed' }])
      expect(await OnpremCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: false } })).toBe(0)
      const row: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).lean()
      expect(row.removedAt.getTime()).toBe(now.getTime() + 5 * 60_000)
      // A set on the account page then is newer than that, and no further; and a removal there newer than that set.
      const { setAt } = await setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW })
      expect(setAt.getTime()).toBe(now.getTime() + 5 * 60_000 + 1)
      expect(await removeOnpremCredential(m.iid, m.orgId, 'pin')).toBe(true)
      const removed: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).lean()
      expect(removed.removedAt.getTime()).toBe(now.getTime() + 5 * 60_000 + 2)
    })
  })

  it('mend 4: a PIN sent up older than a PIN of ANOTHER org of the same server is kept_newer: no row of it, and the card says so', async () => {
    const m = await aLinkedServerWithAPin()
    const org2Id = await aSecondOrgOnTheServer(m)
    await new Promise(r => setTimeout(r, 30))
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: org2Id, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW }))
    expect(await m.up()).toBe('sent')
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, orgId: m.orgId })).toBe(0)
    expect(await pinCloudOf(m.iid)).toBe('cloud_newer')
    // The feed brings the newer one, and the PIN set here yields to it.
    await m.down()
    expect((await pinSignIn({ orgId: m.orgId, operatorCode: '0007', pin: '615273' })).identity.email).toBe(m.identity.email)
  })

  it('mend 4: a PIN sent again for a second org is kept at the time it was first kept: every row of it is one PIN', async () => {
    const m = await aLinkedServerWithAPin()
    // Taken for the first org; the answer is lost. Then the server is home of a second org of the person too.
    expect(await m.up(answerLost(m.app, m.sent))).toBe('unreachable')
    const first: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).lean()
    const org2Id = await aSecondOrgOnTheServer(m)
    await new Promise(r => setTimeout(r, 30))
    expect(await m.up()).toBe('sent')
    const rows: any[] = await OnpremCredential.find({ identityId: m.iid, removedAt: { $exists: false } }).lean()
    expect(rows.map(r => [String(r.orgId), r.setAt.getTime()]).sort()).toEqual([[m.orgId, first.setAt.getTime()], [org2Id, first.setAt.getTime()]].sort())
    expect((await localPin(m.iid)).setAt.getTime()).toBe(first.setAt.getTime())
  })
  // ── Mend 5 ──────────────────────────────────────────────────────────────────────────────────

  const oid = (id: string) => new mongoose.Types.ObjectId(id)
  /** lgrai.app in this process, each up round's results kept in `answers`. */
  const answersTo = (m: Awaited<ReturnType<typeof aLinkedServerWithAPin>>, answers: unknown[]) => (async (url: any, init: any) => {
    const res: Response = await cloudIn(m.app, m.sent)(url, init)
    if (String(url).endsWith('/credentials')) answers.push((await res.clone().json()).results)
    return res
  }) as any
  const signsIn = async (orgId: string, operatorCode: string, pin: string) => (await pinSignIn({ orgId, operatorCode, pin })).identity.email

  it('mend 5, ruling 1 (P13b): a removal on the account page takes the row of an org no server holds today: back on a server, that org brings no PIN', async () => {
    const m = await aLinkedServerWithAPin(false)
    const dId = await aSecondOrgOnTheServer(m)
    // D is on the server but homed on lgrai.app (before its move there): once the server lets it go, no server holds it.
    await OrgHome.collection.updateOne({ orgId: oid(dId) } as any, { $set: { home: 'global' } })
    forgetAllHomes()
    await asGlobal(async () => {
      await setOnpremCredential({ identityId: m.iid, orgId: dId, kind: 'pin', secret: PIN, currentPassword: GLOBAL_PW })
      await ServerNode.updateOne({ _id: m.nodeId }, { $pull: { orgIds: oid(dId) } })
      await new Promise(r => setTimeout(r, 20))
      // Later the person sets a PIN for A, then removes their PIN: the newest act.
      await setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW })
      await new Promise(r => setTimeout(r, 20))
      expect(await removeOnpremCredential(m.iid, m.orgId, 'pin')).toBe(true)
    })
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: false } })).toBe(0)
    await fullPassNext()
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    // D moves to the server: it holds D and is D's home again. Its feed delivers no PIN of D: the removal took it.
    await ServerNode.updateOne({ _id: m.nodeId }, { $addToSet: { orgIds: oid(dId) } })
    await OrgHome.collection.updateOne({ orgId: oid(dId) } as any, { $set: { home: m.nodeId } })
    forgetAllHomes()
    await fullPassNext()
    await m.down()
    expect(await localPin(m.iid)).toBeNull()
    expect(await tillRefuses(dId, '0008', PIN)).toBe('pin_not_set')
  })

  it('mend 5, ruling 1: a removal from a server takes the row of an org no server holds today too', async () => {
    const m = await aLinkedServerWithAPin()
    const node: any = await ServerNode.findById(m.nodeId).lean()
    await asGlobal(async () => {
      const org = await createTestOrg({ slug: `none-${randomBytes(3).toString('hex')}` } as any)
      await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode: '0010' } as any)
      await OnpremCredential.create({ identityId: m.identity._id, orgId: org._id, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() - 60_000) })
      const now = new Date()
      const removal = { iid: m.iid, org: m.orgId, kind: 'pin', tv: 0, setAt: now.toISOString(), sealed: null, pinSetAt: new Date(now.getTime() - 30_000).toISOString(), pinClock: 'here' }
      expect((await receiveCredentials(node, [removal], now.toISOString(), now)).results).toEqual([{ outcome: 'removed' }])
      expect(await OnpremCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: false } })).toBe(0)
    })
  })

  it('mend 5, ruling 2 (P14): a removal naming a PIN dated a year ahead is clamped, not refused: the PIN lgrai.app held before it does not come back at the till', async () => {
    const m = await aLinkedServerWithAPin(false)
    // lgrai.app holds a PIN for the shop, delivered to the till.
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: PIN, currentPassword: GLOBAL_PW }))
    await fullPassNext()
    await m.down()
    expect(await signsIn(m.orgId, '0007', PIN)).toBe(m.identity.email)
    // A PIN set at the till while its clock was a year ahead (since set right). A SET dated ahead is still refused
    // (`future_set_at`): it works at this server only, and its card says `clock_ahead`.
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    await LocalCredential.updateOne({ identityId: m.iid, kind: 'pin' }, { $set: { setAt: new Date(Date.now() + 365 * 24 * 3600_000) } })
    expect(await m.up()).toBe('sent')
    expect(await pinCloudOf(m.iid)).toBe('clock_ahead')
    await fullPassNext()
    await m.down()
    expect(await signsIn(m.orgId, '0007', SERVER_PIN)).toBe(m.identity.email)
    // Removed at the till: the removal names that PIN, a year ahead. Clamped, it takes lgrai.app's older PIN too.
    await removePin(m.iid)
    const answers: unknown[] = []
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    expect(answers).toEqual([[{ outcome: 'removed' }]])
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: false } })).toBe(0)
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).lean()
    expect(kept.removedAt.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 60_000)
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toEqual([])
    await fullPassNext()
    await m.down()
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
    expect(await tillRefuses(m.orgId, '0007', PIN)).toBe('pin_not_set')
    // Nothing is dated a year ahead: a set on the account page then is at most five minutes ahead.
    const { setAt } = await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: '615273', currentPassword: GLOBAL_PW }))
    expect(setAt.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 1)
  })

  it('mend 5, ruling 3 (P15): a newer PIN of an org whose membership ended is not kept_newer: the feed delivers it dead, so the PIN set here is taken and stays', async () => {
    const m = await aLinkedServerWithAPin()
    await new Promise(r => setTimeout(r, 30))
    const org2Id = await aSecondOrgOnTheServer(m)
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: org2Id, kind: 'pin', secret: PIN, currentPassword: GLOBAL_PW }))
    await User.collection.updateOne({ identityId: oid(m.iid), orgId: oid(org2Id) } as any, { $set: { isActive: false } })
    const answers: unknown[] = []
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    // Taken for A; B's item is `not_a_member`. Not `kept_newer`: B's newer PIN reaches no till.
    expect((answers as any[][]).map(a => a.map(r => r.code ?? r.outcome).sort())).toEqual([['not_a_member', 'taken']])
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).select('+verifier').lean()
    expect(await Bun.password.verify(SERVER_PIN, kept.verifier)).toBe(true)
    expect(await pinCloudOf(m.iid)).toBe('held')
    await m.down()
    await fullPassNext()
    await m.down()
    expect(await signsIn(m.orgId, '0007', SERVER_PIN)).toBe(m.identity.email)
  })

  /** A PIN held by lgrai.app and the till, removed at the till; then a newer PIN set on lgrai.app for the shop. */
  const removedHereThenNewerThere = async () => {
    const m = await aLinkedServerWithAPin()
    expect(await m.up()).toBe('sent')
    await m.down()
    expect(((await NodeState.findById('credential-feed').lean()) as any).value.fullAt).toBeTruthy()
    await removePin(m.iid)
    await new Promise(r => setTimeout(r, 30))
    await asGlobal(() => setOnpremCredential({ identityId: m.iid, orgId: m.orgId, kind: 'pin', secret: PIN, currentPassword: GLOBAL_PW }))
    return m
  }

  it('mend 5, ruling 4: a removal answered kept_newer (a newer PIN the feed delivers live): the server forgets its cursor, and the feed brings that PIN', async () => {
    const m = await removedHereThenNewerThere()
    const answers: unknown[] = []
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    expect(answers).toEqual([[{ outcome: 'kept_newer' }]])
    expect(((await NodeState.findById('credential-feed').lean()) as any).value.fullAt).toBeNull()
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
    await m.down()
    expect(await signsIn(m.orgId, '0007', PIN)).toBe(m.identity.email)
  })

  it('mend 5, ruling 3: a removal is kept_newer only for a newer PIN the feed delivers live: one set before a sign-out everywhere is not', async () => {
    const m = await removedHereThenNewerThere()
    // The person signs out everywhere: the newer PIN is at an old version, and the feed delivers it dead.
    await Identity.collection.updateOne({ _id: oid(m.iid) } as any, { $inc: { tokenVersion: 1 } })
    const answers: unknown[] = []
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    expect(answers).toEqual([[{ outcome: 'removed' }]])
  })

  // ── Mend 6 ──────────────────────────────────────────────────────────────────────────────────

  /** POST /node/v1/credentials as server `m`, with items of its making. */
  const sendAs = (m: Awaited<ReturnType<typeof aLinkedServerWithAPin>>, items: unknown[]) =>
    asGlobal(async () => (await (await call(m.app, 'POST', '/api/node/v1/credentials', m.token.token, { now: new Date().toISOString(), items })).json()).results)
  const aRemovalOf = (iid: string, org: string) => {
    const now = new Date().toISOString()
    return { iid, org, kind: 'pin', tv: 0, setAt: now, sealed: null, pinSetAt: now, pinClock: 'here' }
  }
  const liveRowsOf = async (iid: string) =>
    (await OnpremCredential.find({ identityId: iid, kind: 'pin' }).lean()).map((r: any) => `${String(r.orgId)}:${r.removedAt ? 'removed' : 'live'}`).sort()

  it('mend 6, ruling 1 (rv6): a server removes only for a person tied to it: a stranger\'s removal is refused, every org\'s row stays, and no tombstone is planted', async () => {
    const m = await aLinkedServerWithAPin(false)
    // Another tenant: Q is a member of E (on its own server S2) and of C (on no server), never of this server's org.
    const q = await asGlobal(async () => {
      const orgE: any = await createTestOrg({ slug: `ten-e-${randomBytes(3).toString('hex')}` } as any)
      const orgC: any = await createTestOrg({ slug: `ten-c-${randomBytes(3).toString('hex')}` } as any)
      const person: any = await Identity.create({ email: `q-${randomBytes(3).toString('hex')}@other.test`, firstName: 'Q', lastName: 'Y', password: await Bun.password.hash(GLOBAL_PW), passwordSetBy: 'self' })
      const qE: any = await createTestUser(orgE._id, { role: 'admin', identityId: person._id, email: person.email, operatorCode: '0101' } as any)
      await createTestUser(orgC._id, { role: 'admin', identityId: person._id, email: person.email, operatorCode: '0102' } as any)
      const stub2 = makeNodeStub()
      const { code } = await mintNodeEnrollmentCode(String(orgE._id), String(qE._id))
      await enrollNode({ ...nodeEnrollBody(stub2, ENROLL), code } as any, [ENROLL])
      const verifier = await Bun.password.hash(PIN, { algorithm: 'argon2id' })
      const setAt = new Date(Date.now() - 60_000)
      for (const org of [orgE, orgC]) await OnpremCredential.create({ identityId: person._id, orgId: org._id, kind: 'pin', verifier, tvAtSet: 0, setAt })
      return { iid: String(person._id), e: String(orgE._id), c: String(orgC._id), s2: stub2.nodeId }
    })
    expect(q.s2).not.toBe(m.nodeId)
    const before = await liveRowsOf(q.iid)
    expect(before).toEqual([`${q.c}:live`, `${q.e}:live`].sort())
    // This server names Q for its own org: refused, with the answer an unknown person gets.
    expect(await sendAs(m, [aRemovalOf(q.iid, m.orgId), aRemovalOf('aaaaaaaaaaaaaaaaaaaaaaaa', m.orgId)]))
      .toEqual([{ outcome: 'refused', code: 'not_a_member' }, { outcome: 'refused', code: 'not_a_member' }])
    expect(await liveRowsOf(q.iid)).toEqual(before)
    expect(await OnpremCredential.countDocuments({ orgId: m.orgId })).toBe(0)
  })

  it('mend 7, ruling 1 (rv7 G1): the tie is a membership of the org the removal names: an org the server still lists but is no longer home of ties no one', async () => {
    const m = await aLinkedServerWithAPin(false)
    // Q is a member of E (on its own server S2), of C (on no server) and of Y, which this server still LISTS (an old
    // copy after Y moved back to lgrai.app) but is not home of; never of this server's org.
    const q = await asGlobal(async () => {
      const orgs: any[] = []
      for (const slug of ['ten-e', 'ten-c', 'ten-y']) orgs.push(await createTestOrg({ slug: `${slug}-${randomBytes(3).toString('hex')}` } as any))
      const [orgE, orgC, orgY] = orgs
      const person: any = await Identity.create({ email: `q-${randomBytes(3).toString('hex')}@other.test`, firstName: 'Q', lastName: 'Y', password: await Bun.password.hash(GLOBAL_PW), passwordSetBy: 'self' })
      const members: any[] = []
      for (const [i, org] of orgs.entries()) members.push(await createTestUser(org._id, { role: 'admin', identityId: person._id, email: person.email, operatorCode: `010${i + 1}` } as any))
      const stub2 = makeNodeStub()
      const { code } = await mintNodeEnrollmentCode(String(orgE._id), String(members[0]._id))
      await enrollNode({ ...nodeEnrollBody(stub2, ENROLL), code } as any, [ENROLL])
      const verifier = await Bun.password.hash(PIN, { algorithm: 'argon2id' })
      const setAt = new Date(Date.now() - 60_000)
      for (const org of [orgE, orgC]) await OnpremCredential.create({ identityId: person._id, orgId: org._id, kind: 'pin', verifier, tvAtSet: 0, setAt })
      await ServerNode.updateOne({ _id: m.nodeId }, { $addToSet: { orgIds: orgY._id } })
      return { iid: String(person._id), e: String(orgE._id), c: String(orgC._id), y: String(orgY._id) }
    })
    const s1: any = await ServerNode.findById(m.nodeId).lean()
    expect(s1.orgIds.map(String)).toContain(q.y)
    expect(await OrgHome.countDocuments({ orgId: q.y, home: m.nodeId })).toBe(0)
    const before = await liveRowsOf(q.iid)
    expect(before).toEqual([`${q.c}:live`, `${q.e}:live`].sort())
    // Named for this server's own org, where Q holds no membership: refused, every row stays, and no tombstone in it.
    expect(await sendAs(m, [aRemovalOf(q.iid, m.orgId)])).toEqual([{ outcome: 'refused', code: 'not_a_member' }])
    expect(await liveRowsOf(q.iid)).toEqual(before)
    expect(await OnpremCredential.countDocuments({ orgId: m.orgId })).toBe(0)
    // Named for Y itself: not this server's to name (`org_not_on_node`), so it removes nothing either.
    expect(await sendAs(m, [aRemovalOf(q.iid, q.y)])).toEqual([{ outcome: 'refused', code: 'org_not_on_node' }])
    expect(await liveRowsOf(q.iid)).toEqual(before)
  })

  it('mend 6, ruling 1: a person whose membership just ended still removes at the till, on every server', async () => {
    const m = await aLinkedServerWithAPin()
    expect(await m.up()).toBe('sent')
    const cId = await asGlobal(async () => {
      const org: any = await createTestOrg({ slug: `none-${randomBytes(3).toString('hex')}` } as any)
      await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode: '0010' } as any)
      await OnpremCredential.create({ identityId: m.identity._id, orgId: org._id, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() - 60_000) })
      return String(org._id)
    })
    expect(await liveRowsOf(m.iid)).toEqual([`${cId}:live`, `${m.orgId}:live`].sort())
    await User.collection.updateOne({ identityId: oid(m.iid), orgId: oid(m.orgId) } as any, { $set: { isActive: false } })
    await removePin(m.iid)
    const answers: unknown[] = []
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    expect(answers).toEqual([[{ outcome: 'removed' }]])
    expect(await liveRowsOf(m.iid)).toEqual([`${cId}:removed`, `${m.orgId}:removed`].sort())
    expect(((await NodeState.findById('credential-up').lean()) as any).value.removals).toEqual([])
  })

  it('mend 6, ruling 3: a removal on the account page whose rows are all of orgs no server holds still wins over an older PIN sent up', async () => {
    // The PIN is set at the till; before it goes up, the person removes their PIN on lgrai.app, which held one only for
    // C, an org no server holds: outside the register's rows, so mend 5 read no removal there and took the older PIN.
    const m = await aLinkedServerWithAPin()
    const cId = await asGlobal(async () => {
      const org: any = await createTestOrg({ slug: `none-${randomBytes(3).toString('hex')}` } as any)
      await createTestUser(org._id, { role: 'admin', identityId: m.identity._id, email: m.identity.email, operatorCode: '0010' } as any)
      await OnpremCredential.create({ identityId: m.identity._id, orgId: org._id, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() - 60_000) })
      return String(org._id)
    })
    await new Promise(r => setTimeout(r, 20))
    const removed = await asGlobal(async () => (await (await call(m.app, 'DELETE', `/api/auth/onprem/${m.orgId}/pin`, m.session)).json()).removed)
    expect(removed).toBe(true)
    expect(await liveRowsOf(m.iid)).toEqual([`${cId}:removed`])
    const answers: unknown[] = []
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    expect(answers).toEqual([[{ outcome: 'refused', code: 'removed' }]])
    expect(await OnpremCredential.countDocuments({ identityId: m.iid, removedAt: { $exists: false } })).toBe(0)
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
    expect(await pinCloudOf(m.iid)).toBe('removed_on_lgrai')
  })

  /**
   * Mend 6, ruling 4: a write to the org's row lands between lgrai.app's judging of a PIN and its write (the upsert's
   * duplicate key). `landing` is that write, made as the PIN's write goes.
   */
  const withAWriteLanding = async <T>(landing: () => Promise<unknown>, f: () => Promise<T>): Promise<T> => {
    const model: any = OnpremCredential
    const original = model.updateOne
    let once = false
    model.updateOne = function (this: unknown, ...args: any[]) {
      if (once || !args[2]?.upsert || !args[1]?.$set?.srcSetAt) return original.apply(model, args)
      once = true
      return { exec: async () => { await landing(); return original.apply(model, args).exec() } }
    }
    try {
      return await f()
    } finally {
      model.updateOne = original
    }
  }

  it('mend 6, ruling 4: a write landing during the judging is answered as the judging answers: a removal wins, a newer live PIN is kept_newer', async () => {
    const m = await aLinkedServerWithAPin()
    const verifier = await Bun.password.hash(PIN, { algorithm: 'argon2id' })
    const ahead = () => new Date(Date.now() + 60_000)
    // A removal on the account page lands: `removed`, and the PIN goes here too.
    const answers: unknown[] = []
    await withAWriteLanding(
      () => OnpremCredential.collection.insertOne({ identityId: oid(m.iid), orgId: oid(m.orgId), kind: 'pin', tvAtSet: 0, setAt: ahead(), removedAt: ahead() } as any),
      async () => expect(await m.up(answersTo(m, answers))).toBe('sent'),
    )
    expect(answers).toEqual([[{ outcome: 'refused', code: 'removed' }]])
    expect(await LocalCredential.countDocuments({ identityId: m.iid })).toBe(0)
    // A newer PIN the feed delivers live lands: `kept_newer`, and the feed brings it.
    await OnpremCredential.deleteMany({ identityId: m.iid })
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    answers.length = 0
    await withAWriteLanding(
      () => OnpremCredential.collection.insertOne({ identityId: oid(m.iid), orgId: oid(m.orgId), kind: 'pin', verifier, tvAtSet: 0, setAt: ahead() } as any),
      async () => expect(await m.up(answersTo(m, answers))).toBe('sent'),
    )
    expect(answers).toEqual([[{ outcome: 'kept_newer' }]])
    expect(await pinCloudOf(m.iid)).toBe('cloud_newer')
  })

  it('mend 6, ruling 4: a newer row the feed delivers dead (set at an older version) is no PIN: the PIN set here replaces it, never kept_newer', async () => {
    const m = await aLinkedServerWithAPin(false)
    // lgrai.app's row of the shop, set a minute ahead at version 0; then the person signs out everywhere (version 1).
    await asGlobal(async () => OnpremCredential.create({ identityId: m.identity._id, orgId: m.orgId, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() + 60_000) }))
    await Identity.collection.updateOne({ _id: oid(m.iid) } as any, { $inc: { tokenVersion: 1 } })
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    const answers: any[] = []
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    expect(answers.map(a => a.map((r: any) => r.outcome))).toEqual([['taken']])
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).select('+verifier').lean()
    expect([kept.tvAtSet, await Bun.password.verify(SERVER_PIN, kept.verifier)]).toEqual([1, true])
    expect(await pinCloudOf(m.iid)).toBe('held')
    await m.down()
    expect(await signsIn(m.orgId, '0007', SERVER_PIN)).toBe(m.identity.email)
  })

  it('mend 7, ruling 2: a write landing between the re-read of the org\'s row and its replace is `raced`; the server sends the PIN again and the next round takes it', async () => {
    const m = await aLinkedServerWithAPin(false)
    // As above: lgrai.app's row of the shop is newer but dead (version 0, the person is at 1), so the PIN set here
    // goes through the duplicate key, the re-read and the replace of that row as read.
    await asGlobal(async () => OnpremCredential.create({ identityId: m.identity._id, orgId: m.orgId, kind: 'pin', verifier: await Bun.password.hash(PIN, { algorithm: 'argon2id' }), tvAtSet: 0, setAt: new Date(Date.now() + 60_000) }))
    await Identity.collection.updateOne({ _id: oid(m.iid) } as any, { $inc: { tokenVersion: 1 } })
    await setPin(m.iid, GLOBAL_PW, SERVER_PIN)
    // The replace (no upsert, by the row's `_id`): another write to the row (still dead, dated later) lands first.
    const model: any = OnpremCredential
    const original = model.updateOne
    let landed = 0
    model.updateOne = function (this: unknown, ...args: any[]) {
      if (landed || args[2]?.upsert || !args[0]?._id || !args[1]?.$set?.srcSetAt) return original.apply(model, args)
      landed++
      return { exec: async () => {
        await OnpremCredential.collection.updateOne({ _id: args[0]._id } as any, { $set: { setAt: new Date(Date.now() + 90_000) } })
        return original.apply(model, args).exec()
      } }
    }
    const answers: any[] = []
    try {
      expect(await m.up(answersTo(m, answers))).toBe('sent')
    } finally {
      model.updateOne = original
    }
    expect(landed).toBe(1)
    expect(answers).toEqual([[{ outcome: 'refused', code: 'raced' }]])
    // Not answered for: the PIN stays here unmarked, and lgrai.app's row is the write that landed, untouched.
    const here: any = await LocalCredential.findOne({ identityId: m.iid, kind: 'pin' }).lean()
    expect([here.upAt ?? null, here.upRefused ?? null]).toEqual([null, null])
    expect(((await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).lean()) as any).tvAtSet).toBe(0)
    // The next round sends it again, and lgrai.app judges it again: taken.
    answers.length = 0
    expect(await m.up(answersTo(m, answers))).toBe('sent')
    expect(answers.map(a => a.map((r: any) => r.outcome))).toEqual([['taken']])
    const kept: any = await OnpremCredential.findOne({ identityId: m.iid, orgId: m.orgId }).select('+verifier').lean()
    expect([kept.tvAtSet, await Bun.password.verify(SERVER_PIN, kept.verifier)]).toEqual([1, true])
    expect(await pinCloudOf(m.iid)).toBe('held')
    await m.down()
    expect(await signsIn(m.orgId, '0007', SERVER_PIN)).toBe(m.identity.email)
  })
})

describe('#1444: a person with no password proves an on-prem credential with a code mailed to their proven address', () => {
  let mailbox: Mailbox
  beforeAll(() => { mailbox = openMailbox() })
  afterAll(() => { mailbox?.close() })

  /** A person who signs in with Google only: no password, a confirmed link, and (unless said) a proven address. */
  async function aGoogleOnlyPerson(proven = true) {
    const s = await aShopWithAServer()
    await Identity.updateOne({ _id: s.identity._id }, {
      $unset: { password: 1, passwordSetBy: 1 },
      $set: { emailVerified: proven, oauthProviders: [{ provider: 'google', providerId: `g-${randomBytes(4).toString('hex')}`, verified: true }] },
    })
    const put = (kind: string, body: unknown) => call(s.app, 'PUT', `/api/auth/onprem/${s.orgId}/${kind}`, s.session, body)
    const askCode = (kind = 'pin', org = s.orgId) => call(s.app, 'POST', '/api/auth/onprem/code', s.session, { org, kind })
    const codes = () => OnpremCredential.countDocuments({ identityId: s.identity._id })
    return { ...s, put, askCode, codes }
  }
  const answer = async (res: Response) => [res.status, (await res.json()).code]

  it('a stolen session alone sets nothing; with the code mailed to the proven address it sets the PIN, once', async () => {
    const g = await aGoogleOnlyPerson()
    expect((await (await call(g.app, 'GET', '/api/auth/onprem', g.session)).json()).hasPassword).toBe(false)
    expect(await answer(await g.put('pin', { secret: PIN }))).toEqual([403, 'code_required'])
    expect(await answer(await g.put('pin', { secret: PIN, code: 'ABCD-2345' }))).toEqual([403, 'code_spent'])
    expect(await g.codes()).toBe(0)

    expect((await call(g.app, 'POST', '/api/auth/onprem/code', undefined, { org: g.orgId, kind: 'pin' })).status).toBe(401)
    // Mend 1 (ruling 5): only for an org the person is a member of, and the mail names the org and what the code sets.
    const other = await createTestOrg({ slug: `other-${randomBytes(3).toString('hex')}` } as any)
    expect(await answer(await g.askCode('pin', String(other._id)))).toEqual([404, 'not_a_member'])
    const asked = await g.askCode()
    expect(asked.status).toBe(200)
    expect((await asked.json()).sentTo).toBe(g.identity.email)
    const mail = JSON.stringify(mailbox.sent.at(-1))
    expect(mail).toContain('a PIN for the till')
    expect(mail).toContain(`the on-prem server of ${g.org.name}`)
    expect(mail).not.toContain('a local password')
    const code = mailbox.confirmationCode(g.identity.email)!
    expect(code).toHaveLength(8)
    // In no answer and no log; stored only as its HMAC.
    const token: any = await AuthToken.findOne({ identityId: g.identity._id, purpose: 'onprem_credential' }).lean()
    expect(JSON.stringify(token)).not.toContain(code)

    expect(await answer(await g.put('pin', { secret: PIN, code: code === 'ABCD2345' ? 'ABCD2346' : 'ABCD2345' }))).toEqual([403, 'wrong_code'])
    // A refused PIN spends no code.
    expect(await answer(await g.put('pin', { secret: '123456', code }))).toEqual([422, 'pin_rule'])
    expect((await g.put('pin', { secret: PIN, code: `${code.slice(0, 4)}-${code.slice(4)}` })).status).toBe(200)
    expect(await g.codes()).toBe(1)
    expect(await answer(await g.put('password', { secret: LOCAL_PW, code }))).toEqual([403, 'code_spent'])

    // A local password takes its own code: one mailed for a PIN does not set it, and its mail says "a local password".
    expect((await g.askCode('pin')).status).toBe(200)
    expect(await answer(await g.put('password', { secret: LOCAL_PW, code: mailbox.confirmationCode(g.identity.email) }))).toEqual([403, 'code_spent'])
    expect((await g.askCode('password')).status).toBe(200)
    expect(JSON.stringify(mailbox.sent.at(-1))).toContain('a local password')
    expect((await g.put('password', { secret: LOCAL_PW, code: mailbox.confirmationCode(g.identity.email) })).status).toBe(200)
    expect(await g.codes()).toBe(2)
  })

  it('an unproven address gets no code and sets nothing; a person with a password is told it proves it', async () => {
    const g = await aGoogleOnlyPerson(false)
    const before = mailbox.sent.length
    expect(await answer(await g.askCode())).toEqual([409, 'confirm_current_address'])
    expect(await answer(await g.put('pin', { secret: PIN, code: 'ABCD2345' }))).toEqual([409, 'confirm_current_address'])
    expect(mailbox.sent.length).toBe(before)
    expect(await g.codes()).toBe(0)

    const s = await aShopWithAServer()
    expect(await answer(await call(s.app, 'POST', '/api/auth/onprem/code', s.session, { org: s.orgId, kind: 'pin' }))).toEqual([409, 'password_proves'])
  })

  it('mend 2, ruling 7: a code mailed for one org is refused for another org of the person, on the same server', async () => {
    const g = await aGoogleOnlyPerson()
    const orgB = await createTestOrg({ slug: `b-${randomBytes(3).toString('hex')}` } as any)
    await createTestUser(orgB._id, { role: 'admin', identityId: g.identity._id, email: g.identity.email, operatorCode: '0009' } as any)
    await ServerNode.updateOne({ _id: g.nodeId }, { $addToSet: { orgIds: orgB._id } })
    expect((await g.askCode('pin', g.orgId)).status).toBe(200)
    const code = mailbox.confirmationCode(g.identity.email)!
    const forB = await call(g.app, 'PUT', `/api/auth/onprem/${String(orgB._id)}/pin`, g.session, { secret: PIN, code })
    expect(await answer(forB)).toEqual([403, 'code_spent'])
    expect(await OnpremCredential.countDocuments({ identityId: g.identity._id, orgId: orgB._id })).toBe(0)
    expect((await g.put('pin', { secret: PIN, code })).status).toBe(200)
  })

  it('only the newest code works, five tries each, three a quarter of an hour, and a move of the version ends it', async () => {
    const g = await aGoogleOnlyPerson()
    expect((await g.askCode()).status).toBe(200)
    const first = mailbox.confirmationCode(g.identity.email)!
    expect((await g.askCode()).status).toBe(200)
    const second = mailbox.confirmationCode(g.identity.email)!
    if (first !== second) expect(await answer(await g.put('pin', { secret: PIN, code: first }))).toEqual([403, 'wrong_code'])
    for (let n = 0; n < 4; n++) await g.put('pin', { secret: PIN, code: 'ZZZZ2222' })
    expect(await answer(await g.put('pin', { secret: PIN, code: second }))).toEqual([429, 'code_attempts'])
    expect((await g.askCode()).status).toBe(200)
    expect(await answer(await g.askCode())).toEqual([429, 'code_limit'])

    // The newest code, after a password change or a sign-out everywhere moved the person's version: spent.
    await Identity.updateOne({ _id: g.identity._id }, { $inc: { tokenVersion: 1 } })
    const late = await captureRejection(setOnpremCredential({ identityId: String(g.identity._id), orgId: g.orgId, kind: 'pin', secret: PIN, code: mailbox.confirmationCode(g.identity.email) }))
    expect((late as any)?.code).toBe('code_spent')
    expect(await g.codes()).toBe(0)
  })
})
