/**
 * #1664: a printer that answers after its command was given up says it while the next one waits, and LGR took it as that one's: a Z the
 * printer had refused was recorded as printed. Here a Tremol, a Datecs and a Daisy answer late over each way a till reaches them: the
 * server's own TCP connection, the page's serial port, and a till's shell from before this (it hands over whatever comes first). The
 * shell's own reader is tested in `desktop/src-tauri/src/{framing,bridge}.rs`, on the same table.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { CMD, DatecsFiscalPrinter, buildFrame } from 'fiscal/datecs'
import { fiscalFailure } from 'fiscal/errors'
import { hubMarks } from 'fiscal/hub-read'
import { buildIslResponseFrame } from 'fiscal/isl-frame'
import * as server from 'fiscal/late-answers'
import { TREMOL_CMD, TremolFiscalPrinter, buildTremolFrame } from 'fiscal/tremol'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { logger } from 'services/logger'
import * as thePage from '../../../ui-shared/src/composables/fiscalWhoseAnswer'
import { zMayHavePrinted } from '../../../api/src/invoicing/lib/owed-z'
import { captureRejection } from '../helpers/capture-rejection'

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const join = (...parts: ArrayLike<number>[]) => Buffer.concat(parts.map(p => Buffer.from(Array.from(p))))

/** A Tremol's ACK frame for the command numbered `nbl` (the byte on the wire). */
function ack(nbl: number, ste1 = 0x30, ste2 = 0x30): Buffer {
  const xor = nbl ^ ste1 ^ ste2
  return Buffer.from([0x06, nbl, ste1, ste2, (xor >> 4) + 0x30, (xor & 0x0F) + 0x30, 0x0A])
}
const tremolSays = (frame: Uint8Array, data: string) => buildTremolFrame(frame[2] - 0x20, frame[3], data)
/** A Datecs's answer, with the six status bytes a device sends. */
const datecsSays = (frame: Uint8Array, data: string) =>
  Buffer.from(buildIslResponseFrame(frame[2], frame[3], Buffer.from(data), new Uint8Array(6).fill(0x80)))

// ── The table ──

const Z = buildTremolFrame(5, TREMOL_CMD.DAILY_REPORT, 'Z')
const STATUS = buildTremolFrame(4, TREMOL_CMD.STATUS)
const DZ = buildFrame(5, CMD.DAILY_Z_REPORT)
const DSTATUS = buildFrame(4, CMD.GET_STATUS)
const own = ack(0x25)
const spoilt = (b: Buffer) => { const c = Buffer.from(b); c[c.length - 2] ^= 1; return c }
/**
 * What came, the request, and what of it is the answer (null: none, the wait goes on), from a device whose numbers count and which was given up on
 * a command before. ⚠ Without either of the two, whatever comes is taken as it came.
 */
const TABLE: [string, Buffer, Buffer, Buffer | null][] = [
  ['its own ACK', Z, own, own],
  ['its own refusal', Z, ack(0x25, 0x31), ack(0x25, 0x31)],
  ['its own data', STATUS, tremolSays(STATUS, 'x'), tremolSays(STATUS, 'x')],
  ['its own ACK right before its data', STATUS, join([0x06], tremolSays(STATUS, 'x')), join([0x06], tremolSays(STATUS, 'x'))],
  ['its own ACK frame and its data', STATUS, join(ack(0x24), tremolSays(STATUS, 'x')), join(ack(0x24), tremolSays(STATUS, 'x'))],
  ['the ACK of another number', Z, ack(0x24), null],
  ['the data of another number', Z, tremolSays(STATUS, 'x'), null],
  ['the data of another number behind a lone ACK', Z, join([0x06], tremolSays(STATUS, 'x')), null],
  ['the data of another command under its number', Z, buildTremolFrame(5, TREMOL_CMD.STATUS, 'x'), null],
  ['another one\'s, then its own', Z, join(tremolSays(STATUS, 'x'), own), own],
  ['the end of another one\'s, then its own', Z, join([0x30, 0x32, 0x31, 0x0A], ack(0x25, 0x31)), ack(0x25, 0x31)],
  ['the end of another one\'s', Z, Buffer.from([0x30, 0x32, 0x31, 0x0A]), null],
  ['a lone ACK', Z, Buffer.from([0x06]), null],
  ['a NAK', Z, Buffer.from([0x15]), null],
  ['an ACK whose checksum is wrong', Z, spoilt(own), null],
  ['nothing', Z, Buffer.alloc(0), null],
  ['a Datecs\'s own', DZ, datecsSays(DZ, '12'), datecsSays(DZ, '12')],
  ['a Datecs\'s of another number', DZ, datecsSays(DSTATUS, '12'), null],
  ['a Datecs\'s of another command under its number', DZ, buildFrame(5, CMD.GET_STATUS, '12'), null],
  ['a Datecs\'s of another number, then its own', DZ, join(datecsSays(DSTATUS, '12'), datecsSays(DZ, '7')), datecsSays(DZ, '7')],
  ['a Datecs\'s NAK', DZ, Buffer.from([0x15]), null],
  ['a Datecs\'s whose checksum is wrong', DZ, spoilt(datecsSays(DZ, '12')), null],
]

