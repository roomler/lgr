import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { Desktop, FiscalPresence } from 'db/models'
import { getPrinter, isDeviceConnected } from 'fiscal/fiscal-device.service'
import { setFiscalForwarding } from 'fiscal/fiscal-route'
import { devicesTwoPcsWant } from 'services/biz/desktop/till-bridges.service'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { watchDevice } from 'services/biz/fiscal-presence.service'
import { logger } from 'services/logger'
import { createApiApp } from '../../../api/src/api.js'
import { closeAllBridges, handleClose, handleMessage, handleOpen, setupFiscalBridgeWS } from '../../../api/src/websocket/fiscal-bridge.js'
import { BUSY_MS, IDLE_MS } from '../../../api/src/websocket/till-twin.js'
import { createTestFiscalDevice, createTestOrg, createTestUser, createTestWarehouse } from '../helpers/factories'
import { setClock } from '../helpers/wall-clock'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'

/**
 * #1649: two PCs with one till's identity (a copied disk) do not take the printer from each other for ever: the PC that has it is
 * asked whether it is there, and one that answers keeps it. A till that comes back finds nobody there, and has its printer in a second.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

let app: any
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
const open: any[] = []
beforeAll(async () => { await setupTestDB(); app = createApiApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const ws of open.splice(0)) await handleClose(ws)
  setFiscalForwarding(null)
  await clearCollections()
}, 30_000)

/** A shop with one printer and the till it is assigned to. */
async function shop() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const wh = await createTestWarehouse(org._id)
  const device = await createTestFiscalDevice(org._id, wh._id, { deviceNumber: 'DT1', manufacturer: 'datecs', connectionType: 'desktop', status: 'online' } as any)
  const till = async (name: string) => {
    const d = await Desktop.create({ orgId: org._id, name, installationId: name, machineId: name, publicKey: 'x'.repeat(60), status: 'active', appVersion: '0.2.0', fiscalDeviceIds: [device._id], lastSeenAt: new Date() } as any)
    return { id: String(d._id), token: signDesktopToken({ desktopId: String(d._id), orgId, keyEpoch: 1 }).token as string }
  }
  return { org, orgId, wh, device, deviceId: String(device._id), till, A: await till('Till 1') }
}
type Shop = Awaited<ReturnType<typeof shop>>
const rowOf = (w: Shop): Promise<any> => FiscalPresence.findOne({ deviceId: w.device._id }).lean().exec() as any

/** A PC's connection. `asked`: what it does when it is asked whether it is there. None: nobody is, any more. */
function pc(asked: (ws: any, commandId: string) => void = () => {}) {
  const ws: any = {
    said: [] as any[], closed: null as string | null, asked: 0, commands: [] as any[],
    raw: { id: Math.random() },
    send: (s: string) => {
      const m = JSON.parse(s)
      if (m.type === 'fiscal:command' && !m.frame && m.probe) { ws.asked++; asked(ws, m.commandId) } else (m.type === 'fiscal:command' ? ws.commands : ws.said).push(m)
    },
    close: (_code?: number, why?: string) => { if (ws.closed) return; ws.closed = why ?? 'closed'; void handleClose(ws) },
    last: () => ws.said.at(-1),
    ok: () => ws.last()?.type === 'fiscal:bridge:registered',
  }
  open.push(ws)
  handleOpen(ws)
  return ws
}
/** As a shell answers an empty frame (`bridge.rs#relay`), `ms` after it came. */
const after = (ms: number, id?: string) => (ws: any, commandId: string) => { setTimeout(() => void handleMessage(ws, { type: 'fiscal:response:error', commandId: id ?? commandId, error: 'the hub sent an empty frame' }), ms) }
const alive = after(20)
const register = async (ws: any, token: string, over: object = {}) => {
  const from = performance.now()
  await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: 'DT1', token, ...over })
  return performance.now() - from
}
const REFUSED = { type: 'fiscal:bridge:error', code: 'bridge_in_use', message: 'Another computer is connected as this same till, and has this fiscal device. Close LGR Desktop on the computer the printer is not plugged into.' }

