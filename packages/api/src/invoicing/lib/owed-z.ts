/**
 * FR-9.12 (#1349): a Z a session's close owes its device.
 *
 * A session closed by itself at the org's time (FR-9.11, `session-auto-close.ts`) while its fiscal device did not
 * answer closes without its Z, and owes it on that device (`POSSession.zOwed`, `fiscalStatus: 'owed'`). The Z runs
 * once, when the device next answers, and before anything else prints on it:
 *
 *  - **First in every turn.** `setTurnOpener` puts `settleOwedZInTurn` at the head of every outermost turn on a
 *    device (`fiscal/device-turn.ts`): a sale, a storno, a receipt, a float, another close's Z, a report. So the next
 *    document lands in the next day, and the owed Z keeps its session's totals. A Z that does not print refuses the
 *    turn's own work with nothing of it sent (`ZOwedError`, read as `device_busy`: nothing printed), in words a cashier
 *    reads.
 *  - **When the device is held again** (`onDeviceHeld`: its bridge registered, its TCP connected), in a turn of its own,
 *    so a device that comes back while nobody sells is not left owing.
 *  - **By hand** from POS Sessions (`POST /trade/pos/session/:id/owed-z`, a manager), which takes the same turn.
 *
 * ⚠ Never twice. What the device says before the Z goes out is recorded with the attempt (`ZEvidence`: its cash
 * registers, which a Z zeroes, as the opening float reads `ServIn`, and its document counter), and an attempt whose
 * answer was lost is judged at the next look (`judgeLostZ`): printed, it is not printed again. A device that cannot say
 * leaves the attempt `unknown`: a manager looks at the device and settles it.
 *
 * One Z closes the device's day, so every session owing on the device is settled by it: two sessions of one warehouse
 * closed by themselves on the same night owe one Z.
 */
import { randomUUID } from 'node:crypto'
import { FiscalDevice, POSSession } from 'db/models'
import { logger } from 'services/logger'
import type { Held } from 'services/biz/hot-path-key'
import { createAuditEntry, systemActor } from 'services/biz/audit-log.service'
import { registerOpeningFloat } from 'services/biz/cash-register/opening-float'
import { beginByItself } from 'services/scheduler/registry'
import { getPrinter, isDeviceConnected, onDeviceHeld } from 'fiscal/fiscal-device.service'
import { deviceTurn, setTurnOpener, whileHeld } from 'fiscal/device-turn'
import { documentOfTheHub } from 'fiscal/hub-read'
import { fiscalOperation } from 'fiscal/in-flight'
import { fiscalFailure, setNotTheDevices } from 'fiscal/errors'
import { isDatabaseError } from '../../lib/server-error.js'
import { TREMOL_MID_PRINT } from 'fiscal/tremol'
import type { IFiscalPrinter, ZReportResult } from 'fiscal/types'

/** Who settled an owed Z: the system (a turn, a reconnect), or the manager who pressed. */
export type OwedZActor = { userId: string; operatorCode?: string } | null

/**
 * What a Z answered, as the session keeps it. Its frames die with the pod on each deploy, so nothing else can say
 * later what the device said. Undefined from a driver with nothing to say: a Tremol.
 */
export function zAnswerOf(z: ZReportResult) {
  if (z.raw === undefined && z.fmTotal === undefined && !z.turnover?.length) return undefined
  return {
    ...(z.raw !== undefined ? { raw: z.raw } : {}),
    ...(z.reportNumber && z.reportNumber !== 'unknown' ? { closure: z.reportNumber } : {}),
    ...(z.fmTotal !== undefined ? { fmTotal: z.fmTotal } : {}),
    ...(z.turnover?.length ? { turnover: z.turnover } : {}),
  }
}

/**
 * What the device says before a Z goes out, kept with the attempt: its document counter (71h on an Eltrade, which every
 * document moves, `fiscal/device-turn.ts`), and what its cash registers hold (`ServIn`, `ServOut`, the cash), which a Z
 * zeroes, as the opening float reads them. Either may be missing: a driver that cannot read it.
 */
export interface ZEvidence { counterBefore?: number; registersBefore?: number }

/** A read of the device: what it said, or why not. `silent`: no line or no answer, so the device is not there to ask. */
type Read<T> = { value?: T; silent?: boolean }

async function read<T>(fn: (() => Promise<T>) | undefined): Promise<Read<T> | null> {
  if (!fn) return null
  try {
    return { value: await fn() }
  } catch (e) {
    const code = fiscalFailure(e).code
    return { silent: code === 'not_connected' || code === 'device_timeout' }
  }
}

/**
 * What the device says before a Z, and whether it can say anything at all: `noReads` for a driver with neither read (a
 * Datecs, a Tremol), `silent` for a device whose every read went unanswered.
 */
