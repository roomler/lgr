import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { AuditLog, AuthToken, Identity, Invite, Org, OrgHome, Role, User } from 'db/models'
import { forgetAllHomes, homeNewOrg, isHomeHere } from 'db/home/home'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { inviteDao } from 'services/dao/invite.dao'
import { addExistingMember } from 'services/biz/identity/account.service'
import type { Types } from 'mongoose'

/**
 * Owner, 2026-12-13: an administrator adds a person who already has an LGR account to their org, without an
 * invitation: the same shop staff work in several of the owner's orgs, and each new org used to need an invitation
 * the person had to accept.
 *
 *   - whoever may invite (`invites.manage`) adds, giving a role within their reach, as an invitation does;
 *   - only someone they already work with: an ACTIVE member of another org where the actor is active too. No
 *     account, or an account they share no org with, gets ONE answer (`invite_instead`): the route never tells whether
 *     an address has an account, and no stranger's name reaches another org without their acceptance;
 *   - the join's steps: the org's home here, not already a member, a membership (operator code, username), the role
 *     with its history entry naming the actor; a switched-off membership is switched on again, never a second one;
 *   - the org's trail says who added whom, with which role.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
// Fresh per run: no credential-shaped literal sits in the repository.
const PW = crypto.randomUUID()
let seq = 0

beforeAll(async () => {
  await setupTestDB()
  await Promise.all([Identity, User, AuthToken].map(M => M.init()))
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 120_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  const res = await app.handle(
    new Request(`http://localhost/api${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
  )
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}

type TestOrg = { id: string; slug: string; _id: Types.ObjectId }

async function org(prefix: string, overrides: Record<string, unknown> = {}): Promise<TestOrg> {
  const o = await createTestOrg({ slug: `${prefix}-${Date.now()}-${++seq}`, ...overrides } as any)
  return { id: String(o._id), slug: o.slug as string, _id: o._id as Types.ObjectId }
}

/** A person with a membership in each org: the built-in role of `role` (default Administrator), active unless said. */
async function person(
  name: string,
  memberships: Array<{ org: TestOrg; role?: string; active?: boolean }>,
  /** `proven`: the address is proven (default): mend 4 adds no new membership for an unproven one. */
  opts: { password?: boolean; google?: boolean; proven?: boolean } = {},
) {
  const email = `${name}-${++seq}@add.test`
  const hash = opts.password === false ? undefined : await Bun.password.hash(PW)
  const identity = await Identity.create({
    email,
    firstName: name,
    lastName: 'Person',
    password: hash,
    passwordSetBy: hash ? 'admin' : undefined,
    isActive: true,
    emailVerified: opts.proven ?? true,
    oauthProviders: opts.google ? [{ provider: 'google', providerId: `g-${email}`, verified: true, linkedAt: new Date() }] : [],
  })
  const members: Record<string, any> = {}
  for (const m of memberships) {
    const active = m.active ?? true
    members[m.org.id] = await createTestUser(m.org._id, {
      email, identityId: identity._id, isActive: active, role: m.role ?? 'admin', username: `${name}${seq}`,
      ...(hash ? {} : { password: undefined }),
      ...(active ? {} : { deactivatedAt: new Date() }),
    } as any)
  }
  return { email, identity, members }
}

/** The person's session in that org, through the real sign-in. */
async function sessionIn(email: string, o: TestOrg): Promise<string> {
  const res = await call('POST', '/auth/login', { body: { username: email, password: PW, orgSlug: o.slug } })
  expect(res.status).toBe(200)
  return res.body.token as string
}

const add = (token: string, o: TestOrg, body: Record<string, unknown>) => call('POST', `/org/${o.id}/user/add-existing`, { token, body })
const membershipsIn = (o: TestOrg) => User.countDocuments({ orgId: o._id }).exec()
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())

