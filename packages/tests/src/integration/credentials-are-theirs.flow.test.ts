import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createApiApp } from '../../../api/src/api.js'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { Identity, IdpCode, Invite, LoginThrottle, OAuthHandoff, Role, User } from 'db/models'
import { inviteDao } from 'services/dao/invite.dao'
import { ADMIN_RESETS_PER_ADDRESS, addNowKeysOf, adminResetKeysOf, inviteMailKeysOf } from 'services/biz/login-throttle.service'
import { applyAdminIdentityEdit } from 'services/biz/identity/identity.service'
import { requestPasswordReset, resetPassword } from 'services/biz/identity/account.service'

/**
 * #1411, mend 5: what review 4 found after a proof of the address ended every credential set before it.
 *
 * G: the admin of the org planted BEFORE the proof re-takes the proven account. Mallory makes lena@x a member of her org E
 * (a registration through E's invitation, or "Add user"), and E is the only org of that account. Lena proves her address
 * (the activation link, or a reset), which ends Mallory's password. Then Mallory, still E's administrator, set Lena's
 * password (`PUT /api/org/E/user/:id`), signed in as her, made it her own and accepted Lena's employer X's invitation.
 * The coordinator's ruling: a proven address's credentials belong to its person. An org admin sets a password or an
 * address only for a person whose address nothing proved (production's 81 store staff); for a proven one they mail a
 * reset link, which only the mailbox's reader can use.
 *
 * N1: the mail of an invitation (`POST /auth/invitations/:id/mail`) counted every post, a stranger's too, under the
 * invitation alone, before it asked whose it was: a stranger spent the owner's allowance. N2: "Add now" for an unproven
 * address mails the invitation that proves it. N3: the org picker named an invitation's org and role to whoever held an
 * account at an address nothing proved. N5: a proof also ends the person's open sign-in hand-offs.
 *
 * #1426 (review 5's probes made tests): T1, the admin edit's in-transaction re-check is what refuses a proof that lands
 * between its two checks; T4, an administrator's reset links are limited per org and address, under a per-address
 * ceiling; T5, "Add now" for an unproven coworker mails no more than an invitation's own mail allows.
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

/** The newest link of this kind mailed to `address`, as its reader opens it. */
function linkMailedTo(address: string, pattern: RegExp): string | undefined {
  for (let i = mailbox.sent.length - 1; i >= 0; i--) {
    if (mailbox.to(mailbox.sent[i]).toLowerCase() !== address) continue
    const m = mailbox.html(mailbox.sent[i]).match(pattern)
    if (m) return decodeURIComponent(m[1]!)
  }
  return undefined
}
const RESET = /reset-password#token=([^"&<\s]+)/

/** Lena chooses her password by a reset link mailed to her (the first proof, or a later one). */
async function resetsHerself(address: string, password: string) {
  const token = linkMailedTo(address, RESET)
  expect(token).toBeDefined()
  const r = await post('/api/auth/password/reset', { token, newPassword: password })
  expect(r.status).toBe(200)
}

/**
 * Review 4's G, both ways the account was planted. Mallory administers E; lena@x is a member of E and of nothing else;
 * her employer X has invited lena@x. Lena proves her address and chooses her password.
 */
