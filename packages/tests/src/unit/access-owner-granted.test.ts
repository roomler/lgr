import { describe, it, expect } from 'bun:test'
import {
  ALL, CAPABILITIES, EDITOR_FEATURES, OWNER_GRANTED, ROLE_TEMPLATES, can, grantOfRole, isOwnerGranted, ownerGrantedOf,
  sameGrant, templateDefaults, templateGrant, type CapabilityId,
} from 'config/access'

/**
 * FR-13.26 P2 (owner, 2026-12-13): `backup.restore` is owner-granted. `all` does not hold it, no template ships it, and
 * a role holds it only where the org's owner gave it, the Administrator's included, beside `all: true`.
 */

const RESTORE = 'backup.restore' as CapabilityId

describe('an owner-granted capability', () => {
  it('is in the catalogue, and the only one so far', () => {
    expect(CAPABILITIES.has(RESTORE)).toBe(true)
    expect([...OWNER_GRANTED]).toEqual([RESTORE])
    expect(isOwnerGranted(RESTORE)).toBe(true)
    expect(isOwnerGranted('backup.view')).toBe(false)
  })

  it('is not part of what `all` holds, while every other capability is', () => {
    expect(can(ALL, RESTORE)).toBe(false)
    expect(can({ all: true }, [RESTORE])).toBe(false)
    expect([...CAPABILITIES].filter(c => !can(ALL, c as CapabilityId))).toEqual([RESTORE])
    // A list with another capability in it is still held by `all`, and an empty list as before.
    expect(can(ALL, [RESTORE, 'roles.edit'])).toBe(true)
    expect(can(ALL, [])).toBe(true)
  })

  it('is held by the Administrator role only when that role carries it beside `all`', () => {
    const plain = grantOfRole({ all: true, isBuiltin: true, templateKey: 'admin', caps: [] })
    expect(plain).toBe(ALL)
    const given = grantOfRole({ all: true, isBuiltin: true, templateKey: 'admin', caps: [RESTORE, 'sales-docs.view'] })
    expect(given.all).toBe(true)
    expect(can(given, RESTORE)).toBe(true)
    expect(can(given, 'payroll-runs.approve')).toBe(true)
    // Nothing else of the stored `caps` reaches an `all` grant: it is the owner-granted ones only.
    expect(ownerGrantedOf(given)).toEqual([RESTORE])
    expect(sameGrant(given, ALL)).toBe(false)
    expect(sameGrant(given, grantOfRole({ all: true, caps: [RESTORE] }))).toBe(true)
  })

  it('leaves an unedited built-in role on its template, and adds itself to it', () => {
    const accountant = ROLE_TEMPLATES.find(t => t.key === 'accountant')!
    const template = templateGrant(accountant.key)
    // Stored caps that drifted from the template are not what an unedited built-in role grants: the template is.
    const role = { isBuiltin: true, edited: false, templateKey: accountant.key, caps: ['sales-docs.view', RESTORE] }
    const grant = grantOfRole(role)
    expect(can(grant, RESTORE)).toBe(true)
    expect(sameGrant({ caps: new Set([...(grant.all ? [] : grant.caps)].filter(c => c !== RESTORE)) }, template)).toBe(true)
  })

  it('is shipped by no template, as its grant or as what a new role starts with', () => {
    for (const t of ROLE_TEMPLATES) {
      expect([t.key, can(templateGrant(t.key), RESTORE), can(templateDefaults(t.key), RESTORE)]).toEqual([t.key, false, false])
    }
  })

  it('has no level in the role editor: it is a switch of its own', () => {
    expect(EDITOR_FEATURES.some(f => f.id === 'backup')).toBe(false)
  })
})
