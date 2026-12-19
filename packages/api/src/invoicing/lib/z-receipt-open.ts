/**
 * #1349 (eighth and ninth reviews): what a close says when the device refused its Z with a receipt open on it (a Tremol's
 * 34h, 36h, 37h), moved out of `session-close.ts` whole. Nothing here prints or writes: it reads what may make the
 * receipt one of LGR's (this process's view of the device, and the documents on it in doubt) and picks the words.
 */
import { Invoice } from 'db/models'
import { PAYMENT_RECEIPT, PAYMENT_STORNO } from 'services/biz/cash-register/pos-union'
import { saleInDoubtFilter } from 'services/biz/cash-register/in-doubt'
import { receiptLeftOpen } from 'fiscal/receipt-left'

/**
 * #1349 (eighth and ninth reviews): a Tremol refused the Z with a receipt open on it (34h, 36h, 37h). The Z holds the
 * device's turn (`zReportOwingFloat`), which proves only that THIS process has no command of LGR's out now: a sale of
 * LGR's cut by a dropped bridge, a pod that restarted or a holder that moved pods leaves its receipt open on a Tremol
 * (its driver has no `cancelFiscalReceipt`; `abandonReceipt` falls back to a close), its sale `unknown` with its money
 * counted. So nothing says whose the receipt is, and nobody is told to cancel it: a Z without a sale the session has.
 *  - `DEVICE_RECEIPT_OPEN_IN_DOUBT` when this process saw a receipt left open there (`receiptLeftOpen`), or a sale or a
 *    storno printed on that device is in doubt (any session, `documentsInDoubtOn`): it may be that one, settled where
 *    sales in doubt are (Cash Register Sales) before the session closes. The documents are named.
 *  - `DEVICE_RECEIPT_OPEN` otherwise: a manager finishes the receipt on the device, then closes again.
 * LGR never cancels a Tremol receipt by itself (nothing on a physical Tremol proves what that does). "A sale is
 * printing" stays for LGR's own turn in flight (`device_busy`) and an Eltrade's own receipt, which only its driver knows.
 */
export const DEVICE_RECEIPT_OPEN = {
  code: 'device_receipt_open',
  message: 'The fiscal device has a receipt open, so the Z-report did not run. A manager finishes that receipt on the device, then closes the session again.',
} as const
export const DEVICE_RECEIPT_OPEN_IN_DOUBT = {
  code: 'device_receipt_open_in_doubt',
  message: 'The fiscal device has a receipt open, so the Z-report did not run. It may be a sale of LGR\'s still in doubt: settle the sales in doubt under Cash Register Sales, then close the session again.',
} as const

/** Whether a Z's refusal is a Tremol's answer that a receipt is open on it (`DEVICE_RECEIPT_OPEN`). */
export function receiptOpenOnDevice(e: unknown): boolean {
  const err = e as { name?: string; kind?: string } | null | undefined
  return err?.name === 'TremolRefusedError' && err.kind === 'busy'
}

/**
 * The documents printed on a device that nothing proves (any session): a till sale in doubt (`saleInDoubtFilter`), a
 * storno or a payment's receipt or storno held `unknown` (`holdInDoubt`). Each is settled at the settle door (Cash
 * Register Sales). Read for what a Z refused with a receipt open says (`DEVICE_RECEIPT_OPEN_IN_DOUBT`); a read that
 * fails names none.
 */
async function documentsInDoubtOn(orgId: string, deviceNumber: string | undefined): Promise<Array<{ id: string; number: string }>> {
  if (!deviceNumber) return []
  try {
    const docs: any[] = await Invoice.find(
      {
        orgId, 'register.fiscalDeviceNumber': deviceNumber, status: { $ne: 'voided' },
        $or: [saleInDoubtFilter(), { type: { $in: ['cash_storno', PAYMENT_STORNO, PAYMENT_RECEIPT] }, 'register.fiscal.state': 'unknown' }],
      },
      { invoiceNumber: 1 },
    ).sort({ _id: 1 }).limit(20).lean().exec()
    return docs.map(d => ({ id: String(d._id), number: String(d.invoiceNumber ?? d._id) }))
  } catch {
    return []
  }
}

/**
 * The answer to a Z refused with a receipt open on `device`: `DEVICE_RECEIPT_OPEN_IN_DOUBT`, naming the documents in
 * doubt (`receipts`) when there are any, when this process saw a receipt left open there or a document on it is in doubt;
 * `DEVICE_RECEIPT_OPEN` otherwise. Never "not LGR's", never "cancel".
 */
export async function receiptOpenAnswer(orgId: string, device: { id: unknown; deviceNumber?: string }): Promise<{ code: string; message: string; receipts?: Array<{ id: string; number: string }> }> {
  const inDoubt = await documentsInDoubtOn(orgId, device.deviceNumber)
  if (!receiptLeftOpen(String(device.id)) && !inDoubt.length) return { ...DEVICE_RECEIPT_OPEN }
  const numbers = inDoubt.map(d => d.number).join(', ')
  return {
    ...DEVICE_RECEIPT_OPEN_IN_DOUBT,
    receipts: inDoubt,
    ...(numbers ? { message: `The fiscal device has a receipt open, so the Z-report did not run. It may be a sale of LGR's still in doubt (${numbers}): settle it under Cash Register Sales, then close the session again.` } : {}),
  }
}
