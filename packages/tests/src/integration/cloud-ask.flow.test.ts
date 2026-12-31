import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, GlobalAuditEntry, Identity, NodeState, OrgHome, ServerNode, User } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { alarmsOfNode } from 'services/biz/node/node-alarms'
import { cloudAskClock, serverAskFrame } from 'services/biz/node/cloud-ask.service'
import { askClock, cloudAsk, settleWord, takeUpWayBack, wayBackWord } from 'services/biz/node/way-back-ask.service'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { nodeController } from '../../../api/src/controllers/node.controller'
import { handleUplinkClose, handleUplinkMessage, handleUplinkOpen, tickConn } from '../../../api/src/websocket/uplink'

/**
 * FR-20.153 (B48 step 2): the way back and the settle asked on lgrai.app's page of an org's server: who may, the message down the
 * link until the server's word ends it, the same end of an ask on both sides, the refusals of a settle, and the alarm.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const [FROM, TO] = ['0.1.20', '0.1.19']
const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile }
const clocks = { cloud: { ...cloudAskClock }, here: { ...askClock } }
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const app = new Elysia().use(nodeController)
const sockets: any[] = []
let root = ''

const as = (role: 'global' | 'master', id = '') => { (config.node as any).role = role; (config.node as any).id = id; forgetAllHomes() }

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
beforeEach(() => {
  as('global')
  root = mkdtempSync(join(tmpdir(), 'lgr-cloud-ask-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  ;(config.outbox as any).tokenFile = join(root, 'state', 'node-token.json')
})
afterEach(async () => {
  as('global')
  for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
  as(saved.role as any, saved.id)
  ;(config.outbox as any).tokenFile = saved.tokenFile
  Object.assign(cloudAskClock, clocks.cloud)
  Object.assign(askClock, clocks.here)
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

const BACK = { from: FROM, to: TO, by: 'restart', confirmedAt: '2026-12-28T06:00:00Z', refused: null, goingBack: null, last: null, waysBack: 0 }

/** The server's own supervisor, as its API reads it. */
const serverSays = (over: object = {}) => writeFileSync(join(root, 'state', 'status.json'), JSON.stringify({ update: { state: 'up-to-date' }, goBack: { ...BACK, asksTaken: [], ...over }, writtenAt: new Date().toISOString() }))

async function call(method: string, path: string, token?: string, body?: object) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
  }))
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

async function person(org: any, role: string, over: object = {}) {
  const user = await createTestUser(org._id, { role, username: `${org.slug}-${role}`, email: `${role}@${org.slug}.test`, ...over } as any)
  return { id: String(user._id), token: await (signer as any).decorator.jwt.sign({ id: String(user._id), orgId: String(org._id), role, email: user.email, username: user.username, permissions: [] }) }
}

/** An org whose home is its server, with the server's link; `health` says what the server says of itself. */
async function shop(slug: string) {
  const org: any = await createTestOrg({ slug } as any)
  const admin = await person(org, 'admin')
  // Before the org's home is its server: from then on lgrai.app writes none of its people.
  const employee = await person(org, 'employee')
  const second = await person(org, 'admin', { username: `${slug}-second`, email: `second@${slug}.test` })
  const platform = await person(org, 'super_admin', { systemRole: 'sysadmin' })
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), admin.id)
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL), code } as any, [ENROLL])
  await OrgHome.updateOne({ orgId: org._id }, { $set: { home: stub.nodeId, epoch: 1, state: 'active', since: new Date() } }, { upsert: true })
  forgetAllHomes()
  const link = async () => {
    const sent: any[] = []
    const ws = { raw: { id: Math.random() }, send: (s: string) => { sent.push(JSON.parse(s)) }, close: () => {}, sent }
    sockets.push(ws)
    handleUplinkOpen(ws, 'interactive')
    const { token } = await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])
    await handleUplinkMessage(ws, JSON.stringify({ t: 'hello', v: 1, ch: 'interactive', token, bootNonce: 'boot-aaaaaaaa', versions: { app: FROM, protocol: 1 } }))
    return ws
  }
  const asks = (ws: any) => ws.sent.filter((m: any) => m.t === 'server-ask')
  const health = async (app_: string, goBack: object | null) => {
    // A socket of its own each time: one frame per 20 s is kept of each.
    const ws = await link()
    await handleUplinkMessage(ws, JSON.stringify({ t: 'health', versions: { app: app_, protocol: 1 }, ...(goBack ? { goBack } : {}) }))
    return ws
  }
  const url = `/org/${org._id}/nodes`
  const view = async () => (await call('GET', url, admin.token)).json.nodes[0].wayBack
  /** The message, judged by the server's own API, and its word up the link. */
  const server = async (ws: any, frame: any) => {
    as('master', stub.nodeId)
    const answer: any = await cloudAsk(frame)
    as('global')
    if (answer) await handleUplinkMessage(ws, JSON.stringify({ t: 'server-ask-answer', ...answer }))
    return answer
  }
  return { org, orgId: String(org._id), admin, second, employee, platform, nodeId: stub.nodeId as string, url, link, asks, health, view, server, ask: (body: object = {}, token = admin.token) => call('POST', `${url}/${stub.nodeId}/ask`, token, { kind: 'way-back', from: FROM, to: TO, reason: 'a wrong total', ...body }) }
}

