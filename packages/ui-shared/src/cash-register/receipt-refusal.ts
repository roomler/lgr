/**
 * FR-23 — what the person at the counter reads when a payment's receipt is refused or does not
 * print. The server's own message is English and names no way out; these are the org's language.
 *
 * Imports nothing but the formats: the payment dialog, the issue flow and a unit test read it.
 */
import { formatDateTime } from '../format/format'

/** Fiscal devices keep Bulgarian time, and the slip prints it. */
export const SHOP_TIME_ZONE = 'Europe/Sofia'

/**
 * Why a credit note's refund has no receipt to storno, by the refusal's `reason`. `none` and a reason an older or newer
 * server sends that this does not know read as the general message.
 */
const NO_RECEIPT_KEYS: Record<string, string> = {
  no_number: 'cashRegister.receipt.noReceiptNumber',
  other_kind: 'cashRegister.receipt.noReceiptOfKind',
  unpaid: 'cashRegister.receipt.noReceiptUnpaid',
  bank: 'cashRegister.receipt.noReceiptByBank',
  imported: 'cashRegister.receipt.noReceiptImported',
  no_invoice: 'cashRegister.receipt.noReceiptNoInvoice',
  sale_no_receipt: 'cashRegister.receipt.noReceiptOfSale',
}

/**
 * #1247: the refusals whose way out is the bank, so a draft credit note in cash or by card is issued by bank
 * transfer in one press. Each says why nothing at the counter can give this money back.
 */
export function refundGoesByBank(data: { code?: string } | null | undefined): boolean {
  return data?.code === 'no_receipt_to_storno'
}

/**
 * #1248: the refusal whose other way out is at the counter after all: the invoice was imported, and the receipt the
 * system it came from printed for it is brought off the customer's slip (`BringReceiptDialog.vue`). A storno then cites
 * that receipt. The bank stays the other way (`refundGoesByBank`).
 */
export function bringsForeignReceipt(data: { code?: string; reason?: string } | null | undefined): boolean {
  return data?.code === 'no_receipt_to_storno' && data.reason === 'imported'
}

/** #1248: why the receipt a person brought for an imported invoice was refused, by the refusal's `reason`. */
const FOREIGN_RECEIPT_KEYS: Record<string, string> = {
  not_imported: 'cashRegister.foreignReceipt.refused.notImported',
  not_at_counter: 'cashRegister.foreignReceipt.refused.notAtCounter',
  unp: 'cashRegister.foreignReceipt.refused.unp',
  number: 'cashRegister.foreignReceipt.refused.number',
  date: 'cashRegister.foreignReceipt.refused.date',
  device: 'cashRegister.foreignReceipt.refused.device',
  taken: 'cashRegister.foreignReceipt.refused.taken',
}

/**
 * #1248: the message key of a refused `POST /invoices/:id/foreign-receipt`, or null when it is none of its own (the
 * server's text will do). Its parameters: `invoice` (the dialog's), `document` (the invoice that cites it already),
 * `device` (the device the УНП names).
 */
export function foreignReceiptRefusalKey(data: { code?: string; reason?: string } | null | undefined): string | null {
  if (data?.code === 'foreign_receipt_cited') return 'cashRegister.foreignReceipt.refused.cited'
  if (data?.code !== 'foreign_receipt_refused') return null
  return FOREIGN_RECEIPT_KEYS[String(data.reason)] ?? null
}

/** A УНП as Н-18 writes it, the server's `FOREIGN_UNP`: the device's 8 characters, the operator's 4 digits, the sale's 7. */
export const UNP_FORMAT = /^[A-Z]{2}\d{6}-\d{4}-\d{7}$/

/**
 * #1248: the УНП an imported invoice's notes carry („УНП: ED338085-1111-0082884"), upper-cased, or '' when they carry
 * none. Few do (7 of 916 of the shop's on 2026-12-15): the person then copies it off the slip.
 */
