/**
 * #1649: a page's first connect to its fiscal printer, refused only because the page's own connection from just before still
 * stands (`own: true`), tries again by itself; one that another till or page refuses does not. The page (`useFiscalBridge`) runs
 * for real; the port, the browser's picker and the server's answers are stand-ins, and each pause passes 50 times faster.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { memoryStorage } from '../helpers/vue-harness'

class Port extends EventTarget {
  opens = 0
  readable: ReadableStream | null = null
  writable: WritableStream | null = null
  async open() { this.opens++; this.readable = new ReadableStream(); this.writable = new WritableStream() }
  async close() {}
  async setSignals() {}
  getInfo() { return {} }
}

const OWN = { type: 'fiscal:bridge:error', code: 'bridge_in_use', message: 'just before', own: true }
const OTHERS = { type: 'fiscal:bridge:error', code: 'bridge_in_use', message: 'connected by Till 2' }
/** The server is not reached. */
const AWAY = {}
const OK = { type: 'fiscal:bridge:registered', manufacturer: 'datecs' }

/** What the server answers each registration, in order; the last one again and again. */
let answers: object[] = []
/** The device each registration named. */
let asked: string[] = []
let sockets: Hub[] = []
class Hub {
  onopen: any; onmessage: any; onclose: any; onerror: any
  constructor() {
    sockets.push(this)
    queueMicrotask(() => { if (answers[0] === AWAY) this.onerror?.(); else this.onopen?.() })
  }
  send(raw: string) {
    const m = JSON.parse(raw)
    if (m.type !== 'fiscal:bridge:register') return
    asked.push(m.deviceNumber)
    const said = answers.length > 1 ? answers.shift() : answers[0]
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(said) }))
  }
  close() {}
}

const replaced: [object, string, PropertyDescriptor | undefined][] = []
function replace(on: object, name: string, value: unknown) {
  replaced.push([on, name, Object.getOwnPropertyDescriptor(on, name)])
  Object.defineProperty(on, name, { value, configurable: true, writable: true })
}
const realTimeout = globalThis.setTimeout
let pauses: number[] = []
let port: Port
let picked = 0
let bridge: any
let storage: { restore: () => void }

beforeAll(async () => {
  storage = memoryStorage()
  replace(navigator, 'serial', Object.assign(new EventTarget(), { requestPort: async () => { picked++; return port }, getPorts: async () => [port] }))
  replace(globalThis, 'WebSocket', Hub)
  replace(globalThis, 'location', { protocol: 'http:', host: 'till.test' })
  bridge = (await import('../../../ui-shared/src/composables/useFiscalBridge')).useFiscalBridge()
  replace(globalThis, 'setTimeout', (fn: () => void, ms = 0, ...a: any[]) => {
    if (ms >= 1_000 && ms < 10_000) pauses.push(ms) // 10 s are the deadlines of the socket and of the registration
    return realTimeout(fn, ms >= 1_000 && ms < 10_000 ? ms / 50 : ms, ...a)
  })
})
afterAll(() => {
  for (const [on, name, was] of replaced.reverse()) {
    if (was) Object.defineProperty(on, name, was)
    else delete (on as any)[name]
  }
  storage.restore()
})
beforeEach(async () => {
  port = new Port()
  await bridge.requestPort()
  ;[asked, sockets, pauses, picked] = [[], [], [], 0]
})
afterEach(() => bridge.disconnect())

const connect = (device = 'DT1') => bridge.connect('org', device, 'wh')
const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(2); expect(done()).toBe(true) }
/** Past every pause there is. */
const later = () => Bun.sleep(250)
const now = () => ({ status: bridge.status.value, code: bridge.errorCode.value, message: bridge.errorMessage.value })

