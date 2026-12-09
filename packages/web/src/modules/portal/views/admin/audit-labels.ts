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

/**
 * The fields a change names (every name the live trail held on 2026-12-09, and the heads of its paths). Any other
 * reads as its own name, a path by its parts.
 */
export const AUDIT_FIELDS = [
  'accounts', 'added', 'address', 'addresses', 'aliases', 'amount', 'amountDue', 'amountPaid', 'analytics', 'avgCost',
  'bankDetails', 'barcode', 'billingAddress', 'caps', 'cardOnIssue', 'cashOnIssue', 'cashSale', 'category', 'categoryId',
  'changed', 'chars', 'checksum', 'cleared', 'code', 'companionNote', 'companyName', 'contactId', 'continuous', 'created',
  'currency', 'data', 'date', 'deactivatedAt', 'deactivatedProducts', 'declaration', 'deleted', 'description', 'discount',
  'displayPrefix', 'docDate', 'docKind', 'docNumber', 'docType', 'documents', 'draftNumber', 'dueDate', 'email', 'enrollmentCode',
  'enrollmentKey', 'entries', 'evidence', 'exchangeRate', 'files', 'firstName', 'from', 'gone', 'home', 'id', 'inServiceDate',
  'invoice', 'invoiceNumber', 'invoices', 'isActive', 'isExternal', 'issueDate', 'items', 'kept', 'lastName', 'lines', 'links',
  'matched', 'matches', 'maxStockLevel', 'method', 'minStock', 'minStockLevel', 'missingFromLgr', 'mobile', 'moved',
  'movementNumber', 'movements', 'name', 'new', 'note', 'notes', 'number', 'openingBalance', 'operatorCode', 'orderNumber',
  'outcome', 'pairs', 'password', 'payment', 'paymentCode', 'paymentMethod', 'payments', 'permissions', 'personal', 'phone',
  'placeOfTransaction', 'priceMismatches', 'priceTiers', 'printNote', 'printed', 'productId', 'purchasePrice', 'qtyMismatches',
  'quantity', 'reExport', 'reason', 'receipt', 'receiptNumber', 'receipts', 'recordedSupplier', 'reference', 'registrationCode',
  'registrationNumber', 'relays', 'removed', 'representative', 'repricedProducts', 'result', 'reversals', 'reversedMovements',
  'revokedAt', 'role', 'salary', 'sellingPrice', 'settings', 'sku', 'snapshotRows', 'source', 'standardCost', 'startPath',
  'state', 'status', 'stockSource', 'subtotal', 'supersededBy', 'supplierGroups', 'tags', 'target', 'tariffCode',
  'taxDepreciationRate', 'taxId', 'taxNumber', 'taxRate', 'taxTotal', 'terms', 'to', 'total', 'totalBase', 'twins', 'type',
  'unit', 'unlinked', 'updateRequested', 'updated', 'username', 'vatNumber', 'vatRows', 'version', 'voidedInvoices',
  'warehouseId', 'website', 'written',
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

/** Between the parts of a field's path: `Payments › 1 › Amount`. */
export const AUDIT_PATH_SEPARATOR = ' › '

/**
 * A field's path (`payments.0.amount`, `settings.access.model`), never shown raw: its head's label, then each part as
 * a field's label where it has one and readable otherwise, an index counted from 1 (`Payments › 1 › Amount`).
 */
function auditPathLabel(i18n: AuditI18n, path: string): string {
  const [head, ...rest] = path.split('.').filter(Boolean)
  if (!head) return path
  const part = (p: string) => {
    if (/^\d+$/.test(p)) return String(Number(p) + 1)
    const key = auditLabelKey('field', p)
    return i18n.te(key) ? i18n.t(key) : readableValue(p)
  }
  return [part(head), ...rest.map(part)].join(AUDIT_PATH_SEPARATOR)
}

/**
 * A value in the person's language: its label, else a readable form of it (a field: its own name, and a field's path
 * by its parts).
 */
export function auditLabel(i18n: AuditI18n, kind: AuditLabelKind, value: unknown): string {
  const raw = value === undefined || value === null ? '' : String(value)
  if (!raw) return ''
  const key = auditLabelKey(kind, raw)
  if (i18n.te(key)) return i18n.t(key)
  if (kind === 'field' && raw.includes('.')) return auditPathLabel(i18n, raw)
  return kind === 'field' ? raw : readableValue(raw)
}

/** A filter's items: each value under its label, the raw value kept as what is sent, in the order of the labels. */
export function auditItems(i18n: AuditI18n, kind: AuditLabelKind, values: readonly string[]): Array<{ title: string; value: string }> {
  return values.map(value => ({ title: auditLabel(i18n, kind, value), value })).sort((a, b) => a.title.localeCompare(b.title))
}
