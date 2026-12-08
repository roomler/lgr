import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, Invite, Outbox, Role, User } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { sessionFor } from 'services/biz/auth.service'
import { ROLE_LABEL } from 'services/biz/relay/invite-relay.service'
import { fitRoleLabel } from 'services/biz/relay/invite-proposal.service'

/**
 * FR-20.42 (B29, the server's half): on a LINKED server an invitation is an outbox item of kind
 * `invite`, the proposal the server sends to the cloud, never an invitation row of its own. A server
 * that is not linked (role master, no node token file) and the cloud invite as they always did.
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

type Side = 'linked' | 'master' | 'cloud'
const SIDES: Side[] = ['linked', 'master', 'cloud']

/** The supervisor's token file. A linked server keeps it while the cloud cannot be reached, its token run out. */
function tokenFile(current: boolean): string {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'lgr-linked-'))
  const file = join(tmp, 'node-token.json')
  writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: current ? Math.floor(Date.now() / 1000) + 60 * 86_400 : 0 }))
  return file
}

/** This process as one side; on a server, `orgIds` live there. */
async function becomeSide(side: Side, orgIds: string[], current: boolean): Promise<void> {
  if (side === 'cloud') return
  Object.assign(config.node, { role: 'master', id: NODE_ID })
  for (const orgId of orgIds) await homeNewOrg(orgId)
  Object.assign(config.outbox, { tokenFile: side === 'linked' ? tokenFile(current) : '' })
}

const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
const bearer = async (member: any, person?: any) => ({ authorization: `Bearer ${await (await jwt()).sign({ ...(await sessionFor(member, person)), exp: Math.floor(Date.now() / 1000) + 3600 })}` })

const send = (app: Elysia, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }))

/** An org whose administrator is a person; on a server it lives there. `current`: the server's token has not run out. */
async function anOrg(side: Side, current = false) {
  const org = await createTestOrg({ slug: `shop-${randomBytes(3).toString('hex')}` } as any)
  const person: any = await Identity.create({ email: `ana-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop', isActive: true })
  const admin = await createTestUser(org._id, { role: 'admin', identityId: person._id, email: person.email } as any)
  await becomeSide(side, [String(org._id)], current)
  return { org, orgId: String(org._id), person, admin, app: new Elysia().use(createApiApp()), headers: await bearer(admin, person) }
}
type Org = Awaited<ReturnType<typeof anOrg>>

const invite = (s: Org, body: Record<string, unknown>, headers = s.headers) => send(s.app, 'POST', `/api/org/${s.orgId}/invite`, body, headers)

/** What an invitation may write: on a linked server only the item. */
const counts = async () => ({
  people: await Identity.countDocuments().exec(),
  members: await User.countDocuments().exec(),
  invites: await Invite.countDocuments().exec(),
  items: await Outbox.countDocuments({ kind: 'invite' }).exec(),
})

describe('an invitation on a linked server is an outbox item (POST /api/org/:orgId/invite)', () => {
  for (const side of SIDES) {
    it(`${side}: one address and a role ${side === 'linked' ? 'make one invite item holding message 1, and no invitation, person or membership' : 'make an invitation row, as today'}`, async () => {
      const s = await anOrg(side)
      const roleId = await builtinRoleIdOf(s.org._id, 'member')
      await Role.updateOne({ _id: roleId }, { $set: { name: 'Kasa (smjena) #2 — vodja' } }).exec()
      const before = await counts()
      const res = await invite(s, { targetEmail: '  Nova.Person@Shop.TEST ', assignRoleId: roleId, expiresInHours: 72 })
      const body: any = await res.json()
      if (side === 'linked') {
        expect(body.id).toMatch(/^[0-9a-f]{24}$/)
        const item: any = await Outbox.findById(body.id).lean().exec()
        expect({ kind: item.kind, orgId: String(item.orgId), state: item.state, payload: item.payload }).toEqual({
          kind: 'invite', orgId: s.orgId, state: 'queued',
          payload: {
            proposalId: body.id, orgId: s.orgId, inviterIid: String(s.person._id), targetEmail: 'nova.person@shop.test',
            assignRoleId: roleId, roleLabel: 'Kasa smjena 2 vodja', expiresInHours: 72,
          },
        })
        expect(await counts()).toEqual({ ...before, items: before.items + 1 })
      } else {
        expect(res.status).toBe(200)
        expect(body.invite.targetEmail).toBe('nova.person@shop.test')
        expect(await counts()).toEqual({ ...before, invites: before.invites + 1 })
      }
    })

    it(`${side}: no address, an open link or more than one use ${side === 'linked' ? 'is refused 422 one_address, and nothing is written' : 'is taken as today'}`, async () => {
      const s = await anOrg(side)
      const before = await counts()
      for (const request of [{}, { maxUses: 5 }, { targetEmail: 'nova@shop.test', maxUses: 5 }, { targetEmail: 'nova@shop.test', maxUses: 0 }]) {
        const res = await invite(s, request)
        const body: any = await res.json()
        if (side === 'linked') expect({ request, status: res.status, code: body.code }).toEqual({ request, status: 422, code: 'one_address' })
        else expect({ request, status: res.status }).toEqual({ request, status: 200 })
      }
      expect(await counts()).toEqual(side === 'linked' ? before : { ...before, invites: before.invites + 4 })
    })

    it(`${side}: a session that names no person ${side === 'linked' ? 'is refused 403 inviter_unknown, and nothing is written' : 'invites as today'}`, async () => {
      const s = await anOrg(side)
      const before = await counts()
      const res = await invite(s, { targetEmail: 'nova@shop.test' }, await bearer(s.admin))
      const body: any = await res.json()
      if (side === 'linked') {
        expect([res.status, body.code]).toEqual([403, 'inviter_unknown'])
        expect(await counts()).toEqual(before)
      } else {
        expect(res.status).toBe(200)
        expect(await counts()).toEqual({ ...before, invites: before.invites + 1 })
      }
    })

    it(`${side}: hours outside 1 to 720 ${side === 'linked' ? 'are refused 422 invalid_expiry (the cloud takes no other), and nothing is written' : 'are taken as today'}`, async () => {
      const s = await anOrg(side)
      const before = await counts()
      for (const hours of [0, 721, 1.5]) {
        const res = await invite(s, { targetEmail: `nova-${hours}@shop.test`, expiresInHours: hours })
        const body: any = await res.json()
        if (side === 'linked') expect({ hours, status: res.status, code: body.code }).toEqual({ hours, status: 422, code: 'invalid_expiry' })
        else expect({ hours, status: res.status }).toEqual({ hours, status: 200 })
      }
      expect(await counts()).toEqual(side === 'linked' ? before : { ...before, invites: before.invites + 3 })
    })
  }

  it('linked: the permission and the role checks run first, as today', async () => {
    const s = await anOrg('linked')
    const bo: any = await Identity.create({ email: `bo-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Bo', lastName: 'Shop', isActive: true })
    const member: any = await createTestUser(s.org._id, { role: 'member', identityId: bo._id, email: bo.email } as any)
    const before = await counts()
    const res = await invite(s, { targetEmail: 'nova@shop.test' }, await bearer(member, bo))
    expect(res.status).toBe(403)
    const legacy = await invite(s, { targetEmail: 'nova@shop.test', assignRole: 'member' })
    expect([legacy.status, ((await legacy.json()) as any).code]).toEqual([422, 'legacy_role_field'])
    expect(await counts()).toEqual(before)
  })
})

