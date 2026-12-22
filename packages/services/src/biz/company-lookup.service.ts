import { config } from 'config'
import { DEFAULT_COMPANY_LOOKUP_SOURCE, type CompanyLookupSource } from 'config/company-lookup-sources'
import { logger } from '../logger/logger.js'
import { fetchWithTimeout } from './outbound-fetch.js'
import { parseEikBgPage, parseRegisterDeed } from './company-lookup-bg.js'

type LookupFetch = (url: string, init?: RequestInit) => Promise<Response>

/** FR-20.53: a registry lookup is a convenience; 10 s, then the form carries on without it. */
const liveFetch: LookupFetch = (url, init) => fetchWithTimeout(url, init, { timeoutMs: 10_000 })
let lookupFetch: LookupFetch = liveFetch

/**
 * B37: the one outbound call of a lookup, the seam a test's double stands in (no test reaches the
 * live services). Called with nothing, it puts the live call back.
 */
export function resetLookupFetch(fn: LookupFetch = liveFetch): void {
  lookupFetch = fn
}

export interface CompanyInfo {
  companyName: string
  taxNumber: string
  vatNumber: string
  address?: {
    street: string
    city: string
    postalCode: string
    country: string
  }
  isValid: boolean
  /**
   * The EU check could not run here (no VerifyVAT key: an on-prem server has none, FR-20 D-12), or
   * the service checked nothing (a refused key, a quota, its own failure, a call that failed).
   * Not found is then unknown, and the route says so rather than "Company not found".
   */
  unavailable?: boolean
  /**
   * Why a Bulgarian source gave no company (#1497), so the form names the other one: it could not answer, or the
   * register, which holds traders and not schools or municipalities, does not have the number (`unavailable` unset).
   */
  reason?: 'eik_bg_unavailable' | 'registry_unavailable' | 'not_in_registry'
}

const EMPTY: CompanyInfo = { companyName: '', taxNumber: '', vatNumber: '', isValid: false }

// Map country prefix to verifyvat.com type ID
const VAT_TYPE_MAP: Record<string, string> = {
  AT: 'at_vat', BE: 'be_vat', BG: 'bg_vat', CY: 'cy_vat', CZ: 'cz_vat',
  DE: 'de_vat', DK: 'dk_vat', EE: 'ee_vat', EL: 'gr_vat', ES: 'es_vat',
  FI: 'fi_vat', FR: 'fr_vat', HR: 'hr_vat', HU: 'hu_vat', IE: 'ie_vat',
  IT: 'it_vat', LT: 'lt_vat', LU: 'lu_vat', LV: 'lv_vat', MT: 'mt_vat',
  NL: 'nl_vat', PL: 'pl_vat', PT: 'pt_vat', RO: 'ro_vat', SE: 'se_vat',
  SI: 'si_vat', SK: 'sk_vat', GB: 'gb_vat', XI: 'xi_vat',
}

const EU_PREFIXES = Object.keys(VAT_TYPE_MAP)

function detectCountryPrefix(value: string): { prefix: string; number: string } | null {
  const upper = value.trim().toUpperCase()
  for (const p of EU_PREFIXES) {
    if (upper.startsWith(p)) return { prefix: p, number: upper.slice(p.length) }
  }
  return null
}

/** A number as the EU check sends it: upper case, without spaces, dots and dashes. */
export function normalizeVatNumber(value: string): string {
  return value.trim().toUpperCase().replace(/[\s.-]/g, '')
}

/**
 * B37: whether a number takes the EU check, an EU country prefix other than BG. A Bulgarian EIK or
 * BG VAT number is read from the public registry by whoever holds the record, never through the cloud.
 */
export function takesEuCheck(value: string): boolean {
  const detected = detectCountryPrefix(normalizeVatNumber(value))
  return !!detected && detected.prefix !== 'BG'
}

// ----- Bulgaria: eik.bg, or the Commercial Register (#1497) -----

const EIK_BG_URL = 'https://eik.bg/eik'
const REGISTER_URL = 'https://portal.registryagency.bg/CR/api/Deeds'

/**
 * One Bulgarian number, asked of one source. `unavailable` when the source did not answer about it: a limit (the
 * register refuses with a 429 after about five calls in a row), a failure of its own, a page that is not the number's.
 */
export async function lookupBulgaria(eik: string, source: CompanyLookupSource = DEFAULT_COMPANY_LOOKUP_SOURCE): Promise<CompanyInfo> {
  const cleaned = eik.replace(/\D/g, '')
  if (cleaned.length < 9 || cleaned.length > 13) return { ...EMPTY }
  const register = source === 'registryagency.bg'
  const unavailable: CompanyInfo = { ...EMPTY, unavailable: true, reason: register ? 'registry_unavailable' : 'eik_bg_unavailable' }

  try {
    const resp = await lookupFetch(`${register ? REGISTER_URL : EIK_BG_URL}/${cleaned}`, {
      headers: { 'Accept': register ? 'application/json' : 'text/html,application/xhtml+xml', 'User-Agent': 'LGR-ERP/1.0' },
    })
    const notFound: CompanyInfo = register ? { ...EMPTY, reason: 'not_in_registry' } : { ...EMPTY }
    if (resp.status === 404) return notFound
    if (!resp.ok) {
      logger.warn({ source, status: resp.status }, 'A company lookup was refused')
      return unavailable
    }
    const body = await resp.text()
    // The register answers a number it does not hold with a 200 and nothing in it.
    if (register && !body.trim()) return notFound
    const company = register ? parseRegisterDeed(JSON.parse(body), cleaned) : parseEikBgPage(body, cleaned)
    if (!company) {
      logger.warn({ source }, 'A company lookup answered something other than the company')
      return unavailable
    }
    if (!company.companyName) return { ...EMPTY }
    return { ...company, taxNumber: cleaned, vatNumber: `BG${cleaned}`, isValid: true }
  } catch (err) {
    logger.error({ err, source }, 'A company lookup failed')
    return unavailable
  }
}

