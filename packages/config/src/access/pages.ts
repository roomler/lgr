import type { CapabilityId } from './catalogue'
import { can, type Grant } from './grant'
import { REPORT_IDS, REPORT_NEEDS, REPORT_TYPES, reportCapOf } from './report-caps'

/**
 * FR-27.2 — who opens each page: any one of these capabilities (#529).
 *
 * One row per `ui-shared/nav/page-registry.ts` row (PAGE_REGISTRY and the portal's own pages), keyed by its id.
 * `till`: a page of the till, all a PIN session reaches. `access-differential.flow.test.ts` holds each row to
 * today's `canOpenPage` for every permission, role and area, and fails on a registry row with no entry here.
 *
 * Import-pure.
 */
export interface PageAccess {
  readonly anyOf: readonly CapabilityId[]
  /**
   * And one of these too: what the page's own data needs where the app's capability does not give it (FR-27
   * acceptance 4: no page loads with a 403). The two invoicing pages that moved into Reports read invoices.
   */
  readonly alsoAnyOf?: readonly CapabilityId[]
  /** And every one of these (FR-34.31: a report's page needs the Reports app, and a costs report the costs). */
  readonly allOf?: readonly CapabilityId[]
  readonly till?: true
}

type Cap = CapabilityId
const p = (...anyOf: Cap[]): PageAccess => ({ anyOf })
const till = (...anyOf: Cap[]): PageAccess => ({ anyOf, till: true })

const SUPTO_TABLES = ['18.1', '18.2', '18.3', '18.4', '18.5', '18.6', '18.7', '18.8', '18.9']

/**
 * FR-34.31 (#1324): a report's page opens by the server's own rule (`report-caps.ts#opensReport`): the report's
 * capability, what it shows (one of `alsoAnyOf`), and the Reports app with, for a costs report, the costs (`allOf`).
 * The aging and the export read invoices this way since FR-06; now every report does, so the menu lists what opens.
 */
function reportPage(id: string): PageAccess {
  const needs = REPORT_NEEDS[id]!
  return { anyOf: [reportCapOf(id)!], alsoAnyOf: [needs.cap], allOf: needs.costs ? ['reports.view', 'products.costs'] : ['reports.view'] }
}
const REPORT_PAGES = REPORT_TYPES.flatMap(type => [...REPORT_IDS[type]] as string[])

