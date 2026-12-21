import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { makeNodeStub, nodeEnrollBody, type NodeStub } from '../helpers/node-stub'
import { Identity, LicenceGrace, NodePresence, OrgHome, ServerNode, User } from 'db/models'
import { recordHomeFacts } from 'services/biz/licence/grace-admins'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode, revokeNodeForOrg, sanitizeHealth } from 'services/biz/node/node.service'
import {
  CLOSE,
  CONTEST_GRACE_MS,
  CONTEST_OPEN_MS,
  DEAD_AFTER_MS,
  HEALTH_EVERY_MS,
  HELLO_DEADLINE_MS,
  UPLINK_PATH,
  handleUplinkClose,
  handleUplinkMessage,
  handleUplinkOpen,
  isTrusted,
  notifyNodeRevoked,
  setupUplinkWS,
  tickConn,
} from '../../../api/src/websocket/uplink'
import { nodeAlarms } from 'services/biz/node/node-alarms'

/**
 * The uplink, global's side (FR-20.52, plan step P2-2a).
 *
 * The properties: the URL carries no credential and nothing is heard before `hello`; the row is the
 * revocation list, re-read on every tick; one live connection per node and channel, the same
 * supervisor taking its own place back, and a second machine with the same id raising the clone
 * alarm on BOTH sockets and on the node.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => {
  await clearCollections()
  ;(config.node as any).role = 'global'
})

function fakeWs() {
  const sent: any[] = []
  const closed: Array<{ code?: number; reason?: string }> = []
  return {
    raw: { id: Math.random() },
    send: (s: string) => { sent.push(JSON.parse(s)) },
    close: (code?: number, reason?: string) => { closed.push({ code, reason }) },
    sent,
    closed,
    last: (t: string) => [...sent].reverse().find(m => m.t === t),
    has: (t: string) => sent.some(m => m.t === t),
  }
}

async function aNode(stub: NodeStub = makeNodeStub()) {
  const org = await createTestOrg()
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL), code } as any, [ENROLL])
  const token = async () => (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  return { stub, orgId: String(org._id), adminId: String(admin._id), token }
}

const hello = (token: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ t: 'hello', v: 1, ch: 'interactive', token, bootNonce: 'boot-aaaaaaaa', versions: { app: '0.1.0', protocol: 1 }, ...extra })

async function connected(token: string, extra: Record<string, unknown> = {}) {
  const ws = fakeWs()
  handleUplinkOpen(ws, (extra.ch as string) ?? 'interactive')
  await handleUplinkMessage(ws, hello(token, extra))
  return ws
}

/** Another machine's boot nonce, or the same machine started again. */
const OTHER = 'boot-bbbbbbbb'
const rowOf = async (nodeId: string): Promise<any> => NodePresence.findOne({ nodeId, channel: 'interactive' }).lean()
const alarmOf = async (nodeId: string): Promise<any> => ((await ServerNode.findById(nodeId).lean()) as any)?.cloneAlarm

/** A knock refused while the holder's place is contested: no welcome, no alarm, closed 4411, never trusted. */
function expectContested(ws: ReturnType<typeof fakeWs>) {
  expect(ws.has('welcome')).toBe(false)
  expect(ws.has('clone-alarm')).toBe(false)
  expect(ws.last('error')?.code).toBe('presence_contested')
  expect(ws.closed).toEqual([{ code: CLOSE.contested, reason: 'presence_contested' }])
  expect(isTrusted(ws)).toBe(false)
}

describe('nothing is heard before hello', () => {
  it('a wrong channel is refused at once', async () => {
    const ws = fakeWs()
    handleUplinkOpen(ws, 'everything')
    expect(ws.closed[0]?.code).toBe(CLOSE.badRequest)
    await handleUplinkClose(ws)
  })

  it('a first frame that is not hello closes the socket', async () => {
    const ws = fakeWs()
    handleUplinkOpen(ws, 'interactive')
    await handleUplinkMessage(ws, JSON.stringify({ t: 'ping' }))
    expect(ws.closed[0]?.code).toBe(CLOSE.unauthenticated)
    await handleUplinkClose(ws)
  })

  it('a token that is not a node token, or a malformed hello, is refused', async () => {
    const { token } = await aNode()
    const bad = fakeWs()
    handleUplinkOpen(bad, 'interactive')
    await handleUplinkMessage(bad, hello('not.a.token'))
    expect(bad.closed[0]?.code).toBe(CLOSE.unauthenticated)
    const wrongCh = fakeWs()
    handleUplinkOpen(wrongCh, 'bulk')
    await handleUplinkMessage(wrongCh, hello(await token()))
    expect(wrongCh.closed[0]?.code).toBe(CLOSE.badRequest)
    const noNonce = fakeWs()
    handleUplinkOpen(noNonce, 'interactive')
    await handleUplinkMessage(noNonce, hello(await token(), { bootNonce: 'x' }))
    expect(noNonce.closed[0]?.code).toBe(CLOSE.badRequest)
    for (const ws of [bad, wrongCh, noNonce]) await handleUplinkClose(ws)
  })

  it('a socket that says nothing for 10 s is closed', async () => {
    const ws = fakeWs()
    handleUplinkOpen(ws, 'interactive')
    await Bun.sleep(HELLO_DEADLINE_MS + 250)
    expect(ws.closed[0]?.code).toBe(CLOSE.unauthenticated)
    await handleUplinkClose(ws)
  }, HELLO_DEADLINE_MS + 5000)
})