describe('the way back asked on lgrai.app', () => {
  it('is for the org\'s own people with the right, and for the server that writes the org', async () => {
    const s = await shop('cloudwho')
    const other = await shop('cloudother')
    await s.health(FROM, BACK)
    expect((await call('POST', `${s.url}/${s.nodeId}/ask`, undefined, { kind: 'way-back', from: FROM, to: TO, reason: 'x' })).status).toBe(401)
    expect((await s.ask({}, s.employee.token)).status).toBe(403)
    // Another org's administrator, a sys-admin of the platform among them, on this org's address, and this org's server on their own.
    for (const token of [other.admin.token, other.platform.token]) expect((await s.ask({}, token)).status).toBe(403)
    expect((await call('POST', `${other.url}/${s.nodeId}/ask`, other.admin.token, { kind: 'way-back', from: FROM, to: TO, reason: 'x' })).status).toBe(404)
    // Registered on it, and written elsewhere.
    await OrgHome.updateOne({ orgId: s.org._id }, { $set: { home: 'global' } })
    expect((await s.ask()).json.code).toBe('elsewhere')
    expect(((await ServerNode.findById(s.nodeId).lean()) as any).serverAsk).toBeUndefined()
    as('master', s.nodeId)
    expect((await s.ask()).status).toBe(404)
  })

  it('is said at each connection until the server\'s word, becomes the server\'s one ask, and names the person without an account there', async () => {
    const s = await shop('cloudsaid')
    const ws = await s.health(FROM, BACK)
    expect((await s.ask()).status).toBe(200)
    expect((await s.ask()).status).toBe(200)
    expect(await GlobalAuditEntry.countDocuments({ entityType: 'node' }) + await AuditLog.countDocuments({ entityType: 'node' })).toBe(1)
    const [first] = s.asks(ws)
    expect(first).toMatchObject({ kind: 'way-back', from: FROM, to: TO, orgId: s.orgId, reason: 'a wrong total', by: { id: s.admin.id, email: 'admin@cloudsaid.test' } })
    expect((await s.view()).asked).toMatchObject({ from: FROM, heard: null, reason: 'a wrong total' })
    // Another org's server answers for it: an answer is for the ask of the server that sends it alone.
    const theirs = await (await shop('cloudtheirs')).link()
    await handleUplinkMessage(theirs, JSON.stringify({ t: 'server-ask-answer', ask: first.ask, state: 'taken' }))
    expect((await s.view()).asked).toMatchObject({ ask: first.ask, heard: null })
    // Its answer lost: said again at the next connection, by the same name.
    const again = await s.link()
    expect(s.asks(again).map((m: any) => m.ask)).toEqual([first.ask])

    serverSays()
    expect(await s.server(again, first)).toEqual({ ask: first.ask, state: 'stands' })
    expect(await s.server(again, first)).toEqual({ ask: first.ask, state: 'stands' })
    const entries: any[] = await AuditLog.find({ entityType: 'server' }).lean()
    expect(entries.length).toBe(1)
    expect([entries[0].userId, entries[0].actor]).toEqual([undefined, { kind: 'system', name: 'lgrai.app' }])
    expect(entries[0].changes.find((c: any) => c.field === 'askedBy').newValue).toMatch(new RegExp(`, admin@cloudsaid\\.test, lgrai\\.app ${s.admin.id}$`))
    as('master', s.nodeId)
    expect(await wayBackWord()).toMatchObject({ ask: first.ask, from: FROM, cloud: true })
    expect(await settleWord()).toBeNull()
    expect(await takeUpWayBack(first.ask)).toBe(true)
    as('global')
    await s.server(again, first)
    expect((await s.view()).asked.takenUp).toBe(true)
    serverSays({ asksTaken: [first.ask], last: { ask: first.ask, code: 'marked' } })
    expect(await s.server(again, first)).toEqual({ ask: first.ask, state: 'taken', code: 'marked' })
    expect((await s.view()).last).toMatchObject({ code: 'marked' })
    expect(s.asks(await s.link())).toEqual([])
  })

  it('ends after 60 minutes on both sides, and no clock set back makes it live again', async () => {
    const s = await shop('cloudends')
    await s.health(FROM, BACK)
    await s.ask()
    const [frame] = s.asks(await s.link())
    serverSays()
    as('master', s.nodeId)
    expect(await cloudAsk({ ...frame, ageMs: 60 * 60_000 })).toEqual({ ask: frame.ask, state: 'ended', code: 'expired' })
    expect(await cloudAsk({ ...frame, ageMs: 0 })).toEqual({ ask: frame.ask, state: 'ended', code: 'expired' })
    expect(await wayBackWord()).toBeNull()
    // One that stood 50 minutes on its way has ten left here.
    await NodeState.deleteMany({})
    expect((await cloudAsk({ ...frame, ageMs: 50 * 60_000 }))!.state).toBe('stands')
    Object.assign(askClock, { now: () => Date.now() + 11 * 60_000, up: () => clocks.here.up() + 11 * 60_000 })
    expect(await wayBackWord()).toBeNull()
    Object.assign(askClock, clocks.here)
    expect(await cloudAsk({ ...frame, ageMs: 1000 })).toEqual({ ask: frame.ask, state: 'ended', code: 'expired' })
    as('global')
    cloudAskClock.now = () => Date.now() + 61 * 60_000
    // The server may have begun it, its answer lost: that is what is said, and it is asked on, past its hour whatever this clock says.
    expect((await s.view()).last.code).toBe('may_have_begun')
    Object.assign(cloudAskClock, clocks.cloud)
    const ws = await s.link()
    expect(s.asks(ws).map((m: any) => [m.ask, m.ageMs >= 60 * 60_000])).toEqual([[frame.ask, true]])
    expect(await s.server(ws, s.asks(ws)[0])).toEqual({ ask: frame.ask, state: 'ended', code: 'expired' })
    expect((await s.view()).last.code).toBe('expired')
    expect(s.asks(await s.link())).toEqual([])
  })

  it('is taken back with an entry on both sides, one that the server never heard of too', async () => {
    const s = await shop('cloudback')
    const ws = await s.health(FROM, BACK)
    await s.ask()
    const { ask } = (await s.view()).asked
    const back = () => call('POST', `${s.url}/${s.nodeId}/ask/take-back`, s.admin.token, { ask })
    serverSays()
    await s.server(ws, s.asks(ws)[0])
    expect((await back()).status).toBe(200)
    expect((await s.view()).asked.takingBack).toBe(true)
    const said = s.asks(ws).at(-1)
    expect(said.takeBack.email).toBe('admin@cloudback.test')
    expect(await s.server(ws, said)).toEqual({ ask, state: 'ended', code: 'taken_back' })
    expect(await AuditLog.countDocuments({ entityName: 'way back to the version before, taken back' })).toBe(1)
    expect((await s.view()).last.code).toBe('taken_back')
    // The first copy arrives after it: nothing lives again.
    expect((await s.server(ws, s.asks(ws)[0])).state).toBe('ended')

    await s.ask()
    const next = (await s.view()).asked.ask
    await call('POST', `${s.url}/${s.nodeId}/ask/take-back`, s.admin.token, { ask: next })
    as('master', s.nodeId)
    expect(await cloudAsk({ ...s.asks(ws).at(-1), ask: next })).toEqual({ ask: next, state: 'ended', code: 'taken_back' })
    expect(await wayBackWord()).toBeNull()
  })

  it('asks nothing of a server that would not know the message, and says why not', async () => {
    const s = await shop('cloudold')
    await s.health('0.1.18', null)
    expect([(await s.view()).refused, (await s.view()).settleRefused]).toEqual(['at_the_server', 'at_the_server'])
    expect((await s.ask()).json.code).toBe('at_the_server')
    await s.health(FROM, { ...BACK, to: null, refused: 'cannot_read' })
    expect((await s.ask()).json.code).toBe('cannot_read')
    await s.health(FROM, BACK)
    expect((await s.ask({ from: '0.1.18' })).json.code).toBe('other_version')
    expect((await s.ask({ reason: '  ' })).json.code).toBe('reason_required')
  })

  it('waits at the server for what passes, and is refused for what does not', async () => {
    const s = await shop('cloudwaits')
    await s.health(FROM, BACK)
    await s.ask()
    const ws = await s.link()
    const [frame] = s.asks(ws)
    expect(await s.server(ws, frame)).toEqual({ ask: frame.ask, state: 'waits', code: 'supervisor_silent' })
    expect((await s.view()).asked.heard).toEqual({ state: 'waits', code: 'supervisor_silent' })
    serverSays({ from: '0.1.21' })
    expect(await s.server(ws, frame)).toEqual({ ask: frame.ask, state: 'ended', code: 'other_version' })
    // Said to a server that is not the org's home: never written there.
    as('master', 'another-server')
    expect(await cloudAsk({ ...frame, ask: 'another-ask-1' })).toMatchObject({ state: 'ended', code: 'elsewhere' })
  })
})