describe('two PCs connected as one till, on one process (#1649)', () => {
  it('the one that has the printer answers, and keeps it: its print is whole, and the other is refused each time it asks', async () => {
    const w = await shop()
    const [first, second] = [pc(alive), pc(alive)]
    await register(first, w.A.token)
    const { connId } = await rowOf(w)
    const print = watchDevice({ orgId: w.orgId, deviceNumber: 'DT1' })
    const warned = spyOn(logger, 'warn')
    try {
      for (let i = 0; i < 3; i++) await register(second, w.A.token)
      expect(second.said).toEqual([REFUSED, REFUSED, REFUSED])
      expect(warned.mock.calls.filter(c => /two computers/.test(String(c[1]))).length).toBe(1)
    } finally { warned.mockRestore() }
    expect({ closed: first.closed, connId: (await rowOf(w)).connId, whole: [print.lost(), await print.alone()] }).toEqual({ closed: null, connId, whole: [false, true] })
    // The one that had it goes: the other has the printer at its next try. A third, minutes later, is said in the log again.
    await handleClose(first)
    await register(second, w.A.token)
    expect(second.ok()).toBe(true)
    setClock(200_000)
    const again = spyOn(logger, 'warn')
    try {
      await register(pc(alive), w.A.token)
      expect(again.mock.calls.filter(c => /two computers/.test(String(c[1]))).length).toBe(1)
    } finally { again.mockRestore(); setClock(0) }
  })

  it('one in the middle of a command answers only after it: it is waited for, and its print is not cut', async () => {
    const w = await shop()
    const first = pc(after(IDLE_MS + 700))
    await register(first, w.A.token)
    const command = (getPrinter(w.deviceId) as any).sendCommand(Buffer.from([1]))
    const second = pc(alive)
    await register(second, w.A.token)
    expect([second.last(), first.closed]).toEqual([REFUSED, null])
    await handleMessage(first, { type: 'fiscal:response', commandId: first.commands[0].commandId, frame: Buffer.from([7]).toString('base64') })
    expect([...await command]).toEqual([7])
  })

  it('a till that comes back ten times in a row, its old connection dead and not known to be: it has its printer each time, in a second', async () => {
    const w = await shop()
    let old = pc()
    await register(old, w.A.token)
    const waited: number[] = []
    for (let i = 0; i < 10; i++) {
      const next = pc()
      waited.push(await register(next, w.A.token))
      expect({ i, ok: next.ok(), old: old.closed }).toEqual({ i, ok: true, old: 'replaced' })
      old = next
    }
    expect(Math.max(...waited)).toBeLessThan(BUSY_MS)
    expect(isDeviceConnected(w.deviceId)).toBe(true)
  }, 40_000)

  it('and where that one had a command out: in a few seconds', async () => {
    const w = await shop()
    await register(pc(), w.A.token)
    const cut = (getPrinter(w.deviceId) as any).sendCommand(Buffer.from([1])).then(() => 'answered', (e: Error) => e.message)
    const next = pc()
    expect(await register(next, w.A.token)).toBeLessThan(BUSY_MS + 2_000)
    expect([next.ok(), await cut]).toEqual([true, 'Fiscal bridge disconnected'])
  })

  it('an answer to another question, or one that comes too late, is none', async () => {
    const w = await shop()
    for (const answer of [after(20, 'of before'), after(IDLE_MS + 300)]) {
      await register(pc(answer), w.A.token)
      const next = pc()
      await register(next, w.A.token)
      expect(next.ok()).toBe(true)
      await handleClose(next)
    }
  })

  it('a connection that registers again is not asked of itself; and one that cannot be asked is not waited for', async () => {
    const w = await shop()
    const one = pc(alive)
    await register(one, w.A.token)
    await register(one, w.A.token)
    expect([one.asked, one.ok()]).toEqual([0, true])
    one.send = () => { throw new Error('the socket is gone') }
    const next = pc()
    expect(await register(next, w.A.token)).toBeLessThan(500)
    expect(next.ok()).toBe(true)
  })

  it('another till is told whose the device is, and the one that has it is not asked', async () => {
    const w = await shop()
    const [first, other] = [pc(alive), pc(alive)]
    await register(first, w.A.token)
    await register(other, (await w.till('Till 2')).token)
    expect([other.last(), first.asked]).toEqual([{ type: 'fiscal:bridge:error', code: 'bridge_in_use', message: 'This device is already connected by Till 1.' }, 0])
  })
})