async function plantedThenProven(how: 'registration' | 'add-user') {
  const E = await orgWithAdmin('mallory')
  const X = await orgWithAdmin('employer')
  const lena = `${next('lena')}@x.test`
  const LENA = `lena-own-${randomUUID()}`
  let memberId: string
  if (how === 'registration') {
    const invE: any = await inviteDao.createInvite({ orgId: E.orgId, inviterId: String(E.member._id), targetEmail: lena } as any)
    const reg = await post('/api/auth/register', {
      email: lena, username: next('lena'), password: `p-${randomUUID()}`, firstName: 'Lena', lastName: 'L', inviteCode: invE.code,
    })
    expect(reg.status).toBe(200)
    memberId = reg.body.userId
    await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: lena } as any)
    // Her own sign-up says the address has an account; she asks for a new link and opens it.
    expect((await post('/api/auth/activate/resend', { email: lena })).status).toBe(200)
    const code = mailbox.activationCode(memberId)
    expect(code).toBeDefined()
    expect((await post('/api/auth/activate', { userId: memberId, token: code, newPassword: LENA })).status).toBe(200)
  } else {
    const made = await post(`/api/org/${E.orgId}/user`, {
      email: lena, username: next('l'), password: `adm-${randomUUID()}`, firstName: 'Lena', lastName: 'L',
    }, E.token)
    expect(made.status).toBe(200)
    memberId = String((await User.findOne({ orgId: E.orgId, email: lena }).lean().exec())!._id)
    await inviteDao.createInvite({ orgId: X.orgId, inviterId: String(X.member._id), targetEmail: lena } as any)
    expect((await post('/api/auth/password/forgot', { email: lena })).status).toBe(200)
    await resetsHerself(lena, LENA)
  }
  const proven = await personOf(lena)
  expect([proven.emailVerified, proven.passwordSetBy]).toEqual([true, 'self'])
  // E is still the only org of the account, as review 4 found it: nothing shares the person.
  expect(await User.countDocuments({ identityId: proven._id, isActive: true })).toBe(1)
  return { E, X, lena, LENA, memberId, identityId: String(proven._id) }
}

describe('G: a proven address\'s credentials belong to its person', () => {
  for (const how of ['registration', 'add-user'] as const) {
    it(`G (${how}): the admin of the org planted before the proof cannot set the password or the address again`, async () => {
      const { E, X, lena, LENA, memberId, identityId } = await plantedThenProven(how)
      const Q = `q-${randomUUID()}`
      const setPw = await put(`/api/org/${E.orgId}/user/${memberId}`, { password: Q }, E.token)
      expect([setPw.status, setPw.body?.code]).toEqual([409, 'credentials_are_theirs'])
      expect(setPw.body?.message).toBe('This person has confirmed their email; they set their own password. Send them a reset link instead.')
      // The address is the other half of the account: changed to Mallory's own, a reset would come to her.
      const setMail = await put(`/api/org/${E.orgId}/user/${memberId}`, { email: `${next('mine')}@mallory.test` }, E.token)
      expect([setMail.status, setMail.body?.code]).toEqual([409, 'credentials_are_theirs'])

      expect((await login(lena, Q)).status).toBe(401)
      const own = await login(lena, LENA)
      expect(own.status).toBe(200)
      const after = await personOf(lena)
      expect([after.email, after.passwordSetBy]).toEqual([lena, 'self'])
      // Nobody but Lena is in X as her.
      expect(await User.exists({ orgId: X.orgId, identityId })).toBeNull()

      // What E's administrator may still do: correct the name, and mail her a reset link.
      expect((await put(`/api/org/${E.orgId}/user/${memberId}`, { firstName: 'Lena-Marie' }, E.token)).status).toBe(200)
      const sentBefore = mailbox.sent.length
      const link = await post(`/api/org/${E.orgId}/user/${memberId}/reset-link`, {}, E.token)
      expect([link.status, link.body?.message]).toEqual([200, 'We sent them a link to choose a new password.'])
      const mailed = mailbox.sent.slice(sentBefore).filter(m => mailbox.to(m).toLowerCase() === lena)
      expect(mailed.length).toBe(1)
      expect((await login(lena, LENA)).status).toBe(200)
    })
  }

  it('the users list marks a proven person (`addressProven`), and an unproven one stays the admin\'s to manage', async () => {
    const E = await orgWithAdmin('staff-org')
    const staff = `${next('staff')}@shop.test`
    const made = await post(`/api/org/${E.orgId}/user`, { email: staff, username: next('s'), password: `adm-${randomUUID()}`, firstName: 'S', lastName: 'T' }, E.token)
    expect(made.status).toBe(200)
    const member: any = await User.findOne({ orgId: E.orgId, email: staff }).lean().exec()
    // Production's 81 people: an unproven address and an admin's password, which the admin sets again.
    const P = `adm2-${randomUUID()}`
    expect((await put(`/api/org/${E.orgId}/user/${member._id}`, { password: P }, E.token)).status).toBe(200)
    expect((await login(staff, P)).status).toBe(200)

    const list = await call('GET', `/api/org/${E.orgId}/user`, undefined, E.token)
    expect(list.status).toBe(200)
    const rowOf = (email: string) => list.body.users.find((u: any) => u.email === email)
    expect(rowOf(staff).addressProven).toBe(false)
    expect(rowOf(E.member.email).addressProven).toBe(true)
  })

  it('the reset link asks users.edit, the org\'s own member, and no more than three mails per address in a window', async () => {
    const E = await orgWithAdmin('reset-org')
    const other = await orgWithAdmin('other-org')
    const staff = `${next('staff')}@shop.test`
    expect((await post(`/api/org/${E.orgId}/user`, { email: staff, username: next('s'), password: `adm-${randomUUID()}`, firstName: 'S', lastName: 'T' }, E.token)).status).toBe(200)
    const member: any = await User.findOne({ orgId: E.orgId, email: staff }).lean().exec()
    // Another org's administrator names this org's member under their own org: not found there.
    expect((await post(`/api/org/${other.orgId}/user/${member._id}/reset-link`, {}, other.token)).status).toBe(404)
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true })
    try {
      const answers: number[] = []
      for (let i = 0; i < 4; i++) answers.push((await post(`/api/org/${E.orgId}/user/${member._id}/reset-link`, {}, E.token)).status)
      expect(answers).toEqual([200, 200, 200, 429])
      // The person's own "Forgot password" keeps its allowance.
      expect((await post('/api/auth/password/forgot', { email: staff }, undefined, { 'x-real-ip': '203.0.113.77' })).status).toBe(200)
    } finally {
      Object.assign(config.loginThrottle, saved)
      await LoginThrottle.deleteMany({}).exec()
    }
  })
})

