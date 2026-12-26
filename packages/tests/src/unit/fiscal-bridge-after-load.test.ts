/**
 * FR-20.129 (#1293): after a load of the page its printer comes back without a press. Each `load()` is a document of its own (the
 * bridge's module, run anew) over one tab's storage and one port, which only one of them has open at a time; the server's answers are
 * stand-ins, and each pause passes 50 times faster. A refusal that says why ends it, as #1649 left it.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { memoryStorage } from '../helpers/vue-harness'

class Port extends EventTarget {
  opens = 0
  isOpen = false
  /** Somebody else has it: the document before, another tab, another program. */
  busy = false
  underWay = 0
  twice = 0
  slow = 0
  readable: ReadableStream | null = null
  writable: WritableStream | null = null
  async open() {
    if (this.isOpen || this.underWay) { this.twice++; throw new DOMException('The port is already open.', 'InvalidStateError') }
    this.opens++
    this.underWay++
    if (this.slow) await Bun.sleep(this.slow)
    this.underWay--
    if (this.busy) throw new DOMException('Failed to open serial port.', 'NetworkError')
    this.isOpen = true
    this.readable = new ReadableStream()
    this.writable = new WritableStream()
  }
  async close() { this.isOpen = false }
  async setSignals() {}
  getInfo() { return {} }
}

const said = (code?: string, own?: true) => ({ type: 'fiscal:bridge:error', message: code ?? 'no code', code, own })
/** The server is not reached; it takes the registration and never answers. */
const AWAY = {}
const SILENT = {}
/** The server is reached late: the socket opens after a newer one was made. */
const LATE = {}
const OK = { type: 'fiscal:bridge:registered', manufacturer: 'datecs' }

/** What the server answers each connection, in order; the last one again and again. */
let answers: object[] = []
let asked: string[] = []
let tries = 0
let sockets: Hub[] = []
class Hub {
  sent: any[] = []
  onopen: any; onmessage: any; onclose: any; onerror: any
  answer: object
  closed = false
  constructor() {
    tries++
    sockets.push(this)
    this.answer = answers.length > 1 ? answers.shift()! : answers[0]!
    if (this.answer === LATE) realTimeout(() => this.onopen?.(), 60)
    else queueMicrotask(() => { if (this.answer === AWAY) this.onerror?.(); else this.onopen?.() })
  }
  send(raw: string) {
    const m = JSON.parse(raw)
    this.sent.push(m)
    if (m.type !== 'fiscal:bridge:register') return
    asked.push(m.deviceNumber)
    if (this.answer !== SILENT) queueMicrotask(() => { if (!this.closed) this.onmessage?.({ data: JSON.stringify(this.answer) }) })
  }
  close() { this.closed = true }
}

const replaced: [object, string, PropertyDescriptor | undefined][] = []
function replace(on: object, name: string, value: unknown) {
  replaced.push([on, name, Object.getOwnPropertyDescriptor(on, name)])
  Object.defineProperty(on, name, { value, configurable: true, writable: true })
}
const realTimeout = globalThis.setTimeout
let pauses: number[] = []
/** The document's pauses and deadlines: they go with it. */
let timers: ReturnType<typeof setTimeout>[] = []
let port: Port
let page: { bridge: any; reload: any; goes: () => void }
let storage: { restore: () => void }
let status: { value: string }
let documents = 0

beforeAll(async () => {
  storage = memoryStorage()
  replace(navigator, 'serial', Object.assign(new EventTarget(), { requestPort: async () => port, getPorts: async () => [port] }))
  replace(globalThis, 'WebSocket', Hub)
  replace(globalThis, 'location', { protocol: 'http:', host: 'till.test' })
  status = (await import('../../../ui-shared/src/composables/fiscalBridgeStatus')).fiscalBridgeStatus
  replace(globalThis, 'setTimeout', (fn: () => void, ms = 0, ...a: any[]) => {
    if (ms === 500) return 0 // the page's own `resume` after a load: the test calls it
    if (ms < 1_000) return realTimeout(fn, ms, ...a)
    if (ms !== 10_000) pauses.push(ms)
    const timer = realTimeout(fn, ms / 50, ...a)
    timers.push(timer)
    return timer
  })
})
afterAll(() => {
  for (const [on, name, was] of replaced.reverse()) {
    if (was) Object.defineProperty(on, name, was)
    else delete (on as any)[name]
  }
  storage.restore()
})