describe('what came of an ask of lgrai.app', () => {
  /** Begun by the helper; the server's API then reads `goBack` of its supervisor. */
  const begun = async (s: Awaited<ReturnType<typeof shop>>, body: object = {}) => {
    const ws = await s.health(FROM, BACK)
    expect((await s.ask(body)).status).toBe(200)
    const [frame] = s.asks(ws)
    serverSays()
    await s.server(ws, frame)
    as('master', s.nodeId)
    expect(await takeUpWayBack(frame.ask)).toBe(true)
    return { ws, frame }
  }
  const made = () => AuditLog.find({ 'actor.name': 'way-back' }).lean() as Promise<any[]>

  it('is in the audit log of every organization on the server: who, from where and why, of a person the server does not know', async () => {
    const s = await shop('cloudmade')
    const beside: any = await createTestOrg({ slug: 'cloudbeside' } as any)
    await OrgHome.updateOne({ orgId: beside._id }, { $set: { home: s.nodeId, epoch: 1, state: 'active', since: new Date() } }, { upsert: true })
    const { frame } = await begun(s)
    await User.collection.deleteOne({ username: 'cloudmade-admin' })
    serverSays({ from: TO, to: null, refused: 'nothing_before', asksTaken: [frame.ask], last: { ask: frame.ask, at: new Date().toISOString(), code: 'marked' } })
    expect(await wayBackWord()).toBeNull()
    await wayBackWord()
    const entries = await made()
    expect(entries.map(e => String(e.orgId)).sort()).toEqual([s.orgId, String(beside._id)].sort())
    for (const e of entries) {
      expect([e.userId, e.entityName]).toEqual([undefined, 'the server went back to the version before'])
      expect(e.changes.map((c: any) => [c.field, c.newValue])).toEqual([['version', TO], ['askedBy', frame.by.name], ['askedFromOrg', s.org.name], ['reason', 'a wrong total'], ['askedFrom', 'lgrai.app']])
    }
  })

  it('of a settle is never told as a way back', async () => {
    const s = await shop('cloudnotback')
    const { frame } = await begun(s, { kind: 'settle' })
    // The helper's name for it, with its word on it lost.
    serverSays({ asksTaken: [frame.ask], refused: 'settled', to: null })
    await wayBackWord()
    expect(await made()).toEqual([])
    serverSays({ asksTaken: [frame.ask], refused: 'settled', to: null, last: { ask: frame.ask, code: 'settled_now' } })
    await wayBackWord()
    expect(await made()).toEqual([])
    expect(await cloudAsk(frame)).toEqual({ ask: frame.ask, state: 'taken', code: 'settled_now' })
    // Kept with it, whatever the record of the updates loses later.
    serverSays({ refused: 'settled', to: null })
    expect(await cloudAsk(frame)).toEqual({ ask: frame.ask, state: 'taken', code: 'settled_now' })
  })

  it('that was begun and not heard of again is never told as nothing changed', async () => {
    const s = await shop('cloudlost')
    const { ws, frame } = await begun(s)
    Object.assign(askClock, { now: () => Date.now() + 61 * 60_000, up: () => clocks.here.up() + 61 * 60_000 })
    expect(await s.server(ws, frame)).toEqual({ ask: frame.ask, state: 'ended', code: 'outcome_unknown' })
    expect((await s.view()).last.code).toBe('outcome_unknown')
    // The version gone back to runs: it was made.
    await s.health(TO, null)
    expect((await s.view()).last.code).toBe('marked')
  })
})

