import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { randomBytes, randomUUID } from 'crypto'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createApiApp } from '../../../api/src/api.js'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { AuthToken, Identity, User } from 'db/models'
import { inviteDao } from 'services/dao/invite.dao'
import { confirmsAddressFirst, joinOrgByInvite } from 'services/biz/identity/account.service'
import { identityClaims } from 'services/biz/identity/session.service'

/**
 * #1411, mend 3 (F4): an account at someone else's unproven address takes no invitation pinned to that address.
 *
 * The review's probe B: Mallory, an administrator of org E, makes an account at lena@x ("Add user", her password), signs
 * in with it and changes the password, which makes it `self`. Mend 2 refused a pinned invitation only to a registrant's
 * password, so Lena's employer X's invitation to lena@x was listed to Mallory and accepted by her. The same goes through
 * an administrator's `PUT /user/:id { password }` (variant 1), or an account made at Mallory's own address whose address
 * is then changed to lena@x (variant 2).
 *
 * Now accepting an invitation pinned to an address that nothing proved mails a code to the address
 * (`account.service.ts#confirmsAddressFirst`), whatever `passwordSetBy` says, and only that code, with the password the
 * mailbox's reader chooses, accepts it (`POST /invite/:code/confirm`): reset-grade, it proves the address and ends every
 * credential set before it. Nobody is refused a sign-in for an unproven address (the coordinator's ruling).
 */

let app: Elysia
let mailbox: Mailbox
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const OWN = `own-password-${randomUUID()}`
const LENA = `lena-chose-${randomUUID()}`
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
const personOf = async (email: string): Promise<any> => Identity.findOne({ email }).select('+password').lean().exec()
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

/** Lena's employer X invites lena@x. */
async function employerInvites(address: string) {
  const X = await orgWithAdmin('employer')
  const invite: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: address } as any)
  return { X, invite }
}

/**
 * Whoever holds the account at lena@x (Mallory, signed in with `password`) tries to take X's invitation: it is listed,
 * marked; accepting it only mails a code to lena@x; no code she can make up confirms it; nothing is joined.
 */
async function mallorysTurn(lena: string, password: string, invite: any, xOrgId: string) {
  const session = await login(lena, password)
  // No sign-in is refused for an unproven address (the coordinator's ruling).
  expect(session.status).toBe(200)
  const token = session.body.token as string
  const listed = await call('GET', '/api/auth/orgs', undefined, token)
  // #1411 mend 5 (N3): listed by its id only, nothing naming X or the role.
  expect(listed.body.invitations.find((i: any) => i.inviteId === String(invite._id))).toEqual({ confirmAddress: true, inviteId: String(invite._id) })
  expect(JSON.stringify(listed.body.invitations)).not.toContain(xOrgId)

  const mailsBefore = mailbox.sent.length
  const accepted = await post(`/api/invite/${invite.code}/accept`, {}, token)
  expect([accepted.status, accepted.body?.joined, accepted.body?.confirms]).toEqual([202, 'confirm', 'address'])
  // The code went to lena@x, and is in no answer.
  const code = mailbox.confirmationCode(lena)!
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
  expect(mailbox.sent.length).toBe(mailsBefore + 1)
  expect(JSON.stringify(accepted.body)).not.toContain(code)
  expect(await User.exists({ orgId: xOrgId, identityId: (await personOf(lena))._id })).toBeNull()

  // A guess is refused, and so is the confirmation without a code; neither joins.
  const guess = code.startsWith('A') ? 'BBBBBBBB' : 'AAAAAAAA'
  const wrong = await post(`/api/invite/${invite.code}/confirm`, { confirmation: guess, newPassword: `mallory-${randomUUID()}` }, token)
  expect([wrong.status, wrong.body?.code]).toEqual([403, 'confirmation_wrong'])
  expect((await post(`/api/invite/${invite.code}/confirm`, { confirmation: '', newPassword: `mallory-${randomUUID()}` }, token)).status).toBe(422)
  // Nor does the service, asked directly.
  const direct: any = await captureRejection(joinOrgByInvite((await personOf(lena))._id, invite.code).then(r => {
    if ('joined' in r && r.joined === 'confirm') throw Object.assign(new Error('confirm'), { code: 'mailed' })
    return r
  }))
  expect(direct?.code).toBe('mailed')
  expect(await User.exists({ orgId: xOrgId, identityId: (await personOf(lena))._id })).toBeNull()
  return token
}

