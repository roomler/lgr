import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Desktop, FiscalPresence, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestWarehouse, createTestFiscalDevice, createTestPOSSession } from '../helpers/factories'
import { beatenAgo } from '../helpers/wall-clock'
import { makeDesktopStub, enrollBody } from '../helpers/desktop-stub'
import { createApiApp } from '../../../api/src/api.js'
import { fiscalHopController, receiptOpenOn } from '../../../api/src/lib/till-receipts.js'
import { handleDesktopClose, handleDesktopMessage, handleDesktopOpen } from '../../../api/src/websocket/desktop.js'
import { enrollDesktop, issueDesktopToken, mintEnrollmentCode, rotateDesktopKey, signDesktopToken } from 'services/biz/desktop/desktop.service'
import {
  CLOCK_SET_BACK_MS, CLOCK_STEP_MS, FOLDED_LOAD, MAX_IN_HAND, MAX_WORDS, UNHEARD_LISTED_AFTER_MS, WORD_LIFE_MS, boundWords, clockStepped,
  hubAnswering, setHubAnsweringSince, setMonotonicClock, tillSells,
} from 'services/biz/desktop/till-sells.service'
import { getPrinter, registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { noteReceiptCommand, receiptAfter, receiptLeft } from 'fiscal/receipt-left'
import { POD_ID } from 'services/biz/fiscal-presence.service'
import { EXACT_WRITES, accessRuleFor } from 'config/access'
import { setFiscalForwarding } from 'fiscal/fiscal-route'
import { deviceTurn } from 'fiscal/device-turn'

/**
 * #1286, "The server knows which till sells", on a fake clock (`setSystemTime`): the page's word and its access rule,
 * the word at the page's load, its 90 seconds, the answer from the word and the drivers' open receipts (asked of the
 * process that holds the device), a till counted as selling from the hub's first answer after its start and from its
 * shell's reconnect until its page's first word since, a page from before this block, a page of another build, the
 * window as a shell says it, and row 93: an older word acknowledged and not acted on, and the 30 second rule for a
 * till's clock set back.
 *
 * The shell's presence socket runs through its real handlers with a stand-in socket. The "other process" that holds
 * a device is a second app with the holder's route, reached through a stand-in forward, as `fiscal-route.flow` does.
 *
 * ⚠ No `.rejects` / `.resolves` (CLAUDE.md).
 */

let app: any
// ⚠ The clock only goes forward, from test to test: a cache read under a later moment would stay fresh for good.
let T0 = Date.now()
let clock = T0
/** Move the fake clock. The connection stays up through it: its silence is counted on the steady clock (#1628). */
async function at(ms: number) {
  clock = T0 + ms
  setSystemTime(new Date(clock))
  // The printer's bridge beats on, as a live one does, by the database's clock, which is never the fake one (#1630): a device is routed to only while its presence is live.
  await FiscalPresence.updateMany({}, { $currentDate: { heartbeatAt: true } })
}
const SERVED = 'build-new'

// The second process: only the holder's side of the question, as every pod serves it.
const podB = new Elysia({ prefix: '/api' }).use(fiscalHopController)
const forwarded: string[] = []
let podBReachable = true
/**
 * Pod B holds the device's bridge (it answers `here: true`), and is in the middle of a document on it, for the hop
 * alone: this process's own count says nothing of either.
 */
let podBHolds = false
let podBPrinting = false

// The fake clock is the monotonic one too: a move of it is time passing, never a step of the server's clock, unless
// a test says so (`mono`).
let monoBehind = 0
beforeAll(async () => {
  setMonotonicClock(() => Date.now() - monoBehind)
  await setupTestDB()
  app = new Elysia().onRequest(({ set }) => { set.headers['x-lgr-build'] = SERVED }).use(createApiApp())
  setFiscalForwarding({
    async forward(_to, request) {
      const path = new URL(request.url).pathname
      forwarded.push(path)
      if (!podBReachable) return null
      const deviceId = decodeURIComponent(path.split('/').pop()!)
      if (podBHolds) registerPrinter(deviceId, {} as any)
      // ⚠ The document's end is made before its turn starts, and ended in `finally` whether or not the turn has run it by
      // then. A turn starts its work only after the device's opener (#1349: the owed-Z read, a query), so a `release`
      // assigned inside the work was still unset when the hop had answered: never called, the turn never ended, and the
      // test hung for its 120 s.
      let release!: () => void
      const ended = new Promise<void>(r => { release = r })
      const printing = podBPrinting ? deviceTurn(deviceId, () => ended) : null
      try {
        return await podB.handle(new Request(`http://pod-b${path}`, { headers: { 'x-test-hop': '1' } }))
      } finally {
        release()
        await printing
        if (podBHolds) unregisterPrinter(deviceId)
      }
    },
    isHop: request => request.headers.get('x-test-hop') === '1',
    clientIp: () => null,
    self: () => 'http://pod-a:4001',
  })
}, 60_000)
afterAll(async () => {
  setMonotonicClock(null)
  setFiscalForwarding(null)
  setSystemTime()
  await teardownTestDB()
}, 60_000)
afterEach(async () => {
  // The clock stays where the test left it (see `T0`).
  forwarded.splice(0)
  podBReachable = true
  podBHolds = false
  podBPrinting = false
  monoBehind = 0
  await clearCollections()
}, 30_000)

const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt

async function world() {
  T0 = Math.max(Date.now(), clock) + 10 * 60_000
  await at(0)
  // The hub has been up a while: its start is not what holds a till here, unless a test says so.
  setHubAnsweringSince(T0 - 10 * 60_000)
  const org = await createTestOrg()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const seller = await createTestUser(org._id, { role: 'sales', email: `sales-${orgId}@t.test` } as any)
  const hr = await createTestUser(org._id, { role: 'member', email: `member-${orgId}@t.test` } as any)
  const sign = (u: any) => signer.sign({ id: String(u._id), orgId, email: u.email, username: u.username, firstName: 'T', lastName: 'S' })
  const wh = await createTestWarehouse(org._id)
  const device = await createTestFiscalDevice(org._id, wh._id, { connectionType: 'desktop', status: 'online' } as any)
  const deviceId = String(device._id)

  const enrol = async (name: string) => {
    const code = await mintEnrollmentCode(orgId, String(admin._id), 'https://lgr.example')
    const stub = makeDesktopStub()
    const enrolled = await enrollDesktop({ ...enrollBody(stub, { appVersion: '0.2.0', name }), code: code.code } as any)
    const aud = 'http://localhost/api/desktop/v1/token'
    const { token } = await issueDesktopToken(stub.assertion({ sub: enrolled.desktopId, audience: aud }), aud)
    return { desktopId: String(enrolled.desktopId), token }
  }
  const tillA = await enrol('TILL-A')
  const tillB = await enrol('TILL-B')
  // Till A carries the warehouse's printer; till B has none of its own.
  await Desktop.updateOne({ _id: tillA.desktopId }, { $set: { fiscalDeviceIds: [device._id] } })
  // This process holds the printer's bridge, as its live presence row says.
  await FiscalPresence.create({
    orgId: org._id, deviceNumber: device.deviceNumber, deviceId: device._id, kind: 'desktop', label: 'TILL-A',
    podId: POD_ID, podAddr: 'http://pod-a:4001', connId: 'c-a', connectedAt: new Date(clock), heartbeatAt: new Date(clock),
  } as any)
  await beatenAgo({ deviceId: device._id }, 0)
  const session = await createTestPOSSession(org._id, wh._id, seller._id, { status: 'open' } as any)
  return {
    org, orgId, wh, device, deviceId, tillA, tillB, session: String(session._id),
    adminToken: await sign(admin), sellerToken: await sign(seller), hrToken: await sign(hr),
  }
}

/** The shell's presence socket, through the real handlers. */
async function connect(token: string) {
  const ws = { raw: { id: Math.random() }, sent: [] as any[], send(s: string) { this.sent.push(JSON.parse(s)) }, close() {} }
  handleDesktopOpen(ws)
  await handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:auth', token }))
  return {
    ws,
    heartbeat: (extra: Record<string, unknown> = {}) => handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:heartbeat', clientTime: new Date(clock).toISOString(), ...extra })),
    close: () => handleDesktopClose(ws),
  }
}

let loads = 0
/** A page's load: its id, and its word, said with a user's session and, behind a shop's server, the till's token. */
function page(build = SERVED, loadedAtMs = clock) {
  const load = `load-${++loads}-${Math.random().toString(36).slice(2, 10)}`
  const loadedAt = new Date(loadedAtMs).toISOString()
  let seq = 0
  return {
    load,
    word:(state: 'idle' | 'sale' | 'storno', more: Record<string, unknown> = {}, s?: number) =>
      ({ load, seq: s ?? ++seq, state, build, loadedAt, ...more }),
  }
}

async function sayWord(orgId: string, userToken: string, body: Record<string, unknown>, tillToken?: string) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/trade/pos/till-word`, {
    method: 'POST',
    headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json', ...(tillToken ? { 'x-lgr-desktop-token': tillToken } : {}) },
    body: JSON.stringify(body),
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}

/** A page in a till's window with no one signed in (the PIN pad): its idle word, by the till's credential alone. */
async function sayWindowWord(body: Record<string, unknown>, tillToken?: string) {
  const res = await app.handle(new Request('http://localhost/api/till-word', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(tillToken ? { 'x-lgr-desktop-token': tillToken } : {}) },
    body: JSON.stringify(body),
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any, retryAfter: res.headers.get('retry-after') }
}

/**
 * This process as a master that is the org's home, written here long since: the org's tills hold by nothing of their
 * home. Returns the way back.
 */
async function homedOnThisMaster(orgId: unknown): Promise<() => Promise<void>> {
  const saved = { role: config.node.role, id: config.node.id }
  config.node.role = 'master'
  config.node.id = 'node-this-master'
  await OrgHome.collection.insertOne({ orgId, home: 'node-this-master', epoch: 1, state: 'active', since: new Date(clock - 60 * 60_000) } as any)
  forgetAllHomes()
  return async () => {
    config.node.role = saved.role
    config.node.id = saved.id
    await OrgHome.collection.deleteMany({ orgId })
    forgetAllHomes()
  }
}

const answer = (orgId: string, desktopId: string) => tillSells(orgId, desktopId, { receiptOpen: receiptOpenOn, servedBuild: SERVED, cloud: false })

describe('the page\'s word and its access rule', () => {
  it('has its own rule: whoever sells or reverses a sale', () => {
    const rule = EXACT_WRITES.get('POST trade/pos/till-word') as any
    expect(accessRuleFor('POST', 'trade/pos/till-word')).toBe(rule)
    expect(rule?.anyOf).toEqual(['till.sell', 'sales-docs.edit'])
  })

  it('is taken from a seller, refused to a role that neither sells nor reverses, and refused to nobody', async () => {
    const w = await world()
    const p = page()
    expect((await sayWord(w.orgId, w.sellerToken, p.word('idle'), w.tillA.token)).status).toBe(200)
    expect((await sayWord(w.orgId, w.hrToken, p.word('idle'), w.tillA.token)).status).toBe(403)
    const anon = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/trade/pos/till-word`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p.word('idle')),
    }))
    expect(anon.status).toBe(401)
  })
})

