import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { forgetDevices, reconnect, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'
import { gate, until } from '../helpers/receipt-world'
import { autoCloseTick, lastCloseMoment } from 'api/src/invoicing/lib/session-auto-close'
import { judgeLostZ, printOwedZ } from 'api/src/invoicing/lib/owed-z'
import { unregisterPrinter } from 'fiscal/fiscal-device.service'
import { deviceTurn } from 'fiscal/device-turn'
import { AuditLog, Org, POSSession } from 'db/models'
import type { Elysia } from 'elysia'
import { mongoose } from 'db/connection'

/**
 * FR-9.11 / FR-9.12 (#1349): a till session somebody forgot closes by itself at the org's time, and a Z its device
 * could not run then prints once, first, when the device is back.
 *
 * The clock is the tick's `now`: the session is opened on 2026-12-10 08:00 UTC (10:00 in Sofia), and the org closes
 * at 21:00 of its own day (19:00 UTC in December).
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const Z = 0x45
const SERVICE_CASH = 0x46
const OPEN_FISCAL = 0x90
const OPENED = new Date('2026-12-10T08:00:00Z')
const BEFORE_TIME = new Date('2026-12-10T18:30:00Z') // 20:30 in Sofia
const AFTER_TIME = new Date('2026-12-10T19:30:00Z') // 21:30 in Sofia

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { forgetDevices(); await clearCollections() })

const sessionOf = (id: string): Promise<any> => POSSession.findById(id).lean().exec()
/** The trail's entries of a session, by action. */
const audits = (w: TillWorld, action: string | string[]) =>
  AuditLog.countDocuments({ orgId: w.org._id, entityType: 'pos_session', entityId: { $in: idOf(w) }, action: { $in: [action].flat() } }).exec()
/** The entity id as the trail stores it: `entityId` is Mixed, and a writer may store either. */
const idOf = (w: TillWorld) => [w.sessionId, new mongoose.Types.ObjectId(w.sessionId)]
const zs = (w: TillWorld) => w.sim!.reports.filter(r => r.cmd === Z && (r.data === '' || r.data.startsWith('0'))).length

/** A world whose org closes forgotten sessions at `time`, and whose session opened at `OPENED`. */
async function world(opts: Parameters<typeof tillWorld>[1] & { time?: string; timezone?: string; enabled?: boolean } = {}) {
  const w = await tillWorld(app, opts)
  await Org.updateOne({ _id: w.org._id }, {
    $set: {
      'settings.cashRegister.autoClose': { enabled: opts.enabled ?? true, time: opts.time ?? '21:00' },
      'settings.timezone': opts.timezone ?? 'Europe/Sofia',
    },
  }).exec()
  await POSSession.updateOne({ _id: w.sessionId }, { $set: { openedAt: OPENED } }).exec()
  return w
}

/** The device's holder goes away for the night: nothing holds it. */
const away = (w: TillWorld) => { unregisterPrinter(w.deviceId) }

describe('the moment an org closes at (FR-9.11)', () => {
  it('is the latest of today\'s or yesterday\'s time, in the org\'s own zone', () => {
    expect(lastCloseMoment(AFTER_TIME, '21:00', 'Europe/Sofia').toISOString()).toBe('2026-12-10T19:00:00.000Z')
    expect(lastCloseMoment(BEFORE_TIME, '21:00', 'Europe/Sofia').toISOString()).toBe('2026-12-09T19:00:00.000Z')
    expect(lastCloseMoment(AFTER_TIME, '21:00', 'America/New_York').toISOString()).toBe('2026-12-10T02:00:00.000Z')
    // In summer Sofia is UTC+3.
    expect(lastCloseMoment(new Date('2026-07-01T20:00:00Z'), '22:30', 'Europe/Sofia').toISOString()).toBe('2026-07-01T19:30:00.000Z')
    // No time chosen: 21:00.
    expect(lastCloseMoment(AFTER_TIME, undefined, 'Europe/Sofia').toISOString()).toBe('2026-12-10T19:00:00.000Z')
  })
})

describe('a session left open past the org\'s time closes by itself (FR-9.11)', () => {
  it('not before the time, not in an org whose time has not come in its own zone, and not in an org that has it off', async () => {
    const w = await world()
    await autoCloseTick(BEFORE_TIME)
    expect((await sessionOf(w.sessionId)).status).toBe('open')

    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.timezone': 'America/New_York' } }).exec()
    await autoCloseTick(AFTER_TIME) // 14:30 in New York
    expect((await sessionOf(w.sessionId)).status).toBe('open')

    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.timezone': 'Europe/Sofia', 'settings.cashRegister.autoClose.enabled': false } }).exec()
    await autoCloseTick(AFTER_TIME)
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    expect(zs(w)).toBe(0)
  })

  it('a session opened after the time is somebody working, and is left for the next day\'s', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { openedAt: new Date('2026-12-10T19:10:00Z') } }).exec()
    await autoCloseTick(AFTER_TIME)
    expect((await sessionOf(w.sessionId)).status).toBe('open')
  })

  it('with its device answering, it closes with its Z as a person\'s close does, and nobody counted', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)

    const { outcomes } = await autoCloseTick(AFTER_TIME)
    expect(outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])

    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closed')
    expect(s.fiscalStatus).toBe('closed')
    expect(s.zReportNumber).toBeTruthy()
    expect(s.fiscalClosedAt).toBeTruthy()
    expect(s.autoClosedAt).toBeTruthy()
    expect(s.zOwed).toBeUndefined()
    expect(zs(w)).toBe(1)
    // Nobody counted: what was expected, and nothing over or short.
    expect(s.closingBreakdown.find((l: any) => l.method === 'cash')).toMatchObject({ method: 'cash', expected: 124 })
    expect(s.closingBreakdown.every((l: any) => l.counted === undefined && l.difference === undefined)).toBe(true)
    expect(s.closingBalance).toBeUndefined()
    expect(s.difference).toBeUndefined()
    expect(s.expectedBalance).toBe(124)
    expect(s.report.drawer.counted).toBeUndefined()

    // The trail: the system closed it, and ran its Z.
    await until(async () => (await audits(w, ['auto_close', 'z_report'])) === 2, 'the trail')
    const closeEntry: any = await AuditLog.findOne({ orgId: w.org._id, entityId: { $in: idOf(w) }, action: 'auto_close' }).lean().exec()
    expect(closeEntry.actor).toEqual({ kind: 'system', name: 'session-auto-close' })
    expect(closeEntry.userId).toBeUndefined()

    // A second pass finds nothing to do.
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(1)
  })

  it('a session a person closed is never touched', async () => {
    const w = await world()
    const closed = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 90 } })
    expect(closed.status).toBe(200)
    const before = await sessionOf(w.sessionId)
    expect(before.difference).toBe(-10)

    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    const after = await sessionOf(w.sessionId)
    expect(after.autoClosedAt).toBeUndefined()
    expect(after.difference).toBe(-10)
    expect(after.closedAt).toEqual(before.closedAt)
    expect(zs(w)).toBe(1)
  })

  it('never under a sale: a device whose turn is taken keeps the session open, and the next pass closes it', async () => {
    const w = await world()
    const held = gate()
    const printing = deviceTurn(w.deviceId, () => held.closed)

    const first = await autoCloseTick(AFTER_TIME)
    expect(first.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_busy' }])
    expect((await sessionOf(w.sessionId)).status).toBe('open')

    held.open()
    await printing
    const second = await autoCloseTick(AFTER_TIME)
    expect(second.outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
  })

  it('a sale in the middle of its print keeps it open, and the sale lands in the session it was rung into', async () => {
    const w = await world()
    const held = gate()
    let reached = false
    w.sim!.beforeCommand = cmd => {
      if (cmd !== OPEN_FISCAL) return undefined
      reached = true
      return held.closed
    }
    const selling = w.sell(1)
    await until(() => reached, 'the sale reached the device')

    const pass = await autoCloseTick(AFTER_TIME)
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_busy' }])
    expect((await sessionOf(w.sessionId)).status).toBe('open')

    held.open()
    expect((await selling).status).toBe(200)
    const next = await autoCloseTick(AFTER_TIME)
    expect(next.outcomes[0]).toEqual({ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' })
  })

  it('two passes at once close it once, with one Z', async () => {
    const w = await world()
    const [a, b] = await Promise.all([autoCloseTick(AFTER_TIME), autoCloseTick(AFTER_TIME)])
    const closed = [...a.outcomes, ...b.outcomes].filter(o => o.closed)
    expect(closed).toHaveLength(1)
    expect(zs(w)).toBe(1)
    await until(async () => (await audits(w, 'auto_close')) >= 1, 'the trail')
    expect(await audits(w, 'auto_close')).toBe(1)
  })

  it('with its device away, it closes without the Z, and the Z is owed on that device', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    away(w)

    const { outcomes } = await autoCloseTick(AFTER_TIME)
    expect(outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closed')
    expect(s.fiscalStatus).toBe('owed')
    expect(s.zOwed.state).toBe('owed')
    expect(String(s.zOwed.deviceId)).toBe(w.deviceId)
    expect(s.zReportNumber).toBeUndefined()
    expect(s.autoClosedAt).toBeTruthy()
    expect(zs(w)).toBe(0)
    await until(async () => (await audits(w, 'z_owed')) === 1, 'the trail says the Z is owed')
  })

  it('with the printer gate off and its device away, it closes as a person\'s close does then, and owes nothing (#1266)', async () => {
    const w = await world()
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
    away(w)
    const { outcomes } = await autoCloseTick(AFTER_TIME)
    expect(outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'skipped' }])
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed).toBeUndefined()
  })

  it('a device that refuses the Z: the session closes and the Z is owed, not printed', async () => {
    const w = await world()
    w.sim!.paper = false
    const { outcomes } = await autoCloseTick(AFTER_TIME)
    expect(outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed.state).toBe('owed')
    expect(s.zOwed.attemptedAt).toBeUndefined()
    expect(s.zOwed.error).toBeTruthy()
  })
})