const BOTH = [server, thePage]
type Numbers = server.DeviceNumbers | thePage.DeviceNumbers
/** One command from its frame to its end: the first piece that is its answer, or null where the budget ended. */
function ask(at: (typeof BOTH)[number], numbers: Numbers, request: Uint8Array, ...came: Buffer[]): string | null {
  const asked = new at.Asked(request, numbers as any)
  for (const piece of came) {
    const got = asked.take(piece)
    if (got) return Buffer.from(got).toString('hex')
  }
  asked.gaveUp()
  return null
}
const zNo = (n: number) => buildTremolFrame(n, TREMOL_CMD.DAILY_REPORT, 'Z')
const statusNo = (n: number) => buildTremolFrame(n, TREMOL_CMD.STATUS)
const ackNo = (n: number) => ack(n + 0x20)
const NAK = Buffer.from([0x15])
/** A device that gave two commands their own number back, in the frames of the makes named. */
function proven(at: (typeof BOTH)[number], ...makes: ('ack' | 'data' | 'datecs')[]): Numbers {
  const numbers = new at.DeviceNumbers()
  for (const n of [70, 71]) {
    if (makes.includes('ack')) ask(at, numbers, zNo(n), ackNo(n))
    if (makes.includes('data')) ask(at, numbers, statusNo(n), tremolSays(statusNo(n), 'x'))
    if (makes.includes('datecs')) ask(at, numbers, buildFrame(n, CMD.GET_STATUS), datecsSays(buildFrame(n, CMD.GET_STATUS), '1'))
  }
  return numbers
}

describe('whose answer it is (#1664)', () => {
  for (const [name, request, came, answer] of TABLE) {
    it(name, () => {
      for (const at of BOTH) {
        for (const counts of [true, false]) for (const silent of [true, false]) {
          const numbers = !counts ? new at.DeviceNumbers() : request[0] === 1 ? proven(at, 'datecs') : proven(at, 'ack', 'data')
          if (silent) ask(at, numbers, zNo(99))
          expect([counts, silent, ask(at, numbers, request, came)]).toEqual([counts, silent, counts && silent ? answer && answer.toString('hex') : came.toString('hex')])
        }
      }
    })
  }
})

/** The steps of one device, one after the other: a command, the pieces that came, and which of them is its answer (-1: none). Kept the same in `framing.rs`. */
type Step = [Buffer, Buffer[], number] | 'another device may be on the line' | '2 minutes go by'
const right = (n: number): Step => [zNo(n), [ackNo(n)], 0]
const silence = (n: number): Step => [zNo(n), [], -1]
const COUNTS = [right(1), right(2)]
const DEVICES: [string, Step[]][] = [
  ['one number for every answer', [[zNo(1), [ackNo(1)], 0], [zNo(2), [ackNo(1)], 0], [zNo(3), [ackNo(1)], 0], silence(4), [zNo(5), [ackNo(1)], 0], [zNo(6), [ackNo(1)], 0]]],
  ['one number for every answer, and it is the silent first command\'s: one command in doubt, no more', [silence(1), [zNo(2), [ackNo(1)], -1], [zNo(3), [ackNo(1)], 0], [zNo(4), [ackNo(1)], 0]]],
  ['a late answer to the very first command', [silence(1), [zNo(2), [ackNo(1), ackNo(2)], 1]]],
  ['a late answer, and a NAK behind it', [silence(1), [zNo(2), [ackNo(1), NAK], -1]]],
  ['an answer said again, once the numbers count', [...COUNTS, [zNo(3), [ackNo(2), ackNo(3)], 1]]],
  ['an ACK frame, and its data once the next command waits', [[statusNo(1), [ackNo(1)], 0], [zNo(2), [tremolSays(statusNo(1), 'x'), ackNo(2)], 1]]],
  ['one number in the frames with data, whatever the command', [[statusNo(1), [tremolSays(statusNo(1), 'x')], 0], [zNo(2), [buildTremolFrame(1, TREMOL_CMD.DAILY_REPORT, 'x')], 0]]],
  ['the same, the same command twice', [[statusNo(1), [tremolSays(statusNo(1), 'x')], 0], [statusNo(2), [tremolSays(statusNo(1), 'x')], 0]]],
  ['right once is not enough', [right(1), [zNo(2), [ackNo(1)], 0]]],
  ['right twice under one number is right once', [right(1), right(1), [zNo(2), [ackNo(1)], 0]]],
  ['a wrong one between two right ones', [right(1), [zNo(2), [ackNo(9)], 0], right(3), [zNo(4), [ackNo(9)], 0]]],
  ['a wrong one, then a silence: the silent one\'s number is chance', [[zNo(1), [ackNo(9)], 0], silence(2), [zNo(3), [ackNo(2)], 0]]],
  ['ACK frames count, frames with data do not', [...COUNTS, [statusNo(3), [tremolSays(statusNo(0), 'x')], 0], silence(4), [zNo(5), [ackNo(9), ackNo(5)], 1], silence(6), [statusNo(7), [tremolSays(statusNo(0), 'x')], 0]]],
  ['a NAK behind a silence, where nothing counts', [silence(1), [zNo(2), [NAK], 0]]],
  ['a NAK behind a silence, where the numbers count: twice nobody\'s, then read as before', [...COUNTS, silence(3), [zNo(4), [NAK], -1], [zNo(5), [NAK], -1], [zNo(6), [NAK], 0]]],
  ['an answer between them starts that count again', [...COUNTS, silence(3), [zNo(4), [NAK], -1], right(5), silence(6), [zNo(7), [NAK], -1], [zNo(8), [NAK], -1], [zNo(9), [NAK], 0]]],
  ['an answered command ends the doubt', [...COUNTS, silence(3), right(4), [zNo(5), [NAK], 0]]],
  ['2 minutes end the doubt', [...COUNTS, silence(3), '2 minutes go by', [zNo(4), [NAK], 0]]],
  ['a printer that gives no number back in the place of one that did', [...COUNTS, 'another device may be on the line', [zNo(3), [ackNo(9)], 0]]],
  ['the same without the port opened anew: nobody was given up on, so whose else would it be', [...COUNTS, [zNo(3), [ackNo(9)], 0], [zNo(4), [ackNo(9)], 0]]],
  ['the same behind a silence: two commands in doubt, no more', [...COUNTS, silence(3), [zNo(4), [ackNo(9)], -1], [zNo(5), [ackNo(9)], -1], [zNo(6), [ackNo(9)], 0]]],
  ['a wrong number on one command, and it has to be proven anew', [...COUNTS, [zNo(3), [ackNo(0)], 0], right(4), silence(5), [zNo(6), [NAK], 0]]],
  ['the last answer said again, and nothing else: two commands in doubt, no more', [...COUNTS, [zNo(3), [ackNo(2)], -1], [zNo(4), [ackNo(2)], -1], [zNo(5), [ackNo(2)], 0]]],
  ['a late answer through a port that was opened anew', [...COUNTS, silence(3), 'another device may be on the line', [zNo(4), [ackNo(3), ackNo(4)], 1]]],
]

