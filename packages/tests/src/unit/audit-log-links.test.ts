import { describe, it, expect } from 'bun:test'
import { createMemoryHistory, createRouter } from 'vue-router'
import { routes } from '../../../web/src/routes'
import { ENTITY_PAGES, auditEntryRoute, type LinkedEntry } from '../../../web/src/modules/portal/views/admin/audit-links'

/**
 * Where an audit entry's name opens (2026-12-09), held to the app's real routes: every page the map names is a route
 * of the one SPA, every record page shows the record of the entry's id, and a till receipt, a movement and a bill open
 * their own pages. The map it replaced built paths by hand: `/hr`, `/crm` and `/erp` pages that no longer exist, a
 * movement's list instead of the movement, a bill at `/invoicing/bills/<id>/edit`.
 */

const router = createRouter({ history: createMemoryHistory('/'), routes })
const ID = '65a1b2c3d4e5f60718293a4b'
const ORG = '6500000000000000000000aa'
const opts = { orgId: ORG, readsDocuments: true }

/** The page a route location lands on, and the id it reads. */
function landing(to: { name: string; params?: Record<string, string> }) {
  const resolved = router.resolve(to)
  return { name: resolved.name, path: resolved.path, id: resolved.params.id }
}

describe('every page the audit map names is a page of the app', () => {
  it('names only routes the app has', () => {
    const missing: string[] = []
    for (const [type, pages] of Object.entries(ENTITY_PAGES)) {
      for (const name of [pages.record, pages.list]) if (name && !router.hasRoute(name)) missing.push(`${type} → ${name}`)
    }
    expect(missing).toEqual([])
  })

  it('opens each record page on the record of the entry, and each list page as itself', () => {
    const wrong: string[] = []
    for (const [type, pages] of Object.entries(ENTITY_PAGES)) {
      const to = auditEntryRoute({ entityType: type, entityId: ID }, opts)
      const expected = pages.record ?? pages.list
      if (!to || to.name !== expected) { wrong.push(`${type}: ${to?.name} instead of ${expected}`); continue }
      const at = landing(to)
      if (at.name !== expected) wrong.push(`${type}: lands on ${String(at.name)}`)
      if (pages.record && (at.id !== ID || !at.path.includes(ID))) wrong.push(`${type}: ${at.path} does not show ${ID}`)
    }
    expect(wrong).toEqual([])
  })

  it('opens no page of a module the app no longer has', () => {
    for (const type of Object.keys(ENTITY_PAGES)) {
      const to = auditEntryRoute({ entityType: type, entityId: ID }, opts)!
      expect(landing(to).path).not.toMatch(/^\/(hr|crm|erp)(\/|$)/)
    }
    for (const gone of ['department', 'lead', 'deal', 'activity', 'bom', 'production_order', 'construction_project']) {
      expect(auditEntryRoute({ entityType: gone, entityId: ID }, opts)).toBeNull()
    }
  })
})

describe('the entries the owner named open the record itself', () => {
  it('a movement (SM-…) opens the movement', () => {
    const to = auditEntryRoute({ entityType: 'stock_movement', entityId: ID, entityName: 'SM-2026-01234' }, opts)!
    expect(to).toEqual({ name: 'inventory.movements.view', params: { id: ID } })
    expect(landing(to).path).toBe(`/inventory/movements/${ID}`)
  })

  it('a till receipt (CSR-…) opens its journal page, whoever reads it', () => {
    const entry: LinkedEntry = { entityType: 'pos_transaction', entityId: ID, entityName: 'CSR-2026-00042', doc: { family: 'cash', type: 'cash_sale', origin: 'pos' } }
    for (const readsDocuments of [true, false]) {
      const to = auditEntryRoute(entry, { orgId: ORG, readsDocuments })!
      expect(to).toEqual({ name: 'invoicing.cash-sales.view', params: { id: ID } })
      expect(landing(to).path).toBe(`/invoicing/cash-sales/${ID}/view`)
    }
  })

  it('a till receipt whose document the server did not find still opens its journal page', () => {
    const to = auditEntryRoute({ entityType: 'pos_transaction', entityId: ID, entityName: 'CSR-2026-00042' }, opts)!
    expect(to.name).toBe('invoicing.cash-sales.view')
  })

  it('a back-office cash sale opens in its form for whoever reads the documents, else on its journal page', () => {
    const entry: LinkedEntry = { entityType: 'invoice', entityId: ID, doc: { family: 'cash', type: 'cash_sale', origin: 'backoffice' } }
    expect(auditEntryRoute(entry, opts)!.name).toBe('invoicing.cash-sales.edit')
    expect(auditEntryRoute(entry, { orgId: ORG, readsDocuments: false })!.name).toBe('invoicing.cash-sales.view')
  })

  it('an entry about a document opens the form of what the document is, not of what the entry calls it', () => {
    const as = (doc: LinkedEntry['doc']) => auditEntryRoute({ entityType: 'invoice', entityId: ID, doc }, opts)!.name
    expect(as({ family: 'bill', type: 'invoice' })).toBe('invoicing.purchases.edit')
    expect(as({ family: 'proforma', type: 'offer' })).toBe('invoicing.offer.edit')
    expect(as({ family: 'proforma', type: 'proforma' })).toBe('invoicing.proforma.edit')
    expect(as({ family: 'sales', type: 'credit_note' })).toBe('invoicing.sales.edit')
  })

  it('a product opens on its edit tab', () => {
    const to = auditEntryRoute({ entityType: 'product', entityId: ID }, opts)!
    expect(landing(to).path).toBe(`/inventory/products/${ID}/edit`)
  })

  it('an entry about the whole org, or with no record id, opens the list of its kind', () => {
    expect(auditEntryRoute({ entityType: 'journal_entry', entityId: ORG }, opts)).toEqual({ name: 'accounting.journal-entries' })
    expect(auditEntryRoute({ entityType: 'inventory_count', entityId: 'bulk' }, opts)).toEqual({ name: 'inventory.inventory-counts' })
    expect(auditEntryRoute({ entityType: 'invoice', entityId: ORG, doc: { family: 'sales', type: 'invoice' } }, opts)).toEqual({ name: 'invoicing.sales' })
  })

  it('an entry of a kind no page shows opens nothing', () => {
    expect(auditEntryRoute({ entityType: 'digest', entityId: ID }, opts)).toBeNull()
    expect(auditEntryRoute({ entityType: 'not_a_kind', entityId: ID }, opts)).toBeNull()
  })

  // Their old routes are redirects to other lists, which would not show the record the entry names.
  it('a price list, a payment order and a cash order open nothing: the owner took their pages away (#1223)', () => {
    for (const entityType of ['price_list', 'payment_order', 'cash_order']) {
      for (const entityId of [ID, ORG]) expect({ entityType, entityId, to: auditEntryRoute({ entityType, entityId }, opts) }).toEqual({ entityType, entityId, to: null })
    }
  })
})
