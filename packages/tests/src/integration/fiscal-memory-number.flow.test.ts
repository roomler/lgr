import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { Invoice } from 'db/models'
import { CMD } from 'fiscal/datecs'
import { connectDevice, disconnectDevice, getActiveDeviceIds, getPrinter, registerPrinter } from 'fiscal/fiscal-device.service'
import { runTimeSyncCycle } from 'fiscal/time-sync.service'
import { createApiApp } from '../../../api/src/api.js'
import { createBridgePrinter } from '../../../api/src/websocket/fiscal-bridge-device.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { draftOf, receiptsOf, send } from '../helpers/receipt-world'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { dead, failed, print, read } from '../helpers/unsent-world'

/**
 * #1650: every fiscal receipt LGR prints keeps the number of the fiscal memory its device had at that moment
 * (`register.fiscal.memoryNumber`), or none. How each driver reads it: `unit/fiscal-memory-number.test.ts`.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const FIRST = '44123456'
const NEXT = '44777777'

let app: any
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
const servers: Server[] = []
afterEach(async () => {
  forgetDevices()
  for (const id of getActiveDeviceIds()) await disconnectDevice(id)
  for (const s of servers.splice(0)) s.close()
  await clearCollections()
}, 30_000)

/** The clocks' cycle, with no time source: no clock is set, and the memories are asked for all the same. */
async function clockCycle() {
  const real = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('no network in a test') }) as unknown as typeof fetch
  try { await runTimeSyncCycle() } finally { globalThis.fetch = real }
}

const sold = async (w: TillWorld, o: Parameters<TillWorld['sell']>[1] = {}) => String((await w.sell(1, o)).json.transaction._id)
const memory = async (id: string) => (await read(id)).register.fiscal.memoryNumber
const stornoOf = (w: TillWorld): Promise<any> => Invoice.findOne({ orgId: w.oid, type: 'cash_storno' }).sort({ _id: -1 }).lean().exec()
const settle = (w: TillWorld, id: string, body: Record<string, unknown>) => w.call('POST', `/cash-register/documents/${id}/settle`, { printed: true, ...body })
/** The service puts another memory in, and the printer connects again. */
const replaceMemory = (w: TillWorld, number = NEXT) => { w.sim!.fiscalMemory = number; reconnect(w) }

describe('each fiscal receipt keeps its device\'s fiscal memory (#1650)', () => {
  it('a sale, its storno, and after the memory was replaced the new one on what prints then', async () => {
    const w = await tillWorld(app)
    const [first, second] = [await sold(w), await sold(w)]
    expect([await memory(first), await memory(second)]).toEqual([FIRST, FIRST])

    expect((await w.storno(first)).status).toBe(200)
    expect((await stornoOf(w)).register.fiscal).toMatchObject({ state: 'printed', memoryNumber: FIRST })

    replaceMemory(w)
    expect(await memory(await sold(w))).toBe(NEXT)
    expect((await w.storno(second)).status).toBe(200)
    expect((await stornoOf(w)).register.fiscal.memoryNumber).toBe(NEXT)
    // What printed before keeps what it had, a sale reversed since included.
    expect([await memory(first), await memory(second)]).toEqual([FIRST, FIRST])
  })

  it('a payment\'s receipt', async () => {
    const w = await tillWorld(app)
    const d = await draftOf(w)
    expect((await send(w, d.id)).status).toBe(200)
    const [receipt] = await receiptsOf(d.id)
    expect(receipt.register.fiscal).toMatchObject({ state: 'printed', memoryNumber: FIRST })
  })

  for (const [kind, make] of [['whose request died', dead], ['that failed with nothing sent', failed]] as const) {
    it(`a sale ${kind}, printed later: the memory it prints on, not the one of the day it was sold`, async () => {
      const w = await tillWorld(app)
      const id = await make(w)
      replaceMemory(w)
      expect((await print(w, id)).status).toBe(200)
      expect((await read(id)).register.fiscal).toMatchObject({ state: 'printed', memoryNumber: NEXT })
    })
  }

  it('a sale whose answer was lost, settled once the device is back with another memory: the one it was printed on', async () => {
    const w = await tillWorld(app)
    w.sim!.dropAfter = 0x38
    const id = await sold(w)
    expect((await read(id)).register.fiscal).toMatchObject({ state: 'unknown', memoryNumber: FIRST })
    const { number } = w.sim!.receipts.at(-1)!
    replaceMemory(w)
    await Invoice.updateOne({ _id: id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } })
    expect((await settle(w, id, { receiptNumber: number })).status).toBe(200)
    expect((await read(id)).register.fiscal).toMatchObject({ state: 'printed', memoryNumber: FIRST })
  })

  it('one a person printed on the device by hand says none: LGR did not see where', async () => {
    const w = await tillWorld(app)
    w.sim!.beforeCommand = cmd => { if (cmd === 0x31) w.sim!.paper = false }
    const id = await sold(w)
    expect((await read(id)).register.fiscal).toMatchObject({ state: 'failed', memoryNumber: FIRST })
    Object.assign(w.sim!, { beforeCommand: null, paper: true })
    replaceMemory(w)
    expect((await settle(w, id, { byHand: true })).status).toBe(200)
    const { fiscal } = (await read(id)).register
    expect([fiscal.state, 'memoryNumber' in fiscal]).toEqual(['printed', false])
  })

  it('a slip, on a device that is not fiscalized, has none: it is in no memory', async () => {
    const w = await tillWorld(app)
    const { fiscal } = (await read(await sold(w, { text: true }))).register
    expect([fiscal.mode, fiscal.state, 'memoryNumber' in fiscal]).toEqual(['text', 'printed', false])
  })
})

