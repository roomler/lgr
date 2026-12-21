import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { createHash, randomBytes } from 'crypto'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { AuthToken, Code, Identity, Invite, MirrorState, OnpremCredential, Org, OrgHome, ServerNode, User } from 'db/models'
import { BSON, chainHash } from 'services/biz/replication/pages'
import { applyPage } from 'services/biz/replication/apply'
import { acceptedIdpKeys, verifyAssertion } from 'services/biz/idp/idp-token'
import { forgetAllHomes, homeOf } from 'db/home/home'
import { inviteDao } from 'services/dao/invite.dao'
import { revokeNodeForOrg } from 'services/biz/node/node.service'
import { acceptNodeInvite, settleJoin } from 'services/biz/identity/member-join.service'
import { register } from 'services/biz/auth.service'
import { getOrCreateUser, inviteOrgSlug, signInWithOAuth, type OAuthUserInfo } from 'services/biz/oauth.service'
import { identityClaims } from 'services/biz/identity/session.service'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { captureRejection } from '../helpers/capture-rejection'
import { logger } from 'services/logger'
import { mongoose } from 'db/connection'
import { aLinkedServer, aSecondOrgOn, type LinkedServer } from './linked-server'
import { openMailbox } from '../helpers/mailbox'

/**
 * FR-20.42 (B29, the cloud's half): the invited person opens the link of an invitation that a linked
 * server proposed, and accepts it on the cloud. The cloud records the JOIN on the invitation and
 * makes no membership: the org's server makes it, with the person, when it takes the join.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => {
  forgetAllHomes()
  await clearCollections()
})

const PW = crypto.randomUUID()
const call = async (s: LinkedServer, method: string, path: string, token?: string, body?: unknown) => {
  const res = await s.app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }))
  return { status: res.status as number, body: await res.json().catch(() => null) as any, cookie: res.headers.get('set-cookie') }
}

/** The server proposes an invitation for `email` (route 1); the row the cloud recorded. */
async function proposed(s: LinkedServer, email: string) {
  const proposalId = randomBytes(12).toString('hex')
  const r = await call(s, 'POST', '/api/node/v1/relay/invites', s.nodeToken, {
    proposalId, orgId: s.orgId, inviterIid: String(s.ana._id), targetEmail: email, roleLabel: 'Cashier', expiresInHours: 72,
  })
  expect(r.status).toBe(200)
  return await Invite.findOne({ proposalId }).lean().exec() as any
}

/**
 * A person the cloud knows, with a password that is their own unless `setBy` says otherwise. Their address is proven
 * unless `proven` is false: #1411 (mend 3) asks a code mailed to an address nothing proved before it takes an invitation
 * pinned to it (below, and `address-confirmation.flow.test.ts`).
 */
async function aPerson(setBy: 'self' | 'admin' = 'self', proven = true) {
  return await Identity.create({
    email: `joiner-${randomBytes(3).toString('hex')}@mail.test`, firstName: 'Joe', lastName: 'Newcomer',
    password: await Bun.password.hash(PW), passwordSetBy: setBy, emailVerified: proven,
  }) as any
}

/** They sign in on the cloud. With no membership, the session is in no org. */
async function signIn(s: LinkedServer, who: any) {
  const r = await call(s, 'POST', '/api/auth/login', undefined, { username: who.email, password: PW })
  expect(r.status).toBe(200)
  return r.body.token as string
}
const accept = (s: LinkedServer, code: string, token: string) => call(s, 'POST', `/api/invite/${code}/accept`, token)
const usersRows = () => User.collection.countDocuments()

/** Nothing was written: the use is not claimed, no join, no membership. */
async function untouched(inviteId: unknown, users: number) {
  const row: any = await Invite.findById(inviteId).lean().exec()
  expect([row.useCount, row.join]).toEqual([0, undefined])
  expect(await usersRows()).toBe(users)
}

describe('the cloud: a person it knows accepts a server\'s invitation', () => {
  it('records the join on the invitation, claims its use, and makes no membership and no session in the org', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    const token = await signIn(s, joe)
    const users = await usersRows()

    const res = await accept(s, row.code, token)
    const org: any = await Org.findById(s.orgId).lean().exec()
    expect(res.status).toBe(202)
    expect(res.body).toEqual({ joined: 'pending', org: { name: 'Shop Co', slug: org.slug } })
    expect(res.cookie).toBeNull()

    const after: any = await Invite.findById(row._id).lean().exec()
    expect([after.useCount, after.status, String(after.join?.identityId), after.join?.state]).toEqual([1, 'exhausted', String(joe._id), 'accepted'])
    expect(after.join.acceptedAt).toBeInstanceOf(Date)
    expect(await usersRows()).toBe(users)

    // From now on the server's revoke answers that it was accepted (route 2).
    const revoke = await call(s, 'POST', '/api/node/v1/relay/invites/revoke', s.nodeToken, { proposalId: String(row.proposalId), orgId: s.orgId, byIid: String(s.ana._id) })
    expect([revoke.status, revoke.body.code]).toEqual([409, 'already_accepted'])
  })

  it('keeps today\'s checks first: another person\'s address, a credential not their own, an expired or a revoked invitation', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    const users = await usersRows()

    const other = await aPerson()
    const otherTab = await signIn(s, other)
    const forOther = await accept(s, row.code, otherTab)
    expect([forOther.status, forOther.body.code]).toEqual([403, 'invite_for_other_email'])
    await untouched(row._id, users)

    const set = await aPerson('admin')
    const setRow = await proposed(s, set.email)
    const notOwn = await accept(s, setRow.code, await signIn(s, set))
    expect([notOwn.status, notOwn.body.code]).toEqual([403, 'own_password_required'])
    await untouched(setRow._id, users)

    const tab = await signIn(s, joe)
    await Invite.updateOne({ _id: row._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } }).exec()
    const expired = await accept(s, row.code, tab)
    expect([expired.status, expired.body.code]).toEqual([400, 'invite_invalid'])
    await untouched(row._id, users)

    const kept = await aPerson()
    const keptRow = await proposed(s, kept.email)
    const revoke = await call(s, 'POST', '/api/node/v1/relay/invites/revoke', s.nodeToken, { proposalId: String(keptRow.proposalId), orgId: s.orgId, byIid: String(s.ana._id) })
    expect(revoke.status).toBe(200)
    const revoked = await accept(s, keptRow.code, await signIn(s, kept))
    expect([revoked.status, revoked.body.code]).toEqual([400, 'invite_invalid'])
    await untouched(keptRow._id, users)
  })

  it('answers a member of the org as today, in the cloud\'s copy, and writes nothing', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    const tab = await signIn(s, joe)
    // The copy of a membership that arrived after the proposal (the write guard keeps the cloud from making one).
    await User.collection.insertOne({ orgId: s.oid, identityId: joe._id, email: joe.email, username: 'joe', firstName: 'Joe', lastName: 'Newcomer', isActive: true } as any)
    const users = await usersRows()
    const res = await accept(s, row.code, tab)
    expect([res.status, res.body.code]).toEqual([409, 'already_member'])
    await untouched(row._id, users)
  })
})

describe('the cloud: the same acceptance twice, and two at once', () => {
  it('a second acceptance by the same person answers the same, and writes nothing', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    const tab = await signIn(s, joe)
    const first = await accept(s, row.code, tab)
    expect(first.status).toBe(202)
    const before = await Invite.findById(row._id).lean().exec()
    const users = await usersRows()

    const again = await accept(s, row.code, tab)
    expect([again.status, again.body]).toEqual([202, first.body])
    expect(await Invite.findById(row._id).lean().exec()).toEqual(before)
    expect(await usersRows()).toBe(users)
  })

  it('two at once: one update wins, and the other reads the row and answers the same', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    const tab = await signIn(s, joe)
    const [a, b] = await Promise.all([accept(s, row.code, tab), accept(s, row.code, tab)])
    expect([a.status, b.status]).toEqual([202, 202])
    expect(b.body).toEqual(a.body)
    const after: any = await Invite.findById(row._id).lean().exec()
    expect([after.useCount, String(after.join.identityId)]).toEqual([1, String(joe._id)])

    // The loser, made certain: it read the invitation before the winner's update, so its own update finds nothing.
    const org = (await Org.findById(s.orgId).exec())!
    const loser = await acceptNodeInvite(joe, row, org)
    expect([loser.joined, String(loser.org._id)]).toEqual(['pending', s.orgId])
    // Another person's request that lost the same way is no join of theirs.
    const err = await captureRejection(acceptNodeInvite(await aPerson(), row, org))
    expect(err?.code).toBe('invite_invalid')
    expect(await Invite.findById(row._id).lean().exec()).toEqual(after)
  })
})

describe('#1411 (mend 3): a server\'s invitation to an address nothing proved', () => {
  it('mails a code to the address and records no join; the code, with the password the reader chooses, proves the address and records it', async () => {
    const mailbox = openMailbox()
    try {
      const s = await aLinkedServer()
      // An account at the address whose password an administrator set: it proves nothing of the mailbox.
      const joe = await aPerson('admin', false)
      const row = await proposed(s, joe.email)
      const token = await signIn(s, joe)
      const users = await usersRows()

      const mailed = await accept(s, row.code, token)
      expect([mailed.status, mailed.body?.joined, mailed.body?.confirms]).toEqual([202, 'confirm', 'address'])
      await untouched(row._id, users)
      const code = mailbox.confirmationCode(joe.email)!
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)

      const chosen = `joe-chose-${randomBytes(6).toString('hex')}`
      const confirmed = await call(s, 'POST', `/api/invite/${row.code}/confirm`, token, { confirmation: code, newPassword: chosen })
      expect([confirmed.status, confirmed.body?.joined]).toEqual([202, 'pending'])
      expect(confirmed.body?.token).toBeTruthy()
      const after: any = await Invite.findById(row._id).lean().exec()
      expect([after.useCount, String(after.join?.identityId), after.join?.state]).toEqual([1, String(joe._id), 'accepted'])
      const person: any = await Identity.findById(joe._id).select('+password').lean().exec()
      expect([person.emailVerified, person.passwordSetBy, await Bun.password.verify(chosen, person.password)]).toEqual([true, 'self', true])
      expect(await usersRows()).toBe(users)
    } finally {
      mailbox.close()
    }
  })
})

