/**
 * FR-09 (#18): a till session's end-of-day close, and what it needs: the expected drawer, the device it closes the
 * fiscal day on, its lease, the report printed after the Z. `closeSession` is the one close, for a person's
 * (`POST /trade/pos/session/:id/close`, which keeps who may close and its key's replay) and for the automatic one
 * (FR-9.11, `session-auto-close.ts`). Moved whole from `pos.controller.ts` (#1349).
 */
import { getRepos } from 'services/context'
import { createAuditEntry, generateCorrelationId, recordAuditEntry, systemActor } from 'services/biz/audit-log.service'
import { eventBus } from 'services/events/event-bus'
import { inTransaction } from 'services/biz/transaction'
import { enqueuePosting } from 'services/biz/postings/posting.service'
import { logger } from 'services/logger'
import { Invoice, Org, POSSession } from 'db/models'
import { loadPosRows } from 'services/biz/cash-register/pos-union'
import { SESSION_CLOSING, bookedOnItsSession, releaseOrphanClaimsOfSession } from 'services/biz/cash-register/register.service'
import { isDeviceConnected, lostHereAt } from 'fiscal/fiscal-device.service'
import { isOurs, livePresence } from 'services/biz/fiscal-presence.service'
import { fiscalSelf } from 'fiscal/fiscal-route'
import { servedForMs } from '../../front/standby.js'
import { config } from 'config'
import type { ZReportResult } from 'fiscal/types'
import { buildSessionReport, reportErrorCode, reportErrorRef, type SessionReport } from 'services/biz/cash-register/session-report'
import { printSessionReport } from './session-report-print.js'
import { fiscalFailure } from 'fiscal/errors'
import { unfinishedReceipts, unfinishedRefusal } from 'services/biz/cash-register/payment-receipt.service'
import { TURN_WAIT_MS } from 'fiscal/device-turn'
import { REPORT_MAX_MS, SERVICE_CASH_MAX_MS } from 'fiscal/eltrade'
import { finishDeadSales, finishInterruptedDocuments, zIsTheDevices, zReportOwingFloat } from './cash-register-till.js'
import { receiptOpenAnswer, receiptOpenOnDevice } from './z-receipt-open.js'
import { otherDevicesOfClosed } from './other-devices.js'
import {
  CARRIES_LGRS_Z, CLOSE_NOT_RECORDED, CLOSE_NOT_RECORDED_ERROR, CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR, CLOSE_NOT_RECORDED_Z_ON_DEVICE_ERROR, SESSION_UNREAD, CLOSE_NOT_RUN_OWED_Z, Z_NOT_RECORDED, CLOSE_TAKEN_OVER, CLOSE_TAKEN_OVER_AFTER_OWED_Z, DEVICE_REFUSED_Z, Z_NOT_RUN, carriesLgrsZ, deviceName, lgrsZDevice, lgrsZOf, lgrsZOn, type LgrsZElsewhere,
} from './close-not-recorded.js'
import { OwedZOpenerError, ZOwedError, isHomeElsewhere, openerThrew, type OwedZSettled, deviceOwesZ, evidenceKnown, newTry, reportHasZ, zAnswerOf, zMayHavePrinted, zRefusedMidPrint, type ZEvidence } from './owed-z.js'

// #1349 (eleventh review): what a close that could not be recorded says, and LGR's Z a session carries, live in
// `close-not-recorded.ts` (this file is at its size limit, FR-32.26); re-exported for what read them here.
export {
  CLOSE_NOT_RECORDED, CLOSE_NOT_RECORDED_ERROR, CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR, CLOSE_NOT_RECORDED_Z_ON_DEVICE_ERROR, SESSION_PUT_BACK, SESSION_UNREAD, Z_NOT_RECORDED,
  CLOSE_TAKEN_OVER, DEVICE_REFUSED_Z, Z_NOT_RUN, carriesLgrsZ, deviceName, lgrsZDevice, lgrsZOf, lgrsZOn, type LgrsZElsewhere,
} from './close-not-recorded.js'
// The session report's print lives in `session-report-print.ts` (seventeenth review, the same size limit); re-exported.
export { printSessionReport } from './session-report-print.js'
// What a close counts and expects lives in `closing-lines.ts` (eighteenth review, the same size limit); re-exported.
export { CLOSE_METHODS, buildClosingBreakdown, expectedTotals, uncountedBreakdown, type ClosingLine, type ExpectedTotals } from './closing-lines.js'
import { buildClosingBreakdown, expectedTotals, uncountedBreakdown, type ClosingLine } from './closing-lines.js'

/**
 * How long a close holds its session: the device's turn, which a slow report ahead of it can take all of,
 * then the float it may still owe, looked at twice (#473), and the Z, each with its retransmits. Past that
 * the process holding it has died, and nothing else ever lets go: the session stayed `closing_control` for
 * good, never posted its entry and blocked a move of the org.
 */
export const CLOSE_LEASE_MS = TURN_WAIT_MS + 2 * SERVICE_CASH_MAX_MS + REPORT_MAX_MS

/** A close that died in its Z. One from before this lease existed is judged by the session's last write. */
export function closeIsDead(session: any, now = Date.now()): boolean {
  if (session.status !== 'closing_control') return false
  return session.closeLeaseUntil
    ? new Date(session.closeLeaseUntil).getTime() < now
    : new Date(session.updatedAt ?? 0).getTime() < now - CLOSE_LEASE_MS
}

/** What a close that died in its Z leaves on the session it reopens (and all one before #1349 left: no `zInDoubtAt`). */
export const CLOSE_INTERRUPTED_ERROR = 'A close stopped during its Z-report, which may have printed.'

/**
 * FR-9.11: an open session the automatic close may take. ⚠ One filter for the pass's read and the close's claim, so the
 * claim is atomic with every exclusion: a pass that read [S1, S2] and closed S1 for minutes met S2 put back by a
 * person's close whose Z lost its answer (`open`, `zInDoubtAt`), and a claim on `status: 'open'` alone ran a second Z.
 *  - `zInDoubtAt`: a Z of its close may have printed; a person's to close.
 *  - `CLOSE_INTERRUPTED_ERROR`: the mark a close interrupted before `zInDoubtAt` existed left.
 *  - A failed close is a person's unless this release marked its Z as never run, for the very error it left (`zNotRun`).
 *  - `closeNotRecorded`: a person's close that printed no Z of LGR's could not be recorded, or a later close of a session
 *    carrying LGR's Z (its `fiscalStatus: 'failed'` with no `zNotRun` is skipped already; said by name too, for a session
 *    an older pod left with both marks): its Z may be on the device by hand (#1349, seventh and eighth reviews).
 */
export function autoClosable(): Record<string, unknown> {
  return {
    zInDoubtAt: { $exists: false },
    closeNotRecorded: { $exists: false },
    fiscalError: { $ne: CLOSE_INTERRUPTED_ERROR },
    $or: [{ fiscalStatus: { $ne: 'failed' } }, { 'zNotRun.error': { $type: 'string' }, $expr: { $eq: ['$zNotRun.error', '$fiscalError'] } }],
  }
}

/**
 * A close that died in its Z goes back to `open`. Conditional on it still being that dead close, so two presses
 * reopen it once and audit it once. Whoever pressed is told either way (`CLOSE_INTERRUPTED`).
 *
 * #1349 (eighteenth review): a dead close that never sent its Z (`closeZUnsent`, removed by the last write before the Z
 * command) goes back plainly, as `release()` puts a session back: never `zInDoubtAt`, not failed, nobody to tell, and
 * the automatic close may take it again (`'not_sent'`). An org frozen for a move refused the opener's write and the
 * put-back too, and the session waited out its lease to be reopened "may have printed", a person's for good.
 *
 * The entry is written before the answer (`recordAuditEntry`, which never throws), so the trail of a Z that may
 * have printed is there by the time the cashier is told to check the device. Written in the background, it could
 * land after the answer.
 */
