/**
 * #1523: a printer that is switched on puts a break on the serial line, and a day's first sale was saved with no
 * fiscal receipt. The till's page (`useFiscalBridge`), the server's Eltrade driver and the simulated device run for
 * real here; the socket between them is a function call, and the port behaves as Chrome's does
 * (`serial_port.cc`, `serial_port_underlying_source.cc`):
 *  - an error of the line is met only by a read that waits, and kept for the next one when none does;
 *  - it errors the stream the page holds, `port.readable` is a new one after it, and the port stays open;
 *  - a lost device is final: `readable` is null.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { ELTRADE_CMD, EltradeFiscalPrinter } from 'fiscal/eltrade'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { captureRejection } from '../helpers/capture-rejection'

const UNP = 'ED123456-0001-0000001'
const lineError = (message: string, name: string) => new DOMException(message, name)
const BREAK = () => lineError('Break received', 'BreakError')

class ChromePort extends EventTarget {
  opens = 0
  /** The commands whose frames left the page, in order. */
  sent: number[] = []
  /** Runs as a frame leaves; false = the device never got it. */
  onFrame: ((cmd: number) => boolean | void) | null = null
  /** Runs once the device has done the command, before its answer is on the line. */
  onDone: ((cmd: number) => void) | null = null
  /** The line only fails: a new error for every read. */
  stuck = false
  /** The errors the page was told. */
  told = 0
  private isOpen = false
  private lost = false
  private current: ReadableStream<Uint8Array> | null = null
  /** What came in, in its order: what follows an error is only for the stream after it. */
  private line: (Uint8Array | DOMException)[] = []
  private look: (() => void) | null = null
  writable: WritableStream<Uint8Array> | null = null

  constructor(private sim: EltradeSimulator) { super() }

  get readable(): ReadableStream<Uint8Array> | null {
    if (!this.isOpen || this.lost) return null
    return this.current ??= new ReadableStream<Uint8Array>({
      pull: (c) => new Promise<void>((resolve) => {
        const look = () => {
          const next = this.line.shift()
          if (!next) return
          if (next instanceof DOMException) {
            if (this.stuck) this.line.unshift(BREAK())
            this.current = null
            this.told++
            c.error(next)
          } else c.enqueue(next)
          this.look = null
          resolve()
        }
        this.look = look
        look()
      }),
      cancel: () => { this.look = null; this.current = null; this.line = [] },
    }, { highWaterMark: 0 })
  }

  async open() {
    if (this.isOpen) throw new DOMException('The port is already open.', 'InvalidStateError')
    this.opens++
    this.isOpen = true
    this.writable = new WritableStream<Uint8Array>({
      write: async (frame) => {
        const cmd = frame[3]
        this.sent.push(cmd)
        if (this.onFrame?.(cmd) === false) return
        const answer = await this.sim.exchange(frame).catch(() => null)
        this.onDone?.(cmd)
        if (answer) { this.line.push(new Uint8Array(answer)); this.look?.() }
      },
    })
  }

  async close() {
    if (this.current?.locked || this.writable?.locked) throw new TypeError('Cannot close a locked port')
    this.isOpen = false
    this.current = null
    this.line = []
  }

  async setSignals() {}
  getInfo() { return {} }

  /** The line fails: at once for a read that waits, else for the next one. */
  fail(e: DOMException) { this.line.push(e); this.look?.() }
  lose() { this.fail(lineError('The device has been lost.', 'NetworkError')); this.lost = true }
}

let port: ChromePort
let sim: EltradeSimulator
let socket: any

/** The server's end of the bridge: it registers whoever asks. */
class HubSocket {
  onopen: any; onmessage: any; onclose: any; onerror: any
  waiting = new Map<string, { resolve: (b: Buffer) => void; reject: (e: Error) => void }>()
  constructor() { socket = this; setTimeout(() => this.onopen?.(), 0) }
  send(raw: string) {
    const m = JSON.parse(raw)
    if (m.type === 'fiscal:bridge:register') setTimeout(() => this.say({ type: 'fiscal:bridge:registered', manufacturer: 'eltrade' }), 0)
    const w = this.waiting.get(m.commandId)
    if (m.type === 'fiscal:response') w?.resolve(Buffer.from(m.frame, 'base64'))
    if (m.type === 'fiscal:response:error') w?.reject(new Error(m.error))
  }
  say(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }) }
  close() {}
}