/** A document of its own. */
async function newDocument() {
  const window = new EventTarget()
  const had = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true })
  try {
    status.value = 'disconnected'
    const module = await import(`../../../ui-shared/src/composables/useFiscalBridge.ts?document=${++documents}`)
    return { bridge: module.useFiscalBridge(), reload: module.bridgeForReload, goes: () => { window.dispatchEvent(new Event('pagehide')) } }
  } finally {
    if (had) Object.defineProperty(globalThis, 'window', had)
    else delete (globalThis as any).window
  }
}
/** The page goes and the next one of the tab comes; the browser has closed the port, or `busy`: not yet. */
async function load(how: { busy?: boolean; crashed?: boolean } = {}) {
  if (!how.crashed) page.goes()
  timers.forEach(t => clearTimeout(t))
  timers = []
  port = Object.assign(new Port(), { busy: !!how.busy })
  page = await newDocument()
  ;[asked, pauses, tries, sockets] = [[], [], 0, []]
}
const resume = () => page.bridge.resume('org') as Promise<boolean>
const until = async (done: () => boolean) => { for (let i = 0; i < 1000 && !done(); i++) await Bun.sleep(2); expect(done()).toBe(true) }
const later = () => Bun.sleep(300)
const now = () => ({ status: status.value, code: page.bridge.errorCode.value })

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  port = new Port()
  page = await newDocument()
  answers = [OK]
  await page.bridge.requestPort()
  expect(await page.bridge.connect('org', 'DT1', 'wh')).toBe(true)
})
afterEach(async () => { port.busy = false; await page.bridge.disconnect() })

describe('a server that is not reached, or does not answer, after a load (FR-20.129)', () => {
  it('is tried again on the open port, by the pauses of a page that stays, until it answers', async () => {
    await load()
    answers = [AWAY]
    const back = resume()
    await until(() => tries === 8)
    expect({ ...now(), pauses: pauses.slice(0, 7) }).toEqual({ status: 'reconnecting', code: '', pauses: [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000] })
    answers = [OK]
    expect(await back).toBe(true)
    expect({ opens: port.opens, ...now() }).toEqual({ opens: 1, status: 'connected', code: '' })
  })

  it('never says that the printer is in error meanwhile', async () => {
    await load()
    answers = [AWAY, SILENT, OK]
    const { Vue } = await import('../helpers/vue-harness')
    const seen: string[] = []
    const stop = Vue.watch(() => status.value, s => seen.push(s), { flush: 'sync' })
    expect(await resume()).toBe(true)
    stop()
    expect(seen).toEqual(['connecting', 'reconnecting', 'connected'])
  })

  it('a registration without an answer: again', async () => {
    await load()
    answers = [SILENT, OK]
    expect(await resume()).toBe(true)
    expect(asked).toEqual(['DT1', 'DT1'])
  })

  for (const code of ['registration_failed', 'session_check_unavailable', 'role_check_unavailable', 'org_home_elsewhere']) {
    it(`a refusal that only says "try again" (${code}): again`, async () => {
      await load()
      answers = [said(code), OK]
      expect(await resume()).toBe(true)
      expect(tries).toBe(2)
    })
  }

  for (const [code, left] of [['bridge_in_use', 'disconnected'], ['unauthenticated', 'disconnected'], ['forbidden', 'disconnected'], ['device_not_found', 'error'], ['bridged_by_desktop', 'error'], ['org_mismatch', 'error']] as const) {
    it(`a refusal with a reason (${code}) ends it, at once and after a server that was away`, async () => {
      await load()
      answers = [said(code)]
      expect(await resume()).toBe(false)
      expect({ tries, status: status.value }).toEqual({ tries: 1, status: left })
      await load()
      answers = [AWAY, said(code)]
      expect(await resume()).toBe(false)
      await later()
      expect({ tries, status: status.value }).toEqual({ tries: 2, status: left })
    })
  }

  it('its own connection from just before, after a server that was away: three times more, and then it is told', async () => {
    await load()
    answers = [AWAY, said('bridge_in_use', true)]
    expect(await resume()).toBe(false)
    await later()
    expect({ tries, told: page.bridge.notResumed.value, ...now() }).toEqual({ tries: 5, told: true, status: 'disconnected', code: 'bridge_in_use' })
  })

  it('a disconnect ends it, also while a registration waits for its answer, and nothing speaks over it later', async () => {
    for (const answer of [AWAY, SILENT]) {
      await load()
      answers = [answer]
      const back = resume()
      await until(() => tries === 1)
      await page.bridge.disconnect()
      expect(await back).toBe(false)
      await later()
      expect({ tries, open: port.isOpen, ...now() }).toEqual({ tries: 1, open: false, status: 'disconnected', code: '' })
      await page.bridge.requestPort()
      answers = [OK]
      await page.bridge.connect('org', 'DT1', 'wh')
    }
  })

  it('a press while its first socket is slow: that one, open at last, registers nothing on the newer, which goes on carrying commands', async () => {
    answers = [LATE, OK]
    await load()
    const byItself = resume()
    await until(() => tries === 1)
    expect(await page.bridge.connect('org', 'DT1', 'wh')).toBe(true)
    expect(await byItself).toBe(false)
    await later()
    expect(asked).toEqual(['DT1'])
    expect(now().status).toBe('connected')
    // A command is answered: the page says that it reloads, which needs no printer behind the port.
    page.reload.shut()
    sockets[1]!.onmessage({ data: JSON.stringify({ type: 'fiscal:command', commandId: 'c1', frame: '' }) })
    expect(sockets[1]!.sent.at(-1)).toMatchObject({ commandId: 'c1', error: 'page_reloading' })
    page.reload.openAgain()
  })
  it('the port picked anew for another device: that one alone goes on', async () => {
    await load()
    answers = [SILENT]
    const back = resume()
    await until(() => tries === 1)
    answers = [OK]
    expect(await page.bridge.requestPort()).toBe(true)
    expect(await page.bridge.connect('org', 'DT2', 'wh')).toBe(true)
    expect(await back).toBe(false)
    await later()
    expect({ asked, twice: port.twice, ...now() }).toEqual({ asked: ['DT1', 'DT2'], twice: 0, status: 'connected', code: '' })
  })

  it('the printer unplugged meanwhile: its error stays, and nothing more is tried', async () => {
    await load()
    answers = [AWAY]
    const back = resume()
    await until(() => tries === 2)
    port.dispatchEvent(new Event('disconnect'))
    expect(await back).toBe(false)
    const had = tries
    await later()
    expect({ more: tries - had, status: status.value }).toEqual({ more: 0, status: 'error' })
  })
})

