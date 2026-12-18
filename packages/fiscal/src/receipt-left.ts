/**
 * #1286, "The server knows which till sells": whether the last document on a device may have left a receipt open
 * there, by what its driver's commands said in the process that holds it. No command is sent for it: it is read off
 * the commands a document sends anyway (`getPrinter`'s counted view, `fiscal-device.service.ts`), and off the reads
 * that already happen (the failure path's `isReceiptOpen`, `register.service.ts#readDevice`).
 *
 * - A receipt is **open** from its open's answer until its close's.
 * - Any command of a document that did not answer (failed, aborted, its link cut, its answer lost) leaves it
 *   **unknown**: the receipt may be open.
 * - A later document that ended cleanly (its close, a storno's or a service receipt's answer, a clearing of leftovers),
 *   or a read that says no receipt is open, makes it **closed**. A read that says one is open makes it open.
 * - A command the driver refused before sending (`printStage: 'refused'`) or that never got the device's turn
 *   (`device_busy`) touched nothing and changes nothing.
 *
 * ⚠ Not covered: a process that ended in the middle of a document (it starts knowing nothing; the page that lost its
 * answer holds its till by its own word, `answerLost`), and a device whose holder moved to another process since (the
 * new holder knows only from its own commands on).
 */

export type ReceiptLeft = 'open' | 'unknown' | 'closed'

/** Commands that open a receipt. */
const OPENS = new Set(['openFiscalReceipt', 'openNonFiscalReceipt'])
/** Commands inside an open receipt. */
const WITHIN = new Set(['printSaleLine', 'printSubtotal', 'printFiscalText', 'printPayment', 'printNonFiscalText', 'cancelFiscalReceipt'])
/** Commands whose answer means nothing is left open: a close, a whole document of its own, a clearing. */
const ENDS = new Set(['closeFiscalReceipt', 'closeNonFiscalReceipt', 'clearLeftovers', 'printStornoReceipt', 'moveServiceCash'])

const left = new Map<string, ReceiptLeft>()

/**
 * What a command's outcome says of a receipt left open (exported for the tests). `ok`: it answered, with `result`.
 * ⚠ A cancel's answer is no proof either way (`eltrade.ts#cancelFiscalReceipt` says what happened to ITS document):
 * after a failure the receipt stays unknown until a read or a later document says otherwise.
 */
export function receiptAfter(prev: ReceiptLeft, method: string, ok: boolean, result?: unknown, error?: any): ReceiptLeft {
  if (method === 'isReceiptOpen') return ok && typeof result === 'boolean' ? (result ? 'open' : 'closed') : prev
  if (!OPENS.has(method) && !WITHIN.has(method) && !ENDS.has(method)) return prev
  if (!ok) return error?.printStage === 'refused' || error?.code === 'device_busy' ? prev : 'unknown'
  if (OPENS.has(method)) return 'open'
  if (ENDS.has(method)) return 'closed'
  return prev
}

/** Record a command's outcome on its device. */
export function noteReceiptCommand(deviceId: string, method: string, ok: boolean, result?: unknown, error?: unknown): void {
  const prev = left.get(deviceId) ?? 'closed'
  const next = receiptAfter(prev, method, ok, result, error)
  if (next === 'closed') left.delete(deviceId)
  else left.set(deviceId, next)
}

/**
 * A command's result, watched: its outcome recorded once it settles. The result itself is returned as it is, so the
 * caller sees what it always saw.
 */
export function watchReceipt<T>(deviceId: string, method: string, result: T): T {
  if (result instanceof Promise) {
    result.then(
      value => noteReceiptCommand(deviceId, method, true, value),
      error => noteReceiptCommand(deviceId, method, false, undefined, error),
    )
  }
  return result
}

/** Whether a receipt may be open on the device by what this process saw of it: open, or unknown. */
export function receiptLeftOpen(deviceId: string): boolean {
  return left.has(deviceId)
}

/** What this process saw (tests, and logs). */
export function receiptLeft(deviceId: string): ReceiptLeft {
  return left.get(deviceId) ?? 'closed'
}