const exchange = (frame: Buffer, opts: any) => new Promise<Buffer>((resolve, reject) => {
  const commandId = crypto.randomUUID()
  socket.waiting.set(commandId, { resolve, reject })
  socket.say({ type: 'fiscal:command', commandId, frame: Buffer.from(frame).toString('base64'), ...opts })
})

const replaced: [object, string, PropertyDescriptor | undefined][] = []
function replace(on: object, name: string, value: unknown) {
  replaced.push([on, name, Object.getOwnPropertyDescriptor(on, name)])
  Object.defineProperty(on, name, { value, configurable: true, writable: true })
}

let bridge: any
let printer: EltradeFiscalPrinter

beforeAll(async () => {
  replace(navigator, 'serial', Object.assign(new EventTarget(), { requestPort: async () => port, getPorts: async () => [port] }))
  replace(globalThis, 'WebSocket', HubSocket)
  replace(globalThis, 'location', { protocol: 'http:', host: 'till.test' })
  bridge = (await import('../../../ui-shared/src/composables/useFiscalBridge')).useFiscalBridge()
})
afterAll(() => {
  for (const [on, name, was] of replaced.reverse()) {
    if (was) Object.defineProperty(on, name, was)
    else delete (on as any)[name]
  }
})
beforeEach(async () => {
  sim = new EltradeSimulator()
  port = new ChromePort(sim)
  expect(await bridge.requestPort()).toBe(true)
  expect(await bridge.connect('org', 'ED123456')).toBe(true)
  printer = new EltradeFiscalPrinter(exchange, 'dev')
  await printer.readStatus() // what the hub asks when a bridge registers
  port.sent = []
})
afterEach(() => bridge.disconnect())

/** As a sale does: the device is asked how it prints, then the receipt. */
async function sell() {
  const status = await printer.readStatus()
  expect(status.fiscalized).toBe(true)
  await printer.openFiscalReceipt('0001', 'Иван', UNP)
  await printer.printSaleLine('Болт', 1, 24, 'B', undefined, 20)
  await printer.printPayment('cash', 24)
  return printer.closeFiscalReceipt()
}
const times = (cmd: number) => port.sent.filter(c => c === cmd).length
/** How often an undisturbed sale asks the status: before it is decided how it prints, and before the receipt opens. */
const QUESTIONS = 2
const soon = () => Bun.sleep(20)

describe('#1523: a break before the sale', () => {
  for (const [name, error] of [
    ['a break', BREAK],
    ['a framing error', () => lineError('Framing error', 'FramingError')],
    ['an overrun', () => lineError('Buffer overrun', 'BufferOverrunError')],
  ] as const) {
    it(`${name} while nobody sells is met when it comes, and the sale meets nothing`, async () => {
      port.fail(error())
      await soon()
      const receipt = await sell()

      expect(receipt.fiscalReceiptNumber).toBe('0000101')
      expect(sim.receipts).toHaveLength(1)
      expect(times(ELTRADE_CMD.GET_STATUS)).toBe(QUESTIONS) // nothing had to be asked again
      expect(port.opens).toBe(1)
      expect(bridge.status.value).toBe('connected')
    })
  }

  it('a break under the question itself: it is asked again, and the receipt prints once', async () => {
    let broken = 0
    port.onFrame = (cmd) => { if (cmd === ELTRADE_CMD.GET_STATUS && !broken++) { port.fail(BREAK()); return false } }
    const receipt = await sell()

    expect(receipt.fiscalReceiptNumber).toBe('0000101')
    expect(times(ELTRADE_CMD.GET_STATUS)).toBe(QUESTIONS + 1)
    expect(sim.receipts).toHaveLength(1)
    expect(times(ELTRADE_CMD.OPEN_FISCAL)).toBe(1)
    expect(bridge.status.value).toBe('connected')
  })

  it('a read given up on for a failed line leaves no timer that cancels a later one', async () => {
    port.onFrame = () => { port.onFrame = null; port.fail(BREAK()); return false }
    await printer.readStatus()
    await Bun.sleep(2_700) // past the first-byte wait of the command that failed
    await sell()
    expect(port.opens).toBe(1)
    expect(sim.receipts).toHaveLength(1)
  }, 10_000)
})

