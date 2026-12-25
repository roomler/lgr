import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { hostname } from 'node:os'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { tokenize } from 'services/biz/auth.service'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestWarehouse, createTestUser } from '../helpers/factories'
import { beatenAgo } from '../helpers/wall-clock'
import { fiscalDeviceController, setOpenCloseTurnWait } from '../../../api/src/controllers/fiscal-device.controller'
import {
  SERVER_HOLDER_WAIT_MS, heartbeatServerHolds, markServerHeldLost, releaseAllServerDevices, reopenServerHeld,
} from '../../../api/src/websocket/fiscal-server-holds'
import { FISCAL_STOP_WAIT_MS } from '../../../api/src/front/graceful-stop'
import { openTurn } from '../../../api/src/invoicing/lib/owed-z'
import { DEAD_MS, holderIsGone } from 'services/biz/fiscal-presence.service'
import { getRepos } from 'services/context'
import { deviceTurn, deviceTurnTaken, setTurnOpener, setTurnRefusal } from 'fiscal/device-turn'
import * as deviceService from 'fiscal/fiscal-device.service'
import { disconnectAll, isDeviceConnected } from 'fiscal/fiscal-device.service'
import { FiscalDevice, FiscalPresence, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { REPLICATION_META } from 'db/replication/meta.generated'
import { moveProjection } from 'services/biz/move/move-bundle'

/**
 * B51 step 4 (row 94 of `docs/architecture/updates-without-a-gap.md`): a fiscal device the server holds itself over TCP,
 * a printer on the shop's network. Its document keeps that the server holds it (`serverHeldAt`, a field of the node),
 * written by a person's Connect and removed by every path that ends the hold, so that the API serving after a stop opens
 * it again by itself (`reopenServerHeld`), with the Connect route's own checks, and only what a stop let go.
 *
 * The printer is a TCP listener on loopback, which the server may reach here only because the suite's server is not a
 * production one (`FISCAL_TCP_ALLOW_LOOPBACK`, `fiscal/tcp-target.ts`). A Datecs device over TCP opens with the
 * connection alone.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
let app: Elysia
let printer: Server
let printerPort = 0
/** A port nothing listens on: a printer that is off. */
let offPort = 0
let accepted = 0
const sockets: Socket[] = []
const loopbackWas = process.env.FISCAL_TCP_ALLOW_LOOPBACK

beforeAll(async () => {
  await setupTestDB()
  process.env.FISCAL_TCP_ALLOW_LOOPBACK = '1'
  app = new Elysia().use(fiscalDeviceController)
  // It reads what it is sent and answers nothing: a socket with bytes nobody read never hears that it was closed (#1650).
  printer = createServer((s) => { accepted++; sockets.push(s); s.on('error', () => undefined); s.resume() })
  await new Promise<void>((resolve) => printer.listen(0, '127.0.0.1', resolve))
  printerPort = (printer.address() as any).port
  const off = createServer()
  await new Promise<void>((resolve) => off.listen(0, '127.0.0.1', resolve))
  offPort = (off.address() as any).port
  await new Promise<void>((resolve) => off.close(() => resolve()))
}, 60_000)

afterAll(async () => {
  if (loopbackWas === undefined) delete process.env.FISCAL_TCP_ALLOW_LOOPBACK
  else process.env.FISCAL_TCP_ALLOW_LOOPBACK = loopbackWas
  for (const s of sockets) s.destroy()
  await new Promise<void>((resolve) => printer.close(() => resolve()))
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  await releaseAllServerDevices()
  await disconnectAll()
  accepted = 0
  forgetAllHomes()
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

async function call(method: string, path: string, tok: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}

async function shop() {
  const org = await createTestOrg()
  const wh = await createTestWarehouse(org._id)
  const tok = await (signer as any).decorator.jwt.sign(await tokenize(await createTestUser(org._id as any, { role: 'admin' } as any)))
  return { orgId: String(org._id), warehouseId: String(wh._id), tok }
}

/** A device stored as a shop's: by default a Datecs on the loopback printer, over TCP. */
async function device(orgId: string, warehouseId: string, extra: Record<string, unknown> = {}) {
  const d = await FiscalDevice.create({
    orgId, warehouseId, deviceNumber: `DT${Math.floor(Math.random() * 1e6)}`, name: 'Касов апарат TCP', manufacturer: 'datecs',
    connectionType: 'tcp', connectionParams: { ip: '127.0.0.1', tcpPort: printerPort }, status: 'offline', isActive: true, ...extra,
  } as any)
  return String(d._id)
}

const stored = async (id: string) => FiscalDevice.findById(id).lean().exec() as Promise<any>
const marked = async (id: string) => (await stored(id))?.serverHeldAt instanceof Date
const dev = (orgId: string, id: string, op = '') => `/org/${orgId}/fiscal/device/${id}${op}`

describe('B51: the mark that the server holds a device over TCP', () => {
  test('a Connect that opens it marks it; a Disconnect removes the mark', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const id = await device(orgId, warehouseId)
    expect((await call('POST', dev(orgId, id, '/connect'), tok)).status).toBe(200)
    expect(isDeviceConnected(id)).toBe(true)
    expect(await marked(id)).toBe(true)
    expect((await call('POST', dev(orgId, id, '/disconnect'), tok)).status).toBe(200)
    expect(await marked(id)).toBe(false)
  })

  test('a Connect that opens a device not over TCP does not mark it: only a TCP device is the server\'s to open again', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const id = await device(orgId, warehouseId, { connectionType: 'serial', connectionParams: { port: 'COM3' } })
    // The suite has no serial port: the open itself is stood in for, the route's own write is what is read.
    const opened = spyOn(deviceService, 'connectDevice').mockImplementation(async () => ({}) as any)
    try {
      expect((await call('POST', dev(orgId, id, '/connect'), tok)).status).toBe(200)
      expect(opened).toHaveBeenCalledTimes(1)
    } finally {
      opened.mockRestore()
    }
    expect((await stored(id)).status).toBe('online')
    expect(await marked(id)).toBe(false)
  })

  test('a Connect that fails removes it: a printer that is off, an address refused, another holder', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const off = await device(orgId, warehouseId, { connectionParams: { ip: '127.0.0.1', tcpPort: offPort }, serverHeldAt: new Date() })
    expect((await call('POST', dev(orgId, off, '/connect'), tok)).status).toBe(500)
    expect(await marked(off)).toBe(false)

    const refused = await device(orgId, warehouseId, { connectionParams: { ip: '169.254.169.254', tcpPort: 80 }, serverHeldAt: new Date() })
    expect((await call('POST', dev(orgId, refused, '/connect'), tok)).status).toBe(422)
    expect(await marked(refused)).toBe(false)

    const taken = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const d = await stored(taken)
    await FiscalPresence.create({ orgId, deviceNumber: d.deviceNumber, deviceId: taken, kind: 'user', label: 'a browser', instanceId: 'tab-1', podId: 'elsewhere#1', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date() } as any)
    const res = await call('POST', dev(orgId, taken, '/connect'), tok)
    expect(res.status).toBe(409)
    expect(await marked(taken)).toBe(false)
  })

  test('a Connect refused because another SERVER holds it keeps the mark: that is the API before, whose stop lets it go (#1448 mend 1)', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const taken = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const d = await stored(taken)
    await FiscalPresence.create({ orgId, deviceNumber: d.deviceNumber, deviceId: taken, kind: 'server', label: 'another server', podId: 'elsewhere#1', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date() } as any)
    const res = await call('POST', dev(orgId, taken, '/connect'), tok)
    expect(res.status).toBe(409)
    expect(res.json.code).toBe('bridge_in_use')
    expect(await marked(taken)).toBe(true)
    expect(isDeviceConnected(taken)).toBe(false)
  })

  test('another holder that takes it from the server removes it', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const id = await device(orgId, warehouseId)
    expect((await call('POST', dev(orgId, id, '/connect'), tok)).status).toBe(200)
    const d = await stored(id)
    // An admin's takeover on another process replaced the server's row.
    await FiscalPresence.updateOne({ orgId: d.orgId, deviceNumber: d.deviceNumber }, { $set: { connId: 'theirs', podId: 'elsewhere#1', label: 'a till' } })
    await heartbeatServerHolds()
    expect(isDeviceConnected(id)).toBe(false)
    expect(await marked(id)).toBe(false)
  })

  test('a deactivation removes it, by its route and by an edit; so does an edit off TCP, or to another manufacturer while it is open', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const viaRoute = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    expect((await call('DELETE', dev(orgId, viaRoute), tok)).status).toBe(200)
    expect(await marked(viaRoute)).toBe(false)

    const viaEdit = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    expect((await call('PUT', dev(orgId, viaEdit), tok, { isActive: false })).status).toBe(200)
    expect(await marked(viaEdit)).toBe(false)

    const offTcp = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    expect((await call('PUT', dev(orgId, offTcp), tok, { connectionType: 'serial', connectionParams: { port: 'COM3' } })).status).toBe(200)
    expect(await marked(offTcp)).toBe(false)

    const other = await device(orgId, warehouseId)
    expect((await call('POST', dev(orgId, other, '/connect'), tok)).status).toBe(200)
    // An edit of its name keeps it.
    expect((await call('PUT', dev(orgId, other), tok, { name: 'Каса 2' })).status).toBe(200)
    expect(await marked(other)).toBe(true)
    expect((await call('PUT', dev(orgId, other), tok, { manufacturer: 'tremol' })).status).toBe(200)
    expect(isDeviceConnected(other)).toBe(false)
    expect(await marked(other)).toBe(false)
    expect(await FiscalPresence.countDocuments({ deviceId: other })).toBe(0)
  })

  test('the mark is the node\'s: a move of the organisation never carries it', () => {
    const doc = { _id: 'x', orgId: 'o', deviceNumber: 'DT1', name: 'n', status: 'online', serverHeldAt: new Date(), bridgeLostAt: new Date() }
    expect(REPLICATION_META.FiscalDevice.node).toContain('serverHeldAt')
    const carried = moveProjection(REPLICATION_META.FiscalDevice as any, doc as any)
    expect('serverHeldAt' in carried).toBe(false)
    expect(carried.deviceNumber).toBe('DT1')
  })
})