describe('a registered master connects', () => {
  it('is welcomed with its orgs, their homes and its link level, and its presence is recorded', async () => {
    const { stub, orgId, token } = await aNode()
    await OrgHome.create({ orgId, home: 'global', epoch: 2 })
    const ws = await connected(await token())
    const welcome = ws.last('welcome')
    expect(welcome.suspended).toBe(false)
    expect(welcome.orgs).toEqual([{ orgId, home: 'global', homeEpoch: 2, state: 'active', linkLevel: 'control' }])
    expect(isTrusted(ws)).toBe(true)
    const row: any = await NodePresence.findOne({ nodeId: stub.nodeId, channel: 'interactive' }).lean()
    expect(row.bootNonce).toBe('boot-aaaaaaaa')

    const before = row.heartbeatAt.getTime()
    await Bun.sleep(20)
    await handleUplinkMessage(ws, JSON.stringify({ t: 'ping' }))
    expect(ws.has('pong')).toBe(true)
    expect(ws.last('pong').n).toBeUndefined()
    expect(((await NodePresence.findOne({ nodeId: stub.nodeId }).lean()) as any).heartbeatAt.getTime()).toBeGreaterThan(before)
    // FR-20.52 (P3-2c): a numbered ping is answered with its number, so its round trip is timed exactly.
    await handleUplinkMessage(ws, JSON.stringify({ t: 'ping', n: 7 }))
    expect(ws.last('pong').n).toBe(7)
    for (const n of [-1, 1.5, 'x']) {
      await handleUplinkMessage(ws, JSON.stringify({ t: 'ping', n }))
      expect(ws.last('pong').n).toBeUndefined()
    }

    // A clean close gives the row up.
    await handleUplinkClose(ws)
    expect(await NodePresence.countDocuments({ nodeId: stub.nodeId })).toBe(0)
  })

  it('the two channels are separate places', async () => {
    const { stub, token } = await aNode()
    const a = await connected(await token())
    const b = await connected(await token(), { ch: 'bulk' })
    expect([a.has('welcome'), b.has('welcome'), a.has('clone-alarm'), b.has('clone-alarm')]).toEqual([true, true, false, false])
    expect(await NodePresence.countDocuments({ nodeId: stub.nodeId })).toBe(2)
    for (const ws of [a, b]) await handleUplinkClose(ws)
  })
})

