import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes, randomUUID } from 'crypto'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createApiApp } from '../../../api/src/api.js'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { AuthToken, Identity, Invite, User } from 'db/models'
import { inviteDao } from 'services/dao/invite.dao'
import { signInWithOAuth } from 'services/biz/oauth.service'
import { applyIdentityChanges } from 'services/biz/identity/identity-feed.service'
import { identityClaims } from 'services/biz/identity/session.service'
import jwt from '@elysiajs/jwt'

/**
 * #1411, mend 4: a proof of a person's address, or a change of it, ends what came before it
 * (`identity.service.ts#addressTurns`, the one function every proof and every change goes through).
 *
 * Review 3's probes E and E2: Mallory, an administrator of org E, adds a second account at her own address m2, signs in
 * there with her Google (a verified link), and changes the account's address to lena@x. Lena proves lena@x (a reset
 * link, or her own Google) and joins her employer X. Mallory's verified link survived the change and the proof (both
 * dropped only UNverified links), so her Google signed her in to Lena's account, X included.
 *
 * Now a change of the address drops every provider link (the person's and the memberships'), ends every session and
 * leaves the address unproven; a proof drops every link but the provider account making it. The tests also isolate each
 * proof from the change (a link placed on an unproven account directly, as one that survived a change before mend 4).
 */

let app: Elysia
let mailbox: Mailbox
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
/** A session of the person as they are now, as a sign-in would issue it. */
const personToken = async (identity: any): Promise<string> =>
  (signer as any).decorator.jwt.sign({ ...identityClaims(identity), exp: Math.floor(Date.now() / 1000) + 600 })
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
const login = (username: string, password: string) => post('/api/auth/login', { username, password })
const personOf = async (email: string): Promise<any> => Identity.findOne({ email }).select('+password').lean().exec()

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp()) as any
  mailbox = openMailbox()
}, 120_000)

afterAll(async () => {
  mailbox?.close()
  await teardownTestDB()
}, 60_000)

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

const googleOf = (email: string) => ({ provider: 'google', providerId: `g-${randomUUID()}`, email, emailVerified: true, name: 'Some One' })

/** Mallory, an administrator of E, adds an account at her own second address and signs in there with her Google. */
async function mallorysSecondAccount() {
  const E = await orgWithAdmin('mallory')
  const m2 = `${next('m2')}@gmail.test`
  const password = `m2-${randomUUID()}`
  const made = await post(`/api/org/${E.orgId}/user`, { email: m2, username: next('m2'), password, firstName: 'M', lastName: 'Two' }, E.token)
  expect(made.status).toBe(200)
  const google = googleOf(m2)
  await signInWithOAuth(google as any)
  const member: any = await User.findOne({ orgId: E.orgId, email: m2 }).lean().exec()
  // A membership's own link too (the org-slug path writes one), so that the change is seen to end those as well.
  await User.updateOne({ _id: member._id }, { $push: { oauthProviders: { provider: google.provider, providerId: google.providerId } } }).exec()
  const person = await personOf(m2)
  expect(person.oauthProviders.map((l: any) => [l.providerId, l.verified])).toEqual([[google.providerId, true]])
  return { E, m2, password, google, memberId: String(member._id) }
}

/** Lena's reset link, mailed to her address, as she reads it. */
async function resetLinkOf(address: string): Promise<string> {
  const forgot = await post('/api/auth/password/forgot', { email: address })
  expect(forgot.status).toBe(200)
  for (let i = mailbox.sent.length - 1; i >= 0; i--) {
    if (mailbox.to(mailbox.sent[i]).toLowerCase() !== address) continue
    const m = mailbox.html(mailbox.sent[i]).match(/reset-password#token=([^"&<\s]+)/)
    if (m) return decodeURIComponent(m[1])
  }
  throw new Error('no reset link mailed')
}

/** Her employer X invites lena@x, and she accepts as the proven person. */
async function lenaJoinsX(lena: string, password: string) {
  const X = await orgWithAdmin('employer')
  const invite: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: lena } as any)
  const session = await login(lena, password)
  expect(session.status).toBe(200)
  expect((await post(`/api/invite/${invite.code}/accept`, {}, session.body.token)).status).toBe(200)
  return X
}

/** Mallory's Google, after: it names no account (her link is gone), so it reaches no org of Lena's. */
async function mallorysGoogleFindsNothing(google: any) {
  const err = await captureRejection(signInWithOAuth(google))
  expect(err?.code).toBe('no_account')
}