describe('a device that does not say it still sells, and the receipt has none (#1650)', () => {
  it('Eltrade, after one that had said it: never the number of the one before', async () => {
    const w = await tillWorld(app)
    await sold(w)
    replaceMemory(w, '')
    const { fiscal } = (await read(await sold(w))).register
    expect([fiscal.state, 'memoryNumber' in fiscal]).toEqual(['printed', false])
  })

  it('a print that never came out, tried again on a device that does not say it: not the one it met then', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.memoryNumber': FIRST } })
    replaceMemory(w, '')
    expect((await print(w, id)).status).toBe(200)
    const { fiscal } = (await read(id)).register
    expect([fiscal.state, 'memoryNumber' in fiscal]).toEqual(['printed', false])
  })

  it('one that ignores 5Ah: its sales print, and only the first of them asks', async () => {
    const w = await tillWorld(app)
    reconnect(w)
    let asked = 0
    w.sim!.beforeCommand = cmd => { if (cmd === 0x5A) { asked++; throw new Error('Serial read timeout — no answer from the device') } }
    const fiscal = [(await read(await sold(w))).register.fiscal, (await read(await sold(w))).register.fiscal]
    expect(fiscal.map(f => [f.state, 'memoryNumber' in f])).toEqual([['printed', false], ['printed', false]])
    expect(asked).toBe(3)
  })
})

/**
 * ⚠ The owner's word: LGR asks an Eltrade only. A Tremol that ignores 60h holds a sale for 30 s, and its late answer is read as
 * the next command's, so one that refused a sale was recorded as printed. Theirs comes with #1651, on real devices.
 */
describe('a Tremol, a Datecs and a Daisy are sent what they were sent before #1650, and nothing more', () => {
  const datecsAnswer = (frame: Buffer) => Buffer.from([0x01, 0x20, 0x20, frame[3], ...Buffer.from(frame[3] - 0x20 === CMD.CLOSE_RECEIPT ? '77,1' : ''), 0x05, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x03])
  type Sent = string[]
  const onBridge = (manufacturer: string) => (w: TillWorld, sent: Sent) => {
    registerPrinter(w.deviceId, createBridgePrinter(manufacturer, async (frame) => {
      sent.push(frame[3].toString(16))
      return manufacturer === 'tremol' ? Buffer.from([0x06]) : datecsAnswer(frame)
    }, w.deviceId))
  }
  const overTcp = (manufacturer: string) => async (w: TillWorld, sent: Sent) => {
    const server = createServer(socket => socket.on('data', (frame: Buffer) => { sent.push(frame[3].toString(16)); socket.write(datecsAnswer(frame)) }))
    servers.push(server)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    await connectDevice(w.deviceId, manufacturer, { type: 'tcp', tcp: { ip: '127.0.0.1', port: (server.address() as any).port } }, { tcpPolicy: 'loopback-test' })
  }
  // As master sent them on 25 December, before #1650 (this list was run against it).
  const TREMOL = { connect: [], sale: ['20', '30', '31', '35', '38'], storno: ['30', '31', '35', '38', '72'], cycle: [], page: ['20'], z: ['7c'] }
  const DATECS = { connect: [], sale: ['6a', '50', '51', '55', '58'], storno: ['4e', '51', '55', '58'], cycle: [], page: ['6a'], z: ['65'] }
  const MAKES: Array<[string, string, (w: TillWorld, sent: Sent) => void | Promise<void>, Record<string, Sent>]> = [
    ['a Tremol on a bridge', 'tremol', onBridge('tremol'), TREMOL],
    ['a Datecs on a bridge', 'datecs', onBridge('datecs'), DATECS],
    ['a Daisy on a bridge', 'daisy', onBridge('daisy'), DATECS],
    ['a Datecs over TCP', 'datecs', overTcp('datecs'), DATECS],
    ['a Tremol over TCP, by the Datecs driver', 'tremol', overTcp('tremol'), DATECS],
  ]
  for (const [name, manufacturer, connect, expected] of MAKES) {
    it(name, async () => {
      const w = await tillWorld(app, { manufacturer })
      const sent: Sent = []
      const during = async (run: () => unknown) => { sent.length = 0; const r: any = await run(); await Bun.sleep(30); if (r?.status) expect(r.status).toBe(200); return [...sent] }
      let id = ''
      const seen = {
        connect: await during(() => connect(w, sent)),
        sale: await during(async () => {
          id = await sold(w)
          // A Tremol gives its receipt no number, and a storno cites one: as a person would have typed it.
          if (manufacturer === 'tremol') await Invoice.updateOne({ _id: id }, { $set: { 'register.fiscal.receiptNo': '77', 'register.fiscalReceiptNumber': '77' } })
        }),
        storno: await during(() => w.storno(id)),
        cycle: await during(clockCycle),
        page: await during(async () => {
          const page = await w.call('GET', `/fiscal/device/${w.deviceId}/status`)
          expect(page.json.deviceStatus.connected).toBe(true)
          expect(page.json.deviceStatus.fiscalMemoryNumber).toBeUndefined()
          return page
        }),
        z: await during(() => w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, { confirmed: true })),
      }
      expect(seen as Record<string, Sent>).toEqual(expected)
      for (const doc of [await read(id), await stornoOf(w)]) {
        expect([doc.register.fiscal.state, 'memoryNumber' in doc.register.fiscal]).toEqual(['printed', false])
      }
    })
  }
})