export function unpInNotes(notes: unknown): string {
  const m = /УНП\s*:?\s*([A-Za-z]{2}\d{6}-\d{4}-\d{7})\b/.exec(typeof notes === 'string' ? notes : '')
  return m ? m[1].toUpperCase() : ''
}

/** #1553: why the receipt of a sale nothing was sent of does not print now, when it is not the printer that is away or busy. */
const PRINT_NOT_NOW_KEYS: Record<string, string> = {
  sale_in_progress: 'cashRegister.receipt.saleInProgress',
  receipt_printing: 'cashRegister.receipt.printingNow',
  number_not_drawn: 'cashRegister.receipt.printNoNumber',
  seller_no_operator: 'cashRegister.receipt.printNoOperator',
  // #1566: `till_updating` with `waits`: the update is past its time, and only the till's word or an administrator ends it.
  till_update_waits: 'cashRegister.receipt.printTillWaits',
}

/**
 * FR-9.12 (#1349): the device owes the Z of a session that closed by itself, and it did not print, by the refusal's
 * `reason`: it refused (`failed`), it may have printed and a manager must say (`unknown`), it does not answer (`away`).
 */
const Z_OWED_KEYS: Record<string, string> = {
  failed: 'cashRegister.receipt.zOwedFailed',
  unknown: 'cashRegister.receipt.zOwedUnknown',
  away: 'cashRegister.receipt.zOwedAway',
}

/** #1583: why a sale does not take that its receipt was printed by hand, by the refusal's `why`. */
const NOT_BY_HAND_KEYS: Record<string, string> = {
  already: 'cashRegister.byHand.refused.already',
  printed: 'cashRegister.byHand.refused.printed',
  reversed: 'cashRegister.byHand.refused.reversed',
  at_work: 'cashRegister.byHand.refused.atWork',
  in_doubt: 'cashRegister.byHand.refused.inDoubt',
  no_fiscal_receipt: 'cashRegister.byHand.refused.noFiscalReceipt',
}

/** #1640: why a sale's storno does not print on the device that printed the sale, the only one it prints on, by the refusal's `why`. */
const STORNO_DEVICE_KEYS: Record<string, string> = {
  away: 'cashRegister.receipt.stornoDevice.away',
  held: 'cashRegister.receipt.stornoDevice.held',
  changing: 'cashRegister.receipt.stornoDevice.changing',
  inactive: 'cashRegister.receipt.stornoDevice.inactive',
  missing: 'cashRegister.receipt.stornoDevice.missing',
  moved: 'cashRegister.receipt.stornoDevice.moved',
}