/** An account at an address nothing proved, with a password its holder knows, and an invitation pinned to that address. */
async function unprovenHolderInvited(label: string) {
  const X = await orgWithAdmin(`${label}-x`)
  const lena = `${next('lena')}@x.test`
  const PL = `adm-${randomUUID()}`
  expect((await post(`/api/org/${X.orgId}/user`, { email: lena, username: next('l'), password: PL, firstName: 'L', lastName: 'L' }, X.token)).status).toBe(200)
  const Y = await orgWithAdmin(`${label}-y`)
  const role: any = await Role.create({ orgId: Y.orgId, name: `Night shift ${next('r')}`, caps: [], all: false })
  const invite: any = await inviteDao.createInvite({ orgId: Y.orgId, inviterId: String(Y.member._id), targetEmail: lena, assignRoleId: String(role._id) } as any)
  const session = await login(lena, PL)
  expect(session.status).toBe(200)
  return { X, Y, lena, PL, role, invite, token: session.body.token as string, identityId: String((await personOf(lena))._id) }
}

describe('N3: the org picker names no org and no role to a holder whose address nothing proved', () => {
  it('lists only that an invitation waits, by its id; the mail to the address names the org and the role', async () => {
    const { Y, lena, role, invite, token } = await unprovenHolderInvited('n3')
    const orgs = await call('GET', '/api/auth/orgs', undefined, token)
    expect(orgs.status).toBe(200)
    expect(orgs.body.invitations).toEqual([{ inviteId: String(invite._id), confirmAddress: true }])
    const listed = JSON.stringify(orgs.body.invitations)
    for (const word of [Y.org.name, Y.org.slug, Y.orgId, role.name, invite.code]) expect(listed).not.toContain(word)

    const sentBefore = mailbox.sent.length
    expect((await post(`/api/auth/invitations/${invite._id}/mail`, {}, token)).status).toBe(200)
    const mailed = mailbox.sent.slice(sentBefore).filter(m => mailbox.to(m).toLowerCase() === lena)
    expect(mailed.length).toBe(1)
    expect(mailbox.html(mailed[0])).toContain(Y.org.name)
    expect(mailbox.html(mailed[0])).toContain(role.name)
  })
})

