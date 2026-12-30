/**
 * The values the audit page lists (2026-12-09): an entry's actions (`record_payment`), its modules, its entity types and
 * the fields its changes name. Each has a label, `admin.audit.<kind>.<value>` (`ui-shared/src/locales/*.json`), read
 * through `ui-shared/audit/audit-labels`; `unit/audit-log-labels.test.ts` holds every value listed here, every one an
 * audit write in the code names, and every field a create entry can hold, to a label in en, bg, de and mk.
 */

/** The actions: every one the live trail holds, and every one the code writes. */
export const AUDIT_ACTIONS = [
  'adopt', 'analyze', 'approve', 'auto_close', 'auto_close_left', 'auto_create', 'billed', 'bulk_price_adjust', 'calculate', 'came_out_checked', 'cancel', 'close', 'close_interrupted',
  'commit', 'compare', 'complete', 'confirm', 'convert', 'copy_reconcile', 'correct_receipt_number', 'create', 'deactivate', 'delete', 'email', 'execute',
  'export', 'file', 'foreign_receipt', 'generate', 'generate_external', 'import', 'in_use', 'invoiced', 'issue_overlap_acknowledged', 'keep', 'let_go', 'login', 'logout',
  'by_hand_taken_back', 'mismatch', 'note', 'ocr', 'overwrite', 'own_number_taken_back', 'own_receipt_checked', 'post', 'preempt', 'print_receipt', 'print_receipt_attempt', 'print_session_report', 'program_operator', 'program_payment_name',
  'receipt_by_hand', 'receipt_came_out', 'receipt_printed_twice', 'receive', 'receive_overlap_acknowledged', 'reconcile', 'record_payment', 'release', 'release_reservation', 'retry', 'reveal',
  'revert', 'revoke', 'send', 'sent', 'service_cash_in', 'settle_receipt', 'storno', 'supersede', 'update', 'upload', 'view', 'void',
  'x_report', 'z_owed', 'z_owed_not_printed', 'z_owed_settled', 'z_report', 'z_report_failed', 'z_report_found',
] as const

/** The modules an entry is filed under. */
export const AUDIT_MODULES = [
  'accounting', 'admin', 'auth', 'bill-ocr', 'doc-import', 'files', 'fiscal', 'inventory', 'invoicing', 'payroll', 'pos', 'reports',
  'settings', 'trade', 'warehouse',
] as const

/** The entity types: what an entry is about. */
export const AUDIT_ENTITY_TYPES = [
  'DocFile', 'absence', 'account', 'accounting_analytic', 'accounting_import', 'backup', 'bank_account', 'bill', 'cash_order',
  'cash_sale', 'contact', 'credit_note', 'debit_note', 'delivery', 'delivery_certificate', 'desktop', 'digest', 'employee', 'employment_contract', 'exchange_rate',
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
  'accounts', 'added', 'address', 'addresses', 'aliases', 'amount', 'amountDue', 'amountPaid', 'analytics', 'askedBy', 'askedFrom', 'askedFromOrg', 'settled', 'settleAsked', 'avgCost',
  'bankDetails', 'barcode', 'billingAddress', 'caps', 'cardOnIssue', 'cashOnIssue', 'cashSale', 'category', 'categoryId',
  'changed', 'chars', 'checksum', 'cleared', 'code', 'companionNote', 'companyName', 'contactId', 'continuous', 'created',
  'currency', 'data', 'date', 'deactivatedAt', 'deactivatedProducts', 'declaration', 'deleted', 'description', 'discount',
  'displayPrefix', 'docDate', 'docKind', 'docNumber', 'docType', 'documents', 'draftNumber', 'dueDate', 'email', 'enrollmentCode',
  'enrollmentKey', 'entries', 'evidence', 'exchangeRate', 'files', 'firstName', 'from', 'gone', 'home', 'id', 'inServiceDate',
  'invoice', 'invoiceNumber', 'invoices', 'isActive', 'isExternal', 'issueDate', 'items', 'kept', 'lastName', 'lines', 'links',
  'matched', 'matches', 'maxStockLevel', 'method', 'minStock', 'minStockLevel', 'missingFromLgr', 'mobile', 'moved',
  'movementNumber', 'movements', 'name', 'new', 'note', 'notes', 'number', 'openingBalance', 'operatorCode', 'orderNumber',
  'outcome', 'pairs', 'password', 'payment', 'paymentCode', 'paymentMethod', 'payments', 'permissions', 'personal', 'phone',
  'placeOfTransaction', 'priceMismatches', 'priceTiers', 'pricesAt', 'pricesFrom', 'printNote', 'printed', 'printedAt', 'productId', 'receiptError',
  'purchasePrice', 'qtyMismatches', 'quantity', 'reExport', 'reason', 'receipt', 'receiptNumber', 'receipts', 'recordedSupplier',
  'reference', 'registrationCode', 'registrationNumber', 'relays', 'removed', 'representative', 'repricedLines', 'repricedProducts',
  'result', 'reversals', 'reversedMovements',
  'revokedAt', 'role', 'salary', 'sameAsByHand', 'secondReceipt', 'sellingPrice', 'settings', 'sku', 'snapshotRows', 'source', 'standardCost', 'startPath',
  'state', 'status', 'stockSource', 'subtotal', 'supersededBy', 'supplierGroups', 'tags', 'target', 'tariffCode',
  'taxDepreciationRate', 'taxId', 'taxNumber', 'taxRate', 'taxTotal', 'terms', 'to', 'total', 'totalBase', 'twins', 'type',
  'unit', 'unlinked', 'updateRequested', 'updated', 'username', 'vatNumber', 'vatRows', 'version', 'voidedInvoices',
  'warehouseId', 'website', 'written',
] as const
