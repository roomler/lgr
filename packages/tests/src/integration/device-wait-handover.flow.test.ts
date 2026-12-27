/**
 * FR-20.136 (B50 step 3, #1281): a sale gives a device that left a few seconds across a handover too. Two real API processes on one
 * database, as the supervisor has them (B51, B52): one serves and holds the till's bridge, one stands by; the first is stopped, or
 * ended hard, and the second is told to serve. The till's bridge comes back when the test says so.
 *
 * What the supervisor adds, its ingress and its own order: `two-real/`.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { forgetAllHomes } from 'db/home/home'
import { FiscalDevice, FiscalPresence, Invoice, Org, OrgHome, POSSession, Sequence, StockLevel } from 'db/models'
import { BRIDGE_HOLD_MS, justLost } from 'fiscal/bridge-hold'
import { tokenize } from 'services/biz/auth.service'
import { getNextNumber } from 'services/biz/sequence.service'
import { DEAD_MS, POD_ID, claimPresence, freeRowsOfTheGone, heartbeatPresence } from 'services/biz/fiscal-presence.service'
import { getRepos } from 'services/context'
import { setupTestDB, teardownTestDB, clearCollections, testDbUri } from '../setup'
import { createTestFiscalDevice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { startNode, type Node } from '../two-node/harness'

const NODE_ID = 'master-devicewaitflow23'
const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const [SECRET, KEY] = [random(), random()]
const FRONT = { 'x-lgr-front': SECRET, 'x-lgr-source': 'console' }

let scratch: string
let sockets = 0
const nodes: Api[] = []
const bridges: WebSocket[] = []

interface Api { node: Node; socket: string; pid: number }

beforeAll(async () => {
  await setupTestDB()
  scratch = mkdtempSync(join(tmpdir(), 'lgr-dw-'))
}, 60_000)
afterAll(async () => {
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  await teardownTestDB()
}, 60_000)
afterEach(async () => {
  for (const b of bridges.splice(0)) b.close()
  await Promise.all(nodes.splice(0).map(n => n.node.kill()))
  await clearCollections()
}, 60_000)

async function until<T>(what: string, f: () => Promise<T | false | null | undefined>, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; ;) {
    const v = await f()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(50)
  }
}

const control = (api: Pick<Api, 'socket'>, path: string, method = 'GET') =>
  fetch(`http://lgr-api${path}`, { method, unix: api.socket, headers: { 'x-lgr-front': SECRET } } as any)

async function start(env: Record<string, string> = {}): Promise<Api> {
  const socket = join(scratch, `${++sockets}.sock`)
  const node = await startNode('master', scratch, {
    mongoUri: testDbUri(),
    env: {
      JWT_SECRET: KEY, LGR_FRONT_SECRET: SECRET, LGR_CONTROL_SOCKET: socket, LGR_NODE_ID: NODE_ID, LGR_STOP_WAIT_MS: '3000',
      SESSION_AUTO_CLOSE_BRIDGE_GRACE_MS: '0', SESSION_AUTO_CLOSE_INTERVAL_MS: '0', ...env,
    },
    probeHeaders: FRONT,
  })
  const api = { node, socket, pid: 0 }
  nodes.push(api)
  api.pid = (await (await control(api, '/status')).json() as any).pid
  return api
}

/** One that stands by beside the one that serves, and has passed its check of itself. */
async function standsBy(env: Record<string, string> = {}): Promise<Api> {
  const api = await start({ LGR_API_MODE: 'standby', LGR_MIGRATIONS_CONTRACT: 'hold', LGR_SERVER_VERSION: '9.9.9', ...env })
  let said: any
  await until('the standby to pass its check', async () => (said = (await (await control(api, '/status')).json() as any).standby)?.check?.ok, 60_000)
    .catch(e => { throw new Error(`${e.message}: ${JSON.stringify(said?.check?.problems)}`) })
  return api
}

