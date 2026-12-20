import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { mongoose } from 'db/connection'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createApiApp } from '../../../api/src/api.js'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { AuthToken, Code, Identity, RefreshToken, User } from 'db/models'
import { issueRefreshToken } from 'services/biz/identity/refresh-token.service'
import { inviteDao } from 'services/dao/invite.dao'
import { ACTIVATION_MISSES_MAX, codeDao } from 'services/dao/code.dao'
import { activatePerson } from 'services/biz/auth.service'
import { joinOrgByInvite } from 'services/biz/identity/account.service'
import { provenByProvider } from 'services/biz/identity/identity.service'
import { identityClaims } from 'services/biz/identity/session.service'
import { getOrCreateUser } from 'services/biz/oauth.service'

/**
 * #1411, mend 2: no credential that was not chosen by whoever proved the address makes an account live, or survives the
 * proof, by any channel.
 *
 * - Finding 1: Mallory, an administrator of org E, invites lena@x, registers at lena@x with her own password P, and
 *   switches the membership on. That made the PERSON live (`adminActivated`), unproven, with P: Mallory signed in as Lena
 *   and saw and accepted Lena's later invitations. Now the switch-on ends a registrant's password (and the sessions,
 *   refresh families and on-prem credentials with it) and mails the activation link, through which the address's reader
 *   chooses theirs. An administrator's or a migrated password is left as it is (the coordinator's ruling: 81 of
 *   production's 94 active people sign in with one at an unproven address). Defence in depth: an invitation pinned to an
 *   address is neither listed to nor accepted by an account at it whose password is its registrant's (`invite_address_unproven`).
 * - Finding 3: a membership's activation code is 256 bits, spent after five wrong codes, and the route is throttled.
 * - Findings 5 to 8: a person's link is checked before the password is hashed; a refused code is spent; a membership's
 *   link never rotates a proven person's credentials; a provider's first proof clears the memberships' own links.
 * - Finding 2 (the OAuth half): the org-slug OAuth path signs in through a membership's provider link, or its address,
 *   only as the person the membership names would sign in themselves.
 */

let app: Elysia
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const P = `mallory-${randomUUID()}`
const L = `lena-chose-${randomUUID()}`
const OWN = `own-password-${randomUUID()}`
let seq = 0
const next = (prefix: string) => `${prefix}-${++seq}-${randomBytes(2).toString('hex')}`

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}
const post = (path: string, body: unknown, token?: string) => call('POST', path, body, token)
const login = (username: string, password: string) => post('/api/auth/login', { username, password })
const codeOf = async (userId: unknown) => (await Code.findOne({ userId, type: 'user_activation' }).sort({ createdAt: -1 }).lean().exec())?.token
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const personOf = async (email: string): Promise<any> => Identity.findOne({ email }).select('+password').lean().exec()
/** A session naming only the person, as a sign-in gives one who has not chosen an org (what `/auth/orgs` takes). */
const personToken = async (identity: any): Promise<string> =>
  (signer as any).decorator.jwt.sign({ ...identityClaims(identity), exp: Math.floor(Date.now() / 1000) + 600 })

/** An org with its administrator: a person with a proven address and a password of their own, signed in. */
async function orgWithAdmin(label: string) {
  const org: any = await createTestOrg({ name: `${label} ${next('o')}` } as any)
  const email = `${next(label)}@admin.test`
  const identity: any = await Identity.create({
    email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'Ad', lastName: 'Min',
  })
  const member: any = await createTestUser(org._id, { email, identityId: identity._id } as any)
  const signedIn = await login(email, OWN)
  expect(signedIn.status).toBe(200)
  return { org, orgId: String(org._id), identity, member, token: signedIn.body.token as string }
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
}, 120_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

