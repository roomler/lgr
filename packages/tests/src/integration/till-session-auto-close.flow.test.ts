import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { forgetDevices, reconnect, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'
import { gate, until } from '../helpers/receipt-world'
import { createTestAccount } from '../helpers/factories'
import { autoCloseTick, closeMomentInWindow, lastCloseMoment } from 'api/src/invoicing/lib/session-auto-close'
import { closeSession, CLOSE_INTERRUPTED_ERROR } from 'api/src/invoicing/lib/session-close'
import { judgeLostZ, printOwedZ, zMayHavePrinted } from 'api/src/invoicing/lib/owed-z'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { deviceTurn } from 'fiscal/device-turn'
import { drainPostings } from 'services/biz/postings/posting.service'
import { receiptRefusalKey } from 'ui-shared/cash-register/receipt-refusal'
import { config } from 'config'
import { AuditLog, FiscalDevice, Invoice, Journal, Org, POSSession, PostingJob } from 'db/models'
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

/** The org posts a closed session's journal entry (`accounting.defaultSaleJournalId`), as dead-sale's test sets it. */
async function postingOn(w: TillWorld) {
  const cash = await createTestAccount(w.oid, { name: 'Cash', type: 'asset' })
  const receivable = await createTestAccount(w.oid, { name: 'Receivable', type: 'asset' })
  const revenue = await createTestAccount(w.oid, { name: 'Revenue', type: 'revenue', subType: 'operating_revenue' } as any)
  const overShort = await createTestAccount(w.oid, { name: 'Over/short', type: 'expense' } as any)
  const journal = await Journal.create({ orgId: w.oid, name: 'Sales', code: 'S1', type: 'sale' })
  const cashJ = await Journal.create({ orgId: w.oid, name: 'Cash', code: 'C1', type: 'cash', defaultDebitAccountId: cash._id })
  await Org.updateOne({ _id: w.oid }, {
    $set: {
      'settings.accounting.defaultSaleJournalId': journal._id,
      'settings.accounting.defaultCashJournalId': cashJ._id,
      'settings.accounting.defaultReceivableAccountId': receivable._id,
      'settings.accounting.defaultRevenueAccountId': revenue._id,
      'settings.accounting.cashOverShortAccountId': overShort._id,
    },
  }).exec()
}

/** A driver with no reads at all (a Datecs, a Tremol): it prints a Z, and says nothing of its counter or its cash. */
function noReadsDriver(z: () => Promise<any>) {
  return { printDailyZReport: z } as any
}

const LOCALES = ['en', 'bg', 'de', 'mk'] as const
const catalogue = (loc: string) => JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales', `${loc}.json`), 'utf8'))
const textOf = (cat: any, key: string): unknown => key.split('.').reduce((o, k) => o?.[k], cat)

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

  it('is a window: the close acts for six hours after the moment, and not again until the next night\'s', () => {
    const at = (iso: string) => closeMomentInWindow(new Date(iso), '21:00', 'Europe/Sofia')?.toISOString() ?? null
    expect(at('2026-12-10T19:00:00.000Z')).toBe('2026-12-10T19:00:00.000Z') // the moment itself
    expect(at('2026-12-11T00:59:59.999Z')).toBe('2026-12-10T19:00:00.000Z') // the window's last instant
    expect(at('2026-12-11T01:00:00.000Z')).toBeNull() // six hours after: closed
    expect(at('2026-12-11T12:00:00.000Z')).toBeNull() // 14:00 the next day
    expect(at('2026-12-10T18:59:59.999Z')).toBeNull() // just before tonight's: last night's is a day old
  })

  it('on the nights the clocks change in the org\'s zone, both ways, the window is six real hours after the local time', () => {
    // Spring forward, 2026-03-29 03:00 → 04:00 in Sofia. 23:30 on the 28th is UTC+2 (21:30Z); six hours on is 03:30Z,
    // 06:30 of the new UTC+3. The next evening's 23:30 is UTC+3 (20:30Z).
    expect(closeMomentInWindow(new Date('2026-03-29T03:29:59Z'), '23:30', 'Europe/Sofia')?.toISOString()).toBe('2026-03-28T21:30:00.000Z')
    expect(closeMomentInWindow(new Date('2026-03-29T03:30:00Z'), '23:30', 'Europe/Sofia')).toBeNull()
    expect(closeMomentInWindow(new Date('2026-03-29T20:30:00Z'), '23:30', 'Europe/Sofia')?.toISOString()).toBe('2026-03-29T20:30:00.000Z')
    // Fall back, 2026-10-25 04:00 → 03:00. 23:30 on the 24th is UTC+3 (20:30Z); six hours on is 02:30Z. The next
    // evening's is UTC+2 (21:30Z).
    expect(closeMomentInWindow(new Date('2026-10-25T02:29:59Z'), '23:30', 'Europe/Sofia')?.toISOString()).toBe('2026-10-24T20:30:00.000Z')
    expect(closeMomentInWindow(new Date('2026-10-25T02:30:00Z'), '23:30', 'Europe/Sofia')).toBeNull()
    expect(closeMomentInWindow(new Date('2026-10-25T21:30:00Z'), '23:30', 'Europe/Sofia')?.toISOString()).toBe('2026-10-25T21:30:00.000Z')
    // A time inside the hour that changes: one moment that night, either way, and a window of six hours after it.
    for (const [night, time] of [['2026-03-29', '03:30'], ['2026-10-25', '03:30']] as const) {
      const moment = lastCloseMoment(new Date(`${night}T12:00:00Z`), time, 'Europe/Sofia')
      expect(moment.toISOString().slice(0, 10)).toBe(night)
      expect(closeMomentInWindow(new Date(moment.getTime() + 6 * 3600_000 - 1), time, 'Europe/Sofia')?.getTime()).toBe(moment.getTime())
      expect(closeMomentInWindow(new Date(moment.getTime() + 6 * 3600_000), time, 'Europe/Sofia')).toBeNull()
    }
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

  it('turned on mid-day, it closes nothing until the org\'s time that night', async () => {
    const w = await world({ enabled: false })
    const noonNextDay = new Date('2026-12-11T12:00:00Z') // 14:00 in Sofia, a day after the session opened
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.autoClose.enabled': true } }).exec()
    expect((await autoCloseTick(noonNextDay)).outcomes).toEqual([])
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    const tonight = await autoCloseTick(new Date('2026-12-11T19:05:00Z'))
    expect(tonight.outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
  })

  it('in an org that posts the session\'s entry, it posts it, and one Z prints however many passes come', async () => {
    const w = await world()
    await postingOn(w)
    expect((await w.sell(2)).status).toBe(200)
    for (let pass = 0; pass < 3; pass++) await autoCloseTick(AFTER_TIME)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closed')
    expect(s.fiscalStatus).toBe('closed')
    expect(zs(w)).toBe(1)
    // The job is owed with no person: the system closed it.
    const job: any = await PostingJob.findOne({ orgId: w.org._id, postingKey: `pos.session.closed:${w.sessionId}` }).lean().exec()
    expect(job).toBeTruthy()
    expect(job.userId).toBeUndefined()
    await drainPostings()
    await until(async () => !!(await sessionOf(w.sessionId)).journalEntryId, 'the session\'s entry')
  })

  it('a throw after its Z printed never leaves it for another pass: the Z\'s answer is kept, and no second Z prints', async () => {
    const w = await world()
    await postingOn(w)
    const dies = spyOn(PostingJob, 'updateOne').mockImplementation((() => { throw new Error('the database went away') }) as any)
    let first: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      first = await autoCloseTick(AFTER_TIME)
    } finally {
      dies.mockRestore()
    }
    expect(first.outcomes[0]).toMatchObject({ sessionId: w.sessionId, closed: false })
    expect(zs(w)).toBe(1)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zInDoubtAt).toBeTruthy()
    expect(s.zReportNumber).toBeTruthy()
    expect(s.zReport?.raw).toBeTruthy()
    for (let pass = 0; pass < 2; pass++) expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(1)
    expect((await sessionOf(w.sessionId)).status).toBe('open')
  })

  it('a session put back after an interrupted close is a person\'s: no pass closes it, nor one marked so before', async () => {
    const w = await world()
    // A close that died in its Z: claimed, its lease long gone. A pass meets it closing, and leaves it.
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control', closeLeaseUntil: new Date(Date.now() - 60_000) } }).exec()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    // A person presses Close: it is reopened, and they are told to look at the device.
    const pressed = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })
    expect(pressed.json.code).toBe('close_interrupted')
    const reopened = await sessionOf(w.sessionId)
    expect(reopened.status).toBe('open')
    expect(reopened.zInDoubtAt).toBeTruthy()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    // One reopened before the mark existed: only its words say so.
    await POSSession.updateOne({ _id: w.sessionId }, { $unset: { zInDoubtAt: 1 }, $set: { fiscalError: CLOSE_INTERRUPTED_ERROR } }).exec()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)
  })

  it('a person\'s close in progress is left alone, and a pass after one whose Z got no answer runs no second Z', async () => {
    const w = await world()
    const held = gate()
    let reached = false
    w.sim!.beforeCommand = cmd => {
      if (cmd !== Z) return undefined
      reached = true
      return held.closed
    }
    const closing = w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })
    await until(() => reached, 'the person\'s Z reached the device')
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    held.open()
    expect((await closing).status).toBe(200)
    const s = await sessionOf(w.sessionId)
    expect(s.autoClosedAt).toBeUndefined()
    expect(s.difference).toBe(0)
    expect(zs(w)).toBe(1)

    // Another session, whose person's close ran its Z and lost the answer: open again, and the Z may have printed.
    const v = await world()
    v.sim!.dropAfter = Z
    const lost = await v.call('POST', `/trade/pos/session/${v.sessionId}/close`, { counted: { cash: 100 } })
    expect(lost.status).toBe(503)
    expect((await sessionOf(v.sessionId)).zInDoubtAt).toBeTruthy()
    reconnect(v)
    expect((await autoCloseTick(AFTER_TIME)).outcomes.filter(o => o.sessionId === v.sessionId)).toEqual([])
    expect(zs(v)).toBe(1)
  })

  it('a bridge that dropped a moment ago is waited for at the close itself, not owed: the next pass closes with the Z', async () => {
    const w = await world()
    unregisterPrinter(w.deviceId, { lost: true })
    const s: any = await POSSession.findById(w.sessionId).lean().exec()
    const answer = await closeSession({
      orgId: w.orgId, id: w.sessionId, session: s, user: { id: String(w.user._id) }, body: {}, isManager: false,
      status: (code: number, body: any) => ({ refused: code, body }), auto: { waitMs: 5_000 },
    })
    expect(answer.refused).toBe(409)
    expect(answer.body.code).toBe('bridge_just_lost')
    const after = await sessionOf(w.sessionId)
    expect(after.status).toBe('open')
    expect(after.zOwed).toBeUndefined()
    reconnect(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
    expect(zs(w)).toBe(1)
  })

  it('a process that has only just started owes no Z on a device it does not hold yet: its bridge comes back first', async () => {
    const w = await world()
    away(w)
    const was = config.sessionAutoClose.bridgeGraceMs
    ;(config.sessionAutoClose as any).bridgeGraceMs = 1e12
    try {
      expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'bridges_returning' }])
      expect((await sessionOf(w.sessionId)).zOwed).toBeUndefined()
    } finally {
      ;(config.sessionAutoClose as any).bridgeGraceMs = was
    }
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
  })

  it('a Z the older drivers clearly refused is owed plainly, not left for a manager to judge', async () => {
    const w = await world()
    unregisterPrinter(w.deviceId)
    registerPrinter(w.deviceId, noReadsDriver(async () => { throw new Error('Tremol NAK: command rejected') }))
    try {
      expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
      const s = await sessionOf(w.sessionId)
      expect(s.zOwed.state).toBe('owed')
      expect(s.zOwed.attemptedAt).toBeUndefined()
    } finally {
      unregisterPrinter(w.deviceId)
    }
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
    expect(sold.json).toMatchObject({ code: 'z_owed', reason: 'failed', sessions: [(await sessionOf(w.sessionId)).sessionNumber] })
    // The till says it in the org's language, by the code and the reason.
    const key = receiptRefusalKey(sold.json)
    expect(key).toBe('cashRegister.receipt.zOwedFailed')
    for (const loc of LOCALES) expect(String(textOf(catalogue(loc), key!))).toContain('{sessions}')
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

  it('an owed Z met inside the sale\'s own turn refuses the sale as z_owed, never a sale with no receipt', async () => {
    const w = await owing()
    w.sim!.paper = false
    // The door's own look finds nothing owed (the device came back between the door and the sale's turn).
    const exists = POSSession.exists.bind(POSSession)
    const door = spyOn(POSSession, 'exists').mockImplementation(((filter: any, ...rest: any[]) =>
      filter?.['zOwed.deviceId'] ? { exec: async () => null } : (exists as any)(filter, ...rest)) as any)
    try {
      reconnect(w)
      const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
      expect(opened.status).toBe(200)
      const next = String(opened.json.session.id ?? opened.json.session._id)
      const sold = await w.call('POST', `/trade/pos/session/${next}/transaction`, w.saleBody(1))
      expect(sold.status).toBe(409)
      expect(sold.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
      expect(await Invoice.countDocuments({ orgId: w.org._id, 'register.sessionId': new mongoose.Types.ObjectId(next) }).exec()).toBe(0)
      expect(w.sim!.executed.some(e => e.cmd === OPEN_FISCAL)).toBe(false)
    } finally {
      door.mockRestore()
    }
  })

  it('a manager records a plain owed Z as printed on the device by hand, and the next turn prints none', async () => {
    const w = await owing()
    const said = await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, { printed: true })
    expect(said.status).toBe(200)
    const s = await sessionOf(w.sessionId)
    expect(s.fiscalStatus).toBe('closed')
    expect(s.zOwed.state).toBe('settled')
    expect(String(s.zOwed.settledBy)).toBe(String(w.user._id))
    await until(async () => (await audits(w, 'z_owed_settled')) === 1, 'the trail names the manager')
    const entry: any = await AuditLog.findOne({ orgId: w.org._id, entityId: { $in: idOf(w) }, action: 'z_owed_settled' }).lean().exec()
    expect(String(entry.userId)).toBe(String(w.user._id))

    reconnect(w)
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    const next = String(opened.json.session.id ?? opened.json.session._id)
    expect((await w.call('POST', `/trade/pos/session/${next}/transaction`, w.saleBody(1))).status).toBe(200)
    await new Promise(r => setTimeout(r, 1_200))
    expect(zs(w)).toBe(0)
  })

  it('a session owing on a device deactivated since is settled the same way, with the device nowhere', async () => {
    const w = await owing()
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: false } }).exec()
    const said = await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, { printed: true })
    expect(said.status).toBe(200)
    expect((await sessionOf(w.sessionId)).zOwed.state).toBe('settled')
    expect(zs(w)).toBe(0)
  })

  it('on a driver with no reads, an attempt cut off by a restart is unknown at once, for a manager, never asked for ever', async () => {
    const w = await owing()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { 'zOwed.attemptedAt': new Date() } }).exec()
    let zRuns = 0
    registerPrinter(w.deviceId, noReadsDriver(async () => { zRuns++; return { reportNumber: '9', dateTime: new Date(), totalSales: 0, totalReturns: 0, receiptCount: 0 } }))
    try {
      const first = await printOwedZ(w.deviceId)
      expect(first.printed).toBe(false)
      expect(first.refusal).toMatchObject({ code: 'z_owed', reason: 'unknown' })
      expect((await sessionOf(w.sessionId)).zOwed.state).toBe('unknown')
      expect(zRuns).toBe(0)
      // A manager's word ends it.
      expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, { printed: true })).status).toBe(200)
      expect((await sessionOf(w.sessionId)).fiscalStatus).toBe('closed')
      expect(zRuns).toBe(0)
    } finally {
      unregisterPrinter(w.deviceId)
    }
  })

  it('only a manager prints it by hand', async () => {
    const w = await owing()
    const r = await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, {}, undefined, await w.tokenAs('accountant'))
    expect(r.status).toBe(403)
  })
})

describe('what says a Z cannot have printed (FR-9.11)', () => {
  it('a refusal the older drivers make clear: a Tremol NAK, a command refused before it was written', () => {
    for (const said of ['Tremol NAK: command rejected', 'Not connected to fiscal device', 'Not connected to Tremol device', 'Fiscal device not connected', 'Failed to send fiscal command: closed']) {
      expect(zMayHavePrinted(new Error(said))).toBe(false)
    }
    for (const said of ['Fiscal device timeout', 'Fiscal bridge disconnected', 'Bridge disconnected', 'Invalid Datecs response: missing frame delimiters']) {
      expect(zMayHavePrinted(new Error(said))).toBe(true)
    }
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
