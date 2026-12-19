/**
 * #1349 (seventh to eleventh reviews): what a till session's close says when it could not be recorded, by what happened
 * on the device, and LGR's Z a session carries (an earlier close's, which printed and was not recorded). Moved whole out
 * of `session-close.ts`, which is at its size limit (FR-32.26); that file re-exports them. Nothing here writes; one read,
 * the name of the device LGR's Z printed on (`lgrsZDevice`).
 */
import { FiscalDevice } from 'db/models'

/** What a session whose Z printed and whose close could not be recorded says: it is open again, and its day closed. */
export const Z_NOT_RECORDED = 'The Z-report printed, but the close could not be recorded. Close the session without a fiscal report.'

/**
 * FR-9.11 (#1349, seventh and eighth reviews): what a session says whose person's close printed no Z of LGR's and could
 * not be recorded. Its `fiscalStatus: 'failed'` with no `zNotRun`, and its `closeNotRecorded`, are marks the automatic
 * close skips (`autoClosable`): the Z may be on the device by hand. Each says how to close again: with no device, the
 * same way (`CLOSE_NOT_RECORDED_ERROR`); without a fiscal report, or with the Z on the device by hand (the printer gate
 * off), without a fiscal report (`CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR`, or `…_Z_ON_DEVICE_ERROR` with the gate off, whose
 * cashier closes it again: no manager): a close as usual could print a Z over it.
 * A session that carries a Z of LGR's says that instead (`Z_NOT_RECORDED`). Fixed sentences: what the database threw
 * goes to the log only.
 */
export const CLOSE_NOT_RECORDED_ERROR = 'The close could not be recorded, and LGR printed no Z-report for it. The session is open again: close it again the same way.'
export const CLOSE_NOT_RECORDED_WITHOUT_FISCAL_ERROR = 'The close could not be recorded, and LGR printed no Z-report for it. The session is open again: close it again without a fiscal report (a manager can).'
/** The same with the printer gate off: its cashier closes it again themselves (#1266), so no "(a manager can)" (#1349, ninth review). */
export const CLOSE_NOT_RECORDED_Z_ON_DEVICE_ERROR = 'The close could not be recorded, and LGR printed no Z-report for it. The session is open again: close it again without a fiscal report.'

/**
 * #1349 (seventh and eighth reviews): what a close that could not be recorded answers (500), by what happened on the
 * device, each saying how to close again. Only a Z LGR printed says the fiscal day was closed, and a Z of LGR's the
 * session already carries always does; the screens say each in the org's language by its code (`receiptRefusalKey`).
 */
export const CLOSE_NOT_RECORDED = {
  /**
   * LGR's Z printed, in this close or an earlier one: the day is closed on the device, the session open again (`Z_NOT_RECORDED`).
   * Only a manager closes without a fiscal report, so a cashier is told to ask one (#1349, tenth review).
   */
  zPrinted: {
    code: 'z_not_recorded',
    message: 'The fiscal day was closed on the device, but the session could not be updated. Close it again without a fiscal report: only a manager can, so a cashier asks a manager to.',
  },
  /**
   * The same, after a close of a session whose fiscal day LGR's Z closed, with the printer gate off and nothing holding
   * the device (`closedByLgrsZ`): its cashier closes it again, the same way (#1266), and no manager is needed (#1349,
   * twelfth review). A press closes it without a fiscal report by itself.
   */
  zPrintedGateOff: {
    code: 'z_not_recorded',
    gateOff: true,
    message: 'The fiscal day was closed on the device by LGR\'s Z-report, but the session could not be updated. Close it again: it closes without a fiscal report. Print no Z-report on the device.',
  },
  /**
   * The same on a session whose day LGR's Z closed on ANOTHER device, with the printer gate off and nothing holding this
   * one (#1349, thirteenth review): its cashier closes it again, a Retry (`gateOff`), and prints no Z on the device LGR's
   * printed on; this device's day, if it has sales of this session, is closed on it by hand.
   */
  zPrintedElsewhereGateOff: {
    code: 'z_not_recorded',
    gateOff: true,
    elsewhere: true,
    message: 'LGR\'s Z-report on another fiscal device closed this session\'s fiscal day, but the session could not be updated. Close it again. Print no Z-report on the device LGR\'s Z-report printed on; if this device has sales of this session, close its day on it by hand.',
  },
  /** An automatic close's Z got no answer and may have printed: the session is a person's (`zInDoubtAt`). */
  zInDoubt: {
    code: 'z_in_doubt_not_recorded',
    message: 'The Z-report got no answer and may have printed, and the close could not be recorded. The session is open again. Check the device. If the Z-report printed, close without a fiscal report (a manager can). If it did not, close it again as usual, with a fiscal report.',
  },
  /**
   * A close without a fiscal report, or with the Z on the device by hand (the printer gate off): LGR printed no Z, and the
   * device may hold one. The session is open again, unless the close had lost its hold on it meanwhile.
   */
  withoutFiscal: {
    code: 'close_not_recorded_without_fiscal',
    message: 'The close could not be recorded, and LGR printed no Z-report for it. Look at the session: if it is open, close it again without a fiscal report (a manager can).',
  },
  /** The same with the printer gate off (`zOnDevice`): the cashier closes it again themselves (#1266), no manager needed. */
  zOnDevice: {
    code: 'close_not_recorded_without_fiscal',
    zOnDevice: true,
    message: 'The close could not be recorded, and LGR printed no Z-report for it. Look at the session: if it is open, close it again without a fiscal report.',
  },
  /**
   * LGR printed no Z for it, and closed no fiscal day (no device, or an automatic close that owes its Z). The session is
   * open again, unless the close had lost its hold on it meanwhile (another close holds it now).
   */
  nothingPrinted: {
    code: 'close_not_recorded',
    message: 'The close could not be recorded, and LGR printed no Z-report for it. Look at the session: if it is open, close it again the same way.',
  },
} as const

