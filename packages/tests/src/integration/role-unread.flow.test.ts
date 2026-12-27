import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { AuditLog, Desktop, Identity, Invite, Invoice, Org, RefreshToken, Role, User } from 'db/models'
import { sessionFor, tokenize } from 'services/biz/auth.service'
import { accessAnswerFor, forgetMember, forgetRole } from 'services/biz/access/live'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { REUSE_GRACE_MS } from 'services/biz/identity/refresh-token.service'
import { administratorMembers } from 'services/biz/identity/session.service'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode, signNodeToken } from 'services/biz/node/node.service'
import { getOrCreateUser } from 'services/biz/oauth.service'
import { createApiApp } from '../../../api/src/api.js'
import { frontRefusal } from '../../../api/src/front/front-guard.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { handleDesktopMessage, handleDesktopOpen, handleDesktopClose } from '../../../api/src/websocket/desktop'
import { handleClose, handleMessage, handleOpen } from '../../../api/src/websocket/fiscal-bridge'
import { CLOSE, handleUplinkClose, handleUplinkMessage, handleUplinkOpen, tickConn } from '../../../api/src/websocket/uplink'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { openMailbox } from '../helpers/mailbox'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { builtinRoleIdOf, createTestFiscalDevice, createTestOrg, createTestUser, createTestWarehouse } from '../helpers/factories'
import { until } from '../helpers/receipt-world'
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

