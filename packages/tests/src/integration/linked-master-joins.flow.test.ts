import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection, expectRejection } from '../helpers/capture-rejection'
import { createApiApp } from '../../../api/src/api.js'
import { AuditLog, Identity, Invite, Outbox, Role, Sequence, User } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { sessionFor } from 'services/biz/auth.service'
import { acknowledgementOf, applyMemberJoins, forgetJoinRound, memberJoinsTick } from 'services/biz/identity/member-join-take.service'
import { ackProblem, type JoinAck, type MemberJoinItem } from 'services/biz/identity/member-join.service'
import { listInvitations, listedInvite, withdrawInvitation } from 'services/biz/relay/invite-items.service'
import { logger } from 'services/logger'

/**
 * FR-20.42 (B29, the server's half): a linked server takes a join the cloud lists (message 3). It makes
 * the person, then the membership, in one transaction, or neither; a join it already took is present
 * and only gets its starting role if it has none; a refusal and a wait write nothing.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE_ID = 'master-abcdefghijklmnop'
const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile }
const realFetch = globalThis.fetch
let tmp = ''

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  globalThis.fetch = realFetch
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

/**
 * This server's invite item of a proposal. Made a minute ago: before its join was accepted (`aJoin`, now), as an item
 * always is (#1412 mend 2: a join records `joined` only on an item made before its acceptance).
 */
async function anItem(s: Org, id: string, over: Record<string, unknown> = {}) {
  await Outbox.create({
    _id: id, orgId: s.org._id, kind: 'invite', state: 'sent', nextAt: new Date(), attempts: 1, createdAt: new Date(Date.now() - 60_000),
    payload: { proposalId: id, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: 'x@home.test', assignRoleId: s.memberRole },
    ...over,
  })
}

/** Everything a join may write, as it stands; `records: false` leaves out the items' records of their joins. */
async function everything(opts: { records?: false } = {}) {
  const plain = (rows: any[]) => JSON.stringify(rows.map(r => ({ ...r, updatedAt: undefined, ...(opts.records === false ? { join: undefined } : {}) })))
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

  it('writes no membership whose person it cannot read back: the person\'s write writes nothing (forced), and no membership, no record and no operator code is used', async () => {
    const s = await anOrg()
    await applyMemberJoins([aJoin(s)])
    const counter = async () => ((await Sequence.findOne({ orgId: s.org._id, prefix: 'OPERATOR', year: 0 }).lean().exec()) as any)?.lastNumber
    const before = await counter()
    const j = aJoin(s)
    await anItem(s, j.userId)
    const spy = spyOn(Identity, 'create').mockImplementation((async () => []) as any)
    let out: any
    let calls = 0
    try {
      ;[out] = await applyMemberJoins([j], T1)
      calls = spy.mock.calls.length
    } finally {
      spy.mockRestore()
    }
    expect({ calls, out }).toEqual({ calls: 1, out: { joinId: j.joinId, verdict: 'wait', why: 'failed', detail: 'the person cannot be read back' } })
    expect({ person: await Identity.exists({ _id: j.person.iid }).exec(), member: await User.exists({ _id: j.userId }).exec(), record: await recordOf(j.userId), counter: await counter() })
      .toEqual({ person: null, member: null, record: undefined, counter: before })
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
      const before = await everything({ records: false })
      const at = new Date()
      const [out] = await applyMemberJoins([j], at)
      expect(out).toEqual({ joinId: j.joinId, ...verdict } as any)
      await Bun.sleep(50)
      expect(await everything({ records: false })).toEqual(before)
      // Only the item's record of its join: here, the withdrawn item's (the other cases hold no item).
      expect(await recordOf(j.userId)).toEqual(name === 'a withdrawn item: refused' ? { outcome: 'refused', joinId: j.joinId, iid: j.person.iid, at, reason: 'withdrawn' } : undefined)
    })
  }
})

/** The record an item keeps of what became of its join. */
const recordOf = async (id: string) => ((await Outbox.findById(id).lean().exec()) as any)?.join
/** An item as the list shows it. */
const shown = async (id: string) => listedInvite(await Outbox.findById(id).lean().exec(), new Date()) as any
/** How many times the items were written while `run` ran. */
async function itemWrites(run: () => Promise<unknown>): Promise<number> {
  const spy = spyOn(Outbox, 'updateOne')
  try {
    await run()
    return spy.mock.calls.length
  } finally {
    spy.mockRestore()
  }
}
const T1 = new Date('2026-12-08T10:00:00.000Z')
const T2 = new Date('2026-12-08T10:00:30.000Z')
const T3 = new Date('2026-12-08T10:01:00.000Z')
/** An item whose own record of the role is a role this org does not have. */
const roleGone = (s: Org, id: string) => ({ payload: { proposalId: id, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: 'x@home.test', assignRoleId: hex() } })