/** Two orgs of one owner: the actor administers both; the staff work in the first (A) and are added to the second (B). */
async function shops() {
  const A = await org('shop-a')
  const B = await org('shop-b')
  const actor = await person('owner', [{ org: A }, { org: B }])
  const staff = await person('staff', [{ org: A, role: 'member' }])
  return { A, B, actor, staff, actorB: await sessionIn(actor.email, B) }
}

describe('#1411 mend 4 (finding 6): an account whose address nothing proved', () => {
  it('gets no new membership by an add: the same click mails the invitation, which proves the address (mend 5, N2)', async () => {
    const A = await org('shop-a')
    const B = await org('shop-b')
    const actor = await person('owner', [{ org: A }, { org: B }])
    const staff = await person('staff', [{ org: A, role: 'member' }], { proven: false })
    const actorB = await sessionIn(actor.email, B)
    const res = await add(actorB, B, { email: staff.email })
    // No membership: an invitation pinned to the address, whose acceptance mails a code to it. One step, not two.
    expect([res.status, res.body?.invited, res.body?.message]).toEqual([200, true, 'We sent them an invitation to confirm their email.'])
    expect(await User.exists({ orgId: B._id, identityId: staff.identity._id })).toBeNull()
    expect(await Invite.countDocuments({ orgId: B._id, targetEmail: staff.email, status: 'active' })).toBe(1)
    // Proven, the same person is added at once.
    await Identity.updateOne({ _id: staff.identity._id }, { $set: { emailVerified: true } }).exec()
    expect((await add(actorB, B, { email: staff.email })).status).toBe(200)
    expect(await User.exists({ orgId: B._id, identityId: staff.identity._id, isActive: true })).toBeTruthy()
  })

  it('a switched-off membership of theirs here is switched on as the Users page would: nothing new is attached', async () => {
    const A = await org('shop-a')
    const B = await org('shop-b')
    const actor = await person('owner', [{ org: A }, { org: B }])
    const staff = await person('staff', [{ org: A, role: 'member' }, { org: B, role: 'member', active: false }], { proven: false })
    const actorB = await sessionIn(actor.email, B)
    const res = await add(actorB, B, { email: staff.email })
    expect([res.status, res.body?.reactivated]).toEqual([200, true])
  })
})