export async function reopenDeadClose(orgId: string, session: any, user: { id: string; operatorCode?: string } | null): Promise<false | 'in_doubt' | 'not_sent'> {
  const id = String(session._id ?? session.id)
  const before = new Date(Date.now() - CLOSE_LEASE_MS)
  const dead = {
    _id: id, orgId, status: 'closing_control', $or: [{ closeLeaseUntil: { $lt: new Date() } }, { closeLeaseUntil: null, updatedAt: { $lt: before } }],
    // FR-9.11: the automatic close puts back only its own dead close; a person's is told to the person who presses.
    ...(user ? {} : { autoCloseClaimedAt: { $exists: true } }),
  }
  // `zInDoubtAt` (FR-9.11): its Z may have printed, so only a person who looked at the device closes it, never the
  // automatic close. Put back by a pass, nobody was told: the next person to press Close is (`closeInterruptedUntold`).
  const back = { status: 'open', fiscalStatus: 'failed', zInDoubtAt: new Date(), ...(user ? {} : { closeInterruptedUntold: true }) }
  const unset = { closeClientKey: 1, closeRequestHash: 1, closeLeaseUntil: 1, autoCloseClaimedAt: 1, zNotRun: 1, closeZUnsent: 1 } as const
  // ⚠ A session that carries LGR's Z (an earlier close's, whose record failed) keeps saying so (#1349, tenth review): its
  // words stay `Z_NOT_RECORDED` and its mark `closeNotRecorded.zPrinted`, never `CLOSE_INTERRUPTED_ERROR` ("may have
  // printed"), which forgot that its fiscal day is closed. Asked of the session as it is now, in the same write.
  const carrying = await POSSession.findOneAndUpdate(
    { $and: [dead, CARRIES_LGRS_Z] },
    { $set: { ...back, fiscalError: Z_NOT_RECORDED, closeNotRecorded: { at: new Date(), error: Z_NOT_RECORDED, zPrinted: true } }, $unset: unset },
  ).exec()
  // Its Z never sent: put back as its claim found it (its `zNotRun` and failure kept), in the same conditional write.
  // ⚠ Only by this claim's own record (nineteenth review): `closeZUnsent` holds the lease its claim wrote, so an older
  // pod's claim, renewal or reopen (which never knew the field) leaves the two unequal, and that close is in doubt. A
  // record trusted as it stood sent a SECOND Z over the Z an older pod's close printed before it died. A record that is
  // no date (`true`, from before) proves nothing either.
  const { zNotRun: _kept, ...plainly } = unset
  const itsOwn = { closeZUnsent: { $type: 'date' }, $expr: { $eq: ['$closeZUnsent', '$closeLeaseUntil'] } }
  if (!carrying && await POSSession.findOneAndUpdate({ ...dead, ...itsOwn }, { $set: { status: 'open' }, $unset: plainly }).exec()) {
    logger.warn({ orgId, sessionId: id }, 'A close that died before its Z-report was sent: the session is put back plainly')
    return 'not_sent'
  }
  const reopened = carrying ?? await POSSession.findOneAndUpdate(
    dead,
    { $set: { ...back, fiscalError: CLOSE_INTERRUPTED_ERROR }, $unset: unset },
  ).exec()
  if (reopened) {
    await recordAuditEntry({
      orgId, ...(user ? { userId: user.id, operatorCode: user.operatorCode } : { actor: systemActor(AUTO_CLOSE_ACTOR) }), action: 'close_interrupted',
      module: 'pos', entityType: 'pos_session', entityId: id, entityName: session.sessionNumber,
    })
  }
  return reopened ? 'in_doubt' : false
}

/**
 * #1349 (nineteenth review): a press that lost the reopen of a dead close to another at the same moment (`reopenDeadClose`
 * false) reads the session again and answers by it: "may have printed" only when the winner put it back in doubt. One
 * whose Z was never sent is open again, or being closed by the winner: told so, never "may have printed".
 */
export async function afterLostReopen(orgId: string, id: string): Promise<{ now: any; inDoubt: boolean }> {
  const now: any = await POSSession.findOne({ _id: id, orgId }).lean().exec()
  return { now, inDoubt: now?.status === 'open' && (!!now.zInDoubtAt || carriesLgrsZ(now)) }
}

/**
 * FR-9.11: a session the automatic close put back after its close died in the Z (`closeInterruptedUntold`): the person who
 * presses Close first is told, as one who presses on a dead close is, and the mark goes. True when they must be told.
 */
export async function tellInterruptedOnce(orgId: string, session: any): Promise<boolean> {
  if (!session?.closeInterruptedUntold) return false
  await POSSession.updateOne({ _id: String(session._id ?? session.id), orgId }, { $unset: { closeInterruptedUntold: 1 } }).exec()
  return true
}

/**
 * FR-9.11: what a person closing a session the automatic close has (it holds the claim, or closed it) is told, in the
 * org's language by its code. Null when it is not the automatic close's.
 */
export async function closedAutomatically(orgId: string, id: string): Promise<{ code: 'session_closed_automatically' | 'session_closing_automatically'; message: string } | null> {
  const s: any = await POSSession.findOne({ _id: id, orgId }, { autoCloseClaimedAt: 1, autoClosedAt: 1, status: 1 }).lean().exec()
  if (s?.status === 'closed' && s.autoClosedAt) {
    return { code: 'session_closed_automatically', message: 'This session was closed automatically at the organization\'s closing time.' }
  }
  // It holds the claim: the close may yet give way (a sale, a device that is busy), and the session be open again.
  if (s?.status === 'closing_control' && s.autoCloseClaimedAt) {
    return { code: 'session_closing_automatically', message: 'This session is being closed automatically at the organization\'s closing time. Look again in a moment.' }
  }
  return null
}

/** Nobody knows whether its Z printed, and only the device can say. */
export const CLOSE_INTERRUPTED = {
  code: 'close_interrupted',
  message: 'The last close of this session stopped during its Z-report, which may have printed, and the session is open again. Check the device. If the Z-report printed, close without a fiscal report (a manager can). If it did not, close again.',
} as const

/**
 * What a person who presses Close on a session put back after an interrupted close is told (#1349, ninth review): a
 * session that carries LGR's Z (`carriesLgrsZ`: an automatic close's Z printed, and its record failed) is told that the
 * fiscal day was closed on the device, to close again without a fiscal report (`z_not_recorded`), never "may have
 * printed … if it did not, close again", which a person follows into a second Z.
 */
export function interruptedAnswer(session: any): { code: string; message: string } {
  return carriesLgrsZ(session) ? { ...CLOSE_NOT_RECORDED.zPrinted } : { ...CLOSE_INTERRUPTED }
}

/** The session's drawer as the close will read it: what it finishes first books, before it reads `expected`. */
export function withWhatTheCloseBooks(session: any, finishing: any[]): any {
  const out = { ...session }
  for (const doc of finishing) {
    for (const [bucket, amount] of Object.entries(bookedOnItsSession(doc) ?? {})) out[bucket] = (Number(out[bucket]) || 0) + amount
  }
  return out
}

/**
 * The device to close the fiscal day on. Unlike `getFiscalContext` (which is about printing
 * a receipt and returns null for an offline device), this returns the CONFIGURED device
 * regardless of connection state — an unreachable device must produce a loud fiscal error,
 * not a silent skip. Prefers a connected device when a warehouse has more than one.
 */
export async function resolveFiscalDeviceForClose(orgId: string, warehouseId: string): Promise<any | null> {
  const r = getRepos()
  const devices = await r.fiscalDevices.findMany({ orgId, warehouseId, isActive: true })
  if (!devices?.length) return null
  return devices.find(d => isDeviceConnected(d.id)) || devices[0]
}

/**
 * FR-9.11 (#1349, third review): the device an automatic close closes the session's day on, and owes its Z on: the one
 * the session's documents printed on (`register.fiscalDeviceNumber`, and its opening float's), and with nothing printed
 * yet, the warehouse's only active device. `ambiguous` when that is not one active device of the warehouse (documents on
 * two, a device since deactivated, two devices and nothing printed): the session is then a person's to close. A Z owed
 * on the wrong device closed the other till's day and left this one's open. `device` null: the warehouse has none.
 */
