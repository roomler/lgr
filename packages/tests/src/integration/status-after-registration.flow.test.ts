import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { Desktop, FiscalDevice } from 'db/models'
import { buildFrame } from 'fiscal/datecs'
import { deviceTurn, documentOnItsWay } from 'fiscal/device-turn'
import { getPrinter, onDesktopDeviceAnswered } from 'fiscal/fiscal-device.service'
import { setLongSilenceForTests } from 'fiscal/hub-read'
import { fiscalInFlight } from 'fiscal/in-flight'
import { buildTremolFrame } from 'fiscal/tremol'
import { workInFlight } from 'services/background/work-in-flight'
import { tokenize } from 'services/biz/auth.service'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { pauseSchedulers, resumeSchedulers, stopSchedulers } from 'services/scheduler/registry'
import { gracefulStop, resetGracefulStopForTests } from '../../../api/src/front/graceful-stop'
import { fiscalDeviceController } from '../../../api/src/controllers/fiscal-device.controller'
import { handleClose, handleMessage } from '../../../api/src/websocket/fiscal-bridge'
import { mayAsk } from '../../../api/src/websocket/till-printer-ask'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { createTestFiscalDevice, createTestOrg, createTestPerson, createTestWarehouse } from '../helpers/factories'

/**
 * FR-20.128 (B57): the hub asks every device for its status after every registration of its bridge, and no document waits
 * longer for it than it did. The doubles answer one command at a time, as a till's serial line does.
 */
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
const STATUS: Record<string, number> = { eltrade: 0x4A, tremol: 0x20, datecs: 0x4A + 0x20, daisy: 0x4A + 0x20 }
type Man = 'eltrade' | 'tremol' | 'datecs' | 'daisy'
type Command = { cmd: number; probe?: boolean; protocol?: string; timeoutMs?: number }

const open: any[] = []
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  setLongSilenceForTests(null)
  for (const ws of open.splice(0)) await handleClose(ws)
  await Bun.sleep(50)
  await clearCollections()
}, 30_000)

const until = async (is: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; !(await is()) && Date.now() < end;) await Bun.sleep(5)
  return !!(await is())
}

/** The other end of the wire. `answer`: what each command waits for, and whether it is answered at all. */
function wire(manufacturer: Man, answer: (c: Command, n: number) => Promise<unknown> | unknown = () => true) {
  const sim = new EltradeSimulator()
  const commands: Command[] = []
  const sent: any[] = []
  let line: Promise<unknown> = Promise.resolve()
  const ws: any = { raw: {}, close() {}, commands, sent }
  const carry = async (m: any) => {
    const frame = Buffer.from(m.frame, 'base64')
    const c: Command = { cmd: frame[3], probe: m.probe, protocol: m.protocol, timeoutMs: m.timeoutMs }
    commands.push(c)
    try {
      const said = await answer(c, commands.length)
      if (said === false) throw new Error('the device did not answer within 30000 ms')
      if (typeof said === 'string') throw new Error(said)
      const back = manufacturer === 'eltrade' ? Buffer.from(await sim.exchange(frame))
        : manufacturer === 'tremol' ? buildTremolFrame(1, frame[3], '1') : buildFrame(1, frame[3] - 0x20, '12,1,1,1')
      await handleMessage(ws, { type: 'fiscal:response', commandId: m.commandId, frame: back.toString('base64') })
    } catch (e: any) {
      await handleMessage(ws, { type: 'fiscal:response:error', commandId: m.commandId, error: e.message })
    }
  }
  ws.send = (text: string) => {
    const m = JSON.parse(text)
    sent.push(m)
    if (m.type === 'fiscal:command') line = line.then(() => carry(m))
  }
  ws.info = () => sent.filter(m => m.type === 'fiscal:bridge:info')
  open.push(ws)
  return ws
}