describe('the settle asked on lgrai.app', () => {
  it('names the version and the ways back told, under a word of its own, and is refused after a way back', async () => {
    const s = await shop('cloudsettle')
    const ws = await s.health(FROM, BACK)
    expect((await s.ask({ kind: 'settle' })).status).toBe(200)
    expect((await s.ask()).json.code).toBe('settling')
    const [frame] = s.asks(ws)
    expect(frame).toMatchObject({ kind: 'settle', from: FROM, waysBack: 0 })
    serverSays()
    expect((await s.server(ws, frame)).state).toBe('stands')
    as('master', s.nodeId)
    expect(await settleWord()).toMatchObject({ ask: frame.ask, version: FROM, waysBack: 0 })
    // ⚠ A helper from before it reads the way back's word alone.
    expect(await wayBackWord()).toBeNull()
    await NodeState.deleteMany({})
    serverSays({ waysBack: 1 })
    expect(await cloudAsk(frame)).toEqual({ ask: frame.ask, state: 'ended', code: 'went_back_since' })
  })

  it('is refused before the confirmation, and once settled', async () => {
    const s = await shop('cloudsettleno')
    for (const [over, code] of [[{ confirmedAt: null, refused: 'watched', to: null }, 'watched'], [{ confirmedAt: null }, 'not_confirmed'], [{ refused: 'settled', to: null }, 'settled']] as const) {
      await s.health(FROM, { ...BACK, ...over })
      expect((await s.ask({ kind: 'settle' })).json.code).toBe(code)
    }
  })
})

describe('the alarm for a way back', () => {
  it('stands while it is made and while the version gone back to runs, one that says nothing of it too', async () => {
    const s = await shop('cloudalarm')
    const alarms = async () => (await alarmsOfNode(s.nodeId, s.orgId)).filter(a => a.kind.startsWith('way_back')).map(a => [a.kind, a.detail])
    await s.health(FROM, BACK)
    expect(await alarms()).toEqual([])
    await s.health(FROM, { ...BACK, goingBack: { left: FROM, to: TO } })
    expect(await alarms()).toEqual([['way_back', TO]])
    await s.health(TO, null)
    expect(await alarms()).toEqual([['way_back', TO]])
    await s.health(FROM, { ...BACK, returned: { from: TO, at: new Date().toISOString() } })
    expect(await alarms()).toEqual([['way_back_failed', TO]])
    await s.health('0.1.21', { ...BACK, from: '0.1.21', to: FROM })
    expect(await alarms()).toEqual([])
  })

  it('says the ask of a tick to a live link', async () => {
    const s = await shop('cloudtick')
    await s.health(FROM, BACK)
    await s.ask()
    const ws = await s.link()
    await tickConn(ws)
    expect(s.asks(ws).length).toBe(2)
  })

  it('says nothing to a link two machines answer on, hears nothing from it, and refuses the press', async () => {
    const s = await shop('cloudclone')
    await s.health(FROM, BACK)
    await s.ask()
    const { ask } = (await s.view()).asked
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { cloneAlarm: { at: new Date() } } })
    const ws = await s.link()
    expect([ws.sent.some((m: any) => m.t === 'welcome'), s.asks(ws)]).toEqual([true, []])
    await handleUplinkMessage(ws, JSON.stringify({ t: 'server-ask-answer', ask, state: 'taken' }))
    expect((await s.view()).asked).toMatchObject({ ask, heard: null })
    expect((await s.view()).refused).toBe('clone')
  })
})

