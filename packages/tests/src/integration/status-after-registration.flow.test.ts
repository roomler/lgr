import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { Desktop, DesktopRollout, FiscalDevice, POSSession } from 'db/models'
import { deviceTurn, deviceTurnTaken, documentOnItsWay, givePageYes, giveYesPart, takePageYesBack, takeYesPartBack } from 'fiscal/device-turn'
import { getPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { fiscalInFlight } from 'fiscal/in-flight'
import { workInFlight } from 'services/background/work-in-flight'
import { tokenize } from 'services/biz/auth.service'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { pauseSchedulers, resumeSchedulers, stopSchedulers } from 'services/scheduler/registry'
import { gracefulStop, resetGracefulStopForTests } from '../../../api/src/front/graceful-stop'
import { fiscalDeviceController } from '../../../api/src/controllers/fiscal-device.controller'
import { handleMessage } from '../../../api/src/websocket/fiscal-bridge'
import { SHELL_CHECKS_MS } from '../../../api/src/websocket/till-printer-ask'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { closeWires, wire, type Command, type Man } from '../helpers/bridge-wire'
import { createTestFiscalDevice, createTestOrg, createTestPerson, createTestWarehouse } from '../helpers/factories'
import { forgetDevices, tillApp, tillWorld } from '../helpers/till-world'

/**
 * FR-20.128 (B57): the hub asks an Eltrade for its status after every registration of its bridge, and no document waits longer
 * for it than it did. A Tremol, a Datecs and a Daisy it asks nothing (the contract's rule 15). The doubles answer one command at a
 * time, as a till's serial line does.
 */
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
/** An Eltrade's whole identity: its status, the read that primes the line, its diagnostics, its clock, its last number. */
const IDENTITY = [0x4A, 0x4A, 0x5A, 0x3E, 0x71]
/** The same on a line that is primed: by the driver's first exchange on the connection. */
const PRIMED = IDENTITY.slice(1)
/** How often the driver sends a frame that nobody answers. */
const TRIES = 3

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  await closeWires()
  forgetDevices()
  await Bun.sleep(50)
  await clearCollections()
}, 30_000)

const until = async (is: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; !(await is()) && Date.now() < end;) await Bun.sleep(5)
  return !!(await is())
}
const cmds = (ws: any): number[] => ws.commands.map((c: Command) => c.cmd)
/** The commands a person's press sent: those with no mark. */
const pressed = (ws: any): number[] => ws.commands.filter((c: Command) => !c.probe).map((c: Command) => c.cmd)

async function shop(manufacturer: Man, over: { till?: boolean } = {}) {
  const org = await createTestOrg()
  const wh = await createTestWarehouse(org._id)
  const deviceNumber = manufacturer === 'eltrade' ? 'ED123456' : 'ZK123456'
  const device = await createTestFiscalDevice(org._id, wh._id, { deviceNumber, manufacturer, connectionType: over.till ? 'desktop' : 'browser' } as any)
  let token: string
  if (over.till) {
    const till = await Desktop.create({ orgId: org._id, name: 'Till', machineId: 'm', installationId: `i-${Math.random()}`, publicKey: 'x'.repeat(60), keyEpoch: 1, status: 'active', fiscalDeviceIds: [device._id] })
    token = signDesktopToken({ desktopId: String(till._id), orgId: String(org._id), keyEpoch: 1 }).token
  } else {
    token = await signer.sign(await tokenize(await createTestPerson(org._id, { role: 'member', permissions: ['pos.write'] })))
  }
  const id = String(device._id)
  return {
    orgId: String(org._id), id, device,
    register: async (ws: any) => {
      await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber, token, instanceId: 'tab' })
      expect(ws.sent.some((m: any) => m.type === 'fiscal:bridge:registered')).toBe(true)
    },
  }
}

/** A till sale's first steps on the device, as `decideSaleMode` takes them: its status in its turn, then the receipt. */
const sale = (id: string) => deviceTurn(id, async () => {
  const p = getPrinter(id)
  const status = await p.getStatus()
  if (!status.connected) throw new Error(status.errors?.[0])
  await p.openFiscalReceipt('0001', 'Op', 'ED123456-0001-0000001')
  return status
})