async function shop(manufacturer: Man, over: { till?: boolean; known?: boolean } = {}) {
  const org = await createTestOrg()
  const wh = await createTestWarehouse(org._id)
  const deviceNumber = manufacturer === 'eltrade' ? 'ED123456' : 'ZK123456'
  const device = await createTestFiscalDevice(org._id, wh._id, {
    deviceNumber, manufacturer, connectionType: over.till ? 'desktop' : 'browser', ...(over.known === false ? {} : { statusAnsweredAt: new Date(1) }),
  } as any)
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
    row: () => FiscalDevice.findById(id).lean() as Promise<any>,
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
const failed = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message)

describe('after every registration', () => {
  for (const manufacturer of ['eltrade', 'tremol', 'datecs', 'daisy'] as Man[]) {
    for (const till of [false, true]) {
      it(`${manufacturer}, ${till ? 'a till' : 'a page'}: one status, marked as the hub's, counted while it runs, and again at the next`, async () => {
        const s = await shop(manufacturer, { till })
        let go!: () => void
        const held = new Promise<void>(r => { go = r })
        const ws = wire(manufacturer, () => held)
        await s.register(ws)
        expect(await until(() => ws.commands.length)).toBe(true)
        expect(ws.commands).toMatchObject([{ cmd: STATUS[manufacturer], probe: true }])
        expect([fiscalInFlight(), workInFlight().map(w => w.name)]).toEqual([1, ['printer-ask']])
        go()
        expect(await until(() => fiscalInFlight() === 0 && !workInFlight().length)).toBe(true)
        await Bun.sleep(100)
        // The Eltrade's whole identity, as before, and one command of the others: nothing that prints, no 60h.
        const reads = manufacturer === 'eltrade' ? [0x4A, 0x4A, 0x5A, 0x3E, 0x71] : [STATUS[manufacturer]]
        expect(ws.commands.map((c: Command) => [c.cmd, c.probe])).toEqual(reads.map(c => [c, true]))
        expect(ws.info().map((m: any) => [m.responding, m.device.serialNumber, m.device.serialMismatch])).toEqual(manufacturer === 'eltrade' ? [[true, 'ED123456', false]] : [])
        // The same page or till again: a new connection, and a new question.
        const next = wire(manufacturer)
        await s.register(next)
        expect(await until(() => next.commands.length >= reads.length)).toBe(true)
        expect(next.commands.every((c: Command) => c.probe)).toBe(true)
      })
    }
  }

  it('a sale\'s own commands carry no mark', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol')
    await s.register(ws)
    expect(await until(() => ws.commands.length === 1 && fiscalInFlight() === 0)).toBe(true)
    await Bun.sleep(30)
    await sale(s.id)
    expect(ws.commands.map((c: Command) => c.probe)).toEqual([true, undefined, undefined])
  })
})

