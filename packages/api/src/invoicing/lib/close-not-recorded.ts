/**
 * #1349 (seventh to eleventh reviews): what a till session's close says when it could not be recorded, by what happened
 * on the device, and LGR's Z a session carries (an earlier close's, which printed and was not recorded). Moved whole out
 * of `session-close.ts`, which is at its size limit (FR-32.26); that file re-exports them. Nothing here reads or writes.
 */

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
