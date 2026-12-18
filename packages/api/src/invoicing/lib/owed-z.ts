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
import { FiscalDevice, POSSession } from 'db/models'
import { logger } from 'services/logger'
import { createAuditEntry, systemActor } from 'services/biz/audit-log.service'
import { registerOpeningFloat } from 'services/biz/cash-register/opening-float'
import { getPrinter, isDeviceConnected, onDeviceHeld } from 'fiscal/fiscal-device.service'
import { deviceTurn, setTurnOpener } from 'fiscal/device-turn'
import { fiscalOperation } from 'fiscal/in-flight'
import { fiscalFailure } from 'fiscal/errors'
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

async function registersOf(p: IFiscalPrinter): Promise<number | undefined> {
  if (!p.readServiceCash) return undefined
  try {
    const t = await p.readServiceCash()
    return Math.round((Math.abs(t.cash) + Math.abs(t.serviceIn) + Math.abs(t.serviceOut)) * 100) / 100
  } catch {
    return undefined
  }
}

const counterOf = async (p: IFiscalPrinter): Promise<number | undefined> =>
  (p.getLastReceiptNumber ? p.getLastReceiptNumber().catch(() => { /* a counter that cannot be read proves nothing */ return undefined }) : undefined)

/** Read in the Z's turn, before it goes out. */
export async function readZEvidence(p: IFiscalPrinter): Promise<ZEvidence> {
  const [counterBefore, registersBefore] = [await counterOf(p), await registersOf(p)]
  return { ...(counterBefore !== undefined ? { counterBefore } : {}), ...(registersBefore !== undefined ? { registersBefore } : {}) }
}

/**
 * Whether a Z whose answer was lost printed, from what the device says now against what it said before. Registers that
 * held something and now hold nothing: a Z zeroed them. Registers that still hold it: none did. Otherwise the counter: it
 * moved, so a document printed, and while a Z is owed nothing else of LGR prints on the device. Neither: `unknown`.
 */
export function judgeLostZ(before: ZEvidence, now: ZEvidence): 'printed' | 'not_printed' | 'unknown' {
  if ((before.registersBefore ?? 0) > 0 && now.registersBefore !== undefined) return now.registersBefore === 0 ? 'printed' : 'not_printed'
  if (before.counterBefore !== undefined && now.counterBefore !== undefined) return now.counterBefore > before.counterBefore ? 'printed' : 'not_printed'
  return 'unknown'
}

/** The attempt on record, with what the device said before it; what it could not say is cleared. */
function attemptUpdate(evidence: ZEvidence): Record<string, unknown> {
  const set: Record<string, unknown> = { 'zOwed.attemptedAt': new Date() }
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
 * Whether a Z that threw this can have printed. ⚠ Not every `not_connected`: a device nothing held never got it
 * (`FiscalNotConnectedError`), but a bridge that dropped mid-command may have run it before it went.
 */
export function zMayHavePrinted(e: unknown): boolean {
  const err = e as { zOwed?: boolean; name?: string } | null | undefined
  if (err?.zOwed || err?.name === 'FiscalNotConnectedError') return false
  return !NEVER_RAN.has(fiscalFailure(e).code)
}

/**
 * The device owes a Z that did not print, so nothing else prints on it. `device_busy` on purpose: every door reads that
 * as "nothing of this document was sent", and says the message.
 */
export class ZOwedError extends Error {
  readonly code = 'device_busy'
  readonly zOwed = true
  constructor(message: string, readonly reason: 'failed' | 'unknown' | 'away') {
    super(message)
    this.name = 'DeviceBusyError'
  }
}

const numbersOf = (owing: any[]) => owing.map(s => s.sessionNumber).filter(Boolean).join(', ')

/** The owed Z did not print, said for the cashier whose sale waits for it. */
function notPrinted(owing: any[], why: string): ZOwedError {
  return new ZOwedError(
    `This fiscal device still owes the Z-report of session ${numbersOf(owing)}, which closed by itself, and the Z-report did not print: ${why}. Nothing else prints on the device until it does. Check the device (paper, connection), then try again.`,
    'failed',
  )
}

function mayHavePrinted(owing: any[]): ZOwedError {
  return new ZOwedError(
    `This fiscal device owes the Z-report of session ${numbersOf(owing)}, and an attempt to print it may have printed; the device cannot say. Nothing else prints on it until a manager checks the device's last Z-report and settles it in POS Sessions.`,
    'unknown',
  )
}

/** The sessions owing a Z on the device, oldest first. An id that is no device's (a test's name) owes nothing. */
const owingOn = (deviceId: string): Promise<any[]> => !/^[0-9a-f]{24}$/i.test(deviceId) ? Promise.resolve([]) :
  POSSession.find({ 'zOwed.deviceId': deviceId, fiscalStatus: 'owed' }).sort({ closedAt: 1, _id: 1 }).lean().exec() as Promise<any[]>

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
    if (done) audit(s, z ? 'z_report' : 'z_report_found', actor, num ?? s.sessionNumber)
  }
}

