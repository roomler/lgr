import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { tokenize } from 'services/biz/auth.service'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestWarehouse, createTestUser } from '../helpers/factories'
import { fiscalDeviceController } from '../../../api/src/controllers/fiscal-device.controller'
import {
  heartbeatServerHolds, markServerHeldLost, releaseAllServerDevices, reopenServerHeld,
} from '../../../api/src/websocket/fiscal-server-holds'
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
  printer = createServer((s) => { accepted++; sockets.push(s); s.on('error', () => undefined) })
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
    await FiscalPresence.create({ orgId, deviceNumber: d.deviceNumber, deviceId: taken, kind: 'server', label: 'another server', podId: 'elsewhere#1', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date() } as any)
    const res = await call('POST', dev(orgId, taken, '/connect'), tok)
    expect(res.status).toBe(409)
    expect(await marked(taken)).toBe(false)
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
    await FiscalPresence.create({ orgId, deviceNumber: d.deviceNumber, deviceId: id, kind: 'server', label: 'the server', podId: 'ended#1', connId: 'ended', connectedAt: new Date(), heartbeatAt: new Date(Date.now() - 18_000) } as any)
    const started = Date.now()
    expect(await reopenServerHeld({ pollMs: 200 })).toEqual([{ deviceNumber: d.deviceNumber, outcome: 'opened' }])
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000)
    expect(isDeviceConnected(id)).toBe(true)
    expect(accepted).toBe(1)
    const after = await stored(id)
    expect(after.status).toBe('online')
    expect(after.serverHeldAt).toBeInstanceOf(Date)
  }, 30_000)

  test('with no wait given, 20 s at most: a row that lapses within them is waited for, one still live after them is another\'s', async () => {
    const { orgId, warehouseId } = await shop()
    const lapses = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const live = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const [l, v] = [await stored(lapses), await stored(live)]
    // The API before it ended 3 s ago: its row lapses 17 s from now. Another holder keeps its row live.
    await FiscalPresence.create({ orgId, deviceNumber: l.deviceNumber, deviceId: lapses, kind: 'server', label: 'the server', podId: 'ended#1', connId: 'ended', connectedAt: new Date(), heartbeatAt: new Date(Date.now() - 3_000) } as any)
    await FiscalPresence.create({ orgId, deviceNumber: v.deviceNumber, deviceId: live, kind: 'server', label: 'another server', podId: 'elsewhere#1', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date(Date.now() + 60_000) } as any)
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

  test('one that does not open is not marked error and keeps its mark; one another holder has is left to it, its mark removed', async () => {
    const { orgId, warehouseId } = await shop()
    const off = await device(orgId, warehouseId, { connectionParams: { ip: '127.0.0.1', tcpPort: offPort }, serverHeldAt: new Date(), status: 'online' })
    const theirs = await device(orgId, warehouseId, { serverHeldAt: new Date() })
    const t = await stored(theirs)
    // A live holder on another process, which keeps its row.
    await FiscalPresence.create({ orgId, deviceNumber: t.deviceNumber, deviceId: theirs, kind: 'server', label: 'another server', podId: 'elsewhere#1', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date(Date.now() + 60_000) } as any)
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
