/**
 * Where a Bulgarian company is looked up by its EIK (#1497): eik.bg, which has a monthly limit, or the Commercial
 * Register. One list for the route, the lookup and the dropdown; the first is what an older client gets.
 */
export const COMPANY_LOOKUP_SOURCES = ['eik.bg', 'registryagency.bg'] as const
export type CompanyLookupSource = (typeof COMPANY_LOOKUP_SOURCES)[number]
