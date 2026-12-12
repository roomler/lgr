/**
 * Owner, 2026-12-08: every document list is found by its contact, the `contactId` the lists' Contact filter sends
 * (`ui-shared/composables/useContactFilter`): the documents, the cash-register journal, both kinds of order, the
 * reservations, the payment and cash orders, the stock movements.
 *
 * What is no id finds nothing. A list of everybody's documents under one contact's name is the wrong answer, and
 * Mongoose refuses such a value with a CastError, which `/invoices` and `/reservations` answered with a 500. The stock
 * movements' list read it this way first (the contact form's Movements button).
 *
 * Import-pure: the controllers and the summary read the same rule.
 */

/** An id no contact has: what a `contactId` that is no id is read as, so it finds nothing. */
export const NO_CONTACT = '000000000000000000000000'

const OBJECT_ID = /^[0-9a-f]{24}$/i

/** A list query's `contactId` as its filter's value: the id, `NO_CONTACT` for anything else, nothing when not asked. */
export function listContactId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const id = String(raw)
  return OBJECT_ID.test(id) ? id : NO_CONTACT
}
