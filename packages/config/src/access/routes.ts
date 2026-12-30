import type { CapabilityId, FeatureId } from './catalogue'

/**
 * FR-27.2 — what each org route needs, in capabilities (#529).
 *
 * Three kinds (the legacy permission rules of `services/biz/route-permission.ts` are gone since FR-27 P3-6):
 *   - `anyOf`: the caller must hold one of these capabilities;
 *   - `self`: the controller decides, and the reason says how (and, as the slices land, which capability);
 *   - `member`: any member of the org may.
 * A route resolves by its exact key first, then by the longest prefix. One with no rule is refused, and
 * `route-permission.flow` (writes) and `read-permission.flow` (reads) fail on it.
 *
 * Keys are the route after `/api/org/:orgId/`. Exact read keys are that path; exact write keys carry the method.
 *
 * ⚠ A rule on a route that was an FR-26 area's names only that part's capabilities (`bills`, `orders`, `payments`,
 * `price-lists`, …): a wider one would open the part to a role that does not hold it.
 *
 * Import-pure.
 */

export type AccessRule =
  | { readonly anyOf: readonly CapabilityId[] }
  /**
   * The controller decides (`why` says by what). `floor`: capabilities without one of which no caller passes that
   * check. The auth plugins refuse such a caller before the body is validated (`floorRefusal`), so a role that may
   * not write there gets 403, never a 422 describing the body (S-28's order). The controller still decides the rest.
   */
  | { readonly self: string; readonly floor?: readonly CapabilityId[] }
  | { readonly member: string }

type Cap = CapabilityId
const any = (...caps: Cap[]): AccessRule => ({ anyOf: caps })
const self = (why: string, floor?: readonly Cap[]): AccessRule => (floor ? { self: why, floor } : { self: why })
/** Every fiscal-device write the controllers take, each asking one of these (`fiscal-device.controller`). */
const DEVICE_WRITES: readonly Cap[] = ['devices.edit', 'devices.report', 'devices.z-report', 'devices.sync-time', 'devices.name-payments']
/**
 * Mailing a list's ticked documents is work on their kind, and the kind is in the body: a sales document, a quote, a
 * bill, a supplier order or a customer order (`api/src/invoicing/lib/email-guards.ts`; both orders are the `orders`
 * work). A session holding none of these mails none.
 */
const DOC_EMAIL_WORK: readonly Cap[] = [
  'sales-docs.create', 'sales-docs.edit', 'proforma.create', 'proforma.edit', 'bills.create', 'bills.edit', 'orders.create', 'orders.edit',
]
const member = (why: string): AccessRule => ({ member: why })
/** A feature's reads: its page's capability and its page-less one. */
const reads = (f: FeatureId, ...also: Cap[]): AccessRule => any(`${f}.view` as Cap, `${f}.lookup` as Cap, ...also)
/** A feature's writes: any of its work actions. */
const writes = (f: FeatureId, ...also: Cap[]): AccessRule => any(`${f}.create` as Cap, `${f}.edit` as Cap, `${f}.delete` as Cap, ...also)

const ADMIN = 'the admin role'
const ADMIN_OR_SETTINGS = 'the admin role, or admin.settings'