describe('one live connection per node and channel', () => {
  it('the same supervisor reconnecting takes its own place back (the old socket is closed 4409)', async () => {
    const { stub, token } = await aNode()
    const first = await connected(await token())
    const second = await connected(await token())
    expect(first.closed[0]?.code).toBe(CLOSE.replaced)
    expect(second.has('clone-alarm')).toBe(false)
    expect(isTrusted(second)).toBe(true)
    const row: any = await NodePresence.findOne({ nodeId: stub.nodeId }).lean()
    expect((await ServerNode.findById(stub.nodeId).lean() as any).cloneAlarm).toBeUndefined()
    await handleUplinkClose(first)
    // The old one closing does not take the newer one's row with it.
    expect(((await NodePresence.findOne({ nodeId: stub.nodeId }).lean()) as any).connId).toBe(row.connId)
    await handleUplinkClose(second)
  })

  it('a knock under another boot while the holder was heard within 75 s is refused and opens a contest', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const before = await rowOf(stub.nodeId)
    const knock = await connected(await token(), { bootNonce: OTHER })
    expectContested(knock)
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    // The holder keeps its place and its trust; its row now names the knock.
    expect(isTrusted(holder)).toBe(true)
    const row = await rowOf(stub.nodeId)
    expect(row.connId).toBe(before.connId)
    expect(row.contest.bootNonce).toBe(OTHER)
    for (const ws of [holder, knock]) await handleUplinkClose(ws)
  })

  it('a holder never heard again is dead after 75 s, and the boot that knocked is then welcomed with no alarm', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const first = await connected(await token(), { bootNonce: OTHER })
    expectContested(first)
    // The holder was last heard 40 s ago, before the knock 30 s ago: a second knock is refused the same way.
    const knockAt = new Date(Date.now() - 30_000)
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { heartbeatAt: new Date(Date.now() - 40_000), 'contest.at': knockAt } })
    const second = await connected(await token(), { bootNonce: OTHER })
    expectContested(second)
    expect((await rowOf(stub.nodeId)).contest.at).toEqual(knockAt)
    // Once the row is 75 s silent, the same boot takes the place: a restart is not a clone.
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { heartbeatAt: new Date(Date.now() - DEAD_AFTER_MS - 1000) } })
    const back = await connected(await token(), { bootNonce: OTHER })
    expect(back.has('welcome')).toBe(true)
    expect(isTrusted(back)).toBe(true)
    expect([holder, first, second, back].some(ws => ws.has('clone-alarm'))).toBe(false)
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    expect((await rowOf(stub.nodeId)).contest).toBeUndefined()
    for (const ws of [holder, first, second, back]) await handleUplinkClose(ws)
  })

  it('another machine with the same id, heard beside the holder after its knock, raises the clone alarm on both sockets and on the node', async () => {
    const { stub, token } = await aNode()
    const original = await connected(await token())
    const knock = await connected(await token(), { bootNonce: OTHER })
    expectContested(knock)
    // The knock is more than the grace old and the holder is heard since: two supervisors are alive.
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { 'contest.at': new Date(Date.now() - CONTEST_GRACE_MS - 1000) } })
    await handleUplinkMessage(original, JSON.stringify({ t: 'ping' }))
    const clone = await connected(await token(), { bootNonce: OTHER })
    expect(clone.has('clone-alarm')).toBe(true)
    expect(clone.last('welcome').suspended).toBe(true)
    expect(isTrusted(clone)).toBe(false)
    const node: any = await ServerNode.findById(stub.nodeId).lean()
    expect(node.cloneAlarm.bootNonces.sort()).toEqual(['boot-aaaaaaaa', 'boot-bbbbbbbb'])

    // The original hears it on its next tick (on another pod, the same way).
    expect(original.has('clone-alarm')).toBe(false)
    await tickConn(original)
    expect(original.has('clone-alarm')).toBe(true)
    expect(isTrusted(original)).toBe(false)

    // The alarm stands across reconnects, until an admin registers the node again.
    for (const ws of [original, knock, clone]) await handleUplinkClose(ws)
    const back = await connected(await token())
    expect(back.has('clone-alarm')).toBe(true)
    await handleUplinkClose(back)
  })

  it('a holder heard only inside the grace after the knock proves nothing: the next knock is refused too', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const first = await connected(await token(), { bootNonce: OTHER })
    // A ping that was already on its way when the knock came.
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { 'contest.at': new Date(Date.now() - CONTEST_GRACE_MS + 2000) } })
    await handleUplinkMessage(holder, JSON.stringify({ t: 'ping' }))
    const second = await connected(await token(), { bootNonce: OTHER })
    expectContested(second)
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    expect(isTrusted(holder)).toBe(true)
    for (const ws of [holder, first, second]) await handleUplinkClose(ws)
  })

  it('the holder\'s own supervisor reconnecting after the knock is heard again: the next knock raises the alarm', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const first = await connected(await token(), { bootNonce: OTHER })
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { 'contest.at': new Date(Date.now() - CONTEST_GRACE_MS - 1000) } })
    // The same nonce on a new socket takes its own place back, and the contest stays on the row.
    const again = await connected(await token())
    expect(holder.closed[0]?.code).toBe(CLOSE.replaced)
    expect((await rowOf(stub.nodeId)).contest.bootNonce).toBe(OTHER)
    const clone = await connected(await token(), { bootNonce: OTHER })
    expect(clone.has('clone-alarm')).toBe(true)
    expect((await alarmOf(stub.nodeId)).bootNonces.sort()).toEqual(['boot-aaaaaaaa', OTHER])
    for (const ws of [holder, first, again, clone]) await handleUplinkClose(ws)
  })

  it('a contest older than ten minutes is no proof: the knock is refused, and the contest starts again', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const first = await connected(await token(), { bootNonce: OTHER })
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { 'contest.at': new Date(Date.now() - CONTEST_OPEN_MS - 1000) } })
    await handleUplinkMessage(holder, JSON.stringify({ t: 'ping' }))
    const second = await connected(await token(), { bootNonce: OTHER })
    expectContested(second)
    expect(Date.now() - (await rowOf(stub.nodeId)).contest.at.getTime()).toBeLessThan(CONTEST_GRACE_MS)
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    for (const ws of [holder, first, second]) await handleUplinkClose(ws)
  })

  it('a refused knock takes no row with it when it closes, and is no longer one of the node\'s sockets', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const before = await rowOf(stub.nodeId)
    const knock = await connected(await token(), { bootNonce: OTHER })
    await handleUplinkClose(knock)
    expect((await rowOf(stub.nodeId)).connId).toBe(before.connId)
    // A revocation now tells the holder only.
    expect(notifyNodeRevoked(stub.nodeId)).toBe(1)
    await handleUplinkClose(holder)
  })

  it('the tick of a connection whose row is gone, while another boot heard within 75 s holds the place, closes it 4411', async () => {
    const { stub, token } = await aNode()
    const first = await connected(await token())
    await NodePresence.deleteOne({ nodeId: stub.nodeId })
    const other = await connected(await token(), { bootNonce: OTHER })
    // The tick read no row a moment before the other boot took the place.
    const read = spyOn(NodePresence, 'findOne').mockImplementationOnce((() => ({ lean: async () => null })) as any)
    try {
      await tickConn(first)
    } finally {
      read.mockRestore()
    }
    expect(first.last('error')?.code).toBe('presence_contested')
    expect(first.closed).toEqual([{ code: CLOSE.contested, reason: 'presence_contested' }])
    expect(first.has('clone-alarm')).toBe(false)
    expect(isTrusted(first)).toBe(false)
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    expect(isTrusted(other)).toBe(true)
    // A tick is no knock: the boot that holds the place carries no contest for it.
    expect((await rowOf(stub.nodeId)).contest).toBeUndefined()
    for (const ws of [first, other]) await handleUplinkClose(ws)
  })

  it('a connection whose row is gone takes it back on its tick as last heard, and stays trusted', async () => {
    const { stub, token } = await aNode()
    const ws = await connected(await token())
    const mine = await rowOf(stub.nodeId)
    await new Promise(resolve => setTimeout(resolve, 20))
    await NodePresence.deleteOne({ nodeId: stub.nodeId })
    const before = Date.now()
    await tickConn(ws)
    const row = await rowOf(stub.nodeId)
    expect(row.connId).toBe(mine.connId)
    expect(row.bootNonce).toBe('boot-aaaaaaaa')
    // The row says when the master was last heard, not when the tick ran.
    expect(row.heartbeatAt.getTime()).toBeLessThan(before)
    expect(isTrusted(ws)).toBe(true)
    expect(ws.closed).toEqual([])
    await handleUplinkClose(ws)
  })

  it('a contest proves only the boot that opened it: a third boot is refused, never condemned', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const first = await connected(await token(), { bootNonce: OTHER })
    expectContested(first)
    // The holder is heard well after that knock: the contest is proven for the boot that opened it.
    const knockAt = new Date(Date.now() - CONTEST_GRACE_MS - 1000)
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { 'contest.at': knockAt } })
    await handleUplinkMessage(holder, JSON.stringify({ t: 'ping' }))
    // A third boot knocks: it is refused like any first knock, and the contest stays as it was.
    const third = await connected(await token(), { bootNonce: 'boot-cccccccc' })
    expectContested(third)
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    expect(isTrusted(holder)).toBe(true)
    const row = await rowOf(stub.nodeId)
    expect(row.contest.bootNonce).toBe(OTHER)
    expect(row.contest.at).toEqual(knockAt)
    // The boot that opened it knocks again: that one is the clone.
    const clone = await connected(await token(), { bootNonce: OTHER })
    expect(clone.has('clone-alarm')).toBe(true)
    expect((await alarmOf(stub.nodeId)).bootNonces.sort()).toEqual(['boot-aaaaaaaa', OTHER])
    for (const ws of [holder, first, third, clone]) await handleUplinkClose(ws)
  })

  it('a holder heard between two refused knocks is counted from the first: the third knock raises the alarm', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const first = await connected(await token(), { bootNonce: OTHER })
    // The first knock was 11 s ago and the holder was last heard before it: a second knock proves nothing yet.
    const knockAt = new Date(Date.now() - CONTEST_GRACE_MS - 1000)
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { heartbeatAt: new Date(knockAt.getTime() - 5000), 'contest.at': knockAt } })
    const second = await connected(await token(), { bootNonce: OTHER })
    expectContested(second)
    // The holder is heard now: 11 s after the first knock, a moment after the second.
    await handleUplinkMessage(holder, JSON.stringify({ t: 'ping' }))
    const third = await connected(await token(), { bootNonce: OTHER })
    expect(third.has('clone-alarm')).toBe(true)
    expect(await alarmOf(stub.nodeId)).toBeDefined()
    for (const ws of [holder, first, second, third]) await handleUplinkClose(ws)
  })

  it('the alarm is the node, not one channel: proven on one, the holder on the other is suspended on its next tick', async () => {
    const { stub, token } = await aNode()
    const holder = await connected(await token())
    const holderBulk = await connected(await token(), { ch: 'bulk' })
    const knock = await connected(await token(), { bootNonce: OTHER })
    const knockBulk = await connected(await token(), { bootNonce: OTHER, ch: 'bulk' })
    for (const ws of [knock, knockBulk]) expectContested(ws)
    // Only the interactive holder is heard after the knock: the bulk channel proves nothing by itself.
    await NodePresence.updateOne({ nodeId: stub.nodeId, channel: 'interactive' }, { $set: { 'contest.at': new Date(Date.now() - CONTEST_GRACE_MS - 1000) } })
    await handleUplinkMessage(holder, JSON.stringify({ t: 'ping' }))
    const clone = await connected(await token(), { bootNonce: OTHER })
    expect(clone.has('clone-alarm')).toBe(true)
    expect((await alarmOf(stub.nodeId)).channel).toBe('interactive')
    // The clone comes back on bulk before that holder was heard again: suspended, and it marks no row.
    const cloneBulk = await connected(await token(), { bootNonce: OTHER, ch: 'bulk' })
    expect(cloneBulk.last('welcome').suspended).toBe(true)
    expect(isTrusted(cloneBulk)).toBe(false)
    const bulkRow: any = await NodePresence.findOne({ nodeId: stub.nodeId, channel: 'bulk' }).lean()
    expect(bulkRow.clone).toBeUndefined()
    // Both of the holder's sockets learn it on their next tick, whichever channel proved it.
    expect(isTrusted(holderBulk)).toBe(true)
    for (const ws of [holder, holderBulk]) {
      await tickConn(ws)
      expect(ws.has('clone-alarm')).toBe(true)
      expect(isTrusted(ws)).toBe(false)
    }
    for (const ws of [holder, holderBulk, knock, knockBulk, clone, cloneBulk]) await handleUplinkClose(ws)
  })

  it('a tick that finds the same boot in its place under a newer connection is closed 4409 and opens no contest', async () => {
    const { stub, token } = await aNode()
    const ws = await connected(await token())
    // The same supervisor's newer connection, welcomed by another process.
    await NodePresence.updateOne({ nodeId: stub.nodeId, channel: 'interactive' }, { $set: { connId: 'conn-of-another-process' } })
    await tickConn(ws)
    expect(ws.last('error')?.code).toBe('replaced')
    expect(ws.closed).toEqual([{ code: CLOSE.replaced, reason: 'replaced' }])
    expect(ws.has('clone-alarm')).toBe(false)
    const row = await rowOf(stub.nodeId)
    expect(row.connId).toBe('conn-of-another-process')
    expect(row.contest).toBeUndefined()
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    await handleUplinkClose(ws)
  })

  it('a connection that closes while its tick reads the row takes no row back', async () => {
    const { stub, token } = await aNode()
    const ws = await connected(await token())
    // The close runs while the tick waits for its read, and has removed the row by the time the read answers.
    const read = spyOn(NodePresence, 'findOne').mockImplementationOnce((() => ({
      lean: async () => {
        await handleUplinkClose(ws)
        return null
      },
    })) as never)
    const made = spyOn(NodePresence, 'create')
    try {
      await tickConn(ws)
      // No row is made for it, not even one that is removed again.
      expect(made).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
      made.mockRestore()
    }
    expect(await rowOf(stub.nodeId)).toBeNull()
  })

  it('a connection that closes while its tick makes the row again leaves no row behind', async () => {
    const { stub, token } = await aNode()
    const ws = await connected(await token())
    await NodePresence.deleteOne({ nodeId: stub.nodeId })
    const create = NodePresence.create.bind(NodePresence)
    const made = spyOn(NodePresence, 'create').mockImplementationOnce((async (doc: unknown) => {
      await handleUplinkClose(ws)
      return create(doc as never)
    }) as never)
    try {
      await tickConn(ws)
    } finally {
      made.mockRestore()
    }
    expect(await rowOf(stub.nodeId)).toBeNull()
  })

  it('a holder silent for 75 s is dead, and another boot takes its place without an alarm', async () => {
    const { stub, token } = await aNode()
    const stale = await connected(await token())
    await NodePresence.updateOne({ nodeId: stub.nodeId }, { $set: { heartbeatAt: new Date(Date.now() - DEAD_AFTER_MS - 1000) } })
    const restarted = await connected(await token(), { bootNonce: 'boot-cccccccc' })
    expect(restarted.has('clone-alarm')).toBe(false)
    expect(isTrusted(restarted)).toBe(true)
    // The stale one, on its tick, finds another boot in its place: it is closed like a refused knock,
    // with no alarm, and its tick opens no contest on the boot that holds the place. (The takeover
    // closed this socket 4409 already, being on the same process; on another pod only the tick does.)
    await tickConn(stale)
    expect(isTrusted(stale)).toBe(false)
    expect(stale.closed.at(-1)).toEqual({ code: CLOSE.contested, reason: 'presence_contested' })
    expect(stale.has('clone-alarm')).toBe(false)
    expect((await rowOf(stub.nodeId)).contest).toBeUndefined()
    expect(await alarmOf(stub.nodeId)).toBeUndefined()
    // Its master, if it is alive after all, knocks again: only that knock opens a contest.
    const again = await connected(await token())
    expectContested(again)
    expect((await rowOf(stub.nodeId)).contest.bootNonce).toBe('boot-aaaaaaaa')
    for (const ws of [stale, restarted, again]) await handleUplinkClose(ws)
  })
})

