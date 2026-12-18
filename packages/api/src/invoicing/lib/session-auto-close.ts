/**
 * FR-9.11 (#1349): a till session somebody forgot closes by itself, at the org's time.
 *
 * People close their own sessions and print their own Z, as before. This is the fallback for a session still open
 * once the org's time (`settings.cashRegister.autoClose`, a time of the org's own day, `settings.timezone`) has
 * passed: one opened before that moment. A session opened after it is somebody working, and is left for the next.
 *
 *  - **The time is a window** (`AUTO_CLOSE_WINDOW_MS`, 6 hours after the closing moment): outside it nothing is
 *    closed, so an org that turns the close on at 14:00 closes nothing until its time that night, and a session that
 *    could not close in the window closes at the next night's time.
 *  - **Never over a Z that may have printed** (`zInDoubtAt`, and the mark of a close interrupted before it existed):
 *    such a session is a person's to close, once they have looked at the device.
 *  - **On the org's home only** (`homeScope`): the close is a write.
 *  - **Every pod looks** (`every-pod`), and the close's own claim (`open` → `closing_control`, with its lease) is the
 *    lock, so two processes never both close a session. A device another pod holds is that pod's to close on, where
 *    its turn is; one nobody holds is closed by whichever claims first.
 *  - **Never under a sale.** A device whose turn is taken (a sale, a storno, a report printing), one whose bridge has
 *    only just dropped, a session with a document nobody finished (the close's own refusal), or a Z that does not get
 *    the device's turn within `AUTO_CLOSE_TURN_WAIT_MS`: the session stays open, and the next pass tries again.
 *  - **Never over a failed close that does not say its Z never ran.** An open session with `fiscalStatus: 'failed'` is
 *    left alone unless its `zNotRun` names the very error it carries (a clear refusal this release recorded): a failure
 *    an older release left (a timeout, a bridge that dropped, a Z that printed and was not recorded) is a person's.
 *  - A session being closed (`closing_control`) is not touched: a live close is somebody's, and a person's dead one goes
 *    back to `open` only when a person presses (`reopenDeadClose`). The automatic close's own dead close (its process
 *    died in the Z) is put back by the pass, past the same lease, marked `zInDoubtAt`: a person's from then on, and the
 *    first one to press Close is told (`closeInterruptedUntold`). Left `closing_control`, it kept a master's update gate
 *    shut until somebody pressed.
 *  - **The close is the person's** (`session-close.ts#closeSession`), with `auto`: nobody counted, the system is the
 *    actor, and a Z the device does not run is owed on it (`owed-z.ts`).
 */
import { FiscalDevice, Org, POSSession, User } from 'db/models'
import { homeScope } from 'db/home/home'
import { logger } from 'services/logger'
import { POD_ID, livePresence } from 'services/biz/fiscal-presence.service'
import { BULGARIAN_TIME_ZONE, knownTimeZone, localDayOf, localInstant } from 'services/biz/local-day'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { deviceTurnTaken } from 'fiscal/device-turn'
import { fiscalSelf } from 'fiscal/fiscal-route'
import { CLOSE_INTERRUPTED_ERROR, awayTooRecently, closeIsDead, closeSession, reopenDeadClose } from './session-close.js'

export { RECENTLY_LOST_MS } from './session-close.js'

/** The time an org that turned the close on without choosing one closes at: before the update window opens at 22:00. */
export const AUTO_CLOSE_DEFAULT_TIME = '21:00'

/** How long the automatic close waits for the device's turn: a sale in it, and the next pass tries again. */
export const AUTO_CLOSE_TURN_WAIT_MS = 5_000

/** How long after the closing moment the automatic close acts (the coordinator's ruling on #1349): then not until the next night's. */
export const AUTO_CLOSE_WINDOW_MS = 6 * 3600_000

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

/** The org's time as a moment: the latest one, today's or yesterday's, that is not after `now`, in `timeZone`. */
export function lastCloseMoment(now: Date, time: string | undefined, timeZone: string): Date {
  const [, h, m] = TIME.exec(time ?? '') ?? TIME.exec(AUTO_CLOSE_DEFAULT_TIME)!
  const today = localDayOf(now, timeZone)
  const at = localInstant(today, Number(h), Number(m), 0, 0, timeZone)
  if (at.getTime() <= now.getTime()) return at
  const [y, mo, d] = today.split('-').map(Number)
  const yesterday = new Date(Date.UTC(y, mo - 1, d - 1)).toISOString().slice(0, 10)
  return localInstant(yesterday, Number(h), Number(m), 0, 0, timeZone)
}

/**
 * The closing moment the automatic close acts on at `now`: the latest one, while `now` is less than
 * `AUTO_CLOSE_WINDOW_MS` after it, else null (nothing to do until the next one).
 */
export function closeMomentInWindow(now: Date, time: string | undefined, timeZone: string): Date | null {
  const moment = lastCloseMoment(now, time, timeZone)
  return now.getTime() - moment.getTime() < AUTO_CLOSE_WINDOW_MS ? moment : null
}

export type AutoCloseOutcome =
  | { sessionId: string; closed: true; fiscalStatus: string }
  | { sessionId: string; closed: false; reason: string }

