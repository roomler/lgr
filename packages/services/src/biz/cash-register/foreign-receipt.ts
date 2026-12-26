/**
 * #1248 — a refund at the counter on a credit note for an IMPORTED invoice, by a storno of the fiscal receipt the system
 * it came from (PlusMinus) printed, on the device LGR prints on now.
 *
 * LGR has no document of that receipt: the other system printed it. So a person brings what a storno cites off the
 * customer's slip, the receipt's number, its date and time, and its УНП (`POST /invoices/:id/foreign-receipt`,
 * `bringForeignReceipt`), and the invoice itself stands as that receipt (`broughtReceipt`, which `refundBacking` adds to
 * what a refund can cite). The storno's machinery is a receipt's, unchanged:
 *  - its budget is the invoice's money per rate (`printedByRate` of its lines), claimed in `register.refundClaims` on the
 *    invoice, atomically (`refund-budget.ts`);
 *  - it cites the brought УНП, number and moment (`paymentStornoDocument`);
 *  - it prints only on the device the УНП names, as a storno of LGR's own receipt prints where that printed
 *    (`citeableOn`, else 409 `receipt_on_other_device`): its header carries the printing device's fiscal memory.
 *
 * ⚠ Only an invoice paid at the counter in full. Its receipt then printed the invoice, rate by rate. One paid there in
 * part printed a part nobody can split per rate, so it stays `imported` and its refund goes by bank.
 * ⚠ A citation is corrected until a storno cites it: the write's own filter asks for no claim on the invoice. And what a
 * storno cites is read again after its claim (`citationMoved`): a correction that landed between the door's read and the
 * claim gives the claim back, and nothing prints, never the old citation or on a device the new one does not name.
 * ⚠ Once a storno cites it, the invoice is what that receipt printed: its total no longer changes, and it is neither
 * voided nor rolled back (`foreignFreeze`, read by `freezeRefusal`).
 */
import { FiscalDevice, Invoice } from 'db/models'
import { createAuditEntry } from '../audit-log.service.js'
import { getRepos } from '../../context.js'
import { BULGARIAN_TIME_ZONE, localDayOf, localInstant } from '../local-day.js'
import { isImportedDocument } from './imported-document.js'
import { invoiceMoney, type InvoiceMoney } from './no-citation.js'
import { RegisterRefusal } from './register.service.js'

type ObjectId = InstanceType<typeof Invoice.base.Types.ObjectId>
const oid = (v: unknown): ObjectId => new Invoice.base.Types.ObjectId(String(v))
const toCents = (v: unknown) => Math.round((Number(v) || 0) * 100)

/**
 * A УНП as Н-18 writes it: the device's 8 characters, the operator's 4 digits, the sale's 7 (`ED338085-1111-0082884`).
 * Stricter than the driver's (`eltrade.ts`, which takes letters in the operator's part): LGR reads the operator as digits
 * (`mapping.ts#operatorCodeOfUnp`), and every УНП of the real imports is so.
 */
export const FOREIGN_UNP = /^[A-Z]{2}\d{6}-\d{4}-\d{7}$/
/** The digits off the slip, as the settle door takes them: a storno names the receipt by its number. */
const RECEIPT_NUMBER = /^\d{1,10}$/
/** The date and time off the slip, as the device's clock showed them: `YYYY-MM-DDTHH:mm`, seconds optional. */
const ON_THE_SLIP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/
/** Two citations of one device's number this close are one receipt; a replaced fiscal memory counts from one again. */
const SAME_RECEIPT_WITHIN_MS = 31 * 86_400_000

/** The device a УНП names: its first part, the device's number. */
export const deviceOfUnp = (unp: string): string => String(unp).split('-')[0]

/** What a person brought: its moment is what the device's clock printed, read in the zone fiscal devices keep. */
export interface ForeignReceiptInput {
  unp: string
  receiptNumber: string
  printedAt: string
}

/**
 * Whether the invoice was paid at the counter in full, and stands: what the other system's receipt printed is then the
 * invoice. A voided one has no money left to give back.
 */
export const paidInFullAtCounter = (invoice: any, money: InvoiceMoney): boolean =>
  !['draft', 'voided', 'cancelled'].includes(invoice?.status) && toCents(invoice?.total) > 0 && toCents(money.atCounter) >= toCents(invoice.total)

