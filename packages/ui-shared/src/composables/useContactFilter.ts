import { ref } from 'vue'
import type { QueryParamDef } from './useListQueryState'

/** A contact's id. A URL carrying anything else names no contact, and the list keeps showing every document. */
const CONTACT_ID = /^[0-9a-f]{24}$/i

/**
 * Owner, 2026-12-08: every document list is found by its contact too ("SM, Invoices, Bills etc all their pages"): the
 * stock movements, the sales and purchase documents, the quotes, the cash sales, both kinds of order, the
 * reservations, the payment and cash orders. The field is `ContactFilterField`, a picker searched on the server, which
 * finds a deleted contact's documents as well. The list sends `contactId` (each route reads it, and what is no id finds
 * nothing there) and keeps it in the querystring as `contact` (FR-05), so Back and a shared link come back to it.
 */
export function useContactFilter() {
  const contactFilter = ref<string | null>(null)
  const contactQueryParam: QueryParamDef = {
    key: 'contact',
    ref: contactFilter,
    sanitize: (v: unknown) => (typeof v === 'string' && CONTACT_ID.test(v) ? v : undefined),
  }
  /** Adds the contact to a list's request, when one is chosen. */
  function withContactFilter<T extends Record<string, unknown>>(params: T): T {
    return contactFilter.value ? { ...params, contactId: contactFilter.value } : params
  }
  return { contactFilter, contactQueryParam, withContactFilter }
}
