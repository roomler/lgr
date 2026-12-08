import { config, nodeRole } from 'config'
import { logger } from '../../logger/logger.js'
import { lookupCompany, normalizeVatNumber, takesEuCheck, type CompanyInfo } from '../company-lookup.service.js'
import { isLinkedMaster } from '../node/link.js'
import { tunnelReach } from '../node/server-status.js'
import { fetchWithTimeout } from '../outbound-fetch.js'
import { readNodeToken } from './outbox-worker.js'

/**
 * B37 (FR-20): global checks one EU VAT number for a master, with its own key for the live service,
 * which a master never holds (D-12). Global only. Built like the mail and documents relays:
 * - **the server must be one of the org's**, and not under a clone alarm;
 * - **only on a link at Full**: the number is the org's data, sent on to a service outside, and a
 *   server at Control sends no data. The level alone decides: there is no switch of its own;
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
  if (node.linkLevel !== 'full') return refuse(403, 'relay_disabled', "Checking EU VAT numbers through lgrai.app is off for this server: its link is not at the level Full. An admin of the organization registers it again at Full, with a code from lgrai.app's Servers page.")
  if (!takesEuCheck(body.vatNumber)) return refuse(422, 'not_eu_vat', 'Only an EU VAT number is checked through lgrai.app. A Bulgarian number is checked by the server itself.')
  const company = await lookupCompany(normalizeVatNumber(body.vatNumber))
  if (!company.isValid && company.unavailable) return refuse(503, 'lookup_unavailable', 'EU VAT numbers cannot be checked on lgrai.app right now.')
  return { status: 200, body: { company: relayedCompany(company) } }
}

/**
 * The server's half: why a linked server could not have an answer for an EU number. The 503 and its
 * code `lookup_unavailable` stay what they were for a client that knows only those, and `reason` says
 * which case it is. `cloud_unreachable` and `cloud_too_old` are the words B29 uses for its relay.
 * `link_not_full`: the link is at Control, which carries no data, as this server knows it or as the
 * cloud answers (403 `relay_disabled`).
 */
export type VatLookupReason = 'not_linked' | 'link_not_full' | 'cloud_unreachable' | 'cloud_too_old' | 'cloud_lookup_unavailable'

/** The words beside each reason, for a client that shows the API's own message. */
export const VAT_LOOKUP_UNAVAILABLE: Readonly<Record<VatLookupReason, string>> = {
  not_linked: 'This server is not linked to lgrai.app for this organization, so it cannot check EU VAT numbers. A Bulgarian EIK still can be.',
  link_not_full: "This server's link to lgrai.app is not at the level Full, so it cannot check EU VAT numbers. An admin of the organization registers the server again at Full, with a code from lgrai.app's Servers page. A Bulgarian EIK still can be.",
  cloud_unreachable: 'lgrai.app cannot be reached now, so EU VAT numbers cannot be checked. A Bulgarian EIK still can be.',
  cloud_too_old: 'lgrai.app does not check EU VAT numbers for servers yet. A Bulgarian EIK still can be.',
  cloud_lookup_unavailable: 'lgrai.app cannot check EU VAT numbers right now. A Bulgarian EIK still can be.',
}

/** Whether this process checks an EU VAT number through the cloud: a master with no key of its own. */
export function checksVatThroughCloud(): boolean {
  return nodeRole() === 'master' && !config.companyLookup.verifyVatToken
}

/**
 * Master: one EU number, checked by the cloud over this server's link with the supervisor's node
 * token. A server that is not linked asks nothing, nor does one whose link is not at Full or that
 * cannot learn its level (the supervisor's registration, as the status page reads it). The route never
 * answers 404 of its own, so a 404 is a cloud without it: the status says so, never a field of the answer.
 */
export async function lookupThroughCloud(orgId: string, vatNumber: string): Promise<{ company: RelayedCompany } | { reason: VatLookupReason }> {
  if (!isLinkedMaster()) return { reason: 'not_linked' }
  const level = (await tunnelReach(orgId)).linkLevel
  if (typeof level !== 'string') return { reason: 'not_linked' }
  if (level !== 'full') return { reason: 'link_not_full' }
  const token = readNodeToken(config.outbox.tokenFile)
  if (!token) return { reason: 'cloud_unreachable' }
  let res: Response
  try {
    res = await fetchWithTimeout(`${token.server}/api/node/v1/relay/vat-lookup`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ orgId, vatNumber: normalizeVatNumber(vatNumber) }),
    }, { timeoutMs: 15_000 })
  } catch (e: any) {
    logger.warn({ err: e?.message ?? String(e) }, 'The cloud could not be reached for a VAT lookup')
    return { reason: 'cloud_unreachable' }
  }
  if (res.status === 404) return { reason: 'cloud_too_old' }
  const body: any = await res.json().catch(() => {
    // Not JSON (a router's page, a proxy's 5xx): the status decides, and the warning below names it.
    return null
  })
  if (res.status === 200 && body?.company && typeof body.company === 'object') return { company: relayedCompany(body.company) }
  if (res.status === 503 && body?.code === 'lookup_unavailable') return { reason: 'cloud_lookup_unavailable' }
  if (res.status === 403 && body?.code === 'org_not_on_node') return { reason: 'not_linked' }
  if (res.status === 403 && body?.code === 'relay_disabled') return { reason: 'link_not_full' }
  logger.warn({ status: res.status, code: body?.code }, 'The cloud did not check a VAT number for this server')
  return { reason: 'cloud_unreachable' }
}