/**
 * #1349 (eleventh review): what a close answers when it could not read the session afresh once it had claimed it, before
 * any Z. Nothing was printed and the session is put back as it was: never left `closing_control`, to be reopened as a
 * close whose Z may have printed. Said in the org's language by its code (`receiptRefusalKey`).
 */
export const SESSION_UNREAD = {
  code: 'close_session_unread',
  message: 'The session could not be read before its Z-report: nothing was printed, and the session is open again. Close it again in a moment.',
} as const

/**
 * #1349 (nineteenth review): what the cashier opening a session is told when their last session's close died before its Z
 * was sent (`reopenDeadClose` `'not_sent'`, #454): nothing printed, that session is open again, and the terminal loads it.
 * Said in the org's language by its code (`receiptRefusalKey`), never "You already have an open session" in English.
 */
export const SESSION_PUT_BACK = {
  code: 'session_put_back',
  message: 'Your last session\'s close stopped before its Z-report was sent: nothing was printed, and that session is open again. It is shown now: continue in it, or close it.',
} as const

/**
 * #1349 (fourteenth review): the same, once the turn's opener went to the device for a Z it owed for an earlier session
 * (it printed, or may have, and its record or this close's read after it failed): never "nothing was printed". This
 * session's Z was not run, and the session is open again, as it was: nothing of it is in doubt, the device is not at
 * fault. Said in the org's language by its code (`receiptRefusalKey`).
 */
export const CLOSE_NOT_RUN_OWED_Z = {
  code: 'close_not_run_owed_z',
  message: 'This session\'s Z-report was not run, and the session is open again. A Z-report the device owed for an earlier session may have printed: keep that slip for that session. Close this one again in a moment.',
} as const

// What a close answers when its device did not run the Z, or it lost its hold: moved whole out of `session-close.ts`
// (its size limit, FR-32.26; #1349, thirteenth review).

/**
 * A close whose hold on the session went before its Z (its lease lapsed while it waited for the device's turn, and
 * another press put the session back, or took it): nothing of its Z was sent, and somebody else has the session now.
 * Said in the org's language by its code (`receiptRefusalKey`), never "already being closed" over an open session.
 */
export const CLOSE_TAKEN_OVER = {
  code: 'close_taken_over',
  message: 'This close waited for the fiscal device for too long, and another close of the session took over meanwhile. Nothing was printed for this one. Look at the session: if it is still open, close it again.',
} as const

/**
 * #1349 (fifteenth review): the same, once the turn's opener printed a Z the device owed for an earlier session before
 * this close lost its hold: that slip is the earlier session's. Its own code, said by `owedZ` (`receiptRefusalKey`).
 */