describe('on two processes (#1649)', () => {
  /** The till's device is held by another process, which answers `there`. */
  async function heldThere(w: Shop, there: () => Response | null | Promise<Response | null>, over: Record<string, unknown> = {}, seen?: (q: Request) => void, next: any = undefined) {
    await FiscalPresence.collection.insertOne({ orgId: w.org._id, deviceNumber: 'DT1', deviceId: w.device._id, kind: 'desktop', label: 'Till 1', desktopId: w.A.id, podId: 'pod-b', podAddr: 'http://pod-b:4001', connId: 'theirs', connectedAt: new Date(), heartbeatAt: new Date(), ...over } as any)
    const asked: string[] = []
    setFiscalForwarding({ forward: async (to, request) => { asked.push(`${to} ${request.url}`); seen?.(request); return there() }, isHop: r => r.headers.get('x-test-hop') === '1', clientIp: () => null, self: () => 'http://pod-a:4001' })
    next ??= pc(alive)
    await register(next, w.A.token)
    return { asked, next, connId: (await rowOf(w)).connId }
  }

  it('the process that has it says that the PC there answers: refused, and the row stays', async () => {
    const w = await shop()
    const r = await heldThere(w, () => Response.json({ answers: true }))
    expect([r.next.last(), r.connId]).toEqual([REFUSED, 'theirs'])
    expect(r.asked).toEqual([`http://pod-b:4001 http://pod-b:4001/api/fiscal-hop/till-answers/${w.deviceId}?till=${w.A.id}`])
  })

  for (const [what, there] of [
    ['nobody answers there', () => Response.json({ answers: false })],
    ['it is an older version, that knows no such question', () => new Response('Not found', { status: 404 })],
    ['it is not reached', () => null],
    ['the way to it fails', () => { throw new Error('no route') }],
    ['something else answers', () => new Response('<html>')],
    ['it answers with an error', () => Response.json({ answers: true }, { status: 500 })],
  ] as Array<[string, () => Response | null]>) it(`${what}: the till has its printer, as before`, async () => {
    const r = await heldThere(await shop(), there)
    expect([r.next.ok(), r.connId === 'theirs', r.asked.length]).toEqual([true, false, 1])
  })

  it('nobody is asked of a row of this process, of a dead one, of one with no address, or of another till\'s', async () => {
    const yes = () => Response.json({ answers: true })
    for (const [over, ok] of [[{ podAddr: 'http://pod-a:4001' }, true], [{ heartbeatAt: new Date(Date.now() - 60_000) }, true], [{ podAddr: null }, true], [{ desktopId: 'another' }, false]] as const) {
      const r = await heldThere(await shop(), yes, over)
      expect({ over, asked: r.asked, ok: r.next.ok() }).toEqual({ over, asked: [], ok })
    }
  })

  it('a process that never answers is waited for no longer than a few seconds', async () => {
    const w = await shop()
    const from = performance.now()
    let hung: Request | undefined
    const r = await heldThere(w, () => new Promise(done => { hung!.signal.addEventListener('abort', () => done(null)) }), {}, q => { hung = q })
    expect([r.next.ok(), performance.now() - from < BUSY_MS + 2_000]).toEqual([true, true])
  }, 20_000)

  it('nobody is asked where the row there is the later one of the two: it has the device', async () => {
    const w = await shop()
    const early = pc()
    await Bun.sleep(50)
    const r = await heldThere(w, () => Response.json({ answers: true }), { takenAt: new Date() }, undefined, early)
    expect([r.asked, early.last()]).toMatchObject([[], { code: 'bridge_in_use', own: true }])
  })

  it('the holder\'s side answers a fiscal hop only, and says yes only of the till that is connected and answers', async () => {
    const w = await shop()
    setFiscalForwarding({ forward: async () => null, isHop: r => r.headers.get('x-test-hop') === '1', clientIp: () => null })
    const ask = async (till: string, hop = true) => {
      const res = await app.handle(new Request(`http://pod-b/api/fiscal-hop/till-answers/${w.deviceId}?till=${till}`, { headers: hop ? { 'x-test-hop': '1' } : {} }))
      return res.status === 200 ? await res.json() : res.status
    }
    expect(await ask(w.A.id)).toEqual({ answers: false })
    const one = pc(alive)
    await register(one, w.A.token)
    expect([await ask(w.A.id), await ask('another'), await ask(w.A.id, false)]).toEqual([{ answers: true }, { answers: false }, 404])
    await handleClose(one)
    await register(pc(), w.A.token)
    expect(await ask(w.A.id)).toEqual({ answers: false })
  })
})