/**
 * #1411 mend 5: an admin changes only an address nothing proved (`credentials_are_theirs`). Probes E and E2 hold the
 * change of address itself, so Mallory's m2 is made unproven again with her verified link on it, as an account that holds
 * a link nothing proved (one linked before #1407, or copied by the identity migration).
 */
async function unproveForTheChange(m2: string) {
  await Identity.updateOne({ email: m2 }, { $set: { emailVerified: false }, $unset: { emailVerifiedAt: 1 } }).exec()
}

describe('#1411 mend 4: probes E and E2', () => {
  it('probe E: the change of address ends Mallory\'s verified link and session; Lena\'s reset leaves her no way in', async () => {
    const { E, m2, google, memberId } = await mallorysSecondAccount()
    const before = await personOf(m2)
    // Her Google proved m2 (the first proof ended the password "Add user" set): she holds a session of the account.
    const session = { body: { token: await personToken(before) } }
    expect((await call('GET', '/api/auth/orgs', undefined, session.body.token)).status).toBe(200)
    const lena = `${next('lena')}@x.test`

    // #1411 mend 5 (G): her Google proved m2, so the address is the account's person's: no admin changes it, E's own
    // included. That closes probe E at its first step.
    const refused = await call('PUT', `/api/org/${E.orgId}/user/${memberId}`, { email: lena }, E.token)
    expect([refused.status, refused.body?.code]).toEqual([409, 'credentials_are_theirs'])
    // The change itself, on an account whose verified link nothing proved (one linked before #1407, or by a migration).
    await unproveForTheChange(m2)
    expect((await call('PUT', `/api/org/${E.orgId}/user/${memberId}`, { email: lena }, E.token)).status).toBe(200)
    const atLena = await personOf(lena)
    // The change carries no proof and no provider link across it, and ends every session.
    expect([atLena.emailVerified, atLena.oauthProviders, atLena.tokenVersion > before.tokenVersion]).toEqual([false, [], true])
    expect(((await User.findById(memberId).lean().exec()) as any).oauthProviders).toEqual([])
    expect((await call('GET', '/api/auth/orgs', undefined, session.body.token)).status).toBe(401)
    await mallorysGoogleFindsNothing(google)

    // Lena: "Forgot password", the mailed link, her own password. The first proof.
    const LENA = `lena-own-${randomUUID()}`
    expect((await post('/api/auth/password/reset', { token: await resetLinkOf(lena), newPassword: LENA })).status).toBe(200)
    const X = await lenaJoinsX(lena, LENA)
    expect(await User.exists({ orgId: X.orgId, identityId: atLena._id })).toBeTruthy()
    await mallorysGoogleFindsNothing(google)
  })

  it('probe E2: the same through Lena\'s Google, the provider\'s first proof: only her link is left', async () => {
    const { E, m2, google, memberId } = await mallorysSecondAccount()
    const lena = `${next('lena')}@x.test`
    await unproveForTheChange(m2)
    expect((await call('PUT', `/api/org/${E.orgId}/user/${memberId}`, { email: lena }, E.token)).status).toBe(200)
    const lenaGoogle = googleOf(lena)
    await signInWithOAuth(lenaGoogle as any)
    const proven = await personOf(lena)
    expect(proven.emailVerified).toBe(true)
    expect(proven.oauthProviders.map((l: any) => l.providerId)).toEqual([lenaGoogle.providerId])
    await mallorysGoogleFindsNothing(google)
  })
})

/**
 * Each proof on its own, with no change before it: an unproven account at lena@x already carrying Mallory's verified
 * link (as one that survived a change before mend 4 would, or any row a script or a restore wrote).
 */
async function unprovenWithMallorysLink() {
  const E = await orgWithAdmin('maker')
  const lena = `${next('lena')}@x.test`
  const password = `admin-set-${randomUUID()}`
  expect((await post(`/api/org/${E.orgId}/user`, { email: lena, username: next('l'), password, firstName: 'Lena', lastName: 'L' }, E.token)).status).toBe(200)
  const mallory = googleOf(`${next('mallory')}@gmail.test`)
  const stale = { provider: 'microsoft', providerId: `ms-${randomUUID()}`, verified: false, linkedAt: new Date() }
  await Identity.updateOne(
    { email: lena },
    { $push: { oauthProviders: { $each: [{ provider: mallory.provider, providerId: mallory.providerId, verified: true, linkedAt: new Date() }, stale] } } },
  ).exec()
  const member: any = await User.findOne({ orgId: E.orgId, email: lena }).lean().exec()
  await User.updateOne({ _id: member._id }, { $push: { oauthProviders: { provider: mallory.provider, providerId: mallory.providerId } } }).exec()
  return { E, lena, password, mallory, memberId: String(member._id) }
}