describe('after every registration of an Eltrade', () => {
  for (const till of [false, true]) {
    it(`${till ? 'a till' : 'a page'}: one status, marked as the hub's, counted while it runs, and again at the next`, async () => {
      const s = await shop('eltrade', { till })
      const held = Promise.withResolvers<void>()
      const ws = wire('eltrade', () => held.promise)
      await s.register(ws)
      expect(await until(() => ws.commands.length)).toBe(true)
      expect(ws.commands).toMatchObject([{ cmd: 0x4A, probe: true }])
      expect([fiscalInFlight(), workInFlight().map(w => w.name)]).toEqual([1, ['printer-ask']])
      held.resolve()
      expect(await until(() => fiscalInFlight() === 0 && !workInFlight().length)).toBe(true)
      await Bun.sleep(100)
      expect(ws.commands.map((c: Command) => [c.cmd, c.probe, c.prints])).toEqual(IDENTITY.map(c => [c, true, undefined]))
      expect(ws.info().map((m: any) => [m.responding, m.device.serialNumber, m.device.serialMismatch])).toEqual([[true, 'ED123456', false]])
      // The same page or till again: a new connection, and a new question.
      const next = wire('eltrade')
      await s.register(next)
      expect(await until(() => next.info().length)).toBe(true)
      expect(next.commands.map((c: Command) => [c.cmd, c.probe])).toEqual(IDENTITY.map(c => [c, true]))
    })
  }
})

describe('any other make is sent nothing by it (#1651, the contract\'s rule 15)', () => {
  for (const manufacturer of ['tremol', 'datecs', 'daisy'] as Man[]) {
    it(`${manufacturer}: nothing at a till's or a page's registration, nor at the next one once it has answered a status; its Z goes at once`, async () => {
      const shops = await Promise.all([shop(manufacturer), shop(manufacturer, { till: true })])
      const first = shops.map(() => wire(manufacturer))
      await Promise.all(shops.map((s, i) => s.register(first[i])))
      await Bun.sleep(1_500)
      expect(first.map(ws => ws.sent.filter((m: any) => m.type === 'fiscal:command'))).toEqual([[], []])
      for (const s of shops) expect((await getPrinter(s.id).getStatus()).connected).toBe(true)
      await Bun.sleep(100)
      const next = shops.map(() => wire(manufacturer))
      await Promise.all(shops.map((s, i) => s.register(next[i])))
      // Past the first look of the ask after an update (#1526, 3 s), which finds no update to ask for.
      await Bun.sleep(3_500)
      expect(next.map(ws => ws.sent.filter((m: any) => m.type !== 'fiscal:bridge:registered'))).toEqual([[], []])
      await Promise.all(shops.map(s => getPrinter(s.id).printDailyZReport()))
      expect(next.map(ws => ws.commands.map((c: Command) => c.probe))).toEqual([[undefined], [undefined]])
    }, 20_000)
  }

  it('a silent till whose device is corrected to another make is not asked again: the question was the Eltrade\'s', async () => {
    const s = await shop('eltrade', { till: true })
    const ws = wire('eltrade', () => false)
    await s.register(ws)
    expect(await until(() => ws.commands.length === TRIES && fiscalInFlight() === 0)).toBe(true)
    const admin = await signer.sign(await tokenize(await createTestPerson(s.device.orgId, { role: 'admin' })))
    const res = await new Elysia().use(fiscalDeviceController).handle(new Request(`http://localhost/org/${s.orgId}/fiscal/device/${s.id}`, {
      method: 'PUT', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ manufacturer: 'tremol' }),
    }))
    expect(res.status).toBe(200)
    await Bun.sleep(4_500)
    expect(ws.commands).toHaveLength(TRIES)
  }, 20_000)
})