async function askDevice(p: IFiscalPrinter): Promise<{ evidence: ZEvidence; noReads: boolean; silent: boolean }> {
  const counter = await read(p.getLastReceiptNumber ? () => p.getLastReceiptNumber!() : undefined)
  const registers = await read(p.readServiceCash ? () => p.readServiceCash!() : undefined)
  const counterBefore = typeof counter?.value === 'number' ? counter.value : undefined
  const t = registers?.value
  const registersBefore = t ? Math.round((Math.abs(t.cash) + Math.abs(t.serviceIn) + Math.abs(t.serviceOut)) * 100) / 100 : undefined
  const tried: Array<{ silent?: boolean }> = []
  if (counter) tried.push(counter)
  if (registers) tried.push(registers)
  return {
    evidence: { ...(counterBefore !== undefined ? { counterBefore } : {}), ...(registersBefore !== undefined ? { registersBefore } : {}) },
    noReads: tried.length === 0,
    silent: tried.length > 0 && tried.every(r => r.silent),
  }
}

/** Read in the Z's turn, before it goes out. */
export async function readZEvidence(p: IFiscalPrinter): Promise<ZEvidence> {
  return (await askDevice(p)).evidence
}

/**
 * Whether a Z whose answer was lost printed, from what the device says now against what it said before. Registers that
 * held something and now hold nothing: a Z zeroed them. Registers that still hold it: none did. Otherwise the counter: it
 * moved, so a document printed, and while a Z is owed nothing else of LGR prints on the device. Neither: `unknown`.
 *
 * ⚠ The counter proves only that a Z printed, never that none did (#1349, third review): that a real Eltrade's 71h moves
 * on a Z is not proven, so with registers that held nothing before (a card-only day, no float) a counter that did not move
 * is `unknown`, for a manager, never "not printed" and a second Z.
 */
export function judgeLostZ(before: ZEvidence, now: ZEvidence): 'printed' | 'not_printed' | 'unknown' {
  if ((before.registersBefore ?? 0) > 0 && now.registersBefore !== undefined) return now.registersBefore === 0 ? 'printed' : 'not_printed'
  if (before.counterBefore !== undefined && now.counterBefore !== undefined && now.counterBefore > before.counterBefore) return 'printed'
  return 'unknown'
}

/** A try to print: its time, and an id of its own, since two processes can begin one in the same millisecond. */
export interface ZTry { attemptedAt: Date; attemptId: string }
export const newTry = (): ZTry => ({ attemptedAt: new Date(), attemptId: randomUUID() })

/**
 * Whether the try on a session's record is this one. ⚠ By both, never by the id alone: a version before the id (its pods
 * run beside the new ones for the minutes of a deploy) records and clears the time only, and leaves another try's id.
 */
const isTry = (s: any, t: ZTry): boolean => !!s.zOwed?.attemptedAt && +s.zOwed.attemptedAt === +t.attemptedAt && s.zOwed.attemptId === t.attemptId

/**
 * FR-20.127: the sessions still owing, each only while the try on its record is the one this process looked at (or none
 * was). An API that is gone can still have a write of its try on the way, and it lands on that try, never on a newer one.
 */
const onTheTryOf = (owing: any[]) => ({
  fiscalStatus: 'owed',
  $or: owing.map(s => ({ _id: s._id, 'zOwed.attemptedAt': s.zOwed?.attemptedAt ?? null, 'zOwed.attemptId': s.zOwed?.attemptId ?? null })),
})

/** Nothing of the try stays on record. */
const NOT_TRIED = { 'zOwed.attemptedAt': 1, 'zOwed.attemptId': 1, 'zOwed.counterBefore': 1, 'zOwed.registersBefore': 1 } as const

/** The attempt on record, with what the device said before it; what it could not say is cleared. */
function attemptUpdate(evidence: ZEvidence, t: ZTry): Record<string, unknown> {
  const set: Record<string, unknown> = { 'zOwed.attemptedAt': t.attemptedAt, 'zOwed.attemptId': t.attemptId }
  const unset: Record<string, 1> = {}
  for (const k of ['counterBefore', 'registersBefore'] as const) {
    if (evidence[k] === undefined) unset[`zOwed.${k}`] = 1
    else set[`zOwed.${k}`] = evidence[k]
  }
  return Object.keys(unset).length ? { $set: set, $unset: unset } : { $set: set }
}

/** Whether what the device said before a Z can prove later whether it printed. */
export const evidenceKnown = (e: ZEvidence): boolean => e.counterBefore !== undefined || (e.registersBefore ?? 0) > 0

/** The failures after which the Z cannot have printed: nothing was sent, or the device answered that it did not run it. */
const NEVER_RAN = new Set(['bad_input', 'unsupported', 'receipt_open', 'device_busy', 'device_refused'])

/**
 * The older drivers' plain errors that say as clearly that the Z never ran (#1349 review): a Tremol's NAK (the device
 * refused the frame), and a command refused before it was written (no socket: Datecs, Tremol, the ISL TCP line; a
 * bridge socket that would not take it). Read by their words: these drivers throw nothing else.
 */
const NEVER_SENT = /Tremol NAK|^Not connected to (fiscal|Tremol) device|^Fiscal device not connected|^Failed to send fiscal command/