describe('what a device has shown of its numbers', () => {
  for (const [name, steps] of DEVICES) {
    it(name, () => {
      for (const at of BOTH) {
        const numbers = new at.DeviceNumbers()
        const now = Date.now
        try {
          steps.forEach((step, i) => {
            if (step === 'another device may be on the line') return numbers.lineOpened()
            if (step === '2 minutes go by') { Date.now = () => now() + 120_001; return }
            const [request, came, which] = step
            expect([i, ask(at, numbers, request, ...came)]).toEqual([i, which < 0 ? null : came[which].toString('hex')])
          })
        } finally { Date.now = now }
      }
    })
  }
})

// ── A printer that answers when it is told to ──

type Make = 'tremol' | 'datecs' | 'daisy'
interface Said { after: number; bytes: Buffer }
/** What the printer does with a command: its answer, or its parts, each some ms after the frame came. Null: silence. */
type Does = (frame: Buffer, n: number) => Said[] | null

class Printer {
  frames: Buffer[] = []
  out: (b: Buffer) => void = () => {}
  /** One command after the other, as a printer does them. */
  constructor(public does: Does) {}
  take(frame: Uint8Array) {
    const f = Buffer.from(frame)
    this.frames.push(f)
    for (const s of this.does(f, this.frames.length) ?? []) setTimeout(() => this.out(s.bytes), s.after)
  }
}

const at = (after: number, bytes: Buffer): Said => ({ after, bytes })
const says = (make: Make, frame: Buffer, data = '7,1,1,1') => (make === 'tremol' ? tremolSays(frame, data) : datecsSays(frame, data))
/** The budget of every way below, in ms: the shell's and the page's 30 s, the server's 10 s. */
const BUDGET = 300
const LATE = BUDGET + 100
let device = 0
const freshId = () => `late-${process.pid}-${++device}`

/** A till's shell from before #1664 (`HeuristicCollector`): its port keeps what nobody read, and the first end of a frame ends the wait. */
function oldShell(printer: Printer, sent: { protocol?: string; probe?: boolean }[] = []) {
  let port = Buffer.alloc(0)
  let more = () => {}
  printer.out = (b) => { port = Buffer.concat([port, b]); more() }
  return async (frame: Buffer, opts?: { protocol?: string; timeoutMs?: number }) => {
    sent.push({ protocol: opts?.protocol, ...hubMarks() })
    printer.take(frame)
    const until = Date.now() + (opts?.protocol === 'isl' ? 60 : BUDGET)
    let heard = Buffer.alloc(0)
    while (Date.now() < until) {
      heard = Buffer.concat([heard, port])
      port = Buffer.alloc(0)
      if (opts?.protocol !== 'isl' && [0x03, 0x0A].includes(heard.at(-1) ?? -1)) return heard
      await Promise.race([new Promise<void>((r) => { more = r }), wait(Math.max(1, until - Date.now()))])
    }
    throw new Error('the device did not answer within 30000 ms')
  }
}