describe('a device that has never answered a status is no worse off than before', () => {
  for (const manufacturer of ['tremol', 'datecs', 'daisy'] as Man[]) {
    it(`${manufacturer}: it is asked nothing as its bridge registers, so its Z and its storno go at once; its first answer changes that`, async () => {
      const s = await shop(manufacturer, { known: false })
      const ws = wire(manufacturer)
      await s.register(ws)
      await Bun.sleep(1_500)
      expect(ws.commands).toEqual([])
      const began = performance.now()
      await getPrinter(s.id).printDailyZReport()
      expect(performance.now() - began).toBeLessThan(1_000)
      expect(ws.commands).toHaveLength(1)
      expect((await s.row()).statusAnsweredAt).toBeUndefined()
      // A sale asks it, as each does: from then on it is known, here and on any other process.
      await sale(s.id)
      expect(await until(async () => !!(await s.row()).statusAnsweredAt)).toBe(true)
      const next = wire(manufacturer)
      await s.register(next)
      expect(await until(() => next.commands.length)).toBe(true)
      expect(next.commands).toMatchObject([{ cmd: STATUS[manufacturer], probe: true }])
    })
  }

  it('a status that was not answered makes nothing known, and an Eltrade not known to answer is asked once, as it was', async () => {
    const s = await shop('eltrade', { till: true, known: false })
    const ws = wire('eltrade', async () => { await Bun.sleep(700); return false })
    await s.register(ws)
    expect(await until(() => ws.info().length)).toBe(true)
    expect(ws.info()[0].responding).toBe(false)
    await Bun.sleep(4_000)
    expect(ws.commands).toHaveLength(3) // one status, its frame sent three times by the driver
    expect((await s.row()).statusAnsweredAt).toBeUndefined()
    expect(mayAsk({ deviceId: s.id, device: { manufacturer: 'eltrade' } }, true)).toBe(false)
  }, 20_000)

  it('another maker\'s driver starts unknown', async () => {
    const s = await shop('tremol', { known: false })
    const ws = wire('tremol')
    await s.register(ws)
    await getPrinter(s.id).getStatus()
    expect(await until(async () => !!(await s.row()).statusAnsweredAt)).toBe(true)
    expect(mayAsk({ deviceId: s.id, device: { manufacturer: 'tremol' } }, true)).toBe(true)
    const admin = await signer.sign(await tokenize(await createTestPerson(s.device.orgId, { role: 'admin' })))
    const app = new Elysia().use(fiscalDeviceController)
    const res = await app.handle(new Request(`http://localhost/org/${s.orgId}/fiscal/device/${s.id}`, {
      method: 'PUT', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ manufacturer: 'datecs' }),
    }))
    expect(res.status).toBe(200)
    expect((await s.row()).statusAnsweredAt).toBeUndefined()
    expect(mayAsk({ deviceId: s.id, device: await s.row() }, false)).toBe(false)
  })
})

describe('unanswered', () => {
  it('a page is asked once; a till again, after a rest that grows', async () => {
    const page = await shop('tremol')
    const till = await shop('tremol', { till: true })
    const at: number[] = []
    const a = wire('tremol', () => false)
    const b = wire('tremol', () => { at.push(performance.now()); return at.length === 3 })
    await Promise.all([page.register(a), till.register(b)])
    expect(await until(() => at.length === 3, 20_000)).toBe(true)
    await Bun.sleep(1_000)
    expect([a.commands.length, b.commands.length]).toEqual([1, 3])
    const rests = [at[1] - at[0], at[2] - at[1]].map(ms => Math.round(ms / 1_000))
    expect([[3, 6], [3, 7], [4, 6], [4, 7]]).toContainEqual(rests)
  }, 30_000)

  it('the rest is never shorter than the time the read held the device', async () => {
    const s = await shop('tremol', { till: true })
    const at: number[] = []
    const ws = wire('tremol', async () => { at.push(performance.now()); if (at.length > 1) return true; await Bun.sleep(4_500); return false })
    await s.register(ws)
    expect(await until(() => at.length === 2, 20_000)).toBe(true)
    expect(at[1] - at[0]).toBeGreaterThan(8_900)
  }, 30_000)
})

