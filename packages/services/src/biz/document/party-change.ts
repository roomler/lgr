import { mongoose } from 'db/connection'
import { Contact, Invoice } from 'db/models'
import { logger } from '../../logger/logger.js'
import { createAuditEntry, type AuditEntry } from '../audit-log.service.js'
import { billingAddressOf } from '../cash-sale-invoice.service.js'
import { partyMovesAlone } from '../cash-register/immutability.js'
import { inactivePartyRefusal } from '../inactive-contact.js'
import { carryDocumentParty } from './movement-party.js'
import { refuse, type Refused } from './refused.js'

/**
 * #1391 (owner, 2026-12-19): a document's contact changes in every status, a draft, an issued one, one whose fiscal
 * receipt (CSR) or storno printed, a till sale, and what the document MADE follows it, in every status, voided ones
 * too. The slip names no contact and SUPTO reads none from a receipt, so nothing printed, no total and no SUPTO figure
 * moves: only whom our records say the business was with.
 *
 * What follows, downstream only (the source above a document stays as it was):
 * - a quote (offer, proforma) → the document it became (`convertedInvoiceId`) and every document that names it
 *   (`offerId`, `proformaId`): offer → proforma → invoice;
 * - an invoice or a note → its credit and debit notes (`relatedInvoiceId`);
 * - a cash sale → its invoices (`cashSaleRef.cashSaleId`, whose `cashSaleRef.contactId`, the sale's own customer, is
 *   kept in step) and its `cash_storno`s (`relatedInvoiceId`);
 * - each of them → its stock movements and register receipts (`carryDocumentParty`).
 *
 * Every write is a compare-and-set on the party it read, with its own audit entry correlated by the document that
 * started the change. A document already naming the new party is not written, and what it made is still walked: a
 * carry an older change left half done is finished. A document is visited once (`seen`), so a cycle of links ends.
 *
 * A downstream document takes the root's billing address with its party: the buyer block of what it made names the
 * same business. Lines, totals, payments, numbers and every fiscal field stay as they were.
 */

/** Not walked as made-from: a receipt follows through `carryDocumentParty`, by its own links. */
const NOT_MADE_FROM = ['payment_receipt', 'payment_storno']
/** A `relatedInvoiceId` that means "made from it": a note of an invoice or note, a till storno of a sale. */
const CORRECTIONS = ['credit_note', 'debit_note', 'cash_storno']
const NOTES = ['credit_note', 'debit_note']
/** A bound on one change's walk: a chain of documents is a handful; anything near this is a fault, logged. */
const MAX_DOCUMENTS = 500

const FIELDS = {
  type: 1, direction: 1, status: 1, invoiceNumber: 1, contactId: 1, billingAddress: 1, stockSource: 1,
  cashSaleRef: 1, relatedInvoiceId: 1, convertedInvoiceId: 1,
} as const

export interface PartyChanged {
  /** Every document whose party this change wrote, the root first when it was written. */
  documents: Array<{ id: string; number: string; type: string; from: string | null }>
  /** Movements and register receipts carried (`carryDocumentParty`), over every document walked. */
  movements: number
  receipts: number
}

export interface PartyChangeOptions {
  /** The root's billing address. Left out, the root keeps its own if it already names the party, else the contact's. */
  billingAddress?: Record<string, unknown>
  /** The audit entries' correlation: the document that started the change by default (an order, for its builder). */
  correlationId?: string
  audit?: (entry: AuditEntry) => unknown
}

/** What a request may send to move a register document's party (#1391): `contactId`, and `billingAddress` beside it. */
const PARTY_FIELDS = ['contactId', 'billingAddress']

/**
 * A body that changes nothing but the party: a `contactId` (a non-empty id), and at most a `billingAddress` with it.
 * What a till sale's PUT may carry (`updateDocument`); anything else in it, a field sent as it was stored too, is an edit.
 */
