/**
 * #1349 (eighth to tenth reviews): what a close says when the device refused its Z with a receipt open on it (a Tremol's
 * 34h, 36h, 37h), moved out of `session-close.ts` whole. Nothing here prints or writes: it reads what may make the
 * receipt one of LGR's (this process's view of the device, and the documents on it in doubt) and picks the words.
 */
import { Invoice } from 'db/models'
import { receiptLeftOpen } from 'fiscal/receipt-left'

/**
 * #1349 (eighth to tenth reviews): a Tremol refused the Z with a receipt open on it (34h, 36h, 37h). The Z holds the
 * device's turn (`zReportOwingFloat`), which proves only that THIS process has no command of LGR's out now: a sale of
 * LGR's cut by a dropped bridge, a pod that restarted or a holder that moved pods leaves its receipt open on a Tremol
 * (its driver has no `cancelFiscalReceipt`; `abandonReceipt` falls back to a close), its sale `unknown` with its money
 * counted. So nothing says whose the receipt is, and nobody is told to cancel it: a Z without a sale the session has.
 *  - `DEVICE_RECEIPT_OPEN_IN_DOUBT` when this process saw a receipt left open there (`receiptLeftOpen`), or a document
 *    printed on that device is not proven (any session, `documentsOn`): it may be that one, settled where documents in
 *    doubt are (Cash Register Sales) before the session closes. The documents are named; named or not, the words say
 *    what to do when Cash Register Sales shows nothing in doubt. One only waiting for its turn is named apart (`waiting`).
 *  - `DEVICE_RECEIPT_OPEN` otherwise, and always for 36h ("Opened non-fiscal receipt"), which is never a sale: a
 *    manager finishes the receipt on the device, then closes again.
 * LGR never cancels a Tremol receipt by itself (nothing on a physical Tremol proves what that does). "A sale is
 * printing" stays for LGR's own turn in flight (`device_busy`) and an Eltrade's own receipt, which only its driver knows.
 */
export const DEVICE_RECEIPT_OPEN = {
  code: 'device_receipt_open',
  message: 'The fiscal device has a receipt open, so the Z-report did not run. A manager finishes that receipt on the device, then closes the session again.',
} as const
export const DEVICE_RECEIPT_OPEN_IN_DOUBT = {
  code: 'device_receipt_open_in_doubt',
  message: 'The fiscal device has a receipt open, so the Z-report did not run. It may be a sale of LGR\'s still in doubt: settle the sales in doubt under Cash Register Sales, then close the session again. If Cash Register Sales shows nothing in doubt, a manager finishes the receipt on the device, then closes the session again.',
} as const

/** A Tremol's STE1 "Opened non-fiscal receipt" (36h): a text receipt open, never a sale (#1349, tenth review). */
const TREMOL_NON_FISCAL_OPEN = 0x36

/** Whether a Z's refusal is a Tremol's answer that a receipt is open on it (`DEVICE_RECEIPT_OPEN`). */
export function receiptOpenOnDevice(e: unknown): boolean {
  const err = e as { name?: string; kind?: string } | null | undefined
  return err?.name === 'TremolRefusedError' && err.kind === 'busy'
}

/** Whether the receipt a Tremol says is open is a non-fiscal one (36h): no sale of LGR's can be it. */
function nonFiscalOpen(e: unknown): boolean {
  const status = (e as { status?: unknown } | null | undefined)?.status
  return Array.isArray(status) && status[0] === TREMOL_NON_FISCAL_OPEN
}

/** A document named at a Z refused with a receipt open: in doubt, or only waiting for its turn on the device. */
interface Named { id: string; number: string }

/**
 * The documents printed on a device in this org that nothing proves (any session, #1349 tenth review): every receipt
 * type (a sale, a storno, a payment's receipt or storno) whose fiscal print is `pending`, whatever its lease (a request
 * still running elsewhere, or one that died), or `unknown`. Any of them may have left the open receipt. A text receipt
 * (`mode: 'text'`) prints no fiscal receipt and is not one. Read for what a Z refused with a receipt open says
 * (`DEVICE_RECEIPT_OPEN_IN_DOUBT`); a read that fails names none.
 * ⚠ #1349 (eleventh review): one still `pending` whose lease is live and that sent nothing to the device yet (no
 * `fiscal.attemptedAt`: it is only queued for the device's turn, which the Z holds) cannot be the open receipt: it is
 * `waiting`, named as waiting to print, never as in doubt (nothing under Cash Register Sales settles it).
 */
