import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { createHash, createHmac, randomBytes } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { AuditLog, AuthToken, Code, EmailLog, Identity, Invite, LocalCredential, MirrorState, OnpremCredential, Org, OrgHome, OrgMove, Outbox, RefreshToken, RelayReceipt, Role, ServerNode, User } from 'db/models'
import { mongoose } from 'db/connection'
import { inviteDao } from 'services/dao/invite.dao'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { revokeNodeForOrg } from 'services/biz/node/node.service'
import { sessionFor } from 'services/biz/auth.service'
import { BSON, chainHash } from 'services/biz/replication/pages'
import { applyPage } from 'services/biz/replication/apply'
import { JOIN_CLOCK_SKEW_MS, acknowledgementOf, applyMemberJoins, forgetJoinRound, memberJoinsTick } from 'services/biz/identity/member-join-take.service'
import { giveUp, outboxTick, revokeOne } from 'services/biz/relay/outbox-worker'
import { acceptNodeInvite, type MemberJoinItem } from 'services/biz/identity/member-join.service'
import { mailMemberConfirmation, redeemMemberConfirmation } from 'services/biz/identity/member-confirmation.service'
import { moveBackTick } from 'services/biz/move/move-back.service'
import { issueRefreshToken } from 'services/biz/identity/refresh-token.service'
import { identityClaims, identityStillValid } from 'services/biz/identity/session.service'
import { applyIdentityChanges } from 'services/biz/identity/identity-feed.service'
import { JOIN_WAIT_MS, applyAdminIdentityEdit, canOrgAdminManageCredentials, peopleSharedElsewhere } from 'services/biz/identity/identity.service'
import { JOIN_GONE_MS, acceptanceGone, memberItemFree, renewSpentItems, waitEnded } from 'services/biz/relay/invite-proposal.service'
import { getOrCreateUser, signInWithOAuth } from 'services/biz/oauth.service'
import { confirmJoinByInvite, requestPasswordReset, resetPassword } from 'services/biz/identity/account.service'
import { activatePerson } from 'services/biz/auth.service'
import { codeDao } from 'services/dao/code.dao'
import { logger } from 'services/logger'
import { buildBundle, readBundlePlain } from 'services/biz/backup/backup-bundle.service'
import { aLinkedServer, aSecondOrgOn } from './linked-server'

/**
 * FR-20.42 (B29, the cloud's half): a linked server proposes an invitation, and the cloud records it
 * and mails it, or refuses it with a code. The cloud checks the server, the organisation and the
 * inviter in a fixed order; a refusal is never 404, because 404 from these routes means "this cloud
 * does not have the route" (the server's version test).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const realFetch = globalThis.fetch
const saved = { key: config.email.sendgridApiKey, perHour: config.relay.mailPerHour, perDay: config.relay.mailPerDay }

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => {
  globalThis.fetch = realFetch
  ;(config.email as any).sendgridApiKey = saved.key
  ;(config.relay as any).mailPerHour = saved.perHour
  ;(config.relay as any).mailPerDay = saved.perDay
  forgetAllHomes()
  await clearCollections()
})

const oid = () => randomBytes(12).toString('hex')
const call = (app: any, method: string, path: string, token?: string, body?: unknown) => app.handle(new Request(`http://localhost${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
}))

type Server = Awaited<ReturnType<typeof aLinkedServer>>

/**
 * The person each membership the server holds names there (`heldMembership`): a member's proposal names it, as the
 * server's route does (`memberIid`), unless the test names one itself (`memberIid: undefined` names none).
 */
const personOfHeld = new Map<string, string>()
/** Route 1: what the server sends when an administrator invites. */
const proposal = (s: Server, extra: Record<string, unknown> = {}) => ({
  proposalId: oid(), orgId: s.orgId, inviterIid: String(s.ana._id), targetEmail: `newcomer-${randomBytes(3).toString('hex')}@mail.test`,
  roleLabel: 'Cashier', expiresInHours: 72,
  ...(extra.existingMember === true && !('memberIid' in extra) && personOfHeld.has(String(extra.proposalId)) ? { memberIid: personOfHeld.get(String(extra.proposalId)) } : {}),
  ...extra,
})
const propose = async (s: Server, body: Record<string, unknown>) => {
  const res = await call(s.app, 'POST', '/api/node/v1/relay/invites', s.nodeToken, body)
  return { status: res.status as number, body: await res.json().catch(() => null) as any }
}

/** SendGrid, faked: every request is kept, and answered `status`. */
function fakeSendGrid(status = 202) {
  ;(config.email as any).sendgridApiKey = 'SG.test'
  const sent: any[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith('https://api.sendgrid.com/')) {
      sent.push(JSON.parse(init.body))
      return new Response(status < 300 ? '' : 'provider down', { status })
    }
    return realFetch(url, init)
  }) as any
  return sent
}
const invitesOf = (orgId: string) => Invite.find({ orgId }).lean().exec() as Promise<any[]>

describe('the cloud: what it checks before it records a proposal, in order', () => {
  it('a server with a clone alarm is refused first, whatever else is wrong', async () => {
    const s = await aLinkedServer()
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    const r = await propose(s, proposal(s, { orgId: s.otherOrgId, targetEmail: 'not an address' }))
    expect([r.status, r.body?.code]).toEqual([409, 'clone_alarm'])
  })

  it('an organisation the server does not hold is refused next', async () => {
    const s = await aLinkedServer()
    const r = await propose(s, proposal(s, { orgId: s.otherOrgId, targetEmail: 'not an address', inviterIid: oid() }))
    expect([r.status, r.body?.code]).toEqual([403, 'org_not_on_node'])
  })

  it('then an organisation that does not live on the server now', async () => {
    const s = await aLinkedServer()
    await OrgHome.collection.deleteOne({ orgId: s.oid })
    forgetAllHomes()
    const r = await propose(s, proposal(s, { targetEmail: 'not an address', inviterIid: oid() }))
    expect([r.status, r.body?.code]).toEqual([409, 'not_home'])
  })

  it('then an address that is not one', async () => {
    const s = await aLinkedServer()
    const r = await propose(s, proposal(s, { targetEmail: 'not an address', inviterIid: oid() }))
    expect([r.status, r.body?.code]).toEqual([422, 'invalid_email'])
  })

  it('then an inviter who is not an active person with an active membership in that organisation', async () => {
    const s = await aLinkedServer()
    for (const inviterIid of [oid(), String(s.cleo._id), String(s.dora._id), String(s.stranger._id)]) {
      const r = await propose(s, proposal(s, { inviterIid }))
      expect([r.status, r.body?.code]).toEqual([403, 'inviter_unknown'])
    }
  })
})

describe('the cloud: a proposal it records', () => {
  it('is one row and one mail in the cloud\'s words, and the answer holds the id, the expiry, the mail and the link', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const roleId = oid()
    const body = proposal(s, { targetEmail: '  Newcomer@Mail.TEST ', roleLabel: 'Night Cashier', assignRoleId: roleId })
    const before = Date.now()
    const r = await propose(s, body)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body).sort()).toEqual(['expiresAt', 'inviteId', 'link', 'mail', 'state'])
    expect(r.body.state).toBe('recorded')
    expect(r.body.mail).toBe('sent')

    const rows = await invitesOf(s.orgId)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(r.body.inviteId).toBe(String(row._id))
    expect(r.body.link).toBe(`${config.email.appUrl}/invite/${row.code}`)
    expect(new Date(r.body.expiresAt).getTime()).toBe(new Date(row.expiresAt).getTime())
    expect(new Date(row.expiresAt).getTime() - before).toBeGreaterThanOrEqual(72 * 3600_000 - 5_000)
    expect(new Date(row.expiresAt).getTime() - before).toBeLessThanOrEqual(72 * 3600_000 + 60_000)
    expect(row).toMatchObject({
      origin: 'node', nodeId: s.nodeId, targetEmail: 'newcomer@mail.test', maxUses: 1, useCount: 0, status: 'active',
      roleLabel: 'Night Cashier', mailOutcome: 'sent',
    })
    expect(String(row.proposalId)).toBe(body.proposalId)
    expect(String(row.inviterIdentityId)).toBe(String(s.ana._id))
    // The inviter is the cloud's copy of the membership, never the server's word.
    expect(String(row.inviterId)).toBe(String(s.anaMember._id))
    expect(String(row.assignRoleId)).toBe(roleId)

    // The cloud's template: its org row's name, its person's name, its link. The role label is never mailed.
    expect(sent).toHaveLength(1)
    expect(sent[0].personalizations[0].to[0].email).toBe('newcomer@mail.test')
    expect(sent[0].subject).toBe('Ana Shop invited you to Shop Co on LGR')
    const html = sent[0].content[0].value
    expect(html).toContain(r.body.link)
    expect(html).not.toContain('Night Cashier')
  })

  it('says the mail did not go when it did not, and still gives the link', async () => {
    const s = await aLinkedServer()
    ;(config.email as any).sendgridApiKey = ''
    const r = await propose(s, proposal(s))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ state: 'recorded', mail: 'not_sent' })
    const [row] = await invitesOf(s.orgId)
    expect(r.body.link).toBe(`${config.email.appUrl}/invite/${row.code}`)
    expect(row.mailOutcome).toBe('not_sent')
  })

  it('takes a role label of letters of any script, digits and spaces, up to 120 characters, and nothing else', async () => {
    const s = await aLinkedServer()
    for (const roleLabel of ['Касиер 2', 'Verkäufer', 'x'.repeat(120)]) {
      expect((await propose(s, proposal(s, { roleLabel }))).status).toBe(200)
    }
    for (const roleLabel of ['<b>Admin</b>', 'Cashier!', 'x'.repeat(121), '']) {
      const r = await propose(s, proposal(s, { roleLabel }))
      expect(r.status).toBe(422)
    }
    expect(await invitesOf(s.orgId)).toHaveLength(3)
  })
})

describe('the cloud: the same proposal again', () => {
  it('answers what it answered first, with no second row and no second mail', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const body = proposal(s)
    const first = await propose(s, body)
    expect(first.status).toBe(200)
    const again = await propose(s, { ...body, targetEmail: body.targetEmail.toUpperCase(), roleLabel: 'Other Label' })
    expect(again).toEqual(first)
    expect(await invitesOf(s.orgId)).toHaveLength(1)
    expect(sent).toHaveLength(1)
  })

  it('two at once: one row and one mail, and the loser answers with the same invitation', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const body = proposal(s)
    const [a, b] = await Promise.all([propose(s, body), propose(s, body)])
    expect([a.status, b.status]).toEqual([200, 200])
    for (const k of ['state', 'inviteId', 'expiresAt', 'link']) expect(b.body[k]).toEqual(a.body[k])
    expect(await invitesOf(s.orgId)).toHaveLength(1)
    expect(sent).toHaveLength(1)
    // What lets only one in, however the two interleave.
    const indexes = await Invite.collection.indexes()
    expect(indexes.some((i: any) => i.unique && Object.keys(i.key).join() === 'proposalId')).toBe(true)
  })

  it('another address, organisation or server under the same id is a conflict, and the row stays as it was', async () => {
    const s = await aLinkedServer()
    const body = proposal(s)
    expect((await propose(s, body)).status).toBe(200)
    const secondOrg = await aSecondOrgOn(s)
    const other = await aLinkedServer()
    for (const [server, extra] of [
      [s, { targetEmail: 'someone-else@mail.test' }],
      [s, { orgId: secondOrg }],
      [other, { orgId: other.orgId, inviterIid: String(other.ana._id) }],
    ] as Array<[Server, Record<string, unknown>]>) {
      const r = await propose(server, { ...body, ...extra })
      expect([r.status, r.body?.code]).toEqual([409, 'proposal_conflict'])
    }
    const rows = await Invite.find({ proposalId: body.proposalId }).lean().exec() as any[]
    expect(rows).toHaveLength(1)
    expect([String(rows[0].orgId), rows[0].nodeId, rows[0].targetEmail]).toEqual([s.orgId, s.nodeId, body.targetEmail])
  })
})

describe('the cloud: the mail\'s outcome', () => {
  it('a stop between the row and the mail: the repeat says recorded, the mail not sent, and gives the link', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const body = proposal(s)
    // The cloud stops right after the insert, when it reads the org's name for the mail (the home
    // check before it reads the org's epoch only).
    const realFindById = Org.findById
    ;(Org as any).findById = function (this: any, id: unknown, projection: any, ...rest: unknown[]) {
      if (projection && 'name' in projection) throw new Error('the cloud stopped')
      return (realFindById as any).call(this, id, projection, ...rest)
    }
    try {
      expect((await propose(s, body)).status).toBe(500)
    } finally {
      ;(Org as any).findById = realFindById
    }
    const [row] = await invitesOf(s.orgId)
    expect(row.mailOutcome).toBeUndefined()

    const again = await propose(s, body)
    expect(again.status).toBe(200)
    expect(again.body).toEqual({
      state: 'recorded', inviteId: String(row._id), expiresAt: new Date(row.expiresAt).toISOString(), mail: 'not_sent',
      link: `${config.email.appUrl}/invite/${row.code}`,
    })
    // No mail on the repeat: the administrator passes the link on.
    expect(sent).toHaveLength(0)
    expect(await invitesOf(s.orgId)).toHaveLength(1)
  })
})

describe('the cloud: the server\'s mail budget, which invitations share with relayed mail', () => {
  const relayMail = (s: Server) => call(s.app, 'POST', '/api/node/v1/relay/mail', s.nodeToken, {
    outboxId: `mail-${oid()}`, orgId: s.orgId, to: 'customer@mail.test', subject: 'Your invoice', html: '<p>Hello</p>',
  })

  it('an invitation past the hour\'s budget is refused, and so is the relayed mail after it', async () => {
    const s = await aLinkedServer()
    fakeSendGrid()
    ;(config.relay as any).mailPerHour = 2
    const first = proposal(s)
    const answered = await propose(s, first)
    expect((await propose(s, proposal(s))).status).toBe(200)
    const third = proposal(s)
    const r = await propose(s, third)
    expect([r.status, r.body?.code, r.body?.retryAfterSecs]).toEqual([429, 'rate_limited', 3600])
    expect(await Invite.exists({ proposalId: third.proposalId })).toBeNull()
    // An earlier check still answers first.
    const unknown = await propose(s, proposal(s, { inviterIid: oid() }))
    expect([unknown.status, unknown.body?.code]).toEqual([403, 'inviter_unknown'])
    // A recorded proposal is still answered as it was first.
    expect(await propose(s, first)).toEqual(answered)
    // The two invitations spent the budget of relayed mail too.
    const mail = await relayMail(s)
    expect([mail.status, (await mail.json()).code]).toEqual([429, 'rate_limited'])
  })

  it('relayed mail spends the budget of invitations, by the day as well', async () => {
    const s = await aLinkedServer()
    fakeSendGrid()
    ;(config.relay as any).mailPerDay = 2
    expect((await relayMail(s)).status).toBe(200)
    expect((await relayMail(s)).status).toBe(200)
    const r = await propose(s, proposal(s))
    expect([r.status, r.body?.code, r.body?.retryAfterSecs]).toEqual([429, 'rate_limited', 6 * 3600])
    expect(await invitesOf(s.orgId)).toHaveLength(0)
  })
})

/**
 * FR-20.132 (#1674): the switch "Mail" of the Servers page governs a server's invitations too. Off, a newcomer's is
 * recorded and not mailed, and its link comes back for the administrator to hand over; a member's (B40), whose link
 * nobody is ever shown, is refused `relay_disabled`.
 */
describe('the cloud: an invitation of a server whose mail through lgrai.app is off', () => {
  const setMail = (s: Server, mail: boolean) => ServerNode.updateOne({ _id: s.nodeId }, { $set: { relays: [{ orgId: s.oid, mail }] } })
  const OFF = { state: 'recorded', mail: 'not_sent', mailReason: 'relay_disabled' }

  it('is recorded and not mailed, says why, and gives the link; switched on, the next one is mailed', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    await setMail(s, false)
    const r = await propose(s, proposal(s))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject(OFF)
    const [row] = await invitesOf(s.orgId)
    expect(r.body.link).toBe(`${config.email.appUrl}/invite/${row.code}`)
    expect([row.status, row.mailOutcome, sent.length]).toEqual(['active', 'relay_disabled', 0])

    await setMail(s, true)
    const on = await propose(s, proposal(s))
    expect([on.status, on.body.mail, 'mailReason' in on.body, sent.length]).toEqual([200, 'sent', false, 1])
  })

  it('never chosen, it follows the link level: off at Control, on at Full; another organisation\'s choice is its own', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const second = await aSecondOrgOn(s)
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { linkLevel: 'control', relays: [{ orgId: new mongoose.Types.ObjectId(second), mail: true }] } })
    expect((await propose(s, proposal(s))).body).toMatchObject(OFF)
    expect(sent).toHaveLength(0)
    expect((await propose(s, proposal(s, { orgId: second }))).body.mail).toBe('sent')
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { linkLevel: 'full' } })
    expect((await propose(s, proposal(s))).body.mail).toBe('sent')
    expect(sent).toHaveLength(2)
  })

  it('the same proposal again is answered as it was first, whichever way the switch went since, and never mailed late', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const mailed = proposal(s)
    const first = await propose(s, mailed)
    expect(first.body.mail).toBe('sent')
    await setMail(s, false)
    expect(await propose(s, mailed)).toEqual(first)
    const unmailed = proposal(s)
    const second = await propose(s, unmailed)
    expect(second.body).toMatchObject(OFF)
    await setMail(s, true)
    expect(await propose(s, unmailed)).toEqual(second)
    expect(await invitesOf(s.orgId)).toHaveLength(2)
    expect(sent).toHaveLength(1)
  })

  it('a member\'s is refused relay_disabled and records nothing; one recorded before the switch went off is answered as it was', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    const before = proposal(s, { proposalId: oid(), existingMember: true })
    const recorded = await propose(s, before)
    expect(recorded.body.mail).toBe('sent')
    await setMail(s, false)
    expect(await propose(s, before)).toEqual(recorded)
    const body = proposal(s, { proposalId: oid(), existingMember: true })
    const r = await propose(s, body)
    expect([r.status, r.body.code, 'link' in r.body]).toEqual([403, 'relay_disabled', false])
    expect(await Invite.exists({ proposalId: body.proposalId })).toBeNull()
    // It spent nothing: only the one mailed before counts.
    expect([await RelayReceipt.countDocuments({ nodeId: s.nodeId }), sent.length]).toEqual([1, 1])
    // An earlier check still answers first, and the same proposal goes once mail is on.
    expect((await propose(s, { ...body, targetEmail: s.ana.email })).body.code).toBe('already_member')
    await setMail(s, true)
    expect((await propose(s, body)).body.mail).toBe('sent')
  })

  it('counts against the server\'s budget all the same, by the hour and by the day', async () => {
    for (const [cap, wait] of [['mailPerHour', 3600], ['mailPerDay', 6 * 3600]] as const) {
      const s = await aLinkedServer()
      const sent = fakeSendGrid()
      await setMail(s, false)
      const was = (config.relay as any)[cap]
      ;(config.relay as any)[cap] = 2
      expect((await propose(s, proposal(s))).status).toBe(200)
      expect((await propose(s, proposal(s))).status).toBe(200)
      const r = await propose(s, proposal(s))
      ;(config.relay as any)[cap] = was
      expect({ cap, answer: [r.status, r.body?.code, r.body?.retryAfterSecs] }).toEqual({ cap, answer: [429, 'rate_limited', wait] })
      expect(await invitesOf(s.orgId)).toHaveLength(2)
      expect(sent).toHaveLength(0)
    }
  })
})

describe('the cloud: an address that is a member or invited already, and an id that is a membership', () => {
  it('an address that is a member there, in the cloud\'s copy, is already_member, even a member whose membership ended', async () => {
    const s = await aLinkedServer()
    for (const targetEmail of [s.ana.email.toUpperCase(), s.cleo.email]) {
      const r = await propose(s, proposal(s, { targetEmail }))
      expect([r.status, r.body?.code]).toEqual([409, 'already_member'])
    }
    // Before the id that is a membership already, and before the budget.
    ;(config.relay as any).mailPerHour = 0
    const r = await propose(s, proposal(s, { targetEmail: s.ana.email, proposalId: String(s.anaMember._id) }))
    expect([r.status, r.body?.code]).toEqual([409, 'already_member'])
    expect(await invitesOf(s.orgId)).toHaveLength(0)
  })

  it('an address with a live invitation of that organisation under another proposal is already_invited, with its id and expiry', async () => {
    const s = await aLinkedServer()
    const first = proposal(s, { targetEmail: 'twice@mail.test' })
    const recorded = await propose(s, first)
    expect(recorded.status).toBe(200)
    const r = await propose(s, proposal(s, { targetEmail: 'TWICE@mail.test' }))
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'already_invited', inviteId: recorded.body.inviteId, proposalId: first.proposalId, expiresAt: recorded.body.expiresAt })
    // Before the id that is a membership already.
    const taken = await propose(s, proposal(s, { targetEmail: 'twice@mail.test', proposalId: String(s.anaMember._id) }))
    expect(taken.body?.code).toBe('already_invited')

    // Not live any more: expired, or revoked. And another organisation's invitation is its own.
    await Invite.updateOne({ proposalId: first.proposalId }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    expect((await propose(s, proposal(s, { targetEmail: 'twice@mail.test' }))).status).toBe(200)
    await Invite.updateMany({ orgId: s.oid }, { $set: { status: 'revoked' } })
    expect((await propose(s, proposal(s, { targetEmail: 'twice@mail.test' }))).status).toBe(200)
    const secondOrg = await aSecondOrgOn(s)
    expect((await propose(s, proposal(s, { orgId: secondOrg, targetEmail: 'twice@mail.test' }))).status).toBe(200)
  })

  it('an id that is a membership already, in any organisation, is member_id_taken, before the budget', async () => {
    const s = await aLinkedServer()
    const other: any = await createTestUser((await createTestOrg())._id, {} as any)
    ;(config.relay as any).mailPerHour = 0
    for (const proposalId of [String(s.anaMember._id), String(other._id)]) {
      const r = await propose(s, proposal(s, { proposalId }))
      expect([r.status, r.body?.code]).toEqual([409, 'member_id_taken'])
    }
    expect(await invitesOf(s.orgId)).toHaveLength(0)
  })
})

describe('the cloud: tenancy, before anything of the organisation is read or written', () => {
  /** The org's own data, which a refused call must never read or write. */
  const ORG_DATA = ['invites', 'users', 'identities', 'relay_receipts', 'emaillogs']

  /** Route 1 refused with `status` and `code`, having read and written nothing of the org, and mailed nothing. */
  async function refusedCleanly(s: Server, sent: any[], status: number, code: string) {
    const ops: Array<{ coll: string; args: string }> = []
    mongoose.set('debug', (coll: string, _method: string, ...args: unknown[]) => { ops.push({ coll, args: JSON.stringify(args) }) })
    let r: any
    try {
      r = await propose(s, proposal(s))
    } finally {
      mongoose.set('debug', false)
    }
    expect([r.status, r.body?.code]).toEqual([status, code])
    expect(ops.filter(o => ORG_DATA.includes(o.coll)).map(o => o.coll)).toEqual([])
    // The org's own row is read only for its home's epoch, by the home check itself.
    expect(ops.filter(o => o.coll === 'orgs' && !o.args.includes('homeEpochHighWater'))).toEqual([])
    expect(await invitesOf(s.orgId)).toHaveLength(0)
    expect(await RelayReceipt.countDocuments({ nodeId: s.nodeId })).toBe(0)
    expect(sent).toHaveLength(0)
  }

  it('an organisation that lives on another server, or on the cloud, is not home', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: 'master-elsewhere00000000' } })
    forgetAllHomes()
    await refusedCleanly(s, sent, 409, 'not_home')
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: 'global' } })
    forgetAllHomes()
    await refusedCleanly(s, sent, 409, 'not_home')
    await OrgHome.collection.deleteOne({ orgId: s.oid })
    forgetAllHomes()
    await refusedCleanly(s, sent, 409, 'not_home')
  })

  it('an organisation on this server in any state but active is not home', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    for (const state of ['freezing', 'frozen', 'fenced', 'hold']) {
      await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state } })
      forgetAllHomes()
      await refusedCleanly(s, sent, 409, 'not_home')
    }
  })

  it('a server with a clone alarm, and a server whose registration was revoked', async () => {
    const s = await aLinkedServer()
    const sent = fakeSendGrid()
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    await refusedCleanly(s, sent, 409, 'clone_alarm')
    await ServerNode.updateOne({ _id: s.nodeId }, { $unset: { cloneAlarm: 1 } })
    await revokeNodeForOrg(s.orgId, s.nodeId, String(s.anaMember._id))
    await refusedCleanly(s, sent, 401, 'node_revoked')
  })
})

describe('the cloud: a server revokes an invitation it proposed', () => {
  const revoke = async (s: Server, body: Record<string, unknown>) => {
    const res = await call(s.app, 'POST', '/api/node/v1/relay/invites/revoke', s.nodeToken, body)
    return { status: res.status as number, body: await res.json().catch(() => null) as any }
  }
  const recordOne = async (s: Server) => {
    const body = proposal(s)
    expect((await propose(s, body)).status).toBe(200)
    return { body, row: (await Invite.findOne({ proposalId: body.proposalId }).lean().exec()) as any }
  }

  it('revokes it, and a revoked invitation admits nobody; a second revoke says the same', async () => {
    const s = await aLinkedServer()
    const { body, row } = await recordOne(s)
    const r = await revoke(s, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })
    expect([r.status, r.body]).toEqual([200, { state: 'revoked' }])
    expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('revoked')
    expect(await inviteDao.incrementUseCount(String(row._id))).toBeNull()
    expect(await revoke(s, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })).toEqual(r)
  })

  it('an accepted invitation is already_accepted, and stays as it was', async () => {
    const s = await aLinkedServer()
    const { body, row } = await recordOne(s)
    expect(await inviteDao.incrementUseCount(String(row._id))).not.toBeNull()
    const r = await revoke(s, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })
    expect([r.status, r.body?.code]).toEqual([409, 'already_accepted'])
    expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('exhausted')
  })

  it('finds it by its id and its organisation together, never by the server that proposed it', async () => {
    const s = await aLinkedServer()
    const { body, row } = await recordOne(s)
    const unknown = await revoke(s, { proposalId: oid(), orgId: s.orgId, byIid: String(s.ana._id) })
    expect([unknown.status, unknown.body?.code]).toEqual([409, 'unknown_proposal'])
    const secondOrg = await aSecondOrgOn(s)
    const elsewhere = await revoke(s, { proposalId: body.proposalId, orgId: secondOrg, byIid: String(s.ana._id) })
    expect([elsewhere.status, elsewhere.body?.code]).toEqual([409, 'unknown_proposal'])
    expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('active')

    // The org moved to another server: that server revokes what the first one proposed.
    const other = await aLinkedServer()
    await ServerNode.updateOne({ _id: other.nodeId }, { $addToSet: { orgIds: s.oid } })
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { home: other.nodeId, epoch: 2 } })
    forgetAllHomes()
    const moved = await revoke(other, { proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id) })
    expect([moved.status, moved.body]).toEqual([200, { state: 'revoked' }])
  })

  it('makes route 1\'s checks on the server, the organisation and the person, in the same order', async () => {
    const s = await aLinkedServer()
    const { body } = await recordOne(s)
    const as = (extra: Record<string, unknown>) => ({ proposalId: body.proposalId, orgId: s.orgId, byIid: String(s.ana._id), ...extra })
    for (const byIid of [oid(), String(s.cleo._id), String(s.dora._id), String(s.stranger._id)]) {
      const r = await revoke(s, as({ byIid }))
      expect([r.status, r.body?.code]).toEqual([403, 'inviter_unknown'])
    }
    await OrgHome.collection.updateOne({ orgId: s.oid }, { $set: { state: 'frozen' } })
    forgetAllHomes()
    const notHome = await revoke(s, as({ byIid: oid() }))
    expect([notHome.status, notHome.body?.code]).toEqual([409, 'not_home'])
    const notOnNode = await revoke(s, as({ orgId: s.otherOrgId, byIid: oid() }))
    expect([notOnNode.status, notOnNode.body?.code]).toEqual([403, 'org_not_on_node'])
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    const clone = await revoke(s, as({ orgId: s.otherOrgId }))
    expect([clone.status, clone.body?.code]).toEqual([409, 'clone_alarm'])
    expect((await Invite.findOne({ proposalId: body.proposalId }).lean().exec() as any).status).toBe('active')
  })
})

describe('old and new: what the cloud did before is what it does', () => {
  it('an invitation an administrator makes on the cloud is what it was, with none of a server\'s fields', async () => {
    const org = await createTestOrg({ name: 'Cloud Co' } as any)
    const admin: any = await createTestUser(org._id, { role: 'admin' } as any)
    const jwt = (new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
    const { sessionFor } = await import('services/biz/auth.service')
    const identity = admin.identityId ? await Identity.findById(admin.identityId).exec() : null
    const session = await jwt.sign({ ...(await sessionFor(admin, identity as any)), exp: Math.floor(Date.now() / 1000) + 3600 })
    const app = new Elysia().use(createApiApp())
    const res = await call(app, 'POST', `/api/org/${org._id}/invite`, session, { targetEmail: 'cloud-made@mail.test', expiresInHours: 24 })
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(Object.keys(out).sort()).toEqual(['email', 'invite', 'link'])
    const row: any = await Invite.findById(out.invite._id).lean().exec()
    for (const field of ['origin', 'nodeId', 'proposalId', 'inviterIdentityId', 'roleLabel', 'mailOutcome']) expect(row[field]).toBeUndefined()
    expect(row).toMatchObject({ targetEmail: 'cloud-made@mail.test', maxUses: 1, useCount: 0, status: 'active' })
    expect(String(row.inviterId)).toBe(String(admin._id))
  })

  it('a node route this cloud does not have answers 404, which is what a refusal of these routes never is', async () => {
    const s = await aLinkedServer()
    const res = await call(s.app, 'POST', '/api/node/v1/relay/invites/unknown', s.nodeToken, { proposalId: oid() })
    expect(res.status).toBe(404)
  })
})

describe('the cloud: an address whose join waits for the server', () => {
  it('is already_invited, past the expiry too, and is invited again once the join no longer waits', async () => {
    const s = await aLinkedServer()
    const first = proposal(s, { targetEmail: 'joined@mail.test' })
    const recorded = await propose(s, first)
    expect(recorded.status).toBe(200)
    // The acceptance (linked-join.flow): the use claimed and the join recorded. Its expiry passes while it waits.
    const join = { identityId: s.stranger._id, acceptedAt: new Date(), state: 'accepted' }
    await Invite.updateOne({ proposalId: first.proposalId }, { $set: { status: 'exhausted', useCount: 1, join, expiresAt: new Date(Date.now() - 1000) } })

    const r = await propose(s, proposal(s, { targetEmail: 'joined@mail.test' }))
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'already_invited', inviteId: recorded.body.inviteId, proposalId: first.proposalId })

    await Invite.updateOne({ proposalId: first.proposalId }, { $set: { 'join.state': 'ended' } })
    expect((await propose(s, proposal(s, { targetEmail: 'joined@mail.test' }))).status).toBe(200)
  })
})

// ── B40: a person made at the shop before B29 ───────────────────────────────────────────────────

/**
 * B40: a person a linked server made itself, before B29 turned "Add user" there into an invitation. The server
 * holds them and their membership; the cloud's copy of that membership names no person (its pages brought the
 * link, which the mirror never applied), and the cloud has no account for them. An invitation that names the
 * membership gives it the cloud's person, and no second membership is made, on either side.
 */
const SAVED = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile }
const PW = crypto.randomUUID()
let tmp = ''
afterEach(() => {
  Object.assign(config.node, { role: SAVED.role, id: SAVED.id })
  Object.assign(config.outbox, { tokenFile: SAVED.tokenFile })
  forgetJoinRound()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
})

const hex = () => new mongoose.Types.ObjectId().toHexString()
const asId = (id: unknown) => new mongoose.Types.ObjectId(String(id))

/** The supervisor's node token, current, naming the cloud the test answers for. */
function tokenFile(token = 'node-token'): string {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'lgr-b40-'))
  const file = join(tmp, 'node-token.json')
  writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token, expiresAt: Math.floor(Date.now() / 1000) + 60 * 86_400 }))
  return file
}
const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
const bearerOf = async (member: any, person: any) => (await jwt()).sign({ ...(await sessionFor(member, person)), exp: Math.floor(Date.now() / 1000) + 3600 }) as Promise<string>

