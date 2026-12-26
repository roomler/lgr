import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import type { Elysia } from 'elysia'
import { AUTO_CLOSE_TURN_WAIT_MS, autoCloseTick } from 'api/src/invoicing/lib/session-auto-close'
import { RECONNECT_DELAY_MS } from 'api/src/invoicing/lib/owed-z'
import { fiscalDeviceController } from 'api/src/controllers/fiscal-device.controller'
import { Org, POSSession } from 'db/models'
import { forgetClockVerification } from 'fiscal/clock'
import { deviceTurn } from 'fiscal/device-turn'
import { getPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { fiscalInFlight } from 'fiscal/in-flight'
import { runTimeSyncCycle } from 'fiscal/time-sync.service'
import type { IFiscalPrinter } from 'fiscal/types'
import { handleMessage } from '../../../api/src/websocket/fiscal-bridge'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { closeWires, wire, type Command, type Man } from '../helpers/bridge-wire'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * FR-20.128 (B57), the contract's rule 10: a till is sent back to the version before for commands WITHOUT `probe: true` that
 * its printer left unanswered. So each command that the hub sends by itself carries the mark, whatever it is, and none that a
 * person's press sends does, for every driver. Rule 14: one of a document carries `prints: true` beside it, and is the till's use.
 */
const Z: Record<Man, number> = { eltrade: 0x45, tremol: 0x7C, datecs: 0x45 + 0x20, daisy: 0x45 + 0x20 }
const CLOCK: Record<Man, number[]> = { eltrade: [0x3E, 0x3D], tremol: [0x68, 0x48], datecs: [0x5E, 0x5D], daisy: [0x5E, 0x5D] }

/** A storno as the till prints it: the lines of the sale, given back in cash. */
const STORNO = (p: IFiscalPrinter) => p.printStornoReceipt('0001', 'Op', 'ED123456-0001-0000002', '1', new Date(), 'ED123456-0001-0000001', 'customer_return',
  [{ name: 'Bolt', quantity: 1, price: 12, vatGroup: 'Б', taxRate: 20 }], { type: 'cash', amount: 12 })

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp().use(fiscalDeviceController) as unknown as Elysia }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  await closeWires()
  forgetDevices()
  forgetClockVerification()
  await clearCollections()
}, 30_000)

const until = async (is: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; !is() && Date.now() < end;) await Bun.sleep(5)
  return !!is()
}

/** A shop with an open session, its device held through a real bridge, whose own read after the registration is over. */
async function bridged(manufacturer: Man, before?: (w: TillWorld) => Promise<unknown>) {
  const w = await tillWorld(app, { manufacturer })
  unregisterPrinter(w.deviceId)
  await before?.(w)
  const ws = wire(manufacturer)
  await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: 'ED123456', token: w.token, instanceId: 'tab' })
  expect(ws.sent.some((m: any) => m.type === 'fiscal:bridge:registered')).toBe(true)
  const quiet = async () => {
    for (let still = 0; still < 10; still++) { await Bun.sleep(10); if (fiscalInFlight()) still = 0 }
    return (ws.commands as Command[]).splice(0)
  }
  return { w, ws, quiet, device: `/fiscal/device/${w.deviceId}` }
}
const owes = (w: TillWorld) => POSSession.updateOne({ _id: w.sessionId }, {
  $set: { status: 'closed', closedAt: new Date(), fiscalStatus: 'owed', zOwed: { state: 'owed', deviceId: w.deviceId, deviceNumber: 'ED123456', since: new Date() } },
}).exec()
/** The marks that these commands carry, each kind once: `probe`, `probe prints`, or none (rule 14). */
const marks = (commands: Command[]) => [...new Set(commands.map(c => [c.probe && 'probe', c.prints && 'prints'].filter(Boolean).join(' ') || 'none'))]

