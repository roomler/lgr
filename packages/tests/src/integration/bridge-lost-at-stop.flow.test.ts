/**
 * #1520: the API that stops marks the devices of its bridges as lost (`FiscalDevice.bridgeLostAt`), so a sale the API
 * after it is handed waits for its printer (#869, `fiscal/bridge-hold.ts`) instead of being booked with no fiscal receipt.
 *
 * It did not. Bun fires a socket's close event INSIDE `ws.close()`, so the stop's own close was recorded by the event's
 * call of `handleClose`, which nobody awaits; the stop's awaited call found nothing left to do, and the process ended
 * within milliseconds, before the device row was written. A stand-in socket fires no such event, which is why every test
 * with one was green: these use a real listener and real sockets, and the last one two real processes.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { FiscalDevice, FiscalPresence, Invoice, OrgHome } from 'db/models'
import { BRIDGE_HOLD_MS, justLost } from 'fiscal/bridge-hold'
import { tokenize } from 'services/biz/auth.service'
import { getRepos } from 'services/context'
import { getNextNumber } from 'services/biz/sequence.service'
import { setupTestDB, teardownTestDB, clearCollections, testDbUri } from '../setup'
import {
  createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse, createTestFiscalDevice, allowSalesWithoutPrinter,
} from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { startNode, type Node } from '../two-node/harness'
import { closeAllBridges, handleClose, handleMessage, setupFiscalBridgeWS } from '../../../api/src/websocket/fiscal-bridge'

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const signerOf = (secret: string) => (new Elysia().use(jwt({ name: 'jwt', secret })) as any).decorator.jwt

const clients: WebSocket[] = []
let app: Elysia
let scratch: string

beforeAll(async () => {
  await setupTestDB()
  scratch = mkdtempSync(join(tmpdir(), 'lgr-bl-'))
  app = new Elysia()
  setupFiscalBridgeWS(app)
  app.listen({ port: 0, hostname: '127.0.0.1' })
}, 60_000)
afterAll(async () => {
  await closeAllBridges() // and the heartbeat `setupFiscalBridgeWS` started
  app.server?.stop(true)
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  await teardownTestDB()
}, 60_000)
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  await closeAllBridges()
  await clearCollections()
}, 30_000)

/** A till that sells on an Eltrade its browser bridges: its session open, stock on the shelf. */
async function tillWorld() {
  const org = await createTestOrg()
  const warehouse = await createTestWarehouse(org._id)
  const user = await createTestUser(org._id, { operatorCode: '0001', role: 'admin' } as any)
  const product = await createTestProduct(org._id, { sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, product._id, warehouse._id, { quantity: 100 })
  const device = await createTestFiscalDevice(org._id, warehouse._id, {
    name: 'Eltrade A3', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser', status: 'offline',
  } as any)
  return { org, warehouse, user, product, device, orgId: String(org._id), deviceId: String(device._id), deviceNumber: 'ED123456' }
}
type Till = Awaited<ReturnType<typeof tillWorld>>

const registration = (w: Till, token: string) => ({ type: 'fiscal:bridge:register', deviceNumber: w.deviceNumber, orgId: w.orgId, token, instanceId: 'tab-1' })
const stored = async (w: Till): Promise<any> => FiscalDevice.findById(w.deviceId).lean().exec()

/** The till's bridge over a real socket, its device played by `sim`. Resolves once the hub answered that it is registered. */
function bridge(w: Till, url: string, token: string, sim: EltradeSimulator, headers: Record<string, string> = {}) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/ws/fiscal-bridge`, { headers } as any)
  clients.push(ws)
  const closed = new Promise<number>(r => { ws.onclose = e => r(e.code) })
  const registered = new Promise<void>((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify(registration(w, token)))
    ws.onmessage = async e => {
      const m = JSON.parse(String(e.data))
      if (m.type === 'fiscal:bridge:registered') resolve()
      if (m.type === 'fiscal:bridge:error') reject(new Error(m.message))
      if (m.type === 'fiscal:command') {
        const frame = await sim.exchange(Buffer.from(m.frame, 'base64'))
        ws.send(JSON.stringify({ type: 'fiscal:response', commandId: m.commandId, frame: frame.toString('base64') }))
      }
    }
  })
  return { registered, closed }
}

/** A stand-in socket (`bridge-hold.flow.test.ts`): `onClose` runs inside `close()`, as Bun's close event does. */
function fakeWs(onClose: () => void = () => {}) {
  const sent: any[] = []
  return { raw: { id: Math.random() }, sent, send: (s: string) => { sent.push(JSON.parse(s)) }, close: () => onClose() }
}

describe('#1520: the stop has marked every bridge\'s device lost before it goes on', () => {
  it('over a real socket, whose close event runs inside the close', async () => {
    const w = await tillWorld()
    const b = bridge(w, `http://127.0.0.1:${app.server!.port}`, await signerOf(config.jwt.secret).sign(await tokenize(w.user) as any), new EltradeSimulator())
    await b.registered
    expect((await stored(w)).bridgeLostAt).toBeUndefined()

    expect(await closeAllBridges()).toBe(1)

    // Read once, at once: the stop closes the database next.
    const row = await stored(w)
    expect(justLost(row.bridgeLostAt)).toBe(true)
    expect(row.status).toBe('offline')
    expect(await FiscalPresence.countDocuments()).toBe(0)
    expect(await b.closed).toBe(1012)
  })

  it('and before its presence row goes: another process never finds the device unheld and not marked', async () => {
    const w = await tillWorld()
    let seen: Promise<any> | undefined
    // The close comes right after the row's release: what a sale on another pod would read then.
    const ws = fakeWs(() => { seen ??= Promise.all([FiscalPresence.countDocuments().exec(), stored(w)]) })
    await handleMessage(ws, registration(w, await signerOf(config.jwt.secret).sign(await tokenize(w.user) as any)))
    expect(ws.sent.some(m => m.type === 'fiscal:bridge:registered')).toBe(true)

    await closeAllBridges()

    const [rows, row] = await seen!
    expect(rows).toBe(0)
    expect(justLost(row.bridgeLostAt)).toBe(true)
  })

  /** The stop's own order, told by the database: what `FiscalPresence` and the device rows say as each write arrives. */
  it('the mark is written first, and only then is the presence freed', async () => {
    const w = await tillWorld()
    await handleMessage(fakeWs(), registration(w, await signerOf(config.jwt.secret).sign(await tokenize(w.user) as any)))
    const markedAtRelease: boolean[] = []
    const release = FiscalPresence.deleteOne
    ;(FiscalPresence as any).deleteOne = function (this: any, ...args: any[]) {
      const query = (release as any).apply(this, args)
      const exec = query.exec.bind(query)
      query.exec = async () => { markedAtRelease.push(justLost((await stored(w)).bridgeLostAt)); return exec() }
      return query
    }
    try {
      await closeAllBridges()
    } finally {
      ;(FiscalPresence as any).deleteOne = release
    }

    expect(markedAtRelease[0]).toBe(true)
  })

  it('all bridges are closed at once: one whose device is slow to be marked holds back no other', async () => {
    const [a, b] = [await tillWorld(), await tillWorld()]
    const closed: string[] = []
    const token = async (w: Till) => signerOf(config.jwt.secret).sign(await tokenize(w.user) as any)
    await handleMessage(fakeWs(() => { closed.push('a') }), registration(a, await token(a)))
    await handleMessage(fakeWs(() => { closed.push('b') }), registration(b, await token(b)))

    // The first one's mark waits until the second is closed. One after the other, that never comes.
    const until = async (done: () => boolean) => { for (let i = 0; i < 150 && !done(); i++) await Bun.sleep(10); return done() }
    let otherClosedMeanwhile: boolean | undefined
    const devices = getRepos().fiscalDevices as any
    const update = devices.updateInOrg
    devices.updateInOrg = async function (this: any, ...args: any[]) {
      if (JSON.stringify(args).includes(a.deviceId) && otherClosedMeanwhile === undefined) otherClosedMeanwhile = await until(() => closed.includes('b'))
      return update.apply(this, args)
    }
    try {
      expect(await closeAllBridges()).toBe(2)
    } finally {
      devices.updateInOrg = update
    }

    expect(otherClosedMeanwhile).toBe(true)
    expect(closed).toEqual(['b', 'a'])
  })

  it('a bridge that dropped by itself just before the stop is recorded too', async () => {
    const w = await tillWorld()
    const ws = fakeWs()
    await handleMessage(ws, registration(w, await signerOf(config.jwt.secret).sign(await tokenize(w.user) as any)))
    void handleClose(ws)

    expect(await closeAllBridges()).toBe(0)

    expect(justLost((await stored(w)).bridgeLostAt)).toBe(true)
  })
})