describe('the row is the revocation list', () => {
  it('a revoked node is closed 4403 on its next tick, and told at once by the revocation', async () => {
    const { stub, orgId, adminId, token } = await aNode()
    const ws = await connected(await token())
    await revokeNodeForOrg(orgId, stub.nodeId, adminId)
    expect(notifyNodeRevoked(stub.nodeId)).toBe(1)
    expect(ws.has('revoked')).toBe(true)
    expect(ws.closed[0]?.code).toBe(CLOSE.revoked)
    await handleUplinkClose(ws)

    // Another pod's socket learns it from the re-read.
    const again = await aNode()
    const other = await connected(await again.token())
    await revokeNodeForOrg(again.orgId, again.stub.nodeId, again.adminId)
    await tickConn(other)
    expect(other.closed[0]?.code).toBe(CLOSE.revoked)
    await handleUplinkClose(other)
  })

  it('a hello from a revoked node is closed 4403, not retried as unauthenticated', async () => {
    const { stub, orgId, adminId, token } = await aNode()
    const t = await token()
    await revokeNodeForOrg(orgId, stub.nodeId, adminId)
    const ws = await connected(t)
    expect(ws.closed[0]?.code).toBe(CLOSE.revoked)
    await handleUplinkClose(ws)
  })

  it('a socket silent for 75 s is closed 4408', async () => {
    const { token } = await aNode()
    const ws = await connected(await token())
    await tickConn(ws, Date.now() + DEAD_AFTER_MS + 1000)
    expect(ws.closed[0]?.code).toBe(CLOSE.timeout)
    await handleUplinkClose(ws)
  })
})