describe('the cloud: what the landing page reads (GET /invite/:code)', () => {
  const info = async (s: LinkedServer, code: string) => {
    const r = await call(s, 'GET', `/api/invite/${code}`)
    expect(r.status).toBe(200)
    return r.body
  }
  /** Never the proposal's id, the server's id or the role's id. */
  const namesNoServerIds = (body: any, row: any) => {
    const text = JSON.stringify(body)
    for (const id of [row.proposalId, row.nodeId, row.assignRoleId].filter(Boolean)) expect(text).not.toContain(String(id))
  }

  it('a server\'s invitation joins on the server, shows its role label, and once used where its join stands', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    const org: any = await Org.findById(s.orgId).lean().exec()
    const open = await info(s, row.code)
    expect(open).toEqual({
      code: row.code, orgName: 'Shop Co', orgSlug: org.slug, inviterName: 'Ana Shop', isValid: true, status: 'active',
      targetEmail: joe.email, role: '', joinsOn: 'server', roleLabel: 'Cashier',
    })
    namesNoServerIds(open, row)

    expect((await accept(s, row.code, await signIn(s, joe))).status).toBe(202)
    const used = await info(s, row.code)
    expect(used).toEqual({ ...open, isValid: false, status: 'exhausted', joinState: 'accepted' })
    namesNoServerIds(used, row)
  })

  it('names the inviter by their person when no membership row gives the name', async () => {
    const s = await aLinkedServer()
    const row = await proposed(s, 'nameless@mail.test')
    await User.collection.deleteOne({ _id: s.anaMember._id })
    expect((await info(s, row.code)).inviterName).toBe('Ana Shop')
  })

  it('an invitation made on the cloud is what it was, every key and value, and joins here', async () => {
    const s = await aLinkedServer()
    const cloud = await createTestOrg({ name: 'Cloud Co' } as any)
    const admin: any = await createTestUser(cloud._id, { role: 'admin', firstName: 'Clo', lastName: 'Admin' } as any)
    const made = await inviteDao.createInvite({
      orgId: String(cloud._id), inviterId: String(admin._id), targetEmail: 'Guest@Mail.test', assignRoleId: await builtinRoleIdOf(cloud._id, 'accountant'),
    })
    expect(await info(s, made.code)).toEqual({
      code: made.code, orgName: 'Cloud Co', orgSlug: cloud.slug, inviterName: 'Clo Admin', isValid: true, status: 'active',
      targetEmail: 'guest@mail.test', role: 'accountant', joinsOn: 'here',
    })
  })
})

describe('the cloud: an acceptance waits for nothing it cannot hand to the org\'s server', () => {
  async function refused(s: LinkedServer, row: any, token: string, users: number) {
    const res = await accept(s, row.code, token)
    expect([res.status, res.body.code]).toEqual([409, 'home_unavailable'])
    await untouched(row._id, users)
  }

  it('refuses while the server is revoked or has a clone alarm, and while the org is frozen, all read fresh', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    const tab = await signIn(s, joe)
    const users = await usersRows()

    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    await refused(s, row, tab, users)
    await ServerNode.updateOne({ _id: s.nodeId }, { $unset: { cloneAlarm: 1 } })

    // The home's cache says active; the acceptance reads the record again.
    expect((await homeOf(s.orgId)).state).toBe('active')
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state: 'frozen' } })
    await refused(s, row, tab, users)
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state: 'active' } })
    forgetAllHomes()

    await revokeNodeForOrg(s.orgId, s.nodeId, String(s.anaMember._id))
    await refused(s, row, tab, users)
  })

  it('still refuses an invitation of such an org that no server proposed', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const made = await inviteDao.createInvite({ orgId: s.orgId, inviterId: String(s.anaMember._id), targetEmail: joe.email })
    const users = await usersRows()
    const res = await accept(s, made.code, await signIn(s, joe))
    expect([res.status, res.body.code]).toEqual([409, 'org_home_elsewhere'])
    await untouched(made._id, users)
  })
})

const newAddress = () => `nia-${randomBytes(3).toString('hex')}@mail.test`
const registers = (s: LinkedServer, email: string, code: string) => call(s, 'POST', '/api/auth/register', undefined, {
  email, inviteCode: code, username: 'newcomer', password: PW, firstName: 'Nia', lastName: 'Newcomer',
})
/** With no mail key the cloud logs the link it could not mail: how a link is read without a mailbox. */
const mailedLinks = (warn: { mock: { calls: unknown[][] } }, to: string) => warn.mock.calls
  .map(c => c[0] as any).filter(o => o?.to === to && o.activationUrl).map(o => String(o.activationUrl))

