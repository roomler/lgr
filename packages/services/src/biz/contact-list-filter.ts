import { buildSearchFilter } from './search.utils.js'

/**
 * The Contacts list's query — the filters of `GET /invoicing/contact` (search, type, tags) — as ONE contact filter.
 *
 * FR-34.21 (#1324): taken out of the contact controller so a report's `contactFilter` finds the contacts the list
 * finds for the same filters (`report-filters.ts#resolveReportContactIds`). Import-safe: no model, no repository.
 */
export interface ContactListQuery {
  search?: unknown
  type?: unknown
  tags?: unknown
}

export function buildContactListFilter(orgId: string, query: ContactListQuery): { filter: Record<string, any>; searched: boolean } {
  const filter: Record<string, any> = { orgId }
  // Whether a text was searched: the document party picker then orders by name, not by recent use (owner, 2026-12-08).
  let searched = false
  if (query.search) {
    // `taxNumber` (the ЕИК) has no mirror: it is digits, and the pattern of a field without one ignores case.
    // `aliases`: a contact is found by its other names too („Also known as"), in the list and in every picker.
    // `representative`: and by its МОЛ (FR-25a), through its mirror (`scripts/backfill-contact-representative-lower.ts`).
    const searchFilter = buildSearchFilter(query.search as string, ['companyName', 'aliases', 'firstName', 'lastName', 'email', 'phone', 'taxNumber', 'vatNumber', 'representative'], {
      lowered: {
        companyName: 'companyNameLower',
        aliases: 'aliasesLower',
        representative: 'representativeLower',
        firstName: 'firstNameLower',
        lastName: 'lastNameLower',
        email: 'emailLower',
        vatNumber: 'vatNumberLower',
      },
    })
    Object.assign(filter, searchFilter)
    searched = Object.keys(searchFilter).length > 0
  }
  if (query.type) {
    // 'both' contacts act as customer AND supplier — include them in either filter
    filter.type = query.type === 'customer' || query.type === 'supplier'
      ? { $in: [query.type, 'both'] }
      : query.type
  }
  if (query.tags) {
    const tagList = Array.isArray(query.tags) ? query.tags : (query.tags as string).split(',')
    filter.tags = { $in: tagList }
  }
  return { filter, searched }
}