/** As the supervisor stops it (SIGTERM ends Bun at once on Windows). */
async function stops(api: Api): Promise<void> {
  expect((await control(api, '/stop', 'POST')).status).toBe(202)
  await api.node.exited
}

async function isToldToServe(api: Api): Promise<any> {
  const word = await (await control(api, '/serve', 'POST')).json() as any
  expect(word).toMatchObject({ serving: true, atWord: { schedulers: 0, devicesOpen: 0 } })
  return word
}

/** A shop with one till, its session open, homed on the server. */
async function shop() {
  const org = await createTestOrg()
  const warehouse = await createTestWarehouse(org._id)
  const user = await createTestUser(org._id, { operatorCode: '0001', role: 'admin' } as any)
  const product = await createTestProduct(org._id, { sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, product._id, warehouse._id, { quantity: 100 })
  const device = await createTestFiscalDevice(org._id, warehouse._id, { name: 'Eltrade A3', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser', status: 'offline' } as any)
  const orgId = String(org._id)
  const session = await getRepos().posSessions.create({
    orgId, warehouseId: String(warehouse._id), cashierId: String(user._id), sessionNumber: await getNextNumber(orgId, 'POS', 6),
    openedAt: new Date(Date.now() - 3 * 3600_000), status: 'open', openingBalance: 0, currency: 'EUR', totalSales: 0, totalReturns: 0, totalCash: 0, totalCard: 0, transactionCount: 0,
  } as any)
  const token: string = await (new Elysia().use(jwt({ name: 'jwt', secret: KEY })) as any).decorator.jwt.sign(await tokenize(user) as any)
  // Last: from here on only the server writes it.
  await OrgHome.create({ orgId: org._id, home: NODE_ID, epoch: 1, state: 'active', since: new Date() } as any)
  const sim = new EltradeSimulator()

  /** The till's page: its bridge, and the code it is closed with. */
  const bridge = async (api: Api) => {
    const ws = new WebSocket(`${api.node.url.replace('http', 'ws')}/ws/fiscal-bridge`, { headers: FRONT } as any)
    bridges.push(ws)
    const closed = new Promise<number>(r => { ws.onclose = e => r(e.code) })
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify({ type: 'fiscal:bridge:register', deviceNumber: 'ED123456', orgId, token, instanceId: 'tab-1' }))
      ws.onmessage = async e => {
        const m = JSON.parse(String(e.data))
        if (m.type === 'fiscal:bridge:registered') resolve()
        if (m.type === 'fiscal:bridge:error') reject(new Error(m.message))
        if (m.type !== 'fiscal:command') return
        const frame = await sim.exchange(Buffer.from(m.frame, 'base64'))
        ws.send(JSON.stringify({ type: 'fiscal:response', commandId: m.commandId, frame: frame.toString('base64') }))
      }
    })
    return { closed }
  }
  const sell = async (api: Api) => {
    const at = Date.now()
    const res = await fetch(`${api.node.url}/api/org/${orgId}/trade/pos/session/${session.id}/transaction`, {
      method: 'POST',
      headers: { ...FRONT, 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({
        type: 'sale',
        lines: [{ productId: String(product._id), name: 'Болт DIN 933 М8Х25', quantity: 2, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 20 }],
        subtotal: 20, discountTotal: 0, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }], changeDue: 0,
      }),
    })
    return { status: res.status, json: await res.json().catch(() => null) as any, ms: Date.now() - at }
  }
  /** A person's Connect of a printer on the network. */
  const connect = (api: Api) => fetch(`${api.node.url}/api/org/${orgId}/fiscal/device/${device._id}/connect`, { method: 'POST', headers: { ...FRONT, 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}' })
  /** What a sale writes. */
  const wrote = async () => ({
    sales: await Invoice.countDocuments({ orgId }),
    numbers: (await Sequence.find({ orgId }).lean().exec() as any[]).map(s => `${s.prefix ?? s._id} ${s.lastNumber ?? s.current ?? JSON.stringify(s)}`).sort(),
    stock: (await StockLevel.find({ orgId }).lean().exec() as any[]).map(s => s.quantity),
    session: ((s: any) => [s.transactionCount, s.totalCash])(await POSSession.findById(session.id).lean().exec()),
    receipts: sim.receipts.length,
  })
  const device$ = async (): Promise<any> => FiscalDevice.findById(device._id).lean().exec()
  return { orgId, sessionId: String(session.id), deviceId: String(device._id), sim, bridge, connect, sell, wrote, device: device$ }
}
type Shop = Awaited<ReturnType<typeof shop>>

/** The rows' last heartbeat is as old as after a stop that hung and a word that took its time (the page's row 9). */
const lapse = () => FiscalPresence.updateMany({}, { $set: { heartbeatAt: new Date(Date.now() - DEAD_MS - 10_000) } }).exec()

/** A sale sent the moment the API serves, and the till's bridge back `ms` after it. */
async function sellsBeforeItsBridge(w: Shop, api: Api, ms: number) {
  const sale = w.sell(api)
  await Bun.sleep(ms)
  await w.bridge(api)
  return sale
}

describe('FR-20.136: a sale that reaches the next API before its device', () => {
  it('after a stop: the device back 2 s later gives one sale and one receipt; back 6 s later, a refusal with nothing written, and the next press sells', async () => {
    const w = await shop()
    const first = await start()
    const { closed } = await w.bridge(first)
    const second = await standsBy()
    await stops(first)
    expect(await closed).toBe(1012)
    await isToldToServe(second)

    const sale = await sellsBeforeItsBridge(w, second, 2_000)
    expect(sale).toMatchObject({ status: 200, json: { transaction: { fiscalReceiptNumber: '0000101' } } })
    expect(sale.ms).toBeGreaterThan(1_900)
    expect(await w.wrote()).toMatchObject({ sales: 1, receipts: 1 })

    const third = await standsBy()
    await stops(second)
    await isToldToServe(third)
    const before = await w.wrote()
    const refused = await sellsBeforeItsBridge(w, third, BRIDGE_HOLD_MS + 1_000)
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(refused.ms).toBeGreaterThan(BRIDGE_HOLD_MS - 100)
    expect(refused.ms).toBeLessThan(BRIDGE_HOLD_MS + 1_000)
    expect(await w.wrote()).toEqual(before)
    expect(await w.sell(third)).toMatchObject({ status: 200 })
    expect(await w.wrote()).toMatchObject({ sales: 2, receipts: 2 })
  }, 240_000)

  it('after a hard end, however long before the word: the rows it left are freed and their devices lost, and a sale waits as after a stop', async () => {
    const w = await shop()
    const first = await start()
    await w.bridge(first)
    const second = await standsBy()
    await first.node.kill()
    expect(await FiscalPresence.countDocuments({ podId: `${hostname()}#${first.pid}` })).toBe(1)
    await lapse()
    expect((await w.device()).bridgeLostAt).toBeUndefined()

    const told = Date.now()
    await isToldToServe(second)
    const sale = await sellsBeforeItsBridge(w, second, 2_000)
    expect(sale).toMatchObject({ status: 200, json: { transaction: { fiscalReceiptNumber: '0000101' } } })
    expect(sale.ms).toBeGreaterThan(1_900)
    expect(await w.wrote()).toMatchObject({ sales: 1, receipts: 1 })
    const { bridgeLostAt } = await w.device()
    expect(justLost(bridgeLostAt)).toBe(true)
    expect(+bridgeLostAt).toBeGreaterThanOrEqual(told - 1_000)
    expect((await FiscalPresence.find().lean().exec() as any[]).map(r => r.podId)).toEqual([`${hostname()}#${second.pid}`])
  }, 240_000)

  it('the rows go before the word: and their devices are marked before it', async () => {
    const w = await shop()
    const first = await start()
    await w.bridge(first)
    const second = await standsBy()
    await first.node.kill()
    const word = await isToldToServe(second)
    expect(await FiscalPresence.countDocuments()).toBe(0)
    // The word is `since`; what follows it (`afterWord`) runs on a later turn of the loop.
    expect(+(await w.device()).bridgeLostAt).toBeLessThan(+new Date(word.since))
  }, 240_000)

  it('a serve that is refused leaves the row and the device as they were; told again once it can, it frees them', async () => {
    const w = await shop()
    const first = await start()
    await w.bridge(first)
    const second = await standsBy()
    await first.node.kill()
    // Its check of itself passed; an index its serve would have to build over documents is gone since.
    await Org.collection.dropIndex('slug_1')
    try {
      const refused = await (await control(second, '/serve', 'POST')).json() as any
      expect(refused).toMatchObject({ serving: false })
      expect(refused.error).toContain('slug_1')
      expect((await FiscalPresence.find().lean().exec() as any[]).map(r => r.podId)).toEqual([`${hostname()}#${first.pid}`])
      expect((await w.device()).bridgeLostAt).toBeUndefined()
    } finally {
      await Org.createIndexes()
    }
    await isToldToServe(second)
    expect(await FiscalPresence.countDocuments()).toBe(0)
    expect(justLost((await w.device()).bridgeLostAt)).toBe(true)
  }, 240_000)

  it('ended between the freeing and its word: a sale waits at the API that starts next by itself, and at one told to serve after it', async () => {
    const w = await shop()
    const first = await start()
    await w.bridge(first)
    const second = await standsBy()
    await first.node.kill()
    await lapse()
    let word: unknown
    const asked = control(second, '/serve', 'POST').then(async r => { word = await r.json() }, () => { word = 'cut' })
    while (word === undefined && await FiscalPresence.countDocuments()) { /* asked as fast as the database answers: the word follows at once */ }
    process.kill(second.pid, 'SIGKILL')
    await asked
    await second.node.exited
    expect(word).toBe('cut')

    const third = await start()
    expect(await sellsBeforeItsBridge(w, third, 2_000)).toMatchObject({ status: 200 })
    expect(await w.wrote()).toMatchObject({ sales: 1, receipts: 1 })
    const fourth = await standsBy()
    await third.node.kill()
    await isToldToServe(fourth)
    expect(await sellsBeforeItsBridge(w, fourth, 1_000)).toMatchObject({ status: 200 })
    expect(await w.wrote()).toMatchObject({ sales: 2, receipts: 2 })
  }, 240_000)
})

describe('FR-20.136: an API that starts by itself after one that was ended hard', () => {
  it('frees the rows it left and marks their devices before its port opens, however long after: a sale waits, with one receipt', async () => {
    const w = await shop()
    const first = await start()
    await w.bridge(first)
    await first.node.kill()
    await lapse()
    const next = await start()
    expect(await FiscalPresence.countDocuments()).toBe(0)
    const listens = next.node.log().split('\n').find(l => l.includes('LGR Unified running at'))
    expect(+(await w.device()).bridgeLostAt).toBeLessThanOrEqual(JSON.parse(listens!).time)
    const sale = await sellsBeforeItsBridge(w, next, 2_000)
    expect(sale).toMatchObject({ status: 200, json: { transaction: { fiscalReceiptNumber: '0000101' } } })
    expect(sale.ms).toBeGreaterThan(1_900)
    expect(await w.wrote()).toMatchObject({ sales: 1, receipts: 1 })
  }, 240_000)

  it('leaves the row and the device of one that still runs: that one sells on', async () => {
    const w = await shop()
    const first = await start()
    const { closed } = await w.bridge(first)
    await start()
    expect((await FiscalPresence.find().lean().exec() as any[]).map(r => r.podId)).toEqual([`${hostname()}#${first.pid}`])
    expect((await w.device()).bridgeLostAt).toBeUndefined()
    expect(await w.sell(first)).toMatchObject({ status: 200 })
    expect(await Promise.race([closed, Bun.sleep(6_000).then(() => 'open')])).toBe('open')
  }, 240_000)

  it('a printer the server held over TCP: a sale at once waits until this one has opened it, never on two connections', async () => {
    const w = await shop()
    let [open, most] = [0, 0]
    const printer = createServer(sock => {
      most = Math.max(most, ++open)
      sock.on('close', () => { open-- })
      sock.on('error', () => { /* its API was ended: the close follows */ })
      sock.on('data', async d => { const a = await w.sim.exchange(Buffer.from(d)); if (a) sock.write(a) })
    })
    await new Promise<void>(r => printer.listen(0, '127.0.0.1', r))
    try {
      const env = { NODE_ENV: 'test', FISCAL_TCP_ALLOW_LOOPBACK: '1' }
      await FiscalDevice.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.deviceId) }, { $set: { connectionType: 'tcp', connectionParams: { ip: '127.0.0.1', tcpPort: (printer.address() as AddressInfo).port } } })
      const first = await start(env)
      expect((await w.connect(first)).status).toBe(200)
      expect(await w.sell(first)).toMatchObject({ status: 200 })
      await first.node.kill()
      const sale = await w.sell(await start(env))
      expect(sale).toMatchObject({ status: 200 })
      expect(sale.json.transaction.fiscalReceiptNumber).toBeTruthy()
      expect(await w.wrote()).toMatchObject({ sales: 2, receipts: 2 })
      expect(most).toBe(1)
    } finally {
      printer.close()
    }
  }, 240_000)
})

