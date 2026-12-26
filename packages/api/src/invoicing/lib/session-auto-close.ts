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
 *  - **A Z is owed only on a device that is not online** (the owner's ruling): one that answers and refuses the Z
 *    (locked, not fiscalized) leaves the session open, a person's, marked `autoCloseLeft` (`device_refused`) for POS
 *    Sessions, and the till keeps selling (#1349, fourth review); so does a Z that never ran on an online device the
 *    device did not refuse (`z_not_run`: `bad_input`, `unsupported`, a Tremol NAK; fifth review).
 *  - **On two devices** (#1646, the owner's ruling of 2026-12-25): the one its sales were made on, when the other holds only
 *    stornos of it; that one Z prints, and POS Sessions marks that the other device owes one. Anything else is a person's,
 *    marked `autoCloseLeft` (`device_ambiguous`), and each pass looks again (`auto-close-device.ts`).
 *  - A session being closed (`closing_control`) is not touched: a live close is somebody's, and a person's dead one goes
 *    back to `open` only when a person presses (`reopenDeadClose`). The automatic close's own dead close (its process
 *    died in the Z) is put back by the pass, past the same lease, marked `zInDoubtAt`: a person's from then on, and the
 *    first one to press Close is told (`closeInterruptedUntold`). Left `closing_control`, it kept a master's update gate
 *    shut until somebody pressed. A dead close that never sent its Z (`closeZUnsent`, eighteenth review) goes back
 *    plainly instead, and the pass may take it again.
 *  - **The close is the person's** (`session-close.ts#closeSession`), with `auto`: nobody counted, the system is the
 *    actor, and a Z the device does not run is owed on it (`owed-z.ts`).
 */
import { Org, POSSession, User } from 'db/models'
import { homeScope } from 'db/home/home'
import { logger } from 'services/logger'
import { leaveTheRest } from 'services/scheduler/run-signal'
import { BULGARIAN_TIME_ZONE, knownTimeZone, localDayOf, localInstant } from 'services/biz/local-day'
import { deviceTurnTaken } from 'fiscal/device-turn'
import { documentOfTheHub } from 'fiscal/hub-read'
import { createAuditEntry, systemActor } from 'services/biz/audit-log.service'
import { DEVICE_AMBIGUOUS, autoCloseDevice, markLeftForItsDevice, unmarkLeftForItsDevice } from './auto-close-device.js'
import { AUTO_CLOSE_ACTOR, autoClosable, awayTooRecently, closeIsDead, closeSession, deviceHeldNow, reopenDeadClose } from './session-close.js'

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

/** Why the session's device keeps it open this pass, or null when the close may go ahead here. */
async function deviceWait(orgId: string, device: { id: string; deviceNumber?: string }): Promise<string | null> {
  if (deviceTurnTaken(device.id)) return 'device_busy'
  // Held by another process: its turn is there, and so is its close. (The close asks again right before it owes a Z.)
  const held = await deviceHeldNow(orgId, device)
  if (held === 'held_here') return null
  if (held) return held
  // Nothing holds it: owed, unless its bridge only just dropped or this process only just started (the close asks again).
  return awayTooRecently(device.id)
}

/** The session's device is not one: a person's to close, said in POS Sessions and once on the trail (#1646). */
async function leftForItsDevice(orgId: string, session: any): Promise<AutoCloseOutcome> {
  const sessionId = String(session._id)
  if (await markLeftForItsDevice(orgId, sessionId, autoClosable())) {
    createAuditEntry({
      orgId, actor: systemActor(AUTO_CLOSE_ACTOR), action: 'auto_close_left',
      module: 'pos', entityType: 'pos_session', entityId: sessionId, entityName: session.sessionNumber,
    })
  }
  return { sessionId, closed: false, reason: DEVICE_AMBIGUOUS.code }
}

/** One session, closed by itself if nothing keeps it open this pass. */
export async function autoCloseSession(orgId: string, session: any): Promise<AutoCloseOutcome> {
  const sessionId = String(session._id)
  // The device its documents printed on; not one device, a person's (the close asks again once it holds the session).
  const which = await autoCloseDevice(orgId, session)
  if ('ambiguous' in which) return leftForItsDevice(orgId, session)
  if (session.autoCloseLeft?.reason === DEVICE_AMBIGUOUS.code) await unmarkLeftForItsDevice(orgId, sessionId)
  const wait = which.device ? await deviceWait(orgId, which.device) : null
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
    if (answer.body?.code === DEVICE_AMBIGUOUS.code) return leftForItsDevice(orgId, session)
    return { sessionId, closed: false, reason: String(answer.body?.code ?? answer.body?.message ?? answer.refused) }
  }
  return { sessionId, closed: true, fiscalStatus: answer.fiscalStatus }
}

/**
 * FR-9.11: the automatic close's own close that died in its Z goes back, a person's, at any hour, and in every org homed
 * here, whether it has the close on or not (#1349, third review): an org that turned the setting off while its close was
 * in the Z kept a session `closing_control`, which keeps a master's update gate shut, until somebody pressed.
 */
async function reopenDyingCloses(): Promise<void> {
  try {
    const dying: any[] = await POSSession.find({ status: 'closing_control', autoCloseClaimedAt: { $exists: true }, ...(await homeScope()) }).lean().exec()
    for (const s of dying) {
      const orgId = String(s.orgId)
      try {
        // #1349 (eighteenth review): one that never sent its Z goes back plainly, and this pass may take it again.
        if (closeIsDead(s) && await reopenDeadClose(orgId, s, null) === 'in_doubt') {
          logger.warn({ orgId, sessionId: String(s._id) }, 'The automatic close of a till session died in its Z: put back for a person, its Z may have printed')
        }
      } catch (e: any) {
        logger.error({ orgId, sessionId: String(s._id), err: e?.message }, 'Could not put back an automatic close that died')
      }
    }
  } catch (e: any) {
    logger.error({ err: e?.message }, 'The look for automatic closes that died failed')
  }
}

/**
 * One pass: every org homed here that turned the close on, and in each the sessions still open that were opened before
 * its latest closing moment. One org's or one session's failure stops nothing else.
 */
export async function autoCloseTick(now = new Date()): Promise<{ orgs: number; outcomes: AutoCloseOutcome[] }> {
  await reopenDyingCloses()
  const orgs: any[] = await Org.find(
    { 'settings.cashRegister.autoClose.enabled': true, ...(await homeScope('_id')) },
    { 'settings.cashRegister.autoClose': 1, 'settings.timezone': 1 },
  ).lean().exec()
  const outcomes: AutoCloseOutcome[] = []
  for (const org of orgs) {
    const orgId = String(org._id)
    try {
      const zone = knownTimeZone(org.settings?.timezone) ?? BULGARIAN_TIME_ZONE
      const moment = closeMomentInWindow(now, org.settings?.cashRegister?.autoClose?.time, zone)
      if (!moment) continue
      // What the close may take (`autoClosable`): its claim carries the same filter, as this read is stale by its turn.
      const open: any[] = await POSSession.find({ orgId: org._id, status: 'open', openedAt: { $lt: moment }, ...autoClosable() }).lean().exec()
      for (const session of open) {
        // #1283: paused for a handover: no further close, and no Z of one, begins. Those left are closed after it.
        if (leaveTheRest()) return { orgs: orgs.length, outcomes }
        try {
          const outcome = await documentOfTheHub(() => autoCloseSession(orgId, session))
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