describe('#1411 finding 1: an administrator\'s switch-on ends the password whoever registered chose', () => {
  it('Mallory registers Lena into her own org and switches it on: P, its sessions and refresh families end, and Lena chooses her password by the link (the review\'s probe)', async () => {
    const E = await orgWithAdmin('mallory')
    const lena = `${next('lena')}@x.test`
    const inviteE: any = await inviteDao.createInvite({ orgId: E.orgId, inviterId: String(E.member._id), targetEmail: lena } as any)
    const reg = await post('/api/auth/register', { email: lena, username: next('lena'), password: P, firstName: 'Lena', lastName: 'L', inviteCode: inviteE.code })
    expect(reg.status).toBe(200)
    const before = await personOf(lena)
    expect([before.isActive, before.emailVerified, before.passwordSetBy]).toEqual([false, false, 'registration'])
    await issueRefreshToken(before._id, before.tokenVersion ?? 0, { ip: '203.0.113.9', userAgent: 'mallory' })

    // Mallory switches the membership on, from E's Users form.
    expect((await call('PUT', `/api/org/${E.orgId}/user/${reg.body.userId}`, { isActive: true }, E.token)).status).toBe(200)
    expect((await User.findById(reg.body.userId).lean().exec())!.isActive).toBe(true)
    const person = await personOf(lena)
    expect([person.isActive, person.emailVerified, person.password, person.passwordSetBy, person.tokenVersion])
      .toEqual([true, false, undefined, undefined, (before.tokenVersion ?? 0) + 1])
    expect(((await User.findById(reg.body.userId).select('+password').lean().exec()) as any).password).toBeUndefined()
    expect((await RefreshToken.find({ identityId: person._id }).lean().exec()).every(r => r.revokedAt instanceof Date)).toBe(true)

    // P signs in nowhere, by the person or by the org.
    expect((await login(lena, P)).status).toBe(401)
    expect((await post('/api/auth/login', { username: lena, password: P, orgSlug: E.org.slug })).status).toBe(401)

    // The link (the registration's, still open) is how the address's reader chooses the password.
    const code = await codeOf(reg.body.userId)
    expect(code).toHaveLength(43)
    const opened = await post('/api/auth/activate', { userId: reg.body.userId, token: code, newPassword: L })
    expect(opened.status).toBe(200)
    const proven = await personOf(lena)
    expect([proven.isActive, proven.emailVerified, proven.passwordSetBy]).toEqual([true, true, 'self'])
    expect((await login(lena, P)).status).toBe(401)
    expect((await login(lena, L)).status).toBe(200)

    // Lena's employer's invitation is hers: listed, and accepted.
    const X = await orgWithAdmin('employer')
    const inviteX: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: lena } as any)
    const listed = await call('GET', '/api/auth/orgs', undefined, await personToken(proven))
    expect(listed.body.invitations.map((i: any) => i.orgId)).toContain(X.orgId)
    const joined: any = await joinOrgByInvite(proven._id, inviteX.code)
    expect(String(joined.org._id)).toBe(X.orgId)
  })

  it('a switch-on mails the person a fresh link once the last one is over a minute old; a lost one comes again on request', async () => {
    const E = await orgWithAdmin('fresh')
    const lena = `${next('fresh')}@x.test`
    const invite: any = await inviteDao.createInvite({ orgId: E.orgId, inviterId: String(E.member._id), targetEmail: lena } as any)
    const reg = await post('/api/auth/register', { email: lena, username: next('f'), password: P, firstName: 'Lena', lastName: 'L', inviteCode: invite.code })
    const first = await codeOf(reg.body.userId)
    await Code.collection.updateMany({ userId: new mongoose.Types.ObjectId(String(reg.body.userId)) }, { $set: { createdAt: new Date(Date.now() - 120_000) } })
    expect((await call('PUT', `/api/org/${E.orgId}/user/${reg.body.userId}`, { isActive: true }, E.token)).status).toBe(200)
    const fresh = await codeOf(reg.body.userId)
    expect(fresh).toHaveLength(43)
    expect(fresh).not.toBe(first)
    // Live, unproven and with no password: asking for a link sends one (the membership and the person are both on).
    await Code.updateMany({ userId: reg.body.userId }, { $set: { validTo: new Date(Date.now() - 1000) } }).exec()
    expect((await post('/api/auth/activate/resend', { email: lena })).status).toBe(200)
    const again = await codeOf(reg.body.userId)
    expect(again).toHaveLength(43)
    expect(again).not.toBe(fresh)
  })

  it('a switch-on leaves a password an administrator set as it is: staff sign in with it, before proving their address (the ruling)', async () => {
    const A = await orgWithAdmin('staff')
    const email = `${next('staff')}@x.test`
    const identity: any = await Identity.create({
      email, password: await Bun.password.hash(P), passwordSetBy: 'admin', passwordSetByOrgId: A.org._id, emailVerified: false, isActive: false, firstName: 'St', lastName: 'Aff',
    })
    const member: any = await createTestUser(A.org._id, { email, identityId: identity._id, isActive: false } as any)
    expect((await call('PUT', `/api/org/${A.orgId}/user/${member._id}`, { isActive: true }, A.token)).status).toBe(200)
    const after = await personOf(email)
    expect([after.isActive, after.emailVerified, after.passwordSetBy, after.tokenVersion ?? 0]).toEqual([true, false, 'admin', identity.tokenVersion ?? 0])
    expect((await login(email, P)).status).toBe(200)

    // And "Add user"'s staff, as ever.
    const added = `${next('added')}@x.test`
    expect((await post(`/api/org/${A.orgId}/user`, { email: added, username: next('s'), password: P, firstName: 'Ad', lastName: 'Ded', roleKey: 'member' }, A.token)).status).toBe(200)
    expect((await login(added, P)).status).toBe(200)
  })
})