describe('#1411 mend 4: each proof ends every provider link set before it, verified or not', () => {
  it('a reset that is the first proof (`provenByMail`): no link is left, on the person or the memberships', async () => {
    const { lena, mallory, memberId } = await unprovenWithMallorysLink()
    const LENA = `lena-own-${randomUUID()}`
    expect((await post('/api/auth/password/reset', { token: await resetLinkOf(lena), newPassword: LENA })).status).toBe(200)
    const proven = await personOf(lena)
    expect([proven.emailVerified, proven.passwordSetBy, proven.oauthProviders]).toEqual([true, 'self', []])
    expect(((await User.findById(memberId).lean().exec()) as any).oauthProviders).toEqual([])
    await mallorysGoogleFindsNothing(mallory)
  })

  it('a provider\'s first proof (`provenByProvider`): only the provider account making it is left', async () => {
    const { lena, mallory, memberId } = await unprovenWithMallorysLink()
    const lenaGoogle = googleOf(lena)
    await signInWithOAuth(lenaGoogle as any)
    const proven = await personOf(lena)
    expect(proven.emailVerified).toBe(true)
    expect(proven.password).toBeUndefined()
    expect(proven.oauthProviders.map((l: any) => [l.providerId, l.verified])).toEqual([[lenaGoogle.providerId, true]])
    expect(((await User.findById(memberId).lean().exec()) as any).oauthProviders).toEqual([])
    await mallorysGoogleFindsNothing(mallory)
  })

  it('an administrator\'s switch-on of a registrant (no proof) ends every link with the registrant\'s password', async () => {
    const E = await orgWithAdmin('switcher')
    const lena = `${next('lena')}@x.test`
    const invite: any = await inviteDao.createInvite({ orgId: E.orgId, inviterId: String(E.member._id), targetEmail: lena } as any)
    const reg = await post('/api/auth/register', { email: lena, username: next('lena'), password: `reg-${randomUUID()}`, firstName: 'Lena', lastName: 'L', inviteCode: invite.code })
    expect(reg.status).toBe(200)
    const mallory = googleOf(`${next('mallory')}@gmail.test`)
    await Identity.updateOne(
      { email: lena },
      { $push: { oauthProviders: { provider: mallory.provider, providerId: mallory.providerId, verified: true, linkedAt: new Date() } } },
    ).exec()
    expect((await call('PUT', `/api/org/${E.orgId}/user/${reg.body.userId}`, { isActive: true }, E.token)).status).toBe(200)
    const live = await personOf(lena)
    expect([live.isActive, live.emailVerified, live.password, live.oauthProviders]).toEqual([true, false, undefined, []])
    await mallorysGoogleFindsNothing(mallory)
  })
})

describe('#1411 mend 4: a change of address carries no proof across it', () => {
  it('the identity feed\'s change (a server\'s copy): unproven, no provider link, no link mailed to the old address', async () => {
    const email = `${next('ana')}@shop.test`
    const ana: any = await Identity.create({
      email, emailVerified: true, emailVerifiedAt: new Date(), isActive: true, firstName: 'Ana', lastName: 'Shop', tokenVersion: 2,
      oauthProviders: [{ provider: 'google', providerId: `g-${randomUUID()}`, verified: true, linkedAt: new Date() }],
    })
    await AuthToken.create({ purpose: 'password_reset', identityId: ana._id, tokenHash: randomBytes(32).toString('hex'), email, expiresAt: new Date(Date.now() + 3600_000) })
    const moved = `${next('ana-new')}@shop.test`
    expect(await applyIdentityChanges([{ iid: String(ana._id), email: moved, firstName: 'Ana', lastName: 'Shop', tv: 2, active: true }])).toBe(1)
    const after: any = await Identity.findById(ana._id).lean().exec()
    expect([after.email, after.emailVerified, after.emailVerifiedAt, after.oauthProviders]).toEqual([moved, false, undefined, []])
    // The sessions end by the version lgrai.app sends with the change: none is made up here.
    expect(after.tokenVersion).toBe(2)
    expect(await AuthToken.exists({ identityId: ana._id, usedAt: null })).toBeNull()
  })

  it('an administrator\'s change of a membership with no person ends its own provider links', async () => {
    const E = await orgWithAdmin('unlinked')
    const old = `${next('old')}@x.test`
    const member: any = await createTestUser(E.org._id, { email: old, oauthProviders: [{ provider: 'google', providerId: `g-${randomUUID()}` }] } as any)
    expect(member.identityId ?? null).toBeNull()
    const moved = `${next('new')}@x.test`
    expect((await call('PUT', `/api/org/${E.orgId}/user/${member._id}`, { email: moved }, E.token)).status).toBe(200)
    const after: any = await User.findById(member._id).lean().exec()
    expect([after.email, after.oauthProviders]).toEqual([moved, []])
  })
})

