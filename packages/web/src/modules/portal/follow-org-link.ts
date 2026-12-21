import type { RouteLocationNormalized, RouteLocationRaw } from 'vue-router'
import { signInHref } from 'ui-shared/nav/navigate'
import { claims, getOrg, getToken } from 'ui-shared/session/session'
import { fetchMyOrgs, switchOrg } from 'ui-shared/session/useOrgSession'
import { switchBlockedBy } from 'ui-shared/session/switch-guards'
import { ORG_LINK_REFUSED_PARAM, linkedOrgOf, orgLinkStep, withoutOrgLink, type OrgLinkRefusal } from 'ui-shared/session/org-link'

/**
 * #1447: follow a link that names its org (`?orgId=`, `ui-shared/session/org-link.ts`), before any page is decided.
 *
 * - null: the route names no org; the guard goes on as ever.
 * - a location: go there instead (the sign-in, coming back to the link; or the page without the parameter, with
 *   `?orgLink=<reason>` when the tab stayed in its org).
 * - false: the tab was moved into the org, and the page is loaded afresh in it (`window.location`), as the org menu
 *   and the org picker do, so every store starts from the new session.
 */
export async function followOrgLink(to: RouteLocationNormalized): Promise<RouteLocationRaw | false | null> {
  const orgId = linkedOrgOf(to.path, to.query)
  if (!orgId) return null
  // Signed out: sign in, and come back to the link (`?next=` keeps `orgId`).
  if (!getToken()) return signInHref(to.fullPath)
  const rest = withoutOrgLink(to.query) as Record<string, string>
  const stay = (reason?: OrgLinkRefusal): RouteLocationRaw => ({
    path: to.path,
    query: reason ? { ...rest, [ORG_LINK_REFUSED_PARAM]: reason } : rest,
    hash: to.hash,
    replace: true,
  })
  const current = claims()?.orgId ?? getOrg()?.id ?? null
  if (current && String(current).toLowerCase() === orgId) return stay()
  let step
  try {
    step = orgLinkStep(orgId, (await fetchMyOrgs()).orgs, current)
  } catch {
    return stay('failed')
  }
  if (step.kind === 'here') return stay()
  if (step.kind === 'refuse') return stay(step.reason)
  // A sale in progress or a printer this tab bridges is never dropped by a link: the org menu refuses it too.
  if (switchBlockedBy()) return stay('busy')
  try {
    await switchOrg(step.orgId)
  } catch {
    return stay('failed')
  }
  const search = new URLSearchParams(rest).toString()
  window.location.assign(`${to.path}${search ? `?${search}` : ''}${to.hash}`)
  return false
}
