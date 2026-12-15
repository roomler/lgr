import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup.js'
import { createTestOrg, createTestWarehouse, createTestFiscalDevice } from '../helpers/factories.js'
import { captureRejection } from '../helpers/capture-rejection.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Desktop, FiscalDevice, OrgHome } from 'db/models'
import { HomeElsewhereError, forgetAllHomes, homeOf } from 'db/home/home'
import { getPrinter, isDeviceConnected } from 'fiscal/fiscal-device.service'
import { deviceTurn } from 'fiscal/device-turn'
import { livePresence } from 'services/biz/fiscal-presence.service'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { logger } from 'services/logger'
import { bridgeHolder, handleClose, handleMessage, presenceTick } from '../../../api/src/websocket/fiscal-bridge'

/**
 * roomler/lgr#1222: a till's bridge is routed only where its organisation is written, and every bridge the hub routes
 * is told so.
 *
 * On real machines the till's bridge registered on its master while the organisation was freezing for a move to the
 * cloud. The hub routed its printer, then the write guard refused the device's status write, nothing caught it, and
 * the bridge was never answered: it held that socket through the move and back, its sales printing, never told it was
 * registered. These drive the real handler with a stand-in socket on a master whose organisation is not written there,
 * and a status write that fails after the routing is set.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-aaaabridgehomeaa'
const saved = { role: config.node.role, id: config.node.id }

function fakeWs() {
  const sent: any[] = []
  const closed: Array<{ code?: number; reason?: string }> = []
  return {
    raw: { id: Math.random() },
    send: (s: string) => { sent.push(JSON.parse(s)) },
    close: (code?: number, reason?: string) => { closed.push({ code, reason }) },
    sent,
    closed,
    last: (type: string) => [...sent].reverse().find(m => m.type === type),
    has: (type: string) => sent.some(m => m.type === type),
  }
}

/**
 * A master's till: one desktop-bridged device assigned to its desktop, seeded while the org is written here, then the
 * org's home row on this master in `state`.
 */
async function till(state: 'active' | 'freezing' | 'frozen') {
  // A second till is seeded as the first was, while this server is not yet a master.
  ;(config.node as any).role = saved.role
  forgetAllHomes()
  const org = await createTestOrg()
  const wh = await createTestWarehouse(org._id)
  const device = await createTestFiscalDevice(org._id, wh._id, { connectionType: 'desktop', manufacturer: 'datecs' } as any)
  const desktop = await Desktop.create({
    orgId: org._id, name: 'Till 1', machineId: 'm-1', installationId: `inst-${Math.random()}`,
    publicKey: 'x'.repeat(60), keyEpoch: 1, status: 'active', fiscalDeviceIds: [device._id],
  })
  const { token } = signDesktopToken({ desktopId: String(desktop._id), orgId: String(org._id), keyEpoch: 1 })
  await OrgHome.collection.insertOne({ orgId: org._id, home: NODE, epoch: 1, state, since: new Date() } as any)
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  forgetAllHomes()
  const orgId = String(org._id)
  const deviceNumber = String(device.deviceNumber)
  return { orgId, deviceId: String(device._id), deviceNumber, msg: { type: 'fiscal:bridge:register', deviceNumber, orgId, token } }
}

/** The org's home row in `state` now, on `home`, as a move or its end writes it (and forgets the cached home). */
async function homeState(orgId: string, state: string, home = NODE) {
  await OrgHome.collection.updateOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { $set: { state, home } })
  forgetAllHomes()
}

type Till = Awaited<ReturnType<typeof till>>

/** The till's bridge on a new socket, told it is registered. */
async function registered(t: Till) {
  const ws = fakeWs()
  await handleMessage(ws, t.msg)
  expect(ws.last('fiscal:bridge:registered')?.deviceNumber).toBe(t.deviceNumber)
  return ws
}