/** A page from the org's server carrying these memberships, continuing the mirror's chain. */
async function sendPage(s: Server, docs: Record<string, unknown>[]) {
  const st: any = await MirrorState.findOne({ orgId: s.oid }).lean().exec()
  const fromSeq = st?.chainHash ? st.watermark : 0
  const page: any = {
    v: 1, orgId: s.oid, nodeId: s.nodeId, epoch: 1, instanceEpoch: 'instance-one', journalEpoch: 1,
    fromSeq, toSeq: fromSeq + docs.length, prevHash: st?.chainHash ?? '', builtAt: new Date(),
    rows: docs.map((doc, n) => ({ seq: fromSeq + n + 1, coll: 'users', id: doc._id, op: 'u', doc: new BSON.Binary(BSON.serialize(doc)) })),
  }
  page.chainHash = chainHash(page, page.rows)
  return applyPage(mongoose.connection.getClient() as any, mongoose.connection.db as any, page, { nodeId: s.nodeId }) as Promise<any>
}
const unsanctioned = async (s: Server) => ((await MirrorState.findOne({ orgId: s.oid }).lean().exec()) as any)?.alarms?.filter((a: any) => a.kind === 'membership_unsanctioned').length ?? 0
const copyOf = (id: unknown) => User.collection.findOne({ _id: asId(id) }) as Promise<any>

/** The membership the server made before B29, as its pages carry it: the home's fields, and its local person. */
const heldMembership = (s: Server, roleId: string, extra: Record<string, unknown> = {}) => {
  const held: Record<string, any> = {
    _id: new mongoose.Types.ObjectId(), orgId: s.oid, identityId: new mongoose.Types.ObjectId(), username: 'lena', roleId: asId(roleId),
    operatorCode: '0007', isActive: true, createdAt: new Date(), updatedAt: new Date(), ...extra,
  }
  if (held.identityId) personOfHeld.set(String(held._id), String(held.identityId))
  return held
}

/** A person the cloud knows, who signs in with `PW`. */
const aCloudPerson = (email = `joe-${randomBytes(3).toString('hex')}@mail.test`, firstName = 'Joe') =>
  Identity.create({ email, firstName, lastName: 'Cloud', password: Bun.password.hashSync(PW), passwordSetBy: 'self', isActive: true }) as Promise<any>

/** Route 1 for a membership the server holds, and the person who accepted it (the join, as linked-join.flow makes one). */
async function heldAndAccepted(s: Server, memberId: unknown, who: any, extra: Record<string, unknown> = {}) {
  const r = await propose(s, proposal(s, { proposalId: String(memberId), targetEmail: who.email, existingMember: true, ...extra }))
  expect(r.status).toBe(200)
  // As the confirmation records it (mend 4), which alone links the copy (mend 5, `apply.ts#linkHeld`).
  const join = { identityId: who._id, acceptedAt: new Date(), state: 'accepted', addressProvenAt: new Date() }
  await Invite.updateOne({ proposalId: String(memberId) }, { $set: { status: 'exhausted', useCount: 1, join } })
  return await Invite.findOne({ proposalId: String(memberId) }).lean().exec() as any
}
const ack = async (s: Server, items: unknown[]) => {
  const res = await call(s.app, 'POST', '/api/node/v1/member-joins/ack', s.nodeToken, { items })
  return { status: res.status as number, body: await res.json().catch(() => null) as any }
}

// ── Mend 4: the code mailed at the acceptance ───────────────────────────────────────────────────

/** SendGrid, faked beside another fetch (the cloud of `twoSides`, say): what it would have sent, answered `status`. */
function mailsBeside(other: typeof fetch = realFetch, status = 202) {
  ;(config.email as any).sendgridApiKey = 'SG.test'
  const sent: any[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith('https://api.sendgrid.com/')) {
      sent.push(JSON.parse(init.body))
      return new Response(status < 300 ? '' : 'provider down', { status })
    }
    return other(url, init)
  }) as any
  return sent
}
const mailedTo = (m: any): string => m?.personalizations?.[0]?.to?.[0]?.email ?? ''
/** The one-time code a confirmation mail carries (`ABCD-EFGH`), without its dash; '' when it carries none. */
const codeIn = (m: any): string => (JSON.stringify(m ?? {}).match(/\b([A-HJ-NP-Z2-9]{4})-([A-HJ-NP-Z2-9]{4})\b/) ?? []).slice(1).join('')
/** The confirmation mails sent to an address, newest last. */
const codesTo = (sent: any[], address: string) => sent.filter(m => mailedTo(m) === address && codeIn(m)).map(codeIn)
/**
 * #1411 mend 5: the person makes the account's password their own (`passwordSetBy: self`) WITHOUT proving the address:
 * a password change, never a reset. A proven address's password is no administrator's to set any more
 * (`credentials_are_theirs`), so the tests of an administrator's edit while a code is on its way start from this.
 */
async function ownPasswordUnproven(s: Server, email: string, given: string): Promise<void> {
  const first: any = await (await call(s.app, 'POST', '/api/auth/login', undefined, { username: email, password: given })).json()
  expect((await call(s.app, 'POST', '/api/auth/password', first.token, { currentPassword: given, newPassword: PW })).status).toBe(200)
  expect(await Identity.findOne({ email }).lean().exec()).toMatchObject({ passwordSetBy: 'self', emailVerified: false })
}
const signIn = async (s: Server, email: string, password = PW) =>
  ((await (await call(s.app, 'POST', '/api/auth/login', undefined, { username: email, password })).json()) as any).token as string
/** Accept an invitation by its code, as the session's person: the status, the refusal's code, and the body. */
async function acceptAs(s: Server, code: string, token: string) {
  const res = await call(s.app, 'POST', `/api/invite/${code}/accept`, token)
  const body: any = await res.json().catch(() => null)
  return { status: res.status as number, code: body?.code as string | undefined, body }
}
/** The new password a confirmation sets (mend 6: it takes the account over). */
const NEW_PW = `confirmed-${crypto.randomUUID()}`
/** Give back the code mailed at the acceptance, with the account's new password: the status and the refusal's code. */
async function confirmAs(s: Server, code: string, token: string, confirmation: string, newPassword = NEW_PW) {
  const res = await call(s.app, 'POST', `/api/invite/${code}/confirm`, token, { confirmation, newPassword })
  const body: any = await res.json().catch(() => null)
  lastConfirmBody = body
  return [res.status as number, body?.code as string | undefined] as const
}
/** The last confirmation's answer: its fresh token (mend 6), when it recorded the join. */
let lastConfirmBody: any = null
const listedJoins = async (s: Server) => ((await (await call(s.app, 'GET', '/api/node/v1/member-joins', s.nodeToken)).json()) as any).items as any[]

describe('B40, the cloud: an invitation that names a membership its server holds', () => {
  it('is recorded for a copy of that organisation naming no person, or for none at all, and says so on the row', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    expect((await copyOf(held._id)).identityId).toBeUndefined()
    const r = await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: 'lena@shop.test', existingMember: true }))
    expect([r.status, r.body?.state]).toEqual([200, 'recorded'])
    expect(await Invite.findOne({ proposalId: String(held._id) }).lean().exec()).toMatchObject({ existingMember: true, targetEmail: 'lena@shop.test' })
    // Mend 3 (c): its link goes only by mail to the member's address, never to the server, so never to the inviter.
    expect(r.body).not.toHaveProperty('link')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: 'lena@shop.test', existingMember: true }))).body).not.toHaveProperty('link')
    // At the Control link level the cloud has no copy of it.
    const none = await propose(s, proposal(s, { proposalId: oid(), existingMember: true }))
    expect(none.status).toBe(200)
    // A plain proposal is no such invitation, and gives its link as it always did.
    const plain = await propose(s, proposal(s))
    expect([plain.status, typeof plain.body?.link]).toEqual([200, 'string'])
    expect([await Invite.countDocuments({ orgId: s.oid }), await Invite.countDocuments({ orgId: s.oid, existingMember: true })]).toEqual([3, 2])
  })

  it('refuses a copy that names a person (already_member), another organisation\'s (member_id_taken), and any copy unnamed by the flag (member_id_taken)', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const other: any = await createTestUser((await createTestOrg())._id, { identityId: undefined } as any)
    await User.collection.updateOne({ _id: other._id }, { $unset: { identityId: 1 } })
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ proposalId: String(s.anaMember._id), existingMember: true }, 409, 'already_member'],
      [{ proposalId: String(other._id), existingMember: true }, 409, 'member_id_taken'],
      [{ proposalId: String(held._id) }, 409, 'member_id_taken'],
      [{ proposalId: String(held._id), existingMember: false }, 409, 'member_id_taken'],
    ]
    for (const [extra, status, code] of cases) {
      const r = await propose(s, proposal(s, extra))
      expect({ extra, answer: [r.status, r.body?.code] }).toEqual({ extra, answer: [status, code] })
    }
    expect(await invitesOf(s.orgId)).toHaveLength(0)
  })

  it('refuses one whose membership names a person it knows (member_person_known), whatever its copy says or with no copy, and records one it does not know', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    // The copy names no person (the mirror dropped the link), yet the server's membership names the Stranger, whom the
    // cloud knows: whoever holds the address invited would take the Stranger's membership.
    const cases: Array<[Record<string, unknown>, number, string | undefined]> = [
      [{ proposalId: String(held._id), memberIid: String(s.stranger._id) }, 409, 'member_person_known'],
      [{ proposalId: oid(), memberIid: String(s.ana._id) }, 409, 'member_person_known'],
      [{ proposalId: String(held._id), memberIid: String(held.identityId) }, 200, undefined],
    ]
    for (const [extra, status, code] of cases) {
      const r = await propose(s, proposal(s, { existingMember: true, ...extra }))
      expect({ extra, answer: [r.status, r.body?.code] }).toEqual({ extra, answer: [status, code] })
    }
    expect((await invitesOf(s.orgId)).map(i => String(i.proposalId))).toEqual([String(held._id)])
  })

  it('exempts from already_member only the named membership\'s own address, never another membership\'s', async () => {
    const s = await aLinkedServer()
    const memberRole = await builtinRoleIdOf(s.oid, 'member')
    const held = heldMembership(s, memberRole)
    const other = heldMembership(s, memberRole, { username: 'kim', operatorCode: '0009' })
    await sendPage(s, [held, other])
    // Real addresses on both copies, which differ: Lena's on the named one, Kim's on the other.
    await User.collection.updateOne({ _id: held._id }, { $set: { email: 'lena@shop.test' } })
    await User.collection.updateOne({ _id: other._id }, { $set: { email: 'kim@shop.test' } })
    const kim = await propose(s, proposal(s, { proposalId: String(held._id), existingMember: true, targetEmail: 'KIM@shop.test' }))
    expect([kim.status, kim.body?.code]).toEqual([409, 'already_member'])
    const lena = await propose(s, proposal(s, { proposalId: String(held._id), existingMember: true, targetEmail: 'lena@shop.test' }))
    expect([lena.status, lena.body?.state]).toEqual([200, 'recorded'])
    expect((await invitesOf(s.orgId)).map(i => i.targetEmail)).toEqual(['lena@shop.test'])
  })

  it('two proposals at once after it is spent, one of them whole after any one read of the other: both are answered with the new invitation', async () => {
    const s = await aLinkedServer()
    const role = await builtinRoleIdOf(s.oid, 'member')
    let reads = 0
    for (let after = 1; after === 1 || reads >= after - 1; after++) {
      expect(after).toBeLessThan(20)
      const held = heldMembership(s, role)
      await sendPage(s, [held])
      const id = String(held._id)
      const body = proposal(s, { proposalId: id, targetEmail: `twin${after}@shop.test`, existingMember: true })
      const spent = (await propose(s, body)).body.inviteId
      await Invite.updateOne({ proposalId: id }, { $set: { status: 'revoked' } })
      reads = 0
      let other: any
      const findOne = Invite.findOne
      ;(Invite as any).findOne = function (this: any, ...args: any[]) {
        const query = (findOne as any).apply(this, args)
        const exec = query.exec.bind(query)
        query.exec = async () => {
          const row = await exec()
          if (!other && ++reads === after) {
            other = 'under way'
            other = await propose(s, body)
          }
          return row
        }
        return query
      }
      let one: any
      try { one = await propose(s, body) } finally { (Invite as any).findOne = findOne }
      if (reads < after) break // it reads no more than that: every place was tried
      const live = await Invite.find({ proposalId: id }).lean().exec() as any[]
      expect({ after, live: live.length, new: String(live[0]?._id) !== spent, one: one.body?.inviteId, other: other.body?.inviteId })
        .toEqual({ after, live: 1, new: true, one: String(live[0]._id), other: String(live[0]._id) })
    }
    expect(reads).toBeGreaterThan(2)
  })

  it('takes a new proposal of the membership once its invitation is spent (join refused or ended, revoked, expired unused), never beside a live one', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const id = String(held._id)
    const body = proposal(s, { proposalId: id, targetEmail: 'lena@shop.test', existingMember: true })
    const live = async () => Invite.findOne({ proposalId: id }).lean().exec() as Promise<any>
    const first = await propose(s, body)
    expect(first.status).toBe(200)
    // Live (active, unexpired), then accepted with its join waiting: the same invitation again, never a second.
    expect((await propose(s, body)).body?.inviteId).toBe(first.body.inviteId)
    await Invite.updateOne({ proposalId: id }, { $set: { status: 'exhausted', useCount: 1, join: { identityId: asId(hex()), acceptedAt: new Date(), state: 'accepted' } } })
    expect((await propose(s, body)).body?.inviteId).toBe(first.body.inviteId)
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(1)
    // Each way one is spent: a new proposal takes the id, and the spent one keeps its record under `replacedProposalId`.
    const spends: Array<[string, Record<string, unknown>]> = [
      ['its join refused', { 'join.state': 'refused', 'join.reason': 'address_unproven' }],
      ['its join ended', { status: 'exhausted', useCount: 1, join: { identityId: asId(hex()), acceptedAt: new Date(), state: 'ended', reason: 'not_taken' } }],
      // #1412 mend 1 (F2): accepted and waited past its 30 days, which no route 3 has settled yet: settled first.
      ['its join waited its time, not settled yet', { status: 'exhausted', useCount: 1, join: { identityId: asId(hex()), acceptedAt: new Date(Date.now() - 31 * 86_400_000), state: 'accepted' } }],
      ['revoked', { status: 'revoked' }],
      ['expired unused', { expiresAt: new Date(Date.now() - 1000) }],
    ]
    let before = first.body.inviteId
    for (const [why, spend] of spends) {
      await Invite.updateOne({ proposalId: id }, { $set: spend })
      const again = await propose(s, body)
      expect({ why, answer: [again.status, again.body?.state, again.body?.inviteId === before] }).toEqual({ why, answer: [200, 'recorded', false] })
      expect(await Invite.findById(before).lean().exec()).toMatchObject({ replacedProposalId: asId(id) })
      expect((await Invite.findById(before).lean().exec() as any).proposalId).toBeUndefined()
      expect(String((await live())._id)).toBe(again.body.inviteId)
      before = again.body.inviteId
    }
    // The last is live: no second beside it, also when two arrive at once after it is spent.
    expect((await propose(s, body)).body?.inviteId).toBe(before)
    await Invite.updateOne({ proposalId: id }, { $set: { status: 'revoked' } })
    const both = await Promise.all([propose(s, body), propose(s, body)])
    expect(both.map(b => b.status)).toEqual([200, 200])
    expect(both[0].body.inviteId).toBe(both[1].body.inviteId)
    expect(await Invite.countDocuments({ orgId: s.oid, proposalId: asId(id) })).toBe(1)
    expect(await Invite.countDocuments({ orgId: s.oid, proposalId: asId(id), status: 'active' })).toBe(1)
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(7)
    // A plain proposal under a spent plain invitation's id is still a conflict: only a member's is replaced.
    const plainBody = proposal(s)
    expect((await propose(s, plainBody)).status).toBe(200)
    await Invite.updateOne({ proposalId: plainBody.proposalId }, { $set: { status: 'revoked' } })
    expect((await propose(s, plainBody)).body?.inviteId).toBe(String((await Invite.findOne({ proposalId: plainBody.proposalId }).lean().exec() as any)._id))
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(8)
  })

  it('records a member\'s join only with the code mailed to the invited address at the acceptance, and only that join is proven to the server', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson('lena-proof@shop.test', 'Lena')
    // An address the cloud once proved proves nothing now: the code is asked all the same.
    await Identity.updateOne({ _id: lena._id }, { $set: { emailVerified: true, emailVerifiedAt: new Date() } })
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const sent = mailsBeside()
    const token = await signIn(s, lena.email)
    const accepted = await acceptAs(s, row.code, token)
    expect([accepted.status, accepted.body?.joined, accepted.body?.org?.name]).toEqual([202, 'confirm', 'Shop Co'])
    // One mail, to the invited address, with the code; the code is in no answer.
    const [code] = codesTo(sent, lena.email)
    expect(codesTo(sent, lena.email)).toHaveLength(1)
    expect(JSON.stringify(accepted.body)).not.toContain(code)
    expect((await AuthToken.findOne({ purpose: 'member_confirmation' }).lean().exec() as any)).toMatchObject({ email: lena.email, identityId: lena._id, inviteId: row._id, proposalId: held._id, attempts: 0, usedAt: null })
    expect(JSON.stringify(await AuthToken.find().lean().exec())).not.toContain(code)
    // Nothing is recorded yet, and the server is given nothing.
    const unchanged = async () => {
      const now: any = await Invite.findById(row._id).lean().exec()
      expect([now.status, now.useCount, now.join]).toEqual(['active', 0, undefined])
      expect(await listedJoins(s)).toEqual([])
    }
    await unchanged()
    expect(await confirmAs(s, row.code, token, 'ABCD-EFGH')).toEqual([403, 'confirmation_wrong'])
    await unchanged()
    // The code, typed in lower case and with its dash: the join, with when the mailbox was proven.
    expect(await confirmAs(s, row.code, token, `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase())).toEqual([202, undefined])
    const joined: any = await Invite.findById(row._id).lean().exec()
    expect(joined.join).toMatchObject({ identityId: lena._id, state: 'accepted' })
    expect(joined.join.addressProvenAt).toBeInstanceOf(Date)
    expect((await listedJoins(s)).map(i => [i.userId, i.addressProven, typeof i.addressProvenAt])).toEqual([[String(held._id), true, 'string']])
    // Mend 6: the confirmation ended every session of the account, the confirming one too, which got a fresh one.
    const fresh = lastConfirmBody.token as string
    expect(typeof fresh).toBe('string')
    expect(await confirmAs(s, row.code, token, code)).toEqual([401, undefined])
    // Asked again: the same answer, and nothing written.
    expect(await confirmAs(s, row.code, fresh, code)).toEqual([202, undefined])
    // A member's join recorded without the code (as the last round's cloud did) is not proven, whatever the person's flag.
    await Invite.updateOne({ _id: row._id }, { $unset: { 'join.addressProvenAt': 1 } })
    expect((await listedJoins(s)).map(i => [i.addressProven, 'addressProvenAt' in i])).toEqual([[false, false]])
    // A plain invitation's join carries no such word.
    const plain = proposal(s)
    await propose(s, plain)
    const joe = await aCloudPerson()
    await Invite.updateOne({ proposalId: plain.proposalId }, { $set: { status: 'exhausted', useCount: 1, join: { identityId: joe._id, acceptedAt: new Date(), state: 'accepted' } } })
    expect((await listedJoins(s)).find(i => i.userId === plain.proposalId)).not.toHaveProperty('addressProven')
  })

  it('the code lasts 15 minutes, is used once, takes five tries, only the newest works, and a change of the address or of the invitation voids it', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const sent = mailsBeside()
    let token = await signIn(s, lena.email)
    const fresh = async () => {
      const a = await acceptAs(s, row.code, token)
      expect([a.status, a.body?.joined]).toEqual([202, 'confirm'])
      return codesTo(sent, lena.email).at(-1)!
    }
    const confirm = (code: string) => confirmAs(s, row.code, token, code)
    const unrecorded = async () => expect((await Invite.findById(row._id).lean().exec() as any).join).toBeUndefined()
    // A fresh start: no code, and none counted against the mail limit (mend 5: on the invitation).
    const anew = async () => {
      await AuthToken.deleteMany({})
      await Invite.updateOne({ _id: row._id }, { $unset: { confirmationsMailedAt: 1 } })
    }

    // Expired.
    let code = await fresh()
    await AuthToken.updateMany({ purpose: 'member_confirmation' }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    expect(await confirm(code)).toEqual([409, 'confirmation_spent'])
    await unrecorded()
    // Five tries: four wrong ones are wrong, the fifth ends it, and the right code after it is refused too.
    code = await fresh()
    for (let n = 0; n < 4; n++) expect(await confirm('ZZZZ-ZZZZ')).toEqual([403, 'confirmation_wrong'])
    expect(await confirm('ZZZZ-ZZZZ')).toEqual([429, 'confirmation_attempts'])
    expect(await confirm(code)).toEqual([429, 'confirmation_attempts'])
    await unrecorded()
    // Only the newest code works.
    await anew()
    const older = await fresh()
    const newer = await fresh()
    expect(older).not.toBe(newer)
    // The older is measured against the newest, and is not it.
    expect(await confirm(older)).toEqual([403, 'confirmation_wrong'])
    expect(await AuthToken.countDocuments({ purpose: 'member_confirmation', usedAt: null })).toBe(1)
    // The invitation changed: its server withdrew it, or a newer invitation of the membership took its id.
    await anew()
    code = await fresh()
    await Invite.updateOne({ _id: row._id }, { $set: { status: 'revoked' } })
    expect(await confirm(code)).toEqual([409, 'confirmation_spent'])
    await Invite.updateOne({ _id: row._id }, { $set: { status: 'active' } })
    code = await fresh()
    await Invite.updateOne({ _id: row._id }, { $unset: { proposalId: 1 }, $set: { replacedProposalId: held._id } })
    expect(await confirm(code)).toEqual([409, 'confirmation_spent'])
    await Invite.updateOne({ _id: row._id }, { $set: { proposalId: held._id }, $unset: { replacedProposalId: 1 } })
    await unrecorded()
    // The person's address changed and came back (an administrator's edit): the code mailed before is void.
    await anew()
    code = await fresh()
    const own = await createTestOrg()
    const lenaThere: any = await createTestUser(own._id, { identityId: lena._id, email: lena.email } as any)
    await applyAdminIdentityEdit(lenaThere, String(own._id), { email: 'lena-elsewhere@mail.test' })
    // The route writes the edited membership's own address (`user.controller`).
    await User.updateOne({ _id: lenaThere._id }, { $set: { email: 'lena-elsewhere@mail.test' } })
    await applyAdminIdentityEdit((await User.findById(lenaThere._id).exec())!, String(own._id), { email: lena.email })
    // #1411 (mend 4): a change of the address ends every session too; she signs in again.
    token = await signIn(s, lena.email)
    expect(await confirm(code)).toEqual([409, 'confirmation_spent'])
    await unrecorded()
    // Used once: once it went through, the same code takes nothing again.
    await anew()
    code = await fresh()
    expect(await confirm(code)).toEqual([202, undefined])
    // Mend 6: the confirmation ended the confirming session too; this browser goes on with the fresh one it was given.
    token = lastConfirmBody.token
    await Invite.updateOne({ _id: row._id }, { $set: { status: 'active', useCount: 0 }, $unset: { join: 1 } })
    expect(await confirm(code)).toEqual([409, 'confirmation_spent'])
    await unrecorded()
    // At most three mails in 15 minutes.
    await anew()
    for (let n = 0; n < 3; n++) await fresh()
    const fourth = await acceptAs(s, row.code, token)
    expect([fourth.status, fourth.code]).toEqual([429, 'confirmation_limit'])
    // A mail that did not go: the person is told, and its code is ended.
    await anew()
    mailsBeside(realFetch, 500)
    const lost = await acceptAs(s, row.code, token)
    expect([lost.status, lost.code]).toEqual([503, 'confirmation_not_sent'])
    expect(await AuthToken.countDocuments({ purpose: 'member_confirmation', usedAt: null })).toBe(0)
    await unrecorded()
  })

  it('never lists a member\'s invitation with its code: not to an administrator on the cloud, not to the person at its address, not in a backup', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const plain = proposal(s, { targetEmail: lena.email.replace('lena-', 'joe-') })
    expect((await propose(s, plain)).status).toBe(200)
    const member: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const other: any = await Invite.findOne({ proposalId: plain.proposalId }).lean().exec()
    // Review 3, F1: an administrator of the organisation's copy on the cloud lists its invitations.
    const res = await call(s.app, 'GET', `/api/org/${s.orgId}/invite`, await bearerOf(s.anaMember, s.ana))
    expect(res.status).toBe(200)
    const listed: any = await res.json()
    for (const list of [listed.invites, listed.items]) {
      expect(list.map((i: any) => [String(i._id), 'code' in i]).sort()).toEqual([[String(member._id), false], [String(other._id), true]].sort())
    }
    expect(JSON.stringify(listed)).not.toContain(member.code)
    // The person at its address is offered a plain invitation only: a member's is opened from its mail.
    const invitationsOf = async (email: string) => ((await (await call(s.app, 'GET', '/api/auth/orgs', await signIn(s, email))).json()) as any).invitations as any[]
    expect(await invitationsOf(lena.email)).toEqual([])
    await aCloudPerson(plain.targetEmail)
    // #1411 (mend 4): to a person whose address nothing proved, by its id: its code goes only by mail to the address.
    expect((await invitationsOf(plain.targetEmail)).map(i => [i.inviteId, i.code])).toEqual([[String(other._id), undefined]])
    // A backup of the organisation: the member's invitation keeps no code that admits anyone, nor (#1411 mend 3) any other.
    const dir = mkdtempSync(join(tmpdir(), 'lgr-b40-bundle-'))
    const savedDir = config.upload.dir
    try {
      config.upload.dir = dir
      const built = await buildBundle(s.orgId, { date: '2026-12-20' })
      const plainText = (await readBundlePlain(built.absolutePath)).toString('utf8')
      expect(plainText).not.toContain(member.code)
      expect(plainText).not.toContain(other.code)
      expect(plainText).toMatch(/"code":"withheld-[0-9a-f]{32}"/)
    } finally {
      config.upload.dir = savedDir
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses (member_person_untold) a member\'s proposal without its person when the server\'s pages named one, and takes one that names none', async () => {
    const s = await aLinkedServer()
    const memberRole = await builtinRoleIdOf(s.oid, 'member')
    const named = heldMembership(s, memberRole)
    const unnamed = heldMembership(s, memberRole, { username: 'kim', operatorCode: '0009', identityId: undefined })
    await sendPage(s, [named, unnamed])
    expect((await MirrorState.findOne({ orgId: s.oid }).lean().exec() as any).unlinkedMembers).toEqual([String(named._id)])
    // The page named Lena's local person: a proposal must name her too, or it is refused.
    const untold = await propose(s, proposal(s, { proposalId: String(named._id), existingMember: true, memberIid: undefined }))
    expect([untold.status, untold.body?.code]).toEqual([409, 'member_person_untold'])
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(0)
    // Named, and a person the cloud does not know: recorded. Kim's membership named nobody: recorded without one.
    expect((await propose(s, proposal(s, { proposalId: String(named._id), existingMember: true, memberIid: String(named.identityId) }))).status).toBe(200)
    expect((await propose(s, proposal(s, { proposalId: String(unnamed._id), existingMember: true }))).status).toBe(200)
    // Kept for good: the alarms make way for newer ones, the record does not.
    await MirrorState.updateOne({ orgId: s.oid }, { $set: { alarms: [] } })
    await Invite.deleteMany({})
    expect((await propose(s, proposal(s, { proposalId: String(named._id), existingMember: true, memberIid: undefined }))).body?.code).toBe('member_person_untold')
  })
})

describe('B40, the cloud: its copy takes the person, and stays the one membership', () => {
  it('the acknowledgement links the copy that named no person, with the person\'s address and names, and writes no second row', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const joe = await aCloudPerson()
    const row = await heldAndAccepted(s, held._id, joe)
    const r = await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0007' }])
    expect(r.body).toMatchObject({ acked: 1, results: [{ result: 'moved', state: 'joined' }] })
    expect(await copyOf(held._id)).toMatchObject({ identityId: joe._id, email: joe.email, firstName: 'Joe', lastName: 'Cloud', username: 'lena', operatorCode: '0007' })
    expect(await User.countDocuments({ identityId: joe._id })).toBe(1)
    // Ana, Cleo, Dora and this one.
    expect(await User.countDocuments({ orgId: s.oid })).toBe(4)
    // Again: the same row, present.
    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])).body).toMatchObject({ acked: 0, results: [{ result: 'already' }] })
    expect(await User.countDocuments({ identityId: joe._id })).toBe(1)
  })

  it('links nothing for an invitation that did not name the membership, nor a copy that names another person: the join waits', async () => {
    const s = await aLinkedServer()
    const memberRole = await builtinRoleIdOf(s.oid, 'member')
    // A copy naming no person, whose invitation came without the flag (written as an older cloud would have).
    const held = heldMembership(s, memberRole)
    await sendPage(s, [held])
    const joe = await aCloudPerson()
    const row = await heldAndAccepted(s, held._id, joe)
    await Invite.updateOne({ _id: row._id }, { $unset: { existingMember: 1 } })
    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])).body.results[0].result).toBe('collision')
    expect((await copyOf(held._id)).identityId).toBeUndefined()
    expect((await Invite.findById(row._id).lean().exec() as any).join.state).toBe('accepted')
    // The person of another join on a copy that names someone already.
    const kim = await aCloudPerson()
    const second = heldMembership(s, memberRole, { username: 'kim' })
    await sendPage(s, [second])
    const kimRow = await heldAndAccepted(s, second._id, kim)
    await User.collection.updateOne({ _id: second._id }, { $set: { identityId: s.stranger._id } })
    expect((await ack(s, [{ joinId: String(kimRow._id), outcome: 'joined' }])).body.results[0].result).toBe('collision')
    expect((await copyOf(second._id)).identityId).toEqual(s.stranger._id)
    expect(await User.countDocuments({ identityId: { $in: [joe._id, kim._id] } })).toBe(0)
  })

  it('a page that brings the link before the acknowledgement gives the copy the person\'s address and names, and the acknowledgement finds it present', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const before = await unsanctioned(s)
    expect(before).toBe(1)
    const joe = await aCloudPerson()
    const row = await heldAndAccepted(s, held._id, joe)
    await sendPage(s, [{ ...held, identityId: joe._id, updatedAt: new Date() }])
    expect(await copyOf(held._id)).toMatchObject({ identityId: joe._id, email: joe.email, firstName: 'Joe', lastName: 'Cloud' })
    expect(await unsanctioned(s)).toBe(before)
    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined' }])).body).toMatchObject({ acked: 1 })
    expect(await User.countDocuments({ identityId: joe._id })).toBe(1)
  })
})

// ── The server's half ────────────────────────────────────────────────────────────────────────────

/** A linked server holding an org, its administrator Ana (a person the cloud knows), and Lena, made there before B29. */
async function aShop() {
  const org = await createTestOrg({ slug: `shop-${randomBytes(3).toString('hex')}` } as any)
  const ana: any = await Identity.create({ email: `ana-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop', isActive: true })
  const admin: any = await createTestUser(org._id, { role: 'admin', identityId: ana._id, email: ana.email } as any)
  Object.assign(config.node, { role: 'master', id: 'master-abcdefghijklmnop' })
  await homeNewOrg(String(org._id))
  Object.assign(config.outbox, { tokenFile: tokenFile() })
  const memberRole = await builtinRoleIdOf(org._id, 'member')
  const lena: any = await Identity.create({ email: `lena-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Lena', lastName: 'Local', isActive: true })
  const member: any = await createTestUser(org._id, { identityId: lena._id, email: lena.email, username: 'lena', roleId: memberRole, operatorCode: '0007' } as any)
  await LocalCredential.create({ identityId: lena._id, kind: 'pin', verifier: '$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$aGFzaA' })
  return { org, orgId: String(org._id), ana, admin, lena, member, memberRole, app: new Elysia().use(createApiApp()) }
}
type Shop = Awaited<ReturnType<typeof aShop>>

/** The cloud, out of reach: an older one, which has no route for invitations (404). */
function cloudTooOld() {
  globalThis.fetch = (async (url: any, init: any) => (String(url).startsWith('https://lgrai.test') ? new Response('not found', { status: 404 }) : realFetch(url, init))) as any
}
const inviteMember = async (shop: Shop, body: Record<string, unknown>) => {
  const res = await call(shop.app, 'POST', `/api/org/${shop.orgId}/invite`, await bearerOf(shop.admin, shop.ana), body)
  return { status: res.status as number, body: await res.json().catch(() => null) as any }
}

describe('B40, the server: an administrator invites a member it made before B29', () => {
  it('makes one item under the membership\'s id, at the address this server holds for the member, with its role and the flag', async () => {
    const shop = await aShop()
    cloudTooOld()
    const r = await inviteMember(shop, { memberId: String(shop.member._id) })
    expect([r.status, r.body?.state]).toEqual([202, 'waiting'])
    const item: any = await Outbox.findById(String(shop.member._id)).lean().exec()
    expect(item.payload).toMatchObject({
      proposalId: String(shop.member._id), orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: shop.lena.email,
      assignRoleId: shop.memberRole, existingMember: true,
    })
    // The same address, written otherwise, is the member's.
    await Outbox.deleteMany({})
    expect((await inviteMember(shop, { memberId: String(shop.member._id), targetEmail: shop.lena.email.toUpperCase() })).status).toBe(202)
  })

  it('refuses another address, a role, another organisation\'s member, and a server that is not linked', async () => {
    const shop = await aShop()
    cloudTooOld()
    const other = await createTestOrg()
    await homeNewOrg(String(other._id))
    const elsewhere: any = await createTestUser(other._id, {} as any)
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ memberId: String(shop.member._id), targetEmail: 'mine@inviter.test' }, 422, 'member_address'],
      [{ memberId: String(shop.member._id), assignRoleId: shop.memberRole }, 422, 'member_keeps_role'],
      [{ memberId: String(elsewhere._id) }, 404, 'member_not_found'],
    ]
    for (const [body, status, code] of cases) {
      const r = await inviteMember(shop, body)
      expect({ body, answer: [r.status, r.body?.code] }).toEqual({ body, answer: [status, code] })
    }
    Object.assign(config.outbox, { tokenFile: '' })
    expect((await inviteMember(shop, { memberId: String(shop.member._id) })).body?.code).toBe('member_invite_linked_only')
    expect(await Outbox.countDocuments({})).toBe(0)
  })

  it('refuses a member whose role the inviter could not give (FR-27.8), as a plain invitation does', async () => {
    const shop = await aShop()
    cloudTooOld()
    const inviterRole: any = await Role.create({ orgId: shop.org._id, name: 'Inviter', caps: ['invites.manage', 'users.view', 'users.edit'], isBuiltin: false, edited: true, version: 1 } as any)
    const ivo: any = await Identity.create({ email: `ivo-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ivo', lastName: 'Shop', isActive: true })
    const ivoMember: any = await createTestUser(shop.org._id, { identityId: ivo._id, email: ivo.email, username: 'ivo', roleId: inviterRole._id } as any)
    const asIvo = async () => {
      const res = await call(shop.app, 'POST', `/api/org/${shop.orgId}/invite`, await bearerOf(ivoMember, ivo), { memberId: String(shop.member._id) })
      return { status: res.status as number, body: await res.json().catch(() => null) as any }
    }
    // Lena holds the Administrator's role: whoever accepted would be an Administrator.
    await User.updateOne({ _id: shop.member._id }, { $set: { roleId: asId(await builtinRoleIdOf(shop.org._id, 'admin')) } })
    expect(await asIvo().then(r => [r.status, r.body?.code])).toEqual([403, 'administrator_only'])
    expect(await Outbox.countDocuments({})).toBe(0)
    // A role within the inviter's own: invited.
    await User.updateOne({ _id: shop.member._id }, { $set: { roleId: inviterRole._id } })
    expect((await asIvo()).status).toBe(202)
  })

  it('one item a member: a second is member_invited while the first stands, and goes once the cloud refused the first', async () => {
    const shop = await aShop()
    cloudTooOld()
    expect((await inviteMember(shop, { memberId: String(shop.member._id) })).status).toBe(202)
    expect((await inviteMember(shop, { memberId: String(shop.member._id) })).body?.code).toBe('member_invited')
    await Outbox.updateOne({ _id: String(shop.member._id) }, { $set: { state: 'failed', answer: { status: 403, code: 'inviter_unknown' } } })
    expect((await inviteMember(shop, { memberId: String(shop.member._id) })).status).toBe(202)
    expect(await Outbox.findById(String(shop.member._id)).lean().exec()).toMatchObject({ state: 'queued' })
  })

  it('a spent invitation is renewed (its join refused and the refusal taken, its expiry passed, its withdrawal confirmed); a live or accepted one stands; one the cloud may hold waits for its revoke (#1412)', async () => {
    const shop = await aShop()
    cloudTooOld()
    const id = String(shop.member._id)
    const again = async () => {
      const r = await inviteMember(shop, { memberId: id })
      // #1412: one the cloud may still hold is renewed once its revoke is done (lgrai.app is out of reach here).
      return r.status === 202 ? (r.body?.reason === 'revoke_first' ? 'renewal waits' : r.body?.reason === 'accepted_first' ? 'renewal waits for the refusal' : 'proposed') : r.body?.code
    }
    const item = (set: Record<string, unknown>, unset: Record<string, 1> = {}) => Outbox.updateOne({ _id: id }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) })
    const recorded = (hours: number) => ({ state: 'sent', attempts: 1, answer: { status: 200, state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() + hours * 3600_000), mail: 'sent' } })
    const cases: Array<[string, Record<string, unknown>, Record<string, 1>, string]> = [
      ['recorded and live', recorded(24), {}, 'member_invited'],
      ['accepted, its join waiting here', { join: { outcome: 'waiting', at: new Date(), reason: 'address_untold', joinId: hex(), iid: hex() } }, {}, 'member_invited'],
      // #1412 mend 1 (F2): a wait the cloud has ended since (30 days) holds nothing.
      ['accepted, its wait ended by the cloud', { join: { outcome: 'waiting', at: new Date(Date.now() - 31 * 86_400_000), reason: 'member_others', joinId: hex(), iid: hex() } }, {}, 'proposed'],
      ['accepted and joined', { join: { outcome: 'joined', at: new Date(), joinId: hex(), iid: hex() } }, {}, 'member_invited'],
      // Mend 4 (F3): until the cloud took the refusal it still lists the join, so the item stands.
      ['its join refused here, the refusal not yet taken', { join: { outcome: 'refused', at: new Date(), reason: 'address_unproven', joinId: hex(), iid: hex() } }, {}, 'member_invited'],
      ['its join refused here, the refusal taken', { join: { outcome: 'refused', at: new Date(), reason: 'address_unproven', joinId: hex(), iid: hex(), ackedAt: new Date() } }, {}, 'proposed'],
      ['past its expiry, accepted before it', { ...recorded(-1), join: { outcome: 'waiting', at: new Date(), reason: 'address_untold', joinId: hex(), iid: hex() } }, {}, 'member_invited'],
      ['past its expiry, no join', recorded(-1), { join: 1 }, 'proposed'],
      ['withdrawn, its revoke owed', { state: 'withdrawn', attempts: 1, revoke: { state: 'owed', byIid: hex(), attempts: 0, nextAt: new Date() } }, {}, 'renewal waits'],
      ['withdrawn, its revoke never answered', { state: 'withdrawn', attempts: 1, revoke: { state: 'given_up', byIid: hex(), attempts: 9, nextAt: new Date() } }, {}, 'renewal waits'],
      ['withdrawn, its revoke done', { state: 'withdrawn', attempts: 1, revoke: { state: 'done', byIid: hex(), attempts: 1, nextAt: new Date(), answer: { status: 200, state: 'revoked' } } }, {}, 'proposed'],
      ['withdrawn, the cloud held none', { state: 'withdrawn', attempts: 1, revoke: { state: 'done', byIid: hex(), attempts: 1, nextAt: new Date(), answer: { status: 409, code: 'unknown_proposal' } } }, {}, 'proposed'],
      // #1412 mend 1 (F1): accepted before the withdrawal: that join is still to be refused here, and the refusal taken.
      ['withdrawn, its revoke answered already_accepted', { state: 'withdrawn', attempts: 1, revoke: { state: 'done', byIid: hex(), attempts: 1, nextAt: new Date(), answer: { status: 409, code: 'already_accepted' } } }, {}, 'renewal waits for the refusal'],
      ['withdrawn and accepted, the join refused, the refusal not yet taken', { state: 'withdrawn', attempts: 1, revoke: { state: 'done', byIid: hex(), attempts: 1, nextAt: new Date(), answer: { status: 409, code: 'already_accepted' } }, join: { outcome: 'refused', at: new Date(), reason: 'withdrawn', joinId: hex(), iid: hex() } }, { renewal: 1 }, 'renewal waits for the refusal'],
      ['withdrawn and accepted, the join refused and the refusal taken', { state: 'withdrawn', attempts: 1, revoke: { state: 'done', byIid: hex(), attempts: 1, nextAt: new Date(), answer: { status: 409, code: 'already_accepted' } }, join: { outcome: 'refused', at: new Date(), reason: 'withdrawn', joinId: hex(), iid: hex(), ackedAt: new Date() } }, { renewal: 1 }, 'proposed'],
      ['withdrawn, never sent', { state: 'withdrawn', attempts: 0 }, { revoke: 1, renewal: 1 }, 'proposed'],
      ['unanswered for good (the cloud may hold it)', { state: 'failed', attempts: 3 }, { answer: 1 }, 'renewal waits'],
    ]
    expect(await again()).toBe('proposed')
    for (const [why, set, unset, expected] of cases) {
      await item(set, unset)
      expect({ why, got: await again() }).toEqual({ why, got: expected })
      // Renewed: one item, new, and nothing of the spent one left on it.
      if (expected === 'proposed') expect(await Outbox.findById(id).lean().exec()).toMatchObject({ state: 'queued' })
      if (expected === 'proposed') expect(await Outbox.findById(id, { join: 1, revoke: 1, answer: 1 }).lean().exec()).toEqual({ _id: id } as any)
    }
    expect(await Outbox.countDocuments({})).toBe(1)
  })

  it('never shows the inviter the link of a member\'s invitation, in its answer or in the list, even when the cloud gives one', async () => {
    const shop = await aShop()
    // An older cloud records the proposal as a plain one, and answers with its link.
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://lgrai.test')) return realFetch(url, init)
      return new Response(JSON.stringify({ state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() + 86_400_000), mail: 'sent', link: 'https://lgrai.test/invite/the-code' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as any
    const r = await inviteMember(shop, { memberId: String(shop.member._id) })
    expect([r.status, r.body?.state]).toEqual([200, 'recorded'])
    expect(r.body).not.toHaveProperty('link')
    const list = async () => ((await (await call(shop.app, 'GET', `/api/org/${shop.orgId}/invite`, await bearerOf(shop.admin, shop.ana))).json()) as any).items as any[]
    const [member] = await list()
    expect([member.state, member.targetEmail]).toEqual(['active', shop.lena.email])
    expect(member).not.toHaveProperty('link')
    // A plain invitation keeps its link, in the answer and in the list.
    const plain = await call(shop.app, 'POST', `/api/org/${shop.orgId}/invite`, await bearerOf(shop.admin, shop.ana), { targetEmail: 'newcomer@mail.test' })
    expect(((await plain.json()) as any).link).toBe('https://lgrai.test/invite/the-code')
    expect((await list()).find(i => i.targetEmail === 'newcomer@mail.test')?.link).toBe('https://lgrai.test/invite/the-code')
  })
})