describe('#1411 mend 4 (finding 4): a new activation link is limited per address and per IP, as a reset request is', () => {
  it('the fourth request for one address answers 429, and another address is still served', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true, perIp: 5 })
    try {
      const email = `${next('resend')}@x.test`
      const from = (ip: string, address = email) => post('/api/auth/activate/resend', { email: address }, undefined, { 'x-real-ip': ip })
      for (let i = 0; i < 3; i++) expect((await from(`198.51.100.${10 + i}`)).status).toBe(200)
      const limited = await from('198.51.100.20')
      expect([limited.status, limited.body?.code]).toEqual([429, 'too_many_attempts'])
      // Per IP: one address asking for many.
      for (let i = 0; i < 2; i++) expect((await from('203.0.113.70', `${next('spray')}@x.test`)).status).toBe(200)
      expect((await from('203.0.113.70', `${next('spray')}@x.test`)).status).toBe(200)
      expect((await from('203.0.113.70', `${next('spray')}@x.test`)).status).toBe(200)
      expect((await from('203.0.113.70', `${next('spray')}@x.test`)).status).toBe(200)
      expect((await from('203.0.113.70', `${next('spray')}@x.test`)).status).toBe(429)
    } finally {
      Object.assign(config.loginThrottle, saved)
    }
  })
})

describe('#1411 mend 4 (finding 6): the person\'s list never discloses the code of an invitation that asks the address confirmed first', () => {
  it('lists it by id, without its code; asking mails the invitation to the address, and only that one', async () => {
    const E = await orgWithAdmin('maker6')
    const lena = `${next('lena')}@x.test`
    const password = `admin-set-${randomUUID()}`
    expect((await post(`/api/org/${E.orgId}/user`, { email: lena, username: next('l'), password, firstName: 'Lena', lastName: 'L' }, E.token)).status).toBe(200)
    const X = await orgWithAdmin('employer6')
    const invite: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: lena } as any)
    const other: any = await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: `${next('someone')}@x.test` } as any)
    const session = await login(lena, password)
    const listed = await call('GET', '/api/auth/orgs', undefined, session.body.token)
    const item = listed.body.invitations.find((i: any) => i.inviteId === String(invite._id))
    // #1411 mend 5 (N3): nothing that names the org or the role either.
    expect(item).toEqual({ confirmAddress: true, inviteId: String(invite._id) })
    expect(item.code).toBeUndefined()
    expect(JSON.stringify(listed.body)).not.toContain(invite.code)

    const before = mailbox.sent.length
    const mailed = await post(`/api/auth/invitations/${invite._id}/mail`, {}, session.body.token)
    expect(mailed.status).toBe(200)
    const sent = mailbox.sent.slice(before)
    expect(sent.map(m => mailbox.to(m))).toEqual([lena])
    expect(mailbox.html(sent[0])).toContain(`/invite/${invite.code}`)
    expect(JSON.stringify(mailed.body)).not.toContain(invite.code)
    // Another's invitation: the same answer, and nothing mailed.
    const again = mailbox.sent.length
    const foreign = await post(`/api/auth/invitations/${other._id}/mail`, {}, session.body.token)
    expect([foreign.status, foreign.body?.message]).toEqual([200, mailed.body.message])
    expect(mailbox.sent.length).toBe(again)

    // A proven person sees the code, as before.
    const LENA = `lena-own-${randomUUID()}`
    expect((await post('/api/auth/password/reset', { token: await resetLinkOf(lena), newPassword: LENA })).status).toBe(200)
    const proven = await login(lena, LENA)
    const relisted = await call('GET', '/api/auth/orgs', undefined, proven.body.token)
    expect(relisted.body.invitations.find((i: any) => i.orgId === X.orgId)).toMatchObject({ code: invite.code })
    expect(await Invite.exists({ _id: invite._id, status: 'active' })).toBeTruthy()
  })
})
