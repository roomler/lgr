import type { OrgChoice } from './useOrgSession'

/**
 * #1447: a link that names the org it is for: `?orgId=<id>` on a page that takes one. The licence grace mail's pay
 * link (`grace-mail.service.ts#graceMailPayUrl`) is the first: Stripe acts on the tab's CURRENT org, so an admin of
 * several orgs who followed it from a tab in another would pay for the wrong one.
 *
 * The router (`web/src/router.ts`) follows it before any page is decided: the tab already in that org drops the
 * parameter; a person who is an Administrator there (`OrgChoice.administrator`, read from the role, never from its
 * name) is moved into it, as the org menu moves them (`switchOrg`); anyone else stays where they are, and the page
 * says the link was for another org. A person signed out signs in first and comes back to the link (`signInHref`).
 *
 * ⚠ Not `?org=`: that is the old dev handoff's, which `return-path.ts#safeReturnPath` drops from a return path, so a
 * sign-in would lose it, and the sign-in page reads `?org=` as an org's slug.
 *
 * Import-pure (types only), so a unit test reads the decision.
 */

export const ORG_LINK_PARAM = 'orgId'

/** What a page tells the person when the link's org was not entered: `?orgLink=<reason>`. */
export const ORG_LINK_REFUSED_PARAM = 'orgLink'

/** The pages a link may name an org on: billing only, the one that acts on the current org for its admins. */
export const ORG_LINK_PAGES: readonly string[] = ['/settings/billing']

const OBJECT_ID = /^[0-9a-f]{24}$/i

/** The org a link names on this page, or null: another page, no parameter, or not an org's id. */
export function linkedOrgOf(path: string, query: Record<string, unknown>): string | null {
  if (!ORG_LINK_PAGES.includes(path.replace(/\/+$/, ''))) return null
  const raw = query[ORG_LINK_PARAM]
  const id = Array.isArray(raw) ? raw[0] : raw
  return typeof id === 'string' && OBJECT_ID.test(id) ? id.toLowerCase() : null
}

/**
 * `busy`: this tab holds a sale or a printer it must not drop (`switch-guards.ts`, as the org menu asks); `failed`:
 * the orgs could not be read, or the server refused the switch.
 */
export type OrgLinkRefusal = 'not_member' | 'not_administrator' | 'kept_on_server' | 'busy' | 'failed'

export type OrgLinkStep =
  /** The tab is in the org already. */
  | { kind: 'here' }
  /** Move the tab into it. */
  | { kind: 'switch'; orgId: string }
  /** Stay in the current org; the page says why the link's org was not entered. */
  | { kind: 'refuse'; reason: OrgLinkRefusal }

/** What to do with a link to `orgId`, given the person's orgs and the tab's current one. */
export function orgLinkStep(orgId: string, orgs: readonly OrgChoice[], currentOrgId?: string | null): OrgLinkStep {
  if (currentOrgId && currentOrgId.toLowerCase() === orgId) return { kind: 'here' }
  const choice = orgs.find(o => String(o.orgId).toLowerCase() === orgId)
  if (!choice) return { kind: 'refuse', reason: 'not_member' }
  if (choice.current) return { kind: 'here' }
  // B29: a membership kept on its server is never entered here.
  if (choice.keptOnServer) return { kind: 'refuse', reason: 'kept_on_server' }
  if (!choice.administrator) return { kind: 'refuse', reason: 'not_administrator' }
  return { kind: 'switch', orgId: choice.orgId }
}

/** The query without the link's org: where the page lands once it was followed. */
export function withoutOrgLink(query: Record<string, unknown>): Record<string, unknown> {
  const { [ORG_LINK_PARAM]: _followed, ...rest } = query
  return rest
}