/**
 * The owed Z of `deviceId`, in its turn. Nothing owed: nothing done, one indexed read. Throws `ZOwedError` when the Z
 * is owed and did not print; the turn's own work is then refused, with nothing of it sent.
 */
export async function settleOwedZInTurn(deviceId: string, actor: OwedZActor = null): Promise<void> {
  const owing = await owingOn(deviceId)
  if (!owing.length) return
  if (owing.some(s => s.zOwed?.state === 'unknown')) throw mayHavePrinted(owing)

  let p: IFiscalPrinter
  try {
    p = getPrinter(deviceId)
  } catch {
    throw new ZOwedError(`This fiscal device still owes the Z-report of session ${numbersOf(owing)}, which closed by itself, and it is not connected. Connect it: the Z-report prints first, then the rest.`, 'away')
  }
  const deviceNumber = owing[0].zOwed?.deviceNumber ?? ''

  // An attempt whose answer was lost: what the device says now decides whether it printed (`judgeLostZ`). Nothing of
  // LGR printed on it since, because everything waits for this Z.
  const attempted = owing.find(s => s.zOwed?.attemptedAt)
  if (attempted) {
    const before: ZEvidence = { counterBefore: attempted.zOwed.counterBefore, registersBefore: attempted.zOwed.registersBefore }
    const now = await readZEvidence(p)
    // A device that answers neither read is not there to ask (its bridge dropped and is not yet unregistered): the
    // next look asks again. Only a device that answers and still cannot tell makes the attempt `unknown`.
    if (now.counterBefore === undefined && now.registersBefore === undefined) {
      throw new ZOwedError(`This fiscal device still owes the Z-report of session ${numbersOf(owing)}, which closed by itself, and it does not answer. Check that it is on and connected: the Z-report prints first, then the rest.`, 'away')
    }
    const verdict = judgeLostZ(before, now)
    if (verdict === 'unknown') {
      await POSSession.updateMany({ _id: { $in: owing.map(s => s._id) }, fiscalStatus: 'owed' }, { $set: { 'zOwed.state': 'unknown' } }).exec()
      throw mayHavePrinted(owing)
    }
    if (verdict === 'printed') {
      logger.info({ deviceId, before }, 'Owed Z-report: the attempt with no answer did print')
      return printedWith(owing, null, actor)
    }
  }

  // The floats they still owe go before the Z, as at a close: it is the last document that can show them (#473). ⚠ Only
  // after a lost attempt is judged: a float's slip lands in the registers that judgement reads.
  const floatPrinter = {
    deviceNumber,
    readServiceCash: p.readServiceCash && (() => p.readServiceCash!()),
    moveServiceCash: p.moveServiceCash && ((amount: number) => p.moveServiceCash!(amount)),
  }
  for (const s of owing) {
    if (s.deviceFloat?.state === 'pending') {
      for (let look = 0; look < 2; look++) await registerOpeningFloat(floatPrinter, s._id, { owedZ: true })
    }
  }

  const evidence = await readZEvidence(p)
  const known = evidenceKnown(evidence)
  await POSSession.updateMany(
    { _id: { $in: owing.map(s => s._id) }, fiscalStatus: 'owed' },
    attemptUpdate(evidence),
  ).exec()
  let z: ZReportResult
  try {
    z = await p.printDailyZReport()
  } catch (e: any) {
    const message = String(e?.message || 'Fiscal device error').slice(0, 300)
    const ids = owing.map(s => s._id)
    if (!zMayHavePrinted(e)) {
      await POSSession.updateMany({ _id: { $in: ids }, fiscalStatus: 'owed' }, { $set: { 'zOwed.error': message }, $unset: { 'zOwed.attemptedAt': 1, 'zOwed.counterBefore': 1, 'zOwed.registersBefore': 1 } }).exec()
      logger.warn({ deviceId, error: message }, 'Owed Z-report did not print: it stays owed')
      throw notPrinted(owing, message)
    }
    // It may have printed. With the device's word on record the next look decides; without it a person must.
    await POSSession.updateMany(
      { _id: { $in: ids }, fiscalStatus: 'owed' },
      { $set: { 'zOwed.error': message, ...(known ? {} : { 'zOwed.state': 'unknown' }) } },
    ).exec()
    logger.error({ deviceId, error: message }, 'Owed Z-report: no answer, it may have printed')
    throw known ? notPrinted(owing, message) : mayHavePrinted(owing)
  }
  logger.info({ deviceId, reportNumber: z.reportNumber, sessions: owing.map(s => String(s._id)) }, 'Owed Z-report printed')
  await printedWith(owing, z, actor)
}

