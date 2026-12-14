import type { LookupMatch } from 'config/document-lookup'
import { isRecordId } from 'config/audit-search'
import { documentRoute } from 'ui-shell/document-route'

/**
 * Where an audit entry's name opens (2026-12-09). An entry about a document the server read (`doc`,
 * `services/biz/audit-log-search.ts`) opens where the top bar's jump opens that document (`ui-shell/document-route.ts`):
 * a till receipt on its journal page, a bill in the purchase form, a cash sale in its own form. Any other entry opens
 * its record's page by its `entityId`, or the list of its kind when no page shows one record. Pages by route NAME,
 * which `unit/audit-links.test.ts` resolves against the app's routes: a name that is not there fails the build, where a
 * path used to open a page that no longer exists (`/hr`, `/crm`, `/erp`) or a list instead of the record.
 */

/** An entry as its link needs it. */
export interface LinkedEntry {
  entityType: string
  entityId: string
  entityName?: string
  /** What its document is, when it is about one the server read. */
  doc?: Pick<LookupMatch, 'family' | 'type' | 'origin'>
}

/** The pages of an entity type: the one that shows a record by its id, the list of them, or both. */
export interface EntityPages {
  record?: string
  list?: string
  /** What the record's route needs besides the id (a product's tab). */
  params?: Readonly<Record<string, string>>
}

export const ENTITY_PAGES: Readonly<Record<string, EntityPages>> = {
  product: { record: 'inventory.products.edit', list: 'inventory.products', params: { tab: 'edit' } },
  product_category: { record: 'inventory.categories.edit', list: 'inventory.categories' },
  warehouse: { record: 'inventory.warehouses.edit', list: 'inventory.warehouses' },
  stock_movement: { record: 'inventory.movements.view', list: 'inventory.movements' },
  inventory_count: { record: 'inventory.inventory-counts.edit', list: 'inventory.inventory-counts' },
  // A price list, a payment order and a cash order have no page since the owner took them away (#1223): an entry
  // about one opens nothing. Their old routes are redirects to other lists, which would not show it.
  contact: { record: 'invoicing.contacts.edit', list: 'invoicing.contacts' },
  // The sales form sends a bill or a quote on to its own form; the server's `doc` says which form first.
  invoice: { record: 'invoicing.sales.edit', list: 'invoicing.sales' },
  credit_note: { record: 'invoicing.sales.edit', list: 'invoicing.sales' },
  debit_note: { record: 'invoicing.sales.edit', list: 'invoicing.sales' },
  proforma: { record: 'invoicing.proforma.edit', list: 'invoicing.proforma' },
  offer: { record: 'invoicing.offer.edit', list: 'invoicing.offer' },
  bill: { record: 'invoicing.purchases.edit', list: 'invoicing.purchases' },
  // A till sale's page reads it from whichever store holds it, the till's own or the documents.
  cash_sale: { record: 'invoicing.cash-sales.view', list: 'invoicing.cash-sales' },
  pos_transaction: { record: 'invoicing.cash-sales.view', list: 'invoicing.cash-sales' },
  pos_session: { list: 'pos.sessions' },
  order: { record: 'invoicing.orders.edit', list: 'invoicing.orders' },
  internal_order: { record: 'invoicing.internalOrders.edit', list: 'invoicing.internalOrders' },
  reservation: { record: 'invoicing.reservations.detail', list: 'invoicing.reservations' },
  sequence: { list: 'invoicing.configuration.sequences' },
  fiscal_device: { record: 'pos.devices.detail', list: 'pos.devices' },
  fiscalDevice: { record: 'pos.devices.detail', list: 'pos.devices' },
  pos_device: { record: 'pos.devices.detail', list: 'pos.devices' },
  account: { record: 'accounting.account-edit', list: 'accounting.accounts' },
  accounting_analytic: { record: 'accounting.analytic', list: 'accounting.analytics' },
  journal_entry: { record: 'accounting.journal-entry-edit', list: 'accounting.journal-entries' },
  fixed_asset: { record: 'accounting.fixed-asset-edit', list: 'accounting.fixed-assets' },
  bank_account: { record: 'accounting.bank-account-edit', list: 'accounting.bank-accounts' },
  exchange_rate: { record: 'accounting.exchange-rate-edit', list: 'accounting.exchange-rates' },
  fiscal_year: { list: 'accounting.fiscal-years' },
  reconciliation: { list: 'accounting.reconciliation' },
  tax_return: { list: 'accounting.tax-returns' },
  product_group_map: { list: 'accounting.product-groups' },
  group_cost_override: { list: 'accounting.group-costs' },
  employee: { record: 'payroll.employee-edit', list: 'payroll.employees' },
  payroll_run: { record: 'payroll.runs.edit', list: 'payroll.runs' },
  payslip: { list: 'payroll.payslips' },
  timesheet: { record: 'payroll.timesheets.edit', list: 'payroll.timesheets' },
  user: { list: 'settings.users' },
  invite: { list: 'settings.invites' },
  role: { record: 'settings.roles.edit', list: 'settings.roles' },
  // Permission sets became roles (FR-27).
  permission_set: { list: 'settings.roles' },
  desktop: { list: 'settings.desktops' },
  org: { list: 'settings.organization' },
  organization: { list: 'settings.organization' },
  'organization-logo': { list: 'settings.organization' },
  DocFile: { list: 'files.documents' },
  backup: { list: 'admin.backup' },
  restore: { list: 'admin.backup' },
  node: { list: 'admin.nodes' },
}

/** A named route and its params: what `<router-link :to>` takes. */
export interface AuditEntryRoute {
  name: string
  params?: Record<string, string>
}

/**
 * The page an entry's name opens, or null when no page shows it. An entry about the whole org (its `entityId` is the
 * org's, as a bulk action writes it) opens the list: there is no record of that id.
 */
export function auditEntryRoute(entry: LinkedEntry, opts: { orgId?: string; readsDocuments: boolean }): AuditEntryRoute | null {
  const id = String(entry.entityId ?? '')
  const own = isRecordId(id) && id !== opts.orgId
  if (entry.doc && own) {
    const to = documentRoute({ family: entry.doc.family, id, number: entry.entityName ?? '', type: entry.doc.type, origin: entry.doc.origin }, opts.readsDocuments)
    return { name: to.name, params: { ...to.params } }
  }
  const pages = ENTITY_PAGES[entry.entityType]
  if (!pages) return null
  if (pages.record && own) return { name: pages.record, params: { ...pages.params, id } }
  return pages.list ? { name: pages.list } : null
}