/**
 * A Z the device refused with a paper or a printer state in its answer (an Eltrade's `noPaper`, `printerFailure`; a
 * Tremol's "Out of paper, printer failure", "Overheated printer thermal head", "Interrupted power supply in fiscal
 * receipt", `TREMOL_MID_PRINT`): the device may have closed its day before the print failed, and nothing it says can tell
 * (#1349, third and sixth reviews). Such a refusal is a Z that may have printed, for a manager to settle (`unknown`),
 * never one that never ran, and never retried: a retry could print a second Z.
 * ⚠ The Tremol's 3Dh above all (#1349, eighth review, reversing the seventh's ruling that it was a receipt still pending):
 * ErpNet.FP's table (`ErpNet.FP.Core/Drivers/BgZfpFiscalPrinter.Commands.Status.cs`) reads it "3d Interrupt power supply
 * in fiscal receipt(one time until status is read)", a latch the device reports ONCE, on whatever command comes next, so
 * a Z answered with it may have run.
 */
export function zRefusedMidPrint(e: unknown): boolean {
  const err = e as { name?: string; kind?: string; status?: unknown } | null | undefined
  if (err?.kind !== 'rejected') return false
  if (err.name === 'EltradeError') {
    const status = err.status as { noPaper?: boolean; printerFailure?: boolean } | undefined
    return !!(status?.noPaper || status?.printerFailure)
  }
  if (err.name === 'TremolRefusedError') return Array.isArray(err.status) && TREMOL_MID_PRINT.has(err.status[0])
  return false
}

/**
 * Whether a Z that threw this can have printed. ⚠ Not every `not_connected`: a device nothing held never got it
 * (`FiscalNotConnectedError`), but a bridge that dropped mid-command may have run it before it went. ⚠ Nor every
 * `device_refused`: one with a paper or printer state may have run (`zRefusedMidPrint`).
 */
export function zMayHavePrinted(e: unknown): boolean {
  const err = e as { zOwed?: boolean; name?: string; message?: string } | null | undefined
  if (err?.zOwed || err?.name === 'FiscalNotConnectedError') return false
  if (zRefusedMidPrint(e)) return true
  if (NEVER_SENT.test(String(err?.message ?? ''))) return false
  return !NEVER_RAN.has(fiscalFailure(e).code)
}

/**
 * The device owes a Z that did not print, so nothing else prints on it. `device_busy` on purpose: every door reads that
 * as "nothing of this document was sent", and says the message.
 */
export class ZOwedError extends Error {
  readonly code = 'device_busy'
  readonly zOwed = true
  /**
   * What a door answers for it (409): `z_owed`, why (`reason`), and the sessions whose Z it is. The screens say it in the
   * org's language by the code and the reason (`ui-shared/cash-register/receipt-refusal.ts#receiptRefusalKey`); the
   * message is the English fallback.
   */
  readonly refusal: { code: 'z_owed'; reason: 'failed' | 'unknown' | 'away'; sessions: string[] }
  constructor(message: string, readonly reason: 'failed' | 'unknown' | 'away', sessions: string[] = []) {
    super(message)
    this.name = 'DeviceBusyError'
    this.refusal = { code: 'z_owed', reason, sessions }
  }
}

const sessionsOf = (owing: any[]): string[] => owing.map(s => s.sessionNumber).filter(Boolean)
const numbersOf = (owing: any[]) => sessionsOf(owing).join(', ')

/** The owed Z did not print, said for the cashier whose sale waits for it. */
function notPrinted(owing: any[], why: string): ZOwedError {
  return new ZOwedError(
    `This fiscal device still owes the Z-report of session ${numbersOf(owing)}, which closed by itself, and the Z-report did not print: ${why}. Nothing else prints on the device until it does. Check the device (paper, connection), then try again.`,
    'failed', sessionsOf(owing),
  )
}

function mayHavePrinted(owing: any[]): ZOwedError {
  return new ZOwedError(
    `This fiscal device owes the Z-report of session ${numbersOf(owing)}, and an attempt to print it may have printed; the device cannot say. Nothing else prints on it until a manager checks the device's last Z-report and settles it in POS Sessions.`,
    'unknown', sessionsOf(owing),
  )
}

function away(owing: any[]): ZOwedError {
  return new ZOwedError(
    `This fiscal device still owes the Z-report of session ${numbersOf(owing)}, which closed by itself, and it does not answer. Check that it is on and connected: the Z-report prints first, then the rest.`,
    'away', sessionsOf(owing),
  )
}

/** What a device's id is when it is one: an ObjectId's 24 hex digits. */
const OBJECT_ID = /^[0-9a-f]{24}$/i

/** The sessions owing a Z on the device, oldest first. An id that is no device's (a test's name) owes nothing. */
const owingOn = (deviceId: string): Promise<any[]> => !OBJECT_ID.test(deviceId) ? Promise.resolve([]) :
  POSSession.find({ 'zOwed.deviceId': deviceId, fiscalStatus: 'owed' }).sort({ closedAt: 1, _id: 1 }).lean().exec() as Promise<any[]>