export async function autoCloseDevice(orgId: string, session: any): Promise<{ device: any | null } | { ambiguous: true }> {
  const devices = await getRepos().fiscalDevices.findMany({ orgId, warehouseId: String(session.warehouseId), isActive: true })
  const printedOn = (await Invoice.distinct('register.fiscalDeviceNumber', { orgId, 'register.sessionId': session._id ?? session.id }).exec())
    .filter(Boolean).map(String)
  const numbers = new Set([...printedOn, ...(session.deviceFloat?.deviceNumber ? [String(session.deviceFloat.deviceNumber)] : [])])
  if (!numbers.size) return devices.length <= 1 ? { device: devices[0] ?? null } : { ambiguous: true }
  if (numbers.size > 1) return { ambiguous: true }
  const [number] = numbers
  const device = devices.find(d => String(d.deviceNumber) === number)
  return device ? { device } : { ambiguous: true }
}

/**
 * FR-9.11 (#1349, fourth review): who holds the device now, read from this process and from the presence rows of every
 * pod: `held_here`, `held_elsewhere` (another process holds it, and its turn is there), or null when nothing does.
 */
export async function deviceHeldNow(orgId: string, device: { id: string; deviceNumber?: string }): Promise<'held_here' | 'held_elsewhere' | null> {
  if (isDeviceConnected(device.id)) return 'held_here'
  const row: any = await livePresence({ orgId, deviceNumber: String(device.deviceNumber) })
  if (row && !isOurs(row, fiscalSelf())) return 'held_elsewhere'
  return null
}

/** FR-9.11: what an automatic close answers for a session whose device is not one device (`autoCloseDevice`). */
export const DEVICE_AMBIGUOUS = {
  code: 'device_ambiguous',
  message: 'This session\'s documents are not on one fiscal device of its warehouse: a person closes it, on the device they choose.',
} as const

/**
 * The device a session's reports print on: the one its close used, once it is closed, and until
 * then its warehouse's, found the way its close will find it.
 */
export async function sessionReportDevice(orgId: string, session: any): Promise<any | null> {
  if (session.status !== 'closed') return resolveFiscalDeviceForClose(orgId, String(session.warehouseId))
  if (!session.fiscalDeviceId) return null
  return getRepos().fiscalDevices.findOne({ id: String(session.fiscalDeviceId), orgId })
}

/**
 * Turn a printer error into something a cashier can act on. The transport layer throws
 * plain `Error`s with no codes, so this matches on their text — see the error inventory in
 * FR-09 §1 (`not connected`, `timeout`, `NAK`, `bridge disconnected`).
 */
/**
 * Why a close's Z-report failed, in the org's language (#454: it was Bulgarian on every org). `away`: no line
 * to the device, or no answer from it; otherwise the device itself refused.
 */
const Z_FAILED: Record<string, { away: string; refused: string }> = {
  bg: { away: 'Няма връзка с фискалното устройство. Денят НЕ е приключен.', refused: 'Фискалното устройство върна грешка. Денят НЕ е приключен.' },
  en: { away: 'No connection to the fiscal device. The day is NOT closed.', refused: 'The fiscal device returned an error. The day is NOT closed.' },
  de: { away: 'Keine Verbindung zum Fiskalgerät. Der Tag ist NICHT abgeschlossen.', refused: 'Das Fiskalgerät hat einen Fehler gemeldet. Der Tag ist NICHT abgeschlossen.' },
  mk: { away: 'Нема врска со фискалниот уред. Денот НЕ е затворен.', refused: 'Фискалниот уред врати грешка. Денот НЕ е затворен.' },
}

/** Whether a fiscal failure is the device being away (no line, no answer) rather than the device refusing. */
function deviceAway(e: unknown): boolean {
  const code = fiscalFailure(e).code
  return code === 'not_connected' || code === 'device_timeout'
}

function fiscalErrorMessage(raw: string, away: boolean, locale: string | undefined): string {
  const words = Z_FAILED[locale ?? ''] ?? Z_FAILED.en
  return `${away ? words.away : words.refused} (${raw})`
}

/** What an owed Z first in a close's turn adds to its lease: the Z, and a float it may still owe, looked at twice. */
export const OWED_Z_LEASE_MS = 2 * SERVICE_CASH_MAX_MS + REPORT_MAX_MS

/**
 * A close whose lease went while it waited for its turn: nothing of its Z was sent. `afterOwedZ`: the turn's opener
 * printed a Z the device owed for an earlier session before it (fifteenth review).
 */
class CloseLapsedError extends Error {
  constructor(readonly afterOwedZ = false) {
    super('The close lost its hold on the session before its Z-report')
    this.name = 'CloseLapsedError'
  }
}
/**
 * #1349 (thirteenth review): the lease's renewal in the Z's turn threw: a database's failure, never the device's (`unread`).
 * `afterOwedZ`: the turn's opener printed a Z the device owed for an earlier session before it (fourteenth review).
 */
class CloseUnreadError extends Error {
  constructor(readonly read: unknown, readonly afterOwedZ = false) { super('The close could not renew its hold on the session before its Z-report') }
}

/** FR-9.11: the actor of what a session closed by itself writes to the trail. */
export const AUTO_CLOSE_ACTOR = 'session-auto-close'

/** A bridge lost this recently may be coming back (#869): its device is looked at again on the next pass. */
export const RECENTLY_LOST_MS = 30_000

/**
 * FR-9.11: why a device nothing holds here must not be owed a Z yet, or null. A bridge lost in the last 30 s may be
 * coming back, and in a process that has only just begun to serve the bridges have not re-registered yet
 * (`config.sessionAutoClose.bridgeGraceMs`): owing the Z then would leave it for later seconds before it could print.
 */
export function awayTooRecently(deviceId: string, now = Date.now()): 'bridge_just_lost' | 'bridges_returning' | null {
  const lost = lostHereAt(deviceId)
  if (lost !== undefined && now - lost < RECENTLY_LOST_MS) return 'bridge_just_lost'
  if (servedForMs() < config.sessionAutoClose.bridgeGraceMs) return 'bridges_returning'
  return null
}

export interface CloseInput {
  orgId: string
  id: string
  /** The session as loaded before the close. */
  session: any
  /** Whose name the close's bookings and the documents it finishes carry: the person, or for `auto` the session's cashier. */
  user: { id: string; operatorCode?: string; firstName?: string; lastName?: string }
  body: { counted?: { cash: number; card?: number; other?: number }; closingBalance?: number; notes?: string; closeWithoutFiscal?: boolean }
  isManager: boolean
  key?: string
  hash?: string
  replayClose?: () => Promise<any>
  /** How a refusal is answered: Elysia's `status`, or the automatic close's own. */
  status: (code: any, body: any) => any
  /**
   * FR-9.11 (#1349): the session closes by itself at the org's time, because nobody closed it. Nobody counted, the
   * system is the trail's actor, the device's turn is waited for `waitMs` only (a sale in it: the next pass), and a Z
   * the device does not run is owed on it (`owed-z.ts`) rather than keeping the session open.
   */
  auto?: { waitMs: number }
}

/**
 * FR-9.3–9.6 — the close, past who may close and the replay of its key. One code for a person's close and for the
 * automatic one (FR-9.11): the same claim, lease, finishing of what died, Z, transaction and journal entry.
 */
