/**
 * #1617: a run whose process stood still past its lease, and that wakes in the middle of a print. Nothing more is sent by it
 * (`fiscal/device-turn.ts#assertNotStoodStill`); what it left on the device is judged here, by what is still known.
 *
 * ⚠ The device may be another process's by now, and what is open on it another document's. So a receipt is voided only where
 * nobody but this process has had the device since the print began (`RegisterPrinter.afterStandingStill`), and by a driver
 * that can void: one that cannot would close it, which makes it real. Everything else is left to a person, who is told.
 */
import { logger } from '../../logger/logger.js'
import type { RegisterPrinter } from './printer.js'
import { verdictAfterStandingStill, verdictOfFailedPrint, type FailedPrint, type PrintVerdict } from './print-verdict.js'

/** `look`: what a person is told besides. `maybe`: the number a receipt of it would have, by a counter that others may have moved. */
export interface Judged extends FailedPrint { verdict: PrintVerdict; late: boolean; look?: string; maybe?: string }

/** Best effort: what is still open there is read after it, and the next document clears it or is refused. */
const notLeft = (begun: any) => (e: any): undefined => {
  logger.warn({ documentId: String(begun._id), error: e?.message }, 'A receipt or a slip could not be got off the fiscal device')
}

const LOOK = 'What it had sent may still be open on the fiscal device: look at it, and void it there if it is.'

/**
 * What a print that threw left on the device, `begun` as `beginPrint` wrote it. In the document's turn the receipt is got off it
 * and the rest read, and after a stall only as far as it is known whose it is.
 */
export async function judgeLeft(printer: RegisterPrinter, begun: any, before: number | undefined, stage: FailedPrint['stage'], read: () => Promise<{ now?: number; open?: boolean }>): Promise<Judged> {
  const late = !!printer.stoodStill?.()
  const judge = async (alone: boolean): Promise<Judged> => {
    const abandoned = alone && !(late && !printer.voids) ? await printer.abandonReceipt().catch(notLeft(begun)) : undefined
    const left = { stage, before, ...await read(), abandoned }
    const verdict = alone ? verdictOfFailedPrint(left) : verdictAfterStandingStill(left, !!printer.voids)
    const next = late && left.now !== undefined && left.now === (before ?? NaN) + 1
    return { ...left, verdict, late, ...(next ? { maybe: String(left.now).padStart(7, '0') } : {}), ...(late && left.open !== false && abandoned !== 'voided' ? { look: LOOK } : {}) }
  }
  return late && printer.afterStandingStill ? printer.afterStandingStill(new Date(begun.register.fiscal.attemptedAt), judge) : judge(true)
}

/** The same of a slip, which has no legal weight: closed where it is this run's, and otherwise left to the next document. */
export async function leaveText(printer: RegisterPrinter, begun: any): Promise<void> {
  const close = async (alone: boolean) => { if (alone) await printer.abandonText() }
  const left = printer.stoodStill?.() && printer.afterStandingStill
    ? printer.afterStandingStill(new Date(begun.register.fiscal.attemptedAt), close)
    : close(true)
  await left.catch(notLeft(begun))
}