describe('an owed Z prints once, when its device is back, before its next receipt (FR-9.12)', () => {
  /** Closed by itself with its device away; its holder not back yet. */
  async function owing(o: Parameters<typeof world>[0] = {}) {
    const w = await world(o)
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    await autoCloseTick(AFTER_TIME)
    expect((await sessionOf(w.sessionId)).fiscalStatus).toBe('owed')
    w.sim!.executed.length = 0
    return w
  }

  it('prints by itself when the device is held again, and keeps its answer on the session', async () => {
    const w = await owing()
    const dayBefore = w.sim!.dayTotal
    expect(dayBefore).toBeGreaterThan(0)
    reconnect(w)
    await until(async () => (await sessionOf(w.sessionId)).fiscalStatus === 'closed', 'the owed Z printed on reconnect')
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed.state).toBe('printed')
    expect(s.zReportNumber).toBeTruthy()
    expect(s.zReport?.raw).toBeTruthy()
    expect(s.fiscalClosedAt).toBeTruthy()
    expect(zs(w)).toBe(1)
    expect(w.sim!.dayTotal).toBe(0)

    // Never again: another turn, another reconnect.
    expect((await printOwedZ(w.deviceId)).printed).toBe(false)
    reconnect(w)
    await new Promise(r => setTimeout(r, 1_500))
    expect(zs(w)).toBe(1)
  })

  it('a new session\'s float and its first sale wait for it: the Z goes first, with the old day\'s totals', async () => {
    const w = await owing()
    const old = w.sim!.dayTotal
    // Back, and at once the cashier opens a session and sells, before the reconnect's own look.
    reconnect(w)
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 50, currency: 'EUR' })
    expect(opened.status).toBe(200)
    const next = String(opened.json.session.id ?? opened.json.session._id)
    const sold = await w.call('POST', `/trade/pos/session/${next}/transaction`, w.saleBody(1))
    expect(sold.status).toBe(200)

    const order = w.sim!.executed.map(e => e.cmd)
    const zAt = order.indexOf(Z)
    expect(zAt).toBeGreaterThanOrEqual(0)
    const floatAt = w.sim!.executed.findIndex(e => e.cmd === SERVICE_CASH && Number(e.data) > 0)
    expect(floatAt).toBeGreaterThan(zAt)
    expect(order.indexOf(OPEN_FISCAL)).toBeGreaterThan(zAt)
    const s = await sessionOf(w.sessionId)
    expect(s.fiscalStatus).toBe('closed')
    // The Z carried the old day; the new sale is in the next one.
    expect(old).toBe(24)
    expect(w.sim!.dayTotal).toBe(12)
    await new Promise(r => setTimeout(r, 1_200))
    expect(zs(w)).toBe(1)
  })

  it('a device that refuses it: the sale is refused in words a cashier reads, and a manager prints it from POS Sessions', async () => {
    const w = await owing()
    w.sim!.paper = false
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.error, 'the reconnect tried and was refused')

    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    expect(opened.status).toBe(200)
    const next = String(opened.json.session.id ?? opened.json.session._id)
    const sold = await w.call('POST', `/trade/pos/session/${next}/transaction`, w.saleBody(1))
    expect(sold.status).toBe(409)
    expect(sold.json.code).toBe('z_owed')
    expect(sold.json.message).toContain('owes the Z-report')
    expect(w.sim!.executed.some(e => e.cmd === OPEN_FISCAL)).toBe(false)

    w.sim!.paper = true
    const printed = await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, {})
    expect(printed.status).toBe(200)
    expect(printed.json.session.fiscalStatus).toBe('closed')
    expect(zs(w)).toBe(1)
    await until(async () => (await audits(w, 'z_report')) === 1, 'the trail')
    const entry: any = await AuditLog.findOne({ orgId: w.org._id, entityId: { $in: idOf(w) }, action: 'z_report' }).lean().exec()
    expect(String(entry.userId)).toBe(String(w.user._id))

    expect((await w.call('POST', `/trade/pos/session/${next}/transaction`, w.saleBody(1))).status).toBe(200)
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, {})).json.code).toBe('z_not_owed')
  })

  it('a Z whose answer was lost is not printed again: the device\'s registers say it printed', async () => {
    const w = await owing()
    // The device runs the Z, and its bridge drops before the answer.
    w.sim!.dropAfter = Z
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.attemptedAt && w.sim!.disconnected, 'the attempt went out and its answer was lost')
    await new Promise(r => setTimeout(r, 200))
    const lost = await sessionOf(w.sessionId)
    expect(lost.fiscalStatus).toBe('owed')
    expect(lost.zOwed.registersBefore).toBeGreaterThan(0)
    expect(zs(w)).toBe(1)

    reconnect(w)
    await until(async () => (await sessionOf(w.sessionId)).fiscalStatus === 'closed', 'the next look found it printed')
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed.state).toBe('printed')
    expect(s.zReport).toBeUndefined()
    expect(zs(w)).toBe(1)
  })

  it('an attempt nobody can judge waits for a manager\'s word, and nothing prints meanwhile', async () => {
    const w = await owing()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { 'zOwed.state': 'unknown', 'zOwed.attemptedAt': new Date() } }).exec()
    reconnect(w)
    await new Promise(r => setTimeout(r, 1_300))
    expect(zs(w)).toBe(0)

    const asked = await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, {})
    expect(asked.status).toBe(409)
    expect(asked.json.code).toBe('z_owed_unknown')

    const said = await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, { printed: true })
    expect(said.status).toBe(200)
    expect(said.json.session.fiscalStatus).toBe('closed')
    expect(zs(w)).toBe(0)
  })

  it('only a manager prints it by hand', async () => {
    const w = await owing()
    const r = await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, {}, undefined, await w.tokenAs('accountant'))
    expect(r.status).toBe(403)
  })
})

describe('what proves a lost Z (FR-9.12)', () => {
  it('registers zeroed, or a counter that moved, say it printed; neither, unknown', () => {
    expect(judgeLostZ({ registersBefore: 124 }, { registersBefore: 0 })).toBe('printed')
    expect(judgeLostZ({ registersBefore: 124 }, { registersBefore: 124 })).toBe('not_printed')
    expect(judgeLostZ({ counterBefore: 7 }, { counterBefore: 8 })).toBe('printed')
    expect(judgeLostZ({ counterBefore: 7 }, { counterBefore: 7 })).toBe('not_printed')
    expect(judgeLostZ({ registersBefore: 0, counterBefore: 7 }, { registersBefore: 0, counterBefore: 8 })).toBe('printed')
    expect(judgeLostZ({ registersBefore: 0 }, { registersBefore: 0 })).toBe('unknown')
    expect(judgeLostZ({}, { counterBefore: 3 })).toBe('unknown')
  })
})