describe('N1: a stranger\'s posts never throttle the owner of an invitation', () => {
  it('only the owner\'s mails are counted, under the invitation and the person, and only when one went out', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true })
    try {
      const { lena, invite, token, identityId } = await unprovenHolderInvited('n1')
      const stranger = await orgWithAdmin('stranger')
      const burns: number[] = []
      for (let i = 0; i < 6; i++) {
        burns.push((await post(`/api/auth/invitations/${invite._id}/mail`, {}, stranger.token, { 'x-real-ip': `198.51.100.${10 + i}` })).status)
      }
      expect(burns).toEqual([200, 200, 200, 200, 200, 200])
      // Nothing was counted for the stranger's posts: no key of the invitation exists yet.
      expect(await LoginThrottle.countDocuments({ key: { $regex: `^invite-mail:${invite._id}` } })).toBe(0)

      const owner: number[] = []
      let mails = 0
      for (let i = 0; i < 4; i++) {
        const before = mailbox.sent.length
        owner.push((await post(`/api/auth/invitations/${invite._id}/mail`, {}, token, { 'x-real-ip': '192.0.2.50' })).status)
        mails += mailbox.sent.slice(before).filter(m => mailbox.to(m).toLowerCase() === lena).length
      }
      expect([owner, mails]).toEqual([[200, 200, 200, 429], 3])
      const [pair] = inviteMailKeysOf(String(invite._id), identityId, '192.0.2.50')
      expect(await LoginThrottle.exists({ key: pair })).not.toBeNull()
    } finally {
      Object.assign(config.loginThrottle, saved)
      await LoginThrottle.deleteMany({}).exec()
    }
  })
})

describe('N2: "Add now" for an address nothing proved mails the invitation that proves it', () => {
  it('adds no membership, makes and mails a pinned invitation with the chosen role, and says so', async () => {
    // The actor and the person work together in W; the person's address is not proven.
    const W = await orgWithAdmin('workplace')
    const staff = `${next('staff')}@shop.test`
    expect((await post(`/api/org/${W.orgId}/user`, { email: staff, username: next('s'), password: `adm-${randomUUID()}`, firstName: 'S', lastName: 'T' }, W.token)).status).toBe(200)
    const Z: any = await createTestOrg({ name: `Second ${next('o')}` } as any)
    await createTestUser(Z._id, { email: W.member.email, identityId: W.identity._id } as any)
    const inZ = await login(W.member.email, OWN)
    const switched = await post('/api/auth/switch', { orgId: String(Z._id) }, inZ.body.token)
    expect(switched.status).toBe(200)

    const sentBefore = mailbox.sent.length
    const added = await post(`/api/org/${Z._id}/user/add-existing`, { email: staff }, switched.body.token)
    expect(added.status).toBe(200)
    expect(added.body).toMatchObject({ invited: true, message: 'We sent them an invitation to confirm their email.' })
    expect(added.body.user).toBeUndefined()
    expect(JSON.stringify(added.body)).not.toContain('"code"')
    const person = await personOf(staff)
    expect(await User.exists({ orgId: Z._id, identityId: person._id })).toBeNull()
    const invite: any = await Invite.findById(added.body.inviteId).lean().exec()
    expect([String(invite.orgId), invite.targetEmail, invite.status]).toEqual([String(Z._id), staff, 'active'])
    expect(mailbox.sent.slice(sentBefore).filter(m => mailbox.to(m).toLowerCase() === staff).length).toBe(1)
    // A second click mails the same invitation again; it makes no second one.
    const again = await post(`/api/org/${Z._id}/user/add-existing`, { email: staff }, switched.body.token)
    expect([again.status, again.body?.inviteId]).toEqual([200, added.body.inviteId])
    expect(await Invite.countDocuments({ orgId: Z._id, targetEmail: staff })).toBe(1)
  })
})