/**
 * The receipt a person brought for this invoice, as a storno cites a receipt (#1248), or none. The invoice's own id and
 * lines, so its budget is the invoice's money per rate and its claims land on the invoice; the brought УНП, number and
 * moment; the device the УНП names. ⚠ None unless it is an imported outgoing invoice paid at the counter in full.
 */
export function broughtReceipt(invoice: any, money: InvoiceMoney): any[] {
  const brought = invoice?.register?.foreignReceipt
  if (!brought?.unp || !money.imported || invoice.type !== 'invoice' || invoice.direction !== 'outgoing') return []
  if (!paidInFullAtCounter(invoice, money)) return []
  return [{
    _id: invoice._id,
    orgId: invoice.orgId,
    type: invoice.type,
    // What a text slip names a storno's receipt by (`paymentStornoDocument`). A brought receipt is fiscal, so none does.
    invoiceNumber: brought.receiptNumber,
    currency: invoice.currency,
    lines: invoice.lines,
    total: invoice.total,
    issueDate: invoice.issueDate,
    completedAt: brought.broughtAt ?? brought.printedAt,
    register: {
      unp: brought.unp,
      fiscalReceiptNumber: brought.receiptNumber,
      printedAt: brought.printedAt,
      fiscalDeviceNumber: deviceOfUnp(brought.unp),
      isFiscal: true,
      fiscal: { state: 'printed', mode: 'fiscal' },
      refundClaims: invoice.register?.refundClaims ?? [],
      foreign: true,
    },
  }]
}

/**
 * After a storno's claim on a brought receipt: null when it cites what the invoice says, else the refusal, and the claim
 * is the caller's to give back. A correction since the door read it would print the old citation, or on a device the new
 * one does not name. The next press reads the new one. Null as well when it cites no brought receipt.
 */
export function citationMoved(storno: any, cited: any): RegisterRefusal | null {
  if (cited?.type !== 'invoice') return null
  const brought = cited.register?.foreignReceipt
  const s = storno.register?.storno ?? {}
  const same = !!brought && s.originalUnp === brought.unp && s.originalReceiptNumber === brought.receiptNumber
    && new Date(s.originalDate).getTime() === new Date(brought.printedAt).getTime()
  return same ? null : new RegisterRefusal(409, {
    code: 'foreign_receipt_changed',
    message: 'The receipt this refund cites was corrected while the refund was being prepared, so nothing was printed. Try again: it cites the receipt as it stands now.',
  })
}

/** §2.7 of a brought receipt: once a storno cites it, what it printed, the invoice, stands as a printed receipt does. */
const FOREIGN_RECEIPT_CITED = {
  code: 'fiscally_paid',
  foreign: true,
  message: 'A storno cites the receipt another system printed for this invoice, so its total can no longer change and it cannot be voided or rolled back. Correct it with a credit note.',
} as const

/** Whether a storno cites the receipt a person brought for this document; the refusal `freezeRefusal` gives, or null. */
export async function foreignFreeze(orgId: string, documentId: string): Promise<Record<string, unknown> | null> {
  const cited = await Invoice.exists({
    _id: oid(documentId), orgId: oid(orgId), 'register.foreignReceipt.unp': { $exists: true }, 'register.refundClaims.0': { $exists: true },
  }).exec()
  return cited ? { ...FOREIGN_RECEIPT_CITED } : null
}

