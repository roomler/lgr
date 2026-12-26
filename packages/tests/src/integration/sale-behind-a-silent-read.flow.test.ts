import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { FiscalDevice, Invoice, POSSession, StockMovement } from 'db/models'
import { unregisterPrinter } from 'fiscal/fiscal-device.service'
import { setLongSilenceForTests } from 'fiscal/hub-read'
import { handleMessage } from '../../../api/src/websocket/fiscal-bridge'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { closeWires, wire, type Man } from '../helpers/bridge-wire'
import { forgetDevices, tillApp, tillWorld } from '../helpers/till-world'

/**
 * FR-20.128 (B57): a sale that waited behind the hub's own unanswered read takes that silence for its own. What it writes is
 * what a sale whose own status goes unanswered writes, field for field, and a sale with no bridge at all still writes nothing.
 */
let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() as unknown as Elysia }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  setLongSilenceForTests(null)
  await closeWires()
  forgetDevices()
  await clearCollections()
}, 30_000)

/** A sale on a device that is silent, behind the hub's read of it (`behind`) or with no read before it, and all it wrote. */
async function silentSale(manufacturer: Man, behind: boolean) {
  setLongSilenceForTests(100)
  const w = await tillWorld(app, { manufacturer })
  unregisterPrinter(w.deviceId)
  if (behind) await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { statusAnsweredAt: new Date(1) } }).exec()
  const ws = wire(manufacturer, async () => { await Bun.sleep(400); return false })
  await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: 'ED123456', token: w.token, instanceId: 'tab' })
  for (const end = Date.now() + 5_000; behind && !ws.commands.length && Date.now() < end;) await Bun.sleep(5)
  expect(ws.commands.length).toBe(behind ? 1 : 0)
  const answer = await w.sell(1)
  const asked = ws.commands.filter((c: any) => !c.probe).length
  const sale: any = await Invoice.findOne({ orgId: w.org._id, type: 'cash_sale' }).lean().exec()
  const session: any = await POSSession.findById(w.sessionId).lean().exec()
  // Ids and moments are each run's own, and the УНП's count and the numbers start at one in both.
  const ids = (_k: string, v: unknown) => (typeof v === 'string' && (/^[0-9a-f]{24}$/.test(v) || /^\d{4}-\d\d-\d\dT/.test(v)) ? '*' : v)
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v), ids)
  return {
    asked, sale,
    wrote: plain({
      status: answer.status, sales: await Invoice.countDocuments({ orgId: w.org._id }), sale, session,
      stock: await w.stock(), movements: await StockMovement.countDocuments({ orgId: w.org._id }), device: ((await FiscalDevice.findById(w.deviceId).lean().exec()) as any).status,
    }),
  }
}

describe('a sale behind the hub\'s unanswered read', () => {
  for (const manufacturer of ['tremol', 'datecs', 'daisy'] as Man[]) {
    it(`${manufacturer}: it writes what a sale whose own status goes unanswered writes, and no command of it goes out`, async () => {
      const own = await silentSale(manufacturer, false)
      await closeWires()
      const behind = await silentSale(manufacturer, true)
      expect([own.asked, behind.asked]).toEqual([1, 0])
      expect(behind.wrote).toEqual(own.wrote)
      // The sale stands, numbered and with its УНП, never sent: what prints its receipt later (#1553) finds it.
      expect(behind.sale).toMatchObject({ status: 'paid', register: { fiscal: { state: 'failed' } } })
      expect([behind.sale.register.fiscal.attemptedAt, !!behind.sale.register.unp, behind.wrote.movements]).toEqual([undefined, true, 1])
    }, 30_000)
  }

  it('with no bridge at all it is refused at the door, as ever, and nothing is written', async () => {
    const w = await tillWorld(app, { manufacturer: 'tremol' })
    unregisterPrinter(w.deviceId)
    const answer = await w.sell(1)
    expect([answer.status, answer.json.code, await Invoice.countDocuments({ orgId: w.org._id })]).toEqual([409, 'fiscal_device_not_connected', 0])
  })
})
