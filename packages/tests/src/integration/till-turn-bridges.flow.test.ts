import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { Desktop, DesktopRollout, FiscalDevice, FiscalPresence, OrgHome, POSSession } from 'db/models'
import { forgetAllHomes, homeScope, hubScope } from 'db/home/home'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestFiscalDevice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { getRepos } from 'services/context'
import { getNextNumber } from 'services/biz/sequence.service'
import { signDesktopToken, updateDesktop } from 'services/biz/desktop/desktop.service'
import { desktopAppsHere } from 'services/biz/node/desktop-apps'
import { setHubAnsweringSince } from 'services/biz/desktop/till-sells.service'
import { askTurn, deviceRefusedBy, takeTurnWord, type TurnCtx } from 'services/biz/desktop/till-turn.service'
import { confirmTurn } from 'services/biz/desktop/till-turn-confirm.service'
import { tillTurnForGate } from 'services/biz/desktop/till-turn-gate.service'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { deviceTurn, deviceTurnTaken, documentOnItsWay } from 'fiscal/device-turn'
import { IslResponseCollector } from 'ui-shared/composables/fiscalIslResponse'
import { createApiApp } from '../../../api/src/api.js'
import { tillSellsHere } from '../../../api/src/lib/till-receipts.js'
import { yesParts } from '../../../api/src/lib/till-turn.js'
import { handleClose, handleMessage, presenceTick } from '../../../api/src/websocket/fiscal-bridge.js'

/**
 * #1287, "The turn" (FR-20 B56), what its review found (2026-12-25): the devices a till's bridges HOLD count for its
 * yes beside those it is assigned, a device taken off a till is let go by its bridge in that device's turn, the gate of
 * the server's own update sees the tills of an org on its way to another home, and lgrai.app gives no leave to install
 * to a till whose org's home is its own server.
 *
 * ⚠ No `.rejects` / `.resolves` (CLAUDE.md).
 */

let app: any
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
const saved = { role: config.node.role, id: config.node.id, version: config.desktop.releaseVersion }
const open: any[] = []

beforeAll(async () => {
  await setupTestDB()
  app = createApiApp()
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const ws of open.splice(0)) await handleClose(ws)
  Object.assign(config.node, { role: saved.role, id: saved.id })
  config.desktop.releaseVersion = saved.version
  forgetAllHomes()
  await clearCollections()
}, 30_000)

const V = '1.2.3'

/** A till's bridge socket: each command the hub sends is answered by the simulator, once `hold` lets it. */
function bridgeSocket(sim: EltradeSimulator) {
  const sent: any[] = []
  const ws: any = {
    raw: { id: Math.random() },
    sent,
    hold: null as Promise<void> | null,
    closed: null as string | null,
    answered: 0,
    commands: () => sent.filter(m => m.type === 'fiscal:command').length,
    close: (_code?: number, reason?: string) => { ws.closed ??= reason ?? 'closed' },
    code: () => sent.find(m => m.type === 'fiscal:bridge:error')?.code,
    registered: () => sent.some(m => m.type === 'fiscal:bridge:registered'),
    send: (s: string) => {
      const msg = JSON.parse(s)
      sent.push(msg)
      if (msg.type !== 'fiscal:command') return
      const frame = Buffer.from(msg.frame, 'base64')
      void (async () => {
        if (ws.hold) await ws.hold
        const collector = new IslResponseCollector(frame[2])
        collector.push(new Uint8Array(await sim.exchange(frame)))
        await handleMessage(ws, { type: 'fiscal:response', commandId: msg.commandId, frame: Buffer.from(collector.bytes()).toString('base64') })
        ws.answered++
      })()
    },
  }
  open.push(ws)
  return ws
}

