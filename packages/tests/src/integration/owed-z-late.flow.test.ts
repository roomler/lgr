import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { POSSession } from 'db/models'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { printOwedZ } from 'api/src/invoicing/lib/owed-z'
import { createTestFiscalDevice, createTestOrg, createTestPOSSession, createTestUser, createTestWarehouse } from '../helpers/factories'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'

/**
 * FR-20.127 (B52): what an API that is gone still writes of an owed Z it tried to print lands on that try only. The one
 * after it, of the API that serves now, keeps what it recorded: by it the next look tells whether it printed.
 */
let deviceId = ''
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { unregisterPrinter(deviceId); await clearCollections() }, 30_000)

/** The other process's try, begun after this one's. */
const NEWER = { attemptedAt: new Date('2030-01-01T10:00:00Z'), counterBefore: 77, registersBefore: 40 }
const otherTries = () => POSSession.updateMany({ fiscalStatus: 'owed' }, { $set: Object.fromEntries(Object.entries(NEWER).map(([k, v]) => [`zOwed.${k}`, v])) }).exec()

async function owes(printer: Record<string, unknown>) {
  const org = await createTestOrg()
  const wh = await createTestWarehouse(org._id)
  const device = await createTestFiscalDevice(org._id, wh._id, { deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser' } as any)
  deviceId = String(device._id)
  const user = await createTestUser(org._id)
  const s = await createTestPOSSession(org._id, wh._id, user._id, {
    status: 'closed', closedAt: new Date(), fiscalStatus: 'owed', zOwed: { state: 'owed', deviceId: device._id, deviceNumber: 'ED123456', since: new Date() },
  } as any)
  registerPrinter(deviceId, { getLastReceiptNumber: async () => 12, readServiceCash: async () => ({ cash: 25, serviceIn: 0, serviceOut: 0 }), ...printer } as any)
  return async () => (await POSSession.findById(s._id).lean().exec() as any).zOwed
}
const refused = () => new Error('Failed to send fiscal command: socket closed')

describe('an owed Z\'s try that ends after a newer one began (FR-20.127)', () => {
  it('"it did not print" takes nothing of the newer one\'s record', async () => {
    const owed = await owes({ printDailyZReport: async () => { await otherTries(); throw refused() } })
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { code: 'z_owed', reason: 'failed' } })
    const now = await owed()
    expect(now).toMatchObject({ state: 'owed', ...NEWER })
    expect(now.error).toBeUndefined()
  })

  it('nor does "it may have printed": the newer one is not left for a manager', async () => {
    const owed = await owes({ getLastReceiptNumber: undefined, readServiceCash: undefined, printDailyZReport: async () => { await otherTries(); throw new Error('No answer') } })
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { code: 'z_owed', reason: 'unknown' } })
    const now = await owed()
    expect(now).toMatchObject({ state: 'owed', ...NEWER })
    expect(now.error).toBeUndefined()
  })

  it('and a try whose record finds a newer one prints nothing', async () => {
    let printed = 0
    const owed = await owes({
      // The last read before the record.
      readServiceCash: async () => { await otherTries(); return { cash: 25, serviceIn: 0, serviceOut: 0 } },
      printDailyZReport: async () => { printed++; return { reportNumber: '5' } },
    })
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { code: 'z_owed', reason: 'failed' } })
    expect({ printed, now: await owed() }).toMatchObject({ printed: 0, now: { state: 'owed', ...NEWER } })
  })

  it('and leaves no record of its own on another session of the device that owes too', async () => {
    let first: unknown
    const owed = await owes({
      readServiceCash: async () => { await POSSession.updateOne({ _id: first }, { $set: { 'zOwed.attemptedAt': NEWER.attemptedAt } }).exec(); return { cash: 25, serviceIn: 0, serviceOut: 0 } },
      printDailyZReport: async () => ({ reportNumber: '5' }),
    })
    const s = await POSSession.findOne({ 'zOwed.deviceId': deviceId }).lean().exec() as any
    first = s._id
    const other = await createTestPOSSession(s.orgId, s.warehouseId, s.cashierId, {
      status: 'closed', closedAt: new Date(), fiscalStatus: 'owed', zOwed: { state: 'owed', deviceId: s.zOwed.deviceId, deviceNumber: 'ED123456', since: new Date() },
    } as any)
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false })
    const left = (await POSSession.findById(other._id).lean().exec() as any).zOwed
    expect([left.state, left.attemptedAt, left.counterBefore]).toEqual(['owed', undefined, undefined])
    expect((await owed()).attemptedAt).toEqual(NEWER.attemptedAt)
  })

  it('its own record goes as before, and the next try prints', async () => {
    let answers: () => Promise<unknown> = async () => { throw refused() }
    const owed = await owes({ printDailyZReport: () => answers() })
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { code: 'z_owed', reason: 'failed' } })
    const now = await owed()
    expect(now.error).toBe('Failed to send fiscal command: socket closed')
    expect(now.attemptedAt).toBeUndefined()
    answers = async () => ({ reportNumber: '5' })
    expect(await printOwedZ(deviceId)).toEqual({ printed: true })
    expect((await owed()).state).toBe('printed')
  })
})