describe('a page (#1649)', () => {
  const page = async (w: Shop, ws: any, instanceId: string) => {
    const user = await createTestUser(w.org._id, { role: 'admin' } as any)
    const token = await signer.sign({ id: String(user._id), orgId: w.orgId, email: user.email, username: user.username, firstName: 'T', lastName: 'S', role: 'admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [] })
    return register(ws, token, { instanceId, orgId: w.orgId })
  }
  async function browserShop() {
    const w = await shop()
    await (w.device as any).constructor.updateOne({ _id: w.device._id }, { $set: { connectionType: 'browser' } })
    return w
  }

  it('its next connection has the device at once, though the one before is up still and would answer', async () => {
    const w = await browserShop()
    const [first, next] = [pc(alive), pc(alive)]
    await page(w, first, 'tab')
    await page(w, next, 'tab')
    expect([next.ok(), first.asked, first.closed]).toEqual([true, 0, 'replaced'])
  })

  it('is told `own` where its own other connection stands, and only there', async () => {
    const w = await browserShop()
    const [old, live] = [pc(), pc()]
    await page(w, live, 'tab')
    await page(w, old, 'tab')
    expect(old.last()).toMatchObject({ code: 'bridge_in_use', own: true })
    const guest = pc()
    await page(w, guest, 'guest')
    expect(guest.last()).toEqual({ type: 'fiscal:bridge:error', code: 'bridge_in_use', message: 'This device is already connected by T S.' })
  })
})

describe('what the Desktops page says (#1649)', () => {
  it('the device two PCs want, while the second asks for it, and no longer', async () => {
    const w = await shop()
    const admin = await createTestUser(w.org._id, { role: 'admin' } as any)
    const token = await signer.sign({ id: String(admin._id), orgId: w.orgId, email: admin.email, username: admin.username, firstName: 'T', lastName: 'S', role: 'admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [] })
    const get = async (path: string) => (await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops${path}`, { headers: { authorization: `Bearer ${token}` } }))).json()
    const says = async () => [(await get('')).desktops[0].twoPcsDeviceIds, (await get(`/${w.A.id}`)).desktop.twoPcsDeviceIds]
    const first = pc(alive)
    await register(first, w.A.token)
    expect(await says()).toEqual([[], []])
    await register(pc(alive), w.A.token)
    expect(await says()).toEqual([[w.deviceId], [w.deviceId]])
    expect((await devicesTwoPcsWant(String((await createTestOrg())._id), [{ _id: w.A.id }])).size).toBe(0)
    const ago = (f: string, ms: number) => FiscalPresence.updateOne({ deviceId: w.device._id }, [{ $set: { [f]: { $subtract: ['$$NOW', ms] } } }] as any).exec()
    await ago('twinAt', 170_000)
    expect(await says()).toEqual([[w.deviceId], [w.deviceId]])
    await ago('twinAt', 190_000)
    expect(await says()).toEqual([[], []])
    // Nor of a row that nobody keeps, nor once the till has claimed it anew.
    await ago('twinAt', 0)
    await ago('heartbeatAt', 30_000)
    expect(await says()).toEqual([[], []])
    first.send = () => { throw new Error('the socket is gone') }
    await register(pc(), w.A.token)
    expect([await says(), 'twinAt' in await rowOf(w)]).toEqual([[[], []], false])
  })

  it('a note that cannot be kept changes nothing for the two', async () => {
    const w = await shop()
    await register(pc(alive), w.A.token)
    const real = FiscalPresence.updateOne
    ;(FiscalPresence as any).updateOne = (...a: any[]) => a[1].$currentDate?.twinAt ? { exec: async () => { throw new Error('the database is away') } } : (real as any).apply(FiscalPresence, a)
    const second = pc(alive)
    try { await register(second, w.A.token) } finally { (FiscalPresence as any).updateOne = real }
    expect(second.last()).toEqual(REFUSED)
  })
})

describe('over a real socket (#1649)', () => {
  it('the first PC answers as a shell does: the second is refused, and the first keeps its printer', async () => {
    const w = await shop()
    const server: any = new Elysia()
    setupFiscalBridgeWS(server)
    server.listen({ port: 0, hostname: '127.0.0.1' })
    const till = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.server.port}/ws/fiscal-bridge`)
      const said = new Promise<any>(r => { ws.onmessage = e => {
        const m = JSON.parse(String(e.data))
        if (m.type === 'fiscal:command') ws.send(JSON.stringify({ type: 'fiscal:response:error', commandId: m.commandId, error: 'the hub sent an empty frame' }))
        else r(m)
      } })
      await new Promise(r => { ws.onopen = r })
      ws.send(JSON.stringify({ type: 'fiscal:bridge:register', deviceNumber: 'DT1', token: w.A.token }))
      return { ws, said: await said }
    }
    try {
      const first = await till()
      expect(first.said.type).toBe('fiscal:bridge:registered')
      const second = await till()
      expect([second.said, first.ws.readyState]).toEqual([REFUSED, WebSocket.OPEN])
    } finally {
      await closeAllBridges()
      await server.stop(true)
    }
  })
})