describe('never beside a document, in a drain, or at a stop', () => {
  it('a turn that is taken, a document on its way and a command that is out are each waited for', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol')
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
    expect(await until(() => ws.commands.length === 1)).toBe(true)
  }, 20_000)

  it('a command outside any turn (the clock\'s) is waited for too', async () => {
    const s = await shop('tremol')
    const clock = Promise.withResolvers<void>()
    const ws = wire('tremol', (c: Command) => (c.probe ? true : clock.promise))
    try {
      pauseSchedulers()
      await s.register(ws)
      const read = getPrinter(s.id).readDateTime!().catch(() => /* the double's clock is no date */ null)
      await until(() => ws.commands.length)
      resumeSchedulers()
      await Bun.sleep(1_300)
      // Not even sent: it would be in line behind the clock's.
      expect(ws.sent.filter((m: any) => m.type === 'fiscal:command').map((m: any) => m.probe)).toEqual([undefined])
      clock.resolve()
      await read
      expect(await until(() => ws.commands.length === 2)).toBe(true)
      expect(ws.commands[1]).toMatchObject({ cmd: 0x20, probe: true })
    } finally {
      stopSchedulers()
    }
  }, 20_000)

  it('#1597: nothing is asked in a handover\'s pause, and it is after it', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol')
    try {
      pauseSchedulers()
      await s.register(ws)
      await Bun.sleep(1_300)
      expect(ws.commands).toEqual([])
      resumeSchedulers()
      expect(await until(() => ws.commands.length === 1)).toBe(true)
    } finally {
      stopSchedulers()
    }
  })

  it('nothing is asked once the process stops', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol')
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

describe('no document waits longer for it', () => {
  it('an Eltrade: a Z pressed in the read waits for the command that is out, not for the whole of it; the page is told all after', async () => {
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

  it('a sale behind an unanswered read of 30 s takes its silence for its own, once: the next one asks for itself', async () => {
    setLongSilenceForTests(300)
    const s = await shop('tremol')
    const ws = wire('tremol', async (_c, n) => { if (n > 1) return true; await Bun.sleep(400); return false })
    await s.register(ws)
    await until(() => ws.commands.length)
    const [first, second] = await Promise.all([failed(sale(s.id)), failed(sale(s.id))])
    expect(first).toContain('did not answer')
    expect(second).toBeNull()
    expect(ws.commands.map((c: Command) => c.cmd)).toEqual([0x20, 0x20, 0x30])
  })

  it('a sale behind a shorter silence asks for itself, as it did', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol', async (_c, n) => { if (n > 1) return true; await Bun.sleep(100); return false })
    await s.register(ws)
    await until(() => ws.commands.length)
    expect(await failed(sale(s.id))).toBeNull()
    expect(ws.commands.map((c: Command) => c.cmd)).toEqual([0x20, 0x20, 0x30])
  })

  it('a sale behind a slow answer takes it, and one that did not wait asks for itself', async () => {
    const s = await shop('tremol', { till: true })
    const proofs: string[] = []
    const off = onDesktopDeviceAnswered((_d, _h, method) => { proofs.push(method) })
    try {
      const ws = wire('tremol', async (_c, n) => { if (n === 1) await Bun.sleep(300) })
      await s.register(ws)
      await until(() => ws.commands.length)
      await sale(s.id)
      expect(ws.commands.map((c: Command) => c.cmd)).toEqual([0x20, 0x30])
      // The answer handed on was read before the sale: it proves the printer once, as it was read.
      expect(proofs).toEqual(['getStatus', 'openFiscalReceipt'])
      await sale(s.id)
      expect(ws.commands.map((c: Command) => c.cmd)).toEqual([0x20, 0x30, 0x20, 0x30])
    } finally {
      off()
    }
  })

  it('a sale that comes after the read is over asks for itself, however soon', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol')
    await s.register(ws)
    await until(() => ws.commands.length === 1 && !workInFlight().length)
    await sale(s.id)
    expect(ws.commands.map((c: Command) => c.cmd)).toEqual([0x20, 0x20, 0x30])
  })

  it('what is read in a document after another command of it is read from the device', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol', async (_c, n) => { if (n === 1) await Bun.sleep(200) })
    await s.register(ws)
    await until(() => ws.commands.length)
    await deviceTurn(s.id, async () => {
      await getPrinter(s.id).readDateTime!().catch(() => /* the double's clock is no date */ null)
      await getPrinter(s.id).getStatus()
    })
    expect(ws.commands.map((c: Command) => c.cmd).filter((c: number) => c === 0x20)).toHaveLength(2)
  })

  it('a status asked outside a turn while the read is under way gets its answer: it does not queue behind it for its own', async () => {
    const s = await shop('tremol')
    const ws = wire('tremol', () => Bun.sleep(300))
    await s.register(ws)
    await until(() => ws.commands.length)
    expect((await getPrinter(s.id).getStatus()).connected).toBe(true)
    expect(ws.commands).toHaveLength(1)
  })
})