describe('FR-9.11 across a handover: the minutes a till has to come back', () => {
  const GRACE_MS = 5_000

  it('count from the word to serve: an API that stood by for longer owes no Z of a till that is on its way back', async () => {
    const w = await shop()
    const first = await start()
    await w.bridge(first)
    const second = await standsBy({ SESSION_AUTO_CLOSE_INTERVAL_MS: '300', SESSION_AUTO_CLOSE_BRIDGE_GRACE_MS: String(GRACE_MS) })
    await Bun.sleep(GRACE_MS)
    await stops(first)
    // The org's time has passed: the first pass of the new API may close the session. By the driver: its home is the server.
    const time = new Date(Date.now() - 3600_000).toLocaleTimeString('en-GB', { timeZone: 'Europe/Sofia', hour: '2-digit', minute: '2-digit' })
    await Org.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.orgId) }, { $set: { 'settings.cashRegister.autoClose': { enabled: true, time }, 'settings.timezone': 'Europe/Sofia' } })
    const word = await isToldToServe(second)

    const closed: any = await until('the session to close', async () => { const s: any = await POSSession.findById(w.sessionId).lean().exec(); return s.status === 'closed' && s })
    expect(+closed.closedAt - +new Date(word.since)).toBeGreaterThanOrEqual(GRACE_MS)
    expect(closed.fiscalStatus).toBe('owed')
    expect(second.node.log()).toContain('bridges_returning')
  }, 240_000)
})