describe('#1520: a sale held through a restart of the API', () => {
  const NODE_ID = 'master-bridgeloststop23'
  const SECRET = random()
  const KEY = random()
  const FRONT = { 'x-lgr-front': SECRET, 'x-lgr-source': 'console' }

  const start = (socket: string) => startNode('master', scratch, {
    mongoUri: testDbUri(),
    env: { JWT_SECRET: KEY, LGR_FRONT_SECRET: SECRET, LGR_CONTROL_SOCKET: socket, LGR_NODE_ID: NODE_ID, LGR_STOP_WAIT_MS: '3000' },
    probeHeaders: FRONT,
  })
  /** As the supervisor stops it (SIGTERM ends Bun at once on Windows). */
  async function stop(node: Node, socket: string) {
    const res = await fetch('http://lgr-api/stop', { method: 'POST', unix: socket, headers: { 'x-lgr-front': SECRET } } as any)
    expect(res.status).toBe(202)
    await node.exited
  }

  it('waits on the new API for the printer that comes back, and prints once', async () => {
    const w = await tillWorld()
    // An organisation that sells with no printer connected: the one whose sale was booked without its receipt.
    await allowSalesWithoutPrinter(w.org._id)
    const session = await getRepos().posSessions.create({
      orgId: w.orgId, warehouseId: String(w.warehouse._id), cashierId: String(w.user._id),
      sessionNumber: await getNextNumber(w.orgId, 'POS', 6),
      openedAt: new Date(), status: 'open', openingBalance: 0, currency: 'EUR',
      totalSales: 0, totalReturns: 0, totalCash: 0, totalCard: 0, transactionCount: 0,
    } as any)
    // Its home is the shop's server, from here on: this process writes nothing of it any more.
    await OrgHome.create({ orgId: w.org._id, home: NODE_ID, epoch: 1, state: 'active', since: new Date() } as any)
    const token = await signerOf(KEY).sign(await tokenize(w.user) as any)
    const sim = new EltradeSimulator()

    const before = await start(join(scratch, 'a.sock'))
    let after: Node | undefined
    try {
      const first = bridge(w, before.url, token, sim, FRONT)
      await first.registered
      await stop(before, join(scratch, 'a.sock'))
      expect(await first.closed).toBe(1012)

      after = await start(join(scratch, 'b.sock'))
      // The sale first, the till's bridge a moment later, as the ingress let them go in the lane.
      const started = Date.now()
      const sale = fetch(`${after.url}/api/org/${w.orgId}/trade/pos/session/${session.id}/transaction`, {
        method: 'POST',
        headers: { ...FRONT, 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          type: 'sale',
          lines: [{ productId: String(w.product._id), name: 'Болт DIN 933 М8Х25', quantity: 2, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 20 }],
          subtotal: 20, discountTotal: 0, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }], changeDue: 0,
        }),
      })
      await Bun.sleep(700)
      await bridge(w, after.url, token, sim, FRONT).registered
      const res = await sale
      const json: any = await res.json()

      expect({ status: res.status, message: json.message }).toEqual({ status: 200, message: undefined })
      expect(json.receiptError).toBeUndefined()
      expect(json.transaction.fiscalReceiptNumber).toBe('0000101')
      expect(Date.now() - started).toBeLessThan(BRIDGE_HOLD_MS + 5_000)
      expect(sim.receipts).toHaveLength(1)
      expect(await Invoice.countDocuments({ orgId: w.org._id })).toBe(1)
      expect(after.log()).toContain('Fiscal request waited for its bridge')
    } finally {
      await before.kill()
      await after?.kill()
    }
  }, 240_000)
})
