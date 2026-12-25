import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { Desktop, DesktopRollout, FiscalDevice, FiscalPresence, Org, OrgHome, POSSession } from 'db/models'
import { forgetAllHomes, homeScope, hubScope } from 'db/home/home'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestFiscalDevice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { beatenAgo } from '../helpers/wall-clock'
import { getRepos } from 'services/context'
import { getNextNumber } from 'services/biz/sequence.service'
import { signDesktopToken, updateDesktop } from 'services/biz/desktop/desktop.service'
import { desktopAppsHere } from 'services/biz/node/desktop-apps'
import { logger } from 'services/logger'
import { devicesOfTill } from 'services/biz/desktop/till-bridges.service'
import { nextConnId } from 'services/biz/fiscal-presence.service'
import { resetDesktopReleaseCache } from 'services/biz/desktop/release-download'
import { setHubAnsweringSince } from 'services/biz/desktop/till-sells.service'
import { askTurn, deviceRefusedBy, takeTurnWord, type TurnCtx } from 'services/biz/desktop/till-turn.service'
import { confirmTurn } from 'services/biz/desktop/till-turn-confirm.service'
import { openTillSessions, tillTurnForGate } from 'services/biz/desktop/till-turn-gate.service'
import { getPrinter, isDeviceConnected, onDesktopDeviceAnswered } from 'fiscal/fiscal-device.service'
import { deviceTurn, deviceTurnTaken, documentOnItsWay } from 'fiscal/device-turn'
import { IslResponseCollector } from 'ui-shared/composables/fiscalIslResponse'
import { receiptRefusalKey } from 'ui-shared/cash-register/receipt-refusal'
import { createApiApp } from '../../../api/src/api.js'
import { tillSellsHere } from '../../../api/src/lib/till-receipts.js'
import { yesParts } from '../../../api/src/lib/till-turn.js'
import { handleClose, handleMessage, handleOpen, presenceTick } from '../../../api/src/websocket/fiscal-bridge.js'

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

/** `meanwhile` runs when a bridge is about to write its claim: the first write of a presence row. */
async function beforeItsClaim<T>(meanwhile: () => Promise<unknown>, go: () => Promise<T>): Promise<T> {
  const real = FiscalPresence.updateOne
  let reached = false
  ;(FiscalPresence as any).updateOne = (...args: any[]) => ({ exec: async () => {
    if (!reached) { reached = true; await meanwhile() }
    return (real as any).apply(FiscalPresence, args).exec()
  } })
  try { return await go() } finally {
    (FiscalPresence as any).updateOne = real
    expect(reached).toBe(true)
  }
}

/** The next answer of `model[method]` waits for `open`; `there`: the database has done what was asked. */
function slowAnswer(model: any, method: string, exec: boolean) {
  const real = model[method]
  const [there, answer] = [gate(), gate()]
  const slow = async (asked: Promise<unknown>) => { const said = await asked; there.open(); await answer.wait; return said }
  model[method] = (...a: any[]) => {
    model[method] = real
    return exec ? { exec: () => slow(real.apply(model, a).exec()) } : slow(real.apply(model, a).exec())
  }
  return { there: there.wait, come: answer.open, back: () => { model[method] = real } }
}