describe('the item knows what became of its join', () => {
  it('a take records joined, when, in its own transaction; the list shows joined', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    const [out] = await applyMemberJoins([j], T1)
    expect(out.verdict).toBe('take')
    expect(await recordOf(j.userId)).toEqual({ outcome: 'joined', joinId: j.joinId, iid: j.person.iid, at: T1 })
    const row = await shown(j.userId)
    expect({ state: row.state, joinedAt: row.joinedAt, withoutRole: row.withoutRole }).toEqual({ state: 'joined', joinedAt: T1, withoutRole: undefined })
  })

  it('#1412 mend 2 (N2): a join accepted before its item was made takes nothing: the item is another invitation under the same id', async () => {
    const s = await anOrg()
    // The cloud listed it a while ago (another API process's round), and the item was made since: past the clocks' 5 minutes.
    const j = aJoin(s, { acceptedAt: new Date(Date.now() - 10 * 60_000) })
    await anItem(s, j.userId)
    const before = await everything()
    const [out] = await applyMemberJoins([j], T1)
    expect(out).toEqual({ joinId: j.joinId, verdict: 'wait', why: 'failed', detail: 'the invitation was made after this join was accepted' })
    expect(await everything()).toEqual(before)
    // Accepted after the item was made: taken.
    const later = { ...j, acceptedAt: new Date() }
    expect((await applyMemberJoins([later], T1))[0].verdict).toBe('take')
    expect(await recordOf(j.userId)).toMatchObject({ outcome: 'joined', joinId: j.joinId })
  })

  it('a membership made without a role: the record and the list say so', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId, roleGone(s, j.userId))
    await applyMemberJoins([j], T1)
    expect(await recordOf(j.userId)).toEqual({ outcome: 'joined', joinId: j.joinId, iid: j.person.iid, at: T1, withoutRole: true })
    expect(await shown(j.userId)).toMatchObject({ state: 'joined', joinedAt: T1, withoutRole: true })
  })

  it('says "without a role" only while the membership has none: the list reads the roles now, in one query for all its joined items, and the record stays', async () => {
    const s = await anOrg()
    const [a, b] = [aJoin(s), aJoin(s)]
    for (const j of [a, b]) await anItem(s, j.userId, roleGone(s, j.userId))
    await applyMemberJoins([a, b], T1)
    const page = async () => {
      const reads = spyOn(User, 'find')
      try {
        const answer: any = await listInvitations(s.orgId, {})
        return { rows: Object.fromEntries(answer.invites.map((r: any) => [String(r.id), r.withoutRole])), reads: reads.mock.calls.length }
      } finally {
        reads.mockRestore()
      }
    }
    const before = await page()
    expect(before.rows).toEqual({ [a.userId]: true, [b.userId]: true })
    await User.updateOne({ _id: a.userId }, { $set: { roleId: s.memberRole } }).exec()
    const after = await page()
    expect(after.rows).toEqual({ [a.userId]: undefined, [b.userId]: true })
    expect({ reads: [before.reads, after.reads], record: (await recordOf(a.userId))?.withoutRole }).toEqual({ reads: [1, 1], record: true })
  })

  it('the record and the membership exist together or not at all: the record\'s write fails (forced), and no person and no membership is left', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    const spy = spyOn(Outbox, 'updateOne').mockImplementation((() => { throw new Error('the record write fails') }) as any)
    let out: any
    try {
      ;[out] = await applyMemberJoins([j], T1)
    } finally {
      spy.mockRestore()
    }
    expect(out).toEqual({ joinId: j.joinId, verdict: 'wait', why: 'failed', detail: 'the record write fails' })
    expect({ person: await Identity.exists({ _id: j.person.iid }).exec(), member: await User.exists({ _id: j.userId }).exec(), record: await recordOf(j.userId) })
      .toEqual({ person: null, member: null, record: undefined })
  })

  it('the record and the membership exist together or not at all: the take fails after the record is written (forced), and no membership and no record is left', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    const real = Outbox.updateOne.bind(Outbox) as any
    const spy = spyOn(Outbox, 'updateOne').mockImplementation(((...args: any[]) => ({
      exec: async () => {
        await real(...args).exec()
        throw new Error('the take fails after the record is written')
      },
    })) as any)
    let out: any
    let calls = 0
    try {
      ;[out] = await applyMemberJoins([j], T1)
      calls = spy.mock.calls.length
    } finally {
      spy.mockRestore()
    }
    expect({ calls, out }).toEqual({ calls: 1, out: { joinId: j.joinId, verdict: 'wait', why: 'failed', detail: 'the take fails after the record is written' } })
    expect({ person: await Identity.exists({ _id: j.person.iid }).exec(), member: await User.exists({ _id: j.userId }).exec(), record: await recordOf(j.userId) })
      .toEqual({ person: null, member: null, record: undefined })
  })

  it('present: a missing record is written once, with the membership\'s time; it is not written again', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await applyMemberJoins([j], T1)
    // The item arrives after the take (a server that took the join before it recorded joins).
    await anItem(s, j.userId)
    const member: any = await User.findById(j.userId).lean().exec()
    const [out] = await applyMemberJoins([j], T2)
    expect(out.verdict).toBe('present')
    expect(await recordOf(j.userId)).toEqual({ outcome: 'joined', joinId: j.joinId, iid: j.person.iid, at: member.createdAt })
    expect(await itemWrites(() => applyMemberJoins([j], T3))).toBe(0)
  })

  it('refused: the reason and when; written once, never again in every round', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    await createTestUser(s.org._id, { _id: j.userId, role: 'member' } as any)
    await applyMemberJoins([j], T1)
    expect(await recordOf(j.userId)).toEqual({ outcome: 'refused', joinId: j.joinId, iid: j.person.iid, at: T1, reason: 'member_id_taken' })
    expect(await shown(j.userId)).toMatchObject({ state: 'join_refused', reason: 'member_id_taken' })
    expect(await itemWrites(() => applyMemberJoins([j], T2))).toBe(0)
    expect((await recordOf(j.userId)).at).toEqual(T1)
  })

  it('a withdrawn item stays withdrawn in the list, whatever its record says', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId, { state: 'withdrawn', withdrawnAt: T1, withdrawnBy: String(s.admin._id) })
    await applyMemberJoins([j], T2)
    expect((await recordOf(j.userId))?.reason).toBe('withdrawn')
    expect(await shown(j.userId)).toMatchObject({ state: 'withdrawn', withdrawnAt: T1 })
  })

  it('waiting: the reason and since when, for the two waits a person can end; the record changes with the reason and goes when the join is taken', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    const holder: any = await Identity.create({ email: j.person.email, firstName: 'Shop', lastName: 'Made', isActive: true })
    await applyMemberJoins([j], T1)
    expect(await recordOf(j.userId)).toEqual({ outcome: 'waiting', joinId: j.joinId, iid: j.person.iid, at: T1, reason: 'address_untold' })
    expect(await shown(j.userId)).toMatchObject({ state: 'join_waiting', reason: 'address_untold', waitingSince: T1 })
    expect(await itemWrites(() => applyMemberJoins([j], T2))).toBe(0)
    // The address moves from that person to a membership of the org: the reason changes, and since when.
    await Identity.updateOne({ _id: holder._id }, { $set: { email: `moved-${randomBytes(3).toString('hex')}@home.test` } }).exec()
    const legacy = await createTestUser(s.org._id, { role: 'member', email: j.person.email } as any)
    await applyMemberJoins([j], T2)
    expect(await recordOf(j.userId)).toEqual({ outcome: 'waiting', joinId: j.joinId, iid: j.person.iid, at: T2, reason: 'address_member' })
    // That address is changed: the join is taken, and the record says joined.
    await User.updateOne({ _id: legacy._id }, { $set: { email: `gone-${randomBytes(3).toString('hex')}@home.test` } }).exec()
    const [out] = await applyMemberJoins([j], T3)
    expect(out.verdict).toBe('take')
    expect(await recordOf(j.userId)).toEqual({ outcome: 'joined', joinId: j.joinId, iid: j.person.iid, at: T3 })
  })

  it('a wait nobody here can end is not recorded: the org does not live here', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    const { OrgHome } = await import('db/models')
    await OrgHome.updateOne({ orgId: s.org._id }, { $set: { state: 'moving' } }).exec()
    forgetAllHomes()
    const [out] = await applyMemberJoins([j], T1)
    expect(out).toEqual({ joinId: j.joinId, verdict: 'wait', why: 'not_home' })
    expect(await recordOf(j.userId)).toBeUndefined()
  })
})

