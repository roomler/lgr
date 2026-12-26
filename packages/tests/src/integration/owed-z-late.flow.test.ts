import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { POSSession } from 'db/models'
import { assertNotStoodStill, deviceTurn } from 'fiscal/device-turn'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { owedZDoor, printOwedZ, settleAsOpener } from 'api/src/invoicing/lib/owed-z'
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
    expect([now.attemptedAt, now.attemptId]).toEqual([undefined, undefined])
    answers = async () => ({ reportNumber: '5' })
    expect(await printOwedZ(deviceId)).toEqual({ printed: true })
    expect((await owed()).state).toBe('printed')
  })
})

/** A device whose reads are asked for one by one: `on[n]` runs before the n-th read of its registers answers. */
function device(o: { registers?: () => number | undefined; on?: Record<number, () => Promise<unknown>>; z?: () => Promise<unknown> } = {}) {
  const d = { registers: 25, counter: 12, reads: 0, printed: 0 }
  return Object.assign(d, {
    printer: {
      getLastReceiptNumber: async () => d.counter,
      readServiceCash: async () => { await o.on?.[++d.reads]?.(); return { cash: d.registers, serviceIn: 0, serviceOut: 0 } },
      printDailyZReport: async () => { d.printed++; return o.z ? o.z() : { reportNumber: '778' } },
    },
    /** The other process's Z, on the same device. */
    othersZ: () => { d.registers = 0; d.counter++ },
  })
}
const theOne = async () => await POSSession.findOne({ 'zOwed.deviceId': deviceId }).lean().exec() as any
/** Another session that owes on the same device. */
async function owesToo() {
  const s = await theOne()
  return createTestPOSSession(s.orgId, s.warehouseId, s.cashierId, {
    status: 'closed', closedAt: new Date(), fiscalStatus: 'owed', zOwed: { state: 'owed', deviceId: s.zOwed.deviceId, deviceNumber: 'ED123456', since: new Date() },
  } as any)
}
const onRecord = (set: Record<string, unknown>) => POSSession.updateOne({ 'zOwed.deviceId': deviceId }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`zOwed.${k}`, v])) }).exec()

describe('a try that finds nothing owed any more by the time it begins (FR-20.127)', () => {
  it('a manager\'s "printed by hand" while the device\'s return reads it: nothing prints, no error, and the turn\'s own work goes on', async () => {
    let door: unknown
    const byHand = async () => { const s = await theOne(); door = await owedZDoor(String(s.orgId), String(s._id), true, { userId: String(s.cashierId) }) }
    const d = device({ on: { 1: byHand } })
    const owed = await owes(d.printer)
    let sold = 0
    await deviceTurn(deviceId, async () => { sold++ })
    expect({ door, sold, printed: d.printed }).toEqual({ door: { ok: true }, sold: 1, printed: 0 })
    expect(await owed()).toMatchObject({ state: 'settled' })
    expect((await theOne()).zReportNumber).toBeUndefined()
  })

  it('another process\'s try that finished meanwhile: the manager who pressed is told that it is settled', async () => {
    const d = device({ on: { 1: async () => { d.othersZ(); await POSSession.updateOne({ 'zOwed.deviceId': deviceId }, { $set: { fiscalStatus: 'closed', zReportNumber: '777', 'zOwed.state': 'printed', 'zOwed.attemptedAt': NEWER.attemptedAt } }).exec() } } })
    await owes(d.printer)
    const s = await theOne()
    expect(await owedZDoor(String(s.orgId), String(s._id), undefined, { userId: String(s.cashierId) })).toEqual({ ok: true, found: true })
    expect({ printed: d.printed, number: (await theOne()).zReportNumber }).toEqual({ printed: 0, number: '777' })
  })

  it('a Z asked for on the device\'s page is answered with the sessions, so the page prints none of its own', async () => {
    const d = device({ on: { 1: () => POSSession.updateOne({ 'zOwed.deviceId': deviceId }, { $set: { fiscalStatus: 'closed', 'zOwed.state': 'settled' } }).exec() } })
    await owes(d.printer)
    expect(await settleAsOpener(deviceId)).toEqual({ sessions: [(await theOne()).sessionNumber], z: null })
    expect(d.printed).toBe(0)
  })

  it('of two sessions one is settled meanwhile: the other\'s Z prints', async () => {
    const d = device({ on: { 1: async () => { await POSSession.updateOne({ _id: first }, { $set: { fiscalStatus: 'closed', 'zOwed.state': 'settled' } }).exec() } } })
    const owed = await owes(d.printer)
    const first = (await theOne())._id
    const other = await owesToo()
    expect(await printOwedZ(deviceId)).toEqual({ printed: true })
    expect({ printed: d.printed, first: (await owed()).state, other: (await POSSession.findById(other._id).lean().exec() as any).zOwed.state }).toEqual({ printed: 1, first: 'settled', other: 'printed' })
  })

  it('the try it looked at was taken back meanwhile: no Z goes out with no try on record', async () => {
    let recorded: unknown
    const d = device({
      // The second read, after that try was judged: its own process says now that it never ran.
      on: { 2: () => POSSession.updateMany({ fiscalStatus: 'owed' }, { $unset: { 'zOwed.attemptedAt': 1, 'zOwed.counterBefore': 1, 'zOwed.registersBefore': 1 } }).exec() },
      z: async () => { recorded = (await theOne()).zOwed.registersBefore; return { reportNumber: '5' } },
    })
    await owes(d.printer)
    await onRecord({ attemptedAt: new Date(1e12), counterBefore: 12, registersBefore: 25 })
    expect(await printOwedZ(deviceId)).toEqual({ printed: true })
    expect({ recorded, printed: d.printed }).toEqual({ recorded: 25, printed: 1 })
  })
})

