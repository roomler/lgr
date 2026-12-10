import { AUDIT_APPS, type AuditApp, type AuditTypeOption } from 'config/audit-kinds'
import { auditLabel, type AuditI18n } from 'ui-shared/audit/audit-labels'

/**
 * The audit page's type filter (owner, 2026-12-10): what the server offers this org (`GET /audit-logs/filters`,
 * `types`, `config/audit-kinds.ts`) as the autocomplete's items, a header per app. Pure, so `unit/audit-query.test.ts`
 * holds the labels without a browser.
 *
 * A value reads its own label where it has one, `admin.audit.kind.<value>` (a kind, `invoice:bill:draft`, and the plain
 * `invoice`, which is every document), else its entity type's (`auditLabel`), and either with the prefix its numbers
 * carry in this org, which the server reads from the sequence registry: „Чернова на входяща фактура (DRF-BILL)".
 */

/** An item of the filter: a value, or the header of an app (Vuetify's `subheader` item). */
export type AuditTypeItem = { title: string; value: string } | { type: 'subheader'; title: string }

/** The catalogue key of a value's own label: `admin.audit.kind.invoice_bill_draft`. A character a key cannot hold is `_`. */
export function auditKindKey(value: string): string {
  return `admin.audit.kind.${value.replace(/[^A-Za-z0-9_]/g, '_')}`
}

/** A value as the filter lists it: its label, and the prefix of its numbers in this org. */
export function auditTypeTitle(i18n: AuditI18n, option: Pick<AuditTypeOption, 'value' | 'prefix'>): string {
  const key = auditKindKey(option.value)
  const name = i18n.te(key) ? i18n.t(key) : auditLabel(i18n, 'entityType', option.value)
  return option.prefix ? `${name} (${option.prefix})` : name
}

/** The items: each app in the page's order, its header, then its values in the order the server gave them. */
export function auditTypeItems(i18n: AuditI18n, options: readonly AuditTypeOption[]): AuditTypeItem[] {
  const appOf = (o: AuditTypeOption): AuditApp => ((AUDIT_APPS as readonly string[]).includes(o.app) ? o.app : 'other')
  const out: AuditTypeItem[] = []
  for (const app of AUDIT_APPS) {
    const values = options.filter(o => appOf(o) === app)
    if (!values.length) continue
    out.push({ type: 'subheader', title: i18n.t(`admin.audit.app.${app}`) })
    for (const o of values) out.push({ title: auditTypeTitle(i18n, o), value: o.value })
  }
  return out
}
