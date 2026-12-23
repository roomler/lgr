/**
 * FR-23 §2.5: a refund on a credit note with no receipt behind it that a storno can cite, said of its own case. The
 * door (`counter-refund.ts`) asks `whyNoCitation` (`payment-receipt.service.ts`) and throws `noReceiptToStorno`;
 * the screens say it in the org's language (`ui-shared/cash-register/receipt-refusal.ts`).
 *
 * #1247: with no receipt in LGR at all, it says what the invoice says of its money, and names it. One message used
 * to name every cause at once, "imported" among them, and a note in cash on an invoice paid by bank read as "an
 * imported invoice takes no credit note".
 */
import { SETTLED_ON_ISSUE } from '../cash-settlement.service.js'
import { RegisterRefusal } from './register.service.js'

/** The invoice a refusal names: its id, and the number a person knows it by. */
export interface NamedInvoice { id: string; number: string }

/** The invoice behind a note, as a refusal reads it: what was paid on it, how much at the counter, and where it came from. */
export interface InvoiceMoney extends NamedInvoice {
  paid: number
  /** What its payments in cash or by card took: the money a receipt was printed for, by LGR or by another system. */
  atCounter: number
  /** Written by an import, or paid by a till day an import wrote: the other system printed its receipt. */
  imported: boolean
  /** It was issued for a till sale LGR printed no receipt for, and knows it (#1566). */
  saleWithoutReceipt?: true
}

/** The fields of an invoice `invoiceMoney` reads, and what a receipt brought for it stands on (`foreign-receipt.ts`, #1248). */
export const INVOICE_MONEY_FIELDS = {
  'cashSaleRef.cashSaleId': 1, invoiceNumber: 1, amountPaid: 1, payments: 1, statusHistory: 1,
  orgId: 1, type: 1, direction: 1, status: 1, currency: 1, lines: 1, total: 1, issueDate: 1, 'register.foreignReceipt': 1, 'register.refundClaims': 1,
} as const

const AT_COUNTER = Object.keys(SETTLED_ON_ISSUE)

/** `imported` is the caller's to say: `isImportedDocument`, or the till day the invoice was issued for. */
export function invoiceMoney(invoice: any, imported: boolean): InvoiceMoney {
  const atCounter = (invoice.payments ?? [])
    .filter((p: any) => AT_COUNTER.includes(String(p.method)))
    .reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0)
  return {
    id: String(invoice._id),
    number: String(invoice.invoiceNumber ?? ''),
    paid: Number(invoice.amountPaid) || 0,
    atCounter: Math.round(atCounter * 100) / 100,
    imported,
  }
}

/**
 * Why nothing behind a refund can be cited, each in its own words. The bank is the way out of all of them, and
 * a number off the slip where one can still be brought.
 *  - `no_number`: a fiscal receipt that stands printed and has no number from the device, so a storno has
 *    nothing to cite and a person can bring it.
 *  - `other_kind`: a receipt no storno from here can reverse: text on a fiscal device or the reverse, on
 *    delivery, one nothing proves printed, or one with no number or device on record.
 *
 * With no receipt in LGR at all, what the invoice says of its money (`whyNoReceipt`):
 *  - `unpaid`: nothing paid on the invoice: nothing goes back, and the note lowers what is owed on it.
 *  - `bank`: paid, never in cash or by card at the counter (by bank, on delivery): the money goes back by bank.
 *  - `imported`: imported, and paid at the counter in the system it came from, which printed its receipt.
 *  - `sale_no_receipt`: issued for a till sale with no receipt in LGR: it failed, or the sale was rung up where nothing prints.
 *  - `none`: paid at the counter before LGR printed its receipts.
 *  - `no_invoice`: the note names no invoice in this org (older data, or one since gone).
 */
export type NoCitation =
  | { reason: 'unpaid' | 'bank' | 'imported' | 'sale_no_receipt' | 'none'; invoice: NamedInvoice }
  | { reason: 'none' | 'no_invoice' }
  | { reason: 'no_number'; receipt: any }
  | { reason: 'other_kind' }

/** With no receipt in LGR at all: what the invoice behind the note says of its money. */
export function whyNoReceipt(money: InvoiceMoney | null): NoCitation {
  if (!money) return { reason: 'no_invoice' }
  const invoice = { id: money.id, number: money.number }
  if (money.paid <= 0) return { reason: 'unpaid', invoice }
  if (money.atCounter <= 0) return { reason: 'bank', invoice }
  if (money.imported) return { reason: 'imported', invoice }
  return { reason: money.saleWithoutReceipt ? 'sale_no_receipt' : 'none', invoice }
}

/** What the refusal says, in the API's words. */
function noCitationMessage(why: NoCitation): string {
  switch (why.reason) {
    case 'no_number':
      return `Receipt ${why.receipt.invoiceNumber} has no number from the device on record, and a storno cites that number. Bring it off the slip on the receipt's page, or refund it by bank.`
    case 'other_kind':
      return 'This credit note\'s invoice has a receipt, but not one a storno from here can reverse: a text receipt on a fiscal device or the reverse, one on delivery, one nothing proves printed, or one with no number or device on record. Refund it by bank.'
    case 'unpaid':
      return `Invoice ${why.invoice.number} has no payment recorded, so this credit note has nothing to give back in cash or by card: it lowers what is owed on the invoice. Make the payment method bank transfer.`
    case 'bank':
      return `Invoice ${why.invoice.number} was not paid in cash or by card at the counter, so this credit note's money does not go back there either: it goes back by bank. Make the payment method bank transfer.`
    case 'imported':
      return `Invoice ${why.invoice.number} was imported from another system and paid there in cash or by card: that system printed its receipt, and LGR has none of it to storno. Refund it by bank.`
    case 'sale_no_receipt':
      return `The sale invoice ${why.invoice.number} was issued for has no receipt in LGR, so there is nothing to storno at the counter. Refund it by bank.`
    case 'no_invoice':
      return 'This credit note has no invoice in LGR to refund against, so there is no receipt to storno. Refund it by bank.'
    default:
      return 'This credit note\'s invoice was paid in cash or by card before LGR printed its receipts, so LGR has no receipt of it to storno. Refund it by bank.'
  }
}

/** A refund with no receipt behind it that a storno can cite: §2.5, the owner's decision. */
export const noReceiptToStorno = (why: NoCitation = { reason: 'none' }) => new RegisterRefusal(409, {
  code: 'no_receipt_to_storno',
  reason: why.reason,
  ...(why.reason === 'no_number' ? { receipt: { id: String(why.receipt._id), number: why.receipt.invoiceNumber } } : {}),
  ...('invoice' in why ? { invoice: why.invoice } : {}),
  message: noCitationMessage(why),
})
