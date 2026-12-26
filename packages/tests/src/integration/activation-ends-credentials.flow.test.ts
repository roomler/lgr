import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { setupTestDB, teardownTestDB } from '../setup'
import { createApiApp } from '../../../api/src/api.js'
import { AuthToken, Code, Identity, Invite, OnpremCredential, Org, RefreshToken, User } from 'db/models'
import { inviteDao } from 'services/dao/invite.dao'
import { codeDao } from 'services/dao/code.dao'
import { createTestUser } from '../helpers/factories'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { issueRefreshToken } from 'services/biz/identity/refresh-token.service'

/**
 * #1411 (security, pre-account takeover): a link mailed to the address proves it, and ends every credential set before it.
 *
 * Mallory registers on lgrai.app at lena@x with a password P. The account waits for its activation, and the link goes to
 * Lena. Until #1411, Lena's click proved the address and kept P: Mallory signed in with it and saw every org Lena joined
 * (a later Google sign-in changed nothing, the address being proven already). Now the reader of the mailbox CHOOSES THE
 * PASSWORD at the activation, and the proof ends everything set before it in one transaction with the activation
 * (`identity.service.ts#provenByMail`): P and its legacy copies, every session (`tokenVersion`), every refresh family,
 * every on-prem credential, every provider link nobody confirmed and every open link. A reset that is the first proof of
 * the address does the same. The activating browser is signed in with what it chose.
 */

let app: Elysia
const P = `mallory-${randomUUID()}`
const L = `lena-chose-${randomUUID()}`
let seq = 0
const next = (prefix: string) => `${prefix}-${++seq}-${randomBytes(2).toString('hex')}`

async function post(path: string, body: unknown, token?: string) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}
const login = (username: string, password: string) => post('/api/auth/login', { username, password })
const me = async (token: string) =>
  (await app.handle(new Request('http://localhost/api/auth/me', { headers: { authorization: `Bearer ${token}` } }))).status
let mailbox: Mailbox
/** #1411 (mend 3): the newest activation code mailed for the membership; the database holds only its hash. */
const codeOf = async (userId: unknown) => mailbox.activationCode(userId)!
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const personOf = async (email: string): Promise<any> => Identity.findOne({ email }).select('+password').lean().exec()

/** A registration on lgrai.app, founding an org, as the page posts it. */
function registers(email: string, password: string, extra: Record<string, unknown> = {}) {
  const slug = next('org')
  return post('/api/auth/register', {
    orgName: `Org ${slug}`, orgSlug: slug, email, username: next('u'), password, firstName: 'Fi', lastName: 'Rst', ...extra,
  })
}

/** What an earlier credential holder could have left on the account: a refresh family, an on-prem credential, a link. */
async function planted(identityId: unknown, orgId: unknown) {
  const person: any = await Identity.findById(identityId).lean().exec()
  await issueRefreshToken(identityId, person.tokenVersion ?? 0, { ip: '203.0.113.9', userAgent: 'mallory' })
  const hash = await Bun.password.hash(P)
  await OnpremCredential.create({ identityId, orgId, kind: 'password', verifier: hash, tvAtSet: person.tokenVersion ?? 0, setAt: new Date() } as any)
  await Identity.updateOne({ _id: identityId }, { $push: { oauthProviders: { provider: 'google', providerId: next('g-mallory'), verified: false, linkedAt: new Date() } } })
  return (await RefreshToken.find({ identityId }, { _id: 1 }).lean().exec()).map(r => r._id)
}

/** Everything that was set before the proof is gone, and the account holds the one password `chosen`. */
async function onlyCredentialIs(email: string, chosen: string, families: unknown[], tvBefore: number) {
  const after = await personOf(email)
  expect([after.passwordSetBy, after.passwordSetByOrgId, after.emailVerified, after.isActive, after.tokenVersion])
    .toEqual(['self', undefined, true, true, tvBefore + 1])
  expect(await Bun.password.verify(chosen, after.password)).toBe(true)
  expect(after.oauthProviders).toEqual([])
  // The legacy copy on every membership is the chosen password, never the earlier one.
  for (const m of await User.find({ identityId: after._id }).select('+password').lean().exec() as any[]) {
    expect(await Bun.password.verify(chosen, m.password)).toBe(true)
  }
  expect((await RefreshToken.find({ _id: { $in: families } }).lean().exec()).every(r => r.revokedAt instanceof Date)).toBe(true)
  const onprem: any[] = await OnpremCredential.find({ identityId: after._id }).select('+verifier').lean().exec()
  expect(onprem.length).toBeGreaterThan(0)
  expect(onprem.every(c => c.removedAt instanceof Date && c.verifier === undefined)).toBe(true)
  expect(await AuthToken.countDocuments({ identityId: after._id, usedAt: null })).toBe(0)
  expect(await Code.countDocuments({ userId: { $in: (await User.find({ identityId: after._id }).lean().exec()).map(u => u._id) } })).toBe(0)
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
  mailbox = openMailbox()
}, 120_000)