describe('N5: a proof ends the person\'s open sign-in hand-offs', () => {
  it('an IdP code and an OAuth hand-off issued before the first proof are spent by it', async () => {
    const E = await orgWithAdmin('handoff')
    const staff = `${next('staff')}@shop.test`
    expect((await post(`/api/org/${E.orgId}/user`, { email: staff, username: next('s'), password: `adm-${randomUUID()}`, firstName: 'S', lastName: 'T' }, E.token)).status).toBe(200)
    const person = await personOf(staff)
    const member: any = await User.findOne({ orgId: E.orgId, identityId: person._id }).lean().exec()
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    const later = new Date(Date.now() + 60_000)
    const idp: any = await IdpCode.create({
      codeHash: sha(randomUUID()), nodeId: 'node-1', orgId: E.orgId, identityId: person._id, userId: member._id,
      redirectUri: 'https://shop.example/cb', codeChallenge: 'c'.repeat(43), amr: ['pwd'], expiresAt: later,
    })
    const byPerson: any = await OAuthHandoff.create({ codeHash: sha(randomUUID()), identityId: person._id, payload: { iid: String(person._id) }, expiresAt: later })
    const byMember: any = await OAuthHandoff.create({ codeHash: sha(randomUUID()), userId: member._id, orgId: E.orgId, payload: { id: String(member._id) }, expiresAt: later })
    const someoneElse: any = await OAuthHandoff.create({ codeHash: sha(randomUUID()), identityId: E.identity._id, payload: { iid: String(E.identity._id) }, expiresAt: later })

    expect((await post('/api/auth/password/forgot', { email: staff })).status).toBe(200)
    await resetsHerself(staff, `own-${randomUUID()}`)

    expect(((await IdpCode.findById(idp._id).lean().exec()) as any).usedAt).toBeInstanceOf(Date)
    expect(((await OAuthHandoff.findById(byPerson._id).lean().exec()) as any).usedAt).toBeInstanceOf(Date)
    expect(((await OAuthHandoff.findById(byMember._id).lean().exec()) as any).usedAt).toBeInstanceOf(Date)
    expect(((await OAuthHandoff.findById(someoneElse._id).lean().exec()) as any).usedAt).toBeUndefined()
  })
})

describe('#1426 T1: the admin edit asks again inside its transaction', () => {
  it('a proof that lands between the first check and the write is refused there (`credentials_are_theirs`)', async () => {
    const E = await orgWithAdmin('mallory-t1')
    const lena = `${next('lena')}@x.test`
    const made = await post(`/api/org/${E.orgId}/user`, { email: lena, username: next('l'), password: `adm-${randomUUID()}`, firstName: 'Lena', lastName: 'L' }, E.token)
    expect(made.status).toBe(200)
    const member: any = await User.findOne({ orgId: E.orgId, email: lena }).exec()
    const LENA = `lena-own-${randomUUID()}`
    const Q = `q-${randomUUID()}`
    // Lena's reset (her first proof) lands right after the edit's FIRST check read her address as unproven: the read of
    // `emailVerified` outside any transaction.
    const realExists = (Identity as any).exists
    let fired = false
    ;(Identity as any).exists = function (this: unknown, ...args: unknown[]) {
      const q: any = realExists.apply(this, args)
      const realExec = q.exec.bind(q)
      q.exec = async () => {
        const r = await realExec()
        if (!fired && JSON.stringify(args[0] ?? {}).includes('emailVerified')) {
          fired = true
          await requestPasswordReset(lena)
          const token = linkMailedTo(lena, RESET)
          expect(token).toBeDefined()
          await resetPassword(token!, LENA)
        }
        return r
      }
      return q
    }
    let outcome: string
    try {
      outcome = await applyAdminIdentityEdit(member, E.orgId, { password: Q }, { iid: String(E.identity._id) })
        .then(() => 'applied', (e: any) => `refused:${e?.code}`)
    } finally {
      ;(Identity as any).exists = realExists
    }
    expect(fired).toBe(true)
    expect(outcome).toBe('refused:credentials_are_theirs')
    const after = await personOf(lena)
    expect([after.emailVerified, after.passwordSetBy]).toEqual([true, 'self'])
    expect((await login(lena, LENA)).status).toBe(200)
    expect((await login(lena, Q)).status).toBe(401)
  })
})