/** The join the cloud lists for the member's invitation, accepted by `person` (the cloud's id, the member's address). */
const joinOf = (shop: Shop, person: { iid: string; email: string }, over: Partial<MemberJoinItem> = {}): MemberJoinItem => ({
  joinId: hex(), orgId: shop.orgId, userId: String(shop.member._id),
  person: { ...person, firstName: 'Lena', lastName: 'Cloud', tv: 3, active: true },
  assignRoleId: shop.memberRole, inviterUserId: String(shop.admin._id), acceptedAt: new Date(), addressProven: true, ...over,
})
/** This server's item of the member's invitation, as the route made it and the cloud recorded it. */
const heldItem = (shop: Shop, existingMember = true) => Outbox.create({
  _id: String(shop.member._id), orgId: shop.org._id, kind: 'invite', state: 'sent', nextAt: new Date(), attempts: 1,
  payload: { proposalId: String(shop.member._id), orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: shop.lena.email, ...(existingMember ? { existingMember: true } : {}) },
})

/** The changes the audit entry of a membership names, once its write (not awaited by the join) has landed. */
async function auditedChanges(orgId: unknown, userId: unknown): Promise<unknown> {
  for (let n = 0; n < 100; n++) {
    const entry: any = await AuditLog.findOne({ orgId, entityType: 'user', entityId: { $in: [String(userId), asId(userId)] } }).lean().exec()
    if (entry) return entry.changes?.map(({ field, oldValue, newValue }: any) => ({ field, oldValue, newValue }))
    await new Promise(r => setTimeout(r, 50))
  }
  return null
}
/** What an adoption that did not happen must leave as it was: the memberships, the people and the credentials. */
const snapshot = async () => JSON.stringify({
  users: await User.find().sort({ _id: 1 }).lean().exec(),
  people: await Identity.find().sort({ _id: 1 }).lean().exec(),
  credentials: await LocalCredential.find().sort({ _id: 1 }).lean().exec(),
})

describe('B40, the server: the join adopts the membership it named', () => {
  it('the membership takes the cloud\'s person, its local person goes with the credentials set here, and nothing else of it changes', async () => {
    const shop = await aShop()
    await heldItem(shop)
    const iid = hex()
    const [applied] = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })])
    expect(applied).toMatchObject({ verdict: 'adopt', operatorCode: '0007' })
    expect(acknowledgementOf([applied])).toEqual([{ joinId: applied.joinId, outcome: 'joined', operatorCode: '0007' }])
    const m: any = await User.findById(shop.member._id).lean().exec()
    expect(m).toMatchObject({ identityId: asId(iid), email: shop.lena.email, firstName: 'Lena', lastName: 'Cloud', username: 'lena', operatorCode: '0007', roleId: asId(shop.memberRole), isActive: true })
    expect(await Identity.findById(iid).lean().exec()).toMatchObject({ email: shop.lena.email, tokenVersion: 3, isActive: true })
    expect(await Identity.exists({ _id: shop.lena._id })).toBeNull()
    expect(await LocalCredential.countDocuments({ identityId: shop.lena._id })).toBe(0)
    expect(await User.countDocuments({ identityId: shop.lena._id })).toBe(0)
    expect(await User.countDocuments({ orgId: shop.org._id, identityId: asId(iid) })).toBe(1)
    expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join).toMatchObject({ outcome: 'joined', iid })
    // The audit trail names the local person replaced and the cloud's person who took over, by id.
    expect(await auditedChanges(shop.org._id, shop.member._id)).toEqual([{ field: 'identityId', oldValue: String(shop.lena._id), newValue: iid }])
    // The acknowledgement lost: the next round finds it present.
    expect((await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email }, { joinId: applied.joinId })]))[0]).toMatchObject({ verdict: 'present', operatorCode: '0007' })
    expect(await User.countDocuments({ orgId: shop.org._id })).toBe(2)
  })

  it('refuses (address_unproven) a join whose person lgrai.app does not say proved the address, or says nothing (an older cloud): nothing changes', async () => {
    const shop = await aShop()
    await heldItem(shop)
    const start = await snapshot()
    for (const addressProven of [undefined, false]) {
      const join = joinOf(shop, { iid: hex(), email: shop.lena.email }, { addressProven })
      // An older cloud sends no such field at all.
      if (addressProven === undefined) delete join.addressProven
      const [applied] = await applyMemberJoins([join])
      expect({ addressProven, applied }).toMatchObject({ addressProven, applied: { verdict: 'refuse', reason: 'address_unproven' } })
      // The cloud takes the refusal: it is one of its codes.
      expect(acknowledgementOf([applied])).toEqual([{ joinId: applied.joinId, outcome: 'refused', reason: 'address_unproven' }])
    }
    expect(await snapshot()).toBe(start)
    expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join).toMatchObject({ outcome: 'refused', reason: 'address_unproven' })
  })

  it('a replayed join gives back no role an administrator took from the membership it adopted', async () => {
    const shop = await aShop()
    await heldItem(shop)
    // As the route makes it: the item names the member's role, for the cloud's page.
    await Outbox.updateOne({ _id: String(shop.member._id) }, { $set: { 'payload.assignRoleId': shop.memberRole } })
    const iid = hex()
    const [applied] = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })])
    expect(applied.verdict).toBe('adopt')
    await User.updateOne({ _id: shop.member._id }, { $unset: { roleId: 1 } })
    const [again] = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email }, { joinId: applied.joinId })])
    expect(again).toMatchObject({ verdict: 'present', withoutRole: true })
    expect((await User.findById(shop.member._id).lean().exec() as any).roleId).toBeUndefined()
  })

  it('is no adoption without an item that named the membership, nor for a person who holds another membership of the organisation: nothing changes', async () => {
    const shop = await aShop()
    const before = async () => JSON.stringify({ users: await User.find().sort({ _id: 1 }).lean().exec(), people: await Identity.find().sort({ _id: 1 }).lean().exec(), pins: await LocalCredential.countDocuments() })
    const start = await before()
    // An item of a plain invitation (or none) under that id: the id is a membership already.
    await heldItem(shop, false)
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: shop.lena.email })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_id_taken' })
    await Outbox.deleteMany({})
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: shop.lena.email })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_id_taken' })
    expect(await before()).toBe(start)
    // The cloud's person is Ana, who holds the organisation's other membership: a second one is never made.
    await heldItem(shop)
    expect((await applyMemberJoins([joinOf(shop, { iid: String(shop.ana._id), email: shop.ana.email })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'already_member' })
    expect(await User.countDocuments({ identityId: shop.ana._id })).toBe(1)
    expect((await User.findById(shop.member._id).lean().exec() as any).identityId).toEqual(shop.lena._id)
    // A membership of another organisation (living here too) under the join's id is never adopted, even with a flagged
    // item of the join's organisation under that id.
    const another = await createTestOrg()
    await homeNewOrg(String(another._id))
    await Outbox.deleteMany({})
    await Outbox.create({
      _id: String(shop.member._id), orgId: another._id, kind: 'invite', state: 'sent', nextAt: new Date(), attempts: 1,
      payload: { proposalId: String(shop.member._id), orgId: String(another._id), inviterIid: String(shop.ana._id), targetEmail: shop.lena.email, existingMember: true },
    })
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: shop.lena.email }, { orgId: String(another._id) })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_id_taken' })
    expect((await User.findById(shop.member._id).lean().exec() as any).identityId).toEqual(shop.lena._id)
  })

  it('refuses (member_changed) a membership whose person moved off the address invited, or whose item invited another, or whose person the cloud knows: nothing changes', async () => {
    const shop = await aShop()
    await heldItem(shop)
    const oldAddress = shop.lena.email
    // Lena moved to another address (the identity feed changed it here); whoever holds the old one accepted.
    await Identity.updateOne({ _id: shop.lena._id }, { $set: { email: `moved-${oldAddress}` } })
    const moved = await snapshot()
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: oldAddress })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_changed' })
    // The join's address is Lena's now, but the invitation went to the old one.
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: `moved-${oldAddress}` })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_changed' })
    expect(await snapshot()).toBe(moved)
    await Identity.updateOne({ _id: shop.lena._id }, { $set: { email: oldAddress } })
    const start = await snapshot()
    // At the address invited, but the cloud knows Lena: a credential its feed delivered, or a join this server took for her.
    await LocalCredential.create({ identityId: shop.lena._id, kind: 'password', verifier: 'x', source: 'lgrai', forOrgId: shop.org._id })
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: oldAddress })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_changed' })
    await LocalCredential.deleteOne({ identityId: shop.lena._id, source: 'lgrai' })
    await Outbox.create({ _id: hex(), orgId: shop.org._id, kind: 'invite', state: 'sent', nextAt: new Date(), payload: {}, join: { outcome: 'joined', joinId: hex(), iid: String(shop.lena._id), at: new Date() } })
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: oldAddress })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_changed' })
    expect(await snapshot()).toBe(start)
    expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join).toMatchObject({ outcome: 'refused', reason: 'member_changed' })
  })

  it('never adopts alone a person here who holds another membership, of an organisation living here or not: the join waits (member_others, #1412), and it stays theirs, with their credentials', async () => {
    for (const homed of [true, false]) {
      const shop = await aShop()
      const second = await createTestOrg({ slug: `two-${randomBytes(3).toString('hex')}` } as any)
      if (homed) await homeNewOrg(String(second._id))
      // An organisation that does not live here is written by its home only: its membership arrives as raw data here.
      const elsewhere = { _id: new mongoose.Types.ObjectId(), orgId: second._id, identityId: shop.lena._id, email: shop.lena.email, username: 'lena', firstName: 'Lena', lastName: 'Local', isActive: true }
      await User.collection.insertOne(elsewhere as any)
      await heldItem(shop)
      const start = await snapshot()
      const [applied] = await applyMemberJoins([joinOf(shop, { iid: hex(), email: shop.lena.email })])
      expect({ homed, applied }).toMatchObject({ homed, applied: { verdict: 'wait', why: 'member_others' } })
      expect(acknowledgementOf([applied])).toEqual([])
      expect(await snapshot()).toBe(start)
      expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join).toMatchObject({ outcome: 'waiting', reason: 'member_others' })
      expect((await User.findById(elsewhere._id).lean().exec() as any).identityId).toEqual(shop.lena._id)
      expect(await LocalCredential.countDocuments({ identityId: shop.lena._id })).toBe(1)
      // Homed here at last, so that the clean-up may delete what the test wrote of it.
      if (!homed) await homeNewOrg(String(second._id))
      await clearCollections()
      forgetAllHomes()
      Object.assign(config.node, { role: SAVED.role, id: SAVED.id })
    }
  })

  it('refuses (member_changed), never takes, an item that named a membership which is gone', async () => {
    const shop = await aShop()
    await heldItem(shop)
    await User.deleteOne({ _id: shop.member._id })
    const iid = hex()
    expect((await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'member_changed' })
    expect(await User.exists({ _id: shop.member._id })).toBeNull()
    expect(await Identity.exists({ _id: iid })).toBeNull()
  })

  it('adopts a membership that names no person, at its own address: the cloud\'s person, and no person here goes', async () => {
    const shop = await aShop()
    const nina: any = await createTestUser(shop.org._id, { email: 'nina@shop.test', username: 'nina', roleId: shop.memberRole, operatorCode: '0008' } as any)
    await User.collection.updateOne({ _id: nina._id }, { $unset: { identityId: 1 } })
    await Outbox.create({
      _id: String(nina._id), orgId: shop.org._id, kind: 'invite', state: 'sent', nextAt: new Date(), attempts: 1,
      payload: { proposalId: String(nina._id), orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: 'nina@shop.test', existingMember: true },
    })
    const people = await Identity.countDocuments()
    const iid = hex()
    const [applied] = await applyMemberJoins([joinOf(shop, { iid, email: 'Nina@Shop.test' }, { userId: String(nina._id) })])
    expect(applied).toMatchObject({ verdict: 'adopt', operatorCode: '0008' })
    expect(await User.findById(nina._id).lean().exec()).toMatchObject({ identityId: asId(iid), email: 'nina@shop.test', username: 'nina', operatorCode: '0008' })
    expect(await Identity.countDocuments()).toBe(people + 1)
    expect(await Identity.exists({ _id: shop.lena._id })).not.toBeNull()
    expect(await auditedChanges(shop.org._id, nina._id)).toEqual([{ field: 'identityId', oldValue: null, newValue: iid }])
  })

  it('ends the local person\'s sessions: the cached person is forgotten and their refresh tokens are revoked', async () => {
    const shop = await aShop()
    await heldItem(shop)
    await issueRefreshToken(shop.lena._id, 0)
    expect(await identityStillValid(String(shop.lena._id), 0)).toBe(true)
    expect((await applyMemberJoins([joinOf(shop, { iid: hex(), email: shop.lena.email })]))[0].verdict).toBe('adopt')
    expect(await identityStillValid(String(shop.lena._id), 0)).toBe(false)
    expect(await RefreshToken.countDocuments({ identityId: shop.lena._id, revokedAt: null })).toBe(0)
    expect(await RefreshToken.countDocuments({ identityId: shop.lena._id })).toBe(1)
  })

  it('a duplicate key in the adoption is a refusal the round reports, never a failure every round repeats', async () => {
    const shop = await aShop()
    await heldItem(shop)
    const iid = hex()
    // After the verdict read that the person holds no other membership of the organisation, one appears.
    const exists = LocalCredential.exists
    ;(LocalCredential as any).exists = function (this: unknown, ...args: unknown[]) {
      const query = (exists as any).apply(this, args)
      return { exec: async () => {
        await User.collection.insertOne({ _id: new mongoose.Types.ObjectId(), orgId: shop.org._id, identityId: asId(iid), email: `other-${iid}@shop.test`, username: 'other', isActive: true } as any)
        return query.exec()
      } }
    }
    let applied: Awaited<ReturnType<typeof applyMemberJoins>>
    try {
      applied = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })])
    } finally {
      delete (LocalCredential as any).exists
    }
    expect(applied[0]).toMatchObject({ verdict: 'refuse', reason: 'already_member' })
    expect(acknowledgementOf(applied)).toEqual([{ joinId: applied[0].joinId, outcome: 'refused', reason: 'already_member' }])
    expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join).toMatchObject({ outcome: 'refused', reason: 'already_member' })
    expect((await User.findById(shop.member._id).lean().exec() as any).identityId).toEqual(shop.lena._id)
    expect(await Identity.exists({ _id: shop.lena._id })).not.toBeNull()
  })

  it('two rounds at once adopt it once: the other finds the membership changed meanwhile, and the next round finds it present', async () => {
    const shop = await aShop()
    await heldItem(shop)
    const iid = hex()
    const join = joinOf(shop, { iid, email: shop.lena.email })
    // Both rounds read what they decide on before either writes: each waits at its last reads for the other.
    const exists = LocalCredential.exists
    let arrived = 0
    let release = () => {}
    const together = new Promise<void>(r => { release = r })
    ;(LocalCredential as any).exists = function (this: unknown, ...args: unknown[]) {
      const query = (exists as any).apply(this, args)
      if (++arrived === 2) release()
      return { exec: async () => { await together; return query.exec() } }
    }
    let both: Awaited<ReturnType<typeof applyMemberJoins>>[]
    try {
      both = await Promise.all([applyMemberJoins([join]), applyMemberJoins([join])])
    } finally {
      delete (LocalCredential as any).exists
    }
    expect(LocalCredential.exists).toBe(exists)
    const verdicts = both.map(([a]) => a)
    expect(verdicts.filter(a => a.verdict === 'adopt')).toHaveLength(1)
    expect(verdicts.find(a => a.verdict !== 'adopt')).toMatchObject({ verdict: 'wait', why: 'failed', detail: 'the membership changed meanwhile' })
    expect(await User.countDocuments({ orgId: shop.org._id, identityId: asId(iid) })).toBe(1)
    expect(await Identity.exists({ _id: shop.lena._id })).toBeNull()
    expect((await applyMemberJoins([join]))[0]).toMatchObject({ verdict: 'present' })
  })
})

// ── Mend 4: what a mail proves, and the server's half of a refusal ──────────────────────────────