// ----- EU VAT adapter: verifyvat.com -----

/**
 * B37: a VerifyVAT answer that checked nothing: a refused key (401, 403), a spent quota (429), or a
 * failure of the service's own (5xx). A 400, 404 or 422 is its answer about the number, its own no.
 */
const notChecked = (status: number) => status === 401 || status === 403 || status === 429 || status >= 500

export async function lookupEU(vatNumber: string): Promise<CompanyInfo> {
  const token = config.companyLookup.verifyVatToken
  if (!token) {
    logger.warn('VERIFYVAT_TOKEN not configured')
    return { ...EMPTY, unavailable: true }
  }

  const cleaned = normalizeVatNumber(vatNumber)
  const detected = detectCountryPrefix(cleaned)
  if (!detected) return { ...EMPTY }

  const vatType = VAT_TYPE_MAP[detected.prefix]
  if (!vatType) return { ...EMPTY }

  try {
    const resp = await lookupFetch(config.companyLookup.verifyVatUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': token,
      },
      body: JSON.stringify({ type: vatType, id: cleaned }),
    })

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      logger.error(`verifyvat.com returned ${resp.status}: ${errText}`)
      return notChecked(resp.status) ? { ...EMPTY, unavailable: true } : { ...EMPTY }
    }

    const data = await resp.json() as any
    if (!data.success) {
      logger.warn(`verifyvat.com lookup not successful: ${data.message || data.code}`)
      return { ...EMPTY }
    }

    const entity = data.data?.entity
    const process = data.data?.process
    const isConfirmed = process?.output?.outcome === 'confirmed'

    // Extract company name from entity.names array
    const names = entity?.names || []
    const legalName = names.find((n: any) => n.kind === 'legal')
    const companyName = legalName?.value || names[0]?.value || ''

    // Extract address from entity.addresses array
    let address: CompanyInfo['address']
    const addresses = entity?.addresses || []
    const legalAddr = addresses.find((a: any) => a.kind === 'legal') || addresses[0]
    if (legalAddr) {
      const comp = legalAddr.components || {}
      const normalized = legalAddr.normalized || {}
      const lines = normalized.lines || []

      // Try to parse from normalized lines
      const streetLine = lines[0] || legalAddr.value?.split(',')[0] || ''
      const cityLine = lines.length > 1 ? lines.slice(1, -1).join(', ') : ''
      // Extract postal code from city line (e.g., "AT-1020 Wien")
      const pcMatch = cityLine.match(/(?:[A-Z]{2}-)?(\d{4,6})\s+(.+)/)

      address = {
        street: comp.street || streetLine,
        city: comp.locality || (pcMatch ? pcMatch[2] : cityLine),
        postalCode: comp.postcode || (pcMatch ? pcMatch[1] : ''),
        country: comp.countryCode || detected.prefix,
      }
    }

    // When VAT is confirmed but no address returned (partial coverage), set country from prefix
    if (!address && isConfirmed) {
      address = {
        street: '',
        city: '',
        postalCode: '',
        country: detected.prefix,
      }
    }

    return {
      companyName,
      taxNumber: detected.number,
      vatNumber: cleaned,
      address,
      isValid: isConfirmed,
    }
  } catch (err) {
    logger.error({ err }, 'verifyvat.com lookup failed')
    return { ...EMPTY, unavailable: true }
  }
}

// ----- Main entry point -----

/**
 * A Bulgarian number by the source the person chose. The register's answer is final. What eik.bg does not have is
 * asked of the EU check too, as before; when neither could say, the answer is eik.bg's "unavailable", so the person
 * is sent to the other source.
 */
async function lookupBulgarianCompany(eik: string, source: CompanyLookupSource): Promise<CompanyInfo> {
  const bg = await lookupBulgaria(eik, source)
  if (bg.isValid || source === 'registryagency.bg') return bg
  const eu = await lookupEU(`BG${eik}`)
  if (eu.isValid) return eu
  return bg.unavailable || eu.unavailable ? { ...EMPTY, unavailable: true, reason: 'eik_bg_unavailable' } : { ...EMPTY }
}

/** `source` is where a Bulgarian number is looked up; an EU number has one source and ignores it. */
export async function lookupCompany(vatOrTaxNumber: string, source: CompanyLookupSource = DEFAULT_COMPANY_LOOKUP_SOURCE): Promise<CompanyInfo> {
  const value = vatOrTaxNumber.trim()
  if (!value) return { ...EMPTY }

  const detected = detectCountryPrefix(value)
  if (detected?.prefix === 'BG') return lookupBulgarianCompany(detected.number.replace(/\D/g, ''), source)
  if (detected) return lookupEU(value)

  // No prefix: a Bulgarian EIK (digits only).
  if (/^\d{9,13}$/.test(value)) return lookupBulgarianCompany(value, source)

  // Unknown format: the EU check as it is.
  return lookupEU(value)
}