describe('the cloud: a new person registers through a server\'s invitation', () => {
  it('makes the person, inactive, with their own password, and nothing else, and mails a link that names the person', async () => {
    const s = await aLinkedServer()
    const email = newAddress()
    const row = await proposed(s, email)
    const users = await usersRows()
    const warn = spyOn(logger, 'warn')
    try {
      const res = await registers(s, email, row.code)
      const org: any = await Org.findById(s.orgId).lean().exec()
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ message: expect.any(String), active: false, joinsOn: 'server', org: { id: s.orgId, name: 'Shop Co', slug: org.slug } })
      expect(res.cookie).toBeNull()

      const nia: any = await Identity.findOne({ email }).select('+password').lean().exec()
      // #1411 (mend 2): the registrant's password, which the link's reader replaces with their own.
      expect([nia.isActive, nia.passwordSetBy, await Bun.password.verify(PW, nia.password)]).toEqual([false, 'registration', true])
      // No membership, and the invitation untouched: no use claimed, no join.
      await untouched(row._id, users)
      expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('active')

      const links = mailedLinks(warn, email)
      expect(links).toHaveLength(1)
      expect(links[0]).toMatch(new RegExp(`/auth/activate#identityId=${nia._id}&code=[A-Za-z0-9_-]+$`))
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses what it refuses today and writes nothing: another address, an expired invitation, an address that has an account', async () => {
    const s = await aLinkedServer()
    const email = newAddress()
    const row = await proposed(s, email)
    const users = await usersRows()
    const people = await Identity.countDocuments()

    const other = await registers(s, newAddress(), row.code)
    expect([other.status, other.body.message]).toEqual([400, 'This invite is for a different email address'])

    const known = await proposed(s, s.stranger.email)
    const taken = await registers(s, s.stranger.email, known.code)
    expect([taken.status, taken.body.code]).toEqual([409, 'account_exists'])
    await untouched(known._id, users)

    await Invite.updateOne({ _id: row._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    expect((await registers(s, email, row.code)).status).toBe(400)
    await untouched(row._id, users)
    expect(await Identity.countDocuments()).toBe(people)
  })
})

describe('the cloud: the activation link that names a person', () => {
  const INVALID = 'Invalid or expired activation token'
  const ACTIVATED = 'Account activated successfully. You can now sign in.'
  /** #1411: the password the reader of the mail chooses at the activation, which replaces the one registered. */
  const CHOSEN = 'chosen at the activation'
  const activate = (s: LinkedServer, body: Record<string, string>) => call(s, 'POST', '/api/auth/activate', undefined, { newPassword: CHOSEN, ...body })
  const isActive = async (id: string) => ((await Identity.findById(id).lean().exec()) as any).isActive

  /** `email` registers through a server's invitation; the link the cloud mailed, as the page posts it. */
  async function registered(s: LinkedServer, email: string) {
    const row = await proposed(s, email)
    const warn = spyOn(logger, 'warn')
    try {
      expect((await registers(s, email, row.code)).status).toBe(200)
      const [url] = mailedLinks(warn, email)
      const fragment = new URLSearchParams(new URL(url!).hash.slice(1))
      return { row, link: { identityId: fragment.get('identityId')!, token: fragment.get('code')! } }
    } finally {
      warn.mockRestore()
    }
  }

  it('the whole path: register, read the link, activate, sign in with no org yet, accept, and the join names this person', async () => {
    const s = await aLinkedServer()
    const email = newAddress()
    const { row, link } = await registered(s, email)
    const nia: any = await Identity.findOne({ email }).lean().exec()
    expect(link.identityId).toBe(String(nia._id))

    // Before the link, a sign-in is refused as today.
    const early = await call(s, 'POST', '/api/auth/login', undefined, { username: email, password: PW })
    expect([early.status, early.body.code]).toEqual([401, 'not_activated'])

    const users = await usersRows()
    const res = await activate(s, link)
    expect([res.status, res.body.message]).toEqual([200, ACTIVATED])
    const live: any = await Identity.findById(nia._id).lean().exec()
    expect([live.isActive, live.emailVerified, live.emailVerifiedAt instanceof Date]).toEqual([true, true, true])
    // Nothing else: no membership, and the invitation still waits for the person to accept it.
    await untouched(row._id, users)

    // #1411: the activating browser is signed in as the person (no org yet), and the password chosen there signs in.
    expect([res.body.needsOrgChoice, typeof res.body.token]).toEqual([true, 'string'])
    expect((await call(s, 'POST', '/api/auth/login', undefined, { username: email, password: PW })).status).toBe(401)
    const login = await call(s, 'POST', '/api/auth/login', undefined, { username: email, password: CHOSEN })
    expect([login.status, login.body.needsOrgChoice, login.body.orgs]).toEqual([200, true, []])
    expect((await accept(s, row.code, login.body.token)).status).toBe(202)
    const after: any = await Invite.findById(row._id).lean().exec()
    expect([String(after.join?.identityId), after.join?.state]).toEqual([String(nia._id), 'accepted'])
    expect(await usersRows()).toBe(users)
  })

  it('activates the person it names and no one else, once, and refuses an expired link', async () => {
    const s = await aLinkedServer()
    const a = await registered(s, newAddress())
    const b = await registered(s, newAddress())

    // A's code with B's id, and a code that is no one's.
    expect([(await activate(s, { identityId: b.link.identityId, token: a.link.token })).body.message]).toEqual([INVALID])
    expect((await activate(s, { identityId: a.link.identityId, token: 'x'.repeat(a.link.token.length) })).status).toBe(400)
    expect([await isActive(a.link.identityId), await isActive(b.link.identityId)]).toEqual([false, false])

    expect((await activate(s, a.link)).status).toBe(200)
    const twice = await activate(s, a.link)
    expect([twice.status, twice.body.message]).toEqual([400, INVALID])
    expect([await isActive(a.link.identityId), await isActive(b.link.identityId)]).toEqual([true, false])

    await AuthToken.updateMany({ identityId: b.link.identityId }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    const expired = await activate(s, b.link)
    expect([expired.status, expired.body.message]).toEqual([400, INVALID])
    expect(await isActive(b.link.identityId)).toBe(false)
  })

  it('an activation of the membership kind works as it did', async () => {
    const s = await aLinkedServer()
    const { user, activationToken } = await register({
      orgName: 'Fresh Co', orgSlug: `fresh-${randomBytes(3).toString('hex')}`, email: newAddress(), username: 'fresh', password: PW, firstName: 'Fre', lastName: 'Sh',
    })
    const body = { userId: String(user._id), token: activationToken }
    const res = await activate(s, body)
    expect([res.status, res.body.message]).toEqual([200, ACTIVATED])
    expect(((await User.findById(user._id).lean().exec()) as any).isActive).toBe(true)
    expect(await isActive(String(user.identityId))).toBe(true)
    const twice = await activate(s, body)
    expect([twice.status, twice.body.message]).toEqual([400, INVALID])
  })

  // A person's link is asked for again by the rules a membership's link follows.
  const RESENT = 'If an account with this email is waiting for activation, a new activation link is on its way.'
  /** The resend route for each address in turn, and every link it mailed. A failure inside it would answer the same, so it is caught here. */
  async function resends(s: LinkedServer, ...emails: string[]) {
    const warn = spyOn(logger, 'warn')
    const failed = spyOn(console, 'warn')
    try {
      const answers: unknown[] = []
      for (const email of emails) {
        const r = await call(s, 'POST', '/api/auth/activate/resend', undefined, { email })
        answers.push([r.status, r.body])
      }
      expect(failed.mock.calls.filter(c => String(c[0]).includes('Activation resend failed'))).toEqual([])
      const links = warn.mock.calls.map(c => c[0] as { to?: unknown; activationUrl?: unknown } | undefined)
        .filter(o => o?.activationUrl).map(o => ({ to: String(o!.to), url: String(o!.activationUrl) }))
      return { answers, links }
    } finally {
      warn.mockRestore()
      failed.mockRestore()
    }
  }
  const linkOf = (url: string) => {
    const fragment = new URLSearchParams(new URL(url).hash.slice(1))
    return { identityId: fragment.get('identityId')!, token: fragment.get('code')! }
  }

  it('a lapsed link is sent again: one new mail, its link activates the person, the lapsed one does not', async () => {
    const s = await aLinkedServer()
    const email = newAddress()
    const { link: lapsed } = await registered(s, email)
    await AuthToken.updateMany({ identityId: lapsed.identityId }, { $set: { expiresAt: new Date(Date.now() - 1000) } })

    // Asked twice: the second, while the new link works and within the minute, is ignored, as a membership's is.
    const { answers, links } = await resends(s, email, email)
    expect(answers).toEqual([[200, { message: RESENT }], [200, { message: RESENT }]])
    expect(links.map(l => l.to)).toEqual([email])
    const fresh = linkOf(links[0]!.url)
    expect([fresh.identityId, fresh.token === lapsed.token]).toEqual([lapsed.identityId, false])

    expect((await activate(s, lapsed)).body.message).toBe(INVALID)
    expect(await isActive(lapsed.identityId)).toBe(false)
    const res = await activate(s, fresh)
    expect([res.status, res.body.message]).toEqual([200, ACTIVATED])
    expect(await isActive(lapsed.identityId)).toBe(true)
    // Active now: nothing more is sent.
    expect((await resends(s, email)).links).toEqual([])
  })

  it('a link that still works but is older than a minute is replaced, and the one it replaced ends', async () => {
    const s = await aLinkedServer()
    const email = newAddress()
    const { link: older } = await registered(s, email)
    await AuthToken.collection.updateMany({ identityId: new mongoose.Types.ObjectId(older.identityId) }, { $set: { createdAt: new Date(Date.now() - 120_000) } })

    const { links } = await resends(s, email)
    expect(links.map(l => l.to)).toEqual([email])
    expect((await activate(s, older)).body.message).toBe(INVALID)
    expect((await activate(s, linkOf(links[0]!.url))).status).toBe(200)
  })

  it('an address nobody registered, an active person and a person whose membership was switched off get the same answer and no mail', async () => {
    const s = await aLinkedServer()
    const active = await aPerson()
    // Never activated, and their only membership switched off by an administrator: no link brings them back.
    const { user: off } = await register({
      orgName: 'Off Co', orgSlug: `off-${randomBytes(3).toString('hex')}`, email: newAddress(), username: 'off', password: PW, firstName: 'Of', lastName: 'F',
    })
    await User.updateOne({ _id: off._id }, { $set: { deactivatedAt: new Date() } })
    await Code.updateMany({ userId: off._id }, { $set: { validTo: new Date(Date.now() - 1000) } })
    const tokens = await AuthToken.countDocuments()

    const { answers, links } = await resends(s, newAddress(), active.email, off.email)
    expect(answers).toEqual([[200, { message: RESENT }], [200, { message: RESENT }], [200, { message: RESENT }]])
    expect(links).toEqual([])
    expect(await AuthToken.countDocuments()).toBe(tokens)
  })

  it('a person waiting in a membership gets that membership\'s link, and no second one of the person\'s kind', async () => {
    const s = await aLinkedServer()
    const { user } = await register({
      orgName: 'Wait Co', orgSlug: `wait-${randomBytes(3).toString('hex')}`, email: newAddress(), username: 'wait', password: PW, firstName: 'Wa', lastName: 'It',
    })
    await Code.updateMany({ userId: user._id }, { $set: { validTo: new Date(Date.now() - 1000) } })

    const { links } = await resends(s, user.email)
    expect(links).toHaveLength(1)
    expect(links[0]!.url).toContain(`/auth/activate#userId=${user._id}&code=`)
    expect(await AuthToken.countDocuments({ identityId: user.identityId })).toBe(0)
  })
})

describe('the cloud: a person who signs in with a provider', () => {
  const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  /** What a provider says of `email`, verified, as Google says it. */
  const google = (email: string): OAuthUserInfo => ({ provider: 'google', providerId: `g-${email}`, email, name: 'Pia Provider', emailVerified: true })
  /** A person who signs in with a provider only: no password at all. */
  const aProviderPerson = (email: string) => Identity.create({
    email, firstName: 'Pia', lastName: 'Provider', oauthProviders: [{ provider: 'google', providerId: `g-${email}`, verified: true, linkedAt: new Date() }],
  }) as Promise<any>

  it('signs in with no password and no org yet, and accepts: the provider is a credential of their own', async () => {
    const s = await aLinkedServer()
    const email = newAddress()
    const pia = await aProviderPerson(email)
    const row = await proposed(s, email)
    const users = await usersRows()

    // The org-less provider sign-in: a person with nothing to land in chooses, in no org.
    const result: any = await signInWithOAuth(google(email))
    expect([result.kind, result.memberships]).toEqual(['choose', []])
    const tab: string = await (signer as any).decorator.jwt.sign({ ...identityClaims(result.identity), exp: Math.floor(Date.now() / 1000) + 3600 })

    const res = await accept(s, row.code, tab)
    expect([res.status, res.body.joined]).toEqual([202, 'pending'])
    const after: any = await Invite.findById(row._id).lean().exec()
    expect([String(after.join?.identityId), after.join?.state]).toEqual([String(pia._id), 'accepted'])
    expect(await usersRows()).toBe(users)
  })

  it('sign-up with a provider through a server\'s invitation answers what it answered, for a new person and a known one, and writes nothing', async () => {
    const s = await aLinkedServer()
    const org: any = await Org.findById(s.orgId).lean().exec()
    for (const known of [false, true]) {
      const email = newAddress()
      if (known) await aProviderPerson(email)
      const row = await proposed(s, email)
      const users = await usersRows()
      const people = await Identity.countDocuments()

      // The org-less callback with an invitation goes to the invitation's org.
      expect(await inviteOrgSlug(row.code)).toBe(org.slug)
      const err = await captureRejection(getOrCreateUser(google(email), org.slug, row.code))
      expect(err?.message).toBe('This organization is managed on its own server. Join it there.')
      await untouched(row._id, users)
      expect(await Identity.countDocuments()).toBe(people)
    }
  })

  it('the account page is told whether the person has a password: one who signs in only with a provider sets a local password with a mailed code (#1444)', async () => {
    const s = await aLinkedServer()
    const pia = await aProviderPerson(newAddress())
    await aCopyOf(pia, s.oid)
    // In no org: the copy is all the cloud holds of them.
    const tab: string = await (signer as any).decorator.jwt.sign({ ...identityClaims(pia), exp: Math.floor(Date.now() / 1000) + 3600 })

    const listed = await call(s, 'GET', '/api/auth/onprem', tab)
    expect([listed.status, listed.body.hasPassword, listed.body.orgs.map((o: any) => o.orgId)]).toEqual([200, false, [s.orgId]])
    // #1444: never with the session alone. An unproven address sets nothing; a proven one takes the code mailed there.
    const unproven = await call(s, 'PUT', `/api/auth/onprem/${s.orgId}/password`, tab, { secret: 'local-password-4567' })
    expect([unproven.status, unproven.body?.code]).toEqual([409, 'confirm_current_address'])
    await Identity.updateOne({ _id: pia._id }, { $set: { emailVerified: true } }).exec()
    const alone = await call(s, 'PUT', `/api/auth/onprem/${s.orgId}/password`, tab, { secret: 'local-password-4567' })
    expect([alone.status, alone.body?.code]).toEqual([403, 'code_required'])
    const mailbox = openMailbox()
    try {
      expect((await call(s, 'POST', '/api/auth/onprem/code', tab, { org: s.orgId, kind: 'password' })).status).toBe(200)
      const code = mailbox.confirmationCode(pia.email)
      expect(code).toBeTruthy()
      const set = await call(s, 'PUT', `/api/auth/onprem/${s.orgId}/password`, tab, { secret: 'local-password-4567', code })
      expect([set.status, set.body?.set]).toEqual([200, true])
    } finally {
      mailbox.close()
    }

    // One with a password is told so, and the card asks for it: the rule that checks it is unchanged.
    const joe = await aPerson()
    await aCopyOf(joe, s.oid)
    const signedIn = await login(s, joe)
    const joes = await call(s, 'GET', '/api/auth/onprem', signedIn.body.token)
    expect([joes.status, joes.body.hasPassword]).toEqual([200, true])
    const without = await call(s, 'PUT', `/api/auth/onprem/${s.orgId}/password`, signedIn.body.token, { secret: 'local-password-4567' })
    expect([without.status, without.body?.code]).toEqual([403, 'wrong_password'])
  })
})

const login = (s: LinkedServer, who: any) => call(s, 'POST', '/api/auth/login', undefined, { username: who.email, password: PW })
/** The cloud's copy of a membership the org's server made for a person who joined: no role. Stint C1c writes it. */
const aCopyOf = (who: any, orgId: unknown) => User.collection.insertOne({
  orgId, identityId: who._id, email: who.email, username: `copy-${randomBytes(3).toString('hex')}`,
  firstName: who.firstName, lastName: who.lastName, isActive: true, createdAt: new Date(), updatedAt: new Date(),
} as any)

describe('the cloud: a sign-in never lands in a membership without a role in an org that lives on a server', () => {
  it('with no other membership the person chooses, the list marks it kept on its server, and a switch into it is refused', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    await aCopyOf(joe, s.oid)
    await Identity.updateOne({ _id: joe._id }, { $set: { lastOrgId: s.oid } })
    const org: any = await Org.findById(s.orgId).lean().exec()

    const r = await login(s, joe)
    expect([r.status, r.body.needsOrgChoice]).toEqual([200, true])
    const kept = { orgId: s.orgId, name: 'Shop Co', slug: org.slug, role: '', current: false, keptOnServer: true }
    expect(r.body.orgs).toEqual([kept])
    expect((await call(s, 'GET', '/api/auth/orgs', r.body.token)).body.orgs).toEqual([kept])

    const sw = await call(s, 'POST', '/api/auth/switch', r.body.token, { orgId: s.orgId })
    expect([sw.status, sw.body.code]).toEqual([409, 'kept_on_server'])
    expect(sw.cookie).toBeNull()
  })

  it('with other memberships the landing is chosen among them by today\'s rules', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const cloud = await createTestOrg({ name: 'Cloud Co' } as any)
    await createTestUser(cloud._id, { role: 'admin', identityId: joe._id, email: joe.email } as any)
    await aCopyOf(joe, s.oid)
    // The last org they were in is the kept one: never where they land.
    await Identity.updateOne({ _id: joe._id }, { $set: { lastOrgId: s.oid } })

    const r = await login(s, joe)
    expect([r.status, r.body.needsOrgChoice, r.body.user?.orgId]).toEqual([200, false, String(cloud._id)])
    expect(r.body.orgs.map((o: any) => [o.name, o.current, o.keptOnServer])).toEqual([['Cloud Co', true, undefined], ['Shop Co', false, true]])
  })

  it('is what it was for a membership without a role in an org that lives here, and for one with a role in an org on a server', async () => {
    const s = await aLinkedServer()
    const bea = await aPerson()
    const bare = await createTestOrg({ name: 'Bare Co' } as any)
    const member: any = await createTestUser(bare._id, { identityId: bea._id, email: bea.email } as any)
    await User.collection.updateOne({ _id: member._id }, { $unset: { roleId: 1 } })
    const refused = await login(s, bea)
    expect([refused.status, refused.body.code]).toEqual([403, 'no_role'])

    const cy = await aPerson()
    await User.collection.insertOne({
      orgId: s.oid, identityId: cy._id, email: cy.email, username: 'cy', firstName: 'Cy', lastName: 'Shop', isActive: true,
      roleId: await builtinRoleIdOf(s.oid, 'admin'), createdAt: new Date(), updatedAt: new Date(),
    } as any)
    const landed = await login(s, cy)
    expect([landed.status, landed.body.needsOrgChoice, landed.body.user?.orgId]).toEqual([200, false, s.orgId])
    expect(landed.body.orgs[0].keptOnServer).toBeUndefined()
  })

  it('the one-organisation sign-in (orgSlug) into the copy answers kept_on_server as the switch does, and a membership with a role there signs in', async () => {
    const s = await aLinkedServer()
    const org: any = await Org.findById(s.orgId).lean().exec()
    const bySlug = (who: any, orgSlug: string) => call(s, 'POST', '/api/auth/login', undefined, { username: who.email, password: PW, orgSlug })
    const joe = await aPerson()
    await aCopyOf(joe, s.oid)
    const kept = await bySlug(joe, org.slug)
    expect([kept.status, kept.body?.code, kept.body?.token, kept.cookie]).toEqual([409, 'kept_on_server', undefined, null])

    const cy = await aPerson()
    await User.collection.insertOne({
      orgId: s.oid, identityId: cy._id, email: cy.email, username: 'cy', firstName: 'Cy', lastName: 'Shop', isActive: true,
      roleId: await builtinRoleIdOf(s.oid, 'admin'), createdAt: new Date(), updatedAt: new Date(),
    } as any)
    const landed = await bySlug(cy, org.slug)
    expect([landed.status, landed.body.user?.orgId]).toEqual([200, s.orgId])

    // A membership without a role in an org that lives here is told no_role, as before.
    const bea = await aPerson()
    const bare: any = await createTestOrg({ name: 'Bare Co' } as any)
    const member: any = await createTestUser(bare._id, { identityId: bea._id, email: bea.email } as any)
    await User.collection.updateOne({ _id: member._id }, { $unset: { roleId: 1 } })
    const refused = await bySlug(bea, bare.slug)
    expect([refused.status, refused.body?.code]).toEqual([403, 'no_role'])
  })
})