/** The token of the reset link in a reset mail. */
const resetTokenIn = (m: any): string => decodeURIComponent((JSON.stringify(m ?? {}).match(/reset-password#token=([A-Za-z0-9_%-]+)/) ?? [])[1] ?? '')
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

describe('B40 mend 4: a mail proves the address it went to, and a new address ends what went to the old one', () => {
  it('an administrator\'s change of a person\'s address ends their open reset, activation and confirmation, and their memberships\' activation links', async () => {
    const org = await createTestOrg()
    const kim: any = await Identity.create({ email: `kim-${randomBytes(3).toString('hex')}@mail.test`, firstName: 'Kim', lastName: 'Cloud', isActive: false })
    const member: any = await createTestUser(org._id, { identityId: kim._id, email: kim.email } as any)
    const sent = mailsBeside()
    await requestPasswordReset(kim.email)
    const reset = resetTokenIn(sent.at(-1))
    expect(reset).not.toBe('')
    const later = new Date(Date.now() + 3600_000)
    await AuthToken.create({ purpose: 'identity_activation', identityId: kim._id, tokenHash: sha256(hex()), email: kim.email, expiresAt: later })
    await AuthToken.create({ purpose: 'member_confirmation', identityId: kim._id, tokenHash: sha256(hex()), email: kim.email, expiresAt: later, attempts: 0 })
    await codeDao.createActivationCode(String(member._id), String(org._id), 30, kim.email)
    expect([await AuthToken.countDocuments({ identityId: kim._id, usedAt: null }), await Code.countDocuments({ userId: member._id })]).toEqual([3, 1])
    expect((await Code.findOne({ userId: member._id }).lean().exec() as any).email).toBe(kim.email)
    expect((await AuthToken.findOne({ identityId: kim._id, purpose: 'password_reset' }).lean().exec() as any).email).toBe(kim.email)

    await applyAdminIdentityEdit(member, String(org._id), { email: `kim-new-${randomBytes(3).toString('hex')}@mail.test` })
    expect([await AuthToken.countDocuments({ identityId: kim._id, usedAt: null }), await Code.countDocuments({ userId: member._id })]).toEqual([0, 0])
    expect((await captureRejection(resetPassword(reset, 'a-new-password-1')))?.code).toBe('reset_invalid')
    // A membership with no person: its own activation links end with its own address.
    const bare: any = await createTestUser(org._id, { email: `bare-${randomBytes(3).toString('hex')}@mail.test` } as any)
    await User.collection.updateOne({ _id: bare._id }, { $unset: { identityId: 1 } })
    await codeDao.createActivationCode(String(bare._id), String(org._id), 30, bare.email)
    await applyAdminIdentityEdit((await User.findById(bare._id).exec())!, String(org._id), { email: `bare-new-${randomBytes(3).toString('hex')}@mail.test` })
    expect(await Code.countDocuments({ userId: bare._id })).toBe(0)
    // On a server, a new address from the identity feed ends them as well (`afterPersonChange`).
    const fed: any = await Identity.create({ email: `fed-${randomBytes(3).toString('hex')}@mail.test`, firstName: 'Fed', lastName: 'Cloud', isActive: true, tokenVersion: 0 })
    await AuthToken.create({ purpose: 'password_reset', identityId: fed._id, tokenHash: sha256(hex()), email: fed.email, expiresAt: later })
    await applyIdentityChanges([{ iid: String(fed._id), email: `fed-new-${randomBytes(3).toString('hex')}@mail.test`, firstName: 'Fed', lastName: 'Cloud', tv: 0, active: true }])
    expect(await AuthToken.countDocuments({ identityId: fed._id, usedAt: null })).toBe(0)
  })

  it('a reset or an activation link proves the address only while it is still the person\'s (review 3, F2)', async () => {
    const sent = mailsBeside()
    const someone = async () => Identity.create({ email: `p-${randomBytes(3).toString('hex')}@mail.test`, firstName: 'P', lastName: 'Cloud', isActive: false, emailVerified: false }) as Promise<any>
    const now = async (p: any) => Identity.findById(p._id).lean().exec() as Promise<any>

    // A reset: the address moved after the link went out (a writer that did not end it): nothing proven, and since #1430
    // mend 3 (F-1) no password set either: the link answers `reset_invalid`.
    const moved = await someone()
    await requestPasswordReset(moved.email)
    const movedLink = resetTokenIn(sent.at(-1))
    await Identity.updateOne({ _id: moved._id }, { $set: { email: `elsewhere-${randomBytes(3).toString('hex')}@mail.test` } })
    const movedBefore = await now(moved)
    expect((await captureRejection(resetPassword(movedLink, 'a-new-password-1')))?.code).toBe('reset_invalid')
    expect(await now(moved)).toEqual(movedBefore)
    // The address stayed: proven, and the person is live.
    const stayed = await someone()
    await requestPasswordReset(stayed.email)
    await resetPassword(resetTokenIn(sent.at(-1)), 'a-new-password-1')
    expect(await now(stayed)).toMatchObject({ passwordSetBy: 'self', emailVerified: true, isActive: true })
    // A link made before addresses were recorded proves nothing, and since #1430 mend 3 (F-1) sets nothing either: the
    // password is set only on the address the link went to.
    const old = await someone()
    const oldLink = hex()
    await AuthToken.create({ purpose: 'password_reset', identityId: old._id, tokenHash: sha256(oldLink), expiresAt: new Date(Date.now() + 3600_000) })
    const before = await now(old)
    expect((await captureRejection(resetPassword(oldLink, 'a-new-password-1')))?.code).toBe('reset_invalid')
    expect(await now(old)).toEqual(before)

    // A person's activation link (B29).
    const activation = async (p: any, email?: string) => {
      const code = randomBytes(32).toString('base64url')
      await AuthToken.create({ purpose: 'identity_activation', identityId: p._id, tokenHash: sha256(code), ...(email ? { email } : {}), expiresAt: new Date(Date.now() + 3600_000) })
      return code
    }
    const a1 = await someone()
    const a1Code = await activation(a1, a1.email)
    await Identity.updateOne({ _id: a1._id }, { $set: { email: `elsewhere-${randomBytes(3).toString('hex')}@mail.test` } })
    expect(await activatePerson(String(a1._id), a1Code, 'a-new-password-1')).toBeNull()
    expect(await now(a1)).toMatchObject({ emailVerified: false, isActive: false })
    const a2 = await someone()
    expect(await activatePerson(String(a2._id), await activation(a2), 'a-new-password-1')).toBeNull()
    const a3 = await someone()
    expect(await activatePerson(String(a3._id), await activation(a3, a3.email), 'a-new-password-1')).not.toBeNull()
    expect(await now(a3)).toMatchObject({ emailVerified: true, isActive: true })

    // A membership's activation link (`activateMembership`): #1411, it proves the address it went to or nothing, and a
    // link that proves nothing activates nothing (it would set a password the mailbox's owner never chose).
    const org = await createTestOrg()
    const app = new Elysia().use(createApiApp())
    for (const [why, moves, verified] of [['moved', true, false], ['stayed', false, true]] as const) {
      const p = await someone()
      const m: any = await createTestUser(org._id, { identityId: p._id, email: p.email, isActive: false } as any)
      const { token } = await codeDao.createActivationCode(String(m._id), String(org._id), 30, p.email)
      if (moves) await Identity.updateOne({ _id: p._id }, { $set: { email: `elsewhere-${randomBytes(3).toString('hex')}@mail.test` } })
      const res = await call(app, 'POST', '/api/auth/activate', undefined, { userId: String(m._id), token, newPassword: 'a-new-password-1' })
      expect({ why, status: res.status }).toEqual({ why, status: verified ? 200 : 400 })
      expect({ why, person: await now(p).then(x => [x.isActive, x.emailVerified]) }).toEqual({ why, person: [verified, verified] })
    }
  })
})

describe('B40 mend 4, the server: a refusal and a re-invitation', () => {
  /** A cloud that lists one join, and answers its acknowledgement `ackStatus`. */
  function aCloudListing(join: MemberJoinItem) {
    const state = { listed: true, ackStatus: 500, acks: [] as any[] }
    const fetchImpl = (async (url: any, init: any = {}) => {
      const u = new URL(String(url))
      if (u.origin !== 'https://lgrai.test') return realFetch(url, init)
      if (u.pathname === '/api/node/v1/member-joins') return new Response(JSON.stringify({ items: state.listed ? [join] : [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (u.pathname === '/api/node/v1/member-joins/ack') {
        const body = JSON.parse(init.body)
        state.acks.push(body)
        if (state.ackStatus !== 200) return new Response('down', { status: state.ackStatus })
        const results = body.items.map((i: any) => ({ joinId: i.joinId, result: 'moved', state: i.outcome, ...(i.reason ? { reason: i.reason } : {}) }))
        return new Response(JSON.stringify({ acked: results.length, results }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch
    return { state, fetchImpl }
  }

  it('frees a refused member\'s item only once the cloud took the refusal: a lost acknowledgement, a re-invitation and the next round adopt nothing', async () => {
    const shop = await aShop()
    await heldItem(shop)
    // Lena's address here moved off the one invited: the join is refused member_changed.
    await Identity.updateOne({ _id: shop.lena._id }, { $set: { email: `moved-${shop.lena.email}` } })
    const join = joinOf(shop, { iid: hex(), email: shop.lena.email })
    const cloud = aCloudListing(join)
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('unacknowledged')
    const refused: any = (await Outbox.findById(String(shop.member._id)).lean().exec() as any).join
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'member_changed', joinId: join.joinId })
    expect(refused.ackedAt).toBeUndefined()
    // Her address is put back and the administrator invites Lena again: the item stands, as the cloud still holds the join.
    await Identity.updateOne({ _id: shop.lena._id }, { $set: { email: shop.lena.email } })
    const again = await inviteMember(shop, { memberId: String(shop.member._id) })
    expect([again.status, again.body?.code]).toEqual([409, 'member_invited'])
    expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join).toEqual(refused)
    // The next round: the cloud lists the same join, which nothing now would refuse. It is refused again, as it was.
    forgetJoinRound()
    const shared = await snapshot()
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('unacknowledged')
    expect(await snapshot()).toBe(shared)
    expect(cloud.state.acks.map(b => b.items)).toEqual([[{ joinId: join.joinId, outcome: 'refused', reason: 'member_changed' }], [{ joinId: join.joinId, outcome: 'refused', reason: 'member_changed' }]])
    expect(await User.findById(shop.member._id).lean().exec()).toMatchObject({ identityId: shop.lena._id })
    // The cloud takes it: the refusal is taken, and only now is the member invited again.
    forgetJoinRound()
    cloud.state.ackStatus = 200
    expect(await memberJoinsTick(new Date(), cloud.fetchImpl)).toBe('acknowledged')
    expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join.ackedAt).toBeInstanceOf(Date)
    cloudTooOld()
    expect((await inviteMember(shop, { memberId: String(shop.member._id) })).status).toBe(202)
    expect(await Outbox.findById(String(shop.member._id)).lean().exec()).toMatchObject({ state: 'queued' })
    expect((await Outbox.findById(String(shop.member._id)).lean().exec() as any).join).toBeUndefined()
    expect(await User.findById(shop.member._id).lean().exec()).toMatchObject({ identityId: shop.lena._id })
    expect(await Identity.exists({ _id: shop.lena._id })).not.toBeNull()
  })

  it('checks a re-invitation before it frees the spent item: a refused one leaves the item as it was', async () => {
    const shop = await aShop()
    cloudTooOld()
    const id = String(shop.member._id)
    expect((await inviteMember(shop, { memberId: id })).status).toBe(202)
    // Spent: recorded, and past its expiry with no join.
    await Outbox.updateOne({ _id: id }, { $set: { state: 'sent', attempts: 1, answer: { status: 200, state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() - 1000), mail: 'sent' } } })
    const spent = JSON.stringify(await Outbox.findById(id).lean().exec())
    for (const [body, code] of [[{ expiresInHours: 0 }, 'invalid_expiry'], [{ expiresInHours: 721 }, 'invalid_expiry'], [{ expiresInHours: 1.5 }, 'invalid_expiry'], [{ maxUses: 2 }, 'one_address']] as const) {
      const r = await inviteMember(shop, { memberId: id, ...body })
      expect({ body, answer: [r.status, r.body?.code] }).toEqual({ body, answer: [422, code] })
      expect(JSON.stringify(await Outbox.findById(id).lean().exec())).toBe(spent)
    }
    // A good one renews it.
    expect((await inviteMember(shop, { memberId: id, expiresInHours: 24 })).status).toBe(202)
    expect(await Outbox.findById(id).lean().exec()).toMatchObject({ state: 'queued' })
  })
})

// ── #1412: the person of several organisations, and the invitation the cloud may still hold ─────────

describe('B40 follow-ups (#1412), the server: a local person of several organisations is adopted in all of them at once, or in none', () => {
  /**
   * The shop, and a second organisation homed on the same server where Lena (the same local person) is a member too,
   * with its own administrator Bea and its own member's item at Lena's address.
   */
  async function twoShops() {
    const shop = await aShop()
    const two = await createTestOrg({ name: 'Shop Two', slug: `two-${randomBytes(3).toString('hex')}` } as any)
    await homeNewOrg(String(two._id))
    const bea: any = await Identity.create({ email: `bea-${randomBytes(3).toString('hex')}@two.test`, firstName: 'Bea', lastName: 'Two', isActive: true })
    const beaAdmin: any = await createTestUser(two._id, { role: 'admin', identityId: bea._id, email: bea.email } as any)
    const twoRole = await builtinRoleIdOf(two._id, 'member')
    const second: any = await createTestUser(two._id, { identityId: shop.lena._id, email: shop.lena.email, username: 'lena', roleId: twoRole, operatorCode: '0003' } as any)
    await heldItem(shop)
    await Outbox.create({
      _id: String(second._id), orgId: two._id, kind: 'invite', state: 'sent', nextAt: new Date(), attempts: 1,
      payload: { proposalId: String(second._id), orgId: String(two._id), inviterIid: String(bea._id), targetEmail: shop.lena.email, existingMember: true },
    })
    const joinTwo = (person: { iid: string; email: string }, over: Partial<MemberJoinItem> = {}) =>
      joinOf(shop, person, { orgId: String(two._id), userId: String(second._id), assignRoleId: twoRole, inviterUserId: String(beaAdmin._id), ...over })
    return { shop, two, second, bea, beaAdmin, joinTwo }
  }
  const joinOn = (id: unknown) => Outbox.findById(String(id)).lean().exec().then((i: any) => i?.join)

  it('both organisations accept: the person is adopted in both in one round, and the local person goes with their credentials', async () => {
    const { shop, second, joinTwo } = await twoShops()
    const iid = hex()
    const applied = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email }), joinTwo({ iid, email: shop.lena.email })])
    expect(applied.map(a => [a.verdict, (a as any).operatorCode])).toEqual([['adopt', '0007'], ['adopt', '0003']])
    expect(acknowledgementOf(applied).map(a => a.outcome)).toEqual(['joined', 'joined'])
    for (const id of [shop.member._id, second._id]) {
      expect(await User.findById(id).lean().exec()).toMatchObject({ identityId: asId(iid), email: shop.lena.email, username: 'lena', isActive: true })
      expect(await joinOn(id)).toMatchObject({ outcome: 'joined', iid })
    }
    expect(await User.findById(second._id).lean().exec()).toMatchObject({ operatorCode: '0003' })
    expect(await Identity.exists({ _id: shop.lena._id })).toBeNull()
    expect(await LocalCredential.countDocuments({ identityId: shop.lena._id })).toBe(0)
    expect(await User.countDocuments({ identityId: shop.lena._id })).toBe(0)
    // Each organisation's audit trail names its own membership's change.
    expect(await auditedChanges(shop.org._id, shop.member._id)).toEqual([{ field: 'identityId', oldValue: String(shop.lena._id), newValue: iid }])
    expect(await auditedChanges(second.orgId, second._id)).toEqual([{ field: 'identityId', oldValue: String(shop.lena._id), newValue: iid }])
    // The acknowledgements lost: the next round finds both present.
    expect((await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email }, { joinId: applied[0].joinId }), joinTwo({ iid, email: shop.lena.email }, { joinId: applied[1].joinId })])).map(a => a.verdict)).toEqual(['present', 'present'])
  })

  it('one accepts: nothing changes, the join waits (member_others), and the list names the other organisation only to who belongs to it', async () => {
    const { shop, two, second, bea, beaAdmin, joinTwo } = await twoShops()
    const iid = hex()
    const start = await snapshot()
    const first = joinOf(shop, { iid, email: shop.lena.email })
    for (let round = 0; round < 2; round++) {
      const [applied] = await applyMemberJoins([first])
      expect(applied).toMatchObject({ verdict: 'wait', why: 'member_others' })
      expect(acknowledgementOf([applied])).toEqual([])
    }
    expect(await snapshot()).toBe(start)
    expect(await joinOn(shop.member._id)).toMatchObject({ outcome: 'waiting', reason: 'member_others', iid, joinId: first.joinId })
    // Ana, the shop's administrator, is no member of Shop Two: she is told that one other organisation is to accept, not its name.
    const listAs = async (orgId: string, member: any, person: any) => ((await (await call(shop.app, 'GET', `/api/org/${orgId}/invite`, await bearerOf(member, person))).json()) as any).items as any[]
    const [asAna] = await listAs(shop.orgId, shop.admin, shop.ana)
    expect(asAna).toMatchObject({ state: 'join_waiting', reason: 'member_others', waitsFor: { orgs: [], others: 1 } })
    expect(JSON.stringify(asAna)).not.toContain('Shop Two')
    // An administrator of the shop who is a member of Shop Two as well sees its name.
    const both: any = await createTestUser(shop.org._id, { role: 'admin', identityId: bea._id, email: bea.email, username: 'bea' } as any)
    expect((await listAs(shop.orgId, both, bea)).find(i => i.id === String(shop.member._id))).toMatchObject({ waitsFor: { orgs: ['Shop Two'], others: 0 } })
    // Shop Two's own list: its item has no join yet, so it is just live.
    expect((await listAs(String(two._id), beaAdmin, bea)).find(i => i.id === String(second._id))?.state).toBe('active')
    // Shop Two's acceptance arrives in a later round: both are adopted then.
    const applied = await applyMemberJoins([first, joinTwo({ iid, email: shop.lena.email })])
    expect(applied.map(a => a.verdict)).toEqual(['adopt', 'adopt'])
    expect(await User.countDocuments({ identityId: asId(iid) })).toBe(2)
  })

  it('one withdraws: its join is refused (withdrawn), the other waits on, and nothing changes; invited and accepted again, both are adopted', async () => {
    const { shop, second, joinTwo } = await twoShops()
    const iid = hex()
    const start = await snapshot()
    const first = joinOf(shop, { iid, email: shop.lena.email })
    expect((await applyMemberJoins([first]))[0]).toMatchObject({ verdict: 'wait', why: 'member_others' })
    // Shop Two's administrator withdraws its invitation; Lena had accepted it already on lgrai.app.
    await Outbox.updateOne({ _id: String(second._id) }, { $set: { state: 'withdrawn', withdrawnAt: new Date() } })
    const secondJoin = joinTwo({ iid, email: shop.lena.email })
    const applied = await applyMemberJoins([first, secondJoin])
    expect(applied).toMatchObject([{ verdict: 'wait', why: 'member_others' }, { verdict: 'refuse', reason: 'withdrawn' }])
    expect(await snapshot()).toBe(start)
    expect(await joinOn(shop.member._id)).toMatchObject({ outcome: 'waiting', reason: 'member_others' })
    // The cloud took the refusal; Shop Two invites her again (a new item) and she accepts again: both are adopted.
    await Outbox.deleteOne({ _id: String(second._id) })
    await Outbox.create({
      _id: String(second._id), orgId: second.orgId, kind: 'invite', state: 'sent', nextAt: new Date(), attempts: 1,
      payload: { proposalId: String(second._id), orgId: String(second.orgId), inviterIid: hex(), targetEmail: shop.lena.email, existingMember: true },
    })
    expect((await applyMemberJoins([first, joinTwo({ iid, email: shop.lena.email })])).map(a => a.verdict)).toEqual(['adopt', 'adopt'])
  })

  it('different people of lgrai.app accept the two: both are refused (member_accounts_differ, a code of its own: mend 1, N5), and nothing changes', async () => {
    const { shop, second, joinTwo } = await twoShops()
    const start = await snapshot()
    const applied = await applyMemberJoins([joinOf(shop, { iid: hex(), email: shop.lena.email }), joinTwo({ iid: hex(), email: shop.lena.email })])
    expect(applied).toMatchObject([{ verdict: 'refuse', reason: 'member_accounts_differ' }, { verdict: 'refuse', reason: 'member_accounts_differ' }])
    expect(acknowledgementOf(applied).map(a => [a.outcome, a.reason])).toEqual([['refused', 'member_accounts_differ'], ['refused', 'member_accounts_differ']])
    expect(await snapshot()).toBe(start)
    for (const id of [shop.member._id, second._id]) expect(await joinOn(id)).toMatchObject({ outcome: 'refused', reason: 'member_accounts_differ' })
  })

  /** Runs `meanwhile` once, right after the round has read the join's item (`readJoin`'s look for another holder of the address). */
  function afterTheItemIsRead(meanwhile: () => Promise<unknown>) {
    const findOne = Identity.findOne
    let done = false
    ;(Identity as any).findOne = function (this: unknown, ...args: unknown[]) {
      const query = (findOne as any).apply(this, args)
      if (done || !(args[0] as any)?.email) return query
      done = true
      return { lean: () => ({ exec: async () => { const read = await query.lean().exec(); await meanwhile(); return read } }) }
    }
    return () => { ;(Identity as any).findOne = findOne }
  }
  /** Runs `meanwhile` once, right after the round has read the person's memberships (`decideTogether`). */
  function afterTheMembershipsAreRead(meanwhile: () => Promise<unknown>) {
    const find = User.find
    let done = false
    ;(User as any).find = function (this: unknown, ...args: unknown[]) {
      const query = (find as any).apply(this, args)
      if (done || !(args[0] as any)?.identityId || 'orgId' in (args[0] as any)) return query
      done = true
      return { lean: () => ({ exec: async () => { const read = await query.lean().exec(); await meanwhile(); return read } }) }
    }
    return () => { ;(User as any).find = find }
  }
  const withdraw = (id: unknown) => Outbox.updateOne({ _id: String(id) }, { $set: { state: 'withdrawn', withdrawnAt: new Date() } })

  it('an invitation withdrawn between the round\'s read and the adoption ends it with nothing written; the next round refuses it (withdrawn) (mend 1, N4, alone)', async () => {
    // Alone: the shop's own member, who holds no other membership.
    const shop = await aShop()
    await heldItem(shop)
    const iid = hex()
    const start = await snapshot()
    const restore = afterTheItemIsRead(() => withdraw(shop.member._id))
    let applied: Awaited<ReturnType<typeof applyMemberJoins>>
    try {
      applied = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })])
    } finally { restore() }
    expect(applied.map(a => [a.verdict, (a as any).why, (a as any).detail])).toEqual([['wait', 'failed', 'the invitation was withdrawn meanwhile']])
    expect(await snapshot()).toBe(start)
    expect(await joinOn(shop.member._id)).toBeUndefined()
    expect((await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })]))[0]).toMatchObject({ verdict: 'refuse', reason: 'withdrawn' })
    expect(await snapshot()).toBe(start)
  })

  it('an invitation withdrawn between the round\'s read and the adoption ends it for the whole group with nothing written; the next round refuses it (withdrawn), the other waits (mend 1, N4, in a group)', async () => {
    // Shop Two's invitation is withdrawn after the round read the person's memberships.
    const two = await twoShops()
    const iid = hex()
    const start = await snapshot()
    let applied: Awaited<ReturnType<typeof applyMemberJoins>>
    const both = () => [joinOf(two.shop, { iid, email: two.shop.lena.email }), two.joinTwo({ iid, email: two.shop.lena.email })]
    const restore = afterTheMembershipsAreRead(() => withdraw(two.second._id))
    try {
      applied = await applyMemberJoins(both())
    } finally { restore() }
    expect(applied.map(a => [a.verdict, (a as any).why, (a as any).detail])).toEqual([
      ['wait', 'failed', 'the invitation was withdrawn meanwhile'], ['wait', 'failed', 'the invitation was withdrawn meanwhile'],
    ])
    expect(await snapshot()).toBe(start)
    expect(await joinOn(two.second._id)).toBeUndefined()
    expect(await User.countDocuments({ identityId: asId(iid) })).toBe(0)
    expect((await applyMemberJoins(both())).map(a => [a.verdict, (a as any).why ?? (a as any).reason])).toEqual([['wait', 'member_others'], ['refuse', 'withdrawn']])
    expect(await snapshot()).toBe(start)
  })

  it('a join\'s outcome is recorded only on the item it was decided by: one put in its place meanwhile keeps none (mend 1, N3)', async () => {
    const shop = await aShop()
    await heldItem(shop)
    const id = String(shop.member._id)
    // The round reads the item, then the item is replaced (a renewal put in its place: the same id, a new invitation).
    const restore = afterTheItemIsRead(async () => {
      const now = new Date(Date.now() + 1000)
      await Outbox.replaceOne({ _id: id }, { _id: id, orgId: shop.org._id, kind: 'invite', state: 'queued', attempts: 0, nextAt: now, createdAt: now, updatedAt: now,
        payload: { proposalId: id, orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: shop.lena.email, existingMember: true } }, { timestamps: false } as any)
    })
    let applied: Awaited<ReturnType<typeof applyMemberJoins>>
    try {
      // Not proven: the join is refused, and the refusal was decided by the old item.
      applied = await applyMemberJoins([joinOf(shop, { iid: hex(), email: shop.lena.email }, { addressProven: false })])
    } finally { restore() }
    expect(applied[0]).toMatchObject({ verdict: 'refuse', reason: 'address_unproven' })
    expect(await Outbox.findById(id).lean().exec()).toMatchObject({ state: 'queued' })
    expect(await joinOn(id)).toBeUndefined()
    // Read as it is, the next round's record lands.
    const j = joinOf(shop, { iid: hex(), email: shop.lena.email }, { addressProven: false })
    await applyMemberJoins([j])
    expect(await joinOn(id)).toMatchObject({ outcome: 'refused', reason: 'address_unproven', joinId: j.joinId })
  })

  it('the list counts the member\'s other ACTIVE memberships the viewer is no member of, whether they accepted or not, and says when none is left (mend 1, N2)', async () => {
    const { shop, second, joinTwo } = await twoShops()
    const iid = hex()
    await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })])
    const listAs = async () => ((await (await call(shop.app, 'GET', `/api/org/${shop.orgId}/invite`, await bearerOf(shop.admin, shop.ana))).json()) as any).items as any[]
    expect((await listAs())[0]).toMatchObject({ state: 'join_waiting', reason: 'member_others', waitsFor: { orgs: [], others: 1 } })
    // Shop Two's acceptance, waiting in its turn (a membership made meanwhile keeps both waiting): Ana's count does not move.
    const thirdRow = { _id: new mongoose.Types.ObjectId() }
    await User.collection.insertOne({ ...thirdRow, orgId: new mongoose.Types.ObjectId(), identityId: shop.lena._id, email: shop.lena.email, username: 'lena3', isActive: true } as any)
    const applied = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email }), joinTwo({ iid, email: shop.lena.email })])
    expect(applied.map(a => (a as any).why)).toEqual(['member_others', 'member_others'])
    expect(await joinOn(second._id)).toMatchObject({ outcome: 'waiting', reason: 'member_others', iid })
    expect((await listAs())[0].waitsFor).toEqual({ orgs: [], others: 2 })
    // Inactive memberships are not counted, but they still hold the wait: the list flags them, and never says nobody is left.
    // (Raw: the third organisation is not homed here, as in the test of a membership made meanwhile.)
    await User.collection.updateMany({ _id: { $in: [second._id, thirdRow._id] } }, { $set: { isActive: false } })
    expect((await listAs())[0].waitsFor).toEqual({ orgs: [], others: 0, inactive: true })
    // Truly nothing left: no other membership at all.
    await User.collection.deleteMany({ _id: { $in: [second._id, thirdRow._id] } })
    expect((await listAs())[0].waitsFor).toEqual({ orgs: [], others: 0 })
  })

  it('an inactive membership in another organisation keeps the join waiting (fail closed), and the list says it waits for the person\'s other memberships, with no number (mend 1)', async () => {
    const { shop, second, bea } = await twoShops()
    await User.updateOne({ _id: second._id }, { $set: { isActive: false } })
    const iid = hex()
    const start = await snapshot()
    for (let round = 0; round < 2; round++) {
      expect((await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email })]))[0]).toMatchObject({ verdict: 'wait', why: 'member_others' })
    }
    expect(await snapshot()).toBe(start)
    const listAs = async (member: any, person: any) => ((await (await call(shop.app, 'GET', `/api/org/${shop.orgId}/invite`, await bearerOf(member, person))).json()) as any).items as any[]
    expect((await listAs(shop.admin, shop.ana))[0]).toMatchObject({ state: 'join_waiting', reason: 'member_others', waitsFor: { orgs: [], others: 0, inactive: true } })
    // A viewer who is a member of Shop Two is told no more: the inactive membership is not named there either.
    const both: any = await createTestUser(shop.org._id, { role: 'admin', identityId: bea._id, email: bea.email, username: 'bea' } as any)
    expect((await listAs(both, bea)).find(i => i.id === String(shop.member._id))?.waitsFor).toEqual({ orgs: [], others: 0, inactive: true })
  })

  it('a membership of the person made meanwhile ends the adoption with nothing written, and the next round decides again', async () => {
    const { shop, joinTwo } = await twoShops()
    const iid = hex()
    const third = await createTestOrg({ slug: `three-${randomBytes(3).toString('hex')}` } as any)
    await homeNewOrg(String(third._id))
    // After the round read the person's memberships, a third one is made.
    const find = User.find
    let made = false
    ;(User as any).find = function (this: unknown, ...args: unknown[]) {
      const query = (find as any).apply(this, args)
      if (!made && (args[0] as any)?.identityId && !('orgId' in (args[0] as any))) {
        made = true
        return { lean: () => ({ exec: async () => {
          const read = await query.lean().exec()
          await User.collection.insertOne({ _id: new mongoose.Types.ObjectId(), orgId: third._id, identityId: shop.lena._id, email: shop.lena.email, username: 'lena3', isActive: true } as any)
          return read
        } }) }
      }
      return query
    }
    const start = await snapshot()
    let applied: Awaited<ReturnType<typeof applyMemberJoins>>
    try {
      applied = await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email }), joinTwo({ iid, email: shop.lena.email })])
    } finally {
      ;(User as any).find = find
    }
    expect(applied.map(a => [a.verdict, (a as any).why ?? (a as any).reason, (a as any).detail])).toEqual([
      ['wait', 'failed', 'the member\'s memberships changed meanwhile'], ['wait', 'failed', 'the member\'s memberships changed meanwhile'],
    ])
    expect(await User.countDocuments({ identityId: shop.lena._id })).toBe(3)
    expect(await Identity.exists({ _id: shop.lena._id })).not.toBeNull()
    expect(JSON.parse(await snapshot()).users.length).toBe(JSON.parse(start).users.length + 1)
    // The next round sees the third membership, which has no join: both wait.
    expect((await applyMemberJoins([joinOf(shop, { iid, email: shop.lena.email }), joinTwo({ iid, email: shop.lena.email })])).map(a => (a as any).why)).toEqual(['member_others', 'member_others'])
  })
})

describe('B40 follow-ups (#1412), the server: a member\'s invitation the cloud may still hold is renewed, its revoke first', () => {
  /** The cloud's relay routes, faked: what the server posted, in order, and how the revoke is answered. */
  function aRelay() {
    const state = { revoke: 'revoked' as 'revoked' | 'down', calls: [] as string[] }
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = new URL(String(url))
      if (u.origin !== 'https://lgrai.test') return realFetch(url, init)
      const body = JSON.parse(init.body ?? '{}')
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
      if (u.pathname === '/api/node/v1/relay/invites/revoke') {
        state.calls.push(`revoke:${body.proposalId}`)
        return state.revoke === 'down' ? new Response('down', { status: 503 }) : json(200, { state: 'revoked' })
      }
      if (u.pathname === '/api/node/v1/relay/invites') {
        state.calls.push(`invite:${body.proposalId}:${body.existingMember === true ? 'member' : 'plain'}:${body.expiresInHours ?? ''}`)
        return json(200, { state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() + 86_400_000), mail: 'sent' })
      }
      return new Response('not found', { status: 404 })
    }) as any
    return state
  }
  const itemOf = (id: string) => Outbox.findById(id).lean().exec() as Promise<any>

  const renewable: Array<[string, () => Record<string, unknown>, Record<string, 1>]> = [
    ['withdrawn, its revoke owed', () => ({ state: 'withdrawn', withdrawnAt: new Date(), attempts: 1, revoke: { state: 'owed', byIid: hex(), attempts: 2, nextAt: new Date() } }), { answer: 1 }],
    // Given up 50 days ago: asked again, and its 45 days count from now.
    ['withdrawn, its revoke never answered', () => ({ state: 'withdrawn', withdrawnAt: new Date(Date.now() - 50 * 86_400_000), attempts: 1, revoke: { state: 'given_up', byIid: hex(), attempts: 9, nextAt: new Date() } }), { answer: 1 }],
    ['never answered for good', () => ({ state: 'failed', attempts: 3 }), { answer: 1 }],
  ]
  for (const [why, setOf, unset] of renewable) {
    it(`${why}: the new one waits for the revoke, then goes, and the revoke never follows it`, async () => {
      const set = setOf()
      const shop = await aShop()
      const id = String(shop.member._id)
      cloudTooOld()
      expect((await inviteMember(shop, { memberId: id })).status).toBe(202)
      await Outbox.updateOne({ _id: id }, { $set: set, $unset: unset })
      // lgrai.app is down: the renewal is kept, the revoke owed, and nothing new is proposed.
      const relay = aRelay()
      relay.revoke = 'down'
      const r = await inviteMember(shop, { memberId: id, expiresInHours: 48 })
      expect({ why, answer: [r.status, r.body?.state, r.body?.reason] }).toEqual({ why, answer: [202, 'waiting', 'revoke_first'] })
      const kept = await itemOf(id)
      expect({ why, kept: [kept.state, kept.revoke.state, kept.renewal.payload.existingMember, kept.renewal.payload.expiresInHours] }).toEqual({ why, kept: ['withdrawn', 'owed', true, 48] })
      expect(relay.calls.every(c => c.startsWith('revoke:'))).toBe(true)
      // The outbox's tick while the revoke is owed proposes nothing either.
      await Outbox.updateOne({ _id: id }, { $set: { 'revoke.nextAt': new Date() } })
      await outboxTick()
      expect({ why, calls: relay.calls.filter(c => !c.startsWith('revoke:')) }).toEqual({ why, calls: [] })
      expect((await itemOf(id)).state).toBe('withdrawn')
      // Not given up at once, whatever the withdrawal's age.
      await giveUp()
      expect((await itemOf(id)).revoke.state).toBe('owed')
      // The list says so.
      const list = ((await (await call(shop.app, 'GET', `/api/org/${shop.orgId}/invite`, await bearerOf(shop.admin, shop.ana))).json()) as any).items as any[]
      expect(list[0]).toMatchObject({ state: 'withdrawn', revoke: 'owed', renewal: true })
      // lgrai.app answers: the revoke goes first, then the new invitation, and nothing after it.
      relay.revoke = 'revoked'
      relay.calls.length = 0
      await Outbox.updateOne({ _id: id }, { $set: { 'revoke.nextAt': new Date() } })
      await outboxTick()
      expect({ why, calls: relay.calls }).toEqual({ why, calls: [`revoke:${id}`, `invite:${id}:member:48`] })
      const renewed = await itemOf(id)
      expect({ why, renewed: [renewed.state, renewed.revoke, renewed.renewal, renewed.withdrawnAt, renewed.payload.expiresInHours] }).toEqual({ why, renewed: ['sent', undefined, undefined, undefined, 48] })
      expect(await revokeOne()).toBe('idle')
      await outboxTick()
      expect(relay.calls).toHaveLength(2)
    })
  }

  it('renewed in the request when lgrai.app answers at once: the revoke, then the invitation, recorded', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    cloudTooOld()
    expect((await inviteMember(shop, { memberId: id })).status).toBe(202)
    await Outbox.updateOne({ _id: id }, { $set: { state: 'failed', attempts: 2 } })
    const relay = aRelay()
    const r = await inviteMember(shop, { memberId: id })
    expect([r.status, r.body?.state, r.body?.id]).toEqual([200, 'recorded', id])
    expect(r.body).not.toHaveProperty('link')
    expect(relay.calls).toEqual([`revoke:${id}`, `invite:${id}:member:`])
    expect((await itemOf(id)).state).toBe('sent')
  })

  it('a renewal is withdrawn in its turn, and a live or accepted invitation is still member_invited', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    cloudTooOld()
    expect((await inviteMember(shop, { memberId: id })).status).toBe(202)
    await Outbox.updateOne({ _id: id }, { $set: { state: 'withdrawn', attempts: 1, revoke: { state: 'owed', byIid: hex(), attempts: 1, nextAt: new Date(Date.now() + 3_600_000) } } })
    expect((await inviteMember(shop, { memberId: id })).body?.reason).toBe('revoke_first')
    const withdraw = await call(shop.app, 'DELETE', `/api/org/${shop.orgId}/invite/${id}`, await bearerOf(shop.admin, shop.ana))
    expect(withdraw.status).toBe(200)
    expect(await itemOf(id)).toMatchObject({ state: 'withdrawn', revoke: { state: 'owed' } })
    expect((await itemOf(id)).renewal).toBeUndefined()
    for (const set of [
      { state: 'sent', revoke: null, answer: { status: 200, state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() + 86_400_000), mail: 'sent' } },
      { state: 'withdrawn', revoke: { state: 'owed', byIid: hex(), attempts: 1, nextAt: new Date() }, join: { outcome: 'waiting', at: new Date(), reason: 'member_others', joinId: hex(), iid: hex() } },
    ]) {
      await Outbox.updateOne({ _id: id }, { $set: set })
      expect((await inviteMember(shop, { memberId: id })).body?.code).toBe('member_invited')
    }
  })
})

