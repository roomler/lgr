import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, DesktopRollout, NodeState, Org, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { askClock, takeUpWayBack, wayBackWord } from 'services/biz/node/way-back-ask.service'
import { startControlSocket } from '../../../api/src/front/control-socket'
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
const realClock = { ...askClock }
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
  Object.assign(askClock, realClock)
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
const takeBack = (orgId: string, token: string | undefined, ask: string) => call('POST', `/org/${orgId}/server/way-back/take-back`, token, { ask })
const shown = async (orgId: string, token: string) => (await call('GET', `/org/${orgId}/server/status`, token)).json.status.wayBack
/** The computer's clock and the time since its start, both moved from what they really are. */
function clockAt(clockMin: number, upMin = clockMin) {
  askClock.now = () => realClock.now() + clockMin * 60_000
  askClock.up = () => realClock.up() + upMin * 60_000
}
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

  it('names the ways back the page was told of (row 91), and none where the supervisor says none', async () => {
    const a = await org('wb-count')
    const admin = await a.token('admin')
    for (const waysBack of [3, undefined]) {
      supervisorSays({ ...OPEN, waysBack })
      await NodeState.deleteMany({})
      expect((await press(a.id, admin)).status).toBe(200)
      expect((await wayBackWord())!.waysBack).toBe(waysBack)
    }
  })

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
    expect(Object.keys(others.asked).sort()).toEqual(['askedAt', 'endsAt', 'from', 'takenUp', 'to'])
  }, 60_000)

  it('is taken back while the helper has not taken it, with its audit entry, and is never said again', async () => {
    const a = await org('wb-g')
    const b = await org('wb-h')
    const admin = await a.token('admin')
    supervisorSays(OPEN)
    await press(a.id, admin)
    const { ask } = (await wayBackWord())!
    expect((await shown(a.id, admin)).asked).toMatchObject({ ask, takenUp: false })
    // Not another organization's, not by a role that could not have asked, and not another ask than the one the page showed.
    expect((await takeBack(b.id, await b.token('admin'), ask)).json.code).toBe('no_ask')
    expect((await takeBack(a.id, await a.token('employee'), ask)).status).toBe(403)
    expect((await takeBack(a.id, admin, 'another-ask')).json.code).toBe('no_ask')
    expect((await wayBackWord())!.ask).toBe(ask)

    const both = await Promise.all([takeBack(a.id, admin, ask), takeBack(a.id, admin, ask)])
    expect(both.map(r => r.status)).toEqual([200, 200])
    expect(await wayBackWord()).toBeNull()
    // A run of the helper that read it before: it asks right before its mark, and is told no.
    expect(await takeUpWayBack(ask)).toBe(false)
    expect(await shown(a.id, admin)).toMatchObject({ refused: null, asked: null, last: { code: 'taken_back', reason: 'A wrong total on every receipt' } })
    const audit = await AuditLog.find({ entityType: 'server' }).sort({ _id: 1 }).lean()
    expect(audit).toHaveLength(2)
    expect(audit[1]).toMatchObject({ entityName: 'way back to the version before, taken back', changes: [{ field: 'version', oldValue: '0.1.19', newValue: '0.1.20' }] })
    // Another one may be asked, under a name of its own.
    expect((await press(a.id, admin)).status).toBe(200)
    expect((await wayBackWord())!.ask).not.toBe(ask)
  }, 60_000)

  it('is taken up by the helper or taken back by a person, never both', async () => {
    const a = await org('wb-i')
    const admin = await a.token('admin')
    supervisorSays(OPEN)
    for (let i = 0; i < 5; i++) {
      await press(a.id, admin)
      const { ask } = (await wayBackWord())!
      const [taken, back] = await Promise.all([takeUpWayBack(ask), takeBack(a.id, admin, ask)])
      expect([taken, back.status]).toEqual(taken ? [true, 409] : [false, 200])
      if (!taken) continue
      expect(back.json.code).toBe('taken_up')
      expect((await shown(a.id, admin)).asked).toMatchObject({ takenUp: true })
      // Asked again, its answer lost on the way: the same.
      expect(await takeUpWayBack(ask)).toBe(true)
      supervisorSays({ ...OPEN, asksTaken: [ask], last: { ask, at: '2026-12-30T10:00:00Z', code: 'marked' } })
      expect(await wayBackWord()).toBeNull()
      expect(await takeUpWayBack(ask)).toBe(false)
      supervisorSays({ ...OPEN, asksTaken: [ask] })
    }
  }, 60_000)

  it('ends by itself after 60 minutes, and no clock makes it live again', async () => {
    const a = await org('wb-j')
    const admin = await a.token('admin')
    supervisorSays(OPEN)
    await press(a.id, admin)
    const { ask } = (await wayBackWord())!
    const { asked } = await shown(a.id, admin)
    expect(new Date(asked.endsAt).getTime() - new Date(asked.askedAt).getTime()).toBe(60 * 60_000)
    clockAt(59)
    expect((await wayBackWord())!.ask).toBe(ask)
    clockAt(61)
    // The helper that comes back is the first to look.
    expect(await takeUpWayBack(ask)).toBe(false)
    clockAt(0)
    expect(await wayBackWord()).toBeNull()
    expect(await takeUpWayBack(ask)).toBe(false)
    supervisorSays(OPEN)
    expect((await shown(a.id, admin)).last.code).toBe('expired')
    // What the helper did in the last second is what is said, not the end.
    supervisorSays({ ...OPEN, asksTaken: [ask], last: { ask, at: '2026-12-30T10:00:00Z', code: 'marked' } })
    expect((await shown(a.id, admin)).last.code).toBe('marked')
  }, 60_000)

  it('ends when its age cannot be told: the clock was set, or the computer started again', async () => {
    const a = await org('wb-k')
    const admin = await a.token('admin')
    const cases: [string, number, number][] = [
      ['set back, days later', 10, 3 * 24 * 60],
      ['set back before the ask', -30, 20],
      ['set forward', 30, 5],
      ['started again', 20, -20],
      ['started again, and set back to the minute of the ask', 1, -20],
    ]
    for (const [what, clockMin, upMin] of cases) {
      clockAt(0)
      supervisorSays(OPEN)
      expect([what, (await press(a.id, admin)).status]).toEqual([what, 200])
      const { ask } = (await wayBackWord())!
      clockAt(clockMin, upMin)
      expect([what, await takeUpWayBack(ask)]).toEqual([what, false])
      clockAt(0)
      expect([what, await wayBackWord()]).toEqual([what, null])
      expect([what, (await shown(a.id, admin)).last.code]).toEqual([what, upMin > 60 ? 'expired' : 'clock_changed'])
    }
  }, 60_000)

  it('is written in the audit log of every organization on the server once it was made: who asked, from where and why', async () => {
    const a = await org('wb-m')
    const b = await org('wb-n')
    const away = await org('wb-o')
    await OrgHome.collection.updateOne({ orgId: new mongoose.Types.ObjectId(away.id) }, { $set: { home: 'global' } })
    forgetAllHomes()
    const admin = await a.token('admin')
    const made = async () => (await entries()).filter(e => e.entityName !== 'way back to the version before')
    const under = { ...OPEN, refused: 'under_way', goingBack: { left: '0.1.20', to: '0.1.19', at: '2026-12-30T10:00:00Z' } }
    const ends = async (code: string, goBack: object) => {
      supervisorSays(OPEN)
      expect((await press(a.id, admin)).status).toBe(200)
      const { ask } = (await wayBackWord())!
      expect(await takeUpWayBack(ask)).toBe(true)
      const says = { asksTaken: [ask], last: { ask, at: '2026-12-30T10:00:00Z', code: 'marked' } }
      supervisorSays({ ...under, ...says })
      await wayBackWord()
      supervisorSays({ ...OPEN, ...goBack, ...says, last: { ...says.last, code } })
      // Two APIs at once, as at a handover.
      await Promise.all([wayBackWord(), wayBackWord()])
      await wayBackWord()
      return ask
    }

    // Not made: nothing to say to anybody else.
    await ends('not_made', {})
    expect(await made()).toHaveLength(0)

    // Marked and under way it is not made yet; then once for each, and not for the one whose home is elsewhere.
    await ends('marked', { from: '0.1.19', to: null, refused: 'nothing_before' })
    const first = await made()
    expect(first.map(e => String(e.orgId)).sort()).toEqual([a.id, b.id].sort())
    for (const e of first) {
      expect(e).toMatchObject({ action: 'update', module: 'admin', entityType: 'server', entityId: NODE, entityName: 'the server went back to the version before', actor: { kind: 'system', name: 'way-back' } })
      expect(e.userId).toBeUndefined()
      expect(e.changes!.map((c: any) => [c.field, c.oldValue, c.newValue])).toEqual([
        ['version', '0.1.20', '0.1.19'], ['askedBy', null, expect.stringMatching(/\S/)], ['askedFromOrg', null, (await Org.findById(a.id).lean())!.name], ['reason', null, 'A wrong total on every receipt'],
      ])
    }
    // The page itself still names nobody to another organization.
    expect(Object.keys((await shown(b.id, await b.token('admin'))).last).sort()).toEqual(['askedAt', 'at', 'code', 'from', 'to'])

    // Made, and returned from by itself.
    await ends('returned', {})
    expect((await made()).slice(2).map(e => e.entityName)).toEqual(Array(2).fill('the server went back to the version before, and returned by itself'))
  }, 60_000)

  it('says what came of one that was begun, by the helper\'s word or by what it left, and never that nothing changed', async () => {
    const a = await org('wb-p')
    const admin = await a.token('admin')
    const begun = async () => {
      clockAt(0)
      supervisorSays(OPEN)
      expect((await press(a.id, admin)).status).toBe(200)
      const { ask } = (await wayBackWord())!
      expect(await takeUpWayBack(ask)).toBe(true)
      return ask
    }
    const code = async () => (await shown(a.id, admin)).last?.code

    // The API ended for the restart before the status named the ask, and the version gone back to had no such page: a week later
    // a supervisor that says nothing of it, or whose record of the names is gone.
    const lost = await begun()
    clockAt(7 * 24 * 60)
    supervisorSays(null)
    expect(await code()).toBe('outcome_unknown')
    expect(await entries()).toHaveLength(1)
    supervisorSays({ ...OPEN, from: '0.1.21' })
    expect(await code()).toBe('outcome_unknown')
    // Its name is there, beside the word on another ask: what came of this one is lost.
    supervisorSays({ ...OPEN, from: '0.1.21', asksTaken: [lost, 'another-ask'], last: { ask: 'another-ask', at: '2026-12-30T10:00:00Z', code: 'in_flight' } })
    await wayBackWord()
    expect(await code()).toBe('outcome_unknown')
    // Its name is there and no word on any ask: the version gone back to wrote that record, so it ran.
    supervisorSays({ ...OPEN, from: '0.1.21', asksTaken: [lost] })
    await wayBackWord()
    expect(await code()).toBe('marked')
    expect(await entries()).toHaveLength(2)

    // What was told once stays, whatever the record of the updates keeps of it later.
    const not = await begun()
    supervisorSays({ ...OPEN, asksTaken: [not], last: { ask: not, at: '2026-12-30T10:00:00Z', code: 'not_made' } })
    await wayBackWord()
    supervisorSays({ ...OPEN, asksTaken: [not] })
    expect(await code()).toBe('not_made')
    expect(await wayBackWord()).toBeNull()
    expect(await entries()).toHaveLength(3)
  }, 60_000)

  it('is taken up over the control socket, and what cannot be read is no answer', async () => {
    const a = await org('wb-l')
    supervisorSays(OPEN)
    await press(a.id, await a.token('admin'))
    const { ask } = (await wayBackWord())!
    const socket = join(root, 'api.sock')
    let up = takeUpWayBack
    const ctl = startControlSocket(socket, 'a-secret', { status: () => ({ ok: true }), stop: () => {}, takeUpWayBack: name => up(name) })
    /** As the supervisor asks it (`way_back_page.rs#take_up`). */
    const taken = (name: string) => new Promise<[number, string]>((resolve, reject) => {
      let text = ''
      const s = connect(socket, () => s.write(`POST /way-back/take-up?ask=${name} HTTP/1.1\r\nHost: lgr-api\r\nx-lgr-front: a-secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`))
      s.on('data', d => { text += d.toString() })
      s.on('close', () => resolve([Number(text.split(' ')[1]), text.slice(text.indexOf('\r\n\r\n') + 4)]))
      s.on('error', reject)
    })
    try {
      expect(await taken('another-ask')).toEqual([200, '{"stands":false}'])
      expect(await taken(ask)).toEqual([200, '{"stands":true}'])
      up = async () => { throw new Error('the database is away') }
      expect((await taken(ask))[0]).toBe(500)
    } finally {
      ctl.close()
    }
  }, 60_000)
})
