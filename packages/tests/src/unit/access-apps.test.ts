import { describe, it, expect } from 'bun:test'
import { APP_IDS, APP_REGISTRY, DEFAULT_ROLE_PERMISSIONS, ROLES } from 'config/constants'
import { ROLE_TEMPLATES, appsOpenedBy, templateGrant, type CapabilityId, type Grant } from 'config/access'

/**
 * FR-27.5 (#529) — the App Hub's tiles in an org on `roles`: the apps whose pages the role opens (`PAGE_ACCESS`), from
 * the live grant, instead of the token's permissions (the role's legacy projection).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const caps = (...c: string[]): Grant => ({ caps: new Set(c as CapabilityId[]) })
/** The legacy App Hub's answer (`app-hub.service`): the app's permission, or one that also opens it; an admin every app. */
const legacyTiles = (role: string, perms: readonly string[]) =>
  APP_IDS.filter(a => role === 'admin' || [APP_REGISTRY[a].requiredPermission, ...(APP_REGISTRY[a].alsoOpenedBy ?? [])].some(p => perms.includes(p)))

describe('appsOpenedBy: the apps whose pages a role opens', () => {
  it('an Administrator every app; no grant none', () => {
    expect(appsOpenedBy({ all: true })).toEqual([...APP_IDS])
    expect(appsOpenedBy(null)).toEqual([])
    expect(appsOpenedBy(caps())).toEqual([])
  })

  it('one page of an app is enough, whatever legacy permission the role holds only part of', () => {
    expect(appsOpenedBy(caps('products.view'))).toEqual(['inventory'])
    // FR-35: the sales documents open their Deliveries, a page of Orders & Deliveries.
    expect(appsOpenedBy(caps('sales-docs.view'))).toEqual(['invoicing', 'orders'])
    // FR-34.31, .32 (#1324): a report opens Reports; the app alone, with no report it may run, opens no page of it.
    expect(appsOpenedBy(caps('reports.view', 'reports-receivables.aging', 'sales-docs.view'))).toEqual(['invoicing', 'orders', 'reports'])
    expect(appsOpenedBy(caps('reports.view'))).toEqual([])
    expect(appsOpenedBy(caps('products.view', 'sales-docs.view'))).toEqual(['inventory', 'invoicing', 'orders'])
  })

  it("a lookup opens no page, so no app: an invoice form's product reads are not the Inventory app", () => {
    expect(appsOpenedBy(caps('products.lookup', 'contacts.lookup'))).toEqual([])
  })

  it("each built-in role's tiles are its legacy tiles, but the Warehouse Manager's, which opens Invoicing's orders, contacts and devices, and the HR Manager's", () => {
    for (const role of ROLES) {
      const perms = (DEFAULT_ROLE_PERMISSIONS as Record<string, readonly string[]>)[role] ?? []
      const pages = appsOpenedBy(templateGrant(role))
      const legacy = legacyTiles(role, perms)
      // FR-34.31 (#1324): the HR Manager holds every report but reads the data of none (no sales, stock or books), so
      // its Reports hub was empty; the menus now list only what opens, and its tile goes with the empty hub.
      if (role === 'hr_manager') expect({ role, pages }).toEqual({ role, pages: legacy.filter(a => a !== 'reports') })
      else if (role === 'warehouse_manager') expect({ role, pages }).toEqual({ role, pages: [...new Set([...legacy, 'invoicing'])].sort((a, b) => APP_IDS.indexOf(a) - APP_IDS.indexOf(b)) })
      // FR-26 carved the orders out of the Seller's template (`TEMPLATE_WITHHOLDS`); its sales documents open the
      // Deliveries (FR-35), so it has the Orders & Deliveries tile `invoicing.read` gave it, for them alone.
      else expect({ role, pages }).toEqual({ role, pages: legacy })
    }
  })

  it('the Seller and the Sales Consultant templates open Inventory, Invoicing and Orders & Deliveries (the Seller for its Deliveries alone)', () => {
    const keys = ROLE_TEMPLATES.map(t => t.key)
    expect(keys).toContain('seller')
    expect(keys).toContain('sales_consultant')
    expect(appsOpenedBy(templateGrant('seller'))).toEqual(['inventory', 'invoicing', 'orders'])
    expect(appsOpenedBy(templateGrant('sales_consultant'))).toEqual(['inventory', 'invoicing', 'orders'])
  })

  // FR-35 (#1437): the orders' pages moved out of Invoicing, so they open their own app, and Invoicing no more.
  it('the orders open Orders & Deliveries: all of it with `orders.view`, the supplier orders with `orders.browse`', () => {
    expect(appsOpenedBy(caps('orders.view'))).toEqual(['orders'])
    expect(appsOpenedBy(caps('orders.browse'))).toEqual(['orders'])
    expect(appsOpenedBy(caps('orders.lookup'))).toEqual([])
  })
})