describe('#1412 mend 1, the server: a withdrawal lgrai.app did not confirm, and a wait lgrai.app ended', () => {
  /**
   * lgrai.app, faked: the revoke answered as `state.revoke` says, the accepted joins it lists (`state.joins`), and each
   * acknowledgement taken (the join is listed no more) unless `state.ackDown`. `state.calls`: what the server posted.
   */
  function aCloud() {
    const state = { revoke: 'already_accepted' as 'already_accepted' | 'revoked', joins: [] as MemberJoinItem[], ackDown: false, calls: [] as string[] }
    const fetchImpl = (async (url: any, init: any = {}) => {
      const u = new URL(String(url))
      if (u.origin !== 'https://lgrai.test') return realFetch(url, init)
      const body = JSON.parse(init.body ?? '{}')
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
      if (u.pathname === '/api/node/v1/relay/invites/revoke') {
        state.calls.push(`revoke:${body.proposalId}`)
        return state.revoke === 'revoked' ? json(200, { state: 'revoked' }) : json(409, { code: 'already_accepted', message: 'accepted' })
      }
      if (u.pathname === '/api/node/v1/relay/invites') {
        state.calls.push(`invite:${body.proposalId}`)
        return json(200, { state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() + 86_400_000), mail: 'sent' })
      }
      if (u.pathname === '/api/node/v1/member-joins') return json(200, { items: state.joins })
      if (u.pathname === '/api/node/v1/member-joins/ack') {
        if (state.ackDown) return new Response('down', { status: 503 })
        const results = body.items.map((i: any) => ({ joinId: i.joinId, result: 'moved', state: i.outcome, ...(i.reason ? { reason: i.reason } : {}) }))
        state.joins = state.joins.filter(j => !body.items.some((i: any) => i.joinId === j.joinId))
        return json(200, { acked: results.length, results })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch
    globalThis.fetch = fetchImpl
    return { state, fetchImpl }
  }
  const itemOf = (id: string) => Outbox.findById(id).lean().exec() as Promise<any>
  const listOf = async (shop: Shop) => ((await (await call(shop.app, 'GET', `/api/org/${shop.orgId}/invite`, await bearerOf(shop.admin, shop.ana))).json()) as any).items as any[]
  const round = async (fetchImpl: typeof fetch) => { forgetJoinRound(); return memberJoinsTick(new Date(), fetchImpl) }

  it('P1: a renewal whose revoke lgrai.app answers already_accepted waits; the old acceptance, listed after, is refused (withdrawn) and never adopted; once the refusal is taken the renewal goes', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    await heldItem(shop)
    // Withdrawn while lgrai.app was out of reach: the revoke owed. Meanwhile Lena accepted the OLD invitation there (J1).
    await Outbox.updateOne({ _id: id }, { $set: { state: 'withdrawn', withdrawnAt: new Date(), withdrawnBy: String(shop.admin._id), attempts: 1, revoke: { state: 'owed', byIid: String(shop.ana._id), attempts: 1, nextAt: new Date() } }, $unset: { answer: 1 } })
    const j1 = joinOf(shop, { iid: hex(), email: shop.lena.email })
    const { state: cloud, fetchImpl } = aCloud()
    const start = await snapshot()
    // The renewal: the revoke goes at once and is answered already_accepted. Nothing new is proposed.
    const r = await inviteMember(shop, { memberId: id })
    expect([r.status, r.body?.state, r.body?.reason]).toEqual([202, 'waiting', 'accepted_first'])
    expect(cloud.calls).toEqual([`revoke:${id}`])
    expect(await itemOf(id)).toMatchObject({ state: 'withdrawn', revoke: { state: 'done', answer: { code: 'already_accepted' } }, renewal: { payload: { proposalId: id, existingMember: true } } })
    expect((await listOf(shop))[0]).toMatchObject({ state: 'withdrawn', renewal: true, renewalReason: 'accepted_first' })
    await outboxTick()
    expect(cloud.calls).toEqual([`revoke:${id}`])
    // The round lists J1; its acknowledgement is lost: refused (withdrawn), adopted never, and the renewal still waits.
    cloud.joins = [j1]
    cloud.ackDown = true
    await round(fetchImpl)
    expect((await itemOf(id)).join).toMatchObject({ outcome: 'refused', reason: 'withdrawn', joinId: j1.joinId })
    expect((await itemOf(id)).join.ackedAt).toBeUndefined()
    await outboxTick()
    expect(cloud.calls).toEqual([`revoke:${id}`])
    // Invited again meanwhile: the renewal is replaced, and still waits.
    expect((await inviteMember(shop, { memberId: id, expiresInHours: 48 })).body?.reason).toBe('accepted_first')
    expect((await itemOf(id)).renewal.payload.expiresInHours).toBe(48)
    // lgrai.app takes the refusal: the item is spent, and the next tick sends the renewal in its place.
    cloud.ackDown = false
    await round(fetchImpl)
    expect((await itemOf(id)).join.ackedAt).toBeInstanceOf(Date)
    await outboxTick()
    expect(cloud.calls).toEqual([`revoke:${id}`, `invite:${id}`])
    const renewed = await itemOf(id)
    expect([renewed.state, renewed.join, renewed.renewal, renewed.revoke, renewed.payload.expiresInHours]).toEqual(['sent', undefined, undefined, undefined, 48])
    // Lena's membership is her local person's all along.
    expect(await snapshot()).toBe(start)
    expect(String((await User.findById(id).lean().exec() as any).identityId)).toBe(String(shop.lena._id))
  })

  it('P0: a plain re-invitation after a revoke answered already_accepted waits as well; the acceptance listed after it is refused (withdrawn), never adopted', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    await heldItem(shop)
    await Outbox.updateOne({ _id: id }, { $set: { state: 'withdrawn', withdrawnAt: new Date(), attempts: 1, revoke: { state: 'done', byIid: String(shop.ana._id), attempts: 1, answer: { status: 409, code: 'already_accepted' }, doneAt: new Date() } }, $unset: { answer: 1 } })
    const { state: cloud, fetchImpl } = aCloud()
    const start = await snapshot()
    const r = await inviteMember(shop, { memberId: id })
    expect([r.status, r.body?.state, r.body?.reason]).toEqual([202, 'waiting', 'accepted_first'])
    expect(cloud.calls).toEqual([])
    const j1 = joinOf(shop, { iid: hex(), email: shop.lena.email })
    expect((await applyMemberJoins([j1]))[0]).toMatchObject({ verdict: 'refuse', reason: 'withdrawn' })
    expect(await snapshot()).toBe(start)
    // Then the item frees once the refusal is taken, and the renewal goes.
    cloud.joins = [j1]
    await round(fetchImpl)
    await outboxTick()
    expect(cloud.calls).toEqual([`invite:${id}`])
    expect((await itemOf(id)).state).toBe('sent')
    expect(await snapshot()).toBe(start)
  })

  it('P2: a wait lgrai.app ended (30 days) holds the member no more: listed as ended, with nobody to wait for, and the member is invited again', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    await heldItem(shop)
    const waited = (days: number) => Outbox.updateOne({ _id: id }, { $set: {
      answer: { status: 200, state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() - (days - 7) * 86_400_000), mail: 'sent' },
      join: { outcome: 'waiting', at: new Date(Date.now() - days * 86_400_000), reason: 'member_others', joinId: hex(), iid: hex() },
    } })
    cloudTooOld()
    // Inside the cloud's 30 days it still stands.
    await waited(29)
    expect((await inviteMember(shop, { memberId: id })).body?.code).toBe('member_invited')
    await waited(31)
    const [listed] = await listOf(shop)
    expect(listed).toMatchObject({ state: 'join_waiting', reason: 'member_others', ended: true })
    expect(listed.waitsFor).toBeUndefined()
    const again = await inviteMember(shop, { memberId: id })
    expect([again.status, again.body?.state, again.body?.reason]).toEqual([202, 'waiting', 'cloud_too_old'])
    expect(await itemOf(id)).toMatchObject({ state: 'queued', payload: { existingMember: true } })
    expect((await itemOf(id)).join).toBeUndefined()
  })

  it('R1 (mend 2, F1): a withdrawal answered already_accepted whose join this server never recorded frees the member a day past the cloud\'s 30 days, renewed or invited plainly; before that day it waits', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    await heldItem(shop)
    const { state: cloud } = aCloud()
    const answeredAgo = (ms: number) => Outbox.updateOne({ _id: id }, {
      $set: { state: 'withdrawn', withdrawnAt: new Date(Date.now() - ms), attempts: 1, revoke: { state: 'done', byIid: String(shop.ana._id), attempts: 1, nextAt: new Date(Date.now() - ms), answer: { status: 409, code: 'already_accepted' }, doneAt: new Date(Date.now() - ms) } },
      $unset: { answer: 1, join: 1, renewal: 1 },
    })
    const start = await snapshot()
    // Inside the cloud's 30 days and the day's margin the old join may still be listed: the renewal waits.
    await answeredAgo(JOIN_GONE_MS - 3_600_000)
    const r = await inviteMember(shop, { memberId: id })
    expect([r.status, r.body?.reason]).toEqual([202, 'accepted_first'])
    expect(await renewSpentItems()).toBe(0)
    await outboxTick()
    expect(cloud.calls).toEqual([])
    // A day past the cloud's 30 days that join is gone there: the next tick puts the renewal in the item's place.
    await Outbox.updateOne({ _id: id }, { $set: { 'revoke.doneAt': new Date(Date.now() - JOIN_GONE_MS - 60_000) } })
    expect((await listOf(shop))[0]).toMatchObject({ state: 'withdrawn', renewal: true, renewalReason: 'accepted_first' })
    await outboxTick()
    expect(cloud.calls).toEqual([`invite:${id}`])
    const renewed = await itemOf(id)
    expect([renewed.state, renewed.revoke, renewed.renewal, renewed.join]).toEqual(['sent', undefined, undefined, undefined])
    // Withdrawn so 40 days ago, with no renewal kept: a plain re-invitation is proposed in the request.
    await answeredAgo(40 * 86_400_000)
    const again = await inviteMember(shop, { memberId: id })
    expect([again.status, again.body?.state]).toEqual([200, 'recorded'])
    expect(cloud.calls).toEqual([`invite:${id}`, `invite:${id}`])
    expect(await snapshot()).toBe(start)
  })

  it('N3 (mend 2): a wait, and an acceptance before a withdrawal, end here only a day past the cloud\'s 30 days: a master\'s clock moved forward never ends one the cloud still lists', async () => {
    const at = new Date('2026-11-01T00:00:00.000Z')
    const edge = at.getTime() + JOIN_WAIT_MS + 86_400_000
    const waiting = { outcome: 'waiting', at, reason: 'member_others' }
    expect([waitEnded(waiting, new Date(at.getTime() + JOIN_WAIT_MS)), waitEnded(waiting, new Date(edge - 1)), waitEnded(waiting, new Date(edge))]).toEqual([false, false, true])
    const accepted = { state: 'done', answer: { status: 409, code: 'already_accepted' }, doneAt: at }
    expect([acceptanceGone(accepted, new Date(at.getTime() + JOIN_WAIT_MS)), acceptanceGone(accepted, new Date(edge - 1)), acceptanceGone(accepted, new Date(edge))]).toEqual([false, false, true])
    // Through the route and the list: 30 days and 23 hours stand; a minute past the day, the member is invited again.
    const shop = await aShop()
    const id = String(shop.member._id)
    await heldItem(shop)
    const waited = (ms: number) => Outbox.updateOne({ _id: id }, { $set: {
      answer: { status: 200, state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() - ms + 7 * 86_400_000), mail: 'sent' },
      join: { outcome: 'waiting', at: new Date(Date.now() - ms), reason: 'member_others', joinId: hex(), iid: hex() },
    } })
    cloudTooOld()
    await waited(JOIN_GONE_MS - 3_600_000)
    expect((await inviteMember(shop, { memberId: id })).body?.code).toBe('member_invited')
    expect((await listOf(shop))[0].ended).toBeUndefined()
    await waited(JOIN_GONE_MS + 60_000)
    expect((await listOf(shop))[0]).toMatchObject({ state: 'join_waiting', ended: true })
    expect((await inviteMember(shop, { memberId: id })).status).toBe(202)
    expect(await itemOf(id)).toMatchObject({ state: 'queued' })
  })

  it('N2 (mend 2): a stale listing never adopts an old acceptance onto the invitation made in its place; one the master\'s clock puts up to 5 minutes before its item is adopted', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    await heldItem(shop)
    const made = new Date((await itemOf(id)).createdAt).getTime()
    // J1 accepted the old invitation 6 minutes before the item under the id was made, and was listed then.
    const j1 = joinOf(shop, { iid: hex(), email: shop.lena.email }, { acceptedAt: new Date(made - 6 * 60_000) })
    const start = await snapshot()
    const [applied] = await applyMemberJoins([j1])
    expect(applied).toMatchObject({ verdict: 'wait', why: 'failed', detail: 'the invitation was made after this join was accepted' })
    expect(await snapshot()).toBe(start)
    expect((await itemOf(id)).join).toBeUndefined()
    // 4 minutes before it: inside the clocks' tolerance (a master's clock a few minutes fast), adopted.
    const j2 = joinOf(shop, { iid: hex(), email: shop.lena.email }, { acceptedAt: new Date(made - 4 * 60_000) })
    expect((await applyMemberJoins([j2]))[0]).toMatchObject({ verdict: 'adopt' })
    expect((await itemOf(id)).join).toMatchObject({ outcome: 'joined', joinId: j2.joinId })
    expect(JOIN_CLOCK_SKEW_MS).toBe(5 * 60_000)
  })

  it('mend 2 (ruling 2): a join refused here whose acknowledgement was lost frees the member once the cloud has ended it (JOIN_GONE_MS), invited plainly or renewed; before, it stands', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    await heldItem(shop)
    const { state: cloud } = aCloud()
    const refusedAgo = (ms: number, reason = 'address_unproven') => Outbox.updateOne({ _id: id }, { $set: { join: { outcome: 'refused', at: new Date(Date.now() - ms), reason, joinId: hex(), iid: hex() } } })
    // Plain: the refusal never taken stands while the cloud may still list the join.
    await refusedAgo(JOIN_GONE_MS - 3_600_000)
    expect((await inviteMember(shop, { memberId: id })).body?.code).toBe('member_invited')
    await refusedAgo(JOIN_GONE_MS + 60_000)
    const r = await inviteMember(shop, { memberId: id })
    expect([r.status, r.body?.state]).toEqual([200, 'recorded'])
    expect(cloud.calls).toEqual([`invite:${id}`])
    // Renewed: withdrawn, its revoke answered already_accepted, the old join refused (withdrawn) and never taken.
    await Outbox.updateOne({ _id: id }, { $set: {
      state: 'withdrawn', withdrawnAt: new Date(), attempts: 1,
      revoke: { state: 'done', byIid: String(shop.ana._id), attempts: 1, nextAt: new Date(), answer: { status: 409, code: 'already_accepted' }, doneAt: new Date() },
    }, $unset: { answer: 1 } })
    await refusedAgo(JOIN_GONE_MS - 3_600_000, 'withdrawn')
    const kept = await inviteMember(shop, { memberId: id })
    expect([kept.status, kept.body?.reason]).toEqual([202, 'accepted_first'])
    await outboxTick()
    expect(cloud.calls).toEqual([`invite:${id}`])
    await Outbox.updateOne({ _id: id }, { $set: { 'join.at': new Date(Date.now() - JOIN_GONE_MS - 60_000) } })
    await outboxTick()
    expect(cloud.calls).toEqual([`invite:${id}`, `invite:${id}`])
    const renewed = await itemOf(id)
    expect([renewed.state, renewed.join, renewed.renewal, renewed.revoke]).toEqual(['sent', undefined, undefined, undefined])
  })

  it('mend 2: the tick puts the oldest renewals in place first, so 50 that still wait never hold one behind them for good', async () => {
    const shop = await aShop()
    const payload = (id: string) => ({ proposalId: id, orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: `m-${id}@shop.test`, existingMember: true })
    const renewal = (id: string, minutesAgo: number) => ({ payload: payload(id), by: String(shop.admin._id), at: new Date(Date.now() - minutesAgo * 60_000) })
    // 50 newer renewals whose revoke is still owed (they wait), first in the collection ...
    const waiting = Array.from({ length: 50 }, () => hex())
    await Outbox.insertMany(waiting.map(id => ({
      _id: id, orgId: shop.org._id, kind: 'invite', state: 'withdrawn', nextAt: new Date(), attempts: 1, payload: payload(id),
      revoke: { state: 'owed', byIid: hex(), attempts: 0, nextAt: new Date(Date.now() + 86_400_000) }, renewal: renewal(id, 1),
    })))
    // ... and an older one, after them, whose revoke lgrai.app confirmed.
    const spent = hex()
    await Outbox.create({
      _id: spent, orgId: shop.org._id, kind: 'invite', state: 'withdrawn', nextAt: new Date(), attempts: 1, payload: payload(spent),
      revoke: { state: 'done', byIid: hex(), attempts: 1, nextAt: new Date(), answer: { status: 200, state: 'revoked' }, doneAt: new Date() }, renewal: renewal(spent, 60),
    })
    expect(await renewSpentItems()).toBe(1)
    expect(await itemOf(spent)).toMatchObject({ state: 'queued', payload: { proposalId: spent } })
    expect(await Outbox.countDocuments({ renewal: { $exists: true } })).toBe(50)
  })
})

// ── Across a cloud and a server ──────────────────────────────────────────────────────────────────

type Side = 'cloud' | 'server'

/**
 * The cloud's database and the server's, one at a time in the test's: what the other side holds waits in memory
 * while one acts. The server reaches the cloud through `cloud`, its fetch: its own app, in its own database.
 */
function twoSides(s: Server, serverToken: string) {
  const held: Record<Side, Map<string, any[]>> = { cloud: new Map(), server: new Map() }
  let here: Side = 'cloud'
  async function enter(side: Side) {
    if (side === here) return
    const db = mongoose.connection.db!
    const out = new Map<string, any[]>()
    for (const c of await db.collections()) {
      const docs = await c.find({}).toArray()
      if (!docs.length) continue
      out.set(c.collectionName, docs)
      await c.deleteMany({})
    }
    held[here] = out
    for (const [name, docs] of held[side]) await db.collection(name).insertMany(docs)
    if (side === 'server') {
      Object.assign(config.node, { role: 'master', id: s.nodeId })
      Object.assign(config.outbox, { tokenFile: serverToken })
    } else {
      Object.assign(config.node, { role: SAVED.role, id: SAVED.id })
      Object.assign(config.outbox, { tokenFile: SAVED.tokenFile })
    }
    forgetAllHomes()
    here = side
  }
  const cloud = (async (url: any, init: any = {}) => {
    const u = new URL(String(url))
    if (u.origin !== 'https://lgrai.test') return realFetch(url, init)
    const back = here
    await enter('cloud')
    try {
      const res = await s.app.handle(new Request(`http://localhost${u.pathname}${u.search}`, { method: init.method ?? 'GET', headers: init.headers, body: init.body }))
      return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } })
    } finally {
      await enter(back)
    }
  }) as typeof fetch
  return { enter, cloud }
}

describe('B40, across a cloud and a server', () => {
  it('a person made at the shop before B29: invited by the membership they hold, accepted on the cloud, the one membership kept on both sides', async () => {
    const s = await aLinkedServer()
    const memberRole = await builtinRoleIdOf(s.oid, 'member')
    const lenaEmail = `lena-${randomBytes(3).toString('hex')}@shop.test`
    // The cloud: the server's pages brought Lena's membership, naming a person it never linked. It holds no account of hers.
    const held = heldMembership(s, memberRole)
    await sendPage(s, [held])
    expect(await unsanctioned(s)).toBe(1)
    expect(await copyOf(held._id)).toMatchObject({ email: `${String(held._id)}@inert.invalid` })
    const moved = {
      orgs: await Org.collection.find({ _id: s.oid }).toArray(),
      roles: await Role.collection.find({ orgId: s.oid }).toArray(),
      identities: await Identity.collection.find({ _id: s.ana._id }).toArray(),
      users: await User.collection.find({ _id: s.anaMember._id }).toArray(),
    }

    // The server: what the move brought (the org, its roles, Ana), and Lena with her local person and PIN.
    const sides = twoSides(s, tokenFile(s.nodeToken))
    await sides.enter('server')
    for (const [name, docs] of Object.entries(moved)) await mongoose.connection.db!.collection(name).insertMany(docs as any[])
    await homeNewOrg(s.orgId)
    await Identity.collection.insertOne({ _id: held.identityId, email: lenaEmail, emailVerified: false, firstName: 'Lena', lastName: 'Local', isActive: true, tokenVersion: 0 } as any)
    await User.collection.insertOne({ ...held, email: lenaEmail, firstName: 'Lena', lastName: 'Local' } as any)
    await LocalCredential.create({ identityId: held.identityId, kind: 'pin', verifier: '$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$aGFzaA' })
    // The cloud mails through a faked SendGrid: what it sends is read here, never by the inviter.
    const sent = mailsBeside(sides.cloud)
    const anaHere: any = await User.findById(s.anaMember._id).exec()
    const invited = await call(s.app, 'POST', `/api/org/${s.orgId}/invite`, await bearerOf(anaHere, s.ana), { memberId: String(held._id) })
    const answer: any = await invited.json()
    expect([invited.status, answer.state, answer.targetEmail]).toEqual([200, 'recorded', lenaEmail])
    // The link goes only by mail, to Lena's address.
    expect(answer).not.toHaveProperty('link')

    // The cloud: Lena registers with that address and accepts (from the link in her invitation's mail). Mend 4: a code
    // goes to her address, and she gives it back; only then is her join recorded.
    await sides.enter('cloud')
    const lena = await aCloudPerson(lenaEmail, 'Lena')
    const token = await signIn(s, lenaEmail)
    const { code } = await Invite.findOne({ proposalId: String(held._id) }).lean().exec() as any
    const accepted = await acceptAs(s, code, token)
    expect([accepted.status, accepted.body?.joined]).toEqual([202, 'confirm'])
    const [mailed] = codesTo(sent, lenaEmail)
    expect(await confirmAs(s, code, token, mailed)).toEqual([202, undefined])

    // The server's round takes the join and acknowledges it.
    await sides.enter('server')
    expect(await memberJoinsTick(new Date(), sides.cloud)).toBe('acknowledged')
    expect(await User.findById(held._id).lean().exec()).toMatchObject({ identityId: lena._id, email: lenaEmail, firstName: 'Lena', lastName: 'Cloud', username: 'lena', operatorCode: '0007', roleId: held.roleId })
    expect((await User.find({ orgId: s.oid }, { _id: 1 }).lean().exec()).map(u => String(u._id)).sort()).toEqual([String(s.anaMember._id), String(held._id)].sort())
    expect(await Identity.exists({ _id: held.identityId })).toBeNull()
    expect(await LocalCredential.countDocuments({})).toBe(0)

    // The cloud: its copy is that membership, now with her person, and she holds no other.
    await sides.enter('cloud')
    expect(await copyOf(held._id)).toMatchObject({ identityId: lena._id, email: lenaEmail, firstName: 'Lena', username: 'lena', operatorCode: '0007' })
    expect(await User.countDocuments({ identityId: lena._id })).toBe(1)
    expect((await Invite.findOne({ proposalId: String(held._id) }).lean().exec() as any).join.state).toBe('joined')
    // The server's next page names her: the mirror keeps the link, and raises no alarm.
    await sendPage(s, [{ ...held, identityId: lena._id, updatedAt: new Date() }])
    expect((await copyOf(held._id)).identityId).toEqual(lena._id)
    expect(await unsanctioned(s)).toBe(1)
    expect(await User.countDocuments({ orgId: s.oid, identityId: lena._id })).toBe(1)
  })

  it('the takeovers of reviews 2 and 3 (an account at the member\'s address, unproven or proven, the code leaked) are refused at the code mailed to the member: the member keeps the membership', async () => {
    const s = await aLinkedServer()
    const memberRole = await builtinRoleIdOf(s.oid, 'member')
    const lenaEmail = `lena-${randomBytes(3).toString('hex')}@shop.test`
    // 1. The cloud has Lena's membership from the server's pages, and no account at her address.
    const held = heldMembership(s, memberRole)
    await sendPage(s, [held])
    const moved = {
      orgs: await Org.collection.find({ _id: s.oid }).toArray(),
      roles: await Role.collection.find({ orgId: s.oid }).toArray(),
      identities: await Identity.collection.find({ _id: s.ana._id }).toArray(),
      users: await User.collection.find({ _id: s.anaMember._id }).toArray(),
    }
    const sides = twoSides(s, tokenFile(s.nodeToken))
    await sides.enter('server')
    for (const [name, docs] of Object.entries(moved)) await mongoose.connection.db!.collection(name).insertMany(docs as any[])
    await homeNewOrg(s.orgId)
    await Identity.collection.insertOne({ _id: held.identityId, email: lenaEmail, emailVerified: false, firstName: 'Lena', lastName: 'Local', isActive: true, tokenVersion: 0 } as any)
    await User.collection.insertOne({ ...held, email: lenaEmail, firstName: 'Lena', lastName: 'Local' } as any)
    await LocalCredential.create({ identityId: held.identityId, kind: 'pin', verifier: '$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$aGFzaA' })
    // The cloud mails through a faked SendGrid: what it sends is read here, never by the inviter.
    const sent = mailsBeside(sides.cloud)

    // 2. Ana, who may invite and give Lena's role, invites her by the membership. Neither the answer nor the list gives the link.
    const anaHere: any = await User.findById(s.anaMember._id).exec()
    const invited = await call(s.app, 'POST', `/api/org/${s.orgId}/invite`, await bearerOf(anaHere, s.ana), { memberId: String(held._id) })
    const answer: any = await invited.json()
    expect([invited.status, answer.state]).toEqual([200, 'recorded'])
    expect(answer).not.toHaveProperty('link')
    const listed: any = await (await call(s.app, 'GET', `/api/org/${s.orgId}/invite`, await bearerOf(anaHere, s.ana))).json()
    expect(listed.items.map((i: any) => [i.state, 'link' in i])).toEqual([['active', false]])

    // 3. On lgrai.app, Ana founds an organisation and adds a user at Lena's address, with a password of her choosing.
    await sides.enter('cloud')
    const own = await createTestOrg({ name: 'Ana Own' } as any)
    const anaOwn: any = await createTestUser(own._id, { role: 'admin', identityId: s.ana._id, email: s.ana.email } as any)
    const given = `given-${crypto.randomUUID()}`
    const added = await call(s.app, 'POST', `/api/org/${own._id}/user`, await bearerOf(anaOwn, s.ana), { email: lenaEmail, username: 'lena-fake', password: given, firstName: 'Lena', lastName: 'Fake' })
    expect(added.status).toBe(200)
    // 4. She signs in as that account and makes its password her own.
    const login: any = await (await call(s.app, 'POST', '/api/auth/login', undefined, { username: lenaEmail, password: given })).json()
    const changed = await call(s.app, 'POST', '/api/auth/password', login.token, { currentPassword: given, newPassword: PW })
    expect(changed.status).toBe(200)
    const fake: any = await Identity.findOne({ email: lenaEmail }).lean().exec()
    expect(fake).toMatchObject({ passwordSetBy: 'self', emailVerified: false })
    const fakeToken = ((await changed.json()) as any).token as string

    // 5. Review 3, F1: the cloud's list of the organisation's invitations, which Ana may read there, has no code of it.
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const cloudList = await call(s.app, 'GET', `/api/org/${s.orgId}/invite`, await bearerOf(s.anaMember, s.ana))
    expect(cloudList.status).toBe(200)
    expect(await cloudList.text()).not.toContain(row.code)

    // 6. She holds the code all the same (leaked), with an account at Lena's address that is unproven (review 2) and then
    // proven by every stored measure (a reset link, review 3's F2; a provider). Each time she is refused at the code:
    // it goes to Lena's mailbox, which she does not read, and her guesses are wrong. Nothing is recorded.
    for (const verified of [false, true]) {
      await Identity.updateOne({ _id: fake._id }, { $set: { emailVerified: verified, ...(verified ? { emailVerifiedAt: new Date() } : {}) } })
      const accepted = await acceptAs(s, row.code, fakeToken)
      expect({ verified, answer: [accepted.status, accepted.body?.joined] }).toEqual({ verified, answer: [202, 'confirm'] })
      expect(JSON.stringify(accepted.body)).not.toContain(codesTo(sent, lenaEmail).at(-1)!)
      expect(await confirmAs(s, row.code, fakeToken, 'AAAA-BBBB')).toEqual([403, 'confirmation_wrong'])
    }
    expect(codesTo(sent, lenaEmail)).toHaveLength(2)
    expect(sent.every(m => mailedTo(m) === lenaEmail)).toBe(true)
    expect(await Invite.findById(row._id).lean().exec()).toMatchObject({ status: 'active', useCount: 0 })
    expect((await Invite.findById(row._id).lean().exec() as any).join).toBeUndefined()
    // The server's round finds nothing to take, and Lena keeps her membership.
    await sides.enter('server')
    const start = await snapshot()
    expect(await memberJoinsTick(new Date(), sides.cloud)).toBe('nothing')
    expect(await snapshot()).toBe(start)

    // 7. Had a cloud recorded her join without the code (the last round's cloud, or an older one): the server refuses to adopt.
    await sides.enter('cloud')
    await Invite.updateOne({ _id: row._id }, { $set: { status: 'exhausted', useCount: 1, join: { identityId: fake._id, acceptedAt: new Date(), state: 'accepted' } } })
    await sides.enter('server')
    expect(await memberJoinsTick(new Date(), sides.cloud)).toBe('acknowledged')
    expect(await snapshot()).toBe(start)
    expect(await User.findById(held._id).lean().exec()).toMatchObject({ identityId: held.identityId, roleId: held.roleId, operatorCode: '0007', username: 'lena' })
    expect(await LocalCredential.countDocuments({ identityId: held.identityId })).toBe(1)
    expect((await Outbox.findById(String(held._id)).lean().exec() as any).join).toMatchObject({ outcome: 'refused', reason: 'address_unproven' })
    await sides.enter('cloud')
    expect((await Invite.findById(row._id).lean().exec() as any).join).toMatchObject({ state: 'refused', reason: 'address_unproven' })
    expect((await copyOf(held._id)).identityId).toBeUndefined()
  })
})

// ── Mend 5: the fourth review ──────────────────────────────────────────────────────────────────