describe('a first connect that is refused (#1649)', () => {
  it('by the page\'s own connection from just before: it tries again after a pause, on the port that is open', async () => {
    answers = [OWN, OWN, OK]
    const done = connect()
    await until(() => pauses.length === 1)
    expect(now()).toEqual({ status: 'connecting', code: '', message: '' })
    expect(await done).toBe(true)
    expect({ asked, pauses, picked, opens: port.opens, ...now() }).toEqual({ asked: ['DT1', 'DT1', 'DT1'], pauses: [1_000, 2_000], picked: 0, opens: 1, status: 'connected', code: '', message: '' })
  })

  it('and by it every time: it stops after three more, and says so', async () => {
    answers = [OWN]
    expect(await connect()).toBe(false)
    expect({ tries: asked.length, pauses, ...now() }).toEqual({ tries: 4, pauses: [1_000, 2_000, 4_000], status: 'disconnected', code: 'bridge_in_use', message: 'just before' })
    await later()
    expect(asked.length).toBe(4)
  })

  it('by another till or page: told at once, and it does not fight for the device', async () => {
    answers = [OTHERS]
    expect(await connect()).toBe(false)
    expect({ tries: asked.length, pauses, ...now() }).toEqual({ tries: 1, pauses: [], status: 'disconnected', code: 'bridge_in_use', message: 'connected by Till 2' })
  })

  it('by its own, and then the server is away: it stops there, as a first connect does', async () => {
    answers = [OWN, AWAY]
    expect(await connect()).toBe(false)
    expect({ tries: sockets.length, status: bridge.status.value, message: bridge.errorMessage.value }).toEqual({ tries: 2, status: 'error', message: 'WebSocket connection failed' })
  })

  it('by its own, and then by another\'s: it stops there', async () => {
    answers = [OWN, OTHERS]
    expect(await connect()).toBe(false)
    expect({ tries: asked.length, ...now() }).toEqual({ tries: 2, status: 'disconnected', code: 'bridge_in_use', message: 'connected by Till 2' })
  })
})

describe('what comes in a pause ends it (#1649)', () => {
  const start = async () => { answers = [OWN]; const done = connect() as Promise<boolean>; await until(() => pauses.length === 1); return { done } }

  it('the cashier disconnects, and the port, still closing, is not asked of', async () => {
    const { done } = await start()
    port.close = () => new Promise(() => {})
    void bridge.disconnect()
    expect(await done).toBe(false)
    expect(asked).toEqual(['DT1'])
    port.close = async () => {}
  })

  it('another device is connected on the same port: that one alone goes on', async () => {
    const { done } = await start()
    answers = [OK]
    expect(await connect('DT2')).toBe(true)
    expect(await done).toBe(false)
    await later()
    expect({ asked, ...now() }).toEqual({ asked: ['DT1', 'DT2'], status: 'connected', code: '', message: '' })
  })

  it('the printer is unplugged: its error stays', async () => {
    const { done } = await start()
    port.dispatchEvent(new Event('disconnect'))
    expect(await done).toBe(false)
    expect({ asked, status: bridge.status.value }).toEqual({ asked: ['DT1'], status: 'error' })
    await Bun.sleep(120) // the page takes no word of a socket's end for 100 ms after it
  })

  it('another port is picked: the device from before is not connected on it', async () => {
    const { done } = await start()
    port = new Port()
    expect(await bridge.requestPort()).toBe(true)
    expect(await done).toBe(false)
    expect(asked).toEqual(['DT1'])
  })
})

describe('the other ways a page connects (#1649)', () => {
  it('a link that dropped comes back as before: by its own longer pauses, one try for each', async () => {
    answers = [OK]
    expect(await connect()).toBe(true)
    answers = [OWN, OWN, OTHERS, OK]
    pauses = []
    sockets.at(-1)!.onclose({ code: 1006 })
    await until(() => bridge.status.value === 'connected')
    expect({ tries: asked.length, pauses }).toEqual({ tries: 5, pauses: [1_000, 2_000, 4_000, 8_000] })
  })

  /** The page is loaded again: the port is granted, and nobody presses anything. */
  async function loaded(...said: object[]) {
    answers = [OK]
    await connect()
    const kept = localStorage.getItem('lgr_bridge_last')!
    await bridge.disconnect()
    localStorage.setItem('lgr_bridge_last', kept)
    answers = said
    asked = []
    return { ok: await bridge.resume('org'), tries: asked.length, picked, told: bridge.notResumed.value }
  }
  it('a page load tries again too, with no picker, and only what it gave up on is told', async () => {
    expect(await loaded(OWN, OK)).toEqual({ ok: true, tries: 2, picked: 0, told: false })
    expect(await loaded(OWN)).toEqual({ ok: false, tries: 4, picked: 0, told: true })
    expect(await loaded(OTHERS)).toEqual({ ok: false, tries: 1, picked: 0, told: false })
  })
})
