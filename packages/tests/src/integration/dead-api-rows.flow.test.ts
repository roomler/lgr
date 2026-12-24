import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { config } from 'config'
import { FiscalPresence } from 'db/models'
import { setFiscalForwarding } from 'fiscal/fiscal-route'
import { getFiscalContext, settleDevice } from '../../../api/src/invoicing/lib/cash-register-till'
import { deviceHeldNow } from '../../../api/src/invoicing/lib/session-close'
import { receiptOpenOn } from '../../../api/src/lib/till-receipts'
import { yesParts } from '../../../api/src/lib/till-turn'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestFiscalDevice, createTestOrg, createTestWarehouse } from '../helpers/factories'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'

/**
 * FR-20.127 (B52): on a master a live presence row of another process is one of an API that was ended hard: it had a port
 * of its own, so its address tells nothing (`fiscal-presence.service.ts#isOurs`). Each reader of such a row, with the row
 * there and no bridge back yet. The way a sale goes: `bridge-hold.flow.test.ts`.
 */
const role = config.node.role
const asked: string[] = []

beforeAll(async () => {
  await setupTestDB()
  setFiscalForwarding({
    isHop: () => false, clientIp: () => null, self: () => 'http://127.0.0.1:4102',
    forward: async addr => { asked.push(addr); return new Response('no such page', { status: 501 }) },
  } as any)
}, 60_000)
afterAll(async () => { setFiscalForwarding(null); await teardownTestDB() }, 60_000)
afterEach(async () => {
  ;(config.node as { role: string }).role = role
  asked.splice(0)
  await clearCollections()
}, 30_000)

async function deviceOfAnApiThatIsGone() {
  const org = await createTestOrg()
  const wh = await createTestWarehouse(org._id)
  const d: any = await createTestFiscalDevice(org._id, wh._id, { deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
  await FiscalPresence.create({
    orgId: org._id, deviceNumber: d.deviceNumber, deviceId: d._id, kind: 'user', label: 'till', podId: 'shop#4711', podAddr: 'http://127.0.0.1:4101',
    connId: 'c1', connectedAt: new Date(), heartbeatAt: new Date(),
  } as any)
  // The rows were written by the org's home; what reads them from here on is a master.
  ;(config.node as { role: string }).role = 'master'
  return { orgId: String(org._id), id: String(d._id), warehouseId: String(wh._id) }
}

describe('on a master, the row of an API that is gone (FR-20.127)', () => {
  it('nobody else holds the device, no receipt is open on it, and its part of a yes is given here: that API is never asked', async () => {
    const { orgId, id } = await deviceOfAnApiThatIsGone()
    expect(await deviceHeldNow(orgId, { id, deviceNumber: 'ED123456' })).toBeNull()
    expect(await receiptOpenOn(orgId, id)).toBe(false)
    expect(await yesParts.give(orgId, [id], 'a-turn', () => 3_000)).toEqual({ ok: true, given: [id] })
    await yesParts.takeBack(orgId, [id], 'a-turn')
    expect(asked).toEqual([])
  })

  it('a person\'s word on a document of it waits for the device, not for another server', async () => {
    const { orgId } = await deviceOfAnApiThatIsGone()
    const said: any = await captureRejection(settleDevice(orgId, { id: 'u' } as any, { register: { isFiscal: true, fiscalDeviceNumber: 'ED123456' } }))
    expect(said).toMatchObject({ body: { code: 'receipt_device_away' } })
  })

  // ⚠ "Ours" there would read as "no device": the sale would be finished without its receipt.
  it('a sale is refused while the row lives, never finished without its receipt', async () => {
    const { orgId, warehouseId } = await deviceOfAnApiThatIsGone()
    expect(await captureRejection(getFiscalContext(orgId, warehouseId))).toMatchObject({ code: 'fiscal_held_elsewhere' })
  })
})