describe('#1426 T4: one org\'s administrator never spends another org\'s reset links for a shared person', () => {
  it('three per org and address, under a ceiling per address that all the orgs together reach', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true })
    try {
      const lena = `${next('lena')}@x.test`
      const lenaId: any = await Identity.create({ email: lena, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'Lena', lastName: 'L' })
      const orgs = [await orgWithAdmin('t4-e'), await orgWithAdmin('t4-x'), await orgWithAdmin('t4-y'), await orgWithAdmin('t4-z')]
      const members: any[] = []
      for (const o of orgs) members.push(await createTestUser(o.org._id, { email: lena, identityId: lenaId._id } as any))
      const send = (i: number) => post(`/api/org/${orgs[i]!.orgId}/user/${members[i]._id}/reset-link`, {}, orgs[i]!.token).then(r => r.status)
      const sentBefore = mailbox.sent.length

      const fromE: number[] = []
      for (let k = 0; k < 4; k++) fromE.push(await send(0))
      expect(fromE).toEqual([200, 200, 200, 429])
      // X's administrator is not held by what E's sent (review 5's T4: 429 before).
      const fromX: number[] = []
      for (let k = 0; k < 3; k++) fromX.push(await send(1))
      expect(fromX).toEqual([200, 200, 200])
      expect(await LoginThrottle.exists({ key: adminResetKeysOf(orgs[0]!.orgId, lena)[0], lockedUntil: { $gt: new Date() } })).not.toBeNull()
      expect(await LoginThrottle.exists({ key: adminResetKeysOf(orgs[1]!.orgId, lena)[0], lockedUntil: { $gt: new Date() } })).not.toBeNull()

      // The ceiling: every org together mails the address no more than ADMIN_RESETS_PER_ADDRESS links in the window.
      const rest: number[] = []
      for (let k = 0; k < 3; k++) rest.push(await send(2))
      for (let k = 0; k < 2; k++) rest.push(await send(3))
      expect(ADMIN_RESETS_PER_ADDRESS).toBe(10)
      expect(rest).toEqual([200, 200, 200, 200, 429])
      expect(mailbox.sent.slice(sentBefore).filter(m => mailbox.to(m).toLowerCase() === lena).length).toBe(ADMIN_RESETS_PER_ADDRESS)
      // Her own "Forgot password" keeps its allowance.
      expect((await post('/api/auth/password/forgot', { email: lena }, undefined, { 'x-real-ip': '203.0.113.78' })).status).toBe(200)
    } finally {
      Object.assign(config.loginThrottle, saved)
      await LoginThrottle.deleteMany({}).exec()
    }
  })
})

describe('#1426 T5: "Add now" for an unproven coworker is limited as the invitation\'s mail is', () => {
  it('per invitation and actor, counted only for a mail that went out, and refused before anything is made', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true })
    try {
      // A administers its org and works in B with the coworker, whose address nothing proved.
      const A = await orgWithAdmin('adder')
      const B: any = await createTestOrg({ name: `B ${next('o')}` } as any)
      await createTestUser(B._id, { email: A.member.email, identityId: A.identity._id } as any)
      const co = `${next('co')}@x.test`
      const coId: any = await Identity.create({ email: co, password: await Bun.password.hash(OWN), passwordSetBy: 'admin', emailVerified: false, isActive: true, firstName: 'Co', lastName: 'W' })
      await createTestUser(B._id, { email: co, identityId: coId._id } as any)

      const sentBefore = mailbox.sent.length
      const answers: string[] = []
      for (let i = 0; i < 5; i++) {
        const r = await post(`/api/org/${A.orgId}/user/add-existing`, { email: co }, A.token)
        answers.push(`${r.status}:${r.body?.invited ?? r.body?.code}`)
      }
      expect(answers).toEqual(['200:true', '200:true', '200:true', '429:invite_mail_limit', '429:invite_mail_limit'])
      expect(mailbox.sent.slice(sentBefore).filter(m => mailbox.to(m).toLowerCase() === co).length).toBe(3)
      const invites: any[] = await Invite.find({ orgId: A.orgId, targetEmail: co }).lean().exec()
      expect(invites.length).toBe(1)
      const [pair, , perAddress] = addNowKeysOf(A.orgId, String(invites[0]._id), String(A.identity._id), co)
      expect(await LoginThrottle.exists({ key: pair, lockedUntil: { $gt: new Date() } })).not.toBeNull()
      expect((await LoginThrottle.findOne({ key: perAddress }).lean().exec() as any)?.failures).toBe(3)
      // Nobody was added on the way.
      expect(await User.exists({ orgId: A.orgId, identityId: coId._id })).toBeNull()

      // Another administrator of A, who works with the coworker too, is not held by the first one's clicks.
      const otherEmail = `${next('a2')}@admin.test`
      const other: any = await Identity.create({ email: otherEmail, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'A', lastName: 'Two' })
      await createTestUser(A.org._id, { email: otherEmail, identityId: other._id } as any)
      await createTestUser(B._id, { email: otherEmail, identityId: other._id } as any)
      const asOther = await post('/api/auth/switch', { orgId: A.orgId }, (await login(otherEmail, OWN)).body.token)
      expect(asOther.status).toBe(200)
      const byOther = await post(`/api/org/${A.orgId}/user/add-existing`, { email: co }, asOther.body.token)
      expect([byOther.status, byOther.body?.inviteId]).toEqual([200, String(invites[0]._id)])
    } finally {
      Object.assign(config.loginThrottle, saved)
      await LoginThrottle.deleteMany({}).exec()
    }
  })
})