describe('the word at the page\'s load, and its 90 seconds', () => {
  it('an idle page of this block has spoken at its load: its till reads as free, and is never held as a page from before', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000) // past the shell's reconnect
    await shell.heartbeat()
    // Before its page speaks, its window is open with no word since: a page from before this block.
    let a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a.why).toEqual(['page_unheard'])
    expect(a.waitingForReload).toBe('unheard')

    const p = page()
    const said = await sayWord(w.orgId, w.sellerToken, p.word('idle'), w.tillA.token)
    expect(said.body).toMatchObject({ ok: true, taken: true, till: true, holdsMs: WORD_LIFE_MS })
    a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a).toMatchObject({ sells: false, why: [], waitingForReload: null, page: { build: SERVED } })
    expect(a.window).toMatchObject({ open: true, from: 'connection' })

    // Its idle word runs out after 90 s, and the till still reads as free: it spoke since its window opened.
    await at(3 * WORD_LIFE_MS)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('a sale in hand holds its till for 90 seconds at a time, and "done" frees it', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    await sayWord(w.orgId, w.sellerToken, p.word('idle'), w.tillA.token)
    await sayWord(w.orgId, w.sellerToken, p.word('sale', { sessionId: w.session }), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])

    await at(WORD_LIFE_MS + 1_000 + WORD_LIFE_MS - 1_000)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    // A page that died says nothing more: after 90 s its word holds no more.
    await at(WORD_LIFE_MS + 1_000 + WORD_LIFE_MS + 1)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)

    await sayWord(w.orgId, w.sellerToken, p.word('sale', { sessionId: w.session }), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(true)
    await sayWord(w.orgId, w.sellerToken, p.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('a sale names its device: the till that carries it sells while another till rings the sale up on it', async () => {
    const w = await world()
    const a = await connect(w.tillA.token)
    const b = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await b.heartbeat()
    const pa = page()
    const pb = page()
    await sayWord(w.orgId, w.sellerToken, pa.word('idle'), w.tillA.token)
    await sayWord(w.orgId, w.sellerToken, pb.word('sale', { sessionId: w.session }), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!.why).toEqual(['sale_in_hand'])
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
  })

  it('a word with no till\'s token, naming a device, holds the till that carries it; a storno too', async () => {
    const w = await world()
    const a = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillA.token)
    const browser = page()
    const said = await sayWord(w.orgId, w.sellerToken, browser.word('storno', { sessionId: w.session }))
    expect(said.body).toMatchObject({ taken: true, till: false })
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['storno_in_hand'])
    // An idle word with neither a token nor a device names no till, and is only acknowledged.
    expect((await sayWord(w.orgId, w.sellerToken, page().word('idle'))).body).toMatchObject({ ok: true, taken: false, till: false })
    // The browser's "done" ends its own storno at once, where the hub keeps it.
    expect((await sayWord(w.orgId, w.sellerToken, browser.word('idle'))).body).toMatchObject({ ok: true, taken: true, till: false })
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })
})

describe('a till\'s window with no one signed in: the PIN pad, the journal, a start page', () => {
  it('its page says its idle word at its load by the till\'s credential alone, and its till reads as free', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, why: ['page_unheard'], waitingForReload: 'unheard' })
    // The PIN pad: no session, no user; the shell's proxy adds the till's credential to the request.
    const pinPad = page()
    const said = await sayWindowWord(pinPad.word('idle'), w.tillA.token)
    expect(said).toMatchObject({ status: 200, body: { ok: true, taken: true, till: true, holdsMs: WORD_LIFE_MS } })
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, why: [], waitingForReload: null, page: { build: SERVED } })
    // Its word was kept on its own till alone.
    expect(((await Desktop.findById(w.tillB.desktopId).lean()) as any).lastPresence?.words ?? []).toEqual([])
    // Signed in, the same load holds a sale with the person's session, and its "done" needs no one again.
    await sayWord(w.orgId, w.sellerToken, pinPad.word('sale', { sessionId: w.session }), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    expect((await sayWindowWord(pinPad.word('idle'), w.tillA.token)).body).toMatchObject({ taken: true, till: true })
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('a word without the till\'s credential is refused; with it a word holds its own till alone and ends its own load\'s word only', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    const shellB = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await shellB.heartbeat()
    const p = page()
    // No credential at all: no shell's proxy behind the page, which stops saying it. One that does not verify: a
    // refusal the page tries again (a key rotated).
    expect(await sayWindowWord(p.word('idle'))).toMatchObject({ status: 401, body: { code: 'till_required' } })
    expect(await sayWindowWord(p.word('idle'), 'not.a.token')).toMatchObject({ status: 401, body: { code: 'till_token_refused' } })
    // A load the hub names itself is no page's.
    expect((await sayWindowWord({ ...p.word('idle'), load: `${FOLDED_LOAD}-sale` }, w.tillA.token)).status).toBe(422)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['page_unheard'])
    // A sale in hand said by the till's credential holds that till, and names no device: till B's word, with the
    // session whose device till A carries, holds till B alone.
    const onB = page()
    expect((await sayWindowWord(onB.word('sale', { sessionId: w.session }), w.tillB.token)).body).toMatchObject({ taken: true, till: true })
    expect((await answer(w.orgId, w.tillB.desktopId))!.why).toEqual(['sale_in_hand'])
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['page_unheard'])
    await sayWindowWord(onB.word('idle'), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!.sells).toBe(false)
    // A sale in hand on another page's load is not ended by an idle word of this one.
    const seller = page()
    await sayWord(w.orgId, w.sellerToken, seller.word('sale', { sessionId: w.session }), w.tillA.token)
    await sayWindowWord(p.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    // A till removed from the org says no more.
    await Desktop.updateOne({ _id: w.tillA.desktopId }, { $set: { status: 'revoked' } })
    expect((await sayWindowWord(page().word('idle'), w.tillA.token)).status).toBe(401)
  })
})

describe('a word in hand on the till\'s own route too: a person\'s route that refuses or fails never frees the till', () => {
  it('a member who may not sell touches the cart, then a seller signs in by PIN: the till is held all along', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    await sayWindowWord(p.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    // The member's cart: the person's route refuses them, the till's route holds the till.
    expect((await sayWindowWord(p.word('sale', { sessionId: w.session }), w.tillA.token)).body).toMatchObject({ taken: true })
    expect((await sayWord(w.orgId, w.hrToken, p.word('sale', { sessionId: w.session }), w.tillA.token)).status).toBe(403)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    // 60 s on, the page has said it again on the till's route only: still held past the first word's 90 s.
    await at(WORD_LIFE_MS + 31_000)
    await shell.heartbeat()
    await sayWindowWord(p.word('sale', { sessionId: w.session }), w.tillA.token)
    await at(WORD_LIFE_MS + 61_000)
    await shell.heartbeat()
    await sayWindowWord(p.word('sale', { sessionId: w.session }), w.tillA.token)
    await at(2 * WORD_LIFE_MS + 5_000)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    // The seller signs in by PIN, the same load: their word names the device too.
    await sayWindowWord(p.word('sale', { sessionId: w.session }), w.tillA.token)
    expect((await sayWord(w.orgId, w.sellerToken, p.word('sale', { sessionId: w.session }), w.tillA.token)).body).toMatchObject({ taken: true, till: true })
    const kept: any = await Desktop.findById(w.tillA.desktopId).lean()
    expect(kept.lastPresence.words.find((x: any) => x.load === p.load)).toMatchObject({ state: 'sale', deviceIds: [w.deviceId] })
    // Rung up: its "done" on the till's route, then the person's.
    await sayWindowWord(p.word('idle'), w.tillA.token)
    await sayWord(w.orgId, w.sellerToken, p.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('the person\'s route failing for good while a cart is open (its session lapsed, its org moved): the till\'s route holds it', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    // A person's bearer that no longer signs in: refused for good.
    expect((await sayWord(w.orgId, 'not.a.bearer', p.word('sale', { sessionId: w.session }), w.tillA.token)).status).toBe(401)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['page_unheard'])
    // The page says it on the till's route too, every 10 s while the person's route fails: held for as long.
    for (let t = 0; t <= 3 * WORD_LIFE_MS; t += 10_000) {
      await at(WORD_LIFE_MS + 1_000 + t)
      await shell.heartbeat()
      expect((await sayWindowWord(p.word('sale', { sessionId: w.session }), w.tillA.token)).body).toMatchObject({ taken: true })
      expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    }
  })
})

describe('the answer from the drivers\' open receipts, asked of the process that holds the device', () => {
  it('a receipt open on a device this process holds', async () => {
    const w = await world()
    let release!: () => void
    let began!: () => void
    const started = new Promise<void>(r => { began = r })
    const printing = deviceTurn(w.deviceId, () => new Promise<void>(r => { release = r; began() }))
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['receipt_open'])
    // The turn's work begins only after its read of the rollout's record (`refusal`, #1287): a loaded runner answered
    // the question first, and `release` was not set yet.
    await started
    release()
    await printing
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    expect(forwarded).toEqual([])
  })

  it('two processes: a receipt open on a device the other holds is seen by a question asked of this one, by the holder\'s count alone', async () => {
    const w = await world()
    await FiscalPresence.updateMany({ orgId: w.org._id }, { $set: { podId: 'pod-b', podAddr: 'http://pod-b:4001' } })
    podBHolds = true
    // Pod B is in the middle of a document on the device; this process's own count says none is open.
    podBPrinting = true
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['receipt_open'])
    expect(forwarded).toEqual([`/api/fiscal-hop/receipt-open/${w.deviceId}`])
    podBPrinting = false
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    // The holder not answering is a receipt that may be open.
    podBReachable = false
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['receipt_unknown'])
  })

  it('a process that answers it does not hold the device (`here: false`) is not taken at its word: unknown, the till sells', async () => {
    const w = await world()
    // The presence row still names pod B, whose bridge has dropped (or moved on): it knows only its own commands.
    await FiscalPresence.updateMany({ orgId: w.org._id }, { $set: { podId: 'pod-b', podAddr: 'http://pod-b:4001' } })
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['receipt_unknown'])
    expect(forwarded).toEqual([`/api/fiscal-hop/receipt-open/${w.deviceId}`])
    // Held there again: its "none open" is the holder's.
    podBHolds = true
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('the holder\'s side answers a fiscal hop only', async () => {
    const w = await world()
    const res = await app.handle(new Request(`http://localhost/api/fiscal-hop/receipt-open/${w.deviceId}`))
    expect(res.status).toBe(404)
    const hop = await podB.handle(new Request(`http://pod-b/api/fiscal-hop/receipt-open/${w.deviceId}`, { headers: { 'x-test-hop': '1' } }))
    expect(await hop.json()).toEqual({ open: false, here: false })
  })
})