/** Why a session's device keeps it open this pass, or null when the close may go ahead here. */
async function deviceWait(orgId: string, warehouseId: string): Promise<string | null> {
  const devices = await FiscalDevice.find({ orgId, warehouseId, isActive: true }, { _id: 1, deviceNumber: 1 }).lean().exec()
  for (const d of devices) {
    if (deviceTurnTaken(String(d._id))) return 'device_busy'
  }
  if (devices.some(d => isDeviceConnected(String(d._id)))) return null
  // Held by another process: its turn is there, and so is its close.
  for (const d of devices) {
    const row: any = await livePresence({ orgId, deviceNumber: String(d.deviceNumber) })
    if (row && row.podId !== POD_ID && !(fiscalSelf() && row.podAddr === fiscalSelf())) return 'held_elsewhere'
  }
  // Nothing holds it: owed, unless its bridge only just dropped or this process only just started (the close asks again).
  for (const d of devices) {
    const wait = awayTooRecently(String(d._id))
    if (wait) return wait
  }
  return null
}

/** One session, closed by itself if nothing keeps it open this pass. */
export async function autoCloseSession(orgId: string, session: any): Promise<AutoCloseOutcome> {
  const sessionId = String(session._id)
  const wait = await deviceWait(orgId, String(session.warehouseId))
  if (wait) return { sessionId, closed: false, reason: wait }

  // The bookings and the documents the close finishes carry the session's cashier; the trail says the system closed it.
  const cashier: any = await User.findOne({ _id: session.cashierId, orgId }, { operatorCode: 1, firstName: 1, lastName: 1 }).lean().exec()
  const user = { id: String(session.cashierId), operatorCode: cashier?.operatorCode, firstName: cashier?.firstName, lastName: cashier?.lastName }
  const refused = (code: number, body: any) => ({ refused: code, body })
  const answer = await closeSession({
    orgId, id: sessionId, session, user, body: {}, isManager: false, status: refused,
    auto: { waitMs: AUTO_CLOSE_TURN_WAIT_MS },
  })
  if (answer?.refused) {
    return { sessionId, closed: false, reason: String(answer.body?.code ?? answer.body?.message ?? answer.refused) }
  }
  return { sessionId, closed: true, fiscalStatus: answer.fiscalStatus }
}

/**
 * One pass: every org homed here that turned the close on, and in each the sessions still open that were opened before
 * its latest closing moment. One org's or one session's failure stops nothing else.
 */
export async function autoCloseTick(now = new Date()): Promise<{ orgs: number; outcomes: AutoCloseOutcome[] }> {
  const orgs: any[] = await Org.find(
    { 'settings.cashRegister.autoClose.enabled': true, ...(await homeScope('_id')) },
    { 'settings.cashRegister.autoClose': 1, 'settings.timezone': 1 },
  ).lean().exec()
  const outcomes: AutoCloseOutcome[] = []
  for (const org of orgs) {
    const orgId = String(org._id)
    try {
      // FR-9.11: the automatic close's own close that died in its Z goes back, a person's, at any hour: a session left
      // `closing_control` keeps a master's update gate shut.
      const dying: any[] = await POSSession.find({ orgId: org._id, status: 'closing_control', autoCloseClaimedAt: { $exists: true } }).lean().exec()
      for (const s of dying) {
        if (closeIsDead(s) && await reopenDeadClose(orgId, s, null)) {
          logger.warn({ orgId, sessionId: String(s._id) }, 'The automatic close of a till session died in its Z: put back for a person, its Z may have printed')
        }
      }
      const zone = knownTimeZone(org.settings?.timezone) ?? BULGARIAN_TIME_ZONE
      const moment = closeMomentInWindow(now, org.settings?.cashRegister?.autoClose?.time, zone)
      if (!moment) continue
      const open: any[] = await POSSession.find({
        orgId: org._id, status: 'open', openedAt: { $lt: moment },
        // A Z of its close may have printed: a person's to close, never this (FR-9.11). The second is the mark a close
        // interrupted before `zInDoubtAt` existed left.
        zInDoubtAt: { $exists: false }, fiscalError: { $ne: CLOSE_INTERRUPTED_ERROR },
        // A failed close is a person's unless this release marked its Z as never run, for the very error it left.
        $or: [{ fiscalStatus: { $ne: 'failed' } }, { 'zNotRun.error': { $type: 'string' }, $expr: { $eq: ['$zNotRun.error', '$fiscalError'] } }],
      }).lean().exec()
      for (const session of open) {
        try {
          const outcome = await autoCloseSession(orgId, session)
          outcomes.push(outcome)
          if (outcome.closed) logger.info({ orgId, sessionId: outcome.sessionId, fiscalStatus: outcome.fiscalStatus }, 'Till session closed by itself (FR-9.11)')
          else logger.info({ orgId, sessionId: outcome.sessionId, reason: outcome.reason }, 'Till session left open this pass: the next one tries again')
        } catch (e: any) {
          outcomes.push({ sessionId: String(session._id), closed: false, reason: 'error' })
          logger.error({ orgId, sessionId: String(session._id), err: e?.message }, 'Automatic close of a till session failed')
        }
      }
    } catch (e: any) {
      logger.error({ orgId, err: e?.message }, 'Automatic close pass failed for org')
    }
  }
  return { orgs: orgs.length, outcomes }
}