const bridged = (make: Make, id: string, send: any) => (make === 'tremol' ? new WsTremolFiscalPrinter(send, id) : new WebSocketFiscalPrinter(send, id))

describe('a till\'s shell from before #1664', () => {
  for (const make of ['tremol', 'datecs', 'daisy'] as Make[]) {
    it(`${make}: a status that came late is no printed Z, and the commands after it are not one behind`, async () => {
      const printer = new Printer((f, n) => [at(n === 1 ? LATE : 1, says(make, f, String(n)))])
      const sent: any[] = []
      const driver = bridged(make, freshId(), oldShell(printer, sent))
      expect((await driver.getStatus()).connected).toBe(false)
      await wait(250)
      const e = await captureRejection(driver.printDailyZReport())
      expect(e.name).toBe('LateAnswerError')
      expect(zMayHavePrinted(e)).toBe(true)
      expect(fiscalFailure(e).code).toBe('device_timeout')
      // The port is emptied by a question of the hub's own, and the next command is answered by its own answer.
      expect((await driver.getStatus()).connected).toBe(true)
      expect(sent.map(s => [s.protocol, s.probe])).toEqual([[undefined, undefined], [undefined, undefined], ['isl', true], [undefined, undefined]])
      expect(printer.frames[2][3]).toBe(printer.frames[0][3])
      expect((await driver.printSubtotal()).subtotal).toBe(5)
    })
  }

  it('a NAK right behind a silence is no word that the Z did not run', async () => {
    const printer = new Printer((f, n) => (n === 3 ? null : [at(1, n < 3 ? ack(f[2]) : Buffer.from([0x15, 0x0A]))]))
    const driver = bridged('tremol', freshId(), oldShell(printer))
    await driver.closeNonFiscalReceipt()
    await driver.closeNonFiscalReceipt()
    await driver.getStatus()
    const e = await captureRejection(driver.printDailyZReport())
    expect(e.name).toBe('LateAnswerError')
    expect(zMayHavePrinted(e)).toBe(true)
  })

  it('the port that is emptied leaves the look at a stop (#1617) right before the command, not before the question alone', async () => {
    const log: string[] = []
    const numbers = new server.CommandNumbers(freshId(), 0x7F)
    const send = async (f: Buffer, opts?: { protocol?: string }) => { log.push(opts?.protocol ?? 'command'); return ack(f[2] === 0x22 ? 0x21 : f[2]) }
    const commands = new server.BridgedCommands(send as any, numbers, statusNo, async () => { log.push('look') })
    new server.Asked(zNo(1), numbers).gaveUp()
    expect((await captureRejection(commands.ask(() => zNo(2)))).name).toBe('LateAnswerError')
    await commands.ask(() => zNo(3))
    expect(log).toEqual(['look', 'command', 'look', 'isl', 'look', 'command'])
  })
})

describe('the numbers on the wire', () => {
  it('stand as they were while every command is answered, on a new connection too', async () => {
    const id = freshId()
    const printer = new Printer(f => [at(0, ack(f[2]))])
    for (let connection = 0; connection < 2; connection++) {
      const driver = bridged('tremol', id, oldShell(printer))
      for (let i = 0; i < 3; i++) await driver.closeFiscalReceipt()
    }
    expect(printer.frames.map(f => f[2])).toEqual([0x21, 0x22, 0x23, 0x21, 0x22, 0x23])
  })

  it('go on from a command that was given up, so its late ACK is not the first one\'s of the next connection', async () => {
    const id = freshId()
    const silent = new Printer(() => null)
    await captureRejection(bridged('tremol', id, oldShell(silent)).closeFiscalReceipt())
    // The bridge has connected again: a new driver, and the old command's ACK comes in as its first one waits.
    const printer = new Printer(f => [at(0, ack(0x21)), at(20, ack(f[2], 0x31))])
    const e = await captureRejection(bridged('tremol', id, oldShell(printer)).closeFiscalReceipt())
    expect(printer.frames[0][2]).toBe(0x22)
    expect(e.name).toBe('LateAnswerError')
  })

  it('go on from the last of two, so the second one\'s late ACK is not the next connection\'s either', async () => {
    const id = freshId()
    const before = bridged('tremol', id, oldShell(new Printer(() => null)))
    for (let i = 0; i < 2; i++) await captureRejection(before.closeFiscalReceipt())
    const printer = new Printer(f => [at(0, ack(0x22)), at(20, ack(f[2], 0x31))])
    const e = await captureRejection(bridged('tremol', id, oldShell(printer)).closeFiscalReceipt())
    expect(printer.frames[0][2]).toBe(0x23)
    expect(e.name).toBe('LateAnswerError')
  })
})

// ── The two ways that wait on: the server's own connection and the page ──