/** Let go: refused with the word a bridge tries again on, its socket closed, nothing routed, its presence row released. */
async function expectLetGo(t: Till, ws: ReturnType<typeof fakeWs>) {
  expect(ws.last('fiscal:bridge:error')?.code).toBe('org_home_elsewhere')
  expect(ws.closed.map(c => c.reason)).toEqual(['org_home_elsewhere'])
  expect(isDeviceConnected(t.deviceId)).toBe(false)
  expect(bridgeHolder(t.orgId, t.deviceNumber)).toBeNull()
  expect(await livePresence({ orgId: t.orgId, deviceNumber: t.deviceNumber })).toBeNull()
}

/** Still held: told nothing, its socket open, its presence row its own. */
async function expectHeld(t: Till, ws: ReturnType<typeof fakeWs>) {
  expect(ws.has('fiscal:bridge:error')).toBe(false)
  expect(ws.closed).toEqual([])
  expect(await livePresence({ orgId: t.orgId, deviceNumber: t.deviceNumber })).not.toBeNull()
}

/** A status write of the device that fails, whichever call makes it. */
function failingStatusWrite(error: Error) {
  const query: any = { exec: async () => { throw error }, lean: () => query }
  return spyOn(FiscalDevice, 'findOneAndUpdate').mockImplementation((() => query) as any)
}

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  await clearCollections()
}, 60_000)

describe('a bridge is routed only where its organisation is written (#1222)', () => {
  it('refuses a till whose organisation is freezing for a move, says why, and routes nothing', async () => {
    const t = await till('freezing')
    const ws = fakeWs()
    try {
      const thrown = await captureRejection(handleMessage(ws, t.msg))
      expect(thrown).toBeNull()
      expect(ws.last('fiscal:bridge:error')?.code).toBe('org_home_elsewhere')
      expect(ws.has('fiscal:bridge:registered')).toBe(false)
      expect(ws.closed.map(c => c.reason)).toEqual(['org_home_elsewhere'])
      expect(isDeviceConnected(t.deviceId)).toBe(false)
      expect(bridgeHolder(t.orgId, t.deviceNumber)).toBeNull()
      expect(await livePresence({ orgId: t.orgId, deviceNumber: t.deviceNumber })).toBeNull()
    } finally {
      await handleClose(ws)
    }
  })

  it('registers the same till once its organisation is written here again, and tells it so', async () => {
    const t = await till('frozen')
    const refused = fakeWs()
    const thrown = await captureRejection(handleMessage(refused, t.msg))
    await handleClose(refused)
    expect(thrown).toBeNull()
    expect(refused.last('fiscal:bridge:error')?.code).toBe('org_home_elsewhere')

    await homeState(t.orgId, 'active')
    const ws = fakeWs()
    try {
      await handleMessage(ws, t.msg)
      expect(ws.last('fiscal:bridge:registered')?.deviceNumber).toBe(t.deviceNumber)
      expect(isDeviceConnected(t.deviceId)).toBe(true)
      const row: any = await FiscalDevice.findById(t.deviceId).lean()
      expect(row?.status).toBe('online')
    } finally {
      await handleClose(ws)
    }
  })
})

describe('every bridge the hub routes is answered (#1222)', () => {
  it('a status write that fails after the routing is logged, and the bridge is still told it is registered', async () => {
    const t = await till('active')
    const warned = spyOn(logger, 'warn')
    const write = failingStatusWrite(new Error('the database did not answer in time'))
    const ws = fakeWs()
    try {
      const thrown = await captureRejection(handleMessage(ws, t.msg))
      expect(thrown).toBeNull()
      expect(ws.last('fiscal:bridge:registered')?.deviceNumber).toBe(t.deviceNumber)
      expect(isDeviceConnected(t.deviceId)).toBe(true)
      expect(warned.mock.calls.some(c => String(c[1]).includes('could not be marked online'))).toBe(true)
    } finally {
      write.mockRestore()
      warned.mockRestore()
      await handleClose(ws)
    }
  })

  it('a home that left between the check and the status write takes the routing back and tells the bridge why', async () => {
    const t = await till('active')
    const write = failingStatusWrite(new HomeElsewhereError(t.orgId, { ...(await homeOf(t.orgId)), state: 'freezing' }))
    const ws = fakeWs()
    try {
      const thrown = await captureRejection(handleMessage(ws, t.msg))
      expect(thrown).toBeNull()
      expect(ws.last('fiscal:bridge:error')?.code).toBe('org_home_elsewhere')
      expect(ws.has('fiscal:bridge:registered')).toBe(false)
      expect(ws.closed.map(c => c.reason)).toEqual(['org_home_elsewhere'])
      expect(isDeviceConnected(t.deviceId)).toBe(false)
      expect(bridgeHolder(t.orgId, t.deviceNumber)).toBeNull()
      expect(await livePresence({ orgId: t.orgId, deviceNumber: t.deviceNumber })).toBeNull()
    } finally {
      write.mockRestore()
      await handleClose(ws)
    }
  })
})