describe('B40 mend 5: a person whose member join is recorded is shared, and their credential stays their own', () => {
  /**
   * Review 4's F1 cast: Lena's membership on the shop's server, its invitation on the cloud, and Ana, who also runs an
   * organisation of her own on lgrai.app, signed in as its administrator there.
   */
  async function cast() {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lenaEmail = `lena-${randomBytes(3).toString('hex')}@shop.test`
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lenaEmail, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const own = await createTestOrg({ name: 'Ana Own' } as any)
    const anaOwn: any = await createTestUser(own._id, { role: 'admin', identityId: s.ana._id, email: s.ana.email } as any)
    const anaToken = await bearerOf(anaOwn, s.ana)
    const sent = mailsBeside()
    // 1. Ana adds a user at Lena's address in her organisation: an account of Lena's address whose password Ana chose.
    const given = `given-${crypto.randomUUID()}`
    const added = await call(s.app, 'POST', `/api/org/${own._id}/user`, anaToken, { email: lenaEmail, username: 'lena-own', password: given, firstName: 'Lena', lastName: 'Own' })
    expect(added.status).toBe(200)
    const lenaThere: any = await User.findOne({ orgId: own._id, email: lenaEmail }).lean().exec()
    const lena: any = await Identity.findOne({ email: lenaEmail }).lean().exec()
    expect(lena).toMatchObject({ passwordSetBy: 'admin' })
    const edit = (body: Record<string, unknown>) => call(s.app, 'PUT', `/api/org/${own._id}/user/${lenaThere._id}`, anaToken, body)
    const listed = async () => ((await (await call(s.app, 'GET', `/api/org/${own._id}/user`, anaToken)).json()) as any).users.find((u: any) => String(u._id) === String(lenaThere._id))
    return { s, held, row, own, anaToken, sent, given, lenaEmail, lena, lenaThere, edit, listed }
  }

  it('review 4, F1: once Lena confirmed her join, the administrator of her only other organisation sets nothing of hers (refused at step 3)', async () => {
    const c = await cast()
    // 2. Lena resets the account's password by the mailed link, accepts the member's invitation and confirms with the code.
    await requestPasswordReset(c.lenaEmail)
    await resetPassword(resetTokenIn(c.sent.at(-1)), PW)
    const lenaToken = await signIn(c.s, c.lenaEmail)
    const accepted = await acceptAs(c.s, c.row.code, lenaToken)
    expect([accepted.status, accepted.body?.joined]).toEqual([202, 'confirm'])
    // The code mailed is no join yet: until it comes back, Lena works in Ana's organisation alone.
    expect((await c.listed()).multiOrg).toBe(false)
    expect(await confirmAs(c.s, c.row.code, lenaToken, codesTo(c.sent, c.lenaEmail).at(-1)!)).toEqual([202, undefined])
    expect((await Invite.findById(c.row._id).lean().exec() as any).join).toMatchObject({ identityId: c.lena._id, state: 'accepted' })
    const before: any = await Identity.findById(c.lena._id).select('+password').lean().exec()

    // 3. Ana sets nothing of Lena's: her password, her address, her name. Through the route and the service alike.
    const ana = `ana-chose-${crypto.randomUUID()}`
    for (const body of [{ password: ana }, { email: `ana-box-${randomBytes(3).toString('hex')}@mail.test` }, { firstName: 'Not Lena' }]) {
      const r = await c.edit(body)
      expect({ body, answer: [r.status, ((await r.json()) as any).code] }).toEqual({ body, answer: [403, 'identity_shared'] })
    }
    const lenaThere = (await User.findById(c.lenaThere._id).exec())!
    expect((await captureRejection(applyAdminIdentityEdit(lenaThere, String(c.own._id), { password: ana })))?.code).toBe('identity_shared')
    // The users list says so, and its form leaves her fields alone.
    expect((await c.listed()).multiOrg).toBe(true)
    const after: any = await Identity.findById(c.lena._id).select('+password').lean().exec()
    expect([after.password, after.passwordSetBy, after.email, after.tokenVersion, after.firstName]).toEqual([before.password, 'self', c.lenaEmail, before.tokenVersion, before.firstName])
    // 4. Ana cannot sign in as Lena: neither the password she gave nor the one she tried works.
    for (const password of [c.given, ana]) {
      expect((await call(c.s.app, 'POST', '/api/auth/login', undefined, { username: c.lenaEmail, password })).status).toBe(401)
    }
    // Whatever the join's state but refused: joined, or ended (a late `joined` still takes it).
    for (const state of ['joined', 'ended']) {
      await Invite.updateOne({ _id: c.row._id }, { $set: { 'join.state': state } })
      expect({ state, status: (await c.edit({ firstName: 'Not Lena' })).status }).toEqual({ state, status: 403 })
    }
    // A refused join gives her nothing elsewhere: her one organisation's administrator manages her again.
    await Invite.updateOne({ _id: c.row._id }, { $set: { 'join.state': 'refused', 'join.reason': 'member_changed' } })
    expect((await c.edit({ firstName: 'Lena B' })).status).toBe(200)
  })

  it('mend 6: a password an administrator set while the code was on its way dies at the confirmation, which sets the account\'s own', async () => {
    const c = await cast()
    await ownPasswordUnproven(c.s, c.lenaEmail, c.given)
    const accepted = await acceptAs(c.s, c.row.code, await signIn(c.s, c.lenaEmail))
    expect(accepted.status).toBe(202)
    const code = codesTo(c.sent, c.lenaEmail).at(-1)!
    // While the code is on its way, Ana sets the account's password (no join yet: she still may), and signs in with it.
    const ana = `ana-chose-${crypto.randomUUID()}`
    expect((await c.edit({ password: ana })).status).toBe(200)
    expect((await Identity.findById(c.lena._id).lean().exec() as any).passwordSetBy).toBe('admin')
    const anaSession = await signIn(c.s, c.lenaEmail, ana)
    expect((await call(c.s.app, 'GET', '/api/auth/me', anaSession)).status).toBe(200)
    // The code with a new password too short is refused (the route's body, and the service in the person's words), and
    // costs no try.
    expect((await confirmAs(c.s, c.row.code, anaSession, code, 'short'))[0]).toBe(422)
    expect((await captureRejection(confirmJoinByInvite(c.lena._id, c.row.code, code, 'short')))?.code).toBe('confirmation_password')
    expect((await AuthToken.findOne({ purpose: 'member_confirmation', usedAt: null }).lean().exec() as any).attempts).toBe(0)
    // Mend 5 asked "a password of her own" first; now the confirmation sets one, and takes the account over.
    expect(await confirmAs(c.s, c.row.code, anaSession, code)).toEqual([202, undefined])
    expect((await Invite.findById(c.row._id).lean().exec() as any).join).toMatchObject({ identityId: c.lena._id, state: 'accepted' })
    const after: any = await Identity.findById(c.lena._id).select('+password').lean().exec()
    expect([after.passwordSetBy, after.passwordSetByOrgId, after.emailVerified]).toEqual(['self', undefined, true])
    // Ana's password and session are over; the new password signs in, and the confirming browser has a fresh session.
    expect((await call(c.s.app, 'POST', '/api/auth/login', undefined, { username: c.lenaEmail, password: ana })).status).toBe(401)
    expect((await call(c.s.app, 'GET', '/api/auth/me', anaSession)).status).toBe(401)
    expect(typeof (await signIn(c.s, c.lenaEmail, NEW_PW))).toBe('string')
    expect((await call(c.s.app, 'GET', '/api/auth/me', lastConfirmBody.token)).status).toBe(200)
    expect((await c.edit({ password: `again-${crypto.randomUUID()}` })).status).toBe(403)
  })

  it('a credential that changed between the confirmation\'s read and its record records nothing (an administrator\'s edit at that moment), and burns no code (#1412)', async () => {
    const c = await cast()
    await ownPasswordUnproven(c.s, c.lenaEmail, c.given)
    const read: any = await Identity.findById(c.lena._id).exec()
    const invite: any = await Invite.findById(c.row._id).exec()
    const org: any = await Org.findById(c.s.oid).exec()
    /** A code mailed to the member's address and given back by `who`: the proof the confirmation records, its code still open. */
    const proofOf = async (who: any) => {
      await mailMemberConfirmation(who, (await Invite.findById(c.row._id).exec())!, org)
      return redeemMemberConfirmation(who, (await Invite.findById(c.row._id).exec())!, codesTo(c.sent, c.lenaEmail).at(-1)!)
    }
    const proof = await proofOf(read)
    const usedAt = async (p: { tokenId: unknown }) => ((await AuthToken.findById(p.tokenId).lean().exec()) as any)?.usedAt ?? null
    expect(await usedAt(proof)).toBeNull()
    // Ana's new password lands after the confirmation read Lena, before it records the join.
    expect((await c.edit({ password: `ana-chose-${crypto.randomUUID()}` })).status).toBe(200)
    expect((await captureRejection(acceptNodeInvite(read, invite, org, proof.at, proof, { passwordHash: Bun.password.hashSync(NEW_PW) })))?.code).toBe('own_password_required')
    expect(await Invite.findById(c.row._id).lean().exec()).toMatchObject({ status: 'active', useCount: 0 })
    expect((await Invite.findById(c.row._id).lean().exec() as any).join).toBeUndefined()
    // #1412: the code is used only with the record, so it is still open, and Lena's next try with it records the join.
    expect(await usedAt(proof)).toBeNull()
    const again: any = await Identity.findById(c.lena._id).exec()
    expect((await acceptNodeInvite(again, invite, org, proof.at, proof, { passwordHash: Bun.password.hashSync(NEW_PW) })).joined).toBe('pending')
    expect(await usedAt(proof)).toBeInstanceOf(Date)
    // Once used, it records nothing again.
    await Invite.updateOne({ _id: c.row._id }, { $set: { status: 'active', useCount: 0 }, $unset: { join: 1 } })
    expect((await captureRejection(acceptNodeInvite(await Identity.findById(c.lena._id).exec() as any, invite, org, proof.at, proof, { passwordHash: Bun.password.hashSync(NEW_PW) })))?.code).toBe('confirmation_spent')
    expect((await Invite.findById(c.row._id).lean().exec() as any).join).toBeUndefined()
    // Her address, the same (the confirmation's reset made the account Lena's, so the administrator's edit is written
    // here as the feed would write it).
    const reread: any = await Identity.findById(c.lena._id).exec()
    const second = await proofOf(reread)
    await Identity.updateOne({ _id: c.lena._id }, { $set: { email: `ana-box-${randomBytes(3).toString('hex')}@mail.test` } })
    expect((await captureRejection(acceptNodeInvite(reread, invite, org, second.at, second, { passwordHash: Bun.password.hashSync(NEW_PW) })))?.code).toBe('invite_for_other_email')
    expect((await Invite.findById(c.row._id).lean().exec() as any).join).toBeUndefined()
    // Unchanged since it was read, it records the join, and the person's row is written with it.
    await Identity.updateOne({ _id: c.lena._id }, { $set: { email: c.lenaEmail } })
    const back: any = await Identity.findById(c.lena._id).exec()
    expect((await acceptNodeInvite(back, invite, org, second.at, second, { passwordHash: Bun.password.hashSync(NEW_PW) })).joined).toBe('pending')
    expect((await Invite.findById(c.row._id).lean().exec() as any).join).toMatchObject({ identityId: c.lena._id, state: 'accepted' })
    expect((await Identity.findById(c.lena._id).lean().exec() as any).updatedAt.getTime()).toBeGreaterThan(back.updatedAt.getTime())
  })
})

describe('B40 mend 5: a member\'s invitation once the organisation\'s home changed', () => {
  it('is refused at the acceptance and at the confirmation once the home is lgrai.app, and makes no membership there', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const sent = mailsBeside()
    const token = await signIn(s, lena.email)
    expect((await acceptAs(s, row.code, token)).status).toBe(202)
    const code = codesTo(sent, lena.email).at(-1)!
    // The organisation comes back to lgrai.app (its home written as the flip writes it, the invitation left open).
    await OrgHome.updateOne({ orgId: s.oid }, { $set: { home: 'global', epoch: 2, state: 'active', since: new Date() } })
    forgetAllHomes()
    expect(await confirmAs(s, row.code, token, code)).toEqual([400, 'invite_invalid'])
    expect((await AuthToken.findOne({ purpose: 'member_confirmation' }).lean().exec() as any).attempts).toBe(0)
    const again = await acceptAs(s, row.code, token)
    expect([again.status, again.code]).toEqual([400, 'invite_invalid'])
    expect(await User.countDocuments({ orgId: s.oid, identityId: lena._id })).toBe(0)
    expect(await Invite.findById(row._id).lean().exec()).toMatchObject({ status: 'active', useCount: 0 })
    expect(codesTo(sent, lena.email)).toHaveLength(1)
  })

  it('ends the open member invitations when the organisation moves back: their codes go with them, a plain one and a recorded join stay', async () => {
    const s = await aLinkedServer()
    const memberRole = await builtinRoleIdOf(s.oid, 'member')
    const held = heldMembership(s, memberRole)
    const other = heldMembership(s, memberRole, { username: 'kim', operatorCode: '0008' })
    await sendPage(s, [held, other])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const kim = await aCloudPerson()
    const joined = await heldAndAccepted(s, other._id, kim)
    const plain = proposal(s)
    expect((await propose(s, plain)).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const sent = mailsBeside()
    const token = await signIn(s, lena.email)
    expect((await acceptAs(s, row.code, token)).status).toBe(202)
    const code = codesTo(sent, lena.email).at(-1)!

    await OrgMove.create({ orgId: s.oid, kind: 'to_global', state: 'verifying', from: s.nodeId, to: 'global', epochFrom: 1, epochTo: 2, startedBy: new mongoose.Types.ObjectId(), startedAt: new Date(), steps: [] } as any)
    expect(await moveBackTick()).toBe(1)
    forgetAllHomes()
    expect((await OrgHome.findOne({ orgId: s.oid }).lean().exec() as any).home).toBe('global')
    expect((await Invite.findById(row._id).lean().exec() as any).status).toBe('revoked')
    expect((await Invite.findById(joined._id).lean().exec() as any)).toMatchObject({ status: 'exhausted', join: { state: 'accepted' } })
    expect((await Invite.findOne({ proposalId: plain.proposalId }).lean().exec() as any).status).toBe('active')
    expect(await confirmAs(s, row.code, token, code)).toEqual([400, 'invite_invalid'])
    expect((await Invite.findById(row._id).lean().exec() as any).join).toBeUndefined()
  })
})

describe('B40 mend 5: the code and the invitation\'s link are in no log, and the limit holds at once', () => {
  it('neither the member\'s invitation nor its code is in the mail log; a plain invitation\'s mail is', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    const sent = mailsBeside()
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    expect(sent.filter(m => mailedTo(m) === lena.email && JSON.stringify(m).includes(row.code))).toHaveLength(1)
    expect(await accepted(s, row, lena)).toBe(202)
    const code = codesTo(sent, lena.email).at(-1)!
    const logged = JSON.stringify(await EmailLog.find({}).lean().exec())
    expect(logged).not.toContain(row.code)
    expect(logged).not.toContain(`${code.slice(0, 4)}-${code.slice(4)}`)
    expect(await EmailLog.countDocuments({ to: lena.email })).toBe(0)
    // A plain invitation's mail is logged as before.
    const plain = proposal(s)
    expect((await propose(s, plain)).status).toBe(200)
    expect(await EmailLog.countDocuments({ to: plain.targetEmail })).toBe(1)
  })

  it('the code is stored as an HMAC under a key of the server\'s secret, never a hash a database read could test a guess against', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const sent = mailsBeside()
    expect(await accepted(s, row, lena)).toBe(202)
    const code = codesTo(sent, lena.email).at(-1)!
    const token: any = await AuthToken.findOne({ purpose: 'member_confirmation' }).lean().exec()
    const key = createHmac('sha256', config.jwt.secret).update('lgr-member-confirmation/1').digest()
    expect(token.tokenHash).not.toBe(sha256(`${String(token._id)}:${code}`))
    expect(token.tokenHash).toBe(createHmac('sha256', key).update(`${String(token._id)}:${code}`).digest('hex'))
  })

  it('six acceptances at once mail at most three codes, refuse the rest, and leave one code open: the newest, which alone works', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const sent = mailsBeside()
    const token = await signIn(s, lena.email)
    const answers = await Promise.all(Array.from({ length: 6 }, () => acceptAs(s, row.code, token)))
    expect(answers.map(a => a.status).sort()).toEqual([202, 202, 202, 429, 429, 429])
    expect(answers.filter(a => a.status === 429).every(a => a.code === 'confirmation_limit')).toBe(true)
    const codes = codesTo(sent, lena.email)
    expect(codes.length).toBeGreaterThanOrEqual(1)
    expect(codes.length).toBeLessThanOrEqual(3)
    const open: any[] = await AuthToken.find({ purpose: 'member_confirmation', usedAt: null }).lean().exec()
    expect(open).toHaveLength(1)
    expect(open[0].seq).toBe((await Invite.findById(row._id).lean().exec() as any).confirmationSeq)
    // Each code mailed is tried: the older ones are measured against the newest and are not it, the newest records it.
    const results: string[] = []
    for (const c of codes) {
      if (results.includes('202')) break
      const [status, refusal] = await confirmAs(s, row.code, token, c)
      results.push(status === 202 ? '202' : `${status} ${refusal}`)
    }
    expect(results.at(-1)).toBe('202')
    expect(results.slice(0, -1).every(r => r === '403 confirmation_wrong')).toBe(true)

    // The service itself, six at once on a fresh invitation of the same kind: three counted, never more.
    const second = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'), { username: 'kim', operatorCode: '0008' })
    await sendPage(s, [second])
    const kim = await aCloudPerson()
    expect((await propose(s, proposal(s, { proposalId: String(second._id), targetEmail: kim.email, existingMember: true }))).status).toBe(200)
    const kimRow: any = await Invite.findOne({ proposalId: String(second._id) }).exec()
    const org: any = await Org.findById(s.oid).exec()
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => mailMemberConfirmation(kim, kimRow, org).then(() => 'mailed', (e: any) => e?.code)))
    expect(outcomes.sort()).toEqual(['confirmation_limit', 'confirmation_limit', 'confirmation_limit', 'mailed', 'mailed', 'mailed'])
    expect(((await Invite.findById(kimRow._id).lean().exec()) as any).confirmationsMailedAt).toHaveLength(3)
  })

  it('an older code is never the one tried, even left open (as two acceptances at once could leave it)', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lena.email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const sent = mailsBeside()
    const token = await signIn(s, lena.email)
    expect((await acceptAs(s, row.code, token)).status).toBe(202)
    expect((await acceptAs(s, row.code, token)).status).toBe(202)
    const [older, newer] = codesTo(sent, lena.email)
    await AuthToken.updateMany({ purpose: 'member_confirmation' }, { $set: { usedAt: null } })
    expect(await confirmAs(s, row.code, token, older)).toEqual([403, 'confirmation_wrong'])
    expect((await Invite.findById(row._id).lean().exec() as any).join).toBeUndefined()
    expect(await confirmAs(s, row.code, token, newer)).toEqual([202, undefined])
  })

  it('a member\'s join without the proof of the mailbox links no copy at the acknowledgement', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const joe = await aCloudPerson()
    const row = await heldAndAccepted(s, held._id, joe)
    await Invite.updateOne({ _id: row._id }, { $unset: { 'join.addressProvenAt': 1 } })
    expect((await ack(s, [{ joinId: String(row._id), outcome: 'joined', operatorCode: '0007' }])).body.results[0].result).toBe('collision')
    expect((await copyOf(held._id)).identityId).toBeUndefined()
    expect((await Invite.findById(row._id).lean().exec() as any).join.state).toBe('accepted')
    expect(await User.countDocuments({ identityId: joe._id })).toBe(0)
  })
})

describe('B40 mend 5: a raw duplicate key of an acceptance is a refusal', () => {
  it('two acceptances at once of a cloud invitation by one person: one membership, and the other is already_member', async () => {
    const org = await createTestOrg()
    await homeNewOrg(String(org._id))
    const inviter: any = await createTestUser(org._id, { role: 'admin' } as any)
    const kim = await aCloudPerson()
    const invite: any = await Invite.create({ code: `c-${randomBytes(8).toString('hex')}`, orgId: org._id, inviterId: inviter._id, maxUses: 5, useCount: 0, status: 'active', expiresAt: new Date(Date.now() + 3600_000) })
    const app = createApiApp()
    const tab = await signIn({ app } as any, kim.email)
    const answers = await Promise.all([0, 1, 2].map(() => call(app, 'POST', `/api/invite/${invite.code}/accept`, tab)))
    const bodies: any[] = await Promise.all(answers.map(a => a.json().catch(() => null)))
    expect(answers.map(a => a.status).filter(st => st >= 500)).toEqual([])
    expect(answers.filter(a => a.status === 200)).toHaveLength(1)
    expect(bodies.filter(b => b?.code === 'already_member').length).toBe(2)
    expect(await User.countDocuments({ orgId: org._id, identityId: kim._id })).toBe(1)
  })
})

/** Lena signs in and accepts the member's invitation `row`: the answer's status. */
async function accepted(s: Server, row: any, who: any): Promise<number> {
  return (await acceptAs(s, row.code, await signIn(s, who.email))).status
}

// ── Mend 6: the fifth review ────────────────────────────────────────────────────────────────────

describe('B40 mend 6: the confirmation takes the account over (reset-grade), whatever was set before it', () => {
  /** Lena's membership on the shop's server and its invitation; Ana, who also runs an organisation of her own on lgrai.app. */
  async function stage() {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lenaEmail = `lena-${randomBytes(3).toString('hex')}@shop.test`
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: lenaEmail, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    const own = await createTestOrg({ name: 'Ana Own' } as any)
    const anaOwn: any = await createTestUser(own._id, { role: 'admin', identityId: s.ana._id, email: s.ana.email } as any)
    const anaToken = await bearerOf(anaOwn, s.ana)
    const sent = mailsBeside()
    return { s, held, row, own, anaToken, sent, lenaEmail }
  }
  const login = (s: Server, username: string, password: string) => call(s.app, 'POST', '/api/auth/login', undefined, { username, password })
  const me = async (s: Server, token: string) => (await call(s.app, 'GET', '/api/auth/me', token)).status
  const google = (email: string, providerId: string) => ({ provider: 'google', providerId, email, name: 'Lena Google', emailVerified: true })

  /**
   * Review 5, A: 1. Ana adds a user at Lena's address in her organisation; 2. signs in as it and makes its password hers
   * (`passwordSetBy: self`); 3. Lena signs in with Google; 4. Lena accepts and confirms with the mailed code. Run with
   * the address unproven, as Add user leaves it, and with it proven by a stored measure (so the provider's first proof
   * ends nothing, and the confirmation alone must).
   */
  for (const provenBefore of [false, true]) {
    it(`review 5, A: the attacker's password, sessions and tokens end at the confirmation, and no path signs them in (address ${provenBefore ? 'proven' : 'unproven'} before)`, async () => {
      const t = await stage()
      const given = `given-${crypto.randomUUID()}`
      const added = await call(t.s.app, 'POST', `/api/org/${t.own._id}/user`, t.anaToken, { email: t.lenaEmail, username: 'lena-fake', password: given, firstName: 'Lena', lastName: 'Fake' })
      expect(added.status).toBe(200)
      const lenaThere: any = await User.findOne({ orgId: t.own._id, email: t.lenaEmail }).lean().exec()
      const attackerPw = `attacker-${crypto.randomUUID()}`
      const first: any = await (await login(t.s, t.lenaEmail, given)).json()
      const changed = await call(t.s.app, 'POST', '/api/auth/password', first.token, { currentPassword: given, newPassword: attackerPw })
      expect(changed.status).toBe(200)
      const attackerToken = ((await changed.json()) as any).token as string
      const person: any = await Identity.findOne({ email: t.lenaEmail }).lean().exec()
      expect(person).toMatchObject({ passwordSetBy: 'self', emailVerified: false })
      // What else the attacker may have left: an on-prem credential, and an open reset (it went to Lena's mailbox).
      await OnpremCredential.create({ identityId: person._id, orgId: t.own._id, kind: 'password', verifier: Bun.password.hashSync(attackerPw), tvAtSet: person.tokenVersion, setAt: new Date() } as any)
      await requestPasswordReset(t.lenaEmail)
      const attackerFamilies = (await RefreshToken.find({ identityId: person._id }, { _id: 1 }).lean().exec()).map(r => r._id)
      expect(attackerFamilies.length).toBeGreaterThan(0)
      if (provenBefore) await Identity.updateOne({ _id: person._id }, { $set: { emailVerified: true, emailVerifiedAt: new Date() } })

      // 3. Lena signs in with Google: the provider names her address.
      const signedIn = await signInWithOAuth(google(t.lenaEmail, `g-lena-${randomBytes(3).toString('hex')}`) as any)
      expect(signedIn.kind).toBe('session')
      // Unproven before, the provider's first proof already ended the attacker's password (the cloud-wide rule); proven
      // before, it changed nothing, and the attacker still signs in: the confirmation alone must end it.
      expect((await login(t.s, t.lenaEmail, attackerPw)).status).toBe(provenBefore ? 200 : 401)
      expect(await me(t.s, attackerToken)).toBe(provenBefore ? 200 : 401)
      const lenaToken = await bearerOf(await User.findById(lenaThere._id).exec(), await Identity.findById(person._id).exec())

      // 4. Lena accepts and confirms with the code mailed to her address, and the new password she chooses.
      const accepted = await acceptAs(t.s, t.row.code, lenaToken)
      expect([accepted.status, accepted.body?.joined]).toEqual([202, 'confirm'])
      const before: any = await Identity.findById(person._id).lean().exec()
      expect(await confirmAs(t.s, t.row.code, lenaToken, codesTo(t.sent, t.lenaEmail).at(-1)!)).toEqual([202, undefined])
      expect((await Invite.findById(t.row._id).lean().exec() as any).join).toMatchObject({ identityId: person._id, state: 'accepted', addressProvenAt: expect.any(Date) })

      // The account is Lena's alone: one password (hers), no provider link, a new token version, the address proven.
      const after: any = await Identity.findById(person._id).select('+password').lean().exec()
      expect([after.passwordSetBy, after.passwordSetByOrgId, after.emailVerified, after.oauthProviders, after.tokenVersion]).toEqual(['self', undefined, true, [], before.tokenVersion + 1])
      expect(await Bun.password.verify(NEW_PW, after.password)).toBe(true)
      // The legacy copy of her membership in Ana's organisation is the new one, and carries no provider link.
      const copy: any = await User.findById(lenaThere._id).select('+password').lean().exec()
      expect([await Bun.password.verify(NEW_PW, copy.password), copy.oauthProviders ?? []]).toEqual([true, []])
      // Every session, refresh family, open token and on-prem credential set before it is over.
      expect(await me(t.s, attackerToken)).toBe(401)
      expect(await me(t.s, lenaToken)).toBe(401)
      expect((await RefreshToken.find({ _id: { $in: attackerFamilies } }).lean().exec()).every(r => r.revokedAt instanceof Date)).toBe(true)
      expect(await AuthToken.countDocuments({ identityId: person._id, usedAt: null })).toBe(0)
      const onprem: any = await OnpremCredential.findOne({ identityId: person._id }).lean().exec()
      expect([onprem.removedAt instanceof Date, onprem.verifier]).toEqual([true, undefined])

      // The attacker cannot sign in by any path: the passwords they knew (by address and by their user name in their own
      // organisation), a reset (it goes to Lena's mailbox only), their own Google account, and an administrator's edit.
      for (const password of [attackerPw, given]) {
        expect((await login(t.s, t.lenaEmail, password)).status).toBe(401)
        expect((await call(t.s.app, 'POST', '/api/auth/login', undefined, { username: 'lena-fake', password, orgSlug: (t.own as any).slug })).status).toBe(401)
      }
      const mailsBefore = t.sent.length
      await requestPasswordReset(t.lenaEmail)
      expect(t.sent.slice(mailsBefore).map(mailedTo)).toEqual([t.lenaEmail])
      expect((await captureRejection(signInWithOAuth(google(`ana-${randomBytes(3).toString('hex')}@mail.test`, 'g-ana') as any)))?.message).toContain('no LGR account')
      for (const body of [{ password: `ana-again-${crypto.randomUUID()}` }, { email: `ana-box-${randomBytes(3).toString('hex')}@mail.test` }]) {
        const r = await call(t.s.app, 'PUT', `/api/org/${t.own._id}/user/${lenaThere._id}`, t.anaToken, body)
        expect({ body, answer: [r.status, ((await r.json()) as any).code] }).toEqual({ body, answer: [403, 'identity_shared'] })
      }
      // Lena: her new password signs in, and the confirming browser goes on with the fresh session it was given.
      expect((await login(t.s, t.lenaEmail, NEW_PW)).status).toBe(200)
      expect(await me(t.s, lastConfirmBody.token)).toBe(200)
      expect(claimsOfToken(lastConfirmBody.token).tv).toBe(after.tokenVersion)
    })
  }

  it('the legitimate member who signs in only with Google completes: sets a password, then signs in with it and with Google again', async () => {
    const t = await stage()
    const providerId = `g-only-${randomBytes(3).toString('hex')}`
    const lena: any = await Identity.create({
      email: t.lenaEmail, firstName: 'Lena', lastName: 'Google', isActive: true, emailVerified: true, emailVerifiedAt: new Date(),
      oauthProviders: [{ provider: 'google', providerId, verified: true, linkedAt: new Date() }],
    })
    const token = await (await jwt()).sign({ ...identityClaims(lena), exp: Math.floor(Date.now() / 1000) + 3600 }) as string
    const accepted = await acceptAs(t.s, t.row.code, token)
    expect([accepted.status, accepted.body?.joined]).toEqual([202, 'confirm'])
    expect(await confirmAs(t.s, t.row.code, token, codesTo(t.sent, t.lenaEmail).at(-1)!)).toEqual([202, undefined])
    const after: any = await Identity.findById(lena._id).select('+password').lean().exec()
    expect([after.passwordSetBy, after.oauthProviders, after.tokenVersion]).toEqual(['self', [], 1])
    expect(claimsOfToken(lastConfirmBody.token)).toMatchObject({ iid: String(lena._id), tv: 1 })
    expect((await login(t.s, t.lenaEmail, NEW_PW)).status).toBe(200)
    // Google signs her in again and links back, her address being proven: her password and the version stay.
    expect((await signInWithOAuth(google(t.lenaEmail, providerId) as any)).kind).toBe('choose')
    const again: any = await Identity.findById(lena._id).select('+password').lean().exec()
    expect([again.password, again.tokenVersion, again.oauthProviders.map((l: any) => l.providerId)]).toEqual([after.password, 1, [providerId]])
  })

  it('review 5, B (M16): a join recorded between the administrator\'s first check and its transaction refuses the edit there', async () => {
    const t = await stage()
    const given = `given-${crypto.randomUUID()}`
    expect((await call(t.s.app, 'POST', `/api/org/${t.own._id}/user`, t.anaToken, { email: t.lenaEmail, username: 'lena-own', password: given, firstName: 'Lena', lastName: 'Own' })).status).toBe(200)
    await ownPasswordUnproven(t.s, t.lenaEmail, given)
    const lenaToken = await signIn(t.s, t.lenaEmail)
    expect((await acceptAs(t.s, t.row.code, lenaToken)).status).toBe(202)
    const code = codesTo(t.sent, t.lenaEmail).at(-1)!
    const lenaThere = (await User.findOne({ orgId: t.own._id, email: t.lenaEmail }).exec())!
    // The edit's first check reads the joins (none yet) and the address (unproven yet: #1411 mend 5 asks it last); Lena's
    // confirmation records her join, and proves her address, right after that read, before the edit's transaction.
    const realFind = Identity.exists
    let fired = false
    ;(Identity as any).exists = function (this: unknown, ...args: unknown[]) {
      const q: any = (realFind as any).apply(this, args)
      if (!fired) {
        fired = true
        const exec = q.exec.bind(q)
        q.exec = async () => {
          const out = await exec()
          expect(await confirmAs(t.s, t.row.code, lenaToken, code)).toEqual([202, undefined])
          return out
        }
      }
      return q
    }
    let refusal: any
    try {
      refusal = await captureRejection(applyAdminIdentityEdit(lenaThere, String(t.own._id), { password: `ana-chose-${crypto.randomUUID()}` }))
    } finally {
      ;(Identity as any).exists = realFind
    }
    expect(fired).toBe(true)
    expect(refusal?.code).toBe('identity_shared')
    const after: any = await Identity.findById(lenaThere.identityId).select('+password').lean().exec()
    expect([after.passwordSetBy, await Bun.password.verify(NEW_PW, after.password)]).toEqual(['self', true])
    expect((await Invite.findById(t.row._id).lean().exec() as any).join).toMatchObject({ state: 'accepted' })
  })

  it('review 5, C: a join holds the person shared only while it can still give a membership', async () => {
    const s = await aLinkedServer()
    const own = await createTestOrg({ name: 'Own' } as any)
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    await createTestUser(own._id, { identityId: lena._id, email: lena.email } as any)
    const shared = async () => {
      const one = !(await canOrgAdminManageCredentials(lena._id, own._id))
      const many = (await peopleSharedElsewhere([lena._id], own._id)).has(String(lena._id))
      expect(many).toBe(one)
      return one
    }
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const row = await heldAndAccepted(s, held._id, lena)
    const longAgo = new Date(Date.now() - 31 * 86_400_000)
    const setJoin = (set: Record<string, unknown>) => Invite.updateOne({ _id: row._id }, { $set: set })
    const setCopy = (set: Record<string, unknown>, unset: Record<string, unknown> = {}) => User.collection.updateOne({ _id: asId(held._id) }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) })
    const cases: Array<[string, () => Promise<unknown>, boolean]> = [
      ['accepted', () => setJoin({ 'join.state': 'accepted' }), true],
      ['ended inside the window', () => setJoin({ 'join.state': 'ended', 'join.reason': 'home_changed' }), true],
      ['ended past the window, its copy unlinked', () => setJoin({ 'join.acceptedAt': longAgo }), true],
      ['ended past the window, its copy another person\'s', () => setCopy({ identityId: new mongoose.Types.ObjectId() }), false],
      ['ended past the window, its copy gone', () => User.collection.deleteOne({ _id: asId(held._id) }), false],
      ['joined, no copy', () => setJoin({ 'join.state': 'joined' }), false],
      ['joined, its copy active', () => User.collection.insertOne({ ...held, email: lena.email, firstName: 'Lena', lastName: 'L', identityId: lena._id, isActive: true } as any), true],
      // #1411 (finding 4): switched off, the copy is still the server's membership, which it may switch on again.
      ['joined, its copy switched off', () => setCopy({ isActive: false }), true],
      ['refused', () => setJoin({ 'join.state': 'refused', 'join.reason': 'member_changed' }), false],
    ]
    for (const [name, apply, expected] of cases) {
      await apply()
      expect({ name, shared: await shared() }).toEqual({ name, shared: expected })
    }
  })

  it('#1411, finding 4: a server switching the membership off hands no credential to the admin of the one org here', async () => {
    const s = await aLinkedServer()
    const own = await createTestOrg({ name: 'Own' } as any)
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    const lenaHere: any = await createTestUser(own._id, { identityId: lena._id, email: lena.email } as any)
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const row = await heldAndAccepted(s, held._id, lena)
    await Invite.updateOne({ _id: row._id }, { $set: { 'join.state': 'joined' } })
    // The server's copy, linked to her, and switched off by its server.
    await User.collection.updateOne({ _id: asId(held._id) }, { $set: { identityId: lena._id, isActive: false } })
    expect(await User.countDocuments({ _id: held._id, identityId: lena._id, isActive: false })).toBe(1)

    // The admin of Own may not set her password while the server's copy is switched off, nor see her as Own's alone.
    const refusal = await captureRejection(applyAdminIdentityEdit(lenaHere, String(own._id), { password: `admin-chose-${crypto.randomUUID()}` }))
    expect((refusal as any)?.code).toBe('identity_shared')
    expect((await peopleSharedElsewhere([lena._id], own._id)).has(String(lena._id))).toBe(true)

    // An ordinary person, whose other membership here (an org whose home is here) is switched off, is Own's to manage.
    const other = await createTestOrg({ name: 'Other' } as any)
    const ana = await aCloudPerson(`ana-${randomBytes(3).toString('hex')}@shop.test`, 'Ana')
    const anaHere: any = await createTestUser(own._id, { identityId: ana._id, email: ana.email } as any)
    await createTestUser(other._id, { identityId: ana._id, email: ana.email, isActive: false } as any)
    expect(await canOrgAdminManageCredentials(ana._id, own._id)).toBe(true)
    const pw = `admin-chose-${crypto.randomUUID()}`
    await applyAdminIdentityEdit(anaHere, String(own._id), { password: pw })
    const after: any = await Identity.findById(ana._id).select('+password').lean().exec()
    expect([after.passwordSetBy, await Bun.password.verify(pw, after.password)]).toEqual(['admin', true])
  })

  it('review 5, D: a page brings no link for a member\'s join without the proof of the mailbox', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const lena = await aCloudPerson(`lena-${randomBytes(3).toString('hex')}@shop.test`, 'Lena')
    await heldAndAccepted(s, held._id, lena)
    await Invite.updateOne({ proposalId: String(held._id) }, { $unset: { 'join.addressProvenAt': 1 } })
    const alarms = await unsanctioned(s)
    await sendPage(s, [{ ...held, identityId: lena._id, updatedAt: new Date() }])
    expect((await copyOf(held._id)).identityId).toBeUndefined()
    expect(await unsanctioned(s)).toBe(alarms + 1)
    // With the proof, the same page links it.
    await Invite.updateOne({ proposalId: String(held._id) }, { $set: { 'join.addressProvenAt': new Date() } })
    await sendPage(s, [{ ...held, identityId: lena._id, updatedAt: new Date() }])
    expect(String((await copyOf(held._id)).identityId)).toBe(String(lena._id))
  })

  it('review 5, E: a member\'s invitation is refused by a registration and by a provider sign-in with its code', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const email = `lena-${randomBytes(3).toString('hex')}@shop.test`
    expect((await propose(s, proposal(s, { proposalId: String(held._id), targetEmail: email, existingMember: true }))).status).toBe(200)
    const row: any = await Invite.findOne({ proposalId: String(held._id) }).lean().exec()
    // The provider path, whatever the home.
    const viaProvider = await captureRejection(getOrCreateUser(google(email, 'g-e') as any, (await Org.findById(s.oid).lean().exec() as any).slug, row.code))
    expect((viaProvider as any)?.code).toBe('invite_invalid')
    // Home on lgrai.app: the plain registration (the server's own registration path no longer takes it).
    await OrgHome.updateOne({ orgId: s.oid }, { $set: { home: 'global', epoch: 2, state: 'active', since: new Date() } })
    forgetAllHomes()
    const res = await call(s.app, 'POST', '/api/auth/register', undefined, { email, username: 'lena', password: `pw-${crypto.randomUUID()}`, firstName: 'Lena', lastName: 'L', inviteCode: row.code })
    expect([res.status, ((await res.json()) as any).code]).toEqual([400, 'invite_invalid'])
    expect(await Identity.countDocuments({ email })).toBe(0)
    expect(await User.countDocuments({ orgId: s.oid, email })).toBe(0)
    expect(await Invite.findById(row._id).lean().exec()).toMatchObject({ status: 'active', useCount: 0 })
  })
})