const realSetTimeout = globalThis.setTimeout
/** The budgets, short: 10 s of the server's connection and 30 s of the page. */
beforeAll(() => {
  globalThis.setTimeout = Object.assign((fn: any, ms?: number, ...rest: any[]) =>
    realSetTimeout(fn, ms === 10_000 || ms === 30_000 ? BUDGET : ms, ...rest), realSetTimeout) as any
})
afterAll(() => { globalThis.setTimeout = realSetTimeout })

interface Way { open(make: Make, does: Does): Promise<{ driver: any; printer: Printer; send?: any }>; close(): Promise<void> }

function tcp(): Way {
  let server: Server
  let driver: any
  const sockets: Socket[] = []
  return {
    async open(make, does) {
      const printer = new Printer(does)
      server = createServer((s) => {
        sockets.push(s)
        s.setNoDelay(true)
        printer.out = b => s.write(b)
        s.on('data', d => printer.take(d))
        s.on('error', () => {})
      })
      await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
      const config: any = { type: 'tcp', tcp: { ip: '127.0.0.1', port: (server.address() as any).port } }
      driver = make === 'tremol' ? new TremolFiscalPrinter(config, freshId()) : new DatecsFiscalPrinter(config, freshId())
      await driver.connect()
      return { driver, printer }
    },
    async close() {
      await driver?.disconnect()
      for (const s of sockets.splice(0)) s.destroy()
      await new Promise<void>(r => server.close(() => r()))
    },
  }
}

/** A port as the browser gives it: closed and opened again it is empty, and what comes while it is open is heard by whoever reads. */
class PagePort extends EventTarget {
  opens = 0
  private ctl: ReadableStreamDefaultController<Uint8Array> | null = null
  readable: ReadableStream<Uint8Array> | null = null
  writable: WritableStream<Uint8Array> | null = null
  constructor(private printer: Printer) {
    super()
    printer.out = (b) => { try { this.ctl?.enqueue(new Uint8Array(b)) } catch { /* cancelled: nobody hears it */ } }
  }
  async open() {
    this.opens++
    this.readable = new ReadableStream<Uint8Array>({ start: (c) => { this.ctl = c }, cancel: () => { this.ctl = null } })
    this.writable = new WritableStream<Uint8Array>({ write: (f) => { this.printer.take(f) } })
  }
  end() { this.ctl?.close(); this.ctl = null }
  async close() { this.readable = this.writable = null; this.ctl = null }
  async setSignals() {}
  getInfo() { return {} }
}

const replaced: [object, string, PropertyDescriptor | undefined][] = []
function replace(on: object, name: string, value: unknown) {
  replaced.push([on, name, Object.getOwnPropertyDescriptor(on, name)])
  Object.defineProperty(on, name, { value, configurable: true, writable: true })
}
let pagePort: PagePort
let hub: any
class HubSocket {
  onopen: any; onmessage: any; onclose: any; onerror: any
  waiting = new Map<string, { resolve: (b: Buffer) => void; reject: (e: Error) => void }>()
  constructor() { hub = this; realSetTimeout(() => this.onopen?.(), 0) }
  /** What the page said was dropped, one entry for each command that dropped something. */
  dropped: unknown[] = []
  send(raw: string) {
    const m = JSON.parse(raw)
    if ('dropped' in m) this.dropped.push(m.dropped)
    if (m.type === 'fiscal:bridge:register') realSetTimeout(() => this.say({ type: 'fiscal:bridge:registered', manufacturer: 'tremol' }), 0)
    const w = this.waiting.get(m.commandId)
    if (m.type === 'fiscal:response') w?.resolve(Buffer.from(m.frame, 'base64'))
    if (m.type === 'fiscal:response:error') w?.reject(new Error(m.error))
  }
  say(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }) }
  close() {}
}

function page(): Way {
  let bridge: any
  let printer: Printer
  const send = (frame: Buffer, opts?: any) => new Promise<Buffer>((resolve, reject) => {
    const commandId = crypto.randomUUID()
    hub.waiting.set(commandId, { resolve, reject })
    hub.say({ type: 'fiscal:command', commandId, frame: Buffer.from(frame).toString('base64'), ...opts })
  })
  return {
    async open(make, does) {
      if (!replaced.length) {
        replace(navigator, 'serial', Object.assign(new EventTarget(), { requestPort: async () => pagePort, getPorts: async () => [pagePort] }))
        replace(globalThis, 'WebSocket', HubSocket)
        replace(globalThis, 'location', { protocol: 'http:', host: 'till.test' })
      }
      bridge = (await import('../../../ui-shared/src/composables/useFiscalBridge')).useFiscalBridge()
      printer = new Printer(does)
      pagePort = new PagePort(printer)
      expect(await bridge.requestPort()).toBe(true)
      expect(await bridge.connect('org', 'T1')).toBe(true)
      return { driver: bridged(make, freshId(), send), printer, send }
    },
    async close() {
      // The page outlives a test: a command that is answered leaves none given up.
      printer.does = f => [at(1, ack(f[2]))]
      await send(zNo(99)).catch(() => {})
      await bridge.disconnect()
    },
  }
}
afterAll(() => {
  for (const [on, name, was] of replaced.reverse()) {
    if (was) Object.defineProperty(on, name, was)
    else delete (on as any)[name]
  }
})