/**
 * The owner's ruling on #1222, "Hub lets go": when an organisation leaves its master, the hub drops its bridges with
 * `org_home_elsewhere`. They try again and are refused until it is home again. On real machines the till's bridge held
 * the master's hub through the whole stay on the cloud. One presence tick (`HEARTBEAT_MS`) after the home changes;
 * a move freezes the org and forgets its cached home, as `homeState` does here.
 */
describe('the hub lets go of an organisation\'s bridges when it leaves (#1222)', () => {
  it('within one tick of a freeze, and keeps the bridges of an organisation still written here', async () => {
    const t = await till('active')
    const other = await till('active')
    const ws = await registered(t)
    const kept = await registered(other)
    try {
      await presenceTick()
      await expectHeld(t, ws)
      await homeState(t.orgId, 'freezing')
      await presenceTick()
      await expectLetGo(t, ws)
      await expectHeld(other, kept)
      expect(isDeviceConnected(other.deviceId)).toBe(true)
    } finally {
      await handleClose(ws)
      await handleClose(kept)
    }
  })

  it('within one tick once it lives on the cloud; refused there, and told it is registered once it is home again', async () => {
    const t = await till('active')
    const ws = await registered(t)
    const retry = fakeWs()
    const back = fakeWs()
    try {
      await homeState(t.orgId, 'active', 'global')
      await presenceTick()
      await expectLetGo(t, ws)
      // Its retry is refused: on a master whose organisation lives on the cloud, a desktop is told where it went.
      await handleMessage(retry, t.msg)
      expect(retry.last('fiscal:bridge:error')?.code).toBe('org_moved')
      expect(retry.has('fiscal:bridge:registered')).toBe(false)

      await homeState(t.orgId, 'active', NODE)
      await handleMessage(back, t.msg)
      expect(back.last('fiscal:bridge:registered')?.deviceNumber).toBe(t.deviceNumber)
      expect(isDeviceConnected(t.deviceId)).toBe(true)
    } finally {
      for (const s of [ws, retry, back]) await handleClose(s)
    }
  })

  it('a bridge with a command out goes only once the command has ended, and nothing new is routed to it meanwhile', async () => {
    const t = await till('active')
    const ws = await registered(t)
    try {
      const status = getPrinter(t.deviceId).getStatus()
      const command = ws.last('fiscal:command')
      expect(command?.commandId).toBeTruthy()
      await homeState(t.orgId, 'freezing')
      await presenceTick()
      await expectHeld(t, ws)
      expect(isDeviceConnected(t.deviceId)).toBe(false)

      await handleMessage(ws, { type: 'fiscal:response:error', commandId: command.commandId, error: 'the printer answered' })
      expect((await status).errors).toEqual(['the printer answered'])
      await presenceTick()
      await expectLetGo(t, ws)
    } finally {
      await handleClose(ws)
    }
  })

  it('a bridge whose device prints a document goes only once the document has ended, not between its commands', async () => {
    const t = await till('active')
    const ws = await registered(t)
    try {
      let end!: () => void
      const document = deviceTurn(t.deviceId, () => new Promise<void>(resolve => { end = resolve }))
      await homeState(t.orgId, 'freezing')
      await presenceTick()
      await expectHeld(t, ws)
      expect(isDeviceConnected(t.deviceId)).toBe(false)

      end()
      await document
      await presenceTick()
      await expectLetGo(t, ws)
    } finally {
      await handleClose(ws)
    }
  })
})
