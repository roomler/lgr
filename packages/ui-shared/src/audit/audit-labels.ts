/**
 * The words for what the audit trail stores raw (2026-12-09): an entry's action (`record_payment`), its module, its
 * entity type and the fields its changes name. Each is a catalogue key, `admin.audit.<kind>.<value>`
 * (`locales/*.json`); `unit/audit-log-labels.test.ts` holds every value the audit page lists, every one an audit write in
 * the code names and every field a create entry can hold to a label in en, bg, de and mk. A value with no label reads
 * as a readable form of itself (a field as its own name), never as its key.
 *
 * Shared, because two screens read the trail: the audit page (`web/…/admin/AuditLogView.vue`) and a record's history
 * (`components/EntityNotesPanel.vue`). Import-pure: the tests read it without a browser.
 */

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