/** Whether the device owes a session's Z: its next turn prints it first. */
export async function deviceOwesZ(deviceId: string): Promise<boolean> {
  return OBJECT_ID.test(deviceId) && !!(await POSSession.exists({ 'zOwed.deviceId': deviceId, fiscalStatus: 'owed' }).exec())
}

function audit(s: any, action: string, actor: OwedZActor, entityName?: string) {
  createAuditEntry({
    orgId: String(s.orgId), action, module: 'pos', entityType: 'pos_session', entityId: String(s._id),
    entityName: entityName ?? s.sessionNumber,
    ...(actor ? { userId: actor.userId, operatorCode: actor.operatorCode } : { actor: systemActor('owed-z') }),
  })
}

/** The Z printed and answered: every session owing on the device keeps its answer, as a close keeps it. */
async function printedWith(owing: any[], z: ZReportResult | null, actor: OwedZActor): Promise<void> {
  const now = new Date()
  const num = z?.reportNumber && z.reportNumber !== 'unknown' ? String(z.reportNumber) : undefined
  const answer = z ? zAnswerOf(z) : undefined
  for (const s of owing) {
    const done = await POSSession.findOneAndUpdate(
      { _id: s._id, fiscalStatus: 'owed' },
      {
        $set: {
          fiscalStatus: 'closed', fiscalClosedAt: now, 'zOwed.state': 'printed', 'zOwed.printedAt': now,
          ...(num ? { zReportNumber: num } : {}), ...(answer ? { zReport: answer } : {}),
          ...(actor ? { 'zOwed.settledBy': actor.userId } : {}),
        },
        $unset: { fiscalError: 1, 'zOwed.error': 1 },
      },
    ).exec()
    if (done) {
      await reportHasZ(s._id, num)
      audit(s, z ? 'z_report' : 'z_report_found', actor, num ?? s.sessionNumber)
      continue
    }
    // A manager settled it by hand while this Z was printing (`settleOwedZByHand`), or another process found it printed
    // before this answer came: it stays as it is, and the device's answer, kept nowhere else, is kept on it.
    if (num || answer) {
      const kept = await POSSession.findOneAndUpdate(
        { _id: s._id, fiscalStatus: 'closed', 'zOwed.state': { $in: ['settled', 'printed'] }, zReport: { $exists: false }, zReportNumber: { $exists: false } },
        { $set: { ...(num ? { zReportNumber: num } : {}), ...(answer ? { zReport: answer } : {}) } },
      ).exec()
      if (kept) {
        await reportHasZ(s._id, num)
        audit(s, 'z_report', actor, num ?? s.sessionNumber)
      }
    }
  }
}

/**
 * The session's stored report (`report`, kept by its close for a reprint and `GET .../session/:id/report`) gets the
 * number of the owed Z that closed its day (#1349, fourth review): its close stored it before the Z printed, with none.
 * Only a report that is there and names no Z yet. The close asks again once it has written the report (#1349, fifth
 * review): a Z that printed between the close's commit and its report's write found no report to give its number to.
 */
export async function reportHasZ(id: unknown, num: string | undefined): Promise<void> {
  if (!num) return
  await POSSession.updateOne(
    { _id: id, report: { $type: 'object' }, 'report.zReportNumber': { $exists: false } },
    { $set: { 'report.zReportNumber': num } },
  ).exec()
}

/**
 * What the owed Z of a turn settled: the sessions it closed the day of, and the device's answer, or null when nothing
 * printed now: an attempt whose answer was lost was found to have printed, or somebody else had settled it by the time
 * this one began (a manager's word, another process's Z).
 */
export interface OwedZSettled { sessions: string[]; z: ZReportResult | null }

/**
 * The owed Z of `deviceId`, in its turn. Nothing owed: nothing done, one indexed read, and undefined. Throws `ZOwedError`
 * when the Z is owed and did not print; the turn's own work is then refused, with nothing of it sent. `at.device` says
 * whether it got as far as the device (its first command), for what a throw of the database means (`openTurn`).
 */
