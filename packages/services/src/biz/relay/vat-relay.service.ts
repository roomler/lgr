import { lookupCompany, normalizeVatNumber, takesEuCheck, type CompanyInfo } from '../company-lookup.service.js'

/**
 * B37 (FR-20): global checks one EU VAT number for a master, with its own key for the live service,
 * which a master never holds (D-12). Global only. Built like the mail and documents relays:
 * - **the server must be one of the org's**, and not under a clone alarm;
 * - **only the EU check**: a Bulgarian EIK or BG VAT number is read from the public registry by the
 *   server itself, so this route refuses one rather than check it;
 * - **the same lookup global's own clerk runs** (`lookupCompany`), so whatever that path caches or
 *   limits applies to a relayed check as well;
 * - **the answer is the lookup's result**, field by field, and nothing of global's configuration.
 *
 * ⚠ Never 404 of its own: a 404 here means this cloud does not have the route (an older one).
 */

export interface VatRelayBody {
  orgId: string
  vatNumber: string
}

/** The result as the relay answers it: the lookup's own fields, by name, so nothing else rides along. */
export type RelayedCompany = Pick<CompanyInfo, 'companyName' | 'taxNumber' | 'vatNumber' | 'isValid' | 'address'>

export type VatRelayAnswer =
  | { status: 200; body: { company: RelayedCompany } }
  | { status: 403 | 409 | 422 | 503; body: { code: string; message: string } }

function refuse(status: 403 | 409 | 422 | 503, code: string, message: string): VatRelayAnswer {
  return { status, body: { code, message } }
}

/** The lookup's result, its fields named one by one. */
export function relayedCompany(c: CompanyInfo): RelayedCompany {
  const out: RelayedCompany = { companyName: c.companyName, taxNumber: c.taxNumber, vatNumber: c.vatNumber, isValid: c.isValid }
  if (c.address) out.address = { street: c.address.street, city: c.address.city, postalCode: c.address.postalCode, country: c.address.country }
  return out
}

export async function relayVatLookup(node: any, body: VatRelayBody): Promise<VatRelayAnswer> {
  if (node.cloneAlarm?.at) return refuse(409, 'clone_alarm', 'Another machine is connected as this server: nothing is relayed until an administrator registers the real one again.')
  if (!(node.orgIds ?? []).some((id: unknown) => String(id) === body.orgId)) return refuse(403, 'org_not_on_node', 'This server does not serve that organization.')
  if (!takesEuCheck(body.vatNumber)) return refuse(422, 'not_eu_vat', 'Only an EU VAT number is checked through lgrai.app. A Bulgarian number is checked by the server itself.')
  const company = await lookupCompany(normalizeVatNumber(body.vatNumber))
  if (!company.isValid && company.unavailable) return refuse(503, 'lookup_unavailable', 'EU VAT numbers cannot be checked on lgrai.app right now.')
  return { status: 200, body: { company: relayedCompany(company) } }
}