afterAll(async () => {
  mailbox?.close()
  await teardownTestDB()
}, 60_000)

describe('#1411: the issue\'s sequence is refused', () => {
  it('Mallory registers at Lena\'s address; Lena, told `account_exists`, asks for a new link and activates it: P and everything set before end', async () => {
    const lena = `${next('lena')}@x.test`
    const reg = await registers(lena, P)
    expect(reg.status).toBe(200)
    const person = await personOf(lena)
    const families = await planted(person._id, reg.body.org.id)

    // Lena's own sign-up says the address has an account; she asks for a new link (the first one is a minute old).
    expect((await registers(lena, L)).status).toBe(409)
    await Code.updateMany({ userId: reg.body.userId }, { $set: { validTo: new Date(Date.now() - 1000) } })
    expect((await post('/api/auth/activate/resend', { email: lena })).status).toBe(200)

    const res = await post('/api/auth/activate', { userId: reg.body.userId, token: await codeOf(reg.body.userId), newPassword: L })
    expect(res.status).toBe(200)
    await onlyCredentialIs(lena, L, families, person.tokenVersion ?? 0)

    // Mallory's P signs in nowhere; Lena's password does, and so does the session the activation gave her browser.
    expect((await login(lena, P)).status).toBe(401)
    expect((await login(lena, L)).status).toBe(200)
    expect(await me(res.body.token)).toBe(200)
    // Mallory's refresh family mints nothing.
    const family: any = await RefreshToken.findOne({ _id: families[0] }).lean().exec()
    expect(family.revokedAt).toBeInstanceOf(Date)
  })

  it('a session issued before the activation ends with it (an account an administrator made, activated through the mail)', async () => {
    // "Add user" makes an active account with the administrator's password; here its membership waits for its link.
    const reg = await registers(`${next('owner')}@x.test`, P)
    const staff = `${next('staff')}@x.test`
    const identity: any = await Identity.create({
      email: staff, firstName: 'S', lastName: 'Taff', password: await Bun.password.hash(P), passwordSetBy: 'admin',
      passwordSetByOrgId: reg.body.org.id, emailVerified: false, isActive: true,
    })
    const owner: any = await User.findById(reg.body.userId).lean().exec()
    const member: any = await createTestUser(owner.orgId, { email: staff, password: identity.password, identityId: identity._id, roleId: owner.roleId } as any)
    const before = await login(staff, P)
    expect(before.status).toBe(200)
    const families = await planted(identity._id, reg.body.org.id)
    await User.updateOne({ _id: member._id }, { $set: { isActive: false } })
    const { token } = await codeDao.createActivationCode(String(member._id), reg.body.org.id, 30, staff)

    const res = await post('/api/auth/activate', { userId: String(member._id), token, newPassword: L })
    expect(res.status).toBe(200)
    await onlyCredentialIs(staff, L, families, 0)
    expect(await me(before.body.token)).toBe(401)
    expect((await login(staff, P)).status).toBe(401)
    expect([res.body.needsOrgChoice, res.body.org?.id, await me(res.body.token)]).toEqual([false, reg.body.org.id, 200])
  })
})