const claimsOfToken = (token: string) => JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString())

// ── #1464: one invitation of a membership, named on the wire ──────────────────────────────────────

describe('#1464, the cloud: a revoke and a repeat name their invitation (offerId), not only the membership', () => {
  const revoke = async (s: Server, body: Record<string, unknown>) => {
    const res = await call(s.app, 'POST', '/api/node/v1/relay/invites/revoke', s.nodeToken, body)
    return { status: res.status as number, body: await res.json().catch(() => null) as any }
  }
  /** A membership the server holds, its copy on the cloud, a member's message 1 naming a fresh invitation, and a revoke. */
  async function aMember(s: Server) {
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    await sendPage(s, [held])
    const id = String(held._id)
    const address = `lena-${randomBytes(3).toString('hex')}@shop.test`
    const offer = (extra: Record<string, unknown> = {}): Record<string, any> => proposal(s, { proposalId: id, targetEmail: address, existingMember: true, offerId: oid(), ...extra })
    const by = (offerId?: string) => ({ proposalId: id, orgId: s.orgId, byIid: String(s.ana._id), ...(offerId ? { offerId } : {}) })
    return { held, id, offer, by }
  }
  const rowOf = (inviteId: string) => Invite.findById(inviteId).lean().exec() as Promise<any>
  const REVOKED = { status: 200, body: { state: 'revoked' } }

  it('a revoke of the old invitation that reaches the cloud after its renewal was recorded leaves the renewal: answered revoked, as done', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    const one = await propose(s, first)
    expect(one.status).toBe(200)
    expect(String((await rowOf(one.body.inviteId)).offerId)).toBe(first.offerId)
    // The server's revoke timed out there and was asked again: the second is answered, the first is still on its way.
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const renewal = m.offer()
    const two = await propose(s, renewal)
    expect([two.status, two.body?.state, two.body?.inviteId === one.body.inviteId]).toEqual([200, 'recorded', false])
    // The first revoke arrives now: done already, and the renewal is untouched.
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const renewed = await rowOf(two.body.inviteId)
    expect([renewed.status, String(renewed.proposalId), String(renewed.offerId)]).toEqual(['active', m.id, renewal.offerId])
    expect(await rowOf(one.body.inviteId)).toMatchObject({ status: 'revoked', replacedProposalId: asId(m.id), offerId: asId(first.offerId) })
    expect(await inviteDao.incrementUseCount(two.body.inviteId)).not.toBeNull()
  })

  it('a revoke of the current invitation revokes it, a second says the same, and an accepted one is already_accepted', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    const one = await propose(s, first)
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    expect((await rowOf(one.body.inviteId)).status).toBe('revoked')
    expect(await inviteDao.incrementUseCount(one.body.inviteId)).toBeNull()
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const renewal = m.offer()
    const two = await propose(s, renewal)
    expect(await inviteDao.incrementUseCount(two.body.inviteId)).not.toBeNull()
    const accepted = await revoke(s, m.by(renewal.offerId))
    expect([accepted.status, accepted.body?.code]).toEqual([409, 'already_accepted'])
    expect((await rowOf(two.body.inviteId)).status).toBe('exhausted')
  })

  it('a revoke of an invitation the cloud never held is refused invite_not_current while the membership has a live one, nothing revoked; unknown_proposal once nothing of it is live', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const none = await revoke(s, m.by(oid()))
    expect([none.status, none.body?.code]).toEqual([409, 'unknown_proposal'])
    const first = m.offer()
    const one = await propose(s, first)
    const live = await revoke(s, m.by(oid()))
    expect([live.status, live.body?.code]).toEqual([409, 'invite_not_current'])
    expect((await rowOf(one.body.inviteId)).status).toBe('active')
    // Spent (revoked, expired unused): nothing of the membership is live, so there is nothing to cancel.
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const spent = await revoke(s, m.by(oid()))
    expect([spent.status, spent.body?.code]).toEqual([409, 'unknown_proposal'])
    const other = await aMember(s)
    const later = other.offer()
    const its = await propose(s, later)
    await Invite.updateOne({ _id: its.body.inviteId }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    const expired = await revoke(s, other.by(oid()))
    expect([expired.status, expired.body?.code]).toEqual([409, 'unknown_proposal'])
  })

  it('mend 1 (F3): a revoke of an invitation the cloud never held, once the membership has a replaced row, is refused while its current one is live', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    const one = await propose(s, first)
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const two = await propose(s, m.offer())
    expect((await rowOf(one.body.inviteId)).replacedProposalId).toEqual(asId(m.id))
    // The replaced row is another invitation than the one named: it answers only for its own.
    const never = await revoke(s, m.by(oid()))
    expect([never.status, never.body?.code]).toEqual([409, 'invite_not_current'])
    expect((await rowOf(two.body.inviteId)).status).toBe('active')
  })

  it('mend 1 (F1): a row with no offerId (recorded by a cloud before #1464, from a server of #1464 too) is legacy: a named revoke and a named retry of message 1 are answered by the id, as before', async () => {
    const s = await aLinkedServer()
    // A plain invitation: the older cloud dropped the offerId it was proposed with.
    const offered = oid()
    const plain = proposal(s)
    const one = await propose(s, plain)
    expect((await rowOf(one.body.inviteId)).offerId).toBeUndefined()
    // Live: the retry of message 1 is its repeat, and the revoke revokes it.
    const again = await propose(s, { ...plain, offerId: offered })
    expect([again.status, again.body?.state, again.body?.inviteId]).toEqual([200, 'recorded', one.body.inviteId])
    expect(await revoke(s, { proposalId: plain.proposalId, orgId: s.orgId, byIid: String(s.ana._id), offerId: offered })).toEqual(REVOKED)
    expect((await rowOf(one.body.inviteId)).status).toBe('revoked')
    // Revoked: the same again, and the retry is still its repeat.
    expect(await revoke(s, { proposalId: plain.proposalId, orgId: s.orgId, byIid: String(s.ana._id), offerId: offered })).toEqual(REVOKED)
    expect((await propose(s, { ...plain, offerId: offered })).body?.inviteId).toBe(one.body.inviteId)
    // Expired, unused: revoked, as before (expired by its date, or marked so).
    for (const set of [{ expiresAt: new Date(Date.now() - 1000) }, { status: 'expired' }]) {
      const old = proposal(s)
      const row = await propose(s, old)
      await Invite.updateOne({ _id: row.body.inviteId }, { $set: set })
      expect(await revoke(s, { proposalId: old.proposalId, orgId: s.orgId, byIid: String(s.ana._id), offerId: oid() })).toEqual(REVOKED)
      expect((await rowOf(row.body.inviteId)).status).toBe('revoked')
    }
    // Accepted: already_accepted, as before.
    const taken = proposal(s)
    const usedRow = await propose(s, taken)
    await inviteDao.incrementUseCount(usedRow.body.inviteId)
    const used = await revoke(s, { proposalId: taken.proposalId, orgId: s.orgId, byIid: String(s.ana._id), offerId: oid() })
    expect([used.status, used.body?.code]).toEqual([409, 'already_accepted'])
    // A member's live row with none: the named retry is its repeat (not already_invited), the named revoke revokes it.
    const m = await aMember(s)
    const member = m.offer()
    const its = await propose(s, { ...member, offerId: undefined })
    expect((await propose(s, member)).body?.inviteId).toBe(its.body.inviteId)
    expect(await revoke(s, m.by(member.offerId))).toEqual(REVOKED)
    expect((await rowOf(its.body.inviteId)).status).toBe('revoked')
    // The rows are never given the offerId named afterwards: each could be another invitation than the one named.
    expect(await Invite.countDocuments({ orgId: s.oid, offerId: { $exists: true } })).toBe(0)
  })

  it('mend 1 (F2): B29\'s race healed: the renewal names the stray invitation it renews, and replaces it; a revoke of the renewal works', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    // The revoke reaches the cloud before the proposal: nothing to revoke; then the proposal is recorded live.
    const early = await revoke(s, m.by(first.offerId))
    expect([early.status, early.body?.code]).toEqual([409, 'unknown_proposal'])
    const stray = await propose(s, first)
    expect([stray.status, (await rowOf(stray.body.inviteId)).status]).toEqual([200, 'active'])
    // Without naming it (a server before mend 1), the renewal is refused as before, and nothing changes.
    const unnamed = await propose(s, m.offer())
    expect([unnamed.status, unnamed.body?.code]).toEqual([409, 'already_invited'])
    // Naming it, the renewal replaces it.
    const renewal = m.offer({ replacesOfferId: first.offerId })
    const two = await propose(s, renewal)
    expect([two.status, two.body?.state, two.body?.inviteId === stray.body.inviteId]).toEqual([200, 'recorded', false])
    const old = await rowOf(stray.body.inviteId)
    expect([old.status, old.proposalId, String(old.replacedProposalId), String(old.offerId)]).toEqual(['revoked', undefined, m.id, first.offerId])
    expect(await inviteDao.incrementUseCount(stray.body.inviteId)).toBeNull()
    const renewed = await rowOf(two.body.inviteId)
    expect([renewed.status, String(renewed.proposalId), String(renewed.offerId)]).toEqual(['active', m.id, renewal.offerId])
    // Its retry is its repeat; a late revoke of the stray is done already; a revoke of the renewal revokes it.
    expect((await propose(s, renewal)).body?.inviteId).toBe(two.body.inviteId)
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    expect((await rowOf(two.body.inviteId)).status).toBe('active')
    expect(await revoke(s, m.by(renewal.offerId))).toEqual(REVOKED)
    expect((await rowOf(two.body.inviteId)).status).toBe('revoked')
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(2)
  })

  /** Mend 2: `landing` runs as route 1's update of the stray it found goes, once: a request that lands between the two. */
  const withALanding = async <T>(landing: () => Promise<unknown>, f: () => Promise<T>): Promise<T> => {
    const model: any = Invite
    const original = model.updateOne
    let once = false
    model.updateOne = function (this: unknown, ...args: any[]) {
      if (once || args[1]?.$set?.status !== 'revoked' || !args[1]?.$unset?.proposalId) return original.apply(model, args)
      once = true
      return { exec: async () => { await landing(); return original.apply(model, args).exec() } }
    }
    try {
      return await f()
    } finally {
      model.updateOne = original
    }
  }

  it('mend 2: a late revoke of the stray that lands as the renewal replaces it: the renewal is recorded once, the stray revoked and replaced, nothing logged', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    expect((await revoke(s, m.by(first.offerId))).body?.code).toBe('unknown_proposal')
    const stray = await propose(s, first)
    const renewal = m.offer({ replacesOfferId: first.offerId })
    // What a 500 logs (the app's onError: `logger.error`), and any console error.
    const logged: unknown[][] = []
    const log: any = logger
    const [logError, consoleError] = [log.error, console.error]
    log.error = (...a: unknown[]) => { logged.push(a) }
    console.error = (...a: unknown[]) => { logged.push(a) }
    let late: any
    let two: any
    try {
      two = await withALanding(async () => { late = await revoke(s, m.by(first.offerId)) }, () => propose(s, renewal))
    } finally {
      log.error = logError
      console.error = consoleError
    }
    expect(late).toEqual(REVOKED)
    expect([two.status, two.body?.state, two.body?.inviteId === stray.body.inviteId]).toEqual([200, 'recorded', false])
    expect(logged).toEqual([])
    // The stray: revoked by its revoke, and replaced; the renewal: the membership's one live row.
    const old = await rowOf(stray.body.inviteId)
    expect([old.status, old.proposalId, String(old.replacedProposalId), String(old.offerId)]).toEqual(['revoked', undefined, m.id, first.offerId])
    const renewed = await rowOf(two.body.inviteId)
    expect([renewed.status, String(renewed.proposalId), String(renewed.offerId), renewed.useCount]).toEqual(['active', m.id, renewal.offerId, 0])
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(2)
    // Its retry is its repeat, and its revoke revokes it.
    expect((await propose(s, renewal)).body?.inviteId).toBe(two.body.inviteId)
    expect(await revoke(s, m.by(renewal.offerId))).toEqual(REVOKED)
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(2)
  })

  it('mend 2: a round that goes again and meets a change again is answered proposal_busy (503), in our words, and records nothing', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    const stray = await propose(s, first)
    const renewal = m.offer({ replacesOfferId: first.offerId })
    // Every update of the stray finds it changed: the first round and the one after both go again.
    const model: any = Invite
    const original = model.updateOne
    model.updateOne = function (this: unknown, ...args: any[]) {
      if (args[1]?.$set?.status === 'revoked' && args[1]?.$unset?.proposalId) return { exec: async () => ({ matchedCount: 0, modifiedCount: 0 }) }
      return original.apply(model, args)
    }
    let two: any
    try {
      two = await propose(s, renewal)
    } finally {
      model.updateOne = original
    }
    expect([two.status, two.body?.code]).toEqual([503, 'proposal_busy'])
    expect(two.body?.message).toContain('send it again')
    expect(await rowOf(stray.body.inviteId)).toMatchObject({ status: 'active', proposalId: asId(m.id) })
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(1)
    // Sent again with nothing in its way, it is recorded.
    const three = await propose(s, renewal)
    expect([three.status, three.body?.state]).toEqual([200, 'recorded'])
  })

  it('mend 1 (F2): a replacesOfferId naming an older offer, another membership\'s, one accepted, or a plain invitation\'s changes nothing', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    await propose(s, first)
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const second = m.offer()
    const live = await propose(s, second)
    // An older offer of the membership: the live one is not it.
    const older = await propose(s, m.offer({ replacesOfferId: first.offerId }))
    expect([older.status, older.body?.code, older.body?.inviteId]).toEqual([409, 'already_invited', live.body.inviteId])
    // Another membership's live invitation: never this membership's to replace.
    const n = await aMember(s)
    const its = n.offer()
    const theirs = await propose(s, its)
    const across = await propose(s, m.offer({ replacesOfferId: its.offerId }))
    expect([across.status, across.body?.code]).toEqual([409, 'already_invited'])
    const acrossToo = await propose(s, n.offer({ replacesOfferId: second.offerId }))
    expect([acrossToo.status, acrossToo.body?.code]).toEqual([409, 'already_invited'])
    for (const id of [live.body.inviteId, theirs.body.inviteId]) expect(await rowOf(id)).toMatchObject({ status: 'active', useCount: 0 })
    // Accepted meanwhile: it is not replaced, whatever names it.
    await inviteDao.incrementUseCount(live.body.inviteId)
    const accepted = await propose(s, m.offer({ replacesOfferId: second.offerId }))
    expect([accepted.status, accepted.body?.code]).toEqual([409, 'already_invited'])
    expect(await rowOf(live.body.inviteId)).toMatchObject({ status: 'exhausted', proposalId: asId(m.id) })
    // A plain invitation names no renewal: its id under another invitation is a conflict, as before.
    const plain = proposal(s, { offerId: oid() })
    const row = await propose(s, plain)
    const other = await propose(s, { ...plain, offerId: oid(), replacesOfferId: plain.offerId })
    expect([other.status, other.body?.code]).toEqual([409, 'proposal_conflict'])
    expect((await rowOf(row.body.inviteId)).status).toBe('active')
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(4)
  })

  it('a revoke that names no invitation (a server before #1464, or an item it queued) is handled as before, and the old limit stays for it', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const one = await propose(s, m.offer({ offerId: undefined }))
    expect(await revoke(s, m.by())).toEqual(REVOKED)
    expect((await rowOf(one.body.inviteId)).status).toBe('revoked')
    const two = await propose(s, m.offer({ offerId: undefined }))
    expect(two.body?.inviteId).not.toBe(one.body.inviteId)
    // A late revoke of the first, naming nothing, finds the renewal by the membership's id: the limit #1464 keeps for them.
    expect(await revoke(s, m.by())).toEqual(REVOKED)
    expect((await rowOf(two.body.inviteId)).status).toBe('revoked')
    // A row that names its invitation is revoked by such a revoke as well: a server gone back to an older build.
    const named = m.offer()
    const three = await propose(s, named)
    expect(await revoke(s, m.by())).toEqual(REVOKED)
    expect((await rowOf(three.body.inviteId)).status).toBe('revoked')
    const four = await propose(s, m.offer())
    await inviteDao.incrementUseCount(four.body.inviteId)
    const accepted = await revoke(s, m.by())
    expect([accepted.status, accepted.body?.code]).toEqual([409, 'already_accepted'])
    const unknown = await revoke(s, { ...m.by(), proposalId: oid() })
    expect([unknown.status, unknown.body?.code]).toEqual([409, 'unknown_proposal'])
  })

  it('route 1 answers a proposal by its invitation: the same is a repeat, a late retry of an old one never comes back, another beside a live one is refused', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const first = m.offer()
    const one = await propose(s, first)
    expect((await propose(s, first)).body?.inviteId).toBe(one.body.inviteId)
    // Another invitation of the membership while this one is live: one live invitation per membership.
    const beside = await propose(s, m.offer())
    expect([beside.status, beside.body?.code, beside.body?.inviteId]).toEqual([409, 'already_invited', one.body.inviteId])
    // A message naming none (a server before #1464) is answered as before: a repeat of the live row.
    expect((await propose(s, m.offer({ offerId: undefined }))).body?.inviteId).toBe(one.body.inviteId)
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(1)
    // Withdrawn and renewed; a late retry of the first proposal is answered from its own row, and records nothing.
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const two = await propose(s, m.offer())
    const late = await propose(s, first)
    expect([late.status, late.body?.state, late.body?.inviteId]).toEqual([200, 'recorded', one.body.inviteId])
    expect((await rowOf(two.body.inviteId)).status).toBe('active')
    // Once the renewal is spent too, the old proposal still never comes back.
    await Invite.updateOne({ _id: two.body.inviteId }, { $set: { status: 'revoked' } })
    expect((await propose(s, first)).body?.inviteId).toBe(one.body.inviteId)
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(2)
    expect(await Invite.countDocuments({ orgId: s.oid, status: 'active' })).toBe(0)
    const three = await propose(s, m.offer())
    expect([three.status, three.body?.state]).toEqual([200, 'recorded'])
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(3)
    // A plain invitation's id under another invitation is a conflict, as another server or address is.
    const plain = proposal(s, { offerId: oid() })
    expect((await propose(s, plain)).status).toBe(200)
    const other = await propose(s, { ...plain, offerId: oid() })
    expect([other.status, other.body?.code]).toEqual([409, 'proposal_conflict'])
    const elsewhere = await propose(s, { ...plain, targetEmail: 'someone-else@mail.test' })
    expect([elsewhere.status, elsewhere.body?.code]).toEqual([409, 'proposal_conflict'])
  })

  it('the mirror sanctions the membership\'s person by the membership, whichever of its invitations was accepted, and a late revoke of the old one changes nothing of it', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const before = await unsanctioned(s)
    const first = m.offer()
    await propose(s, first)
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    const joe = await aCloudPerson()
    const renewal = await heldAndAccepted(s, m.held._id, joe, { offerId: oid() })
    expect(await revoke(s, m.by(first.offerId))).toEqual(REVOKED)
    expect(await Invite.findById(renewal._id).lean().exec()).toMatchObject({ status: 'exhausted', join: { state: 'accepted', identityId: joe._id } })
    await sendPage(s, [{ ...m.held, identityId: joe._id, updatedAt: new Date() }])
    expect(await copyOf(m.held._id)).toMatchObject({ identityId: joe._id, email: joe.email })
    expect(await unsanctioned(s)).toBe(before)
  })

  /** #1484: a revoke of the renewal `renewal` that names the invitation it renews too, as a server of #1484 sends it. */
  const renewing = (m: Awaited<ReturnType<typeof aMember>>, renewal: Record<string, any>) => ({ ...m.by(renewal.offerId), replacesOfferId: renewal.replacesOfferId })
  /** #1484: B29's stray: the first invitation's revoke answered `unknown_proposal`, then its late proposal recorded live. */
  async function aStray(s: Server, m: Awaited<ReturnType<typeof aMember>>) {
    const first = m.offer()
    const early = await revoke(s, m.by(first.offerId))
    expect([early.status, early.body?.code]).toEqual([409, 'unknown_proposal'])
    const stray = await propose(s, first)
    expect([stray.status, (await rowOf(stray.body.inviteId)).status]).toEqual([200, 'active'])
    return { first, inviteId: stray.body.inviteId as string }
  }
  /** #1484: `landing` runs as route 2's update of the stray it found goes, once: a request that lands between the two. */
  const withARevokeLanding = async <T>(landing: () => Promise<unknown>, f: () => Promise<T>): Promise<T> => {
    const model: any = Invite
    const original = model.updateOne
    let once = false
    model.updateOne = function (this: unknown, ...args: any[]) {
      if (once || args[1]?.$set?.status !== 'revoked' || args[1]?.$unset) return original.apply(model, args)
      once = true
      return { exec: async () => { await landing(); return original.apply(model, args).exec() } }
    }
    try {
      return await f()
    } finally {
      model.updateOne = original
    }
  }

  it('#1484: a renewal whose own message 1 never reached the cloud, withdrawn while B29\'s stray is live, revokes the stray it renews: revoked', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const { first, inviteId } = await aStray(s, m)
    // The renewal X2 names the stray as the one it renews; its message 1 never arrives.
    const renewal = m.offer({ replacesOfferId: first.offerId })
    // A revoke naming X2 alone (a server before #1484) is refused as before, and nothing changes.
    const alone = await revoke(s, m.by(renewal.offerId))
    expect([alone.status, alone.body?.code]).toEqual([409, 'invite_not_current'])
    expect((await rowOf(inviteId)).status).toBe('active')
    // Naming what X2 renews: the stray is revoked, in its place under the membership's id.
    expect(await revoke(s, renewing(m, renewal))).toEqual(REVOKED)
    const row = await rowOf(inviteId)
    expect([row.status, String(row.proposalId), String(row.offerId), row.useCount]).toEqual(['revoked', m.id, first.offerId, 0])
    expect(await inviteDao.incrementUseCount(inviteId)).toBeNull()
    // Asked again: nothing of the membership is live, nothing to cancel.
    const again = await revoke(s, renewing(m, renewal))
    expect([again.status, again.body?.code]).toEqual([409, 'unknown_proposal'])
    expect(await Invite.countDocuments({ orgId: s.oid })).toBe(1)
    // The member invited again: the revoked stray is spent, and replaced as such.
    const next = m.offer({ replacesOfferId: renewal.offerId })
    const three = await propose(s, next)
    expect([three.status, three.body?.state]).toEqual([200, 'recorded'])
    expect(await rowOf(three.body.inviteId)).toMatchObject({ status: 'active', proposalId: asId(m.id), offerId: asId(next.offerId) })
    expect(await rowOf(inviteId)).toMatchObject({ status: 'revoked', replacedProposalId: asId(m.id) })
  })

  it('#1484 (#1483 review 2): after a cloud rollback, the stray an older cloud answered the renewal with as a repeat is revoked by the renewal\'s withdrawal', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const { first, inviteId } = await aStray(s, m)
    const renewal = m.offer({ replacesOfferId: first.offerId })
    // The older cloud drops both names (Elysia keeps only what its schema declares) and reads the id alone: a repeat.
    const older = await propose(s, { ...renewal, offerId: undefined, replacesOfferId: undefined })
    expect([older.status, older.body?.state, older.body?.inviteId]).toEqual([200, 'recorded', inviteId])
    // The cloud of #1464 back: the server's withdrawal of X2 names it, and what it renews.
    const alone = await revoke(s, m.by(renewal.offerId))
    expect([alone.status, alone.body?.code]).toEqual([409, 'invite_not_current'])
    expect(await revoke(s, renewing(m, renewal))).toEqual(REVOKED)
    expect(await rowOf(inviteId)).toMatchObject({ status: 'revoked', proposalId: asId(m.id), offerId: asId(first.offerId), useCount: 0 })
    expect(await Invite.countDocuments({ orgId: s.oid, status: 'active' })).toBe(0)
  })

  it('#1484: a replacesOfferId naming a used row, another membership\'s, another org\'s, an older one or a plain invitation is answered as before, and nothing changes', async () => {
    const s = await aLinkedServer()
    // Used: the stray was accepted; refused as before, and it stays accepted.
    const m = await aMember(s)
    const { first, inviteId } = await aStray(s, m)
    expect(await inviteDao.incrementUseCount(inviteId)).not.toBeNull()
    const used = await revoke(s, renewing(m, m.offer({ replacesOfferId: first.offerId })))
    expect([used.status, used.body?.code]).toEqual([409, 'invite_not_current'])
    expect(await rowOf(inviteId)).toMatchObject({ status: 'exhausted', useCount: 1, proposalId: asId(m.id) })
    // Another membership's: its live row is never this membership's to revoke, whatever the membership holds.
    const n = await aMember(s)
    const theirs = await aStray(s, n)
    const bare = await aMember(s)
    const nothing = await revoke(s, renewing(bare, bare.offer({ replacesOfferId: theirs.first.offerId })))
    expect([nothing.status, nothing.body?.code]).toEqual([409, 'unknown_proposal'])
    const o = await aMember(s)
    const its = await aStray(s, o)
    const across = await revoke(s, renewing(o, o.offer({ replacesOfferId: theirs.first.offerId })))
    expect([across.status, across.body?.code]).toEqual([409, 'invite_not_current'])
    // Another org's: the same membership's id and invitation, named for another org of the server.
    const secondOrg = await aSecondOrgOn(s)
    const elsewhere = await revoke(s, { ...renewing(n, n.offer({ replacesOfferId: theirs.first.offerId })), orgId: secondOrg })
    expect([elsewhere.status, elsewhere.body?.code]).toEqual([409, 'unknown_proposal'])
    for (const id of [theirs.inviteId, its.inviteId]) expect(await rowOf(id)).toMatchObject({ status: 'active', useCount: 0 })
    // An older invitation of the membership: the live one is another.
    const p = await aMember(s)
    const older = p.offer()
    await propose(s, older)
    expect(await revoke(s, p.by(older.offerId))).toEqual(REVOKED)
    const live = await propose(s, p.offer())
    const notIt = await revoke(s, renewing(p, p.offer({ replacesOfferId: older.offerId })))
    expect([notIt.status, notIt.body?.code]).toEqual([409, 'invite_not_current'])
    expect((await rowOf(live.body.inviteId)).status).toBe('active')
    // A plain invitation's row is never a stray.
    const plain = proposal(s, { offerId: oid() })
    const row = await propose(s, plain)
    const named = await revoke(s, { proposalId: plain.proposalId, orgId: s.orgId, byIid: String(s.ana._id), offerId: oid(), replacesOfferId: plain.offerId })
    expect([named.status, named.body?.code]).toEqual([409, 'invite_not_current'])
    expect((await rowOf(row.body.inviteId)).status).toBe('active')
    // A revoke naming no invitation of its own reads no replacesOfferId: by the id alone, as before #1464.
    const q = await aMember(s)
    const qs = await aStray(s, q)
    expect(await revoke(s, { ...q.by(), replacesOfferId: oid() })).toEqual(REVOKED)
    expect((await rowOf(qs.inviteId)).status).toBe('revoked')
  })

  it('#1484: the revoke of the stray and an acceptance of it at once: one wins', async () => {
    const s = await aLinkedServer()
    // The acceptance lands between the stray's finding and its update: it wins, and the revoke is refused as before.
    const m = await aMember(s)
    const a = await aStray(s, m)
    let accepted: unknown
    const lost = await withARevokeLanding(async () => { accepted = await inviteDao.incrementUseCount(a.inviteId) }, () => revoke(s, renewing(m, m.offer({ replacesOfferId: a.first.offerId }))))
    expect([accepted != null, lost.status, lost.body?.code]).toEqual([true, 409, 'invite_not_current'])
    expect(await rowOf(a.inviteId)).toMatchObject({ status: 'exhausted', useCount: 1 })
    // The revoke first: the acceptance finds it revoked.
    const n = await aMember(s)
    const b = await aStray(s, n)
    expect(await revoke(s, renewing(n, n.offer({ replacesOfferId: b.first.offerId })))).toEqual(REVOKED)
    expect(await inviteDao.incrementUseCount(b.inviteId)).toBeNull()
    expect(await rowOf(b.inviteId)).toMatchObject({ status: 'revoked', useCount: 0 })
    // Both at once: exactly one of them.
    const o = await aMember(s)
    const c = await aStray(s, o)
    const [r, taken] = await Promise.all([revoke(s, renewing(o, o.offer({ replacesOfferId: c.first.offerId }))), inviteDao.incrementUseCount(c.inviteId)])
    const row = await rowOf(c.inviteId)
    if (taken) expect([r.body?.code, row.status, row.useCount]).toEqual(['invite_not_current', 'exhausted', 1])
    else expect([r.body, row.status, row.useCount]).toEqual([REVOKED.body, 'revoked', 0])
  })

  it('#1484: the renewal\'s own message 1 that lands as its revoke finds the stray: the stray replaced, the renewal revoked, nothing live', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const { first, inviteId } = await aStray(s, m)
    const renewal = m.offer({ replacesOfferId: first.offerId })
    let two: any
    const r = await withARevokeLanding(async () => { two = await propose(s, renewal) }, () => revoke(s, renewing(m, renewal)))
    expect([two.status, two.body?.state, r]).toEqual([200, 'recorded', REVOKED])
    expect(await rowOf(inviteId)).toMatchObject({ status: 'revoked', replacedProposalId: asId(m.id), offerId: asId(first.offerId) })
    expect(await rowOf(two.body.inviteId)).toMatchObject({ status: 'revoked', proposalId: asId(m.id), offerId: asId(renewal.offerId) })
    expect(await Invite.countDocuments({ orgId: s.oid, status: 'active' })).toBe(0)
  })

  /**
   * #1484 mend 1 (F2): `landing` runs just before route 2's read that `isRead` knows, once: a request that lands there.
   * #1490: or just before its `findOneAndUpdate` that `isRead` knows.
   */
  const withAReadLanding = async <T>(isRead: (filter: any, fields: any) => boolean, landing: () => Promise<unknown>, f: () => Promise<T>, method: 'findOne' | 'findOneAndUpdate' = 'findOne'): Promise<T> => {
    const model: any = Invite
    const original = model[method]
    let once = false
    model[method] = function (this: unknown, ...args: any[]) {
      if (once || !isRead(args[0], args[1])) return original.apply(model, args)
      once = true
      return { lean: () => ({ exec: async () => { await landing(); return original.apply(model, args).lean().exec() } }) }
    }
    try {
      return await f()
    } finally {
      model[method] = original
    }
  }
  /** Route 2's read of the membership's current row, and its look for the stray named. */
  const READS: Array<[string, (filter: any, fields: any) => boolean]> = [
    ['between the read of the current row and the look for the stray', filter => filter?.existingMember === true && filter?.offerId !== undefined],
    ['just before the read of the current row', (filter, fields) => Object.keys(filter ?? {}).sort().join() === 'orgId,proposalId' && fields?.offerId === 1],
  ]
  for (const [when, isRead] of READS) {
    it(`#1484 mend 1 (F2): the renewal's own message 1 that lands ${when}: no stray is found, and the renewal is revoked, nothing live`, async () => {
      const s = await aLinkedServer()
      const m = await aMember(s)
      const { first, inviteId } = await aStray(s, m)
      const renewal = m.offer({ replacesOfferId: first.offerId })
      let two: any
      const r = await withAReadLanding(isRead, async () => { two = await propose(s, renewal) }, () => revoke(s, renewing(m, renewal)))
      expect([two?.status, two?.body?.state, r]).toEqual([200, 'recorded', REVOKED])
      expect(await rowOf(inviteId)).toMatchObject({ status: 'revoked', replacedProposalId: asId(m.id), offerId: asId(first.offerId) })
      expect(await rowOf(two.body.inviteId)).toMatchObject({ status: 'revoked', proposalId: asId(m.id), offerId: asId(renewal.offerId) })
      expect(await Invite.countDocuments({ orgId: s.oid, status: 'active' })).toBe(0)
    })
  }

  /** #1490: the membership's current row on the cloud is legacy (no `offerId`) and spent (revoked). */
  async function aSpentLegacyRow(s: Server, m: Awaited<ReturnType<typeof aMember>>) {
    const legacy = await propose(s, m.offer({ offerId: undefined }))
    expect(await revoke(s, m.by())).toEqual(REVOKED)
    const row = await rowOf(legacy.body.inviteId)
    expect([row.status, row.offerId, String(row.proposalId)]).toEqual(['revoked', undefined, m.id])
    return legacy.body.inviteId as string
  }
  /** #1490: route 2's two looks for the legacy row, once it read the current row as legacy: its update, then its read. */
  const LEGACY_LOOKS: Array<[string, 'findOne' | 'findOneAndUpdate']> = [
    ['between the read of the current row and the legacy row\'s update', 'findOneAndUpdate'],
    ['between the legacy row\'s update and its read', 'findOne'],
  ]
  const isLegacyLook = (filter: any) => filter?.offerId?.$exists === false
  for (const [when, method] of LEGACY_LOOKS) {
    it(`#1490: beside a spent legacy row, the named renewal's own message 1 that lands ${when} is revoked, nothing live`, async () => {
      const s = await aLinkedServer()
      const m = await aMember(s)
      const legacy = await aSpentLegacyRow(s, m)
      const renewal = m.offer()
      let two: any
      const r = await withAReadLanding(isLegacyLook, async () => { two = await propose(s, renewal) }, () => revoke(s, m.by(renewal.offerId)), method)
      expect([two?.status, two?.body?.state, r]).toEqual([200, 'recorded', REVOKED])
      expect(await rowOf(legacy)).toMatchObject({ status: 'revoked', replacedProposalId: asId(m.id) })
      expect(await rowOf(two.body.inviteId)).toMatchObject({ status: 'revoked', proposalId: asId(m.id), offerId: asId(renewal.offerId) })
      expect(await Invite.countDocuments({ orgId: s.oid, status: 'active' })).toBe(0)
    })

    it(`#1490: beside a spent legacy row, another invitation that lands ${when} is never revoked, and the named one, absent, is unknown_proposal as before`, async () => {
      const s = await aLinkedServer()
      const m = await aMember(s)
      await aSpentLegacyRow(s, m)
      let other: any
      const r = await withAReadLanding(isLegacyLook, async () => { other = await propose(s, m.offer()) }, () => revoke(s, m.by(oid())), method)
      expect([other?.status, other?.body?.state, r.status, r.body?.code]).toEqual([200, 'recorded', 409, 'unknown_proposal'])
      expect((await rowOf(other.body.inviteId)).status).toBe('active')
    })
  }

  it('#1490: beside a spent legacy row, the named renewal that landed and was accepted meanwhile is already_accepted; with nothing landed the answer is the legacy row\'s, as before', async () => {
    const s = await aLinkedServer()
    const m = await aMember(s)
    const legacy = await aSpentLegacyRow(s, m)
    const renewal = m.offer()
    // Nothing landed: the legacy row, revoked already, answers by the id alone and keeps it.
    expect(await revoke(s, m.by(renewal.offerId))).toEqual(REVOKED)
    expect(String((await rowOf(legacy)).proposalId)).toBe(m.id)
    let two: any
    const r = await withAReadLanding(isLegacyLook, async () => {
      two = await propose(s, renewal)
      await inviteDao.incrementUseCount(two.body.inviteId)
    }, () => revoke(s, m.by(renewal.offerId)), 'findOneAndUpdate')
    expect([two?.body?.state, r.status, r.body?.code]).toEqual(['recorded', 409, 'already_accepted'])
    expect(await rowOf(two.body.inviteId)).toMatchObject({ status: 'exhausted', useCount: 1 })
  })
})