/** The owed Z of a device this process holds, in a turn of its own. False when nothing was owed or it did not print. */
export async function printOwedZ(deviceId: string, actor: OwedZActor = null): Promise<{ printed: boolean; error?: string }> {
  if (!(await POSSession.exists({ 'zOwed.deviceId': deviceId, fiscalStatus: 'owed' }).exec())) return { printed: false }
  try {
    // The turn's own work, so a manager's press names them as who settled it.
    await fiscalOperation(() => deviceTurn(deviceId, () => settleOwedZInTurn(deviceId, actor), { noOpener: true }))
    return { printed: true }
  } catch (e: any) {
    return { printed: false, error: String(e?.message || e) }
  }
}

/**
 * Before a sale, a receipt or a refund at a warehouse's device: the Z it owes, printed now on a device held here. What it
 * answers is why it did not print, said for the cashier; undefined when nothing is owed or it printed.
 */
export async function printOwedZOfWarehouse(orgId: string, warehouseId: unknown): Promise<string | undefined> {
  if (!warehouseId) return undefined
  const devices = await FiscalDevice.find({ orgId, warehouseId, isActive: true }, { _id: 1 }).lean().exec()
  for (const d of devices) {
    const deviceId = String(d._id)
    if (!isDeviceConnected(deviceId)) continue
    const done = await printOwedZ(deviceId)
    if (done.error) return done.error
  }
  return undefined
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
    { $set: { 'zOwed.state': 'owed' }, $unset: { 'zOwed.attemptedAt': 1, 'zOwed.counterBefore': 1, 'zOwed.registersBefore': 1 } },
  ).exec()
  for (const o of owing) audit(o, 'z_owed_not_printed', actor)
  return true
}

/** How long after a device is held again its owed Z is looked for: after its bridge's own start-up. */
export const RECONNECT_DELAY_MS = 1_000

/**
 * `POST /trade/pos/session/:id/owed-z` (a manager): the session's owed Z, printed now, or on an attempt that may have
 * printed the manager's word (`printed`). What it refuses, and why; `{ ok }` when the session owes nothing any more.
 */
export async function owedZDoor(orgId: string, sessionId: string, printed: boolean | undefined, actor: NonNullable<OwedZActor>): Promise<{ ok: true } | { refused: 404 | 409; body: Record<string, unknown> }> {
  const session: any = await POSSession.findOne({ _id: sessionId, orgId }).lean().exec()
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
  }
  const deviceId = String(session.zOwed.deviceId)
  if (!isDeviceConnected(deviceId)) {
    return { refused: 409, body: { code: 'fiscal_device_not_connected', message: 'The fiscal device this Z-report is owed on is not connected. Connect it, and the Z-report prints first.' } }
  }
  const done = await printOwedZ(deviceId, actor)
  if (done.error) return { refused: 409, body: { code: 'z_owed', message: done.error } }
  return { ok: true }
}

let installed = false
/** Puts the owed Z first in every turn, and prints it when a device is held again. Once per process. */
export function installOwedZ(): void {
  if (installed) return
  installed = true
  setTurnOpener(id => settleOwedZInTurn(id))
  onDeviceHeld((deviceId) => {
    // After the bridge's own start-up, and never in the caller's way. What fails stays owed for the next turn.
    const timer = setTimeout(() => {
      if (!isDeviceConnected(deviceId)) return
      printOwedZ(deviceId)
        .then(r => { if (r.error) logger.warn({ deviceId, error: r.error }, 'Owed Z-report did not print on reconnect') })
        .catch((e: unknown) => logger.warn({ deviceId, error: String(e) }, 'Owed Z-report: the look on reconnect failed'))
    }, RECONNECT_DELAY_MS)
    ;(timer as { unref?: () => void }).unref?.()
  })
}
installOwedZ()