for (const [name, make, way] of [
  ['the server\'s own connection, tremol', 'tremol', tcp], ['the server\'s own connection, datecs', 'datecs', tcp], ['the server\'s own connection, daisy', 'daisy', tcp],
  ['the page, tremol', 'tremol', page], ['the page, datecs', 'datecs', page], ['the page, daisy', 'daisy', page],
] as [string, Make, () => Way][]) {
  describe(`a late answer: ${name}`, () => {
    let line: Way
    beforeEach(() => { line = way() })
    afterEach(() => line.close())

    it('a refused Z behind a status that came late is refused, never printed', async () => {
      // The status answers in the Z's time; the Z's own answer, a refusal (a Datecs refuses by NAK), comes after it.
      const { driver } = await line.open(make, (f, n) =>
        n === 1 ? [at(LATE, says(make, f))] : [at(LATE - BUDGET + 60, make === 'tremol' ? ack(f[2], 0x30, 0x32) : Buffer.from([0x15]))])
      expect((await driver.getStatus()).connected).toBe(false)
      const e = await captureRejection(driver.printDailyZReport())
      // A Tremol's refusal names its command. A NAK names none, so behind a silence it leaves the Z in doubt.
      if (make === 'tremol') expect(e.name).toBe('TremolRefusedError')
      else expect(fiscalFailure(e).code).toBe('device_timeout')
      expect(zMayHavePrinted(e)).toBe(make !== 'tremol')
    })

    it('a sale\'s receipt behind it is answered by its own answers', async () => {
      // Its close, the fifth command: a Tremol refuses it, a Datecs gives the receipt its number.
      const { driver } = await line.open(make, (f, n) => [
        at(n === 1 ? LATE : LATE - BUDGET + 60, make === 'tremol' && n === 5 ? ack(f[2], 0x31) : says(make, f, `${n},0`))])
      await driver.getStatus()
      await driver.openFiscalReceipt('1', 'A', 'T1-0001-0000001')
      await driver.printSaleLine('Bolt', 1, 2, 'Б')
      await driver.printPayment('cash', 2)
      const closed = await driver.closeFiscalReceipt().catch((e: unknown) => e)
      if (make === 'tremol') expect(closed.name).toBe('TremolRefusedError')
      else expect(closed.fiscalReceiptNumber).toBe('5')
    })

    it('an answer in two pieces around the limit is nobody\'s, and the next command waits for its own', async () => {
      const { driver } = await line.open(make, (f, n) => {
        const whole = says(make, f, String(n))
        return n === 3 ? [at(BUDGET - 80, whole.subarray(0, 5)), at(LATE, whole.subarray(5))] : [at(n < 3 ? 1 : LATE - BUDGET + 60, whole)]
      })
      for (let i = 0; i < 3; i++) await driver.getStatus()
      expect((await driver.printSubtotal()).subtotal).toBe(4)
    })

    it('a late answer of the same command is not the second one\'s', async () => {
      const { driver } = await line.open(make, (f, n) => [at(n === 1 ? LATE : LATE - BUDGET + 60, says(make, f, String(n)))])
      await captureRejection(driver.printSubtotal())
      expect((await driver.printSubtotal()).subtotal).toBe(2)
    })

    it('what names no command right behind a silence leaves the document in doubt, twice at most, and the wait is the budget\'s', async () => {
      const bare = Buffer.from([make === 'tremol' && way === tcp ? 0x06 : 0x15])
      // The silence before the two that prove the numbers: the listener it leaves behind would judge their answers too.
      const { driver } = await line.open(make, (f, n) => (n === 1 || n === 4 ? null : [at(1, n < 4 ? says(make, f) : n < 7 ? bare : Buffer.from([0x15, 0x0A, 0x03]))]))
      for (let i = 0; i < 4; i++) await driver.getStatus()
      const began = Date.now()
      const e = await captureRejection(driver.printDailyZReport())
      expect(zMayHavePrinted(e)).toBe(true)
      expect(Date.now() - began).toBeGreaterThan(BUDGET - 50)
      expect(Date.now() - began).toBeLessThan(BUDGET * 3)
    })

    it('an answer said again is its command\'s, and not the next one\'s', async () => {
      const { driver } = await line.open(make, (f, n) => {
        const whole = says(make, f, String(n))
        return n === 3 ? [at(1, whole), at(2, whole), at(60, whole)] : [at(n === 4 ? 120 : 1, whole)]
      })
      for (let i = 0; i < 2; i++) await driver.getStatus()
      expect((await driver.printSubtotal()).subtotal).toBe(3)
      expect((await driver.printSubtotal()).subtotal).toBe(4)
    })

    it('without a silence before it, a NAK is the refusal it always was, at once', async () => {
      const { driver } = await line.open(make, (f, n) => [at(1, n === 1 ? says(make, f) : Buffer.from([0x15, 0x0A, 0x03]))])
      expect((await driver.getStatus()).connected).toBe(true)
      const began = Date.now()
      const e = await captureRejection(driver.printDailyZReport())
      expect(e.message).toMatch(/Tremol NAK|Invalid Datecs response/)
      expect(Date.now() - began).toBeLessThan(BUDGET - 50)
    })
  })
}