export const READ_PREFIXES: ReadonlyArray<readonly [string, AccessRule]> = [
  ['', member('the org itself, as the app shell shows it (integration tokens are never serialised)')],

  // The invoicing app picks an account and a bank account for cash and payment orders.
  ['accounting/account', reads('accounts', 'sales-docs.view')],
  ['accounting/bank-account', reads('bank-accounts', 'sales-docs.view')],
  // FR-25a §3.2: the books' analytic tree belongs with the chart it hangs off.
  ['accounting/analytics', reads('accounts')],
  // FR-25 R3, slice 2: the review queue of the products' goods groups, read with the chart and its analytics.
  ['accounting/product-groups', reads('accounts')],
  // FR-25 R3: the accountant's overrides of a goods group's average cost, and the replayed average beside them.
  ['accounting/group-costs', reads('accounts')],
  ['accounting/books', reads('ledgers')],
  ['accounting/report', reads('ledgers')],
  ['accounting/reports', reads('ledgers')],
  ['accounting/exchange-rate', reads('exchange-rates')],
  ['accounting/fiscal-year', reads('accounting-setup')],
  ['accounting/fiscal-period', reads('accounting-setup')],
  ['accounting/fiscal-positions', reads('accounting-setup')],
  ['accounting/payment-terms', reads('accounting-setup')],
  ['accounting/fixed-asset', reads('fixed-assets')],
  ['accounting/journal', reads('journal')],
  ['accounting/journals', reads('journal')],
  ['accounting/reconciliation', reads('reconciliation')],
  ['accounting/tax-return', reads('vat')],
  ['accounting/vat', reads('vat')],
  ['accounting', reads('ledgers')],

  // FR-25 §3.11: about one person each.
  ['payroll/employee', any('payroll-people.view')],
  ['payroll/payslip', any('payroll-people.view')],
  ['payroll/timesheet', any('payroll-people.view')],
  ['payroll/contract', any('payroll-people.view')],
  ['payroll/absence', any('payroll-people.view')],
  ['payroll/leave-balance', any('payroll-people.view')],
  ['payroll', reads('payroll-runs')],

  // The supplier picker in inventory, the contact pickers of the reports, a POS customer.
  ['invoicing/contact', any('contacts.view', 'contacts.browse', 'contacts.lookup')],
  // The import dialog (also opened from inventory's movements) offers an ORDO to book against.
  ['invoicing/orders', any('orders.view', 'orders.browse', 'orders.lookup')],
  ['invoicing/internal-orders', any('orders.view')],
  ['invoicing/reservations', any('orders.view')],
  // FR-35: a sales document's deliveries and certificates, and their prints, are read with the document.
  ['invoicing/deliveries', any('sales-docs.view')],
  ['invoicing/delivery-certificates', any('sales-docs.view')],
  ['invoicing/bills', any('bills.view')],
  ['invoicing/payment-order', any('payments.view')],
  ['invoicing/cash-order', any('payments.view')],
  // #203: a product's stock, holds and incoming goods, on the inventory app's product page.
  ['invoicing/product-supply', reads('products', 'sales-docs.view')],
  ['invoicing/export', self('canExport')],
  ['invoicing/sequences', self('admin or manager: the sequence configuration')],
  ['invoicing', any('sales-docs.view')],
  // FR-27.6: one collection, three kinds (`partition.ts`); the controller holds each document to its own.
  ['invoices', any('sales-docs.view', 'proforma.view', 'bills.view')],

  // The invoice form, the cash-sale terminal, the POS terminal and the report pickers.
  ['warehouse/product-category', reads('categories', 'sales-docs.view', 'till.view')],
  ['warehouse/product-ledger', reads('products', 'sales-docs.view')],
  ['warehouse/product', reads('products', 'sales-docs.view', 'till.view')],
  ['warehouse/warehouse', reads('warehouses', 'sales-docs.view', 'till.view')],
  ['warehouse/locations', reads('warehouses')],
  ['warehouse/lots', reads('warehouses')],
  ['warehouse/operation-types', reads('warehouses')],
  // A contact's stock movements, opened from the invoicing app.
  ['warehouse/movement', reads('movements', 'sales-docs.view')],
  // The product page and the transfer form read the levels; the stock levels report is stock control's (FR-34.50).
  ['warehouse/stock-level', any('stock-levels.lookup')],
  ['warehouse/cost-layer', reads('products')],
  ['warehouse/inventory-count', reads('inventory-counts')],
  ['warehouse/price-list', reads('price-lists')],
  ['warehouse', reads('products')],

  // The cash-sale terminal in the invoicing app sells from the POS catalog.
  ['trade/pos/catalog', any('till.view', 'sales-docs.view')],
  // FR-21.12: the cash-register journal, invoicing's /cash-sales, is the till's own journal too.
  ['cash-register', any('cash-sales.view')],
  ['trade/pos', any('till.view')],
  ['pos', any('till.view')],
  ['pricing', any('pricing.read')],

  ['stats/product', reads('products', 'sales-docs.view')],
  ['stats', any('sales-docs.view')],
  ['dashboard', any('dashboard.view', 'dashboard.lookup')],
  ['doc-import', any('doc-import.read')],

  ['audit-logs', self('auditReadScope: the whole trail needs admin.audit; anyone else reads the history of one record, of a module they read')],
  ['reports', self('canAccessReport: the catalog lists only what the caller may run')],
  ['supto', self('admin or nra_auditor')],
  ['fiscal', member('device names and states, for the tills; connection details only with devices.edit (sanitizeDevice)')],
  ['file', any('files.view')],
  ['files', self('the files API: admin, or admin.settings; the archives also for nra_auditor; the diff of a snapshot also takes what reading stock takes (compareRefusal)')],
  ['digest', self('admin role (FR-11): admin.settings deliberately does not suffice')],
  ['backup', self('the Administrator of this org (guard): its own backups, made, listed, verified and downloaded; restoring, uploading a bundle and the restore history take requireRestorer: backup.restore, owner-granted, or the sys-admin allow-list')],
  ['desktops', self(ADMIN_OR_SETTINGS)],
  ['nodes', self(`${ADMIN_OR_SETTINGS} (FR-20.2; global only, 404 on a master)`)],
  ['moves', self(`${ADMIN_OR_SETTINGS} (FR-20.79; global only, 404 on a master)`)],
  ['address', self(`${ADMIN_OR_SETTINGS} (FR-20.72; global only, 404 on a master)`)],
  ['numbering', self(`${ADMIN_OR_SETTINGS} (FR-20.51)`)],
  ['server', self(`${ADMIN_OR_SETTINGS} (FR-20.98); \`here\` tells any member only whether to show it`)],
  ['integration', self(ADMIN)],
  ['invite', self(ADMIN)],
  ['roles', self('roles.view (FR-27.4, role.controller)')],

  // FR-31.22: the top bar's jump to a document by its number searches only the families whose page the caller opens.
  ['lookup', self('document-lookup.service: only the document families whose page the caller may open')],

  ['apps', member('the app hub, filtered by what the caller may open')],
  ['licence', member("this server's licence for the org, for the banner and the till (FR-20.55)")],
  ['home', member('where the org lives and whether it is written here, for the read-only banner (FR-20.75)')],
  ['notification', member("the caller's own notifications only (filtered on userId)")],
  ['tags', member('the tag vocabulary products and contacts share')],
  ['logo', member("the org's logo in the app shell")],
  ['user', member("colleagues' names and roles, for pickers and assignments; credentials are projected out (FR-11.3)")],
]

