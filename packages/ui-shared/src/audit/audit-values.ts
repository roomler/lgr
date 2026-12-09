import { formatDate } from '../format/format'
import { paymentMethodKey } from '../composables/usePaymentMethods'
import type { AuditI18n } from './audit-labels'

/**
 * A changed or created value of the audit trail, as a person reads it (2026-12-09): the one formatter behind every place
 * that shows one — the audit page's changes and create tables, its related entries, and a record's history
 * (`components/EntityNotesPanel.vue`).
 *
 * - yes / no for a boolean, in the person's language;
 * - a date in the app's date format (`format/format.ts`), with its time only when it is not midnight: a day stored
 *   as `2026-12-09` or `2026-12-09T00:00:00.000Z` reads as that day;
 * - a value the app already names, under that name: a document's, an order's or a session's status, a contact's type
 *   (customer / supplier / both), a stock movement's type, a document's type, a payment method, a direction, a
 *   priority, a role, and a few more (`ENUMS`), each only where the catalogue has the name;
 * - `[REDACTED]`, what the trail stores for a secret or a private value (`services/biz/audit-create-values.ts`), as
 *   "hidden";
 * - a list of plain values as the values, one after another; a record as its JSON;
 * - anything else as it is.
 */

/** What the trail stores in place of a value it must not keep (`audit-create-values.ts`, `audit-log.service.ts`). */
export const AUDIT_REDACTED = '[REDACTED]'

/** A list or a record shown as text is cut here, unless the caller gives another length. */
export const AUDIT_STRUCTURED_MAX = 200

export interface AuditValueContext {
  /** The entry's entity type: whose status or type a value is (`pos_session`'s `closed` is not an invoice's). */
  entityType?: string | null
  /** The change's field; of a path (`payments.0.method`), its last named part decides. */
  field?: string | null
  /** The longest text shown, ending in `…` past it. Without one, only a list or a record is cut (at 200). */
  max?: number
  /** The language of a date (the app's by default). */
  lang?: string | null
  /** The zone a moment is shown in (the browser's by default). */
  timeZone?: string
}

interface EnumRule {
  field: string
  /** The entity types the rule is for; none: every type the rules above it did not take. */
  types?: readonly string[]
  /** The catalogue key of a value's name, or null when the value has none here. */
  key: (value: string) => string | null
}

const CONTACT_TYPES = ['customer', 'supplier', 'both']
const PRIORITIES = ['low', 'normal', 'high', 'urgent']
/** The entity types of the documents `Invoice` holds, whose `type` is the document's kind. */
const DOCUMENT_TYPES = ['invoice', 'pos_transaction', 'bill', 'cash_sale', 'credit_note', 'debit_note', 'proforma', 'offer']

/** The names the app already gives a field's values, first match wins: a type's own block, then the common one. */
const ENUMS: readonly EnumRule[] = [
  { field: 'status', types: ['pos_session'], key: v => `pos.sessions.states.${v}` },
  { field: 'status', types: ['tax_return'], key: v => `accounting.vat.status.${v}` },
  { field: 'status', types: ['fixed_asset'], key: v => `accounting.fixedAssetBooks.statuses.${v}` },
  { field: 'status', types: ['timesheet'], key: v => `payroll.timesheetStatuses.${v}` },
  { field: 'status', types: ['inventory_count'], key: v => `warehouse.countStatus.${v}` },
  { field: 'status', types: ['fiscal_year'], key: v => `fiscalYear.status.${v}` },
  { field: 'status', types: ['fiscal_device'], key: v => `pos.device.states.${v}` },
  // Any other record's status (a document's, an order's, a reservation's, a movement's): the documents' names.
  { field: 'status', key: v => `invoicing.status.${v}` },
  { field: 'type', types: ['contact'], key: v => (CONTACT_TYPES.includes(v) ? `invoicing.${v}` : null) },
  { field: 'type', types: ['stock_movement'], key: v => `warehouse.movementTypes.${v}` },
  { field: 'type', types: DOCUMENT_TYPES, key: v => `invoicing.docType.${v}` },
  { field: 'type', types: ['product'], key: v => `warehouse.productTypes.${v}` },
  { field: 'type', types: ['inventory_count'], key: v => `warehouse.countType.${v}` },
  { field: 'type', types: ['timesheet'], key: v => `payroll.timesheetTypes.${v}` },
  { field: 'paymentMethod', key: paymentMethodKey },
  { field: 'method', key: paymentMethodKey },
  { field: 'direction', key: v => (v === 'incoming' ? 'invoicing.directionIncoming' : v === 'outgoing' ? 'invoicing.directionOutgoing' : null) },
  { field: 'priority', key: v => (PRIORITIES.includes(v) ? `invoicing.priority.${v}` : null) },
  { field: 'depreciationMethod', key: v => `accounting.depreciationMethods.${v}` },
  { field: 'balanceSide', key: v => `accounting.accountBooks.balanceSides.${v}` },
  { field: 'costingMethod', key: v => (v === 'wac' ? 'warehouse.costingWAC' : v === 'standard' ? 'warehouse.costingStandard' : null) },
  { field: 'role', key: v => `settings.roles.${v}` },
]

