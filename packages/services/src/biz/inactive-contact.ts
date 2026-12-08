import { Contact, Invoice } from 'db/models'
import { mongoose } from 'db/connection'

/**
 * A deactivated contact is no party to new business. Deleting a contact on the Contacts page only deactivates it
 * (`isActive: false`, the soft delete), and every picker still offered it: regal-pz deleted „САМСАРА ООД" on 2026-12-08
 * and could still choose it on invoices, proformas and notes. The pickers now list such a contact marked and let
 * nothing choose it (`ui-shared/composables/inactive-contact.ts`); this refuses a client that sends one anyway, the way
 * `orders-from-products` refuses `client_inactive` and the cash-sale invoice an inactive customer.
 *
 * What a record already names stays: a document keeps the party it was made out to, an order its supplier and its
 * clients, a reservation its client, whatever became of the contact since. Only a contact a save brings in is asked
 * about. A contact without the field is active (the model defaults it, older rows may lack it).
 */
export const CONTACT_INACTIVE = 'contact_inactive'

export interface InactiveContact {
  id: string
  name: string
}

/**
 * The 422 a save that brings in a deactivated contact is answered with. A type, not an interface: it travels as an
 * error's `details`, which take any record.
 */
export type InactiveContactRefusal = {
  code: typeof CONTACT_INACTIVE
  message: string
  /** The contacts by name, as the UI puts them in its sentence (`warehouse.refusals.contact_inactive`). */
  name: string
  contactIds: string[]
}

const idOf = (v: unknown): string => {
  if (v && typeof v === 'object' && '_id' in v) return String(v._id)
  return v === undefined || v === null ? '' : String(v)
}

const nameOf = (c: any): string => c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email || String(c._id)

/** The deactivated contacts among `ids`, leaving out the ones in `keep` (what the record already names). */
export async function inactiveContactsAmong(orgId: string, ids: Iterable<unknown>, keep: Iterable<unknown> = []): Promise<InactiveContact[]> {
  const kept = new Set([...keep].map(idOf).filter(Boolean))
  const wanted = [...new Set([...ids].map(idOf).filter(Boolean))].filter((id) => !kept.has(id) && mongoose.isValidObjectId(id))
  if (!wanted.length) return []
  const rows: any[] = await Contact.find({ orgId, _id: { $in: wanted }, isActive: false }, { companyName: 1, firstName: 1, lastName: 1, email: 1 })
    .lean()
    .exec()
  // In the order the save named them, so the sentence reads as the form does.
  const byId = new Map(rows.map((c) => [String(c._id), c]))
  return wanted.filter((id) => byId.has(id)).map((id) => ({ id, name: nameOf(byId.get(id)) }))
}

/** The refusal naming `found`, or null when it is empty. */
export function inactiveContactsRefusal(found: InactiveContact[]): InactiveContactRefusal | null {
  if (!found.length) return null
  const name = found.map((c) => c.name).join(', ')
  return {
    code: CONTACT_INACTIVE,
    message: `${name} ${found.length === 1 ? 'is' : 'are'} deactivated: reactivate the contact on the Contacts page to use it on a new document`,
    name,
    contactIds: found.map((c) => c.id),
  }
}

/** Whether a save that brings in `ids` (beside what the record already names, `keep`) is refused, and how. */
export async function inactiveContactRefusal(orgId: string, ids: Iterable<unknown>, keep: Iterable<unknown> = []): Promise<InactiveContactRefusal | null> {
  return inactiveContactsRefusal(await inactiveContactsAmong(orgId, ids, keep))
}

/**
 * `inactiveContactRefusal` for a service whose own error type carries the refusal: throws `fail(refusal)` when a
 * contact among `ids` that `keep` does not hold is deactivated.
 */
export async function refuseInactiveContacts(
  orgId: string,
  ids: Iterable<unknown>,
  fail: (refusal: InactiveContactRefusal) => Error,
  keep: Iterable<unknown> = [],
): Promise<void> {
  const refusal = await inactiveContactRefusal(orgId, ids, keep)
  if (refusal) throw fail(refusal)
}

/**
 * The contact a save names as a NEW party, loaded whole. Throws `fail()` when the org has no such contact and
 * `fail(refusal)` when it is deactivated, so a service answers both from the one lookup it already made for the first
 * (a reservation's client, the customer of a cash sale's invoice).
 */
export async function loadNewParty(orgId: string, id: string, fail: (refusal?: InactiveContactRefusal) => Error) {
  const contact = await Contact.findOne({ _id: id, orgId }).lean().exec()
  if (!contact) throw fail()
  const refusal = contact.isActive === false ? inactiveContactsRefusal([{ id: String(contact._id), name: nameOf(contact) }]) : null
  if (refusal) throw fail(refusal)
  return contact
}

/**
 * A document's party (`contactId`). `keeps`: the party the stored document already has, which an edit may keep. A
 * credit or debit note may also name the contact of the invoice it corrects: that invoice was made out to it, and a
 * correction of it is no new business.
 */
export async function inactivePartyRefusal(
  orgId: string,
  doc: { contactId?: unknown; relatedInvoiceId?: unknown },
  keeps?: unknown,
): Promise<InactiveContactRefusal | null> {
  const found = await inactiveContactsAmong(orgId, [doc.contactId], [keeps])
  if (!found.length) return null
  const related = idOf(doc.relatedInvoiceId)
  if (related && mongoose.isValidObjectId(related)) {
    const invoice: any = await Invoice.findOne({ _id: related, orgId }, { contactId: 1 }).lean().exec()
    if (invoice?.contactId && String(invoice.contactId) === found[0].id) return null
  }
  return inactiveContactsRefusal(found)
}