describe('a try is known by an id of its own, beside its time (FR-20.127)', () => {
  /** Another process's try of the very same millisecond as this one's. */
  const sameMoment = async () => { const { attemptedAt } = (await theOne()).zOwed; await onRecord({ attemptedAt, attemptId: 'another', counterBefore: 77, registersBefore: 40 }) }

  it('of two begun in one millisecond, the late "it did not print" takes nothing of the other\'s', async () => {
    const owed = await owes(device({ z: async () => { await sameMoment(); throw refused() } }).printer)
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false })
    expect(await owed()).toMatchObject({ attemptId: 'another', counterBefore: 77, registersBefore: 40 })
  })

  it('and the second prints nothing', async () => {
    const at = new Date('2026-12-24T10:00:00.123Z'), RealDate = Date
    // Begun by the other one between the look and the record, at the millisecond this one records too.
    const d = device({ on: { 1: async () => {
      await onRecord({ attemptedAt: at, attemptId: 'another', counterBefore: 77, registersBefore: 40 })
      globalThis.Date = class extends RealDate { constructor(...a: any[]) { super(...(a.length ? a : [+at]) as [any]) } } as any
    } } })
    const owed = await owes(d.printer)
    try {
      expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { reason: 'failed' } })
    } finally { globalThis.Date = RealDate }
    expect({ printed: d.printed, now: await owed() }).toMatchObject({ printed: 0, now: { attemptId: 'another', registersBefore: 40 } })
  })

  it('nor over the one it judged, when another of the same millisecond took its place', async () => {
    const d = device({ on: { 2: () => onRecord({ attemptId: 'another', counterBefore: 77, registersBefore: 40 }) } })
    const owed = await owes(d.printer)
    await onRecord({ attemptedAt: new Date(1e12), attemptId: 'lost', counterBefore: 12, registersBefore: 25 })
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false })
    expect({ printed: d.printed, now: await owed() }).toMatchObject({ printed: 0, now: { attemptId: 'another', registersBefore: 40 } })
  })

  it('a try of the version before, with a time and no id, is known by its time', async () => {
    const d = device()
    const owed = await owes(d.printer)
    await onRecord({ attemptedAt: new Date(1e12), counterBefore: 12, registersBefore: 25 })
    expect(await printOwedZ(deviceId)).toEqual({ printed: true })
    expect({ printed: d.printed, id: (await owed()).attemptId }).toEqual({ printed: 1, id: expect.any(String) })
  })
})

