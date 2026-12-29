import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn, setSystemTime } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { forgetDevices, reconnect, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'
import { draftOf, gate, pay, send, until } from '../helpers/receipt-world'
import { orgYearNow, createTestAccount, createTestContact, createTestFiscalDevice } from '../helpers/factories'
import { AUTO_CLOSE_TURN_WAIT_MS, autoCloseTick, closeMomentInWindow, lastCloseMoment } from 'api/src/invoicing/lib/session-auto-close'
import {
  closeSession, autoClosable, CLOSE_INTERRUPTED_ERROR, CLOSE_LEASE_MS, CLOSE_NOT_RECORDED_ERROR, CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR, CLOSE_NOT_RECORDED_Z_ON_DEVICE_ERROR,
  OWED_Z_LEASE_MS, Z_NOT_RECORDED, lgrsZOf, reopenDeadClose,
} from 'api/src/invoicing/lib/session-close'
import { noteReceiptCommand } from 'fiscal/receipt-left'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { REPORT_UNREADABLE } from 'services/biz/cash-register/session-report'
import { OwedZOpenerError, RECONNECT_DELAY_MS, judgeLostZ, printOwedZ, printOwedZOfDevice, zMayHavePrinted, zRefusedMidPrint } from 'api/src/invoicing/lib/owed-z'
import { fiscalDeviceController } from 'api/src/controllers/fiscal-device.controller'
import { EltradeError, EltradeFiscalPrinter } from 'fiscal/eltrade'
import { TremolRefusedError, parseTremolResponse } from 'fiscal/tremol'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { DeviceBusyError, deviceTurn } from 'fiscal/device-turn'
import { drainPostings } from 'services/biz/postings/posting.service'
import { asRun } from 'services/scheduler/run-signal'
import { haltSchedulers, pauseSchedulers, resumeSchedulers, stopSchedulers } from 'services/scheduler/registry'
import { fiscalFailure } from 'fiscal/errors'
import { receiptRefusalKey, receiptRefusalMessage, sessionReportError } from 'ui-shared/cash-register/receipt-refusal'
import { config } from 'config'
import { AuditLog, FiscalDevice, FiscalPresence, Invoice, Journal, Org, OrgHome, POSSession, PostingJob, Sequence } from 'db/models'
import { HomeElsewhereError, forgetAllHomes } from 'db/home/home'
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
beforeAll(async () => { await setupTestDB(); app = tillApp().use(fiscalDeviceController) as unknown as Elysia })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { forgetDevices(); await clearCollections() })

const sessionOf = (id: string): Promise<any> => POSSession.findById(id).lean().exec()
/** The trail's entries of a session, by action. */
const audits = (w: TillWorld, action: string | string[]) =>
  AuditLog.countDocuments({ orgId: w.org._id, entityType: 'pos_session', entityId: { $in: idOf(w) }, action: { $in: [action].flat() } }).exec()
/** The entity id as the trail stores it: `entityId` is Mixed, and a writer may store either. */
const idOf = (w: TillWorld) => [w.sessionId, new mongoose.Types.ObjectId(w.sessionId)]
const zs = (w: TillWorld) => w.sim!.reports.filter(r => r.cmd === Z && (r.data === '' || r.data.startsWith('0'))).length
/** The Z the device was asked for, refused or not: a door that refuses asks once, and the document has no turn. */
const zAsked = (w: TillWorld) => w.sim!.asked.filter(c => c.cmd === Z).length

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

/**
 * ⚠ Waits out the look for an owed Z that the world's own registration started, `RECONNECT_DELAY_MS` later
 * (`owed-z.ts#installOwedZ`), so that it has run before the session owes. Left to run later, on a fast machine it landed
 * after `reconnect`, one look more than the test knew of: it was the refusal the test waited for, and the reconnect's own
 * look came after it, printing the Z as the system once the test had put the device right (a manager's press then named
 * no user on the trail, #1380's CI), or asking for it once more (`zAsked` one too many, #1382's CI).
 */
const pastTheWorldsLook = () => new Promise(r => setTimeout(r, RECONNECT_DELAY_MS + 500))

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

/** A Tremol's ACK frame with its two status bytes, its checksum as the protocol computes it (`unit/tremol-ack-status`). */
function tremolAck(ste1: number, ste2: number): Buffer {
  const nbl = 0x21
  const xor = nbl ^ ste1 ^ ste2
  return Buffer.from([0x06, nbl, ste1, ste2, ((xor >> 4) & 0x0F) + 0x30, (xor & 0x0F) + 0x30, 0x0A])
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

  it('#1283: a pass at work when a handover\'s pause comes begins no further close, and no Z; the pass comes again', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const run = { signal: AbortSignal.abort(), cut: false }
    expect((await asRun(run, () => autoCloseTick(AFTER_TIME))).outcomes).toEqual([])
    expect({ status: (await sessionOf(w.sessionId)).status, asked: zAsked(w), again: run.cut }).toEqual({ status: 'open', asked: 0, again: true })
    expect((await autoCloseTick(AFTER_TIME)).outcomes.map(o => o.closed)).toEqual([true])
    expect(zs(w)).toBe(1)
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

  it('a Z the older drivers clearly never sent is owed plainly; one their device did not take (a Tremol NAK) is a person\'s (z_not_run)', async () => {
    // The command refused before it was written: the device is not online, and the Z is owed plainly, never `unknown`.
    const w = await world()
    unregisterPrinter(w.deviceId)
    registerPrinter(w.deviceId, noReadsDriver(async () => { throw new Error('Failed to send fiscal command: socket closed') }))
    try {
      expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
      const s = await sessionOf(w.sessionId)
      expect(s.zOwed.state).toBe('owed')
      expect(s.zOwed.attemptedAt).toBeUndefined()
    } finally {
      unregisterPrinter(w.deviceId)
    }
    // A NAK: the frame was not taken, and the Z never ran. Not owed: left open for a person (#1349, fourth review), under
    // its own reason: the device did not refuse the Z (fifth review).
    const v = await world()
    unregisterPrinter(v.deviceId)
    registerPrinter(v.deviceId, noReadsDriver(async () => { throw new Error('Tremol NAK: command rejected') }))
    try {
      expect((await autoCloseTick(AFTER_TIME)).outcomes.filter(o => o.sessionId === v.sessionId))
        .toEqual([{ sessionId: v.sessionId, closed: false, reason: 'z_not_run' }])
      const s = await sessionOf(v.sessionId)
      expect(s.status).toBe('open')
      expect(s.zOwed).toBeUndefined()
      expect(s.autoCloseLeft.reason).toBe('z_not_run')
    } finally {
      unregisterPrinter(v.deviceId)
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

  it('a device that answers and refuses the Z: the session stays open, a person\'s, and the till keeps selling (fourth review)', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    // The device is online and refuses the Z clearly (not allowed now: no paper or printer state).
    w.sim!.refuseZ = true
    const { outcomes } = await autoCloseTick(AFTER_TIME)
    expect(outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_refused' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
    expect(s.autoClosedAt).toBeUndefined()
    expect(s.fiscalStatus).toBe('failed')
    expect(s.zNotRun).toBeUndefined()
    expect(s.autoCloseLeft).toMatchObject({ reason: 'device_refused' })
    expect(s.autoCloseLeft.error).toBeTruthy()
    // The device is not flipped to `error` by an automatic refusal: the till keeps selling on it (fifth review).
    expect(((await FiscalDevice.findById(w.deviceId).lean().exec()) as any).status).not.toBe('error')
    await until(async () => (await audits(w, 'auto_close_left')) === 1, 'the trail says it was left for a person')
    // A person's from now on: no pass tries it again, even with the device put right.
    w.sim!.refuseZ = false
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)
    // The till keeps selling, and a person closes it with its Z; the mark goes with the close.
    expect((await w.sell(1)).status).toBe(200)
    const closed = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 136 } })
    expect(closed.status).toBe(200)
    expect(zs(w)).toBe(1)
    expect((await sessionOf(w.sessionId)).autoCloseLeft).toBeUndefined()
  })
})

describe('an owed Z prints once, when its device is back, before its next receipt (FR-9.12)', () => {
  /** Closed by itself with its device away; its holder not back yet. */
  async function owing(o: Parameters<typeof world>[0] = {}) {
    const w = await world(o)
    await pastTheWorldsLook()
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

  it('#1283: a device held again in a handover\'s pause: not then, once after it, and never once the stop began', async () => {
    const w = await owing()
    try {
      pauseSchedulers()
      reconnect(w)
      reconnect(w)
      await new Promise(r => setTimeout(r, RECONNECT_DELAY_MS + 500))
      expect({ asked: zAsked(w), status: (await sessionOf(w.sessionId)).fiscalStatus }).toEqual({ asked: 0, status: 'owed' })
      resumeSchedulers()
      await until(async () => (await sessionOf(w.sessionId)).fiscalStatus === 'closed', 'the owed Z printed after the pause')
      await new Promise(r => setTimeout(r, 1_500))
      expect(zs(w)).toBe(1)

      const v = await owing()
      reconnect(v)
      haltSchedulers()
      await new Promise(r => setTimeout(r, RECONNECT_DELAY_MS + 500))
      expect({ asked: zAsked(v), status: (await sessionOf(v.sessionId)).fiscalStatus }).toEqual({ asked: 0, status: 'owed' })
    } finally {
      stopSchedulers()
    }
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
    w.sim!.refuseZ = true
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

    w.sim!.refuseZ = false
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
    w.sim!.refuseZ = true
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

describe('every door that prints gives way to an owed Z, with nothing written or drawn (FR-9.12, second review)', () => {
  const YEAR = orgYearNow('Europe/Sofia') // this file's world is a Sofia org (#1442)
  /** What a refused document must leave as it was: the documents, and every number and УНП counter. */
  async function footprint(w: TillWorld) {
    return {
      documents: await Invoice.countDocuments({ orgId: w.org._id }).exec(),
      counters: (await Sequence.find({ orgId: w.org._id }).lean().exec() as any[]).map(s => `${s.prefix}:${s.year}:${s.lastNumber}`).sort(),
    }
  }
  /** What `run` writes as a document, refused or not: a door that refuses writes none. */
  async function written<T>(run: () => Promise<T>): Promise<[T, number]> {
    const create = spyOn(Invoice, 'create')
    try {
      const r = await run()
      return [r, create.mock.calls.length]
    } finally {
      create.mockRestore()
    }
  }
  /** The door's own look finds nothing owed (the device came back between the door and the turn): the turn meets it. */
  function doorSeesNothing() {
    const exists = POSSession.exists.bind(POSSession)
    return spyOn(POSSession, 'exists').mockImplementation(((filter: any, ...rest: any[]) =>
      filter?.['zOwed.deviceId'] ? { exec: async () => null } : (exists as any)(filter, ...rest)) as any)
  }
  /** Closed by itself owing its Z; the device back, refusing it clearly (not allowed now); a new session open on the warehouse. */
  async function refusing(first?: (w: TillWorld) => Promise<void>) {
    const w = await world()
    await pastTheWorldsLook()
    await first?.(w)
    // By card: the owed Z empties the device's cash, and a device refuses a cash refund above what it holds.
    const sold = await w.sell(2, { method: 'card' })
    expect(sold.status).toBe(200)
    const saleId = String(sold.json.transaction.id)
    away(w)
    await autoCloseTick(AFTER_TIME)
    expect((await sessionOf(w.sessionId)).fiscalStatus).toBe('owed')
    w.sim!.refuseZ = true
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.error, 'the reconnect tried and was refused')
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    expect(opened.status).toBe(200)
    const next = String(opened.json.session.id ?? opened.json.session._id)
    w.sim!.executed.length = 0
    w.sim!.asked.length = 0
    return { w, saleId, next }
  }
  /** Nothing of a storno: no document (voided or not), and the sale holds no claim. */
  async function noStorno(w: TillWorld, saleId: string) {
    expect(await Invoice.countDocuments({ orgId: w.org._id, type: 'cash_storno' }).exec()).toBe(0)
    const sale: any = await Invoice.findById(saleId).lean().exec()
    expect(sale.register?.stornoedBy ?? []).toEqual([])
  }
  /** Once the Z prints, the storno takes the next number and the next УНП: the refusal spent neither. */
  async function nextNumbersAfter(w: TillWorld, run: () => Promise<{ status: number; json: any }>) {
    w.sim!.refuseZ = false
    const done = await run()
    expect({ status: done.status, body: done.status === 200 ? null : done.json }).toEqual({ status: 200, body: null })
    const storno: any = await Invoice.findById(done.json.transaction?.id ?? done.json.document?.id).lean().exec()
    expect(storno.invoiceNumber).toBe(`CS-${YEAR}-00002`)
    expect(storno.register.unp).toBe('ED123456-0001-0000002')
    expect(zs(w)).toBe(1)
  }

  it('a till storno: refused at its door as z_owed, then the Z first and the storno with the next number and УНП', async () => {
    const { w, saleId, next } = await refusing()
    const body = { originalTransactionId: saleId, reason: 'customer_return' }
    const [r, writes] = await written(() => w.call('POST', `/trade/pos/session/${next}/storno`, body, 'storno-door'))
    expect(writes).toBe(0)
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
    expect(receiptRefusalKey(r.json)).toBe('cashRegister.receipt.zOwedFailed')
    await noStorno(w, saleId)
    expect(zAsked(w)).toBe(1) // the door asked for the Z; nothing of the storno had a turn
    await nextNumbersAfter(w, () => w.call('POST', `/trade/pos/session/${next}/storno`, body, 'storno-door-2'))
  })

  it('a journal storno: refused at its door as z_owed', async () => {
    const { w, saleId, next } = await refusing()
    const [r, writes] = await written(() => w.call('POST', `/cash-register/documents/${saleId}/storno`, { reason: 'customer_return', sessionId: next }, 'journal-door'))
    expect(writes).toBe(0)
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('z_owed')
    await noStorno(w, saleId)
    expect(zAsked(w)).toBe(1)
  })

  it('a storno whose own turn meets the owed Z gives way as z_owed: no voided storno, no number, no УНП', async () => {
    const { w, saleId, next } = await refusing()
    const door = doorSeesNothing()
    let r: { status: number; json: any }
    try {
      r = await w.call('POST', `/trade/pos/session/${next}/storno`, { originalTransactionId: saleId, reason: 'customer_return' }, 'storno-turn')
    } finally {
      door.mockRestore()
    }
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
    await noStorno(w, saleId)
    await nextNumbersAfter(w, () => w.call('POST', `/trade/pos/session/${next}/storno`, { originalTransactionId: saleId, reason: 'customer_return' }, 'storno-turn-2'))
  })

  it('an X report refused for an owed Z says z_owed, not a device busy with another document', async () => {
    const { w, next } = await refusing()
    const r = await w.call('POST', `/trade/pos/session/${next}/device-report`, { kind: 'x' })
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
  })

  it('a person\'s close meeting the owed Z answers z_owed, not a sale printing on the device', async () => {
    const { w, next } = await refusing()
    const r = await w.call('POST', `/trade/pos/session/${next}/close`, { counted: { cash: 0 } })
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
    expect((await sessionOf(next)).status).toBe('open')
  })

  it('the back-office sale and the counter receipt are refused at their doors as z_owed, nothing written', async () => {
    const { w } = await refusing()
    const sales = await Invoice.countDocuments({ orgId: w.org._id }).exec()
    const [r, writes] = await written(() => w.cashierBackOfficeSale(1))
    expect(writes).toBe(0)
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('z_owed')
    expect(zAsked(w)).toBe(1) // the door asked for the Z; nothing of the sale had a turn
    expect(await Invoice.countDocuments({ orgId: w.org._id }).exec()).toBe(sales)

    const contact = await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any)
    const draft = await w.call('POST', '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: String(contact._id), issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
      lines: [{ productId: String(w.product._id), warehouseId: String(w.warehouse._id), description: 'Болт', quantity: 1, unit: 'бр.', unitPrice: 10, taxRate: 20, taxAmount: 2, lineTotal: 12 }],
      subtotal: 10, taxTotal: 2, total: 12, paymentMethod: 'cash',
    })
    expect(draft.status).toBe(200)
    const id = String(draft.json.invoice.id)
    const [paid, receiptWrites] = await written(async () => {
      const sent = await w.call('POST', `/invoices/${id}/send`, {})
      return sent.status === 409 ? sent : w.call('POST', `/invoices/${id}/payments`, { date: new Date().toISOString().slice(0, 10), amount: 12, method: 'cash' })
    })
    expect(receiptWrites).toBe(0)
    expect(paid.status).toBe(409)
    expect(paid.json.code).toBe('z_owed')
    expect(zAsked(w)).toBe(2)
    expect(await Invoice.countDocuments({ orgId: w.org._id, type: 'payment_receipt' }).exec()).toBe(0)
  })

  it('a counter refund is refused at its door as z_owed: no storno, no number, no УНП', async () => {
    let note = ''
    const { w } = await refusing(async (w) => {
      // A cash invoice paid at the counter, its receipt printed, and a credit note of it: issuing the note refunds.
      const inv = await draftOf(w)
      expect((await send(w, inv.id)).status).toBe(200)
      note = (await draftOf(w, { type: 'credit_note', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })).id
    })
    const before = await footprint(w)
    const [r, writes] = await written(() => send(w, note))
    expect(writes).toBe(0)
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
    expect(await Invoice.countDocuments({ orgId: w.org._id, type: 'payment_storno' }).exec()).toBe(0)
    expect(await footprint(w)).toEqual(before)
    expect(zAsked(w)).toBe(1)
  })

  it('a payment receipt whose own turn meets the owed Z gives way as z_owed: no receipt, no number, nothing held', async () => {
    const { w } = await refusing()
    const inv = await draftOf(w, { method: 'bank_transfer' })
    expect((await send(w, inv.id)).status).toBe(200)
    const before = await footprint(w)
    const door = doorSeesNothing()
    let r: { status: number; json: any }
    try {
      r = await pay(w, inv.id, 24)
    } finally {
      door.mockRestore()
    }
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
    expect(await footprint(w)).toEqual(before)
    // Nothing holds the invoice: once the Z prints, the receipt takes it.
    w.sim!.refuseZ = false
    expect((await pay(w, inv.id, 24)).status).toBe(200)
    expect(await Invoice.countDocuments({ orgId: w.org._id, type: 'payment_receipt' }).exec()).toBe(1)
    expect(zs(w)).toBe(1)
  })

  it('a session report reprinted on a device that owes a Z says z_owed, not the English of a failed print', async () => {
    const { w, next } = await refusing()
    const r = await w.call('POST', `/trade/pos/session/${next}/report/print`, {})
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
    expect(receiptRefusalKey(r.json)).toBe('cashRegister.receipt.zOwedFailed')
  })
})

describe('the automatic close after the second review (FR-9.11)', () => {
  it('its own Z that lost its answer keeps the attempt: the next look judges it, and no second Z prints', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    w.sim!.dropAfter = Z
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed.attemptedAt).toBeTruthy()
    expect(s.zOwed.registersBefore).toBeGreaterThan(0)
    expect(zs(w)).toBe(1)
    reconnect(w)
    await until(async () => (await sessionOf(w.sessionId)).fiscalStatus === 'closed', 'the next look found it printed')
    expect((await sessionOf(w.sessionId)).zOwed.state).toBe('printed')
    expect(zs(w)).toBe(1)
  })

  it('a Z that lost its answer, then a close that could not be recorded: a person\'s, told first, and one Z at most', async () => {
    const w = await world()
    await postingOn(w)
    w.sim!.dropAfter = Z
    const dies = spyOn(PostingJob, 'updateOne').mockImplementation((() => { throw new Error('the database went away') }) as any)
    try {
      expect((await autoCloseTick(AFTER_TIME)).outcomes[0]).toMatchObject({ sessionId: w.sessionId, closed: false })
    } finally {
      dies.mockRestore()
    }
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zInDoubtAt).toBeTruthy()
    expect(s.zOwed).toBeUndefined()
    reconnect(w)
    for (let pass = 0; pass < 3; pass++) expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(1)
    // The first person to press Close is told the Z may have printed; then it is theirs to close.
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })).json.code).toBe('close_interrupted')
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 }, closeWithoutFiscal: true })).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('a failed close an older release left is a person\'s; one this release marked as never run is closed', async () => {
    const w = await world()
    // As master left it: a Z that timed out, with no mark.
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalStatus: 'failed', fiscalError: 'Fiscal device timeout' } }).exec()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    // A mark for another error is no mark for this one.
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { zNotRun: { at: new Date(), error: 'Out of paper' } } }).exec()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)

    // A person's close the device clearly refused (not allowed now, no paper or printer state): marked, and the pass closes it with its Z.
    await POSSession.updateOne({ _id: w.sessionId }, { $unset: { fiscalStatus: 1, fiscalError: 1, zNotRun: 1 } }).exec()
    w.sim!.refuseZ = true
    const refused = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })
    expect(refused.status).toBe(503)
    const marked = await sessionOf(w.sessionId)
    expect(marked.fiscalStatus).toBe('failed')
    expect(marked.zNotRun.error).toBe(marked.fiscalError)
    w.sim!.refuseZ = false
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
    expect(zs(w)).toBe(1)
  })

  it('its own close that died in the Z is put back by the pass, a person\'s, who is told first', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control', autoCloseClaimedAt: new Date(), closeLeaseUntil: new Date(Date.now() - 60_000) } }).exec()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zInDoubtAt).toBeTruthy()
    expect(s.closeInterruptedUntold).toBe(true)
    await until(async () => (await audits(w, 'close_interrupted')) === 1, 'the trail')
    expect(zs(w)).toBe(0)
    const told = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })
    expect(told.status).toBe(409)
    expect(told.json.code).toBe('close_interrupted')
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })).status).toBe(200)
    // One still within its lease is left: it may be printing.
    const v = await world()
    await POSSession.updateOne({ _id: v.sessionId }, { $set: { status: 'closing_control', autoCloseClaimedAt: new Date(), closeLeaseUntil: new Date(Date.now() + 60_000) } }).exec()
    await autoCloseTick(AFTER_TIME)
    expect((await sessionOf(v.sessionId)).status).toBe('closing_control')
  })

  it('a person whose close the automatic close won is told so by a code the page maps', async () => {
    const w = await world()
    await autoCloseTick(AFTER_TIME)
    const r = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('session_closed_automatically')
    const key = receiptRefusalKey(r.json)
    expect(key).toBe('pos.close.closedAutomatically')
    for (const loc of LOCALES) expect(typeof textOf(catalogue(loc), key!)).toBe('string')
    // While it holds the claim, too.
    const v = await world()
    await POSSession.updateOne({ _id: v.sessionId }, { $set: { status: 'closing_control', autoCloseClaimedAt: new Date(), closeLeaseUntil: new Date(Date.now() + 60_000) } }).exec()
    const s: any = await POSSession.findById(v.sessionId).lean().exec()
    const held = await closeSession({
      orgId: v.orgId, id: v.sessionId, session: { ...s, status: 'open' }, user: { id: String(v.user._id) }, body: { counted: { cash: 1 } }, isManager: true,
      status: (code: number, body: any) => ({ refused: code, body }),
    })
    // Being closed, not closed: the close may yet give way, and the session be open again (third review).
    expect(held).toMatchObject({ refused: 400, body: { code: 'session_closing_automatically' } })
    const closing = receiptRefusalKey((held as any).body)
    expect(closing).toBe('pos.close.closingAutomatically')
    for (const loc of LOCALES) expect(typeof textOf(catalogue(loc), closing!)).toBe('string')
  })

  it('an org homed elsewhere is not touched', async () => {
    const w = await world()
    await OrgHome.create({ orgId: w.org._id, home: 'node-shop-1', epoch: 1, state: 'active' } as any)
    forgetAllHomes()
    try {
      expect(await autoCloseTick(AFTER_TIME)).toEqual({ orgs: 0, outcomes: [] })
      expect((await sessionOf(w.sessionId)).status).toBe('open')
    } finally {
      forgetAllHomes()
    }
  })

  it('a device another process holds is that process\'s to close on: the session waits', async () => {
    const w = await world()
    away(w)
    await FiscalPresence.create({
      orgId: w.org._id, deviceNumber: 'ED123456', deviceId: w.deviceId, kind: 'user', label: 'another till', podId: 'another-pod',
      connId: 'c1', connectedAt: new Date(), heartbeatAt: new Date(),
    } as any)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'held_elsewhere' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
  })
})

