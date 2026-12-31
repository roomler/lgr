import { Invoice, Contact, Org } from 'db/models'
import { generateInvoicePDF, HEADER_NOTE_MAX } from 'reporting/pdf/invoice.pdf'
import { getOrgLogoDataUri } from 'services/biz/org-logo.service'
import { paidByReceipts } from 'services/biz/cash-register/payment-receipt.service'
import { orgFooterLine } from 'services/biz/org-footer-line'
import { personNameOf } from 'services/biz/creator-name'
import { documentDay } from 'services/biz/local-day'
import { orgTimeZone } from 'services/biz/org-day'
import { documentSigners } from 'config/document-signers'
import type { Grant } from 'config/access'
import { logger } from 'services/logger'
import { printLineSpec } from './print-line-columns.js'

// The issuer line of the page foot. It lives in `services` since the stock movement prints it too;
// re-exported here, where the export and the email path have always read it.
export { orgFooterLine }

/**
 * FR-10.1 — the single-invoice PDF assembly, extracted so `GET /export/:id` and
 * `POST /export/:id/email` render byte-identical documents from one code path.
 *
 * Behaviour is frozen: this is exactly what the export route did inline, moved. The export
 * suites are the regression net and must stay green unmodified.
 */

export interface RenderInvoicePdfOptions {
  locale?: string
  columns?: string[]
  /**
   * A caller-supplied header note. `undefined` means "reprint whatever is stored"; a string
   * replaces it. The note belongs to the DOCUMENT, so a new one is persisted (when the
   * caller may write) and every later copy carries it.
   */
  note?: string
  /** Whether this caller is allowed to persist a changed note. */
  canPersistNote?: boolean
  /**
   * The grid's columns (`lineColumns`, already checked): when set, they alone decide the line table. `grant` is the
   * caller's, which trims the `gr:` columns whose figures its role does not see (`print-line-columns.ts`).
   */
  lineColumns?: readonly string[]
  grant?: Grant | null
  /**
   * #1438: the ОРИГИНАЛ page alone (`copy=original`, the list Export's „Original / ZIP"), never the unmarked copy an
   * outgoing invoice, credit or debit note otherwise prints after it. Left out, the print is the one it always was.
   */
  copyMark?: 'original'
}

export type RenderInvoicePdfResult =
  | { ok: true; buffer: Buffer<ArrayBuffer>; filename: string; invoice: any }
  | { ok: false; status: 404; message: string }
  | { ok: false; status: 503; message: string; detail?: string }

/**
 * The cash sale a storno reverses, as its printout names it: the sale's number and date, its УНП
 * and receipt, and the reason (FR-21's `register.storno`).
 */
export async function stornoRefOf(orgId: string, storno: any) {
  const s = storno.register?.storno || {}
  const originalId = s.originalId || storno.relatedInvoiceId
  const original: any = originalId
    ? await Invoice.findOne({ _id: originalId, orgId }, { invoiceNumber: 1, issueDate: 1 }).lean()
    : null
  return {
    number: original?.invoiceNumber || '',
    issueDate: s.originalDate || original?.issueDate,
    unp: s.originalUnp || '',
    receiptNumber: s.originalReceiptNumber || '',
    reason: s.reason || '',
  }
}

/**
 * The invoice a credit or debit note corrects, as its printout names it, and the one a payment's receipt paid
 * (owner, 2026-11-08): a whole payment's receipt carries the invoice's own articles, so nothing else on its
 * printout says which invoice it was.
 */
async function relatedInvoiceRefOf(orgId: string, doc: any) {
  const id = doc.type === 'credit_note' || doc.type === 'debit_note' ? doc.relatedInvoiceId
    : doc.type === 'payment_receipt' ? doc.register?.paidInvoiceId : undefined
  if (!id) return undefined
  const related: any = await Invoice.findOne({ _id: id, orgId }, { invoiceNumber: 1, issueDate: 1 }).lean()
  return related ? { number: related.invoiceNumber, issueDate: related.issueDate } : undefined
}

/**
 * The document as its printout reads it: a storno names the sale it reverses, a note the invoice it
 * corrects, and an invoice or a debit note the fiscal receipts that paid it (FR-23), as an invoice for a
 * cash sale names that sale.
 *
 * And who signs it (owner, 2026-12-07, `config/document-signers`): „Съставил" is the person who created it, by the
 * name they carry now, unless an import carried in the name it was made under elsewhere; on a supplier's bill,
 * „Получател" is the person who entered it. Print and e-mail read it here, so both carry the same names.
 *
 * ⚠ Every date leaves here as the org's day, `YYYY-MM-DD` (#1919), and the form prints it as it is. An invoice's date is a
 * stored day (00:00 UTC of it); a till sale's, a storno's and a payment receipt's is the moment it was rung; and the tax
 * event and the sale an invoice names are its sale's, either of the two. `documentDay` reads both.
 */