describe('a till that connects again while its first connection still waits for the database (#1637)', () => {
  for (const [what, model, method, exec] of [
    ['its claim', FiscalPresence, 'updateOne', true],
    ['the look at its assignment after the claim', Desktop, 'exists', false],
  ] as const) it(`the answer to ${what} comes last: the device stays with the new connection, and it prints`, async () => {
    const w = await shop()
    const old = bridgeSocket(w.sim)
    const slow = slowAnswer(model, method, exec)
    try {
      const first = handleMessage(old, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token: w.tillA.token })
      await slow.there
      const live = await w.bridge(w.tillA)
      expect(live.registered()).toBe(true)
      slow.come()
      await first
      expect({ old: old.registered(), code: old.code(), live: live.closed }).toEqual({ old: false, code: 'bridge_in_use', live: null })
      const sells = async () => { const n = live.commands(); return [(await w.sell()).status, live.commands() > n, old.commands()] }
      expect(await sells()).toEqual([200, true, 0])
      await presenceTick()
      expect(await sells()).toEqual([200, true, 0])
      // And the old connection's end takes nothing with it.
      await handleClose(old)
      await presenceTick()
      expect({ routed: isDeviceConnected(w.deviceId), holder: await w.holder(), live: live.closed, sold: await sells() })
        .toEqual({ routed: true, holder: w.tillA.id, live: null, sold: [200, true, 0] })
    } finally { slow.back() }
  })

  it('the connection closes before its answer comes: nothing is routed to it, and its device is free', async () => {
    const w = await shop()
    const gone = bridgeSocket(w.sim)
    const slow = slowAnswer(FiscalPresence, 'updateOne', true)
    try {
      const first = handleMessage(gone, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token: w.tillA.token })
      await slow.there
      await handleClose(gone)
      slow.come()
      await first
      expect({ routed: isDeviceConnected(w.deviceId), holder: await w.holder(), sent: gone.sent.length }).toEqual({ routed: false, holder: null, sent: 0 })
      expect((await w.bridge(w.tillB)).registered()).toBe(false) // not assigned to it: free is not anyone's
      expect((await w.bridge(w.tillA)).registered()).toBe(true)
      expect((await w.sell()).status).toBe(200)
    } finally { slow.back() }
  })

  it('the old connection closed before it claimed: it claims nothing, and the receipt that the new one prints is not cut', async () => {
    const w = await shop()
    const old = bridgeSocket(w.sim)
    const slow = slowAnswer(FiscalDevice, 'findOne', true)
    const printing = gate()
    try {
      const first = handleMessage(old, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token: w.tillA.token })
      await slow.there
      const live = await w.bridge(w.tillA)
      const [n, receipts] = [live.commands(), w.sim.receipts.length]
      live.hold = printing.wait
      const sale = w.sell()
      await until(() => live.commands() > n)
      await handleClose(old)
      slow.come()
      await first
      await presenceTick()
      live.hold = null
      printing.open()
      const sold = await sale
      expect({ status: sold.status, fiscal: sold.body.transaction?.fiscal?.state, receipts: w.sim.receipts.length - receipts, live: live.closed })
        .toEqual({ status: 200, fiscal: 'printed', receipts: 1, live: null })
    } finally { printing.open(); slow.back() }
  })

  it('the new connection claims while the old one is being routed: the old one is let go, and the new one prints', async () => {
    const w = await shop()
    const [old, live] = [bridgeSocket(w.sim), bridgeSocket(w.sim)]
    const register = (ws: any) => handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token: w.tillA.token })
    const its = slowAnswer(Desktop, 'exists', false) // the old one's
    try {
      const first = register(old)
      await its.there
      // The new one looks who is routed (nobody) and claims after the old one was.
      const real = (FiscalPresence as any).updateOne
      ;(FiscalPresence as any).updateOne = (...a: any[]) => ({ exec: async () => {
        ;(FiscalPresence as any).updateOne = real
        its.come()
        await first
        return real.apply(FiscalPresence, a).exec()
      } })
      try { await register(live) } finally { (FiscalPresence as any).updateOne = real }
      expect({ old: old.registered(), closed: old.closed, live: live.registered() }).toEqual({ old: true, closed: 'replaced', live: true })
      await until(() => live.commands() > 0 && !deviceTurnTaken(w.deviceId))
      await handleClose(old)
      await presenceTick()
      const n = live.commands()
      expect([(await w.sell()).status, live.commands() > n, live.closed]).toEqual([200, true, null])
    } finally { its.back() }
  })
})

