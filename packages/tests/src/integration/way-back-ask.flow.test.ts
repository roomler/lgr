import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, DesktopRollout, NodeState, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { wayBackWord } from 'services/biz/node/way-back-ask.service'
import { serverStatusController } from '../../../api/src/controllers/server-status.controller'

/**
 * FR-20.152 (B48): the way back asked on a server's own status page: who may, what is refused before anything is written,
 * the one ask of two presses with its one audit entry, and the API's word to the supervisor, which stands until the update
 * helper has taken the ask by its name (row 91 of `docs/architecture/updates-without-a-gap.md`).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-waybacktest00000'
const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile }
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const app = new Elysia().use(serverStatusController)
let root = ''

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
beforeEach(() => {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  root = mkdtempSync(join(tmpdir(), 'lgr-way-back-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  ;(config.outbox as any).tokenFile = join(root, 'state', 'node-token.json')
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

const OPEN = { from: '0.1.20', to: '0.1.19', by: 'restart', confirmedAt: '2026-12-28T06:00:00Z', refused: null, goingBack: null, last: null, asksTaken: [] as string[] }

/** The supervisor's status file with its word on the way back (`way_back_page.rs#said`); null: a supervisor from before it. */
function supervisorSays(goBack: object | null, over: object = {}) {
  writeFileSync(join(root, 'state', 'status.json'), JSON.stringify({
    service: 'lgr-server', version: '0.1.20', homeVersion: '0.1.20', update: { state: 'up-to-date', running: '0.1.20' }, ...(goBack ? { goBack } : {}), writtenAt: new Date().toISOString(), ...over,
  }))
}

async function org(slug: string) {
  const o = await createTestOrg({ slug } as any)
  await OrgHome.collection.insertOne({ orgId: o._id, home: NODE, epoch: 1, state: 'active', since: new Date() } as any)
  const token = async (role: string) => {
    const user = await createTestUser(o._id as any, { role, username: `${slug}-${role}`, email: `${role}@${slug}.test` } as any)
    return (signer as any).decorator.jwt.sign({ id: String(user._id), orgId: String(o._id), role, email: user.email, username: user.username, permissions: [] })
  }
  return { id: String(o._id), token }
}

async function call(method: string, path: string, token?: string, body?: object) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
  }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

const press = (orgId: string, token?: string, over: object = {}) =>
  call('POST', `/org/${orgId}/server/way-back`, token, { from: '0.1.20', to: '0.1.19', reason: 'A wrong total on every receipt', ...over })
const shown = async (orgId: string, token: string) => (await call('GET', `/org/${orgId}/server/status`, token)).json.status.wayBack
const entries = () => AuditLog.find({ entityType: 'server' }).lean()