/** The field a rule is matched on: a path's last part that is not an index (`payments.0.method` → `method`). */
function fieldName(field: string | null | undefined): string {
  return String(field ?? '').split('.').filter(p => p && !/^\d+$/.test(p)).pop() ?? ''
}

/** A value's name in the catalogue, when the app gives one to this field's values; otherwise null. */
function enumName(i18n: AuditI18n, value: string, ctx: AuditValueContext): string | null {
  if (!/^[A-Za-z][\w-]*$/.test(value)) return null
  const field = fieldName(ctx.field)
  const type = ctx.entityType ?? ''
  for (const rule of ENUMS) {
    if (rule.field !== field || (rule.types && !rule.types.includes(type))) continue
    const key = rule.key(value)
    if (key && i18n.te(key)) return i18n.t(key)
    // A type's own block that does not name the value: the common rule may.
    if (!rule.types) return null
  }
  return null
}

/** An ISO date, with or without a time: what a date stored in the trail reads as once it has been sent. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/** A date in the app's format, with its time unless that is midnight; '' when the text is not a date. */
function dateText(iso: string, ctx: AuditValueContext): string {
  const opts = { lang: ctx.lang, timeZone: ctx.timeZone }
  const full = formatDate(iso, { ...opts, seconds: true })
  if (!full) return ''
  return full.endsWith(' 00:00:00') ? formatDate(iso, opts) : formatDate(iso, { ...opts, time: true })
}

const cut = (text: string, max: number | undefined): string =>
  max !== undefined && max >= 0 && text.length > max ? `${text.slice(0, max)}…` : text

/** A plain value (not a list, not a record) as a person reads it, uncut. */
function plainText(i18n: AuditI18n, value: unknown, ctx: AuditValueContext): string {
  if (value === null || value === undefined) return '-'
  if (typeof value === 'boolean') return i18n.t(value ? 'common.yes' : 'common.no')
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '-' : dateText(value.toISOString(), ctx)
  if (typeof value !== 'string') return String(value)
  if (value === AUDIT_REDACTED && i18n.te('admin.audit.redacted')) return i18n.t('admin.audit.redacted')
  if (ISO_DATE.test(value)) {
    const date = dateText(value, ctx)
    if (date) return date
  }
  return enumName(i18n, value, ctx) ?? value
}

const isPlain = (v: unknown): boolean => v === null || v === undefined || typeof v !== 'object' || v instanceof Date

/** A stored value of a change, in the person's language (see the top of this file). */
export function auditValue(i18n: AuditI18n, value: unknown, ctx: AuditValueContext = {}): string {
  if (isPlain(value)) return cut(plainText(i18n, value, ctx), ctx.max)
  const structuredMax = ctx.max ?? AUDIT_STRUCTURED_MAX
  if (Array.isArray(value) && value.every(isPlain)) {
    return cut(value.map(v => plainText(i18n, v, ctx)).join(', '), structuredMax)
  }
  let json: string
  try {
    json = JSON.stringify(value) ?? String(value)
  } catch {
    json = String(value)
  }
  return cut(json, structuredMax)
}
