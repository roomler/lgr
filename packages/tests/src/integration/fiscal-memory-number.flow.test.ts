import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Invoice } from 'db/models'
import { CMD } from 'fiscal/datecs'
import { askMemoryNumber, getPrinter, registerPrinter } from 'fiscal/fiscal-device.service'
import { buildIslResponseFrame } from 'fiscal/isl-frame'
import { runTimeSyncCycle } from 'fiscal/time-sync.service'
import { TREMOL_CMD, buildTremolFrame } from 'fiscal/tremol'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { createApiApp } from '../../../api/src/api.js'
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
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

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

  /** Bridges whose every command is taken, and which say their memory's number when `memory` is set. */
  const TAKES = {
    tremol: {
      read: TREMOL_CMD.READ_FD_NUMBERS as number,
      make: (id: string, asked: number[], memory: string | null) => new WsTremolFiscalPrinter((async (frame: Buffer) => {
        asked.push(frame[3])
        return frame[3] === TREMOL_CMD.READ_FD_NUMBERS && memory ? buildTremolFrame(1, frame[3], `ZK123456;${memory}`) : Buffer.from([0x06])
      }) as any, id),
    },
    datecs: {
      read: 0x5A,
      make: (id: string, asked: number[], memory: string | null) => new WebSocketFiscalPrinter((async (frame: Buffer) => {
        asked.push(frame[3])
        if (frame[3] === 0x5A) return memory ? Buffer.from(buildIslResponseFrame(frame[2], 0x5A, Buffer.from(`FP-800,4.01BG 13Nov19 1015,FFFF,00000000,DT123456,${memory}`), new Uint8Array(6).fill(0x80))) : Buffer.from([0x15])
        const said = frame[3] - 0x20 === CMD.CLOSE_RECEIPT ? '77,1' : ''
        return Buffer.from([0x01, 0x20, 0x20, frame[3], ...Buffer.from(said), 0x05, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x03])
      }) as any, id),
    },
  }
  for (const [manufacturer, d] of Object.entries(TAKES)) {
    it(`${manufacturer}: with the number and without it a sale is the same commands, and only one has it`, async () => {
      const w = await tillWorld(app, { manufacturer })
      const sales: number[][] = []
      for (const number of ['50123456', null]) {
        const asked: number[] = []
        registerPrinter(w.deviceId, d.make(w.deviceId, asked, number))
        await askMemoryNumber(w.deviceId) // as its bridge does when it registers
        expect(asked).toEqual([d.read])
        asked.length = 0
        const id = await sold(w)
        const { fiscal } = (await read(id)).register
        expect([fiscal.state, fiscal.memoryNumber]).toEqual(['printed', number ?? undefined])
        sales.push([...asked].filter((c, i) => !(c === d.read && i === asked.length - 1)))
      }
      expect(sales[0].length).toBeGreaterThan(3)
      expect(sales[0]).not.toContain(d.read)
      expect(sales[1]).toEqual(sales[0])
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

it('a memory replaced on a connection that stood: known by the clock\'s cycle, by the device\'s page, and on the sales after (#1650)', async () => {
  const w = await tillWorld(app)
  const first = await sold(w)
  w.sim!.fiscalMemory = NEXT
  const real = globalThis.fetch
  // No time source: no clock is set, and the memory is asked for all the same.
  globalThis.fetch = (async () => { throw new Error('no network in a test') }) as unknown as typeof fetch
  try { await runTimeSyncCycle() } finally { globalThis.fetch = real }
  expect([await memory(await sold(w)), await memory(first)]).toEqual([NEXT, FIRST])
  w.sim!.fiscalMemory = '44888888'
  const page = await w.call('GET', `/fiscal/device/${w.deviceId}/status`)
  expect([page.status, page.json.deviceStatus.fiscalMemoryNumber]).toEqual([200, '44888888'])
  expect(await memory(await sold(w))).toBe('44888888')
}, 60_000)