describe('the cloud: a person whose only membership is the copy their server keeps', () => {
  const LOCAL_PW = 'local-password-4567'
  const REDIRECT = 'http://127.0.0.1:47123/auth/idp/callback'

  /** Joined, and the copy is all the cloud holds of them: the sign-in is in no org. */
  async function aJoiner(s: LinkedServer) {
    const joe = await aPerson()
    const copy = await aCopyOf(joe, s.oid)
    const r = await login(s, joe)
    expect([r.status, r.body.needsOrgChoice]).toEqual([200, true])
    return { joe, copyId: String(copy.insertedId), token: r.body.token as string }
  }

  it('sets the local password on the account page, and it is stored for the membership the copy names', async () => {
    const s = await aLinkedServer()
    const { joe, token } = await aJoiner(s)

    const set = await call(s, 'PUT', `/api/auth/onprem/${s.orgId}/password`, token, { secret: LOCAL_PW, currentPassword: PW })
    expect([set.status, set.body?.set]).toEqual([200, true])
    const stored: any = await OnpremCredential.findOne({ identityId: joe._id, orgId: s.oid, kind: 'password' }).select('+verifier').lean().exec()
    expect(await Bun.password.verify(LOCAL_PW, stored.verifier)).toBe(true)
    const listed = await call(s, 'GET', '/api/auth/onprem', token)
    expect(listed.body.orgs.map((o: any) => [o.orgId, !!o.password?.live])).toEqual([[s.orgId, true]])
  })

  it('starts "Sign in with LGR", and the code is issued for that membership', async () => {
    const s = await aLinkedServer()
    const { joe, copyId, token } = await aJoiner(s)

    const client = await call(s, 'GET', `/api/idp/client?client_id=${s.nodeId}&redirect_uri=${encodeURIComponent(REDIRECT)}`, token)
    expect([client.status, client.body.orgs?.map((o: any) => o.id)]).toEqual([200, [s.orgId]])
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const agreed = await call(s, 'POST', '/api/idp/authorize', token, {
      clientId: s.nodeId, orgId: s.orgId, redirectUri: REDIRECT, state: 'state-0123456789abcdef', codeChallenge: challenge, codeChallengeMethod: 'S256',
    })
    expect(agreed.status).toBe(200)
    const code = new URL(agreed.body.redirect).searchParams.get('code')
    const redeemed = await call(s, 'POST', '/api/node/v1/idp/redeem', s.nodeToken, { code, codeVerifier: verifier, redirectUri: REDIRECT })
    expect(redeemed.status).toBe(200)
    const v = verifyAssertion(redeemed.body.assertion, s.nodeId, acceptedIdpKeys())
    expect(v.ok && { sub: v.claims.sub, org: v.claims.org, uid: v.claims.uid }).toEqual({ sub: String(joe._id), org: s.orgId, uid: copyId })
  })
})

// ── Stint C1c: the server takes the joins (routes 3 and 4) ─────────────────────────────────────

const oidHex = () => randomBytes(12).toString('hex')

/**
 * A join waiting for the server: the server proposed an invitation of `orgId` (route 1) and a person the
 * cloud knows accepted it at `at`. `roleId` is the role the server named, which the cloud never judges.
 */
async function aJoin(s: LinkedServer, { at = new Date(), orgId = s.orgId, roleId }: { at?: Date; orgId?: string; roleId?: string } = {}) {
  const who = await aPerson()
  const proposalId = oidHex()
  const r = await call(s, 'POST', '/api/node/v1/relay/invites', s.nodeToken, {
    proposalId, orgId, inviterIid: String(s.ana._id), targetEmail: who.email, roleLabel: 'Cashier', ...(roleId ? { assignRoleId: roleId } : {}),
  })
  expect(r.status).toBe(200)
  const proposedRow: any = await Invite.findOne({ proposalId }).lean().exec()
  await acceptNodeInvite(who, proposedRow, await Org.findById(orgId).exec() as any, at)
  return { who, row: await Invite.findById(proposedRow._id).lean().exec() as any }
}
const joinsOf = (s: LinkedServer) => call(s, 'GET', '/api/node/v1/member-joins', s.nodeToken)
const listedIds = async (s: LinkedServer) => {
  const r = await joinsOf(s)
  expect(r.status).toBe(200)
  return (r.body.items as any[]).map(i => i.joinId)
}
/** The org's home moved to `other`, a second server registered for it. */
async function movedTo(s: LinkedServer, other: LinkedServer) {
  await ServerNode.updateOne({ _id: other.nodeId }, { $addToSet: { orgIds: s.oid } })
  await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: other.nodeId, epoch: 2 } })
  forgetAllHomes()
}

describe('the cloud: the joins a server is given (route 3)', () => {
  it('gives an accepted join as the whole message, field by field, with the person read now', async () => {
    const s = await aLinkedServer()
    const roleId = oidHex()
    const at = new Date(Date.now() - 60_000)
    const { who, row } = await aJoin(s, { at, roleId })

    const r = await joinsOf(s)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      items: [{
        joinId: String(row._id), orgId: s.orgId, userId: String(row.proposalId),
        person: { iid: String(who._id), email: who.email, firstName: 'Joe', lastName: 'Newcomer', tv: 0, active: true },
        assignRoleId: roleId, inviterUserId: String(s.anaMember._id), acceptedAt: at.toISOString(),
      }],
    })
  })

  it('gives the oldest acceptance first, at most 100, and a join without a role names none', async () => {
    const s = await aLinkedServer()
    const later = await aJoin(s, { at: new Date(Date.now() - 1000) })
    const earlier = await aJoin(s, { at: new Date(Date.now() - 5000) })
    const r = await joinsOf(s)
    expect(r.body.items.map((i: any) => i.joinId)).toEqual([String(earlier.row._id), String(later.row._id)])
    expect('assignRoleId' in r.body.items[0]).toBe(false)

    // More than a round's worth: the first 100, oldest first.
    const base = { orgId: s.oid, inviterId: s.anaMember._id, maxUses: 1, useCount: 1, status: 'exhausted', origin: 'node', nodeId: s.nodeId }
    await Invite.collection.insertMany(Array.from({ length: 100 }, (_, n) => ({
      ...base, code: `bulk-${n}-${oidHex()}`, proposalId: new mongoose.Types.ObjectId(), targetEmail: `bulk-${n}@mail.test`,
      join: { identityId: later.who._id, acceptedAt: new Date(Date.now() + n * 1000), state: 'accepted' },
    })) as any)
    const full = await listedIds(s)
    expect(full).toHaveLength(100)
    expect(full.slice(0, 2)).toEqual([String(earlier.row._id), String(later.row._id)])
  })

  it('a name changed since the acceptance arrives current, and a person deactivated since arrives inactive', async () => {
    const s = await aLinkedServer()
    const renamed = await aJoin(s, { at: new Date(Date.now() - 2000) })
    const ended = await aJoin(s, { at: new Date(Date.now() - 1000) })
    await Identity.updateOne({ _id: renamed.who._id }, { $set: { firstName: 'Joseph' }, $inc: { tokenVersion: 1 } })
    await Identity.updateOne({ _id: ended.who._id }, { $set: { isActive: false } })
    const items = (await joinsOf(s)).body.items
    expect(items.map((i: any) => [i.person.firstName, i.person.tv, i.person.active])).toEqual([['Joseph', 1, true], ['Joe', 0, false]])
  })

  it('is selected by where the organisation lives now, not by the server that proposed it', async () => {
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    const other = await aLinkedServer()
    expect(await listedIds(other)).toEqual([])
    await movedTo(s, other)
    expect(await listedIds(other)).toEqual([String(row._id)])
    expect(await listedIds(s)).toEqual([])
  })

  it('a join of an organisation that is freezing, frozen or not on a registered server is not listed', async () => {
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    for (const state of ['freezing', 'frozen']) {
      await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state } })
      forgetAllHomes()
      expect(await listedIds(s)).toEqual([])
    }
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state: 'active', home: 'global' } })
    forgetAllHomes()
    expect(await listedIds(s)).toEqual([])
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: s.nodeId } })
    forgetAllHomes()
    expect(await listedIds(s)).toEqual([String(row._id)])
    // Still its home, but the server is no longer registered for it.
    await aSecondOrgOn(s)
    await ServerNode.updateOne({ _id: s.nodeId }, { $pull: { orgIds: s.oid } })
    expect(await listedIds(s)).toEqual([])
  })

  it('a server with a clone alarm is refused', async () => {
    const s = await aLinkedServer()
    await aJoin(s)
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    const r = await joinsOf(s)
    expect([r.status, r.body?.code]).toEqual([409, 'clone_alarm'])
  })

  it('another server is never given it, and its call reads nothing of that organisation', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    const other = await aLinkedServer()
    const ops: Array<{ coll: string; args: string }> = []
    mongoose.set('debug', (coll: string, _method: string, ...args: unknown[]) => { ops.push({ coll, args: JSON.stringify(args) }) })
    let r: any
    try {
      r = await joinsOf(other)
    } finally {
      mongoose.set('debug', false)
    }
    expect([r.status, r.body]).toEqual([200, { items: [] }])
    const theirs = [s.orgId, String(who._id), String(row._id), String(row.proposalId)]
    expect(ops.filter(o => theirs.some(id => o.args.includes(id))).map(o => o.coll)).toEqual([])
    expect(ops.filter(o => ['users', 'identities'].includes(o.coll))).toEqual([])
  })

  it('holds no invitation code, hash, provider link, reset token or who set the password', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    await Identity.updateOne({ _id: who._id }, { $set: { oauthProviders: [{ provider: 'google', providerId: 'g-9', accessToken: 'ya29.secret-token' }] } })
    await AuthToken.create({ purpose: 'password_reset', identityId: who._id, tokenHash: 'f'.repeat(64), expiresAt: new Date(Date.now() + 3600_000) })
    const text = JSON.stringify((await joinsOf(s)).body)
    expect(text).toContain(String(who._id))
    for (const shape of [row.code, '$argon2', '$2a$', '$2b$', '$2y$', 'ya29.', 'oauthProviders', 'password', 'accessToken', 'f'.repeat(64), 'passwordSetBy']) {
      expect(text).not.toContain(shape)
    }
  })
})

