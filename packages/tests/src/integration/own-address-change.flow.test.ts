import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes, randomUUID } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createApiApp } from '../../../api/src/api.js'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { captureRejection } from '../helpers/capture-rejection'
import { AuthToken, Identity, LoginThrottle, OnpremCredential, RefreshToken, User } from 'db/models'
import { confirmAddressChange, requestAddressChange } from 'services/biz/identity/address-change.service'
import { emailChangeKeysOf } from 'services/biz/login-throttle.service'
import { requestPasswordReset, resetPassword } from 'services/biz/identity/account.service'

/**
 * #1426, item 1: **a person changes their own address by a code mailed to the NEW address.** #1411 (mend 5) made a
 * proven address's credentials its person's, and so left a proven person no way to change their own address at all: the
 * users form answered 409 `credentials_are_theirs` to their own edit too, and `PUT /auth/profile` takes only the name
 * (review 5's T2). Now the account page asks for the new address and the current password, a code goes to the new
 * address, and the code with a new password changes the address and proves it through `addressTurns` (`change`, then
 * `mail`): no provider link survives, every other session ends, this browser stays signed in, the old address is told.
 */

let app: Elysia
let mailbox: Mailbox
const OWN = `own-password-${randomUUID()}`
let seq = 0
const next = (prefix: string) => `${prefix}-${++seq}-${randomBytes(2).toString('hex')}`

async function call(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}
const post = (path: string, body: unknown, token?: string, headers?: Record<string, string>) => call('POST', path, body, token, headers)
const put = (path: string, body: unknown, token?: string) => call('PUT', path, body, token)
const login = (username: string, password: string) => post('/api/auth/login', { username, password })
const me = (token: string) => call('GET', '/api/auth/me', undefined, token)
const personOf = async (id: unknown): Promise<any> => Identity.findById(id).select('+password').lean().exec()
const mailsTo = (address: string, since: number) => mailbox.sent.slice(since).filter(m => mailbox.to(m).toLowerCase() === address)

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp()) as any
  mailbox = openMailbox()
}, 120_000)

afterAll(async () => {
  mailbox?.close()
  await teardownTestDB()
}, 60_000)

/** Review 5's T2: a proven person, the administrator of their one org, signed in. */
async function provenAdmin(label: string) {
  const org: any = await createTestOrg({ name: `${label} ${next('o')}` } as any)
  const email = `${next(label)}@admin.test`
  const identity: any = await Identity.create({
    email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'Ad', lastName: 'Min',
  })
  const member: any = await createTestUser(org._id, { email, identityId: identity._id } as any)
  const signedIn = await login(email, OWN)
  expect(signedIn.status).toBe(200)
  return { org, orgId: String(org._id), identity, identityId: String(identity._id), member, email, token: signedIn.body.token as string }
}

describe('the users form never changes the admin\'s own address', () => {
  it('a proven admin of a single org is pointed to the account page for their own address and password (T2)', async () => {
    const A = await provenAdmin('solo')
    const own = await put(`/api/org/${A.orgId}/user/${A.member._id}`, { email: `${next('new')}@admin.test` }, A.token)
    expect([own.status, own.body?.code]).toEqual([409, 'change_on_account'])
    expect(own.body?.message).toContain('account page')
    const pw = await put(`/api/org/${A.orgId}/user/${A.member._id}`, { password: `n-${randomUUID()}` }, A.token)
    expect([pw.status, pw.body?.code]).toEqual([409, 'change_on_account'])
    // Their name stays theirs to correct there.
    expect((await put(`/api/org/${A.orgId}/user/${A.member._id}`, { firstName: 'Ada' }, A.token)).status).toBe(200)
    const after = await personOf(A.identityId)
    expect([after.email, after.emailVerified, after.firstName]).toEqual([A.email, true, 'Ada'])
  })

  it('an unproven admin\'s own address is not changed there either: the account page proves the new one', async () => {
    const org: any = await createTestOrg({ name: `U ${next('o')}` } as any)
    const email = `${next('unproven')}@admin.test`
    const identity: any = await Identity.create({ email, password: await Bun.password.hash(OWN), passwordSetBy: 'admin', isActive: true, firstName: 'U', lastName: 'N' })
    const member: any = await createTestUser(org._id, { email, identityId: identity._id } as any)
    const session = await login(email, OWN)
    const own = await put(`/api/org/${org._id}/user/${member._id}`, { email: `${next('moved')}@admin.test` }, session.body.token)
    expect([own.status, own.body?.code]).toEqual([409, 'change_on_account'])
    expect((await personOf(identity._id)).email).toBe(email)
  })
})