describe('unanswered', () => {
  it('a page is asked once; a till again, after a rest that grows', async () => {
    const page = await shop('eltrade')
    const till = await shop('eltrade', { till: true })
    const at: number[] = []
    const a = wire('eltrade', () => false)
    const b = wire('eltrade', (_c, n) => { if (n % TRIES === 1 && at.length < 3) at.push(performance.now()); return n > 2 * TRIES })
    await Promise.all([page.register(a), till.register(b)])
    expect(await until(() => b.info().length === 3, 20_000)).toBe(true)
    await Bun.sleep(1_000)
    expect([cmds(a), cmds(b)]).toEqual([Array(TRIES).fill(0x4A), [...Array(2 * TRIES).fill(0x4A), ...IDENTITY]])
    expect([a, b].map(ws => ws.info().map((m: any) => m.responding))).toEqual([[false], [false, false, true]])
    const rests = [at[1] - at[0], at[2] - at[1]].map(ms => Math.round(ms / 1_000))
    expect([[3, 6], [3, 7], [4, 6], [4, 7]]).toContainEqual(rests)
  }, 30_000)

  it('the rest is never shorter than the time the read held the device', async () => {
    const s = await shop('eltrade', { till: true })
    const at: number[] = []
    const ws = wire('eltrade', async (_c, n) => { if (n % TRIES === 1) at.push(performance.now()); if (n > TRIES) return true; await Bun.sleep(1_500); return false })
    await s.register(ws)
    expect(await until(() => at.length >= 2, 20_000)).toBe(true)
    expect(at[1] - at[0]).toBeGreaterThan(8_900)
  }, 30_000)

  it('a silent till is asked no more once the shell\'s 3 minutes are over', async () => {
    const s = await shop('eltrade', { till: true })
    const ws = wire('eltrade', () => false)
    await s.register(ws)
    expect(await until(() => ws.info().length === 1)).toBe(true)
    const now = performance.now.bind(performance)
    const later = spyOn(performance, 'now').mockImplementation(() => now() + SHELL_CHECKS_MS)
    try {
      await Bun.sleep(4_500)
      expect(ws.commands).toHaveLength(TRIES)
    } finally {
      later.mockRestore()
    }
  }, 20_000)
})

describe('never beside a document, in a drain, or at a stop', () => {
  it('a turn that is taken, a document on its way and a command that is out are each waited for', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade')
    let end!: () => void
    const turn = deviceTurn(s.id, () => new Promise<void>(r => { end = r }))
    await Bun.sleep(5)
    await s.register(ws)
    await Bun.sleep(1_200)
    expect(ws.commands).toEqual([])
    const over = documentOnItsWay(s.id)
    end()
    await turn
    await Bun.sleep(1_200)
    expect(ws.commands).toEqual([])
    over()
    expect(await until(() => ws.info().length === 1)).toBe(true)
  }, 20_000)

  it('a document let through while the record is read, right before the read would begin, goes first', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade')
    await s.register(ws)
    const over = documentOnItsWay(s.id)
    await Bun.sleep(1_300)
    expect(ws.commands).toEqual([])
    over()
    expect(await until(() => ws.info().length === 1)).toBe(true)
  })

  it('a command outside any turn (the clock\'s) is waited for too', async () => {
    const s = await shop('eltrade')
    const clock = Promise.withResolvers<void>()
    const ws = wire('eltrade', (c: Command) => (c.probe ? true : clock.promise))
    try {
      pauseSchedulers()
      await s.register(ws)
      const read = getPrinter(s.id).readDateTime!()
      await until(() => ws.commands.length)
      resumeSchedulers()
      await Bun.sleep(1_300)
      // Not even sent: it would be in line behind the clock's.
      expect(ws.sent.filter((m: any) => m.type === 'fiscal:command').map((m: any) => m.probe)).toEqual([undefined])
      clock.resolve()
      await read
      expect(await until(() => ws.info().length === 1)).toBe(true)
      expect(ws.commands.map((c: Command) => c.probe)).toEqual([undefined, undefined, ...PRIMED.map(() => true)])
    } finally {
      stopSchedulers()
    }
  }, 20_000)

  it('#1597: nothing is asked in a handover\'s pause, and it is after it', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade')
    try {
      pauseSchedulers()
      await s.register(ws)
      await Bun.sleep(1_300)
      expect(ws.commands).toEqual([])
      resumeSchedulers()
      expect(await until(() => ws.info().length === 1)).toBe(true)
    } finally {
      stopSchedulers()
    }
  })

  it('nothing is asked once the process stops', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade')
    const turn = Promise.withResolvers<void>()
    const held = deviceTurn(s.id, () => turn.promise)
    await s.register(ws)
    try {
      const stop = gracefulStop('test', { waitMs: 0, stopCapture: async () => {}, disconnectDevices: async () => {}, exit: () => {} })
      turn.resolve()
      await Promise.all([held, stop])
      await Bun.sleep(1_300)
      expect(ws.commands).toEqual([])
    } finally {
      resetGracefulStopForTests()
    }
  })
})