describe('row 40: the hub\'s start and a shell\'s reconnect', () => {
  it('from the hub\'s first answer after its start, a till whose window is open sells until its page\'s first word since: `hub_started` for 90 s, its page unheard after them', async () => {
    const w = await world()
    // Till B, which carries no device: a till that carries one holds the full 90 s (the fifth review's tests).
    const shell = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!.sells).toBe(false)

    // The hub comes back from an absence: every word ran out, no receipt is open. Its page has not spoken since the
    // hub's start either (a version from before may have served it meanwhile, its shell's presence never reaching it).
    await at(10 * 60_000)
    setHubAnsweringSince(null)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillB.desktopId))!.why).toEqual(['page_unheard', 'hub_started'])
    // The page's first word since then frees it.
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!.sells).toBe(false)

    // A page that says nothing: `hub_started` for 90 s, and its page unheard since the hub's start after them, listed
    // once one idle period of its word has passed.
    await at(20 * 60_000)
    setHubAnsweringSince(clock)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillB.desktopId))!).toMatchObject({ why: ['page_unheard', 'hub_started'], waitingForReload: null })
    await at(20 * 60_000 + WORD_LIFE_MS)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillB.desktopId))!).toMatchObject({ sells: true, why: ['page_unheard'], waitingForReload: 'unheard' })
  })

  it('the hub\'s start is its first answer, not the process\'s start', async () => {
    const w = await world()
    setHubAnsweringSince(null)
    await at(5 * 60_000) // migrations ran meanwhile; nothing has answered yet
    // In a timer of its own: a request's context (`request-context.ts`) stays with the async chain that handled it.
    const res: Response = await new Promise(resolve => setTimeout(() => resolve(app.handle(new Request('http://localhost/api/health'))), 0))
    expect(res.status).toBe(200)
    const shell = await connect(w.tillA.token)
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillA.token)
    await shell.heartbeat()
    await at(5 * 60_000 + WORD_LIFE_MS + 1)
    await shell.heartbeat()
    // The page spoke after the first answer: free. Had the start been the process's, its 90 s would have run out
    // before any page could speak.
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('from a shell\'s reconnect, its till sells until its page\'s first word since, 90 s at most', async () => {
    const w = await world()
    let shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)

    await at(5 * 60_000)
    await shell.close()
    shell = await connect(w.tillA.token)
    const a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a.why).toContain('shell_reconnected')
    expect(a.sells).toBe(true)
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('after a short reconnect of a shell that says nothing of its window, a page that spoke before is not taken for one from before', async () => {
    const w = await world()
    let shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    await sayWindowWord(p.word('idle'), w.tillA.token)
    // Its link drops and is back 9 s later: the window is the same, its page spoke in it.
    await at(WORD_LIFE_MS + 10_000)
    await shell.close()
    shell = await connect(w.tillA.token)
    let a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a).toMatchObject({ sells: true, why: ['shell_reconnected'], waitingForReload: null, window: { from: 'connection' } })
    // Its page's next word frees it.
    await sayWindowWord(p.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, waitingForReload: null })
    // Away longer than 90 s: a new window as far as the hub can tell, unheard until its page speaks, and listed once
    // one idle period of its word has passed without it.
    await shell.close()
    await at(WORD_LIFE_MS + 10_000 + 2 * WORD_LIFE_MS)
    shell = await connect(w.tillA.token)
    a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a.why).toEqual(['page_unheard', 'shell_reconnected'])
    expect(a.waitingForReload).toBeNull()
    await at(WORD_LIFE_MS + 10_000 + 2 * WORD_LIFE_MS + UNHEARD_LISTED_AFTER_MS)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, waitingForReload: 'unheard' })
  })
})