describe('the rows an API that is gone left', () => {
  const node = { ...config.node }
  let gone = ''
  let runs: ReturnType<typeof Bun.spawn>
  const HOME = 'master-devicewaitflow23'

  beforeAll(async () => {
    const child = Bun.spawn([process.execPath, '-e', '0'])
    await child.exited
    gone = `${hostname()}#${child.pid}`
    runs = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(120_000)'])
  })
  afterAll(() => { runs.kill() })
  afterEach(() => { Object.assign(config.node, node); forgetAllHomes() })

  /** A device with the row of `podId`; what stands of both, asked later. */
  async function heldBy(podId: string, row: object = {}, home = HOME) {
    const org = await createTestOrg()
    const device = await createTestFiscalDevice(org._id, (await createTestWarehouse(org._id))._id, { deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser' } as any)
    await FiscalPresence.create({
      orgId: org._id, deviceNumber: 'ED123456', deviceId: device._id, kind: 'user', label: 'till', instanceId: 'tab-1', podId, connId: `c-${device._id}`, connectedAt: new Date(), heartbeatAt: new Date(), ...row,
    } as any)
    await OrgHome.create({ orgId: org._id, home, epoch: 1, state: 'active', since: new Date() } as any)
    return {
      orgId: String(org._id), deviceId: String(device._id), connId: `c-${device._id}`,
      now: async () => ({
        row: await FiscalPresence.countDocuments({ deviceId: device._id }),
        lost: !!(await FiscalDevice.findById(device._id).lean().exec() as any).bridgeLostAt,
      }),
    }
  }
  const onAMaster = () => { Object.assign(config.node, { role: 'master', id: HOME }); forgetAllHomes() }

  it('go, and their devices are lost; a row of any process that may run stays, and nothing is said of its device', async () => {
    const left = await heldBy(gone)
    const lapsed = await heldBy(gone, { heartbeatAt: new Date(Date.now() - 2 * DEAD_MS) })
    // Asked to let go, by a revocation: that till is not coming back. And one the server held over TCP, which has its own mark.
    const evicted = await heldBy(gone, { evict: { reason: 'desktop_revoked', at: new Date() } })
    const server = await heldBy(gone, { kind: 'server', instanceId: undefined })
    const ofAnotherHome = await heldBy(gone, {}, 'master-elsewhere0000001')
    const stay = [await heldBy(`${hostname()}#${runs.pid}`), await heldBy(`another-host#${gone.split('#')[1]}`), await heldBy(POD_ID), await heldBy(hostname())]
    onAMaster()

    expect(await freeRowsOfTheGone()).toBe(5)
    for (const d of [left, lapsed]) expect(await d.now()).toEqual({ row: 0, lost: true })
    for (const d of [evicted, server, ofAnotherHome]) expect(await d.now()).toEqual({ row: 0, lost: false })
    for (const d of stay) expect(await d.now()).toEqual({ row: 1, lost: false })
    expect(await freeRowsOfTheGone()).toBe(0)
  }, 60_000)

  it('stay on global, whose processes know nothing of each other', async () => {
    const left = await heldBy(gone, {}, 'global')
    expect(await freeRowsOfTheGone()).toBe(0)
    expect(await left.now()).toEqual({ row: 1, lost: false })
  }, 60_000)

  it('one a till claims while they go is the till\'s; and the last heartbeat of the process that is gone puts none back', async () => {
    const [back, away] = [await heldBy(gone), await heldBy(gone)]
    onAMaster()
    const mark = FiscalDevice.updateMany
    ;(FiscalDevice as any).updateMany = function (this: any, ...args: any[]) {
      const query = (mark as any).apply(this, args)
      const exec = query.exec.bind(query)
      // Between the read of the rows and their end.
      query.exec = async () => {
        expect((await claimPresence({ orgId: back.orgId, deviceNumber: 'ED123456', deviceId: back.deviceId }, { kind: 'user', label: 'till', instanceId: 'tab-1' }, { connId: 'new' })).ok).toBe(true)
        return exec()
      }
      return query
    }
    try {
      expect(await freeRowsOfTheGone()).toBe(1)
    } finally {
      ;(FiscalDevice as any).updateMany = mark
    }
    expect(await FiscalPresence.findOne({ deviceId: back.deviceId }).lean().exec()).toMatchObject({ connId: 'new', podId: POD_ID })
    expect(await heartbeatPresence([{ orgId: away.orgId, deviceNumber: 'ED123456', connId: away.connId }])).toMatchObject([{ reason: 'released' }])
    expect(await away.now()).toEqual({ row: 0, lost: true })
  }, 60_000)
})
