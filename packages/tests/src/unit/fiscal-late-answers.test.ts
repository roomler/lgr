/**
 * #1664: a printer that answers after its command was given up says it while the next one waits, and LGR took it as that one's: a Z the
 * printer had refused was recorded as printed. Here a Tremol, a Datecs and a Daisy answer late over each way a till reaches them: the
 * server's own TCP connection, the page's serial port, and a till's shell from before this (it hands over whatever comes first). The
 * shell's own reader is tested in `desktop/src-tauri/src/{framing,bridge}.rs`, on the same table.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { CMD, DatecsFiscalPrinter, buildFrame } from 'fiscal/datecs'
import { fiscalFailure } from 'fiscal/errors'
import { hubMarks } from 'fiscal/hub-read'
import { buildIslResponseFrame } from 'fiscal/isl-frame'
import { answerTo } from 'fiscal/late-answers'
import { TREMOL_CMD, TremolFiscalPrinter, buildTremolFrame } from 'fiscal/tremol'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { answerTo as answerToOnThePage } from '../../../ui-shared/src/composables/fiscalWhoseAnswer'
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
/** What came, the request, whether the one before was given up, and what of it is the answer (null: none, the wait goes on). */
const TABLE: [string, Buffer, Buffer, boolean, Buffer | null][] = [
  ['its own ACK', Z, own, false, own],
  ['its own ACK, in doubt', Z, own, true, own],
  ['its own refusal, in doubt', Z, ack(0x25, 0x31), true, ack(0x25, 0x31)],
  ['its own data', STATUS, tremolSays(STATUS, 'x'), true, tremolSays(STATUS, 'x')],
  ['its own ACK right before its data', STATUS, join([0x06], tremolSays(STATUS, 'x')), true, join([0x06], tremolSays(STATUS, 'x'))],
  ['its own ACK frame and its data', STATUS, join(ack(0x24), tremolSays(STATUS, 'x')), true, join(ack(0x24), tremolSays(STATUS, 'x'))],
  ['the ACK of another number', Z, ack(0x24), false, null],
  ['the data of another number', Z, tremolSays(STATUS, 'x'), false, null],
  ['the data of another number behind a lone ACK', Z, join([0x06], tremolSays(STATUS, 'x')), false, null],
  ['the data of another command under its number', Z, buildTremolFrame(5, TREMOL_CMD.STATUS, 'x'), false, null],
  ['another one\'s, then its own', Z, join(tremolSays(STATUS, 'x'), own), false, own],
  ['the end of another one\'s, then its own', Z, join([0x30, 0x32, 0x31, 0x0A], ack(0x25, 0x31)), true, ack(0x25, 0x31)],
  ['the end of another one\'s', Z, Buffer.from([0x30, 0x32, 0x31, 0x0A]), true, null],
  ['a lone ACK', Z, Buffer.from([0x06]), false, Buffer.from([0x06])],
  ['a lone ACK, in doubt', Z, Buffer.from([0x06]), true, null],
  ['a NAK', Z, Buffer.from([0x15]), false, Buffer.from([0x15])],
  ['a NAK, in doubt', Z, Buffer.from([0x15]), true, null],
  ['an ACK whose checksum is wrong', Z, spoilt(ack(0x24)), false, spoilt(ack(0x24))],
  ['an ACK whose checksum is wrong, in doubt', Z, spoilt(own), true, null],
  ['nothing', Z, Buffer.alloc(0), false, Buffer.alloc(0)],
  ['a Datecs\'s own', DZ, datecsSays(DZ, '12'), true, datecsSays(DZ, '12')],
  ['a Datecs\'s of another number', DZ, datecsSays(DSTATUS, '12'), false, null],
  ['a Datecs\'s of another command under its number', DZ, buildFrame(5, CMD.GET_STATUS, '12'), false, null],
  ['a Datecs\'s of another number, then its own', DZ, join(datecsSays(DSTATUS, '12'), datecsSays(DZ, '7')), false, datecsSays(DZ, '7')],
  ['a Datecs\'s NAK, in doubt', DZ, Buffer.from([0x15]), true, null],
]