it('a sale sends an Eltrade what it always sent: 5Ah with the first one of a connection, and never again (#1650)', async () => {
  const w = await tillWorld(app)
  const frames = async () => { w.sim!.executed.length = 0; await sold(w); return w.sim!.executed.map(c => c.cmd.toString(16)) }
  await frames()
  const second = await frames()
  expect(second).not.toContain('5a')
  expect(await frames()).toEqual(second)
  // The list of master before #1650, frame for frame.
  expect(second).toEqual(['4a', '3e', '71', '4a', '71', '4a', '90', '31', '33', '35', '38', '71'])
})

it('a body never sets it: neither a sale, nor a document of the back office, nor its change (#1650)', async () => {
  const w = await tillWorld(app)
  const register = { fiscal: { state: 'printed', memoryNumber: '99999999' }, 'fiscal.memoryNumber': '99999999' }
  const r = await w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, { ...w.saleBody(1), register, fiscal: register.fiscal, memoryNumber: '99999999' })
  expect(r.status).toBe(200)
  expect(await memory(String(r.json.transaction._id))).toBe(FIRST)
  const d = await draftOf(w, { extra: { register, 'register.fiscal.memoryNumber': '99999999' } })
  expect((await read(d.id)).register?.fiscal?.memoryNumber).toBeUndefined()
  await w.call('PUT', `/invoices/${d.id}`, { notes: 'x', register, 'register.fiscal.memoryNumber': '99999999' })
  expect(await read(d.id)).toMatchObject({ notes: 'x' })
  expect((await read(d.id)).register?.fiscal?.memoryNumber).toBeUndefined()
})

it('a number learned while the receipt printed is on it (#1650)', async () => {
  const w = await tillWorld(app)
  // The first 5Ah of the connection is lost at the status, and answered at the open.
  let lost = 0
  w.sim!.beforeCommand = cmd => { if (cmd === 0x5A && !lost++) throw new Error('Serial line gone: the bridge was closed') }
  reconnect(w)
  w.sim!.beforeCommand = cmd => { if (cmd === 0x5A && !lost++) throw new Error('Fiscal bridge disconnected') }
  const id = await sold(w)
  expect(lost).toBeGreaterThan(1)
  expect(await memory(id)).toBe(FIRST)
  expect(getPrinter(w.deviceId).fiscalMemoryNumber).toBe(FIRST)
})

it('a number learned while a receipt printed is on it when its print failed and it came out all the same (#1650)', async () => {
  const w = await tillWorld(app)
  let lost = 0
  reconnect(w)
  // The 5Ah of the status is lost and the open's answered. The close finds no paper, the cancel is refused after a payment, and the
  // driver finishes the receipt: the counter moved by one.
  w.sim!.beforeCommand = (cmd) => {
    if (cmd === 0x5A && !lost++) throw new Error('Fiscal bridge disconnected')
    if (cmd === 0x38 && w.sim!.paper && lost < 100) { lost = 100; w.sim!.paper = false } else if (cmd === 0x3C) w.sim!.paper = true
  }
  const { fiscal, receiptError } = (await read(await sold(w))).register
  expect(lost).toBe(100)
  expect(receiptError).toContain('The receipt printed, but the device reported a problem')
  expect([fiscal.state, fiscal.memoryNumber]).toEqual(['printed', FIRST])
})

it('a memory replaced on a connection that stood: known by the clock\'s cycle, by the device\'s page, and on the sales after (#1650)', async () => {
  const w = await tillWorld(app)
  const first = await sold(w)
  w.sim!.fiscalMemory = NEXT
  await clockCycle()
  expect([await memory(await sold(w)), await memory(first)]).toEqual([NEXT, FIRST])
  w.sim!.fiscalMemory = '44888888'
  const page = await w.call('GET', `/fiscal/device/${w.deviceId}/status`)
  expect([page.status, page.json.deviceStatus.fiscalMemoryNumber]).toEqual([200, '44888888'])
  expect(await memory(await sold(w))).toBe('44888888')
}, 60_000)