describe('what an old connection of a till leaves its new one (#1641)', () => {
  const register = (w: Awaited<ReturnType<typeof shop>>, ws: any, token = w.tillA.token) =>
    handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token })
  const evicted = (ws: any) => ws.sent.filter((m: any) => m.type === 'fiscal:bridge:evicted').map((m: any) => m.message)

  /** The till's row goes, and right after the tick's heartbeat read that, `theirs` is there: who claimed it on another process. */
  async function tickMeets(w: Awaited<ReturnType<typeof shop>>, theirs: Record<string, unknown>) {
    const row = await FiscalPresence.findOneAndDelete({ deviceId: w.device._id }).lean()
    const real = FiscalPresence.findOne
    ;(FiscalPresence as any).findOne = (...a: any[]) => ({ lean: () => ({ exec: async () => {
      ;(FiscalPresence as any).findOne = real
      const read = await (real as any).apply(FiscalPresence, a).lean().exec()
      await FiscalPresence.collection.insertOne({ ...row, ...theirs, heartbeatAt: new Date() } as any)
      return read
    } }) })
    try { await presenceTick() } finally { (FiscalPresence as any).findOne = real }
  }

  it('the old one ends while its claim is on its way: the receipt that the new one prints is not cut', async () => {
    const w = await shop()
    const old = bridgeSocket(w.sim)
    handleOpen(old)
    const real = FiscalPresence.updateOne
    const [asked, answer, printing] = [gate(), gate(), gate()]
    ;(FiscalPresence as any).updateOne = (...a: any[]) => {
      ;(FiscalPresence as any).updateOne = real
      return { exec: async () => { asked.open(); await answer.wait; return (real as any).apply(FiscalPresence, a).exec() } }
    }
    try {
      const first = register(w, old)
      await asked.wait
      const live = await w.bridge(w.tillA)
      const [n, receipts] = [live.commands(), w.sim.receipts.length]
      live.hold = printing.wait
      const sale = w.sell()
      await until(() => live.commands() > n)
      answer.open()
      await handleClose(old)
      await first
      await presenceTick()
      live.hold = null
      printing.open()
      const sold = await sale
      expect({ status: sold.status, fiscal: sold.body.transaction?.fiscal?.state, receipts: w.sim.receipts.length - receipts, live: live.closed, old: old.commands() })
        .toEqual({ status: 200, fiscal: 'printed', receipts: 1, live: null, old: 0 })
    } finally { answer.open(); printing.open(); (FiscalPresence as any).updateOne = real }
  })

  it('a till that came back on another process is let go here with no word of an eviction, so its shell comes back', async () => {
    const w = await shop()
    const ws = await w.bridge(w.tillA)
    await FiscalPresence.updateOne({ deviceId: w.device._id }, { $set: { connId: 'theirs', podId: 'another#1' } })
    await presenceTick()
    expect({ evicted: evicted(ws), closed: ws.closed, routed: isDeviceConnected(w.deviceId) }).toEqual({ evicted: [], closed: 'replaced', routed: false })
    expect((await FiscalPresence.findOne({ deviceId: w.device._id }).lean())?.connId).toBe('theirs')
  })

  it('and where its row went, and the till came back on another process before the tick', async () => {
    const w = await shop()
    const ws = await w.bridge(w.tillA)
    await tickMeets(w, { connId: 'theirs', podId: 'another#1' })
    expect({ evicted: evicted(ws), closed: ws.closed }).toEqual({ evicted: [], closed: 'replaced' })
    expect((await FiscalPresence.findOne({ deviceId: w.device._id }).lean())?.connId).toBe('theirs')
  })

  it('another till that has the device is still an eviction, with its name, whether its row was found at the heartbeat or at the claim back', async () => {
    for (const back of [false, true]) {
      const w = await shop()
      const ws = await w.bridge(w.tillA)
      const theirs = { connId: 'theirs', podId: 'another#1', desktopId: w.tillB.id, label: 'TILL-B' }
      if (!back) await FiscalPresence.updateOne({ deviceId: w.device._id }, { $set: theirs })
      else await tickMeets(w, theirs)
      await presenceTick()
      expect({ back, evicted: evicted(ws), closed: ws.closed }).toEqual({ back, evicted: ['TILL-B took over this fiscal device.'], closed: 'taken_over' })
    }
  })

  it('it signs in only after the till came back on another process: refused, and the device stays there', async () => {
    const w = await shop()
    const [old, next] = [bridgeSocket(w.sim), bridgeSocket(w.sim)]
    handleOpen(old)
    await Bun.sleep(50)
    // As the other process claims it, by the database's clock; nothing of it is in this one's memory.
    await FiscalPresence.updateOne({ orgId: w.org._id, deviceNumber: w.device.deviceNumber }, {
      $set: { deviceId: w.device._id, kind: 'desktop', label: 'TILL-A', desktopId: w.tillA.id, connId: 'theirs', podId: 'another#1', connectedAt: new Date() },
      $currentDate: { heartbeatAt: true, takenAt: true },
    }, { upsert: true })
    await register(w, old)
    expect({ code: old.code(), row: (await FiscalPresence.findOne({ deviceId: w.device._id }).lean())?.connId }).toEqual({ code: 'bridge_in_use', row: 'theirs' })
    // And one opened after that has it at once.
    await Bun.sleep(50)
    handleOpen(next)
    await register(w, next)
    expect(next.registered()).toBe(true)
  })

  it('its row is an earlier connection\'s of the same till: the routed one takes it back, and goes on printing', async () => {
    const w = await shop()
    const older = nextConnId()
    const ws = await w.bridge(w.tillA)
    const { connId } = (await FiscalPresence.findOneAndUpdate({ deviceId: w.device._id }, { $set: { connId: older } }).lean())!
    await presenceTick()
    expect({ closed: ws.closed, back: (await FiscalPresence.findOne({ deviceId: w.device._id }).lean())?.connId === connId }).toEqual({ closed: null, back: true })
    const n = ws.commands()
    expect([(await w.sell()).body.transaction?.fiscal?.state, ws.commands() > n]).toEqual(['printed', true])
  })

  it('its socket closes while the tick reads that its row went: it claims nothing any more', async () => {
    const w = await shop()
    const ws = await w.bridge(w.tillA)
    await FiscalPresence.deleteOne({ deviceId: w.device._id })
    const [find, update] = [FiscalPresence.findOne, FiscalPresence.updateOne]
    let writes = 0
    ;(FiscalPresence as any).findOne = (...a: any[]) => ({ lean: () => ({ exec: async () => {
      ;(FiscalPresence as any).findOne = find
      const read = await (find as any).apply(FiscalPresence, a).lean().exec()
      await handleClose(ws)
      ;(FiscalPresence as any).updateOne = (...b: any[]) => { writes++; return (update as any).apply(FiscalPresence, b) }
      return read
    } }) })
    try { await presenceTick() } finally { Object.assign(FiscalPresence, { findOne: find, updateOne: update }) }
    expect({ writes, evicted: evicted(ws) }).toEqual({ writes: 0, evicted: [] })
  })

  it('its row went, and its socket closes while the tick claims it back: no row is left of it', async () => {
    const w = await shop()
    const ws = await w.bridge(w.tillA)
    await FiscalPresence.deleteOne({ deviceId: w.device._id })
    const real = FiscalPresence.updateOne
    let writes = 0
    ;(FiscalPresence as any).updateOne = (...a: any[]) => ({ exec: async () => {
      const r = await (real as any).apply(FiscalPresence, a).exec()
      if (++writes === 2) await handleClose(ws)
      return r
    } })
    // The close's own delete ran before the claim's write did.
    const del = FiscalPresence.deleteOne
    let kept = 0
    ;(FiscalPresence as any).deleteOne = (...a: any[]) => kept++ ? (del as any).apply(FiscalPresence, a) : { exec: async () => ({ deletedCount: 0 }) }
    try { await presenceTick() } finally { Object.assign(FiscalPresence, { updateOne: real, deleteOne: del }) }
    expect({ writes, row: await FiscalPresence.countDocuments({ deviceId: w.device._id }), routed: isDeviceConnected(w.deviceId), evicted: evicted(ws) })
      .toEqual({ writes: 2, row: 0, routed: false, evicted: [] })
  })
})

