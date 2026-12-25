import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { Desktop, Identity, Invite, Invoice, Org, RefreshToken, Role, User } from 'db/models'
import { sessionFor, tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { REUSE_GRACE_MS } from 'services/biz/identity/refresh-token.service'
import { signNodeToken } from 'services/biz/node/node.service'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { handleDesktopMessage, handleDesktopOpen, handleDesktopClose } from '../../../api/src/websocket/desktop'
import { handleClose, handleMessage, handleOpen } from '../../../api/src/websocket/fiscal-bridge'
import { handleUplinkClose, handleUplinkMessage, handleUplinkOpen } from '../../../api/src/websocket/uplink'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { builtinRoleIdOf, createTestFiscalDevice, createTestOrg, createTestUser, createTestWarehouse } from '../helpers/factories'
import { forgetDevices, tillWorld } from '../helpers/till-world'
import { failReadsOf } from '../helpers/unread'

/**
 * #1628: a role that could not be READ is never answered as "no role". A read that failed is a 503
 * `role_check_unavailable` that says to try again, on every door that asks for a role, and nobody gets in on it; a role
 * that was read and is not there stays the 403 `no_role`. The same for the row a till's or a server's credential names.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const UNREAD = 'role_check_unavailable'
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
const PW = crypto.randomUUID()
let app: Elysia
let restore: (() => void) | null = null
let seq = 0

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 120_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  restore?.()
  restore = null
  forgetDevices()
  await clearCollections()
}, 30_000)

const unread = (collection = 'roles') => { restore?.(); restore = failReadsOf(collection) }
const readAgain = () => { restore?.(); restore = null }

async function call(method: string, path: string, o: { token?: string; body?: unknown; refresh?: string } = {}) {
  const res = await app.handle(new Request(`http://localhost/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.refresh ? { cookie: `__Host-refresh=${o.refresh}` } : {}),
    },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  }))
  return { status: res.status, json: await res.json().catch(() => null) as any, cookies: res.headers.getSetCookie() }
}

/** A person with a role, and a session of theirs; what the process remembers of them is forgotten. */
async function person(role = 'admin') {
  const org = await createTestOrg()
  const email = `p${++seq}@unread.test`
  const identity = await Identity.create({ email, firstName: 'Ana', lastName: 'Unread', password: await Bun.password.hash(PW), passwordSetBy: 'self', isActive: true } as any)
  const user = await createTestUser(org._id, { role, email, identityId: identity._id, isActive: true } as any)
  const token: string = await signer.sign(await sessionFor(user as any, identity as any))
  const forget = () => { forgetMember(user._id); forgetRole((user as any).roleId) }
  forget()
  return { org, orgId: String(org._id), user, identity, email, token, forget }
}

function fakeWs() {
  const sent: any[] = []
  const closed: Array<{ code?: number; reason?: string }> = []
  return { raw: { id: Math.random() }, send: (s: string) => { sent.push(JSON.parse(s)) }, close: (code?: number, reason?: string) => { closed.push({ code, reason }) }, sent, closed }
}

describe('the guard of every org route', () => {
  for (const collection of ['roles', 'users']) {
    it(`a read of ${collection} that fails is a 503 that says to try again, and the next request passes`, async () => {
      const p = await person()
      unread(collection)
      const refused = await call('GET', `/org/${p.orgId}/roles`, { token: p.token })
      expect(refused.status).toBe(503)
      expect(refused.json).toMatchObject({ code: UNREAD })
      expect(refused.json.message).toMatch(/again/)
      // In our words: nothing of the driver's.
      expect(JSON.stringify(refused.json)).not.toMatch(/127\.0\.0\.1|connection \d/)
      readAgain()
      expect((await call('GET', `/org/${p.orgId}/roles`, { token: p.token })).status).toBe(200)
    })
  }

  it('a role read and not there stays 403 `no_role`', async () => {
    const p = await person()
    await User.updateOne({ _id: p.user._id }, { $unset: { roleId: 1 } }).exec()
    p.forget()
    const res = await call('GET', `/org/${p.orgId}/roles`, { token: p.token })
    expect(res.status).toBe(403)
    expect(res.json.code).toBe('no_role')
  })

  it('a role that is gone stays 403 `no_role`', async () => {
    const p = await person()
    await Role.deleteOne({ _id: (p.user as any).roleId }).exec()
    p.forget()
    expect((await call('GET', `/org/${p.orgId}/roles`, { token: p.token })).json.code).toBe('no_role')
  })

  it("another org's route stays the tenant guard's 403, and a request with no session a 401", async () => {
    const p = await person()
    const other = await createTestOrg()
    unread()
    expect((await call('GET', `/org/${String(other._id)}/roles`, { token: p.token })).status).toBe(403)
    expect((await call('GET', `/org/${p.orgId}/roles`)).status).toBe(401)
  })
})

describe('what the web app asks', () => {
  it('`/auth/me` never says a person holds nothing when their role could not be read', async () => {
    const p = await person()
    unread()
    const res = await call('GET', '/auth/me', { token: p.token })
    expect(res.status).toBe(503)
    expect(res.json.code).toBe(UNREAD)
    readAgain()
    expect((await call('GET', '/auth/me', { token: p.token })).json.access.all).toBe(true)
  })

  it('a door that asks for no role is open meanwhile: signing out', async () => {
    const p = await person()
    unread()
    expect((await call('POST', '/auth/logout', { token: p.token })).status).toBe(200)
  })

  it('a sign-in is told to try again, never that the password was wrong, and nothing is counted against it', async () => {
    const p = await person()
    unread()
    const res = await call('POST', '/auth/login', { body: { username: p.email, password: PW } })
    expect(res.status).toBe(503)
    expect(res.json.code).toBe(UNREAD)
    expect(res.cookies.join()).not.toContain('__Host-auth')
    readAgain()
    const ok = await call('POST', '/auth/login', { body: { username: p.email, password: PW } })
    expect(ok.status).toBe(200)
    expect(ok.json.access.all).toBe(true)
  })

  it('a refresh is told to try again before its token is traded, so the browser stays signed in', async () => {
    const p = await person()
    const signedIn = await call('POST', '/auth/login', { body: { username: p.email, password: PW } })
    const refresh = /^__Host-refresh=([^;]*)/.exec(signedIn.cookies.find(c => c.startsWith('__Host-refresh='))!)![1]
    p.forget()
    unread()
    const res = await call('POST', '/auth/refresh', { token: signedIn.json.token, refresh })
    expect(res.status).toBe(503)
    expect(res.json.code).toBe(UNREAD)
    readAgain()
    // The browser asks again a minute later: past the grace, a token traded before would end the whole family.
    await RefreshToken.updateMany({ rotatedAt: { $ne: null } }, { $set: { rotatedAt: new Date(Date.now() - REUSE_GRACE_MS - 1000) } }).exec()
    const again = await call('POST', '/auth/refresh', { token: signedIn.json.token, refresh })
    expect(again.status).toBe(200)
    // The session names its role: without it the web app would take it for one that opens nothing.
    expect(JSON.parse(Buffer.from(again.json.token.split('.')[1], 'base64url').toString()).rid).toBeTruthy()
  })
})

describe('giving a role', () => {
  it("an invitation that names no role is not made with another one because the org's default could not be read", async () => {
    const p = await person()
    await Org.updateOne({ _id: p.org._id }, { $set: { 'settings.access.defaultRoleId': await builtinRoleIdOf(p.org._id, 'seller') } }).exec()
    expect((await call('GET', `/org/${p.orgId}/roles`, { token: p.token })).status).toBe(200) // the actor's own role is known
    unread()
    const res = await call('POST', `/org/${p.orgId}/invite`, { token: p.token, body: { targetEmail: 'new@unread.test' } })
    expect(res.status).toBe(503)
    expect(res.json.code).toBe(UNREAD)
    expect(await Invite.countDocuments({ orgId: p.org._id })).toBe(0)
  })

  it('a role named by id is "not found" only when it was read and is not there', async () => {
    const p = await person()
    const seller = await builtinRoleIdOf(p.org._id, 'seller')
    expect((await call('GET', `/org/${p.orgId}/roles/${seller}`, { token: p.token })).status).toBe(200)
    unread()
    const res = await call('GET', `/org/${p.orgId}/roles/${seller}`, { token: p.token })
    expect(res.status).toBe(503)
    expect(res.json.code).toBe(UNREAD)
    readAgain()
    expect((await call('GET', `/org/${p.orgId}/roles/${'0'.repeat(24)}`, { token: p.token })).status).toBe(404)
  })
})

describe('the till', () => {
  it('a sale is told to try again, and nothing is sold or printed; the same press then sells once', async () => {
    // The till world names routes without `/api`.
    const w = await tillWorld({ handle: (r: Request) => app.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) } as any)
    const key = crypto.randomUUID()
    forgetMember(w.user._id)
    forgetRole((w.user as any).roleId)
    unread()
    const { status, json } = await w.sell(1, {}, key)
    expect({ status, code: json?.code }).toEqual({ status: 503, code: UNREAD })
    readAgain()
    expect(await Invoice.countDocuments({ orgId: w.oid, type: 'cash_sale' })).toBe(0)
    expect(w.sim!.receipts.length).toBe(0)
    expect((await w.sell(1, {}, key)).status).toBe(200)
    expect(w.sim!.receipts.length).toBe(1)
  })
})