export function isPartyOnlyBody(body: Record<string, unknown> | null | undefined): boolean {
  if (!body || typeof body.contactId !== 'string' || !body.contactId) return false
  return Object.keys(body).every(k => body[k] === undefined || PARTY_FIELDS.includes(k))
}

const idText = (v: any): string => {
  const s = v == null ? '' : String(v?._id ?? v)
  return /^[0-9a-f]{24}$/i.test(s) ? s : ''
}

/**
 * Move document `documentId` to contact `contactId`, and everything it made with it. The answer is what was written, or
 * a `Refused`: 404 for a document or contact the org does not have, 422 for a deactivated contact (one the root already
 * names is no new party) or a note leaving its invoice's contact, 409 for a document whose party follows another's or
 * that another write changed meanwhile.
 *
 * `updateDocument` calls it after its own save of the root, which then already names the party: only what it made is
 * written here. The orders builder calls it for a document made from an order.
 */
export async function changeDocumentParty(
  orgId: string, documentId: string, contactId: string, userId: string, opts: PartyChangeOptions = {},
): Promise<PartyChanged | Refused> {
  const audit = opts.audit ?? createAuditEntry
  if (!mongoose.isValidObjectId(documentId)) return refuse(404, { message: 'Invoice not found' })
  const root: any = await Invoice.findOne({ _id: documentId, orgId }, FIELDS).lean().exec()
  if (!root) return refuse(404, { message: 'Invoice not found' })
  const number = String(root.invoiceNumber ?? '')
  // A till storno, a payment receipt or storno follows its document and is never moved by itself.
  if (!partyMovesAlone(root)) {
    return refuse(409, {
      code: 'party_follows_document',
      message: `${number} follows the document it belongs to: change the contact there`,
    })
  }
  const contact: any = mongoose.isValidObjectId(contactId)
    ? await Contact.findOne({ _id: contactId, orgId }, { addresses: 1, isActive: 1 }).lean().exec()
    : null
  if (!contact) return refuse(404, { code: 'contact_not_found', message: 'Contact not found' })
  const party = String(contact._id)
  const correlationId = opts.correlationId ?? String(root._id)
  const out: PartyChanged = { documents: [], movements: 0, receipts: 0 }

  let address = root.billingAddress
  if (idText(root.contactId) !== party) {
    const inactive = await inactivePartyRefusal(orgId, { contactId: party, relatedInvoiceId: root.relatedInvoiceId }, root.contactId)
    if (inactive) return refuse(422, inactive)
    // A note corrects its invoice, and is that invoice's business: it moves with the invoice, never alone.
    if (NOTES.includes(root.type) && root.relatedInvoiceId) {
      const related: any = await Invoice.findOne({ _id: root.relatedInvoiceId, orgId }, { invoiceNumber: 1, contactId: 1 }).lean().exec()
      if (related?.contactId && idText(related.contactId) !== party) {
        return refuse(422, { message: `Related invoice ${related.invoiceNumber} belongs to a different contact` })
      }
    }
    address = opts.billingAddress ?? billingAddressOf(contact)
    const res = await Invoice.updateOne(
      { _id: root._id, orgId, contactId: root.contactId ?? null },
      { $set: { contactId: contact._id, billingAddress: address } },
    ).exec()
    if (res.modifiedCount !== 1) {
      const now: any = await Invoice.findOne({ _id: root._id, orgId }, { contactId: 1, billingAddress: 1 }).lean().exec()
      if (idText(now?.contactId) !== party) {
        return refuse(409, { code: 'party_changed', message: `${number} was changed a moment ago: open it again` })
      }
      address = now.billingAddress
    } else {
      out.documents.push({ id: String(root._id), number, type: root.type, from: idText(root.contactId) || null })
      await audit({
        orgId, userId, action: 'update', module: 'invoicing', entityType: 'invoice', entityId: String(root._id),
        entityName: number, correlationId,
        changes: [{ field: 'contactId', oldValue: idText(root.contactId) || null, newValue: party }],
      })
    }
  }

  // Downstream, breadth first, each document once.
  const seen = new Set<string>([String(root._id)])
  const queue: any[] = [root]
  while (queue.length) {
    const doc = queue.shift()
    const carried = await carryDocumentParty(orgId, { ...doc, contactId: party }, userId, audit)
      .catch((e) => {
        logger.warn({ orgId, documentId: String(doc._id), err: e?.message }, 'party-change: its movements and receipts kept their party')
        return { movements: 0, receipts: 0 }
      })
    out.movements += carried.movements
    out.receipts += carried.receipts
    for (const child of await madeFrom(orgId, doc)) {
      const id = String(child._id)
      if (seen.has(id)) continue
      if (seen.size >= MAX_DOCUMENTS) {
        logger.warn({ orgId, documentId: String(root._id), seen: seen.size }, 'party-change: the walk stopped at its bound')
        return out
      }
      seen.add(id)
      queue.push(child)
      await follow(orgId, doc, child, contact._id, address, userId, correlationId, audit, out)
    }
  }
  return out
}