/** A shop: one warehouse, one printer assigned to till A and bridged by its shell, a till B with none. */
async function shop() {
  setHubAnsweringSince(Date.now() - 10 * 60_000)
  const org = await createTestOrg()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin', operatorCode: '0001' } as any)
  const adminToken = await signer.sign({
    id: String(admin._id), orgId, email: admin.email, username: admin.username, firstName: 'T', lastName: 'S',
    role: 'admin', operatorCode: '0001', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const wh = await createTestWarehouse(org._id)
  const product = await createTestProduct(org._id, { sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, product._id, wh._id, { quantity: 100 })
  const device = await createTestFiscalDevice(org._id, wh._id, {
    name: 'Eltrade A3', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
  } as any)
  const deviceId = String(device._id)
  const session = await getRepos().posSessions.create({
    orgId, warehouseId: String(wh._id), cashierId: String(admin._id), sessionNumber: await getNextNumber(orgId, 'POS', 6),
    openedAt: new Date(), status: 'open', openingBalance: 0, currency: 'EUR',
    totalSales: 0, totalReturns: 0, totalCash: 0, totalCard: 0, transactionCount: 0,
  } as any)
  const till = async (name: string, devices: unknown[]) => {
    const d = await Desktop.create({
      orgId: org._id, name, installationId: `inst-${name}-${Math.random()}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60),
      status: 'active', appVersion: '0.2.0', fiscalDeviceIds: devices, lastSeenAt: new Date(),
    })
    return { id: String(d._id), token: signDesktopToken({ desktopId: String(d._id), orgId, keyEpoch: 1 }).token }
  }
  const tillA = await till('TILL-A', [device._id])
  const tillB = await till('TILL-B', [])
  const sim = new EltradeSimulator()
  const bridge = async (t: { token: string }) => {
    const ws = bridgeSocket(sim)
    await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: device.deviceNumber, token: t.token })
    // The look the hub takes at a device it has just routed is over.
    if (ws.registered()) await until(() => ws.commands() > 0 && ws.answered === ws.commands() && !deviceTurnTaken(deviceId))
    return ws
  }
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, ...(body ? { body: JSON.stringify(body) } : {}),
    }))
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  /** 2 × 10.00 net at 20 %: 24.00 to pay. */
  const sell = () => request('POST', `/trade/pos/session/${session.id}/transaction`, {
    type: 'sale',
    lines: [{ productId: String(product._id), name: 'Болт', quantity: 2, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 20 }],
    subtotal: 20, discountTotal: 0, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }], changeDue: 0,
  })
  const assign = (t: { id: string }, ids: string[]) => request('PUT', `/desktops/${t.id}`, { fiscalDeviceIds: ids })
  const holder = async () => (await FiscalPresence.findOne({ deviceId: device._id }).lean())?.desktopId ?? null
  const row = async (t: { id: string }): Promise<any> => Desktop.findOne({ _id: t.id, orgId }).lean()
  const ctx = (t: { id: string }): TurnCtx => ({
    offer: { version: V, minVersion: null }, cloud: false, serverOnTrial: async () => false, sells: () => tillSellsHere(orgId, t.id),
  })
  /** The till's two questions; `sells: false` leaves the first look to the parts of the yes alone. */
  const ask = async (t: { id: string }): Promise<any> => askTurn(orgId, await row(t), { version: V, wayBack: true }, ctx(t))
  const confirm = async (t: { id: string }, turn: string, sells = true): Promise<any> => confirmTurn(
    orgId, await row(t), { turn, version: V },
    { ...ctx(t), ...(sells ? {} : { sells: async () => ({ sells: false, why: [] }) as any }), parts: yesParts },
  )
  const yes = async (t: { id: string }): Promise<string> => {
    const asked = await ask(t)
    expect(asked.answer).toBe('yes')
    expect(await confirm(t, asked.turn)).toMatchObject({ answer: 'yes' })
    return asked.turn
  }
  const word = async (t: { id: string }, body: any) => takeTurnWord(orgId, await row(t), { version: V, ...body })
  const rollout = (): Promise<any> => DesktopRollout.findOne({ orgId, version: V }).lean()
  return { org, orgId, wh, device, deviceId, session, tillA, tillB, sim, bridge, request, sell, assign, holder, row, ask, confirm, yes, word, rollout }
}

/** Something the test lets go of by hand. */
function gate() {
  let let_go!: () => void
  const wait = new Promise<void>(resolve => { let_go = resolve })
  return { wait, open: let_go }
}
const until = async (what: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400; i++) {
    if (await what()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('what the test waits for did not come')
}

describe('a device taken off a till (#1287)', () => {
  it('its bridge goes at the admin\'s save, and the till it is given to gets it', async () => {
    const w = await shop()
    const a = await w.bridge(w.tillA)
    expect(a.registered()).toBe(true)
    const put = await w.assign(w.tillA, [])
    expect(put.status).toBe(200)
    expect(put.body.desktop.leavingDeviceIds).toEqual([])
    expect({ code: a.code(), closed: a.closed, holder: await w.holder(), routed: isDeviceConnected(w.deviceId) })
      .toEqual({ code: 'device_not_assigned', closed: 'device_not_assigned', holder: null, routed: false })
    expect((await w.assign(w.tillB, [w.deviceId])).status).toBe(200)
    const b = await w.bridge(w.tillB)
    expect(b.registered()).toBe(true)
    expect((await w.sell()).status).toBe(200)
    expect(await w.holder()).toBe(w.tillB.id)
  })

  it('never under a receipt: the admin is answered at once, the receipt prints whole, and the bridge goes after it', async () => {
    const w = await shop()
    const a = await w.bridge(w.tillA)
    const printing = gate()
    a.hold = printing.wait
    const before = a.commands()
    const sale = w.sell()
    await until(() => a.commands() > before)
    const put = await w.assign(w.tillA, [])
    expect(put.body.desktop).toMatchObject({ fiscalDeviceIds: [], leavingDeviceIds: [w.deviceId] })
    expect((await w.request('GET', '/desktops')).body.desktops.find((d: any) => d.id === w.tillA.id).leavingDeviceIds).toEqual([w.deviceId])
    await presenceTick()
    expect({ closed: a.closed, holder: await w.holder() }).toEqual({ closed: null, holder: w.tillA.id })
    // The till it goes to is told it is in use, a refusal its shell tries again.
    await w.assign(w.tillB, [w.deviceId])
    expect((await w.bridge(w.tillB)).code()).toBe('bridge_in_use')
    // And its old till, which still holds it, gets no yes over that receipt.
    const asked = await w.ask(w.tillA)
    expect(asked).toMatchObject({ answer: 'no', reason: 'sells' })
    const receipts = w.sim.receipts.length
    printing.open()
    a.hold = null
    const sold = await sale
    expect({ status: sold.status, receipts: w.sim.receipts.length - receipts }).toEqual({ status: 200, receipts: 1 })
    await presenceTick()
    expect({ closed: a.closed, holder: await w.holder() }).toEqual({ closed: 'device_not_assigned', holder: null })
    expect((await w.bridge(w.tillB)).registered()).toBe(true)
  })

  it('a sale a door let through still finds its printer; the bridge goes at the next look', async () => {
    const w = await shop()
    const a = await w.bridge(w.tillA)
    const over = documentOnItsWay(w.deviceId)
    const put = await w.assign(w.tillA, [])
    expect({ leaving: put.body.desktop.leavingDeviceIds, routed: isDeviceConnected(w.deviceId) }).toEqual({ leaving: [w.deviceId], routed: true })
    over()
    await presenceTick()
    expect({ closed: a.closed, routed: isDeviceConnected(w.deviceId) }).toEqual({ closed: 'device_not_assigned', routed: false })
  })

  it('a change made in another process is found on the tick; a device put back meanwhile is routed again', async () => {
    const w = await shop()
    const a = await w.bridge(w.tillA)
    const printing = gate()
    const print = deviceTurn(w.deviceId, () => printing.wait)
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
    await presenceTick()
    expect({ routed: isDeviceConnected(w.deviceId), closed: a.closed }).toEqual({ routed: false, closed: null })
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [w.deviceId] })
    await presenceTick()
    expect({ routed: isDeviceConnected(w.deviceId), closed: a.closed }).toEqual({ routed: true, closed: null })
    printing.open()
    await print
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
    await presenceTick()
    expect({ holder: await w.holder(), closed: a.closed }).toEqual({ holder: null, closed: 'device_not_assigned' })
  })

  it('taken off between its bridge\'s sign in and its claim: nothing is routed, and no row is left', async () => {
    const w = await shop()
    const create = (FiscalPresence as any).create
    ;(FiscalPresence as any).create = async function (this: unknown, ...args: any[]) {
      ;(FiscalPresence as any).create = create
      await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
      return create.apply(FiscalPresence, args)
    }
    let a: any
    try { a = await w.bridge(w.tillA) } finally { (FiscalPresence as any).create = create }
    expect({ code: a.code(), registered: a.registered(), routed: isDeviceConnected(w.deviceId), holder: await w.holder() })
      .toEqual({ code: 'device_not_assigned', registered: false, routed: false, holder: null })
  })
})

describe('the yes counts what the till\'s bridges hold (#1287)', () => {
  /** Taken off the till with its bridge not let go yet, as in the seconds before another process's tick. */
  const takenOff = async () => {
    const w = await shop()
    const ws = await w.bridge(w.tillA)
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
    return { w, ws }
  }

  it('no yes while a receipt is open on a device it only holds, by the first look and by the device\'s own part', async () => {
    const { w } = await takenOff()
    const asked = await w.ask(w.tillA)
    expect(asked.answer).toBe('yes')
    await deviceTurn(w.deviceId, async () => {
      expect(await w.confirm(w.tillA, asked.turn, false)).toMatchObject({ answer: 'no', reason: 'receipt_open' })
      expect(await w.ask(w.tillA)).toMatchObject({ answer: 'no', reason: 'sells', why: ['receipt_open'] })
    })
  })

  it('after the yes nothing opens on it, at the door nor at the device; it prints again after the turn', async () => {
    const { w, ws } = await takenOff()
    const turn = await w.yes(w.tillA)
    expect(await w.word(w.tillA, { step: 'installing', turn })).toMatchObject({ ack: true })
    const before = ws.commands()
    expect(await w.sell()).toMatchObject({ status: 409, body: { code: 'till_updating' } })
    expect({ refused: await deviceRefusedBy(w.deviceId), commands: ws.commands() - before }).toEqual({ refused: turn, commands: 0 })
    // A device it is not assigned proves no printer for it: the next device till is not made to wait for that.
    expect((await w.rollout()).deviceTillTook ?? false).toBe(false)
    await w.word(w.tillA, { step: 'started', turn })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('a device moved to another warehouse, or deactivated, still counts for the till that carries it', async () => {
    const w = await shop()
    await w.bridge(w.tillA)
    const other = await createTestWarehouse(w.org._id)
    await FiscalDevice.updateOne({ _id: w.deviceId, orgId: w.orgId }, { $set: { warehouseId: other._id, isActive: false } })
    const asked = await w.ask(w.tillA)
    await deviceTurn(w.deviceId, async () => {
      expect(await w.confirm(w.tillA, asked.turn, false)).toMatchObject({ answer: 'no', reason: 'receipt_open' })
    })
    const turn = await w.yes(w.tillA)
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
  })
})

describe('an org on its way to another home (#1287)', () => {
  const homed = async (orgId: unknown, state: string, home = 'node-this-master') => {
    await OrgHome.collection.updateOne({ orgId } as any, { $set: { home, epoch: 1, state, since: new Date(Date.now() - 60 * 60_000) } }, { upsert: true })
    forgetAllHomes()
  }

  it('the gate still sees its till\'s turn, its open sessions and its tills while it is freezing, and no longer once it left', async () => {
    const w = await shop()
    Object.assign(config.node, { role: 'master', id: 'node-this-master' })
    await homed(w.org._id, 'active')
    const turn = await w.yes(w.tillA)
    expect(await w.word(w.tillA, { step: 'installing', turn })).toMatchObject({ ack: true })
    const sees = async () => ({
      held: (await tillTurnForGate()).held,
      sessions: await POSSession.countDocuments({ status: 'open', ...(await hubScope()) }),
      tills: (await desktopAppsHere()).length,
      written: await POSSession.countDocuments({ status: 'open', ...(await homeScope()) }),
    })
    expect(await sees()).toEqual({ held: true, sessions: 1, tills: 2, written: 1 })
    await homed(w.org._id, 'freezing')
    expect(await sees()).toEqual({ held: true, sessions: 1, tills: 2, written: 0 })
    await homed(w.org._id, 'fenced', 'global')
    expect(await sees()).toEqual({ held: false, sessions: 0, tills: 0, written: 0 })
  })

  it('on the cloud one freezing is read, one at its own server is not', async () => {
    const a = await createTestOrg()
    const b = await createTestOrg()
    const seen = async () => (await hubScope()).orgId as any
    expect(await hubScope()).toEqual({})
    await homed(a._id, 'freezing', 'global')
    await homed(b._id, 'active', 'node-x')
    expect((await seen()).$nin.map(String)).toEqual([String(b._id)])
    expect(((await homeScope()).orgId as any).$nin.map(String).sort()).toEqual([String(a._id), String(b._id)].sort())
  })

  it('lgrai.app gives no leave to install while the org is not written there, to a shell of the turn nor to one from before it', async () => {
    const w = await shop()
    config.desktop.releaseVersion = V
    const v1 = (path: string, init: RequestInit = {}) =>
      app.handle(new Request(`http://localhost/api/desktop/v1${path}`, { ...init, headers: { authorization: `Bearer ${w.tillA.token}`, 'content-type': 'application/json' } }))
    const ask = async (more: Record<string, unknown> = {}) =>
      (await v1('/turn', { method: 'POST', body: JSON.stringify({ step: 'ask', version: V, wayBack: true, runs: '0.2.0', atStart: false, startInstall: false, ...more }) })).json()
    expect(await ask()).toMatchObject({ answer: 'no_turn' })
    for (const [state, home] of [['active', 'node-x'], ['freezing', 'global']] as const) {
      await homed(w.org._id, state, home)
      expect(await ask()).toMatchObject({ answer: 'no', reason: 'home_elsewhere', retryAfterSec: 60 })
      expect((await v1('/update?platform=windows-x86_64&current=0.2.0')).status).toBe(204)
      // The version it runs is no install: a shell that asks so learns that it holds no turn.
      expect(await ask({ runs: V })).toMatchObject({ answer: 'no_turn' })
    }
    // Home here again (a move called off, or back): as before.
    await homed(w.org._id, 'active', 'global')
    expect(await ask()).toMatchObject({ answer: 'no_turn' })
  })
})
