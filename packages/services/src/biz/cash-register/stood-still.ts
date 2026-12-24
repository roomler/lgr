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

/** The counter moved by one receipt, and by no more. */
const isNext = (now: number | undefined, before: number | undefined): now is number => now !== undefined && now === (before ?? NaN) + 1
const asNumber = (n: number) => String(n).padStart(7, '0')

/** Best effort: what is still open there is read after it, and the next document clears it or is refused. */
const notLeft = (begun: any) => (e: any): undefined => {
  logger.warn({ documentId: String(begun._id), error: e?.message }, 'A receipt or a slip could not be got off the fiscal device')
}

/** ⚠ Only where the device was this process's all along is what is open there this document's. */
const lookAt = (alone: boolean) => alone
  ? 'What it had sent may still be open on the fiscal device: look at it, and void it there if it is.'
  : 'What it had sent may still be open on the fiscal device, and another till may have used the device since. If a receipt is open there, look first whose it is, and void it only if it is this one.'

/**
 * What a print that threw left on the device, `begun` as `beginPrint` wrote it. In the document's turn the receipt is got off it
 * and the rest read, and after a stall only as far as it is known whose it is.
 */
export async function judgeLeft(printer: RegisterPrinter, begun: any, before: number | undefined, stage: FailedPrint['stage'], read: () => Promise<{ now?: number; open?: boolean }>): Promise<Judged> {
  const late = !!await printer.stoodStill?.()
  const judge = async (alone: boolean): Promise<Judged> => {
    const abandoned = alone && !(late && !printer.voids) ? await printer.abandonReceipt().catch(notLeft(begun)) : undefined
    const left = { stage, before, ...await read(), abandoned }
    const verdict = alone ? verdictOfFailedPrint(left) : verdictAfterStandingStill(left, !!printer.voids)
    return { ...left, verdict, late, ...(late && isNext(left.now, before) ? { maybe: asNumber(left.now) } : {}), ...(late && left.open !== false && abandoned !== 'voided' ? { look: lookAt(alone) } : {}) }
  }
  return late && printer.afterStandingStill ? printer.afterStandingStill(new Date(begun.register.fiscal.attemptedAt), judge) : judge(true)
}

/** The same of a slip, which has no legal weight: closed where it is this run's, and otherwise left to the next document. */
export async function leaveText(printer: RegisterPrinter, begun: any): Promise<void> {
  const close = async (alone: boolean) => { if (alone) await printer.abandonText() }
  const left = await printer.stoodStill?.() && printer.afterStandingStill
    ? printer.afterStandingStill(new Date(begun.register.fiscal.attemptedAt), close)
    : close(true)
  await left.catch(notLeft(begun))
}

const notRead = (begun: any) => (e: any): undefined => {
  logger.warn({ documentId: String(begun._id), error: e?.message }, 'The number of a receipt that printed could not be read')
}
const NO_NUMBER = 'The receipt printed, but LGR stood still before it had read its number, so the number is not on record. Look at the slip.'

/**
 * The number of a receipt whose every command was answered. One that stood still between its end and that read has none: it is
 * read now where nobody else has had the device since, and otherwise the document says that it is missing (`look`), for the
 * last number there may be another till's. ⚠ And only the next one after the counter it began at: a slip or a report a person
 * printed on the device itself moves it too.
 */
export async function numberLeft(printer: RegisterPrinter, begun: any, before: number | undefined, read: string): Promise<[number?: string, look?: string]> {
  if (read && read !== 'unknown') return [read]
  if (!(await printer.stoodStill?.()) || !printer.afterStandingStill) return []
  const now = await printer.afterStandingStill(new Date(begun.register.fiscal.attemptedAt), async alone => (alone ? printer.lastReceiptNumber().catch(notRead(begun)) : undefined))
  return isNext(now, before) ? [asNumber(now)] : [undefined, NO_NUMBER]
}