describe('B51: the API that serves next opens each device the server held over TCP', () => {
  test('told to serve, it marks each as lost, of the orgs whose home is here only', async () => {
    const here = await shop()
    const away = await shop()
    const held = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date() })
    const notHeld = await device(here.orgId, here.warehouseId)
    // Marked, but no longer the server's to open: a sale on either must not wait for it.
    const inactive = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date(), isActive: false })
    const serial = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date(), connectionType: 'serial', connectionParams: { port: 'COM3' } })
    const elsewhere = await device(away.orgId, away.warehouseId, { serverHeldAt: new Date() })
    await OrgHome.create({ orgId: away.orgId, home: 'master-elsewhere0000001', epoch: 1, state: 'active' } as any)
    forgetAllHomes()
    expect(await markServerHeldLost()).toBe(1)
    expect((await stored(held)).bridgeLostAt).toBeInstanceOf(Date)
    for (const id of [notHeld, inactive, serial, elsewhere]) expect({ id, lost: (await stored(id)).bridgeLostAt }).toEqual({ id, lost: undefined })
  })

  test('at a start, once the row a process that ended left has lapsed: opened, marked online, the mark kept', async () => {
    const { orgId, warehouseId } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const d = await stored(id)
    // The API before it ended without freeing its row, 18 s ago: it lapses at 20.
    await FiscalPresence.create({ orgId, deviceNumber: d.deviceNumber, deviceId: id, kind: 'server', label: 'the server', podId: 'ended#1', connId: 'ended', connectedAt: new Date(), heartbeatAt: new Date() } as any)
    await beatenAgo({ deviceId: id }, 18_000)
    const started = Date.now()
    expect(await reopenServerHeld({ pollMs: 200 })).toEqual([{ deviceNumber: d.deviceNumber, outcome: 'opened' }])
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000)
    expect(isDeviceConnected(id)).toBe(true)
    expect(accepted).toBe(1)
    const after = await stored(id)
    expect(after.status).toBe('online')
    expect(after.serverHeldAt).toBeInstanceOf(Date)
  }, 30_000)

  test('with no wait given, 20 s at most: a row that lapses within them is waited for, one a person still holds after them is theirs', async () => {
    const { orgId, warehouseId } = await shop()
    const lapses = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const live = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const [l, v] = [await stored(lapses), await stored(live)]
    // The API before it ended 3 s ago: its row lapses 17 s from now. A person's browser keeps its row live (a holder of
    // kind `server` is waited for longer, #1448: below).
    await FiscalPresence.create({ orgId, deviceNumber: l.deviceNumber, deviceId: lapses, kind: 'server', label: 'the server', podId: 'ended#1', connId: 'ended', connectedAt: new Date(), heartbeatAt: new Date() } as any)
    await beatenAgo({ deviceId: lapses }, 3_000)
    await FiscalPresence.create({ orgId, deviceNumber: v.deviceNumber, deviceId: live, kind: 'user', label: 'a browser', instanceId: 'tab-1', podId: 'elsewhere#1', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date(Date.now() + 60_000) } as any)
    const started = Date.now()
    const out = await reopenServerHeld({ pollMs: 250 })
    const took = Date.now() - started
    expect(new Map(out.map(o => [o.deviceNumber, o.outcome]))).toEqual(new Map([[l.deviceNumber, 'opened'], [v.deviceNumber, 'held-elsewhere']]))
    expect(took).toBeGreaterThanOrEqual(19_500)
    expect(took).toBeLessThan(23_000)
  }, 40_000)

  test('read again once held: one deactivated, moved off TCP, or of an org moved away while it waited is not opened, and nothing writes it online', async () => {
    const here = await shop()
    const away = await shop()
    const deactivated = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date() })
    const offTcp = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date() })
    const moved = await device(away.orgId, away.warehouseId, { serverHeldAt: new Date() })
    const kept = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date() })
    // Each held by another process while the reopen starts: it waits.
    for (const id of [deactivated, offTcp, moved, kept]) {
      const d = await stored(id)
      await FiscalPresence.create({ orgId: d.orgId, deviceNumber: d.deviceNumber, deviceId: id, kind: 'server', label: 'another server', podId: 'elsewhere#1', connId: `theirs-${id}`, connectedAt: new Date(), heartbeatAt: new Date(Date.now() + 60_000) } as any)
    }
    const reopening = reopenServerHeld({ waitMs: 10_000, pollMs: 100 })
    await Bun.sleep(400)
    // Meanwhile: a person deactivates one, moves one off TCP, and the other org moves to another home.
    expect((await call('DELETE', dev(here.orgId, deactivated), here.tok)).status).toBe(200)
    expect((await call('PUT', dev(here.orgId, offTcp), here.tok, { connectionType: 'serial', connectionParams: { port: 'COM3' } })).status).toBe(200)
    await OrgHome.create({ orgId: away.orgId, home: 'master-elsewhere0000001', epoch: 1, state: 'active' } as any)
    forgetAllHomes()
    // Then the other holder lets go of all four.
    await FiscalPresence.deleteMany({ connId: /^theirs-/ })
    const out = await reopening
    const by = new Map(out.map(o => [o.deviceNumber, o.outcome]))
    for (const id of [deactivated, offTcp, moved]) {
      const d = await stored(id)
      expect({ id, outcome: by.get(d.deviceNumber), status: d.status, open: isDeviceConnected(id) }).toEqual({ id, outcome: 'gone', status: 'offline', open: false })
    }
    expect(by.get((await stored(kept)).deviceNumber)).toBe('opened')
    expect(accepted).toBe(1)
    // Its hold let go; the mark as each write left it: the moved org's is its new home's to read.
    expect(await FiscalPresence.countDocuments({ deviceId: { $in: [deactivated, offTcp, moved] } })).toBe(0)
    expect([await marked(deactivated), await marked(offTcp), await marked(moved)]).toEqual([false, false, true])
  }, 30_000)

  test('one that does not open is not marked error and keeps its mark; one a person holds is left to them, its mark removed', async () => {
    const { orgId, warehouseId } = await shop()
    const off = await device(orgId, warehouseId, { connectionParams: { ip: '127.0.0.1', tcpPort: offPort }, serverHeldAt: new Date(), status: 'online' })
    const theirs = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const t = await stored(theirs)
    // A live holder that is not a server (a person's browser), which keeps its row.
    await FiscalPresence.create({ orgId, deviceNumber: t.deviceNumber, deviceId: theirs, kind: 'user', label: 'a browser', instanceId: 'tab-1', podId: 'elsewhere#1', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date(Date.now() + 60_000) } as any)
    const out = await reopenServerHeld({ waitMs: 1_000, pollMs: 200 })
    expect(new Map(out.map(o => [o.deviceNumber, o.outcome]))).toEqual(new Map([[(await stored(off)).deviceNumber, 'failed'], [t.deviceNumber, 'held-elsewhere']]))
    const o = await stored(off)
    expect(o.status).not.toBe('error')
    expect(o.serverHeldAt).toBeInstanceOf(Date)
    expect(isDeviceConnected(off)).toBe(false)
    expect(await marked(theirs)).toBe(false)
    expect(isDeviceConnected(theirs)).toBe(false)
    expect(await FiscalPresence.countDocuments({ deviceId: off })).toBe(0)
  }, 30_000)

  test('none is opened that is inactive, no longer TCP, at an address refused, or of an org whose home is elsewhere', async () => {
    const here = await shop()
    const away = await shop()
    const inactive = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date(), isActive: false })
    const serial = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date(), connectionType: 'serial', connectionParams: { port: 'COM3' } })
    const refused = await device(here.orgId, here.warehouseId, { serverHeldAt: new Date(), connectionParams: { ip: '169.254.169.254', tcpPort: printerPort } })
    const elsewhere = await device(away.orgId, away.warehouseId, { serverHeldAt: new Date() })
    await OrgHome.create({ orgId: away.orgId, home: 'master-elsewhere0000001', epoch: 1, state: 'active' } as any)
    forgetAllHomes()
    const out = await reopenServerHeld({ waitMs: 500, pollMs: 100 })
    const by = new Map(out.map(o => [o.deviceNumber, o.outcome]))
    expect(by.get((await stored(inactive)).deviceNumber)).toBe('inactive')
    expect(by.get((await stored(serial)).deviceNumber)).toBe('not-tcp')
    expect(by.get((await stored(refused)).deviceNumber)).toBe('refused')
    expect(by.has((await stored(elsewhere)).deviceNumber)).toBe(false)
    expect(accepted).toBe(0)
    for (const id of [inactive, serial, refused, elsewhere]) expect(isDeviceConnected(id)).toBe(false)
    // An inactive one and one off TCP are not the server's to open any more; a refused one waits for its address to be
    // corrected, and one of another home is that home's.
    expect([await marked(inactive), await marked(serial), await marked(refused), await marked(elsewhere)]).toEqual([false, false, true, true])
    expect((await stored(refused)).status).not.toBe('error')
  }, 30_000)
})