export async function settleOwedZInTurn(deviceId: string, actor: OwedZActor = null, at: { device: boolean } = { device: false }): Promise<OwedZSettled | undefined> {
  const owing = await owingOn(deviceId)
  if (!owing.length) return undefined
  if (owing.some(s => s.zOwed?.state === 'unknown')) throw mayHavePrinted(owing)

  let p: IFiscalPrinter
  try {
    p = getPrinter(deviceId)
  } catch {
    throw away(owing)
  }
  const deviceNumber = owing[0].zOwed?.deviceNumber ?? ''
  // From here on the device is asked, a float may print, and the Z: a throw of the database after it may follow a Z.
  at.device = true

  // An attempt whose answer was lost: what the device says now decides whether it printed (`judgeLostZ`). Nothing of
  // LGR printed on it since, because everything waits for this Z.
  const attempted = owing.find(s => s.zOwed?.attemptedAt)
  const foundPrinted = async (asked: Awaited<ReturnType<typeof askDevice>>): Promise<OwedZSettled | undefined> => {
    if (!attempted) return undefined
    const before: ZEvidence = { counterBefore: attempted.zOwed.counterBefore, registersBefore: attempted.zOwed.registersBefore }
    // A device whose every read goes unanswered is not there to ask (its bridge dropped and is not yet unregistered):
    // the next look asks again. ⚠ A driver with no reads at all (a Datecs, a Tremol) can never say: the attempt is
    // `unknown` at once, for a manager, rather than asked again on every turn for ever.
    if (asked.silent) throw away(owing)
    const verdict = asked.noReads ? 'unknown' : judgeLostZ(before, asked.evidence)
    if (verdict === 'unknown') {
      await POSSession.updateMany(onTheTryOf(owing), { $set: { 'zOwed.state': 'unknown' } }).exec()
      throw mayHavePrinted(owing)
    }
    if (verdict === 'printed') {
      logger.info({ deviceId, before }, 'Owed Z-report: the attempt with no answer did print')
      await printedWith(owing, null, actor)
      return { sessions: sessionsOf(owing), z: null }
    }
    return undefined
  }
  const found = attempted && await foundPrinted(await askDevice(p))
  if (found) return found

  // The floats they still owe go before the Z, as at a close: it is the last document that can show them (#473). ⚠ Only
  // after a lost attempt is judged: a float's slip lands in the registers that judgement reads.
  const floatPrinter = {
    deviceNumber,
    readServiceCash: p.readServiceCash && (() => p.readServiceCash!()),
    moveServiceCash: p.moveServiceCash && ((amount: number, held: Held) => whileHeld(held, () => p.moveServiceCash!(amount))),
  }
  let floats = false
  for (const s of owing) {
    if (s.deviceFloat?.state === 'pending') {
      floats = true
      for (let look = 0; look < 2; look++) await registerOpeningFloat(floatPrinter, s._id, { owedZ: true })
    }
  }

  const asked = await askDevice(p)
  const { evidence } = asked
  // The lost attempt's Z may have landed since it was judged: this read is judged as that one was. ⚠ Not by the counter
  // when a float of ours may have moved it.
  const landed = attempted && await foundPrinted(floats ? { ...asked, evidence: { registersBefore: evidence.registersBefore } } : asked)
  if (landed) return landed
  const known = evidenceKnown(evidence)
  const mine = newTry()
  // This try's record alone (`onTheTryOf`).
  const thisTry = { _id: { $in: owing.map(s => s._id) }, fiscalStatus: 'owed', 'zOwed.attemptedAt': mine.attemptedAt, 'zOwed.attemptId': mine.attemptId }
  // ⚠ Never over a try given to a manager since the look (`unknown`).
  const begun = await POSSession.updateMany({ ...onTheTryOf(owing), 'zOwed.state': 'owed' }, attemptUpdate(evidence, mine)).exec()
  if (begun.matchedCount < owing.length) {
    const left = await owingOn(deviceId)
    // Settled since the look, by a manager or by another process's Z: one more would be empty, its number on the session.
    if (!left.length) return { sessions: sessionsOf(owing), z: null }
    // Another process has begun a try since the look: its Z may be printing. Its record says so to the next look.
    if (left.some(s => s.zOwed?.attemptedAt && !isTry(s, mine))) {
      // Nothing went out: no session keeps this try on its record.
      await POSSession.updateMany(thisTry, { $unset: NOT_TRIED }).exec()
      throw notPrinted(owing, 'another attempt to print it has begun')
    }
    // Still owed with no try on record (the one looked at was taken back): looked at again, so no Z goes out unrecorded.
    if (!left.some(s => isTry(s, mine))) return settleOwedZInTurn(deviceId, actor, at)
  }
  let z: ZReportResult
  try {
    z = await p.printDailyZReport()
  } catch (e: any) {
    const message = String(e?.message || 'Fiscal device error').slice(0, 300)
    if (!zMayHavePrinted(e)) {
      await POSSession.updateMany(thisTry, { $set: { 'zOwed.error': message }, $unset: NOT_TRIED }).exec()
      logger.warn({ deviceId, error: message }, 'Owed Z-report did not print: it stays owed')
      throw notPrinted(owing, message)
    }
    // It may have printed. With the device's word on record the next look decides; without it a person must, and so
    // must they after a refusal with a paper or printer state (`zRefusedMidPrint`): nothing the device says can tell.
    const judged = known && !zRefusedMidPrint(e)
    await POSSession.updateMany(
      thisTry,
      { $set: { 'zOwed.error': message, ...(judged ? {} : { 'zOwed.state': 'unknown' }) } },
    ).exec()
    logger.error({ deviceId, error: message }, 'Owed Z-report: no answer, it may have printed')
    throw judged ? notPrinted(owing, message) : mayHavePrinted(owing)
  }
  logger.info({ deviceId, reportNumber: z.reportNumber, sessions: owing.map(s => String(s._id)) }, 'Owed Z-report printed')
  await printedWith(owing, z, actor)
  return { sessions: sessionsOf(owing), z }
}