describe('a page from before this block, a page of another build, and the window as its shell says it', () => {
  it('a till whose page never spoke sells while its window is open, and is listed as waiting for a reload; closed, it is free', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await at(30 * 60_000)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, why: ['page_unheard'], waitingForReload: 'unheard' })
    await shell.close()
    await at(30 * 60_000 + WORD_LIFE_MS + 1_000)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, waitingForReload: null, window: { open: false } })
  })

  it('a page whose word names another build is listed as waiting for a reload, and does not sell for it', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWord(w.orgId, w.sellerToken, page('build-old').word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, waitingForReload: 'other_build', page: { build: 'build-old' } })
    // The Desktops page reads it of this hub, which is the cloud here: every till registered to it counts as selling
    // while its window is open, and none is listed as waiting for a reload, its page's word naming no till.
    const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/till-states`, { headers: { authorization: `Bearer ${w.adminToken}` } }))
    expect(res.status).toBe(200)
    const tills = ((await res.json()) as any).tills
    expect(tills.find((t: any) => t.desktopId === w.tillA.desktopId)).toMatchObject({ sells: true, why: ['cloud_window_open'], waitingForReload: null })
    // A seller is not an admin of desktops.
    const refused = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/till-states`, { headers: { authorization: `Bearer ${w.sellerToken}` } }))
    expect(refused.status).toBe(403)
  })

  it('on a master, the Desktops page lists a page of another build than the one this hub serves (`x-lgr-build`)', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page('build-old').word('idle'), w.tillA.token)
    await sayWindowWord(page(SERVED).word('idle'), w.tillB.token)
    const restore = await homedOnThisMaster(w.org._id)
    try {
      const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/till-states`, { headers: { authorization: `Bearer ${w.adminToken}` } }))
      expect(res.status).toBe(200)
      const tills = ((await res.json()) as any).tills
      expect(tills.find((t: any) => t.desktopId === w.tillA.desktopId)).toMatchObject({ sells: false, why: [], waitingForReload: 'other_build', page: { build: 'build-old' } })
      // Till B's window is not open (its shell never connected): nothing to reload.
      expect(tills.find((t: any) => t.desktopId === w.tillB.desktopId)).toMatchObject({ waitingForReload: null, window: { open: false } })
    } finally {
      await restore()
    }
  })

  it('a till switched off with its window open: once its presence reads it gone, its window is closed and nothing waits', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat({ window: { open: true, since: new Date(clock - 60_000).toISOString() } })
    await sayWindowWord(page('build-old').word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ window: { open: true, from: 'shell' }, waitingForReload: 'other_build' })
    // Connected, it stays open for as long as it beats, past the word's life.
    await at(WORD_LIFE_MS + 61_000)
    await shell.heartbeat()
    await at(WORD_LIFE_MS + 121_000)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!.window.open).toBe(true)
    // Switched off: no close of its socket reaches the hub, and its heartbeat stops.
    await at(WORD_LIFE_MS + 121_000 + 90_000)
    expect((await answer(w.orgId, w.tillA.desktopId))!.window.open).toBe(true)
    await at(WORD_LIFE_MS + 121_000 + 91_000)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, window: { open: false, from: 'shell' }, waitingForReload: null })
  })

  it('the window as the shell says it in its heartbeat and its report, over its connection', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    // Connected, and its window closed: no page holds it.
    await shell.heartbeat({ window: { open: false, since: new Date(clock - 5_000).toISOString() } })
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, window: { open: false, from: 'shell' } })
    // Its window opens: held until its page speaks.
    await at(WORD_LIFE_MS + 2_000)
    const report = await app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT',
      headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientTime: new Date(clock).toISOString(), window: { open: true, since: new Date(clock).toISOString() } }),
    }))
    expect(report.status).toBe(200)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['page_unheard'])
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, window: { open: true, from: 'shell' } })
  })

  it('a till registered to the cloud sells whenever its window is open, and is never listed as waiting for a reload', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    // Its page loads lgrai.app straight, with no till's credential: no word of it ever names its till.
    let cloud = await tillSells(w.orgId, w.tillA.desktopId, { receiptOpen: receiptOpenOn, cloud: true })
    expect(cloud).toMatchObject({ sells: true, why: ['cloud_window_open'], waitingForReload: null, window: { open: true } })
    await at(30 * 60_000)
    await shell.heartbeat()
    cloud = await tillSells(w.orgId, w.tillA.desktopId, { receiptOpen: receiptOpenOn, cloud: true })
    expect(cloud).toMatchObject({ why: ['cloud_window_open'], waitingForReload: null })
    await shell.heartbeat({ window: { open: false, since: new Date(clock).toISOString() } })
    expect((await tillSells(w.orgId, w.tillA.desktopId, { receiptOpen: receiptOpenOn, cloud: true }))!.sells).toBe(false)
  })
})

describe('the third review: marks a version did not keep, a receipt left open, a frozen org, a key rotated', () => {
  /** A beat of a version from before #1286: `lastSeenAt` alone, as its heartbeat and its sign-in write it. */
  const oldBeat = (desktopId: string) => Desktop.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(desktopId) },
    { $set: { lastSeenAt: new Date(clock), 'lastPresence.connId': 'conn-of-the-old-version' } },
  )

  for (const says of ['nothing of its window', 'its window (`firstAt` kept)'] as const) {
    it(`back to a version from before and forward within 90 s, a shell that says ${says}: the page must speak again`, async () => {
      const w = await world()
      const since = new Date(T0 + 500).toISOString()
      const beat = (sh: { heartbeat: (extra?: Record<string, unknown>) => Promise<void> }) =>
        sh.heartbeat(says === 'nothing of its window' ? {} : { window: { open: true, since } })
      let shell = await connect(w.tillA.token)
      await beat(shell)
      await at(WORD_LIFE_MS + 1_000)
      await beat(shell)
      await sayWindowWord(page().word('idle'), w.tillA.token)
      expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
      // Row 76: the master goes back to a version from before #1286. Its page reloads into the old build, which says
      // nothing, a cart in hand perhaps; the old API keeps the till seen, and touches none of the marks.
      for (let t = WORD_LIFE_MS + 30_000; t <= WORD_LIFE_MS + 5 * 60_000; t += 30_000) {
        await at(t)
        await oldBeat(w.tillA.desktopId)
      }
      // Row 5: forward to this version again; the shell reconnects within 90 s of the old version's last beat, its
      // window the same.
      await at(WORD_LIFE_MS + 5 * 60_000 + 20_000)
      shell = await connect(w.tillA.token)
      // Listed once one idle period has passed since the window was taken again (its marks cleared at the reconnect).
      for (const t of [30_000, 60_000, 90_000, 120_000]) {
        await at(WORD_LIFE_MS + 5 * 60_000 + 20_000 + t)
        await beat(shell)
      }
      const a = (await answer(w.orgId, w.tillA.desktopId))!
      expect(a).toMatchObject({ sells: true, waitingForReload: 'unheard' })
      expect(a.why).toContain('page_unheard')
      // Its page speaks again (a reload into this build): free.
      await sayWindowWord(page().word('idle'), w.tillA.token)
      expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, waitingForReload: null })
    })
  }

  it('a version from before writing in between is seen at once, before this version writes again', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    await at(WORD_LIFE_MS + 2_000)
    await oldBeat(w.tillA.desktopId)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toContain('page_unheard')
    // This version's next beat clears the marks it hides: still unheard after it.
    await at(WORD_LIFE_MS + 3_000)
    await shell.heartbeat()
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toContain('page_unheard')
    const row: any = await Desktop.findById(w.tillA.desktopId).lean()
    expect(row.lastPresence.page.at).toBeUndefined()
  })

  it('a document that did not end cleanly on its device holds the till until a later one does, or a read says none is open', async () => {
    const w = await world()
    let lineFails = false
    let openOnDevice = false
    const driver: any = {
      openFiscalReceipt: async () => {},
      printSaleLine: async () => { if (lineFails) throw new Error('No answer from the device') },
      closeFiscalReceipt: async () => ({ receiptNumber: '0000001' }),
      cancelFiscalReceipt: async () => undefined,
      isReceiptOpen: async () => openOnDevice,
    }
    registerPrinter(w.deviceId, driver)
    try {
      const p = getPrinter(w.deviceId)
      const why = async () => (await answer(w.orgId, w.tillA.desktopId))!.why
      // A receipt opened and not closed: open on the device, after its turn.
      await p.openFiscalReceipt('1', 'Op', 'UNP')
      expect(await why()).toEqual(['receipt_open'])
      // Its line's answer lost: it may be open; its cancel's answer proves nothing.
      lineFails = true
      expect(await p.printSaleLine('A', 1, 1, 'B' as any).then(() => null, (e: Error) => e.message)).toBe('No answer from the device')
      await p.cancelFiscalReceipt!()
      expect(receiptLeft(w.deviceId)).toBe('unknown')
      expect(await why()).toEqual(['receipt_open'])
      // A read that says one is open holds it; one that says none frees it.
      openOnDevice = true
      await p.isReceiptOpen!()
      expect(await why()).toEqual(['receipt_open'])
      openOnDevice = false
      await p.isReceiptOpen!()
      expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
      // Failed again, then a later document ends cleanly: free.
      await p.openFiscalReceipt('1', 'Op', 'UNP')
      await p.printSaleLine('A', 1, 1, 'B' as any).catch(() => null)
      expect(await why()).toEqual(['receipt_open'])
      lineFails = false
      await p.openFiscalReceipt('1', 'Op', 'UNP')
      await p.printSaleLine('A', 1, 1, 'B' as any)
      await p.closeFiscalReceipt()
      expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
      // Asked of the process that holds it, over the fiscal hop.
      await p.openFiscalReceipt('1', 'Op', 'UNP')
      await FiscalPresence.updateMany({ orgId: w.org._id }, { $set: { podId: 'pod-b', podAddr: 'http://pod-b:4001' } })
      unregisterPrinter(w.deviceId)
      podBHolds = true
      expect(await why()).toEqual(['receipt_open'])
      expect(forwarded).toEqual([`/api/fiscal-hop/receipt-open/${w.deviceId}`])
    } finally {
      unregisterPrinter(w.deviceId)
      // What this process saw of the device goes with the test: a read that says none is open.
      noteReceiptCommand(w.deviceId, 'isReceiptOpen', true, false)
    }
    // The rules: a command refused before it was sent, or that never had the device's turn, changes nothing.
    expect(receiptAfter('closed', 'printSaleLine', false, undefined, { printStage: 'refused' })).toBe('closed')
    expect(receiptAfter('closed', 'printStornoReceipt', false, undefined, { code: 'device_busy' })).toBe('closed')
    expect(receiptAfter('closed', 'printStornoReceipt', false, undefined, new Error('lost'))).toBe('unknown')
    expect(receiptAfter('unknown', 'printStornoReceipt', true, {})).toBe('closed')
    expect(receiptAfter('unknown', 'isReceiptOpen', false)).toBe('unknown')
    // A daily Z or X report prints only while no receipt is open: its answer proves none is; its failure says nothing.
    for (const report of ['printDailyZReport', 'printDailyXReport']) {
      expect(receiptAfter('unknown', report, true, {})).toBe('closed')
      expect(receiptAfter('open', report, true, {})).toBe('closed')
      expect(receiptAfter('unknown', report, false, undefined, new Error('No paper'))).toBe('unknown')
      expect(receiptAfter('closed', report, false, undefined, new Error('No paper'))).toBe('closed')
    }
  })

  it('a frozen org: a word is refused 409, never answered as heard, and its tills read as holding', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    await OrgHome.collection.insertOne({ orgId: w.org._id, home: 'global', epoch: 1, state: 'freezing', since: new Date(clock) } as any)
    forgetAllHomes()
    try {
      const said = await sayWindowWord(page().word('sale'), w.tillA.token)
      expect(said).toMatchObject({ status: 409, body: { code: 'org_home_elsewhere' } })
      // Its heartbeats cannot write: long after them, still held.
      await at(WORD_LIFE_MS + 10 * 60_000)
      await shell.heartbeat()
      for (const id of [w.tillA.desktopId, w.tillB.desktopId]) {
        const a = (await answer(w.orgId, id))!
        expect(a.sells).toBe(true)
        expect(a.why).toContain('home_frozen')
      }
    } finally {
      await OrgHome.collection.deleteMany({ orgId: w.org._id })
      forgetAllHomes()
    }
  })

  it('the person\'s route ties a word to a till only when its row takes the token: a rotated one, unexpired, does not', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await rotateDesktopKey(w.orgId, w.tillA.desktopId)
    const said = await sayWord(w.orgId, w.sellerToken, page().word('sale', { sessionId: w.session }), w.tillA.token)
    expect(said.body).toMatchObject({ taken: true, till: false })
    const row: any = await Desktop.findById(w.tillA.desktopId).lean()
    expect(row.lastPresence.page).toBeUndefined()
    // Kept by its device all the same: the till that carries it holds.
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toContain('sale_in_hand')
  })

  it('a key rotated while a sale is in hand: the till holds until its page is heard again, past the word\'s 90 s', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    await sayWindowWord(p.word('sale'), w.tillA.token)
    await at(WORD_LIFE_MS + 2_000)
    await rotateDesktopKey(w.orgId, w.tillA.desktopId)
    // Every request of its window is refused with the old token until its proxy renews it (up to 10 minutes).
    expect(await sayWindowWord(p.word('sale'), w.tillA.token)).toMatchObject({ status: 401, body: { code: 'key_rotated' } })
    for (let t = 30_000; t <= 9 * 60_000; t += 30_000) {
      await at(WORD_LIFE_MS + 1_000 + t)
      await shell.heartbeat()
    }
    const a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a).toMatchObject({ sells: true, why: ['key_rotated'], waitingForReload: null })
    // Renewed: its page's word is heard again.
    const { token } = signDesktopToken({ desktopId: w.tillA.desktopId, orgId: w.orgId, keyEpoch: 2 })
    await sayWindowWord(p.word('idle'), token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('the hub\'s first answer is marked by a request to any route, not only the fiscal hop\'s own group', async () => {
    setHubAnsweringSince(null)
    await at(0)
    // In a timer of its own: a request's context (`request-context.ts`) stays with the async chain that handled it.
    const res: Response = await new Promise(resolve => setTimeout(() => resolve(app.handle(new Request('http://localhost/api/health'))), 0))
    expect(res.status).toBe(200)
    expect(hubAnswering()).toBe(clock)
  })
})

describe('row 93: the latest word of each kind', () => {
  it('a page\'s older word, delayed on its way, is acknowledged and not acted on: a late "done" never frees a cart', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    await sayWord(w.orgId, w.sellerToken, p.word('idle', {}, 1), w.tillA.token)
    await sayWord(w.orgId, w.sellerToken, p.word('sale', { sessionId: w.session }, 3), w.tillA.token)
    const late = await sayWord(w.orgId, w.sellerToken, p.word('idle', {}, 2), w.tillA.token)
    expect(late.status).toBe(200)
    expect(late.body).toMatchObject({ ok: true, taken: false, till: true })
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
  })

  it('a report is kept by the shell\'s counter: an older one does not name the till\'s version', async () => {
    const w = await world()
    const put = (body: Record<string, unknown>) => app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT', headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).then(async (r: Response) => ({ status: r.status, body: (await r.json()) as any }))
    expect((await put({ seq: 5, appVersion: '0.3.0', clientTime: new Date(clock).toISOString() })).body.older).toBeUndefined()
    const old = await put({ seq: 4, appVersion: '0.2.0', clientTime: new Date(clock + 1_000).toISOString() })
    expect(old).toMatchObject({ status: 200, body: { ok: true, older: true } })
    expect(((await Desktop.findById(w.tillA.desktopId).lean()) as any).appVersion).toBe('0.3.0')
    // Nor its system, its name or what it can do.
    const os = { platform: 'windows', version: '11', arch: 'x86_64' }
    await put({ seq: 6, appVersion: '0.3.0', os, hostname: 'TILL-NOW', capabilities: { fiscalBridge: true, serialPorts: ['COM3'] } })
    const late = await put({ seq: 5, appVersion: '0.2.0', os: { platform: 'linux', version: '6', arch: 'aarch64' }, hostname: 'TILL-THEN', capabilities: { fiscalBridge: false, serialPorts: [] } })
    expect(late.body.older).toBe(true)
    const row: any = await Desktop.findById(w.tillA.desktopId).lean()
    expect(row).toMatchObject({ appVersion: '0.3.0', os, hostname: 'TILL-NOW', capabilities: { fiscalBridge: true, serialPorts: ['COM3'] } })
  })

  // #1745: all that a report says is kept in one write with its number. Its process may stand still at any moment after.
  it('an older report that stalls after it was kept takes back nothing the newer one said', async () => {
    const w = await world()
    const put = (body: Record<string, unknown>) => app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT', headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientTime: new Date(clock).toISOString(), ...body }),
    })).then(async (r: Response) => ({ status: r.status, body: (await r.json()) as any }))
    const since = new Date(clock).toISOString()
    /** `older` stands still from the moment its number is kept until `newer` is answered. */
    const pass = async (older: Record<string, unknown>, newer: Record<string, unknown>) => {
      const updateOne = Desktop.updateOne.bind(Desktop)
      let goOn!: () => void
      let kept!: () => void
      const released = new Promise<void>(r => { goOn = r })
      const isKept = new Promise<void>(r => { kept = r })
      let stalled = false
      ;(Desktop as any).updateOne = (filter: any, update: any, ...rest: any[]) => {
        const written = (updateOne as any)(filter, update, ...rest)
        if (stalled || !update?.$set?.['lastPresence.report']) return written
        stalled = true
        return Promise.resolve(written).then(async (res: unknown) => { kept(); await released; return res })
      }
      try {
        const first = put(older)
        await isKept
        await at(clock - T0 + 1_000)
        const second = await put(newer)
        expect(second).toMatchObject({ status: 200, body: { ok: true } })
        expect(second.body.older).toBeUndefined()
        goOn()
        expect((await first).status).toBe(200)
        return second.body
      } finally {
        goOn()
        ;(Desktop as any).updateOne = updateOne
      }
    }
    const row = async (): Promise<any> => Desktop.findById(w.tillA.desktopId).lean()

    // A wait that begins, and the way back that goes.
    await pass(
      { seq: 1, appVersion: '0.3.0', updateWait: null, wayBackTo: '0.2.0' },
      { seq: 2, appVersion: '0.3.0', updateWait: { version: '0.4.0', since, startInstall: true }, wayBackTo: null },
    )
    expect((await row()).lastPresence.updateWait).toMatchObject({ version: '0.4.0', startInstall: true })
    expect((await row()).lastPresence.wayBackTo).toBeUndefined()
    // And a wait that ends, the way back there again.
    await pass(
      { seq: 3, appVersion: '0.3.0', updateWait: { version: '0.4.0', since }, wayBackTo: null },
      { seq: 4, appVersion: '0.3.0', updateWait: null, wayBackTo: '0.2.0' },
    )
    expect((await row()).lastPresence.updateWait).toBeUndefined()
    expect((await row()).lastPresence.wayBackTo).toBe('0.2.0')

    // What the newer one says of an update that crashed, which the till is told it need not say again.
    await Desktop.updateOne({ _id: w.tillA.desktopId }, { $set: { updateRecovery: { kind: 'rolled_back', version: '0.3.0', reportedAt: new Date(clock) } } })
    const told = await pass(
      { seq: 5, appVersion: '0.3.0' },
      { seq: 6, appVersion: '0.3.0', updateRecovery: { kind: 'crash_loop', version: '0.3.0', failedStarts: 3 } },
    )
    expect(told.updateRecovery).toBe('received')
    expect((await row()).updateRecovery).toMatchObject({ kind: 'crash_loop', version: '0.3.0' })
    // The version an older report said it had left, and runs after all.
    await Desktop.updateOne({ _id: w.tillA.desktopId }, { $set: { 'lastPresence.leftVersion': '0.3.0' } })
    await put({ seq: 7, appVersion: '0.3.0' })
    expect((await row()).lastPresence.leftVersion).toBeUndefined()
  })

  it('an older report still says that its till was heard, and brings what an update owes; what waits it does not say', async () => {
    const w = await world()
    const put = (body: Record<string, unknown>) => app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT', headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ appVersion: '0.3.0', ...body }),
    })).then(async (r: Response) => (await r.json()) as any)
    await put({ seq: 5, updateWait: null, wayBackTo: '0.2.0' })
    await at(1_000)
    const late = await put({ seq: 4, updateWait: { version: '0.4.0', since: new Date(clock).toISOString() }, updateRecovery: { kind: 'crash_loop', version: '0.3.0', failedStarts: 3 } })
    expect(late).toMatchObject({ older: true, updateRecovery: 'received' })
    const row: any = await Desktop.findById(w.tillA.desktopId).lean()
    expect(row).toMatchObject({ updateRecovery: { kind: 'crash_loop' }, lastPresence: { wayBackTo: '0.2.0' } })
    expect(row.lastPresence.updateWait).toBeUndefined()
    expect(row.lastSeenAt.getTime()).toBe(clock)
  })

  it('a page\'s build is its newest load\'s, by the hub\'s rule for a till\'s clock set back, and a load it left never comes back', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const before = page('build-old')
    await sayWindowWord(before.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.waitingForReload).toBe('other_build')
    // The page reloads onto the build served, after the till's clock was set back 10 minutes: its load names an
    // earlier moment than the one it replaced, and is its page all the same.
    await at(WORD_LIFE_MS + 41_000)
    await shell.heartbeat()
    const after = page(SERVED, clock - 10 * 60_000)
    await sayWindowWord(after.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ waitingForReload: null, page: { build: SERVED } })
    // A late word of the page it replaced does not take it back.
    await sayWindowWord(before.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ waitingForReload: null, page: { build: SERVED } })
    // Within 30 s of a load's take, a load that names an earlier moment is a late word: not its page yet.
    const again = page('build-other', clock - 20 * 60_000)
    await sayWindowWord(again.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.page.build).toBe(SERVED)
    // After them that clock was set back again: it is.
    await at(WORD_LIFE_MS + 41_000 + CLOCK_SET_BACK_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(again.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ waitingForReload: 'other_build', page: { build: 'build-other' } })
  })

  it('a word whose row other processes took every time is answered 503, to be said again, never as heard', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    const updateOne = Desktop.updateOne.bind(Desktop)
    let lost = 0
    ;(Desktop as any).updateOne = (filter: any, ...rest: any[]) => {
      if (filter && 'lastPresence.wordsRev' in filter) {
        lost++
        return Promise.resolve({ matchedCount: 0, modifiedCount: 0 })
      }
      return (updateOne as any)(filter, ...rest)
    }
    try {
      const person = await sayWord(w.orgId, w.sellerToken, p.word('sale', { sessionId: w.session }), w.tillA.token)
      expect(person.status).toBe(503)
      const window = await sayWindowWord(p.word('idle'), w.tillA.token)
      expect(window).toMatchObject({ status: 503, retryAfter: '10' })
      expect(lost).toBe(8)
    } finally {
      ;(Desktop as any).updateOne = updateOne
    }
    // Said again, it is kept.
    expect((await sayWord(w.orgId, w.sellerToken, p.word('sale', { sessionId: w.session }), w.tillA.token)).body).toMatchObject({ taken: true })
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
  })

  it('nine loads with a sale in hand: none of their words is cut; idle ones go first, and beyond the bound the oldest are folded', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const loads = Array.from({ length: MAX_WORDS + 1 }, () => page())
    for (const [i, p] of loads.entries()) {
      await at(WORD_LIFE_MS + 1_000 + i * 1_000)
      await sayWindowWord(p.word('idle'), w.tillA.token)
      await sayWord(w.orgId, w.sellerToken, p.word('sale', { sessionId: w.session }), w.tillA.token)
    }
    // An idle page after them: it does not push out a sale.
    await sayWindowWord(page().word('idle'), w.tillA.token)
    let row: any = await Desktop.findById(w.tillA.desktopId).lean()
    const inHand = (row.lastPresence.words as any[]).filter(x => x.state === 'sale').map(x => x.load).sort()
    expect(inHand).toEqual(loads.map(p => p.load).sort())
    // Eight of them say "done": the ninth, the first to have spoken, still holds its till.
    for (const p of loads.slice(1)) await sayWindowWord(p.word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    await sayWindowWord(loads[0].word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    row = await Desktop.findById(w.tillA.desktopId).lean()
    expect(row.lastPresence.words.length).toBeLessThanOrEqual(MAX_WORDS)

    // The bound of words in hand: beyond it the oldest are folded into one word per state, which holds every device
    // they named until the last of them expires, and is never dropped for an idle one.
    const now = clock
    const word = (i: number, state: 'idle' | 'sale' | 'storno', deviceIds: string[] = []) => ({
      load: `load-x-${i}`, seq: 1, state, deviceIds, byToken: false, at: new Date(now - i * 100), expiresAt: new Date(now + WORD_LIFE_MS - i * 100),
    })
    const many = [
      ...Array.from({ length: MAX_IN_HAND + 3 }, (_, i) => word(i, i % 2 ? 'storno' : 'sale', [`dev-${i}`])),
      ...Array.from({ length: 5 }, (_, i) => word(100 + i, 'idle')),
    ]
    const bounded = boundWords(many as any, now)
    expect(bounded.filter(x => x.state === 'idle')).toEqual([])
    expect(bounded.length).toBeLessThanOrEqual(MAX_IN_HAND)
    expect(new Set(bounded.flatMap(x => x.deviceIds))).toEqual(new Set(many.filter(x => x.state !== 'idle').flatMap(x => x.deviceIds)))
    const folded = bounded.filter(x => x.load.startsWith(FOLDED_LOAD))
    expect(folded.map(x => x.state).sort()).toEqual(['sale', 'storno'])
    expect(Math.max(...folded.map(x => x.expiresAt.getTime()))).toBe(now + WORD_LIFE_MS - (MAX_IN_HAND - 2) * 100)
    // Expired words go first of all.
    expect(boundWords([word(1, 'sale'), { ...word(2, 'sale'), expiresAt: new Date(now - 1) }] as any, now).map(x => x.load)).toEqual(['load-x-1'])
  })

  it('a report whose row other processes took every time is answered 503 with Retry-After, its version not written', async () => {
    const w = await world()
    const put = (body: Record<string, unknown>) => app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT', headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    expect((await put({ seq: 1, appVersion: '0.2.0' })).status).toBe(200)
    const updateOne = Desktop.updateOne.bind(Desktop)
    let lost = 0
    ;(Desktop as any).updateOne = (filter: any, ...rest: any[]) => {
      if (filter && 'lastPresence.report.takenAt' in filter) {
        lost++
        return Promise.resolve({ matchedCount: 0, modifiedCount: 0 })
      }
      return (updateOne as any)(filter, ...rest)
    }
    try {
      const res = await put({ seq: 2, appVersion: '0.3.0' })
      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBe('10')
      expect(((await res.json()) as any).older).toBeUndefined()
      expect(lost).toBe(4)
    } finally {
      ;(Desktop as any).updateOne = updateOne
    }
    expect(((await Desktop.findById(w.tillA.desktopId).lean()) as any).appVersion).toBe('0.2.0')
    // Sent again, it is kept.
    expect((await put({ seq: 2, appVersion: '0.3.0' })).status).toBe(200)
    expect(((await Desktop.findById(w.tillA.desktopId).lean()) as any).appVersion).toBe('0.3.0')
  })

  it('a report counter set back has its escapes: placed more than 30 s after the one kept, or on a newer connection placed no earlier', async () => {
    const w = await world()
    const put = (body: Record<string, unknown>) => app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT', headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).then((r: Response) => r.json() as any)
    const version = async () => ((await Desktop.findById(w.tillA.desktopId).lean()) as any).appVersion
    const shell = await connect(w.tillA.token)
    await at(1_000)
    await put({ seq: 50, appVersion: '0.3.0', clientTime: new Date(clock).toISOString() })
    // Lower, placed within 30 s of it, on the same connection: an older report.
    await at(2_000)
    expect((await put({ seq: 3, appVersion: '0.2.0', clientTime: new Date(clock).toISOString() })).older).toBe(true)
    expect(await version()).toBe('0.3.0')
    // Placed more than 30 s after the one kept: the shell's counter was set back.
    await at(1_000 + CLOCK_SET_BACK_MS + 1_000)
    expect((await put({ seq: 4, appVersion: '0.3.1', clientTime: new Date(clock).toISOString() })).older).toBeUndefined()
    expect(await version()).toBe('0.3.1')
    // The shell reconnects. A report of the old connection still on its way, lower and placed before the one kept, is
    // an older report: never taken for the new connection's.
    await at(1_000 + CLOCK_SET_BACK_MS + 5_000)
    await shell.close()
    await connect(w.tillA.token)
    await at(1_000 + CLOCK_SET_BACK_MS + 6_000)
    expect((await put({ seq: 3, appVersion: '0.2.9', clientTime: new Date(T0 + 2_000).toISOString() })).older).toBe(true)
    expect(await version()).toBe('0.3.1')
    // Its counter set back by a restart, its clock not: the first report on the new connection is taken.
    expect((await put({ seq: 1, appVersion: '0.3.2', clientTime: new Date(clock).toISOString() })).older).toBeUndefined()
    expect(await version()).toBe('0.3.2')
    // And counted on from there.
    expect((await put({ seq: 2, appVersion: '0.3.3', clientTime: new Date(clock + 1_000).toISOString() })).older).toBeUndefined()
    expect((await put({ seq: 1, appVersion: '0.3.2', clientTime: new Date(clock).toISOString() })).older).toBe(true)
    expect(await version()).toBe('0.3.3')
  })

  it('a report placed by the till\'s clock: older within 30 s is refused, and taken after them (a clock set back)', async () => {
    const w = await world()
    const put = (version: string, clientTime: number) => app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT', headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ appVersion: version, clientTime: new Date(clientTime).toISOString() }),
    })).then((r: Response) => r.json() as any)
    const version = async () => ((await Desktop.findById(w.tillA.desktopId).lean()) as any).appVersion
    await put('0.3.0', clock)
    await at(10_000)
    expect((await put('0.2.0', T0 - 60_000)).older).toBe(true)
    expect(await version()).toBe('0.3.0')
    await at(CLOCK_SET_BACK_MS + 1_000)
    expect((await put('0.3.1', T0 - 60_000)).older).toBeUndefined()
    expect(await version()).toBe('0.3.1')
  })

  it('a window\'s word placed by the till\'s clock: an older one within 30 s is refused, and taken after them', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    const since = (ms: number) => new Date(T0 + ms).toISOString()
    await shell.heartbeat({ window: { open: true, since: since(0) } })
    await at(5_000)
    // A late "closed" from before it opened is not taken: the window stays open.
    await shell.heartbeat({ window: { open: false, since: since(-60_000) } })
    expect((await answer(w.orgId, w.tillA.desktopId))!.window.open).toBe(true)
    // The same word more than 30 s after the one kept: that clock was set back, and the word is taken.
    await at(CLOCK_SET_BACK_MS + 1_000)
    await shell.heartbeat({ window: { open: false, since: since(-60_000) } })
    expect((await answer(w.orgId, w.tillA.desktopId))!.window.open).toBe(false)
  })
})

describe('the fourth review: a thaw, a home elsewhere, the reload list, the hub\'s start after a way back', () => {
  /** Freeze the org here (a move), as the move writes it; `thaw` makes it writable here again. */
  const freeze = async (orgId: unknown, more: Record<string, unknown> = {}) => {
    await OrgHome.collection.insertOne({ orgId, home: 'global', epoch: 1, state: 'frozen', since: new Date(clock), ...more } as any)
    forgetAllHomes()
  }
  const thaw = async (orgId: unknown) => {
    await OrgHome.collection.updateOne({ orgId }, { $set: { state: 'active', since: new Date(clock) } })
    forgetAllHomes()
  }
  const unhome = async (orgId: unknown) => {
    await OrgHome.collection.deleteMany({ orgId })
    forgetAllHomes()
  }

  it('an org frozen longer than 90 s and writable again: its tills hold until their page\'s first word since, 90 s at most', async () => {
    const w = await world()
    // Till B, which carries no device: a till that carries one holds the full 90 s (the fifth review's tests).
    const shell = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    await sayWindowWord(p.word('sale'), w.tillB.token)
    await at(WORD_LIFE_MS + 2_000)
    await freeze(w.org._id)
    try {
      // Frozen 5 minutes: its beats and its page's words are refused, the sale's word runs out.
      for (let t = 30_000; t <= 5 * 60_000; t += 30_000) {
        await at(WORD_LIFE_MS + 2_000 + t)
        await shell.heartbeat()
        expect((await sayWindowWord(p.word('sale'), w.tillB.token)).status).toBe(409)
      }
      expect((await answer(w.orgId, w.tillB.desktopId))!.why).toContain('home_frozen')
      // Writable again: its window reads as closed until its shell's next beat, and its page has not been heard since.
      await at(WORD_LIFE_MS + 2_000 + 5 * 60_000 + 1_000)
      const thawedAt = clock
      await thaw(w.org._id)
      let a = (await answer(w.orgId, w.tillB.desktopId))!
      expect(a.window.open).toBe(false)
      expect(a).toMatchObject({ sells: true, why: ['home_thawed'] })
      // Its shell's next beat opens its window: still held, its page unheard since.
      await at(thawedAt - T0 + 15_000)
      await shell.heartbeat()
      a = (await answer(w.orgId, w.tillB.desktopId))!
      expect(a.window.open).toBe(true)
      expect(a.why).toContain('home_thawed')
      // Its page's word (it says it again every 10 s while not heard): the sale it holds, then its "done".
      await sayWindowWord(p.word('sale'), w.tillB.token)
      expect((await answer(w.orgId, w.tillB.desktopId))!.why).toEqual(['sale_in_hand'])
      await sayWindowWord(p.word('idle'), w.tillB.token)
      expect((await answer(w.orgId, w.tillB.desktopId))!.sells).toBe(false)
    } finally {
      await unhome(w.org._id)
    }
  })

  it('after a thaw, a page that says nothing holds its till 90 s at most; a till with no window holds too', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    await freeze(w.org._id)
    try {
      await at(WORD_LIFE_MS + 1_000 + 3 * 60_000)
      await thaw(w.org._id)
      // Till B's shell never connected: its window is not open, and it holds all the same.
      expect((await answer(w.orgId, w.tillB.desktopId))!).toMatchObject({ sells: true, why: ['home_thawed'], window: { open: false } })
      await at(WORD_LIFE_MS + 1_000 + 3 * 60_000 + WORD_LIFE_MS)
      await shell.heartbeat()
      for (const id of [w.tillA.desktopId, w.tillB.desktopId]) expect((await answer(w.orgId, id))!.sells).toBe(false)
    } finally {
      await unhome(w.org._id)
    }
  })

  it('a hold released counts as a thaw from its release', async () => {
    const w = await world()
    await freeze(w.org._id, { state: 'hold' })
    try {
      await at(10 * 60_000)
      expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['home_frozen'])
      await OrgHome.collection.updateOne({ orgId: w.org._id }, { $set: { state: 'active', released: { at: new Date(clock), by: 'test', how: 'released', reason: 'test' } } })
      forgetAllHomes()
      expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['home_thawed'])
    } finally {
      await unhome(w.org._id)
    }
  })

  it('an org homed on another node is not written here: its tills hold, by the home guard\'s own test', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    // Active, and another node's: every write of it here is refused, as a frozen one's is.
    await OrgHome.collection.insertOne({ orgId: w.org._id, home: 'node-elsewhere', epoch: 2, state: 'active', since: new Date(clock - 60 * 60_000) } as any)
    forgetAllHomes()
    try {
      expect((await sayWindowWord(page().word('sale'), w.tillA.token)).status).toBe(409)
      for (const id of [w.tillA.desktopId, w.tillB.desktopId]) expect((await answer(w.orgId, id))!.why).toContain('home_frozen')
    } finally {
      await unhome(w.org._id)
    }
  })

  it('after the hub was away more than 90 s, a page whose word landed before its shell\'s reconnect is held, never listed', async () => {
    const w = await world()
    // Till B, which carries no device: a till that carries one holds the full 90 s (the fifth review's tests).
    let shell = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    const p = page()
    await sayWindowWord(p.word('idle'), w.tillB.token)
    // The hub is away 5 minutes. Back, its first answer is the page's word, said again every 10 s while unheard;
    // the shell's presence reconnects 8 s later, on its own back-off.
    await shell.close()
    await at(WORD_LIFE_MS + 1_000 + 5 * 60_000)
    setHubAnsweringSince(null)
    const said = await new Promise<{ status: number }>(resolve => setTimeout(() => resolve(sayWindowWord(p.word('idle'), w.tillB.token)), 0))
    expect(said.status).toBe(200)
    const back = clock
    await at(back - T0 + 8_000)
    shell = await connect(w.tillB.token)
    let a = (await answer(w.orgId, w.tillB.desktopId))!
    expect(a.sells).toBe(true)
    expect(a.why).toContain('page_unheard')
    expect(a.waitingForReload).toBeNull()
    // Within one idle period of its word, never listed; held all along.
    for (const t of [30_000, 60_000]) {
      await at(back - T0 + 8_000 + t)
      await shell.heartbeat()
      a = (await answer(w.orgId, w.tillB.desktopId))!
      expect(a).toMatchObject({ sells: true, waitingForReload: null })
    }
    // Its next idle word, 60 s after the last: free, and not listed.
    await sayWindowWord(p.word('idle'), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!).toMatchObject({ sells: false, why: [], waitingForReload: null })
  })

  it('a page that does not speak after its window opens is listed once one idle period has passed, and held from the start', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    const opened = clock
    await at(UNHEARD_LISTED_AFTER_MS - 1_000)
    await shell.heartbeat()
    let a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a).toMatchObject({ sells: true, waitingForReload: null })
    expect(a.why).toContain('page_unheard')
    await at(opened - T0 + UNHEARD_LISTED_AFTER_MS)
    await shell.heartbeat()
    a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a).toMatchObject({ sells: true, waitingForReload: 'unheard' })
    expect(a.why).toContain('page_unheard')
  })

  it('back to a version from before and forward again, the shell\'s presence never reaching it: the page must speak after the hub\'s start', async () => {
    const w = await world()
    let shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    // Rows 76 and 5 within 90 s: the old version serves the till's page (it reloads into the old build, which says
    // nothing, and takes a cart), its shell's presence sleeping out its back-off the whole time, so nothing writes the
    // row; this version starts again and the shell reconnects within 90 s of its last beat, its run going on.
    await at(WORD_LIFE_MS + 20_000)
    await shell.close()
    await at(WORD_LIFE_MS + 80_000)
    setHubAnsweringSince(null)
    shell = await connect(w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toContain('hub_started')
    for (let t = 30_000; t <= 120_000; t += 30_000) {
      await at(WORD_LIFE_MS + 80_000 + t)
      await shell.heartbeat()
    }
    // Past the hub's start's 90 s: still held, and listed, since its page has said nothing since the hub's start.
    const a = (await answer(w.orgId, w.tillA.desktopId))!
    expect(a).toMatchObject({ sells: true, why: ['page_unheard'], waitingForReload: 'unheard' })
    // Its page reloads into this build and speaks: free.
    await sayWindowWord(page().word('idle'), w.tillA.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: false, waitingForReload: null })
  })

  it('a page that spoke at the very moment its key was rotated holds as one that spoke before it: which came first cannot be told', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    await rotateDesktopKey(w.orgId, w.tillA.desktopId)
    const row: any = await Desktop.findById(w.tillA.desktopId).lean()
    expect(new Date(row.keyRotatedAt).getTime()).toBe(new Date(row.lastPresence.page.at).getTime())
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, why: ['key_rotated'] })
    // One moment later, by the renewed token: heard after it, free.
    await at(WORD_LIFE_MS + 1_001)
    const { token } = signDesktopToken({ desktopId: w.tillA.desktopId, orgId: w.orgId, keyEpoch: 2 })
    await sayWindowWord(page().word('idle'), token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('a key rotated adds no listing of its own: a page of another build is still listed `other_build`', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page('build-old').word('idle'), w.tillA.token)
    await at(WORD_LIFE_MS + 2_000)
    await rotateDesktopKey(w.orgId, w.tillA.desktopId)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, why: ['key_rotated'], waitingForReload: 'other_build' })
  })

  it('the Desktops page asked of a hub whose answers name no build (`x-lgr-build` unset): no till is listed as of another build', async () => {
    const w = await world()
    const shell = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await shell.heartbeat()
    await sayWindowWord(page('build-old').word('idle'), w.tillA.token)
    const bare = new Elysia().use(createApiApp())
    const restore = await homedOnThisMaster(w.org._id)
    try {
      const res = await bare.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/till-states`, { headers: { authorization: `Bearer ${w.adminToken}` } }))
      expect(res.status).toBe(200)
      expect(res.headers.get('x-lgr-build')).toBeNull()
      const tills = ((await res.json()) as any).tills
      expect(tills.find((t: any) => t.desktopId === w.tillA.desktopId)).toMatchObject({ sells: false, why: [], waitingForReload: null, page: { build: 'build-old' } })
    } finally {
      await restore()
    }
  })

  it('an enrolment writes `heardAt` with `lastSeenAt`: the marks of a new till are trusted from its first moment', async () => {
    const w = await world()
    for (const id of [w.tillA.desktopId, w.tillB.desktopId]) {
      const row: any = await Desktop.findById(id).lean()
      expect(row.lastSeenAt).toBeDefined()
      expect(new Date(row.lastPresence?.heardAt ?? 0).getTime()).toBe(new Date(row.lastSeenAt).getTime())
    }
  })

  it('a report counter AND clock set back: on a new connection it is taken once the kept report is more than 30 s old', async () => {
    const w = await world()
    const put = (body: Record<string, unknown>) => app.handle(new Request('http://localhost/api/desktop/v1/self', {
      method: 'PUT', headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).then((r: Response) => r.json() as any)
    const version = async () => ((await Desktop.findById(w.tillA.desktopId).lean()) as any).appVersion
    let shell = await connect(w.tillA.token)
    await at(1_000)
    await put({ seq: 50, appVersion: '0.3.0', clientTime: new Date(clock).toISOString() })
    // The shell restarts with its counter and its clock both set back (a day behind), within 30 s of the kept report:
    // as a report of the old connection still on its way would be, it is refused.
    await at(10_000)
    await shell.close()
    shell = await connect(w.tillA.token)
    await at(11_000)
    const dayBack = (ms: number) => new Date(T0 + ms - 24 * 60 * 60_000).toISOString()
    expect((await put({ seq: 1, appVersion: '0.3.1', clientTime: dayBack(11_000) })).older).toBe(true)
    expect(await version()).toBe('0.3.0')
    // The kept report is more than 30 s old: no report is on its way that long, so this one is taken.
    await at(1_000 + CLOCK_SET_BACK_MS + 1_000)
    expect((await put({ seq: 2, appVersion: '0.3.1', clientTime: dayBack(clock - T0) })).older).toBeUndefined()
    expect(await version()).toBe('0.3.1')
    // On the same connection, its counter goes on from there.
    expect((await put({ seq: 1, appVersion: '0.3.0', clientTime: dayBack(clock - T0) })).older).toBe(true)
  })
})

