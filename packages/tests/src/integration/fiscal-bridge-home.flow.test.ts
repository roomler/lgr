import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup.js'
import { createTestOrg, createTestWarehouse, createTestFiscalDevice } from '../helpers/factories.js'
import { captureRejection } from '../helpers/capture-rejection.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Desktop, FiscalDevice, FiscalPresence, OrgHome } from 'db/models'
import { HomeElsewhereError, forgetAllHomes, homeOf } from 'db/home/home'
import { getPrinter, isDeviceConnected, printerRegistered } from 'fiscal/fiscal-device.service'
import { deviceTurn } from 'fiscal/device-turn'
import { livePresence } from 'services/biz/fiscal-presence.service'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { logger } from 'services/logger'
import { bridgeHolder, handleClose, handleMessage, presenceTick } from '../../../api/src/websocket/fiscal-bridge'
import { letGo, writeDevice, type HeldBridge } from '../../../api/src/websocket/fiscal-bridge-device'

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
  const ws = {
    raw: { id: Math.random() },
    send: (s: string) => {
      const m = JSON.parse(s)
      // The read of the fiscal memory's number, which a bridge asks as it registers (#1650), ends at once: none of these is about it.
      if (m.type === 'fiscal:command' && Buffer.from(m.frame, 'base64')[3] === 0x5A) void answer(ws, m)
      else sent.push(m)
    },
    close: (code?: number, reason?: string) => { closed.push({ code, reason }) },
    sent,
    closed,
    last: (type: string) => [...sent].reverse().find(m => m.type === type),
    has: (type: string) => sent.some(m => m.type === type),
  }
  return ws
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

/** A status write of the device that fails, whichever call makes it; once `after` has settled, when given. */
function failingStatusWrite(error: Error | (() => Promise<Error>), after?: Promise<unknown>) {
  const query: any = { exec: async () => { await after; throw typeof error === 'function' ? await error() : error }, lean: () => query }
  return spyOn(FiscalDevice, 'findOneAndUpdate').mockImplementation((() => query) as any)
}

/** A command's answer from the till: the printer's own error, which ends the command. */
async function answer(ws: ReturnType<typeof fakeWs>, command: { commandId: string }) {
  await handleMessage(ws, { type: 'fiscal:response:error', commandId: command.commandId, error: 'the printer answered' })
}

/**
 * The till's bridge registers on `ws` while a print waits for its device (its bridge was lost here a moment ago), and
 * the registration's status write is refused once the print it woke has its command out: the org froze in between.
 * `during` runs inside that write, before its refusal. The print, and its command.
 */
async function refusedWithPrintOut(t: Till, ws: ReturnType<typeof fakeWs>, during: () => Promise<unknown> = async () => {}) {
  await handleClose(await registered(t))
  let commandSent!: () => void
  const sent = new Promise<void>(resolve => { commandSent = resolve })
  const write = failingStatusWrite(async () => {
    await homeState(t.orgId, 'freezing')
    await during()
    return new HomeElsewhereError(t.orgId, await homeOf(t.orgId))
  }, sent)
  const print = printerRegistered(t.deviceId, 5_000).then(() => {
    const status = getPrinter(t.deviceId).getStatus()
    commandSent()
    return status
  })
  try {
    expect(await captureRejection(handleMessage(ws, t.msg))).toBeNull()
  } finally {
    write.mockRestore()
  }
  const command = ws.last('fiscal:command')
  expect(command?.commandId).toBeTruthy()
  return { print, command }
}

