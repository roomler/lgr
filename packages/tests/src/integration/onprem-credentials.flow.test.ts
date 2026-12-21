import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { createApiApp } from '../../../api/src/api.js'
import { AuthToken, Identity, LocalCredential, NodeState, OnpremCredential, OrgHome, ServerNode } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { login, sessionFor } from 'services/biz/auth.service'
import { ephemeralSigningKey, signJws } from 'services/biz/crypto/ed-jws'
import { generateSealKey, openSealed, sealTo } from 'services/biz/crypto/node-seal'
import { masterSealKey } from 'services/biz/node/node-seal-key'
import {
  CLOUD_SEAL_TYPE, cloudSealKey, cloudSealOf, cloudSealStatement, credentialAad, credentialFeedPass, credentialUpPass, receiveCredentials, setOnpremCredential, upAad,
} from 'services/biz/identity/onprem-credentials.service'
import { applyIdentityChanges } from 'services/biz/identity/identity-feed.service'
import { pinCloudOf, pinSignIn, forgetDesktopStreaks, removePin, setPin } from 'services/biz/identity/local-credentials.service'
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
  async function aLinkedServerWithAPin() {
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
    const down = () => credentialFeedPass(token, new Date(), cloudIn(s.app, []))
    const iid = String(s.identity._id)
    await setPin(iid, GLOBAL_PW, SERVER_PIN)
    return { ...s, iid, key, token, sent, up, down }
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
    const r = await asGlobal(() => receiveCredentials(A, [{ ...firstRound[0], sealed: null }]))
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
    const res = await asGlobal(async () => call(m.app, 'POST', '/api/node/v1/credentials', m.token.token, { items: [{ ...clear, sealed }] }))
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
    const send = (items: unknown[]) => asGlobal(async () => (await (await call(m.app, 'POST', '/api/node/v1/credentials', m.token.token, { items })).json()))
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
    // Not on a server: the routes are lgrai.app's. A server in clone alarm is refused whole.
    expect((await call(m.app, 'GET', '/api/node/v1/credential-seal', m.token.token)).status).toBe(404)
    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'interactive', bootNonces: ['a', 'b'] } } })
    const clone = await asGlobal(async () => call(m.app, 'POST', '/api/node/v1/credentials', m.token.token, { items: [] }))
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
    const askCode = () => call(s.app, 'POST', '/api/auth/onprem/code', s.session)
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

    expect((await call(g.app, 'POST', '/api/auth/onprem/code')).status).toBe(401)
    const asked = await g.askCode()
    expect(asked.status).toBe(200)
    expect((await asked.json()).sentTo).toBe(g.identity.email)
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

    // A local password takes its own code.
    expect((await g.askCode()).status).toBe(200)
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
    expect(await answer(await call(s.app, 'POST', '/api/auth/onprem/code', s.session))).toEqual([409, 'password_proves'])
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