describe('what was dropped is said', () => {
  /** The third command, a status, is given up and its answer comes as the fourth one waits. The fifth is given up too, and the sixth hears a NAK alone. */
  const late: Does = (f, n) => (n === 3 ? null : n === 4 ? [at(1, tremolSays(statusNo(3), 'x')), at(20, ack(f[2]))] : n === 5 ? null : n === 6 ? [at(1, NAK)] : [at(1, ack(f[2]))])
  const run = async (driver: any) => { for (let n = 1; n <= 6; n++) await (n === 3 ? driver.getStatus() : driver.closeNonFiscalReceipt().catch(() => {})) }

  it('by the page, beside its answer or its error, by number and command alone', async () => {
    const line = page()
    const { driver } = await line.open('tremol', late)
    await run(driver)
    expect(hub.dropped).toEqual([['23 20'], ['?']])
    await line.close()
  })

  it('by the server, in its log, once for each command', async () => {
    const line = tcp()
    const { driver } = await line.open('tremol', late)
    const warned = spyOn(logger, 'warn')
    try {
      await run(driver)
      const said = warned.mock.calls.map(c => c[0] as any).filter(c => c.dropped)
      expect(said.map(c => [c.by, c.deviceId.startsWith('late-'), c.dropped])).toEqual([['server', true, ['23 20']], ['server', true, ['?']]])
    } finally { warned.mockRestore() }
    await line.close()
  })
})

describe('the page', () => {
  it('another printer picked: its numbers have to be proven anew', async () => {
    const line = page()
    let same = true
    const { driver, send } = await line.open('tremol', f => [at(1, ack(same ? f[2] : 0x20))])
    for (let i = 0; i < 3; i++) await driver.closeNonFiscalReceipt()
    const bridge = (await import('../../../ui-shared/src/composables/useFiscalBridge')).useFiscalBridge()
    expect(await bridge.requestPort()).toBe(true)
    expect(await bridge.connect('org', 'T1')).toBe(true)
    same = false
    const began = Date.now()
    await bridged('tremol', freshId(), send).closeNonFiscalReceipt()
    expect(Date.now() - began).toBeLessThan(BUDGET - 50)
    await line.close()
  })

  it('a port whose stream ends while a Tremol\'s answer is awaited gave no answer', async () => {
    const line = page()
    const { driver } = await line.open('tremol', () => null)
    const failed = captureRejection(driver.printDailyZReport())
    await wait(30)
    pagePort.end()
    const e = await failed
    expect(e?.message).toContain('Serial port closed while reading')
    expect(zMayHavePrinted(e)).toBe(true)
    await line.close()
  })
})

// ── A device that does not give the number back: a till must not stand still over it ──

/** What a device says to a command: its status and its clock in a frame with data, the rest in an ACK frame. */
type Habit = (request: Buffer, n: number) => { ack: number; data: number } | 'a lone ACK'
const HABITS: [string, Habit][] = [
  ['its own count in every answer', (_f, n) => ({ ack: 0x40 + n, data: 0x40 + n })],
  ['a lone ACK for every command', () => 'a lone ACK'],
  ['the number in its ACK frames alone', f => ({ ack: f[2], data: 0x20 })],
  ['the number in its frames with data alone', f => ({ ack: 0x20, data: f[2] })],
  // 21h is the first command's own, 26h one in the middle's.
  ...[0x20, 0x21, 0x26].map((x): [string, Habit] => [`${x.toString(16)}h in every answer`, () => ({ ack: x, data: x })]),
]
const oldWay = (): Way => ({
  async open(make, does) { const printer = new Printer(does); return { driver: bridged(make, freshId(), oldShell(printer)), printer } },
  async close() {},
})