const unread = (collection = 'roles', which: Parameters<typeof failReadsOf>[1] = {}) => { restore?.(); restore = failReadsOf(collection, which) }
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
async function person(role = 'admin', over: Record<string, unknown> = {}) {
  const org = await createTestOrg()
  const email = `p${++seq}@unread.test`
  const identity = await Identity.create({ email, firstName: 'Ana', lastName: 'Unread', password: await Bun.password.hash(PW), passwordSetBy: 'self', isActive: true, emailVerified: true, ...over } as any)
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

/** The person's password now, in the clear. */
const passwordIs = async (id: unknown, given: string) => Bun.password.verify(given, (await Identity.findById(id).select('+password').lean().exec() as any).password)

describe('the role is asked first, before what cannot be undone', () => {
  it('a password: told to try again, and it is still the old one', async () => {
    const p = await person()
    unread()
    const res = await call('POST', '/auth/password', { token: p.token, body: { currentPassword: PW, newPassword: crypto.randomUUID() } })
    expect([res.status, res.json.code]).toEqual([503, UNREAD])
    expect(await passwordIs(p.identity._id, PW)).toBe(true)
  })

  it('an address and an invitation confirmed by a mailed code: before the code is looked at', async () => {
    const p = await person()
    unread()
    for (const path of ['/auth/email/confirm', '/invite/no-such-invitation/confirm']) {
      const res = await call('POST', path, { token: p.token, body: { code: 'ZZZZ-ZZZZ', oldCode: 'ZZZZ-ZZZZ', confirmation: 'ZZZZ-ZZZZ', newPassword: crypto.randomUUID() } })
      expect([path, res.status, res.json.code]).toEqual([path, 503, UNREAD])
    }
  })

  it('a name', async () => {
    const p = await person()
    unread()
    const res = await call('PUT', '/auth/profile', { token: p.token, body: { firstName: 'New', lastName: 'Name' } })
    expect([res.status, res.json.code]).toEqual([503, UNREAD])
    expect((await Identity.findById(p.identity._id).lean().exec() as any).firstName).toBe('Ana')
  })
})

describe('an invitation accepted', () => {
  /** An open invitation of another org as its Seller, for this address or for whoever holds the code. */
  async function invitation(targetEmail?: string) {
    const host = await person()
    const invite = await Invite.create({
      orgId: host.org._id, inviterId: host.user._id, code: `code-${++seq}-${'x'.repeat(16)}`, ...(targetEmail ? { targetEmail } : {}),
      assignRoleId: await builtinRoleIdOf(host.org._id, 'seller'), status: 'active', maxUses: 1, useCount: 0, expiresAt: new Date(Date.now() + 3_600_000),
    } as any)
    const members = async (): Promise<any[]> => User.find({ orgId: host.org._id, _id: { $ne: host.user._id } }).lean().exec()
    return { host, code: invite.code, members, uses: async () => (await Invite.findById(invite._id).lean().exec() as any).useCount }
  }

  it('whichever read of the role fails: nothing is done and it can be tried again, or the person has joined with the role and is told so', async () => {
    const answers: string[] = []
    // Counted from the first read of a role to past the last one, so every place it is read is one that fails.
    for (let after = 0; after < 20; after++) {
      const guest = await person()
      const inv = await invitation(guest.email)
      unread('roles', { after })
      const res = await call('POST', `/invite/${inv.code}/accept`, { token: guest.token })
      readAgain()
      const [member] = await inv.members()
      if (res.status >= 500) {
        answers.push('again')
        expect([after, member, await inv.uses()]).toEqual([after, undefined, 0])
        // The first two: the guest's own role, and the invitation's.
        if (after < 2) expect([after, res.status, res.json.code]).toEqual([after, 503, UNREAD])
        expect((await call('POST', `/invite/${inv.code}/accept`, { token: guest.token })).status).toBe(200)
        continue
      }
      expect([after, res.status, String(member?.roleId)]).toEqual([after, 200, await builtinRoleIdOf(inv.host.org._id, 'seller')])
      expect(member.roleHistory).toHaveLength(1)
      if (!res.json.needsOrgChoice) {
        answers.push('entered')
        break
      }
      // Joined, and not entered: signed in as the person, whose list has the org.
      answers.push('joined')
      const list = await call('GET', '/auth/orgs', { token: res.json.token })
      expect(list.json.orgs.map((o: any) => o.orgId)).toContain(inv.host.orgId)
      expect((await call('POST', '/auth/switch', { token: res.json.token, body: { orgId: inv.host.orgId } })).status).toBe(200)
    }
    expect([...new Set(answers)]).toEqual(['again', 'joined', 'entered'])
  }, 60_000)

  it('one that asks the address proven first: nothing is mailed, no code is spent and no password is set', async () => {
    const mailbox = openMailbox()
    try {
      const guest = await person('admin', { emailVerified: false })
      const inv = await invitation(guest.email)
      const NEW = crypto.randomUUID()
      unread('roles', { after: 1 }) // the guest's own role is read, the invitation's is not
      expect((await call('POST', `/invite/${inv.code}/accept`, { token: guest.token })).json.code).toBe(UNREAD)
      expect(mailbox.sent).toHaveLength(0)
      readAgain()
      expect((await call('POST', `/invite/${inv.code}/accept`, { token: guest.token })).json.joined).toBe('confirm')
      const body = { confirmation: mailbox.confirmationCode(guest.email), newPassword: NEW }
      unread() // the guest's own role is remembered by now
      const res = await call('POST', `/invite/${inv.code}/confirm`, { token: guest.token, body })
      expect([res.status, res.json.code]).toEqual([503, UNREAD])
      expect(await passwordIs(guest.identity._id, PW)).toBe(true)
      readAgain()
      // The same code again, with the role gone once the membership is made (read before the code, and by the write's own
      // check of what it names): joined, and told so.
      unread('roles', { after: 2 })
      const done = await call('POST', `/invite/${inv.code}/confirm`, { token: guest.token, body })
      readAgain()
      expect([done.status, done.json.needsOrgChoice]).toEqual([200, true])
      expect((await inv.members()).map(m => String(m.roleId))).toEqual([await builtinRoleIdOf(inv.host.org._id, 'seller')])
      expect((await call('GET', '/auth/orgs', { token: done.json.token })).status).toBe(200)
    } finally {
      mailbox.close()
    }
  })

  it('by registering, and by a provider: nobody is made, and the invitation is not used', async () => {
    const inv = await invitation()
    const email = `new${++seq}@unread.test`
    unread()
    const res = await call('POST', '/auth/register', { body: { email, username: `new${seq}`, password: PW, firstName: 'N', lastName: 'P', inviteCode: inv.code } })
    expect([res.status, res.json.code]).toEqual([503, UNREAD])
    const info = { provider: 'google', providerId: `g-${seq}`, email, emailVerified: true, name: 'New Person' }
    const thrown = await captureRejection(getOrCreateUser(info as any, (inv.host.org as any).slug, inv.code))
    expect(thrown?.code).toBe(UNREAD)
    expect([await inv.uses(), await Identity.countDocuments({ email }), (await inv.members()).length]).toEqual([0, 0, 0])
    readAgain()
    await getOrCreateUser(info as any, (inv.host.org as any).slug, inv.code)
    expect((await inv.members()).map(m => String(m.roleId))).toEqual([await builtinRoleIdOf(inv.host.org._id, 'seller')])
  })

  it('an org founded: it is there, and the founder picks it', async () => {
    const answers: string[] = []
    for (let after = 0; after < 20 && !answers.includes('entered'); after++) {
      const p = await person()
      const body = { name: 'Shop', slug: `shop-${++seq}-unread` }
      const found = () => call('POST', '/auth/orgs', { token: p.token, body })
      unread('roles', { after })
      const res = await found()
      readAgain()
      answers.push(res.status >= 500 ? 'again' : res.json.needsOrgChoice ? 'founded' : 'entered')
      const last = answers.at(-1)!
      expect([after, last, await Org.countDocuments({ slug: body.slug })]).toEqual([after, last, last === 'again' ? 0 : 1])
      if (last === 'again') expect((await found()).status).toBe(200)
      if (last === 'founded') expect((await call('GET', '/auth/orgs', { token: res.json.token })).json.orgs.map((o: any) => o.slug)).toContain(body.slug)
    }
    expect([...new Set(answers)]).toEqual(['again', 'founded', 'entered'])
  }, 60_000)
})

describe('giving a role', () => {
  it('a person an admin makes is there with the role named, or is not there: whichever read of the role fails', async () => {
    const answers: string[] = []
    for (let after = 0; after < 20 && !answers.includes('made'); after++) {
      const p = await person()
      const seller = await builtinRoleIdOf(p.org._id, 'seller')
      const body = { email: `made-${++seq}@unread.test`, username: `made-${seq}`, password: 'a-long-password-1', firstName: 'Made', lastName: 'Up', roleId: seller }
      const make = () => call('POST', `/org/${p.orgId}/user`, { token: p.token, body })
      unread('roles', { after })
      const res = await make()
      readAgain()
      const made: any = await User.findOne({ orgId: p.org._id, email: body.email }).lean().exec()
      answers.push(res.status >= 500 ? 'again' : 'made')
      if (res.status >= 500) {
        expect([after, made]).toEqual([after, null])
        // The first two: the admin's own role, and the one named. Then the check that a reference is the org's own, as it is saved.
        if (after < 2) expect([after, res.status, res.json.code]).toEqual([after, 503, UNREAD])
        expect((await make()).status).toBe(200)
        continue
      }
      expect([after, res.status, String(made?.roleId), made?.roleHistory?.length]).toEqual([after, 200, seller, 1])
      // The trail says which role was given, as when it is given to somebody who is there.
      // Written after the answer, which does not wait for it.
      let given: any
      await until(async () => !!(given = await AuditLog.findOne({ orgId: p.org._id, entityId: made._id, action: 'update', 'changes.field': 'role' }).lean().exec()), 'the trail of the role given')
      expect(given?.changes.map((c: any) => c.field)).toEqual(['role', 'caps'])
    }
    expect([...new Set(answers)]).toEqual(['again', 'made'])
  }, 60_000)

  it("a person added at once gets no other role because the org's default could not be read", async () => {
    const p = await person()
    const other = await createTestOrg()
    await createTestUser(other._id, { role: 'admin', email: p.email, identityId: p.identity._id, isActive: true } as any)
    const staff = await person()
    await User.updateOne({ _id: staff.user._id }, { $set: { orgId: other._id, roleId: await builtinRoleIdOf(other._id, 'member') } }).exec()
    await Org.updateOne({ _id: p.org._id }, { $set: { 'settings.access.defaultRoleId': await builtinRoleIdOf(p.org._id, 'seller') } }).exec()
    const add = () => call('POST', `/org/${p.orgId}/user/add-existing`, { token: p.token, body: { email: staff.email } })
    expect((await call('GET', `/org/${p.orgId}/roles`, { token: p.token })).status).toBe(200) // the actor's own role is known
    unread('roles', { times: 1 })
    const res = await add()
    readAgain()
    expect([res.status, res.json.code]).toEqual([503, UNREAD])
    expect(await User.countDocuments({ orgId: p.org._id })).toBe(1)
    expect((await add()).status).toBe(200)
    expect(String((await User.findOne({ orgId: p.org._id, identityId: staff.identity._id }).lean().exec() as any).roleId)).toBe(await builtinRoleIdOf(p.org._id, 'seller'))
  })

  it('who is an Administrator, and what a session being issued may do: not read is said, never "nobody" or "nothing"', async () => {
    const p = await person()
    const session = { id: String(p.user._id), orgId: p.orgId }
    unread()
    expect((await captureRejection(administratorMembers([p.user as any])))?.code).toBe(UNREAD)
    expect(await accessAnswerFor(session)).toBeUndefined()
    readAgain()
    expect([...(await administratorMembers([p.user as any]))]).toEqual([session.id])
    expect((await accessAnswerFor(session))?.all).toBe(true)
    await User.updateOne({ _id: p.user._id }, { $unset: { roleId: 1 } }).exec()
    p.forget()
    expect(await accessAnswerFor(session)).toBeNull()
  })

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
    // A route that asks for no till is open meanwhile, as before: the registration answers for itself.
    expect((await call('GET', '/health', { token: t.token })).status).toBe(200)
    expect((await call('POST', '/desktop/v1/token', { token: t.token, body: { assertion: 'x'.repeat(40) } })).json?.code).not.toBe('desktop_check_unavailable')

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
    expect((await call('POST', '/node/v1/token', { token, body: { assertion: 'x'.repeat(40) } })).json?.code).not.toBe('server_check_unavailable')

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

  it("a server's uplink, looked at every 30 s: closed to come back by itself, and welcomed then", async () => {
    const p = await person()
    const stub = makeNodeStub()
    const at = (path: string) => `https://lgrai.app/api/node/v1/${path}`
    const { code } = await mintNodeEnrollmentCode(p.orgId, String(p.user._id))
    await enrollNode({ ...nodeEnrollBody(stub, at('enroll')), code } as any, [at('enroll')])
    const token = async () => (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: at('token') }), [at('token')])).token
    const uplink = async () => {
      const ws = fakeWs()
      handleUplinkOpen(ws, 'interactive')
      await handleUplinkMessage(ws, JSON.stringify({ t: 'hello', v: 1, ch: 'interactive', token: await token(), bootNonce: 'boot-aaaaaaaa', versions: { app: '0.1.0', protocol: 1 } }))
      return ws
    }
    const ws = await uplink()
    expect(ws.closed).toEqual([])
    unread('nodes')
    await tickConn(ws)
    expect(ws.sent.at(-1)).toMatchObject({ t: 'error', code: 'server_check_unavailable' })
    expect(ws.closed.map(c => c.code)).toEqual([CLOSE.tryAgain])
    await handleUplinkClose(ws)
    readAgain()
    const back = await uplink()
    expect(back.sent.some(m => m.t === 'welcome')).toBe(true)
    await handleUplinkClose(back)
  })

  it("a shop's network (a master's LAN gate): a till whose row is unread is told to try again, and is not let in", async () => {
    const t = await till()
    const SECRET = 's'.repeat(40)
    const was = { role: config.node.role, secret: config.front.secret, hosts: config.front.hosts }
    const ask = async () => {
      const r = await frontRefusal(new Request('http://localhost/api/auth/me', { headers: { 'x-lgr-front': SECRET, 'x-lgr-source': 'lan', host: 'localhost', 'x-lgr-desktop-token': t.token } }))
      return r ? { status: r.status, ...(await r.json() as any) } : 'let in'
    }
    try {
      Object.assign(config.node, { role: 'master' })
      Object.assign(config.front, { secret: SECRET, hosts: ['localhost'] })
      expect(await ask()).toBe('let in')
      unread('desktops')
      expect(await ask()).toEqual({ status: 503, code: 'desktop_check_unavailable', message: expect.stringMatching(/try again/i) })
      readAgain()
      await Desktop.collection.updateMany({}, { $set: { status: 'revoked' } })
      expect(await ask()).toMatchObject({ code: 'desktop_revoked' })
    } finally {
      config.node.role = was.role
      Object.assign(config.front, { secret: was.secret, hosts: was.hosts })
    }
  })
})