/**
 * The owed Z of a device this process holds, in a turn of its own. False when nothing was owed or it did not print;
 * `found` when it had been printed or settled already, and nothing printed now.
 */
export async function printOwedZ(deviceId: string, actor: OwedZActor = null): Promise<{ printed: boolean; found?: true; error?: string; refusal?: Record<string, unknown> }> {
  if (!(await deviceOwesZ(deviceId))) return { printed: false }
  try {
    // The turn's own work, so a manager's press names them as who settled it. As an opener (`settleAsOpener`): what it
    // throws that is not the device's refusal is the server's (eighteenth review).
    const done = await fiscalOperation(() => deviceTurn(deviceId, () => settleAsOpener(deviceId, actor), { noOpener: true }))
    return { printed: true, ...(done?.z ? {} : { found: true as const }) }
  } catch (e: any) {
    // #1349 (sixteenth and eighteenth reviews): the server's own failure (the database's, a `TypeError` of ours, any throw
    // of the opener but the device's refusal): rethrown, so its 500 carries a ref and no raw text, never `z_owed`
    // `failed`, which a page says as the device refusing the Z. The home guard's refusal answers 409 `org_home_elsewhere`.
    if (notTheDevices(e)) throw e
    const error = String(e?.message || e)
    return { printed: false, error, refusal: { ...(e instanceof ZOwedError ? e.refusal : { code: 'z_owed', reason: 'failed', sessions: [] }), message: error } }
  }
}

/**
 * Before a sale, a receipt or a refund: the Z owed on the device the document will print on (`deviceId`), printed now
 * when that device is held here. What it answers is the refusal when it did not print (409 `z_owed`, its `reason` and
 * `sessions`, which the till says in the org's language); undefined when nothing is owed there, it printed, or the
 * document prints on no device.
 *
 * ⚠ Only that device (#1349, fourth review): one Z closes one device's day, and another device's owed Z (refused, or
 * `unknown` for a manager) says nothing about this one. Asked of every device of the warehouse, a Z owed on D1 stopped
 * the sales, the refunds and the stornos of the till on D2.
 */
export async function printOwedZOfDevice(orgId: string, deviceId: string | undefined | null): Promise<Record<string, unknown> | undefined> {
  if (!deviceId || !isDeviceConnected(deviceId)) return undefined
  // ⚠ An id that is no ObjectId is no device of this org, and owes nothing: asked as it is, the query's cast threw, and
  // the door answered 500 (#1349, fifth review).
  if (!OBJECT_ID.test(deviceId)) return undefined
  if (!(await FiscalDevice.exists({ _id: deviceId, orgId }).exec())) return undefined
  const done = await printOwedZ(deviceId)
  return done.refusal
}

/**
 * A manager's word on an attempt that may have printed (`unknown`): they looked at the device. `printed`: its last Z is
 * that attempt, and the session is closed on it, with no answer kept. Otherwise it goes back to owed, and prints next.
 */
export async function settleUnknownOwedZ(orgId: string, sessionId: string, printed: boolean, actor: NonNullable<OwedZActor>): Promise<boolean> {
  const s: any = await POSSession.findOne({ _id: sessionId, orgId, fiscalStatus: 'owed', 'zOwed.state': 'unknown' }).lean().exec()
  if (!s) return false
  const owing = (await owingOn(String(s.zOwed.deviceId))).filter(o => o.zOwed?.state === 'unknown')
  if (printed) {
    await printedWith(owing, null, actor)
    return true
  }
  await POSSession.updateMany(
    { _id: { $in: owing.map(o => o._id) }, fiscalStatus: 'owed', 'zOwed.state': 'unknown' },
    { $set: { 'zOwed.state': 'owed' }, $unset: NOT_TRIED },
  ).exec()
  for (const o of owing) audit(o, 'z_owed_not_printed', actor)
  return true
}

/**
 * A manager's word that the owed Z was printed on the device by hand (`zOwed.state: 'settled'`), or that the device it
 * is owed on is gone (deactivated, replaced) and its day was closed there. Every session owing on that device is
 * settled with it, as one Z settles them all; nothing prints, and the trail names the manager (`z_owed_settled`).
 */
export async function settleOwedZByHand(orgId: string, sessionId: string, actor: NonNullable<OwedZActor>): Promise<boolean> {
  const s: any = await POSSession.findOne({ _id: sessionId, orgId, fiscalStatus: 'owed' }).lean().exec()
  if (!s?.zOwed) return false
  const owing: any[] = await POSSession.find({ orgId, 'zOwed.deviceId': s.zOwed.deviceId, fiscalStatus: 'owed' }).lean().exec()
  const now = new Date()
  for (const o of owing) {
    const done = await POSSession.findOneAndUpdate(
      { _id: o._id, orgId, fiscalStatus: 'owed' },
      {
        $set: { fiscalStatus: 'closed', fiscalClosedAt: now, 'zOwed.state': 'settled', 'zOwed.printedAt': now, 'zOwed.settledBy': actor.userId },
        $unset: { fiscalError: 1 },
      },
    ).exec()
    if (done) audit(o, 'z_owed_settled', actor)
  }
  return true
}