describe('the ends of an ask, whatever comes in between (the review of #1890)', () => {
  /** What stands at the server, and whether its helper may begin it. */
  const lives = async (ask: string) => ({ said: [(await wayBackWord())?.ask, (await settleWord())?.ask].includes(ask), begun: await takeUpWayBack(ask) })

  for (const kind of ['way-back', 'settle'] as const) {
    it(`a ${kind} taken back while its first copy is judged is never begun, whichever is first`, async () => {
      const s = await shop(`cloudrace${kind.replace('-', '')}`)
      const ws = await s.health(FROM, BACK)
      await s.ask({ kind })
      const [frame] = s.asks(ws)
      serverSays()
      as('master', s.nodeId)
      for (const order of ['the ask first', 'the taking back first']) {
        for (let i = 0; i < 20; i++) {
          await NodeState.deleteMany({})
          // The record is there in half of the rounds: the first ask of a server makes it.
          if (i % 2) await NodeState.create({ _id: 'wayBackAsk', value: { open: null, last: null } } as any)
          const back = { ...frame, takeBack: frame.by }
          const answers = await Promise.all((order === 'the ask first' ? [frame, back] : [back, frame]).map(f => cloudAsk(f)))
          const word = answers[order === 'the ask first' ? 1 : 0]
          expect([order, word, await lives(frame.ask)]).toEqual([order, { ask: frame.ask, state: 'ended', code: 'taken_back' }, { said: false, begun: false }])
        }
      }
    }, 60_000)

    it(`the write of a ${kind} looks at the names that ended, and the end at what was opened since`, async () => {
      const s = await shop(`cloudwrite${kind.replace('-', '')}`)
      const ws = await s.health(FROM, BACK)
      await s.ask({ kind })
      const [frame] = s.asks(ws)
      serverSays()
      as('master', s.nodeId)
      const real = OrgHome.findOne
      try {
        // Between what the ask read and its write, the taking back comes and goes.
        let once = true
        ;(OrgHome as any).findOne = function (...a: any[]) {
          const q = (real as any).apply(OrgHome, a)
          if (!once) return q
          once = false
          return { lean: async () => { await cloudAsk({ ...frame, takeBack: frame.by }); return q.lean() } }
        }
        expect(await cloudAsk(frame)).toEqual({ ask: frame.ask, state: 'ended', code: 'taken_back' })
      } finally { (OrgHome as any).findOne = real }
      expect(await lives(frame.ask)).toEqual({ said: false, begun: false })

      // The other order: the ask is opened between what its taking back read and wrote.
      await NodeState.deleteMany({})
      const read = NodeState.findById
      try {
        let looks = 0
        ;(NodeState as any).findById = function (...a: any[]) {
          const q = (read as any).apply(NodeState, a)
          if (++looks !== 2) return q
          return { lean: async () => { const was = await q.lean(); await cloudAsk(frame); return was } }
        }
        expect(await cloudAsk({ ...frame, takeBack: frame.by })).toEqual({ ask: frame.ask, state: 'ended', code: 'taken_back' })
      } finally { (NodeState as any).findById = read }
      expect(await lives(frame.ask)).toEqual({ said: false, begun: false })
    })
  }

  it('one asked before a way back that was made and returned from is refused, of both kinds; one that names no count is judged as before', async () => {
    const s = await shop('cloudcount')
    const ws = await s.health(FROM, BACK)
    await s.ask()
    const [frame] = s.asks(ws)
    expect(frame.waysBack).toBe(0)
    serverSays({ waysBack: 1 })
    as('master', s.nodeId)
    expect(await cloudAsk(frame)).toEqual({ ask: frame.ask, state: 'ended', code: 'went_back_since' })
    const { waysBack: _none, ...old } = frame
    expect((await cloudAsk({ ...old, ask: 'of-an-old-cloud' }))!.state).toBe('stands')
    expect(await wayBackWord()).toMatchObject({ ask: 'of-an-old-cloud', waysBack: 1 })
  })
})

describe('what the page says of an ask the server was not heard of again', () => {
  it('its last word of the moment is not what came of it', async () => {
    const s = await shop('cloudword')
    const ws = await s.health(FROM, BACK)
    await s.ask()
    const [frame] = s.asks(ws)
    serverSays()
    await s.server(ws, frame)
    as('master', s.nodeId)
    await takeUpWayBack(frame.ask)
    as('global')
    expect(await s.server(ws, frame)).toMatchObject({ code: 'taken_up' })
    await s.health(TO, null)
    expect((await s.view()).last.code).toBe('marked')
    // Kept, once the next version runs.
    await s.health('0.1.21', null)
    expect((await s.view()).last.code).toBe('marked')
  })

  it('may have begun, as far as lgrai.app knows: never told as begun, nor as nothing changed, its own clock set back too', async () => {
    for (const [slug, word, clock] of [['cloudnever', null, 61], ['cloudwaited', 'waits', 61], ['cloudstood', 'stands', 61], ['cloudclock', null, -5]] as const) {
      const s = await shop(slug)
      const ws = await s.health(FROM, BACK)
      await s.ask()
      if (word) await handleUplinkMessage(ws, JSON.stringify({ t: 'server-ask-answer', ask: s.asks(ws)[0].ask, state: word, ...(word === 'waits' ? { code: 'till_turn' } : {}) }))
      cloudAskClock.now = () => Date.now() + clock * 60_000
      expect([slug, (await s.view()).last.code]).toEqual([slug, 'may_have_begun'])
      Object.assign(cloudAskClock, clocks.cloud)
      // And once a new ask stands: the words are true of all of them (`unit/way-back-card.test.ts`).
      expect((await s.ask()).status).toBe(200)
      expect([slug, (await s.view()).last.code]).toEqual([slug, 'may_have_begun'])
    }
    // One no link has carried changed nothing.
    const s = await shop('cloudunsaid')
    await s.health(FROM, BACK)
    for (const w of sockets.splice(0)) await handleUplinkClose(w)
    await s.ask()
    cloudAskClock.now = () => Date.now() - 5 * 60_000
    expect((await s.view()).last.code).toBe('clock_changed')
  })

  it('what came of it stays, once the server has taken another ask', async () => {
    const s = await shop('cloudstays')
    await s.health(FROM, BACK)
    await s.ask()
    const { ask } = (await s.view()).asked
    await s.health(FROM, { ...BACK, waysBack: 1, last: { ask, code: 'returned' }, returned: { from: TO } })
    expect((await s.view()).last.code).toBe('returned')
    await s.health(FROM, { ...BACK, waysBack: 1, last: { ask: 'another-ask-9', code: 'in_flight' } })
    expect((await s.view()).last.code).toBe('returned')
  })
})