describe('withdrawing an item whose join this server decided', () => {
  const by = (s: Org) => ({ id: String(s.admin._id), iid: String(s.person._id) })
  const noCloud = (calls: string[]) => (async (url: unknown) => { calls.push(String(url)); throw new Error('the cloud is not called') }) as unknown as typeof fetch

  it('joined: 409 already_accepted, and nothing changes', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    await applyMemberJoins([j], T1)
    const before = await Outbox.findById(j.userId).lean().exec()
    const calls: string[] = []
    const answer = await withdrawInvitation(s.orgId, j.userId, by(s), { now: T2, fetchImpl: noCloud(calls) })
    expect({ status: answer?.status, code: answer?.body.code, calls }).toEqual({ status: 409, code: 'already_accepted', calls: [] })
    expect(await Outbox.findById(j.userId).lean().exec()).toEqual(before)
  })

  it('waiting: withdrawn here without asking lgrai.app; the next round refuses the join as withdrawn, and the record says so', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    await Identity.create({ email: j.person.email, firstName: 'Shop', lastName: 'Made', isActive: true })
    await applyMemberJoins([j], T1)
    const calls: string[] = []
    const answer = await withdrawInvitation(s.orgId, j.userId, by(s), { now: T2, fetchImpl: noCloud(calls) })
    expect({ status: answer?.status, state: (answer?.body.invite as any)?.state, calls }).toEqual({ status: 200, state: 'withdrawn', calls: [] })
    const item: any = await Outbox.findById(j.userId).lean().exec()
    expect({ state: item.state, withdrawnAt: item.withdrawnAt, revoke: item.revoke }).toEqual({ state: 'withdrawn', withdrawnAt: T2, revoke: undefined })
    const [out] = await applyMemberJoins([j], T3)
    expect(out).toEqual({ joinId: j.joinId, verdict: 'refuse', reason: 'withdrawn' })
    expect(await recordOf(j.userId)).toEqual({ outcome: 'refused', joinId: j.joinId, iid: j.person.iid, at: T3, reason: 'withdrawn' })
    expect(await shown(j.userId)).toMatchObject({ state: 'withdrawn', withdrawnAt: T2 })
  })
})