describe('nor under a yes that refuses the device', () => {
  it('a part of a yes given here: nothing is asked until it is given back', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade')
    expect(giveYesPart(s.id, 'yes', false)).toBe(true)
    await s.register(ws)
    await Bun.sleep(1_300)
    expect(ws.commands).toEqual([])
    takeYesPartBack(s.id, 'yes')
    expect(await until(() => ws.info().length === 1)).toBe(true)
  })

  /** Given and taken back, each kind of yes this process gives. A registration ends the page's. */
  const YES = {
    'an update\'s': [(id: string) => giveYesPart(id, 'yes', false), (id: string) => takeYesPartBack(id, 'yes')],
    'a page\'s reload\'s': [(id: string) => givePageYes(id, 'yes', false), (id: string) => takePageYesBack(id, 'yes')],
  } as const
  for (const [whose, [give, takeBack]] of Object.entries(YES)) {
    it(`${whose} yes given between two parts of the read: the read gives way, and the whole status is read after it`, async () => {
      const s = await shop('eltrade')
      let given = false
      const ws = wire('eltrade', (_c, n) => {
        // The second command ends the first part: the next step in which the device is free is between the two.
        if (n === 2) void (async () => { for (let i = 0; i < 100_000 && !(given = give(s.id)); i++) await Promise.resolve() })()
      })
      await s.register(ws)
      expect(await until(() => given)).toBe(true)
      await Bun.sleep(300)
      expect([cmds(ws), ws.info()]).toEqual([[0x4A, 0x4A], []])
      takeBack(s.id)
      expect(await until(() => ws.info().length === 1)).toBe(true)
      expect(cmds(ws).slice(2)).toEqual(PRIMED)
    })
  }

  it('a yes that the rollout\'s record keeps, whichever process gave it', async () => {
    const s = await shop('eltrade', { till: true })
    const ws = wire('eltrade')
    const till: any = await Desktop.findOne({ orgId: s.orgId }).lean().exec()
    await DesktopRollout.create({ orgId: s.orgId, version: '9.9.9', yeses: [{ name: 'yes', desktopId: till._id, deviceIds: [s.id], at: new Date(), until: new Date(Date.now() + 60_000) }] } as any)
    await s.register(ws)
    await Bun.sleep(1_300)
    expect(ws.commands).toEqual([])
    await DesktopRollout.updateOne({ orgId: s.orgId }, { $set: { yeses: [] } }).exec()
    expect(await until(() => ws.info().length === 1)).toBe(true)
  })

  it('the yes to a page\'s reload (FR-20.129), given while the read waits to begin: nothing until the page stays, and then the read', async () => {
    const s = await shop('eltrade')
    let shut = false
    const ws = wire('eltrade', () => (shut ? 'page_reloading' : true))
    const over = documentOnItsWay(s.id)
    await s.register(ws)
    over()
    expect(givePageYes(s.id, 'question', false)).toBe(true)
    shut = true
    await Bun.sleep(2_500)
    expect(ws.commands).toEqual([])
    takePageYesBack(s.id, 'question')
    shut = false
    expect(await until(() => ws.info().length === 1)).toBe(true)
    expect(ws.info()[0].responding).toBe(true)
  })

  it('a page that shuts with the read\'s first command out gave way: it is told no silence, and is asked again once it stays', async () => {
    const s = await shop('eltrade')
    let shut = true
    const ws = wire('eltrade', () => (shut ? 'page_reloading' : true))
    await s.register(ws)
    expect(await until(() => ws.commands.length && fiscalInFlight() === 0)).toBe(true)
    await Bun.sleep(100)
    expect(ws.info()).toEqual([])
    shut = false
    expect(await until(() => ws.info().length === 1)).toBe(true)
    expect(ws.info()[0].responding).toBe(true)
  })
})

