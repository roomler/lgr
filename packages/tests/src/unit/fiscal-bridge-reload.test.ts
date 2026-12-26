/**
 * FR-20.129 (#1293): the page's own bridge (`useFiscalBridge.ts`), when its sale page is about to reload: from the hub's yes
 * it hands the printer no new command and answers that it reloads, says while one is still on its way, makes no new link, and
 * carries again once it is open. The port and the socket are stand-ins; the bridge is the page's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { memoryStorage } from '../helpers/vue-harness'

/** A printer that answers a frame when the test lets it. */
class Port extends EventTarget {
  readable: ReadableStream | null = null
  writable: WritableStream | null = null
  written = 0
  private wire: ReadableStreamDefaultController<Uint8Array> | null = null
  constructor(private info: object = {}) { super() }
  async open() {
    this.readable = new ReadableStream({ start: (c) => { this.wire = c } })
    this.writable = new WritableStream({ write: () => { this.written++ } })
  }
  answer() { this.wire!.enqueue(new Uint8Array([0x03])) }
  async close() {}
  async setSignals() {}
  getInfo() { return this.info }
}

let sockets: Hub[] = []
class Hub {
  onopen: any; onmessage: any; onclose: any; onerror: any
  sent: any[] = []
  constructor() { sockets.push(this); queueMicrotask(() => this.onopen?.()) }
  send(raw: string) {
    const m = JSON.parse(raw)
    this.sent.push(m)
    if (m.type === 'fiscal:bridge:register') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'fiscal:bridge:registered', manufacturer: 'datecs' }) }))
  }
  command(commandId: string) { this.onmessage({ data: JSON.stringify({ type: 'fiscal:command', commandId, frame: btoa('x') }) }) }
  answers() { return this.sent.filter(m => m.type !== 'fiscal:bridge:register') }
  close() {}
}

const replaced: Array<[object, string, PropertyDescriptor | undefined]> = []
function replace(on: object, name: string, value: unknown) {
  replaced.push([on, name, Object.getOwnPropertyDescriptor(on, name)])
  Object.defineProperty(on, name, { value, configurable: true, writable: true })
}
let port: Port
let granted: Port[]
let bridge: any
let reload: typeof import('../../../ui-shared/src/composables/useFiscalBridge').bridgeForReload
let storage: { restore: () => void }

beforeAll(async () => {
  storage = memoryStorage()
  replace(navigator, 'serial', Object.assign(new EventTarget(), { requestPort: async () => port, getPorts: async () => granted }))
  replace(globalThis, 'WebSocket', Hub)
  replace(globalThis, 'location', { protocol: 'http:', host: 'till.test' })
  const module = await import('../../../ui-shared/src/composables/useFiscalBridge')
  bridge = module.useFiscalBridge()
  reload = module.bridgeForReload
})
afterAll(() => {
  for (const [on, name, was] of replaced.reverse()) {
    if (was) Object.defineProperty(on, name, was)
    else delete (on as any)[name]
  }
  storage.restore()
})
beforeEach(async () => {
  sockets = []
  port = new Port()
  granted = [port]
  await bridge.requestPort()
  expect(await bridge.connect('org', 'DT1', 'wh')).toBe(true)
})
afterEach(async () => { reload.openAgain(); await bridge.disconnect() })

const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(2); expect(done()).toBe(true) }

describe('the bridge of a page that reloads (FR-20.129)', () => {
  it('shut: a new command is answered at once that the page reloads, and nothing reaches the printer', async () => {
    reload.shut()
    sockets[0].command('c1')
    await Bun.sleep(20)
    expect(sockets[0].answers()).toEqual([{ type: 'fiscal:response:error', commandId: 'c1', error: 'page_reloading' }])
    expect({ written: port.written, carrying: reload.carrying() }).toEqual({ written: 0, carrying: false })
  })

  it('a command on its way, and one that waits behind it, are carried to their end', async () => {
    sockets[0].command('c1')
    sockets[0].command('c2')
    await until(() => port.written === 1)
    reload.shut()
    expect(reload.carrying()).toBe(true)
    port.answer()
    await until(() => port.written === 2)
    expect(reload.carrying()).toBe(true)
    port.answer()
    await until(() => !reload.carrying())
    expect(sockets[0].answers().map(a => [a.commandId, a.type])).toEqual([['c1', 'fiscal:response'], ['c2', 'fiscal:response']])
  })

  it('open again: it carries', async () => {
    reload.shut()
    reload.openAgain()
    sockets[0].command('c1')
    await until(() => port.written === 1)
    port.answer()
    await until(() => !reload.carrying())
    expect(sockets[0].answers()[0]).toMatchObject({ type: 'fiscal:response', commandId: 'c1' })
  })

  it('shut, and the link drops: no new registration, which would end the hub\'s refusal; open again, it comes back at once', async () => {
    const link = reload.link()
    expect(link).toBe(sockets[0])
    reload.shut()
    sockets[0].onclose({ code: 1012 })
    await Bun.sleep(30)
    expect({ sockets: sockets.length, link: reload.link() }).toEqual({ sockets: 1, link: null })
    reload.openAgain()
    await until(() => bridge.status.value === 'connected')
    expect(sockets).toHaveLength(2)
    expect(reload.link()).not.toBe(link)
  })
})

describe('whether a page load would bring the printer back (FR-20.129)', () => {
  it('one port, remembered: held', async () => {
    expect(await reload.holds()).toBe('held')
  })

  it('two ports that nothing tells apart: only the picker would open it again, so unsure', async () => {
    granted = [port, new Port()]
    expect(await reload.holds()).toBe('unsure')
  })

  it('nothing remembered: unsure', async () => {
    localStorage.removeItem('lgr_bridge_last')
    expect(await reload.holds()).toBe('unsure')
  })

  it('the link away, or the printer in error: unsure. No port at all: none', async () => {
    reload.shut()
    sockets[0].onclose({ code: 1006 })
    expect(await reload.holds()).toBe('unsure')
    port.dispatchEvent(new Event('disconnect'))
    expect(await reload.holds()).toBe('unsure')
    await Bun.sleep(120)
    await bridge.disconnect()
    expect(await reload.holds()).toBe('none')
  })
})