/** A citation refused, by its reason, in words for a person. */
const refused = (status: number, reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new RegisterRefusal(status, { code: 'foreign_receipt_refused', reason, ...extra, message })

/** The slip's date and time, as the instant the device's clock showed them; null when they are not a moment. */
export function slipMoment(text: string): Date | null {
  const m = ON_THE_SLIP.exec(String(text ?? '').trim())
  if (!m) return null
  const [hour, minute, second] = [Number(m[2]), Number(m[3]), Number(m[4] ?? 0)]
  if (hour > 23 || minute > 59 || second > 59) return null
  const at = localInstant(m[1], hour, minute, second, 0, BULGARIAN_TIME_ZONE)
  // A day the calendar does not have (31 November) rolls over into the next month: not what the slip says.
  return localDayOf(at, BULGARIAN_TIME_ZONE) === m[1] ? at : null
}

/** What a stored citation says, for the trail. */
const said = (r: any) => (r?.unp ? `${r.unp} № ${r.receiptNumber}, ${new Date(r.printedAt).toISOString()}` : null)

/**
 * Bring the receipt another system printed for an imported invoice (#1248), or correct it while no storno cites it.
 * Every check before anything is written; each refusal says why and what to do instead.
 */
export async function bringForeignReceipt(orgId: string, user: { id: string }, invoiceId: string, input: ForeignReceiptInput): Promise<Record<string, unknown>> {
  const repo = getRepos().invoices
  const invoice: any = await repo.findByIdInOrg(invoiceId, orgId)
  if (!invoice) throw new RegisterRefusal(404, { message: 'Invoice not found' })
  const number = String(invoice.invoiceNumber ?? '')
  const money = invoiceMoney(invoice, isImportedDocument(invoice))
  if (invoice.type !== 'invoice' || invoice.direction !== 'outgoing' || !money.imported || invoice.cashSaleRef?.cashSaleId) {
    throw refused(422, 'not_imported', `Invoice ${number} was not imported from another system, so no other system printed its receipt: a refund of it cites LGR's own receipt.`)
  }
  if (!paidInFullAtCounter(invoice, money)) {
    throw refused(422, 'not_at_counter', `Invoice ${number} was not paid in full in cash or by card at the counter, so no receipt of the other system printed it whole, rate by rate. Refund it by bank.`)
  }
  const unp = String(input.unp ?? '').trim().toUpperCase()
  if (!FOREIGN_UNP.test(unp)) {
    throw refused(422, 'unp', `"${unp}" is not a УНП. It is on the receipt as the device's number, the operator's and the sale's: ED338085-1111-0082884.`)
  }
  const receiptNumber = String(input.receiptNumber ?? '').trim()
  if (!RECEIPT_NUMBER.test(receiptNumber)) {
    throw refused(422, 'number', 'The receipt number is the digits on the slip: a storno names the receipt by it.')
  }
  const printedAt = slipMoment(input.printedAt)
  if (!printedAt || printedAt.getTime() > Date.now()) {
    throw refused(422, 'date', 'The date and time are those the receipt printed, and they are not in the future.')
  }
  const deviceNumber = deviceOfUnp(unp)
  const device: any = await FiscalDevice.findOne({ orgId: oid(orgId), deviceNumber }, { _id: 1 }).lean().exec()
  if (!device) {
    throw refused(422, 'device', `The УНП names device ${deviceNumber}, which this organization does not have. A storno prints on the device that printed the receipt: add that device first, under its own number.`, { deviceNumber })
  }
  // One receipt, one invoice: two citing it would give its money back twice, each from a budget of its own.
  const around = printedAt.getTime()
  const taken: any = await Invoice.findOne({
    orgId: oid(orgId), _id: { $ne: oid(invoice._id) },
    $or: [
      { 'register.foreignReceipt.unp': unp },
      {
        'register.foreignReceipt.unp': { $regex: `^${deviceNumber}-` },
        // As a number: which padding a slip prints is the person's to copy.
        'register.foreignReceipt.receiptNumber': { $regex: `^0*${Number(receiptNumber)}$` },
        'register.foreignReceipt.printedAt': { $gte: new Date(around - SAME_RECEIPT_WITHIN_MS), $lte: new Date(around + SAME_RECEIPT_WITHIN_MS) },
      },
    ],
  }, { invoiceNumber: 1 }).lean().exec()
  if (taken) {
    throw refused(409, 'taken', `Invoice ${taken.invoiceNumber} already cites this receipt. One receipt is refunded once: check the slip, or refund this invoice by bank.`, { document: taken.invoiceNumber })
  }

  const foreignReceipt = { unp, receiptNumber, printedAt, deviceId: String(device._id), broughtBy: user.id, broughtAt: new Date() }
  // ⚠ Corrected only while no storno cites it: a claim on the invoice means one printed, or may have.
  const data: any = { 'register.foreignReceipt': foreignReceipt }
  const written: any = await repo.updateInOrg(invoiceId, orgId, data, { 'register.refundClaims.0': { $exists: false } })
  if (!written) {
    throw new RegisterRefusal(409, {
      code: 'foreign_receipt_cited',
      message: `A storno already cites the receipt brought for invoice ${number}, so it stands as it is.`,
    })
  }
  createAuditEntry({
    orgId, userId: user.id, action: 'foreign_receipt', module: 'invoicing', entityType: 'invoice', entityId: String(invoice._id), entityName: number,
    changes: [{ field: 'foreignReceipt', oldValue: said(invoice.register?.foreignReceipt), newValue: said(foreignReceipt) }],
  })
  return { unp, receiptNumber, printedAt, deviceNumber, deviceId: String(device._id), broughtAt: foreignReceipt.broughtAt }
}