describe('a try whose answer was lost, judged by both reads before the next Z (FR-20.127)', () => {
  const lost = { attemptedAt: new Date(1e12), attemptId: 'lost', counterBefore: 12, registersBefore: 25 }

  it('its Z landed between the two: it is found printed, and no second one goes out', async () => {
    const d = device({ on: { 2: async () => d.othersZ() } })
    const owed = await owes(d.printer)
    await onRecord(lost)
    expect(await printOwedZ(deviceId)).toEqual({ printed: true, found: true })
    expect({ printed: d.printed, state: (await owed()).state }).toEqual({ printed: 0, state: 'printed' })
  })

  it('and the number its own process brings later is kept', async () => {
    const d = device({ z: async () => { await POSSession.updateMany({ fiscalStatus: 'owed' }, { $set: { fiscalStatus: 'closed', 'zOwed.state': 'printed' } }).exec(); return { reportNumber: '778' } } })
    await owes(d.printer)
    expect(await printOwedZ(deviceId)).toEqual({ printed: true })
    expect((await theOne()).zReportNumber).toBe('778')
  })

  it('a device that says nothing at the second read is away: that try stays on record as it was', async () => {
    const silent = async () => { d.printer.getLastReceiptNumber = async () => { throw no() }; throw no() }
    const no = () => Object.assign(new Error('no line'), { code: 'not_connected', name: 'FiscalNotConnectedError' })
    const d = device({ on: { 2: silent } })
    // Its counter first, as the look asks it.
    const counter = d.printer.getLastReceiptNumber
    let asked = 0
    d.printer.getLastReceiptNumber = async () => { if (++asked > 1) throw no(); return counter() }
    const owed = await owes(d.printer)
    await onRecord(lost)
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { reason: 'away' } })
    expect({ printed: d.printed, now: await owed() }).toMatchObject({ printed: 0, now: { state: 'owed', ...lost } })
  })

  it('a float of ours between the two reads moves the counter: that is no proof of a Z', async () => {
    const d = device({ on: { 3: async () => { throw new Error('No answer from the device') } } })
    let floats = 0
    const owed = await owes({ ...d.printer, moveServiceCash: async (amount: number) => { floats++; d.registers += amount; d.counter++; return { accepted: true } } })
    await POSSession.updateOne({ 'zOwed.deviceId': deviceId }, { $set: { openingBalance: 100, 'deviceFloat.state': 'pending' } }).exec()
    await onRecord(lost)
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { reason: 'unknown' } })
    expect({ floats, printed: d.printed, now: await owed() }).toMatchObject({ floats: 1, printed: 0, now: { state: 'unknown', ...lost } })
  })

  it('a float whose read is 20 s old is not sent (#1617), and the Z prints', async () => {
    const d = device()
    const steady = performance.now
    let floats = 0, reads = 0
    const read = d.printer.readServiceCash
    const owed = await owes({
      ...d.printer,
      readServiceCash: async () => { const said = await read(); reads++; performance.now = () => steady.call(performance) + 20_000 * reads; return said },
      moveServiceCash: async () => { await assertNotStoodStill(); floats++; return { accepted: true } },
    })
    await POSSession.updateOne({ 'zOwed.deviceId': deviceId }, { $set: { openingBalance: 100, 'deviceFloat.state': 'pending' } }).exec()
    try { expect(await printOwedZ(deviceId)).toEqual({ printed: true }) } finally { performance.now = steady }
    expect({ floats, printed: d.printed, now: await owed() }).toMatchObject({ floats: 0, printed: 1, now: { state: 'printed' } })
  })

  it('"the device cannot say" is written of the try that was judged, never of a newer one', async () => {
    const d = device({ on: { 1: otherTries } })
    d.registers = 0
    const owed = await owes(d.printer)
    await onRecord({ ...lost, registersBefore: 0 })
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false, refusal: { reason: 'unknown' } })
    expect({ printed: d.printed, now: await owed() }).toMatchObject({ printed: 0, now: { state: 'owed', ...NEWER } })
  })

  it('a try its own process gave to a manager meanwhile is not printed over', async () => {
    const d = device({ on: { 2: () => onRecord({ state: 'unknown' }) } })
    const owed = await owes(d.printer)
    await onRecord(lost)
    expect(await printOwedZ(deviceId)).toMatchObject({ printed: false })
    expect({ printed: d.printed, now: await owed() }).toMatchObject({ printed: 0, now: { state: 'unknown', ...lost } })
  })
})