/** A presence row another process holds, live for a minute: by default the API before this one (kind `server`). */
async function heldByAnother(id: string, extra: Record<string, unknown> = {}) {
  const d = await stored(id)
  await FiscalPresence.create({
    orgId: d.orgId, deviceNumber: d.deviceNumber, deviceId: id, kind: 'server', label: 'the API before', podId: 'before#1',
    connId: `theirs-${id}`, connectedAt: new Date(), heartbeatAt: new Date(Date.now() + 60_000), ...extra,
  } as any)
}

describe('FR-20.127: a holder that is known to be gone', () => {
  test('the API before, ended hard: its row is live for 20 s more, and the device is opened at once', async () => {
    const { orgId, warehouseId } = await shop()
    const [ended, runs] = [await device(orgId, warehouseId, { serverHeldAt: new Date() }), await device(orgId, warehouseId, { serverHeldAt: new Date() })]
    const child = Bun.spawn([process.execPath, '-e', '0'])
    await child.exited
    await heldByAnother(ended, { podId: `${hostname()}#${child.pid}` })
    // One that runs is waited for, though it is of this machine.
    await heldByAnother(runs, { podId: `${hostname()}#${process.ppid}` })
    const at = Date.now()
    const out = await reopenServerHeld({ waitMs: 1_500, serverWaitMs: 1_500, pollMs: 100 })
    expect(out.map(o => o.outcome)).toEqual(['opened', 'held-elsewhere'])
    expect({ open: isDeviceConnected(ended), other: isDeviceConnected(runs) }).toEqual({ open: true, other: false })
    expect(Date.now() - at).toBeLessThan(5_000)
  }, 30_000)

  test('gone only by the word that no process has that number: one of another user is not', () => {
    let code = 'EPERM'
    const kill = spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(code), { code }) })
    try {
      expect(holderIsGone({ podId: `${hostname()}#4` })).toBe(false)
      code = 'ESRCH'
      expect(holderIsGone({ podId: `${hostname()}#4` })).toBe(true)
    } finally { kill.mockRestore() }
  })

  test('a bridge\'s row is waited for all the same: the till may come back with it', async () => {
    const { orgId, warehouseId } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const child = Bun.spawn([process.execPath, '-e', '0'])
    await child.exited
    await heldByAnother(id, { kind: 'user', instanceId: 'tab-1', podId: `${hostname()}#${child.pid}` })
    expect((await reopenServerHeld({ waitMs: 500, pollMs: 100 }))[0]!.outcome).toBe('held-elsewhere')
  }, 30_000)
})

