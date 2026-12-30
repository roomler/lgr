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
import { AuditLog, GlobalAuditEntry, NodeState, OrgHome, ServerNode, User } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { alarmsOfNode } from 'services/biz/node/node-alarms'
import { cloudAskClock } from 'services/biz/node/cloud-ask.service'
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
  return { org, orgId: String(org._id), admin, employee, platform, nodeId: stub.nodeId as string, url, link, asks, health, view, server, ask: (body: object = {}, token = admin.token) => call('POST', `${url}/${stub.nodeId}/ask`, token, { kind: 'way-back', from: FROM, to: TO, reason: 'a wrong total', ...body }) }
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
    expect((await s.view()).last.code).toBe('outcome_unknown')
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