/** Home again before the print ends: a bridge never told it is registered is not routed, and goes once the print has. */
async function expectNeverRoutedAgain(t: Till, ws: ReturnType<typeof fakeWs>, out: Awaited<ReturnType<typeof refusedWithPrintOut>>) {
  expect(isDeviceConnected(t.deviceId)).toBe(false)
  await homeState(t.orgId, 'active')
  await presenceTick()
  expect(isDeviceConnected(t.deviceId)).toBe(false)
  expect(ws.has('fiscal:bridge:registered')).toBe(false)
  await answer(ws, out.command)
  expect((await out.print).errors).toEqual(['the printer answered'])
  await presenceTick()
  await expectLetGo(t, ws)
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
      await Bun.sleep(0) // It looks before it sends (#1617).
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

/**
 * No refused write cuts a command (#1222). A registration wakes the prints waiting for its device (#869), and one may
 * send its first command before the device's status write is refused: the registration then lets the bridge go by the
 * tick's rule, never under the command.
 */
describe('a refused write never cuts a command, and every bridge is answered (#1222)', () => {
  it('a print the registration woke goes on through a refused status write, whole, and the bridge goes once it has', async () => {
    const t = await till('active')
    // Its bridge was lost here a moment ago, so a print waits for it.
    await handleClose(await registered(t))
    let commandSent!: () => void
    const sent = new Promise<void>(resolve => { commandSent = resolve })
    // The freeze lands between the registration's home check and its status write, once the woken print has sent.
    const write = failingStatusWrite(async () => {
      await homeState(t.orgId, 'freezing')
      return new HomeElsewhereError(t.orgId, await homeOf(t.orgId))
    }, sent)
    const print = printerRegistered(t.deviceId, 5_000).then(() => {
      const status = getPrinter(t.deviceId).getStatus()
      commandSent()
      return status
    })
    const ws = fakeWs()
    try {
      const thrown = await captureRejection(handleMessage(ws, t.msg))
      expect(thrown).toBeNull()
      const command = ws.last('fiscal:command')
      expect(command?.commandId).toBeTruthy()
      // Out of the routing at once, and told nothing while its command is out.
      await expectHeld(t, ws)
      expect(ws.has('fiscal:bridge:registered')).toBe(false)
      expect(isDeviceConnected(t.deviceId)).toBe(false)
      await answer(ws, command)
      expect((await print).errors).toEqual(['the printer answered'])
      await presenceTick()
      await expectLetGo(t, ws)
    } finally {
      write.mockRestore()
      await handleClose(ws)
    }
  })

  it('a till whose organisation is frozen here and whose device row is missing (a move imports it) is told to try again', async () => {
    const t = await till('frozen')
    await FiscalDevice.collection.deleteOne({ _id: new mongoose.Types.ObjectId(t.deviceId) })
    const ws = fakeWs()
    try {
      const thrown = await captureRejection(handleMessage(ws, t.msg))
      expect(thrown).toBeNull()
      // Never `device_not_found`, which the till's bridge takes as final.
      expect(ws.last('fiscal:bridge:error')?.code).toBe('org_home_elsewhere')
      expect(ws.closed.map(c => c.reason)).toEqual(['org_home_elsewhere'])
      expect(await livePresence({ orgId: t.orgId, deviceNumber: t.deviceNumber })).toBeNull()
    } finally {
      await handleClose(ws)
    }
  })

  it('a till whose desktop row is missing while its organisation is frozen here is told to try again; a revoked one is revoked', async () => {
    const t = await till('frozen')
    const desktop = { orgId: new mongoose.Types.ObjectId(t.orgId) }
    const revoked = fakeWs()
    const missing = fakeWs()
    try {
      await Desktop.collection.updateOne(desktop, { $set: { status: 'revoked' } })
      await handleMessage(revoked, t.msg)
      expect(revoked.last('fiscal:bridge:error')?.code).toBe('desktop_revoked')
      // A move's import replaces the organisation's copy here, its desktops' rows with it: for a moment there is none.
      await Desktop.collection.deleteMany(desktop)
      const thrown = await captureRejection(handleMessage(missing, t.msg))
      expect(thrown).toBeNull()
      expect(missing.last('fiscal:bridge:error')?.code).toBe('org_home_elsewhere')
      expect(missing.closed.map(c => c.reason)).toEqual(['org_home_elsewhere'])
    } finally {
      await handleClose(revoked)
      await handleClose(missing)
    }
  })

  it('a till whose desktop row is missing while its organisation IS written here is revoked, as before', async () => {
    const t = await till('active')
    await Desktop.collection.deleteMany({ orgId: new mongoose.Types.ObjectId(t.orgId) })
    const ws = fakeWs()
    try {
      const thrown = await captureRejection(handleMessage(ws, t.msg))
      expect(thrown).toBeNull()
      expect(ws.last('fiscal:bridge:error')?.code).toBe('desktop_revoked')
    } finally {
      await handleClose(ws)
    }
  })

  // The import puts the row back between the registration's read and the check (frozen), or puts it back and the org
  // is home again (active): the row is read once, and a row now active is tried again, never revoked.
  for (const state of ['frozen', 'active'] as const) {
    it(`a till whose first read found no desktop row, the row back by the check (${state}), is told to try again`, async () => {
      const t = await till(state)
      const read = spyOn(Desktop, 'findById').mockImplementationOnce((() => Promise.resolve(null)) as any)
      const ws = fakeWs()
      try {
        const thrown = await captureRejection(handleMessage(ws, t.msg))
        expect(thrown).toBeNull()
        expect(read.mock.calls.length).toBeGreaterThan(0)
        expect(ws.last('fiscal:bridge:error')?.code).toBe('org_home_elsewhere')
        expect(ws.closed.map(c => c.reason)).toEqual(['org_home_elsewhere'])
      } finally {
        read.mockRestore()
        await handleClose(ws)
      }
    })
  }

  it('a let go of a socket the hub no longer holds never takes the printer of the bridge that replaced it', async () => {
    const t = await till('active')
    const ws = await registered(t)
    try {
      // The same till's earlier socket, replaced by `ws`, with a command of its own still out.
      const old: HeldBridge = { orgId: t.orgId, deviceNumber: t.deviceNumber, deviceId: t.deviceId, connId: 'replaced', ws: fakeWs(), key: {} }
      const withdrawn: HeldBridge[] = []
      const hub = { holds: () => false, commandOut: () => true, withdraw: async (h: HeldBridge) => { withdrawn.push(h) } }
      expect(await letGo(old, hub)).toBe(true)
      expect(withdrawn).toEqual([old])
      expect(isDeviceConnected(t.deviceId)).toBe(true)
      expect(bridgeHolder(t.orgId, t.deviceNumber)).not.toBeNull()
    } finally {
      await handleClose(ws)
    }
  })

  it('a bridge never told it is registered is not routed again when its organisation is home before the print ends', async () => {
    const t = await till('active')
    const ws = fakeWs()
    try {
      await expectNeverRoutedAgain(t, ws, await refusedWithPrintOut(t, ws))
    } finally {
      await handleClose(ws)
    }
  })

  it("a tick during the registration's status write does not make it told: home again before the print ends, it is not routed", async () => {
    const t = await till('active')
    const ws = fakeWs()
    try {
      // The hub's tick finds the org away and the bridge busy, and keeps its printer for a bridge it takes as told.
      await expectNeverRoutedAgain(t, ws, await refusedWithPrintOut(t, ws, () => presenceTick()))
    } finally {
      await handleClose(ws)
    }
  })

  it('a registration that fails once its socket is authenticated is answered with a code the bridge tries again on, and closed', async () => {
    const t = await till('active')
    const lookup = spyOn(FiscalDevice, 'findOne').mockImplementation((() => ({ exec: async () => { throw new Error('the database did not answer in time') } })) as any)
    const ws = fakeWs()
    try {
      const thrown = await captureRejection(handleMessage(ws, t.msg))
      expect(thrown).toBeNull()
      expect(ws.last('fiscal:bridge:error')?.code).toBe('registration_failed')
      expect(ws.closed.map(c => c.reason)).toEqual(['registration_failed'])
      expect(bridgeHolder(t.orgId, t.deviceNumber)).toBeNull()
      // Nothing of it is left authenticated.
      await handleMessage(ws, { type: 'ping' })
      expect(ws.last('fiscal:bridge:error')?.code).toBe('unauthenticated')
    } finally {
      lookup.mockRestore()
      await handleClose(ws)
    }
  })

  it('a device row is written only in its own organisation', async () => {
    const t = await till('active')
    const other = await till('active')
    await writeDevice(t.deviceId, other.orgId, { firmwareVersion: 'written from another organisation' })
    const row: any = await FiscalDevice.findOne({ _id: t.deviceId, orgId: t.orgId }).lean()
    expect(row?.firmwareVersion).not.toBe('written from another organisation')
  })
})

describe('the hub\'s tick through a move (#1222)', () => {
  it('a bridge out of the routing whose organisation is home again before its command ended is routed again, nothing cut', async () => {
    const t = await till('active')
    const ws = await registered(t)
    try {
      const status = getPrinter(t.deviceId).getStatus()
      await Bun.sleep(0) // It looks before it sends (#1617).
      const command = ws.last('fiscal:command')
      await homeState(t.orgId, 'freezing')
      await presenceTick()
      // A second tick while it is away keeps what the first kept for it.
      await presenceTick()
      expect(isDeviceConnected(t.deviceId)).toBe(false)
      // The move stops before the command has ended: the organisation is written here again.
      await homeState(t.orgId, 'active')
      await presenceTick()
      await expectHeld(t, ws)
      expect(isDeviceConnected(t.deviceId)).toBe(true)
      await answer(ws, command)
      expect((await status).errors).toEqual(['the printer answered'])
      await presenceTick()
      await expectHeld(t, ws)
      expect(isDeviceConnected(t.deviceId)).toBe(true)

      // Routed again, it is as any bridge: at the next move away with a command out, out of the routing at once.
      const next = getPrinter(t.deviceId).getStatus()
      await Bun.sleep(0) // It looks before it sends (#1617).
      const second = ws.last('fiscal:command')
      expect(second?.commandId).not.toBe(command.commandId)
      await homeState(t.orgId, 'freezing')
      await presenceTick()
      await expectHeld(t, ws)
      expect(isDeviceConnected(t.deviceId)).toBe(false)
      await answer(ws, second)
      expect((await next).errors).toEqual(['the printer answered'])
      await presenceTick()
      await expectLetGo(t, ws)
    } finally {
      await handleClose(ws)
    }
  })


  it('a home that cannot be read is logged, and the heartbeat of every bridge still runs', async () => {
    const t = await till('active')
    const other = await till('active')
    const ws = await registered(t)
    const kept = await registered(other)
    const before = new Date(Date.now() - 10_000)
    await FiscalPresence.collection.updateMany({}, { $set: { heartbeatAt: before } })
    forgetAllHomes()
    const logged = spyOn(logger, 'error')
    const read = spyOn(OrgHome, 'findOne').mockImplementation((() => { throw new Error('the database did not answer in time') }) as any)
    try {
      const thrown = await captureRejection(presenceTick())
      expect(thrown).toBeNull()
      expect(logged.mock.calls.some(c => String(c[1]).includes('the heartbeat goes on'))).toBe(true)
      for (const x of [t, other]) {
        const row: any = await FiscalPresence.findOne({ orgId: new mongoose.Types.ObjectId(x.orgId), deviceNumber: x.deviceNumber }).lean()
        expect(new Date(row?.heartbeatAt).getTime()).toBeGreaterThan(before.getTime())
      }
    } finally {
      read.mockRestore()
      logged.mockRestore()
      await handleClose(ws)
      await handleClose(kept)
    }
  })
})
