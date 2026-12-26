/**
 * The audit page's type filter (owner, 2026-12-10): every kind of object the trail tells of, grouped by app, each a
 * value the filter sends.
 *
 * A value is a plain entity type, as an entry stores it (`contact`), or a KIND, `<entityType>:<kind>[:draft]`:
 *
 * - an invoicing document's kind (`invoice:bill`, `invoice:bill:draft`): the entries of type `invoice` about a document
 *   of that type and direction (`AUDIT_DOCUMENT_KINDS`), the draft kind those whose name (the number when the entry
 *   was written) is in the org's draft series, the issued kind every other;
 * - an order's (`order:supplier_order`, `internal_order:customer_order:draft`): the same split by name alone, since an
 *   order is a type of its own;
 * - a journal entry's series (`journal_entry:imported`, `:shadow`, `:other`): by the series its number is drawn from.
 *
 * Which kinds have drafts, and every prefix a label shows, the server reads from the sequence registry for the org
 * (`services/biz/audit-log-kinds.ts`) and answers with the catalog (`GET /audit-logs/filters`, `types`). Import-pure:
 * the server, the page and the tests read the same lists.
 */

/** The apps the filter groups its values under, in the order shown. A type no app claims is under `other`. */
export const AUDIT_APPS = ['invoicing', 'inventory', 'accounting', 'payroll', 'pos', 'admin', 'files', 'other'] as const
export type AuditApp = (typeof AUDIT_APPS)[number]

/** One value the filter offers, as the server answers it: its app, and the prefix its numbers carry in this org. */
export interface AuditTypeOption {
  value: string
  app: AuditApp
  prefix?: string
}

/** A kind of invoicing document: its `Invoice.type`, and its direction where the type alone does not say it. */
export interface AuditDocumentKind {
  kind: string
  type: string
  direction?: 'outgoing' | 'incoming'
}

/** The invoicing documents, in the order offered (the contact usage's vocabulary, `contact-usage.service.ts`). */
export const AUDIT_DOCUMENT_KINDS: readonly AuditDocumentKind[] = [
  { kind: 'sales_invoice', type: 'invoice', direction: 'outgoing' },
  { kind: 'sales_credit_note', type: 'credit_note', direction: 'outgoing' },
  { kind: 'sales_debit_note', type: 'debit_note', direction: 'outgoing' },
  { kind: 'proforma', type: 'proforma' },
  { kind: 'offer', type: 'offer' },
  { kind: 'cash_sale', type: 'cash_sale' },
  { kind: 'cash_storno', type: 'cash_storno' },
  { kind: 'payment_receipt', type: 'payment_receipt' },
  { kind: 'payment_storno', type: 'payment_storno' },
  { kind: 'bill', type: 'invoice', direction: 'incoming' },
  { kind: 'purchase_credit_note', type: 'credit_note', direction: 'incoming' },
  { kind: 'purchase_debit_note', type: 'debit_note', direction: 'incoming' },
]

/** The entity type every invoicing document's entries carry. */
export const AUDIT_DOCUMENT_ENTITY = 'invoice'

/** The orders, each a type of its own, split into drafts and issued by name: the registry's group says the series. */
export const AUDIT_ORDER_KINDS: ReadonlyArray<{ entityType: string; kind: string; group: string }> = [
  { entityType: 'order', kind: 'supplier_order', group: 'order' },
  { entityType: 'internal_order', kind: 'customer_order', group: 'internal_order' },
]

/** A journal entry's series: imported from the books, the shadow postings, and every other. */
export const AUDIT_JOURNAL_SERIES = ['imported', 'shadow', 'other'] as const
export type AuditJournalSeries = (typeof AUDIT_JOURNAL_SERIES)[number]
export const AUDIT_JOURNAL_ENTITY = 'journal_entry'

/**
 * The plain types the filter offers, by app, in the order shown (the kinds go first in theirs). The plain `invoice` is
 * every invoicing document, of any kind: a document deleted since is no kind any more, and is found there.
 */
export const AUDIT_PLAIN_TYPES: Readonly<Record<AuditApp, readonly string[]>> = {
  invoicing: ['invoice', 'reservation', 'delivery', 'delivery_certificate', 'contact', 'payment_order', 'cash_order', 'sequence'],
  inventory: ['product', 'warehouse', 'stock_movement', 'inventory_count', 'price_list', 'product_category', 'stock_location', 'stock_lot', 'operation_type'],
  accounting: [
    'account', 'posting_rule', 'product_group_map', 'fiscal_year', 'fiscal_period', 'accounting_import', 'bank_account', 'accounting_analytic',
    'fixed_asset', 'exchange_rate', 'reconciliation', 'tax_return', 'group_cost_override', 'posting', 'journal', 'fiscal_position', 'payment_term',
  ],
  payroll: ['employee', 'payroll_run', 'payroll_month', 'payslip', 'employment_contract', 'timesheet', 'absence', 'leave_balance'],
  pos: ['pos_session', 'pos_transaction', 'fiscal_device', 'pos_device', 'pos_payment_method', 'workstation'],
  admin: [
    'user', 'role', 'invite', 'org', 'organization-logo', 'tag', 'backup', 'restore', 'desktop', 'node', 'server', 'integration', 'digest',
    'org_home', 'org_move', 'fenced_export', 'kept_sales', 'old_copy',
  ],
  files: ['DocFile'],
  other: [],
}

/**
 * The app of a type the catalog does not offer but a trail may hold: an older name of one it does. Offered only where
 * the trail holds it, by its own label.
 */
export const AUDIT_LEGACY_TYPE_APPS: Readonly<Record<string, AuditApp>> = {
  bill: 'invoicing', cash_sale: 'invoicing', credit_note: 'invoicing', debit_note: 'invoicing', offer: 'invoicing', proforma: 'invoicing',
  permission_set: 'admin',
}

/**
 * Two names the code writes for one thing, under one label (an org's details and its settings; the fiscal bridge's
 * device): the filter offers the first, and it finds the entries of both.
 */
export const AUDIT_TYPE_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  org: ['organization'],
  fiscal_device: ['fiscalDevice'],
}

/** The entity types a plain value finds: itself, and its synonyms. */
export function auditTypesOf(value: string): string[] {
  return [value, ...(AUDIT_TYPE_SYNONYMS[value] ?? [])]
}

/** A kind, read from its value; null for a plain type. */
export interface AuditKindParts {
  entityType: string
  kind: string
  draft: boolean
}

/** What separates a kind's parts: no entity type holds one. */
const SEPARATOR = ':'

/** The value of a kind: `invoice:bill`, `invoice:bill:draft`. */
export function auditKindValue(entityType: string, kind: string, draft = false): string {
  return [entityType, kind, ...(draft ? ['draft'] : [])].join(SEPARATOR)
}

/** A value's parts when it is a kind (`invoice:bill:draft`), else null (a plain type, or nothing a kind reads as). */
export function auditKindOf(value: unknown): AuditKindParts | null {
  if (typeof value !== 'string' || !value.includes(SEPARATOR)) return null
  const [entityType, kind, variant, ...rest] = value.split(SEPARATOR)
  if (!entityType || !kind || rest.length || (variant !== undefined && variant !== 'draft')) return null
  return { entityType, kind, draft: variant === 'draft' }
}