const ack = (s: LinkedServer, items: unknown[]) => call(s, 'POST', '/api/node/v1/member-joins/ack', s.nodeToken, { items })
const joinOf = async (row: any) => ((await Invite.findById(row._id).lean().exec()) as any).join
/** The invitation's row as it was, but for its join and when it last changed. */
const besidesJoin = ({ join: _j, updatedAt: _u, ...rest }: any) => rest

describe('the cloud: a server acknowledges the joins it took (route 4)', () => {
  it('moves each join out of accepted, joined or refused with its reason, and counts only what it moved', async () => {
    const s = await aLinkedServer()
    const taken = await aJoin(s)
    const reasons = ['address_held', 'member_id_taken', 'already_member', 'withdrawn']
    const refused = await Promise.all(reasons.map(() => aJoin(s)))
    const r = await ack(s, [
      { joinId: String(taken.row._id), outcome: 'joined', operatorCode: '0427' },
      ...refused.map((j, n) => ({ joinId: String(j.row._id), outcome: 'refused', reason: reasons[n] })),
      { joinId: oidHex(), outcome: 'joined' },
    ])
    expect([r.status, r.body.acked]).toEqual([200, 5])
    expect((await joinOf(taken.row)).state).toBe('joined')
    for (const [n, j] of refused.entries()) {
      // The state and the reason, and nothing else: no membership either.
      const after: any = await Invite.findById(j.row._id).lean().exec()
      expect(besidesJoin(after)).toEqual(besidesJoin(j.row))
      expect(after.join).toEqual({ ...j.row.join, state: 'refused', reason: reasons[n] })
      expect(await User.collection.countDocuments({ _id: j.row.proposalId })).toBe(0)
    }
    expect(await listedIds(s)).toEqual([])

    // The invitation's page says where the join stands, and why it was refused.
    const page = await call(s, 'GET', `/api/invite/${refused[0].row.code}`)
    expect([page.status, page.body.joinState, page.body.joinReason]).toEqual([200, 'refused', 'address_held'])
    const joinedPage = await call(s, 'GET', `/api/invite/${taken.row.code}`)
    expect([joinedPage.body.joinState, 'joinReason' in joinedPage.body]).toEqual(['joined', false])
  })

  it('a second acknowledgement changes nothing and counts nothing', async () => {
    const s = await aLinkedServer()
    const one = await aJoin(s)
    const two = await aJoin(s)
    expect((await ack(s, [{ joinId: String(one.row._id), outcome: 'joined' }, { joinId: String(two.row._id), outcome: 'refused', reason: 'withdrawn' }])).body).toMatchObject({ acked:2 })
    const before = await Promise.all([Invite.findById(one.row._id).lean().exec(), Invite.findById(two.row._id).lean().exec()])
    const again = await ack(s, [
      { joinId: String(one.row._id), outcome: 'refused', reason: 'already_member' },
      { joinId: String(two.row._id), outcome: 'joined' },
      { joinId: String(one.row._id), outcome: 'joined' },
    ])
    expect([again.status, again.body.acked]).toEqual([200, 0])
    expect(await Promise.all([Invite.findById(one.row._id).lean().exec(), Invite.findById(two.row._id).lean().exec()])).toEqual(before)
  })

  it('another server\'s acknowledgement changes nothing, and after a move only the new home moves it', async () => {
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    const other = await aLinkedServer()
    expect((await ack(other, [{ joinId: String(row._id), outcome: 'joined' }])).body).toMatchObject({ acked:0 })
    await movedTo(s, other)
    expect((await ack(s, [{ joinId: String(row._id), outcome: 'refused', reason: 'withdrawn' }])).body).toMatchObject({ acked:0 })
    expect(await joinOf(row)).toEqual(row.join)
    expect((await ack(other, [{ joinId: String(row._id), outcome: 'refused', reason: 'withdrawn' }])).body).toMatchObject({ acked:1 })
  })

  it('a bad reason, a code where it does not belong, or more than 100 items is 422, and nothing is written', async () => {
    const s = await aLinkedServer()
    const good = await aJoin(s)
    const { row } = await aJoin(s)
    const joinId = String(row._id)
    const bad: unknown[][] = [
      [{ joinId, outcome: 'refused' }],
      [{ joinId, outcome: 'refused', reason: 'the shop is closed' }],
      [{ joinId, outcome: 'refused', reason: 'withdrawn', operatorCode: '1234' }],
      [{ joinId, outcome: 'joined', reason: 'withdrawn' }],
      [{ joinId, outcome: 'joined', operatorCode: '12345' }],
      [{ joinId, outcome: 'joined', operatorCode: '12a4' }],
      [{ joinId, outcome: 'gone' }],
      // A good item beside a bad one is not written either.
      [{ joinId: String(good.row._id), outcome: 'joined' }, { joinId, outcome: 'refused', reason: 'nope' }],
      [{ joinId: String(good.row._id), outcome: 'joined' }, ...Array.from({ length: 100 }, () => ({ joinId: oidHex(), outcome: 'joined' }))],
    ]
    for (const items of bad) {
      const r = await ack(s, items)
      // The route's own refusal, not the framework's validator, which answers 422 too.
      expect([r.status, r.body?.code]).toEqual([422, 'invalid_ack'])
      expect(await joinOf(row)).toEqual(row.join)
      expect(await joinOf(good.row)).toEqual(good.row.join)
    }
  })

  it('a server with a clone alarm is refused', async () => {
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    const r = await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    expect([r.status, r.body?.code]).toEqual([409, 'clone_alarm'])
    expect(await joinOf(row)).toEqual(row.join)
  })
})

const copyOf = (row: any) => User.collection.findOne({ _id: row.proposalId }) as Promise<any>
const joinAlarms = async (s: LinkedServer) => ((await MirrorState.findOne({ orgId: s.oid }).lean().exec()) as any)?.alarms?.filter((a: any) => a.kind === 'join_collision') ?? []

/**
 * A page from the org's server that carries these memberships, continuing the mirror's chain: what the
 * mirror applies when the server sends its `users` (the home's fields, and a link to a person).
 */
async function sendPage(s: LinkedServer, docs: Record<string, unknown>[], orgId: any = s.oid) {
  const st: any = await MirrorState.findOne({ orgId }).lean().exec()
  const fromSeq = st?.chainHash ? st.watermark : 0
  const page: any = {
    v: 1, orgId, nodeId: s.nodeId, epoch: 1, instanceEpoch: 'instance-one', journalEpoch: 1,
    fromSeq, toSeq: fromSeq + docs.length, prevHash: st?.chainHash ?? '', builtAt: new Date(),
    rows: docs.map((doc, n) => ({ seq: fromSeq + n + 1, coll: 'users', id: doc._id, op: 'u', doc: new BSON.Binary(BSON.serialize(doc)) })),
  }
  page.chainHash = chainHash(page, page.rows)
  return applyPage(mongoose.connection.getClient() as any, mongoose.connection.db as any, page, { nodeId: s.nodeId })
}
/** The membership as the org's server holds it, under the join's id. */
const homeMembership = (s: LinkedServer, row: any, who: any, extra: Record<string, unknown> = {}) => ({
  _id: row.proposalId, orgId: s.oid, identityId: who._id, username: 'joe', roleId: new mongoose.Types.ObjectId(), isActive: true,
  createdAt: new Date(), updatedAt: new Date(), ...extra,
})