describe('the sockets', () => {
  async function device(over: Record<string, unknown> = {}) {
    const org = await createTestOrg()
    const wh = await createTestWarehouse(org._id)
    return { org, device: await createTestFiscalDevice(org._id, wh._id, over as any) }
  }
  const register = async (deviceNumber: string, orgId: unknown, token: string) => {
    const ws = fakeWs()
    handleOpen(ws)
    await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber, orgId: String(orgId), token })
    return ws
  }

  it("a browser's printer: told to try again, never that it has no permission (which it gives up on)", async () => {
    const { org, device: d } = await device()
    const user = await createTestUser(org._id, { role: 'admin' } as any)
    const token = await signer.sign(await tokenize(user as any))
    forgetMember(user._id)
    forgetRole((user as any).roleId)
    unread()
    const ws = await register(d.deviceNumber, org._id, token)
    expect(ws.sent.map(m => m.code ?? m.type)).toEqual([UNREAD])
    expect(ws.closed).toHaveLength(1)
    readAgain()
    const again = await register(d.deviceNumber, org._id, token)
    expect(again.sent.some(m => m.type === 'fiscal:bridge:registered')).toBe(true)
    await handleClose(again)
  })

  async function till() {
    const { org, device: d } = await device({ connectionType: 'desktop', manufacturer: 'datecs' })
    const desktop = await Desktop.create({
      orgId: org._id, name: 'Till', machineId: 'm', installationId: `i-${Math.random()}`, publicKey: 'x'.repeat(60), keyEpoch: 1, status: 'active', fiscalDeviceIds: [d._id],
    } as any)
    return { org, d, token: signDesktopToken({ desktopId: String(desktop._id), orgId: String(org._id), keyEpoch: 1 }).token }
  }
  // What the shell takes as final (`bridge.rs#is_fatal`): it gives its device up until LGR Desktop is restarted.
  const FINAL = ['device_not_assigned', 'device_not_found', 'desktop_revoked', 'key_rotated', 'unauthenticated', 'forbidden', 'org_mismatch', 'bridged_by_desktop']

  it("a till's own printer, its socket and its requests: its row unread is no refusal", async () => {
    const t = await till()
    unread('desktops')
    const bridge = await register(t.d.deviceNumber, t.org._id, t.token)
    expect(bridge.closed).toHaveLength(1)
    expect(FINAL).not.toContain(bridge.sent[0].code)

    const ws = fakeWs()
    handleDesktopOpen(ws)
    await handleDesktopMessage(ws, { type: 'desktop:auth', token: t.token })
    expect(ws.sent[0]).toMatchObject({ type: 'desktop:error', code: 'desktop_check_unavailable' })
    expect(ws.sent[0].message).not.toMatch(/127\.0\.0\.1/)
    expect(ws.closed).toHaveLength(1)
    await handleDesktopClose(ws)

    const http = await call('GET', '/desktop/v1/fiscal-devices', { token: t.token })
    expect(http.status).toBe(503)
    expect(http.json.code).toBe('desktop_check_unavailable')
    // A route that asks for no till is open meanwhile, as before.
    expect((await call('GET', '/health', { token: t.token })).status).toBe(200)

    readAgain()
    expect((await call('GET', '/desktop/v1/fiscal-devices', { token: t.token })).status).toBe(200)
    await Desktop.collection.updateMany({}, { $set: { status: 'revoked' } })
    expect((await call('GET', '/desktop/v1/fiscal-devices', { token: t.token })).json.code).toBe('desktop_revoked')
  })

  it("a server's requests and its uplink: its row unread is no refusal", async () => {
    const { token } = signNodeToken({ nodeId: 'master-aaaaaaaaaaaaaaaa', keyEpoch: 1 })
    unread('nodes')
    const http = await call('GET', '/node/v1/self', { token })
    expect(http.status).toBe(503)
    expect(http.json.code).toBe('server_check_unavailable')

    const ws = fakeWs()
    handleUplinkOpen(ws, 'interactive')
    await handleUplinkMessage(ws, JSON.stringify({ t: 'hello', v: 1, ch: 'interactive', token, bootNonce: 'boot-aaaaaaaa', versions: { app: '0.1.0', protocol: 1 } }))
    expect(ws.sent[0]).toMatchObject({ t: 'error', code: 'server_check_unavailable' })
    // Neither 4401 (authenticate again) nor 4403 (revoked: its registration is deleted): it comes back by itself.
    expect([4401, 4403]).not.toContain(ws.closed[0].code)
    await handleUplinkClose(ws)
    readAgain()
    expect((await call('GET', '/node/v1/self', { token })).status).toBe(401)
  })
})