export const EXACT_READS: ReadonlyMap<string, AccessRule> = new Map([
  // A contact's amounts due and paid: the invoicing app's, not the pickers'.
  ['invoicing/contact/:id/summary', any('contacts.view')],
  // Owner, 2026-12-08: the delete's question, so whoever may delete a contact.
  ['invoicing/contact/:id/usage', any('contacts.delete')],
  // The documents that sum is made of are theirs who read the documents, as the ledger behind the Invoices button
  // is (FR-27.6). The bills among them go by the caller's own partition, in the controller.
  ['invoicing/contact/:id/unpaid', any('sales-docs.view')],
  // FR-35: only a sales document is delivered; a proforma or a bill role has nothing to read here.
  ['invoices/:id/deliveries', any('sales-docs.view')],
  ['trade/pos/session/:id/device-report', self('devices.report, as the device page (pos.controller)')],
  // #1286: whether each till sells, beside its row on the Desktops page: the `desktops` rule, said here by name.
  ['desktops/till-states', self(ADMIN_OR_SETTINGS)],
  // #1287, "The turn": the shop's rollout of a desktop version, beside the tills on the Desktops page.
  ['desktops/rollout', self(ADMIN_OR_SETTINGS)],
  // A filing's files name a person: they go to who files them and who audits them (FR-25 D10).
  ['accounting/vat/:period/file/:name', any('vat.file', 'audit-log.lookup')],
])