describe('a person changes their own address by a code mailed to the new one', () => {
  it('proves it, signs in with it; the other sessions, the provider link and the on-prem credentials end; the old address is told', async () => {
    const A = await provenAdmin('mover')
    // A second browser, a Google link and a server password, all set before the change.
    const elsewhere = await login(A.email, OWN)
    expect(elsewhere.status).toBe(200)
    await Identity.updateOne({ _id: A.identityId }, { $push: { oauthProviders: { provider: 'google', providerId: `g-${randomUUID()}`, verified: true, linkedAt: new Date() } } }).exec()
    await OnpremCredential.create({ identityId: A.identityId, orgId: A.orgId, kind: 'password', verifier: 'v', setAt: new Date() } as any)
    expect(await OnpremCredential.countDocuments({ identityId: A.identityId, removedAt: { $exists: false } }).exec()).toBe(1)
    const refreshBefore = (await RefreshToken.find({ identityId: A.identityId, revokedAt: null }, { _id: 1 }).lean().exec()).map(r => String(r._id))
    expect(refreshBefore.length).toBeGreaterThan(0)

    const NEW = `${next('moved')}@new.test`
    const NEWPW = `new-own-${randomUUID()}`
    // The password is asked first: a session alone changes nothing.
    const wrong = await post('/api/auth/email', { email: NEW, currentPassword: 'not-the-password' }, A.token)
    expect([wrong.status, wrong.body?.code]).toEqual([403, 'wrong_password'])

    const sentBefore = mailbox.sent.length
    const asked = await post('/api/auth/email', { email: NEW, currentPassword: OWN }, A.token)
    expect(asked.status).toBe(200)
    expect(asked.body).toMatchObject({ sentTo: NEW, message: 'We sent a code to the new address.' })
    expect(JSON.stringify(asked.body)).not.toMatch(/\b[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}\b/)
    expect(mailsTo(NEW, sentBefore).length).toBe(1)
    // The current address is proven: a code of its own goes to it, naming the new address (#1430 F4).
    expect(mailsTo(A.email, sentBefore).length).toBe(1)
    const oldCode = mailbox.confirmationCode(A.email)
    const code = mailbox.confirmationCode(NEW)
    expect(code).toBeDefined()
    // Stored only as its HMAC, bound to the old address and the new one.
    const token: any = await AuthToken.findOne({ purpose: 'email_change', identityId: A.identityId, usedAt: null }).lean().exec()
    expect([token.email, token.fromEmail]).toEqual([NEW, A.email])
    expect(JSON.stringify(token)).not.toContain(code!)
    // Nothing changed yet.
    expect((await personOf(A.identityId)).email).toBe(A.email)

    // A wrong code changes nothing; the password rule is asked before a try is spent.
    const bad = await post('/api/auth/email/confirm', { code: 'AAAA-AAAA', newPassword: NEWPW }, A.token)
    expect([bad.status, bad.body?.code]).toEqual([403, 'confirmation_wrong'])
    const short = await post('/api/auth/email/confirm', { code: code!, newPassword: 'short' }, A.token)
    expect(short.status).toBe(422)

    const done = await post('/api/auth/email/confirm', { code: `${code!.slice(0, 4)}-${code!.slice(4)}`, oldCode, newPassword: NEWPW }, A.token)
    expect(done.status).toBe(200)
    expect(typeof done.body.token).toBe('string')
    expect(done.body.person?.email).toBe(NEW)

    const after = await personOf(A.identityId)
    expect([after.email, after.emailVerified, after.passwordSetBy, after.oauthProviders]).toEqual([NEW, true, 'self', []])
    expect(after.tokenVersion).toBeGreaterThan(A.identity.tokenVersion ?? 0)
    expect(await Bun.password.verify(NEWPW, after.password)).toBe(true)
    // The membership's copy follows.
    expect((await User.findById(A.member._id).lean().exec())!.email).toBe(NEW)
    // Every session before it ended, every refresh family too; this browser's fresh one works.
    expect((await me(A.token)).status).toBe(401)
    expect((await me(elsewhere.body.token)).status).toBe(401)
    expect((await me(done.body.token)).status).toBe(200)
    const stillOpen = await RefreshToken.countDocuments({ _id: { $in: refreshBefore }, revokedAt: null }).exec()
    expect(stillOpen).toBe(0)
    expect(await OnpremCredential.countDocuments({ identityId: A.identityId, removedAt: { $exists: false } }).exec()).toBe(0)
    // The new address and the new password sign in; the old address and the old password do not.
    expect((await login(NEW, NEWPW)).status).toBe(200)
    expect((await login(NEW, OWN)).status).toBe(401)
    expect((await login(A.email, OWN)).status).toBe(401)
    // The old address is told, and names the new one.
    const notice = mailsTo(A.email, sentBefore).filter(m => mailbox.html(m).includes('was changed from'))
    expect(notice.length).toBe(1)
    expect(mailbox.html(notice[0])).toContain(NEW)
    // The code is used once.
    const again = await post('/api/auth/email/confirm', { code: code!, newPassword: NEWPW }, done.body.token)
    expect([again.status, again.body?.code]).toEqual([409, 'confirmation_spent'])
  })

  it('an attacker who holds a session cannot change the address without the new mailbox', async () => {
    const A = await provenAdmin('victim')
    const TARGET = `${next('target')}@new.test`
    // Without the password, no code goes anywhere.
    const noPw = await post('/api/auth/email', { email: `${next('attacker')}@evil.test`, currentPassword: 'guess-guess-guess' }, A.token)
    expect([noPw.status, noPw.body?.code]).toEqual([403, 'wrong_password'])
    // With it, the code goes to the new mailbox only; guesses run out after five tries.
    expect((await post('/api/auth/email', { email: TARGET, currentPassword: OWN }, A.token)).status).toBe(200)
    const tries: string[] = []
    for (let i = 0; i < 6; i++) {
      const r = await post('/api/auth/email/confirm', { code: `ZZZZ-ZZZ${'23456789'[i]}`, newPassword: `attacker-${randomUUID()}` }, A.token)
      tries.push(`${r.status}:${r.body?.code}`)
    }
    expect(tries).toEqual([...Array(4).fill('403:confirmation_wrong'), '429:confirmation_attempts', '429:confirmation_attempts'])
    // The right code is no use now either: the tries are spent.
    const late = await post('/api/auth/email/confirm', { code: mailbox.confirmationCode(TARGET), newPassword: `late-${randomUUID()}` }, A.token)
    expect([late.status, late.body?.code]).toEqual([429, 'confirmation_attempts'])
    const after = await personOf(A.identityId)
    expect([after.email, after.emailVerified, after.passwordSetBy]).toEqual([A.email, true, 'self'])
    expect((await login(A.email, OWN)).status).toBe(200)
  })

  it('an address that is someone else\'s gets the same answer; its mail says it is taken and holds no code', async () => {
    const A = await provenAdmin('taker')
    const B = await provenAdmin('holder')
    const FREE = `${next('free')}@new.test`
    const sentBefore = mailbox.sent.length
    const taken = await post('/api/auth/email', { email: B.email, currentPassword: OWN }, A.token)
    const free = await post('/api/auth/email', { email: FREE, currentPassword: OWN }, A.token)
    expect(taken.status).toBe(free.status)
    expect(Object.keys(taken.body).sort()).toEqual(Object.keys(free.body).sort())
    expect([taken.body.sentTo, taken.body.message]).toEqual([B.email, free.body.message])
    // One mail each; the taken address's names no code, and says nothing changed.
    const toB = mailsTo(B.email, sentBefore)
    expect(toB.length).toBe(1)
    expect(mailbox.html(toB[0])).toContain('already belongs to an LGR account')
    expect(mailbox.html(toB[0])).not.toMatch(/\b[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}\b/)
    expect(mailsTo(FREE, sentBefore).length).toBe(1)
    // Asking for the free address ended the taken one's (spent) token: only the newest is ever open. No code changes A
    // to B's address.
    expect(await AuthToken.countDocuments({ purpose: 'email_change', identityId: A.identityId, usedAt: null, email: B.email })).toBe(0)
    expect([(await personOf(A.identityId)).email, (await personOf(B.identityId)).email]).toEqual([A.email, B.email])
    // A person's own address is refused in words of its own.
    const same = await post('/api/auth/email', { email: A.email.toUpperCase(), currentPassword: OWN }, A.token)
    expect([same.status, same.body?.code]).toEqual([422, 'email_same'])
  })

  it('a code for an address taken after it was mailed changes nothing', async () => {
    const A = await provenAdmin('race')
    const LATE = `${next('late')}@new.test`
    expect((await post('/api/auth/email', { email: LATE, currentPassword: OWN }, A.token)).status).toBe(200)
    await Identity.create({ email: LATE, firstName: 'L', lastName: 'Ate', isActive: true })
    const r = await post('/api/auth/email/confirm', { code: mailbox.confirmationCode(LATE), oldCode: mailbox.confirmationCode(A.email), newPassword: `x-${randomUUID()}` }, A.token)
    expect([r.status, r.body?.code]).toEqual([409, 'email_taken'])
    expect((await personOf(A.identityId)).email).toBe(A.email)
  })

  it('is limited per person and per new address, counting only requests that proved the password', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true })
    try {
      const A = await provenAdmin('limited')
      const B = await provenAdmin('limited-other')
      const SHARED = `${next('shared')}@new.test`
      // Per new address and person: three codes from one person to one address; another person is not held (#1430 F5).
      const toShared: number[] = []
      for (const who of [A, A, A, A, B]) toShared.push((await post('/api/auth/email', { email: SHARED, currentPassword: OWN }, who.token)).status)
      expect(toShared).toEqual([200, 200, 200, 429, 200])
      // Per person: five requests in all.
      const mine: number[] = []
      for (let i = 0; i < 3; i++) mine.push((await post('/api/auth/email', { email: `${next('spray')}@new.test`, currentPassword: OWN }, A.token)).status)
      expect(mine).toEqual([200, 200, 429])
      const [person] = emailChangeKeysOf(A.identityId, SHARED)
      expect(await LoginThrottle.exists({ key: person, lockedUntil: { $gt: new Date() } })).not.toBeNull()
    } finally {
      Object.assign(config.loginThrottle, saved)
      await LoginThrottle.deleteMany({}).exec()
    }
  })

  it('a person who signs in only with a provider sets a password first', async () => {
    const org: any = await createTestOrg({ name: `G ${next('o')}` } as any)
    const email = `${next('google')}@new.test`
    const identity: any = await Identity.create({ email, emailVerified: true, isActive: true, firstName: 'G', lastName: 'O' })
    const refused = await captureRejection(requestAddressChange(identity._id, `${next('to')}@new.test`, '', { tv: 0 }))
    expect((refused as any)?.code).toBe('no_password')
    void org
  })

  it('a linked master refuses both steps: the person is lgrai.app\'s', async () => {
    const A = await provenAdmin('linked')
    const saved = { role: config.node.role, tokenFile: config.outbox.tokenFile }
    const dir = mkdtempSync(join(tmpdir(), 'lgr-1426-'))
    const file = join(dir, 'node-token.json')
    writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 't', expiresAt: Math.floor(Date.now() / 1000) + 600 }))
    try {
      ;(config.node as any).role = 'master'
      ;(config.outbox as any).tokenFile = file
      expect(((await captureRejection(requestAddressChange(A.identityId, `${next('m')}@new.test`, OWN, { tv: 0 }))) as any)?.code).toBe('edit_on_lgrai')
      expect(((await captureRejection(confirmAddressChange(A.identityId, 'AAAAAAAA', `x-${randomUUID()}`, { tv: 0 }))) as any)?.code).toBe('edit_on_lgrai')
    } finally {
      ;(config.node as any).role = saved.role
      ;(config.outbox as any).tokenFile = saved.tokenFile
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** An administrator of their one org whose address nothing proved (production's store staff), signed in. */
async function unprovenAdmin(label: string) {
  const org: any = await createTestOrg({ name: `${label} ${next('o')}` } as any)
  const email = `${next(label)}@staff.test`
  const identity: any = await Identity.create({ email, password: await Bun.password.hash(OWN), passwordSetBy: 'admin', isActive: true, firstName: 'St', lastName: 'Aff' })
  const member: any = await createTestUser(org._id, { email, identityId: identity._id } as any)
  const signedIn = await login(email, OWN)
  expect(signedIn.status).toBe(200)
  return { org, orgId: String(org._id), identity, identityId: String(identity._id), member, email, token: signedIn.body.token as string }
}

const openChanges = (identityId: string) => AuthToken.countDocuments({ purpose: 'email_change', identityId, usedAt: null }).exec()

describe('mend 1 of #1430: what the first review found', () => {
  it('P6 (F1): the users form never sets the admin\'s own password, proven or not; a stolen session takes nothing', async () => {
    const U = await unprovenAdmin('p6')
    const M = `mallory-${randomUUID()}`
    const pw = await put(`/api/org/${U.orgId}/user/${U.member._id}`, { password: M }, U.token)
    expect([pw.status, pw.body?.code]).toEqual([409, 'change_on_account'])
    expect((await login(U.email, M)).status).toBe(401)
    expect((await login(U.email, OWN)).status).toBe(200)
  })

  it('P1 (F2): after a request for a taken address, a wrong code is answered and counted exactly as after a free one', async () => {
    const A = await unprovenAdmin('enum')
    const B = await provenAdmin('holder')
    const FREE = `${next('free')}@new.test`
    const wrongAfter = async (address: string) => {
      expect((await post('/api/auth/email', { email: address, currentPassword: OWN }, A.token)).status).toBe(200)
      const r = await post('/api/auth/email/confirm', { code: 'ZZZZ-ZZZZ', newPassword: `attacker-${'x'.repeat(12)}` }, A.token)
      const token: any = await AuthToken.findOne({ purpose: 'email_change', identityId: A.identityId, email: address }).sort({ createdAt: -1 }).lean().exec()
      return { status: r.status, body: r.body, attempts: token?.attempts, open: token?.usedAt === null }
    }
    const taken = await wrongAfter(B.email)
    const free = await wrongAfter(FREE)
    expect(taken).toEqual(free)
    expect([taken.status, taken.body?.code, taken.attempts, taken.open]).toEqual([403, 'confirmation_wrong', 1, true])
    expect([(await personOf(A.identityId)).email, (await personOf(B.identityId)).email]).toEqual([A.email, B.email])
  })

  it('P2 (F3): the person\'s own password change, and a reset, end a pending change', async () => {
    const A = await provenAdmin('survive')
    const NEW = `${next('mallory')}@evil.test`
    expect((await post('/api/auth/email', { email: NEW, currentPassword: OWN }, A.token)).status).toBe(200)
    // Lena changes her password: the change Mallory asked for ends with it.
    const NEWOWN = `lena-new-${randomUUID()}`
    const changed = await post('/api/auth/password', { currentPassword: OWN, newPassword: NEWOWN }, A.token)
    expect(changed.status).toBe(200)
    expect(await openChanges(A.identityId)).toBe(0)

    // Mallory, who knows the new password too, asks again; Lena resets by her (proven) mailbox.
    const again = await login(A.email, NEWOWN)
    const tv = (await personOf(A.identityId)).tokenVersion
    expect((await post('/api/auth/email', { email: NEW, currentPassword: NEWOWN }, again.body.token)).status).toBe(200)
    const [newCode, oldCode] = [mailbox.confirmationCode(NEW)!, mailbox.confirmationCode(A.email)!]
    const sentBefore = mailbox.sent.length
    await requestPasswordReset(A.email)
    const link = mailsTo(A.email, sentBefore).map(m => mailbox.html(m).match(/reset-password#token=([^"&<\s]+)/)?.[1]).find(Boolean)
    expect(link).toBeDefined()
    const LENA = `lena-reset-${randomUUID()}`
    await resetPassword(decodeURIComponent(link!), LENA)
    expect(await openChanges(A.identityId)).toBe(0)
    // A session the reset ended, still honoured by another pod's cache, confirms with both codes: refused.
    const late = await captureRejection(confirmAddressChange(A.identityId, newCode, `mallory-${randomUUID()}`, { tv, oldCode }))
    expect((late as any)?.code).toBe('confirmation_spent')
    expect((await personOf(A.identityId)).email).toBe(A.email)
    expect((await login(A.email, LENA)).status).toBe(200)
  })

  it('P3 (F3): a session another pod ended (this pod\'s cache still warm) cannot confirm; nor can one newer than the request', async () => {
    const A = await unprovenAdmin('pod')
    const NEW = `${next('mallory')}@evil.test`
    expect((await post('/api/auth/email', { email: NEW, currentPassword: OWN }, A.token)).status).toBe(200)
    expect((await me(A.token)).status).toBe(200)
    // Another pod ends the person's sessions (a change of role): its forget clears ITS cache, not this one's.
    await Identity.updateOne({ _id: A.identityId }, { $inc: { tokenVersion: 1 } }).exec()
    const ended = await post('/api/auth/email/confirm', { code: mailbox.confirmationCode(NEW), newPassword: `mallory-${randomUUID()}` }, A.token)
    expect([ended.status, ended.body?.code]).toEqual([409, 'confirmation_spent'])
    expect((await personOf(A.identityId)).email).toBe(A.email)
    // Refused before the transaction, and spent: the version is read there first (the transaction reads it again).
    expect(await openChanges(A.identityId)).toBe(0)
    // A session signed in after the move of the version holds the person's version, but the code was asked before it.
    const newer = await login(A.email, OWN)
    const r = await post('/api/auth/email/confirm', { code: mailbox.confirmationCode(NEW), newPassword: `mallory-${randomUUID()}` }, newer.body.token)
    expect(r.status).not.toBe(200)
    expect((await personOf(A.identityId)).email).toBe(A.email)
  })

  it('F4: a proven address moves only with a code from it too; its mail names the new address and says to reset', async () => {
    const A = await provenAdmin('both')
    const NEW = `${next('moved')}@new.test`
    const sentBefore = mailbox.sent.length
    const asked = await post('/api/auth/email', { email: NEW, currentPassword: OWN }, A.token)
    expect([asked.status, asked.body?.alsoSentTo]).toEqual([200, A.email])
    const toOld = mailsTo(A.email, sentBefore)
    expect(toOld.length).toBe(1)
    expect(mailbox.html(toOld[0])).toContain(NEW)
    expect(mailbox.html(toOld[0])).toContain('reset your password')
    const [newCode, oldCode] = [mailbox.confirmationCode(NEW)!, mailbox.confirmationCode(A.email)!]
    expect(newCode).not.toBe(oldCode)
    const pw = `new-own-${randomUUID()}`
    // The new mailbox alone (a stolen password, a mailbox of the thief's): refused, and nothing changes.
    const alone = await post('/api/auth/email/confirm', { code: newCode, newPassword: pw }, A.token)
    expect([alone.status, alone.body?.code]).toEqual([403, 'confirmation_wrong'])
    const swapped = await post('/api/auth/email/confirm', { code: oldCode, oldCode: newCode, newPassword: pw }, A.token)
    expect([swapped.status, swapped.body?.code]).toEqual([403, 'confirmation_wrong'])
    expect((await personOf(A.identityId)).email).toBe(A.email)
    const done = await post('/api/auth/email/confirm', { code: newCode, oldCode, newPassword: pw }, A.token)
    expect(done.status).toBe(200)
    expect([(await personOf(A.identityId)).email, (await personOf(A.identityId)).emailVerified]).toEqual([NEW, true])
  })

  it('F4: an unproven address moves with the new code alone, and no code goes to it', async () => {
    const A = await unprovenAdmin('single')
    const NEW = `${next('moved')}@new.test`
    const sentBefore = mailbox.sent.length
    const asked = await post('/api/auth/email', { email: NEW, currentPassword: OWN }, A.token)
    expect(asked.status).toBe(200)
    expect(asked.body?.alsoSentTo).toBeUndefined()
    expect(mailsTo(A.email, sentBefore).length).toBe(0)
    const done = await post('/api/auth/email/confirm', { code: mailbox.confirmationCode(NEW), newPassword: `n-${randomUUID()}` }, A.token)
    expect(done.status).toBe(200)
    expect((await personOf(A.identityId)).email).toBe(NEW)
  })

  it('F5: a stranger asking for an address never blocks its owner from moving to it', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true })
    try {
      const A = await unprovenAdmin('owner')
      const S = await unprovenAdmin('stranger')
      const TARGET = `${next('target')}@new.test`
      const byStranger: number[] = []
      for (let i = 0; i < 4; i++) byStranger.push((await post('/api/auth/email', { email: TARGET, currentPassword: OWN }, S.token)).status)
      expect(byStranger).toEqual([200, 200, 200, 429])
      expect((await post('/api/auth/email', { email: TARGET, currentPassword: OWN }, A.token)).status).toBe(200)
      expect(emailChangeKeysOf(A.identityId, TARGET, '203.0.113.9')).toEqual([
        `email-change:${A.identityId}`, `email-change-addr:${TARGET}|${A.identityId}`, 'email-change-ip:203.0.113.9',
      ])
    } finally {
      Object.assign(config.loginThrottle, saved)
      await LoginThrottle.deleteMany({}).exec()
    }
  })

  it('F8: a membership switched off on another pod is answered before anything changes', async () => {
    const A = await unprovenAdmin('switched')
    const NEW = `${next('moved')}@new.test`
    expect((await post('/api/auth/email', { email: NEW, currentPassword: OWN }, A.token)).status).toBe(200)
    expect((await me(A.token)).status).toBe(200)
    await User.updateOne({ _id: A.member._id }, { $set: { isActive: false } }).exec()
    const r = await post('/api/auth/email/confirm', { code: mailbox.confirmationCode(NEW), newPassword: `n-${randomUUID()}` }, A.token)
    expect(r.status).toBe(401)
    expect((await personOf(A.identityId)).email).toBe(A.email)
    expect(await openChanges(A.identityId)).toBe(1)
  })
})