/** The org frozen for a move now, writable again now, and with no home record (as before). */
const freeze = async (orgId: unknown) => {
  await OrgHome.collection.insertOne({ orgId, home: 'global', epoch: 1, state: 'frozen', since: new Date(clock) } as any)
  forgetAllHomes()
}
const thaw = async (orgId: unknown) => {
  await OrgHome.collection.updateOne({ orgId }, { $set: { state: 'active', since: new Date(clock) } })
  forgetAllHomes()
}
const unhome = async (orgId: unknown) => {
  await OrgHome.collection.deleteMany({ orgId })
  forgetAllHomes()
}

describe('the fifth review: a device after the hub\'s start or a thaw, the reload list through a freeze, a step of the clock', () => {
  /** The first answer since the hub's start, in a timer of its own (a request's context stays with its async chain). */
  const firstAnswer = <T>(run: () => Promise<T>) => new Promise<T>(resolve => setTimeout(() => resolve(run()), 0))

  it('another page\'s sale on a till\'s device, its word run out while the hub was away: the till holds the full 90 s, its own idle page\'s word or not', async () => {
    const w = await world()
    let a = await connect(w.tillA.token)
    let b = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await b.heartbeat()
    const pa = page()
    const pb = page()
    await sayWord(w.orgId, w.sellerToken, pa.word('idle'), w.tillA.token)
    // Till B rings a sale up on the printer till A carries.
    await sayWord(w.orgId, w.sellerToken, pb.word('sale', { sessionId: w.session }), w.tillB.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])

    // The hub is away 5 minutes: till B's word runs out. Back, till A's idle page speaks first.
    await a.close()
    await b.close()
    await at(WORD_LIFE_MS + 1_000 + 5 * 60_000)
    const back = clock
    setHubAnsweringSince(null)
    a = await connect(w.tillA.token)
    b = await connect(w.tillB.token)
    expect((await firstAnswer(() => sayWord(w.orgId, w.sellerToken, pa.word('idle'), w.tillA.token))).status).toBe(200)
    expect(hubAnswering()).toBe(back)
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, why: ['hub_started'] })
    // Till B carries no device: its own page's first word since ends its hold, as row 40 says.
    await sayWord(w.orgId, w.sellerToken, pb.word('idle'), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!.sells).toBe(false)
    // Its page says its sale again, 10 s on: till A holds by it too, and after the 90 s by it alone.
    await at(back - T0 + 10_000)
    await sayWord(w.orgId, w.sellerToken, pb.word('sale', { sessionId: w.session }), w.tillB.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand', 'hub_started'])
    await at(back - T0 + WORD_LIFE_MS)
    await a.heartbeat()
    await b.heartbeat()
    await sayWord(w.orgId, w.sellerToken, pb.word('sale', { sessionId: w.session }), w.tillB.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    await sayWord(w.orgId, w.sellerToken, pb.word('idle'), w.tillB.token)
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('the same after a thaw: a till that carries a device holds the full 90 s, its own idle page\'s word or not', async () => {
    const w = await world()
    const a = await connect(w.tillA.token)
    const b = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await b.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    await sayWord(w.orgId, w.sellerToken, page().word('sale', { sessionId: w.session }), w.tillB.token)
    await freeze(w.org._id)
    try {
      await at(WORD_LIFE_MS + 1_000 + 3 * 60_000)
      const thawed = clock
      await thaw(w.org._id)
      await a.heartbeat()
      // Till A's idle page speaks first; till B's sale is said again only at its page's next beat.
      await sayWindowWord(page().word('idle'), w.tillA.token)
      expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, why: ['home_thawed'] })
      await at(thawed - T0 + WORD_LIFE_MS)
      await a.heartbeat()
      expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
    } finally {
      await unhome(w.org._id)
    }
  })

  it('a frozen org\'s tills stay on the reload list as their windows stood at their last beat, the hub\'s start meanwhile, until their first beat after the thaw', async () => {
    const w = await world()
    const a = await connect(w.tillA.token)
    const b = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await b.heartbeat()
    // Till A's page is of another build; till B's has never spoken.
    const pa = page('build-old')
    await sayWindowWord(pa.word('idle'), w.tillA.token)
    const listed = async () => [(await answer(w.orgId, w.tillA.desktopId))!.waitingForReload, (await answer(w.orgId, w.tillB.desktopId))!.waitingForReload]
    expect(await listed()).toEqual(['other_build', 'unheard'])
    await freeze(w.org._id)
    try {
      // Frozen 5 minutes, the hub starting again in the middle: the beats are refused, the windows read closed.
      for (let t = 30_000; t <= 5 * 60_000; t += 30_000) {
        await at(WORD_LIFE_MS + 1_000 + t)
        if (t === 150_000) setHubAnsweringSince(clock)
        await a.heartbeat()
        await b.heartbeat()
      }
      expect((await answer(w.orgId, w.tillA.desktopId))!.window.open).toBe(false)
      expect(await listed()).toEqual(['other_build', 'unheard'])
      // Writable again, before its shells' first beats: still listed.
      await at(WORD_LIFE_MS + 1_000 + 5 * 60_000 + 5_000)
      const thawed = clock
      await thaw(w.org._id)
      expect(await listed()).toEqual(['other_build', 'unheard'])
      // The first beats since: their windows as they are now, and the page's word, said again, as it is now.
      await at(thawed - T0 + 10_000)
      await a.heartbeat()
      await b.heartbeat()
      await sayWindowWord(pa.word('idle'), w.tillA.token)
      expect(await listed()).toEqual(['other_build', 'unheard'])
      // A till whose shell never beats again after the thaw drops from the list 90 s after it, as any gone till.
      await at(thawed - T0 + 10_000 + WORD_LIFE_MS + 1)
      expect(await listed()).toEqual([null, null])
    } finally {
      await unhome(w.org._id)
    }
  })

  it('a forward step of the server\'s clock is the hub\'s start: every till holds 90 s, its window read open or not', async () => {
    const w = await world()
    const a = await connect(w.tillA.token)
    const b = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await b.heartbeat()
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillA.token)
    const pb = page()
    await sayWord(w.orgId, w.sellerToken, pb.word('sale', { sessionId: w.session }), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!.why).toEqual(['sale_in_hand'])

    // A step within the bound is time passing, not a start.
    monoBehind += CLOCK_STEP_MS
    await at(WORD_LIFE_MS + 2_000 + CLOCK_STEP_MS)
    expect((await answer(w.orgId, w.tillB.desktopId))!.why).toEqual(['sale_in_hand'])
    expect(clockStepped()).toBeNull()
    // NTP steps the clock 5 minutes forward while 1 s passes: every word and beat reads 5 minutes old.
    monoBehind += 5 * 60_000 - 1_000
    await at(WORD_LIFE_MS + 2_000 + CLOCK_STEP_MS + 5 * 60_000)
    const step = clock
    const ansB = (await answer(w.orgId, w.tillB.desktopId))!
    expect(clockStepped()).toBe(step)
    expect(hubAnswering()).toBe(step)
    expect(ansB).toMatchObject({ sells: true, why: ['hub_started'], window: { open: false } })
    expect((await answer(w.orgId, w.tillA.desktopId))!).toMatchObject({ sells: true, why: ['hub_started'], window: { open: false } })
    // The shells beat and the page says its sale again: held by it.
    await at(step - T0 + 5_000)
    await a.heartbeat()
    await b.heartbeat()
    await sayWord(w.orgId, w.sellerToken, pb.word('sale', { sessionId: w.session }), w.tillB.token)
    expect((await answer(w.orgId, w.tillB.desktopId))!.why).toEqual(['sale_in_hand'])
    // Its "done", 90 s after the step: till B is free; till A, whose page says its idle word, too.
    await at(step - T0 + WORD_LIFE_MS)
    await a.heartbeat()
    await b.heartbeat()
    await sayWord(w.orgId, w.sellerToken, pb.word('idle'), w.tillB.token)
    await sayWord(w.orgId, w.sellerToken, page().word('idle'), w.tillA.token)
    for (const id of [w.tillA.desktopId, w.tillB.desktopId]) expect((await answer(w.orgId, id))!.sells).toBe(false)
  })
})