describe('#1523: a command that may have printed is never sent again', () => {
  for (const [what, cmd] of [
    ['the opening', ELTRADE_CMD.OPEN_FISCAL], ['a line', ELTRADE_CMD.SALE], ['the payment', ELTRADE_CMD.TOTAL], ['the closing', ELTRADE_CMD.CLOSE_FISCAL],
  ] as const) {
    it(`${what}: done by the device, its answer lost to a break`, async () => {
      port.onDone = (c) => { if (c === cmd) { port.onDone = null; port.fail(BREAK()) } }
      // The power cycle that broke the line also cost the device its memory of the SEQ: a repeat would be a new command.
      const e: any = await captureRejection(sell())

      expect(e.message).toContain('Break received')
      expect(times(cmd)).toBe(1)
      // The next question is answered: it is what tells whether the receipt printed.
      port.onDone = null
      expect((await printer.readStatus()).fiscalReceiptOpen).toBe(cmd !== ELTRADE_CMD.CLOSE_FISCAL)
      expect(sim.receipts).toHaveLength(cmd === ELTRADE_CMD.CLOSE_FISCAL ? 1 : 0)
    })
  }

  it('nor for a page from before #1523, whose error carries the browser\'s bare words', async () => {
    let asked = 0
    const old = new EltradeFiscalPrinter(async (frame) => {
      if (frame[3] === ELTRADE_CMD.DAILY_REPORT) { asked++; throw new Error('Break received') }
      return sim.exchange(frame)
    }, 'dev')
    await captureRejection(old.printDailyZReport())
    expect(asked).toBe(1)
  })
})

describe('#1523: a printer that is away answers as before', () => {
  it('off: no answer, by the same three questions', async () => {
    sim.silent = true
    const started = Date.now()
    const e: any = await captureRejection(printer.readStatus())
    expect(e.kind).toBe('timeout')
    expect(times(ELTRADE_CMD.GET_STATUS)).toBe(3)
    expect(Date.now() - started).toBeLessThan(9_000)
  }, 15_000)

  it('off, holding the line in a break: refused within a second or so, the till says so, and it comes back by itself', async () => {
    port.onFrame = () => { port.fail(BREAK()); return false }
    const started = Date.now()
    const e: any = await captureRejection(printer.readStatus())
    expect(e.message).toContain('Check that the printer is switched on')
    expect(times(ELTRADE_CMD.GET_STATUS)).toBe(3)
    expect(Date.now() - started).toBeLessThan(2_500)
    expect(bridge.status.value).toBe('error')

    port.onFrame = null
    await sell()
    expect(sim.receipts).toHaveLength(1)
    expect(bridge.status.value).toBe('connected')
  })

  it('off all night, the line only failing: asked now and then, not in a tight loop, and a command does not wait for that', async () => {
    port.stuck = true
    port.fail(BREAK())
    await Bun.sleep(1_000)
    expect(port.told).toBeGreaterThan(3)
    expect(port.told).toBeLessThan(12)

    port.stuck = false
    ;(port as any).line = []
    const started = Date.now()
    await sell()
    expect(Date.now() - started).toBeLessThan(300) // the next look of its own is 800 ms or more away
    expect(sim.receipts).toHaveLength(1)
  })

  it('unplugged: at once, and nothing is opened again', async () => {
    port.lose()
    await soon()
    const started = Date.now()
    const e: any = await captureRejection(printer.readStatus())
    expect(e.message).toContain('The device has been lost.')
    expect(Date.now() - started).toBeLessThan(200)
    expect(port.opens).toBe(1)
    expect(bridge.status.value).toBe('error')
    port.dispatchEvent(new Event('disconnect'))
    expect(bridge.errorMessage.value).toContain('disconnected')
  })

  it('the till\'s red chip opens the port again though this tab still holds it', async () => {
    expect(await bridge.requestPort()).toBe(true)
    expect(port.opens).toBe(2)
    await sell()
    expect(sim.receipts).toHaveLength(1)
  })
})