/** A refusal's message key, or null when it is none of the receipt's and the server's text will do. */
export function receiptRefusalKey(data: { code?: string; noSession?: boolean; deviceConfigured?: boolean; atIssue?: boolean; document?: string; reason?: string; why?: string; waits?: boolean; note?: boolean; zOnDevice?: boolean; zOwed?: unknown; gateOff?: boolean; elsewhere?: boolean; owedZ?: boolean; receipts?: unknown[]; waiting?: unknown[]; deviceNumbers?: string[] } | null | undefined): string | null {
  switch (data?.code) {
    case 'fiscal_device_not_connected':
      if (data.noSession) return 'cashRegister.receipt.noSession'
      return data.deviceConfigured === false ? 'pos.printerRequired.notConfigured' : 'pos.printerRequired.notConnected'
    case 'payment_in_progress': return 'cashRegister.receipt.inProgress'
    case 'document_claimed': return 'cashRegister.receipt.documentClaimed'
    case 'document_changed': return 'cashRegister.receipt.documentChanged'
    case 'issue_in_progress': return 'cashRegister.receipt.issueInProgress'
    case 'fiscally_paid':
      if (data.document) return 'cashRegister.receipt.fiscallyPaidUnderNote'
      return data.note ? 'cashRegister.receipt.fiscallyPaidNote' : 'cashRegister.receipt.fiscallyPaid'
    case 'receipt_currency': return 'cashRegister.receipt.currency'
    case 'receipt_not_printable': return 'cashRegister.receipt.notPrintable'
    case 'document_not_issued': return 'cashRegister.receipt.notIssued'
    case 'no_receipt_owed': return 'cashRegister.receipt.noneOwed'
    case 'receipt_in_doubt': return 'cashRegister.receipt.inDoubtRefused'
    case 'storno_in_doubt': return 'cashRegister.receipt.stornoInDoubtRefused'
    case 'receipt_open_on_device': return 'cashRegister.receipt.openOnDevice'
    case 'receipt_device_away': return 'cashRegister.receipt.deviceAway'
    // #1608: "it did not print" of one LGR saw print, whose money alone is missing.
    case 'receipt_is_printed': return 'cashRegister.receipt.isPrinted'
    case 'receipt_printed_after_all': return 'cashRegister.receipt.printedAfterAll'
    case 'own_receipt_answered': return 'cashRegister.byHand.own.answered'
    case 'came_out_answered': return 'cashRegister.receipt.cameOutAnswered'
    case 'device_busy': return 'cashRegister.receipt.deviceBusy'
    case 'fiscal_holder_unreachable': return 'cashRegister.receipt.holderUnreachable'
    case 'fiscal_holder_moved': return 'cashRegister.receipt.holderMoved'
    case 'fiscal_device_changing': return 'cashRegister.receipt.deviceChanging'
    case 'storno_in_progress': return 'cashRegister.receipt.stornoInProgress'
    case 'sale_receipt_in_doubt': return 'cashRegister.receipt.saleInDoubtRefused'
    case 'sale_in_progress': return 'cashRegister.receipt.saleInProgress'
    // #1553: a sale whose receipt is still to be sent: its button again prints it, and sells nothing twice.
    // `waits`: its till's update is past its time, and an administrator can release the printer (#1566).
    case 'idempotency_in_progress':
      if (data.reason !== 'receipt_not_sent') return 'cashRegister.receipt.stillAtWork'
      // #1617: a sale that stands with a УНП, whose turn a Z the printer owes, or its session's close, went before.
      if (data.zOwed) return 'cashRegister.receipt.notSentZOwed'
      if (data.why === 'session_closing') return 'cashRegister.receipt.notSentClosing'
      return data.waits ? 'cashRegister.receipt.notSentTillWaits' : 'cashRegister.receipt.notSentYet'
    // Part B: the receipt of a sale nothing was sent of, printed later: by its `why`, and the printer's for any other.
    case 'receipt_not_now': return PRINT_NOT_NOW_KEYS[data.waits ? 'till_update_waits' : String(data.why)] ?? 'cashRegister.receipt.printNotNow'
    case 'sale_receipt_printing': return 'cashRegister.receipt.stornoWhilePrinting'
    case 'sale_never_sent': return 'cashRegister.receipt.neverSentRefused'
    case 'receipt_by_hand_not_answered': return 'cashRegister.receipt.printByHandNotAnswered' // #1712
    case 'by_hand_which_device': return 'cashRegister.byHand.refused.whichDevice' // #1742
    case 'by_hand_stands': return 'cashRegister.byHand.takeBack.refused'
    case 'receipt_not_waiting': return 'cashRegister.receipt.printNotWaiting'
    case 'receipt_session_closed': return 'cashRegister.receipt.printSessionClosed'
    case 'receipt_not_yours': return 'cashRegister.receipt.printNotYours'
    case 'session_closing': return 'cashRegister.receipt.sessionClosing'
    case 'session_closed': return 'cashRegister.receipt.sessionClosed'
    // FR-20.135: its till cancelled it, for its customer left and it had no answer.
    case 'sale_cancelled': return 'pos.kept.refusedCancelled'
    case 'receipt_not_by_hand': return NOT_BY_HAND_KEYS[String(data.why)] ?? null
    case 'receipt_moment_required': return 'cashRegister.byHand.refused.moment'
    case 'receipt_moment_before_sale': return 'cashRegister.byHand.refused.momentBeforeSale'
    case 'receipt_moment_in_future': return 'cashRegister.byHand.refused.momentInFuture'
    case 'seller_no_operator': return PRINT_NOT_NOW_KEYS.seller_no_operator
    case 'receipt_number_unchecked': return 'cashRegister.byHand.refused.unchecked'
    case 'sale_number_missing': return 'cashRegister.byHand.refused.stornoNeedsNumber'
    case 'receipt_number_required': return 'cashRegister.receipt.numberRequired'
    case 'receipt_number_taken': return 'cashRegister.receipt.numberTaken'
    case 'receipt_number_off_device': return 'cashRegister.receipt.numberOffDevice'
    case 'receipt_number_cited': return 'cashRegister.receipt.numberCited'
    // #1636: of a sale with no receipt known by a number it names the device its slip has to be of, and what to do with one of another.
    case 'receipt_number_reversed': return data.deviceNumbers?.length ? 'cashRegister.receipt.numberReversedDevice' : 'cashRegister.receipt.numberReversed'
    case 'delivery_receipt_owed': return 'cashRegister.receipt.deliveryOwed'
    case 'receipts_unfinished': return 'cashRegister.receipt.unfinished'
    case 'close_interrupted': return 'pos.close.interrupted'
    // FR-9.11: the automatic close closed it, or holds its close now (it may yet give way, and the session be open).
    case 'session_closed_automatically': return 'pos.close.closedAutomatically'
    case 'session_closing_automatically': return 'pos.close.closingAutomatically'
    // #1349 (fourth review): this close lost its hold on the session while it waited for the device: another took over.
    // #1349 (fifteenth review): `owedZ`: a Z the device owed for an earlier session printed first in this close's turn.
    case 'close_taken_over': return data.owedZ ? 'pos.close.takenOverOwedZ' : 'pos.close.takenOver'
    // #1349 (seventh review): a close that could not be recorded, by what happened on the device: only a Z LGR printed
    // says the fiscal day was closed.
    case 'close_not_recorded': return 'pos.close.notRecorded'
    // #1349 (ninth review): with the printer gate off its cashier closes it again themselves, no manager needed.
    case 'close_not_recorded_without_fiscal': return data.zOnDevice ? 'pos.close.notRecordedZOnDevice' : 'pos.close.notRecordedWithoutFiscal'
    // #1349 (twelfth review): with the printer gate off, a session whose day LGR's Z closed: its cashier closes it again.
    // #1349 (thirteenth review): LGR's Z on another device (`elsewhere`): never "print no Z" of this device's own day.
    case 'z_not_recorded': return data.gateOff ? data.elsewhere ? 'pos.close.zNotRecordedGateOffElsewhere' : 'pos.close.zNotRecordedGateOff' : 'pos.close.zNotRecorded'
    case 'z_in_doubt_not_recorded': return 'pos.close.zInDoubtNotRecorded'
    // #1349 (eleventh review): the close could not read the session afresh before its Z: nothing printed, open again.
    case 'close_session_unread': return 'pos.close.sessionUnread'
    // #1349 (nineteenth review): the cashier's open met their last session's close, dead before its Z was sent: open again.
    case 'session_put_back': return 'pos.close.putBack'
    // #1349 (fourteenth review): the same once an owed Z of an earlier session went to the device first: it may have
    // printed, so never "nothing was printed".
    case 'close_not_run_owed_z': return 'pos.close.notRunOwedZ'
    // #1349 (eighth and ninth reviews): a Tremol refused the Z with a receipt open on it. Maybe a sale of LGR's still in
    // doubt (named when the server found it), to settle first; otherwise a manager finishes it on the device.
    // #1349 (eleventh review): a document only waiting for the device's turn is named apart (`waiting`), never in doubt.
    case 'device_receipt_open': return data.waiting?.length ? 'pos.close.deviceReceiptOpenWaiting' : 'pos.close.deviceReceiptOpen'
    case 'device_receipt_open_in_doubt': {
      const key = data.receipts?.length ? 'pos.close.deviceReceiptOpenInDoubt' : 'pos.close.deviceReceiptOpenMaybeInDoubt'
      return data.waiting?.length ? `${key}Waiting` : key
    }
    case 'z_owed': return Z_OWED_KEYS[String(data.reason)] ?? Z_OWED_KEYS.failed
    // FR-9.12: the owed Z by hand (POS Sessions): it is owed no more, or an attempt may have printed and a manager says.
    case 'z_not_owed': return 'pos.sessions.zNotOwed'
    case 'z_owed_unknown': return 'pos.sessions.zOwedUnknownRefused'
    // FR-23 R2: a refund on a credit note. #1247: with no receipt in LGR, what the invoice says of its money.
    case 'no_receipt_to_storno':
      return NO_RECEIPT_KEYS[String(data.reason)] ?? 'cashRegister.receipt.noReceiptToStorno'
    // #1248: the receipt brought for an imported invoice was corrected while its storno was being prepared.
    case 'foreign_receipt_changed': return 'cashRegister.receipt.foreignReceiptChanged'
    case 'refund_exceeds_receipts': return data.atIssue ? 'cashRegister.receipt.refundExceedsAtIssue' : 'cashRegister.receipt.refundExceeds'
    case 'refund_exceeds_paid': return data.atIssue ? 'cashRegister.receipt.refundExceedsPaidAtIssue' : 'cashRegister.receipt.refundExceedsPaid'
    case 'receipt_on_other_device': return 'cashRegister.receipt.refundOtherDevice'
    case 'storno_device_away': return STORNO_DEVICE_KEYS[String(data.why)] ?? STORNO_DEVICE_KEYS.away
    case 'refund_requires_manager': return 'cashRegister.receipt.refundNeedsManager'
    case 'cash_sale_refunded': return 'cashRegister.receipt.saleRefunded'
    // FR-23 R3: a partial storno at the till.
    case 'storno_exceeds_left': return 'cashRegister.receipt.stornoExceedsLeft'
    case 'storno_exceeds_budget': return 'cashRegister.receipt.stornoExceedsBudget'
    case 'storno_refund_mismatch': return 'cashRegister.receipt.stornoRefundMismatch'
    case 'storno_refund_not_positive': return 'cashRegister.receipt.stornoRefundNotPositive'
    case 'storno_line_unknown': return 'cashRegister.receipt.stornoLineUnknown'
    case 'storno_quantity_invalid': return 'cashRegister.receipt.stornoQuantityInvalid'
    case 'storno_not_splittable': return 'cashRegister.receipt.stornoNotSplittable'
    // #1349 (sixteenth review): a session's report the server could not print (it could not read its data): its own
    // sentence, never a database's text. The device's own failure is said in its words, as before.
    case 'report_not_printed': return data.reason === 'unreadable' ? 'pos.sessionReport.unreadable' : null
    // #724: a line price the role may not type (FR-27 `sales-docs.manual-price`), on a document or at the till.
    case 'price_not_offered': return 'invoicing.priceNotOffered'
    case 'sale_quantity_invalid': return 'pos.quantityInvalid' // #1892
    default: return null
  }
}