for (const manufacturer of ['eltrade', 'tremol', 'datecs', 'daisy'] as Man[]) {
  describe(manufacturer, () => {
    it('the clocks\' cycle, and the memory\'s number with it: each command is a bare probe', async () => {
      const { ws, quiet } = await bridged(manufacturer)
      ws.sim.clock = new Date(Date.now() - 60_000) // off, and near enough to be set
      await quiet()
      const net = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(`ts=${(Date.now() / 1000).toFixed(3)}\n`)) as any)
      try { await runTimeSyncCycle() } finally { net.mockRestore() }
      const sent = await quiet()
      expect(sent.map(c => c.cmd)).toEqual(expect.arrayContaining(CLOCK[manufacturer]))
      if (manufacturer === 'eltrade') expect(sent.length).toBeGreaterThan(2)
      expect(marks(sent)).toEqual(['probe'])
    }, 30_000)

    it('an owed Z that prints as the device is back: each command says that it prints', async () => {
      const { ws, quiet } = await bridged(manufacturer, owes)
      expect(await until(() => ws.commands.some((c: Command) => c.cmd === Z[manufacturer]), RECONNECT_DELAY_MS + 8_000)).toBe(true)
      const sent = await quiet()
      // The read after the registration first, which only an Eltrade not known to answer is asked, and which is no document's.
      const read = manufacturer === 'eltrade' ? 5 : 0
      expect([marks(sent.slice(0, read)), marks(sent.slice(read))]).toEqual([read ? ['probe'] : [], ['probe prints']])
    }, 30_000)

    it('a forgotten session closed at night, its Z with it: each command says that it prints', async () => {
      const { w, quiet } = await bridged(manufacturer)
      await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.autoClose': { enabled: true, time: '21:00' }, 'settings.timezone': 'Europe/Sofia' } }).exec()
      await POSSession.updateOne({ _id: w.sessionId }, { $set: { openedAt: new Date('2026-12-10T08:00:00Z') } }).exec()
      await quiet()
      await autoCloseTick(new Date('2026-12-10T19:30:00Z'))
      const sent = await quiet()
      expect(sent.map(c => c.cmd)).toContain(Z[manufacturer])
      expect(marks(sent)).toEqual(['probe prints'])
    }, AUTO_CLOSE_TURN_WAIT_MS + 30_000)

    it('what a person presses carries no mark: a sale, a storno, the reports, the clock, the page\'s own check', async () => {
      const { w, quiet, device } = await bridged(manufacturer)
      await quiet()
      const said: Record<string, number> = {}
      const press = async (name: string, run: () => Promise<unknown>) => {
        await run()
        const sent = await quiet()
        said[name] = sent.length
        expect({ name, marks: marks(sent) }).toEqual({ name, marks: sent.length ? ['none'] : [] })
      }
      await press('status', () => w.call('GET', `${device}/status`))
      await press('sale', () => w.sell(1))
      await press('storno', () => deviceTurn(w.deviceId, () => STORNO(getPrinter(w.deviceId))).catch(() => null))
      await press('clock', () => w.call('POST', `${device}/sync-time`, { confirm: true }))
      await press('x', () => w.call('POST', `${device}/x-report`))
      await press('z', () => w.call('POST', `${device}/z-report`, { confirmed: true }))
      // A Datecs and a Daisy print no X here: the driver refuses before it asks.
      expect(Object.keys(said).filter(name => !said[name])).toEqual(manufacturer === 'datecs' || manufacturer === 'daisy' ? ['x'] : [])
    }, 60_000)

    it('nor does the owed Z that goes first in a person\'s turn', async () => {
      const { w, quiet } = await bridged(manufacturer)
      await quiet()
      await owes(w)
      await deviceTurn(w.deviceId, async () => {}).catch(() => null)
      const sent = await quiet()
      expect(sent.map(c => c.cmd)).toContain(Z[manufacturer])
      expect(marks(sent)).toEqual(['none'])
    }, 30_000)
  })
}