describe('a device taken off a till (#1287)', () => {
  it('its bridge goes at the admin\'s save, and the till it is given to gets it', async () => {
    const w = await shop()
    const a = await w.bridge(w.tillA)
    expect(a.registered()).toBe(true)
    const put = await w.assign(w.tillA, [])
    expect(put.status).toBe(200)
    expect(put.body.desktop.leavingDeviceIds).toEqual([])
    expect({ code: a.code(), closed: a.closed, holder: await w.holder(), routed: isDeviceConnected(w.deviceId) })
      .toEqual({ code: 'device_taken_off', closed: 'device_taken_off', holder: null, routed: false })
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
    expect({ closed: a.closed, holder: await w.holder() }).toEqual({ closed: 'device_taken_off', holder: null })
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
    expect({ closed: a.closed, routed: isDeviceConnected(w.deviceId) }).toEqual({ closed: 'device_taken_off', routed: false })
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
    // What its device answers still counts for that till's turn (#1476).
    const heard: string[] = []
    const stop = onDesktopDeviceAnswered((id, till) => { heard.push(`${id} ${till.desktopId}`) })
    try { await getPrinter(w.deviceId).getStatus() } finally { stop() }
    expect(heard).toContain(`${w.deviceId} ${w.tillA.id}`)
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
    await presenceTick()
    expect({ holder: await w.holder(), closed: a.closed }).toEqual({ holder: null, closed: 'device_taken_off' })
  })

  it('taken off between its bridge\'s sign in and its claim: nothing is routed, and no row is left', async () => {
    const w = await shop()
    const a: any = await beforeItsClaim(async () => {
      await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
    }, () => w.bridge(w.tillA))
    expect({ code: a.code(), registered: a.registered(), routed: isDeviceConnected(w.deviceId), holder: await w.holder() })
      .toEqual({ code: 'device_taken_off', registered: false, routed: false, holder: null })
  })
})