async function documentsOn(orgId: string, deviceNumber: string | undefined, now = Date.now()): Promise<{ inDoubt: Named[]; waiting: Named[] }> {
  if (!deviceNumber) return { inDoubt: [], waiting: [] }
  try {
    const docs: any[] = await Invoice.find(
      {
        orgId, 'register.fiscalDeviceNumber': deviceNumber, status: { $ne: 'voided' },
        'register.fiscal.state': { $in: ['pending', 'unknown'] }, 'register.fiscal.mode': { $ne: 'text' },
      },
      { invoiceNumber: 1, leaseUntil: 1, 'register.fiscal.state': 1, 'register.fiscal.attemptedAt': 1 },
    ).sort({ _id: 1 }).limit(20).lean().exec()
    const named = (d: any): Named => ({ id: String(d._id), number: String(d.invoiceNumber ?? d._id) })
    const queued = (d: any) => d.register?.fiscal?.state === 'pending' && !d.register.fiscal.attemptedAt
      && !!d.leaseUntil && new Date(d.leaseUntil).getTime() > now
    return { inDoubt: docs.filter(d => !queued(d)).map(named), waiting: docs.filter(queued).map(named) }
  } catch {
    return { inDoubt: [], waiting: [] }
  }
}

/** What a manager does when nothing turns out to be in doubt: the same words, named or not (#1349, eleventh review). */
const NOTHING_IN_DOUBT = 'If Cash Register Sales shows nothing in doubt, a manager finishes the receipt on the device, then closes the session again.'

/**
 * The answer to a Z refused with a receipt open on `device` (`refusal`, the driver's error): `DEVICE_RECEIPT_OPEN` for a
 * non-fiscal receipt (36h); `DEVICE_RECEIPT_OPEN_IN_DOUBT`, naming the documents in doubt (`receipts`) when there are
 * any, when this process saw a receipt left open there or a document on it is in doubt; `DEVICE_RECEIPT_OPEN`
 * otherwise. Named or not, the in-doubt words end with what a manager does when nothing is in doubt. The documents only
 * waiting for the device's turn are named apart (`waiting`), under either code. Never "not LGR's", never "cancel".
 */
export async function receiptOpenAnswer(orgId: string, device: { id: unknown; deviceNumber?: string }, refusal?: unknown): Promise<{ code: string; message: string; receipts?: Named[]; waiting?: Named[] }> {
  if (nonFiscalOpen(refusal)) return { ...DEVICE_RECEIPT_OPEN }
  const { inDoubt, waiting } = await documentsOn(orgId, device.deviceNumber)
  const queued = waiting.length
    ? { waiting, said: ` Waiting to print on the device, not in doubt: ${waiting.map(d => d.number).join(', ')}.` }
    : null
  if (!receiptLeftOpen(String(device.id)) && !inDoubt.length) {
    return queued ? { ...DEVICE_RECEIPT_OPEN, waiting, message: DEVICE_RECEIPT_OPEN.message + queued.said } : { ...DEVICE_RECEIPT_OPEN }
  }
  const numbers = inDoubt.map(d => d.number).join(', ')
  const message = numbers
    ? `The fiscal device has a receipt open, so the Z-report did not run. It may be a sale of LGR's still in doubt (${numbers}): settle it under Cash Register Sales, then close the session again. ${NOTHING_IN_DOUBT}`
    : DEVICE_RECEIPT_OPEN_IN_DOUBT.message
  return {
    ...DEVICE_RECEIPT_OPEN_IN_DOUBT,
    receipts: inDoubt,
    ...(queued ? { waiting } : {}),
    message: message + (queued?.said ?? ''),
  }
}
