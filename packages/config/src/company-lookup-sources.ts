/**
 * Where a Bulgarian company is looked up by its EIK (#1497): the Commercial Register, the official source, or eik.bg,
 * which has a monthly limit. One list for the route, the lookup and the dropdown.
 */
export const COMPANY_LOOKUP_SOURCES = ['registryagency.bg', 'eik.bg'] as const
export type CompanyLookupSource = (typeof COMPANY_LOOKUP_SOURCES)[number]

/** Asked when nobody chose: a person's first time, and a client that sends no source (owner, 2026-12-22). */
export const DEFAULT_COMPANY_LOOKUP_SOURCE: CompanyLookupSource = 'registryagency.bg'