export const PAGE_ACCESS: Readonly<Record<string, PageAccess>> = {
  // ── Invoicing ──
  '/invoicing/invoices': p('sales-docs.view'),
  '/invoicing/proforma': p('proforma.view'),
  // An offer is a quote, of the proforma kind (`partition.ts`): the proforma capabilities open it.
  '/invoicing/offer': p('proforma.view'),
  '/invoicing/bills': p('bills.view'),
  '/invoicing/cash-sales': till('cash-sales.view'),
  '/invoicing/contacts': p('contacts.view', 'contacts.browse'),
  '/invoicing/configuration/sequences': p('sequences.view'),
  // ── Inventory ──
  '/inventory/products': p('products.view'),
  '/inventory/categories': p('categories.view'),
  '/inventory/warehouses': p('warehouses.view'),
  '/inventory/movements': p('movements.view'),
  '/inventory/inventory-counts': p('inventory-counts.view'),
  // ── Orders & Deliveries (FR-35, #1437: Invoicing's Orders menu moved here) ──
  '/orders/customer-orders': p('orders.view'),
  '/orders/supplier-orders': p('orders.view', 'orders.browse'),
  '/orders/reservations': p('orders.view'),
  // FR-35: the deliveries are the sales documents' paperwork, read as they are (`invoicing/deliveries` in routes.ts). The
  // owner, 2026-12-20: a Seller, who reads no order, opening the app for its Deliveries is fine.
  '/orders/deliveries': p('sales-docs.view'),
  // ── New documents ──
  '/invoicing/invoices/new': p('sales-docs.create'),
  '/invoicing/invoices/new?type=credit_note': p('sales-docs.create'),
  '/invoicing/invoices/new?type=debit_note': p('sales-docs.create'),
  '/invoicing/proforma/new': p('proforma.create'),
  '/invoicing/offer/new': p('proforma.create'),
  '/invoicing/cash-sales/new': till('till.sell'),
  '/invoicing/bills/new': p('bills.create'),
  '/inventory/movements/new': p('movements.create', 'movements.create:transfer'),
  '/orders/customer-orders/new': p('orders.create'),
  '/orders/supplier-orders/new': p('orders.create'),
  '/orders/reservations/new': p('orders.create'),
  // ── Accounting ──
  '/accounting/accounts': p('accounts.view'),
  // FR-25a §3.2: the analytic tree reads with the chart (`accounting/analytics` in routes.ts).
  '/accounting/analytics': p('accounts.view'),
  // FR-25 R3, slice 2: the products' groups read with the chart; setting one is `accounts.edit` (routes.ts).
  '/accounting/product-groups': p('accounts.view'),
  // FR-25 R3: the overrides of a group's average cost read with the chart; changing one is `accounts.edit` (routes.ts).
  '/accounting/group-costs': p('accounts.view'),
  '/accounting/journal-entries': p('journal.view'),
  '/accounting/general-ledger': p('ledgers.view'),
  '/accounting/financial-statements': p('ledgers.view'),
  '/accounting/tax-returns': p('vat.view'),
  '/accounting/journal-analysis': p('ledgers.view'),
  '/accounting/bank-accounts': p('bank-accounts.view'),
  '/accounting/reconciliation': p('reconciliation.view'),
  '/accounting/exchange-rates': p('exchange-rates.view'),
  '/accounting/fixed-assets': p('fixed-assets.view'),
  // ── The till ──
  '/invoicing/cash-register/sessions': till('till.view'),
  '/invoicing/configuration/devices': till('devices.view'),
  // ── Payroll ──
  '/payroll/employees': p('payroll-people.view'),
  '/payroll/runs': p('payroll-runs.view'),
  '/payroll/payslips': p('payroll-people.view'),
  '/payroll/timesheets': p('payroll-people.view'),
  // ── Reports ──
  // FR-06 moved the aging and the export out of Invoicing: the aging reads `invoicing/reports/aging` (sales documents),
  // the export lists the invoices and exports them (`canExport`); `REPORT_NEEDS` says so for them as for the rest.
  ...Object.fromEntries(REPORT_PAGES.map(r => [`/reports/${r}`, reportPage(r)])),
  // The SUPTO tables keep their own feature (FR-34.30), and the menu lists them only to who reads them (FR-34.31).
  ...Object.fromEntries(SUPTO_TABLES.map(t => [`/reports/supto/${t}`, { anyOf: ['supto.view'], allOf: ['reports.view'] } satisfies PageAccess])),
  // ── The portal's own pages ──
  '/dashboard': p('dashboard.view'),
  '/settings/organization': p('org-settings.view'),
  '/settings/users': p('users.view'),
  '/settings/roles': p('roles.edit'),
  '/settings/invites': p('invites.manage'),
  '/settings/desktops': p('desktops.view'),
  '/settings/servers': p('servers.view'),
  '/settings/server': p('servers.view'),
  '/settings/billing': p('billing.manage'),
  '/admin/audit-log': p('audit-log.view'),
}

/**
 * May a session with this grant open the page? A PIN session opens the till's pages only, whatever it holds, as
 * `canOpenPage` and the server's PIN scope say. A page with no entry is opened by nobody.
 */
export function canOpen(pageId: string, grant: Grant | null | undefined, amr?: readonly string[] | null): boolean {
  if (!grant) return false
  const page = PAGE_ACCESS[pageId]
  if (!page) return false
  if (amr?.includes('pin') && !page.till) return false
  return can(grant, page.anyOf) && (!page.alsoAnyOf || can(grant, page.alsoAnyOf)) && (page.allOf ?? []).every(c => can(grant, c))
}