/** Each socket the printer accepted that the server has not closed, once the closes have arrived. */
async function openSockets(): Promise<number> {
  await Bun.sleep(300)
  return sockets.filter(s => !s.destroyed && s.readyState === 'open').length
}

describe('#1448: a change while the reopen opens the device (each in the device\'s turn)', () => {
  /** `connectDevice` that takes 800 ms before it opens: the window review 3 found (`b51-rv3-race`). */
  function slowOpen() {
    const real = deviceService.connectDevice
    return spyOn(deviceService, 'connectDevice').mockImplementation(async (...a: any[]) => {
      await Bun.sleep(800)
      return (real as any)(...a)
    })
  }

  for (const [what, method, op] of [['Disconnect', 'POST', '/disconnect'], ['deactivation', 'DELETE', '']] as const) {
    test(`a ${what} while its open is in flight: closed, not online, its mark and its row gone`, async () => {
      const { orgId, warehouseId, tok } = await shop()
      const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
      const slow = slowOpen()
      let route: { status: number }
      try {
        const reopening = reopenServerHeld({ waitMs: 2_000, pollMs: 100 })
        await Bun.sleep(300)
        route = await call(method, dev(orgId, id, op), tok)
        await reopening
      } finally {
        slow.mockRestore()
      }
      expect(route.status).toBe(200)
      const d = await stored(id)
      expect({ open: isDeviceConnected(id), marked: d.serverHeldAt instanceof Date, rows: await FiscalPresence.countDocuments({ deviceId: id }) })
        .toEqual({ open: false, marked: false, rows: 0 })
      // A Disconnect says it is offline; a deactivation says it is inactive (its status is left as it was).
      if (method === 'DELETE') expect(d.isActive).toBe(false)
      else expect(d.status).toBe('offline')
      expect(await openSockets()).toBe(0)
    }, 30_000)

    test(`a ${what} whose own write lands after the open: it waits for the open's turn and closes what it opened`, async () => {
      // The last window: without the turn, the route's close finds nothing open yet, the open then writes `online`
      // (still marked), and the route's write comes after: a connection open that nothing says is open.
      const { orgId, warehouseId, tok } = await shop()
      const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
      const repo = getRepos().fiscalDevices
      const realUpdate = repo.updateInOrg.bind(repo)
      const late = spyOn(repo, 'updateInOrg').mockImplementation(async (...a: any[]) => {
        if ((a[2] as any)?.status !== 'online') await Bun.sleep(1_000)
        return (realUpdate as any)(...a)
      })
      const slow = slowOpen()
      let route: { status: number }
      try {
        const reopening = reopenServerHeld({ waitMs: 2_000, pollMs: 100 })
        await Bun.sleep(300)
        route = await call(method, dev(orgId, id, op), tok)
        await reopening
      } finally {
        slow.mockRestore()
        late.mockRestore()
      }
      expect(route.status).toBe(200)
      const d = await stored(id)
      expect({ open: isDeviceConnected(id), marked: d.serverHeldAt instanceof Date, rows: await FiscalPresence.countDocuments({ deviceId: id }) })
        .toEqual({ open: false, marked: false, rows: 0 })
      if (method === 'DELETE') expect(d.isActive).toBe(false)
      else expect(d.status).toBe('offline')
      expect(await openSockets()).toBe(0)
    }, 30_000)
  }

  test('a person\'s Connect while it opens: one connection is left, not two, and the device marked and open', async () => {
    // (Not the proof of the turn: `connectDevice` closes a connection it finds before it opens; the delayed writes
    // above are.)
    const { orgId, warehouseId, tok } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const slow = slowOpen()
    let route: { status: number }
    let out: any
    try {
      const reopening = reopenServerHeld({ waitMs: 2_000, pollMs: 100 })
      await Bun.sleep(300)
      route = await call('POST', dev(orgId, id, '/connect'), tok)
      out = await reopening
    } finally {
      slow.mockRestore()
    }
    expect(route.status).toBe(200)
    expect(out.map((o: any) => o.outcome)).toEqual(['opened'])
    expect(isDeviceConnected(id)).toBe(true)
    expect(await openSockets()).toBe(1)
    expect(await marked(id)).toBe(true)
  }, 30_000)

  for (const [what, change] of [
    ['its mark removed (a Disconnect)', { $unset: { serverHeldAt: 1 }, $set: { status: 'offline' } }],
    ['deactivated', { $set: { isActive: false } }],
    ['moved off TCP', { $set: { connectionType: 'serial', connectionParams: { port: 'COM3' } } }],
  ] as const) {
    test(`${what} by another process while it opens: not written online, closed and let go`, async () => {
      // Another process's write takes no turn here: the write that says `online` is made only if it is still the
      // server's to open.
      const { orgId, warehouseId } = await shop()
      const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
      const slow = slowOpen()
      let out: any
      try {
        const reopening = reopenServerHeld({ waitMs: 2_000, pollMs: 100 })
        await Bun.sleep(300)
        await FiscalDevice.updateOne({ _id: id }, change as any).exec()
        out = await reopening
      } finally {
        slow.mockRestore()
      }
      expect(out.map((o: any) => o.outcome)).toEqual(['gone'])
      const d = await stored(id)
      expect({ open: isDeviceConnected(id), online: d.status === 'online', rows: await FiscalPresence.countDocuments({ deviceId: id }) })
        .toEqual({ open: false, online: false, rows: 0 })
      expect(await openSockets()).toBe(0)
    }, 30_000)
  }

  test('its org moved away while it opens: not written online, closed and let go', async () => {
    const { orgId, warehouseId } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const slow = slowOpen()
    let out: any
    try {
      const reopening = reopenServerHeld({ waitMs: 2_000, pollMs: 100 })
      await Bun.sleep(300)
      await OrgHome.create({ orgId, home: 'master-elsewhere0000001', epoch: 1, state: 'active' } as any)
      forgetAllHomes()
      out = await reopening
    } finally {
      slow.mockRestore()
    }
    expect(out.map((o: any) => o.outcome)).toEqual(['gone'])
    expect({ open: isDeviceConnected(id), online: (await stored(id)).status === 'online', rows: await FiscalPresence.countDocuments({ deviceId: id }) })
      .toEqual({ open: false, online: false, rows: 0 })
  }, 30_000)
})

