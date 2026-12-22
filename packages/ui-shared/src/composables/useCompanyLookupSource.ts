import { ref, watch, type Ref } from 'vue'
import { COMPANY_LOOKUP_SOURCES, DEFAULT_COMPANY_LOOKUP_SOURCE, type CompanyLookupSource } from 'config/company-lookup-sources'
import { jwtUserId, orgIdFromStorage } from './useStorageIdentity'

/**
 * Where a Bulgarian company is looked up by its EIK (#1497): the Commercial Register, or eik.bg, which has a
 * monthly limit. The person's last choice is kept, `lgr:company-lookup-source:<userId>:<orgId>`, and holds on the contact
 * page and in the contact dialog alike.
 */
const storageKey = () => `lgr:company-lookup-source:${jwtUserId()}:${orgIdFromStorage()}`

export function readCompanyLookupSource(): CompanyLookupSource {
  try {
    const stored = localStorage.getItem(storageKey())
    return COMPANY_LOOKUP_SOURCES.find(s => s === stored) ?? DEFAULT_COMPANY_LOOKUP_SOURCE
  } catch {
    // Storage is closed to the page (a private window): the default, for this visit.
    return DEFAULT_COMPANY_LOOKUP_SOURCE
  }
}

export function useCompanyLookupSource(): Ref<CompanyLookupSource> {
  const source = ref<CompanyLookupSource>(readCompanyLookupSource())
  watch(source, (chosen) => {
    try {
      localStorage.setItem(storageKey(), chosen)
    } catch {
      // Not kept past this visit; the choice still holds on the open form.
    }
  })
  return source
}