describe('the sixth review: the till\'s route keeps the device, the reload list after a thaw and after a start', () => {
  it('till B\'s sale on till A\'s device, the person\'s route then failing for good: the till\'s route keeps the device, and till A stays held', async () => {
    const w = await world()
    const a = await connect(w.tillA.token)
    const b = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await b.heartbeat()
    await sayWindowWord(page().word('idle'), w.tillA.token)
    // The order of a till's window: the till's route first, then the person's, which names the device.
    const pb = page()
    expect((await sayWindowWord(pb.word('sale', { sessionId: w.session }), w.tillB.token)).body).toMatchObject({ taken: true })
    expect((await sayWord(w.orgId, w.sellerToken, pb.word('sale', { sessionId: w.session }), w.tillB.token)).body).toMatchObject({ taken: true })
    expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    // The seller's session lapses: their route fails for good, the till's route says the sale on, every 30 s.
    for (let t = 30_000; t <= 3 * WORD_LIFE_MS; t += 30_000) {
      await at(WORD_LIFE_MS + 1_000 + t)
      await a.heartbeat()
      await b.heartbeat()
      expect((await sayWindowWord(pb.word('sale', { sessionId: w.session }), w.tillB.token)).body).toMatchObject({ taken: true })
      expect((await sayWord(w.orgId, 'not.a.bearer', pb.word('sale', { sessionId: w.session }), w.tillB.token)).status).toBe(401)
      expect((await answer(w.orgId, w.tillA.desktopId))!.why).toEqual(['sale_in_hand'])
    }
    // Its "done" on the till's route clears the device: till A is free.
    await sayWindowWord(pb.word('idle'), w.tillB.token)
    const kept: any = await Desktop.findById(w.tillB.desktopId).lean()
    expect(kept.lastPresence.words.find((x: any) => x.load === pb.load)).toMatchObject({ state: 'idle', deviceIds: [] })
    expect((await answer(w.orgId, w.tillA.desktopId))!.sells).toBe(false)
  })

  it('an idle page that spoke before a freeze, the hub started during it: right after the first beat since the thaw it is not listed, until one idle period after the thaw', async () => {
    const w = await world()
    const a = await connect(w.tillA.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    const pa = page()
    await sayWindowWord(pa.word('idle'), w.tillA.token)
    const listed = async () => (await answer(w.orgId, w.tillA.desktopId))!.waitingForReload
    expect(await listed()).toBeNull()
    await freeze(w.org._id)
    try {
      // Frozen 5 minutes, the hub starting again in the middle: its page's words are refused meanwhile.
      for (let t = 30_000; t <= 5 * 60_000; t += 30_000) {
        await at(WORD_LIFE_MS + 1_000 + t)
        if (t === 150_000) setHubAnsweringSince(clock)
        await a.heartbeat()
      }
      expect(await listed()).toBeNull()
      await at(WORD_LIFE_MS + 1_000 + 5 * 60_000 + 5_000)
      const thawed = clock
      await thaw(w.org._id)
      // The first beat since the thaw, its page's word not yet said again: not listed.
      await at(thawed - T0 + 1_000)
      await a.heartbeat()
      expect(await listed()).toBeNull()
      await at(thawed - T0 + 31_000)
      await a.heartbeat()
      await at(thawed - T0 + 61_000)
      await a.heartbeat()
      await at(thawed - T0 + UNHEARD_LISTED_AFTER_MS - 1)
      expect(await listed()).toBeNull()
      // A page that has not spoken one idle period after the thaw is listed; its word ends it.
      await at(thawed - T0 + UNHEARD_LISTED_AFTER_MS)
      expect(await listed()).toBe('unheard')
      await sayWindowWord(pa.word('idle'), w.tillA.token)
      expect(await listed()).toBeNull()
    } finally {
      await unhome(w.org._id)
    }
  })

  it('after the hub\'s start or a reconnect after more than 90 s, a page whose known build is not the one served is listed at once; only an unheard one waits', async () => {
    const w = await world()
    let a = await connect(w.tillA.token)
    let b = await connect(w.tillB.token)
    await at(WORD_LIFE_MS + 1_000)
    await a.heartbeat()
    await b.heartbeat()
    await sayWindowWord(page('build-old').word('idle'), w.tillA.token)
    await sayWindowWord(page().word('idle'), w.tillB.token)
    const listed = async () => [(await answer(w.orgId, w.tillA.desktopId))!.waitingForReload, (await answer(w.orgId, w.tillB.desktopId))!.waitingForReload]
    expect(await listed()).toEqual(['other_build', null])
    // The hub starts again: neither page has spoken since. Till A's is of another build, by what the row knows.
    await at(WORD_LIFE_MS + 2_000)
    setHubAnsweringSince(clock)
    expect(await listed()).toEqual(['other_build', null])
    // One idle period on and neither has spoken: both unheard.
    await at(WORD_LIFE_MS + 2_000 + 30_000)
    await a.heartbeat()
    await b.heartbeat()
    await at(WORD_LIFE_MS + 2_000 + UNHEARD_LISTED_AFTER_MS)
    expect(await listed()).toEqual(['unheard', 'unheard'])
    // Their pages speak; then both shells are away 5 minutes and reconnect: their windows open anew.
    await sayWindowWord(page('build-old').word('idle'), w.tillA.token)
    await sayWindowWord(page().word('idle'), w.tillB.token)
    expect(await listed()).toEqual(['other_build', null])
    await a.close()
    await b.close()
    await at(WORD_LIFE_MS + 2_000 + UNHEARD_LISTED_AFTER_MS + 5 * 60_000)
    a = await connect(w.tillA.token)
    b = await connect(w.tillB.token)
    await a.heartbeat()
    await b.heartbeat()
    expect(await listed()).toEqual(['other_build', null])
  })
})