/** How long after a device is held again its owed Z is looked for: after its bridge's own start-up. */
export const RECONNECT_DELAY_MS = 1_000

/**
 * `POST /trade/pos/session/:id/owed-z` (a manager): the session's owed Z, printed now, or the manager's word
 * (`printed`): on an attempt that may have printed, whether it did; on a plain owed Z, `printed: true` says it was
 * printed on the device by hand, or its device is gone (`settleOwedZByHand`). What it refuses, and why; `{ ok }` when
 * the session owes nothing any more, `found` when it was so already and nothing printed now.
 */
export async function owedZDoor(orgId: string, sessionId: string, printed: boolean | undefined, actor: NonNullable<OwedZActor>): Promise<{ ok: true; found?: true } | { refused: 404 | 409; body: Record<string, unknown> }> {
  // An id that is no session's id is no session: 404, never a cast error's 500.
  const session: any = /^[0-9a-f]{24}$/i.test(sessionId) ? await POSSession.findOne({ _id: sessionId, orgId }).lean().exec() : null
  if (!session) return { refused: 404, body: { message: 'POS session not found' } }
  if (session.fiscalStatus !== 'owed' || !session.zOwed) return { refused: 409, body: { code: 'z_not_owed', message: 'This session owes no Z-report.' } }
  if (session.zOwed.state === 'unknown') {
    if (printed === undefined) {
      return {
        refused: 409,
        body: { code: 'z_owed_unknown', message: 'An attempt to print this Z-report may have printed. Check the device\'s last Z-report, then say whether it is this one.' },
      }
    }
    await settleUnknownOwedZ(orgId, sessionId, printed, actor)
    if (printed) return { ok: true }
  } else if (printed === true) {
    await settleOwedZByHand(orgId, sessionId, actor)
    return { ok: true }
  }
  const deviceId = String(session.zOwed.deviceId)
  if (!isDeviceConnected(deviceId)) {
    return { refused: 409, body: { code: 'fiscal_device_not_connected', message: 'The fiscal device this Z-report is owed on is not connected. Connect it, and the Z-report prints first.' } }
  }
  const done = await printOwedZ(deviceId, actor)
  if (done.refusal) return { refused: 409, body: done.refusal }
  return { ok: true, ...(done.found ? { found: true as const } : {}) }
}

/**
 * #1349 (fourteenth review): what the turn's opener threw that is not the device's refusal (`ZOwedError`) nor the home
 * guard's (`HomeElsewhereError`): `settleOwedZInTurn` turns every failure of the device into `ZOwedError` (a float's are
 * the float's, and never thrown), so anything else it throws is the server's: a read or a write of the database, a
 * `TypeError` of ours, a plain `Error` (eighteenth review: only the database's was wrapped, and a `TypeError` or a plain
 * `Error` reached a door as the device's, `z_owed` `failed` or `device_error` with its raw text). The turn's own work
 * was not sent. `onDevice`: it came after the opener's first command to the device, so a Z the device owed for an
 * earlier session may have printed (a Z that printed and could not be recorded stays owed with its attempt on record,
 * which the next look judges, `judgeLostZ`); before it, nothing printed. A close reads it as neither its own Z's failure
 * nor the device's (`session-close.ts`, 503). Every other door rethrows it (`notTheDevices`): a device's own command
 * (`fiscal/device-command.ts#onDevice`), the device page's Z, a sale's owed Z (`printOwedZ`), a session's reprint.
 * ⚠ A 500 of it says only `Internal server error (ref …)`, whatever its cause (`api/src/lib/server-error.ts` names it, by
 * name: its message is a copy of what it wraps). The error is its `cause`, for the log; its `errorLabels` are copied
 * for a check that reads them off the error it is handed (as `services/biz/replication/apply.ts` does; the driver's own
 * retry of a transaction never sees this wrapper, its callback's throw is the one it reads), and its `code` and
 * `codeName` (sixteenth review), so `isQueryTimeout` still answers a query past its limit 503 `query_timeout`.
 */
export class OwedZOpenerError extends Error {
  readonly errorLabels?: string[]
  readonly code?: unknown
  readonly codeName?: unknown
  readonly queryShape?: unknown
  constructor(readonly failure: unknown, readonly onDevice: boolean) {
    super(String((failure as { message?: unknown } | null)?.message || failure), { cause: failure })
    this.name = 'OwedZOpenerError'
    const inner = (failure ?? {}) as { errorLabels?: unknown; code?: unknown; codeName?: unknown; queryShape?: unknown }
    if (Array.isArray(inner.errorLabels)) this.errorLabels = inner.errorLabels.map(String)
    if (inner.code !== undefined) this.code = inner.code
    if (inner.codeName !== undefined) this.codeName = inner.codeName
    if (inner.queryShape !== undefined) this.queryShape = inner.queryShape
  }
}