describe('over a real socket', () => {
  it('a master connects to the mounted route, is welcomed, and is refused without a hello', async () => {
    const { token } = await aNode()
    // Mounted as unified.ts mounts it: beside the whole API, whose /api tree must not swallow it.
    const app = new Elysia().use(createApiApp())
    setupUplinkWS(app)
    app.listen({ hostname: '127.0.0.1', port: 0 })
    const port = (app.server as any).port
    try {
      const frames: any[] = []
      const ws = new WebSocket(`ws://127.0.0.1:${port}${UPLINK_PATH}?ch=interactive`)
      ws.onmessage = e => frames.push(JSON.parse(String(e.data)))
      await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error('no socket')) })
      ws.send(hello(await token()))
      for (let i = 0; i < 50 && !frames.some(f => f.t === 'welcome'); i++) await Bun.sleep(20)
      expect(frames.find(f => f.t === 'welcome')?.orgs?.length).toBe(1)
      ws.send(JSON.stringify({ t: 'ping' }))
      for (let i = 0; i < 50 && !frames.some(f => f.t === 'pong'); i++) await Bun.sleep(20)
      expect(frames.some(f => f.t === 'pong')).toBe(true)
      ws.close()

      const anon = new WebSocket(`ws://127.0.0.1:${port}${UPLINK_PATH}?ch=interactive`)
      const code = await new Promise<number>(ok => {
        anon.onopen = () => anon.send(JSON.stringify({ t: 'ping' }))
        anon.onclose = e => ok(e.code)
      })
      expect(code).toBe(CLOSE.unauthenticated)
    } finally {
      app.stop(true)
    }
  })
})

