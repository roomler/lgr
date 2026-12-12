import { describe, it, expect } from 'bun:test'
import { auditSearchTerms, AUDIT_SEARCH_MAX_TERMS } from 'config/audit-search'
import { auditListQuery, copyAuditFilters, emptyAuditFilters } from '../../../web/src/modules/portal/views/admin/audit-query'
import { auditKindKey, auditTypeItems, auditTypeTitle } from '../../../web/src/modules/portal/views/admin/audit-type-items'
import type { AuditI18n } from 'ui-shared/audit/audit-labels'

/**
 * What the audit page asks the server (2026-12-09): the table's page as the server counts it, the size it shows, the
 * filters Filter applied, the whole days of the person's zone, and the numbers to look for.
 */

describe('the page of the trail the table shows', () => {
  it('asks for the page the table is on, counted from 0, at the size it shows', () => {
    expect(auditListQuery(emptyAuditFilters(), 1, 25)).toEqual({ page: 0, size: 25 })
    expect(auditListQuery(emptyAuditFilters(), 3, 10)).toEqual({ page: 2, size: 10 })
    expect(auditListQuery(emptyAuditFilters(), 0, 50).page).toBe(0)
  })

  it('sends each filter as the server reads it, and nothing for an empty one', () => {
    const f = emptyAuditFilters()
    f.modules = ['trade', 'invoicing']
    f.entityTypes = ['pos_transaction']
    f.actions = ['record_payment']
    f.users = [{ id: 'u1', label: 'One' }, { id: 'u2', label: 'Two' }]
    f.entities = [{ id: 'e1', label: 'E' }]
    expect(auditListQuery(f, 2, 25)).toEqual({
      page: 1, size: 25, modules: 'trade,invoicing', entityTypes: 'pos_transaction', actions: 'record_payment', userIds: 'u1,u2', entityIds: 'e1',
    })
  })

  it('sends the dates as days, with the person\'s zone, and the zone only with a date', () => {
    const f = emptyAuditFilters()
    expect(auditListQuery(f, 1, 25, 'Europe/Sofia').timeZone).toBeUndefined()
    f.dateFrom = '2026-12-01'
    expect(auditListQuery(f, 1, 25, 'Europe/Sofia')).toEqual({ page: 0, size: 25, dateFrom: '2026-12-01', timeZone: 'Europe/Sofia' })
    f.dateFrom = ''
    f.dateTo = '2026-12-09'
    expect(auditListQuery(f, 1, 25, 'Europe/Sofia')).toEqual({ page: 0, size: 25, dateTo: '2026-12-09', timeZone: 'Europe/Sofia' })
  })

  it('sends the numbers once each, whatever separates them', () => {
    const f = emptyAuditFilters()
    f.numbers = ' CSR-2026-00042; SM-2026-01234\n\ncsr-2026-00042 ,\tINV-2026-00002;; '
    expect(auditListQuery(f, 1, 25).numbers).toBe('CSR-2026-00042\nSM-2026-01234\nINV-2026-00002')
    f.numbers = ' ;, \n'
    expect(auditListQuery(f, 1, 25).numbers).toBeUndefined()
  })

  it('counts the numbers as the server counts them, so the page can say when there are too many', () => {
    const many = Array.from({ length: AUDIT_SEARCH_MAX_TERMS + 1 }, (_, i) => `SM-2026-${String(i).padStart(5, '0')}`)
    expect(auditSearchTerms(many.join(';')).length).toBe(AUDIT_SEARCH_MAX_TERMS + 1)
    expect(auditSearchTerms(many.slice(0, AUDIT_SEARCH_MAX_TERMS).join('\r\n')).length).toBe(AUDIT_SEARCH_MAX_TERMS)
    expect(auditSearchTerms(undefined)).toEqual([])
  })

  it('keeps the applied filters while the fields are edited', () => {
    const f = emptyAuditFilters()
    f.modules = ['trade']
    const applied = copyAuditFilters(f)
    f.modules.push('pos')
    f.users.push({ id: 'u1', label: 'One' })
    expect(applied.modules).toEqual(['trade'])
    expect(applied.users).toEqual([])
  })

  it('sends a kind as the value it is, beside plain types, in the order picked', () => {
    const f = emptyAuditFilters()
    f.entityTypes = ['invoice:bill:draft', 'contact', 'journal_entry:imported']
    f.numbers = 'PZ-00042; WH-SOF\nE-0007'
    expect(auditListQuery(f, 1, 25)).toEqual({
      page: 0, size: 25, entityTypes: 'invoice:bill:draft,contact,journal_entry:imported', numbers: 'PZ-00042\nWH-SOF\nE-0007',
    })
  })
})

describe('the type filter\'s items', () => {
  const LABELS: Record<string, string> = {
    'admin.audit.app.invoicing': 'Invoicing',
    'admin.audit.app.inventory': 'Inventory',
    'admin.audit.app.other': 'Other',
    'admin.audit.kind.invoice': 'Any document',
    'admin.audit.kind.invoice_bill': 'Bill',
    'admin.audit.kind.invoice_bill_draft': 'Draft bill',
    'admin.audit.entityType.product': 'Article',
  }
  const i18n: AuditI18n = { t: key => LABELS[key] ?? key, te: key => key in LABELS }

  it('a header per app, in the page\'s order of apps, then its values in the order the server gave them', () => {
    const items = auditTypeItems(i18n, [
      { value: 'product', app: 'inventory' },
      { value: 'invoice:bill', app: 'invoicing', prefix: 'BILL' },
      { value: 'invoice:bill:draft', app: 'invoicing', prefix: 'DRF-BILL' },
      { value: 'invoice', app: 'invoicing' },
      { value: 'mystery_thing', app: 'other' },
    ])
    expect(items).toEqual([
      { type: 'subheader', title: 'Invoicing' },
      { title: 'Bill (BILL)', value: 'invoice:bill' },
      { title: 'Draft bill (DRF-BILL)', value: 'invoice:bill:draft' },
      { title: 'Any document', value: 'invoice' },
      { type: 'subheader', title: 'Inventory' },
      { title: 'Article', value: 'product' },
      { type: 'subheader', title: 'Other' },
      { title: 'Mystery thing', value: 'mystery_thing' },
    ])
  })

  it('shows the prefix the server read for this org, whatever it is, and an app it does not know under Other', () => {
    expect(auditTypeTitle(i18n, { value: 'invoice:bill', prefix: 'VH' })).toBe('Bill (VH)')
    expect(auditTypeTitle(i18n, { value: 'invoice:bill' })).toBe('Bill')
    expect(auditTypeItems(i18n, [{ value: 'tag', app: 'nowhere' as never }])).toEqual([
      { type: 'subheader', title: 'Other' },
      { title: 'Tag', value: 'tag' },
    ])
    expect(auditTypeItems(i18n, [])).toEqual([])
  })

  it('keys a kind\'s label by its value, the separators as `_`', () => {
    expect(auditKindKey('invoice:purchase_debit_note:draft')).toBe('admin.audit.kind.invoice_purchase_debit_note_draft')
    expect(auditKindKey('invoice')).toBe('admin.audit.kind.invoice')
  })
})