describe('#1411: whoever activates chooses the password, and is signed in with it', () => {
  it('a person who registered themselves activates, is signed in, and signs in again with the password they chose', async () => {
    const email = `${next('self')}@x.test`
    const R = `registered-${randomUUID()}`
    const reg = await registers(email, R)
    const res = await post('/api/auth/activate', { userId: reg.body.userId, token: await codeOf(reg.body.userId), newPassword: L })
    expect(res.status).toBe(200)
    // The login's answer: in the org they founded, with its role.
    expect([res.body.needsOrgChoice, res.body.org?.id, res.body.user?.orgId, typeof res.body.token]).toEqual([false, reg.body.org.id, reg.body.org.id, 'string'])
    expect(res.body.access).toBeTruthy()
    expect(await me(res.body.token)).toBe(200)
    expect((await login(email, L)).status).toBe(200)
    expect((await login(email, R)).status).toBe(401)
  })

  it('staff an administrator invited register, activate through the mail, and land in the org with the invitation\'s role', async () => {
    const owner = await registers(`${next('owner')}@x.test`, P)
    await post('/api/auth/activate', { userId: owner.body.userId, token: await codeOf(owner.body.userId), newPassword: L })
    const staff = `${next('staff')}@x.test`
    const invite = await inviteDao.createInvite({ orgId: owner.body.org.id, inviterId: owner.body.userId, targetEmail: staff } as any)
    const reg = await post('/api/auth/register', {
      orgName: '', orgSlug: '', email: staff, username: next('staff'), password: P, firstName: 'St', lastName: 'Aff', inviteCode: invite.code,
    })
    expect(reg.status).toBe(200)
    const S = `staff-chose-${randomUUID()}`
    const res = await post('/api/auth/activate', { userId: reg.body.userId, token: await codeOf(reg.body.userId), newPassword: S })
    expect(res.status).toBe(200)
    expect([res.body.org?.id, res.body.user?.id, typeof res.body.user?.rid]).toEqual([owner.body.org.id, reg.body.userId, 'string'])
    expect((await User.findById(reg.body.userId).lean().exec())!.isActive).toBe(true)
    expect((await login(staff, S)).status).toBe(200)
    expect((await login(staff, P)).status).toBe(401)
    expect(await Invite.countDocuments({ _id: invite._id })).toBe(1)
  })

  it('the password has at least 12 characters, and a refused body spends no link', async () => {
    const email = `${next('short')}@x.test`
    const reg = await registers(email, P)
    const token = await codeOf(reg.body.userId)
    expect((await post('/api/auth/activate', { userId: reg.body.userId, token, newPassword: 'elevenchars' })).status).toBe(422)
    expect((await post('/api/auth/activate', { userId: reg.body.userId, token })).status).toBe(422)
    expect((await User.findById(reg.body.userId).lean().exec())!.isActive).toBe(false)
    expect((await post('/api/auth/activate', { userId: reg.body.userId, token, newPassword: 'twelve chars' })).status).toBe(200)
  })

  it('a bad link writes nothing: the registered password stays, and the account waits', async () => {
    const email = `${next('bad')}@x.test`
    const reg = await registers(email, P)
    // #1411 (mend 2): a code is 43 characters; a wrong one of that length reaches the check (a shorter one, the schema).
    const res = await post('/api/auth/activate', { userId: reg.body.userId, token: 'z'.repeat(43), newPassword: L })
    expect([res.status, res.body.token]).toEqual([400, undefined])
    const after = await personOf(email)
    expect([after.isActive, after.emailVerified, await Bun.password.verify(P, after.password)]).toEqual([false, false, true])
  })
})

describe('#1411: a reset that first proves the address ends what was set before it', () => {
  /** An account an administrator made ("Add user"): active, the administrator's password, the address unproven, signed in. */
  async function addedByAdmin(emailVerified: boolean) {
    const reg = await registers(`${next('owner')}@x.test`, P)
    const org: any = await Org.findById(reg.body.org.id).lean().exec()
    const owner: any = await User.findById(reg.body.userId).lean().exec()
    const email = `${next('added')}@x.test`
    const hash = await Bun.password.hash(P)
    const identity: any = await Identity.create({
      email, firstName: 'A', lastName: 'Dded', password: hash, passwordSetBy: 'admin', passwordSetByOrgId: org._id, emailVerified, isActive: true,
    })
    await createTestUser(org._id, { email, password: hash, identityId: identity._id, roleId: owner.roleId } as any)
    const session = await login(email, P)
    expect(session.status).toBe(200)
    const families = await planted(identity._id, org._id)
    const link = randomBytes(32).toString('base64url')
    await AuthToken.create({ purpose: 'password_reset', identityId: identity._id, tokenHash: sha256(link), email, expiresAt: new Date(Date.now() + 3600_000) })
    return { email, identity, session: session.body.token as string, families, link }
  }

  it('the administrator\'s password, sessions, on-prem credential and unconfirmed link end', async () => {
    const a = await addedByAdmin(false)
    expect((await post('/api/auth/password/reset', { token: a.link, newPassword: L })).status).toBe(200)
    await onlyCredentialIs(a.email, L, a.families, 0)
    expect(await me(a.session)).toBe(401)
    expect((await login(a.email, P)).status).toBe(401)
    expect((await login(a.email, L)).status).toBe(200)
  })

  it('a person proven before resets as they always did: their on-prem credential is not tombstoned', async () => {
    const a = await addedByAdmin(true)
    expect((await post('/api/auth/password/reset', { token: a.link, newPassword: L })).status).toBe(200)
    expect(await me(a.session)).toBe(401)
    expect((await login(a.email, L)).status).toBe(200)
    const onprem: any = await OnpremCredential.findOne({ identityId: a.identity._id }).lean().exec()
    expect(onprem.removedAt).toBeUndefined()
  })
})