/**
 * #1566: what a person is told of a sale that stands and whose receipt did not simply print, by its print state. ⚠ Only what
 * is known: of an `unknown` one never "not printed", and nothing of the device's own words, which say both. A slip has no
 * settle door, so nobody is sent to one.
 */
export function saleReceiptMessage(t: (key: string, params?: Record<string, unknown>) => string, fiscal: { state?: string; isFiscal?: boolean; code?: string } | null | undefined, reason: string | undefined): string {
  if (fiscal?.state === 'unknown') return t(fiscal.isFiscal === false ? 'pos.receiptUnknownSlip' : 'pos.receiptUnknown')
  if (fiscal?.state === 'failed' && fiscal.code === 'printer_away') return t('pos.receiptPrinterAway') // #1712
  return t(fiscal?.state === 'printed' ? 'pos.receiptPrintedCheck' : 'pos.receiptNotPrinted', { reason: reason ?? '' })
}

/** Whether the answer says the print failed, so that a second press is a retry worth offering. */
export function isFailedPrint(data: { code?: string } | null | undefined): boolean {
  return data?.code === 'fiscal_error'
}

/**
 * The receipts a refusal names: the one in doubt, or the ones a session cannot close over; the lines a price refusal
 * names; the invoice a credit note's refund has no receipt of (#1247).
 */