/**
 * What `bridge.rs#is_fatal` ends a device's thread on, from the shell's own source: never tried again until LGR Desktop
 * starts anew there (`main.rs#start_bridges`). The list is the same in 0.1.17, 0.1.18 and master.
 */
const FATAL = (() => {
  const src = readFileSync(join(import.meta.dir, '../../../desktop/src-tauri/src/bridge.rs'), 'utf8')
  const body = /pub fn is_fatal\(code: &str\) -> bool \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? ''
  return new Set([...[...body.matchAll(/"([a-z_]+)"/g)].map(m => m[1]), 'evicted'])
})()

describe('a device taken off a till and given back (#1287)', () => {
  /** The till's shell after its socket closed, as `bridge.rs#run` goes on: another try, unless the code was final. */
  const triesAgain = async (w: Awaited<ReturnType<typeof shop>>, t: { token: string }, ws: any) => {
    expect(FATAL.has('desktop_revoked')).toBe(true) // the list was read
    if (FATAL.has(ws.code())) throw new Error(`the shell gave its device up until its next start: ${ws.code()}`)
    return w.bridge(t)
  }

  for (const [name, between] of [['at once', async () => {}], ['a tick later', presenceTick]] as const) {
    it(`given back ${name}: the till registers at its next try and prints`, async () => {
      const w = await shop()
      const a = await w.bridge(w.tillA)
      await w.assign(w.tillA, [])
      await between()
      await w.assign(w.tillA, [w.deviceId])
      await presenceTick()
      const again = await triesAgain(w, w.tillA, a)
      const receipts = w.sim.receipts.length
      const sold = await w.sell()
      expect({ registered: again.registered(), status: sold.status, receipts: w.sim.receipts.length - receipts }).toEqual({ registered: true, status: 200, receipts: 1 })
    })
  }

  it('while it is off the till each try is refused with a word the shell tries again on, and one line says so', async () => {
    const w = await shop()
    const lines: string[] = []
    const spies = (['info', 'warn', 'error'] as const).map(l => spyOn(logger, l).mockImplementation(((...a: unknown[]) => { lines.push(String(a[1] ?? a[0])) }) as any))
    try {
      // The process that let the bridge go was another one: this one hears only the tries.
      let ws: any = null
      await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
      lines.length = 0
      for (let i = 0; i < 5; i++) {
        ws = ws ? await triesAgain(w, w.tillA, ws) : await w.bridge(w.tillA)
        await handleClose(ws)
        expect({ code: ws.code(), closed: ws.closed, held: await w.holder() }).toEqual({ code: 'device_taken_off', closed: 'device_taken_off', held: null })
      }
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('taken off')
      // Given back and taken off again: the let go says it, and the tries after it nothing.
      await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [w.deviceId] })
      const back = await triesAgain(w, w.tillA, ws)
      expect(back.registered()).toBe(true)
      await w.assign(w.tillA, [])
      expect(lines.filter(l => l === 'Fiscal bridge let go')).toHaveLength(1)
      lines.length = 0
      await handleClose(await triesAgain(w, w.tillA, back))
      expect(lines).toEqual([])
    } finally { for (const s of spies) s.mockRestore() }
  })

  it('a till revoked after its device was taken off is never routed again, and its next word is final', async () => {
    const w = await shop()
    const a = await w.bridge(w.tillA)
    const printing = gate()
    const print = deviceTurn(w.deviceId, () => printing.wait)
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
    await presenceTick()
    // Revoked by another process, whose word to let go is not here yet.
    await Desktop.updateOne({ _id: w.tillA.id, orgId: w.orgId }, { $set: { status: 'revoked' } })
    await presenceTick()
    expect(isDeviceConnected(w.deviceId)).toBe(false)
    printing.open()
    await print
    await presenceTick()
    expect(a.closed).toBe('device_taken_off')
    const next = await triesAgain(w, w.tillA, a)
    expect({ code: next.code(), final: FATAL.has(next.code()) }).toEqual({ code: 'desktop_revoked', final: true })
  })

  for (const taken of [true, false]) it(`${taken ? 'taken off and ' : ''}revoked between its bridge's sign in and its claim: nothing is routed`, async () => {
    const w = await shop()
    const a: any = await beforeItsClaim(async () => {
      await Desktop.updateOne({ _id: w.tillA.id, orgId: w.orgId }, { $set: { status: 'revoked', ...(taken ? { fiscalDeviceIds: [] } : {}) } })
    }, () => w.bridge(w.tillA))
    expect({ registered: a.registered(), routed: isDeviceConnected(w.deviceId), holder: await w.holder() }).toEqual({ registered: false, routed: false, holder: null })
    expect((await triesAgain(w, w.tillA, a)).code()).toBe('desktop_revoked')
  })

  it('a sale while the bridge is out of the routing reads that the printer is being taken off or changed, in the four languages', async () => {
    const w = await shop()
    await w.bridge(w.tillA)
    const printing = gate()
    const print = deviceTurn(w.deviceId, () => printing.wait)
    await w.assign(w.tillA, [])
    const refused = await w.sell()
    const session = await w.request('POST', '/trade/pos/session', { warehouseId: String(w.wh._id), openingBalance: 0, currency: 'EUR' })
    printing.open()
    await print
    expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 503, code: 'fiscal_device_changing' })
    expect(refused.body.message).toContain('taken off this till')
    expect(refused.body.message).not.toContain('server process')
    const key = receiptRefusalKey(refused.body)
    const said = ['bg', 'de', 'en', 'mk'].map(l => key!.split('.').reduce((o: any, k) => o?.[k], JSON.parse(readFileSync(join(import.meta.dir, `../../../ui-shared/src/locales/${l}.json`), 'utf8'))))
    expect(said.every(t => typeof t === 'string' && t.length > 40)).toBe(true)
    expect(new Set(said).size).toBe(4)
    // The cashier has a session open already, so opening one says that first.
    expect(session.status).toBe(400)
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

  it('a row that went stale only just now still names its device, one older does not, and another till\'s never', async () => {
    const { w } = await takenOff()
    const of = async (t: { id: string }) => devicesOfTill(w.orgId, await w.row(t))
    const at = (ms: number) => beatenAgo({ deviceId: w.deviceId }, ms)
    const live = await of(w.tillA)
    const other = await of(w.tillB)
    await at(35_000)
    const stale = await of(w.tillA)
    await at(41_000)
    expect({ live, other, stale, dead: await of(w.tillA) }).toEqual({ live: [w.deviceId], other: [], stale: [w.deviceId], dead: [] })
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
      sessions: await openTillSessions(),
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

  /** Its org starts to freeze right after the scope's first read of the homes. */
  const freezesInBetween = async (orgId: unknown, read: () => Promise<unknown>) => {
    const distinct = (OrgHome as any).distinct
    let n = 0
    ;(OrgHome as any).distinct = function (this: unknown, ...args: any[]) {
      const q = distinct.apply(OrgHome, args)
      if (n++) return q
      return { exec: async () => {
        const r = await q.exec()
        await OrgHome.collection.updateOne({ orgId } as any, { $set: { state: 'freezing' } })
        return r
      } }
    }
    try { return await read() } finally { (OrgHome as any).distinct = distinct }
  }

  for (const role of ['master', 'global'] as const) {
    it(`one that starts to freeze while the scope is read is still seen (${role})`, async () => {
      const w = await shop()
      const here = role === 'master' ? 'node-this-master' : 'global'
      Object.assign(config.node, { role, id: 'node-this-master' })
      await homed(w.org._id, 'active', here)
      await homed((await createTestOrg())._id, 'active', 'node-x')
      expect(await freezesInBetween(w.org._id, openTillSessions)).toBe(1)
      forgetAllHomes()
      expect(await openTillSessions()).toBe(1)
    })
  }

  it('on the cloud an org that moved before is seen while it freezes again', async () => {
    const w = await shop()
    await homed(w.org._id, 'freezing', 'global')
    await Org.updateOne({ _id: w.org._id }, { $set: { homeEpochHighWater: 1 } })
    forgetAllHomes()
    expect(await openTillSessions()).toBe(1)
  })

  it('a release really served: 200 to a shell from before the turn while the org is written here, 204 while it is not', async () => {
    const real = globalThis.fetch
    const signature = 'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkK'
    const assets = ['LGR.Desktop_1.2.3_x64-setup.exe', 'LGR.Desktop_aarch64.app.tar.gz', 'LGR.Desktop_x64.app.tar.gz'].flatMap((name, i) => [
      { id: 2 * i + 1, name, size: 10 }, { id: 2 * i + 2, name: `${name}.sig`, size: signature.length },
    ])
    resetDesktopReleaseCache()
    config.desktop.releaseVersion = V
    globalThis.fetch = (async (input: any) => (/\.sig$|\/assets\//.test(String(input)) ? new Response(signature)
      : Response.json({ tag_name: `desktop-v${V}`, draft: false, prerelease: false, assets }))) as unknown as typeof fetch
    try {
      const w = await shop()
      const manifest = async () => (await app.handle(new Request('http://localhost/api/desktop/v1/update?platform=windows-x86_64&current=0.2.0', { headers: { authorization: `Bearer ${w.tillA.token}` } }))).status
      const said: Record<string, number> = { here: await manifest() }
      for (const [name, state, home] of [['away', 'active', 'node-x'], ['freezing', 'freezing', 'global'], ['back', 'active', 'global']] as const) {
        await homed(w.org._id, state, home)
        said[name] = await manifest()
      }
      expect(said).toEqual({ here: 200, away: 204, freezing: 204, back: 200 })
    } finally {
      globalThis.fetch = real
      resetDesktopReleaseCache()
    }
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