export const CLOSE_TAKEN_OVER_AFTER_OWED_Z = {
  code: 'close_taken_over',
  owedZ: true,
  message: 'This close waited for the fiscal device for too long, and another close of the session took over meanwhile. Nothing was printed for this one. A Z-report the device owed for an earlier session printed first: keep that slip for that session. Look at the session: if it is still open, close it again.',
} as const

/**
 * FR-9.11 (#1349, fourth review): what an automatic close answers when the device answered and refused its Z (locked, not
 * fiscalized, a refusal that is neither "busy" nor one with a paper or printer state). As a person's close: the session
 * stays open, marked for a person (`autoCloseLeft`), and the till keeps selling. Only a device that is not online owes
 * its Z (the owner's ruling).
 */
export const DEVICE_REFUSED_Z = {
  code: 'device_refused',
  message: 'The fiscal device refused the Z-report: the session stays open, for a person to close once the device is put right.',
} as const

/**
 * FR-9.11 (#1349, fifth review): what an automatic close answers when its Z never ran and the device did not refuse it
 * either: the driver cannot run it (`unsupported`), refused the command before sending it (`bad_input`), or an older
 * driver's plain error says it never ran (a Tremol NAK: the frame was not taken). Left for a person as a refusal is.
 */
export const Z_NOT_RUN = {
  code: 'z_not_run',
  message: 'The Z-report was not run on the fiscal device (the driver could not run it, or the command was not taken): the session stays open, for a person to close.',
} as const

/** Whether a session carries a Z of LGR's, printed by an earlier close whose record failed (`Z_NOT_RECORDED`). */
export const carriesLgrsZ = (s: any): boolean => !!(s?.zReportNumber || s?.zReport || s?.fiscalClosedAt)
/**
 * #1349 (twelfth review): whether the session carries LGR's Z printed on THIS device: one it says printed on another
 * device closed that device's day, not this one's. A session that names no device is taken at its word (an older
 * release's). The one test of the device page's Z (`sessionsUnderZ`), the close (`closedByLgrsZ`) and its preview.
 */
export const lgrsZOn = (s: any, deviceId: unknown): boolean =>
  !!deviceId && carriesLgrsZ(s) && (!s.fiscalDeviceId || String(s.fiscalDeviceId) === String(deviceId))
/**
 * #1349 (eleventh review): what a screen says of LGR's Z a session carries: its number when the device gave one (a Tremol
 * gives none), so the words read "the fiscal day was closed by LGR's Z No. …".
 */
export function lgrsZOf(s: any): { zReportNumber?: string } {
  const n = s?.zReportNumber || s?.zReport?.closure
  return n && n !== 'unknown' ? { zReportNumber: String(n) } : {}
}
/** The same as a filter, for a write that asks it of the session as it stands (`reopenDeadClose`). */
export const CARRIES_LGRS_Z = { $or: [{ zReportNumber: { $nin: [null, ''] } }, { zReport: { $ne: null } }, { fiscalClosedAt: { $ne: null } }] }

/** A device as the words of a screen name it. */
export interface DeviceName { name: string; deviceNumber?: string }
export const deviceName = (d: { name?: unknown; deviceNumber?: unknown }): DeviceName =>
  ({ name: String(d.name ?? ''), ...(d.deviceNumber ? { deviceNumber: String(d.deviceNumber) } : {}) })
/**
 * #1349 (thirteenth review): LGR's Z a session carries, printed on another device than the close's (`printedOn`), and,
 * for a gate-off close, the device its own day is closed on by hand (`byHandOn`). The screens name both; a cashier whose
 * press would be refused is told to ask a manager (`askManager`).
 */
export interface LgrsZElsewhere { zReportNumber?: string; printedOn: DeviceName; byHandOn?: DeviceName; askManager?: true }
/** The device LGR's Z a session carries printed on (its `fiscalDeviceId`), by name; one gone since, by its id. */
export async function lgrsZDevice(orgId: string, s: { fiscalDeviceId?: unknown }): Promise<DeviceName> {
  const d = await FiscalDevice.findOne({ _id: s.fiscalDeviceId, orgId }, { name: 1, deviceNumber: 1 }).lean<{ name?: string; deviceNumber?: string }>().exec()
  return d ? deviceName(d) : { name: String(s.fiscalDeviceId) }
}