export const WRITE_PREFIXES: ReadonlyArray<readonly [string, AccessRule]> = [
  // A new account is the admin's or the accountant's: the controller asks for `accounts.create` on top.
  ['accounting/account', any('accounts.edit', 'accounts.delete')],
  ['accounting/bank-account', writes('bank-accounts')],
  // FR-25a §3.2: an analytic of LGR's own, its links and properties; the controller refuses one of the books (422).
  ['accounting/analytics', any('accounts.edit')],
  // FR-25 R3, slice 2: the accountant's group for a product, a confirmed proposal, a decision withdrawn.
  ['accounting/product-groups', any('accounts.edit')],
  // FR-25 R3: an override of a group's average cost added, changed or removed.
  ['accounting/group-costs', any('accounts.edit')],
  ['accounting/exchange-rate', writes('exchange-rates')],
  ['accounting/fiscal-year', writes('accounting-setup')],
  ['accounting/fiscal-period', writes('accounting-setup')],
  ['accounting/fiscal-positions', writes('accounting-setup')],
  ['accounting/payment-terms', writes('accounting-setup')],
  ['accounting/fixed-asset', writes('fixed-assets')],
  ['accounting/journal', writes('journal')],
  ['accounting/journals', writes('journal')],
  ['accounting/reconciliation', writes('reconciliation')],
  ['accounting/tax-return', writes('vat')],
  ['accounting', writes('accounting-setup')],

  ['invoices', writes('sales-docs', 'proforma.create', 'proforma.edit', 'proforma.delete', 'bills.create', 'bills.edit', 'bills.delete')],
  ['invoicing/orders', writes('orders')],
  ['invoicing/internal-orders', writes('orders')],
  ['invoicing/reservations', writes('orders')],
  // FR-35: a delivery, a certificate and their stornos are work on the sales document (as its companion's first print was).
  ['invoicing/deliveries', any('sales-docs.create', 'sales-docs.edit')],
  ['invoicing/delivery-certificates', any('sales-docs.create', 'sales-docs.edit')],
  ['invoicing/bills', writes('bills')],
  ['bills/import', writes('bills')],
  ['invoicing/payment-order', writes('payments')],
  ['invoicing/cash-order', writes('payments')],
  ['invoicing/contact', writes('contacts')],
  // The invoice form moves stock between warehouses before it sells.
  ['invoicing/stock-availability', any('stock-availability.transfer')],
  // The controller holds it to admin and manager (`sequences.edit`).
  ['invoicing/sequences', any('sales-docs.edit')],
  ['invoicing', writes('sales-docs')],

  // FR-26.7: a transfer-only session writes movements too. The controller holds it to transfers.
  ['warehouse/movement', writes('movements', 'movements.create:transfer')],
  ['warehouse/product-category', writes('categories')],
  ['warehouse/product', writes('products')],
  ['warehouse/cost-layer', writes('products')],
  ['warehouse/warehouse', writes('warehouses')],
  ['warehouse/locations', writes('warehouses')],
  ['warehouse/lots', writes('warehouses')],
  ['warehouse/operation-types', writes('warehouses')],
  ['warehouse/inventory-count', writes('inventory-counts')],
  ['warehouse/price-list', writes('price-lists')],
  ['warehouse/bulk-pricing', writes('bulk-pricing')],
  ['warehouse', writes('products')],

  ['payroll/employee', any('payroll-people.edit')],
  ['payroll/payslip', any('payroll-people.edit')],
  ['payroll/timesheet', any('payroll-people.edit')],
  ['payroll/contract', any('payroll-people.edit')],
  ['payroll/absence', any('payroll-people.edit')],
  ['payroll/leave-balance', any('payroll-people.edit')],
  ['payroll', writes('payroll-runs')],

  ['trade/pos', any('till.sell')],
  ['pos', any('till.sell')],

  ['files', self('the files API: admin, or admin.settings; booking, undoing, reconciling or analysing a document also takes the write permission of what it books (booksRefusal)')],
  ['fiscal', self('the devices.* capability of each command (fiscal-device.controller)', DEVICE_WRITES)],
  ['user', self('admin role (S-21)', ['users.edit'])],
  ['invite', self(ADMIN, ['invites.manage'])],
  ['roles', self('roles.edit, and FR-27.8 in role.service', ['roles.edit'])],
  ['apps', self(ADMIN, ['apps.manage'])],
  ['digest', self(ADMIN, ['digest.manage'])],
  ['backup', self('the Administrator of this org (guard): its own backups, made, listed, verified and downloaded; restoring, uploading a bundle and the restore history take requireRestorer: backup.restore, owner-granted, or the sys-admin allow-list')],
  ['desktops', self(ADMIN_OR_SETTINGS)],
  ['nodes', self(`${ADMIN_OR_SETTINGS} (FR-20.2; global only, 404 on a master)`)],
  ['moves', self(`${ADMIN_OR_SETTINGS} (FR-20.79; global only, 404 on a master)`)],
  ['address', self(`${ADMIN_OR_SETTINGS} (FR-20.72; global only, 404 on a master)`)],
  ['server', self(`${ADMIN_OR_SETTINGS} (FR-20.47, FR-20.152; on the server only, 404 on lgrai.app)`)],
  ['numbering', self(`${ADMIN_OR_SETTINGS} (FR-20.51; every node)`)],
  ['integration', self(ADMIN, ['integrations.manage'])],
  ['logo', self(ADMIN)],
]