describe('#1411 finding 1, defence in depth: an invitation pinned to an address, and an account at it holding its registrant\'s password', () => {
  it('is neither listed nor accepted while the address is unproven; no sign-in is refused for it (the ruling)', async () => {
    const lena = `${next('live')}@x.test`
    // As any path that made a registration live without a proof would leave it.
    const person: any = await Identity.create({
      email: lena, password: await Bun.password.hash(P), passwordSetBy: 'registration', emailVerified: false, isActive: true, firstName: 'Lena', lastName: 'L',
    })
    const X = await orgWithAdmin('employer')
    const inviteX: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: lena } as any)
    const orgs = await call('GET', '/api/auth/orgs', undefined, await personToken(person))
    expect(orgs.status).toBe(200)
    expect(orgs.body.invitations).toEqual([])
    const refused: any = await captureRejection(joinOrgByInvite(person._id, inviteX.code))
    expect(refused?.code).toBe('invite_address_unproven')
    expect(await User.exists({ orgId: X.orgId, identityId: person._id })).toBeNull()
  })

  it('staff an administrator made, with a password changed to their own, still see and accept the invitations to their address', async () => {
    const email = `${next('changed')}@x.test`
    const person: any = await Identity.create({
      email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: false, isActive: true, firstName: 'St', lastName: 'Aff',
    })
    const X = await orgWithAdmin('second-store')
    const inviteX: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: email } as any)
    const listed = await call('GET', '/api/auth/orgs', undefined, await personToken(person))
    expect(listed.body.invitations.map((i: any) => i.orgId)).toContain(X.orgId)
    const joined: any = await joinOrgByInvite(person._id, inviteX.code)
    expect(String(joined.org._id)).toBe(X.orgId)
  })
})

describe('#1411 finding 3: a membership\'s activation code is 256 bits, spent after five wrong codes, and the route is throttled', () => {
  async function waiting() {
    const email = `${next('code')}@x.test`
    const slug = next('org')
    const reg = await post('/api/auth/register', { orgName: `Org ${slug}`, orgSlug: slug, email, username: next('u'), password: P, firstName: 'Co', lastName: 'De' })
    expect(reg.status).toBe(200)
    return { email, userId: String(reg.body.userId) }
  }
  const wrong = () => randomBytes(32).toString('base64url')

  it('a code is 43 characters of base64url, and a 7-character one is refused by the route\'s schema', async () => {
    const { userId } = await waiting()
    expect(await codeOf(userId)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect((await post('/api/auth/activate', { userId, token: 'zzzzzzz', newPassword: L })).status).toBe(422)
  })

  it(`${ACTIVATION_MISSES_MAX} wrong codes spend the link: the right one then activates nothing`, async () => {
    const { email, userId } = await waiting()
    const right = await codeOf(userId)
    for (let i = 0; i < ACTIVATION_MISSES_MAX; i++) {
      expect((await post('/api/auth/activate', { userId, token: wrong(), newPassword: L })).status).toBe(400)
    }
    expect(await Code.countDocuments({ userId })).toBe(0)
    expect((await post('/api/auth/activate', { userId, token: right, newPassword: L })).status).toBe(400)
    expect((await personOf(email)).isActive).toBe(false)
  })

  it('fewer wrong codes leave the link working', async () => {
    const { email, userId } = await waiting()
    for (let i = 0; i < ACTIVATION_MISSES_MAX - 1; i++) await post('/api/auth/activate', { userId, token: wrong(), newPassword: L })
    expect((await post('/api/auth/activate', { userId, token: await codeOf(userId), newPassword: L })).status).toBe(200)
    expect((await personOf(email)).isActive).toBe(true)
  })

  it('the route counts refusals with the sign-in throttle\'s mechanism, and answers 429 at its limit', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true, perAccount: 3 })
    try {
      const { userId } = await waiting()
      const right = await codeOf(userId)
      for (let i = 0; i < 3; i++) expect((await post('/api/auth/activate', { userId, token: wrong(), newPassword: L })).status).toBe(400)
      const locked = await post('/api/auth/activate', { userId, token: right, newPassword: L })
      expect([locked.status, locked.body?.code]).toEqual([429, 'too_many_attempts'])
    } finally {
      Object.assign(config.loginThrottle, saved)
    }
  })
})