describe('the role label is made to fit the cloud\'s rule', () => {
  it('keeps letters of any script, marks, digits and single spaces, at most 120; what is left of nothing is no label', () => {
    const cases: Array<[unknown, string | undefined]> = [
      ['Kasa (smjena) #2 — vodja', 'Kasa smjena 2 vodja'],
      ['Касиер', 'Касиер'],
      ['Café  Über', 'Café Über'],
      ['x'.repeat(130), 'x'.repeat(120)],
      ['ab '.repeat(50), 'ab '.repeat(40).trim()],
      ['\u{1D49C}'.repeat(70), '\u{1D49C}'.repeat(60)],
      ['*** / ***', undefined],
      ['   ', undefined],
      ['', undefined],
      [undefined, undefined],
      [null, undefined],
    ]
    for (const [name, label] of cases) {
      expect({ name, label: fitRoleLabel(name) }).toEqual({ name, label })
      if (label !== undefined) expect([label, ROLE_LABEL.test(label), label.length <= 120]).toEqual([label, true, true])
    }
  })
})

/** The words of every code the invitation route answers on a linked server, where the invitation dialog looks them up. */
const WORDED = { inviteErrors: ['one_address', 'inviter_unknown', 'invalid_expiry'], inviteResult: ['waiting'] }

describe('the words of the route\'s answers', () => {
  it('stand in the four languages, under settings.inviteErrors and settings.inviteResult', async () => {
    const { readFileSync } = await import('fs')
    for (const locale of ['en', 'bg', 'de', 'mk']) {
      const texts = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales', `${locale}.json`), 'utf8'))
      for (const [block, codes] of Object.entries(WORDED)) {
        for (const code of codes) expect({ locale, block, code, text: typeof texts.settings[block][code] }).toEqual({ locale, block, code, text: 'string' })
      }
    }
  })
})
