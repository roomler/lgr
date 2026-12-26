/**
 * FR-09 (#18): a till session's report, printed as a text receipt on its device after the close's Z, or again from POS
 * Sessions. Moved whole from `session-close.ts` (#1349, seventeenth review: that file is at its size limit, FR-32.26).
 */
import { logger } from 'services/logger'
import { Org } from 'db/models'
import { isDeviceConnected, getPrinter } from 'fiscal/fiscal-device.service'
import { deviceTurn } from 'fiscal/device-turn'
import { errorRef, isDatabaseError } from '../../lib/server-error.js'
import { formatSessionReport, reportUnreadable, type SessionReport } from 'services/biz/cash-register/session-report'
import { OwedZOpenerError, isHomeElsewhere, notTheDevices } from './owed-z.js'

/**
 * Print a session's report as a text receipt on its warehouse's device, in the org's language
 * and on its clock. Answers why it could not, rather than throwing: a report that did not print
 * never undoes the close it reports on.
 */
export async function printSessionReport(
  orgId: string, deviceId: string, report: SessionReport, operatorCode?: string,
  opts: { zOwed?: (refusal: Record<string, unknown>) => void; reprint?: boolean } = {},
): Promise<string | undefined> {
  let printer: any
  let opened = false
  try {
    if (!isDeviceConnected(deviceId)) return 'The fiscal printer is not connected'
    printer = getPrinter(deviceId)
    if (!printer?.openNonFiscalReceipt || !printer?.printNonFiscalText || !printer?.closeNonFiscalReceipt) {
      return 'This fiscal device cannot print a text receipt'
    }
    const org: any = await Org.findById(orgId, { 'settings.locale': 1, 'settings.timezone': 1 }).lean().exec()
    // One turn on the device: a service receipt moves its counter, like any document.
    await deviceTurn(deviceId, async () => {
      await printer.openNonFiscalReceipt(operatorCode || '1')
      opened = true
      for (const line of formatSessionReport(report, org?.settings?.locale || 'en', org?.settings?.timezone || 'Europe/Sofia')) {
        await printer.printNonFiscalText(line)
      }
      await printer.closeNonFiscalReceipt()
    })
    return undefined
  } catch (e: any) {
    // A failed line leaves the receipt open on the device, and every later sale would have to clear
    // it first. Closed here, best effort: the failure to report is the line's.
    if (opened) await printer.closeNonFiscalReceipt().catch(() => { /* best effort: the failure to report is the line's, above */ })
    // FR-9.12 (#1349): the device owes a session's Z, which went first in this turn and did not print. Nothing of the
    // report was sent: its caller says so by the code (`z_owed`), never as the English of a failed print.
    if (e?.zOwed && e.refusal) opts.zOwed?.({ ...e.refusal, message: e.message })
    // #1349 (seventeenth and eighteenth reviews): at a reprint, the home guard's refusal (an org moving) is said as itself
    // (409 `org_home_elsewhere`, `spa-fallback.ts`), never as data the server could not read; and what the turn's opener
    // threw that is not the database's (a `TypeError` of ours, a plain `Error`) is the server's, rethrown: a 500 with a
    // ref and no raw text. A close's report never throws past the close it reports on.
    if (opts.reprint && (isHomeElsewhere(e) || (e instanceof OwedZOpenerError && !isDatabaseError(e)))) throw e
    // #1349 (sixteenth and seventeenth reviews): the server's failure, not the device's: our sentence with the ref of its
    // log line, which a person can quote; the database's text to the log only.
    if (notTheDevices(e)) {
      const ref = errorRef()
      logger.error({ ref, orgId, deviceId, err: e }, 'Session report: the server failed')
      return reportUnreadable(ref)
    }
    return String(e?.message || 'The session report did not print').slice(0, 300)
  }
}