describe('the right of the person who asked, read live', () => {
  const lose = async (slug: string) => {
    const employee: any = await User.collection.findOne({ username: `${slug}-employee` })
    await User.collection.updateOne({ username: `${slug}-admin` }, { $set: { roleId: employee.roleId } })
  }
  const kept = async () => [...await GlobalAuditEntry.find({ entityType: 'node' }).lean(), ...await AuditLog.find({ entityType: 'node' }).lean()] as any[]

  it('ends an ask that was not said, with why on the page and in the audit log, and another person asks anew at once', async () => {
    const s = await shop('cloudright')
    await s.health(FROM, BACK)
    for (const w of sockets.splice(0)) await handleUplinkClose(w)
    await s.ask()
    await lose('cloudright')
    expect(s.asks(await s.link())).toEqual([])
    const entries = await kept()
    expect(entries.filter(e => /no longer has the right/.test(e.entityName)).map(e => [e.userId, e.actor?.kind, String(e.orgId)])).toEqual([[undefined, 'system', s.orgId]])
    // Each under the server's name, the one the link's own look wrote too.
    const { name } = await ServerNode.findOne({ orgIds: s.orgId }).lean() as any
    expect([!!name, entries.filter(e => !e.entityName.startsWith(`${name}: `)).map(e => e.entityName)]).toEqual([true, []])
    const row = async (token: string) => (await call('GET', s.url, token)).json.nodes[0].wayBack
    expect((await row(s.second.token)).last.code).toBe('no_right')
    expect((await s.ask({}, s.second.token)).status).toBe(200)
  })

  it('one the server may have is taken back there first, and what the next person asks follows its word', async () => {
    const s = await shop('cloudrightsaid')
    const row = async () => (await call('GET', s.url, s.second.token)).json.nodes[0].wayBack
    const ws = await s.health(FROM, BACK)
    await s.ask()
    const [first] = s.asks(ws)
    serverSays()
    expect((await s.server(ws, first)).state).toBe('stands')
    await lose('cloudrightsaid')
    expect((await row()).last.code).toBe('no_right_unheard')
    expect((await s.ask({ reason: 'the second' }, s.second.token)).status).toBe(200)
    const back = s.asks(ws).at(-1)
    expect([back.ask, !!back.takeBack]).toEqual([first.ask, true])
    // Its word lets the next one through, on the same link.
    expect(await s.server(ws, back)).toEqual({ ask: first.ask, state: 'ended', code: 'taken_back' })
    const next = s.asks(ws).at(-1)
    expect([next.reason, next.takeBack]).toEqual(['the second', undefined])
    expect((await row()).last.code).toBe('no_right')
    expect((await s.server(ws, next)).state).toBe('stands')
    const there: any[] = await AuditLog.find({ entityType: 'server', entityName: /taken back/ }).lean()
    expect(there.map(e => e.changes.map((c: any) => [c.field, c.newValue]).slice(1))).toEqual([[['askedFrom', 'lgrai.app'], ['askedBy', 'lgrai.app'], ['reason', 'the person who asked no longer has the right to it']]])
  })

  it('is no more of a person who was switched off, in the organization or on lgrai.app', async () => {
    for (const slug of ['cloudoffhere', 'cloudoffthere']) {
      const s = await shop(slug)
      await s.health(FROM, BACK)
      for (const w of sockets.splice(0)) await handleUplinkClose(w)
      const identityId = new mongoose.Types.ObjectId()
      await Identity.collection.insertOne({ _id: identityId, email: `admin@${slug}.test`, isActive: true } as any)
      await User.collection.updateOne({ username: `${slug}-admin` }, { $set: { identityId } })
      await s.ask()
      if (slug === 'cloudoffhere') await User.collection.updateOne({ username: `${slug}-admin` }, { $set: { isActive: false } })
      else await Identity.collection.updateOne({ _id: identityId }, { $set: { isActive: false } })
      expect([slug, s.asks(await s.link())]).toEqual([slug, []])
      const { serverAsk }: any = await ServerNode.findById(s.nodeId).lean()
      expect([slug, serverAsk.open, serverAsk.last.ended.why]).toEqual([slug, null, 'no_right'])
    }
  })

  /** The database as the read of the right meets it, while `work` runs. */
  const reading = async (as: (name: string, real: any) => any, work: () => Promise<unknown>) => {
    const db: any = mongoose.connection.db
    const real = db.collection
    db.collection = function (name: string, ...rest: any[]) { return as(name, real.call(db, name, ...rest)) }
    try { return await work() } finally { delete db.collection }
  }

  it('that cannot be read ends nothing: nothing is said, and the ask is said at the next look', async () => {
    const s = await shop('cloudunread')
    await s.health(FROM, BACK)
    for (const w of sockets.splice(0)) await handleUplinkClose(w)
    await s.ask()
    for (const which of ['users', 'roles']) {
      let asked = 0
      const said = await reading((name, real) => (name === which ? { findOne: async () => { asked++; throw new Error('the pool was cleared') } } : real), () => serverAskFrame(s.nodeId).catch((e: any) => e.code))
      const { serverAsk }: any = await ServerNode.findById(s.nodeId).lean()
      expect([which, asked > 0, said, !!serverAsk.open, serverAsk.last]).toEqual([which, true, 'role_check_unavailable', true, undefined])
    }
    expect(s.asks(await s.link()).map((m: any) => !!m.takeBack)).toEqual([false])
  })

  it('ends an ask as it is when the end is written: one said meanwhile is taken back at the server too', async () => {
    const s = await shop('cloudmeanwhile')
    await s.health(FROM, BACK)
    for (const w of sockets.splice(0)) await handleUplinkClose(w)
    await s.ask()
    await lose('cloudmeanwhile')
    let once = true
    // Another process says it while this one reads the right.
    const frame: any = await reading((name, real) => (name !== 'users' || !once ? real : {
      findOne: async (...q: any[]) => { once = false; const member = await real.findOne(...q); await ServerNode.updateOne({ _id: s.nodeId }, { $set: { 'serverAsk.open.said': true } }); return member },
    }), () => serverAskFrame(s.nodeId))
    expect([once, !!frame?.takeBack]).toEqual([false, true])
    expect((await call('GET', s.url, s.second.token)).json.nodes[0].wayBack.last.code).toBe('no_right_unheard')
  })

  it('does not stop one the server has begun', async () => {
    const s = await shop('cloudrightbegun')
    const ws = await s.health(FROM, BACK)
    await s.ask()
    const [frame] = s.asks(ws)
    serverSays()
    await s.server(ws, frame)
    as('master', s.nodeId)
    expect(await takeUpWayBack(frame.ask)).toBe(true)
    as('global')
    // Begun, and lgrai.app has not heard of it yet: its taking back finds that out.
    await lose('cloudrightbegun')
    const again = await s.link()
    const [back] = s.asks(again)
    expect(back.takeBack).toBeTruthy()
    expect(await s.server(again, back)).toEqual({ ask: frame.ask, state: 'stands', code: 'taken_up' })
    serverSays({ asksTaken: [frame.ask], last: { ask: frame.ask, code: 'marked' } })
    expect(await s.server(again, back)).toEqual({ ask: frame.ask, state: 'taken', code: 'marked' })
    const n: any = await ServerNode.findById(s.nodeId).lean()
    expect([n.serverAsk.last.ended.why, n.serverAsk.last.heard.code, n.serverAsk.withdrawn]).toEqual(['taken', 'marked', undefined])
  })
})