for (const [where, way] of [['the page', page], ['the server\'s own connection', tcp], ['a till\'s shell from before #1664', oldWay]] as [string, () => Way][]) {
  describe(`numbers that are not ours: ${where}`, () => {
    for (const [name, habit] of HABITS) {
      it(`tremol, ${name}: every command is answered at once, behind a silence too`, async () => {
        const line = way()
        const { driver, printer } = await line.open('tremol', (f, n) => {
          if (n === 8) return null
          const said = habit(f, n)
          if (said === 'a lone ACK') return [at(1, Buffer.from(where === 'the server\'s own connection' ? [0x06] : [0x06, 0x0A]))]
          return [at(1, [TREMOL_CMD.STATUS, TREMOL_CMD.READ_DATE_TIME].includes(f[3]) ? buildTremolFrame(said.data - 0x20, f[3], '13-12-26;14:00:00') : ack(said.ack))]
        })
        const day = async () => {
          expect((await driver.getStatus()).connected).toBe(true)
          await driver.openNonFiscalReceipt('1')
          await driver.printNonFiscalText('x')
          await driver.closeNonFiscalReceipt()
          await driver.printDailyZReport()
          await driver.getStatus()
          await driver.closeNonFiscalReceipt()
        }
        await day()
        expect(printer.frames).toHaveLength(7)
        expect((await driver.getStatus()).connected).toBe(false)
        const began = Date.now()
        await day()
        await day()
        // A lone ACK on the server's connection waits 150 ms for its status bytes, as ever.
        expect(Date.now() - began).toBeLessThan(name.startsWith('a lone') ? 14 * 200 : BUDGET)
        await line.close()
      }, 15_000)
    }

    it('datecs, one number in every answer: the same', async () => {
      const line = way()
      const { driver } = await line.open('datecs', (f, n) => (n === 4 ? null : [at(1, Buffer.from(buildIslResponseFrame(0x21, f[3], Buffer.from('7,1,1,1'), new Uint8Array(6).fill(0x80))))]))
      for (let i = 0; i < 3; i++) expect((await driver.printSubtotal()).subtotal).toBe(7)
      expect((await driver.getStatus()).connected).toBe(false)
      const began = Date.now()
      for (let i = 0; i < 5; i++) expect((await driver.printSubtotal()).subtotal).toBe(7)
      expect(Date.now() - began).toBeLessThan(BUDGET - 50)
      await line.close()
    })
  })
}

describe('the right number in every answer but one command\'s', () => {
  for (const [where, way] of [['the page', page], ['the server\'s own connection', tcp], ['a till\'s shell from before #1664', oldWay]] as [string, () => Way][]) {
    for (const [name, wrong] of [['the CLOSE (38h)', TREMOL_CMD.CLOSE_RECEIPT], ['the X and the Z (7Ch)', TREMOL_CMD.DAILY_REPORT]] as [string, number][]) {
      it(`${where}, ${name}: six sales, each done at once`, async () => {
        const line = way()
        const { driver } = await line.open('tremol', f =>
          [at(1, f[3] === TREMOL_CMD.STATUS ? tremolSays(f, 'x') : ack(f[3] === wrong ? 0x20 : f[2]))])
        const waited: number[] = []
        for (let i = 0; i < 6; i++) {
          expect((await driver.getStatus()).connected).toBe(true)
          await driver.openFiscalReceipt('1', 'A', 'T1-0001-0000001')
          await driver.printSaleLine('Bolt', 1, 2, 'Б')
          await driver.printPayment('cash', 2)
          const began = Date.now()
          await driver.closeFiscalReceipt()
          await driver.printDailyXReport()
          waited.push(Date.now() - began)
        }
        expect(Math.max(...waited)).toBeLessThan(BUDGET - 50)
        await line.close()
      }, 15_000)
    }
  }
})

describe('one number in every answer, and the very first command, silent, had it', () => {
  // The driver judges behind the page too, and does not know what the page has dropped.
  for (const [name, way, lost] of [['the page', page, 2], ['the server\'s own connection', tcp, 1], ['a till\'s shell from before #1664', oldWay, 1]] as [string, () => Way, number][]) {
    it(`${name}: ${lost} in doubt, and then none`, async () => {
      const line = way()
      const { driver } = await line.open('tremol', (_f, n) => (n === 1 ? null : [at(1, ack(0x21))]))
      const said: string[] = []
      for (let i = 0; i < 6; i++) said.push(await driver.closeNonFiscalReceipt().then(() => 'done', () => 'no answer'))
      expect(said).toEqual(said.map((_, i) => (i <= lost ? 'no answer' : 'done')))
      await line.close()
    }, 15_000)
  }
})

describe('the server\'s own connection', () => {
  for (const make of ['tremol', 'datecs'] as Make[]) {
    it(`${make}: one listener between two commands, behind one that was given up too`, async () => {
      const line = tcp()
      const { driver } = await line.open(make, (f, n) => (n === 2 ? null : [at(1, says(make, f))]))
      const listeners = [driver.transport.socket.listenerCount('data')]
      for (let i = 0; i < 3; i++) {
        await driver.getStatus()
        listeners.push(driver.transport.socket.listenerCount('data'))
      }
      expect(listeners).toEqual([1, 1, 1, 1])
      await line.close()
    })
  }

  it('an answer that begins in the same piece as a late one is read whole', async () => {
    const line = tcp()
    const { driver } = await line.open('tremol', (f, n) => {
      const its = ack(f[2], 0x30, 0x32)
      return n === 1 ? null : [at(1, join(ack(0x21), its.subarray(0, 3))), at(40, its.subarray(3))]
    })
    await driver.getStatus()
    expect((await captureRejection(driver.printDailyZReport())).name).toBe('TremolRefusedError')
    await line.close()
  })

  it('a byte that comes while no command waits answers nobody', async () => {
    const line = tcp()
    const { driver, printer } = await line.open('tremol', f => [at(20, ack(f[2]))])
    await wait(20)
    printer.out(NAK)
    await wait(50)
    expect(await captureRejection(driver.printDailyZReport().then(() => { throw new Error('answered') }))).toMatchObject({ message: 'answered' })
    await line.close()
  })
})