describe('a port the browser has not let go yet, after a load (FR-20.129)', () => {
  it('is tried again until it is free, and opened once; meanwhile a person can press, and the page is not loaded over it', async () => {
    await load({ busy: true })
    const back = resume()
    await until(() => port.opens === 4)
    expect({ ...now(), holds: await page.reload.holds() }).toEqual({ status: 'disconnected', code: 'port_in_use', holds: 'unsure' })
    port.busy = false
    expect(await back).toBe(true)
    expect({ twice: port.twice, ...now() }).toEqual({ twice: 0, status: 'connected', code: '' })
  })

  it('loaded again while it waits: the page after it waits too', async () => {
    await load({ busy: true })
    void resume()
    await until(() => port.opens === 2)
    await load({ busy: true })
    const back = resume()
    await until(() => port.opens === 2)
    port.busy = false
    expect(await back).toBe(true)
  })

  it('a page whose tab did not have the port tries once: another tab has it, and would lose it at its next load', async () => {
    await load({ busy: true, crashed: true }) // no word of a page before it: a new tab, or one duplicated
    expect(await resume()).toBe(false)
    expect(pauses).toEqual([]) // nor does it wait, or a load in that second would leave the word that it had the port
    await later()
    expect({ opens: port.opens, holds: await page.reload.holds(), ...now() }).toEqual({ opens: 1, holds: 'none', status: 'disconnected', code: 'port_in_use' })
  })

  it('the word is read once: a load later it says nothing', async () => {
    await load()
    answers = [AWAY] // so the entry stays as the page before left it
    void resume()
    await until(() => tries === 1)
    await load({ busy: true, crashed: true }) // the tab duplicated just then
    expect(await resume()).toBe(false)
    expect(port.opens).toBe(1)
  })

  it('another tab connects while it waits: it stops, and does not take the port when that tab lets go', async () => {
    await load({ busy: true })
    const back = resume()
    await until(() => port.opens === 2)
    localStorage.setItem('lgr_bridge_last', JSON.stringify({ ...JSON.parse(localStorage.getItem('lgr_bridge_last')!), at: Date.now() + 5 }))
    port.busy = false
    expect(await back).toBe(false)
    expect({ open: port.isOpen, status: status.value }).toEqual({ open: false, status: 'disconnected' })
  })

  it('a tab opened again after another one took the printer over: it tries once', async () => {
    page.goes()
    localStorage.setItem('lgr_bridge_last', JSON.stringify({ ...JSON.parse(localStorage.getItem('lgr_bridge_last')!), at: Date.now() + 5 }))
    await load({ busy: true, crashed: true })
    expect(await resume()).toBe(false)
    expect(port.opens).toBe(1)
  })

  it('a press while its open is on its way: the port is opened by one of them at a time, and the press has it', async () => {
    await load()
    port.slow = 30
    const back = resume()
    await until(() => port.underWay === 1)
    expect(await page.bridge.requestPort()).toBe(true)
    expect(await page.bridge.connect('org', 'DT2', 'wh')).toBe(true)
    expect(await back).toBe(false)
    expect({ twice: port.twice, asked, open: port.isOpen, ...now() }).toEqual({ twice: 0, asked: ['DT2'], open: true, status: 'connected', code: '' })
  })

  it('a disconnect while its open is on its way closes the port', async () => {
    await load()
    port.slow = 30
    const back = resume()
    await until(() => port.underWay === 1)
    await page.bridge.disconnect()
    expect(await back).toBe(false)
    expect({ open: port.isOpen, tries, ...now() }).toEqual({ open: false, tries: 0, status: 'disconnected', code: '' })
  })
})
