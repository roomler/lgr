import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection, expectRejection } from '../helpers/capture-rejection'
import { AuditLog, Identity, Outbox, Role, User } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { applyMemberJoins } from 'services/biz/identity/member-join-take.service'
import type { MemberJoinItem } from 'services/biz/identity/member-join.service'

/**
 * FR-20.42 (B29, the server's half): a linked server takes a join the cloud lists (message 3). It makes
 * the person, then the membership, in one transaction, or neither; a join it already took is present
 * and only gets its starting role if it has none; a refusal and a wait write nothing.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE_ID = 'master-abcdefghijklmnop'
const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile }
let tmp = ''

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  Object.assign(config.node, { role: saved.role, id: saved.id })
  Object.assign(config.outbox, { tokenFile: saved.tokenFile })
  forgetAllHomes()
  await clearCollections()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
})

const hex = () => new mongoose.Types.ObjectId().toHexString()

/** The supervisor's token file, its token current. */
function tokenFile(): string {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'lgr-joins-'))
  const file = join(tmp, 'node-token.json')
  writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 60 * 86_400 }))
  return file
}

type Side = 'linked' | 'master' | 'cloud'

/** An org whose administrator is a person, living on a server of that side. */
async function anOrg(side: Side = 'linked') {
  const org = await createTestOrg({ slug: `shop-${randomBytes(3).toString('hex')}` } as any)
  const person: any = await Identity.create({ email: `ana-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop', isActive: true })
  const admin: any = await createTestUser(org._id, { role: 'admin', identityId: person._id, email: person.email } as any)
  if (side !== 'cloud') {
    Object.assign(config.node, { role: 'master', id: NODE_ID })
    await homeNewOrg(String(org._id))
    Object.assign(config.outbox, { tokenFile: side === 'linked' ? tokenFile() : '' })
  }
  const memberRole = await builtinRoleIdOf(org._id, 'member')
  return { org, orgId: String(org._id), person, admin, memberRole }
}
type Org = Awaited<ReturnType<typeof anOrg>>

/** A join as route 3 lists it. */
function aJoin(s: Org, over: Partial<MemberJoinItem> & { email?: string } = {}): MemberJoinItem {
  const { email, ...rest } = over
  return {
    joinId: hex(),
    orgId: s.orgId,
    userId: hex(),
    person: { iid: hex(), email: email ?? `newbie-${randomBytes(3).toString('hex')}@home.test`, firstName: 'Nina', lastName: 'New', tv: 2, active: true },
    assignRoleId: s.memberRole,
    inviterUserId: String(s.admin._id),
    acceptedAt: new Date(),
    ...rest,
  }
}

/** This server's invite item of a proposal. */
async function anItem(s: Org, id: string, over: Record<string, unknown> = {}) {
  await Outbox.create({
    _id: id, orgId: s.org._id, kind: 'invite', state: 'sent', nextAt: new Date(), attempts: 1,
    payload: { proposalId: id, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: 'x@home.test', assignRoleId: s.memberRole },
    ...over,
  })
}

/** Everything a join may write, as it stands. */
async function everything() {
  const plain = (rows: any[]) => JSON.stringify(rows.map(r => ({ ...r, updatedAt: undefined })))
  return {
    people: plain(await Identity.find().sort({ _id: 1 }).lean().exec()),
    members: plain(await User.find().sort({ _id: 1 }).lean().exec()),
    items: plain(await Outbox.find().sort({ _id: 1 }).lean().exec()),
    roles: plain(await Role.find().sort({ _id: 1 }).lean().exec()),
    audit: await AuditLog.countDocuments().exec(),
  }
}

/** The audit trail is written after the answer: wait for an entry. It keeps an id as an ObjectId. */
async function auditOf(entityId: string): Promise<any> {
  for (let n = 0; n < 50; n++) {
    const row = await AuditLog.findOne({ entityId: new mongoose.Types.ObjectId(entityId) }).lean().exec()
    if (row) return row
    await Bun.sleep(20)
  }
  return null
}

describe('a TAKE makes the person, then the membership', () => {
  it('writes both rows: the person as the cloud names them, the membership with its own id, user name, operator code and role', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    const [out] = await applyMemberJoins([j])
    const person: any = await Identity.findById(j.person.iid).lean().exec()
    const member: any = await User.findById(j.userId).lean().exec()
    expect({ email: person?.email, firstName: person?.firstName, lastName: person?.lastName, tv: person?.tokenVersion, active: person?.isActive })
      .toEqual({ email: j.person.email, firstName: 'Nina', lastName: 'New', tv: 2, active: true })
    expect({
      orgId: String(member?.orgId), identityId: String(member?.identityId), email: member?.email, username: member?.username,
      active: member?.isActive, roleId: String(member?.roleId), history: member?.roleHistory?.map((h: any) => [String(h.roleId), String(h.assignedBy)]),
    }).toEqual({
      orgId: s.orgId, identityId: j.person.iid, email: j.person.email, username: j.person.email.split('@')[0],
      active: true, roleId: s.memberRole, history: [[s.memberRole, String(s.admin._id)]],
    })
    expect(member.operatorCode).toMatch(/^[0-9]{4}$/)
    expect(out).toEqual({ joinId: j.joinId, verdict: 'take', operatorCode: member.operatorCode })
    // What the existing path of a new member records, with the inviter's membership as the actor.
    const entry = await auditOf(j.userId)
    expect({ action: entry?.action, entityType: entry?.entityType, userId: String(entry?.userId), orgId: String(entry?.orgId) })
      .toEqual({ action: 'create', entityType: 'user', userId: String(s.admin._id), orgId: s.orgId })
  })

  it('takes a user name that is free in the organisation', async () => {
    const s = await anOrg()
    const tag = randomBytes(3).toString('hex')
    await createTestUser(s.org._id, { role: 'member', username: `nina${tag}` } as any)
    const j = aJoin(s, { email: `nina${tag}@home.test` })
    await applyMemberJoins([j])
    expect((await User.findById(j.userId).lean().exec() as any)?.username).toBe(`nina${tag}2`)
  })

  it('gives the role this server recorded on its item, over the message\'s', async () => {
    const s = await anOrg()
    const manager = await builtinRoleIdOf(s.org._id, 'manager')
    const j = aJoin(s)
    await anItem(s, j.userId, { payload: { proposalId: j.userId, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: j.person.email, assignRoleId: manager } })
    const [out] = await applyMemberJoins([j])
    expect(out.verdict).toBe('take')
    expect(String((await User.findById(j.userId).lean().exec() as any)?.roleId)).toBe(manager)
  })

  it('makes the membership without a role when the role is gone, or is not this organisation\'s, and says so', async () => {
    const s = await anOrg()
    // Another org's role, written raw: this server is no home of that org, and its write guard refuses the model.
    const foreignRole = new mongoose.Types.ObjectId()
    await Role.collection.insertOne({ _id: foreignRole, orgId: new mongoose.Types.ObjectId(), name: 'Member', isBuiltin: true, templateKey: 'member', caps: [] } as any)
    const gone = aJoin(s, { assignRoleId: hex() })
    const foreign = aJoin(s, { assignRoleId: foreignRole.toHexString() })
    const outs = await applyMemberJoins([gone, foreign])
    for (const [n, j] of [gone, foreign].entries()) {
      const member: any = await User.findById(j.userId).lean().exec()
      expect({ made: !!member, roleId: member?.roleId, history: member?.roleHistory ?? [] }).toEqual({ made: true, roleId: undefined, history: [] })
      expect(outs[n]).toEqual({ joinId: j.joinId, verdict: 'take', operatorCode: member.operatorCode, withoutRole: true })
    }
  })

  it('updates a person of the same id as the identity feed would, and makes the membership', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await Identity.create({ _id: j.person.iid, email: j.person.email, firstName: 'Old', lastName: 'Name', tokenVersion: 5, isActive: true })
    const [out] = await applyMemberJoins([j])
    const person: any = await Identity.findById(j.person.iid).lean().exec()
    // A token version only ever goes up here.
    expect({ first: person.firstName, last: person.lastName, tv: person.tokenVersion }).toEqual({ first: 'Nina', last: 'New', tv: 5 })
    expect(out.verdict).toBe('take')
    expect(String((await User.findById(j.userId).lean().exec() as any)?.identityId)).toBe(j.person.iid)
  })

  it('leaves no person when the second write fails (forced)', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    const before = await everything()
    // The second write fails after the first was made: the person is there inside the transaction, then gone.
    let personInside = false
    const spy = spyOn(User, 'create').mockImplementation((async (_docs: unknown, opts: any) => {
      personInside = !!(await Identity.findById(j.person.iid).session(opts?.session).lean().exec())
      throw new Error('the membership write fails')
    }) as any)
    let out: any
    let calls = 0
    try {
      ;[out] = await applyMemberJoins([j])
      calls = spy.mock.calls.length
    } finally {
      spy.mockRestore()
    }
    expect({ calls, personInside }).toEqual({ calls: 1, personInside: true })
    expect(out).toEqual({ joinId: j.joinId, verdict: 'wait', why: 'failed', detail: 'the membership write fails' })
    expect(await Identity.exists({ _id: j.person.iid }).exec()).toBeNull()
    const after = await everything()
    expect({ ...after, audit: 0 }).toEqual({ ...before, audit: 0 })
  })
})

describe('the same join twice', () => {
  it('is one person and one membership, in two rounds and in one', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    const [first] = await applyMemberJoins([j])
    const [again] = await applyMemberJoins([j])
    const both = await applyMemberJoins([j, j])
    expect(first.verdict).toBe('take')
    for (const out of [again, ...both]) expect(out).toEqual({ joinId: j.joinId, verdict: 'present', operatorCode: (first as any).operatorCode })
    expect(await Identity.countDocuments({ _id: j.person.iid }).exec()).toBe(1)
    expect(await User.countDocuments({ identityId: j.person.iid }).exec()).toBe(1)
  })

  it('present: the membership gets its starting role only when it has none, and nothing else changes', async () => {
    const s = await anOrg()
    const manager = await builtinRoleIdOf(s.org._id, 'manager')
    const j = aJoin(s, { assignRoleId: hex() })
    await applyMemberJoins([j])
    const roleless: any = await User.findById(j.userId).lean().exec()
    expect(roleless.roleId).toBeUndefined()

    const [given] = await applyMemberJoins([{ ...j, assignRoleId: s.memberRole }])
    const member: any = await User.findById(j.userId).lean().exec()
    expect(given).toEqual({ joinId: j.joinId, verdict: 'present', operatorCode: roleless.operatorCode })
    expect({ roleId: String(member.roleId), history: member.roleHistory.map((h: any) => String(h.roleId)) }).toEqual({ roleId: s.memberRole, history: [s.memberRole] })
    expect({ ...member, roleId: undefined, roleHistory: undefined, updatedAt: undefined }).toEqual({ ...roleless, roleId: undefined, roleHistory: undefined, updatedAt: undefined })

    await applyMemberJoins([{ ...j, assignRoleId: manager }])
    expect(String((await User.findById(j.userId).lean().exec() as any).roleId)).toBe(s.memberRole)
  })
})

describe('no write of any kind for a refusal or a wait', () => {
  const cases: Array<[string, (s: Org, j: MemberJoinItem) => Promise<void>, Record<string, unknown>]> = [
    ['a withdrawn item: refused', async (s, j) => anItem(s, j.userId, { state: 'withdrawn', withdrawnAt: new Date(), withdrawnBy: String(s.admin._id) }), { verdict: 'refuse', reason: 'withdrawn' }],
    ['the id is another person\'s: refused', async (s, j) => { await createTestUser(s.org._id, { _id: j.userId, role: 'member' } as any) }, { verdict: 'refuse', reason: 'member_id_taken' }],
    ['the person is a member already: refused', async (s, j) => {
      await Identity.create({ _id: j.person.iid, email: j.person.email, firstName: 'Nina', lastName: 'New', tokenVersion: 2, isActive: true })
      await createTestUser(s.org._id, { role: 'member', identityId: j.person.iid, email: j.person.email } as any)
    }, { verdict: 'refuse', reason: 'already_member' }],
    ['the address is held by another person: waits', async (_s, j) => {
      await Identity.create({ email: j.person.email, firstName: 'Shop', lastName: 'Made', isActive: true })
    }, { verdict: 'wait', why: 'address_untold' }],
    ['the org does not live here: waits', async (s) => {
      const { OrgHome } = await import('db/models')
      await OrgHome.updateOne({ orgId: s.org._id }, { $set: { state: 'moving' } }).exec()
      forgetAllHomes()
    }, { verdict: 'wait', why: 'not_home' }],
  ]
  for (const [name, arrange, verdict] of cases) {
    it(name, async () => {
      const s = await anOrg()
      const j = aJoin(s)
      await arrange(s, j)
      const before = await everything()
      const [out] = await applyMemberJoins([j])
      expect(out).toEqual({ joinId: j.joinId, ...verdict } as any)
      await Bun.sleep(50)
      expect(await everything()).toEqual(before)
    })
  }
})

describe('where the joins are taken', () => {
  for (const side of ['cloud', 'master'] as const) {
    it(`${side === 'cloud' ? 'the cloud' : 'a server that is not linked'} refuses to run it, and writes nothing`, async () => {
      const s = await anOrg(side)
      const j = aJoin(s)
      const before = await everything()
      expectRejection(await captureRejection(applyMemberJoins([j])), /linked server/)
      expect(await everything()).toEqual(before)
    })
  }
})