describe('the way back asked on the server\'s status page (FR-20.152)', () => {
  it('stands under its name with its audit entry until the helper has taken it, and a second press is the same ask', async () => {
    const a = await org('wb-a')
    const admin = await a.token('admin')
    supervisorSays(OPEN)
    expect(await wayBackWord()).toBeNull()
    expect(await shown(a.id, admin)).toMatchObject({ from: '0.1.20', to: '0.1.19', by: 'restart', refused: null, asked: null, last: null })

    // Two first presses at once, and one after them.
    const both = await Promise.all([press(a.id, admin), press(a.id, admin)])
    expect(both.map(r => r.status)).toEqual([200, 200])
    expect((await press(a.id, admin, { reason: 'Again' })).status).toBe(200)
    const word = await wayBackWord()
    expect(word).toMatchObject({ from: '0.1.20', reason: 'A wrong total on every receipt' })
    // The name the supervisor and the helper read it by (`page_ask.rs#PageAsk::of`).
    expect(word!.ask).toMatch(/^[a-zA-Z0-9-]{8,64}$/)
    const audit = await entries()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'update', module: 'admin', entityId: NODE, changes: [{ field: 'version', oldValue: '0.1.20', newValue: '0.1.19' }, { field: 'reason', newValue: 'A wrong total on every receipt' }] })
    expect(String(audit[0]!.orgId)).toBe(a.id)

    // It stands whatever else is said, and ends by its name alone.
    supervisorSays({ ...OPEN, asksTaken: ['another-ask'] })
    expect((await wayBackWord())!.ask).toBe(word!.ask)
    supervisorSays({ ...OPEN, refused: 'under_way', goingBack: { left: '0.1.20', to: '0.1.19', at: '2026-12-30T10:00:00Z' }, asksTaken: [word!.ask], last: { ask: word!.ask, at: '2026-12-30T10:00:00Z', code: 'marked' } })
    expect(await wayBackWord()).toBeNull()
    expect(await shown(a.id, admin)).toMatchObject({ refused: 'under_way', asked: null, goingBack: { left: '0.1.20', to: '0.1.19' }, last: { code: 'marked', reason: 'A wrong total on every receipt' } })

    // Not made: the same version still runs, and a person may ask again, under another name.
    supervisorSays({ ...OPEN, asksTaken: [word!.ask], last: { ask: word!.ask, at: '2026-12-30T10:01:00Z', code: 'in_flight' } })
    expect((await shown(a.id, admin)).last.code).toBe('in_flight')
    expect((await press(a.id, admin)).status).toBe(200)
    expect((await wayBackWord())!.ask).not.toBe(word!.ask)
    expect(await entries()).toHaveLength(2)
  }, 60_000)

  it('is an administrator\'s of an organization on this server, and nobody else\'s', async () => {
    const a = await org('wb-b')
    const away = await org('wb-away')
    const awayAdmin = await away.token('admin')
    await OrgHome.collection.updateOne({ orgId: new mongoose.Types.ObjectId(away.id) }, { $set: { home: 'global' } })
    forgetAllHomes()
    supervisorSays(OPEN)
    expect((await press(a.id)).status).toBe(401)
    for (const role of ['employee', 'accountant', 'warehouse_manager']) expect((await press(a.id, await a.token(role))).status).toBe(403)
    const elsewhere = await press(away.id, awayAdmin)
    expect(elsewhere.status).toBe(409)
    expect(await shown(away.id, awayAdmin)).toBeNull()
    ;(config.node as any).role = 'global'
    // On lgrai.app there is no such page: of an organization that is there (one on a server is refused before, by its home).
    expect((await press(away.id, awayAdmin)).status).toBe(404)
    ;(config.node as any).role = 'master'
    expect(await wayBackWord()).toBeNull()
    expect(await entries()).toHaveLength(0)
    expect(await NodeState.countDocuments({ _id: 'wayBackAsk' })).toBe(0)
  }, 60_000)

  it('is refused, with nothing written, where the helper would refuse it or the page is behind', async () => {
    const a = await org('wb-c')
    const admin = await a.token('admin')
    const refused = async (code: string, over: object = {}) => {
      const r = await press(a.id, admin, over)
      expect([r.status, r.json.code]).toEqual([code === 'reason_required' ? 422 : 409, code])
    }
    await refused('supervisor_silent')
    supervisorSays(OPEN, { writtenAt: new Date(Date.now() - 5 * 60_000).toISOString() })
    await refused('supervisor_silent')
    supervisorSays(null)
    await refused('at_the_server')
    for (const code of ['settled', 'watched', 'cannot_read', 'under_way']) {
      supervisorSays({ ...OPEN, to: null, refused: code })
      await refused(code)
      expect((await shown(a.id, admin)).refused).toBe(code)
    }
    supervisorSays(OPEN, { update: { state: 'installing', available: '0.1.21' } })
    await refused('updating')
    supervisorSays(OPEN)
    await refused('other_version', { from: '0.1.18' })
    await refused('other_version', { to: '0.1.17' })
    await refused('reason_required', { reason: '   ' })
    expect(await wayBackWord()).toBeNull()
    expect(await entries()).toHaveLength(0)
  }, 60_000)

  it('waits for a till in its turn, and is asked once it is over', async () => {
    const a = await org('wb-d')
    const admin = await a.token('admin')
    supervisorSays(OPEN)
    await DesktopRollout.collection.insertOne({ orgId: new mongoose.Types.ObjectId(a.id), version: '0.1.20', yeses: [{ until: new Date(Date.now() + 60_000), at: new Date() }] } as any)
    const r = await press(a.id, admin)
    expect([r.status, r.json.code]).toEqual([409, 'till_turn'])
    await DesktopRollout.collection.deleteMany({})
    expect((await press(a.id, admin)).status).toBe(200)
  }, 60_000)

  it('says to another organization on the server that it was asked, never by whom or why', async () => {
    const a = await org('wb-e')
    const b = await org('wb-f')
    supervisorSays(OPEN)
    await press(a.id, await a.token('admin'))
    const others = await shown(b.id, await b.token('admin'))
    expect(others.asked).toMatchObject({ from: '0.1.20', to: '0.1.19' })
    expect(Object.keys(others.asked).sort()).toEqual(['askedAt', 'from', 'to'])
  }, 60_000)
})