describe('the cloud: its copy of the membership, written at joined and nowhere else', () => {
  it('is written before the join moves, from the cloud\'s own rows, field by field, with no role; a repeated acknowledgement changes nothing', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    expect(await copyOf(row)).toBeNull()
    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])).body).toMatchObject({ acked:1 })
    const copy = await copyOf(row)
    expect(copy).toEqual({
      _id: row.proposalId, orgId: s.oid, identityId: who._id, email: who.email, firstName: 'Joe', lastName: 'Newcomer',
      username: `~join~${String(row.proposalId)}`, isActive: true, operatorCode: '0427', createdAt: expect.any(Date), updatedAt: expect.any(Date),
    })
    expect((await joinOf(row)).state).toBe('joined')

    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '9999' }])).body).toMatchObject({ acked:0 })
    expect(await copyOf(row)).toEqual(copy)
  })

  it('a stop between the copy and the state lists the join again, and the next acknowledgement leaves one row and the state joined', async () => {
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    const stop = spyOn(Invite, 'updateOne') as any
    stop.mockImplementationOnce(() => { throw new Error('the cloud stopped here') })
    let first: any
    try {
      first = await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '1111' }])
    } finally {
      stop.mockRestore()
    }
    expect(first.status).not.toBe(200)
    expect((await copyOf(row))?.operatorCode).toBe('1111')
    expect(await listedIds(s)).toEqual([String(row._id)])

    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '2222' }])).body).toMatchObject({ acked:1 })
    expect(await User.collection.countDocuments({ _id: row.proposalId })).toBe(1)
    expect((await copyOf(row)).operatorCode).toBe('1111')
    expect((await joinOf(row)).state).toBe('joined')
  })

  it('a membership the mirror wrote first, under the join\'s id, org and person, is left as it is', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    await User.collection.insertOne({ ...homeMembership(s, row, who, { operatorCode: '0500' }), email: who.email, firstName: 'Joe', lastName: 'Newcomer' } as any)
    const before = await copyOf(row)
    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])).body).toMatchObject({ acked:1 })
    expect(await copyOf(row)).toEqual(before)
  })

  it('a page that comes later replaces the home\'s fields, and the link to the person stays', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    const sent = homeMembership(s, row, who, { operatorCode: '0427' })
    const r: any = await sendPage(s, [sent])
    expect([r.ok, r.alarms]).toEqual([true, []])
    expect(await copyOf(row)).toMatchObject({
      identityId: who._id, username: 'joe', roleId: sent.roleId, operatorCode: '0427', email: who.email, firstName: 'Joe', lastName: 'Newcomer',
    })
  })

  it('a collision with another row leaves the join accepted and uncounted, with one alarm a join, not one a round', async () => {
    const s = await aLinkedServer()
    const [inOtherOrg, otherPerson, secondMembership] = [await aJoin(s), await aJoin(s), await aJoin(s)]
    // The id in another org, the same org with another person, and the person's other membership there.
    await User.collection.insertOne({ _id: inOtherOrg.row.proposalId, orgId: new mongoose.Types.ObjectId(s.otherOrgId), email: 'x@other.test', username: 'x' } as any)
    await User.collection.insertOne({ _id: otherPerson.row.proposalId, orgId: s.oid, identityId: s.stranger._id, email: s.stranger.email, username: 'stranger' } as any)
    await User.collection.insertOne({ orgId: s.oid, identityId: secondMembership.who._id, email: secondMembership.who.email, username: 'joe-before' } as any)
    const all = [inOtherOrg, otherPerson, secondMembership].map(j => ({ joinId: String(j.row._id), outcome: 'joined' }))
    const users = await usersRows()
    for (let round = 0; round < 2; round++) {
      expect((await ack(s, all)).body).toMatchObject({ acked:0 })
      expect(await usersRows()).toBe(users)
      expect((await listedIds(s)).sort()).toEqual(all.map(a => a.joinId).sort())
      expect((await joinAlarms(s)).map((a: any) => a.detail.split(':')[0])).toEqual(all.map(a => `join ${a.joinId}`))
    }
  })

  it('the alarm is raised before the join is marked: a stop between the two keeps the alarm, and the next acknowledgement marks the join', async () => {
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    await User.collection.insertOne({ _id: row.proposalId, orgId: new mongoose.Types.ObjectId(s.otherOrgId), email: 'x@other.test', username: 'x' } as any)
    const items = [{ joinId: String(row._id), outcome: 'joined' }]
    const stop = spyOn(Invite, 'updateOne') as any
    stop.mockImplementationOnce(() => { throw new Error('the cloud stopped here') })
    let first: any
    try {
      first = await ack(s, items)
    } finally {
      stop.mockRestore()
    }
    expect(first.status).not.toBe(200)
    expect((await joinAlarms(s)).length).toBe(1)
    expect((await joinOf(row)).alarmedAt).toBeUndefined()

    expect((await ack(s, items)).body).toMatchObject({ acked:0 })
    const join = await joinOf(row)
    expect([join.state, join.alarmedAt]).toEqual(['accepted', expect.any(Date)])
    const raised = (await joinAlarms(s)).length
    expect(raised).toBeLessThanOrEqual(2)
    expect((await ack(s, items)).body).toMatchObject({ acked:0 })
    expect((await joinAlarms(s)).length).toBe(raised)
  })
})

describe('the cloud: the operator code that comes with the acknowledgement', () => {
  it('a code another member of the organisation holds is left out, the join still becomes joined, and one warn line says so', async () => {
    const s = await aLinkedServer()
    await User.collection.updateOne({ _id: s.anaMember._id }, { $set: { operatorCode: '0427' } })
    const { row } = await aJoin(s)
    const warn = spyOn(logger, 'warn')
    let r: any
    let warned = -1
    try {
      r = await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])
      warned = warn.mock.calls.filter(c => JSON.stringify(c).includes('operator code')).length
    } finally {
      warn.mockRestore()
    }
    expect(r.body).toMatchObject({ acked:1 })
    expect('operatorCode' in (await copyOf(row))).toBe(false)
    expect((await joinOf(row)).state).toBe('joined')
    expect(warned).toBe(1)
    expect(await joinAlarms(s)).toEqual([])
  })

  it('lets the person set a PIN on the cloud: refused no_operator_code before the code, taken after it', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    // The first acknowledgement names no code, and the cloud stops before the join moves: the copy has no code.
    const stop = spyOn(Invite, 'updateOne') as any
    stop.mockImplementationOnce(() => { throw new Error('the cloud stopped here') })
    try {
      await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    } finally {
      stop.mockRestore()
    }
    const token = await signIn(s, who)
    const pin = () => call(s, 'PUT', `/api/auth/onprem/${s.orgId}/pin`, token, { secret: '583014', currentPassword: PW })
    const before = await pin()
    expect([before.status, before.body?.code]).toEqual([422, 'no_operator_code'])

    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])).body).toMatchObject({ acked:1 })
    const after = await pin()
    expect([after.status, after.body?.set]).toEqual([200, true])
  })
})

describe('the cloud: a join through the real path, end to end', () => {
  it('accept, list, acknowledge: the copy has no code, and a sign-in on the cloud shows the membership kept on its server', async () => {
    const s = await aLinkedServer()
    const joe = await aPerson()
    const row = await proposed(s, joe.email)
    expect((await accept(s, row.code, await signIn(s, joe))).status).toBe(202)
    const listed = (await joinsOf(s)).body.items
    expect(listed.map((i: any) => [i.joinId, i.userId, i.person.iid])).toEqual([[String(row._id), String(row.proposalId), String(joe._id)]])
    expect((await ack(s, [{ joinId: listed[0].joinId, outcome: 'joined' }])).body).toMatchObject({ acked:1 })
    expect('operatorCode' in (await copyOf(row))).toBe(false)

    const org: any = await Org.findById(s.orgId).lean().exec()
    const r = await login(s, joe)
    expect([r.status, r.body.needsOrgChoice]).toEqual([200, true])
    expect(r.body.orgs).toEqual([{ orgId: s.orgId, name: 'Shop Co', slug: org.slug, role: '', current: false, keptOnServer: true }])
  })
})

describe('the mirror: a link to a person that a join sanctions, and only that one', () => {
  const mirrorAlarms = async (orgId: unknown) => (((await MirrorState.findOne({ orgId }).lean().exec()) as any)?.alarms ?? []).map((a: any) => a.kind)

  it('a page that comes before the acknowledgement keeps the join\'s link, starts with the person\'s address and names, and the copy is then a no-op', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    const sent = homeMembership(s, row, who, { operatorCode: '0500' })
    const r: any = await sendPage(s, [sent])
    expect([r.ok, r.alarms]).toEqual([true, []])
    const mirrored = await copyOf(row)
    expect(mirrored).toMatchObject({ identityId: who._id, email: who.email, firstName: 'Joe', lastName: 'Newcomer', username: 'joe', operatorCode: '0500', roleId: sent.roleId })

    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])).body).toMatchObject({ acked:1 })
    expect(await copyOf(row)).toEqual(mirrored)
    expect(await mirrorAlarms(s.oid)).toEqual([])
  })

  it('a link nobody sanctioned is applied without it, inert, with the alarm, as before', async () => {
    const s = await aLinkedServer()
    const nobody = await aPerson()
    const id = new mongoose.Types.ObjectId()
    const r: any = await sendPage(s, [{ _id: id, orgId: s.oid, identityId: nobody._id, username: 'nobody', isActive: true }])
    expect([r.ok, r.alarms.length]).toEqual([true, 1])
    const row: any = await User.collection.findOne({ _id: id })
    expect([row.identityId, row.email]).toEqual([undefined, `${String(id)}@inert.invalid`])
    expect(await mirrorAlarms(s.oid)).toEqual(['membership_unsanctioned'])
  })

  it('a join sanctions its person under its own membership id only: under another id the link is stripped', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    const elsewhere = new mongoose.Types.ObjectId()
    const r: any = await sendPage(s, [homeMembership(s, { proposalId: elsewhere }, who)])
    expect([r.ok, r.alarms.length]).toEqual([true, 1])
    expect((await User.collection.findOne({ _id: elsewhere }) as any).identityId).toBeUndefined()
    expect(await copyOf(row)).toBeNull()
  })

  it('and in its own organisation only: the same id and person in another organisation of the server is stripped', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    const second = new mongoose.Types.ObjectId(await aSecondOrgOn(s))
    const r: any = await sendPage(s, [homeMembership(s, row, who, { orgId: second })], second)
    expect([r.ok, r.alarms.length]).toEqual([true, 1])
    const there: any = await User.collection.findOne({ _id: row.proposalId })
    expect([String(there.orgId), there.identityId]).toEqual([String(second), undefined])
    expect(await mirrorAlarms(second)).toEqual(['membership_unsanctioned'])
  })
})

describe('the cloud: a member who joined by invitation invites in turn', () => {
  it('is recorded as the inviter of a new proposal, by the copy the acknowledgement wrote', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    const proposal = () => ({ proposalId: oidHex(), orgId: s.orgId, inviterIid: String(who._id), targetEmail: `next-${oidHex()}@mail.test` })
    // While the join waits the server has no such member, and the cloud knows none.
    const early = await call(s, 'POST', '/api/node/v1/relay/invites', s.nodeToken, proposal())
    expect([early.status, early.body?.code]).toEqual([403, 'inviter_unknown'])

    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])).body).toMatchObject({ acked:1 })
    const body = proposal()
    const r = await call(s, 'POST', '/api/node/v1/relay/invites', s.nodeToken, body)
    expect([r.status, r.body.state]).toEqual([200, 'recorded'])
    const recorded: any = await Invite.findOne({ proposalId: body.proposalId }).lean().exec()
    expect([String(recorded.inviterIdentityId), String(recorded.inviterId)]).toEqual([String(who._id), String(row.proposalId)])
  })
})

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000)
const pageOf = async (s: LinkedServer, row: any) => {
  const r = await call(s, 'GET', `/api/invite/${row.code}`)
  expect(r.status).toBe(200)
  return { joinState: r.body.joinState, joinReason: r.body.joinReason }
}
/** The server proposes another invitation for the joiner's address (route 1). */
const proposeAgain = (s: LinkedServer, who: any) => call(s, 'POST', '/api/node/v1/relay/invites', s.nodeToken, {
  proposalId: oidHex(), orgId: s.orgId, inviterIid: String(s.ana._id), targetEmail: who.email, roleLabel: 'Cashier',
})