export const EXACT_WRITES: ReadonlyMap<string, AccessRule> = new Map([
  // #1287, "The turn": the admin's word on a rollout (Stop, Release again, Go on without it, the first till).
  ['POST desktops/rollout/:version/stop', self(ADMIN_OR_SETTINGS)],
  ['POST desktops/rollout/:version/release', self(ADMIN_OR_SETTINGS)],
  ['POST desktops/rollout/:version/go-on', self(ADMIN_OR_SETTINGS)],
  ['POST desktops/rollout/:version/first', self(ADMIN_OR_SETTINGS)],
  // B56 mend 3 (F3): "release its devices", for a till gone on without whose printing stays refused.
  ['POST desktops/rollout/tills/:desktopId/release-devices', self(ADMIN_OR_SETTINGS)],
  // #1434 mend 2: "End this till's turn", for a till whose turn has had no word for 15 minutes: it may still be installing.
  ['POST desktops/rollout/tills/:desktopId/end-turn', self('the Administrator role only (every capability): the till may still be installing; audited with the reason')],
  ['POST desktops/rollout/tills/:desktopId/go-back/withdraw', self('the Administrator role only (every capability): it takes back an ask to send a till to the version before; audited')],
  ['POST desktops/rollout/tills/:desktopId/go-back', self('the Administrator role only (every capability): it sends a till to the version before and stops the rollout; audited with the reason')],
  ['POST accounting/journal/:id/post', any('journal.post')],
  ['POST accounting/journal/:id/void', any('journal.post')],
  // FR-25 R2: LGR produces the files and records who filed them.
  ['POST accounting/vat/:period/generate', any('vat.file')],
  ['POST accounting/vat/:period/mark-filed', any('vat.file')],
  ['POST accounting/import/chart', any('books-import.run')],
  ['POST accounting/import/analytics', any('books-import.run')],
  ['POST accounting/import/opening', any('books-import.run')],
  ['POST accounting/import/journal', any('books-import.run')],
  ['POST accounting/import/finish', any('books-import.run')],
  ['POST payroll/run/:id/approve', any('payroll-runs.approve')],
  // Owner, 2026-12-07: a booked movement's reversal, never through `warehouse/movement`'s `movements.create`.
  ['POST warehouse/movement/:id/revert', any('movements.revert')],
  // Owner, 2026-12-08: a booked movement is edited with `movements.edit-booked`, which may be a role's only movement
  // work; a draft still asks the movements work (`movement.controller` PUT tells the two apart).
  ['PUT warehouse/movement/:id', writes('movements', 'movements.create:transfer', 'movements.edit-booked')],
  // FR-25 §3.12: reading a value out of the sealed record, audit-logged by the route.
  ['POST payroll/employee/:id/reveal', any('payroll-people.reveal')],
  ['POST payroll/run/:id/reveal', any('payroll-people.reveal')],
  ['POST payroll/run/:id/declaration', any('payroll-people.reveal')],
  ['POST payroll/contract/:id/reveal', any('payroll-people.reveal')],
  ['POST payroll/absence/:id/reveal', any('payroll-people.reveal')],
  ['POST payroll/payslip/:id/reveal', any('payroll-people.reveal')],
  // #830: a payslip's PDF reads it as the list does; a sealed one is a reveal, and the controller asks for
  // `payroll-people.reveal` on top and writes the audit row.
  ['POST payroll/payslip/:id/pdf', any('payroll-people.view')],
  // FR-25 §5.1: the controller also asks for the people.
  ['POST payroll/import/employees', any('payroll-import.run')],
  ['POST payroll/import/contracts', any('payroll-import.run')],
  ['POST payroll/import/months', any('payroll-import.run')],

  // Reads sent as POSTs, and writes that decide for themselves.
  ['POST reports/:id/run', self("canAccessReport: the report's own permission and roles; 404 for a report the caller may not see")],
  ['POST reports/:id/export', self('canExportReport, on top of canAccessReport')],
  ['POST invoicing/export/list', self('canExport')],
  // #1431: the documents of a list export, for its „Original / ZIP"; each is then printed by `GET invoicing/export/:id`.
  ['POST invoicing/export/documents', self('canExport')],
  ['POST invoicing/export/kind/:kind', self('canExport')],
  ['POST invoicing/export/:id/email', self('canWrite, and outgoing issued documents only')],
  // Several documents at once (2026-11-16). The request is refused only when the session may mail none of the
  // body's kind; each document is then a row of the answer, decided by the same rule in the preview and the mail.
  ['POST invoicing/export/email/preview', self("mayEmailKind for the body's kind, then invoiceEmailSkip, orderEmailSkip or internalOrderEmailSkip per document", DOC_EMAIL_WORK)],
  ['POST invoicing/export/email', self("mayEmailKind for the body's kind, then invoiceEmailSkip, orderEmailSkip or internalOrderEmailSkip per document", DOC_EMAIL_WORK)],
  ['POST invoicing/stock-availability/check', any('stock-availability.check')],
  // FR-21.18, FR-23: the journal's storno and its settle. The route also requires a storno role.
  ['POST cash-register/documents/:id/storno', any('till.sell', 'sales-docs.edit')],
  ['POST cash-register/documents/:id/settle', any('till.sell', 'sales-docs.edit')],
  // #1553: the receipt of a sale nothing was sent of: its cashier's own session, else the settle's right (`print-later.ts`).
  ['POST cash-register/documents/:id/print-receipt', any('till.sell', 'sales-docs.edit')],
  // #1286: the sale page's word about what it holds, said by whoever sells or reverses a sale (the storno's right).
  // It writes no document: the hub keeps it 90 s on the till's row.
  ['POST trade/pos/till-word', any('till.sell', 'sales-docs.edit')],
  // FR-20.135: what became of a sale with no answer, and its key refused if there is none: whoever sells, in their own session.
  ['POST trade/pos/session/:id/cancel-sale', any('till.sell')],
  // FR-20.129: the page that holds the device's port asks before it reloads, and gives the yes back: whoever may bridge it
  // (`fiscal-bridge.ts#bridgeRoleRefusal`). It prints nothing and writes nothing.
  ['POST fiscal/device/:id/page-reload', any('till.sell')],
  ['POST fiscal/device/:id/page-reload-back', any('till.sell')],
  // #1248: the receipt another system printed for an imported invoice, which a refund's storno cites. Its storno's right.
  ['POST invoices/:id/foreign-receipt', any('cash-sales.storno')],
  ['POST trade/pos/session/:id/device-report', self('devices.report, as the device page (pos.controller)', ['devices.report'])],
  ['POST doc-import/extract', any('doc-import.extract')],
  ['POST doc-import/analyze', self('PERMISSION_BY_TARGET: the write permission of the surface imported into')],
  ['POST doc-import/commit', self('PERMISSION_BY_TARGET: the write permission of the surface imported into (targetRefusal), and per document what it is (itemRefusal)')],
  ['POST doc-import/convert', self('PERMISSION_BY_TARGET: the write permission of the surface imported into (targetRefusal), and per document what it is (documentRefusal)')],

  // The Products page's Export (2026-12-10): a read sent as a POST, which `warehouse/product`'s writes would hold to
  // the product work. Each column's own figures are the controller's (`product-export.service`).
  ['POST warehouse/product/export', any('products.export')],
  // The Products page's Import (#1225): it changes articles that exist, so `products.edit` (`warehouse/product`'s writes
  // would let a role that may only create articles do it). A quantity, a new category and each price level ask more
  // of the role in the controller (`product-import.service`).
  ['POST warehouse/product/import', any('products.edit')],
  // FR-28.9: what a person records about an article's supplier is editing the article. `warehouse/product` would
  // let a role that may only create articles do it.
  ['PUT warehouse/product/:id/suppliers/:supplierId', any('products.edit')],
  ['DELETE warehouse/product/:id/suppliers/:supplierId', any('products.edit')],
  // #1391: an order's party, alone, in any status, is editing the order; what it made asks its own work in the
  // controller (`order-party-change#documentsRefusal`, 403).
  ['PUT invoicing/internal-orders/:id/contact', any('orders.create', 'orders.edit')],
  ['PUT invoicing/orders/:id/groups/:groupId/supplier', any('orders.create', 'orders.edit')],

  // Shared vocabulary on products and contacts.
  ['POST tags', any('tags.edit')],
  ['PUT tags/:id', any('tags.edit')],
  ['DELETE tags/:id', any('tags.edit')],

  // Owner, 2026-12-13: whoever may invite adds someone they already work with, without an invitation. `user`'s rule
  // (users.edit) would refuse an inviter who may not edit people.
  ['POST user/add-existing', self('invites.manage, a role within reach (FR-27.8) and only a person the caller works with (account.service#addExistingMember)', ['invites.manage'])],

  // What every member does for themselves.
  ['POST audit-logs', member('a note on a record, attributed to its author; the controller accepts action `note` and nothing else')],
  ['PUT notification/:id/read', member("the caller's own notifications only (filtered on userId)")],
  ['PUT notification/read-all', member("the caller's own notifications only (filtered on userId)")],
  ['POST file', member("records the metadata of an upload; the row is the caller's own org's")],
  // No UI removes a File row; it is housekeeping, and the row is evidence of what was uploaded.
  ['DELETE file/:id', any('files.manage')],

  // The org itself.
  ['PUT ', self('admin role (org.controller)', ['org-settings.edit'])],
])

const byLength = (rules: ReadonlyArray<readonly [string, AccessRule]>) => [...rules].sort((a, b) => b[0].length - a[0].length)
const READS_BY_LENGTH = byLength(READ_PREFIXES)
const WRITES_BY_LENGTH = byLength(WRITE_PREFIXES)

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function byPrefix(rest: string, rules: ReadonlyArray<readonly [string, AccessRule]>): AccessRule | undefined {
  for (const [prefix, rule] of rules) {
    if (prefix === '' ? rest === '' : rest === prefix || rest.startsWith(`${prefix}/`)) return rule
  }
  return undefined
}

/** The rule for a route, `rest` being the part after `/api/org/:orgId/`; undefined when there is none. */
export function accessRuleFor(method: string, rest: string): AccessRule | undefined {
  const m = method.toUpperCase()
  if (READ_METHODS.has(m)) return EXACT_READS.get(rest) ?? byPrefix(rest, READS_BY_LENGTH)
  return EXACT_WRITES.get(`${m} ${rest}`) ?? byPrefix(rest, WRITES_BY_LENGTH)
}