describe('an address another membership of the organisation holds is a wait the decision knows', () => {
  const cases: Array<[string, (s: Org, j: MemberJoinItem) => Promise<void>]> = [
    ['a membership without a person', async (s, j) => { await createTestUser(s.org._id, { role: 'member', email: j.person.email } as any) }],
    ['another person\'s membership', async (s, j) => {
      const other: any = await Identity.create({ email: `olga-${randomBytes(3).toString('hex')}@home.test`, firstName: 'Olga', lastName: 'Other', isActive: true })
      await createTestUser(s.org._id, { role: 'member', identityId: other._id, email: j.person.email } as any)
    }],
  ]
  for (const [name, arrange] of cases) {
    it(`${name} has the joiner's address: the join waits, and no write of any kind is attempted`, async () => {
      const s = await anOrg()
      const j = aJoin(s)
      await arrange(s, j)
      const counters = async () => JSON.stringify(await Sequence.find().sort({ _id: 1 }).lean().exec())
      const before = { ...(await everything()), counters: await counters() }
      const spies = [spyOn(mongoose, 'startSession'), spyOn(Identity, 'create'), spyOn(User, 'create'), spyOn(Sequence, 'findOneAndUpdate')]
      let out: any
      let calls: number[] = []
      try {
        ;[out] = await applyMemberJoins([j])
        calls = spies.map(spy => spy.mock.calls.length)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
      expect(out).toEqual({ joinId: j.joinId, verdict: 'wait', why: 'address_member' })
      expect({ transactions: calls[0], people: calls[1], members: calls[2], operatorCodes: calls[3] }).toEqual({ transactions: 0, people: 0, members: 0, operatorCodes: 0 })
      await Bun.sleep(50)
      expect({ ...(await everything()), counters: await counters() }).toEqual(before)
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

// ── The round (property 3) ──────────────────────────────────────────────────────────────────

const LIST_URL = 'https://lgrai.test/api/node/v1/member-joins'
const ACK_URL = 'https://lgrai.test/api/node/v1/member-joins/ack'
const SECOND = 1_000

type Reply = { status: number; body?: unknown } | 'unreachable' | 'timeout'

/** The cloud as a stub, never a network: each route answers its replies in order and records what it was asked. */
function aCloud(replies: { list?: Reply[]; ack?: Reply[] }) {
  const calls: Array<{ method: string; url: string; auth: string | null; body?: any }> = []
  const queues = { list: [...(replies.list ?? [])], ack: [...(replies.ack ?? [])] }
  const fetchImpl = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input)
    calls.push({ method: init.method ?? 'GET', url, auth: new Headers(init.headers).get('authorization'), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
    const reply = url === LIST_URL ? queues.list.shift() : url === ACK_URL ? queues.ack.shift() : undefined
    if (!reply) throw new Error(`the stub has no answer for ${init.method ?? 'GET'} ${url}`)
    if (reply === 'unreachable') throw new TypeError('fetch failed')
    if (reply === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError')
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { calls, fetchImpl, route: () => calls.map(c => `${c.method} ${c.url}`) }
}

const listed = (...items: MemberJoinItem[]): Reply => ({ status: 200, body: { items } })
const codeOf = async (userId: string) => (await User.findById(userId, { operatorCode: 1 }).lean().exec() as any)?.operatorCode as string

/** How often `logger.<level>` was called with a message containing `text`. */
function said(spy: ReturnType<typeof spyOn>, text: string): number {
  return spy.mock.calls.filter(args => args.some(a => typeof a === 'string' && a.includes(text))).length
}

describe('the round asks, takes, and acknowledges in one call', () => {
  beforeEach(() => forgetJoinRound())

  it('decides the joins in the order given: joined with the operator code, present again, refused with its reason; a wait in no call', async () => {
    const s = await anOrg()
    const taken = aJoin(s)
    const present = aJoin(s)
    await applyMemberJoins([present])
    const withdrawn = aJoin(s)
    await anItem(s, withdrawn.userId, { state: 'withdrawn', withdrawnAt: new Date(), withdrawnBy: String(s.admin._id) })
    const held = aJoin(s)
    await Identity.create({ email: held.person.email, firstName: 'Shop', lastName: 'Made', isActive: true })
    const cloud = aCloud({ list: [listed(taken, present, withdrawn, held)], ack: [{ status: 200, body: { acked: 3 } }] })

    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
    expect(cloud.route()).toEqual([`GET ${LIST_URL}`, `POST ${ACK_URL}`])
    expect(cloud.calls.map(c => c.auth)).toEqual(['Bearer node-token', 'Bearer node-token'])
    const sent = cloud.calls[1].body
    expect(sent).toEqual({
      items: [
        { joinId: taken.joinId, outcome: 'joined', operatorCode: await codeOf(taken.userId) },
        { joinId: present.joinId, outcome: 'joined', operatorCode: await codeOf(present.userId) },
        { joinId: withdrawn.joinId, outcome: 'refused', reason: 'withdrawn' },
      ],
    })
    // The cloud's own check passes every item of the body as sent.
    expect(sent.items.map((i: JoinAck) => ackProblem(i))).toEqual([null, null, null])
    expect(await User.exists({ _id: held.userId }).exec()).toBeNull()
    expect(await User.exists({ _id: withdrawn.userId }).exec()).toBeNull()
  })

  it('works with the cloud of today (acked only) and reads a newer cloud\'s results: logged once per join and process, nothing changed here', async () => {
    const s = await anOrg()
    const collides = aJoin(s)
    const unknown = aJoin(s)
    const kept = aJoin(s)
    const results = [
      { joinId: collides.joinId, result: 'collision' },
      { joinId: unknown.joinId, result: 'unknown' },
      { joinId: kept.joinId, result: 'kept', state: 'ended' },
    ]
    const cloud = aCloud({
      list: [listed(collides, unknown, kept), listed(collides, unknown, kept)],
      ack: [{ status: 200, body: { acked: 0, results } }, { status: 200, body: { acked: 0, results } }],
    })
    const warn = spyOn(logger, 'warn')
    const info = spyOn(logger, 'info')
    try {
      expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
      expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
      expect({ collision: said(warn, 'answered collision'), unknown: said(warn, 'answered unknown'), kept: said(info, 'kept the join as ended') })
        .toEqual({ collision: 1, unknown: 1, kept: 1 })
    } finally {
      warn.mockRestore()
      info.mockRestore()
    }
    for (const j of [collides, unknown, kept]) expect(String((await User.findById(j.userId).lean().exec() as any)?.identityId)).toBe(j.person.iid)
    expect(cloud.calls[3].body.items.map((i: JoinAck) => i.outcome)).toEqual(['joined', 'joined', 'joined'])
  })

  it('says a join that waits, one it cannot read, and one whose take failed once per join and reason in a process, not in every round', async () => {
    const s = await anOrg()
    const waits = aJoin(s)
    await Identity.create({ email: waits.person.email, firstName: 'Shop', lastName: 'Made', isActive: true })
    const fails = aJoin(s)
    const unread = { ...aJoin(s), userId: 'not-an-id' }
    const cloud = aCloud({ list: [listed(waits, fails, unread), listed(waits, fails, unread)] })
    const create = spyOn(User, 'create').mockImplementation((async () => { throw new Error('the membership write fails') }) as any)
    const warn = spyOn(logger, 'warn')
    const info = spyOn(logger, 'info')
    const about = (joinId: string) => [...warn.mock.calls, ...info.mock.calls].filter(args => (args[0] as any)?.joinId === joinId).length
    try {
      expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('nothing')
      expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('nothing')
      expect({ waits: about(waits.joinId), fails: about(fails.joinId), unread: about(unread.joinId) }).toEqual({ waits: 1, fails: 1, unread: 1 })
    } finally {
      create.mockRestore()
      warn.mockRestore()
      info.mockRestore()
    }
    expect(cloud.route()).toEqual([`GET ${LIST_URL}`, `GET ${LIST_URL}`])
  })

  it('uses up no operator code for a take that fails (forced, three rounds): the take that succeeds gets the code that was next before them', async () => {
    const s = await anOrg()
    const [first] = await applyMemberJoins([aJoin(s)])
    const counter = async () => ((await Sequence.findOne({ orgId: s.org._id, prefix: 'OPERATOR', year: 0 }).lean().exec()) as any)?.lastNumber
    const before = await counter()
    const j = aJoin(s)
    const cloud = aCloud({ list: [listed(j), listed(j), listed(j), listed(j)], ack: [{ status: 200, body: { acked: 1 } }] })
    const create = spyOn(User, 'create').mockImplementation((async () => { throw new Error('the membership write fails') }) as any)
    try {
      for (let n = 0; n < 3; n++) expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('nothing')
    } finally {
      create.mockRestore()
    }
    const failed = { counter: await counter(), member: !!(await User.exists({ _id: j.userId }).exec()) }
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
    const next = String(Number((first as any).operatorCode) + 1).padStart(4, '0')
    expect({ ...failed, code: await codeOf(j.userId), acked: cloud.calls[4].body.items[0].operatorCode })
      .toEqual({ counter: before, member: false, code: next, acked: next })
  })

  it('leaves out an item the cloud would refuse, so that it refuses none of the others', () => {
    const good = hex()
    const also = hex()
    const acks = acknowledgementOf([
      { joinId: hex(), verdict: 'refuse', reason: 'nobody_knows' as any },
      { joinId: 'not-an-id', verdict: 'take', operatorCode: '0001' },
      { joinId: good, verdict: 'take', operatorCode: '12345' },
      { joinId: also, verdict: 'present', operatorCode: '0007' },
      { joinId: hex(), verdict: 'wait', why: 'not_home' },
    ])
    expect(acks).toEqual([{ joinId: good, outcome: 'joined' }, { joinId: also, outcome: 'joined', operatorCode: '0007' }])
    expect(acks.map(a => ackProblem(a))).toEqual([null, null])
  })

  it('an item withdrawn while its take runs (forced): no membership and no record, nothing acknowledged in that round; the next round refuses the join as withdrawn', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    const cloud = aCloud({ list: [listed(j), listed(j)], ack: [{ status: 200, body: { acked: 1 } }] })
    const real = User.create.bind(User) as any
    let withdrawn = 0
    const spy = spyOn(User, 'create').mockImplementation((async (docs: unknown, opts: unknown) => {
      // Withdrawn by a direct update, outside the take's transaction, after the round read the item.
      if (!withdrawn++) await Outbox.updateOne({ _id: j.userId }, { $set: { state: 'withdrawn' } }).exec()
      return real(docs, opts)
    }) as any)
    let first = ''
    try {
      first = await memberJoinsTick(new Date(), cloud.fetchImpl)
    } finally {
      spy.mockRestore()
    }
    expect({ first, withdrawn: withdrawn > 0, acks: cloud.calls.filter(c => c.url === ACK_URL).length, member: await User.exists({ _id: j.userId }).exec(), record: await recordOf(j.userId) })
      .toEqual({ first: 'nothing', withdrawn: true, acks: 0, member: null, record: undefined })
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
    expect(cloud.calls.filter(c => c.url === ACK_URL).map(c => c.body)).toEqual([{ items: [{ joinId: j.joinId, outcome: 'refused', reason: 'withdrawn' }] }])
    expect({ member: await User.exists({ _id: j.userId }).exec(), record: (await recordOf(j.userId))?.reason }).toEqual({ member: null, record: 'withdrawn' })
  })

  it('a lost acknowledgement: the next round finds the membership present and acknowledges it again', async () => {
    const s = await anOrg()
    const j = aJoin(s)
    const cloud = aCloud({ list: [listed(j), listed(j)], ack: ['unreachable', { status: 200, body: { acked: 1 } }] })
    const t0 = new Date()
    expect(await memberJoinsTick(t0, cloud.fetchImpl)).toBe('unacknowledged')
    expect(await memberJoinsTick(new Date(t0.getTime() + 61 * SECOND), cloud.fetchImpl)).toBe('acknowledged')
    const code = await codeOf(j.userId)
    expect(cloud.calls.filter(c => c.url === ACK_URL).map(c => c.body)).toEqual([
      { items: [{ joinId: j.joinId, outcome: 'joined', operatorCode: code }] },
      { items: [{ joinId: j.joinId, outcome: 'joined', operatorCode: code }] },
    ])
    expect(await User.countDocuments({ identityId: j.person.iid }).exec()).toBe(1)
  })
})

describe('a membership is acknowledged only beside its person', () => {
  beforeEach(() => forgetJoinRound())

  /** A join taken, then its person removed and the item's record with it: the membership is here without its person. */
  async function memberWithoutPerson() {
    const s = await anOrg()
    const j = aJoin(s)
    await anItem(s, j.userId)
    expect((await applyMemberJoins([j], T1)).map(o => o.verdict)).toEqual(['take'])
    await Identity.deleteOne({ _id: j.person.iid }).exec()
    await Outbox.updateOne({ _id: j.userId }, { $unset: { join: 1 } }).exec()
    return { j, code: await codeOf(j.userId) }
  }
  const acks = (cloud: ReturnType<typeof aCloud>) => cloud.calls.filter(c => c.url === ACK_URL).map(c => c.body)

  it('a membership here without its person: one round writes the person from the join\'s message, then records the join and acknowledges it', async () => {
    const { j, code } = await memberWithoutPerson()
    const cloud = aCloud({ list: [listed(j)], ack: [{ status: 200, body: { acked: 1 } }] })
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
    expect(await Identity.findById(j.person.iid, { _id: 0, email: 1, firstName: 1, lastName: 1 }).lean().exec())
      .toEqual({ email: j.person.email, firstName: j.person.firstName, lastName: j.person.lastName })
    expect(acks(cloud)).toEqual([{ items: [{ joinId: j.joinId, outcome: 'joined', operatorCode: code }] }])
    expect({ record: (await recordOf(j.userId))?.outcome, members: await User.countDocuments({ identityId: j.person.iid }).exec() })
      .toEqual({ record: 'joined', members: 1 })
  })

  it('the same with the person\'s write writing nothing (forced): the join waits as a failed take, unrecorded and unacknowledged; the next round writes the person and acknowledges it', async () => {
    const { j, code } = await memberWithoutPerson()
    const cloud = aCloud({ list: [listed(j), listed(j)], ack: [{ status: 200, body: { acked: 1 } }] })
    const create = spyOn(Identity, 'create').mockImplementation((async () => []) as any)
    const warn = spyOn(logger, 'warn')
    let first = ''
    let failed: unknown[] = []
    try {
      first = await memberJoinsTick(new Date(), cloud.fetchImpl)
      failed = (warn.mock.calls as any[][]).filter(args => args.some(a => typeof a === 'string' && a.includes('its take failed'))).map(args => args[0]?.err)
    } finally {
      create.mockRestore()
      warn.mockRestore()
    }
    expect({ first, failed, acks: acks(cloud), person: await Identity.exists({ _id: j.person.iid }).exec(), record: await recordOf(j.userId) })
      .toEqual({ first: 'nothing', failed: ['the person cannot be read back'], acks: [], person: null, record: undefined })
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
    expect(acks(cloud)).toEqual([{ items: [{ joinId: j.joinId, outcome: 'joined', operatorCode: code }] }])
    expect({ person: !!(await Identity.exists({ _id: j.person.iid }).exec()), record: (await recordOf(j.userId))?.outcome })
      .toEqual({ person: true, record: 'joined' })
  })
})

describe('the round when the cloud does not answer', () => {
  beforeEach(() => forgetJoinRound())

  const failures: Array<[string, Reply, string]> = [
    ['unreachable', 'unreachable', 'unreachable'],
    ['a timeout', 'timeout', 'unreachable'],
    ['a 5xx', { status: 503, body: { message: 'down' } }, 'unreachable'],
    ['401', { status: 401, body: { message: 'Unauthorized' } }, 'unreachable'],
    ['404: the cloud does not hand joins out yet', { status: 404, body: { message: 'NOT_FOUND' } }, 'cloud_too_old'],
  ]
  for (const [name, reply, outcome] of failures) {
    it(`${name}: everything stays as it is, and the round backs off a minute, then two`, async () => {
      const s = await anOrg()
      aJoin(s)
      const before = await everything()
      const cloud = aCloud({ list: [reply, reply, reply] })
      const t0 = Date.now()
      const at = (ms: number) => new Date(t0 + ms)
      expect(await memberJoinsTick(at(0), cloud.fetchImpl)).toBe(outcome as any)
      expect(await memberJoinsTick(at(30 * SECOND), cloud.fetchImpl)).toBe('not_due')
      expect(await memberJoinsTick(at(61 * SECOND), cloud.fetchImpl)).toBe(outcome as any)
      expect(await memberJoinsTick(at(150 * SECOND), cloud.fetchImpl)).toBe('not_due')
      expect(await memberJoinsTick(at(182 * SECOND), cloud.fetchImpl)).toBe(outcome as any)
      expect(cloud.route()).toEqual([`GET ${LIST_URL}`, `GET ${LIST_URL}`, `GET ${LIST_URL}`])
      expect(await everything()).toEqual(before)
    })
  }

  it('says the 404 once per process, in words that blame nobody', async () => {
    await anOrg()
    const cloud = aCloud({ list: [{ status: 404 }, { status: 404 }] })
    const info = spyOn(logger, 'info')
    try {
      await memberJoinsTick(new Date(), cloud.fetchImpl)
      await memberJoinsTick(new Date(Date.now() + 61 * SECOND), cloud.fetchImpl)
      expect(said(info, 'does not hand joins to servers yet')).toBe(1)
    } finally {
      info.mockRestore()
    }
  })

  it('409 clone_alarm: nothing is taken, said once', async () => {
    const s = await anOrg()
    aJoin(s)
    const before = await everything()
    const alarm: Reply = { status: 409, body: { code: 'clone_alarm', message: 'Another machine is connected as this server.' } }
    const cloud = aCloud({ list: [alarm, alarm] })
    const warn = spyOn(logger, 'warn')
    try {
      expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('clone_alarm')
      expect(await memberJoinsTick(new Date(Date.now() + 61 * SECOND), cloud.fetchImpl)).toBe('clone_alarm')
      expect(said(warn, 'clone alarm')).toBe(1)
    } finally {
      warn.mockRestore()
    }
    expect(await everything()).toEqual(before)
  })

  it('no server without a current node token calls anything; nor the cloud, nor a server that is not linked', async () => {
    const s = await anOrg()
    writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) - 60 }))
    const cloud = aCloud({ list: [listed(aJoin(s))] })
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('idle')
    Object.assign(config.outbox, { tokenFile: '' })
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('idle')
    Object.assign(config.node, { role: saved.role })
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('idle')
    expect(cloud.calls).toEqual([])
  })
})

describe('while the cloud is an older version', () => {
  beforeEach(() => forgetJoinRound())

  const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
  const bearer = async (member: any, person: any) => `Bearer ${await (await jwt()).sign({ ...(await sessionFor(member, person)), exp: Math.floor(Date.now() / 1000) + 3600 })}`

  it('both calls answer 404, and no person and no invitation was written', async () => {
    const s = await anOrg()
    const app = new Elysia().use(createApiApp())
    const counted = async () => ({ people: await Identity.countDocuments().exec(), members: await User.countDocuments().exec(), invitations: await Invite.countDocuments().exec() })
    const before = await counted()
    const calls: string[] = []
    const older = (async (input: unknown, init: RequestInit = {}) => {
      calls.push(`${init.method ?? 'GET'} ${String(input)}`)
      return new Response(JSON.stringify({ message: 'NOT_FOUND' }), { status: 404, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    globalThis.fetch = older
    const res = await app.handle(new Request(`http://localhost/api/org/${s.orgId}/invite`, {
      method: 'POST',
      headers: { authorization: await bearer(s.admin, s.person), 'content-type': 'application/json' },
      body: JSON.stringify({ targetEmail: 'newbie@home.test', assignRoleId: s.memberRole }),
    }))
    expect(res.status).toBe(202)
    expect(await memberJoinsTick(new Date(), older)).toBe('cloud_too_old')
    expect(calls).toEqual(['POST https://lgrai.test/api/node/v1/relay/invites', `GET ${LIST_URL}`])
    expect(await counted()).toEqual(before)
    const item: any = await Outbox.findOne({ kind: 'invite' }).lean().exec()
    expect({ state: item?.state, reason: String(item?.lastError).split(':')[0] }).toEqual({ state: 'queued', reason: 'cloud_too_old' })
  })
})