export async function printableDocument(orgId: string, invoice: any): Promise<any> {
  const stornoRef = invoice.type === 'cash_storno' || invoice.type === 'payment_storno' ? await stornoRefOf(orgId, invoice) : undefined
  const relatedInvoiceRef = await relatedInvoiceRefOf(orgId, invoice)
  const receipts = invoice.type === 'invoice' || invoice.type === 'debit_note' ? await paidByReceipts(orgId, String(invoice._id)) : []
  // A cash-on-delivery receipt has paid nothing while the courier still owes: "Платена с касов бон"
  // on a document wholly due is a false statement on a tax document. So is it of a text receipt: no
  // device recorded one, as an invoice for a text sale names no receipt either.
  const paidBy = receipts.filter(r => !r.text && (r.method !== 'cash_on_delivery' || invoice.status === 'paid'))
  const signers = documentSigners(invoice, await personNameOf(orgId, invoice.createdBy))
  const zone = await orgTimeZone(orgId)
  const dated = <T extends { issueDate?: unknown }>(ref: T) => ({ ...ref, issueDate: documentDay(ref.issueDate as Date, zone) })
  return {
    ...dated(invoice),
    ...(invoice.taxEventDate ? { taxEventDate: documentDay(invoice.taxEventDate, zone) } : {}),
    ...(invoice.cashSaleRef ? { cashSaleRef: dated(invoice.cashSaleRef) } : {}),
    preparedBy: signers.preparedBy,
    ...(signers.receivedBy ? { receivedBy: signers.receivedBy } : {}),
    ...(stornoRef ? { stornoRef: dated(stornoRef) } : {}),
    ...(relatedInvoiceRef ? { relatedInvoiceRef: dated(relatedInvoiceRef) } : {}),
    ...(paidBy.length ? { paymentReceipts: paidBy } : {}),
  }
}

export async function renderInvoicePdf(
  orgId: string,
  invoiceId: string,
  opts: RenderInvoicePdfOptions = {},
): Promise<RenderInvoicePdfResult> {
  const invoice = await Invoice.findOne({ _id: invoiceId, orgId }).lean()
  if (!invoice) return { ok: false, status: 404, message: 'Document not found' }

  const locale = opts.locale || 'en'
  const supplied = opts.note === undefined ? undefined : String(opts.note).trim().slice(0, HEADER_NOTE_MAX)
  const stored = ((invoice as any).printNote as string | undefined) || ''
  if (supplied !== undefined && supplied !== stored && opts.canPersistNote) {
    await Invoice.updateOne({ _id: invoiceId, orgId }, { $set: { printNote: supplied } })
  }

  const contact = (invoice as any).contactId
    ? await Contact.findById((invoice as any).contactId).lean()
    : null
  const org = await Org.findById(orgId).lean()

  // The invoice form reads the letterhead off the org record it is given, and the renderer
  // cannot fetch a URL — so hand it the uploaded logo inlined, falling back to whatever
  // `Org.logo` holds (and from there to the bundled asset).
  const orgForPdf = { ...(org as any), logo: (await getOrgLogoDataUri(orgId)) ?? (org as any)?.logo }

  try {
    const doc = await printableDocument(orgId, invoice)
    const buffer = await generateInvoicePDF(doc as any, orgForPdf as any, (contact as any) || {}, opts.columns, {
      locale,
      footerText: orgFooterLine(org),
      headerNote: supplied ?? stored,
      lineColumns: await printLineSpec(orgId, invoice, opts.lineColumns, opts.grant),
      ...(opts.copyMark ? { copyMark: opts.copyMark } : {}),
    })
    if (!buffer) return { ok: false, status: 503, message: 'PDF renderer unavailable' }
    return { ok: true, buffer, filename: `${(invoice as any).invoiceNumber}.pdf`, invoice }
  } catch (e: any) {
    // The caller answers 503 and the person sees "temporarily unavailable". What is wrong (a library the
    // browser cannot load, a sandbox the kernel refuses) is only in this message, so it goes to the log of
    // the machine that cannot print: on a master that is the only place anyone looks (#896).
    logger.error({ orgId, invoiceId: String(invoiceId), err: String(e?.message ?? e).slice(0, 300) }, 'The invoice PDF could not be rendered')
    return {
      ok: false,
      status: 503,
      message: 'PDF export is temporarily unavailable. Use Excel export or retry.',
      detail: e?.message?.slice(0, 300),
    }
  }
}