describe('the cloud: a join that no server takes ends, with a reason a person can read', () => {
  it('ends not_taken 30 days after the acceptance: route 3 settles it and does not list it, a join of 29 days is listed, and a second settle changes nothing', async () => {
    const s = await aLinkedServer()
    const old = await aJoin(s, { at: daysAgo(31) })
    const young = await aJoin(s, { at: daysAgo(29) })
    expect(await listedIds(s)).toEqual([String(young.row._id)])
    expect(await joinOf(old.row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
    expect(await joinOf(young.row)).toEqual(young.row.join)
    expect(await pageOf(s, old.row)).toEqual({ joinState: 'ended', joinReason: 'not_taken' })

    const after = await Invite.findById(old.row._id).lean().exec()
    expect(await settleJoin(old.row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
    expect(await listedIds(s)).toEqual([String(young.row._id)])
    expect(await Invite.findById(old.row._id).lean().exec()).toEqual(after)
  })

  it('ends home_changed at once when its organisation no longer lives on a registered server, and waits while it is on one', async () => {
    const unlinks: ((s: LinkedServer) => Promise<unknown>)[] = [
      s => OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: 'global', epoch: 2 } }),
      s => ServerNode.updateOne({ _id: s.nodeId }, { $pull: { orgIds: s.oid } }).exec(),
      s => ServerNode.updateOne({ _id: s.nodeId }, { $set: { status: 'revoked' } }).exec(),
    ]
    for (const unlink of unlinks) {
      const s = await aLinkedServer()
      const { row } = await aJoin(s)
      await unlink(s)
      forgetAllHomes()
      expect(await pageOf(s, row)).toEqual({ joinState: 'ended', joinReason: 'home_changed' })
      expect(await joinOf(row)).toMatchObject({ state: 'ended', reason: 'home_changed' })
    }
    // An org on its way to another server still lives on a registered one: its join waits.
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state: 'freezing' } })
    forgetAllHomes()
    expect(await pageOf(s, row)).toEqual({ joinState: 'accepted' })
    expect(await joinOf(row)).toEqual(row.join)
  })

  it('becomes joined instead when the membership is in the organisation\'s data under the join\'s id, organisation and person, and only then', async () => {
    const s = await aLinkedServer()
    const taken = await aJoin(s, { at: daysAgo(31) })
    const other = await aJoin(s, { at: daysAgo(31) })
    await User.collection.insertOne({ ...homeMembership(s, taken.row, taken.who), email: taken.who.email } as any)
    await User.collection.insertOne({ ...homeMembership(s, other.row, s.stranger, { username: 'stranger' }), email: s.stranger.email } as any)
    expect(await listedIds(s)).toEqual([])
    expect(await joinOf(taken.row)).toEqual({ ...taken.row.join, state: 'joined', joinedAt: expect.any(Date) })
    expect(await joinOf(other.row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
    expect(await pageOf(s, taken.row)).toEqual({ joinState: 'joined' })
  })

  it('an ended join holds the address no longer: the server can propose it again, and a join that waits still holds it', async () => {
    const s = await aLinkedServer()
    const waiting = await aJoin(s, { at: daysAgo(29) })
    const again = await proposeAgain(s, waiting.who)
    expect([again.status, again.body?.code]).toEqual([409, 'already_invited'])

    const old = await aJoin(s, { at: daysAgo(31) })
    const r = await proposeAgain(s, old.who)
    expect([r.status, r.body?.state]).toEqual([200, 'recorded'])
    expect(await joinOf(old.row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
  })

  it('a repeated acceptance settles the join first: an ended join answers invite_invalid and waits no longer', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s, { at: daysAgo(31) })
    const r = await accept(s, row.code, await signIn(s, who))
    expect([r.status, r.body?.code]).toEqual([400, 'invite_invalid'])
    expect(await joinOf(row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
  })
})

// ── Stint C2a: every join is answered, and a late `joined` is taken (route 4) ─────────────────────

const inTwoDays = () => new Date(Date.now() + 2 * 86_400_000)

describe('the cloud: route 4 answers every join it was sent, and takes a late joined', () => {
  it('listed on day 29, ended by a reader on day 31, acknowledged joined on day 32: the copy, the state joined, the answer moved', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s, { at: daysAgo(29) })
    expect(await listedIds(s)).toEqual([String(row._id)])
    expect(await settleJoin(row, inTwoDays())).toMatchObject({ state: 'ended', reason: 'not_taken' })

    const r = await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])
    expect([r.status, r.body]).toEqual([200, { acked: 1, results: [{ joinId: String(row._id), result: 'moved', state: 'joined' }] }])
    expect(await copyOf(row)).toMatchObject({ _id: row.proposalId, orgId: s.oid, identityId: who._id, operatorCode: '0427' })
    expect(await joinOf(row)).toEqual({ ...row.join, state: 'joined', joinedAt: expect.any(Date) })
    expect(await pageOf(s, row)).toEqual({ joinState: 'joined' })

    // The mirror's next page for that membership keeps its link, and raises no alarm.
    const page: any = await sendPage(s, [homeMembership(s, row, who)])
    expect([page.ok, page.alarms]).toEqual([true, []])
    expect((await copyOf(row)).identityId).toEqual(who._id)

    const again = await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])
    expect([again.status, again.body]).toEqual([200, { acked: 0, results: [{ joinId: String(row._id), result: 'already', state: 'joined' }] }])

    // Another server is told nothing of it, and changes nothing.
    const other = await aLinkedServer()
    const [before, copy] = [await Invite.findById(row._id).lean().exec(), await copyOf(row)]
    for (const outcome of [{ outcome: 'joined' }, { outcome: 'refused', reason: 'withdrawn' }]) {
      const theirs = await ack(other, [{ joinId: String(row._id), ...outcome }])
      expect([theirs.status, theirs.body]).toEqual([200, { acked: 0, results: [{ joinId: String(row._id), result: 'unknown' }] }])
    }
    expect([await Invite.findById(row._id).lean().exec(), await copyOf(row)]).toEqual([before, copy])
  })

  it('a join ended home_changed is unknown to the server while its organisation lives elsewhere, and taken once it lives there again', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s)
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: 'global', epoch: 2 } })
    forgetAllHomes()
    expect(await pageOf(s, row)).toEqual({ joinState: 'ended', joinReason: 'home_changed' })
    const away = await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    expect([away.status, away.body]).toEqual([200, { acked: 0, results: [{ joinId: String(row._id), result: 'unknown' }] }])

    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: s.nodeId, epoch: 3 } })
    forgetAllHomes()
    const r = await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    expect([r.status, r.body]).toEqual([200, { acked: 1, results: [{ joinId: String(row._id), result: 'moved', state: 'joined' }] }])
    expect((await copyOf(row)).identityId).toEqual(who._id)
    expect(await joinOf(row)).toEqual({ ...row.join, state: 'joined', joinedAt: expect.any(Date) })
  })

  it('a joined acknowledgement of a refused join, and a refused one of an ended join, answer kept and change nothing', async () => {
    const s = await aLinkedServer()
    const refused = await aJoin(s)
    expect((await ack(s, [{ joinId: String(refused.row._id), outcome: 'refused', reason: 'address_held' }])).body.acked).toBe(1)
    const ended = await aJoin(s, { at: daysAgo(31) })
    expect(await settleJoin(ended.row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
    const rowsOf = () => Promise.all([refused, ended].map(j => Invite.findById(j.row._id).lean().exec()))
    const [before, users] = [await rowsOf(), await usersRows()]

    const r = await ack(s, [
      { joinId: String(refused.row._id), outcome: 'joined', operatorCode: '0427' },
      { joinId: String(ended.row._id), outcome: 'refused', reason: 'withdrawn' },
    ])
    expect([r.status, r.body]).toEqual([200, {
      acked: 0,
      results: [
        { joinId: String(refused.row._id), result: 'kept', state: 'refused', reason: 'address_held' },
        { joinId: String(ended.row._id), result: 'kept', state: 'ended', reason: 'not_taken' },
      ],
    }])
    expect([await rowsOf(), await usersRows()]).toEqual([before, users])
  })

  it('answers one result for every join, in the order sent, when one call names joins of every kind; a collision alarms once a join', async () => {
    const s = await aLinkedServer()
    const [fresh, done, refused, colliding, endedColliding] = [await aJoin(s), await aJoin(s), await aJoin(s), await aJoin(s), await aJoin(s, { at: daysAgo(31) })]
    expect((await ack(s, [
      { joinId: String(done.row._id), outcome: 'joined' },
      { joinId: String(refused.row._id), outcome: 'refused', reason: 'withdrawn' },
    ])).body.acked).toBe(2)
    expect(await settleJoin(endedColliding.row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
    for (const j of [colliding, endedColliding]) {
      await User.collection.insertOne({ _id: j.row.proposalId, orgId: new mongoose.Types.ObjectId(s.otherOrgId), email: `${oidHex()}@other.test`, username: oidHex() } as any)
    }
    const elsewhere = await aJoin(await aLinkedServer())
    const unheard = oidHex()

    const items = [
      { joinId: unheard, outcome: 'joined' },
      { joinId: String(colliding.row._id), outcome: 'joined' },
      { joinId: String(refused.row._id), outcome: 'joined' },
      { joinId: String(done.row._id), outcome: 'joined' },
      { joinId: String(fresh.row._id), outcome: 'refused', reason: 'address_held' },
      { joinId: String(elsewhere.row._id), outcome: 'refused', reason: 'withdrawn' },
      { joinId: String(endedColliding.row._id), outcome: 'joined' },
      { joinId: String(done.row._id), outcome: 'refused', reason: 'withdrawn' },
    ]
    const r = await ack(s, items)
    expect([r.status, r.body]).toEqual([200, {
      acked: 1,
      results: [
        { joinId: unheard, result: 'unknown' },
        { joinId: String(colliding.row._id), result: 'collision', state: 'accepted' },
        { joinId: String(refused.row._id), result: 'kept', state: 'refused', reason: 'withdrawn' },
        { joinId: String(done.row._id), result: 'already', state: 'joined' },
        { joinId: String(fresh.row._id), result: 'moved', state: 'refused', reason: 'address_held' },
        { joinId: String(elsewhere.row._id), result: 'unknown' },
        { joinId: String(endedColliding.row._id), result: 'collision', state: 'ended', reason: 'not_taken' },
        { joinId: String(done.row._id), result: 'kept', state: 'joined' },
      ],
    }])
    expect(await joinOf(endedColliding.row)).toMatchObject({ state: 'ended', reason: 'not_taken', alarmedAt: expect.any(Date) })
    const alarmed = (await joinAlarms(s)).map((a: any) => a.detail.split(':')[0])
    expect(alarmed).toEqual([`join ${String(colliding.row._id)}`, `join ${String(endedColliding.row._id)}`])
    expect((await ack(s, items)).body.acked).toBe(0)
    expect((await joinAlarms(s)).length).toBe(2)
  })

  it('a page that comes while the join has ended keeps the link the join sanctions, and the late acknowledgement then moves the join', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s, { at: daysAgo(31) })
    expect(await settleJoin(row)).toMatchObject({ state: 'ended', reason: 'not_taken' })
    const page: any = await sendPage(s, [homeMembership(s, row, who, { operatorCode: '0500' })])
    expect([page.ok, page.alarms]).toEqual([true, []])
    expect(await copyOf(row)).toMatchObject({ identityId: who._id, username: 'joe', operatorCode: '0500' })
    expect(await joinOf(row)).toMatchObject({ state: 'ended', reason: 'not_taken' })

    const r = await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0427' }])
    expect([r.status, r.body]).toEqual([200, { acked: 1, results: [{ joinId: String(row._id), result: 'moved', state: 'joined' }] }])
    expect(await copyOf(row)).toMatchObject({ identityId: who._id, operatorCode: '0500' })
    expect(await pageOf(s, row)).toEqual({ joinState: 'joined' })
  })
})

