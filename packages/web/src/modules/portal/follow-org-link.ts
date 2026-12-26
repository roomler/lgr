import type { RouteLocationNormalized, RouteLocationRaw } from 'vue-router'
import { signInHref } from 'ui-shared/nav/navigate'
import { claims, getOrg, getToken } from 'ui-shared/session/session'
import { fetchMyOrgs, switchOrg, type OrgChoice } from 'ui-shared/session/useOrgSession'
import { switchBlockedBy } from 'ui-shared/session/switch-guards'
import { ORG_LINK_REFUSED_PARAM, linkedOrgOf, orgLinkStep, withoutOrgLink, type OrgLinkRefusal } from 'ui-shared/session/org-link'

/**
 * What following a link reads and does in the browser: the tab's session, the person's orgs, the switch and the page
 * load. A parameter of `followOrgLink` only so a unit test (`unit/follow-org-link.test.ts`, #1455) walks every path
 * with fakes: Bun's `mock.module` would replace these modules for the whole test process.
 */
export interface OrgLinkDeps {
  /** This tab's token, or '' / null signed out. */
  token: () => string | null
  /** This tab's org (the token's, else the session's). */
  currentOrgId: () => string | null
  /** The person's orgs (`/auth/orgs`). */
  myOrgs: () => Promise<readonly OrgChoice[]>
  /** Why this tab must not switch now (`switch-guards.ts`), or null. */
  blocked: () => string | null
  /** Move this tab's session into the org (`switchOrg`). */
  switchTo: (orgId: string) => Promise<unknown>
  /** Where a signed-out tab signs in, coming back to `returnTo`. */
  signIn: (returnTo: string) => string
  /** Load the page afresh in the new session. */
  load: (href: string) => void
}

const inTheBrowser: OrgLinkDeps = {
  token: getToken,
  currentOrgId: () => claims()?.orgId ?? getOrg()?.id ?? null,
  myOrgs: async () => (await fetchMyOrgs()).orgs,
  blocked: switchBlockedBy,
  switchTo: switchOrg,
  signIn: signInHref,
  load: href => window.location.assign(href),
}

/**
 * #1447: follow a link that names its org (`?orgId=`, `ui-shared/session/org-link.ts`), before any page is decided.
 *
 * - null: the route names no org; the guard goes on as ever.
 * - a location: go there instead (the sign-in, coming back to the link; or the page without the parameter, with
 *   `?orgLink=<reason>` when the tab stayed in its org).
 * - false: the tab was moved into the org, and the page is loaded afresh in it (`window.location`), as the org menu
 *   and the org picker do, so every store starts from the new session.
 */
export async function followOrgLink(to: RouteLocationNormalized, deps: OrgLinkDeps = inTheBrowser): Promise<RouteLocationRaw | false | null> {
  const orgId = linkedOrgOf(to.path, to.query)
  if (!orgId) return null
  // Signed out: sign in, and come back to the link (`?next=` keeps `orgId`).
  if (!deps.token()) return deps.signIn(to.fullPath)
  const rest = withoutOrgLink(to.query) as Record<string, string>
  const stay = (reason?: OrgLinkRefusal): RouteLocationRaw => ({
    path: to.path,
    query: reason ? { ...rest, [ORG_LINK_REFUSED_PARAM]: reason } : rest,
    hash: to.hash,
    replace: true,
  })
  const current = deps.currentOrgId()
  if (current && String(current).toLowerCase() === orgId) return stay()
  let step
  try {
    step = orgLinkStep(orgId, await deps.myOrgs(), current)
  } catch {
    return stay('failed')
  }
  if (step.kind === 'here') return stay()
  if (step.kind === 'refuse') return stay(step.reason)
  // A sale in progress or a printer this tab bridges is never dropped by a link: the org menu refuses it too.
  if (deps.blocked()) return stay('busy')
  try {
    await deps.switchTo(step.orgId)
  } catch {
    return stay('failed')
  }
  const search = new URLSearchParams(rest).toString()
  deps.load(`${to.path}${search ? `?${search}` : ''}${to.hash}`)
  return false
}