describe('adding someone the actor already works with', () => {
  it('makes the membership with the chosen role, its history entry, an operator code and the audit row; the person can enter the org at once', async () => {
    const { A, B, actor, staff, actorB } = await shops()
    const accountant = await builtinRoleIdOf(B._id, 'accountant')

    const res = await add(actorB, B, { email: staff.email.toUpperCase(), roleId: accountant })
    expect(res.status).toBe(200)

    const member: any = await User.findOne({ identityId: staff.identity._id, orgId: B._id }).lean().exec()
    expect(member).toBeTruthy()
    expect(member.isActive).toBe(true)
    expect(String(member.roleId)).toBe(accountant)
    expect(member.email).toBe(staff.email)
    // SUPTO: the operator code a receipt is printed under, the org's own.
    expect(typeof member.operatorCode).toBe('string')
    expect(member.operatorCode).not.toBe((actor.members[B.id] as any).operatorCode)
    // Н-18: the role history opens with the chosen role, given by the actor's membership here.
    expect(member.roleHistory).toHaveLength(1)
    expect(String(member.roleHistory[0].roleId)).toBe(accountant)
    expect(String(member.roleHistory[0].assignedBy)).toBe(String(actor.members[B.id]._id))

    // The answer is the new member as the users list shows one: never a hash.
    expect(res.body.user._id).toBe(String(member._id))
    expect(res.body.user.password).toBeUndefined()
    expect(res.body.user.multiOrg).toBe(true)
    expect(res.body.reactivated).toBe(false)
    const list = await call('GET', `/org/${B.id}/user`, { token: actorB })
    expect(list.body.items.map((u: any) => u.email)).toContain(staff.email)

    // The trail: who added whom, with which role.
    const roleName = ((await Role.findById(accountant).lean().exec()) as any).name
    // An id is stored as an ObjectId (`entityId` is Mixed: a string would not match).
    const entry: any = await AuditLog.findOne({ orgId: B._id, entityType: 'user', entityId: member._id, action: 'create' }).lean().exec()
    expect(entry).toBeTruthy()
    expect(String(entry.userId)).toBe(String(actor.members[B.id]._id))
    expect(entry.changes).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'role', newValue: roleName })]))

    // The person sees the org in their menu and enters it.
    const staffA = await sessionIn(staff.email, A)
    const orgs = await call('GET', '/auth/orgs', { token: staffA })
    expect(orgs.body.orgs.map((o: any) => String(o.orgId))).toContain(B.id)
    const switched = await call('POST', '/auth/switch', { token: staffA, body: { orgId: B.id } })
    expect(switched.status).toBe(200)
    expect(claimsOf(switched.body.token).orgId).toBe(B.id)
  })

  it('adds a person who signs in with Google only: a membership with no password copy', async () => {
    const { A, B, actorB } = await shops()
    const google = await person('google', [{ org: A, role: 'member' }], { password: false, google: true })

    const res = await add(actorB, B, { email: google.email, roleId: await builtinRoleIdOf(B._id, 'member') })
    expect(res.status).toBe(200)
    const member: any = await User.findOne({ identityId: google.identity._id, orgId: B._id }).lean().exec()
    expect(member.isActive).toBe(true)
    expect(member.password).toBeUndefined()
  })

  it('names no role: the org\'s default, as an invitation that names none', async () => {
    const { B, staff, actorB } = await shops()
    const res = await add(actorB, B, { email: staff.email })
    expect(res.status).toBe(200)
    const member: any = await User.findOne({ identityId: staff.identity._id, orgId: B._id }).lean().exec()
    expect(String(member.roleId)).toBe(await builtinRoleIdOf(B._id, 'member'))
  })
})

describe('anyone else gets one answer, and nothing is written', () => {
  it('no account, a stranger, and a co-worker whose shared membership is switched off: the same status and body', async () => {
    const { A, B, actorB } = await shops()
    const C = await org('elsewhere')
    const stranger = await person('stranger', [{ org: C, role: 'member' }])
    const former = await person('former', [{ org: A, role: 'member', active: false }])
    const before = await membershipsIn(B)

    const answers = []
    for (const email of [`nobody-${++seq}@add.test`, stranger.email, former.email]) {
      answers.push(await add(actorB, B, { email, roleId: await builtinRoleIdOf(B._id, 'member') }))
    }
    expect(answers[0].status).toBe(422)
    expect(answers[0].body.code).toBe('invite_instead')
    expect(answers[1]).toEqual(answers[0])
    expect(answers[2]).toEqual(answers[0])
    expect(await membershipsIn(B)).toBe(before)
  })

  it('a person the actor shares only an org where the ACTOR is switched off is a stranger too', async () => {
    const A = await org('shop-a')
    const B = await org('shop-b')
    const actor = await person('owner', [{ org: A, active: false }, { org: B }])
    const staff = await person('staff', [{ org: A, role: 'member' }])
    const res = await add(await sessionIn(actor.email, B), B, { email: staff.email })
    expect([res.status, res.body.code]).toEqual([422, 'invite_instead'])
    expect(await User.exists({ identityId: staff.identity._id, orgId: B._id }).exec()).toBeNull()
  })
})