describe('#1411 findings 5 and 3: a person\'s activation link', () => {
  async function personWaiting() {
    const email = `${next('person')}@x.test`
    const identity: any = await Identity.create({
      email, password: await Bun.password.hash(P), passwordSetBy: 'registration', emailVerified: false, isActive: false, firstName: 'Pe', lastName: 'Rson',
    })
    const code = randomBytes(32).toString('base64url')
    await AuthToken.create({ purpose: 'identity_activation', identityId: identity._id, tokenHash: sha256(code), email, expiresAt: new Date(Date.now() + 3_600_000) } as any)
    return { email, identityId: String(identity._id), code }
  }

  it('is checked before the password is hashed: a wrong code costs no hash, the right one exactly one', async () => {
    const { identityId, code } = await personWaiting()
    const original = Bun.password.hash
    let hashes = 0
    ;(Bun.password as any).hash = (...args: any[]) => { hashes++; return (original as any).apply(Bun.password, args) }
    try {
      expect(await activatePerson(identityId, randomBytes(32).toString('base64url'), L)).toBeNull()
      expect(hashes).toBe(0)
      expect(await activatePerson(identityId, code, L)).not.toBeNull()
      expect(hashes).toBe(1)
    } finally {
      ;(Bun.password as any).hash = original
    }
  })

  it(`is spent after ${ACTIVATION_MISSES_MAX} wrong codes`, async () => {
    const { email, identityId, code } = await personWaiting()
    for (let i = 0; i < ACTIVATION_MISSES_MAX; i++) expect(await activatePerson(identityId, randomBytes(32).toString('base64url'), L)).toBeNull()
    expect(await activatePerson(identityId, code, L)).toBeNull()
    expect((await personOf(email)).isActive).toBe(false)
  })
})

describe('#1411 findings 6 and 7: a membership\'s link', () => {
  it('of a membership an administrator switched off is refused and spent', async () => {
    const email = `${next('off')}@x.test`
    const slug = next('org')
    const reg = await post('/api/auth/register', { orgName: `Org ${slug}`, orgSlug: slug, email, username: next('u'), password: P, firstName: 'O', lastName: 'Ff' })
    const code = await codeOf(reg.body.userId)
    await User.updateOne({ _id: reg.body.userId }, { $set: { deactivatedAt: new Date() } }).exec()
    expect((await post('/api/auth/activate', { userId: reg.body.userId, token: code, newPassword: L })).status).toBe(400)
    expect(await Code.countDocuments({ userId: reg.body.userId })).toBe(0)
  })

  it('never rotates the credentials of a person whose address is proven already: it activates nothing', async () => {
    const A = await orgWithAdmin('proven')
    const email = `${next('proven')}@x.test`
    const identity: any = await Identity.create({
      email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, tokenVersion: 3, firstName: 'Pro', lastName: 'Ven',
    })
    const member: any = await createTestUser(A.org._id, { email, identityId: identity._id, isActive: false } as any)
    const { token } = await codeDao.createActivationCode(String(member._id), A.orgId, 60, email)
    expect((await post('/api/auth/activate', { userId: String(member._id), token, newPassword: L })).status).toBe(400)
    const after = await personOf(email)
    expect([after.tokenVersion, await Bun.password.verify(OWN, after.password)]).toEqual([3, true])
    expect((await User.findById(member._id).lean().exec())!.isActive).toBe(false)
    expect(await Code.countDocuments({ userId: member._id })).toBe(0)
  })
})