describe('control (P2-3a)', () => {
  it('health is kept, sanitised, at most once per 20 s, from the interactive socket that holds its place', async () => {
    const { stub, token } = await aNode()
    const ws = await connected(await token())
    const frame = {
      t: 'health', versions: { app: '0.1.0', protocol: 1 }, uptimeSecs: 12, disk: { freeBytes: 5e10 },
      children: Array.from({ length: 12 }, (_, i) => ({ name: `child-${i}-${'x'.repeat(50)}`, state: 'running', failures: -3 })),
      api: { ok: true, posOpen: 1, fiscalInFlight: 0, clockTrusted: 'yes' }, extra: { anything: 'dropped' },
    }
    await handleUplinkMessage(ws, JSON.stringify(frame))
    const h: any = (await ServerNode.findById(stub.nodeId).lean() as any).health
    expect(h.uptimeSecs).toBe(12)
    expect(h.children.length).toBe(8)
    expect(h.children[0].name.length).toBe(20)
    expect(h.children[0].failures).toBe(0)
    expect(h.api).toEqual({ ok: true, posOpen: 1, fiscalInFlight: 0, clockTrusted: undefined })
    expect(h.extra).toBeUndefined()
    // A second frame inside 20 s is dropped.
    await handleUplinkMessage(ws, JSON.stringify({ ...frame, uptimeSecs: 99 }))
    expect(((await ServerNode.findById(stub.nodeId).lean() as any).health).uptimeSecs).toBe(12)
    // Never from the bulk socket, nor from a refused knock, nor from the clone it proves.
    const bulk = await connected(await token(), { ch: 'bulk' })
    await handleUplinkMessage(bulk, JSON.stringify({ ...frame, uptimeSecs: 77 }))
    const knock = await connected(await token(), { bootNonce: 'boot-dddddddd' })
    expectContested(knock)
    await handleUplinkMessage(knock, JSON.stringify({ ...frame, uptimeSecs: 55 }))
    await NodePresence.updateOne({ nodeId: stub.nodeId, channel: 'interactive' }, { $set: { 'contest.at': new Date(Date.now() - CONTEST_GRACE_MS - 1000) } })
    await handleUplinkMessage(ws, JSON.stringify({ t: 'ping' }))
    const clone = await connected(await token(), { bootNonce: 'boot-dddddddd' })
    expect(clone.has('clone-alarm')).toBe(true)
    await handleUplinkMessage(clone, JSON.stringify({ ...frame, uptimeSecs: 66 }))
    expect(((await ServerNode.findById(stub.nodeId).lean() as any).health).uptimeSecs).toBe(12)
    for (const s of [ws, bulk, knock, clone]) await handleUplinkClose(s)
  })

  it('a master older than the minimum, or naming no version, is told master_outdated and trusted for nothing', async () => {
    const { token } = await aNode()
    const was = config.node.minMasterVersion
    ;(config.node as any).minMasterVersion = '0.2.0'
    try {
      const old = await connected(await token())
      expect(old.last('welcome').outdated).toBe(true)
      expect(old.last('master_outdated').minMasterVersion).toBe('0.2.0')
      expect(isTrusted(old)).toBe(false)
      expect(old.closed.length).toBe(0)
      await handleUplinkClose(old)
      const nameless = await connected(await token(), { versions: undefined, bootNonce: 'boot-eeeeeeee' })
      expect(nameless.has('master_outdated')).toBe(true)
      await handleUplinkClose(nameless)
      const current = await connected(await token(), { versions: { app: '0.2.1', protocol: 1 }, bootNonce: 'boot-ffffffff' })
      expect([current.has('master_outdated'), isTrusted(current)]).toEqual([false, true])
      await handleUplinkClose(current)
    } finally {
      ;(config.node as any).minMasterVersion = was
    }
  })

  it('the Servers list says which channels are connected, and the last health', async () => {
    const { stub, orgId, token } = await aNode()
    const admin = await createTestUser(orgId, { role: 'admin' } as any)
    const app = createApiApp()
    const jwt = (await import('@elysiajs/jwt')).default
    const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
    const bearer = await signer.sign({ id: String(admin._id), email: (admin as any).email, username: (admin as any).username, role: 'admin', orgId, permissions: [] })
    const ws = await connected(await token())
    await handleUplinkMessage(ws, JSON.stringify({ t: 'health', versions: { app: '0.1.0' }, uptimeSecs: 3, api: { ok: true } }))
    const list = await (await app.handle(new Request(`http://localhost/api/org/${orgId}/nodes`, { headers: { authorization: `Bearer ${bearer}` } }))).json()
    const row = list.nodes.find((n: any) => n.id === stub.nodeId)
    expect(row.connected).toEqual({ interactive: true, bulk: false })
    expect(row.health).toMatchObject({ appVersion: '0.1.0', uptimeSecs: 3, apiOk: true })
    expect(row.cloneAlarm).toBe(false)
    await handleUplinkClose(ws)
  })

  it('an update kept out by open tills reaches the Servers list, sanitised, with its alarm (FR-20.20)', async () => {
    const { stub, orgId, token } = await aNode()
    const admin = await createTestUser(orgId, { role: 'admin' } as any)
    const app = createApiApp()
    const jwt = (await import('@elysiajs/jwt')).default
    const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
    const bearer = await signer.sign({ id: String(admin._id), email: (admin as any).email, username: (admin as any).username, role: 'admin', orgId, permissions: [] })
    const ws = await connected(await token())
    await handleUplinkMessage(ws, JSON.stringify({
      t: 'health', versions: { app: '0.1.0' }, uptimeSecs: 3, api: { ok: true },
      update: { state: 'deferred', running: '0.1.0', available: '0.2.0', reason: `2 POS session(s) open${'!'.repeat(400)}`, blockedWindows: 7, alarm: true, extra: 'dropped' },
    }))
    const h: any = (await ServerNode.findById(stub.nodeId).lean() as any).health
    expect(h.update.reason.length).toBe(160)
    expect(h.update.extra).toBeUndefined()
    const list = await (await app.handle(new Request(`http://localhost/api/org/${orgId}/nodes`, { headers: { authorization: `Bearer ${bearer}` } }))).json()
    const row = list.nodes.find((n: any) => n.id === stub.nodeId)
    expect(row.health.update).toMatchObject({ state: 'deferred', available: '0.2.0', blockedWindows: 7, alarm: true })
    expect(row.health.update.reason.startsWith('2 POS session(s) open')).toBe(true)
    await handleUplinkClose(ws)

    // A state it does not know, or a "version" that is free text, is not kept.
    const { stub: other, token: token2 } = await aNode()
    const ws2 = await connected(await token2())
    await handleUplinkMessage(ws2, JSON.stringify({ t: 'health', versions: { app: '0.1.0' }, update: { state: 'pwned', available: '0.2.0' } }))
    expect(((await ServerNode.findById(other.nodeId).lean() as any).health).update).toBeUndefined()
    await handleUplinkClose(ws2)
    const { stub: third, token: token3 } = await aNode()
    const ws3 = await connected(await token3())
    await handleUplinkMessage(ws3, JSON.stringify({ t: 'health', versions: { app: '0.1.0' }, update: { state: 'deferred', available: '<script>' } }))
    expect(((await ServerNode.findById(third.nodeId).lean() as any).health).update).toEqual({ state: 'deferred' })
    await handleUplinkClose(ws3)
  })

  it('a failing update reaches the Servers list with its error and its next try (#952)', async () => {
    const { stub, orgId, token } = await aNode()
    const admin = await createTestUser(orgId, { role: 'admin' } as any)
    const app = createApiApp()
    const jwt = (await import('@elysiajs/jwt')).default
    const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
    const bearer = await signer.sign({ id: String(admin._id), email: (admin as any).email, username: (admin as any).username, role: 'admin', orgId, permissions: [] })
    const ws = await connected(await token())
    const failedAt = new Date(Date.now() - 600_000).toISOString()
    const nextTryAt = new Date(Date.now() + 3_000_000).toISOString()
    await handleUplinkMessage(ws, JSON.stringify({
      t: 'health', versions: { app: '0.1.912' }, uptimeSecs: 3, api: { ok: true },
      update: { state: 'failing', running: '0.1.912', available: '0.1.913', error: 'no update was installed: global answered 401 Unauthorized', failedAt, nextTryAt, reason: null, blockedWindows: 0, alarm: false },
    }))
    const list = await (await app.handle(new Request(`http://localhost/api/org/${orgId}/nodes`, { headers: { authorization: `Bearer ${bearer}` } }))).json()
    const row = list.nodes.find((n: any) => n.id === stub.nodeId)
    expect(row.health.update).toMatchObject({ state: 'failing', available: '0.1.913', error: 'no update was installed: global answered 401 Unauthorized', failedAt, nextTryAt })
    await handleUplinkClose(ws)
  })

  it('the sys-admin Nodes API: every master across orgs, for the allow-list alone; 404 on a master', async () => {
    const a = await aNode()
    const b = await aNode()
    const app = createApiApp()
    const jwt = (await import('@elysiajs/jwt')).default
    const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
    const orgAdmin = await createTestUser(a.orgId, { role: 'admin', email: 'owner@a.test' } as any)
    const sign = (u: any, orgId: string) => signer.sign({ id: String(u._id), email: u.email, username: u.username, role: u.role, orgId, permissions: [] })
    const call = async (token?: string) => {
      const r = await app.handle(new Request('http://localhost/api/admin/nodes', { headers: token ? { authorization: `Bearer ${token}` } : {} }))
      return { status: r.status, body: await r.json().catch(() => null) as any }
    }
    const was = config.backup.sysAdmins
    try {
      expect((await call()).status).toBe(401)
      ;(config.backup as any).sysAdmins = []
      expect((await call(await sign(orgAdmin, a.orgId))).status).toBe(403)
      ;(config.backup as any).sysAdmins = ['owner@a.test']
      const ok = await call(await sign(orgAdmin, a.orgId))
      expect(ok.status).toBe(200)
      expect(ok.body.nodes.map((n: any) => n.id).sort()).toEqual([a.stub.nodeId, b.stub.nodeId].sort())
      expect(ok.body.nodes.find((n: any) => n.id === b.stub.nodeId).orgs[0].id).toBe(b.orgId)
      expect(Object.keys(ok.body.nodes[0])).not.toContain('publicKey')
      // FR-20.99/101 (P3-8): each with its alarms, read off its last health frame.
      expect(ok.body.nodes.every((n: any) => Array.isArray(n.alarms))).toBe(true)
      await ServerNode.updateOne({ _id: b.stub.nodeId }, { $set: { health: { at: new Date(), disk: { freeBytes: 5, totalBytes: 100 }, api: { fenced: 1 } } } })
      const alarmed = (await call(await sign(orgAdmin, a.orgId))).body.nodes.find((n: any) => n.id === b.stub.nodeId)
      expect(alarmed.alarms.map((x: any) => x.kind).sort()).toEqual(['disk_low', 'fenced'])
      expect(alarmed.health.diskTotalBytes).toBe(100)
      // #1262: the pages a master sent for an org it is not registered for, counted on its own row, with the last one.
      expect(ok.body.nodes.every((n: any) => n.pagesRefused === null)).toBe(true)
      const at = new Date('2026-12-16T00:00:00Z')
      await ServerNode.updateOne({ _id: a.stub.nodeId }, { $set: { pagesRefused: { count: 3, last: { reason: 'not_registered', at, detail: 'the node is not registered for this org' } } } })
      const refused = (await call(await sign(orgAdmin, a.orgId))).body.nodes
      expect(refused.find((n: any) => n.id === a.stub.nodeId).pagesRefused).toEqual({ count: 3, last: { reason: 'not_registered', at: at.toISOString(), detail: 'the node is not registered for this org' } })
      expect(refused.find((n: any) => n.id === b.stub.nodeId).pagesRefused).toBeNull()
      ;(config.node as any).role = 'master'
      expect((await call(await sign(orgAdmin, a.orgId))).status).toBe(404)
    } finally {
      ;(config.backup as any).sysAdmins = was
    }
  })
})