export async function closeSession(input: CloseInput): Promise<any> {
  const { orgId, id, session, user, isManager, key, hash, replayClose, status, auto } = input
  const r = getRepos()
  const b = input.body
  /** The trail's actor: the person, or the system for a session that closed by itself. */
  const who = auto ? { actor: systemActor(AUTO_CLOSE_ACTOR) } : { userId: user.id, operatorCode: user.operatorCode }

  // Legacy single-number body maps onto the cash line. Nobody counted an automatic close.
  const counted = auto ? undefined : (b.counted ?? { cash: Number(b.closingBalance) || 0 })

  // FR-9.11: the pass's list is stale by now: a session that is no longer the automatic close's is not touched at all,
  // not even to finish its dead documents (the claim below asks again, atomically).
  if (auto && !(await POSSession.exists({ _id: id, orgId, status: 'open', ...autoClosable() }).exec())) {
    return status(400, { message: 'Session is already being closed' })
  }
  // FR-23: a session does not close over a receipt or a storno nobody finished. Its money would land
  // after the day was counted, on a device whose Z already has it, or the drawer would read as over.
  await finishInterruptedDocuments(orgId, user, { sessionId: id })
  // ⚠ Before `expected` is read, as the session is claimed below: the rows count a sale that died in its
  // print and the session does not, and the drawer read as over by exactly that.
  await finishDeadSales(orgId, user, id)
  await releaseOrphanClaimsOfSession(orgId, id)
  const unfinished = await unfinishedReceipts(orgId, id)
  if (unfinished.length) return status(409, unfinishedRefusal(unfinished))

  /**
   * A conditional transition, not a read-then-write: two tills hitting Close at once
   * used to both proceed, each firing its own Z-report. The loser now sees "already
   * closing" instead. The automatic close takes the same claim, so it never closes a session a person is closing.
   */
  const closeLeaseUntil = new Date(Date.now() + CLOSE_LEASE_MS)
  /** The automatic close's mark on its claim: what it writes later is conditional on it too (`holdsIt`). */
  const autoCloseClaimedAt = auto ? new Date() : undefined
  // ⚠ The automatic close's claim carries every exclusion its pass read with (`autoClosable`): what the pass read may
  // be minutes old by now. And it reads the session as it was (the pre-image): the mark it unsets for a person's close
  // (`closeInterruptedUntold`) may have landed since that person's route read the session. A close that may print LGR's Z
  // claims it with `closeZUnsent` (eighteenth review): dead before its Z command, it goes back plainly (`reopenDeadClose`).
  // Its value is the lease's, renewed with it (nineteenth review): the record of this claim alone, never one left behind.
  let zUnsent = !b.closeWithoutFiscal
  const unsetAtClaim = { ...(auto ? {} : { closeInterruptedUntold: 1 }), ...(zUnsent ? {} : { closeZUnsent: 1 }) }
  const claimed = await POSSession.findOneAndUpdate(
    { _id: id, orgId, status: 'open', ...(auto ? autoClosable() : {}) },
    {
      $set: { status: 'closing_control', closeLeaseUntil, ...(key ? { closeClientKey: key, closeRequestHash: hash } : {}), ...(autoCloseClaimedAt ? { autoCloseClaimedAt } : {}), ...(zUnsent ? { closeZUnsent: closeLeaseUntil } : {}) },
      ...(Object.keys(unsetAtClaim).length ? { $unset: unsetAtClaim } : {}),
    },
    { new: false },
  ).exec()
  if (!claimed) {
    // A concurrent duplicate of this close holds the claim: answer as it does.
    if (key && replayClose) {
      const replayed = await replayClose()
      if (replayed) return replayed
    }
    // FR-9.11: the automatic close won, or holds the claim: said so, in the org's language by its code. Another press holds
    // it: `session_closing`, as the open route says it (#1349, twentieth review), never English words with no code.
    const byItself = auto ? null : await closedAutomatically(orgId, id)
    return status(400, byItself ?? { ...SESSION_CLOSING })
  }

  /**
   * What this close holds. ⚠ Every write from here on is conditional on it: past its lease somebody may
   * have put the session back, or closed it, and a close that comes back then must not undo that. Its lease is
   * renewed when an owed Z goes first in its turn (`renewLease`), and this follows it. An automatic close's carries its
   * own claim's mark (`autoCloseClaimedAt`) as well.
   */
  const holdsIt: Record<string, unknown> = { _id: id, orgId, status: 'closing_control', closeLeaseUntil, ...(autoCloseClaimedAt ? { autoCloseClaimedAt } : {}) }

  /**
   * Put the session back — a failed close must not strand it. Which release is which:
   *  - `release()`: a close that only waits (a sale, a busy device, a bridge, the presence, an owed Z, the device
   *    of an automatic close unclear) puts the session back as its claim found it, its `zNotRun` included (#1349, fifth
   *    review): released without it, a session a person's close left failed with its Z never run was skipped by every
   *    later pass (`autoClosable`), with no chip.
   *  - `release('failed', error, also)`: a close that records a failure of its own replaces the marks: its own `zNotRun`
   *    (in `also`) or none, and `autoCloseLeft` unless `also` sets it again. A person's close that failed anew is no
   *    longer the one the chip "left open for a person" speaks of (#1349, sixth review).
   *  - A person's close that printed no Z of LGR's and could not be recorded (its transaction threw) is a failure of its
   *    own, never a wait (#1349, sixth and seventh reviews): `release('failed', CLOSE_NOT_RECORDED_ERROR, …)` (or
   *    `…_WITHOUT_FISCAL_ERROR`, or `Z_NOT_RECORDED` on a session carrying LGR's Z) with its `closeNotRecorded`, and
   *    `zInDoubtAt` where there is a device (its Z may be on it by hand: the gate off, or a manager's
   *    `closeWithoutFiscal`). Put back with no mark, any session, not only one carrying `zNotRun`, was the pass's, and it
   *    could run a Z over the one printed by hand.
   */
  const putBack = async (set: Record<string, unknown>, marks: Record<string, 1>) => {
    await POSSession.updateOne(
      holdsIt,
      { $set: { status: 'open', ...set }, $unset: { closeClientKey: 1, closeRequestHash: 1, closeLeaseUntil: 1, autoCloseClaimedAt: 1, closeZUnsent: 1, ...marks } },
    ).exec()
  }
  const release = async (fiscalStatus?: 'failed', fiscalError?: string, also: Record<string, unknown> = {}) => {
    if (!fiscalStatus) return putBack({}, {})
    // ⚠ A session that carries LGR's Z (an earlier close's, whose record failed) keeps saying so through any later
    // failure (#1349, ninth review): a close with a fiscal report the device then refuses replaced `fiscalError` with the
    // device's words and dropped the mark, and the session forgot that its fiscal day is closed. Its words stay
    // `Z_NOT_RECORDED` and its mark `zPrinted`; never `zNotRun` (a Z of LGR's did run). Read afresh: the Z's answer may
    // have landed after this close's claim (`kept`, below).
    if (fiscalError !== Z_NOT_RECORDED && (carriesLgrsZ(claimed) || carriesLgrsZ(await POSSession.findOne(
      { _id: id, orgId }, { zReportNumber: 1, zReport: 1, fiscalClosedAt: 1 },
    ).lean().exec().catch(() => /* the read failed: the claim's copy said what it could */ null)))) {
      const { zNotRun: _never, ...rest } = also
      fiscalError = Z_NOT_RECORDED
      also = { ...rest, closeNotRecorded: { at: new Date(), error: Z_NOT_RECORDED, zPrinted: true } }
    }
    return putBack(
      { fiscalStatus, fiscalError, ...also },
      {
        ...(also.zNotRun ? {} : { zNotRun: 1 }), ...(also.autoCloseLeft ? {} : { autoCloseLeft: 1 }),
        ...(also.closeNotRecorded ? {} : { closeNotRecorded: 1 }),
      },
    )
  }

  /**
   * FR-9.12 (#1349, third review): the lease, renewed for `ms` from now while this close still holds the session (false
   * when it does not). An owed Z the turn's opener prints first takes as long as this close's own Z, and a lease sized for
   * one lapsed under the two: the session then read as a dead close, put back `zInDoubtAt`, under a Z that printed.
   */
  const renewLease = async (ms: number): Promise<boolean> => {
    const until = new Date(Date.now() + ms)
    // The record of a Z not sent yet follows the lease (nineteenth review): it is this claim's only while the two are equal.
    const done = await POSSession.updateOne({ ...holdsIt }, { $set: { closeLeaseUntil: until, ...(zUnsent ? { closeZUnsent: until } : {}) } }).exec()
    if (!done.matchedCount) return false
    holdsIt.closeLeaseUntil = until
    return true
  }

  // FR-9.11: the automatic close put this session back, its Z in doubt, after this person's route read it: they are
  // told, as the first press after it is, and nothing closes.
  // A session that carries LGR's Z is told so (`interruptedAnswer`, #1349, ninth review).
  if (!auto && claimed.closeInterruptedUntold) {
    await release()
    return status(409, interruptedAnswer(claimed))
  }

  /**
   * #1349 (eleventh to thirteenth reviews): what a read or a write (the lease's renewal) between the claim and the first
   * command to the device answers when it throws. Nothing was sent to the device: the session is put back plainly (`release()`) and the person is told 503
   * `close_session_unread` in our words. Uncaught, a throw left the session `closing_control`, reopened later as a close
   * whose Z may have printed, with no Z ever sent. ⚠ A `release()` that throws too is logged, and the answer is the same
   * 503: the session then stays `closing_control` until its lease lapses, and is put back plainly, its Z never sent
   * (`reopenDeadClose`, `closeZUnsent`, eighteenth review: at a person's next press, the automatic close's by the pass). A database
   * that refuses the write leaves nothing better to write. `owedZ` (fourteenth review): the turn's opener went to the
   * device for a Z it owed for an earlier session, which may have printed: never "nothing was printed" (`CLOSE_NOT_RUN_OWED_Z`).
   * Nineteenth review: the home guard's refusal (an org frozen for a move: the record's removal by hand or before the Z,
   * the lease's renewal, the opener's write) is rethrown, 409 `org_home_elsewhere` (`spa-fallback.ts`; the automatic
   * close's pass logs it), as the opener's always was: never "could not be read". Twentieth review: ⚠ in a real freeze the
   * guard refuses the put-back too (`release()`, the same home), so the error is rethrown with the session still
   * `closing_control`; it goes back plainly once its lease lapses, because its record of a Z not sent and its lease stay equal.
   */
  const unread = async (e: any, owedZ = false) => {
    logger.warn({ orgId, sessionId: id, err: e?.message, owedZ, home: isHomeElsewhere(e) }, 'A read or a write before this Z-report failed: it did not run, the session is put back')
    try {
      await release()
    } catch (again: any) {
      logger.error({ orgId, sessionId: id, err: again?.message }, 'The session could not be put back either: it stays closing until its lease lapses, then goes back plainly, its Z never sent')
    }
    if (isHomeElsewhere(e)) throw e
    return status(503, owedZ ? { ...CLOSE_NOT_RUN_OWED_Z } : { ...SESSION_UNREAD })
  }

  let breakdown: ClosingLine[]
  let device: any
  let held: boolean
  let zByHand: boolean
  /** LGR's Z the session carries (an earlier close's, which printed and could not be recorded), read afresh. */
  let lgrsZ: any = null
  /** LGR's Z the session carries, printed on another device than this gate-off close's (thirteenth review). */
  let elsewhere: LgrsZElsewhere | undefined
  // ⚠ Every read from the claim to the first command to the device is in `unread` (twelfth review): this catch, the owed
  // Z's read and renewal below, and in the Z's turn anything its opener threw (`openerThrew`, fourteenth and seventeenth
  // reviews: the database's error, a plain `Error`; the home guard's refusal puts the session back and answers 409).
  try {
    // Again, now that nothing new can join it: a sale, a receipt and a storno each look at the session
    // once they are written, so either it finds this claim and gives way, or this finds it.
    const late = await unfinishedReceipts(orgId, id)
    if (late.length) {
      await release()
      return status(409, unfinishedRefusal(late))
    }
    // ⚠ The session as it stands after that look, not as claimed: one that finished between the two is
    // found by neither, and what it booked is here. Nothing can land after this.
    const expected = expectedTotals((await POSSession.findOne({ _id: id, orgId }).lean().exec()) ?? claimed)
    // FR-9.11: nobody counted an automatic close: expected only, no difference, nothing over or short to book. Read
    // before the Z: after it, nothing may throw before the close is recorded.
    breakdown = counted ? buildClosingBreakdown(expected, counted) : uncountedBreakdown(expected)

    // FR-9.11: the automatic close closes on the device the session's documents printed on, or not at all (a person's):
    // read now that nothing new can land on the session.
    if (auto) {
      const which = await autoCloseDevice(orgId, session)
      if ('ambiguous' in which) {
        await release()
        return status(409, { ...DEVICE_AMBIGUOUS })
      }
      device = which.device
    } else {
      device = await resolveFiscalDeviceForClose(orgId, String(session.warehouseId))
    }
    held = !!device && isDeviceConnected(device.id)
    /** #1266: the printer gate is off and nothing holds the device: the Z is the device's, printed there by hand. */
    zByHand = !b.closeWithoutFiscal && await zIsTheDevices(orgId, device, held)
    // Its Z is the device's, by hand (eighteenth review): a dead close of it may have printed, as before.
    if (zByHand) {
      zUnsent = false
      await POSSession.updateOne(holdsIt, { $unset: { closeZUnsent: 1 } }).exec()
    }

    // ⚠ A session that carries LGR's Z (an earlier close's, which printed and could not be recorded) has its fiscal day
    // closed on the device already (#1349, tenth review). Read afresh, now that this close holds the session: the Z's
    // answer may have landed after the claim (a failed close's `kept`, below, is written to whoever holds it). A close
    // without a fiscal report prints none, and does not ask.
    if (device && !b.closeWithoutFiscal) {
      const now = await POSSession.findOne({ _id: id, orgId }, { zReportNumber: 1, zReport: 1, fiscalClosedAt: 1, fiscalDeviceId: 1 }).lean().exec()
      lgrsZ = carriesLgrsZ(now) ? now : carriesLgrsZ(claimed) ? claimed : null
    }
    // A close that would run or owe a Z over LGR's (a cashier's Retry with the same body, the morning after the automatic
    // close's record failed; the automatic close itself, its device held or not) prints nothing, owes nothing and fails
    // nothing: it is put back as it was, and the person is told `z_not_recorded` (close without a fiscal report).
    if (lgrsZ && !zByHand) {
      await release()
      logger.warn({ orgId, sessionId: id, deviceId: device.id }, 'A close with a fiscal report on a session that carries LGR\'s Z: nothing printed, the session is put back')
      return status(409, { ...CLOSE_NOT_RECORDED.zPrinted })
    }
    // #1349 (thirteenth review): LGR's Z on another device A, the gate off, closing on this one: #1266's close (`zOnDevice`),
    // whose words name A, whose Z closed this session's day, and this device, whose day is closed on it by hand if it has
    // sales of this session. Never an unqualified "LGR printed no Z": a cashier then printed a second Z on A by hand.
    if (lgrsZ && zByHand && !lgrsZOn(lgrsZ, device.id)) elsewhere = { ...lgrsZOf(lgrsZ), printedOn: await lgrsZDevice(orgId, lgrsZ), byHandOn: deviceName(device) }
  } catch (e: any) {
    return unread(e)
  }
  const cashLine = breakdown.find(l => l.method === 'cash')!
  /**
   * #1349 (eleventh and twelfth reviews): the printer gate off on a session that carries LGR's Z printed on THIS device
   * (`lgrsZOn`, the device page's own test). Its fiscal day was closed by LGR's Z, so it closes as a close without a fiscal
   * report does, keeping that Z's fields, and says so (`lgrsZ` in the answer): never "print the Z on the device", which was
   * a second Z by hand. Its cashier closes it, as every gate-off close. ⚠ LGR's Z on another device closed that device's
   * day, not this one's: the close is then as it was before (`zOnDevice`, the Z of this device's day by hand).
   */
  const closedByLgrsZ = !!lgrsZ && zByHand && lgrsZOn(lgrsZ, device.id)
  /** The Z is the device's, printed there by hand (#1266), and the session carries none of LGR's. */
  const zOnDevice = zByHand && !closedByLgrsZ

  let fiscalStatus = 'skipped' as 'closed' | 'skipped' | 'owed'
  let zReportNumber: string | undefined
  let zReport: ReturnType<typeof zAnswerOf>
  /** This close's Z printed: from here on nothing may leave the session for a second one (FR-9.11). */
  let zPrinted = false
  let fiscalClosedAt: Date | undefined
  /** FR-9.11: the Z an automatic close could not run, owed on its device from now on (`owed-z.ts`). */
  let zOwed: Record<string, unknown> | undefined
  const owe = (extra: Record<string, unknown> = {}) => {
    fiscalStatus = 'owed'
    zOwed = { deviceId: device.id, deviceNumber: device.deviceNumber, state: 'owed', since: new Date(), ...extra }
  }

  if (device && b.closeWithoutFiscal) {
    // Only an explicit, privileged decision may bypass a device that exists. A
    // connected-but-failing device is NEVER silently skipped.
    if (!isManager) {
      await release()
      return status(403, { message: 'Closing without a fiscal report requires a manager' })
    }
  } else if (closedByLgrsZ) {
    // Its fiscal day was closed by LGR's Z: nothing to print, nothing owed (`skipped`, as without a fiscal report).
  } else if (device && !zOnDevice && auto && !held) {
    // FR-9.11: nothing holds the device tonight (its till's shell is off, its line is down). The session closes, and
    // its Z prints first when the device is back. ⚠ Unless its bridge dropped only now, or this process has only just
    // started: the device may be back in seconds, and the next pass closes with the Z.
    const wait = awayTooRecently(device.id)
    if (wait) {
      await release()
      return status(409, { code: wait, message: 'The fiscal device may be back in a moment: the next pass looks again.' })
    }
    owe()
  } else if (device && !zOnDevice) {
    let evidence: ZEvidence = {}
    let report: ZReportResult | undefined
    // FR-9.12 (#1349, third review): a Z the device owes goes first in this close's turn, and takes as long as this one's.
    // Its read and the lease's renewal are the last before the device's first command, with the same catch (`unread`,
    // twelfth and thirteenth reviews): a database that fails before any command is never the device's failure.
    let renewed = true
    try {
      if (await deviceOwesZ(device.id)) renewed = await renewLease(CLOSE_LEASE_MS + OWED_Z_LEASE_MS)
    } catch (e: any) {
      return unread(e)
    }
    if (!renewed) return status(400, { ...CLOSE_TAKEN_OVER })
    try {
      // #473: with the float the session still owes, which goes first in the Z's own turn. The lease is renewed in the
      // turn, once its opener (an owed Z) is done: what is left is this close's float and Z. A renewal that throws is
      // `unread` (thirteenth review): read as the device's, it said "may have printed" and flipped the device to `error`.
      // The opener printed an owed Z in this turn only when it answers one (`z`): `{ z: null }` found an earlier attempt
      // printed, with nothing sent now (fifteenth review).
      let afterOwedZ = false
      const inTurn = async (opened: unknown) => {
        afterOwedZ = !!(opened as OwedZSettled | undefined)?.z
        if (!(await renewLease(CLOSE_LEASE_MS).catch(e => { throw new CloseUnreadError(e, afterOwedZ) }))) throw new CloseLapsedError(afterOwedZ)
      }
      // #1349 (eighteenth review): the last write before the Z command, while this close holds the session: from here its
      // Z may have printed (`closeZUnsent` gone). One that throws or finds the hold gone sends nothing, as the renewal.
      const beforeZ = async () => {
        zUnsent = false
        const sent = await POSSession.updateOne(holdsIt, { $unset: { closeZUnsent: 1 } }).exec().catch(e => { throw new CloseUnreadError(e, afterOwedZ) })
        if (!sent.matchedCount) throw new CloseLapsedError(afterOwedZ)
      }
      report = await zReportOwingFloat(device.id, device.deviceNumber, id, { inTurn, beforeZ, ...(auto ? { waitMs: auto.waitMs, evidence: (e: ZEvidence) => { evidence = e } } : {}) })
      zPrinted = true
    } catch (e: any) {
      if (e instanceof CloseUnreadError) return unread(e.read, e.afterOwedZ)
      // #1349 (fourteenth and seventeenth reviews): the opener (a Z the device owes) threw, whatever it threw (the
      // database's error, the home guard's refusal, a plain `Error`). This close's Z never ran, and it is not this close's
      // device failure: put back plainly, never `zInDoubtAt`, never owed, the device not `error`, no `z_report_failed`.
      // All of it is `unread`: the home guard's refusal is rethrown once the session is back (409 `org_home_elsewhere`);
      // anything else answers 503, `close_not_run_owed_z` once the opener reached the device.
      // ⚠ In a real freeze the guard refuses the put-back too (eighteenth review): the session waits out its lease, and
      // goes back plainly then, as it still carries `closeZUnsent` (`reopenDeadClose`): never "may have printed".
      const opener = openerThrew(e)
      if (opener) return unread(e instanceof OwedZOpenerError ? e.failure : e, opener.onDevice)
      const code = fiscalFailure(e).code
      // Its lease went while it waited for the turn: somebody else has the session now, and nothing of this Z was sent.
      if (e instanceof CloseLapsedError) return status(400, e.afterOwedZ ? { ...CLOSE_TAKEN_OVER_AFTER_OWED_Z } : { ...CLOSE_TAKEN_OVER })
      // FR-9.12: the device owes an earlier session's Z, and it did not print. Nothing was sent for this one.
      if (e instanceof ZOwedError) {
        await release()
        return status(409, { ...e.refusal, message: e.message })
      }
      // #394: the driver refused the Z because a sale is printing on it right now. Nothing
      // failed: the device stays as it is, the session goes back to open and keeps no failure,
      // and closing again once the sale has finished works. An automatic close tries again on its next pass.
      if (['receipt_open', 'device_busy'].includes(code)) {
        await release()
        // #1349 (eighth and ninth reviews): a Tremol's receipt open under the Z's own turn. Whose it is nothing proves: a
        // sale of LGR's cut by a dropped bridge or a restart may have left it. Seen left open here, or with a document on
        // the device in doubt, it is said to be maybe that one, to settle first; otherwise a manager finishes it on the
        // device. Never "cancel". The automatic close leaves it like every other wait: nothing printed, the next pass looks.
        if (receiptOpenOnDevice(e)) {
          const answer = await receiptOpenAnswer(orgId, device, e)
          logger.info({ orgId, sessionId: id, deviceId: device.id, err: e?.message, code: answer.code, inDoubt: answer.receipts?.map(d => d.number) }, 'Z-report refused: a receipt is open on the device — session left open')
          return status(409, answer)
        }
        logger.info({ orgId, sessionId: id, deviceId: device.id }, 'Z-report waits for a sale printing on the device — session left open')
        return status(409, { code: 'receipt_open', message: 'A sale is printing on this device. Wait for it to finish, then close again.' })
      }
      const message = e?.message || 'Fiscal device error'
      if (auto) {
        const maybe = zMayHavePrinted(e)
        // FR-9.11 (#1349, fourth review): the device answered and refused the Z, which never ran (locked, not fiscalized,
        // a refusal that is not "busy" and has no paper or printer state). Only a device that is not online owes its Z
        // (the owner's ruling): this one is like a person's refused close. The session stays open, marked for a person
        // (`autoCloseLeft`, shown on POS Sessions; not `zNotRun`, so no pass tries it again), and the till keeps selling.
        // Only `device_refused` is the device's own answer; `bad_input`, `unsupported` and an older driver's plain error
        // (a Tremol NAK) have their own reason, `z_not_run` (#1349, fifth review). Both are a person's.
        if (!maybe && code !== 'not_connected') {
          const left = code === 'device_refused' ? DEVICE_REFUSED_Z : Z_NOT_RUN
          const error = String(message).slice(0, 300)
          await release('failed', error, { autoCloseLeft: { reason: left.code, at: new Date(), error } })
          logger.warn({ orgId, sessionId: id, deviceId: device.id, err: message, reason: left.code }, 'Automatic close: the Z-report did not run and the device is online, the session is left open for a person')
          createAuditEntry({
            orgId, ...who, action: 'auto_close_left',
            module: 'pos', entityType: 'pos_session', entityId: id, entityName: session.sessionNumber,
          })
          return status(409, { ...left })
        }
        // FR-9.11: the device is not online, or did not answer. The session closes and the Z is owed: one that cannot have
        // printed simply prints later; one that may have is judged by the counter read before it, or by a manager.
        owe({
          error: String(message).slice(0, 300),
          // A refusal with a paper or printer state may have closed the day, and nothing the device says can tell: a
          // manager's, as one the device cannot judge (#1349, third review).
          ...(maybe ? { ...newTry(), ...evidence, ...(evidenceKnown(evidence) && !zRefusedMidPrint(e) ? {} : { state: 'unknown' }) } : {}),
        })
        logger.warn({ orgId, sessionId: id, deviceId: device.id, err: message, mayHavePrinted: maybe }, 'Automatic close: the Z-report did not print, and is owed on the device')
      } else {
        const away = deviceAway(e)
        // A Z that may have printed (no answer, a bridge that dropped mid-command) leaves the session to the person:
        // the automatic close never runs a second one over it (`zInDoubtAt`).
        // One that clearly never ran is marked so (`zNotRun`, with the very error it left): only such a failure leaves the
        // session to the automatic close (FR-9.11), and a failure an older release left, which says nothing, does not.
        const error = message.slice(0, 300)
        await release('failed', error, zMayHavePrinted(e) ? { zInDoubtAt: new Date() } : { zNotRun: { at: new Date(), error } })
        // Mirror the sale path: a device that just refused is marked so the next operation does not walk
        // into it blind. ⚠ Not one that is only away (#454): `error` outlives the line coming back, and
        // with the printer gate off the till then answered 503 until somebody reconnected it by hand.
        if (!away) {
          try {
            await r.fiscalDevices.update(device.id, { status: 'error' })
          } catch { /* the close outcome must not depend on this bookkeeping */ }
        }

        logger.error({ orgId, sessionId: id, deviceId: device.id, err: message }, 'Z-report failed — session left open')
        createAuditEntry({
          orgId, ...who, action: 'z_report_failed',
          module: 'pos', entityType: 'pos_session', entityId: id, entityName: session.sessionNumber,
        })
        const locale = (await Org.findById(orgId, { 'settings.locale': 1 }).lean<{ settings?: { locale?: string } }>().exec())?.settings?.locale
        return status(503, { code: 'fiscal_error', ...(away ? { away: true } : {}), message: fiscalErrorMessage(message, away, locale) })
      }
    }
    if (zPrinted) {
      fiscalStatus = 'closed'
      fiscalClosedAt = new Date()
      // Tremol reports 'unknown' — store nothing rather than that literal, so the UI
      // can say "the fiscal day is closed" without printing a bogus number. An answer that cannot be read is not kept:
      // the Z printed all the same, and nothing here may throw past it.
      try {
        const num = report?.reportNumber
        if (num && num !== 'unknown') zReportNumber = String(num)
        zReport = report ? zAnswerOf(report) : undefined
      } catch (e: any) {
        logger.error({ orgId, sessionId: id, err: e?.message }, 'The Z-report printed, and its answer could not be read')
      }
    }
  }
  // device === null → no active device on this warehouse; close proceeds as 'skipped'.

  // FR-9.11 (#1349, fourth review): a Z owed with no attempt (nothing holds the device, or it went before the Z was sent)
  // asks who holds the device once more, here, right before the close commits it as owed. `deviceWait` read the presence
  // before the claim, and `awayTooRecently` knows only this process: a bridge that registered on another pod meanwhile
  // holds the device now, and the session is left for the next pass, which closes it with its Z. ⚠ This narrows the
  // window between pods; it does not close it: a bridge registering between this read and the commit is still owed.
  // Held here now counts only for a device nothing held when the close began: one held here whose Z could not be sent
  // is the same holder failing, and it is owed.
  if (auto && zOwed && !zOwed.attemptedAt) {
    let heldNow: Awaited<ReturnType<typeof deviceHeldNow>>
    try {
      heldNow = await deviceHeldNow(orgId, device)
    } catch (e: any) {
      // ⚠ A read that failed says nothing of who holds the device: a wait, never a throw (#1349, fifth review). Thrown,
      // the session stayed `closing_control` until its lease lapsed, and was put back `zInDoubtAt`, a person's, with no
      // Z ever sent.
      logger.warn({ orgId, sessionId: id, deviceId: device.id, err: e?.message }, 'Automatic close: the device\'s presence could not be read again, the next pass tries')
      await release()
      return status(409, { code: 'presence_unread', message: 'Who holds the fiscal device could not be read: the next pass closes the session.' })
    }
    if (heldNow === 'held_elsewhere' || (heldNow === 'held_here' && !held)) {
      await release()
      return status(409, { code: heldNow, message: 'The fiscal device is held again: the next pass closes the session with its Z-report.' })
    }
  }
  const closedAt = new Date()

  let updated: any
  let lost: string | undefined
  try {
    // FR-29.15: the close and the journal entry it owes are stored in one transaction.
    updated = await inTransaction(async txn => {
      const closed = await POSSession.findOneAndUpdate(
        holdsIt,
        {
          $set: {
            status: 'closed',
            closedAt,
            // Legacy fields keep their cash-only meaning — the JE handler reads `difference`. Left unset when
            // nobody counted (FR-9.11): no overage, no shortage.
            ...(counted ? { closingBalance: cashLine.counted, difference: cashLine.difference } : {}),
            expectedBalance: cashLine.expected,
            closingBreakdown: breakdown,
            notes: b.notes ?? session.notes,
            fiscalStatus,
            ...(zReportNumber ? { zReportNumber } : {}),
            ...(zReport ? { zReport } : {}),
            ...(fiscalClosedAt ? { fiscalClosedAt } : {}),
            // This close's own Z printed on `device`. Otherwise the device is written below, never over LGR's Z.
            ...(device && zPrinted ? { fiscalDeviceId: device.id } : {}),
            ...(auto ? { autoClosedAt: closedAt } : {}),
            ...(zOwed ? { zOwed } : {}),
          },
          $unset: { fiscalError: 1, closeLeaseUntil: 1, autoCloseClaimedAt: 1, zNotRun: 1, autoCloseLeft: 1, closeNotRecorded: 1, closeZUnsent: 1 },
        },
        { new: true, session: txn },
      ).exec()
      // ⚠ A close never writes its device over a session that carries LGR's Z (#1349, twelfth review): that Z printed on
      // the device the session names, and a close that resolved another device (the warehouse's first, nothing held) made
      // the session say its day was closed there. Asked of the session as it stands, in this transaction.
      if (closed && device && !zPrinted) {
        const named = await POSSession.updateOne({ _id: id, orgId, $nor: [CARRIES_LGRS_Z] }, { $set: { fiscalDeviceId: device.id } }, { session: txn }).exec()
        if (named.matchedCount) closed.set('fiscalDeviceId', device.id)
      }
      // ⚠ No user for an automatic close: the job's `userId` is an ObjectId, and the posting's own fallback is the system.
      if (closed) await enqueuePosting(orgId, { event: 'pos.session.closed', sessionId: id, ...(auto ? {} : { userId: user.id }) }, { session: txn })
      return closed
    })
    if (!updated) lost = 'its lease lapsed, and somebody else has the session now'
  } catch (e: any) {
    lost = e?.message
  }
  if (lost) {
    // FR-9 edge case 5: the close could not be recorded. What happened on the device decides what the session and the
    // answer say (#1349, seventh and eighth reviews): LGR's Z printed, in this close or in an earlier one whose record
    // failed too (the session carries its answer: never hidden by a later close), may have printed, or none of LGR's did.
    // What the database threw goes to the log only, never onto the session or into the answer (the 500 rule).
    // What this close read already says it (`lgrsZ`, thirteenth review): a read that fails now never forgets it.
    const zEarlier = !zPrinted && (carriesLgrsZ(claimed) || !!lgrsZ || carriesLgrsZ(await POSSession.findOne(
      { _id: id, orgId }, { zReportNumber: 1, zReport: 1, fiscalClosedAt: 1 },
    ).lean().exec().catch(() => /* the read failed too: the claim's copy and this close's read said what they could */ null)))
    const happened = zPrinted
      ? 'The Z-report printed, and the close could not be recorded: the session is open again, to close without a fiscal report'
      : zEarlier
        ? 'An earlier close\'s Z-report printed, and this close could not be recorded: the session is open again, to close without a fiscal report'
        : zOwed?.attemptedAt
          ? 'The Z-report got no answer and may have printed, and the close could not be recorded: the session is a person\'s'
          : 'The close could not be recorded, and LGR printed no Z-report for it'
    logger.error({ orgId, sessionId: id, err: lost, zReport, zPrinted, zEarlier }, happened)
    // ⚠ An automatic close's Z that got no answer (`zOwed.attemptedAt`) may have printed: whatever kept its close from
    // being recorded, the session is a person's from now on, as one whose Z printed is. Released plainly it was `open`,
    // owing nothing, and the next pass ran another Z.
    // Nobody was there to be told: the next person to press Close is (`closeInterruptedUntold`).
    const untold = auto ? { closeInterruptedUntold: true } : {}
    if (!zPrinted && zOwed?.attemptedAt) {
      // ⚠ Written only while this close still holds the session (`holdsIt`, with its claim's `autoCloseClaimedAt`), never
      // over whoever holds it now (#1349, fourth review): a hold that lapsed went to `reopenDeadClose` (a press or a pass),
      // which marks the session `zInDoubtAt` itself, and a person's close may hold it since.
      await release('failed', CLOSE_INTERRUPTED_ERROR, { zInDoubtAt: new Date(), fiscalDeviceId: device.id, ...untold })
    } else if (zPrinted) {
      // ⚠ The Z printed and the session is open again: its answer is kept on it, and it is marked so that no pass of
      // the automatic close runs another Z over it (`zInDoubtAt`). Whoever holds it now gets the answer too, unless
      // it is closed: the device's word is kept nowhere else. This is the one write a close makes on a session it no
      // longer holds, a person's close in progress included: the Z's answer and the marks (`zInDoubtAt`,
      // `fiscalDeviceId`, `closeInterruptedUntold` for an automatic close).
      // Its mark (`closeNotRecorded.zPrinted`) on the FIRST failure too (#1349, ninth review): POS Sessions says LGR printed
      // this session's Z, the most important case of all.
      const kept = {
        zInDoubtAt: new Date(), fiscalDeviceId: device.id, ...untold,
        ...(fiscalClosedAt ? { fiscalClosedAt } : {}), ...(zReportNumber ? { zReportNumber } : {}), ...(zReport ? { zReport } : {}),
        closeNotRecorded: { at: new Date(), error: Z_NOT_RECORDED, zPrinted: true },
      }
      await release('failed', Z_NOT_RECORDED, kept)
      await POSSession.updateOne({ _id: id, orgId, status: { $ne: 'closed' } }, { $set: kept }).exec()
    } else if (zEarlier) {
      // ⚠ An earlier close's Z of LGR's printed and was not recorded either; this close (without a fiscal report, as that
      // one asked) could not be recorded now (#1349, eighth review). Its words stay those of the Z that printed, never
      // "LGR printed no Z": the day is closed on the device, and the session is a person's to close without one.
      await release('failed', Z_NOT_RECORDED, {
        closeNotRecorded: { at: new Date(), error: Z_NOT_RECORDED, zPrinted: true },
        zInDoubtAt: new Date(), ...untold,
      })
    } else if (auto) {
      // Nothing printed for it (its Z owed with no attempt, or none to run): the next pass tries again, a wait. The
      // `zNotRun` of a person's refusal the pass took over is kept (`release()`), and the next pass closes it.
      await release()
    } else {
      // ⚠ A person's close (without a fiscal report, the gate off, no device: LGR printed no Z): a failure of its own,
      // never a wait, on any session (#1349, seventh review). Put back with no mark it was the pass's (`autoClosable`),
      // which could run a Z over the one printed by hand. `zInDoubtAt` where there is a device: its Z may be on it by
      // hand; with none, nothing can print, and only `closeNotRecorded` marks it. Its words say how to close again.
      // With the printer gate off (`zOnDevice`) the cashier closes it again themselves (#1266): no "(a manager can)".
      const error = zOnDevice ? CLOSE_NOT_RECORDED_Z_ON_DEVICE_ERROR : b.closeWithoutFiscal ? CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR : CLOSE_NOT_RECORDED_ERROR
      await release('failed', error, {
        closeNotRecorded: { at: new Date(), error, ...(zOnDevice ? { zOnDevice: true } : {}), ...(b.closeWithoutFiscal ? { withoutFiscal: true } : {}) },
        ...(device ? { zInDoubtAt: new Date() } : {}),
      })
    }
    // Only a Z LGR printed says the fiscal day was closed, and one the session carries always does (#1349, seventh and
    // eighth reviews). Each says how to close again.
    // #1349 (twelfth review): a close of a session whose day LGR's Z closed, with the printer gate off: its cashier closes
    // it again the same way, no manager needed; on LGR's Z of another device too (`elsewhere`, thirteenth review).
    const said = zPrinted || zEarlier
      ? closedByLgrsZ ? CLOSE_NOT_RECORDED.zPrintedGateOff : elsewhere ? CLOSE_NOT_RECORDED.zPrintedElsewhereGateOff : CLOSE_NOT_RECORDED.zPrinted
      : zOwed?.attemptedAt
        ? CLOSE_NOT_RECORDED.zInDoubt
        : !auto && zOnDevice ? CLOSE_NOT_RECORDED.zOnDevice
          : !auto && b.closeWithoutFiscal ? CLOSE_NOT_RECORDED.withoutFiscal : CLOSE_NOT_RECORDED.nothingPrinted
    return status(500, { ...said })
  }

  const correlationId = generateCorrelationId()
  createAuditEntry({
    orgId, ...who, action: auto ? 'auto_close' : 'close',
    module: 'pos', entityType: 'pos_session', entityId: id, entityName: session.sessionNumber,
    correlationId,
  })
  if (fiscalStatus === 'closed') {
    createAuditEntry({
      orgId, ...who, action: 'z_report',
      module: 'pos', entityType: 'pos_session', entityId: id,
      entityName: zReportNumber || session.sessionNumber,
      correlationId,
    })
  }
  if (fiscalStatus === 'owed') {
    createAuditEntry({
      orgId, ...who, action: 'z_owed',
      module: 'pos', entityType: 'pos_session', entityId: id, entityName: session.sessionNumber,
      correlationId,
    })
  }

  // Emit for cross-module batch movement + journal entry creation (unchanged: async,
  // fire-and-forget — a JE failure must not un-close a fiscally closed day).
  eventBus.emit('pos.session.closed', { sessionId: id, orgId, ...(auto ? {} : { userId: user.id }) })

  // The session's own figures, printed after the Z-report: a device's Z counts only its fiscal
  // receipts, so a till printing text receipts closed on a report of zeros. Kept on the
  // session for a reprint; a print that fails is recorded and never undoes the close.
  const report = buildSessionReport(updated, await loadPosRows({ orgId, sessionId: id, withReceipts: true }), { closing: breakdown, zReportNumber })
  // #1266: nothing holds it; kept for a reprint. FR-9.11: nor when its Z is owed, which prints alone when it comes.
  // #1349 (eleventh review): nor on a session whose day LGR's earlier Z closed, as a close without a fiscal report.
  const printsReport = !!device && !b.closeWithoutFiscal && !zOnDevice && !closedByLgrsZ && fiscalStatus !== 'owed'
  const reportError = printsReport ? await printSessionReport(orgId, device.id, report, user.operatorCode) : undefined
  const printed = printsReport && !reportError
  await POSSession.updateOne(
    { _id: id, orgId },
    { $set: { report, ...(printed ? { reportPrintedAt: new Date() } : {}), ...(reportError ? { reportError } : {}) } },
  ).exec()
  // FR-9.12 (#1349, fifth review): an owed Z that printed between the commit and this write gave its number to no report
  // (`reportHasZ` found none): read now, it is given here. One that prints after this write gives it itself.
  if (fiscalStatus === 'owed') {
    const now: any = await POSSession.findOne({ _id: id, orgId }, { zReportNumber: 1 }).lean().exec()
    if (now?.zReportNumber) await reportHasZ(id, String(now.zReportNumber))
  }

  return {
    session: updated, fiscalStatus, zReportNumber, report, ...(reportError ? { reportError, ...(reportErrorCode(reportError) ? { reportErrorCode: reportErrorCode(reportError), reportErrorRef: reportErrorRef(reportError) } : {}) } : {}), ...(zOnDevice ? { zOnDevice: true } : {}),
    // #1349 (eleventh review): the fiscal day was closed by LGR's Z No. …, printed by an earlier close: the dialog says so.
    // Thirteenth review: LGR's Z of another device, both devices named (`elsewhere`).
    ...(closedByLgrsZ ? { lgrsZ: lgrsZOf(lgrsZ) } : elsewhere ? { lgrsZ: elsewhere } : {}),
    // #1646: this close printed the Z of its own device alone; another one its session printed on is named.
    ...(await otherDevicesOfClosed(orgId, updated, device)),
  }
}