describe('what is refused', () => {
  it('already an active member: 409 already_member', async () => {
    const { A, B, actorB } = await shops()
    const both = await person('both', [{ org: A, role: 'member' }, { org: B, role: 'member' }])
    const res = await add(actorB, B, { email: both.email })
    expect([res.status, res.body.code]).toEqual([409, 'already_member'])
    expect(await User.countDocuments({ identityId: both.identity._id, orgId: B._id }).exec()).toBe(1)
  })

  it('a role beyond the actor\'s reach, before anything is read about the person', async () => {
    const { B, staff } = await shops()
    // An inviter: may invite, holds nothing else.
    const inviterRole: any = await Role.create({ orgId: B._id, name: 'Inviter', caps: ['invites.manage'], isBuiltin: false, edited: true, version: 1 } as any)
    const A2 = await org('shop-a2')
    const inviter = await person('inviter', [{ org: A2 }, { org: B, role: 'member' }])
    await User.updateOne({ _id: inviter.members[B.id]._id }, { $set: { roleId: inviterRole._id } }).exec()
    forgetMember(inviter.members[B.id]._id)
    forgetRole(inviterRole._id)
    const token = await sessionIn(inviter.email, B)

    const admin = await add(token, B, { email: staff.email, roleId: await builtinRoleIdOf(B._id, 'admin') })
    expect([admin.status, admin.body.code]).toEqual([403, 'administrator_only'])
    const accountant = await add(token, B, { email: staff.email, roleId: await builtinRoleIdOf(B._id, 'accountant') })
    expect([accountant.status, accountant.body.code]).toEqual([403, 'beyond_your_role'])
    // The same refusal for a stranger's address: the role is decided before the person is looked up.
    const nobody = await add(token, B, { email: `nobody-${++seq}@add.test`, roleId: await builtinRoleIdOf(B._id, 'accountant') })
    expect([nobody.status, nobody.body.code]).toEqual([403, 'beyond_your_role'])
    expect(await User.exists({ identityId: staff.identity._id, orgId: B._id }).exec()).toBeNull()
  })

  it('a caller without invites.manage: 403, nothing written', async () => {
    const { A, B, staff } = await shops()
    const clerk = await person('clerk', [{ org: A, role: 'member' }, { org: B, role: 'member' }])
    const res = await add(await sessionIn(clerk.email, B), B, { email: staff.email })
    expect(res.status).toBe(403)
    expect(await User.exists({ identityId: staff.identity._id, orgId: B._id }).exec()).toBeNull()
  })

  it('an address that is not one: 422 invalid_email, as an invitation', async () => {
    const { B, actorB } = await shops()
    const res = await add(actorB, B, { email: 'not an address' })
    expect([res.status, res.body.code]).toEqual([422, 'invalid_email'])
  })

  it('an org whose home is another server: 409 org_home_elsewhere, by the route and by the service', async () => {
    const { B, actor, staff, actorB } = await shops()
    await OrgHome.create({ orgId: B._id, epoch: 1, state: 'active', home: 'node-shop-1' })
    await Org.updateOne({ _id: B._id }, { $set: { homeEpochHighWater: 1 } }).exec()
    forgetAllHomes()
    expect(await isHomeHere(B._id)).toBe(false)
    try {
      const res = await add(actorB, B, { email: staff.email })
      expect([res.status, res.body.code]).toEqual([409, 'org_home_elsewhere'])
      const err = await captureRejection(addExistingMember({ id: String(actor.members[B.id]._id), iid: String(actor.identity._id) } as any, B.id, { email: staff.email }))
      expect(err?.code).toBe('org_home_elsewhere')
      expect(await User.exists({ identityId: staff.identity._id, orgId: B._id }).exec()).toBeNull()
    } finally {
      await OrgHome.deleteMany({ orgId: B._id }).exec()
      await Org.updateOne({ _id: B._id }, { $unset: { homeEpochHighWater: 1 } }).exec()
      forgetAllHomes()
    }
  })
})