describe('a health frame that says whether the oplog keeps thirty days (FR-20.15)', () => {
  it('is taken by this receiver with its new field, and one without it from an older master still is', async () => {
    const frame = {
      t: 'health', versions: { app: '0.1.15', protocol: 1 }, uptimeSecs: 12, children: [{ name: 'mongod', state: 'running', failures: 0 }],
      disk: { freeBytes: 5 * 2 ** 30, totalBytes: 100 * 2 ** 30 }, oplogWindowSecs: 3 * 86_400, api: { ok: true },
    }
    const stored = async (extra: Record<string, unknown>) => {
      const { stub, token } = await aNode()
      const ws = await connected(await token())
      await handleUplinkMessage(ws, JSON.stringify({ ...frame, ...extra }))
      await handleUplinkClose(ws)
      return (await ServerNode.findById(stub.nodeId).lean() as any)
    }
    const newer = await stored({ oplogRetention: { kept: false, reason: 'disk_low', hours: 0, freeBytes: 5 * 2 ** 30, floorBytes: 10 * 2 ** 30 } })
    const older = await stored({})
    expect(newer.health.uptimeSecs).toBe(12)
    expect(older.health.uptimeSecs).toBe(12)
    // Kept alike: the receiver keeps the fields it knows, and the new one is not among them.
    expect({ ...newer.health, at: null }).toEqual({ ...older.health, at: null })
    expect(newer.health.oplogRetention).toBeUndefined()
    // The alarm under seven days reads the window as before, from both.
    for (const node of [newer, older]) {
      expect(nodeAlarms({ node, connected: { interactive: true }, mirrors: [], now: new Date() }).map(a => a.kind)).toContain('oplog_short')
    }
  })
})