describe('the audit entries of a settle and of a taking back', () => {
  it('a settle that was made is in the audit log of every organization on the server, one that was refused in none', async () => {
    const s = await shop('cloudsettled')
    const beside: any = await createTestOrg({ slug: 'cloudsettledtwo' } as any)
    await OrgHome.updateOne({ orgId: beside._id }, { $set: { home: s.nodeId, epoch: 1, state: 'active', since: new Date() } }, { upsert: true })
    const ws = await s.health(FROM, BACK)
    for (const [code, orgs] of [['went_back_since', []], ['settled_now', [s.orgId, String(beside._id)]]] as const) {
      as('global')
      await ServerNode.updateOne({ _id: s.nodeId }, { $unset: { serverAsk: 1 } })
      expect((await s.ask({ kind: 'settle' })).status).toBe(200)
      const frame = s.asks(ws).at(-1)
      serverSays()
      await s.server(ws, frame)
      as('master', s.nodeId)
      await takeUpWayBack(frame.ask)
      serverSays({ asksTaken: [frame.ask], last: { ask: frame.ask, code } })
      await settleWord()
      await wayBackWord()
      await wayBackWord()
      const made: any[] = await AuditLog.find({ 'actor.name': 'settle' }).lean()
      expect(made.map(e => String(e.orgId)).sort()).toEqual([...orgs].sort())
      for (const e of made) expect([e.userId, e.entityName, e.changes.map((c: any) => [c.field, c.newValue])]).toEqual([undefined, 'the version that runs was settled', [['settled', FROM], ['askedBy', frame.by.name], ['askedFromOrg', s.org.name], ['reason', 'a wrong total'], ['askedFrom', 'lgrai.app']]])
    }
    // The ask itself says that it was asked, not that it was done.
    const asked: any[] = await AuditLog.find({ entityName: /settle the version that runs$/ }).lean()
    expect([asked.length > 0, asked.every(e => e.changes[0].field === 'settleAsked')]).toEqual([true, true])
  })

  it('a settle taken back is no change of version, and a taking back without its entry is not made', async () => {
    const s = await shop('cloudsettleback')
    const ws = await s.health(FROM, BACK)
    await s.ask({ kind: 'settle' })
    const { ask } = (await s.view()).asked
    const back = () => call('POST', `${s.url}/${s.nodeId}/ask/take-back`, s.admin.token, { ask })
    const [create, keep] = [AuditLog.create, GlobalAuditEntry.create]
    try {
      ;(AuditLog as any).create = (GlobalAuditEntry as any).create = async () => { throw new Error('the disk is full') }
      expect((await back()).status).toBe(500)
    } finally { (AuditLog as any).create = create; (GlobalAuditEntry as any).create = keep }
    expect((await s.view()).asked).toMatchObject({ ask, takingBack: false })
    expect(s.asks(ws).some((m: any) => m.takeBack)).toBe(false)
    expect((await back()).status).toBe(200)
    expect(s.asks(ws).at(-1).takeBack.email).toBe('admin@cloudsettleback.test')
    const rows: any[] = [...await GlobalAuditEntry.find({ entityName: /taken back/ }).lean(), ...await AuditLog.find({ entityName: /taken back/ }).lean()]
    expect(rows.map(r => r.changes.map((c: any) => [c.field, c.oldValue, c.newValue]))).toEqual([[['settleAsked', FROM, null]]])
  })
})