/** The documents made from `doc`, in every status: never what it was made from. */
async function madeFrom(orgId: string, doc: any): Promise<any[]> {
  const id = doc._id
  const or: Record<string, unknown>[] = [
    { offerId: id },
    { proformaId: id },
    { 'cashSaleRef.cashSaleId': id },
    { relatedInvoiceId: id, type: { $in: CORRECTIONS } },
  ]
  if (doc.convertedInvoiceId) or.push({ _id: doc.convertedInvoiceId })
  return Invoice.find({ orgId, _id: { $ne: id }, type: { $nin: NOT_MADE_FROM }, $or: or }, FIELDS).lean().exec()
}

/** `child` (made from `parent`) takes the party, conditionally on the one it was read with, audited. */
async function follow(
  orgId: string, parent: any, child: any, contactId: unknown, address: unknown, userId: string, correlationId: string,
  audit: (entry: AuditEntry) => unknown, out: PartyChanged,
): Promise<void> {
  const party = String(contactId)
  // An invoice for a cash sale keeps whom the sale itself names beside its own party.
  const ofSale = idText(child.cashSaleRef?.cashSaleId) === String(parent._id)
  const before = idText(child.contactId)
  const partyMoves = before !== party
  const saleMoves = ofSale && idText(child.cashSaleRef?.contactId) !== party
  if (!partyMoves && !saleMoves) return
  const set: Record<string, unknown> = {}
  const changes: { field: string; oldValue: unknown; newValue: unknown }[] = []
  if (partyMoves) {
    set.contactId = contactId
    changes.push({ field: 'contactId', oldValue: idText(child.contactId) || null, newValue: party })
    if (address) set.billingAddress = address
  }
  if (saleMoves) {
    set['cashSaleRef.contactId'] = contactId
    changes.push({ field: 'cashSaleRef.contactId', oldValue: idText(child.cashSaleRef?.contactId) || null, newValue: party })
  }
  const res = await Invoice.updateOne(
    { _id: child._id, orgId, contactId: child.contactId ?? null, ...(saleMoves ? { 'cashSaleRef.contactId': child.cashSaleRef?.contactId ?? null } : {}) },
    { $set: set },
  ).exec()
  if (res.modifiedCount !== 1) {
    logger.warn({ orgId, documentId: String(child._id) }, 'party-change: a document changed since it was read and kept its party')
    return
  }
  child.contactId = contactId
  out.documents.push({ id: String(child._id), number: String(child.invoiceNumber ?? ''), type: child.type, from: before || null })
  await audit({
    orgId, userId, action: 'update', module: 'invoicing', entityType: 'invoice', entityId: String(child._id),
    entityName: child.invoiceNumber, correlationId, changes,
  })
}
