import { describe, it, expect } from 'bun:test'
import { linkedOrgOf, orgLinkStep, withoutOrgLink } from 'ui-shared/session/org-link'
import { safeReturnPath, signInPath } from 'ui-shared/nav/return-path'
import type { OrgChoice } from 'ui-shared/session/useOrgSession'

/**
 * #1447: a link that names its org (`?orgId=`): the licence grace mail's pay link opens billing FOR THAT ORG. The tab
 * moves into it only for an Administrator of it; anyone else stays, and the page says so.
 */

const A = '6b2890aa00000000000000aa'
const B = '6b2890bb00000000000000bb'
const choice = (orgId: string, more: Partial<OrgChoice> = {}): OrgChoice =>
  ({ orgId, name: orgId, slug: orgId, role: 'admin', current: false, ...more })

describe('linkedOrgOf: which pages take an org from a link', () => {
  it('billing, with an org id', () => {
    expect(linkedOrgOf('/settings/billing', { orgId: A })).toBe(A)
    expect(linkedOrgOf('/settings/billing/', { orgId: A.toUpperCase() })).toBe(A)
    expect(linkedOrgOf('/settings/billing', { orgId: [A, B] })).toBe(A)
  })

  it('no other page, and nothing that is not an org id', () => {
    expect(linkedOrgOf('/settings/users', { orgId: A })).toBeNull()
    expect(linkedOrgOf('/apps', { orgId: A })).toBeNull()
    expect(linkedOrgOf('/settings/billing', {})).toBeNull()
    for (const bad of ['', 'x', `${A}0`, `{"id":"${A}"}`, '../../admin', null]) expect(linkedOrgOf('/settings/billing', { orgId: bad })).toBeNull()
    // `?org=` is the old dev handoff's, never this link's.
    expect(linkedOrgOf('/settings/billing', { org: A })).toBeNull()
  })
})

describe('orgLinkStep: an Administrator of the org is moved into it, anyone else stays', () => {
  it('the tab already in it: nothing to do', () => {
    expect(orgLinkStep(A, [], A)).toEqual({ kind: 'here' })
    expect(orgLinkStep(A, [choice(A, { current: true })], null)).toEqual({ kind: 'here' })
  })

  it('an Administrator of it, the tab in another org: moved into it', () => {
    expect(orgLinkStep(A, [choice(B, { current: true, administrator: true }), choice(A, { administrator: true })], B)).toEqual({ kind: 'switch', orgId: A })
    // A person signed in with no org entered yet too.
    expect(orgLinkStep(A, [choice(A, { administrator: true })], null)).toEqual({ kind: 'switch', orgId: A })
  })

  it('a member who is no Administrator there stays, whatever the role is called', () => {
    // `role` is display only: a role NAMED "admin" that is not the Administrator moves nobody.
    expect(orgLinkStep(A, [choice(A, { role: 'admin' })], B)).toEqual({ kind: 'refuse', reason: 'not_administrator' })
    expect(orgLinkStep(A, [choice(A, { role: 'manager', administrator: false })], B)).toEqual({ kind: 'refuse', reason: 'not_administrator' })
  })

  it('an org the person is not in, or one its server keeps (B29): stays', () => {
    expect(orgLinkStep(A, [choice(B, { administrator: true })], B)).toEqual({ kind: 'refuse', reason: 'not_member' })
    expect(orgLinkStep(A, [choice(A, { administrator: true, keptOnServer: true })], B)).toEqual({ kind: 'refuse', reason: 'kept_on_server' })
  })
})

describe('the link survives a sign-in, and is dropped once followed', () => {
  it('a return path keeps `orgId` (it drops only the old handoff\'s `org` and `token`)', () => {
    expect(safeReturnPath(`/settings/billing?orgId=${A}`)).toBe(`/settings/billing?orgId=${A}`)
    expect(signInPath(`/settings/billing?orgId=${A}`)).toContain(encodeURIComponent(`/settings/billing?orgId=${A}`))
  })

  it('withoutOrgLink keeps the rest of the query', () => {
    expect(withoutOrgLink({ orgId: A, success: '1' })).toEqual({ success: '1' })
  })
})