describe('#1464, the server: each message 1 names its invitation, and a revoke the one it withdraws', () => {
  /** The cloud's relay routes, faked: every body the server posted, in order, and whether a revoke is answered. */
  function aCloud() {
    const state = { revokes: 'revoked' as 'revoked' | 'down', invites: 'recorded' as 'recorded' | 'refused', asked: [] as Array<{ route: 'invite' | 'revoke'; body: any }> }
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = new URL(String(url))
      if (u.origin !== 'https://lgrai.test') return realFetch(url, init)
      const body = JSON.parse(init.body ?? '{}')
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
      if (u.pathname === '/api/node/v1/relay/invites/revoke') {
        state.asked.push({ route: 'revoke', body })
        return state.revokes === 'down' ? new Response('down', { status: 503 }) : json(200, { state: 'revoked' })
      }
      if (u.pathname === '/api/node/v1/relay/invites') {
        state.asked.push({ route: 'invite', body })
        if (state.invites === 'refused') return json(409, { code: 'already_invited', message: 'That member has a live invitation of the organization already.' })
        return json(200, { state: 'recorded', inviteId: hex(), expiresAt: new Date(Date.now() + 86_400_000), mail: 'sent' })
      }
      return new Response('not found', { status: 404 })
    }) as any
    return state
  }
  const itemOf = (id: string) => Outbox.findById(id).lean().exec() as Promise<any>
  const HEX = /^[0-9a-f]{24}$/

  it('a renewal: the revoke names the old invitation, never the renewal, and the renewal goes with an id of its own; withdrawing it names that one', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    const cloud = aCloud()
    expect((await inviteMember(shop, { memberId: id })).status).toBe(200)
    const old = (await itemOf(id)).payload.offerId
    expect([HEX.test(old), old === id, cloud.asked[0].body.offerId === old]).toEqual([true, false, true])
    // The first invitation renews none.
    expect('replacesOfferId' in cloud.asked[0].body).toBe(false)
    // Never answered for good: renewed. lgrai.app is down for the route's own revoke, and the worker's goes later.
    await Outbox.updateOne({ _id: id }, { $set: { state: 'failed', attempts: 3 }, $unset: { answer: 1 } })
    cloud.revokes = 'down'
    const r = await inviteMember(shop, { memberId: id })
    expect([r.status, r.body?.reason]).toEqual([202, 'revoke_first'])
    const kept = await itemOf(id)
    const fresh = kept.renewal.payload.offerId
    expect([HEX.test(fresh), fresh === old, kept.payload.offerId === old]).toEqual([true, false, true])
    // Mend 1 (F2): the renewal names the invitation it renews.
    expect(kept.renewal.payload.replacesOfferId).toBe(old)
    cloud.revokes = 'revoked'
    await Outbox.updateOne({ _id: id }, { $set: { 'revoke.nextAt': new Date() } })
    await outboxTick()
    const sent = cloud.asked.slice(1).map(a => [a.route, a.body.offerId])
    expect(sent).toEqual([['revoke', old], ['revoke', old], ['invite', fresh]])
    // The first invitation renews none, so neither does its revoke.
    expect(cloud.asked.slice(1, 3).map(a => 'replacesOfferId' in a.body)).toEqual([false, false])
    expect((await itemOf(id)).payload.offerId).toBe(fresh)
    // The administrator withdraws the renewal: the route's revoke names it, and (#1484) the invitation it renews.
    const withdrawn = await call(shop.app, 'DELETE', `/api/org/${shop.orgId}/invite/${id}`, await bearerOf(shop.admin, shop.ana))
    expect(withdrawn.status).toBe(200)
    expect(cloud.asked.at(-1)).toEqual({ route: 'revoke', body: { proposalId: id, orgId: shop.orgId, byIid: String(shop.ana._id), offerId: fresh, replacesOfferId: old } })
  })

  it('mend 1 (F2): an invitation after a spent one names it as the one it renews; after one the cloud refused, the one that renewed', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    const cloud = aCloud()
    expect((await inviteMember(shop, { memberId: id })).status).toBe(200)
    const x1 = (await itemOf(id)).payload.offerId
    // Withdrawn, the revoke answered: spent, freed by the next invitation, which names it.
    const withdrawn = await call(shop.app, 'DELETE', `/api/org/${shop.orgId}/invite/${id}`, await bearerOf(shop.admin, shop.ana))
    expect(withdrawn.status).toBe(200)
    cloud.invites = 'refused'
    expect((await inviteMember(shop, { memberId: id })).status).toBe(409)
    const x2 = await itemOf(id)
    expect([x2.state, x2.answer?.code, x2.payload.replacesOfferId, x2.payload.offerId === x1]).toEqual(['failed', 'already_invited', x1, false])
    // The cloud refused that one, so it recorded nothing of it: the next renews what it renewed.
    cloud.invites = 'recorded'
    expect((await inviteMember(shop, { memberId: id })).status).toBe(200)
    const x3 = await itemOf(id)
    expect([x3.payload.replacesOfferId, x3.payload.offerId === x2.payload.offerId]).toEqual([x1, false])
    expect(cloud.asked.filter(a => a.route === 'invite').map(a => a.body.replacesOfferId)).toEqual([undefined, x1, x1])
  })

  it('an item queued before #1464 (its message 1 names no invitation) is revoked naming none, as before', async () => {
    const shop = await aShop()
    const cloud = aCloud()
    const id = hex()
    await Outbox.create({
      _id: id, orgId: shop.org._id, kind: 'invite', state: 'withdrawn', withdrawnAt: new Date(), nextAt: new Date(), attempts: 1,
      payload: { proposalId: id, orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: 'old@shop.test' },
      revoke: { state: 'owed', byIid: String(shop.ana._id), attempts: 0, nextAt: new Date() },
    })
    expect(await revokeOne()).toBe('done')
    expect(cloud.asked).toEqual([{ route: 'revoke', body: { proposalId: id, orgId: shop.orgId, byIid: String(shop.ana._id) } }])
  })

  it('#1484: the worker\'s revoke of a withdrawn renewal names the invitation it renews beside its own; a renewal\'s waiting one is never named', async () => {
    const shop = await aShop()
    const cloud = aCloud()
    const [id, x1, x2, x3] = [hex(), hex(), hex(), hex()]
    await Outbox.create({
      _id: id, orgId: shop.org._id, kind: 'invite', state: 'withdrawn', withdrawnAt: new Date(), nextAt: new Date(), attempts: 1,
      payload: { proposalId: id, orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: 'lena@shop.test', existingMember: true, offerId: x2, replacesOfferId: x1 },
      renewal: { payload: { proposalId: id, orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: 'lena@shop.test', existingMember: true, offerId: x3, replacesOfferId: x2 }, by: String(shop.admin._id), at: new Date() },
      revoke: { state: 'owed', byIid: String(shop.ana._id), attempts: 0, nextAt: new Date() },
    })
    expect(await revokeOne()).toBe('done')
    expect(cloud.asked).toEqual([{ route: 'revoke', body: { proposalId: id, orgId: shop.orgId, byIid: String(shop.ana._id), offerId: x2, replacesOfferId: x1 } }])
  })

  it('#1484 mend 1 (F1): the attempt is on the item before message 1 leaves, from the route and from the worker', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    const cloud = aCloud()
    const faked = globalThis.fetch
    const asPosted: Array<[string, number]> = []
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).endsWith('/api/node/v1/relay/invites')) {
        const item = await itemOf(id)
        asPosted.push([item.state, item.attempts])
        if (asPosted.length === 1) throw new Error('The operation timed out.')
      }
      return faked(url, init)
    }) as any
    expect((await inviteMember(shop, { memberId: id })).status).toBe(202)
    await Outbox.updateOne({ _id: id }, { $set: { nextAt: new Date() } })
    await outboxTick()
    expect([asPosted, (await itemOf(id)).state, cloud.asked.length]).toEqual([[['sending', 1], ['sending', 2]], 'sent', 1])
  })

  it('#1484 mend 1 (F1): an invitation after one withdrawn before it was ever sent names what that one renewed; after any that was sent, or whose revoke was asked, that one', async () => {
    const shop = await aShop()
    const id = String(shop.member._id)
    const [x1, x2] = [hex(), hex()]
    const now = new Date()
    const refusedJoin = { joinId: hex(), iid: hex(), outcome: 'refused', reason: 'withdrawn', at: now, ackedAt: now }
    const revoked = { state: 'done', byIid: String(shop.ana._id), attempts: 1, nextAt: now, doneAt: now, answer: { status: 200, state: 'revoked' } }
    const cases: Array<[string, Record<string, unknown>, string | undefined, { replaces?: string }]> = [
      ['never sent', { attempts: 0 }, x1, { replaces: x1 }],
      ['never sent, renewing none', { attempts: 0 }, undefined, {}],
      // Its join waited here, so it was withdrawn here alone and owes no revoke: the attempts alone say it was sent.
      ['sent, no revoke', { attempts: 1, join: refusedJoin }, x1, { replaces: x2 }],
      // Never sent in 45 days (failed), then renewed: its revoke was asked, and named what it renewed too.
      ['no attempt, its revoke done', { attempts: 0, revoke: revoked }, x1, { replaces: x2 }],
    ]
    for (const [what, fields, renews, freed] of cases) {
      await Outbox.create({
        _id: id, orgId: shop.org._id, kind: 'invite', state: 'withdrawn', withdrawnAt: now, nextAt: now, ...fields,
        payload: { proposalId: id, orgId: shop.orgId, inviterIid: String(shop.ana._id), targetEmail: 'lena@shop.test', existingMember: true, offerId: x2, ...(renews ? { replacesOfferId: renews } : {}) },
      })
      expect([what, await memberItemFree(shop.orgId, id)]).toEqual([what, freed])
      expect(await itemOf(id)).toBeNull()
    }
  })
})

describe('#1464, across a cloud and a server', () => {
  it('a withdrawal whose first revoke timed out, the member invited again, then that revoke reaching the cloud: the new invitation stays live', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    const lenaEmail = `lena-${randomBytes(3).toString('hex')}@shop.test`
    await sendPage(s, [held])
    const moved = {
      orgs: await Org.collection.find({ _id: s.oid }).toArray(),
      roles: await Role.collection.find({ orgId: s.oid }).toArray(),
      identities: await Identity.collection.find({ _id: s.ana._id }).toArray(),
      users: await User.collection.find({ _id: s.anaMember._id }).toArray(),
    }
    const sides = twoSides(s, tokenFile(s.nodeToken))
    await sides.enter('server')
    for (const [name, docs] of Object.entries(moved)) await mongoose.connection.db!.collection(name).insertMany(docs as any[])
    await homeNewOrg(s.orgId)
    await Identity.collection.insertOne({ _id: held.identityId, email: lenaEmail, emailVerified: false, firstName: 'Lena', lastName: 'Local', isActive: true, tokenVersion: 0 } as any)
    await User.collection.insertOne({ ...held, email: lenaEmail, firstName: 'Lena', lastName: 'Local' } as any)
    mailsBeside(sides.cloud)
    // The server's first revoke never comes back: it is kept here, to reach the cloud later.
    const through = globalThis.fetch
    const lost: any[] = []
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).endsWith('/api/node/v1/relay/invites/revoke') && !lost.length) {
        lost.push(JSON.parse(init.body))
        throw new Error('The operation timed out.')
      }
      return through(url, init)
    }) as any
    const anaHere: any = await User.findById(s.anaMember._id).exec()
    const bearer = await bearerOf(anaHere, s.ana)
    const invite = () => call(s.app, 'POST', `/api/org/${s.orgId}/invite`, bearer, { memberId: String(held._id) })
    const withdraw = () => call(s.app, 'DELETE', `/api/org/${s.orgId}/invite/${String(held._id)}`, bearer)
    expect((await invite()).status).toBe(200)
    const first = (await Outbox.findById(String(held._id)).lean().exec() as any).payload.offerId
    expect((await withdraw()).status).toBe(503)
    expect((await withdraw()).status).toBe(200)
    const again: any = await (await invite()).json()
    expect(again.state).toBe('recorded')
    const second = (await Outbox.findById(String(held._id)).lean().exec() as any).payload.offerId
    expect([lost.length, lost[0]?.offerId === first, second === first]).toEqual([1, true, false])

    // The lost revoke reaches the cloud now.
    await sides.enter('cloud')
    const late = await call(s.app, 'POST', '/api/node/v1/relay/invites/revoke', s.nodeToken, lost[0])
    expect([late.status, await late.json()]).toEqual([200, { state: 'revoked' }])
    const live: any = await Invite.findOne({ proposalId: held._id }).lean().exec()
    expect([live.status, String(live.offerId), String(live._id)]).toEqual(['active', second, again.inviteId])
    expect(await Invite.countDocuments({ orgId: s.oid, status: 'revoked' })).toBe(1)
  })

  it('mend 1 (F2), B29\'s race: a proposal that reaches the cloud after its revoke was answered, the member invited again: the stray is replaced, and the new one can be withdrawn', async () => {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    const lenaEmail = `lena-${randomBytes(3).toString('hex')}@shop.test`
    await sendPage(s, [held])
    const moved = {
      orgs: await Org.collection.find({ _id: s.oid }).toArray(),
      roles: await Role.collection.find({ orgId: s.oid }).toArray(),
      identities: await Identity.collection.find({ _id: s.ana._id }).toArray(),
      users: await User.collection.find({ _id: s.anaMember._id }).toArray(),
    }
    const sides = twoSides(s, tokenFile(s.nodeToken))
    await sides.enter('server')
    for (const [name, docs] of Object.entries(moved)) await mongoose.connection.db!.collection(name).insertMany(docs as any[])
    await homeNewOrg(s.orgId)
    await Identity.collection.insertOne({ _id: held.identityId, email: lenaEmail, emailVerified: false, firstName: 'Lena', lastName: 'Local', isActive: true, tokenVersion: 0 } as any)
    await User.collection.insertOne({ ...held, email: lenaEmail, firstName: 'Lena', lastName: 'Local' } as any)
    mailsBeside(sides.cloud)
    // The server's first message 1 never comes back: it is kept here, to reach the cloud after its revoke.
    const through = globalThis.fetch
    const lost: any[] = []
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).endsWith('/api/node/v1/relay/invites') && !lost.length) {
        lost.push(JSON.parse(init.body))
        throw new Error('The operation timed out.')
      }
      return through(url, init)
    }) as any
    const anaHere: any = await User.findById(s.anaMember._id).exec()
    const bearer = await bearerOf(anaHere, s.ana)
    const invite = () => call(s.app, 'POST', `/api/org/${s.orgId}/invite`, bearer, { memberId: String(held._id) })
    const withdraw = () => call(s.app, 'DELETE', `/api/org/${s.orgId}/invite/${String(held._id)}`, bearer)
    expect((await invite()).status).toBe(202)
    // Withdrawn: the revoke the worker owes reaches the cloud first, which holds nothing under the id.
    expect((await withdraw()).status).toBe(200)
    await Outbox.updateOne({ _id: String(held._id) }, { $set: { 'revoke.nextAt': new Date() } })
    expect(await revokeOne()).toBe('done')
    const item: any = await Outbox.findById(String(held._id)).lean().exec()
    expect([item.state, item.revoke?.answer?.code]).toEqual(['withdrawn', 'unknown_proposal'])
    // The lost proposal reaches the cloud now, and is recorded live: B29's race.
    await sides.enter('cloud')
    const late = await call(s.app, 'POST', '/api/node/v1/relay/invites', s.nodeToken, lost[0])
    expect([late.status, ((await late.json()) as any).state]).toEqual([200, 'recorded'])
    await sides.enter('server')
    // Invited again: the new invitation names the stray as the one it renews, and the cloud replaces it.
    const againRes = await invite()
    const again: any = await againRes.json()
    expect([againRes.status, again.state]).toEqual([200, 'recorded'])
    const renewal = (await Outbox.findById(String(held._id)).lean().exec() as any).payload
    expect([renewal.replacesOfferId, renewal.offerId === lost[0].offerId]).toEqual([lost[0].offerId, false])
    await sides.enter('cloud')
    const stray: any = await Invite.findOne({ orgId: s.oid, offerId: lost[0].offerId }).lean().exec()
    expect([stray.status, stray.proposalId, String(stray.replacedProposalId)]).toEqual(['revoked', undefined, String(held._id)])
    const live: any = await Invite.findOne({ proposalId: held._id }).lean().exec()
    expect([live.status, String(live.offerId), String(live._id)]).toEqual(['active', renewal.offerId, again.inviteId])
    // Withdrawn on the server: the revoke names the renewal, and the cloud revokes it.
    await sides.enter('server')
    expect((await withdraw()).status).toBe(200)
    await sides.enter('cloud')
    expect(await Invite.countDocuments({ orgId: s.oid, status: 'active' })).toBe(0)
    expect(await Invite.countDocuments({ orgId: s.oid, status: 'revoked' })).toBe(2)
  })
})

describe('#1484, across a cloud and a server', () => {
  /**
   * A member the server holds, the org moved to the server's side, and the server's message 1 posts: each one `lose`
   * says is kept (thrown as a timeout, to reach the cloud later); `strip` posts it as a cloud before #1464 reads it.
   */
  async function aServerAndCloud() {
    const s = await aLinkedServer()
    const held = heldMembership(s, await builtinRoleIdOf(s.oid, 'member'))
    const lenaEmail = `lena-${randomBytes(3).toString('hex')}@shop.test`
    await sendPage(s, [held])
    const moved = {
      orgs: await Org.collection.find({ _id: s.oid }).toArray(),
      roles: await Role.collection.find({ orgId: s.oid }).toArray(),
      identities: await Identity.collection.find({ _id: s.ana._id }).toArray(),
      users: await User.collection.find({ _id: s.anaMember._id }).toArray(),
    }
    const sides = twoSides(s, tokenFile(s.nodeToken))
    await sides.enter('server')
    for (const [name, docs] of Object.entries(moved)) await mongoose.connection.db!.collection(name).insertMany(docs as any[])
    await homeNewOrg(s.orgId)
    await Identity.collection.insertOne({ _id: held.identityId, email: lenaEmail, emailVerified: false, firstName: 'Lena', lastName: 'Local', isActive: true, tokenVersion: 0 } as any)
    await User.collection.insertOne({ ...held, email: lenaEmail, firstName: 'Lena', lastName: 'Local' } as any)
    mailsBeside(sides.cloud)
    const through = globalThis.fetch
    const posts = { lose: true, strip: false, count: 0, lost: [] as any[] }
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).endsWith('/api/node/v1/relay/invites')) {
        posts.count++
        if (posts.lose) {
          posts.lost.push(JSON.parse(init.body))
          throw new Error('The operation timed out.')
        }
        if (posts.strip) {
          const { offerId: _o, replacesOfferId: _r, ...older } = JSON.parse(init.body)
          return through(url, { ...init, body: JSON.stringify(older) })
        }
      }
      return through(url, init)
    }) as any
    const anaHere: any = await User.findById(s.anaMember._id).exec()
    const bearer = await bearerOf(anaHere, s.ana)
    const id = String(held._id)
    const invite = () => call(s.app, 'POST', `/api/org/${s.orgId}/invite`, bearer, { memberId: id })
    const withdraw = () => call(s.app, 'DELETE', `/api/org/${s.orgId}/invite/${id}`, bearer)
    const itemOf = () => Outbox.findById(id).lean().exec() as Promise<any>
    /** B29's race: X1 lost, withdrawn (its revoke answered `unknown_proposal`), then X1 reaching the cloud: recorded live. */
    const aStray = async () => {
      expect((await invite()).status).toBe(202)
      expect((await withdraw()).status).toBe(200)
      await Outbox.updateOne({ _id: id }, { $set: { 'revoke.nextAt': new Date() } })
      expect(await revokeOne()).toBe('done')
      expect((await itemOf()).revoke?.answer?.code).toBe('unknown_proposal')
      await sides.enter('cloud')
      const late = await call(s.app, 'POST', '/api/node/v1/relay/invites', s.nodeToken, posts.lost[0])
      const recorded: any = await late.json()
      expect([late.status, recorded.state]).toEqual([200, 'recorded'])
      await sides.enter('server')
      return { x1: posts.lost[0].offerId as string, inviteId: recorded.inviteId as string }
    }
    /** Invited while the server cannot send (its token expired), then withdrawn: message 1 never left, no revoke is owed. */
    const neverSent = async () => {
      const file = config.outbox.tokenFile
      const token = readFileSync(file, 'utf8')
      writeFileSync(file, JSON.stringify({ ...JSON.parse(token), expiresAt: Math.floor(Date.now() / 1000) - 60 }))
      const posted = posts.count
      try {
        expect((await invite()).status).toBe(202)
        expect((await withdraw()).status).toBe(200)
      } finally {
        writeFileSync(file, token)
      }
      const item = await itemOf()
      expect([item.state, item.attempts, item.revoke, posts.count - posted]).toEqual(['withdrawn', 0, undefined, 0])
      return item.payload as { offerId: string; replacesOfferId?: string }
    }
    /** The item withdrawn, and its owed revoke taken by the worker's round. */
    const withdrawByWorker = async () => {
      expect((await withdraw()).status).toBe(200)
      await Outbox.updateOne({ _id: id }, { $set: { 'revoke.nextAt': new Date() } })
      expect(await revokeOne()).toBe('done')
      return itemOf()
    }
    /** On the cloud: the stray revoked and unused, and no invitation of the org live but `live`. */
    const onlyLive = async (stray: { x1: string; inviteId: string }, live: string[]) => {
      await sides.enter('cloud')
      expect(await Invite.findById(stray.inviteId).lean().exec()).toMatchObject({ status: 'revoked', useCount: 0, offerId: asId(stray.x1) })
      expect((await Invite.find({ orgId: s.oid, status: 'active' }).lean().exec() as any[]).map(r => String(r.offerId))).toEqual(live)
      await sides.enter('server')
    }
    return { s, sides, posts, id, invite, withdraw, itemOf, aStray, neverSent, withdrawByWorker, onlyLive }
  }

  it('B29\'s stray live, the renewal\'s own message 1 lost too, the renewal withdrawn: the worker\'s revoke names what it renews, and the cloud revokes the stray', async () => {
    const t = await aServerAndCloud()
    const stray = await t.aStray()
    // Invited again: its message 1 is lost as well, so the cloud never holds X2.
    expect((await t.invite()).status).toBe(202)
    const x2 = (await t.itemOf()).payload
    expect([x2.replacesOfferId, x2.offerId === stray.x1, t.posts.lost.length]).toEqual([stray.x1, false, 2])
    // Withdrawn: the worker's revoke names X2, and X1 as the one X2 renews.
    expect((await t.withdraw()).status).toBe(200)
    await Outbox.updateOne({ _id: t.id }, { $set: { 'revoke.nextAt': new Date() } })
    expect(await revokeOne()).toBe('done')
    const item = await t.itemOf()
    expect([item.state, item.revoke?.state, item.revoke?.answer?.state]).toEqual(['withdrawn', 'done', 'revoked'])
    await t.sides.enter('cloud')
    expect(await Invite.findById(stray.inviteId).lean().exec()).toMatchObject({ status: 'revoked', useCount: 0, offerId: asId(stray.x1) })
    expect(await Invite.countDocuments({ orgId: t.s.oid, status: 'active' })).toBe(0)
  })

  it('#1483 review 2: after a cloud rollback the older cloud answered the renewal as a repeat of the stray; once #1464 is back, withdrawing the renewal revokes the stray', async () => {
    const t = await aServerAndCloud()
    const stray = await t.aStray()
    // The older cloud: it reads the renewal's message 1 without its names, by the id alone: a repeat of the stray.
    t.posts.lose = false
    t.posts.strip = true
    const againRes = await t.invite()
    const again: any = await againRes.json()
    expect([againRes.status, again.state, again.inviteId]).toEqual([200, 'recorded', stray.inviteId])
    expect((await t.itemOf()).payload.replacesOfferId).toBe(stray.x1)
    // The cloud of #1464 back: the route's revoke of the recorded renewal names it, and X1.
    t.posts.strip = false
    const withdrawn = await t.withdraw()
    expect(withdrawn.status).toBe(200)
    await t.sides.enter('cloud')
    expect(await Invite.findById(stray.inviteId).lean().exec()).toMatchObject({ status: 'revoked', useCount: 0, offerId: asId(stray.x1) })
    expect(await Invite.countDocuments({ orgId: t.s.oid, status: 'active' })).toBe(0)
  })

  // Mend 1 (F1): X1 a live stray, X2 withdrawn before it was ever sent, so the cloud never saw it: X3 renews X1.

  it('mend 1 (F1): after a renewal never sent, the next one\'s message 1 lost, then withdrawn: its revoke names the stray, which is revoked', async () => {
    const t = await aServerAndCloud()
    const stray = await t.aStray()
    const x2 = await t.neverSent()
    expect((await t.invite()).status).toBe(202)
    const x3 = (await t.itemOf()).payload
    expect([x2.replacesOfferId, x3.replacesOfferId, x3.offerId === x2.offerId, t.posts.lost.length]).toEqual([stray.x1, stray.x1, false, 2])
    expect((await t.withdrawByWorker()).revoke?.answer?.state).toBe('revoked')
    await t.onlyLive(stray, [])
  })

  it('mend 1 (F1): after a renewal never sent, the next one delivered replaces the stray, and is the one live', async () => {
    const t = await aServerAndCloud()
    const stray = await t.aStray()
    await t.neverSent()
    t.posts.lose = false
    const res = await t.invite()
    expect([res.status, ((await res.json()) as any).state]).toEqual([200, 'recorded'])
    const x3 = (await t.itemOf()).payload
    expect(x3.replacesOfferId).toBe(stray.x1)
    await t.onlyLive(stray, [x3.offerId])
    // Withdrawn in its turn, nothing is live.
    expect((await t.withdraw()).status).toBe(200)
    await t.onlyLive(stray, [])
  })

  it('mend 1 (F1): after a renewal never sent, the next one answered by an older cloud as a repeat of the stray, then withdrawn: the stray is revoked', async () => {
    const t = await aServerAndCloud()
    const stray = await t.aStray()
    await t.neverSent()
    t.posts.lose = false
    t.posts.strip = true
    const res = await t.invite()
    const again: any = await res.json()
    expect([res.status, again.state, again.inviteId]).toEqual([200, 'recorded', stray.inviteId])
    t.posts.strip = false
    expect((await t.withdraw()).status).toBe(200)
    await t.onlyLive(stray, [])
  })

  it('mend 1 (F1): two renewals in a row never sent: the third still names the stray, and its withdrawal revokes it', async () => {
    const t = await aServerAndCloud()
    const stray = await t.aStray()
    const x2 = await t.neverSent()
    const x3 = await t.neverSent()
    expect((await t.invite()).status).toBe(202)
    const x4 = (await t.itemOf()).payload
    expect([x2.replacesOfferId, x3.replacesOfferId, x4.replacesOfferId]).toEqual([stray.x1, stray.x1, stray.x1])
    expect(new Set([stray.x1, x2.offerId, x3.offerId, x4.offerId]).size).toBe(4)
    expect((await t.withdrawByWorker()).revoke?.answer?.state).toBe('revoked')
    await t.onlyLive(stray, [])
  })

  it('mend 1 (F1): after a first invitation never sent, the next one names none, and is recorded and withdrawn as any', async () => {
    const t = await aServerAndCloud()
    const x1 = await t.neverSent()
    expect('replacesOfferId' in x1).toBe(false)
    t.posts.lose = false
    expect((await t.invite()).status).toBe(200)
    const x2 = (await t.itemOf()).payload
    expect(['replacesOfferId' in x2, x2.offerId === x1.offerId]).toEqual([false, false])
    expect((await t.withdraw()).status).toBe(200)
    await t.sides.enter('cloud')
    expect((await Invite.find({ orgId: t.s.oid }).lean().exec() as any[]).map(r => [r.status, String(r.offerId)])).toEqual([['revoked', x2.offerId]])
  })
})