describe('#1448: the turn of an open or a close prints nothing', () => {
  test('a till\'s update refuses no Connect, Disconnect or reopen, and no opener runs in their turns', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const id = await device(orgId, warehouseId)
    const held = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    let opened = 0
    setTurnRefusal(async () => 'a till is updating')
    setTurnOpener(async () => { opened++ })
    try {
      expect((await call('POST', dev(orgId, id, '/connect'), tok)).status).toBe(200)
      expect((await call('POST', dev(orgId, id, '/disconnect'), tok)).status).toBe(200)
      expect((await reopenServerHeld({ waitMs: 500, pollMs: 100 })).map(o => o.outcome)).toEqual(['opened'])
    } finally {
      setTurnRefusal(null)
      // The one the routes installed, never null: the files after this one in the process sell and close with it.
      setTurnOpener(openTurn)
    }
    expect(isDeviceConnected(held)).toBe(true)
    expect(opened).toBe(0)
  }, 30_000)
})

describe('#1448: what changes while the reopen waits for the device', () => {
  test('a Disconnect, a deactivation or a move off TCP by any write, and its mark removed alone: none opened; an address changed: opened at the new one', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const disconnected = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    // Each written by a raw write that changes that one field only: the re-read must ask for each.
    const inactive = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const serial = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const unmarked = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    // Stored at a port where nothing listens; corrected to the printer's while it waits.
    const moved = await device(orgId, warehouseId, { serverHeldAt: new Date(), connectionParams: { ip: '127.0.0.1', tcpPort: offPort } })
    for (const id of [disconnected, inactive, serial, unmarked, moved]) await heldByAnother(id)
    const reopening = reopenServerHeld({ waitMs: 10_000, pollMs: 100 })
    await Bun.sleep(400)
    expect((await call('POST', dev(orgId, disconnected, '/disconnect'), tok)).status).toBe(200)
    await FiscalDevice.updateOne({ _id: inactive }, { $set: { isActive: false } }).exec()
    await FiscalDevice.updateOne({ _id: serial }, { $set: { connectionType: 'serial' } }).exec()
    await FiscalDevice.updateOne({ _id: unmarked }, { $unset: { serverHeldAt: 1 } }).exec()
    expect((await call('PUT', dev(orgId, moved), tok, { connectionParams: { ip: '127.0.0.1', tcpPort: printerPort } })).status).toBe(200)
    // Then the API before lets go of all of them.
    await FiscalPresence.deleteMany({ connId: /^theirs-/ })
    const out = await reopening
    const by = new Map(out.map(o => [o.deviceNumber, o.outcome]))
    for (const id of [disconnected, inactive, serial, unmarked]) {
      expect({ id, outcome: by.get((await stored(id)).deviceNumber), open: isDeviceConnected(id) }).toEqual({ id, outcome: 'gone', open: false })
    }
    expect(by.get((await stored(moved)).deviceNumber)).toBe('opened')
    expect(isDeviceConnected(moved)).toBe(true)
    // Only the one at its new address was ever connected to: none of the others was opened and closed again.
    expect(accepted).toBe(1)
    expect(await FiscalPresence.countDocuments({ deviceId: { $in: [disconnected, inactive, serial, unmarked] } })).toBe(0)
  }, 30_000)
})

