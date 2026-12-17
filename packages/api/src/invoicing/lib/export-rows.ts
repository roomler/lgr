import { Contact } from 'db/models'
import { documentLineFigures } from 'config/line-amounts'
import type { InvoiceExportRow } from 'reporting/excel/invoicing-list.excel'
import { moneySign } from 'services/biz/money-sign'

/**
 * The rows of an invoicing export: one per document, its contact's name, EIK and VAT number read once for all
 * (moved from `invoice-export.controller.ts`, #1348).
 */

/** A storno's or a credit note's amounts with its sign: what it takes back, as a negative row. */
function negatedRow(inv: any): any {
  const neg = (n: unknown) => (Number(n) ? -Number(n) : 0)
  return {
    ...inv,
    subtotal: neg(inv.subtotal),
    taxTotal: neg(inv.taxTotal),
    total: neg(inv.total),
    amountPaid: neg(inv.amountPaid),
    amountDue: neg(inv.amountDue),
    payments: (inv.payments || []).map((p: any) => ({ ...p, amount: neg(p.amount) })),
    lines: (inv.lines || []).map((l: any) => ({ ...l, quantity: neg(l.quantity), lineTotal: neg(l.lineTotal) })),
  }
}

/**
 * `signStornos` (on by default) turns a storno and a credit note negative, for a list that sums them
 * against the sales (`moneySign`, #447): the totals and the footer's methods used to add a note as a
 * sale and its cash refund as cash taken. A document exported on its own goes as stored: its sheet and its
 * PDF put a credit note's minus on where they print an amount (#1340), so a row signed here would be signed twice.
 */
/** What a row reads of its contact. */
interface ExportContact {
  companyName?: string
  firstName?: string
  lastName?: string
  taxId?: string
  vatNumber?: string
}

export async function toExportRows(invoices: any[], opts: { signStornos?: boolean; wholeLines?: boolean } = {}): Promise<InvoiceExportRow[]> {
  const signStornos = opts.signStornos ?? true
  // Batch-load contacts, each of its document's org (S-35: a stored id is resolved within the org).
  const contactIds = new Set<string>()
  const orgIds = new Set<string>()
  for (const inv of invoices) if (inv.contactId) { contactIds.add(String(inv.contactId)); orgIds.add(String(inv.orgId)) }
  const contacts = contactIds.size
    ? await Contact.find({ _id: { $in: [...contactIds] }, orgId: { $in: [...orgIds] } }).lean()
    : []
  const cmap = new Map<string, ExportContact>(contacts.map((c) => [String(c._id), c as ExportContact]))

  return invoices.map((raw: any) => {
    // A cash-sale storno is stored positive and gives its sale back: it exports negative (FR-21.9).
    // So does a credit note in a list (#447).
    const inv = signStornos && moneySign(raw.type) < 0 ? negatedRow(raw) : raw
    const c = inv.contactId ? cmap.get(String(inv.contactId)) : null
    const contactName = c ? (c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ')) : ''

    // Collapse payments[] by method for the aggregate footer. Cash sales that never recorded a
    // payment still count as cash (method inferred from `status === 'paid'` + no payment rows).
    const paymentsByMethod: Record<string, number> = {}
    for (const p of (inv.payments || []) as Array<{ method?: string; amount?: number }>) {
      const m = p.method || 'other'
      paymentsByMethod[m] = (paymentsByMethod[m] || 0) + Number(p.amount || 0)
    }
    if (inv.type === 'cash_sale' && !Object.keys(paymentsByMethod).length && (inv.amountPaid || 0) > 0) {
      paymentsByMethod.cash = (paymentsByMethod.cash || 0) + (inv.amountPaid || 0)
    }

    return {
      invoiceNumber: inv.invoiceNumber,
      type: inv.type,
      direction: inv.direction,
      status: inv.status,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate,
      contactName,
      contactTaxId: c?.taxId || '',
      contactVatNumber: c?.vatNumber || '',
      currency: inv.currency,
      subtotal: inv.subtotal,
      taxTotal: inv.taxTotal,
      total: inv.total,
      amountPaid: inv.amountPaid,
      amountDue: inv.amountDue,
      reference: inv.reference,
      notes: inv.notes,
      terms: inv.terms,
      reason: inv.reason,
      paymentsByMethod,
      // Methods actually used, in payment order; falls back to the header-level
      // `paymentMethod` for documents recorded without payment rows.
      paymentMethod: Object.keys(paymentsByMethod).join(',') || inv.paymentMethod || '',
      // A line's gross is the figure its document's page shows (owner, 2026-12-12), signed as the row is.
      // `wholeLines`: the line as stored (its article and warehouse ids among the rest), for a line table printed with
      // the grid's columns (`lineColumns`, #1348). A storno's figures are signed as above either way.
      lines: opts.wholeLines ? (inv.lines || []) : (inv.lines || []).map((l: any) => ({
        description: l.description,
        quantity: l.quantity,
        unit: l.unit,
        unitPrice: l.unitPrice,
        discount: l.discount,
        taxRate: l.taxRate,
        lineTotal: documentLineFigures(l, inv).gross,
      })),
    }
  })
}
