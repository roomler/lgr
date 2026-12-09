/**
 * The audit page's words for what the trail stores raw (2026-12-09): an entry's action (`record_payment`), its module,
 * its entity type and the fields its changes name. Each is a catalogue key, `admin.audit.<kind>.<value>`
 * (`ui-shared/src/locales/*.json`), and `unit/audit-labels.test.ts` holds every value listed here, and every one an
 * audit write in the code names, to a label in en, bg, de and mk. A value with no label reads as a readable form of
 * itself (a field as its own name), never as its key.
 */

/** The actions: every one the live trail holds, and every one the code writes. */
export const AUDIT_ACTIONS = [
  'adopt', 'analyze', 'approve', 'auto_create', 'billed', 'bulk_price_adjust', 'calculate', 'cancel', 'close', 'close_interrupted',
  'commit', 'compare', 'complete', 'confirm', 'convert', 'correct_receipt_number', 'create', 'deactivate', 'delete', 'email', 'execute',
  'export', 'file', 'generate', 'generate_external', 'import', 'in_use', 'invoiced', 'issue_overlap_acknowledged', 'login', 'logout',
  'mismatch', 'note', 'ocr', 'overwrite', 'post', 'preempt', 'print_session_report', 'program_operator', 'program_payment_name',
  'receive', 'receive_overlap_acknowledged', 'reconcile', 'record_payment', 'release', 'release_reservation', 'retry', 'reveal',
  'revert', 'revoke', 'send', 'sent', 'service_cash_in', 'settle_receipt', 'storno', 'supersede', 'update', 'upload', 'view', 'void',
  'x_report', 'z_report', 'z_report_failed',
] as const

/** The modules an entry is filed under. */
export const AUDIT_MODULES = [
  'accounting', 'admin', 'auth', 'bill-ocr', 'doc-import', 'files', 'fiscal', 'inventory', 'invoicing', 'payroll', 'pos', 'reports',
  'settings', 'trade', 'warehouse',
] as const

/** The entity types: what an entry is about. */
export const AUDIT_ENTITY_TYPES = [
  'DocFile', 'absence', 'account', 'accounting_analytic', 'accounting_import', 'backup', 'bank_account', 'bill', 'cash_order',
  'cash_sale', 'contact', 'credit_note', 'debit_note', 'desktop', 'digest', 'employee', 'employment_contract', 'exchange_rate',
  'fenced_export', 'fiscalDevice', 'fiscal_device', 'fiscal_period', 'fiscal_position', 'fiscal_year', 'fixed_asset',
  'group_cost_override', 'integration', 'internal_order', 'inventory_count', 'invite', 'invoice', 'journal', 'journal_entry',
  'kept_sales', 'leave_balance', 'node', 'offer', 'old_copy', 'operation_type', 'order', 'org', 'org_home', 'org_move', 'organization',
  'organization-logo', 'payment_order', 'payment_term', 'payroll_month', 'payroll_run', 'payslip', 'permission_set', 'pos_device',
  'pos_payment_method', 'pos_session', 'pos_transaction', 'posting', 'posting_rule', 'price_list', 'product', 'product_category',
  'product_group_map', 'proforma', 'reconciliation', 'reservation', 'restore', 'role', 'sequence', 'server', 'stock_location',
  'stock_lot', 'stock_movement', 'tag', 'tax_return', 'timesheet', 'user', 'warehouse', 'workstation',
] as const

/** The fields a change most often names. Any other reads as its own name. */
export const AUDIT_FIELDS = [
  'addresses', 'amount', 'amountPaid', 'avgCost', 'bankDetails', 'barcode', 'caps', 'cashSale', 'category', 'categoryId', 'companyName',
  'contactId', 'currency', 'data', 'date', 'deactivatedAt', 'description', 'discount', 'displayPrefix', 'docDate', 'docNumber', 'docType',
  'documents', 'dueDate', 'email', 'evidence', 'exchangeRate', 'files', 'firstName', 'home', 'inServiceDate', 'invoice', 'invoiceNumber',
  'isActive', 'issueDate', 'items', 'lastName', 'lines', 'matches', 'method', 'minStock', 'movementNumber', 'name', 'note', 'notes',
  'number', 'openingBalance', 'operatorCode', 'orderNumber', 'password', 'payment', 'paymentMethod', 'payments', 'permissions', 'phone',
  'priceTiers', 'printed', 'productId', 'purchasePrice', 'quantity', 'receipt', 'receiptNumber', 'reference', 'revokedAt', 'role',
  'salary', 'sellingPrice', 'settings', 'sku', 'source', 'state', 'status', 'stockSource', 'subtotal', 'supersededBy', 'tags', 'target',
  'taxId', 'taxRate', 'taxTotal', 'total', 'type', 'unit', 'updateRequested', 'username', 'vatNumber', 'version', 'warehouseId',
] as const

export type AuditLabelKind = 'action' | 'module' | 'entityType' | 'field'

/** The catalogue key of a value: `admin.audit.action.record_payment`. A character a key cannot hold is `_`. */
export function auditLabelKey(kind: AuditLabelKind, value: string): string {
  return `admin.audit.${kind}.${value.replace(/[^A-Za-z0-9_]/g, '_')}`
}

/** A value with no label, as a person reads it: `generate_external` "Generate external", `DocFile` "Doc file". */
export function readableValue(value: string): string {
  const words = value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[\s_.-]+/g, ' ').trim().toLowerCase()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value
}

/** The two things of vue-i18n's the labels use: a key's text, and whether the key is there. */
export interface AuditI18n {
  t: (key: string) => string
  te: (key: string) => boolean
}

/** A value in the person's language: its label, else a readable form of it (a field: its own name). */
export function auditLabel(i18n: AuditI18n, kind: AuditLabelKind, value: unknown): string {
  const raw = value === undefined || value === null ? '' : String(value)
  if (!raw) return ''
  const key = auditLabelKey(kind, raw)
  if (i18n.te(key)) return i18n.t(key)
  return kind === 'field' ? raw : readableValue(raw)
}

/** A filter's items: each value under its label, the raw value kept as what is sent, in the order of the labels. */
export function auditItems(i18n: AuditI18n, kind: AuditLabelKind, values: readonly string[]): Array<{ title: string; value: string }> {
  return values.map(value => ({ title: auditLabel(i18n, kind, value), value })).sort((a, b) => a.title.localeCompare(b.title))
}