describe('#1448: the API before still holds the device past the 20 s', () => {
  test('a holder of kind server keeps the mark, and the device is opened once its row goes', async () => {
    const { orgId, warehouseId } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    await heldByAnother(id)
    const started = Date.now()
    const reopening = reopenServerHeld({ waitMs: 500, serverWaitMs: 10_000, pollMs: 100 })
    // Past the wait for a row that lapses: still waiting, its mark kept.
    await Bun.sleep(1_500)
    expect(await marked(id)).toBe(true)
    expect(isDeviceConnected(id)).toBe(false)
    // The API before ends its stop and lets it go.
    await FiscalPresence.deleteMany({ connId: /^theirs-/ })
    const out = await reopening
    expect(out.map(o => o.outcome)).toEqual(['opened'])
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500)
    expect(isDeviceConnected(id)).toBe(true)
    expect((await stored(id)).status).toBe('online')
    expect(await marked(id)).toBe(true)
  }, 30_000)

  test('a person\'s Connect during the wait is refused and keeps the mark; once the API before lets go, the reopen opens it (#1448 mend 1)', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    await heldByAnother(id)
    const reopening = reopenServerHeld({ waitMs: 300, serverWaitMs: 10_000, pollMs: 100 })
    await Bun.sleep(600)
    const res = await call('POST', dev(orgId, id, '/connect'), tok)
    expect({ status: res.status, code: res.json?.code }).toEqual({ status: 409, code: 'bridge_in_use' })
    expect(await marked(id)).toBe(true)
    // The API before ends its stop and lets it go.
    await FiscalPresence.deleteMany({ connId: /^theirs-/ })
    const out = await reopening
    expect(out.map(o => o.outcome)).toEqual(['opened'])
    expect(isDeviceConnected(id)).toBe(true)
    expect((await stored(id)).status).toBe('online')
    expect(await marked(id)).toBe(true)
    expect(accepted).toBe(1)
  }, 30_000)

  test('bounded: one it still holds after the server wait is left to it, its mark kept; a person\'s after the short wait, its mark removed', async () => {
    const { orgId, warehouseId } = await shop()
    const server = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const person = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    await heldByAnother(server)
    await heldByAnother(person, { kind: 'user', label: 'a browser', instanceId: 'tab-1' })
    const started = Date.now()
    const out = await reopenServerHeld({ waitMs: 300, serverWaitMs: 1_500, pollMs: 100 })
    const took = Date.now() - started
    expect(new Map(out.map(o => [o.deviceNumber, o.outcome]))).toEqual(new Map([
      [(await stored(server)).deviceNumber, 'held-elsewhere'], [(await stored(person)).deviceNumber, 'held-elsewhere'],
    ]))
    expect(took).toBeGreaterThanOrEqual(1_500)
    expect(took).toBeLessThan(5_000)
    expect([await marked(server), await marked(person)]).toEqual([true, false])
    expect(accepted).toBe(0)
  }, 30_000)

  test('the bound: the API before\'s stop, its supervisor\'s grace after it, its row\'s lapse, and one lapse more', () => {
    expect(SERVER_HOLDER_WAIT_MS).toBe(FISCAL_STOP_WAIT_MS + 15_000 + 2 * DEAD_MS)
    expect(SERVER_HOLDER_WAIT_MS).toBe(1_765_000)
  })

  test('a stop of this process ends the wait: the mark kept, nothing opened', async () => {
    const { orgId, warehouseId } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    await heldByAnother(id)
    let stop = false
    const reopening = reopenServerHeld({ waitMs: 300, serverWaitMs: 10_000, pollMs: 100, stopping: () => stop })
    await Bun.sleep(600)
    stop = true
    const out = await reopening
    expect(out.map(o => o.outcome)).toEqual(['stopping'])
    expect(await marked(id)).toBe(true)
    expect(isDeviceConnected(id)).toBe(false)
  }, 30_000)
})

