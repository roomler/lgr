import { describe, it, expect } from 'bun:test'
import 'db/models'
import { tenantCollections } from 'services/biz/backup/backup-bundle.service'
import { BOUNDED_RESTORE_DATA, BOUNDED_RESTORE_KEEPS, keptByBoundedRestore } from 'services/biz/backup/restore-bounds'

/**
 * FR-13.26 P2 (owner, 2026-12-13) — every tenant collection takes a side for a role-holder's restore: the org's business
 * data, which it writes, or what decides who may do what, holds a credential or records who did what, which it leaves
 * as it is live. A model added later fails here until someone decides which; until then a role-holder's restore keeps
 * it (`keptByBoundedRestore`), so it cannot slip into one unclassified.
 */
describe('what a role-holder\'s restore writes (FR-13.26 P2)', () => {
  it('every tenant collection is classified, as exactly one of the two', () => {
    const unclassified = tenantCollections().filter(n => !BOUNDED_RESTORE_DATA.has(n) && !(n in BOUNDED_RESTORE_KEEPS))
    expect(unclassified).toEqual([])
    expect([...BOUNDED_RESTORE_DATA].filter(n => n in BOUNDED_RESTORE_KEEPS)).toEqual([])
  })

  it('the classification names no model that is gone, or that a bundle does not carry', () => {
    const tenant = new Set(tenantCollections())
    expect([...BOUNDED_RESTORE_DATA, ...Object.keys(BOUNDED_RESTORE_KEEPS)].filter(n => !tenant.has(n))).toEqual([])
  })

  it('who may do what, every credential and the audit trail are kept', () => {
    const kept = ['User', 'Role', 'Invite', 'OrgApp', 'Code', 'OAuthHandoff', 'Desktop', 'DesktopEnrollmentCode',
      'DesktopEnrollmentKey', 'DesktopEnrollmentKeyUse', 'AuditLog']
    expect(kept.filter(n => !keptByBoundedRestore(n))).toEqual([])
    expect(['Contact', 'Invoice', 'Product', 'Sequence', 'StockMovement'].filter(n => keptByBoundedRestore(n))).toEqual([])
  })

  it('a collection nobody classified is kept, never written', () => {
    expect(keptByBoundedRestore('AddedNextMonth')).toBe(true)
  })
})