describe('a taking back by two people in the same moment', () => {
  it('is one, with one entry, and both are told that it was taken back', async () => {
    const s = await shop('cloudtwoback')
    await s.health(FROM, BACK)
    const seen: string[] = []
    for (let i = 0; i < 12; i++) {
      await ServerNode.updateOne({ _id: s.nodeId }, { $unset: { serverAsk: 1 } })
      for (const Model of [GlobalAuditEntry, AuditLog]) await Model.collection.deleteMany({})
      await s.ask()
      const { ask } = (await s.view()).asked
      const both = await Promise.all([s.admin, s.second].map(p => call('POST', `${s.url}/${s.nodeId}/ask/take-back`, p.token, { ask })))
      const rows = await GlobalAuditEntry.countDocuments({ entityName: /taken back/ }) + await AuditLog.countDocuments({ entityName: /taken back/ })
      seen.push(`${both.map(r => r.status)} ${rows} ${(await s.view()).asked.takingBack}`)
    }
    expect([...new Set(seen)]).toEqual(['200,200 1 true'])
  })
})

describe('the alarm for a way back, from the health alone', () => {
  const alarmsOf = async (s: Awaited<ReturnType<typeof shop>>) => (await alarmsOfNode(s.nodeId, s.orgId)).filter(a => a.kind.startsWith('way_back')).map(a => [a.kind, a.detail])
  const ON_TO = { ...BACK, from: TO, to: null, confirmedAt: null, waysBack: 1, lastBack: 'person' }

  it('stands after a way back in a handover\'s watch, seen while it was watched or not at all, and ends with the next version', async () => {
    for (const [slug, seen] of [['cloudwatchseen', true], ['cloudwatchmissed', false]] as const) {
      const s = await shop(slug)
      await s.health(FROM, { ...BACK, by: 'handover', confirmedAt: null })
      if (seen) await s.health(TO, { ...ON_TO, refused: 'under_way', goingBack: { left: FROM, to: TO } })
      await s.health(TO, { ...ON_TO, refused: 'nothing_before' })
      expect([slug, await alarmsOf(s)]).toEqual([slug, [['way_back', TO]]])
      await s.health(TO, { ...ON_TO, refused: 'nothing_before' })
      expect(await alarmsOf(s)).toEqual([['way_back', TO]])
      // The next version is installed, fails its watch, and the server returns by itself: no way back of a person's.
      await s.health('0.1.21', { ...BACK, from: '0.1.21', to: TO, confirmedAt: null, waysBack: 1, lastBack: 'person' })
      expect(await alarmsOf(s)).toEqual([])
      await s.health(TO, { ...ON_TO, refused: 'nothing_before', waysBack: 2, lastBack: 'own' })
      expect(await alarmsOf(s)).toEqual([])
    }
  })

  // The numbers and the words of `way_back_page.rs`, test `the_last_way_back_is_told_as_the_servers_own_or_a_persons`.
  it('is not raised by an update that failed its watch, and is by a person\'s way back in that watch; a server that does not say which raises it for both', async () => {
    for (const [slug, lastBack, raised] of [['cloudown', 'own', false], ['cloudperson', 'person', true], ['cloudnoword', null, true], ['cloudodd', 'another', true]] as const) {
      const s = await shop(slug)
      await s.health(FROM, { ...BACK, from: FROM, to: null, waysBack: 0 })
      await s.health('0.1.21', { ...BACK, from: '0.1.21', to: null, refused: 'watched', confirmedAt: null, waysBack: 0 })
      for (let i = 0; i < 2; i++) {
        await s.health(FROM, { ...BACK, to: null, refused: 'nothing_before', waysBack: 1, ...(lastBack ? { lastBack } : {}) })
        expect([slug, await alarmsOf(s)]).toEqual([slug, raised ? [['way_back', FROM]] : []])
      }
    }
  })

  it('is told by its mark, where the version was not confirmed and the one gone back to says nothing of it', async () => {
    const s = await shop('cloudmark')
    await s.health(FROM, { ...BACK, by: 'handover', confirmedAt: null, goingBack: { left: FROM, to: TO } })
    await s.health(TO, null)
    expect(await alarmsOf(s)).toEqual([['way_back', TO]])
  })

  it('is written with the health that shows it: a process that ends after one write loses neither', async () => {
    const s = await shop('cloudonewrite')
    await s.health(FROM, BACK)
    const ws = await s.link()
    const real = ServerNode.updateOne
    try {
      // The process ends where the alarm would be written by itself.
      ;(ServerNode as any).updateOne = function (f: any, u: any, ...rest: any[]) {
        if (u?.$set?.wentBack && !u.$set.health) throw new Error('the process has ended')
        return (real as any).call(ServerNode, f, u, ...rest)
      }
      await handleUplinkMessage(ws, JSON.stringify({ t: 'health', versions: { app: TO, protocol: 1 } })).catch(() => { /* ended */ })
    } finally { (ServerNode as any).updateOne = real }
    await s.health(TO, null)
    expect(await alarmsOf(s)).toEqual([['way_back', TO]])
  })
})