/** Lena reads her mailbox: the code and the password she chooses accept X's invitation, and end everything set before. */
async function lenasTurn(lena: string, invite: any, xOrgId: string, mallorysToken: string, oldPasswords: string[]) {
  const before = await personOf(lena)
  // Lena signs in where she can (the account's holder may have changed its password; here she takes a session as the
  // person, as a reset or another device would give her) and asks for a code of her own.
  const token = await personToken(before)
  const accepted = await post(`/api/invite/${invite.code}/accept`, {}, token)
  expect([accepted.status, accepted.body?.confirms]).toEqual([202, 'address'])
  const code = mailbox.confirmationCode(lena)!
  const confirmed = await post(`/api/invite/${invite.code}/confirm`, { confirmation: code, newPassword: LENA }, token)
  expect(confirmed.status).toBe(200)
  expect(confirmed.body.token).toBeTruthy()
  expect(confirmed.body.org?.id ?? confirmed.body.user?.orgId).toBe(xOrgId)

  const after = await personOf(lena)
  expect([after.emailVerified, after.passwordSetBy, after.tokenVersion]).toEqual([true, 'self', (before.tokenVersion ?? 0) + 1])
  expect(await User.exists({ orgId: xOrgId, identityId: after._id, isActive: true })).not.toBeNull()
  // Every password set before the proof is gone, and so is the session of whoever held the account.
  for (const old of oldPasswords) expect((await login(lena, old)).status).toBe(401)
  expect((await login(lena, LENA)).status).toBe(200)
  expect((await call('GET', '/api/auth/orgs', undefined, mallorysToken)).status).toBe(401)
  // The code is used: it accepts nothing again.
  expect(await AuthToken.countDocuments({ identityId: after._id, purpose: 'member_confirmation', usedAt: null })).toBe(0)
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

describe('#1411 mend 3 (F4): an invitation pinned to an address nothing proved is accepted only with the code mailed to it', () => {
  it('probe B: an admin-made account at lena@x whose password its holder changed (self) is mailed a code, takes nothing without it, and Lena takes the invitation with it', async () => {
    const E = await orgWithAdmin('mallory')
    const lena = `${next('lena')}@x.test`
    const ADMINPW = `admin-set-${randomUUID()}`
    const M = `mallory-chose-${randomUUID()}`
    const made = await post(`/api/org/${E.orgId}/user`, { email: lena, username: next('l'), password: ADMINPW, firstName: 'Lena', lastName: 'L', roleKey: 'member' }, E.token)
    expect(made.status).toBe(200)
    const signed = await login(lena, ADMINPW)
    expect(signed.status).toBe(200)
    expect((await post('/api/auth/password', { currentPassword: ADMINPW, newPassword: M }, signed.body.token)).status).toBe(200)
    expect(await personOf(lena)).toMatchObject({ emailVerified: false, passwordSetBy: 'self' })

    const { X, invite } = await employerInvites(lena)
    const mallorys = await mallorysTurn(lena, M, invite, X.orgId)
    await lenasTurn(lena, invite, X.orgId, mallorys, [ADMINPW, M])
  })

  it('variant 1: the administrator sets the account\'s password (PUT /user/:id): the same code is asked, and Lena takes the invitation with it', async () => {
    const E = await orgWithAdmin('mallory-put')
    const lena = `${next('lena')}@x.test`
    const FIRST = `first-${randomUUID()}`
    const SET = `admin-put-${randomUUID()}`
    const made = await post(`/api/org/${E.orgId}/user`, { email: lena, username: next('l'), password: FIRST, firstName: 'Lena', lastName: 'L', roleKey: 'member' }, E.token)
    expect(made.status).toBe(200)
    const memberId = made.body.user?._id ?? made.body._id ?? (await User.findOne({ orgId: E.orgId, email: lena }).lean().exec())!._id
    expect((await call('PUT', `/api/org/${E.orgId}/user/${memberId}`, { password: SET }, E.token)).status).toBe(200)
    expect(await personOf(lena)).toMatchObject({ emailVerified: false, passwordSetBy: 'admin' })

    const { X, invite } = await employerInvites(lena)
    const mallorys = await mallorysTurn(lena, SET, invite, X.orgId)
    await lenasTurn(lena, invite, X.orgId, mallorys, [FIRST, SET])
  })

  it('variant 2: an account made at the administrator\'s own address, its address then changed to lena@x, is unproven there: the code is asked', async () => {
    const E = await orgWithAdmin('mallory-move')
    const own = `${next('mallory')}@evil.test`
    const lena = `${next('lena')}@x.test`
    const PW = `admin-made-${randomUUID()}`
    const made = await post(`/api/org/${E.orgId}/user`, { email: own, username: next('m'), password: PW, firstName: 'Lena', lastName: 'L', roleKey: 'member' }, E.token)
    expect(made.status).toBe(200)
    const memberId = (await User.findOne({ orgId: E.orgId, email: own }).lean().exec())!._id
    expect((await call('PUT', `/api/org/${E.orgId}/user/${memberId}`, { email: lena }, E.token)).status).toBe(200)
    expect(await personOf(lena)).toMatchObject({ emailVerified: false })

    const { X, invite } = await employerInvites(lena)
    const mallorys = await mallorysTurn(lena, PW, invite, X.orgId)
    await lenasTurn(lena, invite, X.orgId, mallorys, [PW])
  })

  it('a person whose address is proven accepts as before: no code, no mail, no mark', async () => {
    const lena = `${next('proven')}@x.test`
    const person: any = await Identity.create({
      email: lena, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'Le', lastName: 'Na',
    })
    const { X, invite } = await employerInvites(lena)
    const listed = await call('GET', '/api/auth/orgs', undefined, await personToken(person))
    expect(listed.body.invitations.find((i: any) => i.orgId === X.orgId)?.confirmAddress).toBeUndefined()
    const mails = mailbox.sent.length
    const joined: any = await joinOrgByInvite(person._id, invite.code)
    expect([String(joined.org._id), mailbox.sent.length]).toEqual([X.orgId, mails])
  })

  it('an unpinned invitation is a bearer code by design: no address to prove, no code asked', async () => {
    const email = `${next('open')}@x.test`
    const person: any = await Identity.create({
      email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: false, isActive: true, firstName: 'O', lastName: 'Pen',
    })
    const X = await orgWithAdmin('open-invite')
    const invite: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), maxUses: 3 } as any)
    expect(confirmsAddressFirst(person, invite)).toBe(false)
    const joined: any = await joinOrgByInvite(person._id, invite.code)
    expect(String(joined.org._id)).toBe(X.orgId)
  })

  it('the confirmation asks the password before a try of the code is spent, and five wrong codes end the code', async () => {
    const lena = `${next('tries')}@x.test`
    const person: any = await Identity.create({
      email: lena, password: await Bun.password.hash(OWN), passwordSetBy: 'admin', emailVerified: false, isActive: true, firstName: 'Tr', lastName: 'Ies',
    })
    const { X, invite } = await employerInvites(lena)
    const token = await personToken(person)
    expect((await post(`/api/invite/${invite.code}/accept`, {}, token)).status).toBe(202)
    const code = mailbox.confirmationCode(lena)!
    // A password of the wrong length: refused before the code is tried.
    expect((await post(`/api/invite/${invite.code}/confirm`, { confirmation: code, newPassword: 'short' }, token)).status).toBe(422)
    const wrongs: string[] = []
    for (const guess of ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC', 'DDDDDDDD', 'EEEEEEEE'].filter(g => g !== code).slice(0, 5)) {
      wrongs.push((await post(`/api/invite/${invite.code}/confirm`, { confirmation: guess, newPassword: LENA }, token)).body?.code)
    }
    expect(wrongs.at(-1)).toBe('confirmation_attempts')
    const late = await post(`/api/invite/${invite.code}/confirm`, { confirmation: code, newPassword: LENA }, token)
    expect([late.status, late.body?.code]).toEqual([429, 'confirmation_attempts'])
    expect(await User.exists({ orgId: X.orgId, identityId: person._id })).toBeNull()
    // The address and the password are as they were: only a code that comes back proves anything.
    expect(await personOf(lena)).toMatchObject({ emailVerified: false, passwordSetBy: 'admin' })
    expect((await login(lena, OWN)).status).toBe(200)
  })
})