describe('the owed Z by hand (FR-9.12, second review)', () => {
  it('an id that is no session\'s is 404', async () => {
    const w = await world()
    const r = await w.call('POST', '/trade/pos/session/not-an-id/owed-z', {})
    expect(r.status).toBe(404)
  })

  it('settled by hand while it prints, the session keeps the Z\'s answer', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    await autoCloseTick(AFTER_TIME)
    const held = gate()
    let reached = false
    reconnect(w)
    w.sim!.beforeCommand = cmd => {
      if (cmd !== Z) return undefined
      reached = true
      return held.closed
    }
    await until(() => reached, 'the owed Z reached the device')
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/owed-z`, { printed: true })).status).toBe(200)
    held.open()
    // The Z's answer, then its number in the stored report, written right after it.
    await until(async () => !!(await sessionOf(w.sessionId)).report?.zReportNumber, 'the Z\'s answer kept')
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed.state).toBe('settled')
    expect(s.zReport?.raw).toBeTruthy()
    // Its stored report names the Z too (fourth review).
    expect(s.report?.zReportNumber).toBe(s.zReportNumber)
    expect(zs(w)).toBe(1)
  })
})

describe('the automatic close after the third review (FR-9.11, FR-9.12)', () => {
  it('a person\'s close whose Z lost its answer, landing between the pass\'s read and its claim: one Z, the session a person\'s', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    // The pass reads its list; just before it claims, the cashier presses Close and the Z's answer is lost.
    const claim = POSSession.findOneAndUpdate.bind(POSSession)
    let read = false
    const between = spyOn(POSSession, 'findOneAndUpdate').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      if (read || filter?.status !== 'open' || !update?.$set?.autoCloseClaimedAt) return (claim as any)(filter, update, ...rest)
      read = true
      return {
        exec: async () => {
          w.sim!.dropAfter = Z
          expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 124 } })).status).toBe(503)
          reconnect(w)
          return (claim as any)(filter, update, ...rest).exec()
        },
      }
    }) as any)
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      between.mockRestore()
    }
    expect(read).toBe(true)
    expect(pass.outcomes).toEqual([expect.objectContaining({ sessionId: w.sessionId, closed: false })])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zInDoubtAt).toBeTruthy()
    expect(s.autoClosedAt).toBeUndefined()
    expect(zs(w)).toBe(1)
  })

  it('a person whose route read the session closing, before the automatic close put it back in doubt, is told', async () => {
    const w = await world()
    const asRead: any = { ...(await POSSession.findById(w.sessionId).lean().exec()), status: 'closing_control' }
    // The automatic close's Z lost its answer and its close could not be recorded: open, in doubt, nobody told.
    await POSSession.updateOne({ _id: w.sessionId }, {
      $set: { fiscalStatus: 'failed', fiscalError: CLOSE_INTERRUPTED_ERROR, zInDoubtAt: new Date(), closeInterruptedUntold: true },
    }).exec()
    const pressed = await closeSession({
      orgId: w.orgId, id: w.sessionId, session: asRead, user: { id: String(w.user._id) }, body: { counted: { cash: 100 } }, isManager: true,
      status: (code: number, body: any) => ({ refused: code, body }),
    })
    expect(pressed).toMatchObject({ refused: 409, body: { code: 'close_interrupted' } })
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.closeInterruptedUntold).toBeUndefined()
    expect(zs(w)).toBe(0)
    // Told once: the next press is theirs.
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('in a warehouse with two devices the Z is owed on the one the session printed on; on both, a person closes it', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    // A second device in the warehouse, the newest: the one a close of the warehouse takes first with neither held.
    const other = await createTestFiscalDevice(w.org._id, w.warehouse._id, { deviceNumber: 'ED654321', manufacturer: 'eltrade', isActive: true } as any)
    away(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    const s = await sessionOf(w.sessionId)
    expect(String(s.zOwed.deviceId)).toBe(w.deviceId)
    expect(String(s.fiscalDeviceId)).toBe(w.deviceId)

    // Documents on both devices: not one device, so not the automatic close's.
    const v = await world()
    const sold = await v.sell(2)
    expect(sold.status).toBe(200)
    await createTestFiscalDevice(v.org._id, v.warehouse._id, { deviceNumber: 'ED777777', manufacturer: 'eltrade', isActive: true } as any)
    expect((await v.sell(1)).status).toBe(200)
    await Invoice.updateOne({ _id: sold.json.transaction.id }, { $set: { 'register.fiscalDeviceNumber': 'ED777777' } }).exec()
    away(v)
    const pass = await autoCloseTick(AFTER_TIME)
    expect(pass.outcomes.filter(o => o.sessionId === v.sessionId)).toEqual([{ sessionId: v.sessionId, closed: false, reason: 'device_ambiguous' }])
    const left = await sessionOf(v.sessionId)
    expect(left.status).toBe('open')
    expect(left.zOwed).toBeUndefined()
    expect(String(other._id)).not.toBe(w.deviceId)
  })

  it('a keyless storno whose turn meets the owed Z leaves no gap in CS: the next storno takes the next number', async () => {
    const YEAR = orgYearNow('Europe/Sofia') // this file's world is a Sofia org (#1442)
    const w = await world()
    await pastTheWorldsLook()
    const sold = await w.sell(2, { method: 'card' })
    expect(sold.status).toBe(200)
    const saleId = String(sold.json.transaction.id)
    away(w)
    await autoCloseTick(AFTER_TIME)
    w.sim!.refuseZ = true
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.error, 'the reconnect tried and was refused')
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    const next = String(opened.json.session.id ?? opened.json.session._id)
    const body = { originalTransactionId: saleId, reason: 'customer_return' }
    // The door's look finds nothing owed (the device came back between the door and the turn): the turn meets it.
    const exists = POSSession.exists.bind(POSSession)
    const door = spyOn(POSSession, 'exists').mockImplementation(((filter: any, ...rest: any[]) =>
      filter?.['zOwed.deviceId'] ? { exec: async () => null } : (exists as any)(filter, ...rest)) as any)
    let r: { status: number; json: any }
    try {
      r = await w.call('POST', `/trade/pos/session/${next}/storno`, body)
    } finally {
      door.mockRestore()
    }
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'z_owed', reason: 'failed' })
    expect(await Invoice.countDocuments({ orgId: w.org._id, type: 'cash_storno' }).exec()).toBe(0)
    w.sim!.refuseZ = false
    const done = await w.call('POST', `/trade/pos/session/${next}/storno`, body)
    expect(done.status).toBe(200)
    const storno: any = await Invoice.findById(done.json.transaction.id).lean().exec()
    expect(storno.invoiceNumber).toBe(`CS-${YEAR}-00002`)
    expect(storno.register.unp).toBe('ED123456-0001-0000002')
    expect(zs(w)).toBe(1)
  })

  it('the device page\'s Z on a device that owes one is the owed Z: it prints once, and settles it', async () => {
    const w = await world()
    await pastTheWorldsLook()
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    await autoCloseTick(AFTER_TIME)
    w.sim!.refuseZ = true
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.error, 'the reconnect tried and was refused')
    // Every look a registration started has run, refused: the world's own registration starts one too, and on a fast
    // machine it can be the look that was refused, leaving the reconnect's to print the Z before the page's.
    await new Promise(r => setTimeout(r, RECONNECT_DELAY_MS + 500))
    w.sim!.refuseZ = false
    const r = await w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, { confirmed: true })
    expect(r.status).toBe(200)
    const number = (await sessionOf(w.sessionId)).sessionNumber
    expect(r.json.owedZ).toEqual({ sessions: [number], found: false })
    expect(r.json.zReport).toBeTruthy()
    const s = await sessionOf(w.sessionId)
    expect(s.fiscalStatus).toBe('closed')
    expect(s.zOwed.state).toBe('printed')
    expect(String(s.zOwed.settledBy)).toBe(String(w.user._id))
    expect(zs(w)).toBe(1)
    for (const loc of LOCALES) expect(String(textOf(catalogue(loc), 'pos.device.reports.zOwedSettled'))).toContain('{sessions}')
    // Owing nothing, the page's Z is its own.
    expect((await w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, { confirmed: true })).json.owedZ).toBeUndefined()
    expect(zs(w)).toBe(2)
  })

  it('a receipt at issue whose turn meets the owed Z says so by its code, not by the English of receiptError', async () => {
    const w = await world()
    await pastTheWorldsLook()
    expect((await w.sell(2, { method: 'card' })).status).toBe(200)
    away(w)
    await autoCloseTick(AFTER_TIME)
    w.sim!.refuseZ = true
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.error, 'the reconnect tried and was refused')
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    expect(opened.status).toBe(200)
    const inv = await draftOf(w, { method: 'cash' })
    const exists = POSSession.exists.bind(POSSession)
    const door = spyOn(POSSession, 'exists').mockImplementation(((filter: any, ...rest: any[]) =>
      filter?.['zOwed.deviceId'] ? { exec: async () => null } : (exists as any)(filter, ...rest)) as any)
    let r: { status: number; json: any }
    try {
      r = await send(w, inv.id)
    } finally {
      door.mockRestore()
    }
    expect(r.status).toBe(200)
    expect(r.json.receiptError).toBeTruthy()
    expect(r.json.receiptCode).toBe('z_owed')
    expect(r.json.receiptRefusal).toMatchObject({ code: 'z_owed', reason: 'failed', sessions: [(await sessionOf(w.sessionId)).sessionNumber] })
    expect(receiptRefusalKey(r.json.receiptRefusal)).toBe('cashRegister.receipt.zOwedFailed')
  })

  it('an owed Z first in a close\'s turn: the lease covers both Zs and is renewed after the owed one (a fake clock)', async () => {
    const w = await world()
    await pastTheWorldsLook()
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    await autoCloseTick(AFTER_TIME)
    w.sim!.refuseZ = true
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.error, 'the reconnect tried and was refused')
    w.sim!.refuseZ = false
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    const next = String(opened.json.session.id ?? opened.json.session._id)
    await POSSession.updateOne({ _id: next }, { $set: { openedAt: OPENED } }).exec()
    const owedZ = gate()
    const ownZ = gate()
    let zsAsked = 0
    w.sim!.beforeCommand = cmd => {
      if (cmd !== Z) return undefined
      zsAsked++
      return zsAsked === 1 ? owedZ.closed : ownZ.closed
    }
    const start = Date.now()
    const closing = autoCloseTick(AFTER_TIME)
    try {
      await until(() => zsAsked === 1, 'the owed Z went first in the close\'s turn')
      // Past the lease of one Z, while the owed one prints: the close is alive.
      setSystemTime(new Date(start + CLOSE_LEASE_MS + 1_000))
      await autoCloseTick(AFTER_TIME)
      expect((await sessionOf(next)).status).toBe('closing_control')
      owedZ.open()
      await until(() => zsAsked === 2, 'the close\'s own Z')
      // Past the lease as extended before the turn: renewed after the owed Z, it is alive still.
      setSystemTime(new Date(start + CLOSE_LEASE_MS + OWED_Z_LEASE_MS + 2_000))
      await autoCloseTick(AFTER_TIME)
      expect((await sessionOf(next)).status).toBe('closing_control')
      ownZ.open()
    } finally {
      owedZ.open()
      ownZ.open()
      setSystemTime()
    }
    expect((await closing).outcomes.filter(o => o.sessionId === next)).toEqual([{ sessionId: next, closed: true, fiscalStatus: 'closed' }])
    const s = await sessionOf(next)
    expect(s.zInDoubtAt).toBeUndefined()
    expect((await sessionOf(w.sessionId)).fiscalStatus).toBe('closed')
    expect(zs(w)).toBe(2)
  })

  it('its own close that died is put back in an org that has turned the close off since', async () => {
    const w = await world({ enabled: false })
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control', autoCloseClaimedAt: new Date(), closeLeaseUntil: new Date(Date.now() - 60_000) } }).exec()
    expect(await autoCloseTick(AFTER_TIME)).toEqual({ orgs: 0, outcomes: [] })
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zInDoubtAt).toBeTruthy()
    expect(s.closeInterruptedUntold).toBe(true)
    expect(zs(w)).toBe(0)
  })

  it('a Z refused for no paper may have run: the automatic close keeps the attempt, unknown, for a manager', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    w.sim!.paper = false
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed.attemptedAt).toBeTruthy()
    expect(s.zOwed.registersBefore).toBeGreaterThan(0)
    expect(s.zOwed.state).toBe('unknown')
    // Nothing prints over it until a manager says.
    w.sim!.paper = true
    expect((await printOwedZ(w.deviceId)).refusal).toMatchObject({ code: 'z_owed', reason: 'unknown' })
    expect(zAsked(w)).toBe(1)
  })

  it('an owed Z refused for no paper at the device\'s return is unknown too, never a plain refusal printed again', async () => {
    const w = await world()
    await pastTheWorldsLook()
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    await autoCloseTick(AFTER_TIME)
    w.sim!.paper = false
    reconnect(w)
    await until(async () => !!(await sessionOf(w.sessionId)).zOwed?.error, 'the reconnect tried and was refused')
    const s = await sessionOf(w.sessionId)
    expect(s.zOwed.state).toBe('unknown')
    expect(s.zOwed.attemptedAt).toBeTruthy()
    w.sim!.paper = true
    expect((await printOwedZ(w.deviceId)).refusal).toMatchObject({ code: 'z_owed', reason: 'unknown' })
    expect(zAsked(w)).toBe(1)
  })

  it('a card-only day whose Z lost its answer: a counter that did not move is unknown, and no second Z prints', async () => {
    const w = await world({ openingBalance: 0 })
    expect((await w.sell(2, { method: 'card' })).status).toBe(200)
    w.sim!.dropAfter = Z
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    const owed = await sessionOf(w.sessionId)
    expect(owed.zOwed.attemptedAt).toBeTruthy()
    expect(owed.zOwed.registersBefore ?? 0).toBe(0)
    expect(owed.zOwed.counterBefore).toBeGreaterThanOrEqual(0)
    reconnect(w)
    await until(async () => (await sessionOf(w.sessionId)).zOwed?.state === 'unknown', 'the next look cannot judge it')
    await new Promise(r => setTimeout(r, 300))
    expect(zs(w)).toBe(1)
  })
})

describe('the automatic close after the fourth review (FR-9.11, FR-9.12)', () => {
  /** A second device in the warehouse, played by a simulator of its own, held here. Unregistered by the caller. */
  async function secondDevice(w: TillWorld, deviceNumber = 'ED654321') {
    const d = await createTestFiscalDevice(w.org._id, w.warehouse._id, {
      name: 'Eltrade B', deviceNumber, manufacturer: 'eltrade', connectionType: 'browser', status: 'online', isActive: true,
    } as any)
    const id = String(d._id)
    const sim = new EltradeSimulator()
    registerPrinter(id, new EltradeFiscalPrinter(sim.exchange, id))
    return { id, sim }
  }

  it('an owed Z refuses only its own device: D1 owes a Z nobody can judge, and a sale on D2 prints', async () => {
    const w = await world({ openingBalance: 0 })
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { 'zOwed.state': 'unknown', 'zOwed.attemptedAt': new Date() } }).exec()
    const d2 = await secondDevice(w)
    try {
      reconnect(w) // D1 is back, and its owed Z waits for a manager
      const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
      expect(opened.status).toBe(200)
      const next = String(opened.json.session.id ?? opened.json.session._id)
      const sold = await w.call('POST', `/trade/pos/session/${next}/transaction`, w.saleBody(1))
      expect({ status: sold.status, body: sold.status === 200 ? null : sold.json }).toEqual({ status: 200, body: null })
      const sale: any = await Invoice.findById(sold.json.transaction.id).lean().exec()
      expect(sale.register.fiscalDeviceNumber).toBe('ED654321')
      expect(sale.register.unp).toMatch(/^ED654321-/)
      expect(d2.sim.executed.length).toBeGreaterThan(0)
      // D1 itself still refuses, and prints nothing until a manager says.
      expect((await printOwedZ(w.deviceId)).refusal).toMatchObject({ code: 'z_owed', reason: 'unknown' })
      expect(zs(w)).toBe(0)
    } finally {
      unregisterPrinter(d2.id)
    }
  })

  it('the device\'s presence is read again right before the close owes: a bridge another pod took meanwhile, no Z owed', async () => {
    const w = await world()
    away(w)
    // The pass looked (nothing held the device) and claimed; then the bridge registers on another pod.
    const distinct = Invoice.distinct.bind(Invoice)
    let looks = 0
    const spy = spyOn(Invoice, 'distinct').mockImplementation(((...args: any[]) => {
      looks++
      if (looks === 2) {
        return { exec: async () => {
          await FiscalPresence.create({
            orgId: w.org._id, deviceNumber: 'ED123456', deviceId: w.deviceId, kind: 'user', label: 'another till', podId: 'another-pod',
            connId: 'c1', connectedAt: new Date(), heartbeatAt: new Date(),
          } as any)
          return (distinct as any)(...args).exec()
        } }
      }
      return (distinct as any)(...args)
    }) as any)
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      spy.mockRestore()
    }
    expect(looks).toBeGreaterThanOrEqual(2)
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'held_elsewhere' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(s.autoCloseClaimedAt).toBeUndefined()
  })

  it('the owed Z\'s session keeps its Z number in its stored report, for a reprint and the report\'s page', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    await autoCloseTick(AFTER_TIME)
    expect((await sessionOf(w.sessionId)).report?.zReportNumber).toBeUndefined()
    reconnect(w)
    // The session closed on it, then its stored report given the Z's number, right after.
    await until(async () => !!(await sessionOf(w.sessionId)).report?.zReportNumber, 'the owed Z printed on reconnect, its number in the report')
    const s = await sessionOf(w.sessionId)
    expect(s.fiscalStatus).toBe('closed')
    expect(s.zReportNumber).toBeTruthy()
    expect(s.report.zReportNumber).toBe(s.zReportNumber)
    const page = await w.call('GET', `/trade/pos/session/${w.sessionId}/report`)
    expect(page.status).toBe(200)
    expect(page.json.report.zReportNumber).toBe(s.zReportNumber)
  })

  it('a person\'s close whose hold another press took while it waited for the device says so, in four languages', async () => {
    const w = await world()
    const held = gate()
    const holder = deviceTurn(w.deviceId, () => held.closed)
    const pressed = w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })
    await until(async () => (await sessionOf(w.sessionId)).status === 'closing_control', 'the close holds the session and waits for its turn')
    // Its lease lapsed, and another press put the session back (`reopenDeadClose`).
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'open' }, $unset: { closeLeaseUntil: 1 } }).exec()
    held.open()
    await holder
    const r = await pressed
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('close_taken_over')
    const key = receiptRefusalKey(r.json)
    expect(key).toBe('pos.close.takenOver')
    for (const loc of LOCALES) {
      expect(typeof textOf(catalogue(loc), key!)).toBe('string')
      expect(typeof textOf(catalogue(loc), 'pos.close.takenOverTitle')).toBe('string')
    }
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    expect(zs(w)).toBe(0)
  })

  it('a Z that lost its answer, then a close that could not be recorded: nothing is written over a person who holds the session now', async () => {
    const w = await world()
    await postingOn(w)
    w.sim!.dropAfter = Z
    // The record fails; by the time the close puts the session back, a person's close holds it.
    const dies = spyOn(PostingJob, 'updateOne').mockImplementation((() => { throw new Error('the database went away') }) as any)
    const write = POSSession.updateOne.bind(POSSession)
    let tookOver = false
    const person = spyOn(POSSession, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      if (tookOver || filter?.status !== 'closing_control' || update?.$set?.fiscalError !== CLOSE_INTERRUPTED_ERROR) return (write as any)(filter, update, ...rest)
      tookOver = true
      return {
        exec: async () => {
          await (write as any)({ _id: w.sessionId }, { $set: { status: 'closing_control', closeLeaseUntil: new Date(Date.now() + 60_000) }, $unset: { autoCloseClaimedAt: 1 } }).exec()
          return (write as any)(filter, update, ...rest).exec()
        },
      }
    }) as any)
    try {
      expect((await autoCloseTick(AFTER_TIME)).outcomes[0]).toMatchObject({ sessionId: w.sessionId, closed: false })
    } finally {
      person.mockRestore()
      dies.mockRestore()
    }
    expect(tookOver).toBe(true)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closing_control')
    expect(s.closeInterruptedUntold).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect(s.fiscalDeviceId).toBeUndefined()
    expect(zs(w)).toBe(1)
  })

  it('two devices and nothing printed: a person\'s (device_ambiguous)', async () => {
    const w = await world({ openingBalance: 0 })
    expect((await sessionOf(w.sessionId)).deviceFloat?.deviceNumber).toBeUndefined()
    await createTestFiscalDevice(w.org._id, w.warehouse._id, { deviceNumber: 'ED654321', manufacturer: 'eltrade', isActive: true } as any)
    away(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_ambiguous' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
  })

  it('documents on a device deactivated since (replaced by another): a person\'s (device_ambiguous)', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    await createTestFiscalDevice(w.org._id, w.warehouse._id, { deviceNumber: 'ED654321', manufacturer: 'eltrade', isActive: true } as any)
    await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { isActive: false } }).exec()
    away(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_ambiguous' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
  })

  it('the look before the close touches anything: a session no longer the automatic close\'s is not even read for its documents', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { zInDoubtAt: new Date() } }).exec()
    const s: any = await POSSession.findById(w.sessionId).lean().exec()
    const reads = spyOn(Invoice, 'find')
    let answer: any
    try {
      answer = await closeSession({
        orgId: w.orgId, id: w.sessionId, session: s, user: { id: String(w.user._id) }, body: {}, isManager: false,
        status: (code: number, body: any) => ({ refused: code, body }), auto: { waitMs: AUTO_CLOSE_TURN_WAIT_MS },
      })
      expect(reads.mock.calls.length).toBe(0)
    } finally {
      reads.mockRestore()
    }
    expect(answer).toMatchObject({ refused: 400 })
    expect((await sessionOf(w.sessionId)).status).toBe('open')
  })

  it('the turn wait inside the close is AUTO_CLOSE_TURN_WAIT_MS: a turn taken after the pass looked keeps the session open', async () => {
    const w = await world()
    const held = gate()
    let holder: Promise<unknown> | undefined
    // The pass looked (the turn was free) and claimed; then a sale takes the turn, and keeps it.
    const distinct = Invoice.distinct.bind(Invoice)
    let looks = 0
    const spy = spyOn(Invoice, 'distinct').mockImplementation(((...args: any[]) => {
      if (++looks === 2) holder = deviceTurn(w.deviceId, () => held.closed)
      return (distinct as any)(...args)
    }) as any)
    // A close that waited for the default turn wait (minutes) gets the turn after this, and prints its Z: the test fails.
    // Far past the 5 s, so a slow machine between the look and the close's own request for the turn changes nothing.
    const LATE_MS = AUTO_CLOSE_TURN_WAIT_MS + 25_000
    const late = setTimeout(() => held.open(), LATE_MS)
    const started = Date.now()
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      spy.mockRestore()
    }
    const waited = Date.now() - started
    held.open()
    clearTimeout(late)
    await holder
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'receipt_open' }])
    expect(waited).toBeLessThan(LATE_MS)
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    expect(zs(w)).toBe(0)
  })

  it('a dying automatic close in an org homed elsewhere is not put back here', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control', autoCloseClaimedAt: new Date(), closeLeaseUntil: new Date(Date.now() - 60_000) } }).exec()
    await OrgHome.create({ orgId: w.org._id, home: 'node-shop-1', epoch: 1, state: 'active' } as any)
    forgetAllHomes()
    // Not even tried: the write guard would refuse it too, but the pass's own read leaves it out (`homeScope`).
    const tries = spyOn(POSSession, 'findOneAndUpdate')
    try {
      await autoCloseTick(AFTER_TIME)
      expect(tries.mock.calls.filter(([filter]: any[]) => String(filter?._id) === w.sessionId)).toEqual([])
      const s = await sessionOf(w.sessionId)
      expect(s.status).toBe('closing_control')
      expect(s.zInDoubtAt).toBeUndefined()
    } finally {
      tries.mockRestore()
      forgetAllHomes()
    }
  })
})

describe('the automatic close after the fifth review (FR-9.11, FR-9.12)', () => {
  /** A second device in the warehouse, played by a simulator of its own, held here. Unregistered by the caller. */
  async function secondDevice(w: TillWorld, deviceNumber = 'ED654321') {
    const d = await createTestFiscalDevice(w.org._id, w.warehouse._id, {
      name: 'Eltrade B', deviceNumber, manufacturer: 'eltrade', connectionType: 'browser', status: 'online', isActive: true,
    } as any)
    const id = String(d._id)
    const sim = new EltradeSimulator()
    sim.serial = deviceNumber // its УНП starts with its own number
    registerPrinter(id, new EltradeFiscalPrinter(sim.exchange, id))
    return { id, sim }
  }
  /** A person's close the device clearly refused: the session left to the automatic close (`zNotRun` names its error). */
  async function leftByAPersonsRefusal(w: TillWorld) {
    const error = 'The fiscal device refused: not allowed now'
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalStatus: 'failed', fiscalError: error, zNotRun: { at: new Date(), error } } }).exec()
    return error
  }
  /**
   * Runs `act` at the close's own look at the session's documents (the second of the pass), after its claim. The look is
   * answered once `act` is done: a write only begun there raced the close's next read (#1787).
   */
  function atTheClosesLook(act: () => unknown) {
    const distinct = Invoice.distinct.bind(Invoice)
    let looks = 0
    return spyOn(Invoice, 'distinct').mockImplementation(((...args: any[]) => (++looks === 2
      ? { exec: async () => { await act(); return (distinct as any)(...args).exec() } }
      : (distinct as any)(...args))) as any)
  }

  it('a session left to the pass and put back by the presence re-read keeps its zNotRun: the next pass closes it', async () => {
    const w = await world()
    const error = await leftByAPersonsRefusal(w)
    away(w)
    // The pass looked (nothing held the device) and claimed; then the bridge registers on another pod.
    const spy = atTheClosesLook(() => FiscalPresence.create({
      orgId: w.org._id, deviceNumber: 'ED123456', deviceId: w.deviceId, kind: 'user', label: 'another till', podId: 'another-pod',
      connId: 'c1', connectedAt: new Date(), heartbeatAt: new Date(),
    } as any))
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      spy.mockRestore()
    }
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'held_elsewhere' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBe('failed')
    expect(s.zNotRun?.error).toBe(error)
    // The other pod's bridge goes: the next pass closes it, owing the Z.
    await FiscalPresence.deleteMany({ orgId: w.org._id }).exec()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
  })

  it('a session left to the pass and put back for a bridge just lost keeps its zNotRun: the next pass closes it with its Z', async () => {
    const w = await world()
    const error = await leftByAPersonsRefusal(w)
    unregisterPrinter(w.deviceId, { lost: true })
    const s: any = await POSSession.findById(w.sessionId).lean().exec()
    const answer = await closeSession({
      orgId: w.orgId, id: w.sessionId, session: s, user: { id: String(w.user._id) }, body: {}, isManager: false,
      status: (code: number, body: any) => ({ refused: code, body }), auto: { waitMs: 5_000 },
    })
    expect(answer).toMatchObject({ refused: 409, body: { code: 'bridge_just_lost' } })
    expect((await sessionOf(w.sessionId)).zNotRun?.error).toBe(error)
    reconnect(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
    expect(zs(w)).toBe(1)
  })

  it('an owed Z that prints between the close\'s commit and its report\'s write: the stored report gets its number', async () => {
    const w = await world()
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    const write = POSSession.updateOne.bind(POSSession)
    let between = false
    const spy = spyOn(POSSession, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      if (between || !update?.$set?.report) return (write as any)(filter, update, ...rest)
      between = true
      return {
        exec: async () => {
          reconnect(w)
          await until(async () => !!(await sessionOf(w.sessionId)).zReportNumber, 'the owed Z printed on reconnect, before the report is written')
          return (write as any)(filter, update, ...rest).exec()
        },
      }
    }) as any)
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      spy.mockRestore()
    }
    expect(between).toBe(true)
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    const s = await sessionOf(w.sessionId)
    expect(s.fiscalStatus).toBe('closed')
    expect(s.zReportNumber).toBeTruthy()
    expect(s.report.zReportNumber).toBe(s.zReportNumber)
  })

  it('a door asked about a device id that is no ObjectId: nothing is owed on it, never a cast error', async () => {
    const w = await world()
    registerPrinter('not-a-device', noReadsDriver(async () => ({ reportNumber: '1' })))
    try {
      let thrown: unknown
      let owed: unknown = 'not asked'
      try {
        owed = await printOwedZOfDevice(w.orgId, 'not-a-device')
      } catch (e) {
        thrown = e
      }
      expect(thrown).toBeUndefined()
      expect(owed).toBeUndefined()
    } finally {
      unregisterPrinter('not-a-device')
    }
  })

  it('a presence re-read that fails puts the session back, a wait: never left closing to be reopened in doubt', async () => {
    const w = await world()
    away(w)
    let armed = false
    const findOne = FiscalPresence.findOne.bind(FiscalPresence)
    const presence = spyOn(FiscalPresence, 'findOne').mockImplementation(((...args: any[]) => armed
      ? { lean: () => ({ exec: async () => { throw new Error('the database went away') } }) }
      : (findOne as any)(...args)) as any)
    const spy = atTheClosesLook(() => { armed = true })
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      spy.mockRestore()
      presence.mockRestore()
    }
    expect(armed).toBe(true)
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'presence_unread' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.autoCloseClaimedAt).toBeUndefined()
    expect(s.closeLeaseUntil).toBeUndefined()
    expect(s.zOwed).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
  })

  it('a Z that never ran on an online device the device did not refuse is a person\'s under its own reason, z_not_run', async () => {
    const failures: [string, Error][] = [
      ['unsupported', Object.assign(new Error('This driver cannot print a Z-report'), { name: 'FiscalUnsupportedError' })],
      ['bad_input', Object.assign(new Error('Operator code is not valid'), { name: 'EltradeError', kind: 'input' })],
      ['an unmatched error (a Tremol NAK)', new Error('Tremol NAK: command rejected')],
    ]
    for (const [what, failure] of failures) {
      const v = await world()
      unregisterPrinter(v.deviceId)
      registerPrinter(v.deviceId, noReadsDriver(async () => { throw failure }))
      try {
        const outcomes = (await autoCloseTick(AFTER_TIME)).outcomes.filter(o => o.sessionId === v.sessionId)
        expect({ what, outcomes }).toEqual({ what, outcomes: [{ sessionId: v.sessionId, closed: false, reason: 'z_not_run' }] })
        const s = await sessionOf(v.sessionId)
        expect(s.status).toBe('open')
        expect(s.zOwed).toBeUndefined()
        expect(s.zNotRun).toBeUndefined()
        expect(s.autoCloseLeft).toMatchObject({ reason: 'z_not_run', error: failure.message })
      } finally {
        unregisterPrinter(v.deviceId)
      }
    }
    // POS Sessions says it in the org's language.
    for (const loc of LOCALES) expect(typeof textOf(catalogue(loc), 'pos.sessions.autoCloseLeftNotRunTitle')).toBe('string')
  })

  it('a device nothing held when the close began, held here by its re-read: put back, and the next pass closes with the Z', async () => {
    const w = await world()
    away(w)
    let looked = false
    const settings = Org.findById.bind(Org)
    // After the close read who holds the device (nobody), and before it owes: the bridge registers here.
    const org = spyOn(Org, 'findById').mockImplementation(((...args: any[]) => {
      if (looked && args[1]?.['settings.cashRegister']) { looked = false; reconnect(w) }
      return (settings as any)(...args)
    }) as any)
    const spy = atTheClosesLook(() => { looked = true })
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      spy.mockRestore()
      org.mockRestore()
    }
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'held_here' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
    expect(zs(w)).toBe(1)
  })

  it('a takeover that keeps the lease but not the automatic close\'s mark: the automatic close commits nothing over it', async () => {
    const w = await world()
    let took = false
    w.sim!.beforeCommand = async cmd => {
      if (cmd !== Z || took) return
      took = true
      // Another close holds the session now, under the same lease; the automatic close's mark is gone.
      await POSSession.updateOne({ _id: w.sessionId }, { $unset: { autoCloseClaimedAt: 1 } }).exec()
    }
    const pass = await autoCloseTick(AFTER_TIME)
    expect(took).toBe(true)
    expect(pass.outcomes[0]).toMatchObject({ sessionId: w.sessionId, closed: false })
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closing_control')
    expect(s.autoClosedAt).toBeUndefined()
    expect(zs(w)).toBe(1)
  })

  /** D1 owes a Z nobody can judge and is held here again; D2 sells in a new session of the warehouse. */
  async function d1UnknownD2Sells() {
    const w = await world({ openingBalance: 0 })
    expect((await w.sell(2)).status).toBe(200)
    away(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { 'zOwed.state': 'unknown', 'zOwed.attemptedAt': new Date() } }).exec()
    const d2 = await secondDevice(w)
    reconnect(w)
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    expect(opened.status).toBe(200)
    const next = String(opened.json.session.id ?? opened.json.session._id)
    return { w, d2, next }
  }

  it('only its own device at the storno door: D1 owes a Z nobody can judge, and a storno on D2 prints', async () => {
    const { w, d2, next } = await d1UnknownD2Sells()
    try {
      const sold = await w.call('POST', `/trade/pos/session/${next}/transaction`, w.saleBody(1))
      expect(sold.status).toBe(200)
      const saleId = String(sold.json.transaction.id)
      expect(((await Invoice.findById(saleId).lean().exec()) as any).register.fiscalDeviceNumber).toBe('ED654321')
      const r = await w.call('POST', `/trade/pos/session/${next}/storno`, { originalTransactionId: saleId, reason: 'customer_return' }, 'd2-storno')
      expect({ status: r.status, body: r.status === 200 ? null : r.json }).toEqual({ status: 200, body: null })
      const storno: any = await Invoice.findOne({ orgId: w.org._id, type: 'cash_storno' }).lean().exec()
      expect(storno.register.unp).toMatch(/^ED654321-/)
      expect(zs(w)).toBe(0)
    } finally {
      unregisterPrinter(d2.id)
    }
  }, 300_000)

  it('only its own device at the counter refund door: D1 owes a Z nobody can judge, and a refund on D2 prints', async () => {
    const { w, d2 } = await d1UnknownD2Sells()
    try {
      const inv = await draftOf(w)
      const sent = await send(w, inv.id)
      expect({ status: sent.status, body: sent.status === 200 ? null : sent.json }).toEqual({ status: 200, body: null })
      const receipt: any = await Invoice.findOne({ orgId: w.org._id, type: 'payment_receipt' }).lean().exec()
      expect(receipt.register.fiscalDeviceNumber).toBe('ED654321')
      await until(async () => Number((await Invoice.findById(inv.id).lean().exec() as any)?.amountPaid) > 0, 'the invoice paid at the counter', 60_000)
      const note = (await draftOf(w, { type: 'credit_note', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })).id
      const refunded = await send(w, note)
      expect({ status: refunded.status, body: refunded.status === 200 ? null : refunded.json }).toEqual({ status: 200, body: null })
      const storno: any = await Invoice.findOne({ orgId: w.org._id, type: 'payment_storno' }).lean().exec()
      expect(storno.register.unp).toMatch(/^ED654321-/)
      expect(zs(w)).toBe(0)
    } finally {
      unregisterPrinter(d2.id)
    }
  }, 300_000)
})

describe('the automatic close after the sixth review (FR-9.11, FR-9.12)', () => {
  /** A person's close the device clearly refused: the session left to the automatic close (`zNotRun` names its error). */
  async function leftByAPersonsRefusal(w: TillWorld) {
    const error = 'The fiscal device refused: not allowed now'
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalStatus: 'failed', fiscalError: error, zNotRun: { at: new Date(), error } } }).exec()
  }
  /** A person's close whose record fails: the close's transaction throws (the posting it owes cannot be queued). */
  async function personsCloseNotRecorded(w: TillWorld, body: Record<string, unknown>) {
    const dies = spyOn(PostingJob, 'updateOne').mockImplementation((() => { throw new Error('the database went away') }) as any)
    try {
      return await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 }, ...body })
    } finally {
      dies.mockRestore()
    }
  }

  it('a manager\'s close without a fiscal report that could not be recorded drops zNotRun: no pass runs a Z over it', async () => {
    const w = await world()
    await postingOn(w)
    await leftByAPersonsRefusal(w)
    expect((await personsCloseNotRecorded(w, { closeWithoutFiscal: true })).status).toBe(500)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zNotRun).toBeUndefined()
    // The manager closed it without a Z (one printed by hand): the pass leaves it to them.
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)
  })

  it('a close with the printer gate off that could not be recorded drops zNotRun: no pass runs a Z over the one by hand', async () => {
    const w = await world()
    await postingOn(w)
    await leftByAPersonsRefusal(w)
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
    away(w)
    // The gate off and nothing holding the device: the Z is the device's, printed there by hand (#1266).
    expect((await personsCloseNotRecorded(w, {})).status).toBe(500)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zNotRun).toBeUndefined()
    // The device is held again by the night's pass: a Z would print over the one by hand.
    reconnect(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)
  })

  it('a person\'s close that fails anew after the automatic close left the session for them clears the chip', async () => {
    const w = await world()
    w.sim!.refuseZ = true
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_refused' }])
    expect((await sessionOf(w.sessionId)).autoCloseLeft).toMatchObject({ reason: 'device_refused' })
    // A person presses Close; the device refuses again. Their failure is marked (`zNotRun`), and the chip goes.
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })).status).toBe(503)
    const s = await sessionOf(w.sessionId)
    expect(s.zNotRun?.error).toBe(s.fiscalError)
    expect(s.autoCloseLeft).toBeUndefined()
  })

  it('a Tremol Z refused for no paper, an overheated head or a power cut may have run: owed, unknown, for a manager', async () => {
    const said = (ste1: number) => new TremolRefusedError('Tremol refused the command', 'rejected', [ste1, 0x30])
    // 3Dh (eighth review): "Interrupt power supply in fiscal receipt(one time until status is read)", a latch reported
    // once, on whatever command comes next: the Z it answered may have run. Never waited out and retried.
    for (const ste1 of [0x31, 0x3C, 0x3D]) {
      const v = await world()
      unregisterPrinter(v.deviceId)
      registerPrinter(v.deviceId, noReadsDriver(async () => { throw said(ste1) }))
      try {
        const outcomes = (await autoCloseTick(AFTER_TIME)).outcomes.filter(o => o.sessionId === v.sessionId)
        expect({ ste1, outcomes }).toEqual({ ste1, outcomes: [{ sessionId: v.sessionId, closed: true, fiscalStatus: 'owed' }] })
        const s = await sessionOf(v.sessionId)
        expect(s.zOwed.attemptedAt).toBeTruthy()
        expect(s.zOwed.state).toBe('unknown')
        expect(s.zOwed.error).toBe('Tremol refused the command')
        expect(s.autoCloseLeft).toBeUndefined()
      } finally {
        unregisterPrinter(v.deviceId)
      }
    }
  })
})

describe('the automatic close after the seventh review (FR-9.11, FR-9.12)', () => {
  /** A close whose record fails: the close's transaction throws (the posting it owes cannot be queued). */
  async function notRecorded<T>(act: () => Promise<T>, said = 'the database went away'): Promise<T> {
    const dies = spyOn(PostingJob, 'updateOne').mockImplementation((() => { throw new Error(said) }) as any)
    try {
      return await act()
    } finally {
      dies.mockRestore()
    }
  }
  const press = (w: TillWorld, body: Record<string, unknown>) => w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 }, ...body })
  /**
   * What a session a person's unrecorded close put back carries: a failure of its own, never `zNotRun`, in a fixed
   * sentence that says how to close again (never what the database threw: eighth review).
   */
  async function leftForAPerson(w: TillWorld, zOnDevice: boolean) {
    const s = await sessionOf(w.sessionId)
    // With the printer gate off its cashier closes it again: no "(a manager can)" (ninth review).
    const error = zOnDevice ? CLOSE_NOT_RECORDED_Z_ON_DEVICE_ERROR : CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBe('failed')
    expect(s.fiscalError).toBe(error)
    expect(s.zNotRun).toBeUndefined()
    expect(s.zInDoubtAt).toBeTruthy()
    expect(s.closeNotRecorded).toMatchObject({ error })
    expect(!!s.closeNotRecorded.zOnDevice).toBe(zOnDevice)
    expect(!!s.closeNotRecorded.withoutFiscal).toBe(!zOnDevice)
  }
  /** A Tremol's refusal as its driver throws it, read off the ACK frame's status bytes. */
  const tremolRefusal = (ste1: number) => {
    try {
      parseTremolResponse(tremolAck(ste1, 0x30))
    } catch (e) {
      return e
    }
    throw new Error('the frame was accepted')
  }

  it('a manager\'s close without a fiscal report, on a session with no earlier failure, that could not be recorded: the pass leaves it', async () => {
    const w = await world()
    await postingOn(w)
    const r = await notRecorded(() => press(w, { closeWithoutFiscal: true }))
    expect(r.status).toBe(500)
    await leftForAPerson(w, false)
    // The device is held and answers: a pass that took the session would run a Z over the one printed by hand.
    for (let pass = 0; pass < 2; pass++) expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    // A person closes it: the marks go.
    expect((await press(w, { closeWithoutFiscal: true })).status).toBe(200)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closed')
    expect(s.closeNotRecorded).toBeUndefined()
    expect(zs(w)).toBe(0)
  })

  it('a close with the printer gate off, on a session with no earlier failure, that could not be recorded: the pass leaves it', async () => {
    const w = await world()
    await postingOn(w)
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
    away(w)
    // The gate off and nothing holding the device: the Z is the device's, printed there by hand (#1266).
    const r = await notRecorded(() => press(w, {}))
    expect(r.status).toBe(500)
    // Its code, and words its cashier follows: close again without a fiscal report, no manager needed (ninth review).
    expect(r.json.code).toBe('close_not_recorded_without_fiscal')
    expect(r.json.zOnDevice).toBe(true)
    expect(r.json.message).toContain('close it again without a fiscal report')
    expect(r.json.message).not.toContain('manager')
    expect(receiptRefusalKey(r.json)).toBe('pos.close.notRecordedZOnDevice')
    for (const loc of LOCALES) {
      for (const key of ['pos.close.notRecordedZOnDevice', 'pos.sessions.closeNotRecordedZOnDeviceTitle']) {
        expect({ loc, key, text: typeof textOf(catalogue(loc), key) }).toEqual({ loc, key, text: 'string' })
      }
    }
    expect(textOf(catalogue('en'), 'pos.close.notRecordedZOnDevice')).not.toContain('manager')
    expect(textOf(catalogue('en'), 'pos.sessions.closeNotRecordedZOnDeviceTitle')).not.toContain('manager')
    await leftForAPerson(w, true)
    // The device is held again by the night's pass: a Z would print over the one by hand.
    reconnect(w)
    for (let pass = 0; pass < 2; pass++) expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)
  })

  it('the automatic close\'s own failure to record, with nothing printed, keeps the zNotRun of a person\'s refusal: the next pass closes it, owed', async () => {
    const w = await world()
    await postingOn(w)
    const error = 'The fiscal device refused: not allowed now'
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalStatus: 'failed', fiscalError: error, zNotRun: { at: new Date(), error } } }).exec()
    away(w)
    const first = await notRecorded(() => autoCloseTick(AFTER_TIME))
    expect(first.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'close_not_recorded' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBe('failed')
    expect(s.zNotRun?.error).toBe(error)
    expect(s.closeNotRecorded).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'owed' }])
    expect((await sessionOf(w.sessionId)).zOwed.state).toBe('owed')
    expect(zs(w)).toBe(0)
  })

  it('a close that could not be recorded says the fiscal day was closed only when LGR printed the Z, in four languages', async () => {
    // A person's close that printed nothing of LGR's.
    const w = await world()
    await postingOn(w)
    const r = await notRecorded(() => press(w, { closeWithoutFiscal: true }))
    expect(r.status).toBe(500)
    expect(r.json.code).toBe('close_not_recorded_without_fiscal')
    expect(r.json.message).not.toContain('fiscal day was closed')
    expect(r.json.message).toContain('close it again without a fiscal report (a manager can)')
    expect(r.json.zOnDevice).toBeUndefined()
    expect(receiptRefusalKey(r.json)).toBe('pos.close.notRecordedWithoutFiscal')
    // The automatic close's Z printed, and its close could not be recorded.
    const v = await world()
    await postingOn(v)
    expect((await notRecorded(() => autoCloseTick(AFTER_TIME))).outcomes.filter(o => o.sessionId === v.sessionId))
      .toEqual([{ sessionId: v.sessionId, closed: false, reason: 'z_not_recorded' }])
    expect(zs(v)).toBe(1)
    unregisterPrinter(v.deviceId)
    // The automatic close's Z got no answer, and its close could not be recorded.
    const u = await world()
    await postingOn(u)
    u.sim!.dropAfter = Z
    expect((await notRecorded(() => autoCloseTick(AFTER_TIME))).outcomes.filter(o => o.sessionId === u.sessionId))
      .toEqual([{ sessionId: u.sessionId, closed: false, reason: 'z_in_doubt_not_recorded' }])
    expect(receiptRefusalKey({ code: 'z_not_recorded' })).toBe('pos.close.zNotRecorded')
    expect(receiptRefusalKey({ code: 'z_in_doubt_not_recorded' })).toBe('pos.close.zInDoubtNotRecorded')
    expect(receiptRefusalKey({ code: 'close_not_recorded' })).toBe('pos.close.notRecorded')
    for (const loc of LOCALES) {
      for (const key of [
        'pos.close.notRecorded', 'pos.close.notRecordedWithoutFiscal', 'pos.close.zNotRecorded', 'pos.close.zInDoubtNotRecorded', 'pos.close.notRecordedTitle',
        'pos.sessions.closeNotRecorded', 'pos.sessions.closeNotRecordedTitle', 'pos.sessions.closeNotRecordedWithoutFiscalTitle', 'pos.sessions.closeNotRecordedZPrintedTitle',
        'pos.close.notRecordedZOnDevice', 'pos.sessions.closeNotRecordedZOnDeviceTitle',
      ]) {
        expect({ loc, key, text: typeof textOf(catalogue(loc), key) }).toEqual({ loc, key, text: 'string' })
      }
    }
  })

  it('a Tremol Z refused with a receipt open, nothing of LGR\'s in doubt: a manager finishes it on the device, never "cancel"; the pass prints nothing', async () => {
    // A person presses Close: the device answers the Z, which holds its turn, that a receipt is open (34h).
    const w = await world()
    unregisterPrinter(w.deviceId)
    let asked = 0
    registerPrinter(w.deviceId, noReadsDriver(async () => { asked++; throw tremolRefusal(0x34) }))
    const r = await press(w, {})
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('device_receipt_open')
    expect(r.json.message).not.toContain('A sale is printing')
    expect(r.json.message).toContain('A manager finishes that receipt on the device')
    expect(r.json.message).not.toMatch(/cancel|not printing|not LGR/i)
    expect(receiptRefusalKey(r.json)).toBe('pos.close.deviceReceiptOpen')
    for (const loc of LOCALES) expect({ loc, text: typeof textOf(catalogue(loc), 'pos.close.deviceReceiptOpen') }).toEqual({ loc, text: 'string' })
    let s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBeUndefined()
    // The pass, as it does today: it leaves the session, owes nothing, and prints nothing; the next pass asks again.
    for (let pass = 0; pass < 2; pass++) {
      expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_receipt_open' }])
    }
    s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(s.autoCloseLeft).toBeUndefined()
    expect(asked).toBe(3)
    // LGR's own turn in flight (another document held the device too long) is still "a sale is printing".
    unregisterPrinter(w.deviceId)
    registerPrinter(w.deviceId, noReadsDriver(async () => { throw new DeviceBusyError(w.deviceId) }))
    const busy = await press(w, {})
    expect(busy.status).toBe(409)
    expect(busy.json.code).toBe('receipt_open')
  })

  it('a later close that fails to record never hides the Z LGR printed: the answer and the stored error still say it printed', async () => {
    const w = await world()
    await postingOn(w)
    // LGR's Z prints, and the close cannot be recorded.
    const first = await notRecorded(() => press(w, {}))
    expect(first.status).toBe(500)
    expect(first.json.code).toBe('z_not_recorded')
    expect(zs(w)).toBe(1)
    // Closed again as it says, without a fiscal report, and that cannot be recorded either.
    const again = await notRecorded(() => press(w, { closeWithoutFiscal: true }))
    expect(again.status).toBe(500)
    expect(again.json.code).toBe('z_not_recorded')
    expect(again.json.message).toContain('The fiscal day was closed on the device')
    expect(again.json.message).toContain('without a fiscal report')
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded).toMatchObject({ error: Z_NOT_RECORDED, zPrinted: true })
    expect(s.zInDoubtAt).toBeTruthy()
    expect(s.fiscalClosedAt).toBeTruthy()
    // The pass leaves it; a person's close without a fiscal report closes it, and no second Z prints.
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect((await press(w, { closeWithoutFiscal: true })).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('what the database threw never reaches the session or the answer: only the log', async () => {
    const w = await world()
    await postingOn(w)
    // Reserved example values (RFC 6761 `.invalid`, RFC 5737 TEST-NET-1), never a host of ours.
    const host = 'connect ECONNREFUSED db.example.invalid:27017 (192.0.2.17)'
    const r = await notRecorded(() => press(w, { closeWithoutFiscal: true }), host)
    expect(r.status).toBe(500)
    const s = await sessionOf(w.sessionId)
    expect(s.closeNotRecorded).toBeTruthy()
    for (const said of [JSON.stringify(r.json), JSON.stringify(s)]) {
      expect(said).not.toContain('db.example.invalid')
      expect(said).not.toContain('192.0.2.17')
      expect(said).not.toContain('ECONNREFUSED')
    }
  })

  it('a session an older pod left with both zNotRun and closeNotRecorded is the pass\'s no more', async () => {
    const w = await world()
    const error = 'The fiscal device refused: not allowed now'
    await POSSession.updateOne({ _id: w.sessionId }, {
      $set: { fiscalStatus: 'failed', fiscalError: error, zNotRun: { at: new Date(), error }, closeNotRecorded: { at: new Date(), error: CLOSE_NOT_RECORDED_ERROR } },
    }).exec()
    expect(await POSSession.countDocuments({ _id: w.sessionId, ...autoClosable() }).exec()).toBe(0)
    for (let pass = 0; pass < 2; pass++) expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zs(w)).toBe(0)
    expect((await sessionOf(w.sessionId)).status).toBe('open')
  })

  it('a close that records a failure of its own clears closeNotRecorded', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, {
      $set: { fiscalStatus: 'failed', fiscalError: CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR, zInDoubtAt: new Date(), closeNotRecorded: { at: new Date(), error: CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR, withoutFiscal: true } },
    }).exec()
    w.sim!.refuseZ = true
    expect((await press(w, {})).status).toBe(503)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalError).not.toBe(CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR)
    expect(s.closeNotRecorded).toBeUndefined()
  })

  it('a person\'s close with no device that could not be recorded: marked, no zInDoubtAt, and it says to close again the same way', async () => {
    const w = await world({ device: false })
    await postingOn(w)
    const r = await notRecorded(() => press(w, {}))
    expect(r.status).toBe(500)
    expect(r.json.code).toBe('close_not_recorded')
    expect(r.json.message).toContain('close it again the same way')
    expect(receiptRefusalKey(r.json)).toBe('pos.close.notRecorded')
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBe('failed')
    expect(s.fiscalError).toBe(CLOSE_NOT_RECORDED_ERROR)
    expect(s.closeNotRecorded).toMatchObject({ error: CLOSE_NOT_RECORDED_ERROR })
    expect(s.closeNotRecorded.withoutFiscal).toBeUndefined()
    expect(s.closeNotRecorded.zOnDevice).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect(s.zNotRun).toBeUndefined()
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
  })

  // ── The ninth review ──────────────────────────────────────────────────────────────────────────────────────────

  it('a Tremol Z refused with a receipt open, while a sale or a storno on that device is in doubt: the words name it, point to settling it, never "cancel"', async () => {
    const w = await world()
    const sold = await w.sell(2)
    expect(sold.status).toBe(200)
    const saleId = String(sold.json.transaction.id)
    const done = await w.storno(saleId)
    expect(done.status).toBe(200)
    const stornoId = String(done.json.transaction?.id ?? done.json.document?.id)
    const sale: any = await Invoice.findById(saleId).lean().exec()
    const storno: any = await Invoice.findById(stornoId).lean().exec()
    expect(sale.register.fiscalDeviceNumber).toBe('ED123456')
    expect(storno.register.fiscalDeviceNumber).toBe('ED123456')
    // The sale was cut on the device (a dropped bridge, a pod that restarted): `unknown`, its money counted. Nothing in
    // this process saw it (another pod's, or before the restart).
    await Invoice.updateOne({ _id: saleId }, { $set: { 'register.fiscal.state': 'unknown' } }).exec()
    // The device is a Tremol now, and it answers the Z that a receipt is open (34h).
    unregisterPrinter(w.deviceId)
    registerPrinter(w.deviceId, noReadsDriver(async () => { throw tremolRefusal(0x34) }))
    const r = await press(w, {})
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('device_receipt_open_in_doubt')
    expect(r.json.receipts).toEqual([{ id: saleId, number: sale.invoiceNumber }])
    expect(r.json.message).toContain(sale.invoiceNumber)
    expect(r.json.message).toContain('Cash Register Sales')
    expect(r.json.message).not.toMatch(/cancel|not printing|not LGR|none of LGR/i)
    expect(receiptRefusalKey(r.json)).toBe('pos.close.deviceReceiptOpenInDoubt')
    for (const loc of LOCALES) {
      for (const key of ['pos.close.deviceReceiptOpenInDoubt', 'pos.close.deviceReceiptOpenMaybeInDoubt', 'pos.close.deviceReceiptOpen']) {
        expect({ loc, key, text: typeof textOf(catalogue(loc), key) }).toEqual({ loc, key, text: 'string' })
      }
      expect({ loc, numbers: String(textOf(catalogue(loc), 'pos.close.deviceReceiptOpenInDoubt')).includes('{numbers}') }).toEqual({ loc, numbers: true })
    }
    for (const key of ['pos.close.deviceReceiptOpenInDoubt', 'pos.close.deviceReceiptOpenMaybeInDoubt', 'pos.close.deviceReceiptOpen']) {
      expect(String(textOf(catalogue('en'), key))).not.toMatch(/cancel/i)
    }
    let s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBeUndefined()
    // The pass waits the same way, and prints nothing.
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'device_receipt_open_in_doubt' }])
    s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
    // A storno in doubt on that device is named the same way.
    await Invoice.updateOne({ _id: saleId }, { $set: { 'register.fiscal.state': 'printed' } }).exec()
    await Invoice.updateOne({ _id: stornoId }, { $set: { 'register.fiscal.state': 'unknown' } }).exec()
    const st = await press(w, {})
    expect(st.json.code).toBe('device_receipt_open_in_doubt')
    expect(st.json.receipts).toEqual([{ id: stornoId, number: storno.invoiceNumber }])
    // Both settled: nothing of LGR's in doubt, and nothing seen left open here: a manager finishes it on the device.
    await Invoice.updateOne({ _id: stornoId }, { $set: { 'register.fiscal.state': 'printed' } }).exec()
    expect((await press(w, {})).json.code).toBe('device_receipt_open')
    // This process saw a receipt of LGR's left open on the device, and nothing in doubt names it: maybe that one still.
    noteReceiptCommand(w.deviceId, 'openFiscalReceipt', true)
    try {
      const seen = await press(w, {})
      expect(seen.json.code).toBe('device_receipt_open_in_doubt')
      expect(seen.json.receipts).toEqual([])
      expect(seen.json.message).not.toMatch(/cancel/i)
      expect(receiptRefusalKey(seen.json)).toBe('pos.close.deviceReceiptOpenMaybeInDoubt')
    } finally {
      // What this process saw of the device goes with the test: a read that says none is open.
      noteReceiptCommand(w.deviceId, 'isReceiptOpen', true, false)
    }
  })

  it('a session that carries LGR\'s Z, put back after the automatic close could not record it, is told z_not_recorded, never close_interrupted', async () => {
    const w = await world()
    await postingOn(w)
    // The automatic close's Z prints, and its close cannot be recorded: nobody was there to be told.
    expect((await notRecorded(() => autoCloseTick(AFTER_TIME))).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'z_not_recorded' }])
    expect(zs(w)).toBe(1)
    const left = await sessionOf(w.sessionId)
    expect(left.closeInterruptedUntold).toBe(true)
    expect(left.fiscalClosedAt).toBeTruthy()
    // The close itself, reached with the session as a route read it before the mark (the claim's pre-image says it).
    const told = await closeSession({
      orgId: w.orgId, id: w.sessionId, session: { ...left, closeInterruptedUntold: undefined }, user: { id: String(w.user._id) },
      body: { counted: { cash: 100 } }, isManager: true, status: (code: number, body: any) => ({ status: code, ...body }),
    })
    expect(told).toMatchObject({ status: 409, code: 'z_not_recorded' })
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { closeInterruptedUntold: true } }).exec()
    // The first press, at the route.
    const r = await press(w, {})
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('z_not_recorded')
    expect(r.json.message).toContain('The fiscal day was closed on the device')
    expect(r.json.message).toContain('without a fiscal report')
    expect(receiptRefusalKey(r.json)).toBe('pos.close.zNotRecorded')
    // The next morning's Retry (the same body, a fiscal report asked), the device willing: no Z goes out (tenth review).
    const asked = zAsked(w)
    const retried = await press(w, {})
    expect(retried.status).toBe(409)
    expect(retried.json.code).toBe('z_not_recorded')
    expect(zAsked(w)).toBe(asked)
    // Closed as it says, without a fiscal report: no second Z.
    expect((await press(w, { closeWithoutFiscal: true })).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('a Z that printed and could not be recorded marks the session zPrinted on its first failure, and a later refusal never drops it', async () => {
    // The automatic close's Z prints, and its record fails: the chip's mark from the first failure.
    const v = await world()
    await postingOn(v)
    await notRecorded(() => autoCloseTick(AFTER_TIME))
    expect(zs(v)).toBe(1)
    expect((await sessionOf(v.sessionId)).closeNotRecorded).toMatchObject({ error: Z_NOT_RECORDED, zPrinted: true })
    unregisterPrinter(v.deviceId)
    // A person's close: the same.
    const w = await world()
    await postingOn(w)
    expect((await notRecorded(() => press(w, {}))).json.code).toBe('z_not_recorded')
    expect(zs(w)).toBe(1)
    let s = await sessionOf(w.sessionId)
    expect(s.closeNotRecorded).toMatchObject({ error: Z_NOT_RECORDED, zPrinted: true })
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    // A close with a fiscal report (a Retry with the same body), the device willing: no Z goes out, nothing fails, and the
    // person is told the day is closed, to close without a fiscal report (tenth review).
    const asked = zAsked(w)
    const retried = await press(w, {})
    expect(retried.status).toBe(409)
    expect(retried.json.code).toBe('z_not_recorded')
    expect(zAsked(w)).toBe(asked)
    expect(zs(w)).toBe(1)
    s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded).toMatchObject({ error: Z_NOT_RECORDED, zPrinted: true })
    expect(s.zNotRun).toBeUndefined()
    expect(s.zInDoubtAt).toBeTruthy()
    expect((await autoCloseTick(AFTER_TIME)).outcomes.filter(o => o.sessionId === w.sessionId)).toEqual([])
  })

  it('a Z of LGR\'s that landed after this close\'s claim is read afresh when its record fails: z_not_recorded', async () => {
    const w = await world()
    await postingOn(w)
    // Right after this close claims the session, an earlier close's Z answer lands on it (`kept`, written to whoever
    // holds the session): the claim's pre-image does not carry it.
    const claim = POSSession.findOneAndUpdate.bind(POSSession)
    const lands = spyOn(POSSession, 'findOneAndUpdate').mockImplementation(((filter: any, update: any, opts: any) => {
      const q: any = claim(filter, update, opts)
      if (update?.$set?.status !== 'closing_control') return q
      return { exec: async () => {
        const pre = await q.exec()
        await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalClosedAt: new Date(), zReportNumber: '0000042' } }).exec()
        return pre
      } }
    }) as any)
    let r: Awaited<ReturnType<typeof press>>
    try {
      r = await notRecorded(() => press(w, { closeWithoutFiscal: true }))
    } finally {
      lands.mockRestore()
    }
    expect(r.status).toBe(500)
    expect(r.json.code).toBe('z_not_recorded')
    const s = await sessionOf(w.sessionId)
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded).toMatchObject({ zPrinted: true })
    expect(zs(w)).toBe(0)
  })

  // ── The tenth review ──────────────────────────────────────────────────────────────────────────────────────────

  /** LGR's Z an earlier close printed and could not record, as the session carries it. */
  const lgrsZ = () => ({ fiscalClosedAt: new Date(), zReportNumber: '0000042' })
  /** A close that died in its Z (claimed, its lease long gone), on a session that carries LGR's Z. */
  const deadCloseOverLgrsZ = (w: TillWorld, extra: Record<string, unknown> = {}) => POSSession.updateOne({ _id: w.sessionId }, {
    $set: { status: 'closing_control', closeLeaseUntil: new Date(Date.now() - 60_000), ...lgrsZ(), ...extra },
  }).exec()

  it('a close with a fiscal report on a session that carries LGR\'s Z from a person\'s earlier close prints nothing: 409 z_not_recorded, put back as it was', async () => {
    const w = await world()
    await postingOn(w)
    // A person's close: LGR's Z prints, and the close cannot be recorded.
    expect((await notRecorded(() => press(w, {}))).json.code).toBe('z_not_recorded')
    expect(zs(w)).toBe(1)
    const left = await sessionOf(w.sessionId)
    const asked = zAsked(w)
    // The same close again (the dialog's Retry: the same body, a fiscal report asked), the device willing.
    const again = await press(w, {})
    expect(again.status).toBe(409)
    expect(again.json.code).toBe('z_not_recorded')
    expect(again.json.message).toContain('without a fiscal report: only a manager can')
    expect(receiptRefusalKey(again.json)).toBe('pos.close.zNotRecorded')
    expect(zAsked(w)).toBe(asked)
    // Put back as it was: the same marks, and no failure of its own.
    let s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBe('failed')
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded).toEqual(left.closeNotRecorded)
    expect(s.zInDoubtAt).toEqual(left.zInDoubtAt)
    expect(s.zNotRun).toBeUndefined()
    expect(s.closeLeaseUntil).toBeUndefined()
    // A device that would refuse the Z: never asked, so never the 503 of a failed Z either.
    w.sim!.refuseZ = true
    const refused = await press(w, {})
    expect(refused.status).toBe(409)
    expect(refused.json.code).toBe('z_not_recorded')
    expect(zAsked(w)).toBe(asked)
    w.sim!.refuseZ = false
    // A plain one: nothing but LGR's Z on it, no mark (as an older pod may have left it). The pass is told the same, and
    // runs no Z over it either.
    await POSSession.updateOne({ _id: w.sessionId }, { $unset: { fiscalStatus: 1, fiscalError: 1, closeNotRecorded: 1, zInDoubtAt: 1 } }).exec()
    expect((await press(w, {})).json.code).toBe('z_not_recorded')
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'z_not_recorded' }])
    expect(zAsked(w)).toBe(asked)
    s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
    // Every language says that only a manager closes it, and the gate-off words do not (ninth review).
    for (const loc of LOCALES) expect({ loc, text: typeof textOf(catalogue(loc), 'pos.close.zNotRecorded') }).toEqual({ loc, text: 'string' })
    expect(textOf(catalogue('en'), 'pos.close.zNotRecorded')).toContain('only a manager can')
    expect(textOf(catalogue('en'), 'pos.close.notRecordedZOnDevice')).not.toContain('manager')
    // Closed as it says, by a manager without a fiscal report: one Z in all.
    expect((await press(w, { closeWithoutFiscal: true })).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('a press on a dead close of a session that carries LGR\'s Z is told z_not_recorded, and the session keeps its words and its mark', async () => {
    const w = await world()
    await deadCloseOverLgrsZ(w)
    const r = await press(w, {})
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('z_not_recorded')
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded).toMatchObject({ error: Z_NOT_RECORDED, zPrinted: true })
    expect(s.zInDoubtAt).toBeTruthy()
    expect(zAsked(w)).toBe(0)
    await until(async () => (await audits(w, 'close_interrupted')) === 1, 'the trail')
  })

  it('the automatic close\'s own dead close, on a session that carries LGR\'s Z, is put back with Z_NOT_RECORDED, never CLOSE_INTERRUPTED_ERROR', async () => {
    const w = await world()
    await deadCloseOverLgrsZ(w, { autoCloseClaimedAt: new Date() })
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalStatus).toBe('failed')
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded).toMatchObject({ error: Z_NOT_RECORDED, zPrinted: true })
    expect(s.closeInterruptedUntold).toBe(true)
    expect(s.zInDoubtAt).toBeTruthy()
    // A session with no Z of LGR's is put back as before.
    const v = await world()
    await POSSession.updateOne({ _id: v.sessionId }, { $set: { status: 'closing_control', autoCloseClaimedAt: new Date(), closeLeaseUntil: new Date(Date.now() - 60_000) } }).exec()
    await autoCloseTick(AFTER_TIME)
    const t = await sessionOf(v.sessionId)
    expect(t.fiscalError).toBe(CLOSE_INTERRUPTED_ERROR)
    expect(t.closeNotRecorded).toBeUndefined()
    expect(zAsked(w) + zAsked(v)).toBe(0)
  })

  it('a session opened while the cashier\'s dead close of a session carrying LGR\'s Z waits is refused z_not_recorded, naming it', async () => {
    const w = await world()
    await deadCloseOverLgrsZ(w)
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    expect(opened.status).toBe(409)
    expect(opened.json.code).toBe('z_not_recorded')
    expect(opened.json.sessionNumber).toBe((await sessionOf(w.sessionId)).sessionNumber)
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    expect(await POSSession.countDocuments({ orgId: w.org._id }).exec()).toBe(1)
  })

  it('a Z answer of LGR\'s that lands during this close\'s refused Z is read afresh by release(): the session keeps saying LGR printed its Z', async () => {
    const w = await world()
    unregisterPrinter(w.deviceId)
    registerPrinter(w.deviceId, noReadsDriver(async () => {
      // An earlier close's Z answer, written to whoever holds the session, lands while this one's Z is refused.
      await POSSession.updateOne({ _id: w.sessionId }, { $set: lgrsZ() }).exec()
      throw new TremolRefusedError('Tremol refused the command: Incorrect password', 'rejected', [0x39, 0x30])
    }))
    const r = await press(w, {})
    expect(r.status).toBe(503)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded).toMatchObject({ error: Z_NOT_RECORDED, zPrinted: true })
    expect(s.zNotRun).toBeUndefined()
  })

  it('a receipt open at the Z: any document on that device in that org that is pending or unknown may be LGR\'s, of every receipt type; 36h never is', async () => {
    const w = await world()
    const sold = await w.sell(2)
    expect(sold.status).toBe(200)
    const docId = String(sold.json.transaction.id)
    const doc: any = await Invoice.findById(docId).lean().exec()
    expect(doc.register.fiscalDeviceNumber).toBe('ED123456')
    unregisterPrinter(w.deviceId)
    let ste1 = 0x34
    registerPrinter(w.deviceId, noReadsDriver(async () => { throw tremolRefusal(ste1) }))
    const named = async () => {
      const r = await press(w, {})
      expect(r.status).toBe(409)
      return r.json.code === 'device_receipt_open_in_doubt' ? r.json.receipts.map((d: any) => d.id) : r.json.code
    }
    // Another session's sale on the device, still pending, its lease live (a request running on another pod).
    const other = new mongoose.Types.ObjectId()
    await Invoice.updateOne({ _id: docId }, {
      $set: { 'register.sessionId': other, 'register.fiscal.state': 'pending', leaseUntil: new Date(Date.now() + 60 * 60_000) },
    }).exec()
    expect(await named()).toEqual([docId])
    // On another device: not this one's.
    await Invoice.updateOne({ _id: docId }, { $set: { 'register.fiscalDeviceNumber': 'ED999999' } }).exec()
    expect(await named()).toBe('device_receipt_open')
    // In another org, on a device of the same number: not this one's.
    await Invoice.updateOne({ _id: docId }, { $set: { 'register.fiscalDeviceNumber': 'ED123456', orgId: new mongoose.Types.ObjectId() } }).exec()
    expect(await named()).toBe('device_receipt_open')
    await Invoice.updateOne({ _id: docId }, { $set: { orgId: w.org._id } }).exec()
    // A payment's receipt, and a payment's storno, not proven: each may be it.
    for (const type of ['payment_receipt', 'payment_storno']) {
      await Invoice.updateOne({ _id: docId }, { $set: { type, 'register.fiscal.state': 'unknown' }, $unset: { leaseUntil: 1 } }).exec()
      expect({ type, named: await named() }).toEqual({ type, named: [docId] })
    }
    // A text receipt prints no fiscal receipt: not it.
    await Invoice.updateOne({ _id: docId }, { $set: { 'register.fiscal.state': 'pending', 'register.fiscal.mode': 'text' } }).exec()
    expect(await named()).toBe('device_receipt_open')
    // 36h ("Opened non-fiscal receipt") is never a sale: plain, even with a sale on the device in doubt.
    await Invoice.updateOne({ _id: docId }, { $set: { type: 'cash_sale', 'register.fiscal.state': 'unknown', 'register.fiscal.mode': 'fiscal' } }).exec()
    expect(await named()).toEqual([docId])
    ste1 = 0x36
    expect(await named()).toBe('device_receipt_open')
    expect(zs(w)).toBe(0)
  })

  it('a receipt seen left open and nothing named: the words say what a manager does when Cash Register Sales shows nothing in doubt', async () => {
    const w = await world()
    unregisterPrinter(w.deviceId)
    registerPrinter(w.deviceId, noReadsDriver(async () => { throw tremolRefusal(0x34) }))
    noteReceiptCommand(w.deviceId, 'openFiscalReceipt', true)
    try {
      const r = await press(w, {})
      expect(r.json.code).toBe('device_receipt_open_in_doubt')
      expect(r.json.receipts).toEqual([])
      expect(r.json.message).toContain('If Cash Register Sales shows nothing in doubt, a manager finishes the receipt on the device')
      expect(r.json.message).not.toMatch(/cancel/i)
      expect(receiptRefusalKey(r.json)).toBe('pos.close.deviceReceiptOpenMaybeInDoubt')
      expect(textOf(catalogue('en'), 'pos.close.deviceReceiptOpenMaybeInDoubt')).toContain('If Cash Register Sales shows nothing in doubt, a manager finishes the receipt on the device')
      for (const loc of LOCALES) {
        const text = String(textOf(catalogue(loc), 'pos.close.deviceReceiptOpenMaybeInDoubt'))
        expect({ loc, longer: text.length > String(textOf(catalogue(loc), 'pos.close.deviceReceiptOpen')).length + 60 }).toEqual({ loc, longer: true })
      }
      // 36h with a receipt seen left open: still never a sale.
      unregisterPrinter(w.deviceId)
      registerPrinter(w.deviceId, noReadsDriver(async () => { throw tremolRefusal(0x36) }))
      noteReceiptCommand(w.deviceId, 'openFiscalReceipt', true)
      expect((await press(w, {})).json.code).toBe('device_receipt_open')
    } finally {
      noteReceiptCommand(w.deviceId, 'isReceiptOpen', true, false)
    }
  })
  // ── The eleventh review ───────────────────────────────────────────────────────────────────────────────────────

  it('the printer gate off on a session that carries LGR\'s Z: it closes as without a fiscal report, keeps LGR\'s Z, and never says to print one by hand', async () => {
    const w = await world()
    await postingOn(w)
    // A person's close with the device held: LGR's Z prints, and the close cannot be recorded.
    expect((await notRecorded(() => press(w, {}))).json.code).toBe('z_not_recorded')
    expect(zs(w)).toBe(1)
    const left = await sessionOf(w.sessionId)
    expect(left.zReportNumber).toBeTruthy()
    // The next morning the device is not held, and the gate is off: the Z would be the device's, by hand (#1266).
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
    away(w)
    // The dialog, before: LGR's Z closed the day, never "print the Z on the device".
    const preview = await w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`)
    expect(preview.status).toBe(200)
    expect(preview.json.zOnDevice).toBeUndefined()
    expect(preview.json.lgrsZ).toEqual({ zReportNumber: left.zReportNumber })
    const r = await press(w, {})
    expect(r.status).toBe(200)
    expect(r.json.fiscalStatus).toBe('skipped')
    expect(r.json.zOnDevice).toBeUndefined()
    expect(r.json.lgrsZ).toEqual({ zReportNumber: left.zReportNumber })
    // Closed as a close without a fiscal report: LGR's Z stays the session's, nothing printed, no report on the device.
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closed')
    expect(s.fiscalStatus).toBe('skipped')
    expect(s.zReportNumber).toBe(left.zReportNumber)
    expect(s.fiscalClosedAt).toEqual(left.fiscalClosedAt)
    expect(s.closeNotRecorded).toBeUndefined()
    expect(s.reportPrintedAt).toBeUndefined()
    expect(zs(w)).toBe(1)
    for (const loc of LOCALES) {
      for (const key of ['pos.close.lgrsZ', 'pos.close.lgrsZDone']) {
        expect({ loc, key, n: String(textOf(catalogue(loc), key)).includes('{n}') }).toEqual({ loc, key, n: true })
        expect({ loc, key, text: typeof textOf(catalogue(loc), `${key}NoNumber`) }).toEqual({ loc, key, text: 'string' })
      }
    }
    expect(textOf(catalogue('en'), 'pos.close.lgrsZDone')).toContain('print no Z-report on the device')
  })

  it('the automatic close on a session that carries LGR\'s Z, its device not held, owes nothing: z_not_recorded, put back', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: lgrsZ() }).exec()
    away(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'z_not_recorded' }])
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.zOwed).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(s.closeLeaseUntil).toBeUndefined()
    expect(s.autoCloseClaimedAt).toBeUndefined()
    expect(zAsked(w)).toBe(0)
  })

  it('the guard reads the session afresh: LGR\'s Z landing after the claim, a fiscal report asked, prints nothing', async () => {
    const w = await world()
    const claim = POSSession.findOneAndUpdate.bind(POSSession)
    const lands = spyOn(POSSession, 'findOneAndUpdate').mockImplementation(((filter: any, update: any, opts: any) => {
      const q: any = claim(filter, update, opts)
      if (update?.$set?.status !== 'closing_control') return q
      return { exec: async () => {
        const pre = await q.exec()
        await POSSession.updateOne({ _id: w.sessionId }, { $set: lgrsZ() }).exec()
        return pre
      } }
    }) as any)
    let r: Awaited<ReturnType<typeof press>>
    try {
      r = await press(w, {})
    } finally {
      lands.mockRestore()
    }
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('z_not_recorded')
    expect(zAsked(w)).toBe(0)
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.fiscalClosedAt).toBeTruthy()
    expect(s.zNotRun).toBeUndefined()
  })

  it('the guard\'s fresh read that throws puts the session back plainly and answers 503 in our own words, never left closing', async () => {
    const w = await world()
    const findOne = POSSession.findOne.bind(POSSession)
    let thrown = 0
    const guardsRead = (p: any) => !!p && p.zReportNumber === 1 && p.zReport === 1 && p.fiscalClosedAt === 1 && p.fiscalDeviceId === 1 && Object.keys(p).length === 4
    const reads = spyOn(POSSession, 'findOne').mockImplementation(((filter: any, projection: any, ...rest: any[]) => {
      if (!guardsRead(projection)) return (findOne as any)(filter, projection, ...rest)
      thrown++
      return { lean: () => ({ exec: async () => { throw new Error('the database went away') } }) }
    }) as any)
    let r: Awaited<ReturnType<typeof press>>
    try {
      r = await press(w, {})
    } finally {
      reads.mockRestore()
    }
    expect(thrown).toBe(1)
    expect(r.status).toBe(503)
    expect(r.json.code).toBe('close_session_unread')
    expect(r.json.message).not.toContain('database')
    expect(receiptRefusalKey(r.json)).toBe('pos.close.sessionUnread')
    for (const loc of LOCALES) expect({ loc, text: typeof textOf(catalogue(loc), 'pos.close.sessionUnread') }).toEqual({ loc, text: 'string' })
    // Put back as the claim found it: no failure, no mark of a close that may have printed.
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.closeLeaseUntil).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(s.closeNotRecorded).toBeUndefined()
    expect(zAsked(w)).toBe(0)
    // Closed again: one Z.
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('the device page\'s Z lists a session that carries LGR\'s Z apart, never as one this Z closes, and still asks (twelfth review)', async () => {
    const w = await world()
    const zOn = (body: Record<string, unknown> = {}) => w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, body)
    const number = (await sessionOf(w.sessionId)).sessionNumber
    // A plain open session: the page asks first, as before.
    let r = await zOn()
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('sessions_open')
    expect(r.json.sessions.map((s: any) => s.id)).toEqual([w.sessionId])
    expect(r.json.closedByLgrsZ).toBeUndefined()
    // It carries LGR's Z of this device, and another session is open beside it: only the other asks; it is named apart.
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { ...lgrsZ(), fiscalDeviceId: w.deviceId } }).exec()
    const copy: any = await sessionOf(w.sessionId)
    const otherId = new mongoose.Types.ObjectId()
    await POSSession.create({
      ...copy, _id: otherId, sessionNumber: `${number}-B`, cashierId: new mongoose.Types.ObjectId(),
      zReportNumber: undefined, fiscalClosedAt: undefined, fiscalDeviceId: undefined,
    })
    r = await zOn()
    expect(r.status).toBe(409)
    expect(r.json.sessions.map((s: any) => s.id)).toEqual([String(otherId)])
    expect(r.json.closedByLgrsZ).toEqual([{ id: w.sessionId, number, cashier: expect.any(String), zReportNumber: '0000042' }])
    expect(zAsked(w)).toBe(0)
    // With it alone open, the page still asks (twelfth review, N1), in words that name LGR's Z and say this Z closes the
    // device's NEXT fiscal day; it is never listed as a session this Z closes.
    await POSSession.updateOne({ _id: otherId }, { $set: { status: 'closed' } }).exec()
    r = await zOn()
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('closed_by_lgrs_z')
    expect(r.json.sessions).toEqual([])
    expect(r.json.closedByLgrsZ.map((s: any) => s.id)).toEqual([w.sessionId])
    expect(r.json.message).toContain(`Session ${number} was closed by LGR's Z-report No. 0000042`)
    expect(r.json.message).toContain('NEXT fiscal day')
    expect(zAsked(w)).toBe(0)
    // Confirmed, it prints, and the answer still names it, to close without a fiscal report.
    r = await zOn({ confirmed: true })
    expect(r.status).toBe(200)
    expect(r.json.closedByLgrsZ.map((s: any) => s.id)).toEqual([w.sessionId])
    expect(zs(w)).toBe(1)
    // LGR's Z on another device closed that device's day, not this one's: an open session as any other.
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalDeviceId: new mongoose.Types.ObjectId() } }).exec()
    r = await zOn()
    expect(r.status).toBe(409)
    expect(r.json.sessions.map((s: any) => s.id)).toEqual([w.sessionId])
    expect(textOf(catalogue('en'), 'pos.device.reports.zClosedByLgrsZ')).toContain('LGR\'s Z-report No. {n}; this Z-report closes the device\'s NEXT fiscal day')
    for (const loc of LOCALES) {
      expect({ loc, title: typeof textOf(catalogue(loc), 'pos.device.reports.zClosedByLgrsZTitle') }).toEqual({ loc, title: 'string' })
      expect({ loc, n: String(textOf(catalogue(loc), 'pos.device.reports.zClosedByLgrsZ')).includes('{n}') }).toEqual({ loc, n: true })
      expect({ loc, s: String(textOf(catalogue(loc), 'pos.device.reports.zStillToCloseWithoutFiscal')).includes('{sessions}') }).toEqual({ loc, s: true })
      for (const key of ['zClosedByLgrsZBody', 'zClosedByLgrsZNoNumber']) {
        expect({ loc, key, text: typeof textOf(catalogue(loc), `pos.device.reports.${key}`) }).toEqual({ loc, key, text: 'string' })
      }
    }
  })

  it('a receipt open at the Z: a document only queued for the device\'s turn is named as waiting to print, never in doubt; the named words end as the unnamed', async () => {
    const w = await world()
    const sold = await w.sell(2)
    expect(sold.status).toBe(200)
    const docId = String(sold.json.transaction.id)
    unregisterPrinter(w.deviceId)
    registerPrinter(w.deviceId, noReadsDriver(async () => { throw tremolRefusal(0x34) }))
    // Another session's sale on the device, pending, its lease live, nothing of it sent yet: queued for its turn.
    await Invoice.updateOne({ _id: docId }, {
      $set: { 'register.sessionId': new mongoose.Types.ObjectId(), 'register.fiscal.state': 'pending', leaseUntil: new Date(Date.now() + 60 * 60_000) },
      $unset: { 'register.fiscal.attemptedAt': 1 },
    }).exec()
    const number = String((await Invoice.findById(docId).lean<any>().exec()).invoiceNumber)
    let r = await press(w, {})
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('device_receipt_open')
    expect(r.json.receipts).toBeUndefined()
    expect(r.json.waiting).toEqual([{ id: docId, number }])
    expect(r.json.message).toContain(`Waiting to print on the device, not in doubt: ${number}.`)
    expect(receiptRefusalKey(r.json)).toBe('pos.close.deviceReceiptOpenWaiting')
    // Seen left open here as well: maybe a sale in doubt, none named, and the queued one still waiting.
    noteReceiptCommand(w.deviceId, 'openFiscalReceipt', true)
    try {
      r = await press(w, {})
      expect(r.json.code).toBe('device_receipt_open_in_doubt')
      expect(r.json.receipts).toEqual([])
      expect(r.json.waiting).toEqual([{ id: docId, number }])
      expect(receiptRefusalKey(r.json)).toBe('pos.close.deviceReceiptOpenMaybeInDoubtWaiting')
    } finally {
      noteReceiptCommand(w.deviceId, 'isReceiptOpen', true, false)
    }
    // Sent to the device (an attempt): in doubt, named, and the named words end as the unnamed ones.
    await Invoice.updateOne({ _id: docId }, { $set: { 'register.fiscal.attemptedAt': new Date() } }).exec()
    r = await press(w, {})
    expect(r.json.code).toBe('device_receipt_open_in_doubt')
    expect(r.json.receipts).toEqual([{ id: docId, number }])
    expect(r.json.waiting).toBeUndefined()
    expect(r.json.message).toContain('If Cash Register Sales shows nothing in doubt, a manager finishes the receipt on the device')
    expect(receiptRefusalKey(r.json)).toBe('pos.close.deviceReceiptOpenInDoubt')
    // Its lease lapsed with nothing sent: its request died, and nothing proves it: in doubt too.
    await Invoice.updateOne({ _id: docId }, { $set: { leaseUntil: new Date(Date.now() - 60_000) }, $unset: { 'register.fiscal.attemptedAt': 1 } }).exec()
    r = await press(w, {})
    expect(r.json.receipts).toEqual([{ id: docId, number }])
    expect(zs(w)).toBe(0)
    for (const loc of LOCALES) {
      const cat = catalogue(loc)
      const unnamed = String(textOf(cat, 'pos.close.deviceReceiptOpenMaybeInDoubt'))
      const tail = unnamed.slice(unnamed.lastIndexOf('. ', unnamed.length - 3) + 2)
      expect({ loc, ends: String(textOf(cat, 'pos.close.deviceReceiptOpenInDoubt')).endsWith(tail) }).toEqual({ loc, ends: true })
      for (const key of ['deviceReceiptOpenWaiting', 'deviceReceiptOpenInDoubtWaiting', 'deviceReceiptOpenMaybeInDoubtWaiting']) {
        expect({ loc, key, w: String(textOf(cat, `pos.close.${key}`)).includes('{waiting}') }).toEqual({ loc, key, w: true })
      }
    }
  })

  // ── The twelfth review ────────────────────────────────────────────────────────────────────────────────────────

  /** The printer gate off and nothing holding the device: a close's Z would be the device's, by hand (#1266). */
  const gateOffAway = async (w: TillWorld) => {
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
    away(w)
  }
  /**
   * The close's own read of the session as it stands after its claim (`expected`) throws, once: a read between the claim
   * and the first command to the device. Any other read passes.
   */
  function readAfterClaimThrows(w: TillWorld) {
    const findOne = POSSession.findOne.bind(POSSession)
    const state = { thrown: 0 }
    const spy = spyOn(POSSession, 'findOne').mockImplementation(((filter: any, projection: any, ...rest: any[]) => {
      const q: any = (findOne as any)(filter, projection, ...rest)
      if (projection !== undefined || !filter?.orgId || String(filter?._id) !== w.sessionId || state.thrown) return q
      const exec = q.exec.bind(q)
      q.exec = async (...a: any[]) => {
        const got = await exec(...a)
        if (got?.status !== 'closing_control' || state.thrown) return got
        state.thrown++
        throw new Error('the database went away')
      }
      return q
    }) as any)
    return { state, restore: () => spy.mockRestore() }
  }

  it('LGR\'s Z on device A, the gate off, the close resolving device B: B\'s day by hand, both named; the session keeps naming A (thirteenth review)', async () => {
    const w = await world()
    await postingOn(w)
    // LGR's Z prints on A (held), and the close cannot be recorded: the session carries it, naming A.
    expect((await notRecorded(() => press(w, {}))).json.code).toBe('z_not_recorded')
    expect(zs(w)).toBe(1)
    const left = await sessionOf(w.sessionId)
    expect(String(left.fiscalDeviceId)).toBe(w.deviceId)
    const a: any = await FiscalDevice.findById(w.deviceId).lean().exec()
    // A second device B, the newest: the one a close of the warehouse takes first with neither held.
    const b = await createTestFiscalDevice(w.org._id, w.warehouse._id, { deviceNumber: 'ED654321', name: 'Till B', manufacturer: 'eltrade', isActive: true } as any)
    await gateOffAway(w)
    const cashier = await w.tokenAs('sales')
    // The preview and the close resolve B: a close as #1266's (`zOnDevice`), whose words say LGR's Z No. … on A closed this
    // session's day and B's is closed on B by hand: never an unqualified "LGR printed no Z" (thirteenth review).
    const named = { zReportNumber: left.zReportNumber, printedOn: { name: a.name, deviceNumber: a.deviceNumber }, byHandOn: { name: 'Till B', deviceNumber: 'ED654321' } }
    const preview = await w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`, undefined, undefined, cashier)
    expect(preview.json.fiscalDevice.id).toBe(String(b._id))
    expect(preview.json.zOnDevice).toBe(true)
    expect(preview.json.lgrsZ).toEqual(named)
    // Its record fails: the cashier closes it again (`gateOff`, a Retry), in words that never say "print no Z" of B's day.
    const failed = await notRecorded(() => w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } }, undefined, cashier))
    expect(failed.status).toBe(500)
    expect(failed.json).toMatchObject({ code: 'z_not_recorded', gateOff: true, elsewhere: true })
    expect(failed.json.message).not.toMatch(/manager/i)
    expect(receiptRefusalKey(failed.json)).toBe('pos.close.zNotRecordedGateOffElsewhere')
    const r = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } }, undefined, cashier)
    expect(r.status).toBe(200)
    expect(r.json.fiscalStatus).toBe('skipped')
    expect(r.json.zOnDevice).toBe(true)
    expect(r.json.lgrsZ).toEqual(named)
    // ⚠ Never overwritten: LGR's Z printed on A, and the session says so.
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('closed')
    expect(String(s.fiscalDeviceId)).toBe(w.deviceId)
    expect(String(r.json.session.fiscalDeviceId)).toBe(w.deviceId)
    expect(s.zReportNumber).toBe(left.zReportNumber)
    expect(zs(w)).toBe(1)
    for (const loc of LOCALES) {
      const cat = catalogue(loc)
      for (const key of ['pos.close.lgrsZElsewhereByHand', 'pos.close.lgrsZElsewhereByHandDone']) {
        const text = String(textOf(cat, key))
        const none = String(textOf(cat, `${key}NoNumber`))
        expect({ loc, key, ok: text.includes('{n}') && [text, none].every(x => x.includes('{device}') && x.includes('{here}')) && !none.includes('{n}') }).toEqual({ loc, key, ok: true })
      }
      expect({ loc, text: String(textOf(cat, 'pos.close.zNotRecordedGateOffElsewhere')).length > 0 }).toEqual({ loc, text: true })
    }
    expect(String(textOf(catalogue('en'), 'pos.close.lgrsZElsewhereByHandDone'))).not.toContain('LGR printed no Z')
    expect(String(textOf(catalogue('en'), 'pos.close.zNotRecordedGateOffElsewhere'))).not.toMatch(/manager/i)
  })

  it('a close of a session whose day LGR\'s Z closed prints no report on the device, even one connected by the report\'s turn', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { ...lgrsZ(), fiscalDeviceId: w.deviceId } }).exec()
    await gateOffAway(w)
    // The bridge comes back while the close reads the session afresh: the device is connected at the report.
    const findOne = POSSession.findOne.bind(POSSession)
    let back = 0
    const spy = spyOn(POSSession, 'findOne').mockImplementation(((filter: any, projection: any, ...rest: any[]) => {
      if (projection?.fiscalDeviceId === 1 && projection?.zReportNumber === 1 && !back++) reconnect(w)
      return (findOne as any)(filter, projection, ...rest)
    }) as any)
    const asked = w.sim!.asked.length
    let r: Awaited<ReturnType<typeof press>>
    try {
      r = await press(w, {})
    } finally {
      spy.mockRestore()
    }
    expect(back).toBe(1)
    expect(r.status).toBe(200)
    expect(r.json.lgrsZ).toEqual({ zReportNumber: '0000042' })
    const s = await sessionOf(w.sessionId)
    expect(s.reportPrintedAt).toBeUndefined()
    expect(s.reportError).toBeUndefined()
    expect(w.sim!.asked.length).toBe(asked)
  })

  it('LGR\'s Z by its number, from the stored answer\'s closure when the session has none, and words with no number when the device gave none', async () => {
    expect(lgrsZOf({ zReportNumber: '0000042', zReport: { closure: '0000077' } })).toEqual({ zReportNumber: '0000042' })
    expect(lgrsZOf({ zReport: { closure: '0000077' } })).toEqual({ zReportNumber: '0000077' })
    expect(lgrsZOf({ zReportNumber: 'unknown', fiscalClosedAt: new Date() })).toEqual({})
    expect(lgrsZOf({ fiscalClosedAt: new Date() })).toEqual({})
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { zReport: { closure: '0000077' }, fiscalClosedAt: new Date(), fiscalDeviceId: w.deviceId } }).exec()
    const preview = () => w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`)
    expect((await preview()).json.lgrsZ).toEqual({ zReportNumber: '0000077' })
    let page = await w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, {})
    expect(page.json.closedByLgrsZ).toEqual([expect.objectContaining({ id: w.sessionId, zReportNumber: '0000077' })])
    // A Tremol's Z (no number): the words with none.
    await POSSession.updateOne({ _id: w.sessionId }, { $unset: { zReport: 1 } }).exec()
    expect((await preview()).json.lgrsZ).toEqual({})
    page = await w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, {})
    expect(page.json.closedByLgrsZ[0].zReportNumber).toBeUndefined()
    expect(page.json.message).toContain('was closed by LGR\'s Z-report;')
    for (const loc of LOCALES) {
      for (const key of ['pos.close.lgrsZNoNumber', 'pos.close.lgrsZDoneNoNumber', 'pos.close.lgrsZAskManagerNoNumber', 'pos.device.reports.zClosedByLgrsZNoNumber']) {
        const text = textOf(catalogue(loc), key)
        expect({ loc, key, ok: typeof text === 'string' && !text.includes('{n}') }).toEqual({ loc, key, ok: true })
      }
    }
    expect(zAsked(w)).toBe(0)
  })

  it('a read between the claim and the device that throws puts the session back and answers 503 in our words; nothing printed', async () => {
    const w = await world()
    const reads = readAfterClaimThrows(w)
    let r: Awaited<ReturnType<typeof press>>
    try {
      r = await press(w, {})
    } finally {
      reads.restore()
    }
    expect(reads.state.thrown).toBe(1)
    expect(r.status).toBe(503)
    expect(r.json.code).toBe('close_session_unread')
    expect(r.json.message).not.toContain('database')
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.closeLeaseUntil).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(zAsked(w)).toBe(0)
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('a read that throws, and the release after it too: still 503 in our words, the session left to its lease', async () => {
    const w = await world()
    const reads = readAfterClaimThrows(w)
    const updateOne = POSSession.updateOne.bind(POSSession)
    let refused = 0
    const puts = spyOn(POSSession, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      if (update?.$set?.status === 'open') {
        refused++
        throw new Error('the database went away')
      }
      return (updateOne as any)(filter, update, ...rest)
    }) as any)
    let r: Awaited<ReturnType<typeof press>>
    try {
      r = await press(w, {})
    } finally {
      puts.mockRestore()
      reads.restore()
    }
    expect(reads.state.thrown).toBe(1)
    expect(refused).toBe(1)
    expect(r.status).toBe(503)
    expect(r.json.code).toBe('close_session_unread')
    expect(r.json.message).not.toContain('database')
    // Nothing could be written: the session stays closing until its lease lapses, and nothing was sent to the device.
    expect((await sessionOf(w.sessionId)).status).toBe('closing_control')
    expect(zAsked(w)).toBe(0)
  })

  it('the preview says what this person\'s press does on a session whose day LGR\'s Z closed; a gate-off close that cannot be recorded lets the cashier close again', async () => {
    const w = await world()
    await postingOn(w)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { ...lgrsZ(), fiscalDeviceId: w.deviceId } }).exec()
    const cashier = await w.tokenAs('sales')
    const preview = (as?: string) => w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`, undefined, undefined, as)
    // The gate on, the device held: only a manager's close without a fiscal report closes it.
    expect((await preview(cashier)).json.lgrsZ).toEqual({ zReportNumber: '0000042', askManager: true })
    expect((await preview()).json.lgrsZ).toEqual({ zReportNumber: '0000042' })
    const refused = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } }, undefined, cashier)
    expect(refused.status).toBe(409)
    expect(refused.json.code).toBe('z_not_recorded')
    // The gate off, nothing holding the device: anybody's press closes it without a fiscal report.
    await gateOffAway(w)
    expect((await preview(cashier)).json.lgrsZ).toEqual({ zReportNumber: '0000042' })
    // Its record fails: the cashier is told to close it again, no manager needed, and does.
    const failed = await notRecorded(() => w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } }, undefined, cashier))
    expect(failed.status).toBe(500)
    expect(failed.json).toMatchObject({ code: 'z_not_recorded', gateOff: true })
    expect(failed.json.message).not.toMatch(/manager/i)
    expect(receiptRefusalKey(failed.json)).toBe('pos.close.zNotRecordedGateOff')
    expect(String(textOf(catalogue('en'), 'pos.close.zNotRecordedGateOff'))).not.toMatch(/manager/i)
    expect(String(textOf(catalogue('en'), 'pos.close.lgrsZAskManager'))).toMatch(/manager/i)
    for (const loc of LOCALES) {
      for (const key of ['pos.close.zNotRecordedGateOff', 'pos.close.lgrsZAskManager']) {
        expect({ loc, key, text: typeof textOf(catalogue(loc), key) }).toEqual({ loc, key, text: 'string' })
      }
    }
    const again = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } }, undefined, cashier)
    expect(again.status).toBe(200)
    expect(again.json.lgrsZ).toEqual({ zReportNumber: '0000042' })
    expect(zs(w)).toBe(0)
  })
  // ── The thirteenth review ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * `model.method`, called with what `match` takes, throws once the close holds the session (`closing_control`): a read or
   * a write between the claim and the device's first command. Any other call, and every call before the claim, passes.
   * A plain `Error` by default (seventeenth review): whatever the opener throws, a close reads it as the opener's, never as
   * its own Z failing on the device.
   */
  function afterClaimThrows(w: TillWorld, model: any, method: string, match: (...args: any[]) => boolean, error: () => unknown = () => new Error('the database went away')) {
    const real = model[method].bind(model)
    const state = { thrown: 0 }
    const spy = spyOn(model, method).mockImplementation(((...args: any[]) => {
      const q: any = real(...args)
      if (state.thrown || !match(...args)) return q
      const exec = q.exec.bind(q)
      q.exec = async (...a: any[]) => {
        if (!state.thrown && (await POSSession.findById(w.sessionId, { status: 1 }).lean<any>().exec())?.status === 'closing_control') {
          state.thrown++
          throw error()
        }
        return exec(...a)
      }
      return q
    }) as any)
    return { state, restore: () => spy.mockRestore() }
  }
  /** The close's lease renewed (`renewLease`): a write of `closeLeaseUntil` alone. */
  const renewsLease = (_filter: any, update: any) => !!update?.$set?.closeLeaseUntil && !update.$set.status
  /** A press whose read or write before the device threw: put back plainly, 503 in our words, the device untouched. */
  async function unreadAndPutBack(w: TillWorld, press: () => Promise<{ status: number; json: any }>, throws: { state: { thrown: number }; restore: () => void }) {
    let r: { status: number; json: any }
    try {
      r = await press()
    } finally {
      throws.restore()
    }
    expect(throws.state.thrown).toBe(1)
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 503, code: 'close_session_unread' })
    expect(r.json.message).not.toContain('database')
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.closeLeaseUntil).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(s.fiscalError).toBeUndefined()
    expect(s.zNotRun).toBeUndefined()
    expect((await FiscalDevice.findById(w.deviceId).lean<any>().exec()).status).not.toBe('error')
    expect(zAsked(w)).toBe(0)
  }

  it('the lease\'s renewal in the Z\'s turn that throws is never the device\'s failure: 503 in our words, put back, the device untouched', async () => {
    const w = await world()
    await unreadAndPutBack(w, () => press(w, {}), afterClaimThrows(w, POSSession, 'updateOne', renewsLease))
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('the lease\'s renewal for an owed Z, before the turn, that throws: 503 in our words, never left closing', async () => {
    const w = await world()
    const exists = POSSession.exists.bind(POSSession)
    const owes = spyOn(POSSession, 'exists').mockImplementation(((filter: any, ...rest: any[]) =>
      filter?.['zOwed.deviceId'] ? { exec: async () => ({ _id: new mongoose.Types.ObjectId() }) } : (exists as any)(filter, ...rest)) as any)
    try {
      await unreadAndPutBack(w, () => press(w, {}), afterClaimThrows(w, POSSession, 'updateOne', renewsLease))
    } finally {
      owes.mockRestore()
    }
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('the read of an owed Z on the device that throws: 503 in our words, never left closing', async () => {
    const w = await world()
    await unreadAndPutBack(w, () => press(w, {}), afterClaimThrows(w, POSSession, 'exists', (filter: any) => !!filter?.['zOwed.deviceId']))
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('the read of the printer gate that throws (a device nothing holds): 503 in our words, never left closing', async () => {
    const w = await world()
    away(w)
    await unreadAndPutBack(w, () => press(w, {}), afterClaimThrows(w, Org, 'findById', (_id: any, projection: any) => projection?.['settings.cashRegister'] === 1))
    expect((await sessionOf(w.sessionId)).status).toBe('open')
  })

  /**
   * #1349 (fourteenth review): an earlier session of the device owes its Z (a copy of this one, closed by itself), so the
   * opener of this close's turn prints it first. After the world's look, with a sale's cash in the device's registers.
   */
  async function earlierOwes(w: TillWorld): Promise<string> {
    await pastTheWorldsLook()
    expect((await w.sell(2)).status).toBe(200)
    const { _id, deviceFloat: _float, ...s }: any = await POSSession.findById(w.sessionId).lean().exec()
    const device: any = await FiscalDevice.findById(w.deviceId).lean().exec()
    const earlier = new mongoose.Types.ObjectId()
    await POSSession.collection.insertOne({
      ...s, _id: earlier, sessionNumber: `${s.sessionNumber}-E`, status: 'closed', closedAt: new Date(), fiscalStatus: 'owed',
      zOwed: { deviceId: new mongoose.Types.ObjectId(w.deviceId), deviceNumber: device.deviceNumber, state: 'owed', since: new Date() },
    })
    return String(earlier)
  }
  /**
   * A press whose own Z did not run after the opener's owed Z went to the device: 503 of its own, whose words never say
   * "nothing was printed", put back plainly, the device untouched; the owed Z printed once, this session's none.
   */
  async function notRunAfterOwedZ(w: TillWorld, throws: { state: { thrown: number }; restore: () => void }, zsAfter = 1) {
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      throws.restore()
    }
    expect(throws.state.thrown).toBe(1)
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 503, code: 'close_not_run_owed_z' })
    expect(r.json.message).not.toContain('database')
    expect(r.json.message).not.toContain('nothing was printed')
    const key = receiptRefusalKey(r.json)
    expect(key).toBe('pos.close.notRunOwedZ')
    for (const loc of LOCALES) expect(typeof textOf(catalogue(loc), key!)).toBe('string')
    expect(String(textOf(catalogue('en'), key!))).not.toContain('nothing was printed')
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.closeLeaseUntil).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(s.fiscalError).toBeUndefined()
    expect(s.zOwed).toBeUndefined()
    expect((await FiscalDevice.findById(w.deviceId).lean<any>().exec()).status).not.toBe('error')
    expect(zs(w)).toBe(zsAfter)
  }

  it('an owed Z the opener printed whose record throws: this session\'s Z not run, 503 of its own; the next look finds the owed Z printed', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    await notRunAfterOwedZ(w, afterClaimThrows(w, POSSession, 'findOneAndUpdate', (filter: any, update: any) => filter?.fiscalStatus === 'owed' && update?.$set?.['zOwed.state'] === 'printed'))
    // The owed Z stays owed with its attempt on record: the next look judges it, by the registers it zeroed.
    const left = await sessionOf(earlier)
    expect(left.fiscalStatus).toBe('owed')
    expect(left.zOwed.attemptedAt).toBeTruthy()
    expect((await press(w, {})).status).toBe(200)
    expect((await sessionOf(earlier)).zOwed.state).toBe('printed')
    expect(zs(w)).toBe(2)
  })

  it('the renewal in the Z\'s turn that throws after the opener printed an owed Z: 503 of its own, never "nothing was printed"', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    // The first renewal is the one for the owed Z, before the turn; the second is in the turn, after the opener.
    let renewals = 0
    await notRunAfterOwedZ(w, afterClaimThrows(w, POSSession, 'updateOne', (f: any, u: any) => renewsLease(f, u) && ++renewals === 2))
    expect((await sessionOf(earlier)).fiscalStatus).toBe('closed')
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(2)
  })

  // ── The fifteenth review ──────────────────────────────────────────────────────────────────────────────────────

  /** The driver's own failure, as it reaches a turn: its name, the host and port in its words, a transaction's label. */
  const driversFailure = () => Object.assign(new Error('connection 7 to 192.0.2.10:27017 closed'), { name: 'MongoNetworkError', errorLabels: ['TransientTransactionError'] })

  it('the opener\'s read that throws the driver\'s error in a sale: 500 by its reference, never the host', async () => {
    const w = await world()
    await pastTheWorldsLook()
    // The wrapper keeps the driver's error as its cause, and its labels, for a retry that asks them.
    const wrapped = new OwedZOpenerError(driversFailure(), false)
    expect(wrapped.cause).toMatchObject({ name: 'MongoNetworkError' })
    expect(wrapped.errorLabels).toEqual(['TransientTransactionError'])
    const real = POSSession.find.bind(POSSession)
    let thrown = 0
    const reads = spyOn(POSSession, 'find').mockImplementation(((...args: any[]) => {
      const q: any = (real as any)(...args)
      if (thrown || !args[0]?.['zOwed.deviceId']) return q
      q.exec = async () => { thrown++; throw driversFailure() }
      return q
    }) as any)
    let sold: { status: number; json: any }
    try {
      sold = await w.sell(2)
    } finally {
      reads.mockRestore()
    }
    expect(thrown).toBe(1)
    expect(sold.status).toBe(500)
    expect(sold.json.message).not.toContain('192.0.2.10')
    expect(sold.json.message).not.toContain(':27017')
    expect(sold.json.message).toMatch(/\(ref [0-9a-f]{10}\)$/)
    expect(w.sim!.receipts.length).toBe(0)
  })

  it('the opener\'s read that throws the driver\'s error in a close: 503 in our words, put back, the device untouched', async () => {
    const w = await world()
    await unreadAndPutBack(w, () => press(w, {}), afterClaimThrows(w, POSSession, 'find', (filter: any) => !!filter?.['zOwed.deviceId'], driversFailure))
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('the owed Z\'s attempt that cannot be written, after the opener asked the device: 503 of its own, never "nothing was printed"', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    await notRunAfterOwedZ(w, afterClaimThrows(w, POSSession, 'updateMany', (f: any, u: any) => f?.fiscalStatus === 'owed' && !!u?.$set?.['zOwed.attemptedAt']), 0)
    // Nothing of the owed Z went out: it stays owed with no attempt, and prints first at the next press.
    const left = await sessionOf(earlier)
    expect(left.fiscalStatus).toBe('owed')
    expect(left.zOwed.attemptedAt).toBeUndefined()
    expect((await press(w, {})).status).toBe(200)
    expect((await sessionOf(earlier)).fiscalStatus).toBe('closed')
    expect(zs(w)).toBe(2)
  })

  it('a renewal that throws after the opener found an earlier attempt printed, with nothing sent now: "nothing was printed" holds', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    await notRunAfterOwedZ(w, afterClaimThrows(w, POSSession, 'findOneAndUpdate', (filter: any, update: any) => filter?.fiscalStatus === 'owed' && update?.$set?.['zOwed.state'] === 'printed'))
    let renewals = 0
    const throws = afterClaimThrows(w, POSSession, 'updateOne', (f: any, u: any) => renewsLease(f, u) && ++renewals === 2)
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      throws.restore()
    }
    expect(throws.state.thrown).toBe(1)
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 503, code: 'close_session_unread' })
    expect((await sessionOf(earlier)).zOwed.state).toBe('printed')
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    expect(zs(w)).toBe(1)
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(2)
  })

  it('a close that lost its hold after the opener printed an owed Z: taken over, and that slip is the earlier session\'s', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    // The renewal in the turn, after the opener: meanwhile another press put the session back (`reopenDeadClose`).
    const real = POSSession.updateOne.bind(POSSession)
    let renewals = 0
    const lapses = spyOn(POSSession, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      if (renewsLease(filter, update) && ++renewals === 2) {
        const q: any = (real as any)(filter, update, ...rest)
        const exec = q.exec.bind(q)
        q.exec = async () => {
          await (real as any)({ _id: w.sessionId }, { $set: { status: 'open' }, $unset: { closeLeaseUntil: 1 } }).exec()
          return exec()
        }
        return q
      }
      return (real as any)(filter, update, ...rest)
    }) as any)
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      lapses.mockRestore()
    }
    expect(renewals).toBeGreaterThanOrEqual(2)
    expect({ status: r.status, code: r.json.code, owedZ: r.json.owedZ }).toEqual({ status: 400, code: 'close_taken_over', owedZ: true })
    expect(r.json.message).toContain('earlier session')
    const key = receiptRefusalKey(r.json)
    expect(key).toBe('pos.close.takenOverOwedZ')
    for (const loc of LOCALES) expect(typeof textOf(catalogue(loc), key!)).toBe('string')
    expect(receiptRefusalKey({ code: 'close_taken_over' })).toBe('pos.close.takenOver')
    expect((await sessionOf(earlier)).fiscalStatus).toBe('closed')
    expect((await sessionOf(w.sessionId)).status).toBe('open')
    expect(zs(w)).toBe(1)
  })

  it('a close whose own Z printed names its device outright, over another the session named', async () => {
    const w = await world()
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalDeviceId: new mongoose.Types.ObjectId() } }).exec()
    const r = await press(w, {})
    expect({ status: r.status, fiscalStatus: r.json.fiscalStatus }).toEqual({ status: 200, fiscalStatus: 'closed' })
    expect(String((await sessionOf(w.sessionId)).fiscalDeviceId)).toBe(w.deviceId)
    expect(String(r.json.session.fiscalDeviceId)).toBe(w.deviceId)
    expect(zs(w)).toBe(1)
  })

  it('LGR\'s Z on another device, a press that would be refused: the preview names that device, and a cashier asks a manager', async () => {
    const w = await world()
    const a = await createTestFiscalDevice(w.org._id, w.warehouse._id, { deviceNumber: 'ED654321', name: 'Till A', manufacturer: 'eltrade', isActive: true } as any)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { ...lgrsZ(), fiscalDeviceId: a._id } }).exec()
    const cashier = await w.tokenAs('sales')
    const preview = (as?: string) => w.call('GET', `/trade/pos/session/${w.sessionId}/close-preview`, undefined, undefined, as)
    // The close resolves this warehouse's held device, not A: the guard refuses a fiscal report over LGR's Z on any device.
    const seen = await preview(cashier)
    expect(seen.json.fiscalDevice.id).toBe(w.deviceId)
    expect(seen.json.zOnDevice).toBeUndefined()
    const printedOn = { name: 'Till A', deviceNumber: 'ED654321' }
    expect(seen.json.lgrsZ).toEqual({ zReportNumber: '0000042', printedOn, askManager: true })
    // A manager's: no askManager, and the dialog pre-ticks "Close without a fiscal report" on `lgrsZ` without `zOnDevice`.
    expect((await preview()).json.lgrsZ).toEqual({ zReportNumber: '0000042', printedOn })
    const refused = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } }, undefined, cashier)
    expect({ status: refused.status, code: refused.json.code }).toEqual({ status: 409, code: 'z_not_recorded' })
    for (const loc of LOCALES) {
      for (const key of ['pos.close.lgrsZElsewhere', 'pos.close.lgrsZElsewhereAskManager']) {
        const text = String(textOf(catalogue(loc), key))
        const none = String(textOf(catalogue(loc), `${key}NoNumber`))
        expect({ loc, key, ok: text.includes('{n}') && text.includes('{device}') && none.includes('{device}') && !none.includes('{n}') }).toEqual({ loc, key, ok: true })
      }
    }
    expect((await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 }, closeWithoutFiscal: true })).status).toBe(200)
    expect(zAsked(w)).toBe(0)
  })

  it('a Z of LGR\'s read by this close is not forgotten when the read after a failed record throws: z_not_recorded, never "LGR printed no Z"', async () => {
    const w = await world()
    await postingOn(w)
    await gateOffAway(w)
    // LGR's Z lands after the claim (the claim's copy has none): only this close's own fresh read saw it.
    const claim = POSSession.findOneAndUpdate.bind(POSSession)
    const lands = spyOn(POSSession, 'findOneAndUpdate').mockImplementation(((filter: any, update: any, opts: any) => {
      const q: any = claim(filter, update, opts)
      if (update?.$set?.status !== 'closing_control') return q
      return { exec: async () => {
        const pre = await q.exec()
        await POSSession.updateOne({ _id: w.sessionId }, { $set: lgrsZ() }).exec()
        return pre
      } }
    }) as any)
    // Every later read of the Z's fields alone fails.
    const findOne = POSSession.findOne.bind(POSSession)
    const zRead = (p: any) => !!p && Object.keys(p).sort().join() === 'fiscalClosedAt,zReport,zReportNumber'
    const reads = spyOn(POSSession, 'findOne').mockImplementation(((filter: any, projection: any, ...rest: any[]) => zRead(projection)
      ? { lean: () => ({ exec: async () => { throw new Error('the database went away') } }) }
      : (findOne as any)(filter, projection, ...rest)) as any)
    let r: Awaited<ReturnType<typeof press>>
    try {
      r = await notRecorded(() => press(w, {}))
    } finally {
      reads.mockRestore()
      lands.mockRestore()
    }
    expect(r.status).toBe(500)
    expect(r.json).toMatchObject({ code: 'z_not_recorded', gateOff: true })
    const s = await sessionOf(w.sessionId)
    expect(s.fiscalError).toBe(Z_NOT_RECORDED)
    expect(s.closeNotRecorded?.zPrinted).toBe(true)
    expect(zAsked(w)).toBe(0)
  })

  // ── The seventeenth review ────────────────────────────────────────────────────────────────────────────────────

  /** The home guard refuses the owed Z's attempt (`updateMany`, after the opener asked the device): an org freezing for a move. */
  const guardRefusesAttempt = (w: TillWorld) => afterClaimThrows(w, POSSession, 'updateMany',
    (f: any, u: any) => f?.fiscalStatus === 'owed' && !!u?.$set?.['zOwed.attemptedAt'],
    () => new HomeElsewhereError(String(w.org._id), { home: 'global', state: 'active' } as any))
  /** Put back as it was: open, no lease, nothing in doubt, nothing owed, the device untouched, no failed Z on the trail. */
  async function putBackPlainly(w: TillWorld, earlier: string) {
    const s = await sessionOf(w.sessionId)
    expect(s.status).toBe('open')
    expect(s.closeLeaseUntil).toBeUndefined()
    expect(s.zInDoubtAt).toBeUndefined()
    expect(s.fiscalStatus).toBeUndefined()
    expect(s.fiscalError).toBeUndefined()
    expect(s.zNotRun).toBeUndefined()
    expect(s.zOwed).toBeUndefined()
    expect(s.autoCloseLeft).toBeUndefined()
    expect((await FiscalDevice.findById(w.deviceId).lean<any>().exec()).status).not.toBe('error')
    expect(await audits(w, 'z_report_failed')).toBe(0)
    // The earlier session's Z went nowhere: still owed, with no attempt on record.
    const left = await sessionOf(earlier)
    expect(left.fiscalStatus).toBe('owed')
    expect(left.zOwed.state).toBe('owed')
    expect(left.zOwed.attemptedAt).toBeUndefined()
    expect(zs(w)).toBe(0)
  }

  it('the home guard\'s refusal in the opener of a person\'s close: 409 org_home_elsewhere, put back plainly, never "may have printed"', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    const throws = guardRefusesAttempt(w)
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      throws.restore()
    }
    expect(throws.state.thrown).toBe(1)
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 409, code: 'org_home_elsewhere' })
    await putBackPlainly(w, earlier)
    // The org is home again: the next press prints the owed Z, then this session's.
    expect((await press(w, {})).status).toBe(200)
    expect((await sessionOf(earlier)).fiscalStatus).toBe('closed')
    expect(zs(w)).toBe(2)
  })

  it('the home guard\'s refusal in the opener of the automatic close: the pass logs it, the session is put back plainly, nothing owed', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    const throws = guardRefusesAttempt(w)
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      throws.restore()
    }
    expect(throws.state.thrown).toBe(1)
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'error' }])
    await putBackPlainly(w, earlier)
    // The next pass closes it, the owed Z first.
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
    expect((await sessionOf(earlier)).fiscalStatus).toBe('closed')
    expect(zs(w)).toBe(2)
  })

  it('a plain Error the opener throws in a close is the opener\'s: 503 in our words, put back, never the device\'s failure', async () => {
    const w = await world()
    await unreadAndPutBack(w, () => press(w, {}), afterClaimThrows(w, POSSession, 'find', (filter: any) => !!filter?.['zOwed.deviceId'], () => new Error('something of ours broke')))
    expect(await audits(w, 'z_report_failed')).toBe(0)
    expect((await press(w, {})).status).toBe(200)
    expect(zs(w)).toBe(1)
  })

  it('a plain Error the opener throws after it asked the device, in the automatic close: put back, never owed "unknown"', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    const throws = afterClaimThrows(w, POSSession, 'updateMany', (f: any, u: any) => f?.fiscalStatus === 'owed' && !!u?.$set?.['zOwed.attemptedAt'])
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      throws.restore()
    }
    expect(throws.state.thrown).toBe(1)
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'close_not_run_owed_z' }])
    await putBackPlainly(w, earlier)
  })

  // ── The eighteenth review ─────────────────────────────────────────────────────────────────────────────────────

  it('a database-named error the opener throws after it reached the device, in a close: 503 close_not_run_owed_z, never "nothing was printed"', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    await notRunAfterOwedZ(w, afterClaimThrows(w, POSSession, 'updateMany', (f: any, u: any) => f?.fiscalStatus === 'owed' && !!u?.$set?.['zOwed.attemptedAt'], driversFailure), 0)
    expect((await sessionOf(earlier)).zOwed.attemptedAt).toBeUndefined()
  })

  /**
   * A real freeze (an org frozen for a move): the home guard refuses the opener's write of the owed Z's attempt AND the
   * close's put-back (`release()`), as the same cached home answers both. The session is left `closing_control`.
   */
  function freezeRefusesBoth(w: TillWorld) {
    const refused = () => new HomeElsewhereError(String(w.org._id), { home: 'global', state: 'active' } as any)
    const attempt = afterClaimThrows(w, POSSession, 'updateMany', (f: any, u: any) => f?.fiscalStatus === 'owed' && !!u?.$set?.['zOwed.attemptedAt'], refused)
    const putBack = afterClaimThrows(w, POSSession, 'updateOne', (_f: any, u: any) => u?.$set?.status === 'open', refused)
    return {
      restore: () => { attempt.restore(); putBack.restore() },
      thrown: () => [attempt.state.thrown, putBack.state.thrown],
    }
  }
  /**
   * Left by the freeze: still closing, its Z never sent (`closeZUnsent`, its claim's lease: nineteenth review); then its
   * lease lapses, as time does: both stand where they stood, in the past.
   */
  async function leftClosingThenLapsed(w: TillWorld) {
    const left = await sessionOf(w.sessionId)
    expect({ status: left.status, closeZUnsent: left.closeZUnsent }).toEqual({ status: 'closing_control', closeZUnsent: left.closeLeaseUntil })
    expect(left.closeZUnsent).toBeInstanceOf(Date)
    await lapse(w)
  }
  /** Closed by the automatic close, the owed Z first: nothing in doubt, nobody told "may have printed". */
  async function closedByThePass(w: TillWorld, earlier: string) {
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
    const s = await sessionOf(w.sessionId)
    expect({ zInDoubtAt: s.zInDoubtAt, fiscalError: s.fiscalError, closeZUnsent: s.closeZUnsent }).toEqual({ zInDoubtAt: undefined, fiscalError: undefined, closeZUnsent: undefined })
    expect((await sessionOf(earlier)).fiscalStatus).toBe('closed')
    expect(await audits(w, 'close_interrupted')).toBe(0)
    expect(zs(w)).toBe(2)
  }

  it('a person\'s close in a real freeze: put back plainly once its lease lapses, never "may have printed", and the automatic close takes it', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    const freeze = freezeRefusesBoth(w)
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      freeze.restore()
    }
    expect(freeze.thrown()).toEqual([1, 1])
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 409, code: 'org_home_elsewhere' })
    await leftClosingThenLapsed(w)
    // The reopen on the home: the cashier opening a session meets the dead close (#454), which goes back as it was.
    const opened = await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    // Nineteenth review: by its code, in the org's language, and the terminal loads that session (`PosTerminalView.vue`).
    expect({ status: opened.status, code: opened.json.code }).toEqual({ status: 400, code: 'session_put_back' })
    const key = receiptRefusalKey(opened.json)
    expect(key).toBe('pos.close.putBack')
    for (const loc of LOCALES) expect(typeof textOf(catalogue(loc), key!)).toBe('string')
    const s = await sessionOf(w.sessionId)
    expect({ status: s.status, zInDoubtAt: s.zInDoubtAt, fiscalStatus: s.fiscalStatus, fiscalError: s.fiscalError, closeLeaseUntil: s.closeLeaseUntil })
      .toEqual({ status: 'open', zInDoubtAt: undefined, fiscalStatus: undefined, fiscalError: undefined, closeLeaseUntil: undefined })
    expect(await POSSession.countDocuments({ orgId: w.org._id, status: { $ne: 'closed' } }).exec()).toBe(1)
    await closedByThePass(w, earlier)
  })

  it('the automatic close in a real freeze: the pass puts it back plainly once its lease lapses, and closes it', async () => {
    const w = await world()
    const earlier = await earlierOwes(w)
    const freeze = freezeRefusesBoth(w)
    let pass: Awaited<ReturnType<typeof autoCloseTick>>
    try {
      pass = await autoCloseTick(AFTER_TIME)
    } finally {
      freeze.restore()
    }
    expect(freeze.thrown()).toEqual([1, 1])
    expect(pass.outcomes).toEqual([{ sessionId: w.sessionId, closed: false, reason: 'error' }])
    await leftClosingThenLapsed(w)
    // The pass on the home reopens it (`reopenDyingCloses`), plainly, and closes it in the same pass.
    await closedByThePass(w, earlier)
    expect((await sessionOf(w.sessionId)).closeInterruptedUntold).toBeUndefined()
  })

  it('a press on a dead close that never sent its Z closes it, one Z, nobody told "may have printed"', async () => {
    const w = await world()
    await deadBeforeItsZ(w)
    const r = await press(w, {})
    expect({ status: r.status, fiscalStatus: r.json.fiscalStatus }).toEqual({ status: 200, fiscalStatus: 'closed' })
    expect(await audits(w, 'close_interrupted')).toBe(0)
    expect(zs(w)).toBe(1)
  })

  it('a dead close whose Z was sent still goes back "may have printed": the record is gone before the Z command', async () => {
    const w = await world()
    const v = await world()
    // What each close left on its session at the moment its Z went out; then its process died there.
    const atTheZ = new Map<string, any>()
    const real = EltradeFiscalPrinter.prototype.printDailyZReport
    const spy = spyOn(EltradeFiscalPrinter.prototype, 'printDailyZReport').mockImplementation((async function (this: any) {
      for (const id of [w.sessionId, v.sessionId]) {
        const s = await sessionOf(id)
        if (s.status === 'closing_control') atTheZ.set(id, s)
      }
      return real.call(this)
    }) as any)
    try {
      expect((await press(w, {})).status).toBe(200)
      expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: v.sessionId, closed: true, fiscalStatus: 'closed' }])
    } finally {
      spy.mockRestore()
    }
    for (const id of [w.sessionId, v.sessionId]) {
      const s = atTheZ.get(id)
      expect({ status: s.status, closeZUnsent: s.closeZUnsent }).toEqual({ status: 'closing_control', closeZUnsent: undefined })
      await POSSession.collection.replaceOne({ _id: s._id }, { ...s, closeLeaseUntil: new Date(Date.now() - 60_000) })
    }
    // A person's press is told "may have printed"; the pass puts its own back for a person, and takes nothing.
    expect((await press(w, {})).json.code).toBe('close_interrupted')
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    for (const id of [w.sessionId, v.sessionId]) {
      const s = await sessionOf(id)
      expect({ status: s.status, fiscalError: s.fiscalError, inDoubt: !!s.zInDoubtAt }).toEqual({ status: 'open', fiscalError: CLOSE_INTERRUPTED_ERROR, inDoubt: true })
    }
  })

  it('a dead close whose Z is the device\'s by hand, or without a fiscal report, still goes back "may have printed": no pass runs a Z over it', async () => {
    const w = await world()
    const v = await world()
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
    away(w)
    // What each close left on its session as it committed; then its process died there.
    const atTheCommit = new Map<string, any>()
    const real = POSSession.findOneAndUpdate.bind(POSSession)
    const spy = spyOn(POSSession, 'findOneAndUpdate').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      const q: any = (real as any)(filter, update, ...rest)
      if (update?.$set?.status !== 'closed') return q
      const exec = q.exec.bind(q)
      q.exec = async (...a: any[]) => {
        atTheCommit.set(String(filter._id), await sessionOf(String(filter._id)))
        return exec(...a)
      }
      return q
    }) as any)
    try {
      expect((await press(w, {})).json.zOnDevice).toBe(true)
      expect((await press(v, { closeWithoutFiscal: true })).json.fiscalStatus).toBe('skipped')
    } finally {
      spy.mockRestore()
    }
    for (const x of [w, v]) {
      const s = atTheCommit.get(x.sessionId)
      expect({ status: s.status, closeZUnsent: s.closeZUnsent }).toEqual({ status: 'closing_control', closeZUnsent: undefined })
      await POSSession.collection.replaceOne({ _id: s._id }, { ...s, closeLeaseUntil: new Date(Date.now() - 60_000) })
      expect((await press(x, {})).json.code).toBe('close_interrupted')
    }
    // Both devices held again: the pass takes neither, and no Z prints over one by hand.
    reconnect(w)
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zAsked(w) + zAsked(v)).toBe(0)
  })
  // ── The nineteenth review ─────────────────────────────────────────────────────────────────────────────────────

  /** A claim's lease lapses as time does: the lease and its record of a Z not sent stay equal, both in the past. */
  async function lapse(w: TillWorld) {
    const lapsed = new Date(Date.now() - 60_000)
    await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.sessionId) }, { $set: { closeLeaseUntil: lapsed, closeZUnsent: lapsed } })
  }
  /** A close of this release that claimed the session and died before its Z command: its record is its lease. */
  async function deadBeforeItsZ(w: TillWorld, extra: Record<string, unknown> = {}) {
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control', ...extra } }).exec()
    await lapse(w)
  }
  /** The last write before the Z command (`beforeZ`): the record's removal alone, conditional on this close's hold. */
  const beforeZWrite = (_filter: any, update: any) => !!update?.$unset?.closeZUnsent && !update.$set

  it('a record an older pod\'s reopen and claim left behind is not this claim\'s: the dead close is in doubt, and no second Z prints', async () => {
    const w = await world()
    const v = await world()
    // This release's close claimed, and died before its Z command.
    await deadBeforeItsZ(w)
    // An older pod (master 68679d2b9) never knew the record: its reopen leaves it ("may have printed")...
    const _id = new mongoose.Types.ObjectId(w.sessionId)
    await POSSession.collection.updateOne({ _id }, {
      $set: { status: 'open', fiscalStatus: 'failed', zInDoubtAt: new Date(), fiscalError: CLOSE_INTERRUPTED_ERROR },
      $unset: { closeClientKey: '', closeRequestHash: '', closeLeaseUntil: '', autoCloseClaimedAt: '', zNotRun: '' },
    })
    // ...and a person's close on it claims with a lease alone; its Z printed, and its process died before the commit.
    await POSSession.collection.updateOne({ _id }, { $set: { status: 'closing_control', closeLeaseUntil: new Date(Date.now() - 30_000) } })
    // A record that is no date (`true`, the eighteenth review's) proves nothing either.
    await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(v.sessionId) }, { $set: { status: 'closing_control', closeZUnsent: true, closeLeaseUntil: new Date(Date.now() - 60_000) } })
    for (const x of [w, v]) {
      const r = await press(x, {})
      expect({ status: r.status, code: r.json.code }).toEqual({ status: 409, code: 'close_interrupted' })
      const s = await sessionOf(x.sessionId)
      expect({ status: s.status, fiscalError: s.fiscalError, inDoubt: !!s.zInDoubtAt, closeZUnsent: s.closeZUnsent })
        .toEqual({ status: 'open', fiscalError: CLOSE_INTERRUPTED_ERROR, inDoubt: true, closeZUnsent: undefined })
    }
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([])
    expect(zAsked(w) + zAsked(v)).toBe(0)
  })

  it('the hold gone at the last write before the Z (another press took the session): no Z is sent, close_taken_over, the device untouched', async () => {
    const w = await world()
    const before = (await FiscalDevice.findById(w.deviceId).lean<any>().exec()).status
    // At that write its lease lapsed, and another press claimed the session.
    const theirs = new Date(Date.now() + CLOSE_LEASE_MS)
    const real = POSSession.updateOne.bind(POSSession)
    const spy = spyOn(POSSession, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      const q: any = (real as any)(filter, update, ...rest)
      if (!beforeZWrite(filter, update)) return q
      const exec = q.exec.bind(q)
      q.exec = async (...a: any[]) => {
        await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.sessionId) }, { $set: { closeLeaseUntil: theirs, closeZUnsent: theirs } })
        return exec(...a)
      }
      return q
    }) as any)
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      spy.mockRestore()
    }
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 400, code: 'close_taken_over' })
    expect(zAsked(w)).toBe(0)
    const s = await sessionOf(w.sessionId)
    expect({ status: s.status, closeLeaseUntil: s.closeLeaseUntil, inDoubt: !!s.zInDoubtAt }).toEqual({ status: 'closing_control', closeLeaseUntil: theirs, inDoubt: false })
    expect((await FiscalDevice.findById(w.deviceId).lean<any>().exec()).status).toBe(before)
  })

  it('the last write before the Z that throws (the database): no Z is sent, 503 close_session_unread, put back, the device untouched', async () => {
    const w = await world()
    await unreadAndPutBack(w, () => press(w, {}), afterClaimThrows(w, POSSession, 'updateOne', beforeZWrite, driversFailure))
  })

  it('in a freeze, the last write before the Z refused by the home guard: 409 org_home_elsewhere, put back, no Z, the device untouched', async () => {
    const w = await world()
    const refused = afterClaimThrows(w, POSSession, 'updateOne', beforeZWrite, () => new HomeElsewhereError(String(w.org._id), { home: 'global', state: 'active' } as any))
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      refused.restore()
    }
    expect(refused.state.thrown).toBe(1)
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 409, code: 'org_home_elsewhere' })
    const s = await sessionOf(w.sessionId)
    expect({ status: s.status, closeLeaseUntil: s.closeLeaseUntil, inDoubt: !!s.zInDoubtAt, fiscalStatus: s.fiscalStatus }).toEqual({ status: 'open', closeLeaseUntil: undefined, inDoubt: false, fiscalStatus: undefined })
    expect((await FiscalDevice.findById(w.deviceId).lean<any>().exec()).status).not.toBe('error')
    expect(zAsked(w)).toBe(0)
  })

  /**
   * Two presses at once on a dead close that never sent its Z: the other press wins the reopen at the moment this one
   * writes (`winner`), and this one answers by what the winner left.
   */
  function losesTheReopen(w: TillWorld, winner: () => Promise<void>) {
    const real = POSSession.findOneAndUpdate.bind(POSSession)
    let seen = 0
    const spy = spyOn(POSSession, 'findOneAndUpdate').mockImplementation(((filter: any, ...rest: any[]) => {
      const q: any = (real as any)(filter, ...rest)
      if (seen || !filter?.$expr || String(filter._id) !== w.sessionId) return q
      seen++
      const exec = q.exec.bind(q)
      q.exec = async (...a: any[]) => {
        await winner()
        return exec(...a)
      }
      return q
    }) as any)
    return { restore: () => spy.mockRestore(), seen: () => seen }
  }

  it('two presses at once on a dead close that never sent its Z: the loser is never told "may have printed"', async () => {
    const w = await world()
    const v = await world()
    for (const x of [w, v]) await deadBeforeItsZ(x)
    const user = (x: TillWorld) => ({ id: String(x.user._id), operatorCode: '0001' })
    // w: the winner put it back, open again: the loser's press closes it, one Z.
    const open = losesTheReopen(w, async () => { expect(await reopenDeadClose(String(w.org._id), await sessionOf(w.sessionId), user(w))).toBe('not_sent') })
    let r: { status: number; json: any }
    try {
      r = await press(w, {})
    } finally {
      open.restore()
    }
    expect(open.seen()).toBe(1)
    expect({ status: r.status, fiscalStatus: r.json.fiscalStatus }).toEqual({ status: 200, fiscalStatus: 'closed' })
    expect(zs(w)).toBe(1)
    // v: the winner put it back and is closing it now: the loser is told so, and sends nothing.
    const closing = losesTheReopen(v, async () => {
      expect(await reopenDeadClose(String(v.org._id), await sessionOf(v.sessionId), user(v))).toBe('not_sent')
      await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(v.sessionId) }, { $set: { status: 'closing_control', closeLeaseUntil: new Date(Date.now() + CLOSE_LEASE_MS) } })
    })
    try {
      r = await press(v, {})
    } finally {
      closing.restore()
    }
    expect(closing.seen()).toBe(1)
    // Twentieth review: by its code (`session_closing`, as the open route), in the org's language.
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 400, code: 'session_closing' })
    const key = receiptRefusalKey(r.json)
    expect(key).toBe('cashRegister.receipt.sessionClosing')
    for (const loc of LOCALES) expect(typeof textOf(catalogue(loc), key!)).toBe('string')
    expect(zAsked(v)).toBe(0)
    expect(await audits(w, 'close_interrupted') + await audits(v, 'close_interrupted')).toBe(0)
  })

  // ── The twentieth review: the open route's lost reopen (`afterLostReopen` in `POST /trade/pos/session`) ─────────────
  /** The cashier opens a session over their dead close, and another press wins its reopen at that moment (`winner`). */
  async function opensLosingTheReopen(w: TillWorld, winner: () => Promise<void>) {
    await deadBeforeItsZ(w)
    const lost = losesTheReopen(w, winner)
    try {
      return await w.call('POST', '/trade/pos/session', { warehouseId: String(w.warehouse._id), openingBalance: 0, currency: 'EUR' })
    } finally {
      lost.restore()
      expect(lost.seen()).toBe(1)
    }
  }
  const userOf = (w: TillWorld) => ({ id: String(w.user._id), operatorCode: '0001' })
  const openSessions = (w: TillWorld) => POSSession.countDocuments({ orgId: w.org._id, status: { $ne: 'closed' } }).exec()

  it('an open that lost the reopen to a press that left it in doubt: 409 close_interrupted, nothing new opened', async () => {
    const w = await world()
    const opened = await opensLosingTheReopen(w, async () => {
      await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.sessionId) }, {
        $set: { status: 'open', fiscalStatus: 'failed', zInDoubtAt: new Date(), fiscalError: CLOSE_INTERRUPTED_ERROR },
        $unset: { closeLeaseUntil: '', closeZUnsent: '' },
      })
    })
    expect({ status: opened.status, code: opened.json.code, sessionNumber: opened.json.sessionNumber })
      .toEqual({ status: 409, code: 'close_interrupted', sessionNumber: (await sessionOf(w.sessionId)).sessionNumber })
    expect(await openSessions(w)).toBe(1)
    expect(zAsked(w)).toBe(0)
  })

  it('an open that lost the reopen to a press that put it back plainly: 400 session_put_back, nothing new opened', async () => {
    const w = await world()
    const opened = await opensLosingTheReopen(w, async () => {
      expect(await reopenDeadClose(String(w.org._id), await sessionOf(w.sessionId), userOf(w))).toBe('not_sent')
    })
    expect({ status: opened.status, code: opened.json.code }).toEqual({ status: 400, code: 'session_put_back' })
    const s = await sessionOf(w.sessionId)
    expect({ status: s.status, inDoubt: !!s.zInDoubtAt }).toEqual({ status: 'open', inDoubt: false })
    expect(await openSessions(w)).toBe(1)
  })

  it('an open that lost the reopen to a press that is closing it now: 409 session_closing, nothing new opened', async () => {
    const w = await world()
    const opened = await opensLosingTheReopen(w, async () => {
      expect(await reopenDeadClose(String(w.org._id), await sessionOf(w.sessionId), userOf(w))).toBe('not_sent')
      await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.sessionId) }, { $set: { status: 'closing_control', closeLeaseUntil: new Date(Date.now() + CLOSE_LEASE_MS) } })
    })
    expect({ status: opened.status, code: opened.json.code }).toEqual({ status: 409, code: 'session_closing' })
    expect(await openSessions(w)).toBe(1)
    expect(zAsked(w)).toBe(0)
  })

  it('an open that lost the reopen to a press that closed it meanwhile: nothing of the cashier\'s is open, and a new session opens', async () => {
    const w = await world()
    const opened = await opensLosingTheReopen(w, async () => {
      expect(await reopenDeadClose(String(w.org._id), await sessionOf(w.sessionId), userOf(w))).toBe('not_sent')
      await POSSession.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.sessionId) }, { $set: { status: 'closed', closedAt: new Date() } })
    })
    expect(opened.status).toBe(200)
    expect(String(opened.json.session.id ?? opened.json.session._id)).not.toBe(w.sessionId)
    expect((await sessionOf(w.sessionId)).status).toBe('closed')
    expect(await openSessions(w)).toBe(1)
  })

  it('a person\'s refused close the pass took over, dead before its Z: put back keeping its zNotRun, and the pass closes it', async () => {
    const w = await world()
    const error = 'The fiscal device refused: not allowed now'
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { fiscalStatus: 'failed', fiscalError: error, zNotRun: { at: new Date(), error } } }).exec()
    await deadBeforeItsZ(w, { autoCloseClaimedAt: new Date() })
    expect(await reopenDeadClose(String(w.org._id), await sessionOf(w.sessionId), null)).toBe('not_sent')
    const s = await sessionOf(w.sessionId)
    expect({ status: s.status, fiscalStatus: s.fiscalStatus, fiscalError: s.fiscalError, zNotRun: s.zNotRun?.error, inDoubt: !!s.zInDoubtAt, closeZUnsent: s.closeZUnsent })
      .toEqual({ status: 'open', fiscalStatus: 'failed', fiscalError: error, zNotRun: error, inDoubt: false, closeZUnsent: undefined })
    expect((await autoCloseTick(AFTER_TIME)).outcomes).toEqual([{ sessionId: w.sessionId, closed: true, fiscalStatus: 'closed' }])
    expect(zs(w)).toBe(1)
  })
})

describe('no database text through any door (FR-9.12, sixteenth review)', () => {
  /** The driver's own failure: its name, the host and port in its words (`MongoNetworkError`). */
  const driversFailure = () => Object.assign(new Error('connection 7 to 192.0.2.10:27017 closed'), { name: 'MongoNetworkError' })
  /** The same driver's failure with "timed out" in its words, which `fiscalFailure` read as the device's 504. */
  const timedOut = () => Object.assign(new Error('connection 9 to 192.0.2.10:27017 timed out'), { name: 'MongoNetworkTimeoutError' })

  /** The read of what a device owes (`owed-z.ts#owingOn`, every turn's opener) throws `error`, once. */
  function owingReadThrows(error: () => unknown) {
    const real = POSSession.find.bind(POSSession)
    const state = { thrown: 0 }
    const spy = spyOn(POSSession, 'find').mockImplementation(((...args: any[]) => {
      const q: any = (real as any)(...args)
      if (state.thrown || !args[0]?.['zOwed.deviceId']) return q
      q.exec = async () => { state.thrown++; throw error() }
      return q
    }) as any)
    return { state, restore: () => spy.mockRestore() }
  }
  async function withThrow<T>(error: () => unknown, run: () => Promise<T>): Promise<T> {
    const throws = owingReadThrows(error)
    try {
      return await run()
    } finally {
      throws.restore()
      expect(throws.state.thrown).toBe(1)
    }
  }
  /** A 500 by its reference: no host, no port, never the device's code. */
  function internal(r: { status: number; json: any }) {
    expect({ status: r.status, code: r.json.code }).toEqual({ status: 500, code: undefined })
    expect(r.json.message).not.toContain('192.0.2.10')
    expect(r.json.message).not.toContain(':27017')
    expect(r.json.message).toMatch(/^Internal server error \(ref [0-9a-f]{10}\)$/)
  }
  const deviceStatus = async (w: TillWorld) => (await FiscalDevice.findById(w.deviceId).lean<any>().exec()).status

  it('a device report whose turn\'s opener fails on the database: 500 by its reference, never device_error or device_timeout', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const status = await deviceStatus(w)
    for (const error of [timedOut, driversFailure]) {
      internal(await withThrow(error, () => w.call('POST', `/fiscal/device/${w.deviceId}/x-report`, {})))
      internal(await withThrow(error, () => w.call('POST', `/trade/pos/session/${w.sessionId}/device-report`, { kind: 'x' })))
    }
    expect(await deviceStatus(w)).toBe(status)
    // Nothing of the reports was sent; the device answers the next one.
    expect((await w.call('POST', `/fiscal/device/${w.deviceId}/x-report`, {})).status).toBe(200)
  })

  it('the device page\'s Z whose read of what the device owes fails: 500 by its reference, never device_error, no Z', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const status = await deviceStatus(w)
    internal(await withThrow(driversFailure, () => w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, { confirmed: true })))
    expect(zAsked(w)).toBe(0)
    expect(await deviceStatus(w)).toBe(status)
  })

  it('an owed Z at a sale\'s door whose read fails: 500 by its reference, never z_owed failed with the database\'s words', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const earlier = new mongoose.Types.ObjectId()
    const { _id, deviceFloat: _float, ...s }: any = await POSSession.findById(w.sessionId).lean().exec()
    const device: any = await FiscalDevice.findById(w.deviceId).lean().exec()
    await POSSession.collection.insertOne({
      ...s, _id: earlier, sessionNumber: `${s.sessionNumber}-E`, status: 'closed', closedAt: new Date(), fiscalStatus: 'owed',
      zOwed: { deviceId: new mongoose.Types.ObjectId(w.deviceId), deviceNumber: device.deviceNumber, state: 'owed', since: new Date() },
    })
    internal(await withThrow(driversFailure, () => w.sell(2)))
    expect(w.sim!.receipts.length).toBe(0)
    // Still owed, untouched: the next sale prints it first.
    expect((await sessionOf(String(earlier))).fiscalStatus).toBe('owed')
    expect((await w.sell(2)).status).toBe(200)
    expect((await sessionOf(String(earlier))).fiscalStatus).toBe('closed')
  })

  it('a session report the server could not print: one sentence of ours, stored, answered, and said in four languages', async () => {
    const w = await world()
    await pastTheWorldsLook()
    // The reprint: the turn's opener fails on the database. Seventeenth review: with the ref of its log line, in the
    // stored words and beside them, for a person to quote.
    const reprint = await withThrow(driversFailure, () => w.call('POST', `/trade/pos/session/${w.sessionId}/report/print`, {}))
    expect(reprint.status).toBe(409)
    expect(reprint.json).toEqual({ code: 'report_not_printed', reason: 'unreadable', ref: expect.stringMatching(/^[0-9a-f]{10}$/), message: `${REPORT_UNREADABLE} (ref ${reprint.json.ref})` })
    expect(receiptRefusalKey(reprint.json)).toBe('pos.sessionReport.unreadable')
    const said = receiptRefusalMessage((key: string) => String(textOf(catalogue('en'), key)), { response: { data: reprint.json } }, '')
    expect(said).toBe(`${textOf(catalogue('en'), 'pos.sessionReport.unreadable')} (ref ${reprint.json.ref})`)
    // The close: the org's read for the report's language fails (master's own case).
    const real = Org.findById.bind(Org)
    let thrown = 0
    const reads = spyOn(Org, 'findById').mockImplementation(((id: any, projection: any, ...rest: any[]) => {
      if (thrown || !projection?.['settings.locale'] || !projection?.['settings.timezone']) return (real as any)(id, projection, ...rest)
      return { lean: () => ({ exec: async () => { thrown++; throw driversFailure() } }) }
    }) as any)
    let closed: { status: number; json: any }
    try {
      closed = await w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 100 } })
    } finally {
      reads.mockRestore()
    }
    expect(thrown).toBe(1)
    expect(closed.status).toBe(200)
    const ref = closed.json.reportErrorRef
    expect(ref).toMatch(/^[0-9a-f]{10}$/)
    expect({ reportError: closed.json.reportError, reportErrorCode: closed.json.reportErrorCode }).toEqual({ reportError: `${REPORT_UNREADABLE} (ref ${ref})`, reportErrorCode: 'unreadable' })
    expect((await sessionOf(w.sessionId)).reportError).toBe(`${REPORT_UNREADABLE} (ref ${ref})`)
    const page = await w.call('GET', `/trade/pos/session/${w.sessionId}/report`)
    expect({ error: page.json.error, errorCode: page.json.errorCode, errorRef: page.json.errorRef }).toEqual({ error: `${REPORT_UNREADABLE} (ref ${ref})`, errorCode: 'unreadable', errorRef: ref })
    const t = (key: string) => String(textOf(catalogue('en'), key))
    expect(sessionReportError(t, page.json.error, page.json.errorCode, page.json.errorRef)).toBe(`${t('pos.sessionReport.unreadable')} (ref ${ref})`)
    for (const loc of LOCALES) {
      const text = textOf(catalogue(loc), 'pos.sessionReport.unreadable')
      expect({ loc, ok: typeof text === 'string' && text.length > 20 && !String(text).includes('{') }).toEqual({ loc, ok: true })
    }
  })

  it('the opener wraps only the machinery\'s: the home guard\'s refusal answers 409 org_home_elsewhere', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const sold = await withThrow(() => new HomeElsewhereError(String(w.org._id), { home: 'global', state: 'active' } as any), () => w.sell(2))
    expect({ status: sold.status, code: sold.json.code }).toEqual({ status: 409, code: 'org_home_elsewhere' })
    expect(w.sim!.receipts.length).toBe(0)
  })

  it('the home guard\'s refusal in a session report\'s reprint answers 409 org_home_elsewhere, never unreadable (seventeenth review)', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const reprint = await withThrow(() => new HomeElsewhereError(String(w.org._id), { home: 'global', state: 'active' } as any), () => w.call('POST', `/trade/pos/session/${w.sessionId}/report/print`, {}))
    expect({ status: reprint.status, code: reprint.json.code }).toEqual({ status: 409, code: 'org_home_elsewhere' })
  })

  // ── The seventeenth review: not the device's by name and cause only ──

  /** The driver's own `method` throws `error`: its failure, at the device's own door (the world's device is an Eltrade). */
  async function driverThrows<T>(method: 'printDailyXReport' | 'printDailyZReport', error: () => unknown, run: () => Promise<T>): Promise<T> {
    const spy = spyOn(EltradeFiscalPrinter.prototype, method).mockImplementation((async () => { throw error() }) as any)
    try {
      return await run()
    } finally {
      spy.mockRestore()
    }
  }
  /** The bridge's error as it reaches a door: a plain `Error` of its text, which may name a path on the till's disk. */
  const bridgeError = () => new Error('bridge: write to /home/till/.lgr/com3.lock failed')
  /** A driver's own bug while it parsed the device's answer. */
  const driverTypeError = () => new TypeError('Cannot read properties of undefined (reading \'split\')')

  it('a driver\'s error at the device page\'s X and Z is the device\'s, whatever its words: device_error, never a bare 500', async () => {
    const w = await world()
    await pastTheWorldsLook()
    for (const [error, text] of [[bridgeError, '/home/till/.lgr/com3.lock'], [driverTypeError, 'reading \'split\'']] as const) {
      const x = await driverThrows('printDailyXReport', error, () => w.call('POST', `/fiscal/device/${w.deviceId}/x-report`, {}))
      expect({ status: x.status, code: x.json.code }).toEqual({ status: 500, code: 'device_error' })
      expect(x.json.message).toContain(text)
      const z = await driverThrows('printDailyZReport', error, () => w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, { confirmed: true }))
      expect({ status: z.status, code: z.json.code }).toEqual({ status: 500, code: 'device_error' })
      expect(z.json.message).toContain(text)
    }
    // The database's own, by name, still answers 500 by its reference at the same doors.
    for (const method of ['printDailyXReport', 'printDailyZReport'] as const) {
      const [path, body] = method === 'printDailyXReport' ? ['x-report', {}] : ['z-report', { confirmed: true }]
      internal(await driverThrows(method, driversFailure, () => w.call('POST', `/fiscal/device/${w.deviceId}/${path}`, body)))
      internal(await driverThrows(method, () => Object.assign(new Error('wrapped', { cause: driversFailure() }), { name: 'SomeWrapper' }), () => w.call('POST', `/fiscal/device/${w.deviceId}/${path}`, body)))
    }
  })

  it('a query past its time limit in the opener answers 503 query_timeout through the wrapper', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const maxTime = () => Object.assign(new Error('operation exceeded time limit'), { name: 'MongoServerError', code: 50, codeName: 'MaxTimeMSExpired' })
    const sold = await withThrow(maxTime, () => w.sell(2))
    expect({ status: sold.status, code: sold.json.code }).toEqual({ status: 503, code: 'query_timeout' })
    const wrapped = new OwedZOpenerError(maxTime(), false)
    expect({ code: wrapped.code, codeName: wrapped.codeName }).toEqual({ code: 50, codeName: 'MaxTimeMSExpired' })
    expect(w.sim!.receipts.length).toBe(0)
  })

  // ── The eighteenth review: whatever the opener throws is not the device's, at every door ──

  it('a TypeError or a plain Error of ours from the opener: 500 by its reference at the X, the device page\'s Z, the reprint and a sale\'s owed Z', async () => {
    const w = await world()
    await pastTheWorldsLook()
    const status = await deviceStatus(w)
    const ours = [
      () => new TypeError('Cannot read properties of undefined (reading \'zOwed\')'),
      () => new Error('This master has no node identity (LGR_NODE_ID): run it under lgr-server.'),
    ]
    for (const error of ours) {
      internal(await withThrow(error, () => w.call('POST', `/fiscal/device/${w.deviceId}/x-report`, {})))
      internal(await withThrow(error, () => w.call('POST', `/fiscal/device/${w.deviceId}/z-report`, { confirmed: true })))
      internal(await withThrow(error, () => w.call('POST', `/trade/pos/session/${w.sessionId}/report/print`, {})))
    }
    expect(zAsked(w)).toBe(0)
    expect(await deviceStatus(w)).toBe(status)
    // A sale's door prints the Z an earlier session owes (`printOwedZ`), in a turn of its own: the same.
    const earlier = new mongoose.Types.ObjectId()
    const { _id, deviceFloat: _float, ...s }: any = await POSSession.findById(w.sessionId).lean().exec()
    const device: any = await FiscalDevice.findById(w.deviceId).lean().exec()
    await POSSession.collection.insertOne({
      ...s, _id: earlier, sessionNumber: `${s.sessionNumber}-E`, status: 'closed', closedAt: new Date(), fiscalStatus: 'owed',
      zOwed: { deviceId: new mongoose.Types.ObjectId(w.deviceId), deviceNumber: device.deviceNumber, state: 'owed', since: new Date() },
    })
    for (const error of ours) internal(await withThrow(error, () => w.sell(2)))
    expect(w.sim!.receipts.length).toBe(0)
    expect(await deviceStatus(w)).toBe(status)
    const left = await sessionOf(String(earlier))
    expect({ fiscalStatus: left.fiscalStatus, error: left.zOwed.error }).toEqual({ fiscalStatus: 'owed', error: undefined })
    // A driver's error at the owed Z is still the device's: z_owed, in words a cashier reads.
    w.sim!.refuseZ = true
    const refused = await w.sell(2)
    expect({ status: refused.status, code: refused.json.code, reason: refused.json.reason }).toEqual({ status: 409, code: 'z_owed', reason: 'failed' })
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

  it('an Eltrade refusal with a paper or printer state may have run; one "not allowed now" did not (third review)', () => {
    const refused = (status: Record<string, boolean>) => new EltradeError('Eltrade rejected the Z', 'rejected', Z, status as any)
    expect(zMayHavePrinted(refused({ noPaper: true }))).toBe(true)
    expect(zMayHavePrinted(refused({ printerFailure: true }))).toBe(true)
    expect(zMayHavePrinted(refused({ notAllowed: true }))).toBe(false)
  })

  it('a Tremol refusal with a paper, a print head or a power state may have run; a locked device, or a receipt open, did not', () => {
    const tremol = (ste1: number, ste2 = 0x30) => {
      try {
        parseTremolResponse(tremolAck(ste1, ste2))
      } catch (e) {
        return e
      }
      throw new Error('the frame was accepted')
    }
    // 3Dh, "Interrupted power supply in fiscal receipt" (eighth review, reversing the seventh's ruling): a latch the device
    // reports once, on whatever command comes next (ErpNet.FP's table), so the Z it answered may have printed.
    for (const ste1 of [0x31, 0x3C, 0x3D]) {
      const e = tremol(ste1)
      expect({ ste1, mid: zRefusedMidPrint(e), may: zMayHavePrinted(e), code: fiscalFailure(e).code })
        .toEqual({ ste1, mid: true, may: true, code: 'device_refused' })
    }
    // A receipt open (34h, 36h, 37h): the Z did not run. Busy, waited for, tried again.
    for (const ste1 of [0x34, 0x36, 0x37]) {
      const e = tremol(ste1)
      expect({ ste1, mid: zRefusedMidPrint(e), may: zMayHavePrinted(e), code: fiscalFailure(e).code })
        .toEqual({ ste1, mid: false, may: false, code: 'receipt_open' })
    }
    // Incorrect password, the 24-hour block, a command error alone: the Z never ran.
    for (const [ste1, ste2] of [[0x39, 0x30], [0x3B, 0x30], [0x30, 0x32]]) {
      expect({ ste1, ste2, may: zMayHavePrinted(tremol(ste1, ste2)) }).toEqual({ ste1, ste2, may: false })
    }
  })
})

describe('what proves a lost Z (FR-9.12)', () => {
  it('registers zeroed, or a counter that moved, say it printed; neither, unknown', () => {
    expect(judgeLostZ({ registersBefore: 124 }, { registersBefore: 0 })).toBe('printed')
    expect(judgeLostZ({ registersBefore: 124 }, { registersBefore: 124 })).toBe('not_printed')
    expect(judgeLostZ({ counterBefore: 7 }, { counterBefore: 8 })).toBe('printed')
    // Third review: a counter that did not move proves nothing (that a real Eltrade's 71h moves on a Z is unproven).
    expect(judgeLostZ({ counterBefore: 7 }, { counterBefore: 7 })).toBe('unknown')
    expect(judgeLostZ({ registersBefore: 0, counterBefore: 7 }, { registersBefore: 0, counterBefore: 7 })).toBe('unknown')
    expect(judgeLostZ({ registersBefore: 0, counterBefore: 7 }, { registersBefore: 0, counterBefore: 8 })).toBe('printed')
    expect(judgeLostZ({ registersBefore: 0 }, { registersBefore: 0 })).toBe('unknown')
    expect(judgeLostZ({}, { counterBefore: 3 })).toBe('unknown')
  })
})