describe('#1445: the admins of the orgs homed on a server, from its health frame', () => {
  const identity = async (email: string) => String((await Identity.create({ email, firstName: 'Ann', lastName: 'Admin' }))._id)
  /**
   * A person of `orgId` as global knows them (mend 1: only the org's own people are kept): global's own `User` row of
   * the org names the identity, as the move's copy does. Made before the org is homed on its server.
   */
  const member = async (orgId: unknown, email: string) => {
    const id = await identity(email)
    const u = await createTestUser(orgId as any, { role: 'admin', email } as any)
    await User.updateOne({ _id: u._id }, { $set: { identityId: id } })
    return id
  }
  const OTHER_ORG = 'cccccccccccccccccccccccc'

  it('kept on the org\'s LicenceGrace row: only for an org homed on the node and on its list, only ids of existing identities, nothing else', async () => {
    const { stub, orgId, token } = await aNode()
    // A second org on the node's list whose home is global (never moved, or moved back): nothing is kept for it.
    const away = await createTestOrg()
    await ServerNode.updateOne({ _id: stub.nodeId }, { $push: { orgIds: away._id } })
    const ann = await member(orgId, 'ann@shop.test')
    const bob = await member(orgId, 'bob@shop.test')
    await OrgHome.create({ orgId, home: stub.nodeId, epoch: 1, state: 'active' } as any)
    await OrgHome.create({ orgId: away._id, home: 'global', epoch: 2, state: 'active' } as any)
    const ws = await connected(await token())
    const frame = {
      t: 'health', versions: { app: '0.1.18', protocol: 1 }, uptimeSecs: 30,
      orgAdmins: [
        {
          orgId,
          // An id of no identity, an address, a person's record: none is kept.
          identityIds: [ann, bob, 'dddddddddddddddddddddddd', 'owner@shop.test', { id: ann, email: 'ann@shop.test' }],
          name: 'Laden GmbH', locale: 'de', timezone: 'Europe/Berlin',
          emails: ['ann@shop.test'], people: [{ firstName: 'Ann' }],
        },
        { orgId: String(away._id), identityIds: [ann] },
        // Not on the node's list at all.
        { orgId: OTHER_ORG, identityIds: [ann] },
      ],
    }
    await handleUplinkMessage(ws, JSON.stringify(frame))
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.fromHome.nodeId).toBe(stub.nodeId)
    expect(row.fromHome.identityIds.map(String).sort()).toEqual([ann, bob].sort())
    expect({ name: row.fromHome.name, locale: row.fromHome.locale, timezone: row.fromHome.timezone }).toEqual({ name: 'Laden GmbH', locale: 'de', timezone: 'Europe/Berlin' })
    expect(Math.abs(Date.now() - new Date(row.fromHome.at).getTime())).toBeLessThan(60_000)
    expect(Object.keys(row.fromHome).sort()).toEqual(['at', 'identityIds', 'locale', 'name', 'nodeId', 'timezone'])
    expect(JSON.stringify(row)).not.toContain('@')
    expect(await LicenceGrace.exists({ _id: away._id })).toBeNull()
    expect(await LicenceGrace.countDocuments({})).toBe(1)
    // Never in the node's health.
    const health: any = (await ServerNode.findById(stub.nodeId).lean() as any).health
    expect(health.uptimeSecs).toBe(30)
    expect(health.orgAdmins).toBeUndefined()
    await handleUplinkClose(ws)
  })

  it('a frame without the field (a server before #1445, or its API did not answer) keeps the last list; a new one replaces it', async () => {
    const { stub, orgId, token } = await aNode()
    const ann = await member(orgId, 'ann@shop.test')
    const bob = await member(orgId, 'bob@shop.test')
    await OrgHome.create({ orgId, home: stub.nodeId, epoch: 1, state: 'active' } as any)
    const ws = await connected(await token())
    await handleUplinkMessage(ws, JSON.stringify({ t: 'health', uptimeSecs: 1, orgAdmins: [{ orgId, identityIds: [ann] }] }))
    const first: any = await LicenceGrace.findById(orgId).lean()
    expect(first.fromHome.identityIds.map(String)).toEqual([ann])
    // One health frame per 20 s is kept: each next one comes as the next minute's would.
    const realNow = Date.now
    const minuteLater = async (n: number, f: unknown) => {
      Date.now = () => realNow() + n * (HEALTH_EVERY_MS + 1)
      try { await handleUplinkMessage(ws, JSON.stringify(f)) } finally { Date.now = realNow }
    }
    await minuteLater(1, { t: 'health', uptimeSecs: 61 })
    expect(((await ServerNode.findById(stub.nodeId).lean() as any).health).uptimeSecs).toBe(61)
    const kept: any = await LicenceGrace.findById(orgId).lean()
    expect(kept.fromHome.identityIds.map(String)).toEqual([ann])
    expect(new Date(kept.fromHome.at).getTime()).toBe(new Date(first.fromHome.at).getTime())
    // An admin gone and another made: the list the server sends replaces the old one whole.
    await minuteLater(2, { t: 'health', uptimeSecs: 121, orgAdmins: [{ orgId, identityIds: [bob] }] })
    expect(((await LicenceGrace.findById(orgId).lean()) as any).fromHome.identityIds.map(String)).toEqual([bob])
    await handleUplinkClose(ws)
  })

  it('mend 1: an org homed on the node but not on its list is dropped (its home record alone is not enough)', async () => {
    const { stub, orgId, token } = await aNode()
    // `stray` names this node as its home, but the node is not registered for it (never enrolled for it, or removed).
    const stray = await createTestOrg()
    const ann = await member(orgId, 'ann@shop.test')
    const eve = await member(stray._id, 'eve@stray.test')
    await OrgHome.create({ orgId, home: stub.nodeId, epoch: 1, state: 'active' } as any)
    await OrgHome.create({ orgId: stray._id, home: stub.nodeId, epoch: 1, state: 'active' } as any)
    const ws = await connected(await token())
    await handleUplinkMessage(ws, JSON.stringify({
      t: 'health', uptimeSecs: 5,
      orgAdmins: [{ orgId: String(stray._id), identityIds: [eve], name: 'Stray', locale: 'de' }, { orgId, identityIds: [ann] }],
    }))
    // The frame was read (its listed org kept), and the stray org's entry dropped whole.
    expect(((await LicenceGrace.findById(orgId).lean()) as any).fromHome.identityIds.map(String)).toEqual([ann])
    expect(await LicenceGrace.exists({ _id: stray._id })).toBeNull()
    await handleUplinkClose(ws)
  })

  it('mend 1: a revoked node keeps nothing, though it is still the org\'s home and lists it', async () => {
    const { stub, orgId } = await aNode()
    const ann = await member(orgId, 'ann@shop.test')
    await OrgHome.create({ orgId, home: stub.nodeId, epoch: 1, state: 'active' } as any)
    await ServerNode.updateOne({ _id: stub.nodeId }, { $set: { status: 'revoked', revokedAt: new Date() } })
    expect(await recordHomeFacts(stub.nodeId, [{ orgId, identityIds: [ann], name: 'Shop' }])).toBe(0)
    expect(await LicenceGrace.countDocuments({})).toBe(0)
  })

  it('a cloud before #1445 reads the frame as before: its health keeps the same fields with the list or without it', () => {
    const at = new Date('2026-12-21T10:00:00Z')
    const frame = { t: 'health', versions: { app: '0.1.18', protocol: 1 }, uptimeSecs: 9, api: { ok: true, posOpen: 0 } }
    const withList = { ...frame, orgAdmins: [{ orgId: OTHER_ORG, identityIds: ['dddddddddddddddddddddddd'], name: 'Shop' }] }
    expect(sanitizeHealth(withList, at)).toEqual(sanitizeHealth(frame, at))
  })
})