export function receiptRefusalParams(data: { receipt?: { number?: string }; document?: string; receipts?: Array<{ id?: string; number?: string | null; invoice?: string }>; waiting?: Array<{ id?: string; number?: string | null }>; left?: number; deviceNumbers?: string[]; last?: number; lines?: Array<{ line?: number }>; invoice?: { number?: string }; sessions?: string[]; slipAt?: string; otherAt?: string } | null | undefined): { slipAt: string; otherAt: string; number: string; numbers: string; waiting: string; left: string; devices: string; last: string; lines: string; invoice: string; sessions: string } {
  const numbers = (data?.receipts ?? []).map(r => r.number ?? r.invoice ?? r.id ?? '').filter(Boolean).join(', ')
  // #1349 (eleventh review): the documents only waiting for the device's turn, named apart from those in doubt.
  const waiting = (Array.isArray(data?.waiting) ? data!.waiting : []).map(r => r?.number ?? r?.id ?? '').filter(Boolean).join(', ')
  const lines = (Array.isArray(data?.lines) ? data!.lines : []).map(l => l?.line).filter(n => n !== undefined && n !== null).join(', ')
  const sessions = (Array.isArray(data?.sessions) ? data!.sessions : []).filter(Boolean).join(', ')
  // #1583: the slip's moment and the one it is held against, in the time a fiscal device keeps.
  const [slipAt, otherAt] = [data?.slipAt, data?.otherAt].map(at => formatDateTime(at, { timeZone: SHOP_TIME_ZONE }))
  return { slipAt, otherAt, number: data?.receipt?.number ?? data?.document ?? '', numbers, waiting, left: (Number(data?.left) || 0).toFixed(2), devices: (data?.deviceNumbers ?? []).join(', '), last: data?.last === undefined ? '' : String(data.last), lines, invoice: data?.invoice?.number ?? '', sessions }
}