describe('whose answer it is (#1664)', () => {
  for (const [name, request, came, inDoubt, answer] of TABLE) {
    it(name, () => {
      for (const judge of [answerTo, answerToOnThePage]) {
        const got = judge(request, came, inDoubt)
        expect(got && Buffer.from(got).toString('hex')).toBe(answer && answer.toString('hex'))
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
  constructor(private does: Does) {}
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
    const printer = new Printer((_f, n) => (n === 1 ? null : [at(1, Buffer.from([0x15, 0x0A]))]))
    const driver = bridged('tremol', freshId(), oldShell(printer))
    await driver.getStatus()
    const e = await captureRejection(driver.printDailyZReport())
    expect(e.name).toBe('LateAnswerError')
    expect(zMayHavePrinted(e)).toBe(true)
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
})

// ── The two ways that wait on: the server's own connection and the page ──

const realSetTimeout = globalThis.setTimeout
/** The budgets, short: 10 s of the server's connection and 30 s of the page. */
beforeAll(() => {
  globalThis.setTimeout = Object.assign((fn: any, ms?: number, ...rest: any[]) =>
    realSetTimeout(fn, ms === 10_000 || ms === 30_000 ? BUDGET : ms, ...rest), realSetTimeout) as any
})
afterAll(() => { globalThis.setTimeout = realSetTimeout })

interface Way { open(make: Make, does: Does): Promise<{ driver: any; printer: Printer }>; close(): Promise<void> }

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
  send(raw: string) {
    const m = JSON.parse(raw)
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
  return {
    async open(make, does) {
      if (!replaced.length) {
        replace(navigator, 'serial', Object.assign(new EventTarget(), { requestPort: async () => pagePort, getPorts: async () => [pagePort] }))
        replace(globalThis, 'WebSocket', HubSocket)
        replace(globalThis, 'location', { protocol: 'http:', host: 'till.test' })
      }
      bridge = (await import('../../../ui-shared/src/composables/useFiscalBridge')).useFiscalBridge()
      const printer = new Printer(does)
      pagePort = new PagePort(printer)
      expect(await bridge.requestPort()).toBe(true)
      expect(await bridge.connect('org', 'T1')).toBe(true)
      const send = (frame: Buffer, opts: any) => new Promise<Buffer>((resolve, reject) => {
        const commandId = crypto.randomUUID()
        hub.waiting.set(commandId, { resolve, reject })
        hub.say({ type: 'fiscal:command', commandId, frame: Buffer.from(frame).toString('base64'), ...opts })
      })
      return { driver: bridged(make, freshId(), send), printer }
    },
    async close() { await bridge?.disconnect() },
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
        return n === 1 ? [at(BUDGET - 80, whole.subarray(0, 5)), at(LATE, whole.subarray(5))] : [at(LATE - BUDGET + 60, whole)]
      })
      await driver.getStatus()
      expect((await driver.printSubtotal()).subtotal).toBe(2)
    })

    it('a late answer of the same command is not the second one\'s', async () => {
      const { driver } = await line.open(make, (f, n) => [at(n === 1 ? LATE : LATE - BUDGET + 60, says(make, f, String(n)))])
      await captureRejection(driver.printSubtotal())
      expect((await driver.printSubtotal()).subtotal).toBe(2)
    })

    it('an answer said again under its own number is its answer', async () => {
      const { driver } = await line.open(make, (f, n) => (n === 1 ? null : [at(1, says(make, f, String(n))), at(2, says(make, f, String(n)))]))
      await driver.getStatus()
      expect((await driver.printSubtotal()).subtotal).toBe(2)
      expect((await driver.printSubtotal()).subtotal).toBe(3)
    })

    it('what names no command right behind a silence leaves the document in doubt, and the wait is the budget\'s', async () => {
      const { driver } = await line.open(make, (_f, n) => (n === 1 ? null : [at(1, Buffer.from([0x15]))]))
      await driver.getStatus()
      const began = Date.now()
      const e = await captureRejection(driver.printDailyZReport())
      expect(zMayHavePrinted(e)).toBe(true)
      expect(Date.now() - began).toBeGreaterThan(BUDGET - 50)
      expect(Date.now() - began).toBeLessThan(BUDGET * 3)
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

describe('the page', () => {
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