// ── Stint C2a: a person who changed while their join was on its way still reaches the server ──────

const feedOf = (s: LinkedServer, after?: string) =>
  call(s, 'GET', `/api/node/v1/identity-changes${after ? `?after=${encodeURIComponent(after)}` : ''}`, s.nodeToken)

describe('the identity feed: a person who changed while their join was on its way still reaches the server', () => {
  it('the first page after the acknowledgement carries them as they are now, though their change is behind the cursor; another server gets nothing; the next page does not repeat them', async () => {
    const s = await aLinkedServer()
    const other = await aLinkedServer()
    const { who, row } = await aJoin(s)
    expect(await listedIds(s)).toEqual([String(row._id)])

    // Between route 3 and route 4 the token version rises and the person is deactivated; then someone the
    // server already has changes, so that the server's cursor is ahead of the person's change.
    await Identity.updateOne({ _id: who._id }, { $inc: { tokenVersion: 1 }, $set: { isActive: false } }).exec()
    await Bun.sleep(5)
    await Identity.updateOne({ _id: s.ana._id }, { $set: { lastName: 'Later' } }).exec()
    const [ours, theirs] = [await feedOf(s), await feedOf(other)]
    expect(ours.body.items.map((i: any) => i.iid)).not.toContain(String(who._id))
    expect(ours.body.cursor.split('|')[1]).toBe(String(s.ana._id))

    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])).body.acked).toBe(1)
    const next = await feedOf(s, ours.body.cursor)
    expect([next.status, next.body.items]).toEqual([200, [{ iid: String(who._id), email: who.email, firstName: 'Joe', lastName: 'Newcomer', tv: 1, active: false }]])
    expect((await feedOf(other, theirs.body.cursor)).body.items).toEqual([])
    const again = await feedOf(s, next.body.cursor)
    expect([again.body.items, again.body.more]).toEqual([[], false])
  })
})

// ── Stint C2c: every page of the feed moves the server on ─────────────────────────────────────

/**
 * The server reads the feed from `after`, `limit` people a call, as its tick does, until a page says there is
 * no more. `stalls` counts the calls that gave nobody, said more and kept the cursor.
 */
async function walkFeed(s: LinkedServer, after: string, limit: number) {
  const iids: string[] = []
  let [cursor, stalls] = [after, 0]
  for (let calls = 0; calls < 30; calls++) {
    const r = await call(s, 'GET', `/api/node/v1/identity-changes?after=${encodeURIComponent(cursor)}&limit=${limit}`, s.nodeToken)
    expect(r.status).toBe(200)
    iids.push(...r.body.items.map((i: any) => i.iid))
    if (!r.body.items.length && r.body.more && r.body.cursor === cursor) stalls++
    cursor = r.body.cursor ?? cursor
    if (!r.body.more) return { iids, ended: true, stalls }
  }
  return { iids, ended: false, stalls }
}
/** A change of the person's own, at a time of its own. */
async function changes(who: any, lastName: string) {
  await Bun.sleep(5)
  await Identity.updateOne({ _id: who._id }, { $set: { lastName } }).exec()
}
/** The server acknowledges one join `joined`, at a time of its own. */
async function takes(s: LinkedServer, row: any) {
  await Bun.sleep(5)
  expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])).body.acked).toBe(1)
}
const idsOf = (...people: any[]) => people.map(p => String(p._id))

describe('the identity feed: every page moves the server on', () => {
  it('more than a page of people whose joins were taken after the last of their changes: the pages end, each person once, in the order they were taken', async () => {
    const s = await aLinkedServer()
    const joins = [await aJoin(s), await aJoin(s), await aJoin(s)]
    const from = (await feedOf(s)).body.cursor
    for (const j of joins) await changes(j.who, 'Changed')
    for (const j of joins) await takes(s, j.row)
    expect(await walkFeed(s, from, 2)).toEqual({ iids: idsOf(...joins.map(j => j.who)), ended: true, stalls: 0 })
  })

  it('a person whose own change lies past the page is given, once, though two joiners on the page were taken after it', async () => {
    const s = await aLinkedServer()
    const [first, second] = [await aJoin(s), await aJoin(s)]
    const from = (await feedOf(s)).body.cursor
    await changes(first.who, 'One')
    await changes(second.who, 'Two')
    await changes(s.ana, 'Three')
    await changes(s.dora, 'Four')
    await takes(s, first.row)
    await takes(s, second.row)
    expect(await walkFeed(s, from, 2)).toEqual({ iids: idsOf(s.ana, s.dora, first.who, second.who), ended: true, stalls: 0 })
  })

  it('a walk two and three at a time over people who changed, were taken, or changed after they were taken: each person placed after the cursor once, in order, and no call stands still', async () => {
    const s = await aLinkedServer()
    const j: { who: any; row: any }[] = []
    for (let n = 0; n < 6; n++) j.push(await aJoin(s))
    // The sixth joiner's own change is behind the server's cursor, which is Cleo's.
    await changes(j[5].who, 'Before')
    await changes(s.cleo, 'Before')
    const from = (await feedOf(s)).body.cursor
    expect(from.split('|')[1]).toBe(String(s.cleo._id))
    for (const n of [0, 1, 2, 3]) await changes(j[n].who, `Own ${n}`)
    for (const n of [0, 1, 2, 3]) await takes(s, j[n].row)
    await changes(s.dora, 'Later')
    await changes(j[4].who, 'Later')
    await takes(s, j[4].row)
    await changes(s.ana, 'Later')
    await takes(s, j[5].row)
    await changes(j[5].who, 'After')
    const order = idsOf(j[0].who, j[1].who, j[2].who, j[3].who, s.dora, j[4].who, s.ana, j[5].who)
    for (const limit of [2, 3]) expect({ limit, ...(await walkFeed(s, from, limit)) }).toEqual({ limit, iids: order, ended: true, stalls: 0 })
  })

  it('a joiner of one server\'s organisation who is also a member on a second server: that join puts nobody on the second server\'s next page', async () => {
    const [a, b] = [await aLinkedServer(), await aLinkedServer()]
    const { who, row } = await aJoin(a)
    await aCopyOf(who, b.oid)
    const first = await feedOf(b)
    expect(first.body.cursor.split('|')[1]).toBe(String(who._id))
    await takes(a, row)
    expect((await feedOf(b, first.body.cursor)).body.items).toEqual([])
  })
})

/**
 * Route 4's read of `row`, with another writer's move between that read and the route's update: the read
 * answers the row as it was, and `move` has changed it before the route writes.
 */
function movedAfterTheRead(row: any, move: (old: any) => Promise<unknown>) {
  const realFindOne: any = Invite.findOne.bind(Invite)
  const read = spyOn(Invite, 'findOne') as any
  let moved = false
  read.mockImplementation((filter: any, ...rest: any[]) => {
    const query = realFindOne(filter, ...rest)
    if (moved || filter?.origin !== 'node' || String(filter?._id) !== String(row._id)) return query
    moved = true
    return { lean: () => ({ exec: async () => { const old = await query.lean().exec(); await move(old); return old } }) }
  })
  return read
}

describe('the cloud: route 4 when another writer moves the join between its read and its update', () => {
  it('a refusal that comes first: the joined acknowledgement answers kept, and the join stays refused', async () => {
    const s = await aLinkedServer()
    const { row } = await aJoin(s)
    const read = movedAfterTheRead(row, () => Invite.updateOne({ _id: row._id, 'join.state': 'accepted' }, { $set: { 'join.state': 'refused', 'join.reason': 'withdrawn' } }).exec())
    let r: any
    try {
      r = await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    } finally {
      read.mockRestore()
    }
    expect([r.status, r.body]).toEqual([200, { acked: 0, results: [{ joinId: String(row._id), result: 'kept', state: 'refused', reason: 'withdrawn' }] }])
    expect(await joinOf(row)).toEqual({ ...row.join, state: 'refused', reason: 'withdrawn' })
  })

  it('a reader that ends the join not_taken first: the acknowledgement takes it once more, answers moved, and the join is joined with its time', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s, { at: daysAgo(29) })
    let settled: any
    const read = movedAfterTheRead(row, async old => { settled = await settleJoin(old, inTwoDays()) })
    let r: any
    try {
      r = await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    } finally {
      read.mockRestore()
    }
    expect(settled).toMatchObject({ state: 'ended', reason: 'not_taken' })
    expect([r.status, r.body]).toEqual([200, { acked: 1, results: [{ joinId: String(row._id), result: 'moved', state: 'joined' }] }])
    expect(await joinOf(row)).toEqual({ ...row.join, state: 'joined', joinedAt: expect.any(Date) })
    expect((await copyOf(row)).identityId).toEqual(who._id)
  })
})

describe('the identity feed: a join that a reader finds taken places its person too', () => {
  it('an acknowledgement stopped between the copy and the state, the join settled joined by a reader after its wait: the next page carries the person as they are now', async () => {
    const s = await aLinkedServer()
    const { who, row } = await aJoin(s, { at: daysAgo(29) })
    await Identity.updateOne({ _id: who._id }, { $inc: { tokenVersion: 1 }, $set: { isActive: false } }).exec()
    await changes(s.ana, 'Later')
    const ours = await feedOf(s)
    expect(ours.body.cursor.split('|')[1]).toBe(String(s.ana._id))

    const stop = spyOn(Invite, 'updateOne') as any
    stop.mockImplementationOnce(() => { throw new Error('the cloud stopped here') })
    let first: any
    try {
      first = await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    } finally {
      stop.mockRestore()
    }
    expect(first.status).not.toBe(200)
    expect(await settleJoin(row, inTwoDays())).toMatchObject({ state: 'joined' })
    const again = await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])
    expect(again.body.results).toEqual([{ joinId: String(row._id), result: 'already', state: 'joined' }])

    const next = await feedOf(s, ours.body.cursor)
    expect([next.status, next.body.items]).toEqual([200, [{ iid: String(who._id), email: who.email, firstName: 'Joe', lastName: 'Newcomer', tv: 1, active: false }]])
  })
})

describe('the cloud: route 4 records each join\'s own time', () => {
  it('two joins in one call: each records the time of its own update, not the time the call began', async () => {
    const s = await aLinkedServer()
    const [one, two] = [await aJoin(s), await aJoin(s)]
    // The first join's update takes 50 ms to reach the database.
    const realUpdateOne: any = Invite.updateOne.bind(Invite)
    const slow = spyOn(Invite, 'updateOne') as any
    slow.mockImplementationOnce((...args: any[]) => ({ exec: async () => { await Bun.sleep(50); return realUpdateOne(...args).exec() } }))
    let r: any
    try {
      r = await ack(s, [one, two].map(j => ({ joinId: String(j.row._id), outcome: 'joined' })))
    } finally {
      slow.mockRestore()
    }
    expect(r.body.acked).toBe(2)
    const [first, second] = [await joinOf(one.row), await joinOf(two.row)]
    expect(second.joinedAt.getTime() - first.joinedAt.getTime()).toBeGreaterThanOrEqual(50)
  })
})
