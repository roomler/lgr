import { describe, it, expect } from 'bun:test'
import type { RouteLocationNormalized } from 'vue-router'
import { followOrgLink, type OrgLinkDeps } from '../../../web/src/modules/portal/follow-org-link'
import type { OrgChoice } from 'ui-shared/session/useOrgSession'

/**
 * #1455 (a follow-up of #1447): the router's step that follows a link naming its org (`?orgId=`, the grace mail's pay
 * link), walked path by path with a fake browser: signed out, the tab already there, a refusal for each reason, a busy
 * tab, a failed read or switch, and the switch itself. `orgLinkStep`, the decision it asks, is `unit/org-link.test.ts`'s.
 */

const A = '6b2890aa00000000000000aa'
const B = '6b2890bb00000000000000bb'

const choice = (orgId: string, more: Partial<OrgChoice> = {}): OrgChoice =>
  ({ orgId, name: orgId, slug: orgId, role: 'Administrator', current: false, ...more })

function route(query: Record<string, string>, path = '/settings/billing', hash = ''): RouteLocationNormalized {
  const search = new URLSearchParams(query).toString()
  return { path, query, hash, fullPath: `${path}${search ? `?${search}` : ''}${hash}` } as unknown as RouteLocationNormalized
}

/** A browser: signed in to `current`, with `orgs`; every switch and page load is kept. */
function browser(over: Partial<OrgLinkDeps> & { orgs?: OrgChoice[] } = {}) {
  const did = { switched: [] as string[], loaded: [] as string[], asked: 0 }
  const deps: OrgLinkDeps = {
    token: () => 'token',
    currentOrgId: () => B,
    myOrgs: async () => { did.asked++; return over.orgs ?? [choice(B, { current: true }), choice(A, { administrator: true })] },
    blocked: () => null,
    switchTo: async (id: string) => { did.switched.push(id) },
    signIn: (returnTo: string) => `/auth/login?next=${encodeURIComponent(returnTo)}`,
    load: (href: string) => { did.loaded.push(href) },
    ...over,
  }
  return { deps, did }
}

const stayed = (reason?: string, query: Record<string, string> = {}) => ({
  path: '/settings/billing',
  query: reason ? { ...query, orgLink: reason } : query,
  hash: '',
  replace: true,
})

describe('followOrgLink: a link naming its org, path by path', () => {
  it('names no org (another page, or no orgId): nothing to follow, nothing read', async () => {
    const { deps, did } = browser()
    expect(await followOrgLink(route({ orgId: A }, '/settings/users'), deps)).toBeNull()
    expect(await followOrgLink(route({}), deps)).toBeNull()
    expect(did).toEqual({ switched: [], loaded: [], asked: 0 })
  })

  it('signed out: to the sign-in, which comes back to the link with its orgId', async () => {
    const { deps, did } = browser({ token: () => '' })
    const to = await followOrgLink(route({ orgId: A }), deps)
    expect(to).toBe(`/auth/login?next=${encodeURIComponent(`/settings/billing?orgId=${A}`)}`)
    expect(did.asked).toBe(0)
  })

  it('the tab is in that org already: the parameter is dropped, the rest of the query kept, no switch', async () => {
    const { deps, did } = browser({ currentOrgId: () => A.toUpperCase() })
    expect(await followOrgLink(route({ orgId: A, tab: 'plan' }), deps)).toEqual(stayed(undefined, { tab: 'plan' }))
    expect(did).toEqual({ switched: [], loaded: [], asked: 0 })
    // The person's list says it is the current org (the token named none): the same.
    const listed = browser({ currentOrgId: () => null, orgs: [choice(A, { current: true, administrator: true })] })
    expect(await followOrgLink(route({ orgId: A }), listed.deps)).toEqual(stayed())
    expect(listed.did.switched).toEqual([])
  })

  it('refused for each reason: not a member, not an Administrator, kept on its server; the tab stays and the page says why', async () => {
    for (const [orgs, reason] of [
      [[choice(B, { current: true })], 'not_member'],
      [[choice(B, { current: true }), choice(A, { role: 'Manager' })], 'not_administrator'],
      // A role NAMED like the Administrator moves nobody: only `administrator` (the role's `all`) does.
      [[choice(B, { current: true }), choice(A, { role: 'admin' })], 'not_administrator'],
      [[choice(B, { current: true }), choice(A, { administrator: true, keptOnServer: true })], 'kept_on_server'],
    ] as const) {
      const { deps, did } = browser({ orgs: [...orgs] })
      expect(await followOrgLink(route({ orgId: A }), deps)).toEqual(stayed(reason))
      expect(did.switched).toEqual([])
      expect(did.loaded).toEqual([])
    }
  })

  it('busy (a sale or a printer this tab holds): the tab stays, never switched', async () => {
    const { deps, did } = browser({ blocked: () => 'switch.saleInProgress' })
    expect(await followOrgLink(route({ orgId: A }), deps)).toEqual(stayed('busy'))
    expect(did.switched).toEqual([])
    expect(did.loaded).toEqual([])
  })

  it('failed: the orgs could not be read, or the server refused the switch; the tab stays', async () => {
    const unread = browser({ myOrgs: async () => { throw new Error('network') } })
    expect(await followOrgLink(route({ orgId: A }), unread.deps)).toEqual(stayed('failed'))
    expect(unread.did.switched).toEqual([])

    const refused = browser({ switchTo: async () => { throw new Error('403') } })
    expect(await followOrgLink(route({ orgId: A }), refused.deps)).toEqual(stayed('failed'))
    expect(refused.did.loaded).toEqual([])
  })

  it('an Administrator there: the tab switches, then loads the page afresh without the parameter', async () => {
    const { deps, did } = browser()
    expect(await followOrgLink(route({ orgId: A, tab: 'plan' }, '/settings/billing', '#pay'), deps)).toBe(false)
    expect(did.switched).toEqual([A])
    expect(did.loaded).toEqual(['/settings/billing?tab=plan#pay'])
  })
})