/**
 * #1448 mend 1 (ruling 4): a person's Connect, Disconnect and deactivation take the device's turn, behind a document
 * printing on it: past the wait, 409 `device_busy`, and nothing of theirs is done. The wait shortened here
 * (`setOpenCloseTurnWait`); the route's is 30 s.
 */
describe('#1448: behind a document printing, an open or a close waits its turn, then 409 device_busy, nothing changed', () => {
  const WAIT_MS = 300
  /** A document printing on the device: its turn held until `done()`. */
  async function printing(id: string) {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const turn = deviceTurn(id, () => gate)
    for (let i = 0; i < 50 && !deviceTurnTaken(id); i++) await Bun.sleep(10)
    expect(deviceTurnTaken(id)).toBe(true)
    return { done: async () => { finish(); await turn } }
  }
  /** What a route behind the print must leave as it was. */
  async function what(id: string) {
    const d = await stored(id)
    return {
      marked: d.serverHeldAt instanceof Date, isActive: d.isActive, status: d.status, connectionType: d.connectionType, manufacturer: d.manufacturer,
      open: isDeviceConnected(id), rows: await FiscalPresence.countDocuments({ deviceId: id }),
    }
  }

  for (const [what_, method, op, body, open] of [
    ['a Connect', 'POST', '/connect', undefined, false],
    ['a Disconnect', 'POST', '/disconnect', undefined, true],
    ['a deactivation (DELETE)', 'DELETE', '', undefined, true],
    ['an edit that deactivates', 'PUT', '', { isActive: false }, true],
    ['an edit off TCP', 'PUT', '', { connectionType: 'serial', connectionParams: { port: 'COM3' } }, true],
    ['an edit to another manufacturer', 'PUT', '', { manufacturer: 'tremol' }, true],
  ] as const) {
    test(`${what_}: waits, then 409 device_busy, nothing changed; once the print ends, it is done`, async () => {
      const { orgId, warehouseId, tok } = await shop()
      const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
      if (open) expect((await call('POST', dev(orgId, id, '/connect'), tok)).status).toBe(200)
      const before = await what(id)
      setOpenCloseTurnWait(WAIT_MS)
      const print = await printing(id)
      let res: { status: number; json: any }
      let took = 0
      try {
        const t = Date.now()
        res = await call(method, dev(orgId, id, op), tok, body)
        took = Date.now() - t
        expect({ status: res.status, code: res.json?.code }).toEqual({ status: 409, code: 'device_busy' })
        expect(took).toBeGreaterThanOrEqual(WAIT_MS - 20)
        expect(await what(id)).toEqual(before)
      } finally {
        await print.done()
        setOpenCloseTurnWait(null)
      }
      // The print ended: the same ask is done.
      expect((await call(method, dev(orgId, id, op), tok, body)).status).toBe(200)
    }, 30_000)
  }

  test('an edit that changes nothing of the connection (its name) takes no turn: done while it prints', async () => {
    const { orgId, warehouseId, tok } = await shop()
    const id = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    expect((await call('POST', dev(orgId, id, '/connect'), tok)).status).toBe(200)
    setOpenCloseTurnWait(WAIT_MS)
    const print = await printing(id)
    try {
      // Behind the print, a turn would answer 409 after the wait: 200 is an edit that took none.
      expect((await call('PUT', dev(orgId, id), tok, { name: 'Каса 3' })).status).toBe(200)
    } finally {
      await print.done()
      setOpenCloseTurnWait(null)
    }
    expect((await stored(id)).name).toBe('Каса 3')
    expect(await marked(id)).toBe(true)
  }, 30_000)
})