describe('#1411 finding 8: a provider\'s first proof clears the memberships\' own provider links too', () => {
  it('as a mailed link\'s does', async () => {
    const A = await orgWithAdmin('links')
    const email = `${next('links')}@x.test`
    const identity: any = await Identity.create({
      email, password: await Bun.password.hash(P), passwordSetBy: 'admin', emailVerified: false, isActive: true, firstName: 'Li', lastName: 'Nks',
    })
    const member: any = await createTestUser(A.org._id, { email, identityId: identity._id, oauthProviders: [{ provider: 'google', providerId: next('g-old') }] } as any)
    expect(await provenByProvider(identity._id, { email, emailVerified: true })).toBe(true)
    expect(((await User.findById(member._id).lean().exec()) as any).oauthProviders).toEqual([])
  })
})

describe('#1411 finding 2: the org-slug OAuth path signs in through a membership only as the person it names would', () => {
  async function lenaAt() {
    const lenaOrg: any = await createTestOrg({ name: `Lena ${next('o')}` } as any)
    const email = `${next('lena')}@x.test`
    const lena: any = await Identity.create({
      email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'Lena', lastName: 'L',
    })
    await createTestUser(lenaOrg._id, { identityId: lena._id, email } as any)
    const malloryOrg: any = await createTestOrg({ name: `Mallory ${next('o')}` } as any)
    return { lenaOrg, lena, email, malloryOrg }
  }

  it('a planted membership naming a live person, with the planter\'s provider link, signs in nobody (the review\'s probe)', async () => {
    const { lena, malloryOrg } = await lenaAt()
    const gMallory = next('g-mallory')
    await createTestUser(malloryOrg._id, { identityId: lena._id, email: `${next('planted')}@evil.test`, oauthProviders: [{ provider: 'google', providerId: gMallory }] } as any)
    const refused: any = await captureRejection(getOrCreateUser(
      { provider: 'google', providerId: gMallory, email: `${next('mallory')}@evil.test`, emailVerified: true, name: 'Mal Lory' } as any,
      malloryOrg.slug,
    ))
    expect(String(refused?.message)).toContain('can\'t be used for')
  })

  it('nor does one found by its own address, which is the planter\'s and not the person\'s', async () => {
    const { lena, malloryOrg } = await lenaAt()
    const planted = `${next('planted')}@evil.test`
    await createTestUser(malloryOrg._id, { identityId: lena._id, email: planted } as any)
    const refused: any = await captureRejection(getOrCreateUser(
      { provider: 'google', providerId: next('g-mallory'), email: planted, emailVerified: true, name: 'Mal Lory' } as any,
      malloryOrg.slug,
    ))
    expect(String(refused?.message)).toContain('can\'t be used for')
  })

  it('the person themselves still signs in: by a link they hold, and by the provider vouching for their own address', async () => {
    const { lenaOrg, lena, email } = await lenaAt()
    const gLena = next('g-lena')
    // As an earlier sign-in left it: the link on the person, confirmed, and on the membership.
    await Identity.updateOne({ _id: lena._id }, { $push: { oauthProviders: { provider: 'google', providerId: gLena, verified: true, linkedAt: new Date() } } }).exec()
    await User.updateOne({ identityId: lena._id, orgId: lenaOrg._id }, { $push: { oauthProviders: { provider: 'google', providerId: gLena } } }).exec()
    const byLink = await getOrCreateUser({ provider: 'google', providerId: gLena, email: `${next('other')}@gmail.test`, emailVerified: true, name: 'Lena L' } as any, lenaOrg.slug)
    expect(byLink.user.iid).toBe(String(lena._id))
    const byAddress = await getOrCreateUser({ provider: 'google', providerId: next('g-new'), email, emailVerified: true, name: 'Lena L' } as any, lenaOrg.slug)
    expect(byAddress.user.iid).toBe(String(lena._id))
  })
})