describe('#1430 mend 1, F6: one org\'s "Add now" never spends every other org\'s mails to a coworker', () => {
  it('five per org and address, under a ceiling per address that one org alone never reaches', async () => {
    const saved = { ...config.loginThrottle }
    Object.assign(config.loginThrottle, { enabled: true })
    try {
      // The coworker works in B, unproven; four administrators of A, and one of C, work in B too.
      const B: any = await createTestOrg({ name: `B ${next('o')}` } as any)
      const co = `${next('co')}@x.test`
      const coId: any = await Identity.create({ email: co, password: await Bun.password.hash(OWN), passwordSetBy: 'admin', emailVerified: false, isActive: true, firstName: 'Co', lastName: 'W' })
      await createTestUser(B._id, { email: co, identityId: coId._id } as any)
      const adminOf = async (org: any) => {
        const email = `${next('adm')}@admin.test`
        const person: any = await Identity.create({ email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'A', lastName: 'D' })
        await createTestUser(org._id, { email, identityId: person._id } as any)
        await createTestUser(B._id, { email, identityId: person._id } as any)
        const s = await post('/api/auth/switch', { orgId: String(org._id) }, (await login(email, OWN)).body.token)
        expect(s.status).toBe(200)
        return s.body.token as string
      }
      const A: any = await createTestOrg({ name: `A ${next('o')}` } as any)
      const C: any = await createTestOrg({ name: `C ${next('o')}` } as any)
      const fromA: number[] = []
      for (let i = 0; i < 4; i++) {
        const token = await adminOf(A)
        for (let j = 0; j < 3; j++) fromA.push((await post(`/api/org/${A._id}/user/add-existing`, { email: co }, token)).status)
      }
      expect(fromA.filter(s => s === 200).length).toBe(5)
      expect(fromA.filter(s => s !== 200 && s !== 429)).toEqual([])
      // C's administrator still reaches the coworker (review 1's F6: 429, A had spent the address's ten).
      const byC = await post(`/api/org/${C._id}/user/add-existing`, { email: co }, await adminOf(C))
      expect([byC.status, byC.body?.invited]).toEqual([200, true])
      const invite: any = await Invite.findOne({ orgId: A._id, targetEmail: co }).lean().exec()
      const [, perOrg, perAddress] = addNowKeysOf(String(A._id), String(invite._id), 'x', co)
      expect((await LoginThrottle.findOne({ key: perOrg }).lean().exec() as any)?.failures).toBe(5)
      expect((await LoginThrottle.findOne({ key: perAddress }).lean().exec() as any)?.failures).toBe(6)
    } finally {
      Object.assign(config.loginThrottle, saved)
      await LoginThrottle.deleteMany({}).exec()
    }
  })
})