/**
 * #1349 (sixteenth to eighteenth reviews): whether a throw at a device's door is the server's failure, never the
 * device's, decided by name (and `cause`) alone: anything the turn's opener threw (`OwedZOpenerError`), the home guard's
 * refusal (`HomeElsewhereError`, said by `spa-fallback.ts`), or the database's own (`isDatabaseError`: `Mongo…`,
 * `BSON…`, Mongoose's). Such a throw is rethrown, so it answers a 500 with a ref (or the guard's 409), never
 * `device_error`, `device_timeout` or `z_owed` with a database's host in it. ⚠ Everything else stays the device's, as it
 * was before: never `isInternalError`, whose words, `errno` and system codes a driver's error carries too (the bridge's
 * `new Error(<its text>)` with a path in it, Eltrade's or Tremol's `unexpected answer "…"`, a driver's `TypeError` while
 * it parsed a Z's answer): a Z that may have printed was then answered 500, with nothing said of the device.
 */
export function notTheDevices(e: unknown): boolean {
  if (e instanceof ZOwedError) return false
  if (e instanceof OwedZOpenerError) return true
  return isHomeElsewhere(e) || isDatabaseError(e)
}

/** The home guard's refusal (`HomeElsewhereError`), by name, on the error or a cause of it. */
export function isHomeElsewhere(e: unknown, depth = 0): boolean {
  if (!(e instanceof Error)) return false
  if (e.name === 'HomeElsewhereError') return true
  return e.cause !== undefined && depth < 5 && isHomeElsewhere(e.cause, depth + 1)
}

/**
 * #1349 (seventeenth review): the home guard's refusal the turn's opener threw, which it does not wrap (so
 * `spa-fallback.ts` answers it 409 `org_home_elsewhere` by its name), and whether it had reached the device (`at.device`),
 * kept beside the error. A close asks `openerThrew`.
 */
const OPENER_THREW = new WeakMap<object, boolean>()

/**
 * #1349 (seventeenth review): whether the turn's opener threw `e`, and whether it had gone to the device first; null for
 * anything else (the close's own Z, its float, `inTurn`). Whatever its class, an opener's throw is not the close's Z
 * failing: that Z was never sent (`session-close.ts`). ⚠ Never a `ZOwedError`: the device's refusal of the owed Z, which
 * a close answers as itself.
 */
export function openerThrew(e: unknown): { onDevice: boolean } | null {
  if (e instanceof OwedZOpenerError) return { onDevice: e.onDevice }
  if (e !== null && typeof e === 'object' && OPENER_THREW.has(e)) return { onDevice: OPENER_THREW.get(e)! }
  return null
}

/**
 * `settleOwedZInTurn` as the opener of a turn, and wherever a door runs it as the turn's own work (`printOwedZ`, the device
 * page's Z): the device's refusal (`ZOwedError`) and the home guard's (`HomeElsewhereError`, with `at.device` kept
 * beside it) pass as they are; anything else is the server's, wrapped (`OwedZOpenerError`, eighteenth review: every
 * throw, not the database's alone, so no door says a `TypeError` or a plain `Error` of ours as the device's).
 */
export async function settleAsOpener(deviceId: string, actor: OwedZActor = null): Promise<OwedZSettled | undefined> {
  const at = { device: false }
  try {
    return await settleOwedZInTurn(deviceId, actor, at)
  } catch (e) {
    if (e instanceof ZOwedError) throw e
    if (isHomeElsewhere(e)) {
      OPENER_THREW.set(e as Error, at.device)
      throw e
    }
    throw new OwedZOpenerError(e, at.device)
  }
}

/** The opener of every turn on a device: its owed Z, first (`settleOwedZInTurn`), answering what it settled. */
export const openTurn = (deviceId: string): Promise<OwedZSettled | undefined> => settleAsOpener(deviceId)

let installed = false
/** Puts the owed Z first in every turn, and prints it when a device is held again. Once per process. */
export function installOwedZ(): void {
  if (installed) return
  installed = true
  setTurnOpener(openTurn)
  setNotTheDevices(notTheDevices)
  onDeviceHeld((deviceId) => {
    // After the bridge's own start-up, and never in the caller's way. What fails stays owed for the next turn.
    // #1283: never once the stop began, and after a handover's pause: what is owed stays on its record either way.
    const timer = setTimeout(() => beginByItself('owed-z', deviceId, async () => {
      if (!isDeviceConnected(deviceId)) return
      await documentOfTheHub(() => printOwedZ(deviceId))
        .then(r => { if (r.error) logger.warn({ deviceId, error: r.error }, 'Owed Z-report did not print on reconnect') })
        .catch((e: unknown) => logger.warn({ deviceId, error: String(e) }, 'Owed Z-report: the look on reconnect failed'))
    }), RECONNECT_DELAY_MS)
    ;(timer as { unref?: () => void }).unref?.()
  })
}
installOwedZ()