/**
 * FR-9.12 (#1349): a report or a reprint on a device that owes a session's Z, which did not print first, said in the
 * org's language by its code (`z_owed`); null for any other answer, which its page says as before.
 */
export function zOwedMessage(t: (key: string, params?: Record<string, unknown>) => string, e: any): string | null {
  const data = e?.response?.data
  return data?.code === 'z_owed' ? t(receiptRefusalKey(data)!, receiptRefusalParams(data)) : null
}

/**
 * #1349 (sixteenth review): why a session's report did not print, as its close and its read answer it (`error`, and
 * `code` `unreadable` when the server failed, not the device), in the org's language; undefined when it printed.
 * Seventeenth review: with the ref of the server's log line (`ref`), for a person to quote.
 */
export function sessionReportError(t: (key: string, params?: Record<string, unknown>) => string, error: string | null | undefined, code?: string | null, ref?: string | null): string | undefined {
  if (!error) return undefined
  return code === 'unreadable' ? withRef(t('pos.sessionReport.unreadable'), ref) : t('pos.sessionReport.notPrinted', { error })
}

/** A sentence of ours with the ref of the server's log line, as a 500 carries it: "… (ref 0123456789)". */
function withRef(said: string, ref: unknown): string {
  return typeof ref === 'string' && ref ? `${said} (ref ${ref})` : said
}

/** The message for a refused request: the receipt's own, the server's, or `fallback`. */
export function receiptRefusalMessage(t: (key: string, params?: Record<string, unknown>) => string, e: any, fallback: string): string {
  const data = e?.response?.data
  const key = receiptRefusalKey(data)
  // #1349 (seventeenth review): a refusal that carries the ref of the server's log line (a session report it could not
  // read) says it too.
  return key ? withRef(t(key, receiptRefusalParams(data)), data?.ref) : data?.message || fallback
}