describe('a membership that was switched off', () => {
  it('is switched on again with the chosen role and a history entry, never a second membership', async () => {
    const { A, B, actor, staff, actorB } = await shops()
    const old = await createTestUser(B._id, {
      email: staff.email, identityId: staff.identity._id, isActive: false, deactivatedAt: new Date(), role: 'member', username: `staffb${seq}`,
    } as any)
    const historyBefore = ((await User.findById(old._id).lean().exec()) as any).roleHistory?.length ?? 0
    const accountant = await builtinRoleIdOf(B._id, 'accountant')

    const res = await add(actorB, B, { email: staff.email, roleId: accountant })
    expect(res.status).toBe(200)
    expect(res.body.reactivated).toBe(true)
    expect(res.body.user._id).toBe(String(old._id))
    expect(await User.countDocuments({ identityId: staff.identity._id, orgId: B._id }).exec()).toBe(1)
    const member: any = await User.findById(old._id).lean().exec()
    expect(member.isActive).toBe(true)
    expect(member.deactivatedAt ?? null).toBeNull()
    expect(String(member.roleId)).toBe(accountant)
    expect(member.roleHistory).toHaveLength(historyBefore + 1)
    expect(String(member.roleHistory.at(-1).roleId)).toBe(accountant)
    expect(String(member.roleHistory.at(-1).assignedBy)).toBe(String(actor.members[B.id]._id))
    const entry: any = await AuditLog.findOne({ orgId: B._id, entityId: old._id, action: 'update', 'changes.field': 'isActive' }).lean().exec()
    expect(String(entry?.userId)).toBe(String(actor.members[B.id]._id))

    const switched = await call('POST', '/auth/switch', { token: await sessionIn(staff.email, A), body: { orgId: B.id } })
    expect(switched.status).toBe(200)
  })
})

describe('the seat limit, as an accepted invitation applies it', () => {
  it('an org past its plan\'s maxUsers still takes an accepted invitation, and so takes an added person (no limit is applied on either path today)', async () => {
    const A = await org('shop-a')
    const B = await org('shop-b', { subscription: { plan: 'free', maxUsers: 1 } })
    const actor = await person('owner', [{ org: A }, { org: B }])
    const staff = await person('staff', [{ org: A, role: 'member' }])
    // The invitation path first: a person with their own password accepts into the full org.
    const invitee = await person('invitee', [{ org: A, role: 'member' }])
    // #1411 (mend 3): a proven address, else the acceptance first mails a code to it (`address-confirmation.flow.test.ts`).
    await Identity.updateOne({ _id: invitee.identity._id }, { $set: { passwordSetBy: 'self', emailVerified: true } }).exec()
    const invite = await inviteDao.createInvite({ orgId: B.id, inviterId: String(actor.members[B.id]._id), targetEmail: invitee.email, assignRoleId: await builtinRoleIdOf(B._id, 'member') })
    const accepted = await call('POST', `/invite/${invite.code}/accept`, { token: await sessionIn(invitee.email, A) })
    expect(accepted.status).toBe(200)

    const res = await add(await sessionIn(actor.email, B), B, { email: staff.email })
    expect(res.status).toBe(200)
    expect(await User.countDocuments({ orgId: B._id, isActive: true }).exec()).toBe(3)
  })
})

describe('on a server linked to lgrai.app', () => {
  const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile }
  let tmp = ''
  afterEach(async () => {
    Object.assign(config.node, { role: saved.role, id: saved.id })
    Object.assign(config.outbox, { tokenFile: saved.tokenFile })
    await OrgHome.deleteMany({}).exec()
    forgetAllHomes()
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = ''
  })

  it('refuses as its Add user does (409 invite_only, with the cloud\'s address): people reach it through lgrai.app', async () => {
    const { B, staff, actorB } = await shops()
    Object.assign(config.node, { role: 'master', id: 'master-abcdefghijklmnop' })
    await homeNewOrg(B.id)
    tmp = mkdtempSync(join(tmpdir(), 'lgr-add-linked-'))
    const file = join(tmp, 'node-token.json')
    writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'expired', expiresAt: 0 }))
    Object.assign(config.outbox, { tokenFile: file })

    const res = await add(actorB, B, { email: staff.email })
    expect([res.status, res.body.code, res.body.manageOn]).toEqual([409, 'invite_only', 'https://lgrai.test'])
    expect(await User.exists({ identityId: staff.identity._id, orgId: B._id }).exec()).toBeNull()
  })
})