describe('no document waits longer for it, and each asks for itself', () => {
  it('a Z pressed in the read waits for the command that is out, not for the whole of it; the page is told all after', async () => {
    const s = await shop('eltrade')
    const order: Array<[number, boolean | undefined]> = []
    const ws = wire('eltrade', async c => { order.push([c.cmd, c.probe]); await Bun.sleep(100) })
    await s.register(ws)
    expect(await until(() => order.length)).toBe(true)
    await getPrinter(s.id).printDailyZReport()
    // The first part is the status and the read that primes the line; then the Z's own status and its report.
    expect(order.slice(0, 4)).toEqual([[0x4A, true], [0x4A, true], [0x4A, undefined], [0x45, undefined]])
    expect(ws.info()).toEqual([])
    expect(await until(() => ws.info().length)).toBe(true)
    // It gave way and did not wait in line behind the Z: the whole status is read anew.
    expect(order[4]).toEqual([0x4A, true])
    expect(ws.info()[0]).toMatchObject({ responding: true, device: { serialNumber: 'ED123456', fiscalMemoryNumber: '44123456' } })
  })

  it('a sale pressed in its last command reads its own status, and carries no mark', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade', async (_c, n) => { if (n === IDENTITY.length) await Bun.sleep(200) })
    await s.register(ws)
    expect(await until(() => ws.commands.length === IDENTITY.length)).toBe(true)
    await sale(s.id)
    expect(ws.commands.map((c: Command) => c.probe).slice(0, 6)).toEqual([...IDENTITY.map(() => true), undefined])
    expect(pressed(ws)[0]).toBe(0x4A)
  })

  it('a sale behind a silent read asks for itself, and prints on a printer switched on meanwhile', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade', async (_c, n) => { if (n > TRIES) return true; await Bun.sleep(100); return false })
    await s.register(ws)
    expect(await until(() => ws.commands.length)).toBe(true)
    expect((await sale(s.id)).connected).toBe(true)
  })

  it('what a sale that then prints nothing waited for is nobody\'s answer later: the page\'s check asks the device, and writes what it hears', async () => {
    const w = await tillWorld(tillApp().use(fiscalDeviceController) as any)
    unregisterPrinter(w.deviceId)
    let on = true
    const ws = wire('eltrade', async (_c, n) => { if (n === IDENTITY.length) await Bun.sleep(400); return on })
    const session: any = await POSSession.findById(w.sessionId).lean().exec()
    await POSSession.create({ ...session, _id: undefined, sessionNumber: 'X-1', status: 'closed', closedAt: new Date(), fiscalStatus: 'owed', zOwed: { state: 'unknown', deviceId: w.deviceId, deviceNumber: 'ED123456', since: new Date() } })
    await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: 'ED123456', token: w.token, instanceId: 'tab' })
    expect(await until(() => ws.commands.length === IDENTITY.length)).toBe(true)
    expect((await w.sell(1)).status).toBe(409)
    expect(await until(() => ws.info().length && !deviceTurnTaken(w.deviceId))).toBe(true)
    on = false // the printer is switched off
    await Bun.sleep(2_500)
    const long = new Date(1)
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { lastCommunicationAt: long } }).exec()
    const before = ws.commands.length
    const check = await w.call('GET', `/fiscal/device/${w.deviceId}/status`)
    expect(cmds(ws).slice(before)).toEqual(Array(TRIES).fill(0x4A))
    expect(check.json).toMatchObject({ deviceStatus: { connected: false } })
    const row: any = await FiscalDevice.findById(w.deviceId).lean().exec()
    expect([row.status, row.lastCommunicationAt]).toEqual(['offline', long])
  }, 20_000)

  it('a status asked by a person while the read is out is read from the device', async () => {
    const s = await shop('eltrade')
    const ws = wire('eltrade', () => Bun.sleep(30))
    await s.register(ws)
    expect(await until(() => ws.commands.length)).toBe(true)
    expect((await getPrinter(s.id).getStatus()).connected).toBe(true)
    expect(pressed(ws)).toEqual(PRIMED)
  })
})
